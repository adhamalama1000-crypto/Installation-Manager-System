/**
 * Database roles of the bundled (Docker) database.
 *
 * The application connects as a RUNTIME role that is not a superuser, cannot create roles or
 * databases, owns no table, and only reads and writes rows. Migrations and maintenance keep using
 * the BOOTSTRAP role of the PostgreSQL container (its superuser, which owns the schema), and only
 * from the launcher's migration step. Because the runtime role owns nothing and is not a superuser,
 * it cannot drop tables, disable triggers, change `session_replication_role` or truncate tables, so
 * the database's own protections (append-only and guard triggers, CHECK constraints) hold even if
 * the application were compromised.
 *
 * Used by the Windows launcher (scripts/windows/OrVip.psm1) through tsx, and tested in
 * tests/integration/db-runtime-role.test.ts. Secrets come only from environment variables and are
 * never printed. Passwords are sent to PostgreSQL as SCRAM-SHA-256 verifiers (salted hashes), so
 * the plain password never reaches the server, its logs or a process argument.
 *
 *   ORVIP_DB_URL=...                                       tsx scripts/db-roles.ts check
 *   ORVIP_DB_ADMIN_URL=... ORVIP_DB_APP_PASSWORD=...        tsx scripts/db-roles.ts provision
 *   ORVIP_DB_ADMIN_URL=... ORVIP_DB_NEW_ADMIN_PASSWORD=...  tsx scripts/db-roles.ts set-admin-password
 *   ORVIP_DB_SECRET=...                                    tsx scripts/db-roles.ts verifier
 *
 * Output lines are KEY=value (DB_CHECK=ok|auth|unreachable|error, RUNTIME_ROLE=ok, ADMIN_ROLE=updated).
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";

export const DEFAULT_RUNTIME_ROLE = "ims_app";

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
/** Generated secrets are 32 to 128 letters and digits (the launcher generates 40). */
const SECRET = /^[A-Za-z0-9]{32,128}$/;
const VERIFIER = /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

const b64 = (b: Buffer) => b.toString("base64");

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores for a password (RFC 5802 / 7677, 4096 iterations,
 * a fresh random salt). Accepted as-is by `ALTER ROLE ... PASSWORD`. Only letters and digits are
 * accepted, so SASLprep normalisation is the identity.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  if (!SECRET.test(password)) throw new Error("A database password must be 32 to 128 letters and digits.");
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$4096:${b64(salt)}$${b64(storedKey)}:${b64(serverKey)}`;
}

/** The same connection string with another user and password (both URL-encoded). */
export function withCredentials(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(password);
  return u.toString();
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

function checkIdentifier(kind: string, name: string) {
  if (!IDENTIFIER.test(name)) throw new Error(`The ${kind} name must be lower-case letters, digits and underscores.`);
}

export type ProvisionResult = { role: string; created: boolean; owner: string; database: string };

/** PostgreSQL 16 (server_version_num) is the first version where CREATEROLE is not superuser-equivalent. */
export const MIN_CREATEROLE_SERVER_VERSION = 160000;

/** What a connection is, as far as creating and provisioning roles is concerned. */
export type RoleCreator = { superuser: boolean; createRole: boolean; serverVersionNum: number; ownsDatabase?: boolean };

/**
 * Why this connection may not create (and provision) roles, or null when it may (review blocker
 * B2). A superuser always may. A non-superuser needs CREATEROLE on PostgreSQL 16 or later: before
 * 16, CREATEROLE lets a role grant itself membership in built-in roles such as
 * pg_execute_server_program (run programs on the server) or pg_write_server_files, which makes it
 * equivalent to a superuser, so these tools refuse to rely on it. With `requireOwner`, the
 * connection must also own the database (provisioning grants on its tables).
 */
export function roleCreationRefusal(c: RoleCreator, opts: { requireOwner?: boolean } = {}): string | null {
  if (c.superuser) return null;
  if (!c.createRole) return "This connection may not create roles: it needs CREATEROLE (or to be a superuser).";
  if (!Number.isInteger(c.serverVersionNum) || c.serverVersionNum < MIN_CREATEROLE_SERVER_VERSION) {
    return (
      `Creating roles without a superuser needs PostgreSQL 16 or later (this server reports version number ${c.serverVersionNum}). ` +
      "Before PostgreSQL 16, CREATEROLE lets a role give itself built-in roles such as pg_execute_server_program, which is as powerful as a superuser, so it is not used. " +
      "Use PostgreSQL 16 or later, or a superuser connection to a disposable server."
    );
  }
  if (opts.requireOwner && !c.ownsDatabase) return "This connection must own the database to provision the runtime role.";
  return null;
}

const ROLE_CREATOR_SQL = `SELECT r.rolsuper AS superuser, r.rolcreaterole AS "createRole", current_setting('server_version_num')::int AS "serverVersionNum"
  FROM pg_roles r WHERE r.rolname = current_user`;

/**
 * Fails, with the reason, unless this connection may create short-lived roles (the database
 * permission tests do): a superuser, or CREATEROLE on PostgreSQL 16+. Read-only.
 */
export async function requireRoleCreation(db: Pick<PrismaClient, "$queryRawUnsafe">): Promise<void> {
  const [c] = await db.$queryRawUnsafe<RoleCreator[]>(ROLE_CREATOR_SQL);
  const refusal = c ? roleCreationRefusal(c) : "The connected role was not found.";
  if (refusal) throw new Error(refusal);
}

/**
 * Creates or updates the runtime role and gives it exactly the privileges the application needs,
 * through a BOOTSTRAP (superuser) connection. Safe to run on every start: it converges an existing
 * role (flags, password, memberships, grants) to the same state, inside one transaction.
 *
 * The connection must be a superuser (the bundled database's bootstrap role), or the owner of the
 * database with CREATEROLE on PostgreSQL 16 or later (a developer's test database, see README and
 * roleCreationRefusal). This is checked, read-only, before anything is changed. A non-superuser cannot set
 * or clear SUPERUSER, REPLICATION or BYPASSRLS, so for one the role is only checked not to have them.
 *
 * Runtime privileges: CONNECT on the database (not TEMPORARY: a temporary table would shadow the
 * tables the guard triggers read, review finding R-1); USAGE on schema public; SELECT,
 * INSERT, UPDATE, DELETE on its tables (not TRUNCATE, REFERENCES or TRIGGER); USAGE and SELECT on
 * its sequences; EXECUTE on its functions; nothing on Prisma's migration history. Default
 * privileges give tables and sequences created by later migrations (as the bootstrap role) the
 * same grants. PUBLIC loses CONNECT and TEMPORARY on the database and CREATE on
 * schema public (the runtime role is a member of PUBLIC, so it would otherwise keep them).
 */
export async function provisionRuntimeRole(admin: PrismaClient, opts: { role?: string; password: string }): Promise<ProvisionResult> {
  const role = opts.role ?? DEFAULT_RUNTIME_ROLE;
  checkIdentifier("runtime role", role);
  const verifier = scramVerifier(opts.password);
  if (!VERIFIER.test(verifier)) throw new Error("Could not build the password verifier.");
  return admin.$transaction(
    async (tx) => {
      // Read-only checks first: nothing is changed unless this connection may provision (B2).
      const [me] = await tx.$queryRawUnsafe<
        { owner: string; database: string; superuser: boolean; createRole: boolean; createDb: boolean; ownsDatabase: boolean; serverVersionNum: number }[]
      >(
        `SELECT current_user AS owner, current_database() AS database, r.rolsuper AS superuser, r.rolcreaterole AS "createRole", r.rolcreatedb AS "createDb",
                (SELECT d.datdba = r.oid FROM pg_database d WHERE d.datname = current_database()) AS "ownsDatabase",
                current_setting('server_version_num')::int AS "serverVersionNum"
         FROM pg_roles r WHERE r.rolname = current_user`,
      );
      const refusal = me ? roleCreationRefusal(me, { requireOwner: true }) : "The connected role was not found.";
      if (refusal) {
        throw new Error(`Provisioning needs the bootstrap (superuser) connection of the bundled database, or the database owner with CREATEROLE on PostgreSQL 16+. ${refusal}`);
      }
      if (me.owner === role) throw new Error("The runtime role must be a different role from the bootstrap role.");
      const exists = (await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1`, role))[0]!.n > 0;
      const r = quoteIdent(role);
      const owner = quoteIdent(me.owner);
      const db = quoteIdent(me.database);
      const run = (sql: string) => tx.$executeRawUnsafe(sql);

      if (!exists) await run(`CREATE ROLE ${r} LOGIN`);
      // Only a superuser may name SUPERUSER, REPLICATION or BYPASSRLS (even to clear them), and only a
      // role with CREATEDB may clear CREATEDB; for anyone else these are verified below instead.
      const reserved = me.superuser ? "NOSUPERUSER NOREPLICATION NOBYPASSRLS " : "";
      const createDb = me.superuser || me.createDb ? "NOCREATEDB " : "";
      await run(`ALTER ROLE ${r} WITH LOGIN ${reserved}${createDb}NOCREATEROLE INHERIT CONNECTION LIMIT -1 VALID UNTIL 'infinity' PASSWORD '${verifier}'`);
      // A member of another role would inherit its rights: the runtime role is a member of none.
      const memberOf = await tx.$queryRawUnsafe<{ name: string }[]>(
        `SELECT g.rolname AS name FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1`,
        role,
      );
      for (const { name } of memberOf) await run(`REVOKE ${quoteIdent(name)} FROM ${r}`);

      await run(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
      await run(`REVOKE ALL ON DATABASE ${db} FROM ${r}`);
      await run(`GRANT CONNECT ON DATABASE ${db} TO ${r}`);
      await run(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
      await run(`REVOKE ALL ON SCHEMA public FROM ${r}`);
      await run(`GRANT USAGE ON SCHEMA public TO ${r}`);

      await run(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${r}`);
      await run(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${r}`);
      const [history] = await tx.$queryRawUnsafe<{ present: boolean }[]>(`SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present`);
      if (history?.present) await run(`REVOKE ALL ON TABLE public."_prisma_migrations" FROM ${r}`);
      await run(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${r}`);
      await run(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${r}`);
      // EXECUTE on the functions this connection controls (all of them for a superuser); others stay
      // executable through PUBLIC as before. A non-superuser could not grant on the rest.
      const functions = await tx.$queryRawUnsafe<{ f: string }[]>(
        `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND pg_has_role(p.proowner, 'USAGE')`,
      );
      for (const { f } of functions) await run(`GRANT EXECUTE ON FUNCTION ${f} TO ${r}`);

      // Objects that later migrations create (as the bootstrap role) get the same grants.
      await run(`ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${r}`);
      await run(`ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${r}`);
      await run(`ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO ${r}`);

      // The result, as PostgreSQL sees it (attributes, PUBLIC and any membership included).
      const [check] = await tx.$queryRawUnsafe<{ bad: boolean; temp: boolean }[]>(
        `SELECT (rolsuper OR rolreplication OR rolbypassrls OR rolcreatedb OR rolcreaterole) AS bad,
                has_database_privilege(oid, current_database(), 'TEMPORARY') AS temp
         FROM pg_roles WHERE rolname = $1`,
        role,
      );
      if (!check || check.bad) throw new Error("The runtime role has role attributes this connection cannot remove; a superuser must clear them.");
      if (check.temp) throw new Error("The runtime role can still create temporary tables.");
      return { role, created: !exists, owner: me.owner, database: me.database };
    },
    { timeout: 60_000, maxWait: 10_000 },
  );
}

/** Sets the password of the connected (bootstrap) role, as a SCRAM verifier. */
export async function setOwnPassword(db: PrismaClient, password: string): Promise<void> {
  const verifier = scramVerifier(password);
  const [me] = await db.$queryRawUnsafe<{ name: string }[]>(`SELECT current_user AS name`);
  await db.$executeRawUnsafe(`ALTER ROLE ${quoteIdent(me!.name)} PASSWORD '${verifier}'`);
}

export type RoleReport = {
  user: string;
  superuser: boolean;
  createRole: boolean;
  createDb: boolean;
  replication: boolean;
  bypassRls: boolean;
  ownsDatabase: boolean;
  ownedRelations: number;
  memberships: number;
  canReadUsers: boolean;
  canCreateTemp: boolean;
};

/** What the connected role is and may do (used to verify the runtime connection). */
export async function roleReport(db: PrismaClient): Promise<RoleReport> {
  const [r] = await db.$queryRawUnsafe<RoleReport[]>(`
    SELECT current_user AS "user", r.rolsuper AS superuser, r.rolcreaterole AS "createRole", r.rolcreatedb AS "createDb",
           r.rolreplication AS replication, r.rolbypassrls AS "bypassRls",
           (SELECT d.datdba = r.oid FROM pg_database d WHERE d.datname = current_database()) AS "ownsDatabase",
           (SELECT count(*)::int FROM pg_class c WHERE c.relowner = r.oid) AS "ownedRelations",
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships,
           coalesce(has_table_privilege(to_regclass('public.users'), 'SELECT'), false) AS "canReadUsers",
           has_database_privilege(current_database(), 'TEMPORARY') AS "canCreateTemp"
    FROM pg_roles r WHERE r.rolname = current_user`);
  return r!;
}

/** Problems that make a role unfit to be the application's runtime role (empty when it is fit). */
export function runtimeRoleProblems(r: RoleReport): string[] {
  const out: string[] = [];
  if (r.superuser) out.push("is a superuser");
  if (r.createRole) out.push("can create roles");
  if (r.createDb) out.push("can create databases");
  if (r.replication) out.push("has replication rights");
  if (r.bypassRls) out.push("bypasses row security");
  if (r.ownsDatabase) out.push("owns the database");
  if (r.ownedRelations > 0) out.push("owns tables");
  if (r.memberships > 0) out.push("is a member of other roles");
  if (r.canCreateTemp) out.push("can create temporary tables");
  if (!r.canReadUsers) out.push("cannot read the application's tables");
  return out;
}

// ---- Command line (the launcher) ------------------------------------------------------------

/** Removes any password from a connection string or error text before it is printed. */
function scrub(text: string): string {
  return text.replace(/(postgres(?:ql)?:\/\/[^:/@\s]+:)[^@\s]+@/gi, "$1****@").replace(/SCRAM-SHA-256\$[^\s'"]+/g, "SCRAM-SHA-256$****");
}

function client(url: string) {
  return new PrismaClient({ datasourceUrl: url, log: [] });
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set.`);
  return v;
}

function classify(e: unknown): "auth" | "unreachable" | "error" {
  const code = (e as { errorCode?: string; code?: string })?.errorCode ?? (e as { code?: string })?.code;
  const text = e instanceof Error ? e.message : String(e);
  if (code === "P1000" || /authentication failed|password authentication/i.test(text)) return "auth";
  if (code === "P1001" || code === "P1002" || /can't reach database server|timed out/i.test(text)) return "unreachable";
  return "error";
}

async function main(command: string | undefined): Promise<number> {
  switch (command) {
    case "check": {
      const db = client(need("ORVIP_DB_URL"));
      try {
        const r = await roleReport(db);
        console.log(`DB_CHECK=ok superuser=${r.superuser}`);
        return 0;
      } catch (e) {
        const kind = classify(e);
        console.log(`DB_CHECK=${kind}`);
        if (kind === "error") console.error(scrub(e instanceof Error ? e.message : String(e)));
        return kind === "auth" ? 2 : kind === "unreachable" ? 3 : 1;
      } finally {
        await db.$disconnect();
      }
    }
    case "provision": {
      const adminUrl = need("ORVIP_DB_ADMIN_URL");
      const password = need("ORVIP_DB_APP_PASSWORD");
      const role = process.env.ORVIP_DB_APP_ROLE || DEFAULT_RUNTIME_ROLE;
      const admin = client(adminUrl);
      let result: ProvisionResult;
      try {
        result = await provisionRuntimeRole(admin, { role, password });
      } finally {
        await admin.$disconnect();
      }
      // Prove the new credentials work and the role is what it should be.
      const runtime = client(withCredentials(adminUrl, role, password));
      try {
        const problems = runtimeRoleProblems(await roleReport(runtime));
        if (problems.length) throw new Error(`The runtime role ${problems.join(", ")}.`);
      } finally {
        await runtime.$disconnect();
      }
      console.log(`RUNTIME_ROLE=ok role=${result.role} created=${result.created}`);
      return 0;
    }
    case "set-admin-password": {
      const db = client(need("ORVIP_DB_ADMIN_URL"));
      try {
        await setOwnPassword(db, need("ORVIP_DB_NEW_ADMIN_PASSWORD"));
      } finally {
        await db.$disconnect();
      }
      // Not "..._PASSWORD=": the launcher masks such lines in its logs.
      console.log("ADMIN_ROLE=updated");
      return 0;
    }
    case "verifier": {
      // A salted hash, safe to pass to psql inside the container (never the password itself).
      console.log(scramVerifier(need("ORVIP_DB_SECRET")));
      return 0;
    }
    default:
      console.error("Usage: tsx scripts/db-roles.ts check | provision | set-admin-password | verifier");
      return 64;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.log("DB_ROLES=failed");
      console.error(scrub(e instanceof Error ? e.message : String(e)));
      process.exit(1);
    },
  );
}
