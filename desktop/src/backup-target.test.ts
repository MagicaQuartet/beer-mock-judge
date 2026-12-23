// Where a backup may go (#111): the protected folders per OS, the refusal and
// its copy, the cloud-sync check, its refusal (D1') and the done message.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { backupDoneDetail, cloudSyncRefusal } from "./backup";
import { BACKUP_TARGET_REFUSED, backupTargetRefusal, backupTargets, cloudSyncFor, cloudSyncService, installFolder, type InstallLayout, protectedFolders, runningLayout } from "./backup-target";
import { type IdentityFs, insideByText, nodeIdentityFs } from "./folder-check";

const MAC: InstallLayout = {
  platform: "darwin",
  execPath: "/Applications/BeerMockJudge.app/Contents/MacOS/BeerMockJudge",
  resourcesPath: "/Applications/BeerMockJudge.app/Contents/Resources",
  serverDir: "/Applications/BeerMockJudge.app/Contents/Resources/server",
  userData: "/Users/me/Library/Application Support/BeerMockJudge",
  database: "/Users/me/Library/Application Support/BeerMockJudge/data/beer-mock-judge.db",
};

const WIN: InstallLayout = {
  platform: "win32",
  execPath: "C:\\Users\\김\\AppData\\Local\\Programs\\BeerMockJudge\\BeerMockJudge.exe",
  resourcesPath: "C:\\Users\\김\\AppData\\Local\\Programs\\BeerMockJudge\\resources",
  serverDir: "C:\\Users\\김\\AppData\\Local\\Programs\\BeerMockJudge\\resources\\server",
  userData: "C:\\Users\\김\\AppData\\Local\\BeerMockJudge",
  database: "C:\\Users\\김\\AppData\\Local\\BeerMockJudge\\data\\beer-mock-judge.db",
};

describe("protectedFolders", () => {
  it("packaged on macOS: the .app three levels above the executable, Resources, the server, userData and data/", () => {
    expect(protectedFolders(MAC, path.posix)).toEqual([
      "/Applications/BeerMockJudge.app",
      "/Applications/BeerMockJudge.app/Contents/Resources",
      "/Applications/BeerMockJudge.app/Contents/Resources/server",
      "/Users/me/Library/Application Support/BeerMockJudge",
      "/Users/me/Library/Application Support/BeerMockJudge/data",
    ]);
  });

  it("packaged on Windows: the executable's folder, resources, the server, userData and data\\", () => {
    expect(protectedFolders(WIN, path.win32)).toEqual([
      "C:\\Users\\김\\AppData\\Local\\Programs\\BeerMockJudge",
      "C:\\Users\\김\\AppData\\Local\\Programs\\BeerMockJudge\\resources",
      "C:\\Users\\김\\AppData\\Local\\Programs\\BeerMockJudge\\resources\\server",
      "C:\\Users\\김\\AppData\\Local\\BeerMockJudge",
      "C:\\Users\\김\\AppData\\Local\\BeerMockJudge\\data",
    ]);
  });

  it("unpackaged: npm Electron's .app or folder, and the repo's dist/server", () => {
    const mac = protectedFolders(
      {
        ...MAC,
        execPath: "/r/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
        resourcesPath: "/r/desktop/node_modules/electron/dist/Electron.app/Contents/Resources",
        serverDir: "/r/dist/server",
      },
      path.posix,
    );
    expect(mac.slice(0, 3)).toEqual(["/r/desktop/node_modules/electron/dist/Electron.app", "/r/desktop/node_modules/electron/dist/Electron.app/Contents/Resources", "/r/dist/server"]);
    const win = protectedFolders(
      { ...WIN, execPath: "C:\\r\\desktop\\node_modules\\electron\\dist\\electron.exe", resourcesPath: "C:\\r\\desktop\\node_modules\\electron\\dist\\resources", serverDir: "C:\\r\\dist\\server" },
      path.win32,
    );
    expect(win.slice(0, 3)).toEqual(["C:\\r\\desktop\\node_modules\\electron\\dist", "C:\\r\\desktop\\node_modules\\electron\\dist\\resources", "C:\\r\\dist\\server"]);
  });

  it("never takes a wide folder for the macOS install folder when the executable isn't in a .app", () => {
    expect(installFolder("darwin", "/usr/local/bin/electron", path.posix)).toBe("/usr/local/bin");
    expect(installFolder("darwin", "/Apps/X/Contents/MacOS/X", path.posix)).toBe("/Apps/X/Contents/MacOS");
    expect(installFolder("darwin", "/Apps/X.APP/Contents/MacOS/X", path.posix)).toBe("/Apps/X.APP");
    expect(installFolder("linux", "/opt/x/beer", path.posix)).toBe("/opt/x");
  });
});

/** A fake where each listed folder (and every folder above it) exists with its own identity. */
function existing(folders: readonly string[], p: path.PlatformPath): IdentityFs {
  const ids = new Map<string, number>();
  for (const folder of folders) {
    for (let at = folder; !ids.has(at); at = p.dirname(at)) ids.set(at, ids.size + 1);
  }
  const lookup = (at: string) => {
    const id = ids.get(at);
    if (id === undefined) throw Object.assign(new Error(at), { code: "ENOENT" });
    return id;
  };
  return { stat: (at) => ({ dev: BigInt(1), ino: BigInt(lookup(at)) }), realpath: (at) => (lookup(at), at) };
}

describe("backupTargetRefusal", () => {
  it("refuses a target inside each protected folder, naming it, and says why and where to save instead", () => {
    for (const [layout, p, elsewhere] of [
      [MAC, path.posix, "/Users/me/Downloads"],
      [WIN, path.win32, "C:\\Users\\김\\Downloads"],
    ] as const) {
      const roots = protectedFolders(layout, p);
      const fs = existing([...roots.map((root) => p.join(root, "sub")), elsewhere], p);
      for (const root of roots) {
        // Named after the first protected folder holding it (the install folder holds resources and the server).
        const named = roots.find((r) => insideByText(root, r, p));
        expect(backupTargetRefusal(p.join(root, "backup.db"), roots, fs, p), root).toEqual({
          message: BACKUP_TARGET_REFUSED,
          detail:
            `고른 폴더가 맥주 모의 심사의 설치 폴더나 앱 데이터 폴더 안에 있습니다(${named}). ` +
            "설치 폴더 안의 파일은 앱을 업데이트하거나 다시 설치할 때 지워지고, 앱 데이터 폴더 안의 사본은 원본과 같은 곳에 있어 원본과 함께 잃을 수 있습니다. " +
            "다운로드 폴더처럼 앱 밖의 폴더를 골라 다시 백업해 주세요.",
          overlap: { kind: "inside", root: named },
        });
        expect(backupTargetRefusal(p.join(root, "sub", "backup.db"), roots, fs, p), root).not.toBeNull();
      }
      expect(backupTargetRefusal(p.join(elsewhere, "backup.db"), roots, fs, p)).toBeNull();
    }
    expect(BACKUP_TARGET_REFUSED).toBe("백업 파일을 이 폴더에 저장할 수 없습니다.");
  });

  it("backupTargets: the running app's layout from its process and paths, checked against its protected folders", () => {
    // As main.ts passes them: `process` and AppPaths carry more than the layout reads.
    const proc = { platform: "win32" as const, execPath: WIN.execPath, resourcesPath: WIN.resourcesPath, pid: 1 };
    const paths = { userData: WIN.userData, database: WIN.database, log: `${WIN.userData}\\logs\\main.log` };
    const layout = runningLayout(proc, WIN.serverDir, paths);
    expect(layout).toEqual(WIN);
    const fs = existing([...protectedFolders(WIN, path.win32), "C:\\Users\\김\\Downloads"], path.win32);
    const targets = backupTargets(layout, fs, path.win32);
    expect(targets.folders).toEqual(protectedFolders(WIN, path.win32));
    expect(targets.refusal(`${WIN.userData}\\data\\b.db`)?.overlap).toEqual({ kind: "inside", root: WIN.userData });
    expect(targets.refusal(`${WIN.serverDir}\\b.db`)?.overlap).toEqual({ kind: "inside", root: "C:\\Users\\김\\AppData\\Local\\Programs\\BeerMockJudge" });
    expect(targets.refusal("C:\\Users\\김\\Downloads\\b.db")).toBeNull();
  });

  it("refuses, saying it couldn't check, when the chosen folder can't be resolved", () => {
    const roots = protectedFolders(MAC, path.posix);
    const fs = existing(roots, path.posix);
    expect(backupTargetRefusal("/Users/me/Gone/backup.db", roots, fs, path.posix)).toEqual({
      message: "백업 파일을 이 폴더에 저장할 수 없습니다.",
      detail:
        "고른 폴더가 맥주 모의 심사의 설치 폴더나 앱 데이터 폴더와 겹치는지 확인하지 못했습니다(ENOENT: /Users/me/Gone). " +
        "다운로드 폴더처럼 다른 폴더를 골라 다시 백업해 주세요.",
      overlap: { kind: "unchecked", path: "/Users/me/Gone", code: "ENOENT" },
    });
  });

  describe.skipIf(process.platform === "win32")("on the real file system", () => {
    let dir: string;
    let layout: InstallLayout;

    beforeAll(() => {
      dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "beer-mock-judge-target-")));
      const app = path.join(dir, "Applications", "BeerMockJudge.app");
      const userData = path.join(dir, "Application Support", "BeerMockJudge");
      layout = {
        platform: "darwin",
        execPath: path.join(app, "Contents", "MacOS", "BeerMockJudge"),
        resourcesPath: path.join(app, "Contents", "Resources"),
        serverDir: path.join(app, "Contents", "Resources", "server"),
        userData,
        database: path.join(userData, "data", "beer-mock-judge.db"),
      };
      for (const folder of [path.join(app, "Contents", "MacOS"), path.join(layout.serverDir, "public"), path.join(userData, "data"), path.join(userData, "tls"), `${userData}2`, path.join(dir, "Downloads")]) {
        mkdirSync(folder, { recursive: true });
      }
      symlinkSync(path.join(layout.serverDir, "public"), path.join(dir, "Downloads", "public-link"));
      symlinkSync(app, path.join(dir, "Downloads", "app-link"));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it("refuses every protected folder and the folders below them, and passes Downloads and a prefix sibling", () => {
      const roots = protectedFolders(layout);
      for (const root of roots) expect(backupTargetRefusal(path.join(root, "b.db"), roots, nodeIdentityFs), root).not.toBeNull();
      expect(backupTargetRefusal(path.join(layout.userData, "tls", "b.db"), roots, nodeIdentityFs)).not.toBeNull();
      expect(backupTargetRefusal(path.join(layout.serverDir, "public", "b.db"), roots, nodeIdentityFs)).not.toBeNull();
      expect(backupTargetRefusal(path.join(dir, "Downloads", "b.db"), roots, nodeIdentityFs)).toBeNull();
      expect(backupTargetRefusal(path.join(`${layout.userData}2`, "b.db"), roots, nodeIdentityFs)).toBeNull();
    });

    it("refuses a link in Downloads that leads into the server's public folder, and a path through a linked ancestor", () => {
      const roots = protectedFolders(layout);
      expect(backupTargetRefusal(path.join(dir, "Downloads", "public-link", "b.db"), roots, nodeIdentityFs)?.detail).toContain(`(${path.join(dir, "Applications", "BeerMockJudge.app")})`);
      expect(backupTargetRefusal(path.join(dir, "Downloads", "app-link", "Contents", "b.db"), roots, nodeIdentityFs)).not.toBeNull();
    });
  });
});

describe("cloudSyncService", () => {
  it("names iCloud Drive, the macOS CloudStorage providers, OneDrive, Dropbox and Google Drive, in any letter case", () => {
    const cases: Array<[string, string]> = [
      ["/Users/me/Library/Mobile Documents/com~apple~CloudDocs/백업", "iCloud Drive"],
      ["/Users/me/library/mobile documents/iCloud~md~obsidian/Documents", "iCloud Drive"],
      ["/Users/me/Library/CloudStorage/OneDrive-Personal/문서", "OneDrive"],
      ["/Users/me/Library/CloudStorage/GoogleDrive-me@example.com/내 드라이브", "Google Drive"],
      ["/Users/me/Library/CloudStorage/Dropbox", "Dropbox"],
      ["/Users/me/Library/CloudStorage/Box-Box", "클라우드 저장소"],
      ["/Users/me/Dropbox (Personal)/x", "Dropbox"],
      ["/Users/me/Google Drive/My Drive", "Google Drive"],
      ["C:\\Users\\김\\OneDrive\\문서", "OneDrive"],
      ["C:\\Users\\김\\OneDrive - Contoso\\Documents", "OneDrive"],
      ["c:\\users\\김\\onedrive\\바탕 화면", "OneDrive"],
      ["C:\\Users\\김\\Dropbox\\backups", "Dropbox"],
      ["C:\\Users\\김\\iCloudDrive\\backups", "iCloud Drive"],
      ["G:\\내 드라이브\\backups", "Google Drive"],
      ["G:\\My Drive", "Google Drive"],
      ["G:\\Shared drives\\club", "Google Drive"],
    ];
    for (const [folder, service] of cases) expect(cloudSyncService([folder]), folder).toBe(service);
    // Korean folder names as macOS may hand them back (NFD).
    expect(cloudSyncService(["G:\\내 드라이브".normalize("NFD")])).toBe("Google Drive");
  });

  it("returns null for folders with no sign of a sync, including Documents and Desktop", () => {
    for (const folder of ["/Users/me/Downloads", "/Users/me/Documents", "/Users/me/Desktop", "/Users/me/Library/CloudStorageOld", "/Users/me/Dropboxes", "C:\\Users\\김\\Downloads", "D:\\backups", "C:\\Users\\김\\Documents\\My Drives"]) {
      expect(cloudSyncService([folder]), folder).toBeNull();
    }
  });

  it("checks the real path too: a link or junction into a synced folder", () => {
    const fs = { realpath: (at: string) => (at === "/Users/me/Downloads/sync" ? "/Users/me/Library/Mobile Documents/com~apple~CloudDocs" : at) };
    expect(cloudSyncFor("/Users/me/Downloads/sync/b.db", fs, path.posix)).toBe("iCloud Drive");
    expect(cloudSyncFor("/Users/me/Downloads/b.db", fs, path.posix)).toBeNull();
    const winFs = { realpath: (at: string) => (at === "C:\\Users\\김\\Documents" ? "C:\\Users\\김\\OneDrive\\Documents" : at) };
    expect(cloudSyncFor("C:\\Users\\김\\Documents\\b.db", winFs, path.win32)).toBe("OneDrive");
    // A real path that can't be read leaves the chosen one.
    const failing = {
      realpath: (): string => {
        throw Object.assign(new Error("x"), { code: "EIO" });
      },
    };
    expect(cloudSyncFor("C:\\Users\\김\\OneDrive\\b.db", failing, path.win32)).toBe("OneDrive");
    expect(cloudSyncFor("C:\\Users\\김\\Downloads\\b.db", failing, path.win32)).toBeNull();
  });
});

describe("cloudSyncRefusal", () => {
  // D1' (2026-12-23): refused, not asked. One button, so no answer writes; it says why and where instead.
  it("refuses before anything is written, says why in plain words and where to save instead, with no way to save there anyway", () => {
    const refusal = cloudSyncRefusal("OneDrive");
    expect(refusal).toEqual({
      type: "warning",
      message: "고른 폴더가 OneDrive 동기화 폴더로 보여 백업 파일을 저장하지 않았습니다.",
      detail:
        "백업 파일에는 모든 회원의 계정(비밀번호 해시 포함)과 심사 기록이 들어 있습니다. 이 폴더에 저장하면 이 파일이 OneDrive에 올라가, 회원 정보를 그 클라우드 서비스(서버가 외국에 있을 수 있습니다)에 맡기게 됩니다. " +
        "회원에게는 앱이 회원 정보를 클라우드 서비스에 맡기지 않는다고 안내되어 있어(개인정보 처리방침 3항과 4항) 앱은 동기화되는 폴더에 백업하지 않습니다. " +
        "동기화되지 않는 폴더(예: 다운로드 폴더)나 외장 드라이브를 골라 다시 백업해 주세요.",
      buttons: ["확인"],
    });
    // The confirmation it replaces offered "그래도 저장"; nothing here may offer to save anyway.
    expect(JSON.stringify(refusal)).not.toMatch(/그래도|저장할까요|계속/);
  });
});

describe("backupDoneDetail", () => {
  // A folder refused before the stop can only look synced here if it changed while the server stopped.
  it("for a synced folder: every member's data, leaving this computer for the service, to move it, and to remove what was uploaded", () => {
    expect(backupDoneDetail("OneDrive")).toBe(
      [
        "저장한 폴더가 OneDrive 동기화 폴더로 보입니다. 백업 파일에는 모든 회원의 계정(비밀번호 해시 포함)과 심사 기록이 들어 있습니다. 이 파일도 이 컴퓨터를 떠나 OneDrive에 올라갑니다.",
        "회원에게는 앱이 회원 정보를 클라우드 서비스에 맡기지 않는다고 안내되어 있어(개인정보 처리방침 3항과 4항) 바로 동기화되지 않는 폴더(예: 다운로드 폴더)나 외장 드라이브로 옮기세요. " +
          "옮긴 뒤에는 OneDrive의 휴지통과 이전 버전에 남은 사본도 지우세요. 지울 수 없는 사본은 OneDrive의 보관 기간 동안 남습니다.",
        "다른 사람에게 주지 말고 안전한 곳에 보관하세요. 이 파일은 맥주 모의 심사가 관리하거나 삭제하지 않으며, 필요 없어지면 직접 삭제해야 합니다.",
      ].join("\n\n"),
    );
    // Never leaves keeping the upload to the operator's wish, and gives no fixed number of days.
    expect(backupDoneDetail("OneDrive")).not.toMatch(/원하지 않으면|[0-9]+일/);
  });

  it("otherwise never says the copy stays on this computer: a synced folder the app can't see takes it along, with the same steps", () => {
    const detail = backupDoneDetail(null);
    expect(detail).toBe(
      [
        "백업 파일에는 모든 회원의 계정(비밀번호 해시 포함)과 심사 기록이 들어 있습니다. " +
          "다른 사람에게 주지 말고 안전한 곳에 보관하세요. 이 파일은 맥주 모의 심사가 관리하거나 삭제하지 않으며, 필요 없어지면 직접 삭제해야 합니다.",
        "저장한 폴더가 iCloud나 OneDrive 같은 클라우드와 동기화된다면(macOS의 데스크톱과 문서 폴더를 iCloud에 동기화하는 경우 등, 앱이 알아보지 못하는 동기화) 이 파일도 그 클라우드에 올라갑니다. " +
          "그렇다면 회원에게는 앱이 회원 정보를 클라우드 서비스에 맡기지 않는다고 안내되어 있어(개인정보 처리방침 3항과 4항) 바로 동기화되지 않는 폴더(예: 다운로드 폴더)나 외장 드라이브로 옮기고, 그 클라우드 서비스의 휴지통과 이전 버전에 남은 사본도 지우세요.",
      ].join("\n\n"),
    );
    expect(detail).not.toMatch(/이 컴퓨터에(만)? (남|있)/);
  });
});
