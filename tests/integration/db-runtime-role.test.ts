/**
 * The bundled database's runtime role (PR #1, audit findings F-01 / N-07): the application connects
 * as a role that is not a superuser, owns nothing, cannot create roles or databases, and only
 * reads and writes rows. These tests provision such a role on the disposable test database through
 * the same code the launcher uses (scripts/db-roles.ts), then check its real permissions by trying
 * privileged operations as that role (they must fail), and normal ones (they must work).
 */
import { randomBytes, randomInt } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_RUNTIME_ROLE, provisionRuntimeRole, roleReport, runtimeRoleProblems, scramVerifier, withCredentials } from "../../scripts/db-roles";
import { prisma as admin } from "../helpers";
import { dropRuntimeRole, requireDisposableTestDatabase } from "../runtime-role-helpers";

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const secret = (n = 40) => Array.from({ length: n }, () => ALNUM[randomInt(ALNUM.length)]).join("");
const role = `ims_app_t${randomBytes(4).toString("hex")}`;
const password = secret();
let runtime: PrismaClient;

const DENIED = /permission denied|must be owner|must be superuser|must have|not allowed|only superusers/i;
const asRuntime = (sql: string) => runtime.$executeRawUnsafe(sql);

beforeAll(async () => {
  await requireDisposableTestDatabase(admin);
  await provisionRuntimeRole(admin, { role, password });
  runtime = new PrismaClient({ datasourceUrl: withCredentials(process.env.DATABASE_URL!, role, password), log: [] });
});

afterAll(async () => {
  await runtime?.$disconnect();
  await dropRuntimeRole(admin, role);
  expect((await admin.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1`, role))[0]!.n).toBe(0);
});

describe("SCRAM verifiers (the form passwords are sent in)", () => {
  it("are salted SCRAM-SHA-256 hashes, different every time, and never contain the password", () => {
    const a = scramVerifier(password);
    const b = scramVerifier(password);
    expect(a).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain(password);
  });
  it("refuse weak or unexpected secrets", () => {
    for (const bad of ["", "short", "a".repeat(31), `${secret(39)}'`, `${secret(39)} `, "ü".repeat(40)]) expect(() => scramVerifier(bad)).toThrow();
  });
  it("encode the salt and 4096 iterations (that PostgreSQL accepts them is proven by the login test below)", () => {
    const v = scramVerifier("A".repeat(40), Buffer.alloc(16, 1));
    expect(v.startsWith("SCRAM-SHA-256$4096:AQEBAQEBAQEBAQEBAQEBAQ==$")).toBe(true);
    expect(scramVerifier("A".repeat(40), Buffer.alloc(16, 1))).toBe(v); // same salt, same verifier
  });
});

describe("the runtime role", () => {
  it("is a plain login role: no superuser, role or database creation, replication or RLS bypass; owns nothing", async () => {
    const r = await roleReport(runtime);
    expect(r.user).toBe(role);
    expect(runtimeRoleProblems(r)).toEqual([]);
    expect(r).toMatchObject({ superuser: false, createRole: false, createDb: false, replication: false, bypassRls: false, ownsDatabase: false, ownedRelations: 0, memberships: 0, canReadUsers: true, canCreateTemp: false });
  });

  it("logs in with its password, and a wrong password is refused", async (ctx) => {
    expect((await runtime.$queryRawUnsafe<{ u: string }[]>(`SELECT current_user AS u`))[0]!.u).toBe(role);
    const wrong = new PrismaClient({ datasourceUrl: withCredentials(process.env.DATABASE_URL!, role, secret()), log: [] });
    try {
      const accepted = await wrong.$queryRawUnsafe(`SELECT 1`).then(() => true, (e: unknown) => {
        expect(String(e)).toMatch(/authentication failed|password/i);
        return false;
      });
      if (accepted) {
        // The server trusts TCP connections (some local setups): no password is checked at all, so
        // this cannot be shown here. Never acceptable in CI; elsewhere reported, not hidden.
        if (process.env.CI) throw new Error("The test database accepted a wrong password: it trusts TCP connections.");
        console.warn("SKIPPED: the test database trusts TCP connections, so a wrong password cannot be shown to fail.");
        ctx.skip();
      }
    } finally {
      await wrong.$disconnect();
    }
  });

  it("re-provisioning converges (idempotent) and never makes the role privileged", async () => {
    const again = await provisionRuntimeRole(admin, { role, password });
    expect(again.created).toBe(false);
    // Someone gave it rights by hand: provisioning takes them away again.
    // (only rights this connection holds itself: the test role ims_test has no CREATEDB, see README)
    const [{ db: mayCreateDb }] = await admin.$queryRawUnsafe<{ db: boolean }[]>(`SELECT rolsuper OR rolcreatedb AS db FROM pg_roles WHERE rolname = current_user`);
    await admin.$executeRawUnsafe(`ALTER ROLE "${role}" ${mayCreateDb ? "CREATEDB " : ""}CREATEROLE`);
    await admin.$executeRawUnsafe(`GRANT TRUNCATE ON audit_logs TO "${role}"`);
    // ...or the right to create temporary tables, directly or through PUBLIC (R-1).
    const [{ d }] = await admin.$queryRawUnsafe<{ d: string }[]>(`SELECT current_database() AS d`);
    await admin.$executeRawUnsafe(`GRANT TEMPORARY ON DATABASE "${d}" TO "${role}"`);
    await admin.$executeRawUnsafe(`GRANT TEMPORARY ON DATABASE "${d}" TO PUBLIC`);
    await provisionRuntimeRole(admin, { role, password });
    expect(runtimeRoleProblems(await roleReport(runtime))).toEqual([]);
    const [p] = await admin.$queryRawUnsafe<{ t: boolean }[]>(`SELECT has_table_privilege($1, 'public.audit_logs', 'TRUNCATE') AS t`, role);
    expect(p!.t).toBe(false);
  });

  it("refuses to provision through a connection that is not the bootstrap superuser", async () => {
    await expect(provisionRuntimeRole(runtime, { role: `${role}x`, password })).rejects.toThrow(/bootstrap/);
  });

  it("refuses to make the bootstrap role itself the runtime role, and bad names", async () => {
    const [me] = await admin.$queryRawUnsafe<{ u: string }[]>(`SELECT current_user AS u`);
    await expect(provisionRuntimeRole(admin, { role: me!.u, password })).rejects.toThrow(/different role/);
    await expect(provisionRuntimeRole(admin, { role: 'x"; DROP TABLE users; --', password })).rejects.toThrow(/name/);
    expect(DEFAULT_RUNTIME_ROLE).toBe("ims_app");
  });
});

describe("privileged operations fail for the runtime role", () => {
  it.each([
    ["create a role", `CREATE ROLE pr1_probe_role LOGIN`],
    ["create a database", `CREATE DATABASE pr1_probe_db`],
    ["make itself a superuser", `ALTER ROLE CURRENT_USER SUPERUSER`],
    ["give itself role creation", `ALTER ROLE CURRENT_USER CREATEROLE`],
    ["disable the audit-log triggers", `ALTER TABLE audit_logs DISABLE TRIGGER ALL`],
    ["disable the sales invoice guard", `ALTER TABLE sales_invoices DISABLE TRIGGER sales_invoices_guard`],
    ["switch triggers off for the session", `SET session_replication_role = replica`],
    ["drop a table", `DROP TABLE appointments`],
    ["drop a guard function", `DROP FUNCTION sales_invoices_guard()`],
    ["replace a guard function", `CREATE OR REPLACE FUNCTION teams_no_delete() RETURNS trigger AS $$ BEGIN RETURN OLD; END $$ LANGUAGE plpgsql`],
    ["alter a table", `ALTER TABLE users ADD COLUMN pr1_probe int`],
    ["create a table", `CREATE TABLE public.pr1_probe (id int)`],
    ["create a temporary table (R-1: it would shadow a table a guard reads)", `CREATE TEMP TABLE pr1_probe_tmp (id int)`],
    ["create a table in the temporary schema", `CREATE TABLE pg_temp.pr1_probe_tmp (id int)`],
    ["create a schema (or an extension) in the database", `CREATE SCHEMA pr1_probe`],
    ["read the migration history", `SELECT 1 FROM _prisma_migrations LIMIT 1`],
    ["rewrite the migration history", `UPDATE _prisma_migrations SET checksum = checksum`],
    ["read server files", `SELECT pg_read_file('postgresql.conf')`],
    ["run a program", `COPY (SELECT 1) TO PROGRAM 'true'`],
    ["grant itself the migration history", `GRANT SELECT ON _prisma_migrations TO CURRENT_USER`],
  ])("cannot %s", async (_what, sql) => {
    await expect(asRuntime(sql)).rejects.toThrow(DENIED);
  });

  it("cannot truncate the audit log, even with the test-only bypass setting", async () => {
    await expect(
      runtime.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(`SELECT set_config('ims.allow_audit_truncate', 'on', true)`);
        await tx.$executeRawUnsafe(`TRUNCATE audit_logs`);
      }),
    ).rejects.toThrow(DENIED);
  });

  it("is still stopped by the guard triggers (they run, and it cannot remove them)", async () => {
    const id = `pr1_${randomBytes(6).toString("hex")}`;
    await runtime.$executeRawUnsafe(`INSERT INTO teams (id, name, "updatedAt") VALUES ($1, 'PR1 probe', now())`, id);
    await expect(runtime.$executeRawUnsafe(`DELETE FROM teams WHERE id = $1`, id)).rejects.toThrow(/cannot be deleted|teams/i);
    expect((await runtime.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM teams WHERE id = $1`, id))[0]!.n).toBe(1);
  });
});

describe("the guard trigger functions (R-1)", () => {
  it("all search public before pg_temp, so a temporary table can never stand in for a real one", async () => {
    const fns = await admin.$queryRawUnsafe<{ name: string; config: string[] | null; definer: boolean }[]>(`
      SELECT p.proname AS name, p.proconfig AS config, p.prosecdef AS definer
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prorettype = 'trigger'::regtype
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`);
    expect(fns.length).toBeGreaterThan(25);
    expect(fns.filter((f) => !(f.config ?? []).includes("search_path=public, pg_temp")).map((f) => f.name)).toEqual([]);
    // Still run as the caller: no new privilege path was created.
    expect(fns.filter((f) => f.definer).map((f) => f.name)).toEqual([]);
  });
});

describe("normal operations work for the runtime role", () => {
  it("reads, inserts, updates and deletes rows in a transaction, uses sequences, functions and advisory locks", async () => {
    const out = await runtime.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended('pr1-probe', 0))`);
      const [seq] = await tx.$queryRawUnsafe<{ n: bigint }[]>(`SELECT nextval(pg_get_serial_sequence('appointments', 'number')) AS n`);
      const key = `pr1-${randomBytes(6).toString("hex")}`;
      await tx.$executeRawUnsafe(`INSERT INTO document_sequences (key, "lastNumber") VALUES ($1, 1) ON CONFLICT (key) DO UPDATE SET "lastNumber" = document_sequences."lastNumber" + 1`, key);
      await tx.$executeRawUnsafe(`UPDATE document_sequences SET "lastNumber" = "lastNumber" + 1 WHERE key = $1`, key);
      const [row] = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT "lastNumber" AS n FROM document_sequences WHERE key = $1`, key);
      await tx.$executeRawUnsafe(`DELETE FROM document_sequences WHERE key = $1`, key);
      const [trgm] = await tx.$queryRawUnsafe<{ s: number }[]>(`SELECT similarity('installation', 'instalation') AS s`);
      return { seq: Number(seq!.n), counter: row!.n, trgm: trgm!.s };
    });
    expect(out.seq).toBeGreaterThan(0);
    expect(out.counter).toBe(2);
    expect(out.trgm).toBeGreaterThan(0);
  });

  it("gets the same grants on tables that later migrations create (default privileges)", async () => {
    await admin.$executeRawUnsafe(`CREATE TABLE public.pr1_later_migration (id serial PRIMARY KEY, v text)`);
    try {
      await runtime.$executeRawUnsafe(`INSERT INTO pr1_later_migration (v) VALUES ('x')`);
      expect((await runtime.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pr1_later_migration`))[0]!.n).toBe(1);
      await expect(asRuntime(`DROP TABLE pr1_later_migration`)).rejects.toThrow(DENIED);
    } finally {
      await admin.$executeRawUnsafe(`DROP TABLE public.pr1_later_migration`);
    }
  });
});
