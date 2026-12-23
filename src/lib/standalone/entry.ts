// The standalone server entry's steps (#60), kept apart from the process they
// run in so tests can drive them with fakes and a temp bundle.
// `runEntryProcess` binds them to a process; the compiled entry
// (scripts/server-entry.ts) only calls it with the real process, Prisma client
// and Node internals. The contract for callers (#61) is in that file's header
// and in the README ("Standalone server bundle").
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AddressInfo, BlockList, createServer, isIP, type Socket } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import path from "node:path";
import type { Server as TlsServer, TlsOptions, TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { isIpv6LinkLocal } from "@/lib/host/address";
import { portIsFree, probePort, selectLanAddresses } from "@/lib/host/lan";
import { redactStreamWrites } from "@/lib/host/redact-output";
import { isBusyError, type MigrateDb, MigrationRefusal } from "@/lib/migrations/runner";
import { type BootstrapResult, bootstrapDatabase, bootstrapSummary } from "@/lib/standalone/bootstrap";
import {
  BUNDLE,
  dataFilesIn,
  dataHeaderFilesIn,
  envFilesIn,
  envFilesProblem,
  isInsideDir,
  keyFilesIn,
  parseServerEnv,
  pickQueryEngine,
  startsWithDataHeader,
  symlinksIn,
} from "@/lib/standalone/server-env";
import { type StopProcess, stopOnDisconnect } from "@/lib/standalone/stop";
import { type CertificatePair, ensureCertificate, ipBytes, mustCoverAddresses } from "@/lib/standalone/tls";

/**
 * The entry's exit codes, one per kind of failure, so the desktop shell can
 * word its dialog without parsing stderr. A data file in the bundle has its
 * own code, 25, whose remedy moves it and never deletes it, apart from 24,
 * whose remedies may delete a key, a link or BJCP_TLS_DIR (PR #92 round 2).
 * A refusal before 25's check can't rule out data in the bundle, so its
 * remedy never deletes the server folder or reinstalls the app over it: it
 * has the folder moved aside first (#98). Both are rules for the messages'
 * wording, kept by the tests that pin each message, not by the codes.
 * Every refusal happens before the port opens. Codes 2–19 are left to
 * Node's own.
 */
export const EXIT_CODES = {
  /**
   * An unexpected failure, including Next's own once it runs (Next exits 1,
   * e.g. on EADDRINUSE after our check), and with BJCP_TLS_DIR the HTTPS
   * listener failing to listen after Next did, or the OS giving Next's own
   * listener PORT itself (`ELOCALPORT`): the entry closes Next and exits
   * within `FRONT_FAILURE_EXIT_MS`; and a stop once the server is ready that
   * nothing listens for (no SIGTERM cleanup registered), which would leave
   * the server running (`stopOnDisconnect`).
   */
  crash: 1,
  /**
   * The environment or the bundle is unusable: DATABASE_URL (also a database
   * file in the bundle or in BJCP_TLS_DIR as the check before the open
   * follows its path, or one whose path that check can't follow: a link
   * loop, more than 40 links, a folder it can't read), PORT, HOSTNAME
   * (including an address this computer doesn't have), BJCP_TLS_DIR (also
   * one overlapping the bundle, or whose path can't be followed to tell) or
   * BJCP_LOCAL_PORT (including BJCP_TLS_DIR with BJCP_LAN_HTTP=1, or with a
   * BJCP_LAN_ORIGIN other than https://<the address served>:<PORT> (an
   * IPv4-mapped address in any spelling included)), a variable that turns
   * off the graceful stop (NEXT_MANUAL_SIG_HANDLE, NEXT_CPU_PROF or
   * __NEXT_PRIVATE_CPU_PROFILE, when not empty), a `.env*` file, no query
   * engine for this platform and CPU, a Node that may not load it (native
   * addons blocked), or module lookup that can't be confined (README "Exit
   * codes"). Nothing is created.
   */
  config: 20,
  /**
   * The database was refused or couldn't be prepared (a migration refusal); it
   * is unchanged or backed up. Also when the database file SQLite opened, or
   * the folder its backups go to, is in the bundle or in BJCP_TLS_DIR, or
   * either can't be resolved (checked right after the open, before anything is
   * migrated; a first start leaves an empty file).
   */
  database: 21,
  /**
   * Another program holds the database file. Closing it and starting again
   * works.
   */
  databaseBusy: 22,
  /** PORT, or a BJCP_LOCAL_PORT other than 0, is already in use. */
  portInUse: 23,
  /**
   * The HTTPS certificate folder (BJCP_TLS_DIR) can't be created, set to
   * owner-only or written; is a symlink or another user's; sits below a folder
   * or link another user could change, or one whose path can't be followed
   * (POSIX); or another start holds it, or a crashed start's lock there can't
   * be removed, for over 5 s. Also, just before Next starts, with or without
   * BJCP_TLS_DIR, once the data check (25) has passed: a key or PEM file or a
   * symlink in a folder Next serves without login (`public/`, `.next/static/`,
   * `static/`), or one of those folders that is itself a symlink or isn't a
   * folder (a file in its place that starts with a data header, or can't be
   * read, is 25's). An unreadable pair is made again, not refused.
   */
  tls: 24,
  /**
   * Just before Next starts, with or without BJCP_TLS_DIR, and before the
   * check of 24: a file named as a database, journal, WAL or backup anywhere
   * in the bundle, or one starting with a SQLite database, journal or WAL
   * header in a folder Next serves without login or in place of one (a hard
   * link or a renamed copy counts), or a folder or file in the bundle the
   * check can't read (a data file can't be ruled out). Its message says to
   * move the file, with the files named after it, out of the bundle and
   * BJCP_TLS_DIR, never to delete it.
   */
  dataInBundle: 25,
} as const;

/**
 * The line the entry prints on stdout once the server listens:
 * `BJCP_SERVER_READY {"address":"127.0.0.1","port":3000}`. With HTTPS
 * (`BJCP_TLS_DIR`) it is printed once the TLS listener on PORT listens too,
 * and adds Next's own plain-HTTP address on loopback and the certificate:
 * `{"address":…,"port":…,"local":"http://127.0.0.1:<n>","tls":{"sha256":"AA:BB:…","regenerated":false}}`.
 * Requests sent from then on are answered once Next has finished starting
 * (its server holds them until its handlers are ready).
 */
export const READY_PREFIX = "BJCP_SERVER_READY";

/** Where Next's own listener binds when the entry serves HTTPS in front of it. */
export const LOCAL_HOST = "127.0.0.1";

const NOT_STARTED = "서버를 시작하지 않았습니다.";
const BUSY_MESSAGE =
  "다른 프로그램이 데이터베이스 파일을 쓰고 있어 데이터베이스를 준비하지 못했습니다. " +
  "그 파일을 연 프로그램(먼저 실행한 서버, DB 편집 도구 등)을 닫고 다시 시작해 주세요.";
/**
 * What a refusal that runs before the data check (25) asks of the desktop
 * app: a reinstall or an update replaces the app folder and deletes
 * whatever the server folder in it holds, a database that check hasn't
 * ruled out included, so the server folder is moved out of the app folder
 * first (#98).
 */
const APP_REINSTALL = "(데스크톱 앱이라면 서버 폴더를 앱 폴더 밖으로 옮긴 뒤 앱을 다시 설치하거나 업데이트해 주세요)";

type TextSink = { write(text: string): unknown };
type RedactableStream = { write: (...args: never[]) => boolean };

/**
 * Routes every write to `stdout` and `stderr` through invite-code redaction
 * (src/lib/host/redact-output.ts) and flushes a last unterminated line when
 * `proc` exits. In-process only: Node's fatal-exception printer and native
 * writes bypass it, so a caller that keeps logs pipes them through
 * `pipeRedacted` as well.
 */
export function installOutputRedaction(
  stdout: RedactableStream,
  stderr: RedactableStream,
  proc: { on(event: "exit", listener: () => void): unknown },
): { flush(): void } {
  const out = redactStreamWrites(stdout);
  const err = redactStreamWrites(stderr);
  const flush = () => {
    out.flush();
    err.flush();
  };
  proc.on("exit", flush);
  return { flush };
}

/** What a synchronous resolve hook (`module.registerHooks`) is given: `conditions` holds "require" for a `require()` call. */
export type ResolveContext = { conditions?: Iterable<string> };
export type SyncResolveHook = (
  specifier: string,
  context: ResolveContext,
  nextResolve: (specifier: string, context?: ResolveContext) => { url: string },
) => { url: string };

/**
 * What the confinement uses of `require("node:module")`: the three CommonJS
 * loader internals it wraps, `registerHooks` for a synchronous resolve hook
 * where this Node has it (22.15+ in 22.x, 23.5+ in 23.x, 24+), and otherwise
 * `register` for an ES module one.
 */
export type ModuleInternals = {
  _nodeModulePaths?: (from: string) => string[];
  _resolveLookupPaths?: (request: string, parent: unknown) => string[] | null;
  _resolveFilename?: (request: string, parent: unknown, isMain?: boolean, options?: unknown) => string;
  register?: (specifier: string) => void;
  registerHooks?: (hooks: { resolve: SyncResolveHook }) => { deregister?(): void } | undefined;
};

/**
 * The source of an ES module resolve hook (for `module.register`) that
 * refuses, as not found, any `file:` module outside `bundleDir`: Node's ESM
 * resolver walks the ancestor `node_modules` folders with its own code, which
 * the CommonJS confinement doesn't reach. Every Next page chunk loads Prisma's
 * runtime with a bare `import("@prisma/client/runtime/library")`.
 */
export function esmConfinementHook(bundleDir: string): string {
  return [
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    `const ROOT = ${JSON.stringify(bundleDir)};`,
    "function inside(file) {",
    "  const relative = path.relative(ROOT, file);",
    '  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));',
    "}",
    "export async function resolve(specifier, context, nextResolve) {",
    "  const result = await nextResolve(specifier, context);",
    '  if (result.url.startsWith("file:") && !inside(fileURLToPath(result.url))) {',
    '    const error = new Error("Refused module outside the server folder: " + specifier);',
    '    error.code = "ERR_MODULE_NOT_FOUND";',
    "    throw error;",
    "  }",
    "  return result;",
    "}",
    "",
  ].join("\n");
}

/**
 * The synchronous resolve hook for `module.registerHooks` (Node 22.15+ in
 * 22.x, 23.5+ in 23.x, 24+): the same refusal as `esmConfinementHook`, for
 * any `file:` module outside `bundleDir` (a real path). Unlike a
 * `module.register` hook, it also runs for `require()` and for the static
 * imports of an ES module loaded with `require()`. The refusal carries the
 * code Node gives a missing module: `MODULE_NOT_FOUND` for `require()`,
 * `ERR_MODULE_NOT_FOUND` for an import, since Next treats only those as "not
 * installed". `conditions` is an array for an import and, for `require()`, a
 * set-like object without `.includes` (Node's SafeSet), so it is spread first.
 */
export function syncConfinementHook(bundleDir: string): SyncResolveHook {
  return (specifier, context, nextResolve) => {
    const result = nextResolve(specifier, context);
    if (result.url.startsWith("file:") && !isInsideDir(bundleDir, fileURLToPath(result.url))) {
      const viaRequire = [...(context?.conditions ?? [])].includes("require");
      throw Object.assign(new Error(`Refused module outside the server folder: ${specifier}`), {
        code: viaRequire ? "MODULE_NOT_FOUND" : "ERR_MODULE_NOT_FOUND",
      });
    }
    return result;
  };
}

function realPathOf(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * The entry's refusal when module lookup can't be confined. Without `detail`
 * this Node lacks what the confinement uses, so it names the floor (20.6).
 * With it, a registration threw on a Node that has the API, most likely
 * because a Node option blocks it.
 * - `module.register` (`registerHooks` false): under `--permission` it throws
 *   ERR_ACCESS_DENIED unless `--allow-worker` is also given. The refusal
 *   first suggests a Node with `module.registerHooks` (22.15+ in 22.x, 23.5+
 *   in 23.x, 24+), whose hook needs no `--allow-worker` (run on 22.24.0 and
 *   24.3; for 22.15–22.23 and 23.x it rests on Node's source), and points
 *   to the README "Contract for callers" check such a Node must pass first.
 *   It says `--permission` still needs `--allow-addons` there (Prisma's
 *   engine is a native addon; `addonsAllowed`), so "no grant" isn't read as
 *   a full sandbox. Only then the grant, saying what it costs:
 *   `--allow-worker` lets any code start a worker outside the permission
 *   model (gotchas/tooling/node-process.md).
 * - `module.registerHooks` (`registerHooks` true): `module.register` isn't
 *   called there, so neither a newer Node nor `--allow-worker` helps; only
 *   the option that blocks it does.
 */
function confinementRefusal(detail?: string, registerHooks = false): { error: string } {
  const head = `이 Node.js(${process.version})에서는 모듈 검색 범위를 서버 폴더로 제한할 수 없습니다`;
  const options = `모듈 훅 등록을 막는 Node.js 실행 옵션이 있다면 빼고 다시 시작해 주세요${APP_REINSTALL}.`;
  if (detail === undefined) return { error: `${head}. Node.js 20.6 이상에서 실행해 주세요${APP_REINSTALL}.` };
  if (registerHooks) return { error: `${head}(${detail}). ${options}` };
  return {
    error:
      `${head}(${detail}). Node.js를 --permission으로 실행한다면 module.registerHooks가 있는 Node.js` +
      "(22.x는 22.15 이상, 23.x는 23.5 이상, 또는 24 이상)에서 실행해 주세요. 그 Node.js에서는 --allow-worker 없이 제한할 수 있지만, " +
      "데이터베이스 엔진을 열려면 --allow-addons는 여전히 필요하고, 그 Node.js가 README의 \"Contract for callers\"에 있는 확인을 먼저 통과해야 합니다. " +
      "이 Node.js에서 --allow-worker를 함께 지정해도 되지만, 그러면 워커 스레드가 권한 모델 밖에서 실행될 수 있습니다. " +
      `그 밖에 ${options}`,
  };
}

/**
 * Whether `file`, what `Module._resolveFilename` returned, is a file outside
 * `root` (a real path). A built-in (`fs`, `node:fs`) or Electron's `electron`
 * isn't absolute, so it passes. On Windows the comparison ignores letter case
 * (`path.win32.relative`), another drive is outside, and a `\\?\` path,
 * which Node's CommonJS loader doesn't return, counts as outside.
 */
export function resolvedOutside(root: string, file: string, pathImpl: path.PlatformPath = path): boolean {
  return pathImpl.isAbsolute(file) && !isInsideDir(root, file, pathImpl);
}

/**
 * Confines the lookup of a package name to `node_modules` folders inside
 * `bundleDir`. Next requires optional packages that the bundle doesn't ship
 * (`@opentelemetry/api`, `next/dist/compiled/webpack/webpack`), and a file
 * missing from the bundle would be looked up the same way; Node would then
 * search every ancestor folder's `node_modules` (up to `C:\node_modules` on
 * Windows, which any local user can create) and the global folders
 * (`NODE_PATH`, `~/.node_modules`), and run whatever it found there.
 * - CommonJS: `Module._nodeModulePaths` builds each module's ancestor list and
 *   `Module._resolveLookupPaths` adds the global folders (clearing
 *   `Module.globalPaths` alone doesn't: it is a copy). `Module._resolveFilename`
 *   then refuses any file it resolved outside the bundle
 *   (`resolvedOutside`): a `require("#name")` through a package's `imports`
 *   map is resolved by the ES module resolver, which searches the ancestor
 *   folders with its own code, and a symlink can lead out.
 * - Where `module.registerHooks` exists (22.15+ in 22.x, 23.5+ in 23.x, 24+):
 *   a synchronous resolve hook (`syncConfinementHook`) and nothing else. It
 *   runs for `import`, `require()` and the static imports of an ES module
 *   loaded with `require()`. `module.register` isn't called there: Node has
 *   deprecated it (DEP0205), and it throws under `--permission` without
 *   `--allow-worker`.
 * - Elsewhere: an ES module resolve hook (`esmConfinementHook`) registered
 *   with `module.register` (Node 20.6 and later), for `import`.
 * Not covered:
 * - On a Node that loads ES modules with `require()` by default but has no
 *   `module.registerHooks` (20.19 and later in 20.x, 22.12–22.14, 23.0–23.4),
 *   the static imports of such a module resolve above the bundle. The bundle
 *   has none today (its only ES module, Prisma's `runtime/library.mjs`,
 *   imports only `node:` built-ins); on those versions the caller starts
 *   Node with `--no-experimental-require-module` (README "Contract for
 *   callers").
 * - Worker threads and Node child processes start with a loader of their
 *   own, unconfined. The bundle starts neither at run time today (Next's
 *   workers and its telemetry spawn are dev-only).
 * Must run before Next's server.js is required. Refuses, changing nothing, if
 * this Node lacks a CommonJS internal or has neither hook API, or if the
 * registration throws. `restore()` puts back the CommonJS internals and
 * removes the synchronous hook; a `module.register` hook can't be removed.
 */
export function confineModuleResolution(moduleApi: ModuleInternals, bundleDir: string): { restore(): void } | { error: string } {
  const nodeModulePaths = moduleApi._nodeModulePaths;
  const resolveLookupPaths = moduleApi._resolveLookupPaths;
  const resolveFilename = moduleApi._resolveFilename;
  const register = moduleApi.register;
  const registerHooks = moduleApi.registerHooks;
  if (
    typeof nodeModulePaths !== "function" ||
    typeof resolveLookupPaths !== "function" ||
    typeof resolveFilename !== "function" ||
    (typeof registerHooks !== "function" && typeof register !== "function")
  ) {
    return confinementRefusal();
  }
  const root = realPathOf(bundleDir);
  let syncHooks: { deregister?(): void } | undefined;
  try {
    if (typeof registerHooks === "function") syncHooks = registerHooks.call(moduleApi, { resolve: syncConfinementHook(root) });
    else if (typeof register === "function") register.call(moduleApi, `data:text/javascript,${encodeURIComponent(esmConfinementHook(root))}`);
  } catch (error) {
    return confinementRefusal(messageOf(error), typeof registerHooks === "function");
  }
  const inside = (dir: string) => isInsideDir(root, dir);
  moduleApi._nodeModulePaths = function (this: unknown, from: string) {
    return nodeModulePaths.call(this, from).filter(inside);
  };
  moduleApi._resolveLookupPaths = function (this: unknown, request: string, parent: unknown) {
    const paths = resolveLookupPaths.call(this, request, parent);
    return paths === null ? null : paths.filter(inside);
  };
  moduleApi._resolveFilename = function (this: unknown, request: string, ...rest: [unknown, boolean?, unknown?]) {
    const file = resolveFilename.call(this, request, ...rest);
    if (resolvedOutside(root, file)) {
      throw Object.assign(new Error(`Refused module outside the server folder: ${request}`), { code: "MODULE_NOT_FOUND" });
    }
    return file;
  };
  return {
    restore() {
      moduleApi._nodeModulePaths = nodeModulePaths;
      moduleApi._resolveLookupPaths = resolveLookupPaths;
      moduleApi._resolveFilename = resolveFilename;
      syncHooks?.deregister?.();
    },
  };
}

type ListeningServer = {
  once(event: "listening", listener: () => void): unknown;
  on?: (event: "connection", listener: (socket: Socket) => void) => unknown;
  address(): AddressInfo | string | null;
  listen?: (...args: unknown[]) => unknown;
  emit?: (event: "connection", socket: TLSSocket) => boolean;
  close?: (callback?: (error?: Error) => void) => unknown;
  /** `http.Server`'s: destroys every connection the server tracks, requests in flight included. */
  closeAllConnections?: () => void;
};

/** The HTTPS listener the entry puts in front of Next (`BJCP_TLS_DIR`), as `runServerEntry` settles it. */
export type TlsFront = {
  key: string;
  cert: string;
  /** The certificate's SHA-256 fingerprint (`AA:BB:…`), for the ready line. */
  sha256: string;
  /** Whether this start made the certificate (a phone that trusted the old one warns again). */
  regenerated: boolean;
  /** PORT and HOSTNAME as the caller gave them: where the TLS listener binds. */
  port: number;
  hostname: string;
  /** Next's own port on `LOCAL_HOST` (`BJCP_LOCAL_PORT`); 0 lets the OS pick. */
  localPort: number;
};

/** What `announceWhenListening` uses of `require("node:tls")`. */
export type TlsApi = { createServer(options: TlsOptions, listener: (socket: TLSSocket) => void): TlsServer };

/**
 * How long a client may take to finish the TLS handshake. Node only reports
 * a handshake that runs out (`tlsClientError`, after 120 s by default) and
 * never closes it, so idle or half-sent connections would pile up until no
 * file descriptor was left; the entry closes them.
 */
export const TLS_HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * How long a shutdown waits for requests in flight, on PORT (HTTPS) or on
 * Next's own listener (`local`), before it closes every connection left.
 */
export const TLS_SHUTDOWN_DEADLINE_MS = 10_000;

/** Methods a page on another origin can't use to change anything; the Origin rule skips them. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Whether a request that came over TLS carries an `Origin` other than
 * `https://…` (`http://…`, `null`) and could change something. Next's
 * server-action check compares only the host, so a page an on-path attacker
 * serves at `http://<the same host and port>` (nothing else answers plain
 * HTTP there) would pass it. Requests on Next's loopback listener (`local`)
 * aren't encrypted and are never refused.
 */
export function insecureOriginOverTls(req: { method?: string; headers: { origin?: string | string[] }; socket: unknown }): boolean {
  if ((req.socket as { encrypted?: boolean } | null)?.encrypted !== true) return false;
  if (SAFE_METHODS.has((req.method ?? "GET").toUpperCase())) return false;
  const origin = req.headers.origin;
  return origin !== undefined && !/^https:\/\//i.test(String(origin));
}

type RequestListener = (req: IncomingMessage, res: ServerResponse) => unknown;

/** `listener`, answering 403 with an empty body (`insecureOriginOverTls`) instead of calling it. */
function refusingInsecureOrigins(listener: RequestListener): RequestListener {
  return function (this: unknown, req, res) {
    if (insecureOriginOverTls(req)) {
      res.writeHead(403, { "Content-Length": "0", Connection: "close" });
      res.end();
      return;
    }
    return listener.call(this, req, res);
  };
}

/**
 * A `close` for Next's server that also stops the TLS listener and calls
 * back once both have closed, so Next's shutdown (SIGTERM or SIGINT: it
 * closes its server, then exits) waits for HTTPS requests in flight as it
 * does for its own listener. The handed-over sockets are counted on the TLS
 * listener, not on Next's server, whose own `close` would call back at once.
 * Connections still open `deadlineMs` after `close`, on PORT or on `local` (a
 * keep-alive or stalled one; one still in its handshake ends at
 * `TLS_HANDSHAKE_TIMEOUT_MS`), are destroyed: the TLS listener's sockets,
 * every connection Next's server tracks (`closeAllConnections`; its `close`
 * alone waits for a request in flight with no limit), and every other socket
 * Next's server was given (`nextSockets`): an upgraded one (`Upgrade:
 * websocket`) leaves the HTTP server's list, and Next leaves one with no
 * matching route open. So a shutdown can't hang.
 */
function closingBoth(
  server: ListeningServer,
  closeNext: ListeningServer["close"],
  secure: TlsServer,
  sockets: Set<Socket>,
  nextSockets: Set<Socket>,
  deadlineMs: number,
) {
  return (callback?: (error?: Error) => void) => {
    let pending = 2;
    let failure: Error | undefined;
    const timer = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      for (const socket of nextSockets) socket.destroy();
    }, deadlineMs);
    timer.unref();
    const done = (error?: Error) => {
      if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") failure ??= error;
      if (--pending > 0) return;
      clearTimeout(timer);
      callback?.(failure);
    };
    secure.close(done);
    if (closeNext) closeNext(done);
    else done();
    return server;
  };
}

/** What `announceWhenListening` needs to put the HTTPS listener in front of Next. */
export type FrontOptions = {
  settings: TlsFront;
  tls: TlsApi;
  /** The TLS listener failed, or Next got PORT as its own port (`code` "ELOCALPORT"); Next's server is closed. */
  onError(error: NodeJS.ErrnoException): void;
  /** `TLS_HANDSHAKE_TIMEOUT_MS` and `TLS_SHUTDOWN_DEADLINE_MS` unless given (tests shorten them). */
  handshakeTimeoutMs?: number;
  shutdownDeadlineMs?: number;
};

/**
 * Prints the `READY_PREFIX` line once the next server `http.createServer`
 * makes starts listening (Next's standalone server makes exactly one). The
 * wrapper removes itself after that first server.
 *
 * With `front` (HTTPS, #74), it also:
 * - moves that server's one `listen()` to `LOCAL_HOST:localPort` (Next turns
 *   a PORT of 0 into 3000, so the entry can't leave the port to Next);
 * - refuses, with 403, a request over TLS whose `Origin` isn't https
 *   (`insecureOriginOverTls`), before Next sees it;
 * - once Next listens, opens a TLS listener on `hostname:port` that hands
 *   each decrypted socket to Next's server (`emit("connection")`), so Next
 *   sees `socket.encrypted` and sets `x-forwarded-proto: https` itself. It
 *   opens only then: an `http.Server` reaps idle connections (its header and
 *   request timeouts) only once it listens. Nothing on PORT answers plain
 *   HTTP: a TLS listener drops a request that doesn't start a handshake
 *   without a reply, and a handshake that doesn't finish within
 *   `TLS_HANDSHAKE_TIMEOUT_MS` is closed, silently (every plain-HTTP probe
 *   and every phone that stops at the certificate warning ends there);
 * - makes Next's `close` close the TLS listener too (`closingBoth`).
 * Next's own requests to itself (a server action's redirect, sent to
 * `__NEXT_PRIVATE_ORIGIN`) stay on the loopback listener, which needs no
 * certificate. If the TLS listener fails to listen, or the OS gave Next PORT
 * itself (possible with `localPort` 0 and a specific `hostname`, since
 * `127.0.0.1:PORT` binds beside it), Next's server is closed and
 * `front.onError` decides what the process does.
 */
export function announceWhenListening(http: { createServer: unknown }, write: (line: string) => void, front?: FrontOptions | null): void {
  const original = http.createServer as (...args: unknown[]) => ListeningServer;
  http.createServer = function (this: unknown, ...args: unknown[]) {
    http.createServer = original;
    if (front) {
      // Next passes its request handler last (createServer(requestListener)).
      for (let i = args.length - 1; i >= 0; i--) {
        if (typeof args[i] === "function") {
          args[i] = refusingInsecureOrigins(args[i] as RequestListener);
          break;
        }
      }
    }
    const server = original.apply(this, args);
    // Every socket Next's server is given, for `closingBoth`'s deadline. "connection", never
    // "connect": Node destroys a CONNECT request's socket only while nobody listens for it.
    const nextSockets = new Set<Socket>();
    if (front) {
      server.on?.("connection", (socket) => {
        nextSockets.add(socket);
        socket.once("close", () => nextSockets.delete(socket));
      });
    }
    if (front && typeof server.listen === "function") {
      const listen = server.listen;
      server.listen = function (this: unknown, ...listenArgs: unknown[]) {
        server.listen = listen;
        const callback = listenArgs.find((arg) => typeof arg === "function");
        return listen.call(this, front.settings.localPort, LOCAL_HOST, ...(callback ? [callback] : []));
      };
    }
    server.once("listening", () => {
      const address = server.address();
      const where = typeof address === "object" && address !== null ? { address: address.address, port: address.port } : { address };
      if (!front) {
        write(`${READY_PREFIX} ${JSON.stringify(where)}\n`);
        return;
      }
      const { key, cert, sha256, regenerated, port, hostname } = front.settings;
      const closeNext = server.close?.bind(server);
      if (where.port === port) {
        closeNext?.();
        front.onError(Object.assign(new Error(`Next's own listener got PORT (${port})`), { code: "ELOCALPORT" }));
        return;
      }
      const handshakeTimeout = front.handshakeTimeoutMs ?? TLS_HANDSHAKE_TIMEOUT_MS;
      const secure = front.tls.createServer({ key, cert, minVersion: "TLSv1.2", handshakeTimeout }, (socket) => server.emit?.("connection", socket));
      // Writes nothing: logging these would flood stderr and record clients' addresses.
      secure.on("tlsClientError", (_error: Error, socket: TLSSocket) => socket.destroy());
      const sockets = new Set<Socket>();
      secure.on("connection", (socket: Socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      secure.on("error", (error: NodeJS.ErrnoException) => {
        closeNext?.();
        front.onError(error);
      });
      secure.listen(port, hostname, () => {
        server.close = closingBoth(server, closeNext, secure, sockets, nextSockets, front.shutdownDeadlineMs ?? TLS_SHUTDOWN_DEADLINE_MS);
        const at = secure.address() as AddressInfo;
        const ready = { address: at.address, port: at.port, local: `http://${LOCAL_HOST}:${where.port}`, tls: { sha256, regenerated } };
        write(`${READY_PREFIX} ${JSON.stringify(ready)}\n`);
      });
    });
    return server;
  };
}

/**
 * Whether this process may load native addons, which Prisma's query engine
 * is. `--permission` without `--allow-addons` (that flag exists from Node
 * 20.12 / 21.6) and `--no-addons` make `process.dlopen` throw
 * ERR_DLOPEN_DISABLED before it opens anything (20.14, 22.14, 22.24.0, 24.3);
 * `process.permission.has("addon")` is no test, since it is false even with
 * the grant. So it asks `dlopen` for a file that can't exist (a name under
 * `server.js`, a file, so never a folder): any other error means addons
 * load. Without this the start failed at the first query, after creating the
 * database folder, as a migration failure (exit 21; #75).
 */
export function addonsAllowed(dlopen: (module: { exports: unknown }, filename: string) => void, bundleDir: string): boolean {
  try {
    dlopen({ exports: {} }, path.join(bundleDir, BUNDLE.nextServer, "addon-probe.node"));
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== "ERR_DLOPEN_DISABLED";
  }
  return true;
}

const ADDONS_BLOCKED =
  "이 Node.js는 네이티브 애드온을 불러오지 못하게 실행되어 데이터베이스 엔진을 열 수 없습니다. " +
  "Node.js를 --permission으로 실행한다면 --allow-addons(Node.js 20.12 이상)를 함께 지정하고, --no-addons로 실행한다면 빼고 다시 시작해 주세요" +
  `${APP_REINSTALL}.`;

/**
 * The bundle's query engine for this platform, or the entry's refusal. The
 * refusal comes before the database checks (`databaseFileProblem`, 25's
 * `bundleDataProblem`), so the bundle may still hold the database: its
 * remedy has the server folder moved aside and a new one copied, never
 * deleted or reinstalled over (#98).
 */
export function bundledEngine(
  bundleDir: string,
  platform: string,
  arch: string,
  listDir: (dir: string) => string[] = (dir) => readdirSync(dir),
): string | { error: string } {
  const dir = path.join(bundleDir, BUNDLE.engineDir);
  let files: string[] = [];
  try {
    files = listDir(dir);
  } catch {
    // No engine folder: refused below like a missing file.
  }
  const engine = pickQueryEngine(files, platform, arch);
  if (engine) return path.join(dir, engine);
  return {
    error:
      `서버 폴더에 이 컴퓨터(${platform}-${arch})용 데이터베이스 엔진 파일이 없습니다. ` +
      "서버 폴더를 다른 이름으로 옮겨 두고 이 컴퓨터용으로 빌드한 서버 폴더를 새로 복사해 주세요(앱이라면 앱 폴더 밖으로 옮긴 뒤 다시 설치해 주세요).",
  };
}

/** Addresses every computer can listen on, so not probed. */
const ALWAYS_BINDABLE = ["0.0.0.0", "127.0.0.1", "localhost"];

/** Listens on a free port of `hostname` and closes again: the listen error's code, or null when it listened. */
export function listenError(hostname: string): Promise<string | null> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
    server.listen(0, hostname, () => server.close(() => resolve(null)));
  });
}

/**
 * Not any one interface's address (`::`) or loopback that may be missing from
 * the list (`::1`): left to the probe. Matched by value, so every spelling of
 * these (`::0`, `0:0:0:0:0:0:0:0`, `0:0:0:0:0:0:0:1`) is too. `0.0.0.0` in
 * IPv6 form (`::ffff:0.0.0.0`) isn't here: `parseServerEnv` refuses it.
 */
const PROBED_ONLY = new BlockList();
PROBED_ONLY.addAddress("::", "ipv6");
PROBED_ONLY.addAddress("::1", "ipv6");

/** Whether the IP literal `hostname` is one of `list`'s addresses, in any spelling `BlockList` matches. */
function listed(list: BlockList, hostname: string): boolean {
  const family = isIP(hostname);
  return family !== 0 && list.check(hostname, family === 6 ? "ipv6" : "ipv4");
}

/**
 * Whether `hostname` is one of this computer's interface addresses, in any
 * spelling `BlockList` matches (an IPv4-mapped `::ffff:` form, letter case);
 * null when the list can't be read (`os.networkInterfaces()` throws in some
 * sandboxes). `BlockList` ignores a zone id, so `hostBindable` refuses one
 * before asking.
 */
function isOwnAddress(hostname: string, interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>): boolean | null {
  try {
    const own = new BlockList();
    for (const info of Object.values(interfaces()).flat()) {
      const family = info ? isIP(info.address) : 0;
      if (info && family !== 0) own.addAddress(info.address, family === 6 ? "ipv6" : "ipv4");
    }
    return listed(own, hostname);
  } catch {
    return null;
  }
}

/**
 * Whether this computer has `hostname` to serve on. False, without
 * listening, for an address with a zone (`::1%lo0`, `::%lo0`): Node listens
 * there, but no URL can carry a zone, so Next would fail every request; and
 * for an IPv6 link-local address with or without one (`isIpv6LinkLocal`),
 * which serves no one (`parseServerEnv` refuses both first, each with its
 * own message). Also false,
 * without listening, when no interface has the address (`interfaces`, from
 * `os.networkInterfaces()`): that covers a subnet's broadcast address, where
 * macOS and Linux accept the listen and every connect then fails with
 * EACCES, and multicast spellings `isMulticastOrBroadcast` doesn't match
 * (`::224.0.0.1`). Then false when listening there fails with EADDRNOTAVAIL
 * (an address it doesn't have, e.g. `::1` on a computer without it, or any
 * address when the list can't be read) or EAFNOSUPPORT (IPv6 without IPv6).
 * Any other failure counts as bindable, so the port check reports it.
 * `0.0.0.0`, `127.0.0.1` and `localhost` are bindable unchecked; any spelling
 * of `::` or `::1` (`PROBED_ONLY`) skips the list and is probed. Unlike
 * `probePort`, which counts a missing address as a free port (`npm run host`
 * probes `::1` on every computer), a caller-chosen address must exist.
 * `tryListen` is the probe (`listenError`); tests inject its result and the
 * interface list.
 */
export async function hostBindable(
  hostname: string,
  tryListen: (hostname: string) => Promise<string | null> = listenError,
  interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces,
): Promise<boolean> {
  if (hostname.includes("%") || isIpv6LinkLocal(hostname)) return false;
  if (ALWAYS_BINDABLE.includes(hostname)) return true;
  if (!listed(PROBED_ONLY, hostname) && isOwnAddress(hostname, interfaces) === false) return false;
  const code = await tryListen(hostname);
  return code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT";
}

const PROBED_BY_PORT_IS_FREE = ["0.0.0.0", "127.0.0.1", "::1"];

/**
 * Whether the server can take `port`: nothing holds it on any interface or
 * loopback (`portIsFree`, as `npm run host` checks), nor on `hostname` itself.
 */
export async function portAvailable(
  port: number,
  hostname: string,
  probe: (port: number, host: string) => Promise<boolean> = probePort,
): Promise<boolean> {
  if (!(await portIsFree(port, probe))) return false;
  return PROBED_BY_PORT_IS_FREE.includes(hostname) || probe(port, hostname);
}

export type ServerEntryDeps = {
  /** The process environment; the entry writes what Next and Prisma read into it. */
  env: Record<string, string | undefined>;
  bundleDir: string;
  platform: string;
  arch: string;
  stdout: TextSink;
  stderr: TextSink;
  setUmask(mask: number): void;
  /** `addonsAllowed` in this process: false refuses the start, since Prisma's engine is a native addon. */
  addonsAllowed(): boolean;
  /** `confineModuleResolution` on the real loader; an error refuses the start. */
  confineModules(): { error: string } | null;
  /** `hostBindable`: false refuses HOSTNAME as an address this computer doesn't have. */
  hostBindable(hostname: string): Promise<boolean>;
  portAvailable(port: number, hostname: string): Promise<boolean>;
  /**
   * `ensureCertificate` in `dir` for what serving on `hostname` must cover
   * (`mustCoverAddresses`), plus `BJCP_LAN_ORIGIN`'s address, so the invite
   * QR's address is always named.
   */
  ensureCertificate(dir: string, hostname: string, lanOriginHost: string | null): Promise<CertificatePair | { error: string }>;
  createClient(url: string): MigrateDb & { $disconnect(): Promise<void> };
  bootstrap?: typeof bootstrapDatabase;
  /**
   * Whether the caller asked the entry to stop while it was starting (with an
   * IPC channel: the channel closed, or a SIGTERM or SIGINT came;
   * `stopOnDisconnect`): then it neither migrates nor starts Next, if it
   * hasn't yet, and returns 0. With a channel it answers after one turn of the
   * event loop (`settled`), when Node has read a close that already happened.
   */
  stopRequested(): boolean | Promise<boolean>;
  /** Installs the readiness line (`announceWhenListening`), and with `front` the HTTPS listener. */
  watchReady(front: TlsFront | null): void;
  /** Requires Next's server.js, which listens. */
  startServer(serverJs: string): void;
  now?: () => Date;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `dir` with its symlinks resolved, in the letter case and Unicode form
 * stored on disk (`realpathSync.native`; the JS `realpathSync` keeps both as
 * given, gotchas/tooling/filesystem.md), falling back to `realpathSync`
 * where `.native` throws. A firmlink spelling (`/System/Volumes/Data/…` on
 * macOS) survives both, so `sameFolder` compares identities.
 */
function realPathOnDisk(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return realpathSync(dir);
  }
}

/** The error's code (ENOENT, ELOOP, …), or its message when it has none. */
function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? messageOf(error);
}

/** Whether a path lookup failed only because a part of it doesn't exist (ENOENT) or isn't a folder (ENOTDIR). */
function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * `dir` with its symlinks resolved (`realPathOnDisk`), also when it doesn't
 * exist yet: the real path of its nearest existing ancestor, plus the rest,
 * as text. Walks up only past a part that is missing or not a folder
 * (`isMissing`); any other error (ELOOP: a link loop or too many links,
 * EACCES, …) is thrown, never answered with a parent's path, since the path
 * may lead anywhere past it (PR #92 round 1). Text after a missing part is
 * not where SQLite would put a file, which folds `..` there (gotchas/sqlite.md),
 * so this is only `databaseFileProblem`'s fast path; the post-open check
 * (`openedDatabaseProblem`) asks SQLite.
 */
function realPathOfNearest(dir: string): string {
  const rest: string[] = [];
  let current = dir;
  for (;;) {
    try {
      return path.join(realPathOnDisk(current), ...rest);
    } catch (error) {
      if (!isMissing(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) return dir;
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** Whether `a` and `b` are the same folder (same device and inode); false when either can't be read or the file system reports inode 0. */
function sameFolder(a: string, b: string): boolean {
  try {
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    return x.ino !== BigInt(0) && x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/** `dir` and each folder above it, up to the root. */
function ancestorsOf(dir: string): string[] {
  const list = [dir];
  for (let parent = path.dirname(dir); parent !== list[list.length - 1]; parent = path.dirname(parent)) list.push(parent);
  return list;
}

/**
 * The refusal when `BJCP_TLS_DIR` is inside the bundle or holds it: a key in
 * the bundle could be copied out with the app (or lost at an update), and
 * one under its `public/` would be served to anyone without login (Next
 * serves the files there at start); and the entry sets the folder to 0700 at
 * every start. Compared by folder identity, walking up from each side
 * (`sameFolder`), so no other spelling of the same folder gets through (a
 * different letter case or Unicode form, a firmlink, a Windows short name or
 * trailing dot), and by path text with symlinks resolved as well, for a file
 * system without inode numbers. A path that can't be followed (a link loop,
 * an unreadable folder) is refused too: what lies past it is unknown.
 */
function tlsDirProblem(bundleDir: string, tlsDir: string): string | null {
  let bundles: string[];
  let nearest: string;
  try {
    bundles = [bundleDir, realPathOnDisk(bundleDir)];
    nearest = realPathOfNearest(tlsDir);
  } catch (error) {
    return (
      `BJCP_TLS_DIR(${tlsDir})이 서버 폴더(${bundleDir})와 겹치는지 확인하지 못했습니다(${codeOf(error)}). ` +
      "심볼릭 링크를 거치지 않는, 서버 폴더 밖의 다른 폴더를 지정해 주세요."
    );
  }
  const dirs = [tlsDir, nearest];
  const overlaps =
    bundles.some((bundle) => dirs.some((dir) => isInsideDir(bundle, dir) || isInsideDir(dir, bundle))) ||
    ancestorsOf(nearest).some((folder) => sameFolder(folder, bundleDir)) ||
    (existsSync(tlsDir) && ancestorsOf(bundles[1]).some((folder) => sameFolder(folder, tlsDir)));
  if (!overlaps) return null;
  return (
    `BJCP_TLS_DIR(${tlsDir})이 서버 폴더(${bundleDir})와 겹칩니다. ` +
    "인증서의 개인 키가 앱과 함께 복사되거나 업데이트 때 지워지지 않도록, 서버 폴더 밖의 다른 폴더(예: 데이터베이스 파일 옆의 tls 폴더)를 지정해 주세요."
  );
}

/**
 * How many symlinks `pathsOf` follows: a link still pending after this many
 * (a loop of links, or a longer chain) is refused rather than followed
 * further. SQLite itself follows up to 201 (gotchas/sqlite.md), so this is
 * the fast path's bound, not SQLite's; `openedDatabaseProblem` sees where
 * SQLite really opened the file.
 */
const MAX_LINKS = 40;

/**
 * The paths the start-time check compares for `file`: as given, its real
 * path (`realPathOfNearest`), and, while the deepest part of it that exists
 * is a symlink (the file itself or a folder above it), the path through that
 * link's target and that path's real path, so a link whose target doesn't
 * exist yet counts (once it does, SQLite creates the file there; the entry
 * makes `BJCP_TLS_DIR` before the database's folder). Throws when a link is
 * still pending after `MAX_LINKS`, or when an lstat, readlink or realpath
 * fails other than on a missing part. Not every place SQLite could open: a
 * target's `..` is folded as text here, which SQLite does only after a part
 * that doesn't exist (gotchas/sqlite.md), so `openedDatabaseProblem` backs
 * this up after the open.
 */
function pathsOf(file: string): string[] {
  const paths = [file, realPathOfNearest(file)];
  let current = file;
  for (let step = 0; ; step++) {
    const link = deepestPresent(current);
    if (link === null || !lstatSync(link).isSymbolicLink()) return paths;
    if (step === MAX_LINKS) throw new Error(`링크를 ${MAX_LINKS}번 따라가도 끝나지 않습니다`);
    // A relative target is relative to the folder the link is really in.
    current = path.join(path.resolve(realPathOfNearest(path.dirname(link)), readlinkSync(link)), path.relative(link, current));
    paths.push(current, realPathOfNearest(current));
  }
}

/**
 * The longest leading part of `file` that lstat finds (a link that leads
 * nowhere counts), walking up only past a missing part (`isMissing`; any
 * other error is thrown); null if none.
 */
function deepestPresent(file: string): string | null {
  for (let current = file; ; current = path.dirname(current)) {
    try {
      lstatSync(current);
      return current;
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (path.dirname(current) === current) return null;
    }
  }
}

const IN_BUNDLE_WHY =
  "서버 폴더의 일부 파일은 로그인 없이 누구에게나 보이고, 나머지도 앱을 업데이트하거나 다시 설치할 때 지워지므로, 데이터베이스는 서버 폴더(앱 폴더) 밖에 두어야 합니다.";
const IN_TLS_DIR_WHY = "인증서 폴더는 개인 키가 새어 나갔을 때 지우고 다시 만드는 폴더이므로, 데이터베이스는 그 밖에 두어야 합니다.";
const UNFOLLOWED_REMEDY = "데이터베이스는 서버 폴더(앱 폴더)와 BJCP_TLS_DIR 밖에 두어야 하니, 심볼릭 링크를 거치지 않는 그 밖의 경로를 DATABASE_URL로 지정해 주세요.";
/**
 * What a refusal says instead of `UNFOLLOWED_REMEDY` when `realpathSync.native`
 * gives EISDIR: on Windows, a volume that bypasses the Volume Mount Manager
 * (a RAM disk, some virtual disks) has no final path to ask for, and no
 * other path fixes that (libuv `fs__realpath`, by reading; PR #92 round 2).
 * A database already on such a drive is moved with the same steps as in
 * every other refusal of where it is, to a regular local drive (#98). The
 * desktop app's exit-21 dialog points at three parts of this text:
 * "실제 경로를 확인", "RAM 디스크나 가상 디스크" and the
 * DATABASE_URL step (desktop/src/exit-dialog.ts); a rewording keeps them
 * or changes that dialog in the same PR.
 */
const NO_FINAL_PATH_REMEDY =
  "이 드라이브에서는 실제 경로를 확인할 수 없습니다(RAM 디스크나 가상 디스크 등). " +
  "데이터베이스와 서버 폴더, BJCP_TLS_DIR은 일반 로컬 드라이브(예: %LOCALAPPDATA%)에 두어 주세요. " +
  `데이터베이스가 그런 드라이브에 있다면 ${moveDatabase(null, "일반 로컬 드라이브의 다른 폴더")}`;

/**
 * How a refusal of where the database is asks for it to be moved, never
 * deleted or renamed, with the server stopped: the real file (`realFile`,
 * shown when it differs from the path in `DATABASE_URL`, so a link isn't
 * moved in its place) and the files beside it whose names start with its
 * name (SQLite names its journal, WAL and shared-memory files from the real
 * path), and the backups beside the path as given (`backupFilePath`), to
 * `to`: by default a folder outside the ones the message has just named
 * (#87, #88; PR #92 round 1; `to`, #98).
 */
function moveDatabase(realFile: string | null, to = "그 밖의 다른 폴더"): string {
  return (
    `서버를 끈 채로, 지우지 말고 이름도 바꾸지 말고, 실제 데이터베이스 파일${realFile === null ? "" : `(실제 위치: ${realFile})`}과 ` +
    "그 옆에서 이름이 그 파일 이름으로 시작하는 파일(-journal, -wal, -shm), 그리고 DATABASE_URL 경로 옆의 백업 파일(이름에 .backup-이 들어간 파일)을 " +
    `모두 ${to}로 옮긴 뒤 DATABASE_URL을 옮긴 경로로 지정해 주세요.`
  );
}

/**
 * The start-time refusal (exit 20, before anything is created) when the
 * database file (`DATABASE_URL`) is in the bundle or in `BJCP_TLS_DIR`, or
 * below either, by the paths `pathsOf` follows, compared by folder identity
 * up each path (`sameFolder`) and by path text with symlinks resolved, as
 * `tlsDirProblem` compares (#87); or when its path can't be followed (a link
 * loop, more than `MAX_LINKS` links, an unreadable folder). In the bundle, a
 * file under a folder Next serves (`SERVED_DIRS`) is served to anyone without
 * login, and the rest is lost at an update or a reinstall; in
 * `BJCP_TLS_DIR`, when a remedy of `servedKeyFiles` has the folder deleted
 * after a key was exposed. Backups are
 * written beside the database, so its folder holds them too. A folder that
 * holds the bundle or `BJCP_TLS_DIR` is fine.
 *
 * A fast path, not the boundary: where a folder doesn't exist yet only text
 * is compared, and a link's `..` is folded as text (`pathsOf`), so some
 * paths get through here on every start. `openedDatabaseProblem`, right
 * after SQLite opens the file, refuses those with exit 21.
 */
function databaseFileProblem(bundleDir: string, databaseFile: string, tlsDir: string | null): string | null {
  let inBundle: boolean;
  let inTlsDir: boolean;
  let realFile: string;
  try {
    const paths = pathsOf(databaseFile);
    const within = (folder: string) => {
      const folders = [folder, realPathOfNearest(folder)];
      return (
        paths.some((file) => folders.some((dir) => isInsideDir(dir, file))) ||
        paths.some((file) => ancestorsOf(realPathOfNearest(file)).some((ancestor) => sameFolder(ancestor, folder)))
      );
    };
    inBundle = within(bundleDir);
    inTlsDir = !inBundle && tlsDir !== null && within(tlsDir);
    realFile = paths[1];
  } catch (error) {
    return `DATABASE_URL의 데이터베이스 파일(${databaseFile})이 서버 폴더나 BJCP_TLS_DIR 안에 있는지 확인하지 못했습니다(${codeOf(error)}). ${UNFOLLOWED_REMEDY}`;
  }
  const move = `이미 데이터베이스가 있다면 ${moveDatabase(realFile === databaseFile ? null : realFile)}`;
  if (inBundle) {
    return `DATABASE_URL의 데이터베이스 파일(${databaseFile})이 서버 폴더(${bundleDir}) 안에 있습니다(링크로 이어진 경우 포함). ${IN_BUNDLE_WHY} ${move}`;
  }
  if (inTlsDir) {
    return `DATABASE_URL의 데이터베이스 파일(${databaseFile})이 BJCP_TLS_DIR(${tlsDir}) 안에 있습니다(링크로 이어진 경우 포함). ${IN_TLS_DIR_WHY} ${move}`;
  }
  return null;
}

/**
 * The refusal, right after SQLite opens the database and before anything is
 * pruned, backed up, migrated or seeded (`bootstrapDatabase`'s
 * `checkOpened`, so exit 21), when the file SQLite opened (`openedFile`,
 * from `PRAGMA database_list`: SQLite's own resolution of the path, which
 * follows up to 201 links and applies a `..` after a link that exists,
 * gotchas/sqlite.md), or the folder its backups go to (beside `databaseFile`
 * as given, `backupFilePath`), is in the bundle or in `BJCP_TLS_DIR`, or
 * below either: by real path text and by folder identity (`sameFolder`), as
 * `databaseFileProblem` compares, with both folders made by now
 * (`ensureCertificate` makes `BJCP_TLS_DIR`); or when any of those paths
 * can't be resolved (`realpathSync.native`, no fallback; SQLite's win32 VFS
 * leaves links unresolved, so its path alone isn't enough; on a Windows
 * volume that bypasses the Volume Mount Manager it throws EISDIR, and the
 * message says to use a regular local drive). A refusal leaves
 * at most the empty file SQLite created on a first start; an existing
 * database is left as it was (#87, PR #92 round 1).
 */
export function openedDatabaseProblem(bundleDir: string, databaseFile: string, tlsDir: string | null, openedFile: string): string | null {
  const check = (): string | null => {
    if (openedFile === "") throw new Error("SQLite가 파일 이름을 알려 주지 않았습니다");
    const opened = realpathSync.native(openedFile);
    const folder = realpathSync.native(path.dirname(databaseFile));
    const places: [string, string, string][] = [[bundleDir, `서버 폴더(${bundleDir})`, IN_BUNDLE_WHY]];
    if (tlsDir !== null) places.push([tlsDir, `BJCP_TLS_DIR(${tlsDir})`, IN_TLS_DIR_WHY]);
    for (const [dir, name, why] of places) {
      const dirs = [dir, realpathSync.native(dir)];
      const holds = (file: string) => dirs.some((d) => isInsideDir(d, file)) || ancestorsOf(file).some((ancestor) => sameFolder(ancestor, dir));
      const tail = `${why} ${moveDatabase(opened)} 이번이 첫 시작이었다면 그 파일은 SQLite가 방금 만든 빈 파일입니다.`;
      if (holds(opened)) return `DATABASE_URL(${databaseFile})로 SQLite가 연 데이터베이스 파일이 ${name} 안에 있습니다(실제 위치: ${opened}). ${tail}`;
      if (holds(folder)) return `DATABASE_URL(${databaseFile})의 폴더가 ${name} 안에 있어 백업 파일이 그 안에 만들어집니다(실제 위치: ${folder}). ${tail}`;
    }
    return null;
  };
  try {
    return check();
  } catch (error) {
    return (
      `DATABASE_URL(${databaseFile})로 SQLite가 연 데이터베이스 파일(${openedFile})이 서버 폴더나 BJCP_TLS_DIR 안에 있는지 확인하지 못했습니다(${codeOf(error)}). ` +
      (codeOf(error) === "EISDIR" ? NO_FINAL_PATH_REMEDY : UNFOLLOWED_REMEDY)
    );
  }
}

/** The bundle's folders Next serves to anyone without login, in the order `servedKeyFiles` checks them. */
export const SERVED_DIRS = [BUNDLE.publicDir, BUNDLE.nextStaticDir, BUNDLE.legacyStaticDir] as const;

/** What failed inside `dir` (a subfolder that can't be listed, a file that can't be read), named as `where` says. */
function unreadable(dir: string, where: string, error: unknown, why: string): string {
  const failed = (error as NodeJS.ErrnoException).path;
  const inside = typeof failed === "string" ? path.relative(dir, failed) : "";
  const outside = inside === "" || inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
  return `${outside ? `${where}를` : `${where}의 ${inside}을(를)`} 확인하지 못했습니다(${codeOf(error)}). ${why}`;
}

/** Why a folder or file the data check can't read refuses, and what to do: never a deletion (exit 25). */
const DATA_UNKNOWN = "데이터베이스 파일이 들어 있는지 알 수 없어 서버를 시작하지 않습니다. 지우지 말고, 읽을 수 있게 한 뒤 다시 시작해 주세요.";

/**
 * The refusal (exit 25), just before Next starts and before `servedKeyFiles`,
 * when the bundle holds a file named as a database, journal, WAL or backup
 * anywhere (`dataFilesIn`, the build's own rule), or a folder of
 * `SERVED_DIRS` holds a file that starts with a SQLite database, journal or
 * WAL header (`dataHeaderFilesIn`, whatever its name: a hard link or a
 * renamed copy); or when a folder or file it reads can't be read, so a data
 * file can't be ruled out. A regular file in a served folder's place is
 * read the same way: one with a data header, or one it can't read, refuses
 * here, and any other is left to `servedKeyFiles` (24, "isn't a folder"),
 * whose remedies may delete (PR #92's final round, security n1; #98). A
 * served folder that is a link is never read through; `servedKeyFiles`
 * refuses it. Nor is one whose path can't be looked up: with `.next` itself
 * a file, `.next/static` gives ENOTDIR on POSIX, which `servedKeyFiles`
 * refuses with 24 and a message that deletes nothing, and ENOENT on Windows
 * (gotchas/tooling/windows-and-binaries.md), which passes as a missing
 * folder; `.next` isn't served, so its header isn't read. Its own code,
 * since its remedy moves the file, with the files named after it, out of the
 * bundle and `BJCP_TLS_DIR`, and never deletes it, where 24's remedies
 * delete a key or a link (#88; PR #92 rounds 1 and 2). Headers are read only
 * in the served folders (about 3 ms there; 420–530 ms for the whole bundle),
 * so a file with a data header elsewhere under another name isn't seen.
 */
function bundleDataProblem(bundleDir: string): string | null {
  const data = new Set<string>();
  try {
    for (const file of dataFilesIn(bundleDir)) data.add(file);
  } catch (error) {
    return unreadable(bundleDir, `서버 폴더(${bundleDir})`, error, DATA_UNKNOWN);
  }
  for (const served of SERVED_DIRS) {
    const dir = path.join(bundleDir, served);
    // A folder that can't be lstat'd, or is a link, is refused by servedKeyFiles, with a remedy that deletes no data.
    let folder;
    try {
      folder = lstatSync(dir);
    } catch {
      continue;
    }
    if (folder.isFile()) {
      try {
        if (startsWithDataHeader(dir)) data.add(served);
      } catch (error) {
        return `서버 폴더의 ${served} 폴더 자리에 있는 파일(${dir})을 확인하지 못했습니다(${codeOf(error)}). ${DATA_UNKNOWN}`;
      }
      continue;
    }
    if (!folder.isDirectory()) continue;
    try {
      for (const file of dataHeaderFilesIn(dir)) data.add(path.join(served, file));
    } catch (error) {
      return unreadable(dir, `서버 폴더의 ${served} 폴더(${dir})`, error, DATA_UNKNOWN);
    }
  }
  if (data.size === 0) return null;
  return (
    `서버 폴더(${bundleDir})에 데이터베이스나 그 저널, 백업으로 보이는 파일이 있습니다: ${[...data].sort().join(", ")}. ` +
    "회원 정보가 들어 있을 수 있고, 서버 폴더의 일부 파일은 로그인 없이 누구에게나 보이며 나머지도 앱을 업데이트하거나 다시 설치할 때 지워지므로 서버를 시작하지 않습니다. " +
    "지우지 말고, 서버를 끈 채로 그 파일과 그 옆에서 이름이 그 파일 이름으로 시작하는 파일(-journal, -wal, -shm)을 모두 서버 폴더와 BJCP_TLS_DIR 밖의 다른 폴더로 옮긴 뒤 다시 시작해 주세요."
  );
}

/**
 * The refusal (exit 24), once `bundleDataProblem` has passed, when a folder
 * of `SERVED_DIRS` holds a key or PEM file (`keyFilesIn`) or a symlink
 * (`symlinksIn`), is a symlink itself, or isn't a folder that can be read
 * (naming what failed; a file in its place reaches here only once
 * `bundleDataProblem` has read it and found no data header); null when none
 * does. A folder that doesn't exist
 * holds nothing. Next follows links there, and the build never puts one in
 * the bundle (`checkBundle`), so a link was added later and may lead
 * anywhere, the database's folder or `BJCP_TLS_DIR` included; links are
 * refused whatever they lead to, never followed. Runs once, just before Next
 * starts, with or without HTTPS (`tls`, which adds the key's remedy):
 * without it a link could still serve the database (#87). It is no boundary
 * against whoever can write the bundle.
 *
 * Each remedy deletes only what holds no member data the entry can see: a
 * key file, which the data check has just found holds no data header; a
 * link alone, never what it leads to (a trailing `/` on macOS's `rm -rf`
 * deletes the target and keeps the link); and `BJCP_TLS_DIR`, which doesn't
 * hold the database SQLite opened (`databaseFileProblem`,
 * `openedDatabaseProblem`). A served folder that is itself a link has the
 * server folder moved aside, never deleted, and copied again, or for the
 * app moved out of the app folder before the reinstall (#87, #88; PR #92
 * rounds 1 and 2; the app's step, #98).
 */
function servedKeyFiles(bundleDir: string, tls: boolean): string | null {
  const unserved = "이 폴더의 파일은 로그인 없이 누구에게나 보이므로 서버를 시작하지 않습니다.";
  const remedy = tls ? "개인 키가 복사됐을 수 있으니 BJCP_TLS_DIR 폴더도 지운 뒤(다음 시작에서 새 인증서를 만듭니다) 다시 시작해 주세요." : "다시 시작해 주세요.";
  const linkOnly = "링크만 지우고(경로 끝에 /를 붙이면 링크가 가리키는 폴더가 지워집니다)";

  for (const served of SERVED_DIRS) {
    const dir = path.join(bundleDir, served);
    const where = `서버 폴더의 ${served} 폴더(${dir})`;
    let folder;
    try {
      folder = lstatSync(dir);
    } catch (error) {
      if (codeOf(error) === "ENOENT") continue;
      return unreadable(dir, where, error, unserved);
    }
    if (folder.isSymbolicLink()) {
      // The build makes no static/, so deleting that link is the whole fix. Deleting another would
      // leave the app without the folder (no JS or CSS for .next/static), and copying the server
      // folder over the old one keeps the link (BSD cp: "Not a directory"; PR #86 round 2).
      if (served === BUNDLE.legacyStaticDir) return `${where}가 심볼릭 링크입니다. ${unserved} 빌드는 이 폴더를 만들지 않으니 ${linkOnly}, ${remedy}`;
      return `${where}가 심볼릭 링크입니다. ${unserved} 그 자리에는 빌드가 만든 폴더가 있어야 하니 서버 폴더를 다른 이름으로 옮겨 두고 새로 복사하고(앱이라면 앱 폴더 밖으로 옮긴 뒤 다시 설치하고), ${remedy}`;
    }
    let keys: string[];
    let links: string[];
    try {
      keys = keyFilesIn(dir);
      links = symlinksIn(dir);
    } catch (error) {
      // Only the folder itself may be missing: anything inside it that can't be read refuses.
      return unreadable(dir, where, error, unserved);
    }
    if (keys.length > 0) return `${where}에 인증서나 개인 키 파일이 있습니다: ${keys.join(", ")}. ${unserved} 그 파일을 지우고, ${remedy}`;
    if (links.length > 0) {
      return (
        `${where}에 심볼릭 링크가 있습니다: ${links.join(", ")}. 빌드는 이 폴더에 링크를 두지 않으니 나중에 생긴 것이고, ` +
        `어디로든(데이터베이스 폴더나 BJCP_TLS_DIR 폴더로도) 이어질 수 있습니다. ${unserved} ${linkOnly}, ${remedy}`
      );
    }
  }
  return null;
}

/**
 * The entry, in order: owner-only file permissions; read and check the
 * environment (a variable that turns off the graceful stop,
 * NEXT_MANUAL_SIG_HANDLE, NEXT_CPU_PROF or __NEXT_PRIVATE_CPU_PROFILE, when
 * not empty, included), the bundle, this Node, the bind address,
 * `BJCP_TLS_DIR` overlapping the bundle, or whose path can't be followed to
 * tell (`tlsDirProblem`), and a database file in the bundle or in
 * `BJCP_TLS_DIR` as the check before the open follows its path, or one
 * whose path that check can't follow (`databaseFileProblem`) (refuse →
 * `config`, nothing written); hand `DATABASE_URL` (as validated), `PORT`,
 * `HOSTNAME` and the bundle's engine to Next and Prisma through `env`; check
 * the port (`portInUse`); with `BJCP_TLS_DIR`, settle the certificate
 * (`tls`); bootstrap the database (`database` / `databaseBusy`; right after
 * the open, the database file SQLite opened, or the folder its backups go
 * to, in the bundle or in `BJCP_TLS_DIR`, or either unresolvable, refuses as
 * `database`: `openedDatabaseProblem`; the client is always disconnected);
 * with or without HTTPS, check that the bundle holds no file named as data,
 * no folder Next serves without login holds one with a data header or is
 * one, and the check could read them all (`dataInBundle`,
 * `bundleDataProblem`), then that no folder Next serves holds a key or a
 * link, is a link, or isn't a folder (a file there without a data header;
 * `tls`, `servedKeyFiles`); then start Next. A refusal's remedy is given
 * before every later check has run, so each one before `bundleDataProblem`
 * (the engine's, addons', confinement's and the database's included) can't
 * rule out data in the bundle and never deletes the server folder or has
 * the app reinstalled over it (#98). With HTTPS, Next gets `LOCAL_HOST` and
 * the local port instead of `HOSTNAME` and `PORT`, which the TLS listener
 * takes (`announceWhenListening`). A stop asked for while starting
 * (`stopRequested`, awaited, so that a close Node hasn't read yet counts)
 * is honoured before the database step, inside it just before the start's
 * VACUUM (#93, skipped then; the next start runs it), and again after it,
 * before the served-folders checks (so a stop read only then may still end
 * in `dataInBundle` or `tls`), so a migration or a VACUUM under way is
 * finished, never cut off (a VACUUM's time grows with the file); the
 * fingerprint line and the bootstrap summary are written only after the
 * check before them, so a stop writes nothing more. Returns the exit code
 * (0 once Next is started: the process then lives as long as Next's
 * server; 0 too when stopped before that).
 */
export async function runServerEntry(deps: ServerEntryDeps): Promise<number> {
  const refuse = (code: number, message: string) => {
    deps.stderr.write(`${message}\n${NOT_STARTED}\n`);
    return code;
  };
  // The database and its backups hold password hashes and invite codes. No-op on Windows.
  deps.setUmask(0o077);

  const env = parseServerEnv(deps.env);
  if ("error" in env) return refuse(EXIT_CODES.config, env.error);
  // Next's server.js would load these on top of our environment.
  const envFiles = envFilesProblem(envFilesIn(deps.bundleDir));
  if (envFiles) return refuse(EXIT_CODES.config, envFiles);
  // Always the bundle's own engine: Prisma's own search reaches the build machine's path and /tmp.
  const engine = bundledEngine(deps.bundleDir, deps.platform, deps.arch);
  if (typeof engine !== "string") return refuse(EXIT_CODES.config, engine.error);
  // The engine is a native addon: without this check the first query failed, after the folder was made.
  if (!deps.addonsAllowed()) return refuse(EXIT_CODES.config, ADDONS_BLOCKED);
  const confined = deps.confineModules();
  if (confined) return refuse(EXIT_CODES.config, confined.error);
  // Next would fail to listen only after the migrations, in English, with exit 1.
  if (!(await deps.hostBindable(env.hostname))) {
    return refuse(
      EXIT_CODES.config,
      `HOSTNAME ${env.hostname}은(는) 이 컴퓨터의 주소가 아닙니다. ` +
        "127.0.0.1(이 컴퓨터만)이나 0.0.0.0(같은 네트워크 전체), 또는 이 컴퓨터의 지금 LAN 주소를 지정해 주세요.",
    );
  }
  // A specific HOSTNAME is the origin's own address (parseServerEnv); a wildcard serves every address
  // this computer has, so the invite QR must name one of them.
  const lanOriginHost = env.tls?.lanOriginHost ?? null;
  if (lanOriginHost !== null && ipBytes(env.hostname)?.every((b) => b === 0) && !(await deps.hostBindable(lanOriginHost))) {
    return refuse(
      EXIT_CODES.config,
      `BJCP_LAN_ORIGIN의 주소 ${lanOriginHost}은(는) 이 컴퓨터의 주소가 아니라 초대 QR 코드로 접속할 수 없습니다. ` +
        `이 컴퓨터의 지금 LAN 주소로 https://<그 주소>:${env.port} 형식으로 지정해 주세요.`,
    );
  }
  const tlsDir = env.tls && tlsDirProblem(deps.bundleDir, env.tls.dir);
  if (tlsDir) return refuse(EXIT_CODES.config, tlsDir);
  const database = databaseFileProblem(deps.bundleDir, env.databaseFile, env.tls?.dir ?? null);
  if (database) return refuse(EXIT_CODES.config, database);

  // DATABASE_URL as validated, so the app opens the file the bootstrap migrated.
  // HOSTNAME always set, so server.js never falls back to its 0.0.0.0 default. With HTTPS, Next
  // listens on loopback only (its own requests to itself go there too) and the TLS listener takes
  // HOSTNAME:PORT; Next replaces PORT with the port it got once it listens.
  // NODE_ENV: esbuild inlines "production" here, and Next's server.js sets it for itself.
  deps.env.DATABASE_URL = env.databaseUrl;
  deps.env.PORT = String(env.tls ? env.tls.localPort : env.port);
  deps.env.HOSTNAME = env.tls ? LOCAL_HOST : env.hostname;
  deps.env.PRISMA_QUERY_ENGINE_LIBRARY = engine;

  if (!(await deps.portAvailable(env.port, env.hostname))) {
    return refuse(
      EXIT_CODES.portInUse,
      `포트 ${env.port}을(를) 다른 프로그램이 쓰고 있습니다. 그 프로그램을 닫거나 PORT로 다른 포트를 지정해 주세요.`,
    );
  }
  if (env.tls && env.tls.localPort !== 0 && !(await deps.portAvailable(env.tls.localPort, LOCAL_HOST))) {
    return refuse(
      EXIT_CODES.portInUse,
      `포트 ${env.tls.localPort}(BJCP_LOCAL_PORT)을(를) 다른 프로그램이 쓰고 있습니다. ` +
        "그 프로그램을 닫거나 BJCP_LOCAL_PORT로 다른 포트를 지정해 주세요(0이면 빈 포트를 고릅니다).",
    );
  }

  let front: TlsFront | null = null;
  if (env.tls) {
    const pair = await deps.ensureCertificate(env.tls.dir, env.hostname, env.tls.lanOriginHost);
    if ("error" in pair) return refuse(EXIT_CODES.tls, pair.error);
    const { key, cert, sha256 } = pair;
    front = { key, cert, sha256, regenerated: pair.regenerated !== null, port: env.port, hostname: env.hostname, localPort: env.tls.localPort };
  }

  // Stopped while starting: nothing to drain yet, and nothing more is written, since the caller
  // may be gone and its end of stdout with it (`stopOnDisconnect`).
  if (await deps.stopRequested()) return 0;
  if (front) {
    deps.stdout.write(`HTTPS 인증서 SHA-256 지문: ${front.sha256}${front.regenerated ? " (이번 시작에서 새로 만들었습니다)" : ""}\n`);
  }
  const db = deps.createClient(env.bootstrapUrl);
  let result: BootstrapResult;
  try {
    result = await (deps.bootstrap ?? bootstrapDatabase)(db, {
      databaseFile: env.databaseFile,
      migrationsDir: path.join(deps.bundleDir, BUNDLE.migrations),
      now: deps.now,
      // Where SQLite really opened the file: the check above can't follow every path SQLite does.
      checkOpened: (openedFile) => openedDatabaseProblem(deps.bundleDir, env.databaseFile, env.tls?.dir ?? null, openedFile),
      // A stop asked for by the time the start's VACUUM (#93) is due skips it: its time grows with the file.
      stopRequested: () => deps.stopRequested(),
    });
  } catch (error) {
    if (error instanceof MigrationRefusal) {
      return refuse(error.kind === "busy" ? EXIT_CODES.databaseBusy : EXIT_CODES.database, error.message);
    }
    if (isBusyError(error)) return refuse(EXIT_CODES.databaseBusy, BUSY_MESSAGE);
    return refuse(EXIT_CODES.database, `데이터베이스를 준비하지 못했습니다: ${messageOf(error)}`);
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
  // A stop asked for during the migration: it finished (never cut off), and Next doesn't start.
  // Nothing awaits between this check's result and startServer, so no later stop can be missed.
  if (await deps.stopRequested()) return 0;
  deps.stdout.write(`${bootstrapSummary(result)}\n`);

  // Next serves public/, .next/static/ and static/ to anyone, without login: a key that got there by
  // any spelling or race (a folder above BJCP_TLS_DIR swapped for a link, a network mount of the
  // bundle), or a link added there that leads to it or to the database, must never be served, over
  // HTTPS or plain HTTP (#87). Data files first, with their own code and a remedy that never deletes
  // (PR #92 round 2): the key and link remedies (24) delete what they name.
  const data = bundleDataProblem(deps.bundleDir);
  if (data) return refuse(EXIT_CODES.dataInBundle, data);
  const served = servedKeyFiles(deps.bundleDir, front !== null);
  if (served) return refuse(EXIT_CODES.tls, served);
  deps.watchReady(front);
  try {
    deps.startServer(path.join(deps.bundleDir, BUNDLE.nextServer));
  } catch (error) {
    deps.stderr.write(`서버를 시작하지 못했습니다: ${messageOf(error)}\n`);
    return EXIT_CODES.crash;
  }
  return 0;
}

/**
 * What the certificate must name when serving on `hostname`
 * (`mustCoverAddresses` over the LAN addresses `npm run host` would print),
 * plus `BJCP_LAN_ORIGIN`'s address, which may be one `selectLanAddresses`
 * leaves out (a VM bridge under a wildcard `HOSTNAME`).
 */
export function addressesToCover(
  hostname: string,
  lanOriginHost: string | null,
  interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces,
): string[] {
  return [...mustCoverAddresses(hostname, () => selectLanAddresses(interfaces())), ...(lanOriginHost ? [lanOriginHost] : [])];
}

/**
 * The process `runEntryProcess` runs in (`process`, or a fake in tests),
 * with what `stopOnDisconnect` reads of its IPC channel.
 */
export type EntryProcess = StopProcess & {
  env: Record<string, string | undefined>;
  platform: string;
  arch: string;
  stdout: OutputStream;
  stderr: OutputStream;
  umask(mask: number): unknown;
  on(event: "exit", listener: () => void): unknown;
  exitCode?: number | string | null;
  /** `process.dlopen`, for `addonsAllowed`. */
  dlopen(module: { exports: unknown }, filename: string): void;
  /**
   * `process.exit`, for when the HTTPS listener fails after Next listens, or
   * Next got PORT itself (`ELOCALPORT`), for a stop that nothing listens for
   * (`stopOnDisconnect`), and, with an IPC channel, to end from the
   * "beforeExit" event once the entry stopped watching (`unwatch()`).
   */
  exit(code: number): void;
};

/** `process.stdout` or `process.stderr`, as the entry uses them. */
type OutputStream = RedactableStream & TextSink & { on(event: "error", listener: (error: Error) => void): unknown };

/**
 * How long the process may take to end by itself after the HTTPS listener
 * failed, or Next got PORT itself (`ELOCALPORT`), before it is ended.
 */
export const FRONT_FAILURE_EXIT_MS = 1000;

/** What the compiled entry provides besides the process. */
export type EntryIo = {
  /** The bundle folder (the compiled entry's `__dirname`). */
  bundleDir: string;
  /** `require("node:module")`. */
  moduleApi: ModuleInternals;
  /** `require("node:http")`, whose `createServer` Next's server calls. */
  http: { createServer: unknown };
  /** `require("node:tls")`, for the HTTPS listener (`BJCP_TLS_DIR`). */
  tls: TlsApi;
  /** Shorter handshake and shutdown limits than `TLS_HANDSHAKE_TIMEOUT_MS` and `TLS_SHUTDOWN_DEADLINE_MS` (tests). */
  frontTimeouts?: Pick<FrontOptions, "handshakeTimeoutMs" | "shutdownDeadlineMs">;
  createClient: ServerEntryDeps["createClient"];
  /** Requires Next's server.js. */
  requireServer(serverJs: string): void;
};

/**
 * The compiled entry's whole body: installs invite-code redaction on the
 * process's output, runs `runServerEntry` with the process's own steps (umask,
 * the addon check, the module confinement, the bind-address and port checks,
 * the certificate, the readiness line and HTTPS listener) and sets
 * `exitCode` to its result. `exitCode`, not `exit()`: the process ends once
 * its output is written (a pipe to the parent is asynchronous on macOS, so
 * `exit()` could cut a refusal off). The one exception is the HTTPS listener
 * failing after Next listens (a port taken between the check and the
 * listen), or the OS giving Next's own listener PORT itself (`ELOCALPORT`):
 * Next's server is closed and `exitCode` set to `crash`, and if the process
 * hasn't ended by itself after `FRONT_FAILURE_EXIT_MS` it is ended, since
 * nothing would answer on PORT.
 *
 * With an IPC channel (forked), the channel closing is a stop request, and so
 * is a SIGTERM or SIGINT before the ready line (`stopOnDisconnect`, #80):
 * before the database step or before Next starts, the entry stops there with
 * 0; once the server is ready, it runs Next's SIGTERM cleanup, which drains
 * (both listeners with BJCP_TLS_DIR) and exits 0. A failed write to stdout or
 * stderr (the caller gone, its end of the pipe with it) is then ignored, so
 * it can't end the process before Next's handlers exist. Whenever the entry
 * ends without Next running, it stops watching the channel, which would
 * otherwise keep the process alive, but keeps its signal handler, which then
 * asks for nothing, and ends through `process.exit` from the "beforeExit"
 * event: otherwise a signal in the last milliseconds (Node's teardown after a
 * natural end restores the default) would end the process by the signal
 * instead of its exit code. A fatal error after that still prints its stack
 * and exits 1, as Node does.
 */
export async function runEntryProcess(proc: EntryProcess, io: EntryIo): Promise<void> {
  // Invite codes are bearer secrets (src/lib/rooms/invite.ts). Next's production
  // server logs no request paths, but errors and our own lines may carry one.
  installOutputRedaction(proc.stdout, proc.stderr, proc);
  // Before the first await: Node emits "disconnect" from the event loop, so none is missed.
  const stop = stopOnDisconnect(proc);
  if (stop) {
    // An EPIPE once the caller is gone would otherwise be an unhandled 'error' event: exit 1
    // before Next's handlers exist, and after, an uncaught exception Next logs to the same pipe.
    const ignore = () => undefined;
    proc.stdout.on("error", ignore);
    proc.stderr.on("error", ignore);
  }
  let started = false;
  try {
    const code = await runServerEntry({
      env: proc.env,
      bundleDir: io.bundleDir,
      platform: proc.platform,
      arch: proc.arch,
      stdout: proc.stdout,
      stderr: proc.stderr,
      setUmask: (mask) => {
        proc.umask(mask);
      },
      addonsAllowed: () => addonsAllowed(proc.dlopen.bind(proc), io.bundleDir),
      confineModules: () => {
        const confined = confineModuleResolution(io.moduleApi, io.bundleDir);
        return "error" in confined ? confined : null;
      },
      hostBindable: (hostname) => hostBindable(hostname),
      portAvailable: (port, hostname) => portAvailable(port, hostname),
      ensureCertificate: (dir, hostname, lanOriginHost) => ensureCertificate(dir, addressesToCover(hostname, lanOriginHost)),
      createClient: io.createClient,
      stopRequested: () => (stop ? stop.settled() : false),
      watchReady: (front) =>
        announceWhenListening(
          io.http,
          // The ready line, the only line it writes: a stop asked for before it runs now.
          (line) => {
            proc.stdout.write(line);
            stop?.ready();
          },
          front && {
            settings: front,
            tls: io.tls,
            ...io.frontTimeouts,
            onError: (error) => {
              stop?.unwatch();
              proc.stderr.write(
                error.code === "ELOCALPORT"
                  ? `운영체제가 Next의 내부 연결(127.0.0.1)에 PORT와 같은 포트 ${front.port}을(를) 주어 HTTPS로 그 포트를 열 수 없습니다. ` +
                      "다시 시작하면 다른 포트를 고릅니다.\n"
                  : `HTTPS로 포트 ${front.port}을(를) 열지 못했습니다(${error.code ?? error.message}). ` +
                      "다른 프로그램이 그 포트를 쓰고 있다면 닫거나 PORT로 다른 포트를 지정해 주세요.\n",
              );
              proc.exitCode = EXIT_CODES.crash;
              setTimeout(() => proc.exit(EXIT_CODES.crash), FRONT_FAILURE_EXIT_MS).unref();
            },
          },
        ),
      // Next's standalone server reads PORT and HOSTNAME, chdirs to the bundle and listens.
      startServer: (serverJs) => {
        io.requireServer(serverJs);
        started = true;
      },
    });
    if (code !== 0) proc.exitCode = code;
  } catch (error) {
    proc.stderr.write(`서버를 시작하지 못했습니다: ${messageOf(error)}\n`);
    proc.exitCode = EXIT_CODES.crash;
  }
  // Refused, crashed or stopped before Next: release the channel, which would keep the process
  // alive, and end with this code once the loop drains, a signal meanwhile changing nothing.
  if (!started) stop?.unwatch();
}
