import type { PrismaClient } from "@prisma/client";
import { requireRoleCreation } from "../scripts/db-roles";
import { assertConnectedToTestDatabase } from "./test-database-guard";

/**
 * Removes a runtime role that a test provisioned, using only what the provisioning connection
 * itself may do. It does not use DROP OWNED BY, which needs the privileges of that role (a
 * superuser, or a member of it): the documented developer role (database owner with CREATEDB and
 * CREATEROLE, see README) is not. The runtime role owns nothing, so revoking what provisioning
 * granted is enough for DROP ROLE.
 */
export async function dropRuntimeRole(admin: PrismaClient, role: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error("bad role name");
  const exists = (await admin.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1`, role))[0]!.n > 0;
  if (!exists) return;
  await assertConnectedToTestDatabase(admin);
  const r = `"${role}"`;
  const run = (sql: string) => admin.$executeRawUnsafe(sql);
  const [me] = await admin.$queryRawUnsafe<{ u: string; d: string }[]>(`SELECT current_user AS u, current_database() AS d`);
  await run(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${r}`);
  await run(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${r}`);
  const functions = await admin.$queryRawUnsafe<{ f: string }[]>(
    `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND pg_has_role(p.proowner, 'USAGE')`,
  );
  for (const { f } of functions) await run(`REVOKE ALL ON FUNCTION ${f} FROM ${r}`);
  await run(`REVOKE ALL ON SCHEMA public FROM ${r}`);
  await run(`REVOKE ALL ON DATABASE "${me!.d}" FROM ${r}`);
  for (const kind of ["TABLES", "SEQUENCES", "FUNCTIONS"]) {
    await run(`ALTER DEFAULT PRIVILEGES FOR ROLE "${me!.u}" IN SCHEMA public REVOKE ALL ON ${kind} FROM ${r}`);
  }
  await run(`DROP ROLE ${r}`);
}

/**
 * The database-permission tests change cluster-wide state (they create and drop roles) and the
 * database's privileges, so they refuse to run unless connected to the test database (the shared
 * guard, tests/test-database-guard.ts), and unless the connection may create roles (superuser, or CREATEROLE
 * on PostgreSQL 16+: requireRoleCreation in scripts/db-roles.ts). They are never skipped.
 */
export async function requireDisposableTestDatabase(db: PrismaClient): Promise<void> {
  await assertConnectedToTestDatabase(db);
  try {
    await requireRoleCreation(db);
  } catch (e) {
    throw new Error(`The test database role cannot run the database-permission tests (see README, "Using your own PostgreSQL"): ${(e as Error).message}`);
  }
}
