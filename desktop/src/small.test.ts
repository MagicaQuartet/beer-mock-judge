// Ports, settings, paths, the log, backup and the menu.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BACKUP_EXISTS, BACKUP_STOP_DETAIL, BACKUP_STOP_MESSAGE, backupFileName, backupRefusal, journalFiles } from "./backup";
import { PORT_MAX, PORT_MIN, PORT_TRIES } from "./constants";
import { createRotatingLog, homeRedactor, rotatedName } from "./log";
import { menuTemplate } from "./menu";
import { statusPage } from "./pages";
import { appPaths, earlierCookieFiles, prepareFolders, removeEarlierCookies, timeMachineExclusions, userDataFolder } from "./paths";
import { isAppPort, portCandidates, randomAppPort } from "./ports";
import {
  pageToShow,
  type PageWindow,
  RELOAD_BUTTONS,
  RELOAD_CANCEL,
  RELOAD_DETAIL,
  RELOAD_MESSAGE,
  RELOAD_PROCEED,
  RENDERER_CRASH_RELOADS,
  RENDERER_CRASH_WINDOW_MS,
  RENDERER_GONE_HINT,
  RENDERER_GONE_MESSAGE,
  RendererCrashes,
  STARTING_MESSAGE,
  WindowPages,
} from "./recovery";
import { loadSettings, parseSettings } from "./settings";

describe("ports (D4)", () => {
  it("picks the default in 10000–32767, below every OS's ephemeral range", () => {
    expect([PORT_MIN, PORT_MAX]).toEqual([10000, 32767]);
    expect(randomAppPort(() => 0)).toBe(10000);
    expect(randomAppPort(() => 0.999999999)).toBe(32767);
    for (let i = 0; i < 100; i++) expect(isAppPort(randomAppPort())).toBe(true);
  });

  it("tries the default and the next nine, wrapping inside the range", () => {
    expect(PORT_TRIES).toBe(10);
    expect(portCandidates(20000)).toEqual([20000, 20001, 20002, 20003, 20004, 20005, 20006, 20007, 20008, 20009]);
    expect(portCandidates(32766, 4)).toEqual([32766, 32767, 10000, 10001]);
    expect(() => portCandidates(9999)).toThrow();
    expect(() => portCandidates(49152)).toThrow();
  });
});

describe("settings", () => {
  it("reads a valid file and refuses anything else", () => {
    expect(parseSettings('{"version":1,"port":20000}')).toEqual({ version: 1, port: 20000 });
    for (const bad of [null, "", "{", "[]", '{"version":2,"port":20000}', '{"version":1,"port":3000}', '{"version":1,"port":"20000"}']) {
      expect(parseSettings(bad), String(bad)).toBeNull();
    }
  });

  it("keeps a persisted port, and writes a new one only when missing or damaged", () => {
    const writes: string[] = [];
    const io = (text: string | null) => ({ readText: () => text, writeText: (_f: string, t: string) => void writes.push(t) });
    expect(loadSettings("s.json", io('{"version":1,"port":21000}'), () => 0.5)).toEqual({ version: 1, port: 21000 });
    expect(writes).toEqual([]);
    expect(loadSettings("s.json", io("garbage"), () => 0)).toEqual({ version: 1, port: 10000 });
    expect(JSON.parse(writes[0])).toEqual({ version: 1, port: 10000 });
  });
});

describe("paths (§5)", () => {
  it("uses ~/Library/Application Support/BeerMockJudge on macOS", () => {
    expect(userDataFolder("darwin", {}, "/Users/me/Library/Application Support")).toBe("/Users/me/Library/Application Support/BeerMockJudge");
  });

  it("uses Local AppData on Windows, never the roaming folder, and refuses one without a drive", () => {
    expect(userDataFolder("win32", { LOCALAPPDATA: "C:\\Users\\김\\AppData\\Local", APPDATA: "C:\\Users\\김\\AppData\\Roaming" }, "C:\\Users\\김\\AppData\\Roaming")).toBe(
      "C:\\Users\\김\\AppData\\Local\\BeerMockJudge",
    );
    for (const bad of [undefined, "", "\\AppData\\Local", "AppData", "\\\\server\\share\\x"]) {
      expect(() => userDataFolder("win32", { LOCALAPPDATA: bad }, "C:\\x")).toThrow();
    }
  });

  it("lays out data/ (with SQLite's temporary folder), tls/, Chromium's session-data/ and logs/ beside settings.json", () => {
    expect(appPaths("/u/BeerMockJudge", path.posix)).toEqual({
      userData: "/u/BeerMockJudge",
      data: "/u/BeerMockJudge/data",
      database: "/u/BeerMockJudge/data/beer-mock-judge.db",
      sqliteTemp: "/u/BeerMockJudge/data/sqlite-tmp",
      tls: "/u/BeerMockJudge/tls",
      sessionData: "/u/BeerMockJudge/session-data",
      logs: "/u/BeerMockJudge/logs",
      log: "/u/BeerMockJudge/logs/main.log",
      settings: "/u/BeerMockJudge/settings.json",
    });
  });

  // macOS's Chromium keeps the cookie database at its profile folder's top, not in Network/ (CI run
  // 51006799031), so the whole of sessionData is excluded, never a folder inside it.
  it("excludes the certificate folder and Chromium's session-data/ (the session cookie) from Time Machine", () => {
    const paths = appPaths("/u/BeerMockJudge", path.posix);
    expect(timeMachineExclusions(paths)).toEqual(["/u/BeerMockJudge/tls", "/u/BeerMockJudge/session-data"]);
  });
});

describe("removeEarlierCookies", () => {
  it("names the cookie database and its journal in userData and userData/Network, on macOS and Windows", () => {
    expect(earlierCookieFiles("/u/BeerMockJudge", path.posix).sort()).toEqual(
      ["/u/BeerMockJudge/Cookies", "/u/BeerMockJudge/Cookies-journal", "/u/BeerMockJudge/Network/Cookies", "/u/BeerMockJudge/Network/Cookies-journal"].sort(),
    );
    expect(earlierCookieFiles("C:\\Users\\김\\AppData\\Local\\BeerMockJudge", path.win32).sort()).toEqual(
      [
        "C:\\Users\\김\\AppData\\Local\\BeerMockJudge\\Cookies",
        "C:\\Users\\김\\AppData\\Local\\BeerMockJudge\\Cookies-journal",
        "C:\\Users\\김\\AppData\\Local\\BeerMockJudge\\Network\\Cookies",
        "C:\\Users\\김\\AppData\\Local\\BeerMockJudge\\Network\\Cookies-journal",
      ].sort(),
    );
  });

  /** A userData with an earlier version's cookie files and the files around them that must stay. */
  const earlierInstall = () => {
    const paths = appPaths(path.join(mkdtempSync(path.join(os.tmpdir(), "beer-mock-judge-cookies-")), "BeerMockJudge"));
    const kept = [
      paths.database,
      path.join(paths.userData, "Local Storage", "leveldb", "CURRENT"),
      path.join(paths.userData, "Network", "NetworkDataMigrated"),
      path.join(paths.userData, "Cookies-wal"),
      path.join(paths.userData, "settings.json"),
      // Today's cookie database, in session-data/ (macOS) and its Network/ (Windows).
      path.join(paths.sessionData, "Cookies"),
      path.join(paths.sessionData, "Cookies-journal"),
      path.join(paths.sessionData, "Network", "Cookies"),
    ];
    for (const file of [...earlierCookieFiles(paths.userData), ...kept]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "x");
    }
    return { paths, kept };
  };

  it("removes those four files and nothing else, today's cookies in session-data/ included", () => {
    const { paths, kept } = earlierInstall();
    const result = removeEarlierCookies(paths.userData, fs);
    expect(result.removed.sort()).toEqual(earlierCookieFiles(paths.userData).sort());
    expect(result.failed).toEqual([]);
    for (const file of earlierCookieFiles(paths.userData)) expect(existsSync(file), file).toBe(false);
    for (const file of kept) expect(existsSync(file), file).toBe(true);
    expect(readdirSync(path.join(paths.userData, "Network"))).toEqual(["NetworkDataMigrated"]);
  });

  it("does nothing, and reports nothing, where there is nothing to remove (a new install, a second launch)", () => {
    const missing = path.join(mkdtempSync(path.join(os.tmpdir(), "beer-mock-judge-cookies-")), "BeerMockJudge");
    expect(removeEarlierCookies(missing, fs)).toEqual({ removed: [], failed: [] });
    const { paths } = earlierInstall();
    removeEarlierCookies(paths.userData, fs);
    expect(removeEarlierCookies(paths.userData, fs)).toEqual({ removed: [], failed: [] });
  });

  it("leaves a folder of that name, with what is in it, and reports it", () => {
    const { paths } = earlierInstall();
    const folder = path.join(paths.userData, "Cookies");
    fs.rmSync(folder);
    mkdirSync(folder);
    writeFileSync(path.join(folder, "inside"), "x");
    const result = removeEarlierCookies(paths.userData, fs);
    expect(result.failed).toEqual([{ file: folder, code: "ENOTFILE" }]);
    expect(result.removed).not.toContain(folder);
    expect(existsSync(path.join(folder, "inside"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("leaves a link of that name and what it points to, and reports it", () => {
    const { paths } = earlierInstall();
    const target = path.join(path.dirname(paths.userData), "elsewhere");
    writeFileSync(target, "x");
    const link = path.join(paths.userData, "Cookies");
    fs.rmSync(link);
    symlinkSync(target, link);
    const result = removeEarlierCookies(paths.userData, fs);
    expect(result.failed).toEqual([{ file: link, code: "ENOTFILE" }]);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(true);
  });

  it("reports a file it can't remove with the error's code, and goes on with the others", () => {
    const files = earlierCookieFiles("/u/BeerMockJudge", path.posix);
    const unlinked: string[] = [];
    const fake = {
      lstatSync: () => ({ isFile: () => true }),
      unlinkSync: (file: string) => {
        if (file === files[0]) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        unlinked.push(file);
      },
    };
    const result = removeEarlierCookies("/u/BeerMockJudge", fake, path.posix);
    expect(result.failed).toEqual([{ file: files[0], code: "EBUSY" }]);
    expect(result.removed).toEqual(files.slice(1));
    expect(unlinked).toEqual(files.slice(1));
  });

  it("takes a missing folder on the way (ENOTDIR: a file named Network) as nothing to remove", () => {
    const { paths } = earlierInstall();
    fs.rmSync(path.join(paths.userData, "Network"), { recursive: true });
    writeFileSync(path.join(paths.userData, "Network"), "x");
    const result = removeEarlierCookies(paths.userData, fs);
    expect(result.failed).toEqual([]);
    expect(result.removed.sort()).toEqual([path.join(paths.userData, "Cookies"), path.join(paths.userData, "Cookies-journal")].sort());
  });
});

describe("prepareFolders", () => {
  /** A FolderFs that records what it is asked to do. */
  const recorder = () => {
    const calls: string[] = [];
    const fake = {
      mkdirSync: (folder: string, options: { recursive: true; mode: number }) => void calls.push(`mkdir ${folder} ${options.mode.toString(8)}`),
      lstatSync: () => ({ isDirectory: () => true }),
      chmodSync: (folder: string, mode: number) => void calls.push(`chmod ${folder} ${mode.toString(8)}`),
    };
    return { calls, fake };
  };

  // SQLite skips a SQLITE_TMPDIR that is missing or that it can't write, and falls back to
  // /var/tmp without a word, so the folder is made, owner-only, before every fork.
  // Chromium writes the session cookie in session-data/, so it is made owner-only before `ready` too.
  it("makes userData, session-data/, logs/, data/, SQLite's temporary folder and tls/, each 0700, on macOS and Linux", () => {
    const paths = appPaths("/u/BeerMockJudge", path.posix);
    for (const platform of ["darwin", "linux"] as const) {
      const { calls, fake } = recorder();
      prepareFolders(paths, fake, platform);
      expect(calls).toEqual(
        [paths.userData, paths.sessionData, paths.logs, paths.data, paths.sqliteTemp, paths.tls].flatMap((folder) => [`mkdir ${folder} 700`, `chmod ${folder} 700`]),
      );
    }
  });

  it("makes the same folders on Windows, where modes mean nothing", () => {
    const paths = appPaths("C:\\Users\\김\\AppData\\Local\\BeerMockJudge", path.win32);
    const { calls, fake } = recorder();
    prepareFolders(paths, fake, "win32");
    expect(calls).toEqual([paths.userData, paths.sessionData, paths.logs, paths.data, paths.sqliteTemp, paths.tls].map((folder) => `mkdir ${folder} 700`));
  });

  it.skipIf(process.platform === "win32")("leaves SQLite's temporary folder and session-data/ 0700 on disk, even ones made wider before", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "beer-mock-judge-folders-"));
    const paths = appPaths(path.join(root, "BeerMockJudge"));
    for (const folder of [paths.sqliteTemp, paths.sessionData]) {
      fs.mkdirSync(folder, { recursive: true, mode: 0o777 });
      fs.chmodSync(folder, 0o777);
    }
    prepareFolders(paths, fs, process.platform);
    for (const folder of [paths.userData, paths.sessionData, paths.data, paths.sqliteTemp, paths.tls, paths.logs]) {
      expect(fs.statSync(folder).mode & 0o777, folder).toBe(0o700);
    }
  });
});

describe("the rotating log", () => {
  it("rotates at the size limit and keeps three files", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "beer-mock-judge-log-"));
    const file = path.join(dir, "main.log");
    const log = createRotatingLog(file, fs, 100, 3);
    for (let i = 0; i < 12; i++) log.write(`${String(i).padStart(2, "0")}${"x".repeat(37)}\n`);
    expect(readdirSync(dir).sort()).toEqual(["main.1.log", "main.2.log", "main.log"]);
    expect(readFileSync(file, "utf8")).toContain("11");
    expect(readFileSync(rotatedName(file, 2), "utf8")).not.toContain("00x");
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("never throws", () => {
    const log = createRotatingLog("/nonexistent/folder/main.log", fs);
    expect(() => log.write("x\n")).not.toThrow();
  });

  it("names rotated files main.1.log, main.2.log", () => {
    expect(rotatedName("/l/main.log", 0)).toBe("/l/main.log");
    expect(rotatedName("/l/main.log", 2)).toBe("/l/main.2.log");
  });

  it("writes every line through the redaction, and rotates by the size written", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "beer-mock-judge-log-"));
    const file = path.join(dir, "main.log");
    const home = `/Users/${"a".repeat(60)}`;
    const log = createRotatingLog(file, fs, 100, 3, homeRedactor(home, "darwin"));
    // 84 bytes each as given, 18 as written: three fit in 100 bytes only once redacted.
    for (let i = 0; i < 3; i++) log.write(`${i} ${home}/logs/main.log\n`);
    expect(readdirSync(dir)).toEqual(["main.log"]);
    expect(readFileSync(file, "utf8")).toBe("0 ~/logs/main.log\n1 ~/logs/main.log\n2 ~/logs/main.log\n");
  });
});

describe("homeRedactor", () => {
  it("replaces the home folder with ~ on macOS and Linux, everywhere in a line, only where its name ends", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const redact = homeRedactor("/Users/ann", platform);
      expect(redact("open '/Users/ann/Library/Application Support/BeerMockJudge/data/x.db'")).toBe("open '~/Library/Application Support/BeerMockJudge/data/x.db'");
      expect(redact("/Users/ann/a and /Users/ann/b")).toBe("~/a and ~/b");
      expect(redact("DATABASE_URL=file:/Users/ann/x.db, HOME=/Users/ann")).toBe("DATABASE_URL=file:~/x.db, HOME=~");
      expect(redact('{"home":"/Users/ann","log":"/Users/ann/logs"}')).toBe('{"home":"~","log":"~/logs"}');
      expect(redact("(/Users/ann) [/Users/ann]: /Users/ann; /Users/ann\n")).toBe("(~) [~]: ~; ~\n");
      expect(redact("//Users//ann/x")).toBe("~/x");
      // A Korean particle right after the path (src/lib/standalone/tls.ts), and a sentence's full stop.
      expect(redact("BJCP_TLS_DIR 위의 폴더 /Users/ann은(는) 그룹이나 다른 사용자도 쓸 수 있습니다(sticky 비트 없이).")).toBe(
        "BJCP_TLS_DIR 위의 폴더 ~은(는) 그룹이나 다른 사용자도 쓸 수 있습니다(sticky 비트 없이).",
      );
      expect(redact("BJCP_TLS_DIR 위의 /Users/ann은(는) 다른 사용자의 폴더나 링크라")).toBe("BJCP_TLS_DIR 위의 ~은(는) 다른 사용자의 폴더나 링크라");
      expect(redact("/Users/ann에 있는 /Users/ann의 폴더")).toBe("~에 있는 ~의 폴더");
      expect(redact("/Users/ann.")).toBe("~.");
      expect(redact("홈 폴더는 /Users/ann. 다음 줄\n/Users/ann...\n(/Users/ann.)")).toBe("홈 폴더는 ~. 다음 줄\n~...\n(~.)");
      // Another folder that starts with the same name, or with the same letters in another case, stays.
      for (const other of [
        "/Users/anna/x",
        "/Users/ann.bak/x",
        "/Users/ann.bak",
        "/Users/ann.x.",
        "/Users/ann-2",
        "/Users/ANN/x",
        "/users/ann/x",
        "\\Users\\ann\\x",
        "/Users/an/x",
        "Users/annx",
        "/Users/anna은(는)",
      ]) {
        expect(redact(other), other).toBe(other);
      }
      expect(redact("/Users/anna/x /Users/ann/y")).toBe("/Users/anna/x ~/y");
    }
    expect(homeRedactor("/home/ann/", "linux")("/home/ann/x")).toBe("~/x");
  });

  it("on Windows ignores letter case, takes \\ and / alike, and matches a JSON-escaped path", () => {
    const redact = homeRedactor("C:\\Users\\Ann", "win32");
    expect(redact("C:\\Users\\Ann\\AppData\\Local\\BeerMockJudge\\logs\\main.log")).toBe("~\\AppData\\Local\\BeerMockJudge\\logs\\main.log");
    expect(redact("c:\\users\\ANN\\x")).toBe("~\\x");
    expect(redact("C:/Users/Ann/x and C:\\Users/ann")).toBe("~/x and ~");
    expect(redact('{"file":"C:\\\\Users\\\\Ann\\\\AppData\\\\x.db"}')).toBe('{"file":"~\\\\AppData\\\\x.db"}');
    expect(redact("file:C:\\Users\\Ann\\x.db; C:\\Users\\Ann\\y")).toBe("file:~\\x.db; ~\\y");
    expect(redact("BJCP_TLS_DIR 위의 C:\\Users\\ann은(는) 다른 사용자의 폴더나 링크라 C:\\Users\\Ann.")).toBe("BJCP_TLS_DIR 위의 ~은(는) 다른 사용자의 폴더나 링크라 ~.");
    for (const other of ["C:\\Users\\Anna\\x", "C:\\Users\\Ann.old", "D:\\Users\\Ann\\x", "C:\\Users\\An", "C:\\Users\\Anna은(는)"]) {
      expect(redact(other), other).toBe(other);
    }
    expect(homeRedactor("C:\\Users\\김\\", "win32")("C:\\Users\\김\\AppData")).toBe("~\\AppData");
    expect(homeRedactor("\\\\server\\homes\\ann", "win32")("\\\\SERVER\\homes\\ann\\x")).toBe("~\\x");
  });

  // A root has no name to end a match: "undefined" is what a guard-less redactor would look for.
  it("changes nothing for an empty, root or relative home folder", () => {
    const line = "/ C:\\ /Users/ann/x \\\\server\\share\\x ann TypeError: Cannot read properties of undefined (reading 'x') null";
    for (const [home, platform] of [
      ["", "darwin"],
      ["/", "darwin"],
      ["//", "linux"],
      ["ann", "linux"],
      ["", "win32"],
      ["C:\\", "win32"],
      ["C:", "win32"],
      ["c:/", "win32"],
      ["\\", "win32"],
      ["\\\\server\\share", "win32"],
      ["Users\\ann", "win32"],
    ] as const) {
      expect(homeRedactor(home, platform)(line), `${platform} ${home}`).toBe(line);
    }
  });

  // Every start inside a long run of separators used to read the rest of the run again: O(n²), on
  // the main thread (100,000 `/` took 15 s on Node 22.24.0, PR #119). Linear now: a few ms.
  it("takes time linear in the line, even on long runs of separators or dots", () => {
    for (const [home, platform, line] of [
      ["/Users/ann", "darwin", `${"/".repeat(100_000)}ann`],
      ["/Users/ann", "linux", `/Users${"/".repeat(100_000)}x ann`],
      ["\\\\server\\homes\\ann", "win32", `${"\\".repeat(100_000)}ann`],
      ["\\\\server\\homes\\ann", "win32", `${"/\\".repeat(50_000)}homes ann`],
      ["C:\\Users\\Ann", "win32", `C:${"\\".repeat(100_000)}ann`],
      ["/Users/ann", "darwin", `/Users/ann${".".repeat(100_000)}x`],
    ] as const) {
      const started = performance.now();
      const out = homeRedactor(home, platform)(line);
      expect(performance.now() - started, `${platform} ${home}`).toBeLessThan(1000);
      expect(out).toBe(line);
    }
  });
});

describe("backup (§5)", () => {
  it("refuses while sharing, and while a journal is left", () => {
    expect(backupRefusal({ sharing: true, leftovers: [] })).toContain("모임");
    expect(backupRefusal({ sharing: false, leftovers: ["/d/beer-mock-judge.db-journal"] })).toContain("다시 시도");
    expect(backupRefusal({ sharing: false, leftovers: [] })).toBeNull();
  });

  it("checks the journal, WAL and shared-memory files", () => {
    expect(journalFiles("/d/x.db")).toEqual(["/d/x.db-journal", "/d/x.db-wal", "/d/x.db-shm"]);
  });

  it("suggests a dated name that the entry's backup pruning can't match", () => {
    const name = backupFileName(new Date(2026, 11, 17, 9, 5, 3));
    expect(name).toBe("beer-mock-judge-backup-20261217-090503.db");
    expect(name).not.toMatch(/\.backup-/);
  });

  it("warns before stopping that unsaved input in the window is lost, and says a backup never overwrites", () => {
    expect(BACKUP_STOP_MESSAGE).toBe("백업하는 동안 서버를 잠시 멈춥니다.");
    expect(BACKUP_STOP_DETAIL).toBe("이 창에서 저장하지 않은 입력(작성 중인 심사지 등)은 사라집니다. 먼저 저장한 뒤 백업해 주세요.");
    expect(BACKUP_EXISTS).toContain("덮어쓰지 않으니");
  });
});

describe("menu (§8)", () => {
  const handlers = { about: () => {}, openDataFolder: () => {}, backup: () => {}, openLogFolder: () => {}, reload: () => {}, quit: () => {} };
  const labels = (items: ReturnType<typeof menuTemplate>): string[] =>
    items.flatMap((item) => [item.label ?? item.role ?? item.type ?? "", ...(Array.isArray(item.submenu) ? labels(item.submenu) : [])]);
  const flat = (items: ReturnType<typeof menuTemplate>): ReturnType<typeof menuTemplate> =>
    items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flat(item.submenu) : [])]);

  it("has 데이터 폴더 열기, backup, 정보 and quit, and the edit roles, on both OSes", () => {
    for (const platform of ["darwin", "win32"] as const) {
      const all = labels(menuTemplate(platform, handlers, false));
      for (const label of ["데이터 폴더 열기", "백업 만들기…", "로그 폴더 열기", "다시 불러오기", "맥주 모의 심사 정보", "맥주 모의 심사 종료", "편집"]) expect(all, platform).toContain(label);
      expect(all).not.toContain("toggleDevTools");
    }
    expect(labels(menuTemplate("darwin", handlers, true))).toContain("toggleDevTools");
  });

  // The reload roles call webContents.reload(), which Electron's navigation events never see.
  it("reloads through its own handler with ⌘R / Ctrl+R, never a reload role", () => {
    for (const platform of ["darwin", "win32"] as const) {
      let reloaded = 0;
      const items = flat(menuTemplate(platform, { ...handlers, reload: () => void reloaded++ }, true));
      const reload = items.find((item) => item.label === "다시 불러오기");
      expect(reload).toMatchObject({ accelerator: "CmdOrCtrl+R" });
      expect(reload?.role).toBeUndefined();
      (reload?.click as () => void)();
      expect(reloaded).toBe(1);
      expect(items.filter((item) => item.role === "reload" || item.role === "forceReload")).toEqual([]);
    }
  });
});

describe("renderer crash recovery (#112)", () => {
  it("shows again the current server's page by its parts, or the status page while none is ready", () => {
    const local = "http://127.0.0.1:53412";
    expect(pageToShow(local, "/rooms/1?x=1#y")).toBe(`${local}/rooms/1?x=1#y`);
    expect(pageToShow(local, "/")).toBe(`${local}/`);
    expect(pageToShow(null, "/rooms/1")).toBeNull();
    // A path that would leave the origin falls back to its root.
    for (const odd of ["", "@evil.example/x", ".evil.example/", "//x"]) expect(new URL(pageToShow(local, odd)!).origin, odd).toBe(local);
  });

  it("reloads after up to three crashes a minute, then gives up once and ignores the rest until resumed", () => {
    expect([RENDERER_CRASH_RELOADS, RENDERER_CRASH_WINDOW_MS]).toEqual([3, 60_000]);
    const crashes = new RendererCrashes();
    expect([0, 1000, 2000].map((t) => crashes.crashed(t))).toEqual(["reload", "reload", "reload"]);
    expect(crashes.crashed(3000)).toBe("give-up");
    expect(crashes.crashed(4000)).toBe("ignore");
    expect(crashes.crashed(200_000)).toBe("ignore");
    crashes.resume();
    expect(crashes.crashed(201_000)).toBe("reload");
    // Resumed with crashes still inside the minute: the next one gives up again at once.
    expect([202_000, 203_000].map((t) => crashes.crashed(t))).toEqual(["reload", "give-up"]);
    crashes.resume();
    expect(crashes.crashed(203_500)).toBe("give-up");
  });

  it("forgets crashes older than a minute", () => {
    const crashes = new RendererCrashes();
    for (const t of [0, 30_000, 59_999, 60_000, 90_000, 119_999, 120_000]) expect(crashes.crashed(t), String(t)).toBe("reload");
  });

  it("says so in Korean, and how to get the page back", () => {
    expect(RENDERER_GONE_MESSAGE).toBe("화면이 계속 비정상적으로 종료되어 다시 불러오지 않았습니다.");
    expect(RENDERER_GONE_HINT).toBe("보기 메뉴의 '다시 불러오기'를 누르거나, 앱을 종료한 뒤 다시 실행해 주세요.");
  });
});

// main.ts calls one WindowPages method per event; the order inside each is checked here (PR #119 M1).
describe("WindowPages: what the window shows (#112)", () => {
  const A = "http://127.0.0.1:53412";
  const B = "http://127.0.0.1:53413";
  const status = (message: string, hint: string | null) => `data:status,${message}|${hint ?? ""}`;
  /** A window whose URL becomes what it loads; each load settles when the test says (`settle`), or at once. */
  const fakeWindow = (deferred = false) => {
    const w = { url: null as string | null, loads: [] as string[], cleared: 0, settle: [] as Array<(ok: boolean) => void> };
    const window: PageWindow = {
      url: () => w.url,
      load: (url) => {
        w.loads.push(url);
        w.url = url;
        if (!deferred) return Promise.resolve();
        return new Promise<void>((resolve, reject) => w.settle.push((ok) => (ok ? resolve() : reject(new Error("ERR_FAILED")))));
      },
      clearHistory: () => void w.cleared++,
    };
    return { w, pages: new WindowPages(window, status) };
  };
  const ticks = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it("remembers the page while its server is still the allowed origin, then drops the origin; the next server shows that page", () => {
    const { w, pages } = fakeWindow();
    expect(pages.allowedOrigin).toBeNull();
    pages.serverReady(A);
    expect(pages.allowedOrigin).toBe(A);
    expect(w.loads).toEqual([`${A}/`]);
    w.url = `${A}/rooms/1?x=1#y`;
    pages.serverGone();
    expect(pages.allowedOrigin).toBeNull();
    // The failure's status page, then the stop's own serverGone: the remembered page stays.
    pages.showStatus("서버가 예기치 않게 종료되었습니다.");
    pages.serverGone();
    pages.serverReady(B);
    expect(pages.allowedOrigin).toBe(B);
    expect(w.loads.at(-1)).toBe(`${B}/rooms/1?x=1#y`);
    // A page of another origin (the old port, another site) is never the one to come back to.
    w.url = `${A}/join/ABCD`;
    pages.serverGone();
    pages.serverReady(A);
    expect(w.loads.at(-1)).toBe(`${A}/rooms/1?x=1#y`);
  });

  it("clears the history once the server page's load has ended, loaded or failed, not before", async () => {
    for (const ok of [true, false]) {
      const { w, pages } = fakeWindow(true);
      pages.serverReady(A);
      await ticks();
      expect(w.cleared, String(ok)).toBe(0);
      w.settle[0](ok);
      await ticks();
      expect(w.cleared, String(ok)).toBe(1);
    }
  });

  it("loads the page again after a crash, shows RENDERER_GONE_MESSAGE past the bound, then ignores crashes until 다시 불러오기", () => {
    const { w, pages } = fakeWindow();
    pages.serverReady(A);
    w.url = `${A}/history`;
    expect([0, 1000, 2000].map((t) => pages.rendererGone(t))).toEqual(["reload", "reload", "reload"]);
    expect(w.loads.slice(-3)).toEqual([`${A}/history`, `${A}/history`, `${A}/history`]);
    expect(pages.rendererGone(3000)).toBe("give-up");
    expect(w.loads.at(-1)).toBe(status(RENDERER_GONE_MESSAGE, RENDERER_GONE_HINT));
    const loads = w.loads.length;
    expect(pages.rendererGone(4000)).toBe("ignore");
    expect(w.loads).toHaveLength(loads);
    // 다시 불러오기: the page again, and crashes are handled again (those within the minute still count).
    pages.reload();
    expect(w.loads.at(-1)).toBe(`${A}/history`);
    expect(pages.rendererGone(5000)).toBe("give-up");
    expect(w.loads.at(-1)).toBe(status(RENDERER_GONE_MESSAGE, RENDERER_GONE_HINT));
  });

  it("lets crashes reload again once a server has started", () => {
    const { w, pages } = fakeWindow();
    pages.serverReady(A);
    for (const t of [0, 1000, 2000, 3000]) pages.rendererGone(t);
    pages.serverGone();
    pages.serverReady(B);
    expect(pages.rendererGone(100_000)).toBe("reload");
    expect(w.loads.at(-1)).toBe(`${B}/`);
  });

  it("with no server ready, a reload or a crash shows the status page again", () => {
    const { w, pages } = fakeWindow();
    pages.reload();
    expect(w.loads).toEqual([status(STARTING_MESSAGE, null)]);
    pages.showStatus("백업하는 중입니다…", "힌트");
    pages.reload();
    expect(pages.rendererGone(0)).toBe("reload");
    expect(w.loads.slice(-3)).toEqual(Array(3).fill(status("백업하는 중입니다…", "힌트")));
    expect(STARTING_MESSAGE).toBe("맥주 모의 심사를 준비하는 중입니다…");
  });

  // Before #112 ⌘R did nothing; now it loads the page anew, and nothing saves a sheet being written.
  it("asks before 다시 불러오기 only over a live server page, in the backup's words, cancel by default", () => {
    const { w, pages } = fakeWindow();
    expect(pages.reloadAsks(false)).toBe(false);
    pages.showStatus(STARTING_MESSAGE);
    expect(pages.reloadAsks(false)).toBe(false);
    pages.serverReady(A);
    expect(pages.reloadAsks(false)).toBe(true);
    w.url = `${A}/rooms/1`;
    expect(pages.reloadAsks(false)).toBe(true);
    // After a crash the page is gone already.
    expect(pages.reloadAsks(true)).toBe(false);
    // The status page after giving up, or another origin.
    for (const t of [0, 1, 2, 3]) pages.rendererGone(t);
    expect(pages.reloadAsks(false)).toBe(false);
    w.url = `${B}/rooms/1`;
    expect(pages.reloadAsks(false)).toBe(false);
    w.url = `${A}/rooms/1`;
    pages.serverGone();
    expect(pages.reloadAsks(false)).toBe(false);
    w.url = null;
    pages.serverReady(A);
    w.url = null;
    expect(pages.reloadAsks(false)).toBe(false);

    expect(RELOAD_MESSAGE).toBe("이 화면을 다시 불러올까요?");
    expect(RELOAD_DETAIL).toBe("이 창에서 저장하지 않은 입력(작성 중인 심사지 등)은 사라집니다. 먼저 저장한 뒤 다시 불러와 주세요.");
    expect(RELOAD_DETAIL.startsWith(BACKUP_STOP_DETAIL.slice(0, BACKUP_STOP_DETAIL.indexOf(" 먼저")))).toBe(true);
    expect([RELOAD_BUTTONS[RELOAD_PROCEED], RELOAD_BUTTONS[RELOAD_CANCEL]]).toEqual(["다시 불러오기", "취소"]);
  });
});

describe("statusPage", () => {
  it("escapes the text and runs no script", () => {
    const url = statusPage("<b>준비</b>", "\"hint\"");
    const html = decodeURIComponent(url.slice("data:text/html;charset=utf-8,".length));
    expect(html).toContain("&#60;b&#62;준비");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain("<script");
  });
});
