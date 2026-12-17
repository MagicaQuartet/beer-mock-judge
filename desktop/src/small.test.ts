// Ports, settings, paths, the log, backup and the menu.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BACKUP_EXISTS, BACKUP_STOP_DETAIL, BACKUP_STOP_MESSAGE, backupFileName, backupRefusal, journalFiles } from "./backup";
import { PORT_MAX, PORT_MIN, PORT_TRIES } from "./constants";
import { createRotatingLog, rotatedName } from "./log";
import { menuTemplate } from "./menu";
import { statusPage } from "./pages";
import { appPaths, userDataFolder } from "./paths";
import { isAppPort, portCandidates, randomAppPort } from "./ports";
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

  it("lays out data/, tls/ and logs/ beside settings.json", () => {
    expect(appPaths("/u/BeerMockJudge", path.posix)).toEqual({
      userData: "/u/BeerMockJudge",
      data: "/u/BeerMockJudge/data",
      database: "/u/BeerMockJudge/data/beer-mock-judge.db",
      tls: "/u/BeerMockJudge/tls",
      logs: "/u/BeerMockJudge/logs",
      log: "/u/BeerMockJudge/logs/main.log",
      settings: "/u/BeerMockJudge/settings.json",
    });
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
  const handlers = { about: () => {}, openDataFolder: () => {}, backup: () => {}, openLogFolder: () => {}, quit: () => {} };
  const labels = (items: ReturnType<typeof menuTemplate>): string[] =>
    items.flatMap((item) => [item.label ?? item.role ?? item.type ?? "", ...(Array.isArray(item.submenu) ? labels(item.submenu) : [])]);

  it("has 데이터 폴더 열기, backup, 정보 and quit, and the edit roles, on both OSes", () => {
    for (const platform of ["darwin", "win32"] as const) {
      const all = labels(menuTemplate(platform, handlers, false));
      for (const label of ["데이터 폴더 열기", "백업 만들기…", "로그 폴더 열기", "맥주 모의 심사 정보", "맥주 모의 심사 종료", "편집"]) expect(all, platform).toContain(label);
      expect(all).not.toContain("toggleDevTools");
    }
    expect(labels(menuTemplate("darwin", handlers, true))).toContain("toggleDevTools");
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
