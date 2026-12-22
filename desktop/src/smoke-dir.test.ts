// BEER_MOCK_JUDGE_SMOKE_DIR never puts the smoke in the real app folder (#111).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityFs } from "./folder-check";
import { nodeIdentityFs } from "./folder-check";
import { userDataFolder } from "./paths";
import { SMOKE_DIR_REFUSED_EXIT, smokeDirFrom, smokeDirProblem, smokeUserData } from "./smoke-dir";

/**
 * A fake where the listed folders (and those above them) exist; `links` maps a
 * folder to its real path. Windows paths are looked up in any letter case, as
 * NTFS does.
 */
function fakeFs(folders: readonly string[], p: path.PlatformPath, links: Record<string, string> = {}): IdentityFs {
  const key = (at: string) => (p === path.win32 ? at.toLowerCase() : at);
  const ids = new Map<string, number>();
  for (const folder of [...folders, ...Object.keys(links)]) {
    for (let at = folder; !ids.has(key(at)); at = p.dirname(at)) ids.set(key(at), ids.size + 1);
  }
  const lookup = (at: string) => {
    const id = ids.get(key(at));
    if (id === undefined) throw Object.assign(new Error(at), { code: "ENOENT" });
    return id;
  };
  return {
    stat: (at) => ({ dev: BigInt(1), ino: BigInt(lookup(links[at] ?? at)) }),
    realpath: (at) => (lookup(at), links[at] ?? at),
  };
}

describe("smokeDirFrom", () => {
  it("takes an absolute folder only", () => {
    expect(smokeDirFrom({ BEER_MOCK_JUDGE_SMOKE_DIR: "/tmp/smoke" })).toBe("/tmp/smoke");
    expect(smokeDirFrom({ BEER_MOCK_JUDGE_SMOKE_DIR: "smoke" })).toBeNull();
    expect(smokeDirFrom({ BEER_MOCK_JUDGE_SMOKE_DIR: "" })).toBeNull();
    expect(smokeDirFrom({})).toBeNull();
  });

  it("puts the smoke's app folder at <dir>/BeerMockJudge, and refuses with exit 64", () => {
    expect(smokeUserData("/tmp/smoke", path.posix)).toBe("/tmp/smoke/BeerMockJudge");
    expect(smokeUserData("D:\\a\\_temp\\맥주 smoke", path.win32)).toBe("D:\\a\\_temp\\맥주 smoke\\BeerMockJudge");
    expect(SMOKE_DIR_REFUSED_EXIT).toBe(64);
  });
});

describe("smokeDirProblem (macOS paths)", () => {
  const appData = "/Users/me/Library/Application Support";
  const real = () => userDataFolder("darwin", {}, appData);
  const problem = (dir: string, fs: IdentityFs) => smokeDirProblem(dir, real, fs, path.posix);

  it("refuses the app data folder (the smoke would use the real folder), the real folder, a folder inside it, and another letter case", () => {
    for (const exists of [false, true]) {
      const fs = fakeFs([exists ? real() : appData, "/private/tmp/smoke"], path.posix);
      for (const dir of [appData, real(), `${real()}/smoke`, "/users/ME/library/application support", "/Users/me/Library/Application Support/BEERMOCKJUDGE/x"]) {
        expect(problem(dir, fs), `${dir} (real folder ${exists ? "exists" : "missing"})`).toBe(
          `BEER_MOCK_JUDGE_SMOKE_DIR is refused: the smoke would keep its files in ${smokeUserData(dir, path.posix)}, which is the app's real data folder (${real()}) or inside it. Use another folder.`,
        );
      }
      expect(problem("/private/tmp/smoke", fs)).toBeNull();
      expect(problem("/Users/me/Library", fs)).toBeNull();
    }
  });

  it("refuses a link to the app data folder", () => {
    const fs = fakeFs([real(), "/private/tmp"], path.posix, { "/private/tmp/link": appData });
    expect(problem("/private/tmp/link", fs)).toContain("is refused: the smoke would keep its files in /private/tmp/link/BeerMockJudge");
  });

  it("refuses the app data folder's firmlink spelling while the real folder doesn't exist yet", () => {
    // realpath keeps a /System/Volumes/Data spelling as given, and stat sees the folder it names.
    const firm = "/System/Volumes/Data";
    const base = fakeFs([appData, "/private/tmp"], path.posix);
    const unfirm = (at: string) => (at.startsWith(`${firm}/`) ? at.slice(firm.length) : at);
    const fs: IdentityFs = {
      stat: (at) => base.stat(unfirm(at)),
      realpath: (at) => (unfirm(at) === at ? base.realpath(at) : (base.stat(unfirm(at)), at)),
    };
    expect(problem(`${firm}${appData}`, fs)).toBe(
      `BEER_MOCK_JUDGE_SMOKE_DIR is refused: the smoke would keep its files in ${firm}${real()}, which is the app's real data folder (${real()}) or inside it. Use another folder.`,
    );
    expect(problem(`${firm}/private/tmp`, fs)).toBeNull();
  });

  it("refuses when the real folder can't be named or the path can't be checked", () => {
    const fs = fakeFs([appData], path.posix);
    expect(
      smokeDirProblem(
        "/private/tmp/smoke",
        () => {
          throw new Error("LOCALAPPDATA is missing or not a drive path.");
        },
        fs,
        path.posix,
      ),
    ).toBe("BEER_MOCK_JUDGE_SMOKE_DIR is refused: the app's real data folder can't be determined (LOCALAPPDATA is missing or not a drive path.).");
    const loop: IdentityFs = {
      stat: fs.stat,
      realpath: (at) => {
        if (at.startsWith("/private/tmp/loop")) throw Object.assign(new Error(at), { code: "ELOOP" });
        return fs.realpath(at);
      },
    };
    expect(problem("/private/tmp/loop", loop)).toBe(
      `BEER_MOCK_JUDGE_SMOKE_DIR is refused: whether /private/tmp/loop/BeerMockJudge is the app's real data folder (${real()}) or inside it can't be checked (ELOOP: /private/tmp/loop/BeerMockJudge).`,
    );
  });
});

describe("smokeDirProblem (Windows paths)", () => {
  const local = "C:\\Users\\runneradmin\\AppData\\Local";
  const real = () => userDataFolder("win32", { LOCALAPPDATA: local }, "C:\\Users\\runneradmin\\AppData\\Roaming");
  const fs = fakeFs([local, `${local}\\Temp`, "D:\\a\\_temp"], path.win32);
  const problem = (dir: string) => smokeDirProblem(dir, real, fs, path.win32);

  it("refuses LOCALAPPDATA (the smoke would use the real folder), the real folder and a folder inside it, in any letter case", () => {
    for (const dir of [local, "c:\\users\\RUNNERADMIN\\appdata\\local", real(), `${real()}\\smoke`, "C:/Users/runneradmin/AppData/Local"]) {
      expect(problem(dir), dir).toContain("BEER_MOCK_JUDGE_SMOKE_DIR is refused: the smoke would keep its files in");
    }
  });

  it("passes the runners' temp folders: %LOCALAPPDATA%\\Temp\\… and RUNNER_TEMP", () => {
    expect(problem(`${local}\\Temp\\맥주 smoke`)).toBeNull();
    expect(problem("D:\\a\\_temp\\맥주 smoke")).toBeNull();
    expect(problem(`${local}\\BeerMockJudge2`)).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("smokeDirProblem on the real file system", () => {
  let dir: string;
  let appData: string;
  const real = () => path.join(appData, "BeerMockJudge");

  beforeAll(() => {
    dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "beer-mock-judge-smoke-")));
    appData = path.join(dir, "Application Support");
    mkdirSync(path.join(appData, "BeerMockJudge", "data"), { recursive: true });
    mkdirSync(path.join(dir, "runner temp"));
    symlinkSync(appData, path.join(dir, "link"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses the app data folder, the real folder, a link to the app data folder and a folder inside; passes another folder", () => {
    for (const refused of [appData, real(), path.join(dir, "link"), path.join(real(), "data", "new")]) {
      expect(smokeDirProblem(refused, real, nodeIdentityFs), refused).not.toBeNull();
    }
    expect(smokeDirProblem(path.join(dir, "runner temp", "맥주 smoke"), real, nodeIdentityFs)).toBeNull();
  });
});
