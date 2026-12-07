/**
 * P0 backups (scripts/backup.ts). Stand-in pg_dump / pg_restore / docker programs (small Node
 * scripts in a temporary folder) make every failure reproducible without a database; the real
 * PostgreSQL tools are exercised in tests/integration/backup-real-pg.test.ts. Every test works
 * in its own temporary folder (with spaces in its path) and never touches real data.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BackupBusyError,
  BackupFailedError,
  acquireLock,
  applyRetention,
  backupStatus,
  estimateDump,
  reserveFor,
  statfsSpace,
  generationsDir,
  listGenerations,
  optionsFromEnv,
  pgEnv,
  runBackup,
  verifyGeneration,
  type BackupOptions,
} from "../../scripts/backup";

let tmp: string;
let root: string;
let uploads: string;
let fakes: string;

/** A fake custom-format dump: the signature, some bytes, and an END marker the fake pg_restore checks for. */
const DUMP = Buffer.concat([Buffer.from("PGDMP"), Buffer.from("x".repeat(4096)), Buffer.from("END")]);

const FAKE_DUMP = `
const fs = require("node:fs");
const mode = process.env.FAKE_DUMP || "ok";
if (process.env.FAKE_ARGS_FILE) fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify({ argv: process.argv.slice(2), password: process.env.PGPASSWORD || null }));
if (mode === "fail") { process.stderr.write("pg_dump: error: connection to postgresql://ims:TopSecret99@db failed\\n"); process.exit(2); }
if (mode === "empty") process.exit(0);
const dump = fs.readFileSync(process.env.FAKE_DUMP_FILE);
process.stdout.write(mode === "truncated" ? dump.subarray(0, dump.length - 3) : dump);
`;
const FAKE_RESTORE = `
const args = process.argv.slice(2);
const chunks = []; process.stdin.on("data", (c) => chunks.push(c)); process.stdin.on("end", () => {
  const data = Buffer.concat(chunks);
  if (process.env.FAKE_RESTORE === "fail-list" && args.includes("--list")) { process.stderr.write("pg_restore: error: input file does not appear to be a valid archive\\n"); process.exit(1); }
  if (data.subarray(0, 5).toString() !== "PGDMP") { process.stderr.write("pg_restore: error: not an archive\\n"); process.exit(1); }
  if (args.includes("--list")) { process.stdout.write(";\\n; Archive created at now\\n;     Format: CUSTOM\\n;\\n1; 2615 1 TABLE public users ims\\n2; 2615 2 TABLE DATA public users ims\\n"); process.exit(0); }
  if (data.subarray(data.length - 3).toString() !== "END") { process.stderr.write("pg_restore: error: could not read from input file: end of file\\n"); process.exit(1); }
  process.stdout.write("-- SQL\\n"); process.exit(0);
});
`;
/** A fake docker CLI: "compose -p P exec -T db pg_dump|pg_restore ..." runs the fakes above. */
const FAKE_DOCKER = `
const { spawnSync } = require("node:child_process");
const a = process.argv.slice(2);
const i = a.indexOf("db");
if (a[0] !== "compose" || a[1] !== "-p" || a[3] !== "exec" || a[4] !== "-T" || i !== 5) { process.stderr.write("unexpected docker arguments\\n"); process.exit(9); }
if (process.env.FAKE_ARGS_FILE) require("node:fs").writeFileSync(process.env.FAKE_ARGS_FILE + ".docker", JSON.stringify(a));
const tool = a[i + 1] === "pg_dump" ? "${"${DUMP}"}" : "${"${RESTORE}"}";
const r = spawnSync(process.execPath, [tool, ...a.slice(i + 2)], { stdio: "inherit", env: process.env });
process.exit(r.status === null ? 1 : r.status);
`;

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function makeExecutable(name: string, body: string): Promise<string> {
  const file = path.join(fakes, `${name}.cjs`);
  await fs.writeFile(file, body);
  return file;
}

function options(over: Partial<BackupOptions> = {}): BackupOptions {
  return {
    root,
    uploadDir: uploads,
    reason: "manual",
    dump: { command: process.execPath, args: [path.join(fakes, "pg_dump.cjs")], env: { FAKE_DUMP_FILE: path.join(fakes, "fixture.dump") } },
    restore: { command: process.execPath, args: [path.join(fakes, "pg_restore.cjs")] },
    migrationVersion: async () => "20261127090000_guard_functions_search_path",
    app: { version: "0.1.0", commit: "abc123" },
    timeoutMs: 30_000,
    // Deterministic: plenty of space (the real statfs is tested on its own below).
    diskSpace: async () => ({ free: 10 ** 12, total: 2 * 10 ** 12 }),
    ...over,
  };
}

let clock = Date.parse("2026-11-30T10:00:00Z");
const nextNow = () => () => new Date((clock += 1000));

async function addUpload(rel: string, content: string | Buffer) {
  const file = path.join(uploads, ...rel.split("/"));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

const exists = (p: string) => fs.stat(p).then(() => true, () => false);
const managed = async () => (await fs.readdir(generationsDir(root)).catch(() => [] as string[])).sort();

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "orvip backup test "));
  root = path.join(tmp, "OR VIP", ".orvip", "backups");
  uploads = path.join(tmp, "OR VIP", "storage", "uploads");
  fakes = path.join(tmp, "fake tools");
  await fs.mkdir(fakes, { recursive: true });
  await fs.writeFile(path.join(fakes, "fixture.dump"), DUMP);
  await makeExecutable("pg_dump", FAKE_DUMP);
  await makeExecutable("pg_restore", FAKE_RESTORE);
  await addUpload("2026/11/7f3c.jpg", Buffer.from("jpeg-bytes"));
  await addUpload("2026/11/soft-deleted record.png", "kept even though its row is soft-deleted");
  await addUpload("2025/01/a.mp4", Buffer.alloc(70_000, 7));
  for (const k of ["FAKE_DUMP", "FAKE_RESTORE", "FAKE_ARGS_FILE"]) delete process.env[k];
});

afterEach(async () => {
  for (const k of ["FAKE_DUMP", "FAKE_RESTORE", "FAKE_ARGS_FILE"]) delete process.env[k];
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("a successful backup", () => {
  it("is one verified generation: dump, every upload (soft-deleted ones included) and a complete manifest", async () => {
    const r = await runBackup(options({ now: nextNow() }));
    expect(r.id).toMatch(/^\d{8}-\d{6}-manual$/);
    expect(await managed()).toEqual([r.id]);
    const m = JSON.parse(await fs.readFile(path.join(r.dir, "manifest.json"), "utf8"));
    expect(m).toMatchObject({ format: 1, id: r.id, reason: "manual", status: "complete", app: { version: "0.1.0", commit: "abc123" } });
    expect(m.database).toEqual({ file: "database.dump", bytes: DUMP.length, sha256: sha(DUMP), tocEntries: 2, latestMigration: "20261127090000_guard_functions_search_path" });
    expect(m.uploads.files.map((f: { path: string }) => f.path)).toEqual(["2025/01/a.mp4", "2026/11/7f3c.jpg", "2026/11/soft-deleted record.png"]);
    expect(m.uploads).toMatchObject({ present: true, count: 3, bytes: 70_000 + 10 + 40, vanished: 0, skipped: [] });
    expect(Date.parse(m.completedAt)).toBeGreaterThanOrEqual(Date.parse(m.startedAt));
    // The copy has the same structure and bytes, and verification agrees.
    expect(await fs.readFile(path.join(r.dir, "uploads", "2026", "11", "soft-deleted record.png"), "utf8")).toBe("kept even though its row is soft-deleted");
    const [g] = await listGenerations(root);
    expect(await verifyGeneration(g!)).toEqual([]);
    // No temporary names, no lock, a recorded result.
    const names = await fs.readdir(r.dir, { recursive: true });
    expect(names.filter((n) => String(n).endsWith(".partial"))).toEqual([]);
    expect(await exists(path.join(root, "backup.lock"))).toBe(false);
    expect((await backupStatus(root)).last).toMatchObject({ status: "ok", id: r.id });
  });

  it("bundled database: the docker command line runs pg_dump and pg_restore inside the db container", async () => {
    const docker = await makeExecutable("docker", FAKE_DOCKER.replace("${DUMP}", path.join(fakes, "pg_dump.cjs").replace(/\\/g, "\\\\")).replace("${RESTORE}", path.join(fakes, "pg_restore.cjs").replace(/\\/g, "\\\\")));
    process.env.FAKE_ARGS_FILE = path.join(tmp, "args.json");
    const env = { ORVIP_BACKUP_MODE: "docker", ORVIP_BACKUP_DOCKER: process.execPath, ORVIP_BACKUP_COMPOSE_PROJECT: "or vip", ORVIP_BACKUP_DB_USER: "ims", ORVIP_BACKUP_DB_NAME: "installation_manager", ORVIP_BACKUP_ROOT: root, ORVIP_BACKUP_UPLOAD_DIR: uploads, ORVIP_BACKUP_REASON: "before-migrate" };
    Object.assign(process.env, env);
    try {
      const o = optionsFromEnv();
      expect(o.dump.args).toEqual(["compose", "-p", "or vip", "exec", "-T", "db", "pg_dump", "-U", "ims", "-d", "installation_manager", "-Fc"]);
      expect(o.restore.args).toEqual(["compose", "-p", "or vip", "exec", "-T", "db", "pg_restore"]);
      // Run it through the fake docker CLI (node <fake docker> compose ...).
      const r = await runBackup({ ...o, dump: { command: process.execPath, args: [docker, ...o.dump.args], env: { FAKE_DUMP_FILE: path.join(fakes, "fixture.dump") } }, restore: { command: process.execPath, args: [docker, ...o.restore.args] }, now: nextNow() });
      expect(r.id).toMatch(/-before-migrate$/);
      expect(r.manifest.database.sha256).toBe(sha(DUMP));
    } finally {
      for (const k of Object.keys(env)) delete process.env[k];
    }
  });

  it("external database: the password reaches pg_dump only through PGPASSWORD, never its arguments", async () => {
    expect(pgEnv("postgresql://ims%40x:p%40ss%3Aw0rd@db.example.com:6543/installation_manager?schema=public&sslmode=require")).toEqual({
      PGHOST: "db.example.com", PGPORT: "6543", PGUSER: "ims@x", PGPASSWORD: "p@ss:w0rd", PGDATABASE: "installation_manager", PGSSLMODE: "require",
    });
    expect(pgEnv("postgresql://u:p@localhost/installation_manager_test/extra?host=/var/run/postgresql")).toMatchObject({ PGHOST: "/var/run/postgresql", PGDATABASE: "installation_manager_test" });
    const env = { ORVIP_BACKUP_MODE: "external", ORVIP_BACKUP_PG_DUMP: "/opt/pg/pg_dump", ORVIP_BACKUP_PG_RESTORE: "/opt/pg/pg_restore", ORVIP_BACKUP_DB_URL: "postgresql://ims:TopSecret99@localhost:5432/installation_manager", ORVIP_BACKUP_ROOT: root, ORVIP_BACKUP_UPLOAD_DIR: uploads };
    Object.assign(process.env, env);
    try {
      const o = optionsFromEnv();
      expect(o.dump.command).toBe("/opt/pg/pg_dump");
      expect(o.dump.args).toEqual(["-Fc"]);
      expect(JSON.stringify(o.dump.args)).not.toContain("TopSecret99");
      expect(o.dump.env?.PGPASSWORD).toBe("TopSecret99");
    } finally {
      for (const k of Object.keys(env)) delete process.env[k];
    }
    process.env.FAKE_ARGS_FILE = path.join(tmp, "args.json");
    await runBackup(options({ now: nextNow(), dump: { ...options().dump, env: { ...options().dump.env, ...pgEnv("postgresql://ims:TopSecret99@localhost:5432/installation_manager") } } }));
    const seen = JSON.parse(await fs.readFile(process.env.FAKE_ARGS_FILE, "utf8"));
    expect(JSON.stringify(seen.argv)).not.toContain("TopSecret99");
    expect(seen.password).toBe("TopSecret99");
  });

  it("works when the uploads folder does not exist yet (a new installation), and says so", async () => {
    await fs.rm(uploads, { recursive: true });
    const r = await runBackup(options({ now: nextNow() }));
    expect(r.manifest.uploads).toMatchObject({ present: false, count: 0 });
    expect(r.manifest.warnings.join(" ")).toMatch(/uploads folder does not exist/);
  });
});

describe("failures never produce a backup, and leave earlier ones intact", () => {
  let good: string;
  beforeEach(async () => {
    good = (await runBackup(options({ now: nextNow() }))).id;
  });

  async function expectFailure(o: BackupOptions, message: RegExp) {
    await expect(runBackup(o)).rejects.toThrow(message);
    // Only the earlier generation remains, it still verifies, nothing temporary is left, the lock is released.
    expect(await managed()).toEqual([good]);
    const [g] = await listGenerations(root);
    expect(await verifyGeneration(g!)).toEqual([]);
    expect(await exists(path.join(root, "backup.lock"))).toBe(false);
    const status = await backupStatus(root);
    expect(status.last?.status).toBe("failed");
    expect(status.latest?.id).toBe(good);
    return status.last!;
  }

  it("missing pg_dump", async () => {
    await expectFailure(options({ now: nextNow(), dump: { command: path.join(tmp, "no such", "pg_dump"), args: ["-Fc"] } }), /was not found/);
  });

  it("pg_dump fails (and its error text is shown without the password)", async () => {
    process.env.FAKE_DUMP = "fail";
    const last = await expectFailure(options({ now: nextNow() }), /pg_dump failed \(exit 2\)/);
    expect(last.error).toContain("postgresql://ims:****@db");
    expect(last.error).not.toContain("TopSecret99");
  });

  it("pg_dump writes nothing (empty dump)", async () => {
    process.env.FAKE_DUMP = "empty";
    await expectFailure(options({ now: nextNow() }), /empty dump/);
  });

  it("a truncated dump that pg_restore --list would accept is caught by the full read", async () => {
    process.env.FAKE_DUMP = "truncated";
    await expectFailure(options({ now: nextNow() }), /pg_restore could not read the whole dump/);
  });

  it("pg_restore --list rejects the dump", async () => {
    process.env.FAKE_RESTORE = "fail-list";
    await expectFailure(options({ now: nextNow() }), /pg_restore --list rejected the dump/);
  });

  it("the dump on disk differs from what pg_dump wrote (SHA-256 mismatch)", async () => {
    await expectFailure(options({ now: nextNow(), hooks: { afterDump: async (f) => fs.appendFile(f, "corruption") } }), /SHA-256 mismatch/);
  });

  it("an upload cannot be copied", async () => {
    const hooks = { beforeUploadCopy: async (_s: string, rel: string) => { if (rel.endsWith("7f3c.jpg")) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }); } };
    await expectFailure(options({ now: nextNow(), hooks }), /upload 2026\/11\/7f3c\.jpg could not be copied/);
  });

  it("an upload's copy differs from the original (SHA-256 mismatch)", async () => {
    const hooks = { afterUploadCopy: async (dest: string, rel: string) => { if (rel.endsWith(".mp4")) await fs.appendFile(dest, "x"); } };
    await expectFailure(options({ now: nextNow(), hooks }), /copy of 2025\/01\/a\.mp4 does not match/);
  });

  it("an upload that keeps changing while it is copied", async () => {
    const hooks = { beforeUploadCopy: async (src: string, rel: string) => { if (rel.endsWith(".mp4")) await fs.appendFile(src, "more"); } };
    await expectFailure(options({ now: nextNow(), hooks }), /kept changing while it was copied/);
  });

  it("interrupted at the last moment (before the generation is renamed into place)", async () => {
    await expectFailure(options({ now: nextNow(), hooks: { beforeFinalize: async () => { throw new Error("power cut"); } } }), /power cut/);
  });

  it("a pg_dump that never finishes times out", async () => {
    const hang = await makeExecutable("hang", "setInterval(() => {}, 1000);");
    await expectFailure(options({ now: nextNow(), timeoutMs: 800, dump: { command: process.execPath, args: [hang] } }), /did not finish within/);
  });
});

describe("robustness", () => {
  it("a source file changed once during its copy is copied again and backed up correctly", async () => {
    const hooks = { beforeUploadCopy: async (src: string, rel: string, attempt: number) => { if (rel.endsWith("7f3c.jpg") && attempt === 0) await fs.appendFile(src, "+late write"); } };
    const r = await runBackup(options({ now: nextNow(), hooks }));
    expect(await fs.readFile(path.join(r.dir, "uploads", "2026", "11", "7f3c.jpg"), "utf8")).toBe("jpeg-bytes+late write");
    expect(await verifyGeneration((await listGenerations(root))[0]!)).toEqual([]);
  });

  it("leftovers of an interrupted earlier run are removed; anything outside the naming scheme is not", async () => {
    await fs.mkdir(path.join(generationsDir(root), ".incomplete-20261129-010000-scheduled", "uploads"), { recursive: true });
    await fs.writeFile(path.join(generationsDir(root), ".incomplete-20261129-010000-scheduled", "database.dump.partial"), "half");
    await fs.mkdir(path.join(generationsDir(root), "my own folder"), { recursive: true });
    await fs.writeFile(path.join(root, "before-migrate-20261101-120000.dump"), "legacy launcher backup");
    const r = await runBackup(options({ now: nextNow() }));
    expect(await managed()).toEqual([r.id, "my own folder"].sort());
    expect(await fs.readFile(path.join(root, "before-migrate-20261101-120000.dump"), "utf8")).toBe("legacy launcher backup");
  });

  it("two backups at once: the second is refused while the first runs", async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => (releaseFirst = r));
    const first = runBackup(options({ now: nextNow(), hooks: { beforeFinalize: () => gate } }));
    await new Promise((r) => setTimeout(r, 300));
    await expect(runBackup(options({ now: nextNow() }))).rejects.toBeInstanceOf(BackupBusyError);
    releaseFirst();
    await first;
    expect((await managed()).length).toBe(1);
  });

  it("a lock left by a process that no longer runs is taken over; a live one is not", async () => {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, "backup.lock"), JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), startedAt: new Date().toISOString() }));
    const release = await acquireLock(root);
    await expect(acquireLock(root)).rejects.toBeInstanceOf(BackupBusyError); // held by this (live) process
    await release();
    expect(await exists(path.join(root, "backup.lock"))).toBe(false);
  });
});

describe("retention", () => {
  it("keeps the newest N complete generations; never a broken one, the newest, or anything unmanaged", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await runBackup(options({ now: nextNow(), keep: 10 }))).id);
    // A generation whose manifest is unreadable (corrupted): kept and reported, never counted or deleted.
    await fs.writeFile(path.join(generationsDir(root), ids[0]!, "manifest.json"), "{ not json");
    await fs.mkdir(path.join(generationsDir(root), "notes"), { recursive: true });
    const r = await runBackup(options({ now: nextNow(), keep: 3 }));
    // Complete ones: ids[1..4] + r.id = 5 -> keep 3 newest (r.id, ids[4], ids[3]); delete ids[1], ids[2].
    expect(r.deleted.sort()).toEqual([ids[1], ids[2]].sort());
    expect(await managed()).toEqual([ids[0], ids[3], ids[4], r.id, "notes"].sort());
    const status = await backupStatus(root);
    expect(status.unreadable).toEqual([ids[0]]);
    expect(status.complete).toBe(3);
    // keep is never below 1: the newest complete generation always stays.
    expect(await applyRetention(root, 0)).toEqual([ids[4], ids[3]]);
    expect((await listGenerations(root)).filter((g) => g.manifest).map((g) => g.id)).toEqual([r.id]);
  });

  it("a failed new backup deletes nothing", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await runBackup(options({ now: nextNow(), keep: 3 }))).id);
    process.env.FAKE_DUMP = "fail";
    await expect(runBackup(options({ now: nextNow(), keep: 1 }))).rejects.toBeInstanceOf(BackupFailedError);
    expect(await managed()).toEqual(ids.sort());
  });
});

describe("H-1: the order of backups survives a clock that goes back", () => {
  const T0 = Date.parse("2026-11-30T10:00:00Z");
  const at = (ms: number) => () => new Date(ms);

  it("a backup made with the clock years behind survives retention and is reported as the newest", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 14; i++) ids.push((await runBackup(options({ now: at(T0 + i * 3_600_000), keep: 14 }))).id);
    expect((await backupStatus(root)).latest).toMatchObject({ id: ids[13], sequence: 14 });

    // The clock is reset to 2019 (a dead CMOS battery): the new name sorts before every other.
    const back = await runBackup(options({ now: at(Date.parse("2019-01-01T00:00:00Z")), keep: 14 }));
    expect(back.id).toMatch(/^20190101-000000-manual$/);
    expect(back.manifest.sequence).toBe(15);
    expect(back.deleted).toEqual([ids[0]]); // the oldest by sequence, never the new one
    expect(back.deleted).not.toContain(back.id);
    expect(await exists(back.dir)).toBe(true);
    expect(back.manifest.warnings.join(" ")).toMatch(/clock .* is behind the newest backup/);

    // Status and the order use the sequence, not the name or the clock.
    const status = await backupStatus(root);
    expect(status.latest).toMatchObject({ id: back.id, sequence: 15 });
    expect((await listGenerations(root))[0]!.id).toBe(back.id);
    expect(status.complete).toBe(14);

    // A second backup with the clock still behind: the newer of the two is still preferred, and
    // retention removes the oldest by sequence (ids[1]), not either of the new ones.
    const back2 = await runBackup(options({ now: at(Date.parse("2019-01-01T00:05:00Z")), keep: 14 }));
    expect(back2.manifest.sequence).toBe(16);
    expect(back2.deleted).toEqual([ids[1]]);
    expect((await backupStatus(root)).latest?.id).toBe(back2.id);
    expect(await managed()).toEqual(expect.arrayContaining([back.id, back2.id]));
  });

  it("the sequence survives a restart, a deleted counter file and a counter file that is behind or ahead", async () => {
    const a = await runBackup(options({ now: at(T0) }));
    const b = await runBackup(options({ now: at(T0 + 1000) }));
    expect([a.manifest.sequence, b.manifest.sequence]).toEqual([1, 2]);
    await fs.rm(path.join(root, "sequence.json"));
    expect((await runBackup(options({ now: at(T0 + 2000) }))).manifest.sequence).toBe(3); // from the manifests
    await fs.writeFile(path.join(root, "sequence.json"), JSON.stringify({ last: 1 }));
    expect((await runBackup(options({ now: at(T0 + 3000) }))).manifest.sequence).toBe(4); // the manifests win (3 + 1)
    await fs.writeFile(path.join(root, "sequence.json"), JSON.stringify({ last: 40 }));
    expect((await runBackup(options({ now: at(T0 + 4000) }))).manifest.sequence).toBe(41); // never reused, even after deletions
    await fs.writeFile(path.join(root, "sequence.json"), "{ broken");
    expect((await runBackup(options({ now: at(T0 + 5000) }))).manifest.sequence).toBe(42);
  });

  it("identical timestamps and an existing folder with the same name never overwrite anything", async () => {
    const first = await runBackup(options({ now: at(T0) }));
    const firstManifest = await fs.readFile(path.join(first.dir, "manifest.json"), "utf8");
    const second = await runBackup(options({ now: at(T0) }));
    const third = await runBackup(options({ now: at(T0) }));
    expect([first.id, second.id, third.id]).toEqual(["20261130-100000-manual", "20261130-100000-manual-2", "20261130-100000-manual-3"]);
    expect([first.manifest.sequence, second.manifest.sequence, third.manifest.sequence]).toEqual([1, 2, 3]);
    expect(await fs.readFile(path.join(first.dir, "manifest.json"), "utf8")).toBe(firstManifest);
    for (const g of await listGenerations(root)) expect(await verifyGeneration(g)).toEqual([]);
    expect((await backupStatus(root)).latest?.id).toBe(third.id);
  });

  it("retention never deletes the generation it is protecting, even if it sorts as the oldest", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await runBackup(options({ now: at(T0 + i * 1000) }))).id);
    expect(await applyRetention(root, 1, ids[0])).toEqual([ids[1]]); // keeps ids[2] (newest) and ids[0] (protected)
    expect((await managed()).sort()).toEqual([ids[0], ids[2]].sort());
  });

  it("generations made before sequence numbers existed are ordered by completion time, and a new one comes after them", async () => {
    const legacy = await runBackup(options({ now: at(T0) }));
    const m = JSON.parse(await fs.readFile(path.join(legacy.dir, "manifest.json"), "utf8"));
    delete m.sequence;
    await fs.writeFile(path.join(legacy.dir, "manifest.json"), JSON.stringify(m));
    await fs.rm(path.join(root, "sequence.json"));
    const next = await runBackup(options({ now: at(Date.parse("2019-01-01T00:00:00Z")) }));
    expect(next.manifest.sequence).toBe(1);
    expect((await backupStatus(root)).latest?.id).toBe(next.id);
  });
});

describe("H-2: no backup without enough free disk space", () => {
  const GiB = 1024 ** 3;
  let existing: string;
  beforeEach(async () => {
    existing = (await runBackup(options({ now: nextNow() }))).id;
  });

  async function expectRefused(o: BackupOptions, message: RegExp) {
    await expect(runBackup(o)).rejects.toThrow(message);
    expect(await managed()).toEqual([existing]); // nothing added, nothing deleted to make room
    expect(await verifyGeneration((await listGenerations(root))[0]!)).toEqual([]);
    expect(await exists(path.join(root, "backup.lock"))).toBe(false);
    expect((await backupStatus(root)).last?.status).toBe("failed");
  }

  it("refuses before anything is written when the estimate does not fit (pg_dump is not even run)", async () => {
    process.env.FAKE_ARGS_FILE = path.join(tmp, "dump-ran.json");
    const copied: string[] = [];
    await expectRefused(
      options({ now: nextNow(), diskSpace: async () => ({ free: 3 * GiB, total: 100 * GiB }), hooks: { beforeUploadCopy: async (_s, rel) => void copied.push(rel) } }),
      /Not enough free disk space .* No backup was made and existing backups were not touched/,
    );
    expect(await exists(process.env.FAKE_ARGS_FILE)).toBe(false);
    expect(copied).toEqual([]);
  });

  it("refuses after the dump, before copying any upload, when the uploads no longer fit", async () => {
    let calls = 0;
    const copied: string[] = [];
    const diskSpace = async () => (++calls === 1 ? { free: 100 * GiB, total: 200 * GiB } : { free: 2 * GiB + 1000, total: 200 * GiB });
    await expectRefused(options({ now: nextNow(), diskSpace, reserveBytes: 2 * GiB, hooks: { beforeUploadCopy: async (_s, rel) => void copied.push(rel) } }), /the uploaded files need about/);
    expect(calls).toBe(2);
    expect(copied).toEqual([]);
  });

  it("refuses when the free space cannot be determined", async () => {
    await expectRefused(options({ now: nextNow(), diskSpace: async () => { throw new Error("EIO: statfs failed"); } }), /free disk space .* could not be determined, so no backup was made/);
  });

  it("the estimate is the dump estimate + every upload + overhead, and the reserve must stay free (exact boundary)", async () => {
    // The uploads from beforeEach: 70 000 + 10 + 40 bytes. Previous dump: DUMP.length bytes -> estimate 1.5x.
    const uploadsBytes = 70_050;
    const dump = Math.ceil(DUMP.length * 1.5);
    const needed = dump + uploadsBytes + Math.ceil((dump + uploadsBytes) * 0.1) + 64 * 1024 * 1024;
    const reserve = 5 * GiB;
    await expectRefused(options({ now: nextNow(), reserveBytes: reserve, diskSpace: async () => ({ free: needed + reserve - 1, total: 500 * GiB }) }), /Not enough free disk space/);
    const ok = await runBackup(options({ now: nextNow(), reserveBytes: reserve, diskSpace: async () => ({ free: needed + reserve, total: 500 * GiB }) }));
    expect(ok.manifest.space).toEqual({ free: needed + reserve, reserve, estimatedBytes: needed, dumpEstimate: dump, dumpEstimateSource: "previous-dump" });
  });

  it("uses the database's size on the server when it is known, and a default otherwise", async () => {
    expect(estimateDump(5 * GiB, 100)).toEqual({ bytes: 5 * GiB, source: "database-size" });
    expect(estimateDump(null, 1000)).toEqual({ bytes: 1500, source: "previous-dump" });
    expect(estimateDump(null, null)).toEqual({ bytes: GiB, source: "default" });
    const r = await runBackup(options({ now: nextNow(), databaseSize: async () => 123_456_789 }));
    expect(r.manifest.space).toMatchObject({ dumpEstimate: 123_456_789, dumpEstimateSource: "database-size" });
    // A failing size query falls back instead of failing the backup.
    const r2 = await runBackup(options({ now: nextNow(), databaseSize: async () => { throw new Error("no access"); } }));
    expect(r2.manifest.space.dumpEstimateSource).toBe("previous-dump");
  });

  it("checks the backup folder's own disk, not the uploads folder's (different filesystems)", async () => {
    const asked: string[] = [];
    const diskSpace = async (dir: string) => {
      asked.push(dir);
      return dir === root ? { free: 500 * GiB, total: 1000 * GiB } : { free: 0, total: 1 };
    };
    await runBackup(options({ now: nextNow(), diskSpace }));
    expect(asked.length).toBe(2);
    expect(new Set(asked)).toEqual(new Set([root]));
  });

  it("the real statfs reports the backup disk; on two different filesystems it reports each one", async () => {
    const here = await statfsSpace(tmp);
    expect(here.total).toBeGreaterThan(0);
    expect(here.free).toBeGreaterThanOrEqual(0);
    expect(reserveFor(here.total)).toBeGreaterThanOrEqual(2 * GiB);
    await expect(statfsSpace(path.join(tmp, "does not exist"))).rejects.toThrow();
    const other = "/dev/shm";
    const otherSpace = await statfsSpace(other).catch(() => null);
    if (otherSpace && otherSpace.total !== here.total) expect(otherSpace).not.toEqual(here);
  });

  it("the reserve is 2 GiB, or 5 % of the disk up to 20 GiB", () => {
    expect(reserveFor(10 * GiB)).toBe(2 * GiB);
    expect(reserveFor(200 * GiB)).toBe(10 * GiB);
    expect(reserveFor(4000 * GiB)).toBe(20 * GiB);
  });

  it("with the real statfs and enough space, a normal backup still works and records the check", async () => {
    const real = await statfsSpace(tmp);
    if (real.free - 200 * 1024 * 1024 < reserveFor(real.total)) {
      console.warn("SKIPPED: this machine's temporary disk is too full for the real-statfs backup test.");
      return;
    }
    const r = await runBackup(options({ now: nextNow(), diskSpace: undefined }));
    expect(r.manifest.space.reserve).toBe(reserveFor(real.total));
    expect(r.manifest.space.free).toBeGreaterThan(r.manifest.space.estimatedBytes);
    expect(await verifyGeneration((await listGenerations(root))[0]!)).toEqual([]);
  });
});
