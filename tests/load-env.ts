import fs from "node:fs";
import path from "node:path";
import { checkTestDatabaseConfig } from "./test-database-guard";

/** Minimal .env reader (avoids a dotenv dependency). Real environment variables win. */
export function loadEnvFile() {
  const file = path.resolve(__dirname, "../.env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2];
  }
}

/**
 * TEST_DATABASE_URL, after the shared safety guard (tests/test-database-guard.ts). The global setup
 * (before `prisma migrate deploy`) and every test file's setup (before any database client exists)
 * call this first, so nothing reaches a database the guard refuses.
 */
export function testDatabaseUrl(): string {
  loadEnvFile();
  return checkTestDatabaseConfig(process.env);
}
