/**
 * Review blocker B2: CREATEROLE is only trusted on PostgreSQL 16+, where it no longer lets a role
 * give itself built-in roles such as pg_execute_server_program. The guard is checked here with
 * fixed server version numbers (deterministic, no database), and provisioning is shown to change
 * nothing before the guard has passed. The README's developer setup is checked for the
 * least-privilege split (ims: CREATEDB only; ims_test: CREATEROLE, owns only the test database).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { MIN_CREATEROLE_SERVER_VERSION, provisionRuntimeRole, requireRoleCreation, roleCreationRefusal } from "../../scripts/db-roles";

const PG14 = 140012;
const PG15 = 150007;
const PG16 = 160004;
const PG17 = 170000;
const developer = { superuser: false, createRole: true, ownsDatabase: true };

describe("roleCreationRefusal (CREATEROLE only on PostgreSQL 16+)", () => {
  it("rejects a non-superuser CREATEROLE role on PostgreSQL 14 and 15, explaining why and what is needed", () => {
    for (const serverVersionNum of [PG14, PG15, 159999]) {
      const refusal = roleCreationRefusal({ ...developer, serverVersionNum }, { requireOwner: true });
      expect(refusal).toMatch(/PostgreSQL 16 or later/);
      expect(refusal).toMatch(/pg_execute_server_program/);
      expect(refusal).toMatch(/superuser/);
      expect(refusal).toContain(String(serverVersionNum));
    }
  });

  it("accepts a non-superuser CREATEROLE role on PostgreSQL 16 and later", () => {
    expect(MIN_CREATEROLE_SERVER_VERSION).toBe(160000);
    for (const serverVersionNum of [160000, PG16, PG17]) {
      expect(roleCreationRefusal({ ...developer, serverVersionNum }, { requireOwner: true })).toBeNull();
    }
  });

  it("keeps the superuser exception on every version (the bundled database's bootstrap role)", () => {
    for (const serverVersionNum of [PG14, PG15, PG16]) {
      expect(roleCreationRefusal({ superuser: true, createRole: false, ownsDatabase: false, serverVersionNum }, { requireOwner: true })).toBeNull();
    }
  });

  it("rejects a role without CREATEROLE, a non-owner when ownership is required, and an unknown version", () => {
    expect(roleCreationRefusal({ ...developer, createRole: false, serverVersionNum: PG16 })).toMatch(/CREATEROLE/);
    expect(roleCreationRefusal({ ...developer, ownsDatabase: false, serverVersionNum: PG16 }, { requireOwner: true })).toMatch(/own the database/);
    expect(roleCreationRefusal({ ...developer, ownsDatabase: false, serverVersionNum: PG16 })).toBeNull(); // tests only need role creation
    expect(roleCreationRefusal({ ...developer, serverVersionNum: Number.NaN })).toMatch(/PostgreSQL 16/);
  });
});

/** A stand-in PrismaClient that answers the provisioner's first (read-only) query and records every statement. */
function recordingClient(identity: Record<string, unknown>) {
  const queries: string[] = [];
  const mutations: string[] = [];
  const tx = {
    $queryRawUnsafe: async (sql: string) => {
      queries.push(sql);
      if (/current_setting\('server_version_num'\)/.test(sql)) return [{ owner: "ims_test", database: "installation_manager_test", createDb: false, ...identity }];
      if (/count\(\*\)::int AS n FROM pg_roles/.test(sql)) return [{ n: 0 }];
      return [];
    },
    $executeRawUnsafe: async (sql: string) => {
      mutations.push(sql);
      return 0;
    },
  };
  const client = { $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx), $queryRawUnsafe: tx.$queryRawUnsafe } as unknown as PrismaClient;
  return { client, queries, mutations };
}

describe("provisionRuntimeRole checks the server version before changing anything", () => {
  const password = "A".repeat(20) + "b".repeat(20);

  it.each([
    ["PostgreSQL 14", PG14],
    ["PostgreSQL 15", PG15],
  ])("on %s, a non-superuser owner with CREATEROLE is refused after one read-only query and no mutation", async (_v, serverVersionNum) => {
    const { client, queries, mutations } = recordingClient({ ...developer, serverVersionNum });
    await expect(provisionRuntimeRole(client, { role: "ims_app_x", password })).rejects.toThrow(/PostgreSQL 16 or later/);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/^\s*SELECT/);
    expect(mutations).toEqual([]);
  });

  it("on PostgreSQL 16 the same role passes the guard (its first change is CREATE ROLE)", async () => {
    const { client, mutations } = recordingClient({ ...developer, serverVersionNum: PG16 });
    await provisionRuntimeRole(client, { role: "ims_app_x", password }).catch(() => undefined); // the stand-in cannot finish
    expect(mutations[0]).toBe('CREATE ROLE "ims_app_x" LOGIN');
  });

  it("a superuser passes the guard on PostgreSQL 14 (the superuser exception)", async () => {
    const { client, mutations } = recordingClient({ superuser: true, createRole: true, ownsDatabase: true, serverVersionNum: PG14 });
    await provisionRuntimeRole(client, { role: "ims_app_x", password }).catch(() => undefined);
    expect(mutations[0]).toBe('CREATE ROLE "ims_app_x" LOGIN');
  });

  it("requireRoleCreation (used by the tests) applies the same guard", async () => {
    await expect(requireRoleCreation(recordingClient({ ...developer, serverVersionNum: PG15 }).client)).rejects.toThrow(/PostgreSQL 16 or later/);
    await expect(requireRoleCreation(recordingClient({ ...developer, serverVersionNum: PG16 }).client)).resolves.toBeUndefined();
    await expect(requireRoleCreation(recordingClient({ ...developer, createRole: false, superuser: true, serverVersionNum: PG14 }).client)).resolves.toBeUndefined();
  });
});

describe("README developer database setup (least privilege)", () => {
  const readme = fs.readFileSync(path.resolve(__dirname, "../../README.md"), "utf8");
  const section = readme.slice(readme.indexOf("Using your own PostgreSQL instead of Docker"), readme.indexOf("Useful scripts:"));
  const createRole = (name: string) => section.match(new RegExp(`^CREATE ROLE ${name} WITH ([^;]*);`, "m"))?.[1] ?? "";

  it("gives ims CREATEDB only, and CREATEROLE only to the separate test role", () => {
    expect(createRole("ims")).toMatch(/\bCREATEDB\b/);
    expect(createRole("ims")).not.toMatch(/CREATEROLE|SUPERUSER|REPLICATION|BYPASSRLS/);
    expect(createRole("ims_test")).toMatch(/\bCREATEROLE\b/);
    expect(createRole("ims_test")).not.toMatch(/CREATEDB|SUPERUSER|REPLICATION|BYPASSRLS/);
  });

  it("makes ims_test own only the test database, and uses it only for TEST_DATABASE_URL", () => {
    expect(section).toMatch(/^CREATE DATABASE installation_manager OWNER ims;$/m);
    expect(section).toMatch(/^CREATE DATABASE installation_manager_test OWNER ims_test;$/m);
    expect(section).toMatch(/^DATABASE_URL="postgresql:\/\/ims:[^"]*\/installation_manager\?/m);
    expect(section).toMatch(/^TEST_DATABASE_URL="postgresql:\/\/ims_test:[^"]*\/installation_manager_test\?/m);
    expect(section).toMatch(/PostgreSQL 16/);
  });
});
