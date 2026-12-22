// Where the desktop app keeps its files (§5). Pure, so it can be tested with
// `path.posix` and `path.win32` on any OS.
import path from "node:path";
import { APP_FOLDER, DATABASE_FILE, LOG_FILE, SESSION_DATA_FOLDER, SETTINGS_FILE, SQLITE_TEMP_FOLDER } from "./constants";

export type AppPaths = {
  /** The app's own folder: `settings.json`, the folders below and Chromium's few files outside `sessionData`. */
  userData: string;
  /** The database and the entry's `.backup-*` copies. "데이터 폴더 열기" opens it. */
  data: string;
  database: string;
  /**
   * `SQLITE_TMPDIR`, inside `data/`: where the server's SQLite (macOS, Linux)
   * puts its temporary files, a VACUUM's copy of the whole database among
   * them, instead of the shared `/var/tmp`, while the folder exists. SQLite
   * checks it at each temporary file and skips one that is missing or that it
   * can't write, without a word, so a folder removed while the server runs
   * sends the next copy to `/var/tmp`; it is made again before every fork,
   * that is at every start (`prepareFolders`). Windows' SQLite ignores the
   * variable and uses the account's temp folder.
   */
  sqliteTemp: string;
  /** `BJCP_TLS_DIR`: the certificate and its private key. Excluded from Time Machine. */
  tls: string;
  /**
   * Electron's `sessionData`, set before `ready` (main.ts): what Chromium
   * keeps for the window's session. That is the cookie database with the
   * session cookie in plain text (cookie encryption is off), at this folder's
   * top on macOS and in its `Network/` on Windows, where Chromium's network
   * sandbox moves it (CI run 51006799031), and Local Storage, the caches,
   * DIPS and the rest. Made 0700 with the others (`prepareFolders`) and
   * excluded from Time Machine (`timeMachineExclusions`). Chromium's few
   * files outside it (the single-instance lock among them) stay in userData.
   * No code of the app reads what Chromium keeps here.
   */
  sessionData: string;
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
 * Makes the app's folders, owner-only, before `ready` and before every fork:
 * - Chromium writes the session cookie in `sessionData` once the window's
 *   session is made, so that folder is owner-only before `ready` (and
 *   Electron's docs say `app.setPath` refuses a missing folder);
 * - the entry refuses (exit 24) a TLS folder below one that group or others
 *   may write (macOS, Linux), so the app's own folders are 0700;
 * - Node's `--allow-fs-write=<folder>` covers what is inside a folder only
 *   when that folder exists as the process starts: with `tls/` missing, the
 *   entry could make it but write nothing in it (ERR_ACCESS_DENIED, exit 24;
 *   Node 22.24.0, run).
 * - SQLite uses `SQLITE_TMPDIR` only while it exists and it can write there,
 *   checked at each temporary file; otherwise it falls back to the shared
 *   `/var/tmp` without a word (SQLite 3.46.0 `unixTempFileDir`), so
 *   `sqliteTemp` is made here too, and made again at the next start if it
 *   was removed.
 * A link in a folder's place is never chmod-ed through, and is refused only
 * at `tls/`: the entry stops there with exit 24 (`ensureCertificate`). At
 * `data/` and `data/sqlite-tmp` it is followed, by SQLite and by the entry,
 * whose database checks look at where SQLite opened the file
 * (`openedDatabaseProblem`), not at the link; at userData, `session-data/`
 * and `logs/`, Chromium and the log follow it. Windows ignores the modes.
 */
export function prepareFolders(paths: AppPaths, fs: FolderFs, platform: NodeJS.Platform): void {
  for (const folder of [paths.userData, paths.sessionData, paths.logs, paths.data, paths.sqliteTemp, paths.tls]) {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (platform !== "win32" && fs.lstatSync(folder).isDirectory()) fs.chmodSync(folder, 0o700);
  }
}

/**
 * The folders the app excludes from Time Machine at every launch (macOS):
 * the certificate's private key, and Chromium's session data with the
 * session cookie, which is a login to the server until it expires. Both
 * exist by then (`prepareFolders`, before `ready`): `tmutil` can't exclude a
 * folder that doesn't.
 */
export function timeMachineExclusions(paths: Pick<AppPaths, "tls" | "sessionData">): string[] {
  return [paths.tls, paths.sessionData];
}

/**
 * Where a version before `session-data/` (#112) had Chromium keep the cookie
 * database, with the session cookie in plain text: userData itself on macOS,
 * userData's `Network/` on Windows. Nothing reads them once `sessionData`
 * is set.
 */
export function earlierCookieFiles(userData: string, p: path.PlatformPath = path): string[] {
  return ["Cookies", "Cookies-journal"].flatMap((name) => [p.join(userData, name), p.join(userData, "Network", name)]);
}

export type CookieFs = {
  lstatSync(file: string): { isFile(): boolean };
  unlinkSync(file: string): void;
};

/**
 * Removes `earlierCookieFiles` at launch. The login in them is one the app
 * can no longer use, since the window's cookies are in `session-data/` now
 * (the member logs in again, once), but a backup of userData would still
 * carry it, outside the Time Machine exclusion. Only those names, and only
 * plain files: a folder or a link there is left, and reported with the code
 * `ENOTFILE`. A file that isn't there (ENOENT, ENOTDIR) is neither removed
 * nor failed.
 */
export function removeEarlierCookies(
  userData: string,
  fs: CookieFs,
  p: path.PlatformPath = path,
): { removed: string[]; failed: Array<{ file: string; code: string }> } {
  const removed: string[] = [];
  const failed: Array<{ file: string; code: string }> = [];
  for (const file of earlierCookieFiles(userData, p)) {
    try {
      if (!fs.lstatSync(file).isFile()) {
        failed.push({ file, code: "ENOTFILE" });
        continue;
      }
      fs.unlinkSync(file);
      removed.push(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code ?? "ERROR";
      // Not there, or a file where a folder on its path should be: no cookie to remove.
      if (code !== "ENOENT" && code !== "ENOTDIR") failed.push({ file, code });
    }
  }
  return { removed, failed };
}

/** The layout below the app folder (§5). */
export function appPaths(userData: string, p: path.PlatformPath = path): AppPaths {
  const data = p.join(userData, "data");
  const logs = p.join(userData, "logs");
  return {
    userData,
    data,
    database: p.join(data, DATABASE_FILE),
    sqliteTemp: p.join(data, SQLITE_TEMP_FOLDER),
    tls: p.join(userData, "tls"),
    sessionData: p.join(userData, SESSION_DATA_FOLDER),
    logs,
    log: p.join(logs, LOG_FILE),
    settings: p.join(userData, SETTINGS_FILE),
  };
}
