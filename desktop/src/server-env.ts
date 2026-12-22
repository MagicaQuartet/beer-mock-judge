// How the shell forks the standalone entry (D2, D2a; README "Contract for
// callers"). Pure: the env, the Node flags and the fork options are built
// here and unit-tested; `main.ts` only passes them to `fork`.
import type { ForkOptions } from "node:child_process";
import type { AppPaths } from "./paths";

/**
 * The only keys the entry's environment may hold. The entry reads
 * `DATABASE_URL`, `PORT`, `HOSTNAME`, `BJCP_TLS_DIR` and `BJCP_LOCAL_PORT`;
 * the platform needs `PATH`, `HOME` or `USERPROFILE`, and `SystemRoot` on
 * Windows; `ELECTRON_RUN_AS_NODE` makes the Electron binary run the entry as
 * Node (Electron's `fork` adds it too, D2); `SQLITE_TMPDIR` keeps SQLite's
 * temporary files (a VACUUM's copy of the whole database) in the data
 * folder. Never `TMPDIR` for that: Node's `os.tmpdir()` follows it.
 *
 * Everything else stays out, because it reaches Node, Next and Prisma in the
 * entry's own process: `NODE_OPTIONS` (preloads, `--heapsnapshot-signal`,
 * `--report-signal`), `NODE_UNIQUE_ID` (a cluster worker that never becomes
 * ready), `NEXT_*` (`NEXT_MANUAL_SIG_HANDLE`, `NEXT_CPU_PROF` and
 * `__NEXT_PRIVATE_CPU_PROFILE` turn off the graceful stop), `PRISMA_*`,
 * `DEBUG` and `NODE_PATH`. And never `BJCP_LAN_HTTP` (it would drop `Secure`
 * from the cookie; with `BJCP_TLS_DIR` the entry exits 20) nor
 * `BJCP_LAN_ORIGIN` (#82 sets it only while sharing; with a loopback
 * `HOSTNAME` any value exits 20).
 */
/**
 * On Windows libuv copies these from the parent into every child's
 * environment when the env given lacks them (`uv_spawn`'s required
 * variables), so the server sees them whatever this shell passes: the
 * account's identity, its folders and TEMP, none of which changes what code
 * runs. Seen on the Windows runner (PR #91).
 */
export const WINDOWS_SPAWN_VARIABLES = [
  "HOMEDRIVE",
  "HOMEPATH",
  "LOGONSERVER",
  "PATH",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "USERDOMAIN",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
] as const;

/**
 * On macOS CoreFoundation sets `__CF_USER_TEXT_ENCODING` (the account's text
 * encoding, e.g. `0x1F5:0x3:0x33`) in the environment of every process that
 * loads it when it is missing, the Helper running the server included, so
 * the server sees it whatever this shell passes. It changes no code that
 * runs. Seen on the macOS runner (PR #91).
 */
export const MACOS_CHILD_VARIABLES = ["__CF_USER_TEXT_ENCODING"] as const;

export const SERVER_ENV_KEYS = [
  "NODE_ENV",
  "DATABASE_URL",
  "PORT",
  "HOSTNAME",
  "BJCP_TLS_DIR",
  "BJCP_LOCAL_PORT",
  "ELECTRON_RUN_AS_NODE",
  "SQLITE_TMPDIR",
  "PATH",
  "HOME",
  "USERPROFILE",
  "SystemRoot",
] as const;

export type ServerEnv = Partial<Record<(typeof SERVER_ENV_KEYS)[number], string>>;

/** Where the entry listens while sharing is off (#81 is loopback only). */
export const LOOPBACK_HOST = "127.0.0.1";

/**
 * Reads a variable the way the platform does: Windows names are
 * case-insensitive (`Path`, `SYSTEMROOT`), POSIX names are not.
 */
function platformVar(env: Readonly<Record<string, string | undefined>>, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * The entry's whole environment: exactly `SERVER_ENV_KEYS`, never a copy of
 * the shell's. `BJCP_TLS_DIR` is always set, so the HTTPS front bounds every
 * stop (10 s), and `BJCP_LOCAL_PORT` is `0`, so the OS picks the window's
 * loopback port. `SQLITE_TMPDIR` is set on every OS (Windows' SQLite ignores
 * it), and the folder must exist before the fork (`prepareFolders`).
 */
export function buildServerEnv(input: {
  platform: NodeJS.Platform;
  parentEnv: Readonly<Record<string, string | undefined>>;
  paths: Pick<AppPaths, "database" | "tls" | "sqliteTemp">;
  port: number;
}): ServerEnv {
  const { platform, parentEnv, paths, port } = input;
  // The entry splits a `?` off as the URL's query, so a path holding one
  // would open another file. No folder the app picks holds one (§5), unless
  // the user's own folder name does.
  if (paths.database.includes("?")) throw new Error("The data folder's path contains '?'.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("The port is not a TCP port.");
  const env: ServerEnv = {
    NODE_ENV: "production",
    DATABASE_URL: `file:${paths.database}`,
    PORT: String(port),
    HOSTNAME: LOOPBACK_HOST,
    BJCP_TLS_DIR: paths.tls,
    BJCP_LOCAL_PORT: "0",
    ELECTRON_RUN_AS_NODE: "1",
    SQLITE_TMPDIR: paths.sqliteTemp,
  };
  const pathVar = platformVar(parentEnv, "PATH", platform);
  if (pathVar !== undefined) env.PATH = pathVar;
  if (platform === "win32") {
    const profile = platformVar(parentEnv, "USERPROFILE", platform);
    if (profile !== undefined) env.USERPROFILE = profile;
    const systemRoot = platformVar(parentEnv, "SystemRoot", platform);
    if (systemRoot !== undefined) env.SystemRoot = systemRoot;
  } else {
    const home = platformVar(parentEnv, "HOME", platform);
    if (home !== undefined) env.HOME = home;
  }
  return env;
}

/**
 * The entry's Node flags (D2a): Node's permission model with read access
 * everywhere, write access to the data and TLS folders only, and native
 * addons allowed (Prisma's query engine is one). No worker or child-process
 * grant: the bundle starts neither at run time, and `--allow-worker` would let
 * any code leave the model. Each write grant is its own flag, since a path
 * may hold a comma. Always passed explicitly: `fork`'s default is the
 * parent's own flags.
 */
export function serverExecArgv(paths: Pick<AppPaths, "data" | "tls">): string[] {
  return ["--permission", "--allow-fs-read=*", `--allow-fs-write=${paths.data}`, `--allow-fs-write=${paths.tls}`, "--allow-addons"];
}

/**
 * The options for `child_process.fork(<server>/server-entry.js, [], …)`:
 * - an IPC channel, whose closing is the stop (README "Stopping");
 * - stdout and stderr piped, and read until the child exits (on Windows a
 *   write to a pipe nobody reads blocks the entry, its stop included);
 * - no console window on Windows;
 * - the bundle folder as the working folder (Next's `server.js` moves there
 *   anyway).
 */
export function serverForkOptions(input: { env: ServerEnv; execArgv: string[]; serverDir: string }): ForkOptions {
  return {
    env: input.env,
    execArgv: input.execArgv,
    cwd: input.serverDir,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
    serialization: "json",
  };
}
