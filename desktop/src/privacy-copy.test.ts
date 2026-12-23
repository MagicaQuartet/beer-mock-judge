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
const source = readFileSync(PAGE, "utf8");

/** The text of the §3 bullet that starts with `label`, JSX and line breaks flattened. */
function bullet(label: string): string {
  const start = source.indexOf(`${label}:`);
  expect(start, `${label} bullet`).toBeGreaterThan(-1);
  const end = source.indexOf("</li>", start);
  return flatten(source.slice(start, end));
}

function flatten(jsx: string): string {
  return jsx
    .replace(/\{" "\}/g, " ")
    .replace(/<\/?code>/g, "")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/** The folders `prepareFolders` makes, relative to the app folder, with "/" separators. */
function foldersMade(): string[] {
  const userData = "/Users/u/Library/Application Support/BeerMockJudge";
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
  it("names the app folder on both systems as userDataFolder makes it", () => {
    const intro = flatten(source.slice(source.indexOf("회원 정보는 회원 탈퇴"), source.indexOf("계정을 삭제하면 다음과 같이")));
    const mac = userDataFolder("darwin", {}, "/Users/u/Library/Application Support");
    const win = userDataFolder("win32", { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "");
    expect(mac).toBe(`/Users/u/Library/Application Support/${APP_FOLDER}`);
    expect(win).toBe(`C:\\Users\\u\\AppData\\Local\\${APP_FOLDER}`);
    expect(intro).toContain(`macOS는 ~/Library/Application Support/${APP_FOLDER}, Windows는 %LOCALAPPDATA%\\${APP_FOLDER}`);
  });

  it("lists every folder the app makes, the settings file and the backup work folders in the uninstall item", () => {
    const uninstall = bullet("앱 삭제");
    const folders = foldersMade();
    expect(folders).toEqual(["session-data", "logs", "data", `data/${SQLITE_TEMP_FOLDER}`, "tls"]);
    for (const folder of folders) expect(uninstall).toContain(path.posix.basename(folder));
    expect(uninstall).toContain(`데이터 폴더(data:`);
    expect(uninstall).toContain(`SQLite의 임시 폴더 ${SQLITE_TEMP_FOLDER}`);
    expect(uninstall).toContain(`설정 파일(${SETTINGS_FILE})`);
    expect(uninstall).toContain(`작업 폴더(${BACKUP_WORK_PREFIX}…)`);
    expect(uninstall).toContain("앱 폴더 전체를 직접 삭제해야 합니다");
  });

  it("states the log's file, size and count as log.ts rotates it", () => {
    const log = bullet("앱 로그");
    expect(LOG_MAX_BYTES).toBe(1024 * 1024);
    expect(log).toContain(`logs/${LOG_FILE}`);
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
