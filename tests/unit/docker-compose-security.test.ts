/**
 * The bundled database's Docker configuration (PR #1, audit finding F-01): PostgreSQL is published
 * on the loopback interface only, on the expected host port, and no password is written in the
 * repository's deployment files.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const compose = fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8");
/** The YAML lines without their comments. */
const lines = compose.split(/\r?\n/).map((l) => l.replace(/\s+#.*$/, "")).filter((l) => l.trim() && !l.trim().startsWith("#"));

function portEntries(): string[] {
  const start = lines.findIndex((l) => /^\s*ports:\s*$/.test(l));
  expect(start).toBeGreaterThan(-1);
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    const m = /^\s*-\s*(.+)$/.exec(l);
    if (!m) break;
    out.push(m[1]!.trim().replace(/^["']|["']$/g, ""));
  }
  return out;
}

describe("docker-compose.yml", () => {
  it("publishes PostgreSQL on 127.0.0.1 only, keeping host port 5433 (IMS_DB_PORT) and container port 5432", () => {
    expect(portEntries()).toEqual(["127.0.0.1:${IMS_DB_PORT:-5433}:5432"]);
  });

  it("never publishes on all interfaces", () => {
    for (const p of portEntries()) {
      expect(p.startsWith("127.0.0.1:")).toBe(true);
      expect(p).not.toMatch(/^0\.0\.0\.0:|^\[::\]:|^:::/);
      // "5433:5432" or "${PORT}:5432" (no host address) would mean every interface.
      expect(p.split(":").length).toBeGreaterThanOrEqual(3);
    }
  });

  it("takes the bootstrap password only from IMS_DB_ADMIN_PASSWORD, with no default value", () => {
    const pw = lines.filter((l) => /POSTGRES_PASSWORD/.test(l));
    expect(pw).toHaveLength(1);
    expect(pw[0]!.trim()).toBe("POSTGRES_PASSWORD: ${IMS_DB_ADMIN_PASSWORD:-}");
    expect(compose).not.toMatch(/POSTGRES_HOST_AUTH_METHOD/); // never "trust" for TCP
    expect(compose).not.toMatch(/POSTGRES_PASSWORD_FILE/);
  });

  it("contains no fixed password, and neither do the launcher scripts", () => {
    const files = [
      "docker-compose.yml",
      ...fs.readdirSync(path.join(root, "scripts/windows")).filter((f) => /\.(ps1|psm1)$/.test(f)).map((f) => `scripts/windows/${f}`),
    ];
    for (const f of files) {
      const text = fs.readFileSync(path.join(root, f), "utf8");
      expect(text, f).not.toMatch(/ims_dev_password/);
      expect(text, f).not.toMatch(/POSTGRES_PASSWORD:\s*["']?[A-Za-z0-9_!@#%^&*-]{4,}["']?\s*$/m);
    }
  });
});
