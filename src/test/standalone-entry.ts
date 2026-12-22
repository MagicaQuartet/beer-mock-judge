// Fakes and helpers shared by the standalone entry's tests (#85): entry.test.ts,
// which the README caller check runs (scripts/caller-check.mjs) and which must
// skip only by the LAN and the Node version, and entry-tls-folder.test.ts, the
// tests that hold only on some operating system, file system or user. Not a
// test file: vitest only collects *.test.* / *.spec.*. Each test file calls
// `afterAll(cleanUpEntryTests)`, and `afterAll(closeRunning)` where it starts
// servers with `startHttps`.
import { EventEmitter } from "node:events";
import http from "node:http";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer, isIP } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls, { type TLSSocket } from "node:tls";
import { expect } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { inviteOrigin } from "@/lib/request-origin";
import {
  type EntryIo,
  type EntryProcess,
  EXIT_CODES,
  type ModuleInternals,
  READY_PREFIX,
  runEntryProcess,
  runServerEntry,
  type ServerEntryDeps,
  type TlsFront,
} from "@/lib/standalone/entry";

export const ROOT = path.resolve(__dirname, "../..");
export const ENGINE = "libquery_engine-darwin-arm64.dylib.node";

const tempDirs: string[] = [];
/** The Prisma clients the tests open; `cleanUpEntryTests` disconnects them. */
export const clients: PrismaClient[] = [];

/** Disconnects every client in `clients`, then removes every folder `tempDir` made. */
export async function cleanUpEntryTests(): Promise<void> {
  for (const client of clients) await client.$disconnect();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
}

/**
 * A `DATABASE_URL` that is absolute on every platform, for tests whose
 * harness never opens it: a drive path on Windows, where `/d.db` isn't
 * absolute (PR #86 round 1). Any open of it fails, since its folder is a file
 * (package.json), so a test that opened it by mistake can't create it (round
 * 2). A test must never spell a `/`-rooted `file:` URL itself
 * (scripts/caller-check.test.ts checks).
 */
export const FAKE_DB_URL = `file:${path.join(ROOT, "package.json", "beer-mock-judge-entry-unopened.db")}`;

/**
 * A new temp folder, spelled as the entry reports paths: `realpathSync.native`,
 * as `openedDatabaseProblem` and `realPathOfNearest` use, since the JS
 * `realpathSync` keeps a Windows 8.3 short name (a TEMP of
 * `C:\Users\RUNNER~1\…`) or a letter case that `.native` replaces, and every
 * expected "(실제 위치: …)" would then differ (PR #92 round 2, lens 3 m2).
 */
export function tempDir(prefix = "beer-mock-judge-entry-"): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

/** A bundle folder as the build writes it: the migrations and an engine file (a stand-in for darwin-arm64). */
export function fakeBundle(): string {
  const dir = tempDir("beer-mock-judge-bundle-");
  cpSync(path.join(ROOT, "prisma", "migrations"), path.join(dir, "prisma", "migrations"), { recursive: true });
  mkdirSync(path.join(dir, "src", "generated", "prisma"), { recursive: true });
  writeFileSync(path.join(dir, "src", "generated", "prisma", ENGINE), "");
  return dir;
}

export type Recorded = {
  deps: ServerEntryDeps;
  log: string[];
  stdout: string[];
  stderr: string[];
  /** The environment as it was when Next was started, or null if it never was. */
  envAtStart: Record<string, string | undefined> | null;
  disconnects: number;
  /** What `watchReady` was given. */
  front?: TlsFront | null;
};

/** The line every refusal ends with. */
export const NOT_STARTED_LINE = "서버를 시작하지 않았습니다.\n";

/** What every served-folder refusal says about the folder (`servedKeyFiles`). */
export const UNSERVED = "이 폴더의 파일은 로그인 없이 누구에게나 보이므로 서버를 시작하지 않습니다.";
/** What every served-folder refusal for a key or a link asks for after removing it, with HTTPS. */
export const REMEDY = "개인 키가 복사됐을 수 있으니 BJCP_TLS_DIR 폴더도 지운 뒤(다음 시작에서 새 인증서를 만듭니다) 다시 시작해 주세요.";
/** The same without HTTPS: no key of this start to replace (#87). */
export const PLAIN_REMEDY = "다시 시작해 주세요.";
/** How every served-folder refusal of a link asks for it to be removed: the link alone, never what it leads to (#88). */
export const LINK_ONLY = "링크만 지우고(경로 끝에 /를 붙이면 링크가 가리키는 폴더가 지워집니다)";

/**
 * Expects the entry on `bundle` to exit 24 with `message(remedy)`, never
 * starting Next: with HTTPS (`REMEDY`), and without it (`PLAIN_REMEDY`),
 * on loopback and with BJCP_LAN_HTTP=1 (#87).
 */
export async function refusesServed(bundle: string, message: (remedy: string) => string): Promise<void> {
  await refusesBeforeNext(bundle, EXIT_CODES.tls, message);
}

/**
 * Expects the entry on `bundle` to exit 25 with `message`, the same with or
 * without HTTPS (a data file's remedy only moves it: PR #92 round 2), never
 * starting Next.
 */
export async function refusesData(bundle: string, message: string): Promise<void> {
  await refusesBeforeNext(bundle, EXIT_CODES.dataInBundle, () => message);
}

async function refusesBeforeNext(bundle: string, code: number, message: (remedy: string) => string): Promise<void> {
  const envs: [Record<string, string>, string][] = [
    [{ BJCP_TLS_DIR: path.join(tempDir(), "tls") }, REMEDY],
    [{}, PLAIN_REMEDY],
    [{ HOSTNAME: "0.0.0.0", BJCP_LAN_ORIGIN: "http://192.168.0.23:3000", BJCP_LAN_HTTP: "1" }, PLAIN_REMEDY],
  ];
  for (const [extra, remedy] of envs) {
    const run = harness({ DATABASE_URL: FAKE_DB_URL, ...extra }, bundle);
    const mode = JSON.stringify(extra);
    expect(await runServerEntry(run.deps), mode).toBe(code);
    expect(run.stderr.join(""), mode).toBe(`${message(remedy)}\n${NOT_STARTED_LINE}`);
    expect(run.log.filter((line) => line.startsWith("watchReady") || line.startsWith("start ")), mode).toEqual([]);
  }
}

/** `text` as a regular expression that matches it literally. */
export const literally = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The start of the refusal of a database file in the bundle (`databaseFileProblem`, #87). */
export const databaseInBundle = (databaseFile: string, bundle: string) =>
  new RegExp(
    `^DATABASE_URL의 데이터베이스 파일\\(${literally(databaseFile)}\\)이 서버 폴더\\(${literally(bundle)}\\) 안에 있습니다\\(링크로 이어진 경우 포함\\)\\. ` +
      ".*서버 폴더\\(앱 폴더\\) 밖에 두어야 합니다\\. ",
  );

/** The start of the refusal of a database file in `BJCP_TLS_DIR` (`databaseFileProblem`, #87). */
export const databaseInTlsDir = (databaseFile: string, tlsDir: string) =>
  new RegExp(`^DATABASE_URL의 데이터베이스 파일\\(${literally(databaseFile)}\\)이 BJCP_TLS_DIR\\(${literally(tlsDir)}\\) 안에 있습니다\\(링크로 이어진 경우 포함\\)\\. 인증서 폴더는 `);

/**
 * How every refusal of where the database is asks for it to be moved, never
 * deleted or renamed, with the server stopped: the real file (shown as
 * `realFile` when given) and the files beside it named after it, and the
 * backups beside the path in DATABASE_URL (PR #92 round 1).
 */
export const moveDatabase = (realFile: string | null) =>
  `서버를 끈 채로, 지우지 말고 이름도 바꾸지 말고, 실제 데이터베이스 파일${realFile === null ? "" : `(실제 위치: ${realFile})`}과 ` +
  "그 옆에서 이름이 그 파일 이름으로 시작하는 파일(-journal, -wal, -shm), 그리고 DATABASE_URL 경로 옆의 백업 파일(이름에 .backup-이 들어간 파일)을 " +
  "모두 그 밖의 다른 폴더로 옮긴 뒤 DATABASE_URL을 옮긴 경로로 지정해 주세요.";

/** The end of every start-time refusal of where the database is: the move, with or without the real location, and the last line. */
const MOVE_AND_END = new RegExp(
  `이미 데이터베이스가 있다면 ${literally(moveDatabase(null)).replace("파일과 ", "파일(\\(실제 위치: [^)]+\\))?과 ")}\\n${literally(NOT_STARTED_LINE)}$`,
);

/**
 * Expects the entry on `bundle`, with `DATABASE_URL=file:<databaseFile>` and
 * `extra`, to refuse with exit 20 and `message`, asking to move (never
 * delete) a database already there, before writing anything (#87).
 */
export async function refusesDatabase(bundle: string, databaseFile: string, extra: Record<string, string>, message: RegExp): Promise<void> {
  const env = { DATABASE_URL: `file:${databaseFile}`, ...extra };
  const before = { ...env };
  const run = harness(env, bundle);
  expect(await runServerEntry(run.deps), databaseFile).toBe(EXIT_CODES.config);
  expect(run.stderr.join(""), databaseFile).toMatch(message);
  expect(run.stderr.join(""), databaseFile).toMatch(MOVE_AND_END);
  expect(run.log, databaseFile).toEqual(["umask 77", "addons", "confine", `bind ${extra.HOSTNAME ?? "127.0.0.1"}`]);
  expect(env, databaseFile).toEqual(before);
  expect(existsSync(databaseFile), databaseFile).toBe(false);
}

/** The start-time refusal of a database path that can't be followed (`databaseFileProblem`, exit 20, PR #92 round 1). */
export const databaseUnfollowed = (databaseFile: string, reason: string) =>
  `DATABASE_URL의 데이터베이스 파일(${databaseFile})이 서버 폴더나 BJCP_TLS_DIR 안에 있는지 확인하지 못했습니다(${reason}). ` +
  "데이터베이스는 서버 폴더(앱 폴더)와 BJCP_TLS_DIR 밖에 두어야 하니, 심볼릭 링크를 거치지 않는 그 밖의 경로를 DATABASE_URL로 지정해 주세요.\n" +
  NOT_STARTED_LINE;

/** Why `pathsOf` stopped following links (`MAX_LINKS`). */
export const TOO_MANY_LINKS = "링크를 40번 따라가도 끝나지 않습니다";

/**
 * Expects the entry on `bundle`, with `DATABASE_URL=file:<databaseFile>` and
 * `extra`, to refuse with exit 20 because the path can't be followed (for
 * one of `reasons`: the OS's own link limit gives ELOOP where it is lower
 * than `MAX_LINKS`), before writing anything (PR #92 round 1).
 */
export async function refusesUnfollowed(bundle: string, databaseFile: string, extra: Record<string, string>, ...reasons: string[]): Promise<void> {
  const run = harness({ DATABASE_URL: `file:${databaseFile}`, ...extra }, bundle);
  expect(await runServerEntry(run.deps), databaseFile).toBe(EXIT_CODES.config);
  expect(reasons.map((reason) => databaseUnfollowed(databaseFile, reason)), databaseFile).toContain(run.stderr.join(""));
  expect(run.log, databaseFile).toEqual(["umask 77", "addons", "confine", "bind 127.0.0.1"]);
}

/**
 * The start of the refusal, right after SQLite opened the database, of a
 * file in `where` (`서버 폴더(<bundle>)` or `BJCP_TLS_DIR(<dir>)`), with the
 * real path SQLite opened (`openedDatabaseProblem`, exit 21, PR #92 round 1).
 */
export const openedIn = (databaseFile: string, where: string, opened: string) =>
  `DATABASE_URL(${databaseFile})로 SQLite가 연 데이터베이스 파일이 ${where} 안에 있습니다(실제 위치: ${opened}). `;

/** The end of every refusal right after the open: the move of the real file, and the empty file a first start leaves. */
export const openedEnd = (opened: string) =>
  `${moveDatabase(opened)} 이번이 첫 시작이었다면 그 파일은 SQLite가 방금 만든 빈 파일입니다.\n${NOT_STARTED_LINE}`;

/** Why a database may not be in the bundle, as each refusal of one says. */
export const IN_BUNDLE_WHY =
  "서버 폴더의 일부 파일은 로그인 없이 누구에게나 보이고, 나머지도 앱을 업데이트하거나 다시 설치할 때 지워지므로, 데이터베이스는 서버 폴더(앱 폴더) 밖에 두어야 합니다.";
/** Why a database may not be in BJCP_TLS_DIR, as each refusal of one says. */
export const IN_TLS_DIR_WHY = "인증서 폴더는 개인 키가 새어 나갔을 때 지우고 다시 만드는 폴더이므로, 데이터베이스는 그 밖에 두어야 합니다.";

/**
 * The refusal of `files` (relative to `bundle`), named as data anywhere in
 * the bundle or starting with a data header in a folder Next serves: moved
 * out of the bundle and BJCP_TLS_DIR, never deleted, with no other remedy
 * (`bundleDataProblem`, exit 25; PR #92 rounds 1 and 2).
 */
export const dataInBundle = (bundle: string, files: string[]) =>
  `서버 폴더(${bundle})에 데이터베이스나 그 저널, 백업으로 보이는 파일이 있습니다: ${files.join(", ")}. ` +
  "회원 정보가 들어 있을 수 있고, 서버 폴더의 일부 파일은 로그인 없이 누구에게나 보이며 나머지도 앱을 업데이트하거나 다시 설치할 때 지워지므로 서버를 시작하지 않습니다. " +
  "지우지 말고, 서버를 끈 채로 그 파일과 그 옆에서 이름이 그 파일 이름으로 시작하는 파일(-journal, -wal, -shm)을 모두 서버 폴더와 BJCP_TLS_DIR 밖의 다른 폴더로 옮긴 뒤 다시 시작해 주세요.";

/** Why a folder or file the data check can't read refuses (exit 25): it never says to delete anything. */
export const DATA_UNKNOWN = "데이터베이스 파일이 들어 있는지 알 수 없어 서버를 시작하지 않습니다. 지우지 말고, 읽을 수 있게 한 뒤 다시 시작해 주세요.";

/** A chain of `n` symlinks in a new folder, `c0 -> c1 -> … -> c<n-1> -> target`, each relative but the last; returns c0. */
export function linkChain(n: number, target: string): string {
  const dir = tempDir();
  for (let i = 0; i < n; i++) symlinkSync(i === n - 1 ? target : `c${i + 1}`, path.join(dir, `c${i}`));
  return path.join(dir, "c0");
}

/** The entry's dependencies as fakes that record what happens, in order; `overrides` replace any. */
export function harness(env: Record<string, string | undefined>, bundleDir: string, overrides: Partial<ServerEntryDeps> = {}): Recorded {
  const recorded: Recorded = { deps: undefined as never, log: [], stdout: [], stderr: [], envAtStart: null, disconnects: 0 };
  recorded.deps = {
    env,
    bundleDir,
    platform: "darwin",
    arch: "arm64",
    stdout: { write: (text) => recorded.stdout.push(text) },
    stderr: { write: (text) => recorded.stderr.push(text) },
    setUmask: (mask) => {
      recorded.log.push(`umask ${mask.toString(8)}`);
    },
    addonsAllowed: () => {
      recorded.log.push("addons");
      return true;
    },
    confineModules: () => {
      recorded.log.push("confine");
      return null;
    },
    hostBindable: async (hostname) => {
      recorded.log.push(`bind ${hostname}`);
      return true;
    },
    portAvailable: async (port, hostname) => {
      recorded.log.push(`port ${hostname}:${port}`);
      return true;
    },
    ensureCertificate: async (dir, hostname, lanOriginHost) => {
      recorded.log.push(`certificate ${dir} for ${hostname}${lanOriginHost === null ? "" : ` and ${lanOriginHost}`}`);
      return { key: "KEY", cert: "CERT", sha256: "AA:BB", regenerated: null, addresses: [] };
    },
    createClient: (url) => {
      recorded.log.push("client");
      // The real client gets a real URL; the fake engine path in `env` is never seen by it.
      const client = new PrismaClient({ datasourceUrl: url });
      clients.push(client);
      const disconnect = client.$disconnect.bind(client);
      client.$disconnect = async () => {
        recorded.disconnects++;
        await disconnect();
      };
      return client;
    },
    bootstrap: async () => {
      recorded.log.push("bootstrap");
      return { applied: [], backupFile: null, styles: 108, prunedBackups: 0, unprunedBackups: [], vacuumError: null, vacuumSkipped: false };
    },
    stopRequested: () => false,
    watchReady: (front) => {
      recorded.log.push(front ? `watchReady https ${front.hostname}:${front.port} local ${front.localPort}` : "watchReady");
      recorded.front = front;
    },
    startServer: (serverJs) => {
      recorded.log.push(`start ${path.relative(bundleDir, serverJs)}`);
      recorded.envAtStart = { ...env };
    },
    ...overrides,
  };
  return recorded;
}

/** A port nothing listens on right now. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export type FakeProcess = EntryProcess &
  EventEmitter & {
    written: { out: string[]; err: string[] };
    events: string[];
    /** What Node does as the process ends: runs its "exit" listeners. */
    onExit(): void;
  };

/**
 * A process with no IPC channel, as a start by hand gets. Its events are an
 * EventEmitter's, so "SIGTERM" listeners run only when a test or the entry
 * emits it; `exit` only records the code.
 */
export function fakeProcess(env: Record<string, string | undefined>): FakeProcess {
  const proc = Object.assign(new EventEmitter(), {
    env,
    platform: "darwin",
    arch: "arm64",
    written: { out: [] as string[], err: [] as string[] },
    events: [] as string[],
    exitCode: undefined as EntryProcess["exitCode"],
  }) as FakeProcess;
  proc.onExit = () => void proc.emit("exit");
  // An EventEmitter like Node's streams: an 'error' event nobody listens for throws.
  const stream = (key: "out" | "err") =>
    Object.assign(new EventEmitter(), {
      write: (text: string) => {
        proc.events.push(`write ${key}`);
        proc.written[key].push(text);
        return true;
      },
    });
  proc.stdout = stream("out") as unknown as EntryProcess["stdout"];
  proc.stderr = stream("err") as unknown as EntryProcess["stderr"];
  proc.umask = (mask: number) => {
    proc.events.push(`umask ${mask.toString(8)}`);
    return 0o022;
  };
  // As Node's when addons may load: the probe's file never exists.
  proc.dlopen = (_module, filename) => {
    proc.events.push(`dlopen ${filename}`);
    throw Object.assign(new Error(`dlopen(${filename}): not found`), { code: "ERR_DLOPEN_FAILED" });
  };
  proc.exit = (code) => {
    proc.events.push(`exit ${code}`);
  };
  return proc;
}

/**
 * Gives `proc` an IPC channel, as `fork` does (Node then sets `send` and
 * `connected`); `close()` closes it as the parent's `child.disconnect()`, or
 * the parent's death, does, and when Node delivers it: never at once, but
 * once the event loop polls (here: from a `setImmediate`), `connected` turns
 * false, then "disconnect" comes on the next tick (Node 22.24.0
 * `internal/child_process.js`, `channel.onread`). A test that needs the event
 * before its next step awaits `delivered`.
 */
export function withIpc(proc: FakeProcess): { close(): void; delivered(): Promise<void> } {
  proc.send = () => true;
  proc.connected = true;
  let delivery: Promise<void> = Promise.resolve();
  return {
    close() {
      delivery = new Promise((resolve) =>
        setImmediate(() => {
          proc.connected = false;
          process.nextTick(() => {
            proc.emit("disconnect");
            resolve();
          });
        }),
      );
    },
    delivered: () => delivery,
  };
}

export function fakeIo(bundle: string, overrides: { createClient?: () => never } = {}) {
  const outside = path.join(path.dirname(bundle), "node_modules");
  const registered: string[] = [];
  const started: string[] = [];
  const moduleApi: ModuleInternals = {
    _nodeModulePaths: () => [path.join(bundle, "node_modules"), outside],
    _resolveLookupPaths: () => [path.join(bundle, "node_modules"), outside],
    // A built-in resolves to its own name; "planted" is found above the bundle.
    _resolveFilename: (request) =>
      request === "fs" ? "fs" : path.join(request === "planted" ? outside : path.join(bundle, "node_modules"), request, "index.js"),
    register: (url) => void registered.push(url),
  };
  // Next's one server: it "listens" when the test calls `listen()`.
  const listeners: (() => void)[] = [];
  const listen = () => listeners.forEach((listener) => listener());
  const fakeServer = {
    once: (_event: string, listener: () => void) => listeners.push(listener),
    address: () => ({ address: "127.0.0.1", port: 4321 }),
  };
  const io = {
    bundleDir: bundle,
    moduleApi,
    http: { createServer: (() => fakeServer) as unknown },
    tls,
    createClient: (url: string) => {
      const client = new PrismaClient({ datasourceUrl: url });
      clients.push(client);
      return client;
    },
    requireServer: (serverJs: string) => void started.push(serverJs),
    ...overrides,
  };
  return { io, registered, started, outside, listen };
}

export type Ready = { address: string; port: number; local?: string; tls?: { sha256: string; regenerated: boolean } };
const running: { close(): Promise<void> }[] = [];

/** Closes every server `startHttps` started. */
export async function closeRunning(): Promise<void> {
  for (const run of running) await run.close();
}

/**
 * A stand-in for Next 15.5.28's standalone server.js, as far as the entry relies on it
 * (node_modules/next/dist/server/lib/start-server.js, base-server.js, action-handler.js):
 * it makes its one server with `http.createServer`, listens on `parseInt(PORT) || 3000` and
 * HOSTNAME, and on "listening" sets PORT and `__NEXT_PRIVATE_ORIGIN` by start-server's
 * formula. A request gets `x-forwarded-proto` from `socket.encrypted` unless it sent one
 * (`??=`), and a fetch-style server action's redirect is fetched from
 * `__NEXT_PRIVATE_ORIGIN`, logging "failed to get redirect response" when that fails. Once
 * it listens, it registers start-server's SIGTERM cleanup on `proc` (recording each SIGTERM
 * as "next SIGTERM"): the first closes the server (`server.close`, whatever it is then; the
 * entry's `closingBoth` with HTTPS), then exits 0; later ones do nothing. The real bundle
 * runs in the PR's smoke test. An upgrade request is left open and unanswered, as Next leaves
 * one with no matching route (router-server.js).
 */
export function startNextStandIn(
  env: Record<string, string | undefined>,
  httpApi: { createServer: unknown },
  logError: (line: string) => void,
  proc: Pick<FakeProcess, "on" | "exit" | "events">,
): http.Server {
  const hostname = env.HOSTNAME;
  const server = (httpApi.createServer as typeof http.createServer)(async (req, res) => {
    const encrypted = (req.socket as TLSSocket).encrypted === true;
    req.headers["x-forwarded-proto"] ??= encrypted ? "https" : "http";
    req.headers["x-forwarded-host"] ??= req.headers.host;
    if (req.url === "/action" && req.method === "POST") {
      let body = "";
      let type: string | null = null;
      try {
        const redirected = await fetch(`${env.__NEXT_PRIVATE_ORIGIN}/target`);
        type = redirected.headers.get("content-type");
        body = await redirected.text();
      } catch {
        logError("failed to get redirect response\n");
      }
      res.writeHead(303, { "x-action-redirect": "/target", ...(type ? { "content-type": type } : {}) });
      res.end(body);
      return;
    }
    if (req.url === "/target") {
      res.writeHead(200, { "content-type": "text/x-component" });
      res.end('0:["$","p",null,{"children":"target"}]\n');
      return;
    }
    if (req.url === "/stall") return; // never answered
    if (req.url === "/slow") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("slow but complete");
      }, 500);
      return;
    }
    const headers = { get: (name: string) => [req.headers[name] ?? []].flat().join(",") || null };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ encrypted, invite: inviteOrigin(headers, env.BJCP_LAN_ORIGIN).origin }));
  });
  server.on("listening", () => {
    const addr = server.address() as AddressInfo;
    const format = (host: string) => (isIP(host) === 6 ? `[${host}]` : host);
    const actual = format(addr.address || hostname || "localhost");
    const formatted = !hostname || actual === "0.0.0.0" ? "localhost" : actual === "[::]" ? "[::1]" : format(hostname);
    env.PORT = String(addr.port);
    env.__NEXT_PRIVATE_ORIGIN = `http://${formatted}:${addr.port}`;
    let cleanupStarted = false;
    proc.on("SIGTERM", () => {
      proc.events.push("next SIGTERM");
      if (cleanupStarted) return;
      cleanupStarted = true;
      server.close(() => proc.exit(0));
    });
  });
  // As Next leaves an upgrade with no matching route in production (router-server.js: "user's
  // custom WS server may be listening"): open, unanswered.
  server.on("upgrade", () => undefined);
  server.listen(parseInt(env.PORT ?? "", 10) || 3000, hostname);
  return server;
}

/**
 * Runs the real entry (migrations, certificate, both listeners) with the stand-in as server.js,
 * until it is ready or exits. With `ipc`, the process has an IPC channel (`withIpc`), which
 * `beforeNext` (run when the entry requires server.js, before the stand-in starts; it gets the
 * process too, to emit a signal) and the returned `channel` can close.
 */
export async function startHttps(
  env: Record<string, string | undefined>,
  beforeNext: (channel: ReturnType<typeof withIpc> | null, proc: FakeProcess) => Promise<void> = async () => undefined,
  frontTimeouts?: EntryIo["frontTimeouts"],
  ipc = false,
) {
  const proc = fakeProcess(env);
  const channel = ipc ? withIpc(proc) : null;
  const httpApi = { createServer: http.createServer as unknown };
  const fronts: tls.Server[] = [];
  let next: http.Server | undefined;
  let nextStarted: Promise<void> = Promise.resolve();
  const io: EntryIo = {
    ...fakeIo(fakeBundle()).io,
    http: httpApi,
    frontTimeouts,
    tls: {
      createServer: (options, listener) => {
        const server = tls.createServer(options, listener);
        fronts.push(server);
        return server;
      },
    },
    requireServer: () => {
      nextStarted = beforeNext(channel, proc).then(() => {
        next = startNextStandIn(proc.env, httpApi, (line) => proc.stderr.write(line), proc);
      });
    },
  };
  await runEntryProcess(proc, io);
  await nextStarted;
  const readyLine = () => proc.written.out.join("").split("\n").find((line) => line.startsWith(`${READY_PREFIX} `));
  for (let waited = 0; readyLine() === undefined && proc.exitCode === undefined && waited < 10_000; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const line = readyLine();
  const run = {
    proc,
    channel,
    next: () => next,
    front: () => fronts[0] as tls.Server | undefined,
    ready: line === undefined ? null : (JSON.parse(line.slice(READY_PREFIX.length + 1)) as Ready),
    async close() {
      next?.closeAllConnections();
      await Promise.all([next, ...fronts].map((server) => new Promise((resolve) => (server?.listening ? server.close(resolve) : resolve(null)))));
    },
  };
  running.push(run);
  return run;
}
