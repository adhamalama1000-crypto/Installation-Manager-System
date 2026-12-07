/**
 * P0 backups against the real PostgreSQL tools and the disposable test database
 * (TEST_DATABASE_URL, checked by tests/test-database-guard.ts). pg_dump only reads the database;
 * everything is written to a temporary folder. Uses pg_dump / pg_restore from PATH (or
 * /usr/lib/postgresql/<version>/bin). Without them this file fails in CI and is reported as
 * skipped elsewhere; it is never silently passed.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listGenerations, pgEnv, runBackup, verifyGeneration, type BackupOptions } from "../../scripts/backup";

function findTool(name: string): string | null {
  try {
    return execFileSync("sh", ["-c", `command -v ${name} || ls -1 /usr/lib/postgresql/*/bin/${name} 2>/dev/null | sort -V | tail -1`], { encoding: "utf8" }).trim().split("\n").pop() || null;
  } catch {
    return null;
  }
}

const pgDump = findTool("pg_dump");
const pgRestore = findTool("pg_restore");
const missing = !pgDump || !pgRestore;
if (missing && process.env.CI) throw new Error("pg_dump and pg_restore are required for the backup integration tests in CI.");
if (missing) console.warn("SKIPPED: pg_dump / pg_restore not found; the real-tool backup tests did not run.");

const url = process.env.DATABASE_URL!; // the guarded test database (tests/setup-env.ts)
let tmp: string;
const opts = (over: Partial<BackupOptions> = {}): BackupOptions => ({
  root: path.join(tmp, "backups"),
  uploadDir: path.join(tmp, "uploads"),
  reason: "before-migrate",
  dump: { command: pgDump!, args: ["-Fc"], env: pgEnv(url) },
  restore: { command: pgRestore!, args: [] },
  migrationVersion: async () => {
    const { PrismaClient } = await import("@prisma/client");
    const db = new PrismaClient({ log: [] });
    try {
      const rows = await db.$queryRawUnsafe<{ name: string }[]>(`SELECT migration_name AS name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY finished_at DESC, migration_name DESC LIMIT 1`);
      return rows[0]?.name ?? null;
    } finally {
      await db.$disconnect();
    }
  },
  ...over,
});

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "orvip real backup "));
  await fs.mkdir(path.join(tmp, "uploads", "2026", "11"), { recursive: true });
  await fs.writeFile(path.join(tmp, "uploads", "2026", "11", "photo one.jpg"), Buffer.alloc(5000, 3));
});
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe.skipIf(missing)("backups with the real pg_dump / pg_restore", () => {
  it("creates a verified generation of the test database, with the latest migration recorded", async () => {
    const r = await runBackup(opts());
    const migrations = (await fs.readdir(path.resolve(__dirname, "../../prisma/migrations"))).filter((n) => /^\d{14}_/.test(n)).sort();
    expect(r.manifest.database.latestMigration).toBe(migrations[migrations.length - 1]);
    expect(r.manifest.database.tocEntries).toBeGreaterThan(100);
    expect(r.manifest.uploads.count).toBe(1);
    expect(await verifyGeneration((await listGenerations(opts().root))[0]!)).toEqual([]);
    // The dump really contains the schema and data of the application's tables.
    const toc = execFileSync(pgRestore!, ["--list", path.join(r.dir, "database.dump")], { encoding: "utf8" });
    expect(toc).toMatch(/TABLE public users /);
    expect(toc).toMatch(/TABLE DATA public appointments /);
  });

  it("a real dump whose end is missing passes pg_restore --list but is refused by the full read", async () => {
    const full = path.join(tmp, "full.dump");
    execFileSync(pgDump!, ["-Fc", "-f", full], { env: { ...process.env, ...pgEnv(url) } });
    const size = (await fs.stat(full)).size;
    const cut = path.join(tmp, "cut.dump");
    await fs.writeFile(cut, (await fs.readFile(full)).subarray(0, size - 100));
    // --list alone is not enough:
    expect(() => execFileSync(pgRestore!, ["--list", cut], { stdio: "ignore" })).not.toThrow();
    // ...the backup's full read catches it (dump "command" replays the cut file).
    const replay = { command: process.execPath, args: ["-e", `process.stdout.write(require("fs").readFileSync(${JSON.stringify(cut)}))`] };
    await expect(runBackup(opts({ root: path.join(tmp, "backups-cut"), dump: replay }))).rejects.toThrow(/could not read the whole dump/);
    expect((await fs.readdir(path.join(tmp, "backups-cut", "generations"))).length).toBe(0);
  });

  it("a wrong password fails the backup, and the message does not contain it", async () => {
    const bad = new URL(url);
    bad.password = "WrongPassword123";
    let message = "";
    try {
      await runBackup(opts({ root: path.join(tmp, "backups-bad"), dump: { command: pgDump!, args: ["-Fc"], env: pgEnv(bad.toString()) } }));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/pg_dump failed/);
    expect(message).not.toContain("WrongPassword123");
  });
});
