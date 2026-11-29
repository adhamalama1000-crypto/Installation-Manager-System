/**
 * Review condition C2: the test suite only ever touches a local, disposable database named
 * installation_manager_test, distinct from DATABASE_URL; a remote one needs an explicit opt-in.
 * The guard is pure (environment in, URL or error out), so it is tested without a database; the
 * global setup is shown to run it before `prisma migrate deploy`, and the live-connection check to
 * refuse before any destructive statement.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { REMOTE_OPT_IN, TEST_DATABASE_NAME, assertConnectedToTestDatabase, checkTestDatabaseConfig, isLoopbackHost, isPossiblyLocalHost } from "../test-database-guard";

const url = (host: string, db = TEST_DATABASE_NAME, port = "5433") => `postgresql://ims_test:pw@${host}:${port}/${db}?schema=public`;
const APP = "postgresql://ims:pw@localhost:5433/installation_manager?schema=public";
const silent = () => undefined;

describe("checkTestDatabaseConfig", () => {
  it("accepts the local test database (localhost, IPv4 loopback, IPv6 ::1, a local socket, CI's service on 5432)", () => {
    for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "127.0.0.2", "[::1]", "[0:0:0:0:0:0:0:1]"]) {
      expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: url(host), DATABASE_URL: APP }, silent)).toBe(url(host));
    }
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: `${url("localhost")}&host=/var/run/postgresql` }, silent)).toContain("host=/var/run/postgresql");
    // .github/workflows/ci.yml
    const ci = "postgresql://ims:ims_ci_password@localhost:5432/installation_manager_test?schema=public";
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: ci, DATABASE_URL: "postgresql://ims:ims_ci_password@localhost:5432/installation_manager?schema=public" }, silent)).toBe(ci);
  });

  it("rejects a missing, malformed or non-PostgreSQL URL", () => {
    expect(() => checkTestDatabaseConfig({})).toThrow(/not set/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: "not a url" })).toThrow(/not a valid URL/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: `mysql://u:p@localhost/${TEST_DATABASE_NAME}` })).toThrow(/postgresql:\/\//);
  });

  it("rejects any other database name, including lookalikes", () => {
    for (const db of ["installation_manager", "production_test", "installation_manager_test2", "installation_manager_testing", "x_installation_manager_test", ""]) {
      expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: url("localhost", db) })).toThrow(/must name the database "installation_manager_test"/);
    }
  });

  it("rejects TEST_DATABASE_URL equal to DATABASE_URL, also when written differently", () => {
    const t = url("localhost");
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: t, DATABASE_URL: t })).toThrow(/must differ/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: t, DATABASE_URL: `postgresql://other:pw@127.0.0.1:5433/${TEST_DATABASE_NAME}` })).toThrow(/same database/);
    // Same name on another port is another server: allowed.
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: t, DATABASE_URL: url("localhost", TEST_DATABASE_NAME, "5432") }, silent)).toBe(t);
  });

  it("rejects a remote host by default, including lookalikes and tricks that end up elsewhere", () => {
    for (const host of ["db.example.com", "localhost.attacker.example", "127.0.0.1.nip.io", "10.0.0.5", "0x7f.1", "[::ffff:127.0.0.1]", "db", "localhost%2eevil"]) {
      expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: url(host) }), host).toThrow(/not this computer|not a valid URL/);
    }
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: `postgresql://u:p@localhost:5433@evil.example/${TEST_DATABASE_NAME}` })).toThrow(/not this computer/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: `${url("localhost")}&host=evil.example` })).toThrow(/local socket/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: url("db.example.com"), [REMOTE_OPT_IN]: "1" })).toThrow(/not this computer/);
  });

  it("F-1: allows at most one host= parameter, and only a raw local socket path (Prisma uses the LAST one)", () => {
    const t = (q: string, extra: Record<string, string> = {}) => () => checkTestDatabaseConfig({ TEST_DATABASE_URL: `${url("localhost")}&${q}`, ...extra }, silent);
    // local socket followed by a remote host: Prisma would connect to the remote one
    expect(t("host=/tmp&host=db.shared.example")).toThrow(/more than one host=/);
    // remote host followed by a local socket
    expect(t("host=db.shared.example&host=/tmp")).toThrow(/more than one host=/);
    // two local sockets: still ambiguous, refused
    expect(t("host=/tmp&host=/var/run/postgresql")).toThrow(/more than one host=/);
    // a parameter name Prisma decodes to "host" counts as one
    expect(t("host=/tmp&h%6Fst=db.shared.example")).toThrow(/more than one host=/);
    expect(t("h%6Fst=db.shared.example")).toThrow(/not a local socket path/);
    // a single valid local socket
    expect(t("host=/var/run/postgresql")()).toContain("host=/var/run/postgresql");
    // a single remote host (also with the remote opt-in, which is for the URL's host part only)
    expect(t("host=db.shared.example")).toThrow(/not a local socket path/);
    expect(t("host=db.shared.example", { [REMOTE_OPT_IN]: "true" })).toThrow(/not a local socket path/);
    // not a raw absolute path: encoded slash, relative path, empty value, a path followed by a list
    expect(t("host=%2Ftmp")).toThrow(/not a local socket path/);
    expect(t("host=tmp/sock")).toThrow(/not a local socket path/);
    expect(t("host=")).toThrow(/not a local socket path/);
    expect(t("host")).toThrow(/not a local socket path/);
    // the opt-in never permits duplicates either
    expect(t("host=/tmp&host=db.shared.example", { [REMOTE_OPT_IN]: "true" })).toThrow(/more than one host=/);
  });

  it("F-1: compares the database name as Prisma sends it (not percent-decoded)", () => {
    // Prisma asks the server for "installation_manager%5Ftest" literally - a different database.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: `postgresql://u:p@localhost:5433/installation_manager%5Ftest` })).toThrow(/must name the database/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: `postgresql://u:p@localhost:5433/%69nstallation_manager_test` })).toThrow(/must name the database/);
    // ...and the DATABASE_URL comparison uses the same raw name
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: url("localhost"), DATABASE_URL: `postgresql://x:y@127.0.0.1:5433/${TEST_DATABASE_NAME}` })).toThrow(/same database/);
  });

  it("G-1: never puts any part of the URL (password fragments included) in a validation error", () => {
    const secret = "S3cretTail";
    const urls = [
      // An unencoded "/" after a digits-only password prefix: the rest of the password lands in the path.
      `postgresql://ims:1234/${secret}@localhost:5433/installation_manager_test`,
      `postgresql://ims:5433/${secret}x@db.example.com/installation_manager_test`,
      `postgresql://ims:9/${secret}@127.0.0.1/prod`,
      // ...or in the host part (no "@" at all), or a remote host named after the secret
      `postgresql://${secret}.example.com:5432/installation_manager_test`,
      `postgresql://ims:pw@${secret}.example.com/installation_manager_test`,
      `postgresql://ims:pw@localhost/installation_manager_test?h%ZZst=${secret}`,
      `postgresql://ims:pw@localhost/installation_manager_test?host=${secret}`,
    ];
    for (const u of urls) {
      let message = "";
      try {
        checkTestDatabaseConfig({ TEST_DATABASE_URL: u, DATABASE_URL: APP }, silent);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, u).not.toBe("");
      expect(message, u).not.toMatch(/S3cret|1234|5433\/|@/i);
    }
  });

  it("G-2: compares where DATABASE_URL really connects (a host=/socket replaces its host part)", () => {
    const test = url("localhost"); // 5433, installation_manager_test, TCP loopback
    const sock = (dir: string, extra = "") => `postgresql://app:pw@app.example.com:5433/${TEST_DATABASE_NAME}?host=${dir}${extra}`;
    // hostname plus a local socket: the same local database as TEST_DATABASE_URL
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: sock("/var/run/postgresql") })).toThrow(/same database/);
    // TEST_DATABASE_URL through a socket, DATABASE_URL through loopback TCP, or both through sockets
    const testSock = `${url("localhost")}&host=/var/run/postgresql`;
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: testSock, DATABASE_URL: `postgresql://x:y@127.0.0.1:5433/${TEST_DATABASE_NAME}` })).toThrow(/same database/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: testSock, DATABASE_URL: sock("/var/run/postgresql/") })).toThrow(/same database/);
    // different socket directories: one server may listen on several, so still treated as the same
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: testSock, DATABASE_URL: sock("/tmp") })).toThrow(/same database/);
    // ...but another port or another database name is another target
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: sock("/tmp").replace(":5433/", ":5432/") }, silent)).toBe(test);
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: sock("/tmp").replace(TEST_DATABASE_NAME, "installation_manager") }, silent)).toBe(test);
    // duplicate host= in DATABASE_URL: ambiguous, refused
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: sock("/tmp", "&host=db.example.com") })).toThrow(/DATABASE_URL has more than one host=/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: sock("/tmp", "&h%6Fst=/var/run/postgresql") })).toThrow(/DATABASE_URL has more than one host=/);
    // a normal TCP DATABASE_URL (the documented setup) is unaffected
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: APP }, silent)).toBe(test);
    // a host= naming a TCP host in DATABASE_URL counts as that host, not the URL's host part
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: sock("127.0.0.1") })).toThrow(/same database/);
  });

  it("H-1: only the exact name host= decides where DATABASE_URL connects (Prisma ignores HOST=)", () => {
    const test = url("localhost");
    // Prisma ignores HOST= and connects to the host part: the same local database.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: `postgresql://a:b@localhost:5433/${TEST_DATABASE_NAME}?HOST=db.example.com` })).toThrow(/same database/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: `postgresql://a:b@127.0.0.1:5433/${TEST_DATABASE_NAME}?Host=db.example.com` })).toThrow(/same database/);
    // An encoded exact name still counts (Prisma decodes names).
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: `postgresql://a:b@db.example.com:5433/${TEST_DATABASE_NAME}?h%6Fst=/tmp` })).toThrow(/same database/);
    // A remote host part with an ignored HOST=/tmp is remote: another database.
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: `postgresql://a:b@db.example.com:5433/${TEST_DATABASE_NAME}?HOST=/tmp` }, silent)).toBe(test);
    // The any-case refusal rules are unchanged.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: `${test}&HOST=db.example.com` })).toThrow(/not a local socket path/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: `postgresql://a:b@localhost:5433/x?host=/tmp&HOST=/run` })).toThrow(/DATABASE_URL has more than one host=/);
  });

  it("J-1: a malformed parameter name in DATABASE_URL does not switch off the same-database check", () => {
    const test = url("localhost");
    const app = (q: string, host = "localhost") => `postgresql://a:b@${host}:5433/${TEST_DATABASE_NAME}?${q}`;
    // Prisma ignores the malformed name and connects to the same local database: refused.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: app("x%ZZ=1") })).toThrow(/same database/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: app("schema=public&x%=1&y%4=2") })).toThrow(/same database/);
    // ...and still honours a valid host= next to it.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: app("x%ZZ=1&host=/var/run/postgresql", "db.example.com") })).toThrow(/same database/);
    // A malformed look-alike of "host" is ignored by Prisma, so it cannot move the destination:
    // a loopback host part stays the same local database...
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: app("h%ZZst=db.example.com") })).toThrow(/same database/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: app("ho%7=db.example.com&x%ZZ") })).toThrow(/same database/);
    // ...and a remote host part stays remote (a different database), exactly as Prisma connects.
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: app("h%ZZst=/tmp", "db.example.com") }, silent)).toBe(test);
    // Duplicates are still counted with lenient names.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: app("x%ZZ=1&host=/tmp&HOST=/run") })).toThrow(/DATABASE_URL has more than one host=/);
    // A DATABASE_URL that is not a URL at all fails closed; one for another database system is not this database.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: "not a url" })).toThrow(/DATABASE_URL is not a valid URL/);
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: `mysql://a:b@localhost:5433/${TEST_DATABASE_NAME}` }, silent)).toBe(test);
    // Genuinely different targets with malformed names stay accepted: another database name, another port.
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: `postgresql://a:b@localhost:5433/installation_manager?x%ZZ=1` }, silent)).toBe(test);
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: `postgresql://a:b@localhost:5432/${TEST_DATABASE_NAME}?x%ZZ=1` }, silent)).toBe(test);
    // TEST_DATABASE_URL itself still refuses malformed names.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: `${test}&x%ZZ=1` })).toThrow(/malformed query parameter name/);
  });

  it("K-1: decodes the DATABASE_URL host= value once, as Prisma does, before deciding socket or TCP", () => {
    const test = url("localhost");
    const app = (host: string, name = TEST_DATABASE_NAME, port = "5433") => `postgresql://a:b@127.0.0.8:${port}/${name}?host=${host}`;
    const same = (host: string) => expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: app(host) }), host).toThrow(/same database/);
    const different = (dbUrl: string) => expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: dbUrl }, silent), dbUrl).toBe(test);
    // An encoded socket path is a local socket to Prisma: the same local database - refused.
    same("%2Ftmp%2Fnone");
    same("%2ftmp%2fnone");
    same("%2Fvar%2Frun%2Fpostgresql%2F");
    // A malformed escape later in the value does not hide the socket (Prisma keeps it literally).
    same("%2Ftmp%2Fnone%ZZ");
    same("%2Ftmp%2Fa+b");
    // A raw socket path still works as before.
    same("/var/run/postgresql");
    // Decoded once only: "%252F" is "%2F..." to Prisma, a TCP host name - not this computer's
    // socket, so (with a remote-looking host part of the URL) another server.
    different(`postgresql://a:b@db.example.com:5433/${TEST_DATABASE_NAME}?host=%252Ftmp`);
    // An encoded loopback TCP address is still recognised as local.
    same("%31%32%37.0.0.9");
    // Genuinely different targets stay accepted.
    different(app("%2Ftmp%2Fnone", "installation_manager"));
    different(app("%2Ftmp%2Fnone", TEST_DATABASE_NAME, "5432"));
    // TEST_DATABASE_URL still refuses an encoded socket path.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: `${test}&host=%2Ftmp%2Fnone` })).toThrow(/not a local socket path/);
  });

  it("L-1: other spellings of this computer cannot make DATABASE_URL look like another server", () => {
    expect(isPossiblyLocalHost("localhost")).toBe(true);
    expect(isPossiblyLocalHost("127.0.0.1")).toBe(true);
    expect(isPossiblyLocalHost("[::1]")).toBe(true);
    for (const h of ["0.0.0.0", "127.1", "2130706433", "0x7f000001", "0177.0.0.1", "[::]", "[::ffff:127.0.0.1]", "[0:0:0:0:0:ffff:7f00:1]", "[::127.0.0.1]", "localhost."]) {
      expect(isPossiblyLocalHost(h), h).toBe(true);
    }
    for (const h of ["10.0.0.5", "167772165", "8.8.8.8", "db.example.com", "[2001:db8::1]", "[::ffff:10.0.0.5]"]) expect(isPossiblyLocalHost(h), h).toBe(false);
    // TEST_DATABASE_URL's own host rule stays strict: these still need the remote opt-in.
    for (const h of ["0.0.0.0", "127.1", "2130706433", "0x7f000001"]) {
      expect(isLoopbackHost(h), h).toBe(false);
      expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: url(h) }), h).toThrow(/not this computer/);
    }

    // The same local database through an alternate spelling of this computer: refused.
    const test = url("localhost");
    const app = (h: string, name = TEST_DATABASE_NAME, port = "5433") => `postgresql://a:b@${h}:${port}/${name}`;
    for (const h of ["0.0.0.0", "127.1", "2130706433", "0x7f000001", "127.0.0.1", "localhost", "[::1]", "[::]", "[::ffff:127.0.0.1]"]) {
      expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: app(h) }), h).toThrow(/same database/);
    }
    // ...also when the alternate spelling is a host= value.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: `postgresql://a:b@db.example.com:5433/${TEST_DATABASE_NAME}?host=0x7f000001` })).toThrow(/same database/);
    // Genuinely different targets stay accepted: a remote address, another name, another port.
    for (const dbUrl of [app("10.0.0.5"), app("167772165"), app("0.0.0.0", "installation_manager"), app("127.1", TEST_DATABASE_NAME, "5432")]) {
      expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: dbUrl }, silent), dbUrl).toBe(test);
    }
  });

  it("L-1 with the remote opt-in: an alternate local spelling of TEST_DATABASE_URL is still compared as local", () => {
    const optIn = { [REMOTE_OPT_IN]: "true" };
    for (const h of ["127.1", "0.0.0.0", "2130706433", "0x7f000001"]) {
      // Accepted only because of the opt-in, but it is this computer: the same database as a localhost DATABASE_URL.
      expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: url(h), DATABASE_URL: `postgresql://a:b@localhost:5433/${TEST_DATABASE_NAME}`, ...optIn }), h).toThrow(/same database/);
      expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: url(h), DATABASE_URL: APP, ...optIn }, silent)).toBe(url(h));
    }
    // A remote test server is compared by canonical address: 167772165 is 10.0.0.5.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: url("10.0.0.5"), DATABASE_URL: `postgresql://a:b@167772165:5433/${TEST_DATABASE_NAME}`, ...optIn })).toThrow(/same database/);
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: url("10.0.0.5"), DATABASE_URL: `postgresql://a:b@10.0.0.6:5433/${TEST_DATABASE_NAME}`, ...optIn }, silent)).toBe(url("10.0.0.5"));
  });

  it("I-1: compares the database DATABASE_URL really opens when its path is empty or absent", () => {
    const test = url("localhost");
    const check = (dbUrl: string, extra: Record<string, string> = {}) => () => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: dbUrl, ...extra }, silent);
    // "/" : Prisma sends an empty name, and PostgreSQL opens the database named after the user.
    expect(check(`postgresql://${TEST_DATABASE_NAME}:pw@localhost:5433/`)).toThrow(/same database/);
    expect(check(`postgresql://${TEST_DATABASE_NAME}:pw@127.0.0.1:5433/?schema=public`)).toThrow(/same database/);
    expect(check(`postgresql://${TEST_DATABASE_NAME}@localhost:5433/`)).toThrow(/same database/);
    // ...with the user name percent-decoded, as Prisma does.
    expect(check(`postgresql://installation%5Fmanager_test:pw@localhost:5433/`)).toThrow(/same database/);
    expect(check(`postgresql://%69nstallation_manager_test:pw@localhost:5433/`)).toThrow(/same database/);
    // ...but "+" and a malformed escape are kept literally (another database name).
    expect(check(`postgresql://installation+manager_test:pw@localhost:5433/`)()).toBe(test);
    expect(check(`postgresql://installation%ZZmanager_test:pw@localhost:5433/`)()).toBe(test);
    // No path at all: Prisma asks for "postgres", another database.
    expect(check(`postgresql://${TEST_DATABASE_NAME}:pw@localhost:5433`)()).toBe(test);
    expect(check(`postgresql://${TEST_DATABASE_NAME}:pw@localhost:5433?schema=public`)()).toBe(test);
    // "/" with another user name, an explicit other database, another port, a remote server: accepted.
    expect(check(`postgresql://ims:pw@localhost:5433/`)()).toBe(test);
    expect(check(`postgresql://${TEST_DATABASE_NAME}:pw@localhost:5433/installation_manager`)()).toBe(test);
    expect(check(`postgresql://${TEST_DATABASE_NAME}:pw@localhost:5432/`)()).toBe(test);
    expect(check(`postgresql://${TEST_DATABASE_NAME}:pw@db.example.com:5433/`)()).toBe(test);
    // The same server through other spellings or a socket is still the same database.
    expect(check(`postgresql://${TEST_DATABASE_NAME}:pw@0x7f000001:5433/`)).toThrow(/same database/);
    expect(check(`postgresql://${TEST_DATABASE_NAME}:pw@db.example.com:5433/?host=/var/run/postgresql`)).toThrow(/same database/);
    // A malformed DATABASE_URL still fails closed, and TEST_DATABASE_URL still needs the exact name in its path.
    expect(check("postgresql://u:p@[bad/")).toThrow(/DATABASE_URL is not a valid URL/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: `postgresql://${TEST_DATABASE_NAME}:pw@localhost:5433/` })).toThrow(/must name the database/);
  });

  it("M-1: compares only the first path segment of DATABASE_URL, the database name Prisma sends", () => {
    const test = url("localhost");
    const app = (path: string, user = "ims") => `postgresql://${user}:pw@localhost:5433${path}`;
    const check = (dbUrl: string) => () => checkTestDatabaseConfig({ TEST_DATABASE_URL: test, DATABASE_URL: dbUrl }, silent);
    // Prisma sends "installation_manager_test" for all of these: the same database - refused.
    for (const path of [`/${TEST_DATABASE_NAME}/`, `/${TEST_DATABASE_NAME}/x`, `/${TEST_DATABASE_NAME}/x/y`, `/${TEST_DATABASE_NAME}/../${TEST_DATABASE_NAME}/y`, `/${TEST_DATABASE_NAME}/?schema=public`]) {
      expect(check(app(path)), path).toThrow(/same database/);
    }
    // "//" (an empty first segment) falls back to the user name, as "/" does.
    expect(check(app("//", TEST_DATABASE_NAME))).toThrow(/same database/);
    expect(check(app(`//${TEST_DATABASE_NAME}`, TEST_DATABASE_NAME))).toThrow(/same database/);
    // Different databases stay accepted: another first segment (whatever follows), "//" with another user,
    // a first segment that only contains the name after an encoded slash (sent raw by Prisma).
    for (const dbUrl of [app(`/installation_manager/${TEST_DATABASE_NAME}`), app("/other/x"), app(`//${TEST_DATABASE_NAME}`), app(`/${TEST_DATABASE_NAME}%2Fx`), app(`/installation_manager_test2/`)]) {
      expect(check(dbUrl)(), dbUrl).toBe(test);
    }
    // TEST_DATABASE_URL itself still needs exactly "/installation_manager_test" as its path.
    for (const path of [`/${TEST_DATABASE_NAME}/`, `/${TEST_DATABASE_NAME}/x`, `//${TEST_DATABASE_NAME}`]) {
      expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: `postgresql://t:x@localhost:5433${path}` }), path).toThrow(/must name the database/);
    }
  });

  it("G-2 with the remote opt-in: a local DATABASE_URL socket is not the remote test server, the same remote host is", () => {
    const remote = url("db.example.com");
    const optIn = { [REMOTE_OPT_IN]: "true" };
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: remote, DATABASE_URL: `postgresql://a:b@db.example.com:5433/${TEST_DATABASE_NAME}?host=/tmp`, ...optIn }, silent)).toBe(remote);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: remote, DATABASE_URL: `postgresql://a:b@DB.example.com:5433/${TEST_DATABASE_NAME}`, ...optIn })).toThrow(/same database/);
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: remote, DATABASE_URL: `postgresql://a:b@localhost:5433/${TEST_DATABASE_NAME}?host=db.example.com`, ...optIn })).toThrow(/same database/);
    // the opt-in still never allows duplicate host= values in either URL
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: remote, DATABASE_URL: `postgresql://a:b@localhost:5433/x?host=/tmp&host=/run`, ...optIn })).toThrow(/DATABASE_URL has more than one host=/);
  });

  it("accepts a remote host only with IMS_ALLOW_REMOTE_TEST_DATABASE=true, and says so", () => {
    const warn = vi.fn();
    expect(checkTestDatabaseConfig({ TEST_DATABASE_URL: url("db.example.com"), [REMOTE_OPT_IN]: "true" }, warn)).toBe(url("db.example.com"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("db.example.com"));
    // The opt-in never relaxes the name rule.
    expect(() => checkTestDatabaseConfig({ TEST_DATABASE_URL: url("db.example.com", "prod"), [REMOTE_OPT_IN]: "true" })).toThrow(/must name the database/);
  });

  it("never puts the password in an error", () => {
    const msgs: string[] = [];
    for (const t of [url("db.example.com"), url("localhost", "prod")]) {
      try {
        checkTestDatabaseConfig({ TEST_DATABASE_URL: t.replace(":pw@", ":S3cretValue@") });
      } catch (e) {
        msgs.push((e as Error).message);
      }
    }
    expect(msgs).toHaveLength(2);
    for (const m of msgs) expect(m).not.toContain("S3cretValue");
  });

  it("isLoopbackHost is exact", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.255.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("localhost.")).toBe(false);
    expect(isLoopbackHost("128.0.0.1")).toBe(false);
    expect(isLoopbackHost("")).toBe(false);
  });
});

describe("the guard runs before destructive setup", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("the global setup refuses before `prisma migrate deploy` for a remote or wrongly named database", async () => {
    const execSync = vi.fn();
    vi.doMock("node:child_process", () => ({ execSync }));
    vi.resetModules();
    const { default: setup } = await import("../global-setup");
    for (const bad of [url("db.example.com"), url("localhost", "installation_manager")]) {
      process.env.TEST_DATABASE_URL = bad;
      expect(() => setup()).toThrow();
    }
    expect(execSync).not.toHaveBeenCalled();
    // ...and runs it for the local test database.
    process.env.TEST_DATABASE_URL = url("localhost");
    process.env.DATABASE_URL = APP;
    setup();
    expect(execSync).toHaveBeenCalledWith("npx prisma migrate deploy", expect.objectContaining({ env: expect.objectContaining({ DATABASE_URL: url("localhost") }) }));
  });

  it("each test file's setup refuses before any database client is configured", async () => {
    process.env.TEST_DATABASE_URL = url("db.example.com");
    process.env.DATABASE_URL = "untouched";
    vi.resetModules();
    await expect(import("../setup-env")).rejects.toThrow(/not this computer/);
    expect(process.env.DATABASE_URL).toBe("untouched");
  });

  it("the live-connection check refuses before any statement when connected to another database", async () => {
    const statements: string[] = [];
    const db = {
      $queryRawUnsafe: async <T,>(sql: string) => {
        statements.push(sql);
        return [{ name: "installation_manager" }] as T;
      },
    };
    await expect(assertConnectedToTestDatabase(db)).rejects.toThrow(/Refusing to change database "installation_manager"/);
    expect(statements).toEqual(["SELECT current_database() AS name"]);
  });
});
