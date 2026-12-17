// Helpers behind `npm run host` (scripts/host.ts, #40). The script is a thin
// wrapper: everything it decides lives here so it can be tested without a
// network, a terminal or a running server. Only `probePort` touches a socket.
import type { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { resolveSqliteUrl, sqliteFilePath } from "@/lib/database-url";
import { DEFAULT_PORT, ipv4Octets, isHostName, parsePort } from "@/lib/host/address";

/** One entry of `os.networkInterfaces()`, reduced to what we read. */
export type NetInterfaceInfo = { address: string; family: string | number; internal: boolean };
export type NetInterfaces = Record<string, NetInterfaceInfo[] | undefined>;

/**
 * Interface names that are virtual, not the Wi-Fi or Ethernet participants
 * share: loopback, containers and VMs (Docker, Podman, LXC/LXD, CNI,
 * flannel, Hyper-V/WSL `vEthernet` via `veth`, VMware, VirtualBox), VPN tunnels
 * (utun, WireGuard, Tailscale, ZeroTier, NordLynx), Apple's peer-to-peer
 * links and Internet Sharing bridges. Matched case-insensitively on the
 * name's start. macOS is the tested platform; the others are best effort.
 */
const VIRTUAL_INTERFACE =
  /^(lo|docker|br-|veth|virbr|vmnet|vmware|vboxnet|virtualbox|vnic|lxcbr|lxdbr|cni|podman|flannel|utun|tun|tap|tailscale|wg|zt|nordlynx|awdl|llw|bridge|anpi|gif|stf|ppp|ipsec)/i;

/** RFC 1918 private ranges: the addresses a home or private Wi-Fi hands out. */
function isPrivate([a, b]: number[]): boolean {
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The laptop's LAN IPv4 addresses, best first. Loopback (127/8 or
 * `internal`) and link-local (169.254/16) addresses are never returned.
 * Physical interfaces come before virtual ones, which are used only when
 * nothing else is left; within each, private (RFC 1918) addresses come before
 * others, in the order the OS listed them. Duplicates are dropped.
 */
export function selectLanAddresses(interfaces: NetInterfaces): string[] {
  type Candidate = { address: string; virtual: boolean; private: boolean };
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const [name, infos] of Object.entries(interfaces)) {
    for (const info of infos ?? []) {
      if (info.internal) continue;
      // Parsing the address is the IPv4 test (Node 18.0–18.3 reported the
      // family as the number 4, so `family` isn't read).
      const octets = ipv4Octets(info.address);
      if (!octets || octets[0] === 127 || octets[0] === 0) continue;
      if (octets[0] === 169 && octets[1] === 254) continue;
      if (seen.has(info.address)) continue;
      seen.add(info.address);
      candidates.push({
        address: info.address,
        virtual: VIRTUAL_INTERFACE.test(name),
        private: isPrivate(octets),
      });
    }
  }
  const physical = candidates.filter((c) => !c.virtual);
  const pool = physical.length > 0 ? physical : candidates;
  return pool
    // Array sort is stable, so OS order is kept within each group.
    .sort((x, y) => Number(y.private) - Number(x.private))
    .map((c) => c.address);
}

export { DEFAULT_PORT };

export type HostOptions = { help: boolean; host: string | null; port: number };

/**
 * Reads `--host <addr>` / `--host=<addr>` (or `HOST_ADDR`) and `--port <n>` /
 * `-p <n>` (or `PORT`). Flags win over the environment. The host is the
 * address printed for participants (an IPv4 address or a hostname); the
 * server always binds to 0.0.0.0.
 */
export function parseHostOptions(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): HostOptions | { error: string } {
  let host = env.HOST_ADDR?.trim() || null;
  let portRaw = env.PORT?.trim() || null;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (flag === "-h" || flag === "--help") {
      help = true;
      continue;
    }
    if (flag !== "--host" && flag !== "--port" && flag !== "-p") return { error: `알 수 없는 옵션입니다: ${arg}` };
    const value = inline ?? argv[++i];
    if (value === undefined || value === "") return { error: `${flag}에 값이 필요합니다.` };
    if (flag === "--host") host = value;
    else portRaw = value;
  }
  if (host !== null && !isHostName(host)) return { error: `주소 형식이 올바르지 않습니다: ${host}` };
  let port: number | null = DEFAULT_PORT;
  if (portRaw !== null) {
    port = parsePort(portRaw);
    if (port === null) return { error: `포트는 1–65535 사이의 숫자여야 합니다: ${portRaw}` };
  }
  return { help, host, port };
}

/** The base URLs to print, best first. Never a path: only the site root. */
export function hostUrls(options: Pick<HostOptions, "host" | "port">, interfaces: NetInterfaces): string[] {
  const addresses = options.host !== null ? [options.host] : selectLanAddresses(interfaces);
  return addresses.map((address) => `http://${address}:${options.port}`);
}

/**
 * What the script prints before the server starts: the base URL, its QR code
 * (`qr`, already rendered for the terminal) and any other addresses found.
 * It carries no path, so never an invite code.
 */
export function startupBanner(urls: readonly string[], qr: string | null, port: number): string {
  if (urls.length === 0) {
    return [
      "LAN 주소를 찾지 못했습니다. Wi-Fi에 연결되어 있는지 확인하거나 --host로 주소를 지정해 주세요.",
      `이 노트북에서는 http://localhost:${port} 로 접속할 수 있습니다.`,
      "",
    ].join("\n");
  }
  const [main, ...others] = urls;
  const lines = ["", "같은 Wi-Fi에 연결된 휴대폰으로 아래 QR 코드를 찍거나 주소를 입력하세요.", "", `  ${main}`, ""];
  if (qr) lines.push(qr);
  if (others.length > 0) lines.push("다른 주소:", ...others.map((u) => `  ${u}`), "");
  lines.push(
    HOST_WARNING,
    "",
    "노트북 브라우저에서도 위 주소로 여세요 (localhost로 열어도 초대 QR은 위 주소로 만들어집니다).",
    "아래 Next.js의 Local/Network 주소는 휴대폰용이 아닙니다. 종료하려면 Ctrl+C를 누르세요.",
    "",
  );
  return lines.join("\n");
}

/**
 * Printed with every LAN banner (and said in the README): plain HTTP in
 * development mode, so only on a trusted network.
 */
export const HOST_WARNING = [
  "주의: 암호화되지 않은 HTTP 연결입니다. 집이나 모임 전용 Wi-Fi처럼 믿을 수 있는 네트워크에서만 쓰세요.",
  "  같은 네트워크의 누구나 비밀번호와 로그인 세션을 엿볼 수 있으니 다른 사이트와 같은 비밀번호는 쓰지 마세요.",
  "  개발 모드라서 같은 네트워크의 기기가 소스 맵과 개발 도구(노트북에서 편집기로 파일을 여는 기능 포함)에도 접근할 수 있습니다.",
].join("\n");

export const HOST_USAGE = [
  "사용법: npm run host -- [--host <주소>] [--port <포트>]",
  "",
  "  --host <주소>   참가자에게 보여 줄 주소 (기본: 자동 감지한 LAN IPv4, 환경 변수 HOST_ADDR)",
  "  --port, -p <n>  포트 (기본: 3000, 환경 변수 PORT)",
  "",
].join("\n");

/**
 * The SQLite file `DATABASE_URL` names, resolved against `schemaDir` as the
 * app and the Prisma CLI resolve it (`resolveSqliteUrl`; `#` is part of the
 * path), for `preflightProblem`'s `databaseFile`. Null when there is no URL or
 * it names no file.
 */
export function preflightDatabaseFile(databaseUrl: string | undefined, schemaDir: string): string | null {
  return databaseUrl ? sqliteFilePath(resolveSqliteUrl(databaseUrl, schemaDir)) : null;
}

/**
 * Where a fresh clone stands. `null` means ready to start; otherwise the
 * message says which existing setup step to run.
 */
export function preflightProblem(state: {
  hasEnvFile: boolean;
  databaseUrl: string | undefined;
  hasPrismaClient: boolean;
  /** The SQLite file the URL names, resolved against prisma/; null when the URL is not a file path. */
  databaseFile: string | null;
  fileExists: (path: string) => boolean;
}): string | null {
  if (!state.databaseUrl) {
    return state.hasEnvFile
      ? ".env에 DATABASE_URL이 없습니다. .env.example을 참고해 추가해 주세요."
      : ".env 파일이 없습니다. 먼저 `cp .env.example .env`를 실행해 주세요.";
  }
  if (!state.hasPrismaClient) return "Prisma 클라이언트가 없습니다. 먼저 `npm install`을 실행해 주세요.";
  if (state.databaseFile !== null && !state.fileExists(state.databaseFile)) {
    return "데이터베이스가 없습니다. 먼저 `npx prisma migrate dev`를 실행해 주세요 (새로 만들 때 스타일 목록도 채워집니다).";
  }
  return null;
}

/**
 * The second preflight step, once the database opens: `styleCount` is the
 * number of rows in the style table, or null when it couldn't be read (no
 * migrations applied). An empty table leaves the entry form's style list
 * empty, which `migrate dev` on an existing database doesn't fix.
 */
export function stylesProblem(styleCount: number | null): string | null {
  if (styleCount === null) return "데이터베이스를 읽지 못했습니다. 먼저 `npx prisma migrate dev`를 실행해 주세요.";
  if (styleCount === 0) return "스타일 목록이 비어 있습니다. 먼저 `npm run db:seed`를 실행해 주세요.";
  return null;
}

/**
 * Whether `port` can be bound on `host` right now. A host this machine
 * doesn't have (`EADDRNOTAVAIL`, e.g. `::1` without IPv6 loopback) counts as
 * free: nothing can be listening there.
 */
export function probePort(port: number, host = "0.0.0.0"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRNOTAVAIL"));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

/**
 * Whether nothing holds `port` on any interface. On macOS a `0.0.0.0` bind
 * succeeds even while another process listens on `127.0.0.1` or `::1` only
 * (Vite and many dev servers do), and the head's own browser would then reach
 * that other server on localhost; so the loopback addresses are probed too.
 */
export async function portIsFree(port: number, probe: (port: number, host: string) => Promise<boolean> = probePort): Promise<boolean> {
  for (const host of ["0.0.0.0", "127.0.0.1", "::1"]) {
    if (!(await probe(port, host))) return false;
  }
  return true;
}

/**
 * The environment `next dev` runs with: ours, plus `BJCP_LAN_ORIGIN` (the
 * printed LAN URL, so a head on localhost gets a reachable invite QR,
 * src/lib/request-origin.ts) and `FORCE_COLOR` when we write to a terminal,
 * since the child's output is piped through us.
 */
export function childEnv<E extends Record<string, string | undefined>>(
  urls: readonly string[],
  env: E,
  isTTY: boolean,
): E & { BJCP_LAN_ORIGIN?: string; FORCE_COLOR?: string } {
  return {
    ...env,
    ...(urls.length > 0 ? { BJCP_LAN_ORIGIN: urls[0] } : {}),
    ...(isTTY ? { FORCE_COLOR: "1" } : {}),
  };
}

/**
 * Forwards SIGINT and SIGTERM from `proc` to `child` and remembers that a stop
 * was asked for, so `exitCode` can tell a requested stop from a crash
 * (`childExitCode`). Ctrl+C also reaches the child through the terminal's
 * process group; forwarding covers a plain SIGTERM to us.
 */
export function forwardStopSignals(
  proc: Pick<EventEmitter, "on">,
  child: { kill(signal: NodeJS.Signals): unknown },
): { exitCode(code: number | null, signal: NodeJS.Signals | null): number } {
  let stopRequested = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    proc.on(signal, () => {
      stopRequested = true;
      child.kill(signal);
    });
  }
  return { exitCode: (code, signal) => childExitCode(code, signal, stopRequested) };
}

/**
 * The script's exit code once `next dev` has exited. Only a stop we asked
 * for (Ctrl+C or a SIGTERM we received and forwarded) is a success; the
 * server exiting on its own, even with 0 (as `next dev` does on
 * EADDRINUSE), or dying from another signal, is a failure.
 */
export function childExitCode(code: number | null, signal: NodeJS.Signals | null, stopRequested: boolean): number {
  if (stopRequested && (signal === null || signal === "SIGINT" || signal === "SIGTERM")) return 0;
  if (signal !== null) return 1;
  return code === null || code === 0 ? 1 : code;
}

const REDACTED = "[초대 코드 숨김]";

/**
 * Percent-encodings an attacker could use to spell `/join/`, `code=` or the
 * separators around them differently: `/`, `\`, `?`, `=`, `&` and letters.
 */
const ENCODED_PATH_CHAR = /%(2F|5C|3F|3D|26|[46][1-9A-F]|[57][0-9A])/gi;

/**
 * Removes invite codes from a line of server output. Invite codes are bearer
 * secrets (src/lib/rooms/invite.ts) and `next dev` logs every request path
 * and query, e.g. `GET /join/CODE 200` or `GET /login?next=%2Fjoin%2FCODE 200`.
 *
 * The line is first un-encoded: any run of `%25` collapses to one `%` (so
 * nesting depth doesn't matter, in one linear pass), then `ENCODED_PATH_CHAR`
 * is decoded, so `%2Fjoin%2F`, `%25…2F`, `%6Aoin`, `%3Fcode%3D` and mixed
 * forms all read plainly; other escapes such as `%20` stay, so a code stays
 * one token. A line that needs redacting is printed in that un-encoded form.
 * Then everything after `/join/` or `/join\` (any case) and after `code=`
 * (any case) is hidden up to whitespace, `&`, `#` or an ANSI escape (a colour
 * reset after the path is kept).
 */
export function redactInviteCodes(line: string): string {
  let text = line.replace(/%(?:25)+/g, "%");
  text = text.replace(ENCODED_PATH_CHAR, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const redacted = text
    .replace(/(\/join[\/\\])[^\s&#\x1b]+/gi, `$1${REDACTED}`)
    .replace(/([?&]code=)[^\s&#\x1b]+/gi, `$1${REDACTED}`);
  // A line with nothing to hide is printed exactly as Next wrote it.
  return redacted === text ? line : redacted;
}

/**
 * A line-buffered writer that redacts each complete line before passing it
 * on. A trailing partial line is held until its newline or `end()`, so a code
 * split across two chunks is still caught.
 */
export function createRedactingWriter(write: (text: string) => void): { push(chunk: string): void; end(): void } {
  let pending = "";
  return {
    push(chunk) {
      pending += chunk;
      const lastBreak = pending.lastIndexOf("\n");
      if (lastBreak === -1) return;
      const complete = pending.slice(0, lastBreak + 1);
      pending = pending.slice(lastBreak + 1);
      write(complete.split("\n").map(redactInviteCodes).join("\n"));
    },
    end() {
      if (pending !== "") write(redactInviteCodes(pending));
      pending = "";
    },
  };
}

/**
 * Pipes a child's stdout and stderr, each through its own redacting writer,
 * to `writeOut` and `writeErr`. Call `flush()` once the child's streams have
 * closed, to emit a last unterminated line.
 */
export function pipeRedacted(
  child: { stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream },
  writeOut: (text: string) => void,
  writeErr: (text: string) => void,
): { flush(): void } {
  const out = createRedactingWriter(writeOut);
  const err = createRedactingWriter(writeErr);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => out.push(chunk));
  child.stderr.on("data", (chunk: string) => err.push(chunk));
  return {
    flush() {
      out.end();
      err.end();
    },
  };
}
