/**
 * The one safety guard for the test suite's database (review condition C2). The tests wipe the
 * database (resetDb), apply migrations to it (global setup), create and drop roles on its server and
 * change its privileges, so before any of that the configuration must point at a disposable,
 * LOCAL database with the agreed name:
 *
 *   - TEST_DATABASE_URL is a postgres:// or postgresql:// URL that parses;
 *   - its database is exactly "installation_manager_test" (TEST_DATABASE_NAME);
 *   - its host is this computer: localhost, an IPv4 loopback address (127.x.y.z) or IPv6 ::1. A
 *     "host" query parameter (which Prisma would connect to instead) may appear at most once and must
 *     be a raw absolute socket path (review finding F-1);
 *   - it is a different database from DATABASE_URL (compared as host, port and name, not as text);
 *   - a non-local host is refused unless IMS_ALLOW_REMOTE_TEST_DATABASE is exactly "true", which is
 *     announced on every run and is never set by CI or the documented setups.
 *
 * Used by tests/load-env.ts (global setup and every test file's setup run it before anything
 * touches the database) and, as a second check on the live connection, by resetDb and the
 * database-permission tests (assertConnectedToTestDatabase).
 */
import { isIPv4, isIPv6 } from "node:net";

export const TEST_DATABASE_NAME = "installation_manager_test";
export const REMOTE_OPT_IN = "IMS_ALLOW_REMOTE_TEST_DATABASE";

/**
 * Where a URL really connects (review findings F-1, G-2): Prisma uses the query-string host= value
 * instead of the URL's host part when there is one (a "/..." value is a local socket directory).
 */
type Target = { host: string; port: string; database: string; effectiveDatabase: string; hostParams: string[]; socket: string | null; local: boolean };

/** Host, port and database of a PostgreSQL URL, or a reason it is not one. Never includes the password. */
function parseTarget(url: string, label: string, opts: { lenientNames?: boolean } = {}): Target {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }
  if (u.protocol !== "postgresql:" && u.protocol !== "postgres:") throw new Error(`${label} must be a postgresql:// URL.`);
  // Prisma sends the path to the server as written, NOT percent-decoded ("installation_manager%5Ftest"
  // is a different database to it), so the name is compared raw too (review finding F-1).
  const database = u.pathname.replace(/^\//, "");
  // The database PostgreSQL actually opens (review findings I-1, M-1), as Prisma sends it: with no
  // path at all Prisma asks for "postgres"; otherwise it sends only the FIRST path segment, raw (after
  // the URL parser's dot-segment normalisation, which Prisma shares). An empty first segment ("/",
  // "//...") is sent as "", and the server then opens the database named after the user
  // (percent-decoded by Prisma, "+" kept). TEST_DATABASE_URL's own name rule still uses the whole path.
  const firstSegment = u.pathname === "" ? null : u.pathname.slice(1).split("/")[0]!;
  const effectiveDatabase = firstSegment === null ? "postgres" : firstSegment !== "" ? firstSegment : lenientDecode(u.username, { plusAsSpace: false });
  const params = hostParameters(u, label, opts.lenientNames ?? false);
  // Any spelling of "host" counts for the refusal rules (hostParams); only the exact name, which is
  // all Prisma honours ("HOST=" is ignored), decides where the URL connects (review finding H-1).
  const hostParams = params.map((p) => p.value);
  const effective = params.filter((p) => p.exact).map((p) => p.value);
  const last = effective.length > 0 ? effective[effective.length - 1]! : null; // Prisma uses the last one
  // Prisma decodes the value once (valid %XX decoded, malformed kept, "+" is a space) and only then
  // decides: a value starting with "/" is a socket directory, anything else a TCP host (K-1).
  const decoded = last !== null ? lenientDecode(last) : null;
  const socket = decoded !== null && decoded.startsWith("/") ? normaliseSocket(decoded) : null;
  const host = canonicalHost(decoded !== null && socket === null ? decoded : u.hostname);
  // Local: a socket, an empty host part (a local default), or a host that may be this computer (L-1).
  const local = socket !== null || isPossiblyLocalHost(host);
  return { host, port: u.port || "5432", database, effectiveDatabase, hostParams, socket, local };
}

/** A socket directory (already decoded once, as Prisma does), without trailing slashes. */
function normaliseSocket(decoded: string): string {
  return decoded.replace(/\/+$/, "") || "/";
}

/**
 * Percent-decodes a parameter name or value the way Prisma does (J-1, K-1): valid %XX escapes are
 * decoded, a malformed one ("%ZZ", a lone "%") is kept as written instead of failing. A name that
 * still contains a "%" afterwards can therefore never equal "host".
 */
function lenientDecode(v: string, opts: { plusAsSpace?: boolean } = {}): string {
  const bytes: number[] = [];
  const text = Buffer.from(opts.plusAsSpace === false ? v : v.replace(/\+/g, " "), "utf8");
  for (let i = 0; i < text.length; i++) {
    const hex = text[i] === 0x25 && i + 2 < text.length ? text.subarray(i + 1, i + 3).toString("latin1") : "";
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(text[i]!);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Every parameter whose decoded name is "host" in any letter case (Prisma decodes names), with its
 * raw value; `exact` marks the lowercase name "host", the only one Prisma uses. A malformed name
 * is refused (TEST_DATABASE_URL), or decoded leniently like Prisma does (`lenient`, DATABASE_URL).
 */
function hostParameters(u: URL, label: string, lenient: boolean): { exact: boolean; value: string }[] {
  const raw = u.search.replace(/^\?/, "");
  if (raw === "") return [];
  const hosts: { exact: boolean; value: string }[] = [];
  for (const pair of raw.split("&")) {
    const eq = pair.indexOf("=");
    const rawKey = eq < 0 ? pair : pair.slice(0, eq);
    let key: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "));
    } catch {
      if (!lenient) throw new Error(`${label} has a malformed query parameter name.`);
      key = lenientDecode(rawKey);
    }
    if (key.toLowerCase() === "host") hosts.push({ exact: key === "host", value: eq < 0 ? "" : pair.slice(eq + 1) });
  }
  return hosts;
}

/**
 * The query-string "host" parameter (review finding F-1). Prisma connects to the LAST host= value
 * (TCP unless it starts with "/") and decodes parameter NAMES ("h%6Fst" is host), so a URL with
 * several host= values, or one that is not a plain absolute socket path, could reach a server other
 * than the one the URL's host part names. At most one is allowed, and only a raw "/..." path.
 */
function checkHostParameter(t: Target): void {
  if (t.hostParams.length > 1) throw new Error("TEST_DATABASE_URL has more than one host= parameter.");
  if (t.hostParams.length === 1 && !t.hostParams[0]!.startsWith("/")) {
    throw new Error("TEST_DATABASE_URL has a host= parameter that is not a local socket path (it must start with /).");
  }
}

/** True only for this computer: "localhost", 127.0.0.0/8 written as a dotted quad, or ::1. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (h === "localhost") return true;
  if (isIPv4(h)) return h.split(".")[0] === "127";
  if (isIPv6(h)) return h === "::1" || /^(0{1,4}:){7}0{0,3}1$/.test(h);
  return false;
}

/**
 * A TCP host in canonical form (review finding L-1). Node's http: URL parser applies the same IPv4
 * rules as the operating system's resolver ("127.1", "2130706433", "0x7f000001" and "0177.0.0.1" are
 * all 127.0.0.1) and writes IPv6 canonically ("[::ffff:127.0.0.1]" is "[::ffff:7f00:1]"). Anything it
 * cannot parse is kept, lowercased.
 */
function canonicalHost(host: string): string {
  if (host === "") return "";
  try {
    return new URL(`http://${host}/`).hostname;
  } catch {
    return host.toLowerCase();
  }
}

/**
 * For the same-database comparison only: whether a host may be this computer (fails closed, L-1).
 * Besides localhost and 127.0.0.0/8 / ::1, this counts the "any" addresses 0.0.0.0/8 and :: (a
 * connection to them reaches this computer), IPv4-mapped and IPv4-compatible IPv6 forms of those,
 * "localhost." and names under ".localhost", and an empty host. Remote addresses stay remote. The
 * TEST_DATABASE_URL host rule keeps using the strict isLoopbackHost.
 */
export function isPossiblyLocalHost(host: string): boolean {
  const h = canonicalHost(host);
  if (h === "") return true;
  if (h === "localhost" || h === "localhost." || h.endsWith(".localhost") || h.endsWith(".localhost.")) return true;
  if (isIPv4(h)) {
    const first = Number(h.split(".")[0]);
    return first === 127 || first === 0;
  }
  const v6 = h.replace(/^\[(.*)\]$/, "$1");
  if (isIPv6(v6)) {
    if (v6 === "::1" || v6 === "::") return true;
    const embedded = v6.match(/^::(?:ffff:)?([0-9a-f]{1,4}):[0-9a-f]{1,4}$/);
    if (embedded) {
      const first = parseInt(embedded[1]!, 16) >> 8;
      return first === 127 || first === 0;
    }
  }
  return false;
}

/** TEST_DATABASE_URL, DATABASE_URL and IMS_ALLOW_REMOTE_TEST_DATABASE are read (process.env fits). */
export type GuardEnv = Record<string, string | undefined>;

/**
 * Checks the test database configuration and returns TEST_DATABASE_URL, or throws with the reason
 * (the message never contains a password). `warn` receives the notice for an accepted remote opt-in.
 */
export function checkTestDatabaseConfig(env: GuardEnv, warn: (m: string) => void = console.warn): string {
  const url = env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is not set. Integration tests need a separate, disposable database.");
  const test = parseTarget(url, "TEST_DATABASE_URL");
  if (test.database !== TEST_DATABASE_NAME) {
    // Never echo the rejected value: a malformed URL can put part of the password in the path (G-1).
    throw new Error(`TEST_DATABASE_URL must name the database "${TEST_DATABASE_NAME}": the tests wipe it.`);
  }
  checkHostParameter(test);
  if (!isLoopbackHost(new URL(url).hostname)) {
    if (env[REMOTE_OPT_IN] !== "true") {
      throw new Error(
        "TEST_DATABASE_URL points at a host that is not this computer. The tests wipe the database and create roles on its server; " +
          `set ${REMOTE_OPT_IN}=true only for a disposable remote test server.`,
      );
    }
    warn(`${REMOTE_OPT_IN}=true: running the tests against the remote test database server "${new URL(url).hostname.toLowerCase()}".`);
  }
  if (env.DATABASE_URL) {
    if (env.DATABASE_URL === url) throw new Error("TEST_DATABASE_URL must differ from DATABASE_URL - the tests wipe it.");
    // Where DATABASE_URL connects. Malformed parameter names are decoded leniently, as Prisma does
    // (it ignores them and still connects, review finding J-1). A DATABASE_URL that is not a URL at
    // all fails closed: the tests cannot rule out that it is the test database. Only a URL for
    // another database system is certainly not it.
    let app: Target | null = null;
    let appUrl: URL | null = null;
    try {
      appUrl = new URL(env.DATABASE_URL);
    } catch {
      throw new Error("DATABASE_URL is not a valid URL, so the tests cannot tell whether it is the test database.");
    }
    if (appUrl.protocol === "postgresql:" || appUrl.protocol === "postgres:") app = parseTarget(env.DATABASE_URL, "DATABASE_URL", { lenientNames: true });
    if (app && app.hostParams.length > 1) {
      throw new Error("DATABASE_URL has more than one host= parameter, so the tests cannot tell whether it is the test database.");
    }
    // Same database: same name and port, and either both on this computer (any mix of socket and
    // loopback TCP - one server can listen on both, and on several socket directories), or the same
    // remote host (review finding G-2).
    const sameServer = (app?.local && test.local) || (app && !app.local && !test.local && app.host === test.host);
    if (app && sameServer && app.effectiveDatabase === test.database && app.port === test.port) {
      throw new Error("TEST_DATABASE_URL and DATABASE_URL point at the same database - the tests wipe it.");
    }
  }
  return url;
}

/** The live connection really is the test database (a second check, right before destructive SQL). */
export async function assertConnectedToTestDatabase(db: { $queryRawUnsafe: <T>(sql: string) => Promise<T> }): Promise<void> {
  const [d] = await db.$queryRawUnsafe<{ name: string }[]>(`SELECT current_database() AS name`);
  if (d?.name !== TEST_DATABASE_NAME) {
    throw new Error(`Refusing to change database "${d?.name}": the tests only run against "${TEST_DATABASE_NAME}" (TEST_DATABASE_URL).`);
  }
}
