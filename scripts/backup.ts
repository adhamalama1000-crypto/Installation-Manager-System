/**
 * Backups of an OR VIP installation: the database and the uploaded files, as one verified
 * "generation" (P0 backup work).
 *
 * A generation is a folder under <root>/generations/<id>/ holding
 *   database.dump   PostgreSQL custom-format dump (pg_dump -Fc)
 *   uploads/        a copy of every file under UPLOAD_DIR, soft-deleted records' files included
 *   manifest.json   what was backed up, with SHA-256 hashes, written last with status "complete"
 *
 * Nothing is trusted until it is verified, and nothing is visible under its final name until
 * everything is verified:
 *   1. The dump is streamed to a temporary file while its SHA-256 is computed; pg_dump must exit 0.
 *   2. The file must start with the custom-format signature, be re-hashed from disk to the same
 *      value, and pass `pg_restore --list` (table of contents) and a full `pg_restore` read of
 *      every data block (`--list` alone does not notice a dump whose end is missing).
 *   3. Every upload is copied to a temporary name while hashed, re-hashed from the copy, and
 *      renamed; a source file that changes during its copy is copied again, then refused.
 *   4. The manifest is written, and the whole folder is renamed from .incomplete-<id> to <id>.
 * Any failure removes the incomplete folder and leaves every earlier generation untouched.
 *
 * The database is dumped BEFORE the files are copied: the application writes a file before the
 * database row that refers to it and never deletes files (deletions are soft), so every file a
 * dumped row refers to already exists when the copy starts. Files uploaded during the backup may
 * or may not be included; their rows are not in the dump either way.
 *
 * One backup runs at a time (<root>/backup.lock). Retention only ever deletes complete
 * generations under the managed naming scheme, beyond the newest `keep`, after a new one has
 * completed; generations that fail to load are kept and reported. Older `before-migrate-*.dump`
 * files from earlier launcher versions are left alone.
 *
 * Order (review finding H-1): every generation has a `sequence` number, one higher than any
 * before it (kept in <root>/sequence.json and in the manifests, so it survives restarts and a
 * lost counter file). "Newest" always means the highest sequence, never the name or the clock, so
 * a computer clock that goes back cannot make retention delete a new backup; the generation just
 * made is also never deleted by its own retention. A clock behind the newest backup is reported.
 *
 * Disk space (review finding H-2): before anything is written, and again after the dump and
 * before any upload is copied, the free space of the backup folder's own disk must cover the
 * estimated size plus a reserve that must stay free afterwards (max 2 GiB, 5 % of the disk
 * capped at 20 GiB). If it cannot be read, no backup is made. Existing backups are never deleted
 * to make room. The dump's size can only be estimated (see estimateDump).
 *
 * Command line (used by the Windows launcher; secrets only through the environment):
 *   ORVIP_BACKUP_ROOT, ORVIP_BACKUP_UPLOAD_DIR, ORVIP_BACKUP_REASON (manual | scheduled | before-migrate),
 *   ORVIP_BACKUP_MODE=docker  + ORVIP_BACKUP_DOCKER, ORVIP_BACKUP_COMPOSE_PROJECT, ORVIP_BACKUP_DB_USER, ORVIP_BACKUP_DB_NAME
 *   ORVIP_BACKUP_MODE=external + ORVIP_BACKUP_PG_DUMP, ORVIP_BACKUP_PG_RESTORE, ORVIP_BACKUP_DB_URL
 *   optional: ORVIP_BACKUP_MIGRATION_URL, ORVIP_BACKUP_APP_COMMIT, ORVIP_BACKUP_KEEP
 *     tsx scripts/backup.ts run | status | verify [id]
 * Output lines: BACKUP=ok id=... | BACKUP=busy | BACKUP=failed  (and STATUS ... / VERIFY=...).
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type CommandSpec = { command: string; args: string[]; env?: Record<string, string> };
export type Reason = "manual" | "scheduled" | "before-migrate";

export type UploadEntry = { path: string; bytes: number; sha256: string };
export type Manifest = {
  format: 1;
  id: string;
  /** Order of generations: higher is newer, whatever the clock said (H-1). Absent on generations made before it existed. */
  sequence: number;
  reason: Reason;
  status: "complete";
  startedAt: string;
  completedAt: string;
  app: { version: string | null; commit: string | null };
  database: { file: "database.dump"; bytes: number; sha256: string; tocEntries: number; latestMigration: string | null };
  uploads: { present: boolean; files: UploadEntry[]; count: number; bytes: number; vanished: number; skipped: string[] };
  /** The free-space check made before the backup (H-2). */
  space: { free: number; reserve: number; estimatedBytes: number; dumpEstimate: number; dumpEstimateSource: DumpEstimateSource };
  warnings: string[];
};

export type DumpEstimateSource = "database-size" | "previous-dump" | "default";
export type DiskSpace = { free: number; total: number };

export type BackupHooks = {
  /** Called after the dump is written and hashed, before it is re-read (tests corrupt it here). */
  afterDump?: (file: string) => Promise<void>;
  /** Called before each upload is copied (tests make the copy fail, or change the source, here). */
  beforeUploadCopy?: (src: string, relative: string, attempt: number) => Promise<void>;
  /** Called after each upload is copied, before the copy is re-hashed. */
  afterUploadCopy?: (dest: string, relative: string) => Promise<void>;
  /** Called just before the generation folder is renamed into place. */
  beforeFinalize?: (dir: string) => Promise<void>;
};

export type BackupOptions = {
  root: string;
  uploadDir: string;
  reason: Reason;
  dump: CommandSpec;
  /** pg_restore with no file argument: reads the dump on standard input. `--list` and `-f -` are added. */
  restore: CommandSpec;
  migrationVersion?: () => Promise<string | null>;
  app?: { version?: string | null; commit?: string | null };
  keep?: number;
  now?: () => Date;
  timeoutMs?: number;
  hooks?: BackupHooks;
  /** Free and total bytes of the filesystem holding `dir` (default: fs.statfs). Must throw when unknown. */
  diskSpace?: (dir: string) => Promise<DiskSpace>;
  /** The database's size on the server in bytes (pg_database_size), used to estimate the dump; null when unknown. */
  databaseSize?: () => Promise<number | null>;
  /** Bytes that must stay free on the backup disk after the backup (default: reserveFor(total)). */
  reserveBytes?: number;
};

export class BackupBusyError extends Error {}
export class BackupFailedError extends Error {}

const GENERATION = /^\d{8}-\d{6}-(manual|scheduled|before-migrate)(-\d{1,3})?$/;
const INCOMPLETE = /^\.incomplete-\d{8}-\d{6}-(manual|scheduled|before-migrate)(-\d{1,3})?$/;
const DEFAULT_KEEP = 14;
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
/** A clock this far behind the newest backup is reported (H-1). */
const CLOCK_TOLERANCE_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 12 * 60 * 60 * 1000;

/** Removes passwords and verifiers from text that may be shown or logged. */
export function scrub(text: string): string {
  return text
    .replace(/(postgres(?:ql)?:\/\/[^:/@\s]+:)[^@\s]+@/gi, "$1****@")
    .replace(/(PGPASSWORD=)\S+/gi, "$1****")
    .replace(/SCRAM-SHA-256\$[^\s'"]+/g, "SCRAM-SHA-256$****");
}

const sha256File = (file: string) =>
  new Promise<string>((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file).on("error", reject).on("data", (c) => h.update(c)).on("end", () => resolve(h.digest("hex")));
  });

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

type RunResult = { code: number | null; stderr: string; stdoutBytes: number; stdoutSha?: string; stdoutText: string };

/**
 * Runs a command. Standard output goes to `outFile` (hashed while written) or is counted and
 * discarded; `stdinFile` is streamed to its standard input. A missing program, a timeout or a
 * signal is a failure, never a success.
 */
function run(spec: CommandSpec, opts: { outFile?: string; stdinFile?: string; timeoutMs: number; capture?: boolean }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, { env: { ...process.env, ...spec.env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const hash = createHash("sha256");
    let stdoutBytes = 0;
    let stderr = "";
    let stdoutText = "";
    let settled = false;
    const out = opts.outFile ? createWriteStream(opts.outFile, { flags: "wx" }) : null;
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      out?.destroy();
      reject(e);
    };
    const timer = setTimeout(() => fail(new BackupFailedError(`${path.basename(spec.command)} did not finish within ${Math.round(opts.timeoutMs / 1000)} s.`)), opts.timeoutMs);
    child.on("error", (e: NodeJS.ErrnoException) =>
      fail(new BackupFailedError(e.code === "ENOENT" ? `${path.basename(spec.command)} was not found.` : `${path.basename(spec.command)} could not be started: ${e.message}`)),
    );
    out?.on("error", (e) => fail(new BackupFailedError(`The backup file could not be written: ${e.message}`)));
    child.stderr.on("data", (c: Buffer) => {
      if (stderr.length < 8000) stderr += c.toString("utf8");
    });
    child.stdout.on("data", (c: Buffer) => {
      stdoutBytes += c.length;
      if (opts.capture && stdoutText.length < 16 * 1024 * 1024) stdoutText += c.toString("utf8");
      if (out) {
        hash.update(c);
        if (!out.write(c)) {
          child.stdout.pause();
          out.once("drain", () => child.stdout.resume());
        }
      }
    });
    if (opts.stdinFile) {
      const input = createReadStream(opts.stdinFile);
      input.on("error", (e) => fail(new BackupFailedError(`The dump could not be read: ${e.message}`)));
      child.stdin.on("error", () => undefined); // the program may stop reading early; its exit code decides
      input.pipe(child.stdin);
    } else {
      child.stdin.end();
    }
    child.on("close", (code, signal) => {
      if (settled) return;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: signal ? null : code, stderr: scrub(stderr), stdoutBytes, stdoutSha: out ? hash.digest("hex") : undefined, stdoutText });
      };
      if (out) out.end(finish);
      else finish();
    });
  });
}

const lastLines = (text: string, n = 4) => text.trim().split(/\r?\n/).slice(-n).join(" | ");

// ---- Lock -------------------------------------------------------------------------------------

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** One backup at a time. A lock left by a process that no longer runs (same computer), or older than 12 h, is taken over. */
export async function acquireLock(root: string, now = () => new Date()): Promise<() => Promise<void>> {
  const file = path.join(root, "backup.lock");
  const token = randomBytes(8).toString("hex");
  const body = JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: now().toISOString(), token });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(file, body, { flag: "wx" });
      return async () => {
        const current = await fs.readFile(file, "utf8").catch(() => "");
        if (current.includes(token)) await fs.rm(file, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let held: { pid?: number; host?: string; startedAt?: string } = {};
      try {
        held = JSON.parse(await fs.readFile(file, "utf8"));
      } catch {
        held = {};
      }
      const age = held.startedAt ? now().getTime() - Date.parse(held.startedAt) : Number.POSITIVE_INFINITY;
      const stale = !(age >= 0 && age < LOCK_STALE_MS) || (held.host === os.hostname() && typeof held.pid === "number" && !pidAlive(held.pid));
      if (!stale || attempt > 0) throw new BackupBusyError("Another backup is already running.");
      await fs.rm(file, { force: true });
    }
  }
  throw new BackupBusyError("Another backup is already running.");
}

// ---- Generations --------------------------------------------------------------------------------

export const generationsDir = (root: string) => path.join(root, "generations");

export type GenerationInfo = { id: string; dir: string; manifest: Manifest | null; problem: string | null };

const seqOf = (m: Manifest | null) => (m && Number.isSafeInteger(m.sequence) && m.sequence > 0 ? m.sequence : 0);

/** Newest first: by sequence, then completion time, then name (H-1: never by name or clock alone). */
function byRecency(a: GenerationInfo, b: GenerationInfo): number {
  return seqOf(b.manifest) - seqOf(a.manifest) || Date.parse(b.manifest?.completedAt ?? "") - Date.parse(a.manifest?.completedAt ?? "") || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

const sequenceFile = (root: string) => path.join(root, "sequence.json");

/** The next sequence number: one more than the counter file and every manifest, whichever is higher. */
async function nextSequence(root: string, gens: GenerationInfo[]): Promise<number> {
  const saved = await fs
    .readFile(sequenceFile(root), "utf8")
    .then((t) => Number(JSON.parse(t).last))
    .catch(() => 0);
  const fromManifests = gens.reduce((max, g) => Math.max(max, seqOf(g.manifest)), 0);
  return Math.max(Number.isSafeInteger(saved) ? saved : 0, fromManifests) + 1;
}

async function saveSequence(root: string, last: number) {
  const tmp = `${sequenceFile(root)}.${randomBytes(6).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ last }));
  await fs.rename(tmp, sequenceFile(root));
}

/**
 * The managed generations: complete ones newest first (by sequence, H-1), then the ones that
 * cannot be loaded (reported, not hidden).
 */
export async function listGenerations(root: string): Promise<GenerationInfo[]> {
  const dir = generationsDir(root);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const out: GenerationInfo[] = [];
  for (const id of names.filter((n) => GENERATION.test(n)).sort().reverse()) {
    const gdir = path.join(dir, id);
    try {
      const m = JSON.parse(await fs.readFile(path.join(gdir, "manifest.json"), "utf8")) as Manifest;
      if (m.status !== "complete" || m.id !== id || m.format !== 1 || typeof m.database?.sha256 !== "string") throw new Error("manifest is not a complete backup");
      out.push({ id, dir: gdir, manifest: m, problem: null });
    } catch (e) {
      out.push({ id, dir: gdir, manifest: null, problem: (e as Error).message });
    }
  }
  const complete = out.filter((g) => g.manifest).sort(byRecency);
  return [...complete, ...out.filter((g) => !g.manifest)];
}

/** Re-checks a generation against its manifest: the dump's and every file's SHA-256. */
export async function verifyGeneration(g: GenerationInfo): Promise<string[]> {
  if (!g.manifest) return [g.problem ?? "no manifest"];
  const problems: string[] = [];
  const dump = path.join(g.dir, "database.dump");
  const dumpSha = await sha256File(dump).catch(() => null);
  if (dumpSha !== g.manifest.database.sha256) problems.push("database.dump does not match its SHA-256");
  for (const f of g.manifest.uploads.files) {
    const sha = await sha256File(path.join(g.dir, "uploads", ...f.path.split("/"))).catch(() => null);
    if (sha !== f.sha256) problems.push(`uploads/${f.path} does not match its SHA-256`);
  }
  return problems;
}

/**
 * Deletes complete generations beyond the newest `keep` (newest by sequence). Never deletes: the
 * newest complete generation, `protect` (the one just made), a generation that fails to load,
 * anything outside the managed naming scheme.
 */
export async function applyRetention(root: string, keep: number, protect?: string): Promise<string[]> {
  const all = await listGenerations(root);
  const complete = all.filter((g) => g.manifest);
  const deleted: string[] = [];
  for (const g of complete.slice(Math.max(1, keep))) {
    if (g.id === protect) continue;
    await fs.rm(g.dir, { recursive: true, force: true });
    deleted.push(g.id);
  }
  return deleted;
}

async function removeIncomplete(root: string) {
  const dir = generationsDir(root);
  for (const n of await fs.readdir(dir).catch(() => [] as string[])) {
    if (INCOMPLETE.test(n)) await fs.rm(path.join(dir, n), { recursive: true, force: true });
  }
}

// ---- Steps ---------------------------------------------------------------------------------

async function dumpDatabase(o: BackupOptions, work: string, timeoutMs: number) {
  const partial = path.join(work, "database.dump.partial");
  const r = await run(o.dump, { outFile: partial, timeoutMs });
  if (r.code !== 0) throw new BackupFailedError(`pg_dump failed (exit ${r.code ?? "signal"}): ${lastLines(r.stderr)}`);
  if (r.stdoutBytes === 0) throw new BackupFailedError("pg_dump produced an empty dump.");
  await o.hooks?.afterDump?.(partial);
  const head = Buffer.alloc(5);
  const fh = await fs.open(partial, "r");
  await fh.read(head, 0, 5, 0);
  await fh.close();
  if (head.toString("latin1") !== "PGDMP") throw new BackupFailedError("The dump is not a PostgreSQL custom-format archive.");
  const onDisk = await sha256File(partial);
  if (onDisk !== r.stdoutSha) throw new BackupFailedError("The dump on disk does not match what pg_dump wrote (SHA-256 mismatch).");
  const list = await run({ ...o.restore, args: [...o.restore.args, "--list"] }, { stdinFile: partial, timeoutMs, capture: true });
  if (list.code !== 0) throw new BackupFailedError(`pg_restore --list rejected the dump: ${lastLines(list.stderr)}`);
  if (!/^;\s+Format: CUSTOM/m.test(list.stdoutText)) throw new BackupFailedError("pg_restore --list did not describe a custom-format dump.");
  const tocEntries = list.stdoutText.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith(";")).length;
  const full = await run({ ...o.restore, args: [...o.restore.args, "-f", "-"] }, { stdinFile: partial, timeoutMs });
  if (full.code !== 0) throw new BackupFailedError(`pg_restore could not read the whole dump: ${lastLines(full.stderr)}`);
  const final = path.join(work, "database.dump");
  await fs.rename(partial, final);
  const { size } = await fs.stat(final);
  return { bytes: size, sha256: onDisk, tocEntries };
}

async function copyOne(src: string, dest: string): Promise<{ bytes: number; sha256: string }> {
  const partial = `${dest}.partial`;
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    let bytes = 0;
    const input = createReadStream(src);
    const output = createWriteStream(partial, { flags: "wx" });
    input.on("error", reject);
    output.on("error", reject);
    input.on("data", (c) => {
      h.update(c);
      bytes += c.length;
    });
    output.on("finish", () => resolve({ bytes, sha256: h.digest("hex") }));
    input.pipe(output);
  });
}

async function backupUploads(o: BackupOptions, work: string, warnings: string[]) {
  const source = path.resolve(o.uploadDir);
  const target = path.join(work, "uploads");
  await fs.mkdir(target);
  const files: UploadEntry[] = [];
  const skipped: string[] = [];
  let vanished = 0;
  const present = await fs
    .stat(source)
    .then((s) => s.isDirectory())
    .catch(() => false);
  if (!present) {
    warnings.push("The uploads folder does not exist yet; no files were backed up.");
    return { present, files, count: 0, bytes: 0, vanished, skipped };
  }
  const walk = async (rel: string) => {
    const entries = await fs.readdir(path.join(source, rel), { withFileTypes: true });
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      const from = path.join(source, ...relPath.split("/"));
      const to = path.join(target, ...relPath.split("/"));
      if (e.isDirectory()) {
        await fs.mkdir(to);
        await walk(relPath);
      } else if (e.isFile()) {
        let done = false;
        for (let attempt = 0; attempt < 2 && !done; attempt++) {
          const before = await fs.stat(from).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? null : Promise.reject(err)));
          if (!before) {
            vanished++; // removed while the backup ran (a failed upload being cleaned up): nothing refers to it
            done = true;
            break;
          }
          await fs.rm(`${to}.partial`, { force: true });
          let copied: { bytes: number; sha256: string };
          try {
            await o.hooks?.beforeUploadCopy?.(from, relPath, attempt);
            copied = await copyOne(from, to);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              vanished++;
              done = true;
              break;
            }
            throw new BackupFailedError(`The upload ${relPath} could not be copied: ${(err as Error).message}`);
          }
          const after = await fs.stat(from).catch(() => null);
          if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs || copied.bytes !== before.size) {
            if (attempt === 0) continue; // changed while copied: try once more
            throw new BackupFailedError(`The upload ${relPath} kept changing while it was copied.`);
          }
          await o.hooks?.afterUploadCopy?.(`${to}.partial`, relPath);
          const check = await sha256File(`${to}.partial`);
          if (check !== copied.sha256) throw new BackupFailedError(`The copy of ${relPath} does not match the original (SHA-256 mismatch).`);
          await fs.rename(`${to}.partial`, to);
          files.push({ path: relPath, bytes: copied.bytes, sha256: copied.sha256 });
          done = true;
        }
      } else {
        skipped.push(relPath); // symbolic links and other special entries are not followed
      }
    }
  };
  try {
    await walk("");
  } catch (e) {
    if (e instanceof BackupFailedError) throw e;
    throw new BackupFailedError(`The uploads folder could not be read: ${(e as Error).message}`);
  }
  if (skipped.length) warnings.push(`${skipped.length} entries in the uploads folder are not regular files and were not backed up.`);
  return { present, files, count: files.length, bytes: files.reduce((s, f) => s + f.bytes, 0), vanished, skipped };
}

// ---- Disk space (H-2) -------------------------------------------------------------------------

/** Free and total bytes of the filesystem that holds `dir` (the backup folder's own disk). */
export async function statfsSpace(dir: string): Promise<DiskSpace> {
  const s = await fs.statfs(dir);
  const free = Number(s.bavail) * Number(s.bsize);
  const total = Number(s.blocks) * Number(s.bsize);
  if (!Number.isFinite(free) || !Number.isFinite(total) || total <= 0) throw new Error("the filesystem reported no size");
  return { free, total };
}

/** Bytes that must stay free after a backup, so the disk the database may share never fills up. */
export function reserveFor(total: number): number {
  return Math.max(2 * GiB, Math.min(Math.floor(total * 0.05), 20 * GiB));
}

/**
 * A conservative estimate of the dump's size. Preferred: the database's size on the server
 * (pg_database_size; a custom-format dump is compressed and leaves out indexes, so it is smaller
 * in practice). Otherwise 1.5 times the previous generation's dump. Otherwise 1 GiB.
 */
export function estimateDump(databaseSize: number | null, previousDump: number | null): { bytes: number; source: DumpEstimateSource } {
  if (databaseSize !== null && Number.isFinite(databaseSize) && databaseSize > 0) return { bytes: Math.ceil(databaseSize), source: "database-size" };
  if (previousDump !== null && previousDump > 0) return { bytes: Math.ceil(previousDump * 1.5), source: "previous-dump" };
  return { bytes: GiB, source: "default" };
}

/** Temporary files, the manifest and filesystem slack: 10 % of the data plus 64 MiB. */
const overheadFor = (bytes: number) => Math.ceil(bytes * 0.1) + 64 * MiB;

/** Bytes and number of regular files under the uploads folder (symbolic links are not followed). */
async function measureUploads(source: string): Promise<{ bytes: number; files: number }> {
  const present = await fs
    .stat(source)
    .then((s) => s.isDirectory())
    .catch(() => false);
  if (!present) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  const walk = async (dir: string) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const st = await fs.stat(full).catch(() => null);
        if (st) {
          bytes += st.size;
          files++;
        }
      }
    }
  };
  try {
    await walk(source);
  } catch (e) {
    throw new BackupFailedError(`The uploads folder could not be read: ${(e as Error).message}`);
  }
  return { bytes, files };
}

const gb = (n: number) => `${(n / GiB).toFixed(1)} GB`;

/** Throws when the backup folder's disk cannot hold `needed` bytes and still keep `reserve` free. */
async function requireSpace(o: BackupOptions, needed: number, what: string): Promise<{ free: number; reserve: number }> {
  let space: DiskSpace;
  try {
    space = await (o.diskSpace ?? statfsSpace)(o.root);
  } catch (e) {
    throw new BackupFailedError(`The free disk space for backups (${o.root}) could not be determined, so no backup was made: ${(e as Error).message}`);
  }
  const reserve = o.reserveBytes ?? reserveFor(space.total);
  if (space.free - needed < reserve) {
    throw new BackupFailedError(
      `Not enough free disk space for a backup in ${o.root}: ${what} need about ${gb(needed)}, and at least ${gb(reserve)} must stay free for the database and the system, ` +
        `but only ${gb(space.free)} is free. No backup was made and existing backups were not touched. Free up space, or move older backups to another disk.`,
    );
  }
  return { free: space.free, reserve };
}

async function writeResult(root: string, result: object) {
  const file = path.join(root, "last-result.json");
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(result, null, 2));
  await fs.rename(tmp, file);
}

/** Creates one verified backup generation. Throws BackupBusyError or BackupFailedError; never a half-made generation. */
export async function runBackup(o: BackupOptions): Promise<{ id: string; dir: string; manifest: Manifest; deleted: string[] }> {
  const now = o.now ?? (() => new Date());
  const timeoutMs = o.timeoutMs ?? 60 * 60 * 1000;
  await fs.mkdir(generationsDir(o.root), { recursive: true });
  const release = await acquireLock(o.root, now);
  let work: string | null = null;
  const startedAt = now();
  try {
    await removeIncomplete(o.root); // leftovers of an interrupted run (we hold the lock)
    const before = await listGenerations(o.root);
    const sequence = await nextSequence(o.root, before);
    const warnings: string[] = [];
    const newest = before.find((g) => g.manifest) ?? null;
    if (newest && Date.parse(newest.manifest!.completedAt) - startedAt.getTime() > CLOCK_TOLERANCE_MS) {
      warnings.push(
        `The computer's clock (${startedAt.toISOString()}) is behind the newest backup ${newest.id} (${newest.manifest!.completedAt}). Check the date and time; backups are still ordered correctly.`,
      );
    }
    // H-2: refuse before anything is written when the disk cannot hold the backup.
    const uploadsSize = await measureUploads(path.resolve(o.uploadDir));
    const dbSize = o.databaseSize ? await o.databaseSize().catch(() => null) : null;
    const dumpEst = estimateDump(dbSize, newest?.manifest?.database.bytes ?? null);
    const estimatedBytes = dumpEst.bytes + uploadsSize.bytes + overheadFor(dumpEst.bytes + uploadsSize.bytes);
    const check = await requireSpace(o, estimatedBytes, "the database dump and the uploaded files");
    let id = `${stamp(startedAt)}-${o.reason}`;
    for (let n = 2; await fs.stat(path.join(generationsDir(o.root), id)).then(() => true, () => false); n++) id = `${stamp(startedAt)}-${o.reason}-${n}`;
    work = path.join(generationsDir(o.root), `.incomplete-${id}`);
    await fs.mkdir(work);
    const db = await dumpDatabase(o, work, timeoutMs);
    // The dump is written; check again for the uploads before copying any of them.
    await requireSpace(o, uploadsSize.bytes + overheadFor(uploadsSize.bytes), "the uploaded files");
    let latestMigration: string | null = null;
    if (o.migrationVersion) {
      latestMigration = await o.migrationVersion().catch(() => null);
      if (!latestMigration) warnings.push("The database migration version could not be read.");
    }
    const uploads = await backupUploads(o, work, warnings);
    const manifest: Manifest = {
      format: 1,
      id,
      sequence,
      reason: o.reason,
      status: "complete",
      startedAt: startedAt.toISOString(),
      completedAt: now().toISOString(),
      app: { version: o.app?.version ?? null, commit: o.app?.commit ?? null },
      database: { file: "database.dump", bytes: db.bytes, sha256: db.sha256, tocEntries: db.tocEntries, latestMigration },
      uploads,
      space: { free: check.free, reserve: check.reserve, estimatedBytes, dumpEstimate: dumpEst.bytes, dumpEstimateSource: dumpEst.source },
      warnings,
    };
    await fs.writeFile(path.join(work, "manifest.json"), JSON.stringify(manifest, null, 2), { flag: "wx" });
    await o.hooks?.beforeFinalize?.(work);
    const final = path.join(generationsDir(o.root), id);
    await fs.rename(work, final);
    work = null;
    await saveSequence(o.root, sequence);
    const deleted = await applyRetention(o.root, o.keep ?? DEFAULT_KEEP, id);
    await writeResult(o.root, { status: "ok", id, at: now().toISOString(), reason: o.reason, deleted });
    return { id, dir: final, manifest, deleted };
  } catch (e) {
    const message = scrub((e as Error).message);
    await writeResult(o.root, { status: "failed", at: now().toISOString(), reason: o.reason, error: message }).catch(() => undefined);
    throw e instanceof BackupFailedError ? new BackupFailedError(message) : e;
  } finally {
    if (work) await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    await release();
  }
}

/** The state shown by `backup-or-vip.ps1 -Status` and the launcher. */
export async function backupStatus(root: string) {
  const gens = await listGenerations(root);
  const last = await fs
    .readFile(path.join(root, "last-result.json"), "utf8")
    .then((t) => JSON.parse(t) as { status: string; at: string; id?: string; error?: string })
    .catch(() => null);
  const newest = gens.find((g) => g.manifest) ?? null;
  return {
    latest: newest ? { id: newest.id, sequence: seqOf(newest.manifest), completedAt: newest.manifest!.completedAt, files: newest.manifest!.uploads.count, dumpBytes: newest.manifest!.database.bytes } : null,
    complete: gens.filter((g) => g.manifest).length,
    unreadable: gens.filter((g) => !g.manifest).map((g) => g.id),
    last,
  };
}

// ---- Command line ----------------------------------------------------------------------------

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new BackupFailedError(`${name} is not set.`);
  return v;
}

/** A PostgreSQL URL as libpq environment variables, so no password appears on a command line. */
export function pgEnv(url: string): Record<string, string> {
  const u = new URL(url);
  const env: Record<string, string> = {};
  const socket = u.searchParams.get("host");
  env.PGHOST = socket ?? u.hostname.replace(/^\[(.*)\]$/, "$1");
  if (u.port) env.PGPORT = u.port;
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  env.PGDATABASE = u.pathname.slice(1).split("/")[0] || "postgres";
  const ssl = u.searchParams.get("sslmode");
  if (ssl) env.PGSSLMODE = ssl;
  return env;
}

export function optionsFromEnv(): BackupOptions {
  const mode = need("ORVIP_BACKUP_MODE");
  const reason = (process.env.ORVIP_BACKUP_REASON || "manual") as Reason;
  if (!["manual", "scheduled", "before-migrate"].includes(reason)) throw new BackupFailedError("ORVIP_BACKUP_REASON is not valid.");
  let dump: CommandSpec;
  let restore: CommandSpec;
  if (mode === "docker") {
    const docker = need("ORVIP_BACKUP_DOCKER");
    const base = ["compose", "-p", need("ORVIP_BACKUP_COMPOSE_PROJECT"), "exec", "-T", "db"];
    dump = { command: docker, args: [...base, "pg_dump", "-U", need("ORVIP_BACKUP_DB_USER"), "-d", need("ORVIP_BACKUP_DB_NAME"), "-Fc"] };
    restore = { command: docker, args: [...base, "pg_restore"] };
  } else if (mode === "external") {
    const env = pgEnv(need("ORVIP_BACKUP_DB_URL"));
    dump = { command: need("ORVIP_BACKUP_PG_DUMP"), args: ["-Fc"], env };
    restore = { command: need("ORVIP_BACKUP_PG_RESTORE"), args: [] };
  } else {
    throw new BackupFailedError("ORVIP_BACKUP_MODE must be docker or external.");
  }
  const migrationUrl = process.env.ORVIP_BACKUP_MIGRATION_URL;
  return {
    root: need("ORVIP_BACKUP_ROOT"),
    uploadDir: need("ORVIP_BACKUP_UPLOAD_DIR"),
    reason,
    dump,
    restore,
    keep: process.env.ORVIP_BACKUP_KEEP ? Math.max(1, Number.parseInt(process.env.ORVIP_BACKUP_KEEP, 10) || DEFAULT_KEEP) : DEFAULT_KEEP,
    app: { version: process.env.npm_package_version ?? null, commit: process.env.ORVIP_BACKUP_APP_COMMIT || null },
    migrationVersion: migrationUrl ? () => latestMigration(migrationUrl) : undefined,
    databaseSize: migrationUrl ? () => databaseBytes(migrationUrl) : undefined,
  };
}

async function databaseBytes(url: string): Promise<number | null> {
  const { PrismaClient } = await import("@prisma/client");
  const db = new PrismaClient({ datasourceUrl: url, log: [] });
  try {
    const rows = await db.$queryRawUnsafe<{ bytes: bigint | number }[]>(`SELECT pg_database_size(current_database()) AS bytes`);
    const n = Number(rows[0]?.bytes);
    return Number.isFinite(n) && n > 0 ? n : null;
  } finally {
    await db.$disconnect();
  }
}

async function latestMigration(url: string): Promise<string | null> {
  const { PrismaClient } = await import("@prisma/client");
  const db = new PrismaClient({ datasourceUrl: url, log: [] });
  try {
    const rows = await db.$queryRawUnsafe<{ name: string }[]>(
      `SELECT migration_name AS name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY finished_at DESC, migration_name DESC LIMIT 1`,
    );
    return rows[0]?.name ?? null;
  } finally {
    await db.$disconnect();
  }
}

async function main(argv: string[]): Promise<number> {
  const cmd = argv[0];
  if (cmd === "run") {
    try {
      const r = await runBackup(optionsFromEnv());
      console.log(`BACKUP=ok id=${r.id} files=${r.manifest.uploads.count} deleted=${r.deleted.length}`);
      for (const w of r.manifest.warnings) console.log(`WARNING=${w}`);
      return 0;
    } catch (e) {
      if (e instanceof BackupBusyError) {
        console.log("BACKUP=busy");
        return 3;
      }
      console.log("BACKUP=failed");
      console.error(scrub((e as Error).message));
      return 1;
    }
  }
  if (cmd === "status") {
    const s = await backupStatus(need("ORVIP_BACKUP_ROOT"));
    console.log(`STATUS latest=${s.latest?.id ?? "none"} sequence=${s.latest?.sequence ?? 0} completedAt=${s.latest?.completedAt ?? "-"} complete=${s.complete} unreadable=${s.unreadable.length} last=${s.last?.status ?? "none"}`);
    if (s.last?.status === "failed") console.log(`LAST_ERROR=${s.last.error ?? ""}`);
    return 0;
  }
  if (cmd === "verify") {
    const gens = await listGenerations(need("ORVIP_BACKUP_ROOT"));
    const g = argv[1] ? gens.find((x) => x.id === argv[1]) : gens.find((x) => x.manifest);
    if (!g) {
      console.log("VERIFY=none");
      return 1;
    }
    const problems = await verifyGeneration(g);
    console.log(`VERIFY=${problems.length ? "failed" : "ok"} id=${g.id}`);
    for (const p of problems) console.log(`PROBLEM=${p}`);
    return problems.length ? 1 : 0;
  }
  console.error("Usage: tsx scripts/backup.ts run | status | verify [id]");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.log("BACKUP=failed");
      console.error(scrub(e instanceof Error ? e.message : String(e)));
      process.exit(1);
    },
  );
}
