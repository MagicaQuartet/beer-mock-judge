// Where the desktop app keeps its files (§5). Pure, so it can be tested with
// `path.posix` and `path.win32` on any OS.
import path from "node:path";
import { APP_FOLDER, DATABASE_FILE, LOG_FILE, SETTINGS_FILE } from "./constants";

export type AppPaths = {
  /** The app's own folder: Chromium's files, `settings.json` and the folders below. */
  userData: string;
  /** The database and the entry's `.backup-*` copies. "데이터 폴더 열기" opens it. */
  data: string;
  database: string;
  /** `BJCP_TLS_DIR`: the certificate and its private key. Never backed up. */
  tls: string;
  logs: string;
  log: string;
  settings: string;
};

/** A Windows path the entry accepts as absolute: one with a drive (README "Contract for callers"). */
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/**
 * The app folder for this OS (§5), set with `app.setPath("userData")` before
 * `ready`:
 * - macOS: `~/Library/Application Support/BeerMockJudge` (`appData` is
 *   Electron's `app.getPath("appData")`);
 * - Windows: `%LOCALAPPDATA%\BeerMockJudge`, never the roaming `%APPDATA%`, the
 *   install folder or `ProgramData`: the TLS key must not roam or sync, and
 *   Windows has no owner or ancestor check, so the folder's inherited ACL is
 *   the key's only protection. A `LOCALAPPDATA` without a drive is refused.
 * - Linux (development only): `appData` (`~/.config`) too.
 */
export function userDataFolder(platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>, appData: string): string {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA ?? "";
    if (!WINDOWS_DRIVE_PATH.test(local)) {
      throw new Error("LOCALAPPDATA is missing or not a drive path.");
    }
    return path.win32.join(local, APP_FOLDER);
  }
  if (!path.posix.isAbsolute(appData)) throw new Error("The app data folder is not an absolute path.");
  return path.posix.join(appData, APP_FOLDER);
}

export type FolderFs = {
  mkdirSync(folder: string, options: { recursive: true; mode: number }): unknown;
  lstatSync(folder: string): { isDirectory(): boolean };
  chmodSync(folder: string, mode: number): void;
};

/**
 * Makes the app's folders, owner-only, before every fork:
 * - the entry refuses (exit 24) a TLS folder below one that group or others
 *   may write (macOS, Linux), so the app's own folders are 0700;
 * - Node's `--allow-fs-write=<folder>` covers what is inside a folder only
 *   when that folder exists as the process starts: with `tls/` missing, the
 *   entry could make it but write nothing in it (ERR_ACCESS_DENIED, exit 24;
 *   Node 22.24.0, run).
 * A link in a folder's place is left alone (not chmod-ed through): the entry
 * refuses it. Windows ignores the modes.
 */
export function prepareFolders(paths: AppPaths, fs: FolderFs, platform: NodeJS.Platform): void {
  for (const folder of [paths.userData, paths.logs, paths.data, paths.tls]) {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (platform !== "win32" && fs.lstatSync(folder).isDirectory()) fs.chmodSync(folder, 0o700);
  }
}

/** The layout below the app folder (§5). */
export function appPaths(userData: string, p: path.PlatformPath = path): AppPaths {
  const data = p.join(userData, "data");
  const logs = p.join(userData, "logs");
  return {
    userData,
    data,
    database: p.join(data, DATABASE_FILE),
    tls: p.join(userData, "tls"),
    logs,
    log: p.join(logs, LOG_FILE),
    settings: p.join(userData, SETTINGS_FILE),
  };
}
