// What the standalone server entry (scripts/server-entry.ts, #60) reads from
// its environment, where things live inside the bundle that
// `npm run build:standalone` writes, and the bundle-file checks the build and
// the entry share. Kept apart from the process so it can be tested without
// starting a server.
import { closeSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { BlockList, isIP, SocketAddress } from "node:net";
import path from "node:path";
import { splitSqliteUrl } from "@/lib/database-url";
import { DEFAULT_PORT, isBindAddress, isIpv6LinkLocal, isMappedIpv4Wildcard, isMulticastOrBroadcast, parsePort } from "@/lib/host/address";
import { lanOrigin } from "@/lib/request-origin";

export { DEFAULT_PORT };

/** The bundle's layout, relative to its root (`dist/server/`). */
export const BUNDLE = {
  /** The compiled entry: run this, not Next's server.js. */
  entry: "server-entry.js",
  /** Next's standalone server, which the entry starts once the database is ready. */
  nextServer: "server.js",
  migrations: path.join("prisma", "migrations"),
  /** Where Next's output tracing puts the Prisma query engine (the generated client's folder). */
  engineDir: path.join("src", "generated", "prisma"),
  /**
   * Served to anyone at `/`, without login. Next (15.5, `setupFsCheck`)
   * lists this folder, `nextStaticDir` and `legacyStaticDir` once, when its
   * request handlers start (after it listens), following symlinks; a missing
   * one serves nothing.
   */
  publicDir: "public",
  /** The build's assets, served to anyone at `/_next/static/` (see `publicDir`). */
  nextStaticDir: path.join(".next", "static"),
  /** A legacy `static/` folder, served to anyone at `/static/` when it exists (see `publicDir`). */
  legacyStaticDir: "static",
} as const;

export const REQUIRE_MODULE_FLAG = "--no-experimental-require-module";

/**
 * The Node flag the entry needs on a Node (README "Contract for callers"):
 * `REQUIRE_MODULE_FLAG` where `require()` loads ES modules by default
 * (`process.features.require_module`) and `module.registerHooks` is missing
 * (20.19+ in 20.x, 22.12–22.14, 23.0–23.4), else null.
 * `process.features.require_module` was added in 20.19.0, 22.10.0 and 23.0.0
 * (Node docs), so it is unset before 20.19 in 20.x and before 22.10 in 22.x,
 * which includes every Node before 20.17, where the flag doesn't exist and
 * Node exits 9 on it. It is false on 22.10–22.11 (off by default) and on a
 * Node started with the flag.
 */
export function requireModuleFlag(features: { require_module?: boolean }, moduleApi: { registerHooks?: unknown }): string | null {
  return features.require_module === true && typeof moduleApi.registerHooks !== "function" ? REQUIRE_MODULE_FLAG : null;
}

/**
 * Loopback unless the caller asks for more: LAN sharing is opt-in (#58).
 * Next's own server.js would fall back to 0.0.0.0 (every interface).
 */
export const DEFAULT_HOSTNAME = "127.0.0.1";

/**
 * The `.env*` files directly in `dir`, as named on disk. Next's standalone
 * build copies the project's `.env` and `.env.production` into its output,
 * and its server loads `.env*` from its folder at start (`loadEnvConfig`),
 * adding any variable the caller didn't set. On a case-insensitive volume
 * (the default on macOS and Windows) that load also opens `.ENV` or
 * `.Env.production`, so the match ignores case. The bundle's config must come
 * only from the environment its caller passes, so the build deletes these
 * files and the entry refuses to start beside one.
 */
export function envFilesIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && entry.name.toLowerCase().startsWith(".env"))
    .map((entry) => entry.name)
    .sort();
}

/**
 * The entry's refusal when `envFilesIn` finds any. It says to move the file
 * out of the folder, never to delete it: the match is by name alone, so a
 * database copy named `.env.db` matches too, and this refusal comes before
 * the data check (PR #92 round 2).
 */
export function envFilesProblem(files: readonly string[]): string | null {
  if (files.length === 0) return null;
  return (
    `서버 폴더에 환경 설정 파일(${files.join(", ")})이 있습니다. ` +
    "이 서버는 실행할 때 넘겨받은 환경 변수만 쓰니 지우지 말고 그 파일을 서버 폴더 밖의 다른 폴더로 옮긴 뒤 다시 실행해 주세요."
  );
}

/**
 * The build's half of the `.env*` rule: deletes every `envFilesIn(dir)` file
 * and throws if any is still there. Returns the names it deleted.
 */
export function stripEnvFiles(dir: string, remove: (file: string) => void = (file) => rmSync(file, { force: true })): string[] {
  const found = envFilesIn(dir);
  for (const name of found) remove(path.join(dir, name));
  const leftover = envFilesIn(dir);
  if (leftover.length > 0) throw new Error(`Could not remove ${leftover.join(", ")} from ${dir}.`);
  return found;
}

/**
 * A SQLite database, its journal, WAL or shared-memory file, or one of the
 * runtime migrator's backups (`<name>.backup-<stamp><ext>`, `.partial`).
 * None may ship in the bundle: it would hand members' data to every
 * downloader (PR #66 compliance review).
 */
export function isDataFileName(name: string): boolean {
  return /\.(db|sqlite3?)(-journal|-wal|-shm)?$/i.test(name) || /\.backup-/i.test(name);
}

/** Every `isDataFileName` file under `dir`, relative to it; symlinks are not followed. */
export function dataFilesIn(dir: string): string[] {
  const found: string[] = [];
  const walk = (relative: string) => {
    for (const entry of readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (isDataFileName(entry.name)) found.push(child);
    }
  };
  walk("");
  return found.sort();
}

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");
const JOURNAL_HEADER = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
const WAL_HEADERS = [Buffer.from([0x37, 0x7f, 0x06, 0x82]), Buffer.from([0x37, 0x7f, 0x06, 0x83])];

/**
 * Whether `bytes`, a file's first bytes, start a SQLite database ("SQLite
 * format 3\0"), a rollback journal (which holds the database's original
 * pages) or a write-ahead log (sqlite.org/fileformat2.html): member data
 * whatever the file is named.
 */
export function isDataHeader(bytes: Uint8Array): boolean {
  const starts = (header: Buffer) => bytes.length >= header.length && header.equals(bytes.subarray(0, header.length));
  return starts(SQLITE_HEADER) || starts(JOURNAL_HEADER) || WAL_HEADERS.some(starts);
}

/**
 * Whether the file at `file`, which the caller has found to be a regular
 * file (never a FIFO, which would block), starts a SQLite database, journal
 * or WAL (`isDataHeader`, from its first 16 bytes at most). Any error
 * opening or reading it is thrown.
 */
export function startsWithDataHeader(file: string): boolean {
  const bytes = Buffer.alloc(SQLITE_HEADER.length);
  const fd = openSync(file, "r");
  try {
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    return isDataHeader(bytes.subarray(0, read));
  } finally {
    closeSync(fd);
  }
}

/**
 * Every regular file under `dir` that starts a SQLite database, journal or
 * WAL (`startsWithDataHeader`), relative to `dir` and sorted; symlinks are
 * not followed, and nothing else is opened (a FIFO would block). Any error
 * listing or reading is thrown.
 */
export function dataHeaderFilesIn(dir: string): string[] {
  const found: string[] = [];
  const walk = (relative: string) => {
    for (const entry of readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && startsWithDataHeader(path.join(dir, child))) found.push(child);
    }
  };
  walk("");
  return found.sort();
}

/**
 * A PEM file or a key file (`*.pem`, `*.key`, any letter case), or one being
 * written as the entry writes its pair (`key.pem.<pid>-<hex>.partial`, or
 * `key.pem.partial` before #74's review): a TLS private key or certificate.
 * The standalone entry generates its certificate per install, in
 * `BJCP_TLS_DIR` outside the bundle (#74); one in the bundle would hand the
 * same key to every downloader.
 */
export function isKeyFileName(name: string): boolean {
  return /\.(pem|key)((\.\d+-[0-9a-f]+)?\.partial)?$/i.test(name);
}

/** Every `isKeyFileName` file under `dir`, relative to it and sorted; symlinks are not followed. */
export function keyFilesIn(dir: string): string[] {
  const found: string[] = [];
  const walk = (relative: string) => {
    for (const entry of readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (isKeyFileName(entry.name)) found.push(child);
    }
  };
  walk("");
  return found.sort();
}

/**
 * Every symlink under `dir` (not followed), relative to `dir` and sorted. The
 * bundle is copied to other machines after the build, where a link may lead
 * somewhere else: an absolute target names the build machine's folder, and a
 * relative one can climb out and come back in by the bundle folder's name
 * (`a/x.js -> ../../server/a/x.js`). Next's standalone output has none, so
 * every link is reported rather than judged by where it leads. On Windows this
 * includes any reparse point libuv lists as a link (a junction, a OneDrive
 * placeholder).
 */
export function symlinksIn(dir: string): string[] {
  const found: string[] = [];
  const walk = (relative: string) => {
    for (const entry of readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isSymbolicLink()) found.push(child);
    }
  };
  walk("");
  return found.sort();
}

/**
 * The build's checks on the finished bundle `dir`, in this order: deletes
 * the `.env*` files (`stripEnvFiles`), then throws if a database or backup
 * file (`dataFilesIn`), a PEM or key file (`keyFilesIn`) or any symlink
 * (`symlinksIn`) is in it. Returns the `.env*` names it deleted.
 */
export function checkBundle(dir: string): string[] {
  const stripped = stripEnvFiles(dir);
  // Members' data must never ship to downloaders (e.g. prisma/dev.db picked up by tracing).
  const dataFiles = dataFilesIn(dir);
  if (dataFiles.length > 0) throw new Error(`Database or backup files ended up in ${dir}: ${dataFiles.join(", ")}.`);
  // Nor a TLS key: each install generates its own, outside the bundle (BJCP_TLS_DIR).
  const keyFiles = keyFilesIn(dir);
  if (keyFiles.length > 0) throw new Error(`PEM or key files ended up in ${dir}: ${keyFiles.join(", ")}.`);
  const links = symlinksIn(dir);
  if (links.length > 0) {
    throw new Error(
      `Symlinks ended up in the bundle and may lead elsewhere once it is copied (run \`npm ci\` in a checkout with a real node_modules): ${links.join(", ")}.`,
    );
  }
  return stripped;
}

/** Whether `candidate` is `root` or a path below it. */
export function isInsideDir(root: string, candidate: string, pathImpl: path.PlatformPath = path): boolean {
  const relative = pathImpl.relative(root, candidate);
  if (relative === "") return true;
  if (pathImpl.isAbsolute(relative)) return false; // another drive on Windows
  return relative !== ".." && !relative.startsWith(`..${pathImpl.sep}`);
}

export type ServerEnv = {
  /** The database file's absolute path, normalized. */
  databaseFile: string;
  /**
   * The URL the app's own client is given (the entry writes it back into
   * `DATABASE_URL`): `file:` + `databaseFile` + the caller's `?query`, so the
   * bootstrap and the app open the same file.
   */
  databaseUrl: string;
  /** The bootstrap's URL: the same file and query, pinned to one connection. */
  bootstrapUrl: string;
  port: number;
  hostname: string;
  /** HTTPS on `hostname:port` (`BJCP_TLS_DIR` set), or null for plain HTTP there. */
  tls: TlsSettings | null;
};

export type TlsSettings = {
  /** Where the certificate and its key live (`BJCP_TLS_DIR`), absolute and normalized. */
  dir: string;
  /** The port of Next's own plain-HTTP listener on 127.0.0.1 (`BJCP_LOCAL_PORT`); 0 lets the OS pick. */
  localPort: number;
  /** `BJCP_LAN_ORIGIN`'s IP address (no brackets), which the certificate must name, or null when it is unset. */
  lanOriginHost: string | null;
};

/**
 * Whether `value` is a native absolute path for `pathImpl`: on Windows a
 * drive path (`C:\…`, either slash), never a rooted `\…`, which follows the
 * current drive of whichever process opens it (Next's server.js chdirs).
 */
function isNativeAbsolute(value: string, pathImpl: path.PlatformPath): boolean {
  return pathImpl.sep === "\\" ? /^[A-Za-z]:[\\/]/.test(value) : pathImpl.isAbsolute(value);
}

/**
 * The settings Prisma's SQLite engine parses as whole numbers (probed on
 * Prisma 6.19, `gotchas/prisma.md`), plus `pool_timeout`, a whole number in
 * Prisma's docs though this engine ignores it. A bad value would fail only at
 * the first query, in English, after the folder was created; other names are
 * ignored by the engine.
 */
export const NUMERIC_PARAMS = ["connection_limit", "pool_timeout", "socket_timeout", "max_connection_lifetime", "max_idle_connection_lifetime"];

/**
 * The largest `socket_timeout` (seconds) the engine takes: it sets SQLite's
 * busy timeout in i32 milliseconds and panics on more ("too big").
 */
export const SOCKET_TIMEOUT_MAX = 2_147_483;

/**
 * One `name=value` of the URL's query, as the engine accepts it: no `?`, `=`,
 * whitespace or `#` in either part, and for the numeric settings 1–9 digits
 * (20 digits overflow the engine's parse), `socket_timeout` at most
 * `SOCKET_TIMEOUT_MAX`.
 */
function validParam(pair: string): boolean {
  const m = /^([^=?#\s]+)=([^=?#\s]*)$/.exec(pair);
  if (!m) return false;
  const [, name, value] = m;
  if (!NUMERIC_PARAMS.includes(name)) return true;
  if (!/^\d{1,9}$/.test(value)) return false;
  return name !== "socket_timeout" || Number(value) <= SOCKET_TIMEOUT_MAX;
}

const URL_HELP =
  "데이터베이스 파일의 절대 경로를 file: 뒤에 그대로 써 주세요" +
  "(예: file:/Users/me/beer-mock-judge.db, Windows는 file:C:\\Users\\me\\beer-mock-judge.db).";

/**
 * Next 15.5.28 variables that turn off the server's graceful stop (#80):
 * `NEXT_MANUAL_SIG_HANDLE` keeps Next from registering its SIGTERM/SIGINT
 * cleanup (start-server.js), so nothing would stop the server; the other two
 * make cpu-profile.js register its own handler first, which writes a profile
 * into the bundle folder and exits at once, cutting the drain. Next tests
 * each for truthiness, so an empty value is no setting.
 */
export const STOP_DISABLING_VARIABLES = ["NEXT_MANUAL_SIG_HANDLE", "NEXT_CPU_PROF", "__NEXT_PRIVATE_CPU_PROFILE"] as const;

/**
 * Reads `DATABASE_URL`, `PORT` (default 3000), `HOSTNAME` (default
 * 127.0.0.1) and, for HTTPS, `BJCP_TLS_DIR` and `BJCP_LOCAL_PORT`
 * (`parseTlsSettings`). Returns a Korean message for anything else.
 *
 * `DATABASE_URL` is `file:` plus an absolute path for this platform (on
 * Windows a drive path such as `C:\…`, never a rooted `\…` that depends on
 * the current drive), optionally followed by a `?name=value&…` query that
 * both the bootstrap and the app keep (e.g. `socket_timeout`). Surrounding
 * whitespace is dropped. A `#` is part of the path, as Prisma's SQLite
 * connector reads it (there is no fragment). A `file://` URL is refused:
 * Prisma doesn't percent-decode it, so `%20` would name a different folder.
 * The URL's value is never echoed back: a mistaken URL may carry a password.
 *
 * `HOSTNAME` must be an IP address or `localhost` (`isBindAddress`). Each of
 * these is refused with a message of its own, in this order: a multicast
 * address or the limited broadcast 255.255.255.255; an IPv6 link-local
 * address (`fe80::1`, with or without a zone), which serves no one;
 * `::ffff:0.0.0.0` (`0.0.0.0` in IPv6 form, where Next's own requests fail on
 * macOS); and any other IPv6 address with a zone (`::1%lo0`), which Next
 * can't put in a URL. That it is one of this computer's own addresses, which
 * rules out a subnet's broadcast address too, is checked at start
 * (`hostBindable` in entry.ts).
 *
 * First of all, a non-empty `STOP_DISABLING_VARIABLES` variable is refused,
 * naming it.
 */
export function parseServerEnv(
  env: Record<string, string | undefined>,
  pathImpl: path.PlatformPath = path,
): ServerEnv | { error: string } {
  for (const name of STOP_DISABLING_VARIABLES) {
    if (env[name]) {
      return {
        error:
          `${name}이(가) 설정되어 있어 서버를 시작하지 않습니다. 이 설정은 서버를 끌 때 진행 중인 요청을 마치고 안전하게 끝내는 동작을 막습니다. ` +
          `${name}을(를) 빼고 다시 시작해 주세요.`,
      };
    }
  }
  const url = env.DATABASE_URL?.trim() ?? "";
  if (url === "") return { error: `DATABASE_URL이 설정되지 않았습니다. ${URL_HELP}` };
  if (!url.startsWith("file:")) return { error: `DATABASE_URL이 file: URL이 아닙니다. ${URL_HELP}` };
  if (url.startsWith("file://")) {
    return { error: `DATABASE_URL에 file:// 형식(퍼센트 인코딩된 URL)은 쓸 수 없습니다. ${URL_HELP}` };
  }
  const { filePath: rawPath, query } = splitSqliteUrl(url)!;
  if (!isNativeAbsolute(rawPath, pathImpl)) return { error: `DATABASE_URL의 경로가 절대 경로가 아닙니다. ${URL_HELP}` };
  // Empty pairs (`?a=1&&b=2`) are dropped: the engine panics on one.
  const params = query.split("&").filter((pair) => pair !== "");
  if (!params.every(validParam)) {
    return {
      error:
        "DATABASE_URL의 ? 뒤 설정을 읽을 수 없습니다. 이름=값 꼴로 &로 이어 쓰고, 값에는 공백이나 #을 넣지 마세요" +
        `(${NUMERIC_PARAMS.join(", ")}의 값은 9자리까지의 숫자만, socket_timeout은 ${SOCKET_TIMEOUT_MAX} 이하).`,
    };
  }

  let port = DEFAULT_PORT;
  const portRaw = env.PORT?.trim() ?? "";
  if (portRaw !== "") {
    const parsed = parsePort(portRaw);
    if (parsed === null) return { error: `PORT는 1–65535 사이의 숫자여야 합니다: ${portRaw}` };
    port = parsed;
  }

  const hostname = env.HOSTNAME?.trim() || DEFAULT_HOSTNAME;
  // macOS fails to listen there with EINVAL, which the port check would report as "in use".
  if (isMulticastOrBroadcast(hostname)) {
    return {
      error:
        `HOSTNAME ${hostname}은(는) 멀티캐스트나 브로드캐스트 주소라 서버를 열 수 없습니다. ` +
        "127.0.0.1(이 컴퓨터만)이나 0.0.0.0(같은 네트워크 전체), 또는 이 컴퓨터의 LAN 주소를 지정해 주세요.",
    };
  }
  // Checked before the zone, so that fe80::1%en0 isn't refused a second time once its zone is dropped.
  if (isIpv6LinkLocal(hostname)) {
    return {
      error:
        `HOSTNAME ${hostname}은(는) IPv6 링크 로컬 주소(보통 fe80::로 시작하는 주소)라 쓸 수 없습니다. ` +
        "링크 로컬 주소는 영역 ID(%en0 등) 없이는 서버를 열 수 없거나 다른 기기에서 접속할 수 없고, " +
        "영역 ID가 붙은 주소는 URL에 쓸 수 없습니다. " +
        "127.0.0.1(이 컴퓨터만)이나 0.0.0.0(같은 네트워크 전체), 또는 이 컴퓨터의 LAN IPv4 주소(예: 192.168.0.10)를 지정해 주세요.",
    };
  }
  // On macOS the server reports this bind as ::, so Next sends its own requests (a server
  // action's redirect) to [::1], which an IPv4-only listener refuses. Before the zone check too.
  if (isMappedIpv4Wildcard(hostname)) {
    return {
      error:
        `HOSTNAME ${hostname}은(는) 0.0.0.0을 IPv6 형식으로 쓴 주소라 쓸 수 없습니다. ` +
        "이 주소로 열면 서버가 자기 자신에게 보내는 요청이 실패할 수 있습니다. " +
        "같은 네트워크 전체에 열려면 0.0.0.0을, 이 컴퓨터만 쓰려면 127.0.0.1을 지정해 주세요.",
    };
  }
  // Node listens there, but Next builds every request's URL as http://[HOSTNAME]:PORT/,
  // which a zone makes invalid, so every page would answer 500.
  if (isIP(hostname) === 6 && hostname.includes("%")) {
    return {
      error:
        `HOSTNAME ${hostname}에는 IPv6 영역 ID(%로 시작하는 부분)가 붙어 있어 쓸 수 없습니다. ` +
        "영역 ID가 붙은 주소는 URL에 쓸 수 없어서 서버가 모든 요청에 실패합니다. " +
        "127.0.0.1(이 컴퓨터만)이나 0.0.0.0(같은 네트워크 전체), 또는 이 컴퓨터의 LAN 주소를 지정해 주세요.",
    };
  }
  if (!isBindAddress(hostname)) {
    return {
      error:
        `HOSTNAME은 IP 주소나 localhost여야 합니다(이 컴퓨터만: 127.0.0.1, 같은 네트워크 전체: 0.0.0.0): ${hostname}. ` +
        "셸이 내보낸 컴퓨터 이름일 수 있습니다.",
    };
  }

  const tls = parseTlsSettings(env, port, hostname, pathImpl);
  if (tls !== null && "error" in tls) return tls;

  const databaseFile = pathImpl.resolve(rawPath);
  const bootstrapParams = [...params.filter((pair) => pair.split("=")[0] !== "connection_limit"), "connection_limit=1"];
  return {
    databaseFile,
    databaseUrl: params.length > 0 ? `file:${databaseFile}?${params.join("&")}` : `file:${databaseFile}`,
    bootstrapUrl: `file:${databaseFile}?${bootstrapParams.join("&")}`,
    port,
    hostname,
    tls,
  };
}

/**
 * `BJCP_TLS_DIR` and `BJCP_LOCAL_PORT` (#74), or null when `BJCP_TLS_DIR` is
 * unset or blank (plain HTTP, as before; `BJCP_LOCAL_PORT` is then ignored).
 * Refused, each with its own message: a folder that isn't a native absolute
 * path; `BJCP_LAN_HTTP=1`, which drops `Secure` from the session cookie that
 * HTTPS keeps (decision D4); a `BJCP_LOCAL_PORT` that isn't 0–65535 (any
 * run of zeros is 0) or equals `PORT`; and a `BJCP_LAN_ORIGIN` other than
 * `https://<the address served>:<PORT>` (`httpsLanOriginHost`,
 * `mappedIpv4`, `lanOriginNotServed`), which would put an address this
 * server doesn't answer, or one its certificate can't name, in the invite
 * QR. That the folder is outside the bundle, and that a wildcard
 * `HOSTNAME`'s origin is one of this computer's addresses, are checked by
 * the entry.
 */
function parseTlsSettings(
  env: Record<string, string | undefined>,
  port: number,
  hostname: string,
  pathImpl: path.PlatformPath,
): TlsSettings | { error: string } | null {
  const dir = env.BJCP_TLS_DIR?.trim() ?? "";
  if (dir === "") return null;
  if (!isNativeAbsolute(dir, pathImpl)) {
    return {
      error:
        "BJCP_TLS_DIR는 HTTPS 인증서를 둘 폴더의 절대 경로여야 합니다" +
        "(예: /Users/me/Library/Application Support/beer-mock-judge/tls, Windows는 C:\\Users\\me\\AppData\\Local\\beer-mock-judge\\tls).",
    };
  }
  if (env.BJCP_LAN_HTTP === "1") {
    return {
      error:
        "BJCP_LAN_HTTP=1과 BJCP_TLS_DIR은 함께 쓸 수 없습니다. BJCP_LAN_HTTP=1은 일반 HTTP용 설정이라 로그인 쿠키의 Secure를 빼는데, " +
        "HTTPS로 서비스할 때는 Secure가 있어야 합니다. BJCP_LAN_HTTP를 빼고 다시 시작해 주세요.",
    };
  }
  let localPort = 0;
  const localRaw = env.BJCP_LOCAL_PORT?.trim() ?? "";
  if (localRaw !== "" && !/^0+$/.test(localRaw)) {
    const parsed = parsePort(localRaw);
    if (parsed === null) return { error: `BJCP_LOCAL_PORT는 0–65535 사이의 숫자여야 합니다(0이면 빈 포트를 고릅니다): ${localRaw}` };
    if (parsed === port) return { error: `BJCP_LOCAL_PORT는 PORT(${port})와 달라야 합니다.` };
    localPort = parsed;
  }
  const originRaw = env.BJCP_LAN_ORIGIN?.trim() ?? "";
  // A loopback HOSTNAME refuses every origin: advising another spelling or the IPv4 form first
  // would only lead to this refusal (PR #86 rounds 1 and 2).
  if (originRaw !== "" && servesThisComputerOnly(hostname)) return { error: loopbackOriginRefusal(hostname) };
  const lanOriginHost = originRaw === "" ? null : httpsLanOriginHost(originRaw, port);
  if (lanOriginHost === undefined) {
    return {
      error:
        `BJCP_TLS_DIR로 HTTPS로 서비스할 때 BJCP_LAN_ORIGIN은 https://<이 서버가 여는 IP 주소>:${port} 형식이어야 합니다` +
        `(초대 QR 코드에 들어가는 주소, 예: https://192.168.0.10:${port}, IPv6는 https://[fd00::10]:${port}): ${originRaw}`,
    };
  }
  const mapped = lanOriginHost === null ? null : mappedIpv4(lanOriginHost);
  if (mapped !== null) {
    return {
      error:
        `BJCP_LAN_ORIGIN의 주소 ${lanOriginHost}은(는) IPv4 주소 ${mapped}을(를) IPv6 형식으로 쓴 것입니다. ` +
        `인증서에는 IPv4 형식으로만 들어가 초대 QR 코드로 접속할 수 없으니 https://${mapped}:${port}(으)로 지정해 주세요.`,
    };
  }
  const notServed = lanOriginHost === null ? null : lanOriginNotServed(lanOriginHost, hostname, port);
  if (notServed) return { error: notServed };
  return { dir: pathImpl.resolve(dir), localPort, lanOriginHost };
}

/** `address`'s family for `BlockList` (an IP literal). */
function familyOf(address: string): "ipv4" | "ipv6" {
  return isIP(address) === 4 ? "ipv4" : "ipv6";
}

/** Whether two IP literals are the same address in any spelling (an IPv4 address and its IPv4-mapped IPv6 form count as one). */
function sameAddress(a: string, b: string): boolean {
  const list = new BlockList();
  list.addAddress(a, familyOf(a));
  return list.check(b, familyOf(b));
}

/** IPv4-mapped IPv6 addresses. Check only an IPv6 literal against it: `BlockList` matches a plain IPv4 address here too. */
const MAPPED_IPV4 = new BlockList();
MAPPED_IPV4.addSubnet("::ffff:0:0", 96, "ipv6");

/**
 * The plain IPv4 form of `host` when it is an IPv4-mapped IPv6 literal, in
 * any spelling (`::ffff:192.168.0.10`, `0:0:0:0:0:ffff:c0a8:a`), else null.
 * The certificate names such an address in its IPv4 form only
 * (`certificateSan`), so a phone sent to the mapped form fails the name
 * check (PR #78 round 3).
 */
function mappedIpv4(host: string): string | null {
  if (isIP(host) !== 6 || !MAPPED_IPV4.check(host, "ipv6")) return null;
  // Node prints a mapped address as ::ffff:a.b.c.d.
  const text = new SocketAddress({ address: host, family: "ipv6" }).address;
  return text.slice(text.lastIndexOf(":") + 1);
}

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/** Whether `hostname` (`HOSTNAME`) is `localhost` or a loopback address, which no other device can reach. */
function servesThisComputerOnly(hostname: string): boolean {
  return hostname === "localhost" || LOOPBACK.check(hostname, familyOf(hostname));
}

/** The refusal of any `BJCP_LAN_ORIGIN` with a loopback `hostname` (`servesThisComputerOnly`). */
function loopbackOriginRefusal(hostname: string): string {
  return (
    `HOSTNAME ${hostname}은(는) 이 컴퓨터에서만 접속할 수 있는 주소라 BJCP_LAN_ORIGIN을 쓸 수 없습니다. ` +
    "같은 네트워크에 열 때(HOSTNAME이 0.0.0.0이나 이 컴퓨터의 LAN 주소일 때)만 BJCP_LAN_ORIGIN을 설정해 주세요."
  );
}

/**
 * Why `BJCP_LAN_ORIGIN`'s address `host` isn't one this server answers on
 * for `hostname` (`HOSTNAME`), or null: a loopback `HOSTNAME` serves no other
 * device; a specific one must be the origin's own address, compared by value;
 * `0.0.0.0` serves IPv4 only. With `::` (any spelling) the origin may be any
 * of this computer's addresses, which the entry checks at start, as it does
 * for `0.0.0.0` (`hostBindable`).
 */
function lanOriginNotServed(host: string, hostname: string, port: number): string | null {
  // parseTlsSettings refuses this first; kept so a reorder can't accept
  // https://127.0.0.1:<PORT> (sameAddress).
  if (servesThisComputerOnly(hostname)) return loopbackOriginRefusal(hostname);
  if (hostname === "0.0.0.0") {
    if (isIP(host) === 4) return null;
    return `HOSTNAME 0.0.0.0은 IPv4로만 열리므로 BJCP_LAN_ORIGIN도 이 컴퓨터의 IPv4 주소여야 합니다(예: https://192.168.0.10:${port}): ${host}`;
  }
  if (isIP(hostname) === 6 && sameAddress("::", hostname)) return null;
  if (sameAddress(hostname, host)) return null;
  const served = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  return (
    `BJCP_LAN_ORIGIN의 주소 ${host}이(가) HOSTNAME ${hostname}과(와) 다릅니다. ` +
    `초대 QR 코드가 이 서버가 여는 주소를 가리키도록 https://${served}:${port}(으)로 지정해 주세요.`
  );
}

/** Loopback and the unspecified address, in any spelling (an IPv4 rule also matches its IPv4-mapped IPv6 form). */
const NOT_ON_THE_LAN = new BlockList();
NOT_ON_THE_LAN.addSubnet("0.0.0.0", 8, "ipv4");
NOT_ON_THE_LAN.addSubnet("127.0.0.0", 8, "ipv4");
NOT_ON_THE_LAN.addAddress("::", "ipv6");
NOT_ON_THE_LAN.addAddress("::1", "ipv6");

/**
 * The IP address in `value` (no brackets) when it is an origin a phone can
 * open over this server's HTTPS: `https://` in lower case (as `lanOrigin`
 * reads it), an IP literal a server may bind (`isBindAddress`) that isn't
 * loopback or unspecified in any spelling, and the port `port` (a missing
 * one is 443); no path, not even `/`. Otherwise undefined. A machine name is
 * refused: the certificate names IP addresses only, and the QR code would
 * open on a warning that no fingerprint check fixes.
 */
function httpsLanOriginHost(value: string, port: number): string | undefined {
  const origin = lanOrigin(value);
  const m = origin === null ? null : /^https:\/\/(?:\[([0-9A-Fa-f:.]+)\]|([0-9.]+))(?::(\d{1,5}))?$/.exec(origin);
  if (!m) return undefined;
  const host = m[1] ?? m[2];
  if (isIP(host) !== (m[1] === undefined ? 4 : 6) || !isBindAddress(host)) return undefined;
  if (NOT_ON_THE_LAN.check(host, m[1] === undefined ? "ipv4" : "ipv6")) return undefined;
  return (m[3] === undefined ? 443 : Number(m[3])) === port ? host : undefined;
}

/**
 * Prisma's query engine file for this platform and CPU among `files` (a
 * directory listing), or null: the platform's own engine or nothing, so a
 * bundle built for another architecture is refused at start instead of
 * failing to load. macOS arm64 and x64 and Windows x64 are named exactly;
 * on Linux the one `.so.node` engine for the CPU is taken.
 */
export function pickQueryEngine(files: readonly string[], platform: string, arch: string): string | null {
  const exact =
    platform === "darwin" && arch === "arm64"
      ? "libquery_engine-darwin-arm64.dylib.node"
      : platform === "darwin" && arch === "x64"
        ? "libquery_engine-darwin.dylib.node"
        : platform === "win32" && arch === "x64"
          ? "query_engine-windows.dll.node"
          : null;
  if (exact !== null) return files.includes(exact) ? exact : null;
  if (platform !== "linux" || (arch !== "x64" && arch !== "arm64")) return null;
  const linux = files.filter((file) => /^libquery_engine-.+\.so\.node$/.test(file) && file.includes("arm64") === (arch === "arm64"));
  return linux.length === 1 ? linux[0] : null;
}
