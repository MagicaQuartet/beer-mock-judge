import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import { type TLSSocket } from "node:tls";
import Module, { createRequire } from "node:module";
import { cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, isIP, Socket } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { afterAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { selectLanAddresses } from "@/lib/host/lan";
import { MigrationRefusal, migrateDatabase, readMigrations } from "@/lib/migrations/runner";
import {
  addonsAllowed,
  addressesToCover,
  announceWhenListening,
  bundledEngine,
  confineModuleResolution,
  esmConfinementHook,
  EXIT_CODES,
  FRONT_FAILURE_EXIT_MS,
  hostBindable,
  insecureOriginOverTls,
  installOutputRedaction,
  LOCAL_HOST,
  type ModuleInternals,
  openedDatabaseProblem,
  portAvailable,
  READY_PREFIX,
  resolvedOutside,
  runEntryProcess,
  runServerEntry,
  SERVED_DIRS,
  type SyncResolveHook,
  syncConfinementHook,
  TLS_HANDSHAKE_TIMEOUT_MS,
  TLS_SHUTDOWN_DEADLINE_MS,
  type TlsFront,
} from "@/lib/standalone/entry";
import { stopOnDisconnect } from "@/lib/standalone/stop";
import { ensureCertificate, TLS_FILES } from "@/lib/standalone/tls";
import { BJCP_2021_STYLES } from "@/lib/styles/bjcp2021";
import {
  cleanUpEntryTests,
  clients,
  closeRunning,
  databaseInBundle,
  dataInBundle,
  refusesData,
  databaseInTlsDir,
  ENGINE,
  FAKE_DB_URL,
  fakeBundle,
  fakeIo,
  type FakeProcess,
  fakeProcess,
  freePort,
  harness,
  IN_BUNDLE_WHY,
  IN_TLS_DIR_WHY,
  LINK_ONLY,
  linkChain,
  literally,
  moveDatabase,
  NOT_STARTED_LINE,
  openedEnd,
  openedIn,
  refusesDatabase,
  refusesServed,
  refusesUnfollowed,
  ROOT,
  startHttps,
  tempDir,
  TOO_MANY_LINKS,
  UNSERVED,
  withIpc,
} from "@/test/standalone-entry";

const MIGRATIONS = readMigrations(path.join(ROOT, "prisma", "migrations"));
const NAMES = MIGRATIONS.map((migration) => migration.name);

/**
 * The desktop app's step in a refusal given before the data check (25): the
 * server folder moved out of the app folder before a reinstall or an
 * update, which would delete a database in it (#98).
 */
const APP_REINSTALL = "(데스크톱 앱이라면 서버 폴더를 앱 폴더 밖으로 옮긴 뒤 앱을 다시 설치하거나 업데이트해 주세요)";
/** The refusal of a Node that may not load native addons (#75). */
const ADDONS_BLOCKED =
  "이 Node.js는 네이티브 애드온을 불러오지 못하게 실행되어 데이터베이스 엔진을 열 수 없습니다. " +
  "Node.js를 --permission으로 실행한다면 --allow-addons(Node.js 20.12 이상)를 함께 지정하고, --no-addons로 실행한다면 빼고 다시 시작해 주세요" +
  `${APP_REINSTALL}.`;
/** The refusal of a bundle with no engine for the harness's darwin-arm64 (the move, #98). */
const ENGINE_MISSING =
  "서버 폴더에 이 컴퓨터(darwin-arm64)용 데이터베이스 엔진 파일이 없습니다. " +
  "서버 폴더를 다른 이름으로 옮겨 두고 이 컴퓨터용으로 빌드한 서버 폴더를 새로 복사해 주세요(앱이라면 앱 폴더 밖으로 옮긴 뒤 다시 설치해 주세요).";

afterAll(cleanUpEntryTests);

/**
 * The broadcast address of one of this computer's IPv4 subnets (not a /31 or
 * /32, whose formula gives a host address), e.g. 172.25.15.255 on a /22.
 * macOS and Linux accept a listen there, and every connect fails.
 */
const SUBNET_BROADCAST = Object.values(networkInterfaces())
  .flat()
  .flatMap((info) => {
    if (!info || info.internal || info.family !== "IPv4") return [];
    const toInt = (address: string) => address.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
    const mask = toInt(info.netmask);
    if (mask >= 0xfffffffe) return [];
    const broadcast = (toInt(info.address) | ~mask) >>> 0;
    return [[24, 16, 8, 0].map((shift) => (broadcast >>> shift) & 255).join(".")];
  })[0];

/**
 * One of this computer's LAN addresses (a non-internal IPv4 one), which
 * `hostBindable` checks against the real interface list and then probes by
 * listening: not `::1`, which skips the list, nor IPv6 link-local, which the
 * entry refuses (`isIpv6LinkLocal`). `os.networkInterfaces()` lists loopback
 * first.
 */
const PROBED_ADDRESS = Object.values(networkInterfaces())
  .flat()
  .find((info) => !!info && !info.internal && info.family === "IPv4")?.address;

/** What `fn` threw, as message and code. */
function thrown(fn: () => unknown): { message: string; code: unknown } {
  try {
    fn();
  } catch (error) {
    return { message: (error as Error).message, code: (error as NodeJS.ErrnoException).code };
  }
  throw new Error("nothing thrown");
}

// Every child of process.execPath in this file starts through spawnNode. Under
// Electron (the README caller check's Electron form) process.execPath is the app,
// and a child without ELECTRON_RUN_AS_NODE would start the app instead of Node.
// The timeout makes a child that obeys SIGTERM but never exits fail its test
// rather than block the worker (#71).
const CHILD_TIMEOUT_MS = 30_000;

/**
 * What a child of process.execPath gets from this process's env, each only
 * when set: ELECTRON_RUN_AS_NODE, and SystemRoot, which Windows needs
 * (README's minimal environment). Passed on by name, never read: the file
 * reads nothing of the OS (scripts/caller-check.test.ts).
 */
const PASSED_ON = ["ELECTRON_RUN_AS_NODE", "SystemRoot"];

/** A minimal env for a child of process.execPath, with `PASSED_ON` and `extra`. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const passed = PASSED_ON.filter((name) => process.env[name]).map((name): [string, string | undefined] => [name, process.env[name]]);
  return { NODE_ENV: "production", PATH: process.env.PATH, ...Object.fromEntries(passed), ...extra };
}

/** Runs process.execPath with `args`, a `childEnv(extra)` env and a timeout; returns the result and the options it used. */
function spawnNode(args: string[], extra: Record<string, string>, timeout = CHILD_TIMEOUT_MS) {
  const options = { encoding: "utf8" as const, timeout, env: childEnv(extra) };
  return { ...spawnSync(process.execPath, args, options), options };
}

describe("runServerEntry", { timeout: 30_000 }, () => {
  // A test that opened it by mistake must fail, not create a file every worker shares (PR #86 round 2).
  it("uses a FAKE_DB_URL no open can create, in a folder that is a file", () => {
    const file = FAKE_DB_URL.slice("file:".length);
    expect(path.isAbsolute(file)).toBe(true);
    expect(thrown(() => mkdirSync(path.dirname(file), { recursive: true })).code).toEqual(expect.any(String));
    expect(existsSync(file)).toBe(false);
  });

  it("bootstraps a fresh database, hands Next the validated settings on loopback, then starts it", async () => {
    const bundle = fakeBundle();
    const databaseFile = path.join(tempDir(), "맥주 모의 심사", "beer-mock-judge.db");
    const env = { DATABASE_URL: ` file:${databaseFile} `, PRISMA_QUERY_ENGINE_LIBRARY: "/tmp/prisma-engines/evil.node" };
    const { bootstrapDatabase } = await import("@/lib/standalone/bootstrap");
    const run = harness(env, bundle);
    run.deps.bootstrap = async (...args) => {
      const result = await bootstrapDatabase(...args);
      run.log.push("bootstrapped");
      return result;
    };

    expect(await runServerEntry(run.deps)).toBe(0);
    expect(run.log).toEqual([
      "umask 77",
      "addons",
      "confine",
      "bind 127.0.0.1",
      "port 127.0.0.1:3000",
      "client",
      "bootstrapped",
      "watchReady",
      "start server.js",
    ]);
    expect(run.envAtStart).toEqual({
      DATABASE_URL: `file:${databaseFile}`,
      PORT: "3000",
      HOSTNAME: "127.0.0.1",
      PRISMA_QUERY_ENGINE_LIBRARY: path.join(bundle, "src", "generated", "prisma", ENGINE),
    });
    expect(run.disconnects).toBe(1);
    expect(run.stderr).toEqual([]);
    expect(run.stdout).toEqual([`데이터베이스 준비 완료: 마이그레이션 ${NAMES.length}개 적용, 스타일 ${BJCP_2021_STYLES.length}개.\n`]);

    const db = new PrismaClient({ datasourceUrl: `file:${databaseFile}` });
    clients.push(db);
    expect(await db.style.count()).toBe(BJCP_2021_STYLES.length);
  });

  it("passes an explicit HOSTNAME and PORT through", async () => {
    const run = harness({ DATABASE_URL: `file:${path.join(realpathSync(tmpdir()), "data", "app.db")}`, HOSTNAME: "0.0.0.0", PORT: "4123" }, fakeBundle());
    expect(await runServerEntry(run.deps)).toBe(0);
    expect(run.envAtStart).toMatchObject({ HOSTNAME: "0.0.0.0", PORT: "4123" });
    expect(run.log).toContain("port 0.0.0.0:4123");
  });

  it("passes BJCP_LAN_ORIGIN and BJCP_LAN_HTTP to the app unchanged (README \"Contract for callers\")", async () => {
    const env = { DATABASE_URL: FAKE_DB_URL, HOSTNAME: "0.0.0.0", BJCP_LAN_ORIGIN: "http://192.168.0.23:3000", BJCP_LAN_HTTP: "1" };
    const run = harness(env, fakeBundle());
    expect(await runServerEntry(run.deps)).toBe(0);
    expect(run.envAtStart).toMatchObject({ BJCP_LAN_ORIGIN: "http://192.168.0.23:3000", BJCP_LAN_HTTP: "1" });
  });

  it("refuses a HOSTNAME this computer doesn't have as a config error, before migrating", async () => {
    const env = { DATABASE_URL: FAKE_DB_URL, HOSTNAME: "192.0.2.1" };
    const run = harness(env, fakeBundle(), {
      hostBindable: async (hostname) => {
        run.log.push(`bind ${hostname}`);
        return false;
      },
    });
    expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.config);
    expect(run.stderr.join("")).toMatch(/^HOSTNAME 192\.0\.2\.1은\(는\) 이 컴퓨터의 주소가 아닙니다\. .*\n서버를 시작하지 않았습니다\.\n$/);
    expect(run.log).toEqual(["umask 77", "addons", "confine", "bind 192.0.2.1"]);
    expect(env).toEqual({ DATABASE_URL: FAKE_DB_URL, HOSTNAME: "192.0.2.1" });
    expect(run.envAtStart).toBeNull();
  });

  it.each<[string, Record<string, string | undefined>, (bundle: string) => void, RegExp]>([
    ["a bad DATABASE_URL", { DATABASE_URL: "file:./dev.db" }, () => undefined, /절대 경로가 아닙니다/],
    ["a bad HOSTNAME", { DATABASE_URL: FAKE_DB_URL, HOSTNAME: "my-mac.local" }, () => undefined, /^HOSTNAME은/],
    ["a .env file in the bundle", { DATABASE_URL: FAKE_DB_URL }, (b) => writeFileSync(path.join(b, ".env"), "X=1"), /환경 설정 파일\(\.env\)/],
    ["a .ENV file in the bundle", { DATABASE_URL: FAKE_DB_URL }, (b) => writeFileSync(path.join(b, ".ENV"), "X=1"), /환경 설정 파일\(\.ENV\)/],
    [
      "no engine for this computer",
      { DATABASE_URL: FAKE_DB_URL },
      (b) => rmSync(path.join(b, "src", "generated", "prisma", ENGINE)),
      new RegExp(`^${literally(ENGINE_MISSING)}\\n`),
    ],
  ])("refuses %s as a config error, before touching anything", async (_case, env, prepare, message) => {
    const bundle = fakeBundle();
    prepare(bundle);
    const before = { ...env };
    const run = harness(env, bundle);
    expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.config);
    expect(run.stderr.join("")).toMatch(message);
    expect(run.stderr.join("")).toMatch(/\n서버를 시작하지 않았습니다\.\n$/);
    expect(run.log).toEqual(["umask 77"]);
    expect(env).toEqual(before);
    expect(run.envAtStart).toBeNull();
  });

  // The engine, addons and confinement checks run before the database checks (databaseFileProblem,
  // then 25's data check just before Next starts), so a bundle that holds its live database gets
  // their remedies before anything has looked for it: a reinstall, an update or a new copy over the
  // old folder would delete it. Each has the server folder moved aside, or moved out of the app
  // folder, first (PR #92's final round, security m1 and code m1; #98).
  it.each<[string, (bundle: string) => Parameters<typeof harness>[2], string]>([
    [
      "no engine for this computer",
      (bundle) => {
        rmSync(path.join(bundle, "src", "generated", "prisma", ENGINE));
        return {};
      },
      ENGINE_MISSING,
    ],
    ["a Node that may not load native addons", () => ({ addonsAllowed: () => false }), ADDONS_BLOCKED],
    [
      "module lookup that can't be confined",
      (bundle) => ({ confineModules: () => confineModuleResolution({} as ModuleInternals, bundle) }),
      `이 Node.js(${process.version})에서는 모듈 검색 범위를 서버 폴더로 제한할 수 없습니다. Node.js 20.6 이상에서 실행해 주세요${APP_REINSTALL}.`,
    ],
  ])("refuses %s with the database in the bundle, never asking to delete or reinstall over it before moving it", async (_case, prepare, expected) => {
    const bundle = fakeBundle();
    const databaseFile = path.join(bundle, "prisma", "app.db");
    const database = Buffer.concat([Buffer.from("SQLite format 3\0", "latin1"), Buffer.alloc(84)]);
    writeFileSync(databaseFile, database);
    const run = harness({ DATABASE_URL: `file:${databaseFile}` }, bundle, prepare(bundle));
    expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.config);
    const message = run.stderr.join("");
    expect(message).toBe(`${expected}\n${NOT_STARTED_LINE}`);
    // Never told to delete; every reinstall or update comes after the move out of the app folder.
    expect(message).not.toMatch(/지[우운워웁]|삭제/);
    const reinstalls = [...message.matchAll(/설치|업데이트/g)];
    expect(reinstalls.length).toBeGreaterThan(0);
    for (const found of reinstalls) expect(message.slice(0, found.index)).toMatch(/앱 폴더 밖으로 옮긴 뒤 (앱을 )?(다시 )?(설치하거나 )?$/);
    expect(message).toMatch(/서버 폴더를 (다른 이름으로 옮겨 두고|앱 폴더 밖으로 옮긴 뒤)/);
    expect(run.envAtStart).toBeNull();
    expect(readFileSync(databaseFile)).toEqual(database);
  });

  it("refuses when module lookup can't be confined", async () => {
    const run = harness({ DATABASE_URL: FAKE_DB_URL }, fakeBundle(), { confineModules: () => ({ error: "모듈 검색 범위를 제한할 수 없습니다." }) });
    expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.config);
    expect(run.envAtStart).toBeNull();
    expect(run.log).not.toContain("client");
  });

  it("refuses a port in use before migrating, with its own exit code", async () => {
    const run = harness({ DATABASE_URL: FAKE_DB_URL }, fakeBundle(), { portAvailable: async () => false });
    expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.portInUse);
    expect(run.stderr.join("")).toMatch(/^포트 3000을\(를\) 다른 프로그램이 쓰고 있습니다/);
    expect(run.log).not.toContain("client");
    expect(run.log).not.toContain("bootstrap");
    expect(run.envAtStart).toBeNull();
  });

  it.each<[string, unknown, number, RegExp]>([
    ["a migration refusal", new MigrationRefusal("마이그레이션 기록이 이상합니다."), EXIT_CODES.database, /^마이그레이션 기록이 이상합니다\.\n/],
    ["a busy refusal", new MigrationRefusal("다른 프로그램이 씁니다.", { kind: "busy" }), EXIT_CODES.databaseBusy, /^다른 프로그램이 씁니다\./],
    [
      "Prisma's busy timeout",
      Object.assign(new Error("Socket timeout (the database failed to respond)"), { code: "P1008" }),
      EXIT_CODES.databaseBusy,
      /^다른 프로그램이 데이터베이스 파일을 쓰고 있어/,
    ],
    ["any other error", new Error("disk on fire"), EXIT_CODES.database, /^데이터베이스를 준비하지 못했습니다: disk on fire\n/],
  ])("refuses on %s without starting Next, and disconnects", async (_case, error, code, message) => {
    const run = harness({ DATABASE_URL: FAKE_DB_URL }, fakeBundle(), {
      bootstrap: async () => {
        throw error;
      },
    });
    expect(await runServerEntry(run.deps)).toBe(code);
    expect(run.stderr.join("")).toMatch(message);
    expect(run.stderr.join("")).toMatch(/서버를 시작하지 않았습니다\.\n$/);
    expect(run.envAtStart).toBeNull();
    expect(run.log).not.toContain("watchReady");
    expect(run.disconnects).toBe(1);
  });

  it("refuses a database that records a failed migration, end to end, leaving no copy", async () => {
    const dir = tempDir();
    const databaseFile = path.join(dir, "app.db");
    const db = new PrismaClient({ datasourceUrl: `file:${databaseFile}?connection_limit=1` });
    clients.push(db);
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile });
    await db.$executeRaw`INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "logs", "started_at", "applied_steps_count")
      VALUES ('failed-row', 'x', ${NAMES[3]}, 'boom', 0, 0)`;
    await db.$disconnect();

    const { bootstrapDatabase } = await import("@/lib/standalone/bootstrap");
    const run = harness({ DATABASE_URL: `file:${databaseFile}` }, fakeBundle(), { bootstrap: bootstrapDatabase });
    expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.database);
    expect(run.stderr.join("")).toMatch(/실패한\) 마이그레이션 기록이 있습니다/);
    expect(run.envAtStart).toBeNull();
    expect(readdirSync(dir)).toEqual(["app.db"]);
  });

  it("reports a crash when Next's server.js throws while loading", async () => {
    const run = harness({ DATABASE_URL: FAKE_DB_URL }, fakeBundle(), {
      startServer: () => {
        throw new Error("Cannot find module 'next'");
      },
    });
    expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.crash);
    expect(run.stderr.join("")).toMatch(/^서버를 시작하지 못했습니다: Cannot find module 'next'/);
  });

  it("says another program holds the database when it is locked exclusively, end to end", async () => {
    const dir = tempDir();
    const databaseFile = path.join(dir, "app.db");
    const db = new PrismaClient({ datasourceUrl: `file:${databaseFile}?connection_limit=1` });
    clients.push(db);
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile });
    await db.$queryRawUnsafe("PRAGMA locking_mode=EXCLUSIVE");
    await db.$executeRaw`INSERT INTO "User" ("id", "username", "passwordHash", "adultAttestedAt") VALUES ('u7', 'xia', 'h', CURRENT_TIMESTAMP)`;
    try {
      const { bootstrapDatabase } = await import("@/lib/standalone/bootstrap");
      const run = harness({ DATABASE_URL: `file:${databaseFile}?socket_timeout=1` }, fakeBundle(), { bootstrap: bootstrapDatabase });
      expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.databaseBusy);
      expect(run.stderr.join("")).toMatch(/^다른 프로그램이 데이터베이스 파일을 쓰고 있어/);
      expect(run.envAtStart).toBeNull();
    } finally {
      await db.$disconnect();
    }
  });

  it("refuses when this Node may not load native addons (Prisma's engine is one), before anything is written", async () => {
    const databaseFile = path.join(tempDir(), "new", "app.db");
    const env = { DATABASE_URL: `file:${databaseFile}` };
    const run = harness(env, fakeBundle(), {
      addonsAllowed: () => {
        run.log.push("addons");
        return false;
      },
    });
    expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.config);
    expect(run.stderr.join("")).toBe(`${ADDONS_BLOCKED}\n${NOT_STARTED_LINE}`);
    expect(run.log).toEqual(["umask 77", "addons"]);
    expect(env).toEqual({ DATABASE_URL: `file:${databaseFile}` });
    expect(existsSync(path.dirname(databaseFile))).toBe(false);
  });

  describe("with BJCP_TLS_DIR (HTTPS, #74)", () => {
    it("checks both ports, settles the certificate before migrating, and hands Next loopback and the local port", async () => {
      const tlsDir = path.join(tempDir(), "tls");
      const env = { DATABASE_URL: FAKE_DB_URL, HOSTNAME: "0.0.0.0", PORT: "3443", BJCP_TLS_DIR: tlsDir, BJCP_LOCAL_PORT: "3701" };
      const run = harness(env, fakeBundle());
      expect(await runServerEntry(run.deps)).toBe(0);
      expect(run.log).toEqual([
        "umask 77",
        "addons",
        "confine",
        "bind 0.0.0.0",
        "port 0.0.0.0:3443",
        "port 127.0.0.1:3701",
        `certificate ${tlsDir} for 0.0.0.0`,
        "client",
        "bootstrap",
        "watchReady https 0.0.0.0:3443 local 3701",
        "start server.js",
      ]);
      // The TLS listener takes HOSTNAME:PORT; Next gets loopback, so its own requests stay there.
      expect(run.envAtStart).toMatchObject({ HOSTNAME: LOCAL_HOST, PORT: "3701", BJCP_TLS_DIR: tlsDir });
      expect(run.front).toEqual({ key: "KEY", cert: "CERT", sha256: "AA:BB", regenerated: false, port: 3443, hostname: "0.0.0.0", localPort: 3701 });
      expect(run.stdout[0]).toBe("HTTPS 인증서 SHA-256 지문: AA:BB\n");
    });

    it("lets the OS pick the local port by default, checking only PORT, and says when the certificate is new", async () => {
      const tlsDir = path.join(tempDir(), "tls");
      const run = harness({ DATABASE_URL: FAKE_DB_URL, PORT: "3443", BJCP_TLS_DIR: tlsDir }, fakeBundle(), {
        ensureCertificate: async () => ({ key: "KEY", cert: "CERT", sha256: "CC:DD", regenerated: "address", addresses: [] }),
      });
      expect(await runServerEntry(run.deps)).toBe(0);
      expect(run.log.filter((line) => line.startsWith("port "))).toEqual(["port 127.0.0.1:3443"]);
      expect(run.envAtStart).toMatchObject({ HOSTNAME: LOCAL_HOST, PORT: "0" });
      expect(run.front).toMatchObject({ regenerated: true, hostname: "127.0.0.1", port: 3443, localPort: 0 });
      expect(run.stdout[0]).toBe("HTTPS 인증서 SHA-256 지문: CC:DD (이번 시작에서 새로 만들었습니다)\n");
    });

    it("refuses a certificate folder it can't use with exit 24, before migrating", async () => {
      const run = harness({ DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: path.join(tempDir(), "tls") }, fakeBundle(), {
        ensureCertificate: async () => ({ error: "HTTPS 인증서 폴더에 인증서를 만들거나 읽을 수 없습니다(EACCES)." }),
      });
      expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.tls);
      expect(run.stderr.join("")).toBe("HTTPS 인증서 폴더에 인증서를 만들거나 읽을 수 없습니다(EACCES).\n서버를 시작하지 않았습니다.\n");
      expect(run.log).not.toContain("client");
      expect(run.envAtStart).toBeNull();
    });

    it("refuses a BJCP_LOCAL_PORT in use with exit 23, naming it", async () => {
      const run = harness({ DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: path.join(tempDir(), "tls"), BJCP_LOCAL_PORT: "3701" }, fakeBundle(), {
        portAvailable: async (port) => port !== 3701,
      });
      expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.portInUse);
      expect(run.stderr.join("")).toMatch(/^포트 3701\(BJCP_LOCAL_PORT\)을\(를\) 다른 프로그램이 쓰고 있습니다\. /);
      expect(run.envAtStart).toBeNull();
    });

    it.each<[string, (bundle: string) => string]>([
      ["inside the bundle", (bundle) => path.join(bundle, "tls")],
      ["the bundle itself", (bundle) => bundle],
      ["a folder holding the bundle", (bundle) => path.dirname(bundle)],
      [
        "inside the bundle through a symlink, even before it exists",
        (bundle) => {
          const link = path.join(tempDir(), "link");
          symlinkSync(bundle, link);
          return path.join(link, "data", "tls");
        },
      ],
    ])("refuses BJCP_TLS_DIR %s with exit 20, before writing the environment", async (_case, dirFor) => {
      const bundle = fakeBundle();
      const env = { DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: dirFor(bundle) };
      const before = { ...env };
      const run = harness(env, bundle);
      expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.config);
      expect(run.stderr.join("")).toMatch(/^BJCP_TLS_DIR\(.*\)이 서버 폴더\(.*\)와 겹칩니다\. .*\n서버를 시작하지 않았습니다\.\n$/);
      expect(run.log).toEqual(["umask 77", "addons", "confine", "bind 127.0.0.1"]);
      expect(env).toEqual(before);
      expect(existsSync(path.join(bundle, "tls"))).toBe(false);
    });

    it("takes a BJCP_TLS_DIR beside the bundle whose name only starts with the bundle's", async () => {
      const bundle = fakeBundle();
      const run = harness({ DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: `${bundle}-tls` }, bundle);
      expect(await runServerEntry(run.deps)).toBe(0);
    });

    it("has the certificate name BJCP_LAN_ORIGIN's address too, and refuses one that isn't https://<the address served>:<PORT> with exit 20", async () => {
      const tlsDir = path.join(tempDir(), "tls");
      const ok = harness({ DATABASE_URL: FAKE_DB_URL, HOSTNAME: "0.0.0.0", PORT: "3443", BJCP_TLS_DIR: tlsDir, BJCP_LAN_ORIGIN: "https://10.9.8.7:3443" }, fakeBundle());
      expect(await runServerEntry(ok.deps)).toBe(0);
      expect(ok.log).toContain(`certificate ${tlsDir} for 0.0.0.0 and 10.9.8.7`);
      const refused = harness({ DATABASE_URL: FAKE_DB_URL, HOSTNAME: "0.0.0.0", PORT: "3443", BJCP_TLS_DIR: tlsDir, BJCP_LAN_ORIGIN: "https://my-laptop.local:3443" }, fakeBundle());
      expect(await runServerEntry(refused.deps)).toBe(EXIT_CODES.config);
      expect(refused.stderr.join("")).toMatch(/^BJCP_TLS_DIR로 HTTPS로 서비스할 때 BJCP_LAN_ORIGIN은 https:\/\/<이 서버가 여는 IP 주소>:3443 형식이어야 합니다/);
      expect(refused.log).toEqual(["umask 77"]);
    });

    // A wildcard serves every address this computer has, so the invite QR must name one of them;
    // a specific HOSTNAME is the origin's own address (parseServerEnv), already checked.
    it("refuses, before writing anything, a BJCP_LAN_ORIGIN under a wildcard HOSTNAME that isn't this computer's address", async () => {
      for (const hostname of ["0.0.0.0", "::"]) {
        const tlsDir = path.join(tempDir(), "tls");
        const run = harness({ DATABASE_URL: FAKE_DB_URL, HOSTNAME: hostname, PORT: "3443", BJCP_TLS_DIR: tlsDir, BJCP_LAN_ORIGIN: "https://10.9.8.7:3443" }, fakeBundle());
        run.deps.hostBindable = async (host) => {
          run.log.push(`bind ${host}`);
          return host !== "10.9.8.7";
        };
        expect(await runServerEntry(run.deps), hostname).toBe(EXIT_CODES.config);
        expect(run.stderr.join(""), hostname).toBe(
          "BJCP_LAN_ORIGIN의 주소 10.9.8.7은(는) 이 컴퓨터의 주소가 아니라 초대 QR 코드로 접속할 수 없습니다. " +
            `이 컴퓨터의 지금 LAN 주소로 https://<그 주소>:3443 형식으로 지정해 주세요.\n${NOT_STARTED_LINE}`,
        );
        expect(run.log, hostname).toEqual(["umask 77", "addons", "confine", `bind ${hostname}`, "bind 10.9.8.7"]);
        expect(existsSync(tlsDir), hostname).toBe(false);
      }
      const specific = harness({ DATABASE_URL: FAKE_DB_URL, HOSTNAME: "10.9.8.7", PORT: "3443", BJCP_TLS_DIR: path.join(tempDir(), "tls"), BJCP_LAN_ORIGIN: "https://10.9.8.7:3443" }, fakeBundle());
      expect(await runServerEntry(specific.deps)).toBe(0);
      expect(specific.log.filter((line) => line.startsWith("bind "))).toEqual(["bind 10.9.8.7"]);
    });

    it("refuses BJCP_LAN_HTTP=1 with it as a config error, before touching anything", async () => {
      const run = harness({ DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: path.join(tempDir(), "tls"), BJCP_LAN_HTTP: "1" }, fakeBundle());
      expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.config);
      expect(run.stderr.join("")).toMatch(/^BJCP_LAN_HTTP=1과 BJCP_TLS_DIR은 함께 쓸 수 없습니다\./);
      expect(run.log).toEqual(["umask 77"]);
    });
  });

  // In the bundle, a database under a folder Next serves is served to anyone without login (PR #86
  // adversarial H: 200, "SQLite format 3"), and anywhere else there it is lost at an update or when a
  // served-folder remedy has the server folder deleted; in BJCP_TLS_DIR, when its remedy has that
  // folder deleted (#87, #88). Backups are written beside it.
  describe("where the database is (#87)", () => {
    it.each<[string, string[]]>([
      ["under public/", ["public", "data", "app.db"]],
      ["under .next/static/", [".next", "static", "app.db"]],
      ["under a legacy static/", ["static", "app.db"]],
      ["in the bundle itself", ["app.db"]],
      ["in a folder of the bundle Next doesn't serve", ["prisma", "app.db"]],
    ])("refuses a database %s with exit 20, before writing anything", async (_case, parts) => {
      const bundle = fakeBundle();
      const databaseFile = path.join(bundle, ...parts);
      await refusesDatabase(bundle, databaseFile, {}, databaseInBundle(databaseFile, bundle));
      // Over HTTPS and over plain HTTP on the LAN alike.
      await refusesDatabase(bundle, databaseFile, { BJCP_TLS_DIR: path.join(tempDir(), "tls") }, databaseInBundle(databaseFile, bundle));
      await refusesDatabase(bundle, databaseFile, { HOSTNAME: "0.0.0.0", BJCP_LAN_ORIGIN: "http://192.168.0.23:3000", BJCP_LAN_HTTP: "1" }, databaseInBundle(databaseFile, bundle));
    });

    it("refuses a database reached through a symlinked folder, or a symlink, into the bundle, even one whose target doesn't exist yet", async () => {
      const bundle = fakeBundle();
      mkdirSync(path.join(bundle, "public"));
      const outside = tempDir();
      // A folder outside that is a link to the bundle's public/, with and without folders below it to make.
      symlinkSync(path.join(bundle, "public"), path.join(outside, "data"));
      for (const databaseFile of [path.join(outside, "data", "app.db"), path.join(outside, "data", "new", "app.db")]) {
        await refusesDatabase(bundle, databaseFile, {}, databaseInBundle(databaseFile, bundle));
      }
      // The database file a link into the bundle, to a file that doesn't exist yet: SQLite would create it there.
      const dangling = path.join(tempDir(), "app.db");
      symlinkSync(path.join(bundle, "public", "app.db"), dangling);
      await refusesDatabase(bundle, dangling, {}, databaseInBundle(dangling, bundle));
      // The database's folder a link into the bundle, to a folder that doesn't exist yet.
      const nowhere = path.join(tempDir(), "data");
      symlinkSync(path.join(bundle, "public", "data"), nowhere);
      for (const databaseFile of [path.join(nowhere, "app.db"), path.join(nowhere, "new", "app.db")]) {
        await refusesDatabase(bundle, databaseFile, {}, databaseInBundle(databaseFile, bundle));
      }
      // A chain of them, the last one relative to the folder it is really in, reached through a
      // linked folder whose own parent is elsewhere: `..` counts from the real folder, as the OS does.
      const realFolder = path.join(tempDir(), "deep", "real");
      mkdirSync(realFolder, { recursive: true });
      const linkedFolder = path.join(tempDir(), "linked");
      symlinkSync(realFolder, linkedFolder);
      const first = path.join(tempDir(), "first.db");
      const second = path.join(linkedFolder, "second.db");
      symlinkSync(second, first);
      symlinkSync(path.relative(realFolder, path.join(bundle, "public", "chained.db")), path.join(realFolder, "second.db"));
      await refusesDatabase(bundle, first, {}, databaseInBundle(first, bundle));
      expect(existsSync(path.join(bundle, "public", "chained.db"))).toBe(false);
      // Under a served folder that is itself a link out of the bundle: only the path as given is in
      // the bundle, and the served-folder check would refuse it only after migrating.
      const linkedPublic = fakeBundle();
      symlinkSync(tempDir(), path.join(linkedPublic, "public"));
      const underLink = path.join(linkedPublic, "public", "app.db");
      await refusesDatabase(linkedPublic, underLink, {}, databaseInBundle(underLink, linkedPublic));
      // The bundle reached through a link, as the caller may give it (the entry's own folder resolved).
      const bundleLink = path.join(tempDir(), "bundle");
      symlinkSync(bundle, bundleLink);
      const viaLink = path.join(bundleLink, "public", "app.db");
      await refusesDatabase(bundle, viaLink, {}, databaseInBundle(viaLink, bundle));
    });

    it.each<[string, (tlsDir: string) => string]>([
      ["in BJCP_TLS_DIR", (tlsDir) => path.join(tlsDir, "app.db")],
      ["below BJCP_TLS_DIR, before either exists", (tlsDir) => path.join(tlsDir, "data", "app.db")],
      [
        "in BJCP_TLS_DIR through a symlinked folder",
        (tlsDir) => {
          mkdirSync(tlsDir, { recursive: true });
          const link = path.join(tempDir(), "data");
          symlinkSync(tlsDir, link);
          return path.join(link, "app.db");
        },
      ],
      // The entry makes BJCP_TLS_DIR before the database's folder, so the link would lead there by then.
      [
        "below BJCP_TLS_DIR through a symlinked folder, before BJCP_TLS_DIR exists",
        (tlsDir) => {
          const link = path.join(tempDir(), "data");
          symlinkSync(tlsDir, link);
          return path.join(link, "db", "app.db");
        },
      ],
      [
        "below BJCP_TLS_DIR through a link to a folder above it, before either exists",
        (tlsDir) => {
          const link = path.join(tempDir(), "data");
          symlinkSync(path.dirname(tlsDir), link);
          return path.join(link, "tls", "app.db");
        },
      ],
    ])("refuses a database %s with exit 20, before writing anything", async (_case, fileFor) => {
      const tlsDir = path.join(tempDir(), "made-later", "tls");
      const databaseFile = fileFor(tlsDir);
      await refusesDatabase(
        fakeBundle(),
        databaseFile,
        { BJCP_TLS_DIR: tlsDir },
        databaseInTlsDir(databaseFile, tlsDir),
      );
    });

    // Neither exists yet, so only the text tells, once the link in BJCP_TLS_DIR's path, or in the
    // database's, is resolved.
    it("refuses a database below a BJCP_TLS_DIR, either named through a symlinked folder, before either exists", async () => {
      const real = tempDir();
      const link = path.join(tempDir(), "link");
      symlinkSync(real, link);
      const tlsDir = path.join(link, "tls");
      const databaseFile = path.join(real, "tls", "data", "app.db");
      await refusesDatabase(fakeBundle(), databaseFile, { BJCP_TLS_DIR: tlsDir }, databaseInTlsDir(databaseFile, tlsDir));
      const realTlsDir = path.join(real, "tls");
      const linkedFile = path.join(link, "tls", "app.db");
      await refusesDatabase(fakeBundle(), linkedFile, { BJCP_TLS_DIR: realTlsDir }, databaseInTlsDir(linkedFile, realTlsDir));
      // With a real folder between the link and BJCP_TLS_DIR, so the link isn't the deepest part that exists.
      mkdirSync(path.join(real, "x"), { mode: 0o700 });
      const middleTlsDir = path.join(real, "x", "tls");
      const throughMiddle = path.join(link, "x", "tls", "app.db");
      await refusesDatabase(fakeBundle(), throughMiddle, { BJCP_TLS_DIR: middleTlsDir }, databaseInTlsDir(throughMiddle, middleTlsDir));
    });

    it("starts with a database beside the bundle or BJCP_TLS_DIR, in a folder holding either, or one whose name only starts with theirs", async () => {
      const parent = tempDir();
      const bundle = path.join(parent, "server");
      cpSync(fakeBundle(), bundle, { recursive: true });
      const tlsDir = path.join(parent, "data", "tls");
      for (const databaseFile of [
        path.join(parent, "app.db"),
        path.join(parent, "data", "app.db"),
        path.join(parent, "server-data", "app.db"),
        path.join(parent, "data", "tls-old", "app.db"),
      ]) {
        const run = harness({ DATABASE_URL: `file:${databaseFile}`, BJCP_TLS_DIR: tlsDir }, bundle);
        expect(await runServerEntry(run.deps), databaseFile).toBe(0);
        expect(run.log.at(-1), databaseFile).toBe("start server.js");
      }
    });

    // The served-folder remedy that has the server folder deleted holds no database: this refusal
    // comes first, before anything is written (#88).
    it("refuses a database in the bundle before a served folder's link, so deleting the server folder never takes it", async () => {
      const bundle = fakeBundle();
      symlinkSync(tempDir(), path.join(bundle, "public"));
      const databaseFile = path.join(bundle, ".next", "app.db");
      await refusesDatabase(bundle, databaseFile, {}, databaseInBundle(databaseFile, bundle));
    });

    // The check before anything is created follows at most 40 links (`MAX_LINKS`) and refuses a
    // path it can't finish, with nothing created: SQLite would follow up to 201 (PR #92 round 1).
    it("refuses with exit 20 a database at the end of 32 links into the bundle, and a path of more than 40 links wherever it leads", async () => {
      const bundle = fakeBundle();
      mkdirSync(path.join(bundle, "public"));
      const target = path.join(bundle, "public", "c.db");
      const short = linkChain(32, target);
      await refusesDatabase(bundle, short, {}, databaseInBundle(short, bundle));
      for (const long of [linkChain(45, target), linkChain(45, path.join(tempDir(), "outside.db"))]) {
        // macOS and Linux stop at 32 and 40 links themselves (ELOOP); Windows follows more, and the walk stops.
        await refusesUnfollowed(bundle, long, {}, "ELOOP", TOO_MANY_LINKS);
      }
      expect(existsSync(target)).toBe(false);
    });

    // A link to a link through a folder above a BJCP_TLS_DIR not made yet: only the real path of the
    // path through the first link's target names it (PR #92 round 1, lens 3 PL2).
    it("refuses a database whose link leads through another link to below a BJCP_TLS_DIR not made yet", async () => {
      const p = tempDir();
      mkdirSync(path.join(p, "d"), { mode: 0o700 });
      const tlsDir = path.join(p, "d", "tls");
      const m = path.join(tempDir(), "M");
      symlinkSync(p, m);
      const file = path.join(tempDir(), "app.db");
      symlinkSync(path.join(m, "d", "tls", "app.db"), file);
      await refusesDatabase(fakeBundle(), file, { BJCP_TLS_DIR: tlsDir }, databaseInTlsDir(file, tlsDir));
    });

    // The path in DATABASE_URL a link to the real file: the refusal shows the real file, so it is
    // moved and not the link (a relative link moved would lead elsewhere; PR #92 round 1, adversarial C).
    it("shows where a database reached through a link really is, so the file is moved and not the link", async () => {
      const bundle = fakeBundle();
      const real = path.join(bundle, "data", "app.db");
      mkdirSync(path.dirname(real));
      writeFileSync(real, "SQLite format 3\0");
      const link = path.join(tempDir(), "app.db");
      symlinkSync(real, link);
      const run = harness({ DATABASE_URL: `file:${link}` }, bundle);
      expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.config);
      expect(run.stderr.join("")).toBe(
        `DATABASE_URL의 데이터베이스 파일(${link})이 서버 폴더(${bundle}) 안에 있습니다(링크로 이어진 경우 포함). ${IN_BUNDLE_WHY} ` +
          `이미 데이터베이스가 있다면 ${moveDatabase(real)}\n${NOT_STARTED_LINE}`,
      );
      expect(readFileSync(real, "utf8")).toBe("SQLite format 3\0");
    });

    /**
     * The harness with a bootstrap that stands in for SQLite: it hands the entry's `checkOpened` the
     * file `opened` as `PRAGMA database_list` would, and refuses as the real bootstrap does.
     */
    const opening = (env: Record<string, string>, bundle: string, opened: string) =>
      harness(env, bundle, {
        bootstrap: async (_db, options) => {
          const problem = options.checkOpened ? options.checkOpened(opened) : "checkOpened was not passed";
          if (problem !== null) throw new MigrationRefusal(problem);
          return { applied: [], backupFile: null, styles: 108, prunedBackups: 0, unprunedBackups: [], vacuumError: null, vacuumSkipped: false };
        },
      });

    // Where SQLite really opened the file, checked right after the open and before anything is
    // migrated: the check before it can't follow every path SQLite does (`..` after a link, more than
    // 40 links; PR #92 round 1, adversarial A and N1). Exit 21: the file may exist by then.
    it.each<[string, (bundle: string, tlsDir: string) => [string, string]]>([
      ["under the bundle's public/", (bundle) => [path.join(bundle, "public", "app.db"), `서버 폴더(${bundle})`]],
      ["under the bundle's .next/static/", (bundle) => [path.join(bundle, ".next", "static", "app.db"), `서버 폴더(${bundle})`]],
      ["in BJCP_TLS_DIR", (_bundle, tlsDir) => [path.join(tlsDir, "app.db"), `BJCP_TLS_DIR(${tlsDir})`]],
    ])("refuses with exit 21 a database SQLite opened %s, never starting Next", async (_case, place) => {
      const bundle = fakeBundle();
      const tlsDir = path.join(tempDir(), "tls");
      mkdirSync(tlsDir);
      const [opened, where] = place(bundle, tlsDir);
      mkdirSync(path.dirname(opened), { recursive: true });
      writeFileSync(opened, "");
      const databaseFile = path.join(tempDir(), "app.db");
      const run = opening({ DATABASE_URL: `file:${databaseFile}`, BJCP_TLS_DIR: tlsDir }, bundle, opened);
      expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.database);
      const why = where.startsWith("BJCP_TLS_DIR") ? IN_TLS_DIR_WHY : IN_BUNDLE_WHY;
      expect(run.stderr.join("")).toBe(`${openedIn(databaseFile, where, opened)}${why} ${openedEnd(opened)}`);
      expect(run.log.filter((line) => line.startsWith("watchReady") || line.startsWith("start "))).toEqual([]);
    });

    it("refuses with exit 21 a database SQLite opened whose real path can't be found, and starts with one outside both", async () => {
      const bundle = fakeBundle();
      const databaseFile = path.join(tempDir(), "app.db");
      const missing = path.join(tempDir(), "gone", "app.db");
      for (const [opened, reason] of [
        [missing, "ENOENT"],
        ["", "SQLite가 파일 이름을 알려 주지 않았습니다"],
      ]) {
        const run = opening({ DATABASE_URL: `file:${databaseFile}` }, bundle, opened);
        expect(await runServerEntry(run.deps), opened).toBe(EXIT_CODES.database);
        expect(run.stderr.join(""), opened).toBe(
          `DATABASE_URL(${databaseFile})로 SQLite가 연 데이터베이스 파일(${opened})이 서버 폴더나 BJCP_TLS_DIR 안에 있는지 확인하지 못했습니다(${reason}). ` +
            `데이터베이스는 서버 폴더(앱 폴더)와 BJCP_TLS_DIR 밖에 두어야 하니, 심볼릭 링크를 거치지 않는 그 밖의 경로를 DATABASE_URL로 지정해 주세요.\n${NOT_STARTED_LINE}`,
        );
      }
      writeFileSync(databaseFile, "");
      const tlsDir = path.join(tempDir(), "tls");
      mkdirSync(tlsDir);
      const run = opening({ DATABASE_URL: `file:${databaseFile}`, BJCP_TLS_DIR: tlsDir }, bundle, databaseFile);
      expect(await runServerEntry(run.deps)).toBe(0);
      expect(run.log.at(-1)).toBe("start server.js");
    });

    // On Windows, realpathSync.native throws EISDIR on a volume that bypasses the Volume Mount Manager
    // (a RAM disk, some virtual disks; libuv, by reading). The check before the open falls back to the
    // JS realpathSync and passes; this one has no fallback, so every start there refuses, and the
    // message names the drive, since no other path fixes it (PR #92 round 2, lens 1 m2), and moves a
    // database already there as every other refusal of where it is does: the server stopped, never
    // deleted or renamed, with its -journal, -wal and -shm files and the backups, to a regular local
    // drive (PR #92's final round, security n2; #98). Simulated.
    it("refuses with exit 21, naming the drive, when the file SQLite opened has no final path to ask for (EISDIR), moving the database to a regular drive", async () => {
      const bundle = fakeBundle();
      const databaseFile = path.join(tempDir(), "app.db");
      writeFileSync(databaseFile, "");
      const native = realpathSync.native;
      const noFinalPath = vi.spyOn(realpathSync, "native").mockImplementation(((file: string) => {
        if (file === databaseFile) throw Object.assign(new Error(`EISDIR: illegal operation on a directory, realpath '${file}'`), { code: "EISDIR" });
        return native(file);
      }) as typeof realpathSync.native);
      try {
        const run = opening({ DATABASE_URL: `file:${databaseFile}` }, bundle, databaseFile);
        expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.database);
        expect(run.stderr.join("")).toBe(
          `DATABASE_URL(${databaseFile})로 SQLite가 연 데이터베이스 파일(${databaseFile})이 서버 폴더나 BJCP_TLS_DIR 안에 있는지 확인하지 못했습니다(EISDIR). ` +
            "이 드라이브에서는 실제 경로를 확인할 수 없습니다(RAM 디스크나 가상 디스크 등). 데이터베이스와 서버 폴더, BJCP_TLS_DIR은 일반 로컬 드라이브(예: %LOCALAPPDATA%)에 두어 주세요. " +
            "데이터베이스가 그런 드라이브에 있다면 서버를 끈 채로, 지우지 말고 이름도 바꾸지 말고, 실제 데이터베이스 파일과 " +
            "그 옆에서 이름이 그 파일 이름으로 시작하는 파일(-journal, -wal, -shm), 그리고 DATABASE_URL 경로 옆의 백업 파일(이름에 .backup-이 들어간 파일)을 " +
            "모두 일반 로컬 드라이브의 다른 폴더로 옮긴 뒤 DATABASE_URL을 옮긴 경로로 지정해 주세요.\n" +
            NOT_STARTED_LINE,
        );
      } finally {
        noFinalPath.mockRestore();
      }
    });

    // Backups go beside the path in DATABASE_URL as given (`backupFilePath`), not beside the file
    // SQLite opened, so that folder is checked too (PR #92 round 1, adversarial A).
    it("refuses when the folder of the path in DATABASE_URL, where backups go, is in the bundle or BJCP_TLS_DIR, though SQLite opened a file outside", async () => {
      const bundle = fakeBundle();
      mkdirSync(path.join(bundle, "public"));
      const tlsDir = path.join(tempDir(), "tls");
      mkdirSync(tlsDir);
      const outside = path.join(tempDir(), "app.db");
      writeFileSync(outside, "");
      for (const [databaseFile, where, why] of [
        [path.join(bundle, "public", "app.db"), `서버 폴더(${bundle})`, IN_BUNDLE_WHY],
        [path.join(tlsDir, "app.db"), `BJCP_TLS_DIR(${tlsDir})`, IN_TLS_DIR_WHY],
      ]) {
        expect(openedDatabaseProblem(bundle, databaseFile, tlsDir, outside), databaseFile).toBe(
          `DATABASE_URL(${databaseFile})의 폴더가 ${where} 안에 있어 백업 파일이 그 안에 만들어집니다(실제 위치: ${path.dirname(databaseFile)}). ` +
            `${why} ${openedEnd(outside).slice(0, -`\n${NOT_STARTED_LINE}`.length)}`,
        );
      }
      expect(openedDatabaseProblem(bundle, outside, tlsDir, outside)).toBeNull();
    });
  });

  // Next serves these folders to anyone without login, over HTTPS or plain HTTP: a key that got
  // there by any spelling or race (a folder above BJCP_TLS_DIR swapped for a link), or a link that
  // leads to it or to the database, is never served (security, PR #78 round 2; #87).
  describe("the folders Next serves, with or without HTTPS (#85, #87)", () => {
    it("refuses with exit 24, without starting Next, while the bundle's public/ holds a key or PEM file", async () => {
      const bundle = fakeBundle();
      mkdirSync(path.join(bundle, "public", "tls"), { recursive: true });
      writeFileSync(path.join(bundle, "public", "tls", "key.pem"), "planted");
      writeFileSync(path.join(bundle, "public", "logo.svg"), "<svg/>");
      const run = harness({ DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: path.join(tempDir(), "tls") }, bundle);
      expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.tls);
      expect(run.stderr.join("")).toBe(
        `서버 폴더의 public 폴더(${path.join(bundle, "public")})에 인증서나 개인 키 파일이 있습니다: ${path.join("tls", "key.pem")}. ` +
          "이 폴더의 파일은 로그인 없이 누구에게나 보이므로 서버를 시작하지 않습니다. " +
          `그 파일을 지우고, 개인 키가 복사됐을 수 있으니 BJCP_TLS_DIR 폴더도 지운 뒤(다음 시작에서 새 인증서를 만듭니다) 다시 시작해 주세요.\n${NOT_STARTED_LINE}`,
      );
      expect(run.log.filter((line) => line.startsWith("watchReady") || line.startsWith("start "))).toEqual([]);
      // Without HTTPS too: the build refuses a key in the bundle (checkBundle), so this one came later.
      await refusesServed(bundle, (remedy) => `서버 폴더의 public 폴더(${path.join(bundle, "public")})에 인증서나 개인 키 파일이 있습니다: ${path.join("tls", "key.pem")}. ${UNSERVED} 그 파일을 지우고, ${remedy}`);
      // No public/ at all is fine.
      expect(await runServerEntry(harness({ DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: path.join(tempDir(), "tls") }, fakeBundle()).deps)).toBe(0);
      expect(await runServerEntry(harness({ DATABASE_URL: FAKE_DB_URL }, fakeBundle()).deps)).toBe(0);
    });

    // Next lists .next/static/ (served at /_next/static/) and a legacy static/ (at /static/) as it
    // lists public/ (PR #78 round 3: lens 1 m3, lens 3 M1, security deferred item 1).
    it("refuses with exit 24 a key or PEM file in .next/static/ or a legacy static/ as well, and starts beside real assets", async () => {
      expect(SERVED_DIRS).toEqual(["public", path.join(".next", "static"), "static"]);
      for (const [served, file] of [
        [path.join(".next", "static"), path.join("x", "key.pem")],
        ["static", "planted.KEY"],
      ]) {
        const bundle = fakeBundle();
        mkdirSync(path.join(bundle, served, "x"), { recursive: true });
        writeFileSync(path.join(bundle, served, file), "planted");
        writeFileSync(path.join(bundle, served, "x", "app.js"), "");
        await refusesServed(
          bundle,
          (remedy) => `서버 폴더의 ${served} 폴더(${path.join(bundle, served)})에 인증서나 개인 키 파일이 있습니다: ${file}. ${UNSERVED} 그 파일을 지우고, ${remedy}`,
        );
      }
      const bundle = fakeBundle();
      mkdirSync(path.join(bundle, ".next", "static", "chunks"), { recursive: true });
      writeFileSync(path.join(bundle, ".next", "static", "chunks", "app.js"), "");
      mkdirSync(path.join(bundle, "public"));
      writeFileSync(path.join(bundle, "public", "logo.svg"), "<svg/>");
      expect(await runServerEntry(harness({ DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: path.join(tempDir(), "tls") }, bundle).deps)).toBe(0);
      expect(await runServerEntry(harness({ DATABASE_URL: FAKE_DB_URL, HOSTNAME: "0.0.0.0", BJCP_LAN_HTTP: "1" }, bundle).deps)).toBe(0);
    });

    // Next follows links there and the build never leaves one in the bundle (checkBundle), so a link in
    // a served folder was added later and may lead anywhere: here, to a folder holding tls/key.pem and
    // app.db, whose names the key-file check alone would never see (lens 3 M1, security deferred item
    // 3; PR #86 lens 1 n7). Each remedy deletes the link alone: on macOS `rm -rf <link>/` deletes what
    // it leads to and keeps the link (#88).
    it("refuses with exit 24 a symlink in a folder Next serves, or one standing for that folder, whatever it leads to", async () => {
      const stuff = tempDir();
      mkdirSync(path.join(stuff, "tls"));
      writeFileSync(path.join(stuff, "tls", "key.pem"), "planted");
      // A real database header: the data check never reads through a link, which this check refuses as a link.
      writeFileSync(path.join(stuff, "app.db"), "SQLite format 3\0");
      const linked = (bundle: string, served: string, link: string) => (remedy: string) =>
        `서버 폴더의 ${served} 폴더(${path.join(bundle, served)})에 심볼릭 링크가 있습니다: ${link}. ` +
        `빌드는 이 폴더에 링크를 두지 않으니 나중에 생긴 것이고, 어디로든(데이터베이스 폴더나 BJCP_TLS_DIR 폴더로도) 이어질 수 있습니다. ${UNSERVED} ${LINK_ONLY}, ${remedy}`;
      expect(LINK_ONLY).toBe("링크만 지우고(경로 끝에 /를 붙이면 링크가 가리키는 폴더가 지워집니다)");
      for (const served of SERVED_DIRS) {
        const bundle = fakeBundle();
        mkdirSync(path.join(bundle, served, "x"), { recursive: true });
        symlinkSync(stuff, path.join(bundle, served, "x", "assets"));
        await refusesServed(bundle, linked(bundle, served, path.join("x", "assets")));
      }
      // A link to the key file, or to the database, under a harmless name.
      for (const target of [path.join(stuff, "tls", "key.pem"), path.join(stuff, "app.db")]) {
        const fileLink = fakeBundle();
        mkdirSync(path.join(fileLink, "public"));
        symlinkSync(target, path.join(fileLink, "public", "robots.txt"));
        await refusesServed(fileLink, linked(fileLink, "public", "robots.txt"));
      }
      // Each served folder itself a link: the server folder moved aside, never deleted, and copied
      // again, since deleting the link would leave the app without the folder and a copy over the old
      // one keeps the link (PR #86 rounds 1 and 2; moved aside since PR #92 round 2, so a data file the
      // scans can't see is kept too, and for the app moved out of the app folder before the reinstall,
      // #98); static/, which the build never makes, only the link deleted.
      for (const served of SERVED_DIRS) {
        const folderLink = fakeBundle();
        mkdirSync(path.dirname(path.join(folderLink, served)), { recursive: true });
        symlinkSync(stuff, path.join(folderLink, served));
        const fix =
          served === "static"
            ? `빌드는 이 폴더를 만들지 않으니 ${LINK_ONLY}`
            : "그 자리에는 빌드가 만든 폴더가 있어야 하니 서버 폴더를 다른 이름으로 옮겨 두고 새로 복사하고(앱이라면 앱 폴더 밖으로 옮긴 뒤 다시 설치하고)";
        await refusesServed(folderLink, (remedy) => `서버 폴더의 ${served} 폴더(${path.join(folderLink, served)})가 심볼릭 링크입니다. ${UNSERVED} ${fix}, ${remedy}`);
      }
      expect(SERVED_DIRS).toContain("static");
    });

    it("refuses with exit 24 a folder Next serves that isn't a folder, naming the error", async () => {
      const bundle = fakeBundle();
      mkdirSync(path.join(bundle, "public"));
      writeFileSync(path.join(bundle, "static"), "not a folder");
      const listed = thrown(() => readdirSync(path.join(bundle, "static"))).code;
      expect(listed).toEqual(expect.any(String));
      await refusesServed(bundle, () => `서버 폴더의 static 폴더(${path.join(bundle, "static")})를 확인하지 못했습니다(${listed}). ${UNSERVED}`);
    });

    // A served folder replaced by a regular file that holds a database: 24's "isn't a folder" would be
    // given the desktop dialog's "delete the app and install it again", which deletes the file, so the
    // data check reads its header first and refuses with 25's move (PR #92's final round, security n1;
    // #98). The test above keeps 24 for a file there without a data header.
    it("refuses with exit 25, asking to move it, a regular file with a data header in place of a folder Next serves", async () => {
      const sqlite = Buffer.concat([Buffer.from("SQLite format 3\0", "latin1"), Buffer.alloc(84)]);
      const wal = Buffer.from([0x37, 0x7f, 0x06, 0x82, 0, 0x2d, 0xe2, 0x18]);
      for (const [served, bytes] of [
        ["public", sqlite],
        [path.join(".next", "static"), sqlite],
        ["static", wal],
      ] as const) {
        const bundle = fakeBundle();
        const file = path.join(bundle, served);
        rmSync(file, { recursive: true, force: true });
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, bytes);
        await refusesData(bundle, dataInBundle(bundle, [served]));
        expect(readFileSync(file), file).toEqual(bytes);
      }
    });

    // A data file must never be served, nor get a remedy that deletes it. The build refuses one by
    // name (checkBundle), so one in the bundle came later: a leftover, a hard link, a renamed copy.
    // Checked first, so a database named *.key or *.pem is moved, not deleted (PR #92 round 1,
    // adversarial B and N2), with its own exit code, 25, and the same message with or without HTTPS:
    // 25's move has its own code, apart from 24's remedies, which may delete (PR #92 round 2).
    it("refuses with exit 25 a database, journal, WAL or backup, by name anywhere in the bundle or by its header in a folder Next serves, asking to move it", async () => {
      const sqlite = Buffer.concat([Buffer.from("SQLite format 3\0", "latin1"), Buffer.alloc(84)]);
      const journal = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7, 0, 0, 0, 0]);
      const wal = (last: number) => Buffer.from([0x37, 0x7f, 0x06, last, 0, 0x2d, 0xe2, 0x18]);
      const cases: [string[], Buffer][] = [
        [["public", "app.db"], Buffer.from("x")],
        [["public", "x.backup-20260101T000000Z.db"], Buffer.from("x")],
        [[".next", "static", "app.db-journal"], Buffer.from("x")],
        [["data", "app.db"], Buffer.from("x")],
        [["public", "notes.txt"], sqlite],
        [["public", "n.bin"], journal],
        [["static", "w.bin"], wal(0x82)],
        [[".next", "static", "chunks", "w"], wal(0x83)],
        [["public", "a.key"], sqlite],
        [["public", "tls", "key.pem"], sqlite],
      ];
      for (const [parts, bytes] of cases) {
        const bundle = fakeBundle();
        const file = path.join(bundle, ...parts);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, bytes);
        await refusesData(bundle, dataInBundle(bundle, [path.join(...parts)]));
        expect(readFileSync(file), file).toEqual(bytes);
      }
      // A hard link to a database outside, under a data name or any other (lens 1 R5).
      const outside = path.join(tempDir(), "app.db");
      writeFileSync(outside, sqlite);
      const hardLinked = fakeBundle();
      mkdirSync(path.join(hardLinked, "public"));
      linkSync(outside, path.join(hardLinked, "public", "hl.db"));
      linkSync(outside, path.join(hardLinked, "public", "hl.txt"));
      await refusesData(hardLinked, dataInBundle(hardLinked, [path.join("public", "hl.db"), path.join("public", "hl.txt")]));
      // Before a served folder that is a link, whose remedy has the server folder moved aside (24).
      const both = fakeBundle();
      writeFileSync(path.join(both, "prisma", "old.sqlite"), "x");
      symlinkSync(tempDir(), path.join(both, "public"));
      await refusesData(both, dataInBundle(both, [path.join("prisma", "old.sqlite")]));
      // A file without such a header, or with a short one, starts.
      const plain = fakeBundle();
      mkdirSync(path.join(plain, "public"));
      writeFileSync(path.join(plain, "public", "readme.txt"), "SQLite format 2, not this one");
      writeFileSync(path.join(plain, "public", "short.bin"), Buffer.from([0x37, 0x7f]));
      writeFileSync(path.join(plain, "public", "empty.txt"), "");
      expect(await runServerEntry(harness({ DATABASE_URL: FAKE_DB_URL }, plain).deps)).toBe(0);
    });
  });

  // The IPC channel closed while starting (#80): nothing to drain, so nothing is opened. It
  // writes nothing, since the caller may be gone and its end of stdout with it.
  it("stops with 0 before the database step when asked to while starting, touching nothing and writing nothing", async () => {
    const run = harness({ DATABASE_URL: FAKE_DB_URL, PORT: "3701" }, fakeBundle(), { stopRequested: async () => true });
    expect(await runServerEntry(run.deps)).toBe(0);
    expect(run.log).toEqual(["umask 77", "addons", "confine", "bind 127.0.0.1", "port 127.0.0.1:3701"]);
    expect([run.stdout, run.stderr]).toEqual([[], []]);
  });

  it("with HTTPS, writes no fingerprint line when the stop came while the certificate was settled", async () => {
    let stop = false;
    const run = harness({ DATABASE_URL: FAKE_DB_URL, PORT: "3703", BJCP_TLS_DIR: path.join(tempDir(), "tls") }, fakeBundle(), {
      stopRequested: () => stop,
      ensureCertificate: async () => {
        run.log.push("certificate");
        stop = true;
        return { key: "KEY", cert: "CERT", sha256: "AA:BB", regenerated: null, addresses: [] };
      },
    });
    expect(await runServerEntry(run.deps)).toBe(0);
    expect(run.log.at(-1)).toBe("certificate");
    expect([run.stdout, run.stderr]).toEqual([[], []]);
  });

  it("finishes a migration under way when asked to stop during it, then neither writes its summary nor starts Next", async () => {
    let stop = false;
    const run = harness({ DATABASE_URL: FAKE_DB_URL, PORT: "3702", BJCP_TLS_DIR: path.join(tempDir(), "tls") }, fakeBundle(), {
      stopRequested: () => stop,
      bootstrap: async () => {
        run.log.push("bootstrap");
        stop = true;
        return { applied: [], backupFile: null, styles: 108, prunedBackups: 0, unprunedBackups: [], vacuumError: null, vacuumSkipped: false };
      },
    });
    expect(await runServerEntry(run.deps)).toBe(0);
    expect(run.log.slice(-3)).toEqual([expect.stringMatching(/^certificate /), "client", "bootstrap"]);
    expect(run.disconnects).toBe(1);
    // The fingerprint line came before the stop; the summary would have come after it.
    expect(run.stdout).toEqual(["HTTPS 인증서 SHA-256 지문: AA:BB\n"]);
    expect(run.stderr).toEqual([]);
    expect(run.envAtStart).toBeNull();
  });

  it("hands the bootstrap the stop, so one asked for while it migrates skips the start's VACUUM (#93)", async () => {
    let stop = false;
    const seen: boolean[] = [];
    const run = harness({ DATABASE_URL: FAKE_DB_URL, PORT: "3705" }, fakeBundle(), {
      stopRequested: () => stop,
      bootstrap: async (_db, options) => {
        seen.push(options.stopRequested ? await options.stopRequested() : true);
        stop = true;
        seen.push(options.stopRequested ? await options.stopRequested() : false);
        return { applied: [], backupFile: null, styles: 108, prunedBackups: 0, unprunedBackups: [], vacuumError: null, vacuumSkipped: true };
      },
    });
    expect(await runServerEntry(run.deps)).toBe(0);
    expect(seen).toEqual([false, true]);
    expect(run.envAtStart).toBeNull();
  });

  // Each turns off Next's graceful stop (#80), the IPC stop included: an orphan would keep serving.
  it.each(["NEXT_MANUAL_SIG_HANDLE", "NEXT_CPU_PROF", "__NEXT_PRIVATE_CPU_PROFILE"])(
    "refuses %s with 20 before touching anything, and starts with it empty",
    async (name) => {
      const refused = harness({ DATABASE_URL: FAKE_DB_URL, PORT: "3704", [name]: "1" }, fakeBundle());
      expect(await runServerEntry(refused.deps)).toBe(EXIT_CODES.config);
      expect(refused.stderr.join("")).toBe(
        `${name}이(가) 설정되어 있어 서버를 시작하지 않습니다. 이 설정은 서버를 끌 때 진행 중인 요청을 마치고 안전하게 끝내는 동작을 막습니다. ` +
          `${name}을(를) 빼고 다시 시작해 주세요.\n${NOT_STARTED_LINE}`,
      );
      expect(refused.log).toEqual(["umask 77"]);
      const empty = harness({ DATABASE_URL: FAKE_DB_URL, PORT: "3704", [name]: "" }, fakeBundle());
      expect(await runServerEntry(empty.deps)).toBe(0);
      expect(empty.log.at(-1)).toBe("start server.js");
    },
  );

  // README "Contract for callers", the scripts/server-entry.ts header and decisions.md
  // ("Standalone entry contract") state these values for the desktop shell (#61).
  it("keeps the documented exit codes and readiness prefix", () => {
    expect(EXIT_CODES).toEqual({ crash: 1, config: 20, database: 21, databaseBusy: 22, portInUse: 23, tls: 24, dataInBundle: 25 });
    expect(READY_PREFIX).toBe("BJCP_SERVER_READY");
  });
});

describe("runEntryProcess", { timeout: 30_000 }, () => {
  it("binds the real steps: umask first, confinement, redaction, then starts Next", async () => {
    const bundle = fakeBundle();
    const proc = fakeProcess({ DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(await freePort()) });
    const { io, registered, started, listen } = fakeIo(bundle);
    await runEntryProcess(proc, io);

    expect(proc.exitCode).toBeUndefined();
    expect(started).toEqual([path.join(bundle, "server.js")]);
    expect(proc.events[0]).toBe("umask 77");
    expect(proc.events.filter((event) => event.startsWith("umask"))).toEqual(["umask 77"]);
    // Module lookup stops at the bundle, for require and (through the hook) import().
    expect(io.moduleApi._nodeModulePaths!("x")).toEqual([path.join(bundle, "node_modules")]);
    expect(io.moduleApi._resolveLookupPaths!("x", null)).toEqual([path.join(bundle, "node_modules")]);
    expect(io.moduleApi._resolveFilename!("own", null)).toBe(path.join(bundle, "node_modules", "own", "index.js"));
    expect(io.moduleApi._resolveFilename!("fs", null)).toBe("fs");
    expect(thrown(() => io.moduleApi._resolveFilename!("planted", null))).toEqual({
      message: "Refused module outside the server folder: planted",
      code: "MODULE_NOT_FOUND",
    });
    expect(registered).toEqual([`data:text/javascript,${encodeURIComponent(esmConfinementHook(bundle))}`]);
    // The readiness line goes to the process's stdout once Next's server listens.
    (io.http.createServer as () => unknown)();
    listen();
    expect(proc.written.out.at(-1)).toBe(`${READY_PREFIX} {"address":"127.0.0.1","port":4321}\n`);
    // Output is redacted from here on, and a last partial line is flushed on exit.
    proc.stdout.write("GET /join/ABCD2345\n");
    proc.stderr.write("at /join/WXYZ6789");
    proc.onExit();
    expect(proc.written.out.join("")).toMatch(/GET \/join\/\[초대 코드 숨김\]\n$/);
    expect(proc.written.err.join("")).toBe("at /join/[초대 코드 숨김]");
  });

  it("sets the exit code of a config refusal", async () => {
    const proc = fakeProcess({ DATABASE_URL: "file:./x.db" });
    await runEntryProcess(proc, fakeIo(fakeBundle()).io);
    expect(proc.exitCode).toBe(EXIT_CODES.config);
    expect(proc.written.err.join("")).toMatch(/절대 경로가 아닙니다/);
  });

  // The engine would fail on these at the first query, in English, after the folder was made (exit 21).
  it.each(["max_connection_lifetime=abc", "max_idle_connection_lifetime=abc", "socket_timeout=2147484", "connection_limit=99999999999999999999"])(
    "refuses DATABASE_URL ?%s with exit 20 in Korean, before creating the folder",
    async (query) => {
      const databaseFile = path.join(tempDir(), "new", "app.db");
      const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}?${query}`, PORT: String(await freePort()) });
      const { io, started } = fakeIo(fakeBundle());
      await runEntryProcess(proc, io);
      expect(proc.exitCode).toBe(EXIT_CODES.config);
      expect(proc.written.err.join("")).toMatch(/^DATABASE_URL의 \? 뒤 설정을 읽을 수 없습니다.*\n서버를 시작하지 않았습니다\.\n$/);
      expect(started).toEqual([]);
      expect(existsSync(path.dirname(databaseFile))).toBe(false);
    },
  );

  // macOS fails to listen on these with EINVAL, which the port check reported as "in use" (exit 23).
  it.each(["224.0.0.1", "255.255.255.255", "ff02::1"])("refuses HOSTNAME=%s with exit 20, not as a port in use", async (hostname) => {
    const databaseFile = path.join(tempDir(), "new", "app.db");
    const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}`, HOSTNAME: hostname, PORT: String(await freePort()) });
    await runEntryProcess(proc, fakeIo(fakeBundle()).io);
    expect(proc.exitCode).toBe(EXIT_CODES.config);
    expect(proc.written.err.join("")).toMatch(/멀티캐스트나 브로드캐스트 주소라 서버를 열 수 없습니다/);
    expect(existsSync(path.dirname(databaseFile))).toBe(false);
  });

  // Node listens on these (`::%lo0` on every interface), but no URL can carry a zone, so every
  // request Next answered failed with 500 after a "ready" start.
  it.each(["::1%lo0", "::%lo0", "0:0:0:0:0:0:0:0%lo0"])(
    "refuses HOSTNAME=%s, with an IPv6 zone, with exit 20 before creating the folder",
    async (hostname) => {
      const databaseFile = path.join(tempDir(), "new", "app.db");
      const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}`, HOSTNAME: hostname, PORT: String(await freePort()) });
      const { io, started } = fakeIo(fakeBundle());
      await runEntryProcess(proc, io);
      expect(proc.exitCode).toBe(EXIT_CODES.config);
      expect(proc.written.err.join("")).toMatch(
        new RegExp(`^HOSTNAME ${hostname.replace(/\./g, "\\.")}에는 IPv6 영역 ID\\(%로 시작하는 부분\\)가 붙어 있어 쓸 수 없습니다\\. .*\\n서버를 시작하지 않았습니다\\.\\n$`),
      );
      expect(started).toEqual([]);
      expect(existsSync(path.dirname(databaseFile))).toBe(false);
    },
  );

  // A link-local address serves no one, zone or not; 0.0.0.0 in IPv6 form broke Next's own
  // requests on macOS (a server action's redirect went to [::1]).
  it.each<[string, string]>([
    ["fe80::1", "은\\(는\\) IPv6 링크 로컬 주소\\(보통 fe80::로 시작하는 주소\\)라 쓸 수 없습니다\\. "],
    ["fe80::1%lo0", "은\\(는\\) IPv6 링크 로컬 주소\\(보통 fe80::로 시작하는 주소\\)라 쓸 수 없습니다\\. "],
    ["::ffff:0.0.0.0", "은\\(는\\) 0\\.0\\.0\\.0을 IPv6 형식으로 쓴 주소라 쓸 수 없습니다\\. "],
    ["::ffff:0:0", "은\\(는\\) 0\\.0\\.0\\.0을 IPv6 형식으로 쓴 주소라 쓸 수 없습니다\\. "],
  ])("refuses HOSTNAME=%s with exit 20 before creating the folder, naming why", async (hostname, why) => {
    const databaseFile = path.join(tempDir(), "new", "app.db");
    const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}`, HOSTNAME: hostname, PORT: String(await freePort()) });
    const { io, started } = fakeIo(fakeBundle());
    await runEntryProcess(proc, io);
    expect(proc.exitCode).toBe(EXIT_CODES.config);
    expect(proc.written.err.join("")).toMatch(new RegExp(`^HOSTNAME ${hostname.replace(/\./g, "\\.")}${why}.*\\n서버를 시작하지 않았습니다\\.\\n$`));
    expect(started).toEqual([]);
    expect(existsSync(path.dirname(databaseFile))).toBe(false);
  });

  // Only the missing-API refusal names the 20.6 floor. Where module.register throws (`--permission`
  // without `--allow-worker`), a Node with module.registerHooks comes before the grant and what it
  // costs: its hook needs no --allow-worker (run on 22.24.0 and 24.3; 22.15–22.23 and 23.x rest on
  // Node's source), but --permission still needs --allow-addons for Prisma's engine, and that Node
  // must first pass the README "Contract for callers" check. Where registerHooks throws, only a
  // blocking option can be the cause.
  const FLOOR = /제한할 수 없습니다\. Node\.js 20\.6 이상에서 실행해 주세요/;
  const BLOCKED = (detail: string) =>
    new RegExp(
      `제한할 수 없습니다\\(${detail}\\)\\. Node\\.js를 --permission으로 실행한다면 module\\.registerHooks가 있는 Node\\.js` +
        "\\(22\\.x는 22\\.15 이상, 23\\.x는 23\\.5 이상, 또는 24 이상\\)에서 실행해 주세요\\. 그 Node\\.js에서는 --allow-worker 없이 제한할 수 있지만, " +
        "데이터베이스 엔진을 열려면 --allow-addons는 여전히 필요하고, 그 Node\\.js가 README의 \"Contract for callers\"에 있는 확인을 먼저 통과해야 합니다\\. " +
        "이 Node\\.js에서 --allow-worker를 함께 지정해도 되지만, 그러면 워커 스레드가 권한 모델 밖에서 실행될 수 있습니다\\. 그 밖에 모듈 훅 등록을",
    );
  const HOOKS_BLOCKED = (detail: string) =>
    new RegExp(`제한할 수 없습니다\\(${detail}\\)\\. 모듈 훅 등록을 막는 Node\\.js 실행 옵션이 있다면 빼고 다시 시작해 주세요`);
  it.each<[string, (moduleApi: ModuleInternals) => void, RegExp, boolean]>([
    ["a Node with neither module.register nor module.registerHooks", (moduleApi) => delete moduleApi.register, FLOOR, true],
    [
      "a module.register that throws",
      (moduleApi) => {
        moduleApi.register = () => {
          throw new Error("hooks thread failed");
        };
      },
      BLOCKED("hooks thread failed"),
      false,
    ],
    [
      "a module.registerHooks that throws",
      (moduleApi) => {
        moduleApi.registerHooks = () => {
          throw new Error("sync hooks failed");
        };
      },
      HOOKS_BLOCKED("sync hooks failed"),
      false,
    ],
  ])("refuses with exit 20 on %s, starting nothing and leaving the loader as it was", async (_case, breakLoader, message, namesFloor) => {
    const { io, started } = fakeIo(fakeBundle());
    const { _nodeModulePaths, _resolveLookupPaths, _resolveFilename } = io.moduleApi;
    breakLoader(io.moduleApi);
    const databaseFile = path.join(tempDir(), "new", "app.db");
    const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}`, PORT: String(await freePort()) });
    await runEntryProcess(proc, io);
    expect(proc.exitCode).toBe(EXIT_CODES.config);
    const err = proc.written.err.join("");
    expect(err).toMatch(/^이 Node\.js\(v[\d.]+\)에서는 모듈 검색 범위를 서버 폴더로/);
    expect(err).toMatch(message);
    expect(err.includes("20.6")).toBe(namesFloor);
    expect(err).toMatch(/\n서버를 시작하지 않았습니다\.\n$/);
    expect(started).toEqual([]);
    expect(existsSync(path.dirname(databaseFile))).toBe(false);
    expect(io.moduleApi._nodeModulePaths).toBe(_nodeModulePaths);
    expect(io.moduleApi._resolveLookupPaths).toBe(_resolveLookupPaths);
    expect(io.moduleApi._resolveFilename).toBe(_resolveFilename);
  });

  it("installs only the synchronous hook where the loader has module.registerHooks (Node 22.15+ in 22.x, 23.5+ in 23.x, 24+)", async () => {
    const bundle = fakeBundle();
    const { io, registered, started, outside } = fakeIo(bundle);
    const hooks: { resolve: SyncResolveHook }[] = [];
    io.moduleApi.registerHooks = (hook) => {
      hooks.push(hook);
      return { deregister: () => undefined };
    };
    const proc = fakeProcess({ DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(await freePort()) });
    await runEntryProcess(proc, io);
    expect(proc.exitCode).toBeUndefined();
    expect(started).toEqual([path.join(bundle, "server.js")]);
    expect(registered).toEqual([]); // module.register is deprecated (DEP0205), and the sync hook covers import() too
    expect(hooks).toHaveLength(1);
    const resolveTo = (file: string) => () => ({ url: pathToFileURL(file).href });
    expect(hooks[0].resolve("own", {}, resolveTo(path.join(bundle, "node_modules", "own", "index.js")))).toEqual({
      url: pathToFileURL(path.join(bundle, "node_modules", "own", "index.js")).href,
    });
    expect(() => hooks[0].resolve("planted", {}, resolveTo(path.join(outside, "planted", "index.js")))).toThrow(
      "Refused module outside the server folder: planted",
    );
  });

  it("checks the real port before migrating", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const databaseFile = path.join(tempDir(), "app.db");
      const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}`, PORT: String(port) });
      await runEntryProcess(proc, fakeIo(fakeBundle()).io);
      expect(proc.exitCode).toBe(EXIT_CODES.portInUse);
      expect(existsSync(databaseFile)).toBe(false);
    } finally {
      server.close();
    }
  });

  it("refuses a HOSTNAME this computer doesn't have, with the real check", async () => {
    const databaseFile = path.join(tempDir(), "app.db");
    const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}`, HOSTNAME: "192.0.2.1", PORT: String(await freePort()) });
    await runEntryProcess(proc, fakeIo(fakeBundle()).io);
    expect(proc.exitCode).toBe(EXIT_CODES.config);
    expect(proc.written.err.join("")).toMatch(/^HOSTNAME 192\.0\.2\.1은\(는\) 이 컴퓨터의 주소가 아닙니다/);
    expect(existsSync(databaseFile)).toBe(false);
  });

  // The listen there works, so only the interface check refuses it. Skipped without an IPv4 subnet.
  it.skipIf(SUBNET_BROADCAST === undefined)("refuses a subnet's broadcast HOSTNAME as not this computer's, with the real check", async () => {
    const databaseFile = path.join(tempDir(), "new", "app.db");
    const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}`, HOSTNAME: SUBNET_BROADCAST, PORT: String(await freePort()) });
    await runEntryProcess(proc, fakeIo(fakeBundle()).io);
    expect(proc.exitCode).toBe(EXIT_CODES.config);
    expect(proc.written.err.join("")).toMatch(new RegExp(`^HOSTNAME ${SUBNET_BROADCAST!.replace(/\./g, "\\.")}은\\(는\\) 이 컴퓨터의 주소가 아닙니다`));
    expect(existsSync(path.dirname(databaseFile))).toBe(false);
  });

  // The interface check's success path with the real list, on any computer with IPv6 sockets
  // (like every real start in this file, whose port check probes ::1): the IPv4-mapped loopback
  // isn't in the skip list, matches lo0's 127.0.0.1 in the list, and listens. Without IPv6 the
  // listen gets EAFNOSUPPORT, so this fails rather than skips.
  it("starts on ::ffff:127.0.0.1, found in the real interface list, with the real check", async () => {
    const bundle = fakeBundle();
    const proc = fakeProcess({ DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, HOSTNAME: "::ffff:127.0.0.1", PORT: String(await freePort()) });
    const { io, started } = fakeIo(bundle);
    await runEntryProcess(proc, io);
    expect(proc.written.err.join("")).toBe("");
    expect(proc.exitCode).toBeUndefined();
    expect(started).toEqual([path.join(bundle, "server.js")]);
  });

  // The same with a LAN address. Skipped without a LAN IPv4 address.
  it.skipIf(PROBED_ADDRESS === undefined)("starts on one of this computer's own LAN addresses, with the real check", async () => {
    const bundle = fakeBundle();
    const proc = fakeProcess({ DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, HOSTNAME: PROBED_ADDRESS, PORT: String(await freePort()) });
    const { io, started } = fakeIo(bundle);
    await runEntryProcess(proc, io);
    expect(proc.written.err.join("")).toBe("");
    expect(proc.exitCode).toBeUndefined();
    expect(started).toEqual([path.join(bundle, "server.js")]);
  });

  it("reports an unexpected failure as a crash", async () => {
    const proc = fakeProcess({ DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(await freePort()) });
    const { io } = fakeIo(fakeBundle(), {
      createClient: () => {
        throw new Error("engine failed to load");
      },
    });
    await runEntryProcess(proc, io);
    expect(proc.exitCode).toBe(EXIT_CODES.crash);
    expect(proc.written.err.join("")).toMatch(/^서버를 시작하지 못했습니다: engine failed to load\n$/);
  });

  it("refuses with exit 20 before creating the folder when this Node may not load native addons", async () => {
    const databaseFile = path.join(tempDir(), "new", "app.db");
    const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}`, PORT: String(await freePort()) });
    proc.dlopen = (_module, filename) => {
      proc.events.push(`dlopen ${filename}`);
      throw Object.assign(new Error("Cannot load native addon because loading addons is disabled."), { code: "ERR_DLOPEN_DISABLED" });
    };
    const bundle = fakeBundle();
    const { io, started } = fakeIo(bundle);
    await runEntryProcess(proc, io);
    expect(proc.exitCode).toBe(EXIT_CODES.config);
    expect(proc.written.err.join("")).toMatch(/^이 Node\.js는 네이티브 애드온을 불러오지 못하게 실행되어 /);
    // The probe never names a file that could exist: server.js is a file, not a folder.
    expect(proc.events).toContain(`dlopen ${path.join(bundle, "server.js", "addon-probe.node")}`);
    expect(started).toEqual([]);
    expect(existsSync(path.dirname(databaseFile))).toBe(false);
  });

  describe("with an IPC channel (forked, as the desktop shell starts it, #80)", () => {
    const appDb = () => `file:${path.join(tempDir(), "app.db")}`;

    const watching = (proc: FakeProcess) => ["disconnect", "SIGTERM", "SIGINT"].map((event) => proc.listenerCount(event));
    const errorListeners = (proc: FakeProcess) => [proc.stdout, proc.stderr].map((stream) => (stream as unknown as EventEmitter).listenerCount("error"));
    const tick = () => new Promise((resolve) => process.nextTick(resolve));

    // Node keeps a process alive while its channel is open and it has a "disconnect" listener
    // (the real-channel tests under stopOnDisconnect show it), so a refusal would never end. The
    // signal handler stays: without it, a signal in the last milliseconds would take Node's
    // default and end the process by the signal instead of its code. Signal handles are unref'd.
    it("watches the channel only while Next runs: a refusal or a crash stops watching but keeps a signal from replacing its code, a start keeps watching", async () => {
      const refused = fakeProcess({ DATABASE_URL: "file:./x.db" });
      withIpc(refused);
      await runEntryProcess(refused, fakeIo(fakeBundle()).io);
      expect([refused.exitCode, ...watching(refused)]).toEqual([EXIT_CODES.config, 0, 1, 1]);
      // A listener exists, so Node's default (an exit by the signal) never runs, and it asks for nothing.
      expect([refused.emit("SIGTERM", "SIGTERM"), refused.emit("SIGINT", "SIGINT")]).toEqual([true, true]);
      expect([refused.exitCode, refused.events.filter((event) => event.startsWith("exit"))]).toEqual([EXIT_CODES.config, []]);
      // And it ends through process.exit with its code once the loop drains, skipping the teardown
      // that restores the default; never from the "exit" event, which a fatal error emits first.
      refused.emit("exit", EXIT_CODES.config);
      expect(refused.events.filter((event) => event.startsWith("exit"))).toEqual([]);
      refused.emit("beforeExit", EXIT_CODES.config);
      expect(refused.events.filter((event) => event.startsWith("exit"))).toEqual([`exit ${EXIT_CODES.config}`]);

      const crashed = fakeProcess({ DATABASE_URL: appDb(), PORT: String(await freePort()) });
      withIpc(crashed);
      const io = fakeIo(fakeBundle()).io;
      io.requireServer = () => {
        throw new Error("server.js failed to load");
      };
      await runEntryProcess(crashed, io);
      expect([crashed.exitCode, ...watching(crashed)]).toEqual([EXIT_CODES.crash, 0, 1, 1]);
      crashed.emit("SIGTERM", "SIGTERM");
      expect([crashed.exitCode, crashed.events.filter((event) => event.startsWith("exit"))]).toEqual([EXIT_CODES.crash, []]);

      // Until the ready line, a signal is a stop request too.
      const started = fakeProcess({ DATABASE_URL: appDb(), PORT: String(await freePort()) });
      withIpc(started);
      await runEntryProcess(started, fakeIo(fakeBundle()).io);
      expect([started.exitCode, ...watching(started), ...errorListeners(started)]).toEqual([undefined, 1, 1, 1, 1, 1]);

      // Without a channel nothing listens, as before #80: a signal takes Node's default.
      const byHand = fakeProcess({ DATABASE_URL: appDb(), PORT: String(await freePort()) });
      await runEntryProcess(byHand, fakeIo(fakeBundle()).io);
      expect([byHand.exitCode, ...watching(byHand), ...errorListeners(byHand)]).toEqual([undefined, 0, 0, 0, 0, 0]);
      const refusedByHand = fakeProcess({ DATABASE_URL: "file:./x.db" });
      await runEntryProcess(refusedByHand, fakeIo(fakeBundle()).io);
      refusedByHand.emit("beforeExit", EXIT_CODES.config);
      expect([refusedByHand.exitCode, ...watching(refusedByHand), refusedByHand.events.filter((event) => event.startsWith("exit"))]).toEqual([EXIT_CODES.config, 0, 0, 0, []]);
    });

    // Node reads the channel's end only when the event loop polls, and nothing before the first
    // check turns it with a reused certificate or without HTTPS (the port probes end on a
    // nextTick), so the check waits one turn (`settled`).
    it.each([
      ["closed before it ran, without HTTPS", false, "before"],
      ["closed before it ran, with a reused certificate", true, "before"],
      ["closed while it starts, without HTTPS", false, "after"],
    ] as const)("stops with 0 before migrating when the channel %s, creating no database and writing nothing", async (_name, secure, when) => {
      const databaseFile = path.join(tempDir(), "new", "app.db");
      const tlsDir = path.join(tempDir(), "tls");
      if (secure) expect(await ensureCertificate(tlsDir, addressesToCover("127.0.0.1", null))).toHaveProperty("sha256");
      const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}`, PORT: String(await freePort()), ...(secure ? { BJCP_TLS_DIR: tlsDir } : {}) });
      const channel = withIpc(proc);
      const { io, started } = fakeIo(fakeBundle());
      if (when === "before") channel.close();
      const running = runEntryProcess(proc, io);
      if (when === "after") channel.close();
      await running;
      expect(proc.exitCode).toBeUndefined();
      expect(started).toEqual([]);
      expect(existsSync(path.dirname(databaseFile))).toBe(false);
      expect(proc.written).toEqual({ out: [], err: [] });
      expect(watching(proc)).toEqual([0, 1, 1]);
      // A second stop as it ends (a SIGTERM after the disconnect) can't turn its exit 0 into a signal's.
      proc.emit("SIGTERM", "SIGTERM");
      expect([proc.exitCode, proc.events.filter((event) => event.startsWith("exit"))]).toEqual([undefined, []]);
      proc.emit("beforeExit", 0);
      expect(proc.events.filter((event) => event.startsWith("exit"))).toEqual(["exit 0"]);
    });

    it.each([
      ["the channel closes", (proc: FakeProcess, channel: ReturnType<typeof withIpc>) => channel.close()],
      ["a SIGTERM comes", (proc: FakeProcess) => proc.emit("SIGTERM", "SIGTERM")],
      ["a SIGINT comes", (proc: FakeProcess) => proc.emit("SIGINT", "SIGINT")],
    ])("finishes the migration when %s during it, then exits 0, writing nothing and starting no Next", async (_name, ask) => {
      const databaseFile = path.join(tempDir(), "app.db");
      const proc = fakeProcess({ DATABASE_URL: `file:${databaseFile}`, PORT: String(await freePort()) });
      const channel = withIpc(proc);
      const fake = fakeIo(fakeBundle());
      const io = {
        ...fake.io,
        createClient: (url: string) => {
          ask(proc, channel);
          return fake.io.createClient(url);
        },
      };
      await runEntryProcess(proc, io);
      expect(proc.exitCode).toBeUndefined();
      expect(fake.started).toEqual([]);
      expect(proc.written).toEqual({ out: [], err: [] });
      const db = new PrismaClient({ datasourceUrl: `file:${databaseFile}` });
      clients.push(db);
      expect(await db.style.count()).toBe(BJCP_2021_STYLES.length);
    });

    it("once ready, runs Next's SIGTERM cleanup when the channel closes; a stop asked for while Next started runs on the tick after the ready line", async () => {
      for (const ask of ["close while running", "close while starting", "SIGTERM while starting", "SIGINT while starting"] as const) {
        const proc = fakeProcess({ DATABASE_URL: appDb(), PORT: String(await freePort()) });
        const channel = withIpc(proc);
        const { io, listen } = fakeIo(fakeBundle());
        const requireServer = io.requireServer;
        io.requireServer = (serverJs) => {
          requireServer(serverJs);
          if (ask === "close while starting") channel.close();
          if (ask === "SIGTERM while starting") proc.emit("SIGTERM", "SIGTERM");
          if (ask === "SIGINT while starting") proc.emit("SIGINT", "SIGINT");
        };
        await runEntryProcess(proc, io);
        await channel.delivered();
        const signals: string[] = [];
        // What Next's server.js does: make its server, listen, and then (its own "listening"
        // listener runs after the entry's) register its cleanup.
        (io.http.createServer as () => unknown)();
        listen();
        proc.on("SIGTERM", (signal: string) => signals.push(signal));
        expect(proc.written.out.at(-1), ask).toMatch(new RegExp(`^${READY_PREFIX} `));
        expect(signals, ask).toEqual([]);
        await tick();
        // The startup handler is gone (Next's cleanup has the signals from here on), and a stop asked for runs.
        expect([proc.listenerCount("SIGTERM"), proc.listenerCount("SIGINT")], ask).toEqual([1, 0]);
        if (ask === "close while running") {
          expect(signals, ask).toEqual([]);
          channel.close();
          await channel.delivered();
        }
        expect(signals, ask).toEqual(["SIGTERM"]);
        expect(proc.exitCode, ask).toBeUndefined();
        expect(proc.events.filter((event) => event.startsWith("exit")), ask).toEqual([]);
      }
    });

    // Nothing would ever stop such a server: a Next that no longer registers its cleanup.
    it("exits 1 when a stop finds nothing listening for SIGTERM once the server is ready", async () => {
      const proc = fakeProcess({ DATABASE_URL: appDb(), PORT: String(await freePort()) });
      const channel = withIpc(proc);
      const { io, listen } = fakeIo(fakeBundle());
      await runEntryProcess(proc, io);
      (io.http.createServer as () => unknown)();
      listen();
      await tick();
      channel.close();
      await channel.delivered();
      expect(proc.events.filter((event) => event.startsWith("exit"))).toEqual(["exit 1"]);
      expect(proc.written.err).toEqual([]);
    });

    // A caller that died took its end of the pipes with it: before Next's handlers exist, an
    // unhandled EPIPE 'error' event would end the process with exit 1.
    it("with a channel, ignores a write that fails because the caller is gone (EPIPE)", async () => {
      const proc = fakeProcess({ DATABASE_URL: appDb(), PORT: String(await freePort()) });
      withIpc(proc);
      // An 'error' event nobody listens for throws from emit(): caught here, so its absence is an
      // assertion, not an uncaught exception vitest reports apart from the test.
      const emitThrew: unknown[] = [];
      let emitted = 0;
      for (const stream of [proc.stdout, proc.stderr]) {
        const write = stream.write.bind(stream) as (text: string) => boolean;
        (stream as unknown as { write: (text: string) => boolean }).write = (text) => {
          setImmediate(() => {
            emitted++;
            try {
              (stream as unknown as EventEmitter).emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
            } catch (error) {
              emitThrew.push(error);
            }
          });
          return write(text);
        };
      }
      await runEntryProcess(proc, fakeIo(fakeBundle()).io);
      proc.stderr.write("a line after the caller died\n");
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(emitThrew).toEqual([]);
      expect(emitted).toBeGreaterThanOrEqual(2);
      expect(proc.exitCode).toBeUndefined();
      expect(proc.written.out).toHaveLength(1);
      expect(errorListeners(proc)).toEqual([1, 1]);
    });
  });

  describe("HTTPS (BJCP_TLS_DIR), with real sockets and a stand-in for Next", () => {
    afterAll(closeRunning);

    /**
     * A request over TLS that trusts only `cert` and checks that it names `host`, as a pinned client
     * would. `allowPartialTrustChain` lets the pinned certificate itself be the trust anchor:
     * BoringSSL (Electron's Node) takes a self-signed certificate as its own issuer only with
     * keyCertSign, which a server leaf doesn't have, where OpenSSL 3 takes it without. The chain is
     * still verified and the name still checked; another certificate is still refused.
     */
    function pinnedRequest(host: string, port: number, cert: string, requestPath = "/", method = "GET", headers: Record<string, string> = {}, agent: https.Agent | false = false) {
      return new Promise<{ status: number; type: string | undefined; body: string; fingerprint: string; connection: string | undefined }>((resolve, reject) => {
        const req = https.request({ host, port, path: requestPath, method, headers, ca: cert, allowPartialTrustChain: true, agent }, (res) => {
          const fingerprint = (res.socket as TLSSocket).getPeerCertificate().fingerprint256;
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode!, type: res.headers["content-type"], body, fingerprint, connection: res.headers.connection }));
        });
        req.on("error", reject);
        req.end();
      });
    }

    /** What a plain-HTTP request gets: `status <n>`, or the error code when no reply came. */
    function plainRequest(host: string, port: number, requestPath = "/", method = "GET", headers: Record<string, string> = {}) {
      return new Promise<string>((resolve) => {
        const req = http.request({ host, port, path: requestPath, method, headers, agent: false }, (res) => {
          res.resume();
          resolve(`status ${res.statusCode}`);
        });
        req.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
        req.setTimeout(5000, () => req.destroy(Object.assign(new Error("no reply"), { code: "TIMEOUT" })));
        req.end();
      });
    }

    const LAN = selectLanAddresses(networkInterfaces())[0] as string | undefined;
    const bracket = (host: string) => (isIP(host) === 6 ? `[${host}]` : host);

    /**
     * Starts the entry with HTTPS on `hostname` and checks it from each of `hosts`: a page over TLS
     * from the certificate the ready line names (which must name the host), Next seeing an
     * encrypted socket, an https invite origin, a working server-action redirect, an empty reply
     * to plain HTTP on PORT, and Next's own listener on 127.0.0.1 only, on `localPort` when given.
     */
    async function servesHttps(hostname: string, hosts: string[], fixedLocalPort?: number): Promise<void> {
        const tlsDir = path.join(tempDir(), "data", "tls");
        const port = await freePort();
        // Set only while sharing, and only to an address this server answers on (parseServerEnv).
        const loopbackOnly = ["127.0.0.1", "::1", "localhost"].includes(hostname);
        const lanOrigin = !loopbackOnly && LAN ? `https://${LAN}:${port}` : undefined;
        const run = await startHttps({
          DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`,
          HOSTNAME: hostname,
          PORT: String(port),
          BJCP_TLS_DIR: tlsDir,
          ...(lanOrigin === undefined ? {} : { BJCP_LAN_ORIGIN: lanOrigin }),
          ...(fixedLocalPort === undefined ? {} : { BJCP_LOCAL_PORT: String(fixedLocalPort) }),
        });
        expect(run.proc.written.err.join("")).toBe("");
        expect(run.proc.exitCode).toBeUndefined();

        const cert = readFileSync(path.join(tlsDir, TLS_FILES.cert), "utf8");
        const sha256 = new X509Certificate(cert).fingerprint256;
        // The invite QR's address (BJCP_LAN_ORIGIN) is named (`addressesToCover`).
        if (lanOrigin) expect(new X509Certificate(cert).checkIP(LAN!)).toBe(LAN);
        expect(run.ready).toMatchObject({ port, tls: { sha256, regenerated: true } });
        if (hostname !== "localhost") expect(run.ready!.address).toBe(hostname);
        expect(run.proc.written.out.join("")).toContain(`HTTPS 인증서 SHA-256 지문: ${sha256} (이번 시작에서 새로 만들었습니다)\n`);
        const local = run.ready!.local!;
        expect(local).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        const localPort = Number(new URL(local).port);
        expect(localPort).not.toBe(port);
        // Next turns a PORT of 0 into 3000: only the entry's listen() override gives it the
        // OS's pick.
        expect(localPort).not.toBe(3000);
        if (fixedLocalPort !== undefined) expect(localPort).toBe(fixedLocalPort);
        expect(run.next()!.address()).toEqual({ address: "127.0.0.1", family: "IPv4", port: localPort });

        for (const host of hosts) {
          // A page, over TLS, from the certificate the ready line names; Next saw an encrypted socket.
          const page = await pinnedRequest(host, port, cert);
          expect(page.status, host).toBe(200);
          expect(page.fingerprint).toBe(sha256);
          const loopback = ["127.0.0.1", "::1", "localhost"].includes(host);
          expect(JSON.parse(page.body), host).toEqual({ encrypted: true, invite: loopback ? (lanOrigin ?? null) : `https://${bracket(host)}:${port}` });
          // A fetch-style server action's redirect: Next fetches it from itself, on loopback.
          const action = await pinnedRequest(host, port, cert, "/action", "POST");
          expect([action.status, action.type, action.body.length > 0], host).toEqual([303, "text/x-component", true]);
          // Plain HTTP on PORT: the TLS listener closes without a reply.
          expect(await plainRequest(host, port), host).toBe("ECONNRESET");
        }
        expect(run.proc.written.err.join("")).not.toContain("failed to get redirect response");

        // Next's own listener answers plain HTTP on loopback only.
        expect(await plainRequest("127.0.0.1", localPort)).toBe("status 200");
        expect(await plainRequest("::1", localPort)).toBe("ECONNREFUSED");
        if (LAN) expect(await plainRequest(LAN, localPort)).toBe("ECONNREFUSED");
        await run.close();
    }

    // The wildcards are reached on loopback and, when this computer has one, on its LAN address,
    // which the certificate must name (`mustCoverAddresses`).
    it.each<[string, string[]]>([
      ["127.0.0.1", ["127.0.0.1"]],
      ["localhost", ["localhost"]],
      ["::1", ["::1"]],
      ["0.0.0.0", ["127.0.0.1", ...(LAN ? [LAN] : [])]],
      ["::", ["::1", "127.0.0.1", ...(LAN ? [LAN] : [])]],
    ])("serves HTTPS for HOSTNAME=%s with its own certificate; nothing on PORT answers plain HTTP; Next listens on 127.0.0.1 only", servesHttps, 30_000);

    // Skipped only on a computer with no LAN IPv4 address.
    it.skipIf(LAN === undefined)("serves HTTPS for HOSTNAME=<this computer's LAN address> the same way", () => servesHttps(LAN!, [LAN!]), 30_000);

    it("puts Next on the BJCP_LOCAL_PORT given", async () => servesHttps("127.0.0.1", ["127.0.0.1"], await freePort()), 30_000);

    /** Resolves with how long after connecting the server closed a raw TCP client that sends `bytes` (null after `limitMs`). */
    function closedAfter(port: number, bytes: Buffer | null, limitMs: number) {
      return new Promise<number | null>((resolve) => {
        const started = Date.now();
        const socket = connect(port, "127.0.0.1", () => {
          if (bytes) socket.write(bytes);
        });
        socket.on("error", () => undefined);
        const timer = setTimeout(() => {
          socket.destroy();
          resolve(null);
        }, limitMs);
        socket.on("close", () => {
          clearTimeout(timer);
          resolve(Date.now() - started);
        });
      });
    }

    /**
     * Whether a new connection to `port` is accepted, and the error if not. By outcome, not by
     * time: Windows reports a refused connect only after its SYN retries (about 1.5 s, loopback
     * included), as long as a probe accepted and closed at a short deadline takes.
     */
    function refused(port: number) {
      return new Promise<{ connected: boolean; code: string | undefined }>((resolve) => {
        let connected = false;
        const socket = connect(port, "127.0.0.1", () => {
          connected = true;
          socket.destroy();
        });
        let code: string | undefined;
        socket.on("error", (error: NodeJS.ErrnoException) => (code = error.code));
        socket.on("close", () => resolve({ connected, code }));
      });
    }

    // Node only reports a handshake that runs out and never closes it: without the entry's
    // destroy, idle clients would hold file descriptors until none was left (S-M1).
    it("closes, silently, a client that never finishes the TLS handshake: one that sends nothing, or half a ClientHello", async () => {
      expect(TLS_HANDSHAKE_TIMEOUT_MS).toBe(10_000);
      const port = await freePort();
      const run = await startHttps(
        { DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(port), BJCP_TLS_DIR: path.join(tempDir(), "tls") },
        undefined,
        { handshakeTimeoutMs: 300 },
      );
      expect(run.ready).not.toBeNull();
      const [idle, partial] = await Promise.all([
        closedAfter(port, null, 3000),
        closedAfter(port, Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01]), 3000),
      ]);
      for (const [name, after] of [["idle", idle], ["partial", partial]] as const) {
        expect(after, name).not.toBeNull();
        expect(after!, name).toBeGreaterThanOrEqual(250);
        expect(after!, name).toBeLessThan(2000);
      }
      expect(run.proc.written.err.join("")).toBe("");
      await run.close();
    }, 30_000);

    // Next's server-action check compares only the host, so a page at http://<host>:<PORT> that
    // an on-path attacker serves would pass it; nothing legitimate is served there over http.
    it("refuses, with an empty 403, a request over TLS that could change something from an origin other than https://", async () => {
      const port = await freePort();
      const tlsDir = path.join(tempDir(), "tls");
      const run = await startHttps({ DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(port), BJCP_TLS_DIR: tlsDir });
      const cert = readFileSync(path.join(tlsDir, TLS_FILES.cert), "utf8");
      const post = (origin: string) => pinnedRequest("127.0.0.1", port, cert, "/action", "POST", { origin });
      for (const origin of [`http://127.0.0.1:${port}`, "null", "HTTP://127.0.0.1", `ws://127.0.0.1:${port}`]) {
        expect(await post(origin), origin).toMatchObject({ status: 403, body: "" });
      }
      // The refusal closes the connection: through a keep-alive agent (agent: false asks for
      // Connection: close itself, so only this can tell).
      const keepAlive = new https.Agent({ keepAlive: true });
      try {
        const refused = await pinnedRequest("127.0.0.1", port, cert, "/action", "POST", { origin: `http://127.0.0.1:${port}` }, keepAlive);
        expect(refused).toMatchObject({ status: 403, body: "", connection: "close" });
      } finally {
        keepAlive.destroy();
      }
      for (const origin of [`https://127.0.0.1:${port}`, `HTTPS://127.0.0.1:${port}`]) {
        expect((await post(origin)).status, origin).toBe(303);
      }
      // No Origin (a same-origin GET, curl), or a method that changes nothing: Next decides.
      expect((await pinnedRequest("127.0.0.1", port, cert, "/action", "POST")).status).toBe(303);
      expect((await pinnedRequest("127.0.0.1", port, cert, "/", "GET", { origin: `http://127.0.0.1:${port}` })).status).toBe(200);
      // Next's own plain-HTTP listener on loopback isn't encrypted and is never refused.
      const local = Number(new URL(run.ready!.local!).port);
      expect(await plainRequest("127.0.0.1", local, "/action", "POST", { origin: `http://127.0.0.1:${local}` })).toBe("status 303");
      await run.close();
    }, 30_000);

    it("is refused by a client that pins another certificate, though it has the same names and profile", async () => {
      const port = await freePort();
      const tlsDir = path.join(tempDir(), "tls");
      const run = await startHttps({ DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(port), BJCP_TLS_DIR: tlsDir });
      const cert = readFileSync(path.join(tlsDir, TLS_FILES.cert), "utf8");
      const otherDir = path.join(tempDir(), "other-tls");
      expect(await ensureCertificate(otherDir, addressesToCover("127.0.0.1", null))).toHaveProperty("sha256");
      const other = readFileSync(path.join(otherDir, TLS_FILES.cert), "utf8");
      expect(new X509Certificate(other).fingerprint256).not.toBe(new X509Certificate(cert).fingerprint256);
      expect(new X509Certificate(other).subject).toBe(new X509Certificate(cert).subject);
      // The control: the pinned certificate is accepted.
      expect((await pinnedRequest("127.0.0.1", port, cert)).status).toBe(200);
      const refused = await pinnedRequest("127.0.0.1", port, other).then(
        () => null,
        (error: NodeJS.ErrnoException) => error.code ?? error.message,
      );
      expect(refused).toEqual(expect.any(String));
      await run.close();
    }, 30_000);

    // Next's SIGTERM/SIGINT cleanup closes its server, then exits; the handed-over sockets are
    // counted on the TLS listener, so without the entry's close Next would exit mid-request.
    it("lets HTTPS requests in flight finish when Next closes, stops accepting, and closes stalled connections at the deadline", async () => {
      expect(TLS_SHUTDOWN_DEADLINE_MS).toBe(10_000);
      const port = await freePort();
      const tlsDir = path.join(tempDir(), "tls");
      // A long handshake limit, so only the shutdown deadline can close the idle client.
      const run = await startHttps(
        { DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(port), BJCP_TLS_DIR: tlsDir },
        undefined,
        { handshakeTimeoutMs: 60_000, shutdownDeadlineMs: 1500 },
      );
      const cert = readFileSync(path.join(tlsDir, TLS_FILES.cert), "utf8");
      const events: string[] = [];
      const idle = closedAfter(port, null, 10_000);
      const slow = pinnedRequest("127.0.0.1", port, cert, "/slow").then((res) => {
        events.push("response");
        return res;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      const started = Date.now();
      const closed = new Promise<number>((resolve) =>
        run.next()!.close(() => {
          events.push("closed");
          resolve(Date.now() - started);
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await refused(port)).toEqual({ connected: false, code: "ECONNREFUSED" }); // nothing listens any more
      expect(await slow).toMatchObject({ status: 200, body: "slow but complete" });
      const closedAt = await closed;
      expect(events).toEqual(["response", "closed"]);
      // The idle client held the TLS listener open until the deadline destroyed it.
      expect(closedAt).toBeGreaterThanOrEqual(1400);
      expect(closedAt).toBeLessThan(5000);
      expect(await idle).not.toBeNull();
      expect(run.front()!.listening).toBe(false);
      expect(run.proc.written.err.join("")).toBe("");
    }, 30_000);

    // Next's own close waits with no limit for a request in flight on its listener (`local`, the
    // desktop window's); the deadline ends that one too (lens 2, PR #78 round 2; #80 relies on it).
    it("closes a stalled request on Next's own listener (local) at the deadline too", async () => {
      const port = await freePort();
      const run = await startHttps(
        { DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(port), BJCP_TLS_DIR: path.join(tempDir(), "tls") },
        undefined,
        { handshakeTimeoutMs: 60_000, shutdownDeadlineMs: 1000 },
      );
      const local = Number(new URL(run.ready!.local!).port);
      const stalled = plainRequest("127.0.0.1", local, "/stall");
      await new Promise((resolve) => setTimeout(resolve, 150));
      const started = Date.now();
      const closedAt = await new Promise<number>((resolve) => run.next()!.close(() => resolve(Date.now() - started)));
      // Without the deadline only the client's own 5 s timeout would end it.
      expect(closedAt).toBeGreaterThanOrEqual(900);
      expect(closedAt).toBeLessThan(4000);
      expect(await stalled).toBe("ECONNRESET");
      expect(run.proc.written.err.join("")).toBe("");
    }, 30_000);

    // #80: the desktop shell's child.disconnect() (or its death) is the stop, since Node's kill()
    // on Windows ends the process at once. A SIGTERM or SIGINT during the drain (Ctrl+C in a
    // terminal, or #61's quit sequence, which sends SIGTERM on POSIX too) must change nothing.
    it("runs Next's cleanup when the IPC channel closes: requests in flight finish on PORT and local, nothing new is accepted, the rest closes at the deadline, then it exits 0", async () => {
      const port = await freePort();
      const tlsDir = path.join(tempDir(), "tls");
      const run = await startHttps(
        { DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(port), BJCP_TLS_DIR: tlsDir },
        undefined,
        { handshakeTimeoutMs: 60_000, shutdownDeadlineMs: 1500 },
        true,
      );
      const cert = readFileSync(path.join(tlsDir, TLS_FILES.cert), "utf8");
      const local = Number(new URL(run.ready!.local!).port);
      const events = run.proc.events;
      // Timed at the exit itself, not after the probes below, which take 1-1.5 s each on Windows.
      let exitedAt: number | undefined;
      const exit = run.proc.exit;
      run.proc.exit = (code) => {
        if (code === 0) exitedAt ??= Date.now() - started;
        exit(code);
      };
      const idle = closedAfter(port, null, 10_000);
      const slow = pinnedRequest("127.0.0.1", port, cert, "/slow").then((res) => (events.push("https response"), res));
      const slowLocal = plainRequest("127.0.0.1", local, "/slow").then((res) => (events.push("local response"), res));
      await new Promise((resolve) => setTimeout(resolve, 150));
      const started = Date.now();
      run.channel!.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      run.proc.emit("SIGTERM", "SIGTERM"); // mid-drain; before the probes, whose refusal is slow on Windows
      expect(await refused(port)).toEqual({ connected: false, code: "ECONNREFUSED" }); // nothing listens any more
      expect(await plainRequest("127.0.0.1", local)).toBe("ECONNREFUSED");
      expect(await slow).toMatchObject({ status: 200, body: "slow but complete" });
      expect(await slowLocal).toBe("status 200");
      for (let waited = 0; !events.includes("exit 0") && waited < 5000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
      // The idle client held the TLS listener open until the deadline destroyed it.
      expect(exitedAt).toBeGreaterThanOrEqual(1400);
      expect(exitedAt).toBeLessThan(5000);
      expect(await idle).not.toBeNull();
      const seen = events.filter((event) => !event.startsWith("write") && !event.startsWith("dlopen") && !event.startsWith("umask"));
      // The two responses may come in either order.
      expect([...seen.slice(0, 2), ...seen.slice(2, 4).sort(), ...seen.slice(4)]).toEqual([
        "next SIGTERM",
        "next SIGTERM",
        "https response",
        "local response",
        "exit 0",
      ]);
      expect([run.front()!.listening, run.next()!.listening]).toEqual([false, false]);
      expect(run.proc.exitCode).toBeUndefined();
      expect(run.proc.written.err.join("")).toBe("");
    }, 30_000);

    // A stop that comes after the entry required server.js but before the ready line waits for
    // it: with HTTPS, Next's cleanup then closes both listeners (the entry's close is installed
    // just before the ready line). Without HTTPS the ready line comes before Next's own
    // "listening" listener registers its cleanup, so the stop runs on the next tick. A signal
    // then is the same stop, not Node's default, and Next's cleanup runs once, after the line.
    it.each([
      ["the channel closes", "with", true],
      ["the channel closes", "without", false],
      ["a SIGTERM comes", "with", true],
      ["a SIGINT comes", "without", false],
    ] as const)(
      "carries out a stop asked for while Next starts once the server is ready: %s, %s HTTPS",
      async (ask, _name, secure) => {
        const run = await startHttps(
          {
            DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`,
            PORT: String(await freePort()),
            ...(secure ? { BJCP_TLS_DIR: path.join(tempDir(), "tls") } : {}),
          },
          async (channel, proc) => {
            if (ask === "the channel closes") {
              channel!.close();
              await channel!.delivered();
            } else if (ask === "a SIGTERM comes") proc.emit("SIGTERM", "SIGTERM");
            else proc.emit("SIGINT", "SIGINT");
          },
          undefined,
          true,
        );
        expect(run.ready).not.toBeNull();
        for (let waited = 0; !run.proc.events.includes("exit 0") && waited < 5000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
        const events = run.proc.events.filter((event) => event.startsWith("next ") || event.startsWith("exit") || event === "write out");
        // The ready line is the last line written before Next's cleanup.
        expect(events.slice(events.lastIndexOf("write out"))).toEqual(["write out", "next SIGTERM", "exit 0"]);
        expect(run.proc.written.out.at(-1)).toMatch(new RegExp(`^${READY_PREFIX} `));
        expect(run.next()!.listening).toBe(false);
        if (secure) expect(run.front()!.listening).toBe(false);
        expect(run.proc.written.err.join("")).toBe("");
      },
      20_000,
    );

    // Node frees an upgraded socket from the HTTP server's list, so closeAllConnections() misses
    // it, and Next leaves an upgrade with no matching route open: without the entry's own count of
    // Next's sockets, Next's close would never call back and a stopped entry would never exit.
    it("closes an upgrade held open on local at the deadline, so a stop still exits 0", async () => {
      const run = await startHttps(
        { DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(await freePort()), BJCP_TLS_DIR: path.join(tempDir(), "tls") },
        undefined,
        { handshakeTimeoutMs: 60_000, shutdownDeadlineMs: 1000 },
        true,
      );
      const local = Number(new URL(run.ready!.local!).port);
      const held = connect(local, "127.0.0.1");
      held.on("error", () => undefined);
      const heldClosed = new Promise<number>((resolve) => {
        held.on("close", () => resolve(Date.now()));
        setTimeout(() => {
          held.destroy();
          resolve(Number.POSITIVE_INFINITY);
        }, 8000).unref();
      });
      await new Promise((resolve) => held.once("connect", resolve));
      held.write(`GET /no-such-ws HTTP/1.1\r\nHost: 127.0.0.1:${local}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();
      run.channel!.close();
      for (let waited = 0; !run.proc.events.includes("exit 0") && waited < 5000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(run.proc.events.filter((event) => event.startsWith("next ") || event.startsWith("exit"))).toEqual(["next SIGTERM", "exit 0"]);
      const closedAt = (await heldClosed) - started;
      expect(closedAt).toBeGreaterThanOrEqual(900);
      expect(closedAt).toBeLessThan(5000);
      expect(run.next()!.listening).toBe(false);
    }, 30_000);

    // Each socket Next's server was given leaves the entry's set when it closes, so the set stays
    // as small as what is open over a long run: the deadline then destroys only open sockets.
    it("forgets each of Next's sockets once it closes, so the deadline destroys only those still open", async () => {
      const run = await startHttps(
        { DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(await freePort()), BJCP_TLS_DIR: path.join(tempDir(), "tls") },
        undefined,
        { handshakeTimeoutMs: 60_000, shutdownDeadlineMs: 1000 },
        true,
      );
      const local = Number(new URL(run.ready!.local!).port);
      // Three connections that open and close (agent: false sends "Connection: close").
      for (let i = 0; i < 3; i++) expect(await plainRequest("127.0.0.1", local)).toBe("status 200");
      await new Promise((resolve) => setTimeout(resolve, 100));
      // An upgrade held open, so the deadline fires.
      const held = connect(local, "127.0.0.1");
      held.on("error", () => undefined);
      await new Promise((resolve) => held.once("connect", resolve));
      held.write(`GET /no-such-ws HTTP/1.1\r\nHost: 127.0.0.1:${local}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const destroyed: boolean[] = [];
      const destroy = Socket.prototype.destroy;
      const spy = vi.spyOn(Socket.prototype, "destroy").mockImplementation(function (this: Socket, error?: Error) {
        if ((this as unknown as { server?: unknown }).server === run.next()) destroyed.push(this.closed);
        return destroy.call(this, error);
      });
      try {
        run.channel!.close();
        for (let waited = 0; !run.proc.events.includes("exit 0") && waited < 5000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
      } finally {
        spy.mockRestore();
      }
      expect(run.proc.events.filter((event) => event.startsWith("exit"))).toEqual(["exit 0"]);
      // The held upgrade, destroyed while open; never one of the three that had closed.
      expect(destroyed).toContain(false);
      expect(destroyed).not.toContain(true);
    }, 30_000);

    // The OS may give Next's 127.0.0.1 listener PORT itself when BJCP_LOCAL_PORT is 0: the
    // TLS listener would then bind beside it on another address, and plain HTTP would answer there.
    it("closes Next and exits 1, saying a restart picks another port, when Next got PORT as its own port", async () => {
      const port = await freePort();
      const proc = fakeProcess({ DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(port), BJCP_TLS_DIR: path.join(tempDir(), "tls") });
      const listened: (() => void)[] = [];
      let closes = 0;
      const server = { once: (_event: string, listener: () => void) => void listened.push(listener), address: () => ({ address: "127.0.0.1", port }), close: () => void closes++ };
      const createTls = vi.fn();
      const io = { ...fakeIo(fakeBundle()).io, http: { createServer: (() => server) as unknown }, tls: { createServer: createTls } };
      await runEntryProcess(proc, io);
      // What Next's server.js does: make its server, which then listens.
      (io.http.createServer as () => unknown)();
      expect(listened).toHaveLength(1);
      for (const listener of listened) listener();
      expect(createTls).not.toHaveBeenCalled();
      expect(closes).toBe(1);
      expect(proc.exitCode).toBe(EXIT_CODES.crash);
      expect(proc.written.err.join("")).toBe(
        `운영체제가 Next의 내부 연결(127.0.0.1)에 PORT와 같은 포트 ${port}을(를) 주어 HTTPS로 그 포트를 열 수 없습니다. 다시 시작하면 다른 포트를 고릅니다.\n`,
      );
      expect(proc.written.out.join("")).not.toContain(READY_PREFIX);
    });

    // Nothing runs any more, so a channel left open must not keep the process from ending by
    // itself, as it does without one (#80).
    it("stops watching an IPC channel when the HTTPS listener fails after Next listened", async () => {
      const port = await freePort();
      const proc = fakeProcess({ DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(port), BJCP_TLS_DIR: path.join(tempDir(), "tls") });
      withIpc(proc);
      const listened: (() => void)[] = [];
      const server = { once: (_event: string, listener: () => void) => void listened.push(listener), address: () => ({ address: "127.0.0.1", port }), close: () => undefined };
      const io = { ...fakeIo(fakeBundle()).io, http: { createServer: (() => server) as unknown }, tls: { createServer: vi.fn() } };
      await runEntryProcess(proc, io);
      const watching = () => ["disconnect", "SIGTERM", "SIGINT"].map((event) => proc.listenerCount(event));
      expect(watching()).toEqual([1, 1, 1]);
      (io.http.createServer as () => unknown)();
      for (const listener of listened) listener();
      expect([proc.exitCode, ...watching()]).toEqual([EXIT_CODES.crash, 0, 1, 1]);
    });

    async function startOnce(tlsDir: string, databaseFile: string, hostname: string) {
      const run = await startHttps({ DATABASE_URL: `file:${databaseFile}`, HOSTNAME: hostname, PORT: String(await freePort()), BJCP_TLS_DIR: tlsDir });
      await run.close();
      expect(run.proc.written.err.join("")).toBe("");
      return run.ready!.tls!;
    }

    it("keeps the certificate across restarts; loopback in any form needs no new one", async () => {
      const tlsDir = path.join(tempDir(), "tls");
      const databaseFile = path.join(tempDir(), "app.db");
      const first = await startOnce(tlsDir, databaseFile, "127.0.0.1");
      expect(first.regenerated).toBe(true);
      expect(await startOnce(tlsDir, databaseFile, "127.0.0.1")).toEqual({ sha256: first.sha256, regenerated: false });
      expect(await startOnce(tlsDir, databaseFile, "::1")).toEqual({ sha256: first.sha256, regenerated: false });
      expect(await startOnce(tlsDir, databaseFile, "localhost")).toEqual({ sha256: first.sha256, regenerated: false });
    }, 30_000);

    // Skipped only on a computer with no LAN IPv4 address.
    it.skipIf(LAN === undefined)("makes a new certificate when HOSTNAME is an address the old one doesn't name, then keeps it", async () => {
      const tlsDir = path.join(tempDir(), "tls");
      const databaseFile = path.join(tempDir(), "app.db");
      const first = await startOnce(tlsDir, databaseFile, "127.0.0.1");
      const moved = await startOnce(tlsDir, databaseFile, LAN!);
      expect(moved.regenerated).toBe(true);
      expect(moved.sha256).not.toBe(first.sha256);
      expect(await startOnce(tlsDir, databaseFile, LAN!)).toEqual({ sha256: moved.sha256, regenerated: false });
      // The new certificate kept the old one's addresses, so going back needs no new one either.
      expect(await startOnce(tlsDir, databaseFile, "127.0.0.1")).toEqual({ sha256: moved.sha256, regenerated: false });
    }, 30_000);

    it("refuses BJCP_LAN_HTTP=1 with exit 20, before creating the database or certificate folder", async () => {
      const databaseFile = path.join(tempDir(), "new", "app.db");
      const tlsDir = path.join(tempDir(), "tls");
      const run = await startHttps({ DATABASE_URL: `file:${databaseFile}`, PORT: String(await freePort()), BJCP_TLS_DIR: tlsDir, BJCP_LAN_HTTP: "1" });
      expect(run.proc.exitCode).toBe(EXIT_CODES.config);
      expect(run.proc.written.err.join("")).toMatch(/^BJCP_LAN_HTTP=1과 BJCP_TLS_DIR은 함께 쓸 수 없습니다\./);
      expect(existsSync(path.dirname(databaseFile))).toBe(false);
      expect(existsSync(tlsDir)).toBe(false);
      expect(run.next()).toBeUndefined();
    });

    it("exits 24 when the certificate folder can't be made, before creating the database folder", async () => {
      const databaseFile = path.join(tempDir(), "new", "app.db");
      const blocker = path.join(tempDir(), "file");
      writeFileSync(blocker, "");
      const run = await startHttps({ DATABASE_URL: `file:${databaseFile}`, PORT: String(await freePort()), BJCP_TLS_DIR: path.join(blocker, "tls") });
      expect(run.proc.exitCode).toBe(EXIT_CODES.tls);
      expect(run.proc.written.err.join("")).toMatch(/^HTTPS 인증서 폴더\(BJCP_TLS_DIR: .*\)를 만들거나 .*저장할 수 없습니다\(ENOTDIR\)\. .*\n서버를 시작하지 않았습니다\.\n$/);
      expect(existsSync(path.dirname(databaseFile))).toBe(false);
      expect(run.next()).toBeUndefined();
    });

    // A port taken between the check and the listen: Next listens on loopback, so without this
    // the process would run with nothing on PORT.
    it("closes Next and exits 1 when the TLS listener can't listen", async () => {
      const port = await freePort();
      const squatter = createServer();
      try {
        const run = await startHttps(
          { DATABASE_URL: `file:${path.join(tempDir(), "app.db")}`, PORT: String(port), BJCP_TLS_DIR: path.join(tempDir(), "tls") },
          () => new Promise<void>((resolve) => squatter.listen(port, "127.0.0.1", resolve)),
        );
        expect(run.ready).toBeNull();
        expect(run.proc.exitCode).toBe(EXIT_CODES.crash);
        expect(run.proc.written.err.join("")).toMatch(new RegExp(`^HTTPS로 포트 ${port}을\\(를\\) 열지 못했습니다\\(EADDRINUSE\\)\\. `));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(run.next()!.listening).toBe(false);
        expect(run.proc.events).not.toContain("exit 1");
        await new Promise((resolve) => setTimeout(resolve, FRONT_FAILURE_EXIT_MS + 100));
        expect(run.proc.events).toContain("exit 1");
      } finally {
        squatter.close();
      }
    }, 30_000);
  });

  // What `addonsAllowed` relies on, in the Node running these tests (the README "Contract for
  // callers" check runs this file on each Node the entry will run on).
  it("finds process.dlopen refusing only where addons are blocked: --no-addons, or --permission without --allow-addons", () => {
    const probe = path.join(fakeBundle(), "server.js", "addon-probe.node");
    const script = `try { process.dlopen({ exports: {} }, ${JSON.stringify(probe)}); } catch (error) { console.log(error.code); }`;
    const run = (...flags: string[]) => spawnNode([...flags, "-e", script], {});
    const codeWith = (...flags: string[]) => run(...flags).stdout.trim();
    // `--permission` from Node 22.13 / 23.5, `--experimental-permission` before; an unknown flag exits 9.
    const permission = run("--permission", "--allow-fs-read=*").status === 9 ? "--experimental-permission" : "--permission";
    expect(codeWith()).toBe("ERR_DLOPEN_FAILED");
    expect(codeWith("--no-addons")).toBe("ERR_DLOPEN_DISABLED");
    expect(codeWith(permission, "--allow-fs-read=*")).toBe("ERR_DLOPEN_DISABLED");
    // `--allow-addons` exists from Node 20.12 / 21.6.
    if (run(permission, "--allow-fs-read=*", "--allow-addons").status !== 9) {
      expect(codeWith(permission, "--allow-fs-read=*", "--allow-addons")).toBe("ERR_DLOPEN_FAILED");
    }
    // And the entry's own reading of them.
    const throwing = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    expect(addonsAllowed(throwing("ERR_DLOPEN_DISABLED"), "/b")).toBe(false);
    for (const code of ["ERR_DLOPEN_FAILED", "ERR_ACCESS_DENIED", "ENOTDIR"]) expect(addonsAllowed(throwing(code), "/b"), code).toBe(true);
    expect(addonsAllowed(process.dlopen.bind(process), fakeBundle())).toBe(true);
  }, 60_000);
});

describe("addressesToCover", () => {
  const nic = (address: string, internal = false) => ({ address, internal, family: "IPv4", netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: null }) as NetworkInterfaceInfo;
  const interfaces = () => ({ en0: [nic("192.168.0.10")], bridge100: [nic("10.211.55.2")], lo0: [nic("127.0.0.1", true)] });

  // A VM bridge is left out of the LAN addresses when a physical one exists, yet the invite QR
  // may name it under a wildcard HOSTNAME: the certificate must still name it.
  it("adds BJCP_LAN_ORIGIN's address to those HOSTNAME needs, even one the LAN list leaves out", () => {
    expect(addressesToCover("0.0.0.0", null, interfaces)).toEqual(["192.168.0.10"]);
    expect(addressesToCover("0.0.0.0", "10.211.55.2", interfaces)).toEqual(["192.168.0.10", "10.211.55.2"]);
    expect(addressesToCover("localhost", null, interfaces)).toEqual([]);
  });
});

describe("hostBindable", () => {
  it("is true for loopback and every interface, and false for an address this computer doesn't have", async () => {
    expect(await hostBindable("127.0.0.1")).toBe(true);
    expect(await hostBindable("0.0.0.0")).toBe(true);
    expect(await hostBindable("192.0.2.1")).toBe(false); // TEST-NET-1, never assigned
  });

  // Runs on any computer with IPv6 sockets: loopback is always in the list, and the mapped
  // spelling isn't in the skip list. Without IPv6 the listen gets EAFNOSUPPORT, so this fails
  // rather than skips.
  it("is true for ::ffff:127.0.0.1, found in the real list and probed by listening", async () => {
    expect(await hostBindable("::ffff:127.0.0.1")).toBe(true);
  });

  // Skipped only on a machine with no LAN IPv4 address.
  it.skipIf(PROBED_ADDRESS === undefined)("is true for a LAN address this computer has, found in the real list and probed by listening", async () => {
    expect(await hostBindable(PROBED_ADDRESS!)).toBe(true);
  });

  // lo0 127.0.0.1/8, ::1 and fe80::1 (link-local, as macOS lists it), en0 192.168.0.10/24 and fd00::1.
  const entry = (address: string, netmask: string, internal: boolean) =>
    ({ address, netmask, family: address.includes(":") ? "IPv6" : "IPv4", mac: "00:00:00:00:00:00", internal, cidr: null, scopeid: 0 }) as NetworkInterfaceInfo;
  const interfaces = () => ({
    lo0: [
      entry("127.0.0.1", "255.0.0.0", true),
      entry("::1", "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", true),
      entry("fe80::1", "ffff:ffff:ffff:ffff::", true),
    ],
    en0: [entry("192.168.0.10", "255.255.255.0", false), entry("fd00::1", "ffff:ffff:ffff:ffff::", false)],
  });
  function prober(code: string | null) {
    const probed: string[] = [];
    return {
      probed,
      tryListen: async (hostname: string) => {
        probed.push(hostname);
        return code;
      },
    };
  }

  it("refuses an address that is missing or of a family this computer lacks, and leaves any other failure to the port check", async () => {
    const results: [string, string | null, boolean][] = [];
    for (const [hostname, code] of [
      ["::1", "EAFNOSUPPORT"], // IPv6 without IPv6
      ["192.168.0.10", "EADDRNOTAVAIL"],
      ["192.168.0.10", "EADDRINUSE"],
      ["192.168.0.10", "EACCES"],
      ["192.168.0.10", null],
    ] as [string, string | null][]) {
      const { probed, tryListen } = prober(code);
      results.push([hostname, code, await hostBindable(hostname, tryListen, interfaces)]);
      expect(probed).toEqual([hostname]);
    }
    expect(results.map(([, , bindable]) => bindable)).toEqual([false, false, true, true, true]);
  });

  it("refuses, without probing, an address no interface has: a subnet's broadcast in any spelling, or an IPv4-compatible multicast", async () => {
    const { probed, tryListen } = prober(null);
    for (const hostname of ["192.168.0.255", "::ffff:192.168.0.255", "::ffff:c0a8:ff", "::224.0.0.1", "192.0.2.1"]) {
      expect(await hostBindable(hostname, tryListen, interfaces)).toBe(false);
    }
    expect(probed).toEqual([]);
    // Its own addresses in other spellings, and `::`, which no interface lists, are probed.
    for (const hostname of ["192.168.0.10", "::ffff:192.168.0.10", "FD00::0001", "::"]) {
      expect(await hostBindable(hostname, tryListen, interfaces)).toBe(true);
    }
    expect(probed).toEqual(["192.168.0.10", "::ffff:192.168.0.10", "FD00::0001", "::"]);
  });

  // #75: parseServerEnv and isBindAddress refuse these; hostBindable did too only with a zone, so a
  // link-local address an interface lists (lo0's fe80::1 on macOS) was probed and passed.
  it("refuses, without probing, an IPv6 link-local address without a zone, even one an interface lists", async () => {
    const { probed, tryListen } = prober(null);
    for (const hostname of ["fe80::1", "FE80::0001", "fe80:0:0:0:0:0:0:1", "febf::1"]) {
      expect(await hostBindable(hostname, tryListen, interfaces), hostname).toBe(false);
    }
    expect(probed).toEqual([]);
  });

  // The list matches fe80::1%en0 (BlockList ignores zones) and the skip list matches ::%lo0,
  // and each listens, but no URL can carry a zone: Next failed every request there.
  it("refuses, without probing, an address with a zone, even its own or one in the skip list", async () => {
    const { probed, tryListen } = prober(null);
    for (const hostname of ["FE80::0001%en0", "fe80::1%lo0", "::%lo0", "::1%lo0", "::ffff:0.0.0.0%lo0", "::ffff:192.168.0.10%en0"]) {
      expect(await hostBindable(hostname, tryListen, interfaces), hostname).toBe(false);
    }
    expect(probed).toEqual([]);
  });

  it("probes every spelling of :: and ::1 without the list, even an empty one, and checks any other IPv6 address", async () => {
    const { probed, tryListen } = prober(null);
    const spellings = ["::", "::0", "0::", "0:0:0:0:0:0:0:0", "::0.0.0.0", "::1", "0:0:0:0:0:0:0:1", "::0001"];
    for (const hostname of spellings) expect(await hostBindable(hostname, tryListen, () => ({}))).toBe(true);
    expect(probed).toEqual(spellings);
    expect(await hostBindable("::2", tryListen, () => ({}))).toBe(false);
    expect(probed).toEqual(spellings);
    // The ::ffff:127.0.0.1 tests above reach the real list on a computer without a LAN only
    // while the mapped loopback is in neither ALWAYS_BINDABLE nor the skip list.
    expect(await hostBindable("::ffff:127.0.0.1", tryListen, () => ({}))).toBe(false);
    expect(probed).toEqual(spellings);
    // #75: 0.0.0.0 in IPv6 form is in neither either (parseServerEnv refuses it); were it put back
    // in the skip list, it would be probed and pass.
    expect(await hostBindable("::ffff:0.0.0.0", tryListen, () => ({}))).toBe(false);
    expect(probed).toEqual(spellings);
  });

  it("falls back to the probe when the interface list can't be read, and never probes the skip list", async () => {
    const { probed, tryListen } = prober(null);
    const unreadable = () => {
      throw new Error("uv_interface_addresses returned Unknown system error 1");
    };
    expect(await hostBindable("192.168.0.255", tryListen, unreadable)).toBe(true);
    expect(probed).toEqual(["192.168.0.255"]);
    const refusing = prober("EADDRNOTAVAIL");
    for (const hostname of ["0.0.0.0", "127.0.0.1", "localhost"]) {
      expect(await hostBindable(hostname, refusing.tryListen, () => ({}))).toBe(true);
    }
    expect(refusing.probed).toEqual([]);
  });
});

describe("installOutputRedaction", () => {
  it("hides invite codes on both streams and flushes a last partial line on exit", () => {
    const written: Record<"out" | "err", string[]> = { out: [], err: [] };
    const stream = (key: "out" | "err") => ({
      write: ((text: string) => {
        written[key].push(text);
        return true;
      }) as (...args: never[]) => boolean,
    });
    const out = stream("out");
    const err = stream("err");
    let onExit: (() => void) | undefined;
    installOutputRedaction(out, err, { on: (_event, listener) => (onExit = listener) });

    (out.write as unknown as (text: string) => boolean)("GET /join/ABCD2345 200\n");
    (err.write as unknown as (text: string) => boolean)("Error at /join/WXYZ6789\n");
    (err.write as unknown as (text: string) => boolean)("tail /join/QRST2345");
    expect(written.out.join("")).toBe("GET /join/[초대 코드 숨김] 200\n");
    expect(written.err.join("")).toBe("Error at /join/[초대 코드 숨김]\n");
    onExit?.();
    expect(written.err.join("")).toBe("Error at /join/[초대 코드 숨김]\ntail /join/[초대 코드 숨김]");
  });
});

describe("confineModuleResolution", { timeout: 30_000 }, () => {
  // <root>/node_modules/<name> is a package above the bundle (as C:\node_modules
  // would be); <root>/bundle/<fixture>.js requires it the way Next requires its
  // optional packages, inside a try/catch.
  function plantedTree(name: string): { root: string; bundle: string; fixture: string; marker: string } {
    const root = tempDir("beer-mock-judge-confine-");
    const marker = `__beer_mock_judge_planted_${name.replace(/\W/g, "_")}`;
    mkdirSync(path.join(root, "node_modules", name), { recursive: true });
    writeFileSync(path.join(root, "node_modules", name, "index.js"), `globalThis.${marker} = true; module.exports = 1;`);
    mkdirSync(path.join(root, "bundle", "node_modules", "inside"), { recursive: true });
    writeFileSync(path.join(root, "bundle", "node_modules", "inside", "index.js"), "module.exports = 'inside';");
    const fixture = path.join(root, "bundle", "app.js");
    writeFileSync(fixture, `try { require(${JSON.stringify(name)}); } catch {}\nmodule.exports = require("inside");`);
    return { root, bundle: path.join(root, "bundle"), fixture, marker };
  }
  // The real loader as a Node without registerHooks (22.14) has it, on every Node:
  // `register` is recorded (a registered ESM hook is process-wide and can't be
  // removed, so it is tested in a child process below) and `registerHooks` hidden,
  // so the CommonJS patches are what refuses here.
  const registered: string[] = [];
  const internals = new Proxy(Module as unknown as ModuleInternals & { _initPaths(): void }, {
    get: (target, key, receiver) =>
      key === "register" ? (url: string) => void registered.push(url) : key === "registerHooks" ? undefined : Reflect.get(target, key, receiver),
  });
  // The real loader with its `registerHooks` (Node 22.15+ in 22.x, 23.5+ in 23.x, 24+),
  // whose hook can be removed; `register` must not be called there.
  const internalsWithHooks = new Proxy(Module as unknown as ModuleInternals, {
    get: (target, key, receiver) =>
      key === "register"
        ? () => {
            throw new Error("module.register called where registerHooks exists");
          }
        : Reflect.get(target, key, receiver),
  });
  const loaded = (marker: string) => (globalThis as Record<string, unknown>)[marker] === true;

  it("loads a package planted above the bundle without it (the control)", () => {
    const tree = plantedTree("@opentelemetry/api-control");
    createRequire(tree.fixture)(tree.fixture);
    expect(loaded(tree.marker)).toBe(true);
  });

  it("keeps a package planted above the bundle from loading, while the bundle's own still load", () => {
    const tree = plantedTree("@opentelemetry/api");
    registered.length = 0;
    const confined = confineModuleResolution(internals, tree.bundle);
    if ("error" in confined) throw new Error(confined.error);
    expect(registered).toEqual([`data:text/javascript,${encodeURIComponent(esmConfinementHook(tree.bundle))}`]);
    try {
      expect(createRequire(tree.fixture)(tree.fixture)).toBe("inside");
      expect(loaded(tree.marker)).toBe(false);
      // Each module's own ancestor list (`module.paths`) is cut at the bundle too.
      expect(internals._nodeModulePaths!(path.join(tree.bundle, "lib"))).toEqual([
        path.join(tree.bundle, "lib", "node_modules"),
        path.join(tree.bundle, "node_modules"),
      ]);
    } finally {
      confined.restore();
    }
  });

  it("ignores the global folders too (NODE_PATH, ~/.node_modules)", () => {
    const global = tempDir("beer-mock-judge-node-path-");
    mkdirSync(path.join(global, "from-node-path"));
    writeFileSync(path.join(global, "from-node-path", "index.js"), "globalThis.__beer_mock_judge_from_node_path = true;");
    const bundle = tempDir("beer-mock-judge-bundle-");
    const fixture = path.join(bundle, "app.js");
    writeFileSync(fixture, "try { require('from-node-path'); } catch {}");
    const previous = process.env.NODE_PATH;
    process.env.NODE_PATH = global;
    internals._initPaths();
    const confined = confineModuleResolution(internals, bundle);
    if ("error" in confined) throw new Error(confined.error);
    try {
      createRequire(fixture)(fixture);
      expect(loaded("__beer_mock_judge_from_node_path")).toBe(false);
    } finally {
      confined.restore();
      if (previous === undefined) delete process.env.NODE_PATH;
      else process.env.NODE_PATH = previous;
      internals._initPaths();
    }
  });

  it("refuses, changing nothing, on a Node without a CommonJS internal or either hook API, naming the Node it needs", () => {
    const nodeModulePaths = () => [];
    const resolveLookupPaths = () => [];
    const resolveFilename = (request: string) => request;
    const register = () => undefined;
    for (const moduleApi of [
      {},
      { _nodeModulePaths: nodeModulePaths, _resolveFilename: resolveFilename, register },
      { _resolveLookupPaths: resolveLookupPaths, _resolveFilename: resolveFilename, register },
      { _nodeModulePaths: nodeModulePaths, _resolveLookupPaths: resolveLookupPaths, register },
      { _nodeModulePaths: nodeModulePaths, _resolveLookupPaths: resolveLookupPaths, _resolveFilename: resolveFilename },
    ] as ModuleInternals[]) {
      const before = { ...moduleApi };
      expect(confineModuleResolution(moduleApi, "/bundle")).toEqual({
        error:
          `이 Node.js(${process.version})에서는 모듈 검색 범위를 서버 폴더로 제한할 수 없습니다. ` +
          "Node.js 20.6 이상에서 실행해 주세요(데스크톱 앱이라면 서버 폴더를 앱 폴더 밖으로 옮긴 뒤 앱을 다시 설치하거나 업데이트해 주세요).",
      });
      expect(moduleApi).toEqual(before);
    }
  });

  // `--allow-worker` lets any code start a worker outside the permission model, so a Node whose hook
  // needs no --allow-worker (run on 22.24.0 and 24.3) comes first, still with --allow-addons and the
  // README check. Where registerHooks exists, module.register isn't called, so neither a newer Node
  // nor the grant helps.
  it.each<[string, Partial<ModuleInternals>, string]>([
    [
      "register",
      {
        register: () => {
          throw new Error("no hooks thread");
        },
      },
      "(no hooks thread). " +
        "Node.js를 --permission으로 실행한다면 module.registerHooks가 있는 Node.js(22.x는 22.15 이상, 23.x는 23.5 이상, 또는 24 이상)에서 실행해 주세요. " +
        "그 Node.js에서는 --allow-worker 없이 제한할 수 있지만, 데이터베이스 엔진을 열려면 --allow-addons는 여전히 필요하고, " +
        "그 Node.js가 README의 \"Contract for callers\"에 있는 확인을 먼저 통과해야 합니다. " +
        "이 Node.js에서 --allow-worker를 함께 지정해도 되지만, 그러면 워커 스레드가 권한 모델 밖에서 실행될 수 있습니다. " +
        "그 밖에 모듈 훅 등록을 막는 Node.js 실행 옵션이 있다면 빼고 다시 시작해 주세요",
    ],
    [
      "registerHooks",
      {
        register: () => undefined,
        registerHooks: () => {
          throw new Error("hooks refused");
        },
      },
      "(hooks refused). 모듈 훅 등록을 막는 Node.js 실행 옵션이 있다면 빼고 다시 시작해 주세요",
    ],
  ])("refuses, leaving the CommonJS internals as they were, when %s throws, with the advice that fits that API", (_case, hooks, advice) => {
    const nodeModulePaths = () => [];
    const resolveLookupPaths = () => [];
    const resolveFilename = (request: string) => request;
    const moduleApi: ModuleInternals = {
      _nodeModulePaths: nodeModulePaths,
      _resolveLookupPaths: resolveLookupPaths,
      _resolveFilename: resolveFilename,
      ...hooks,
    };
    const refusal = confineModuleResolution(moduleApi, "/bundle");
    expect(refusal).toEqual({
      error:
        `이 Node.js(${process.version})에서는 모듈 검색 범위를 서버 폴더로 제한할 수 없습니다${advice}` +
        "(데스크톱 앱이라면 서버 폴더를 앱 폴더 밖으로 옮긴 뒤 앱을 다시 설치하거나 업데이트해 주세요).",
    });
    expect(moduleApi._nodeModulePaths).toBe(nodeModulePaths);
    expect(moduleApi._resolveLookupPaths).toBe(resolveLookupPaths);
    expect(moduleApi._resolveFilename).toBe(resolveFilename);
  });

  it("registers only the synchronous hook, on the bundle's real path, where registerHooks exists, and restore() removes it", () => {
    const real = tempDir("beer-mock-judge-real-");
    const link = path.join(tempDir("beer-mock-judge-link-"), "bundle");
    symlinkSync(real, link);
    const hooks: { resolve: SyncResolveHook }[] = [];
    let registers = 0;
    let deregistered = 0;
    const moduleApi: ModuleInternals = {
      _nodeModulePaths: () => [],
      _resolveLookupPaths: () => [],
      _resolveFilename: (request) => request,
      register: () => void registers++,
      registerHooks: (hook) => {
        hooks.push(hook);
        return { deregister: () => void deregistered++ };
      },
    };
    const confined = confineModuleResolution(moduleApi, link);
    if ("error" in confined) throw new Error(confined.error);
    expect(hooks).toHaveLength(1);
    expect(registers).toBe(0);
    // Node resolves to real paths, so a file in the real folder is inside the bundle reached through the link.
    const own = pathToFileURL(path.join(real, "node_modules", "own", "index.js")).href;
    expect(hooks[0].resolve("own", {}, () => ({ url: own }))).toEqual({ url: own });
    expect(deregistered).toBe(0);
    confined.restore();
    expect(deregistered).toBe(1);
  });

  it("registers module.register's hook on the bundle's real path where registerHooks is missing", () => {
    const real = tempDir("beer-mock-judge-real-");
    const link = path.join(tempDir("beer-mock-judge-link-"), "bundle");
    symlinkSync(real, link);
    const registered: string[] = [];
    const moduleApi: ModuleInternals = {
      _nodeModulePaths: () => [],
      _resolveLookupPaths: () => [],
      _resolveFilename: (request) => request,
      register: (url) => void registered.push(url),
    };
    const confined = confineModuleResolution(moduleApi, link);
    if ("error" in confined) throw new Error(confined.error);
    // Node's ES module resolver returns real paths, so a hook on the link's path would refuse the bundle's own modules.
    expect(registered).toEqual([`data:text/javascript,${encodeURIComponent(esmConfinementHook(realpathSync(real)))}`]);
    confined.restore();
  });

  // Node has deprecated module.register (DEP0205) and plans to remove it.
  it("confines with registerHooks alone on a Node without module.register", () => {
    const hooks: { resolve: SyncResolveHook }[] = [];
    const moduleApi: ModuleInternals = {
      _nodeModulePaths: () => [],
      _resolveLookupPaths: () => [],
      _resolveFilename: (request) => request,
      registerHooks: (hook) => {
        hooks.push(hook);
        return { deregister: () => undefined };
      },
    };
    const confined = confineModuleResolution(moduleApi, tempDir("beer-mock-judge-bundle-"));
    if ("error" in confined) throw new Error(confined.error);
    expect(hooks).toHaveLength(1);
    confined.restore();
  });

  it("refuses a CommonJS resolution that lands outside the bundle's real path, passes built-ins, and restore() puts it back", () => {
    const real = tempDir("beer-mock-judge-real-");
    const link = path.join(tempDir("beer-mock-judge-link-"), "bundle");
    symlinkSync(real, link);
    const outside = path.join(path.dirname(real), "node_modules", "outpkg", "index.js");
    const calls: unknown[][] = [];
    const resolveFilename = function (this: unknown, request: string, ...rest: unknown[]) {
      calls.push([this, request, ...rest]);
      return request === "outpkg" ? outside : request.startsWith("node:") || request === "electron" ? request : path.join(real, "node_modules", request, "index.js");
    };
    const moduleApi: ModuleInternals = {
      _nodeModulePaths: () => [],
      _resolveLookupPaths: () => [],
      _resolveFilename: resolveFilename,
      register: () => undefined,
    };
    const confined = confineModuleResolution(moduleApi, link);
    if ("error" in confined) throw new Error(confined.error);
    // `this`, `parent`, `isMain` and `options` (`require.resolve`'s `paths`, Node's `conditions`) reach Node's own.
    const self = { name: "Module" };
    const parent = { id: "parent" };
    const options = { paths: ["/p"], conditions: new Set(["require"]) };
    expect(moduleApi._resolveFilename!.call(self, "own", parent, true, options)).toBe(path.join(real, "node_modules", "own", "index.js"));
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(self);
    expect(calls[0].slice(1)).toEqual(["own", parent, true, options]);
    expect(calls[0][2]).toBe(parent);
    expect(calls[0][4]).toBe(options);
    expect(moduleApi._resolveFilename!("node:fs", null)).toBe("node:fs");
    expect(moduleApi._resolveFilename!("electron", null)).toBe("electron");
    expect(thrown(() => moduleApi._resolveFilename!("outpkg", null))).toEqual({
      message: "Refused module outside the server folder: outpkg",
      code: "MODULE_NOT_FOUND",
    });
    confined.restore();
    expect(moduleApi._resolveFilename).toBe(resolveFilename);
  });

  // <root>/node_modules/outpkg is planted above the bundle; the bundle's haspkg maps
  // "#plant" to it in its package.json `imports`. Node hands a `#` specifier to the ES
  // module resolver, which searches the ancestor node_modules with its own code: neither
  // lookup patch nor a module.register hook sees it, and --no-experimental-require-module
  // doesn't change it. Only the _resolveFilename wrap refuses it (registerHooks hidden).
  function importsMapTree(): { app: string; marker: string } {
    const root = tempDir("beer-mock-judge-imports-map-");
    const marker = `__beer_mock_judge_planted_imports_${path.basename(root).replace(/\W/g, "_")}`;
    mkdirSync(path.join(root, "node_modules", "outpkg"), { recursive: true });
    writeFileSync(path.join(root, "node_modules", "outpkg", "index.js"), `globalThis.${marker} = true;\nmodule.exports = 1;\n`);
    const haspkg = path.join(root, "bundle", "node_modules", "haspkg");
    mkdirSync(haspkg, { recursive: true });
    writeFileSync(path.join(haspkg, "package.json"), JSON.stringify({ name: "haspkg", imports: { "#plant": "outpkg" } }));
    writeFileSync(path.join(haspkg, "index.js"), 'module.exports = () => require("#plant");\n');
    const app = path.join(root, "bundle", "app.js");
    writeFileSync(app, 'module.exports = require("haspkg");\n');
    return { app, marker };
  }

  it("lets require(\"#name\") through a package's imports map reach a package planted above the bundle without it (the control)", () => {
    const tree = importsMapTree();
    expect((createRequire(tree.app)(tree.app) as () => unknown)()).toBe(1);
    expect(loaded(tree.marker)).toBe(true);
  });

  it("keeps require(\"#name\") through a package's imports map from loading a package planted above the bundle", () => {
    const tree = importsMapTree();
    const confined = confineModuleResolution(internals, path.dirname(tree.app));
    if ("error" in confined) throw new Error(confined.error);
    try {
      const plant = createRequire(tree.app)(tree.app) as () => unknown;
      expect(thrown(plant).code).toBe("MODULE_NOT_FOUND");
      expect(loaded(tree.marker)).toBe(false);
    } finally {
      confined.restore();
    }
  });

  // Node 20.19+ and 22.12+ load an ES module with require(), and its static imports
  // skip module.register hooks. <root>/node_modules/outpkg is an ES module planted
  // above the bundle; <root>/bundle/app.cjs require()s two ES modules of its own:
  // ok.mjs imports only the bundle's own package, bad.mjs imports "outpkg" too.
  const requireLoadsEsm = (process.features as { require_module?: boolean }).require_module === true;
  const hasRegisterHooks = typeof (Module as unknown as ModuleInternals).registerHooks === "function";

  // Fails rather than skips: on a Node without these, the real-loader tests below
  // are skipped and vitest still exits 0, so the gate would pass without them (#71).
  it("runs on a Node with module.registerHooks and require() of ES modules, as the gate's pin does", () => {
    expect(
      { registerHooks: hasRegisterHooks, requireModule: requireLoadsEsm },
      `The real-loader tests below are skipped on Node ${process.version}. Run the quality gate on the Node pinned in .tool-versions, ` +
        'and a caller check on a Node with module.registerHooks (README "Contract for callers")',
    ).toEqual({ registerHooks: true, requireModule: true });
  });

  function requireEsmTree(): { bundle: string; app: string; importer: string; marker: string; ownMarker: string } {
    const root = tempDir("beer-mock-judge-require-esm-");
    const id = path.basename(root).replace(/\W/g, "_");
    const marker = `__beer_mock_judge_planted_esm_${id}`;
    const ownMarker = `__beer_mock_judge_own_esm_${id}`;
    const planted = path.join(root, "node_modules", "outpkg");
    mkdirSync(planted, { recursive: true });
    writeFileSync(path.join(planted, "package.json"), JSON.stringify({ name: "outpkg", type: "module", exports: "./index.js" }));
    writeFileSync(path.join(planted, "index.js"), `globalThis.${marker} = true;\nexport default 1;\n`);
    const bundle = path.join(root, "bundle");
    const own = path.join(bundle, "node_modules", "own-esm");
    mkdirSync(own, { recursive: true });
    writeFileSync(path.join(own, "package.json"), JSON.stringify({ name: "own-esm", type: "module", exports: "./index.js" }));
    writeFileSync(path.join(own, "index.js"), `globalThis.${ownMarker} = true;\nexport default 2;\n`);
    mkdirSync(path.join(bundle, "lib"));
    writeFileSync(path.join(bundle, "lib", "ok.mjs"), 'import value from "own-esm";\nexport { value };\n');
    writeFileSync(path.join(bundle, "lib", "bad.mjs"), 'import "own-esm";\nimport "outpkg";\nexport const value = 3;\n');
    const app = path.join(bundle, "app.cjs");
    writeFileSync(
      app,
      'const ok = require("./lib/ok.mjs");\nlet code = null;\ntry { require("./lib/bad.mjs"); } catch (error) { code = error.code; }\nmodule.exports = { ok: ok.value, code };\n',
    );
    // A native import() from a CommonJS file in the bundle (vitest doesn't transform it).
    const importer = path.join(bundle, "importer.cjs");
    writeFileSync(
      importer,
      'module.exports = async () => {\n  const own = await import("own-esm");\n  let code = null;\n  try { await import("outpkg"); } catch (error) { code = error.code; }\n  return { own: own.default, code };\n};\n',
    );
    return { bundle, app, importer, marker, ownMarker };
  }

  it.runIf(requireLoadsEsm)("lets a require()d ES module import a package planted above the bundle without the synchronous hook (the control)", () => {
    const tree = requireEsmTree();
    expect(createRequire(tree.app)(tree.app)).toEqual({ ok: 2, code: null });
    expect(loaded(tree.marker)).toBe(true);
  });

  // Runs only where Node has registerHooks (22.15+ in 22.x, 23.5+ in 23.x, 24+), as the pinned 22.24.0 does (#71).
  it.runIf(requireLoadsEsm && hasRegisterHooks)(
    "keeps a require()d ES module from importing a package planted above the bundle, while its own imports load (module.registerHooks)",
    () => {
      const tree = requireEsmTree();
      const confined = confineModuleResolution(internalsWithHooks, tree.bundle);
      if ("error" in confined) throw new Error(confined.error);
      try {
        expect(createRequire(tree.app)(tree.app)).toEqual({ ok: 2, code: "ERR_MODULE_NOT_FOUND" });
        expect(loaded(tree.ownMarker)).toBe(true);
        expect(loaded(tree.marker)).toBe(false);
      } finally {
        confined.restore();
      }
    },
  );

  it("lets import() from the bundle reach a package planted above it without a hook (the control)", async () => {
    const tree = requireEsmTree();
    expect(await (createRequire(tree.importer)(tree.importer) as () => Promise<unknown>)()).toEqual({ own: 2, code: null });
    expect(loaded(tree.marker)).toBe(true);
  });

  // The same Nodes: the synchronous hook alone refuses import() too, without module.register.
  it.runIf(hasRegisterHooks)(
    "keeps import() from the bundle off a package planted above it with registerHooks alone, never calling module.register",
    async () => {
      const tree = requireEsmTree();
      const confined = confineModuleResolution(internalsWithHooks, tree.bundle);
      if ("error" in confined) throw new Error(confined.error);
      try {
        expect(await (createRequire(tree.importer)(tree.importer) as () => Promise<unknown>)()).toEqual({ own: 2, code: "ERR_MODULE_NOT_FOUND" });
        expect(loaded(tree.marker)).toBe(false);
      } finally {
        confined.restore();
      }
    },
  );
});

describe("resolvedOutside", () => {
  it("is true only for an absolute file outside the root, on POSIX", () => {
    expect(resolvedOutside("/a/server", "/a/server/node_modules/x/index.js", path.posix)).toBe(false);
    expect(resolvedOutside("/a/server", "fs", path.posix)).toBe(false);
    expect(resolvedOutside("/a/server", "node:fs", path.posix)).toBe(false);
    expect(resolvedOutside("/a/server", "electron", path.posix)).toBe(false);
    expect(resolvedOutside("/a/server", "/a/node_modules/x/index.js", path.posix)).toBe(true);
    expect(resolvedOutside("/a/server", "/a/server2/x.js", path.posix)).toBe(true);
  });

  it("ignores letter case on Windows, and counts another drive and a \\\\?\\ path as outside", () => {
    expect(resolvedOutside("C:\\App\\server", "C:\\APP\\SERVER\\node_modules\\a.js", path.win32)).toBe(false);
    expect(resolvedOutside("C:\\App\\server", "node:fs", path.win32)).toBe(false);
    expect(resolvedOutside("C:\\App\\server", "C:\\node_modules\\a.js", path.win32)).toBe(true);
    expect(resolvedOutside("C:\\App\\server", "D:\\App\\server\\a.js", path.win32)).toBe(true);
    expect(resolvedOutside("C:\\App\\server", "\\\\?\\C:\\App\\server\\a.js", path.win32)).toBe(true);
  });
});

describe("syncConfinementHook", () => {
  const bundle = path.join(tmpdir(), "beer-mock-judge-sync-hook", "bundle");
  const hook = syncConfinementHook(bundle);
  const urlOf = (file: string) => pathToFileURL(file).href;

  it("passes through what resolves inside the bundle, built-ins and data: URLs, with the caller's context", () => {
    const contexts: unknown[] = [];
    const next = (url: string) => (_specifier: string, context?: unknown) => {
      contexts.push(context);
      return { url, format: "module" };
    };
    const own = urlOf(path.join(bundle, "node_modules", "own", "index.js"));
    const context = { conditions: ["node", "import"] };
    expect(hook("own", context, next(own))).toEqual({ url: own, format: "module" });
    expect(hook("node:fs", context, next("node:fs"))).toEqual({ url: "node:fs", format: "module" });
    expect(hook("data:text/javascript,1", context, next("data:text/javascript,1"))).toEqual({ url: "data:text/javascript,1", format: "module" });
    expect(contexts).toEqual([context, context, context]);
  });

  it("refuses a file outside the bundle with the code Node gives a missing module: an import's, or require()'s", () => {
    const planted = () => ({ url: urlOf(path.join(path.dirname(bundle), "node_modules", "outpkg", "index.js")) });
    const sibling = () => ({ url: urlOf(path.join(`${bundle}2`, "index.js")) });
    const refusal = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return { message: (error as Error).message, code: (error as NodeJS.ErrnoException).code };
      }
      throw new Error("not refused");
    };
    expect(refusal(() => hook("outpkg", { conditions: ["node", "import"] }, planted))).toEqual({
      message: "Refused module outside the server folder: outpkg",
      code: "ERR_MODULE_NOT_FOUND",
    });
    // require() passes its conditions as a Set.
    expect(refusal(() => hook("outpkg", { conditions: new Set(["require", "node"]) }, planted))).toEqual({
      message: "Refused module outside the server folder: outpkg",
      code: "MODULE_NOT_FOUND",
    });
    expect(refusal(() => hook("../bundle2", {}, sibling)).code).toBe("ERR_MODULE_NOT_FOUND");
  });
});

describe("esmConfinementHook", { timeout: 30_000 }, () => {
  // <root>/node_modules/@prisma/client is a package above the bundle, and the
  // bundle's own copy is missing; <root>/bundle/app.mjs imports it the way
  // Next's page chunks do. `register()` affects the whole process, so each run
  // is a child process.
  function esmTree(): { bundle: string; app: string; planted: string; inside: string; code: string } {
    const root = tempDir("beer-mock-judge-esm-");
    const pkg = path.join(root, "node_modules", "@prisma", "client");
    mkdirSync(path.join(pkg, "runtime"), { recursive: true });
    writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ name: "@prisma/client", type: "module", exports: { "./runtime/library": "./runtime/library.mjs" } }),
    );
    writeFileSync(path.join(pkg, "runtime", "library.mjs"), 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.PLANTED, "ran");');
    const bundle = path.join(root, "bundle");
    const own = path.join(bundle, "node_modules", "own-esm");
    mkdirSync(own, { recursive: true });
    writeFileSync(path.join(own, "package.json"), JSON.stringify({ name: "own-esm", type: "module", exports: "./index.js" }));
    writeFileSync(path.join(own, "index.js"), 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.INSIDE, "ran");');
    // Next's optional loads treat only a "not found" code as absent, so the refusal's code is written down.
    const app = path.join(bundle, "app.mjs");
    writeFileSync(
      app,
      'import { writeFileSync } from "node:fs";\nawait import("own-esm");\n' +
        'try { await import("@prisma/client/runtime/library"); } catch (error) { writeFileSync(process.env.CODE, String(error.code)); }\n',
    );
    return { bundle, app, planted: path.join(root, "planted-ran"), inside: path.join(root, "inside-ran"), code: path.join(root, "refusal-code") };
  }

  function run(tree: ReturnType<typeof esmTree>, hook: string | null) {
    const code =
      'if (process.env.HOOK) require("node:module").register("data:text/javascript," + encodeURIComponent(process.env.HOOK));\n' +
      "import(process.env.APP_URL).catch((error) => { console.error(error); process.exitCode = 3; });";
    return spawnNode(["-e", code], { HOOK: hook ?? "", APP_URL: pathToFileURL(tree.app).href, PLANTED: tree.planted, INSIDE: tree.inside, CODE: tree.code });
  }

  it("passes ELECTRON_RUN_AS_NODE on to its children only when it is set (#71)", () => {
    try {
      vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
      expect(spawnNode(["-e", "process.stdout.write(String(process.env.ELECTRON_RUN_AS_NODE))"], {}).stdout).toBe("1");
      vi.stubEnv("ELECTRON_RUN_AS_NODE", undefined);
      expect(childEnv({})).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // README's minimal environment: Windows needs SystemRoot (PR #86 round 1). A value no code
  // would write, so a hard-coded C:\Windows can't pass (round 2, lens 3 n1).
  it("passes SystemRoot on to its children only when it is set", () => {
    try {
      vi.stubEnv("SystemRoot", "Q:\\WinRoot-cr");
      expect(childEnv({}).SystemRoot).toBe("Q:\\WinRoot-cr");
      vi.stubEnv("SystemRoot", undefined);
      expect(childEnv({})).not.toHaveProperty("SystemRoot");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("stops a child that outlives its timeout (#71)", () => {
    // The child exits on its own after 3 s, so without the timeout this fails rather than hangs.
    const result = spawnNode(["-e", "setTimeout(() => {}, 3000)"], {}, 500);
    expect([result.status, result.signal, (result.error as NodeJS.ErrnoException | undefined)?.code]).toEqual([null, "SIGTERM", "ETIMEDOUT"]);
  });

  it("starts its children through spawnNode, with the passthrough and the default timeout (#71)", () => {
    try {
      vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
      const tree = esmTree();
      const result = run(tree, null);
      expect(result.status).toBe(0);
      expect(result.options).toMatchObject({ timeout: CHILD_TIMEOUT_MS, env: { ELECTRON_RUN_AS_NODE: "1", APP_URL: pathToFileURL(tree.app).href } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lets import() reach a package planted above the bundle without it (the control)", () => {
    const tree = esmTree();
    expect(run(tree, null).status).toBe(0);
    expect(existsSync(tree.planted)).toBe(true);
    expect(existsSync(tree.code)).toBe(false);
  });

  it("keeps import() of a package planted above the bundle from running, as not found, while the bundle's own still load", () => {
    const tree = esmTree();
    const result = run(tree, esmConfinementHook(tree.bundle));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(existsSync(tree.inside)).toBe(true);
    expect(existsSync(tree.planted)).toBe(false);
    expect(readFileSync(tree.code, "utf8")).toBe("ERR_MODULE_NOT_FOUND");
  });
});

describe("announceWhenListening", { timeout: 30_000 }, () => {
  it("prints one readiness line once the first server listens, then steps aside", async () => {
    const lines: string[] = [];
    const original = http.createServer;
    announceWhenListening(http, (line) => lines.push(line));
    const server = http.createServer();
    expect(http.createServer).toBe(original);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const other = http.createServer();
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    await new Promise((resolve) => setImmediate(resolve));
    server.close();
    other.close();
    expect(lines).toEqual([`${READY_PREFIX} {"address":"127.0.0.1","port":${port}}\n`]);
  });

  /** A fake of Next's one server: records its listen() and close(), and "listens" on `port` when the test says. */
  function fakeNextServer(port: number) {
    const calls: unknown[][] = [];
    const listeners: (() => void)[] = [];
    const server = {
      once: (_event: string, listener: () => void) => void listeners.push(listener),
      address: () => ({ address: "127.0.0.1", family: "IPv4", port }),
      listen: (...args: unknown[]) => void calls.push(["listen", ...args]),
      close: () => void calls.push(["close"]),
    };
    return { server, calls, listening: () => listeners.forEach((listener) => listener()) };
  }

  const settings: TlsFront = { key: "KEY", cert: "CERT", sha256: "AA", regenerated: false, port: 3443, hostname: "0.0.0.0", localPort: 3701 };

  it("with HTTPS, moves Next's one listen() to 127.0.0.1 and the local port, keeping its callback", () => {
    const next = fakeNextServer(3701);
    const httpApi = { createServer: (() => next.server) as unknown };
    announceWhenListening(httpApi, () => undefined, { settings, tls: { createServer: vi.fn() }, onError: vi.fn() });
    const server = (httpApi.createServer as () => typeof next.server)();
    const callback = () => undefined;
    server.listen(0, "0.0.0.0", callback);
    expect(next.calls).toEqual([["listen", 3701, "127.0.0.1", callback]]);
  });

  it("with HTTPS, closes Next and reports ELOCALPORT, opening no TLS listener, when Next got PORT itself", () => {
    const next = fakeNextServer(3443);
    const httpApi = { createServer: (() => next.server) as unknown };
    const createServer = vi.fn();
    const onError = vi.fn();
    const lines: string[] = [];
    announceWhenListening(httpApi, (line) => lines.push(line), { settings: { ...settings, localPort: 0 }, tls: { createServer }, onError });
    (httpApi.createServer as () => unknown)();
    next.listening();
    expect(createServer).not.toHaveBeenCalled();
    expect(next.calls).toEqual([["close"]]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatchObject({ code: "ELOCALPORT" });
    expect(lines).toEqual([]);
  });

  it("refuses over TLS only a request that could change something from an origin other than https://", () => {
    const req = (method: string, origin: string | undefined, encrypted: boolean) => ({ method, headers: origin === undefined ? {} : { origin }, socket: { encrypted } });
    expect(insecureOriginOverTls(req("POST", "http://192.168.0.10:3000", true))).toBe(true);
    expect(insecureOriginOverTls(req("PUT", "null", true))).toBe(true);
    expect(insecureOriginOverTls(req("delete", "HTTP://x", true))).toBe(true);
    expect(insecureOriginOverTls(req("POST", "HTTPS://192.168.0.10:3000", true))).toBe(false);
    expect(insecureOriginOverTls(req("POST", undefined, true))).toBe(false);
    for (const method of ["GET", "HEAD", "OPTIONS", "get"]) expect(insecureOriginOverTls(req(method, "http://x", true)), method).toBe(false);
    expect(insecureOriginOverTls(req("POST", "http://127.0.0.1:3701", false))).toBe(false);
  });
});

describe("portAvailable / bundledEngine", { timeout: 30_000 }, () => {
  it("is false when the port is held on any probed address, including the requested one", async () => {
    expect(await portAvailable(3000, "127.0.0.1", async () => true)).toBe(true);
    expect(await portAvailable(3000, "127.0.0.1", async (_, host) => host !== "::1")).toBe(false);
    expect(await portAvailable(3000, "192.168.0.10", async (_, host) => host !== "192.168.0.10")).toBe(false);
  });

  it("sees a real listener", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      expect(await portAvailable(port, "127.0.0.1")).toBe(false);
    } finally {
      server.close();
    }
  });

  it("finds this platform's engine in the bundle, or refuses", () => {
    const bundle = fakeBundle();
    expect(bundledEngine(bundle, "darwin", "arm64")).toBe(path.join(bundle, "src", "generated", "prisma", ENGINE));
    expect(bundledEngine(bundle, "win32", "x64")).toEqual({ error: expect.stringMatching(/win32-x64/) });
    expect(bundledEngine(path.join(bundle, "missing"), "darwin", "arm64")).toHaveProperty("error");
  });
});

describe("stopOnDisconnect", { timeout: 30_000 }, () => {
  /**
   * A process as an EventEmitter: with an IPC channel (Node then sets `send`), open or already
   * closed, or without one. `exits` records `exit()`; "SIGTERM" and "SIGINT" listeners run only
   * when a test emits them (a real signal would, on POSIX), so nothing here signals a process.
   */
  function processWith(channel: "open" | "closed" | "none") {
    const exits: number[] = [];
    const proc = Object.assign(new EventEmitter(), { exit: (code: number) => void exits.push(code) }, channel === "none" ? {} : { send: () => true, connected: channel === "open" });
    return { proc, exits };
  }
  const tick = () => new Promise((resolve) => process.nextTick(resolve));
  const signalListeners = (proc: EventEmitter) => [proc.listenerCount("SIGTERM"), proc.listenerCount("SIGINT")];

  it("watches nothing without an IPC channel, signals included, so a start by hand keeps Node's default", () => {
    const { proc } = processWith("none");
    expect(stopOnDisconnect(proc)).toBeNull();
    expect(proc.eventNames()).toEqual([]);
  });

  it("once ready, emits SIGTERM when the channel closes, at most once, whatever else asks", async () => {
    const { proc, exits } = processWith("open");
    const signals: unknown[] = [];
    proc.on("SIGTERM", (...args: unknown[]) => signals.push(args));
    const stop = stopOnDisconnect(proc)!;
    expect(proc.listenerCount("disconnect")).toBe(1);
    stop.ready();
    // ready() acts on the next tick: no stop was asked for, so it must not emit then either.
    await tick();
    expect([stop.requested(), signals]).toEqual([false, []]);
    proc.emit("disconnect");
    expect([stop.requested(), signals]).toEqual([true, [["SIGTERM"]]]);
    proc.emit("disconnect");
    stop.ready();
    // ready() carries out a stop already asked for on the next tick: that one must not emit again.
    await tick();
    expect(signals).toEqual([["SIGTERM"]]);
    expect(proc.listenerCount("disconnect")).toBe(0);
    expect(exits).toEqual([]);
  });

  it("carries out a stop asked for before the server is ready on the tick after ready(), once Next has registered its cleanup", async () => {
    const { proc } = processWith("open");
    const stop = stopOnDisconnect(proc)!;
    proc.emit("disconnect");
    expect(stop.requested()).toBe(true);
    const signals: unknown[] = [];
    stop.ready();
    // Next's "listening" listener runs after the entry's ready line, in the same tick.
    proc.on("SIGTERM", (...args: unknown[]) => signals.push(args));
    expect(signals).toEqual([]);
    await tick();
    expect(signals).toEqual([["SIGTERM"]]);
  });

  // #61's quit sequence sends SIGTERM on POSIX besides the disconnect, and Ctrl+C in a terminal sends
  // SIGINT to the child too: before the ready line, Node's default would end it mid-migration. SIGHUP
  // and SIGQUIT are no stop: they keep Node's default.
  it.each(["SIGTERM", "SIGINT"] as const)("takes a %s before the server is ready as a stop request, carried out once on the tick after ready()", async (signal) => {
    const { proc, exits } = processWith("open");
    const stop = stopOnDisconnect(proc)!;
    expect(signalListeners(proc)).toEqual([1, 1]);
    proc.emit(signal, signal);
    expect(stop.requested()).toBe(true);
    stop.ready();
    const signals: unknown[] = [];
    proc.on("SIGTERM", (...args: unknown[]) => signals.push(args));
    expect(signals).toEqual([]);
    await tick();
    expect(signals).toEqual([["SIGTERM"]]);
    // Only Next's listener is left: a later signal is Next's to handle.
    expect(signalListeners(proc)).toEqual([1, 0]);
    expect(exits).toEqual([]);
  });

  // Removing the last listener for a signal restores Node's default, and without HTTPS the ready
  // line comes before Next's own "listening" listener registers its cleanup.
  it("drops its signal handler on the tick after ready(), never at once", async () => {
    const { proc, exits } = processWith("open");
    const stop = stopOnDisconnect(proc)!;
    stop.ready();
    expect(signalListeners(proc)).toEqual([1, 1]);
    await tick();
    expect(signalListeners(proc)).toEqual([0, 0]);
    expect([stop.requested(), exits]).toEqual([false, []]);
  });

  // An --import preload that awaits lets the event loop run before the entry's first line.
  // The signal handler too: a signal before the first checkpoint would otherwise end the entry by
  // the signal, not with the stop's 0.
  it("counts a channel that closed before it ran as a stop asked for", async () => {
    const { proc } = processWith("closed");
    const stop = stopOnDisconnect(proc)!;
    expect(stop.requested()).toBe(true);
    expect(await stop.settled()).toBe(true);
    expect(proc.listenerCount("disconnect")).toBe(0);
    expect(signalListeners(proc)).toEqual([1, 1]);
  });

  // #61's quit asks twice (child.disconnect() plus SIGTERM on POSIX), and a terminal may add SIGINT:
  // the handler must outlive the first request, or the second takes Node's default and ends the
  // entry mid-migration (on a real channel: 3 of 3 with the handler dropped on the first request).
  it.each(["disconnect", "SIGTERM", "SIGINT"] as const)("keeps its signal handler after a first stop request by %s, so a second signal changes nothing until ready()", async (first) => {
    const { proc, exits } = processWith("open");
    const stop = stopOnDisconnect(proc)!;
    if (first === "disconnect") proc.emit("disconnect");
    else proc.emit(first, first);
    expect(signalListeners(proc)).toEqual([1, 1]);
    expect([proc.emit("SIGTERM", "SIGTERM"), proc.emit("SIGINT", "SIGINT")]).toEqual([true, true]);
    expect([stop.requested(), signalListeners(proc), exits]).toEqual([true, [1, 1], []]);
    stop.ready();
    const next: string[] = [];
    proc.on("SIGTERM", () => next.push("SIGTERM"));
    await tick();
    expect([next, signalListeners(proc), exits]).toEqual([["SIGTERM"], [1, 0], []]);
  });

  // The fake channel's delivery phase is what makes the in-process tests of the entry's checkpoints
  // mean anything, so the fake itself is pinned to what the real channel shows ("settle" below):
  // unseen after a tick, seen after one turn of the loop.
  it("withIpc delivers a close as Node does: not at once, nor on the next tick, but once the loop turns", async () => {
    const proc = fakeProcess({});
    const channel = withIpc(proc);
    const seen: string[] = [];
    proc.on("disconnect", () => seen.push("disconnect"));
    channel.close();
    await tick();
    expect([proc.connected, seen]).toEqual([true, []]);
    await new Promise((resolve) => setImmediate(resolve));
    expect([proc.connected, seen]).toEqual([false, ["disconnect"]]);
  });

  // Node reads the channel's end in the loop's poll phase, then emits "disconnect" on the next
  // tick (withIpc); settled() waits one turn of the loop for it.
  it("settles after one turn of the event loop, by when a close Node had received is read", async () => {
    const { proc } = processWith("open");
    const stop = stopOnDisconnect(proc)!;
    setImmediate(() => {
      proc.connected = false;
      process.nextTick(() => proc.emit("disconnect"));
    });
    expect(stop.requested()).toBe(false);
    await tick();
    expect(stop.requested()).toBe(false);
    expect(await stop.settled()).toBe(true);
    const open = stopOnDisconnect(processWith("open").proc)!;
    expect(await open.settled()).toBe(false);
  });

  // unwatch() runs as the entry ends without Next (a stop before Next, a refusal, a crash). Until the
  // process has ended, a signal must not take Node's default: on the bundle a SIGTERM storm (or #61's
  // SIGTERM after the disconnect) ended it by the signal instead of its exit code, 7 of 7, when
  // unwatch() dropped the handler, and still 16 of 16 with the handler kept but a natural end, whose
  // teardown after the "exit" event closes the signal handles (PR #89 round 2). Signal handles are
  // unref'd, and by "beforeExit" the loop has drained. Not from "exit": a fatal error emits it before
  // Node prints the error, and process.exit there skips the later "exit" listeners (PR #89 round 3).
  it("stops watching on unwatch(), so a later close or signal asks for nothing, keeps its signal handler and ends through exit() from beforeExit, so a signal never takes Node's default", async () => {
    const { proc, exits } = processWith("open");
    const stop = stopOnDisconnect(proc)!;
    stop.unwatch();
    stop.unwatch();
    expect([proc.listenerCount("disconnect"), ...signalListeners(proc), proc.listenerCount("beforeExit"), proc.listenerCount("exit")]).toEqual([0, 1, 1, 1, 0]);
    // emit() is true when a listener ran: a real signal then doesn't take the default action.
    expect([proc.emit("SIGTERM", "SIGTERM"), proc.emit("SIGINT", "SIGINT")]).toEqual([true, true]);
    proc.emit("disconnect");
    await tick();
    expect([stop.requested(), exits]).toEqual([false, []]);
    expect(await stop.settled()).toBe(false);
    // The "exit" event alone (a fatal error's) calls no exit().
    proc.emit("exit", 1);
    expect(exits).toEqual([]);
    // The code the process is ending with, once.
    proc.emit("beforeExit", 20);
    expect(exits).toEqual([20]);
  });

  // Nothing would ever stop the server (a Next that no longer registers its cleanup): an orphan
  // serving the LAN with the database open. The one bare exit.
  it("exits 1 when, once ready, nothing listens for the SIGTERM it emits", async () => {
    const { proc, exits } = processWith("open");
    const stop = stopOnDisconnect(proc)!;
    stop.ready();
    await tick();
    proc.emit("disconnect");
    expect(exits).toEqual([1]);
    proc.emit("disconnect");
    expect(exits).toEqual([1]);

    // Asked for before the ready line: its own startup handler is gone first, so it can't count as a listener.
    const early = processWith("open");
    const asked = stopOnDisconnect(early.proc)!;
    early.proc.emit("SIGTERM", "SIGTERM");
    asked.ready();
    await tick();
    expect(early.exits).toEqual([1]);
  });
});

// The same function in real forked children of this executable, the way the desktop shell starts
// the entry: only a real channel shows what Node (or Electron's Node) does when it closes, or when
// the parent dies, and that an open channel with a "disconnect" listener keeps a process alive.
// Each parent starts through spawnNode, then forks its child directly, with this executable, the
// parent's env (spawnNode's) and `execArgv: []`; each child carries its own 8 s exit watchdog in
// place of spawnNode's timeout. The only signal that reaches a process under test is the control's
// SIGKILL of its child, which every OS supports; two parents kill themselves (TerminateProcess on
// Windows), and the tests ask whether a child is still there with signal 0, which delivers nothing.
// On Windows libuv puts every child forked without `detached` in a job object that ends it with its
// parent (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE), racing the channel's close; a detached child outlives
// its parent there as everywhere.
describe("stopOnDisconnect, over a real IPC channel", { timeout: 30_000 }, () => {
  /**
   * A stand-in for the entry: `stopOnDisconnect` on the real process; in "serve" and "late" a
   * server with Next's SIGTERM cleanup, registered right after the ready line as Next's is; in
   * "settle" what the entry's first check sees before and after `settled()`.
   */
  const CHILD = `
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const { stopOnDisconnect } = require(process.env.STOP_MODULE);
const record = (line) => fs.appendFileSync(process.env.RECORD, line + "\\n");
process.on("exit", (code) => record("exit " + code));
// Ends a child the code under test failed to stop, so no test leaves a process running.
setTimeout(() => { record("watchdog"); process.exit(99); }, 8000).unref();
const stop = stopOnDisconnect(process);
record("watching " + (stop !== null));
const mode = process.env.MODE;
if (mode === "unwatch") stop.unwatch();
// The process ending with a code an "exit" listener added afterwards sees.
if (mode === "late-listener") {
  stop.unwatch();
  process.exitCode = 20;
  process.on("exit", (code) => record("later exit " + code));
}
// A fatal error once unwatched: Node must still print it.
if (mode === "fatal") {
  stop.unwatch();
  setTimeout(() => { throw new Error("late failure"); }, 10);
}
if (mode === "rejection") {
  stop.unwatch();
  setTimeout(() => { Promise.reject(new Error("late rejection")); }, 10);
}
if (mode === "settle") {
  (async () => {
    await new Promise((resolve) => process.nextTick(resolve));
    record("after a tick " + stop.requested());
    // What the entry's port checks do before its first check: they end on a nextTick.
    await new Promise((resolve) => {
      const probe = net.createServer();
      probe.listen({ port: 0, host: "127.0.0.1" }, () => probe.close(resolve));
    });
    record("after a listen " + stop.requested());
    const settling = stop.settled();
    // Work that outlasts a timer's 1 ms before the loop turns, as on a loaded machine: a timer-based
    // yield would then run before the poll that reads the close (setTimeout(0) saw it 0 of 10 times).
    const until = Date.now() + 5;
    while (Date.now() < until) {}
    record("settled " + (await settling));
  })();
}
if (mode === "serve" || mode === "late") {
  const server = http.createServer((req, res) => setTimeout(() => res.end("slow but complete"), 500));
  server.listen(0, "127.0.0.1", () => setTimeout(() => {
    record("ready, stop requested " + stop.requested());
    stop.ready();
    let cleanupStarted = false;
    process.on("SIGTERM", () => {
      record("SIGTERM");
      if (cleanupStarted) return;
      cleanupStarted = true;
      server.close(() => process.exit(0));
    });
    if (process.connected) process.send({ port: server.address().port });
  }, mode === "late" ? 300 : 0));
}
`;

  /** The shell's side: forks CHILD with an IPC channel and does what MODE says, printing what it saw as JSON. */
  const PARENT = `
const { fork } = require("node:child_process");
const http = require("node:http");
const mode = process.env.MODE;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fatal = mode === "fatal" || mode === "rejection";
const child = fork(process.env.CHILD, [], {
  execArgv: [],
  detached: mode === "orphan-detached",
  stdio: ["ignore", "ignore", fatal ? "pipe" : "ignore", "ipc"],
  env: { ...process.env, MODE: mode === "disconnect" || mode.startsWith("orphan") ? "serve" : mode === "early" ? "late" : mode },
});
const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
const get = (port) => new Promise((resolve) => {
  const req = http.get({ host: "127.0.0.1", port, path: "/", agent: false }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => (body += chunk));
    res.on("end", () => resolve(body));
  });
  req.on("error", (error) => resolve(error.code));
});
// Written synchronously: a pipe is asynchronous on macOS, and the process ends right after.
const print = (text) => require("node:fs").writeSync(1, text);
const report = (result) => {
  print(JSON.stringify(result));
  process.exit(0);
};
if (mode === "disconnect") {
  child.once("message", async ({ port }) => {
    const slow = get(port);
    await sleep(100);
    child.disconnect();
    await sleep(200);
    const late = await get(port);
    report({ slow: await slow, late, exit: await exited });
  });
} else if (mode.startsWith("orphan")) {
  child.once("message", () => {
    print("forked " + child.pid);
    process.kill(process.pid, "SIGKILL");
  });
} else if (mode === "early" || mode === "settle") {
  child.disconnect();
  exited.then((exit) => report({ exit }));
} else if (fatal) {
  // Its stderr in full: the "exit" event can come before the pipe's end.
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const ended = new Promise((resolve) => child.stderr.on("end", resolve));
  Promise.race([Promise.all([exited, ended]), sleep(5000).then(() => null)]).then((done) => {
    if (done === null) child.kill("SIGKILL");
    report({ exit: done === null ? "alive" : done[0], printed: stderr.includes(mode === "fatal" ? "Error: late failure" : "Error: late rejection") });
  });
} else {
  // The 1.5 s window starts once the child runs ("watching …" recorded), not at fork: a slow start
  // (Electron, a first scan of a new file on Windows) would otherwise eat into it.
  const started = async () => {
    for (let waited = 0; waited < 10000; waited += 20) {
      if (require("node:fs").existsSync(process.env.RECORD) && require("node:fs").readFileSync(process.env.RECORD, "utf8").includes("watching ")) return true;
      await sleep(20);
    }
    return false;
  };
  started().then(async (ran) => {
    const exit = ran ? await Promise.race([exited, sleep(1500).then(() => "alive")]) : "no start";
    if (exit === "alive" || exit === "no start") child.kill("SIGKILL");
    report({ exit });
  });
}
`;

  let files: { child: string; parent: string; stop: string } | undefined;
  /** CHILD and PARENT as files, and stop.ts compiled alone by esbuild, as `npm run build:standalone` compiles the entry. */
  function scripts() {
    if (files) return files;
    const dir = tempDir("beer-mock-judge-stop-");
    files = { child: path.join(dir, "child.cjs"), parent: path.join(dir, "parent.cjs"), stop: path.join(dir, "stop.cjs") };
    writeFileSync(files.child, CHILD);
    writeFileSync(files.parent, PARENT);
    buildSync({ entryPoints: [path.join(ROOT, "src", "lib", "standalone", "stop.ts")], bundle: true, platform: "node", format: "cjs", outfile: files.stop, logLevel: "silent" });
    return files;
  }

  /** Runs PARENT in `mode`; returns what it printed and the lines its child recorded. */
  function runParent(mode: string) {
    const { child, parent, stop } = scripts();
    const record = path.join(tempDir(), "record.txt");
    const result = spawnNode([parent], { MODE: mode, CHILD: child, STOP_MODULE: stop, RECORD: record });
    const lines = () => (existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean) : []);
    return { result, lines };
  }

  it("watches nothing in a child started without one", () => {
    const { child, stop } = scripts();
    const record = path.join(tempDir(), "record.txt");
    const result = spawnNode([child], { MODE: "none", STOP_MODULE: stop, RECORD: record });
    expect(result.status).toBe(0);
    expect(readFileSync(record, "utf8")).toBe("watching false\nexit 0\n");
  });

  it("runs the cleanup when the parent disconnects: the request in flight finishes, nothing new is accepted, and the child exits 0", () => {
    const { result, lines } = runParent("disconnect");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ slow: "slow but complete", late: "ECONNREFUSED", exit: 0 });
    expect(lines()).toEqual(["watching true", "ready, stop requested false", "SIGTERM", "exit 0"]);
  }, 30_000);

  /** Kills PARENT once its child is ready; returns the child's PID and the lines it recorded once it exited or is gone (5 s at most). */
  async function orphaned(mode: "orphan" | "orphan-detached") {
    const { result, lines } = runParent(mode);
    const forked = /^forked (\d+)$/.exec(result.stdout);
    expect(forked, result.stdout).not.toBeNull();
    const pid = Number(forked![1]);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let waited = 0; !lines().some((line) => line.startsWith("exit")) && alive() && waited < 5000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { lines: lines(), alive };
  }
  const DRAINED = ["watching true", "ready, stop requested false", "SIGTERM", "exit 0"];

  it("runs the same cleanup in a child that outlives its killed parent, once the channel closes, with exit 0", async () => {
    const { lines } = await orphaned("orphan-detached");
    expect(lines).toEqual(DRAINED);
  }, 30_000);

  // Where the OS ends a child with its parent (Windows, for a child forked without `detached`, as the
  // desktop shell forks), the child may be gone before it reads the close, or mid-cleanup: then it
  // recorded only the start of DRAINED and its PID is gone. Elsewhere it records all of DRAINED.
  it("never outlives its killed parent: it runs the cleanup when the channel closes, unless the OS ended it with the parent", async () => {
    const { lines, alive } = await orphaned("orphan");
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines).toEqual(DRAINED.slice(0, lines.length));
    if (lines.length < DRAINED.length) expect(alive()).toBe(false);
  }, 30_000);

  it("carries out a disconnect that came before the server was ready, once it is", () => {
    const { result, lines } = runParent("early");
    expect(JSON.parse(result.stdout)).toEqual({ exit: 0 });
    expect(lines()).toEqual(["watching true", "ready, stop requested true", "SIGTERM", "exit 0"]);
  }, 30_000);

  // Node reads the channel's end only when the loop polls: a close that came before the child ran
  // is unseen through ticks and the port checks' listen and close, and seen after settled()'s turn.
  it("sees a disconnect that came before the child ran only once settled, after a turn of the event loop", () => {
    const { result, lines } = runParent("settle");
    expect(JSON.parse(result.stdout)).toEqual({ exit: 0 });
    expect(lines()).toEqual(["watching true", "after a tick false", "after a listen false", "settled true", "exit 0"]);
  }, 30_000);

  it("keeps a child alive while its channel is open and it watches (the control)", () => {
    const { result, lines } = runParent("hold");
    expect(JSON.parse(result.stdout)).toEqual({ exit: "alive" });
    expect(lines()).toEqual(["watching true"]);
  }, 30_000);

  it("lets a child that released the channel end by itself while the parent keeps it open", () => {
    const { result, lines } = runParent("unwatch");
    expect(JSON.parse(result.stdout)).toEqual({ exit: 0 });
    expect(lines()).toEqual(["watching true", "exit 0"]);
  }, 30_000);

  // unwatch() ends the process from "beforeExit", which Node emits only once the loop has drained,
  // never on a fatal error. From the "exit" event, its process.exit ended the process before Node
  // printed the error (exit 1, an empty stderr) and skipped every "exit" listener after it (PR #89
  // round 3: lens 1 m1, security n1).
  it.each(["fatal", "rejection"])("prints a %s error that comes after unwatch(), exiting 1 as Node does", (mode) => {
    const { result, lines } = runParent(mode);
    expect(JSON.parse(result.stdout)).toEqual({ exit: 1, printed: true });
    expect(lines()).toEqual(["watching true", "exit 1"]);
  }, 30_000);

  it("runs an exit listener added after unwatch(), ending with the code set before", () => {
    const { result, lines } = runParent("late-listener");
    expect(JSON.parse(result.stdout)).toEqual({ exit: 20 });
    expect(lines()).toEqual(["watching true", "exit 20", "later exit 20"]);
  }, 30_000);
});
