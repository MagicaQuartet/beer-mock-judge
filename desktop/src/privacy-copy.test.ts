import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BACKUP_WORK_PREFIX } from "./backup";
import { APP_FOLDER, LOG_FILE, SETTINGS_FILE, SQLITE_TEMP_FOLDER } from "./constants";
import { LOG_FILES, LOG_MAX_BYTES } from "./log";
import { appPaths, type FolderFs, prepareFolders, timeMachineExclusions, userDataFolder } from "./paths";

// /privacy §3 names what the desktop app keeps and where (#113). Its copy is
// pinned word for word in src/app/auth-pages.test.tsx; this test ties the
// names and numbers in it to the code here, so a renamed folder, a new folder
// made at every start, or a changed log limit fails until /privacy says so.
const PAGE = path.resolve(import.meta.dirname, "..", "..", "src", "app", "privacy", "page.tsx");

function flatten(jsx: string): string {
  return jsx
    .replace(/\{" "\}/g, " ")
    .replace(/<\/?code>/g, "")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

// Flattened once, before any search: a phrase the JSX breaks across lines is
// still found, and a marker that isn't fails instead of slicing to the end.
const page = flatten(readFileSync(PAGE, "utf8"));

/** The text from `start` up to (not including) `end`, both of which must be found, in that order. */
function between(start: string, end: string): string {
  const from = page.indexOf(start);
  expect(from, start).toBeGreaterThan(-1);
  const to = page.indexOf(end, from);
  expect(to, end).toBeGreaterThan(from);
  return page.slice(from, to);
}

/** The text of the §3 bullet that starts with `label`. */
function bullet(label: string): string {
  return between(`${label}:`, "</li>");
}

/** Whether `text` names `name` as a whole folder or file name: after "(" or a space, before ":" or ")". */
function names(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^$|()[\]{}\\]/g, "\\$&");
  return new RegExp(`[( ]${escaped}[:)]`).test(text);
}

const MAC_USER_DATA = "/Users/u/Library/Application Support/BeerMockJudge";

/** The folders `prepareFolders` makes, relative to the app data folder (userData), with "/" separators. */
function foldersMade(): string[] {
  const userData = MAC_USER_DATA;
  const made: string[] = [];
  const fs: FolderFs = {
    mkdirSync: (folder) => void made.push(folder),
    lstatSync: () => ({ isDirectory: () => true }),
    chmodSync: () => undefined,
  };
  prepareFolders(appPaths(userData, path.posix), fs, "darwin");
  return made.filter((f) => f !== userData).map((f) => path.posix.relative(userData, f));
}

describe("/privacy §3 and the desktop app's folders (#113)", () => {
  it("names the app data folder on both systems as userDataFolder makes it", () => {
    const intro = between("회원 정보는 회원 탈퇴", "계정을 삭제하면 다음과 같이 처리됩니다");
    const mac = userDataFolder("darwin", {}, "/Users/u/Library/Application Support");
    const win = userDataFolder("win32", { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "");
    expect(mac).toBe(`/Users/u/Library/Application Support/${APP_FOLDER}`);
    expect(win).toBe(`C:\\Users\\u\\AppData\\Local\\${APP_FOLDER}`);
    expect(intro).toContain(`앱 데이터 폴더(macOS는 ~/Library/Application Support/${APP_FOLDER}, Windows는 %LOCALAPPDATA%\\${APP_FOLDER})`);
  });

  it("lists every folder the app makes, the settings file and the backup work folders in the uninstall item", () => {
    const uninstall = bullet("앱 삭제");
    const folders = foldersMade();
    // Each by its whole name, so a rename to a prefix ("logs" to "log") fails here too.
    for (const folder of folders) expect(names(uninstall, path.posix.basename(folder)), folder).toBe(true);
    expect(folders).toEqual(["session-data", "logs", "data", `data/${SQLITE_TEMP_FOLDER}`, "tls"]);
    expect(uninstall).toContain(`데이터 폴더(data:`);
    expect(uninstall).toContain(`SQLite의 임시 폴더 ${SQLITE_TEMP_FOLDER})`);
    expect(uninstall).toContain(`설정 파일(${SETTINGS_FILE})`);
    expect(uninstall).toContain(`작업 폴더(${BACKUP_WORK_PREFIX}…)`);
    expect(uninstall).toContain("앱 데이터 폴더 전체를 직접 삭제해야 합니다");
  });

  it("states the log's file, size and count as log.ts rotates it", () => {
    const log = bullet("앱 로그");
    expect(LOG_MAX_BYTES).toBe(1024 * 1024);
    // The path as appPaths makes it, relative to the app data folder.
    const logFile = path.posix.relative(MAC_USER_DATA, appPaths(MAC_USER_DATA, path.posix).log);
    expect(path.posix.basename(logFile)).toBe(LOG_FILE);
    expect(log).toContain(`(앱 데이터 폴더의 ${logFile})`);
    expect(log).toContain(`로그 파일이 ${LOG_MAX_BYTES / (1024 * 1024)}MB가 되면`);
    expect(log).toContain(`최근 파일 ${LOG_FILES}개만 남기고`);
    expect(log).toContain(`이 ${LOG_FILES}개 파일에서 빠질 때까지`);
  });

  it("names the folders excluded from Time Machine, and the work folder's prefix", () => {
    const osBackup = bullet("운영체제의 백업");
    const excluded = timeMachineExclusions(appPaths("/U/BeerMockJudge", path.posix)).map((f) => path.posix.basename(f));
    expect(excluded).toEqual(["tls", "session-data"]);
    for (const folder of excluded) expect(osBackup).toContain(`(${folder})`);
    expect(bullet("백업 작업 폴더")).toContain(`이름이 ${BACKUP_WORK_PREFIX}로 시작`);
    expect(bullet("임시 파일이 만들어지는 곳")).toContain(`데이터 폴더 안의 ${SQLITE_TEMP_FOLDER} 폴더`);
  });
});
