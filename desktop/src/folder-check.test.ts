// folderInside: identity and text, each tested where only it can see the
// overlap, the fail-closed paths, and the real file system (POSIX links;
// the firmlink on macOS).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { folderInside, type IdentityFs, insideByText, nodeIdentityFs, sameIdentity } from "./folder-check";

type FakeEntry = { id?: [number, number]; real?: string; statError?: string; realError?: string };

const errno = (code: string, at: string) => Object.assign(new Error(`${code}: ${at}`), { code });

/**
 * A file system from a table: each listed path, and every folder above it,
 * exists with an identity of its own unless the entry gives one (`id`:
 * [dev, ino]). `real` is what realpath returns (the path itself by default).
 * `statError` fails stat only and `realError` realpath only. Anything else is
 * ENOENT.
 */
function fakeFs(entries: Record<string, FakeEntry>, p: path.PlatformPath = path.posix): IdentityFs {
  const table = new Map<string, FakeEntry>(Object.entries(entries));
  let next = 1000;
  const ids = new Map<string, [number, number]>();
  for (const key of [...table.keys()]) {
    for (let at = key, parent = p.dirname(at); ; at = parent, parent = p.dirname(parent)) {
      if (!table.has(at)) table.set(at, {});
      if (parent === at) break;
    }
  }
  for (const [key, entry] of table) ids.set(key, entry.id ?? [1, next++]);
  return {
    stat(at) {
      const entry = table.get(at);
      if (!entry) throw errno("ENOENT", at);
      if (entry.statError) throw errno(entry.statError, at);
      const [dev, ino] = ids.get(at)!;
      return { dev: BigInt(dev), ino: BigInt(ino) };
    },
    realpath(at) {
      const entry = table.get(at);
      if (!entry) throw errno("ENOENT", at);
      if (entry.realError) throw errno(entry.realError, at);
      return entry.real ?? at;
    },
  };
}

const SERVER = "/Applications/BeerMockJudge.app/Contents/Resources/server";
const USER_DATA = "/Users/me/Library/Application Support/BeerMockJudge";

describe("insideByText", () => {
  it("matches the folder itself and folders below it, in any letter case or Unicode form, on a separator boundary", () => {
    expect(insideByText(USER_DATA, USER_DATA, path.posix)).toBe(true);
    expect(insideByText(`${USER_DATA}/`, USER_DATA, path.posix)).toBe(true);
    expect(insideByText(`${USER_DATA}/data/x`, `${USER_DATA}/`, path.posix)).toBe(true);
    expect(insideByText("/users/ME/library/application support/beermockjudge/data", USER_DATA, path.posix)).toBe(true);
    expect(insideByText("/Users/me/맥주/x".normalize("NFD"), "/Users/me/맥주", path.posix)).toBe(true);
    expect(insideByText(`${USER_DATA}2`, USER_DATA, path.posix)).toBe(false);
    expect(insideByText(`${USER_DATA}2/data`, USER_DATA, path.posix)).toBe(false);
    expect(insideByText("/Users/me/Library/Application Support", USER_DATA, path.posix)).toBe(false);
    expect(insideByText("C:\\Users\\김\\appdata\\local\\beermockjudge\\data", "c:/users/김/AppData/Local/BeerMockJudge", path.win32)).toBe(true);
    expect(insideByText("C:\\Users\\김\\AppData\\Local\\BeerMockJudge2", "C:\\Users\\김\\AppData\\Local\\BeerMockJudge", path.win32)).toBe(false);
    expect(insideByText("D:\\Users\\김\\AppData\\Local\\BeerMockJudge", "C:\\Users\\김\\AppData\\Local\\BeerMockJudge", path.win32)).toBe(false);
  });
});

describe("sameIdentity", () => {
  it("needs the same device and inode, and never matches inode 0", () => {
    const id = (dev: number, ino: number) => ({ dev: BigInt(dev), ino: BigInt(ino) });
    expect(sameIdentity(id(1, 7), id(1, 7))).toBe(true);
    expect(sameIdentity(id(1, 7), id(2, 7))).toBe(false);
    expect(sameIdentity(id(1, 7), id(1, 8))).toBe(false);
    expect(sameIdentity(id(1, 0), id(1, 0))).toBe(false);
  });
});

describe("folderInside with a fake file system", () => {
  it("passes a folder elsewhere", () => {
    const fs = fakeFs({ [SERVER]: {}, [USER_DATA]: {}, "/Users/me/Downloads": {} });
    expect(folderInside("/Users/me/Downloads", [SERVER, USER_DATA], fs, { path: path.posix })).toBeNull();
  });

  it("refuses by identity alone: a firmlink spelling that realpath keeps and text can't match", () => {
    const spelled = `/System/Volumes/Data${SERVER}/public`;
    const fs = fakeFs({ [SERVER]: { id: [1, 100] }, [`/System/Volumes/Data${SERVER}`]: { id: [1, 100] }, [spelled]: {} });
    expect(insideByText(spelled, SERVER, path.posix)).toBe(false);
    expect(folderInside(spelled, [SERVER], fs, { path: path.posix })).toEqual({ kind: "inside", root: SERVER });
    // Without the shared identity nothing else would catch it.
    const other = fakeFs({ [SERVER]: { id: [1, 100] }, [`/System/Volumes/Data${SERVER}`]: { id: [1, 101] }, [spelled]: {} });
    expect(folderInside(spelled, [SERVER], other, { path: path.posix })).toBeNull();
  });

  it("refuses by text alone where the file system has no inode numbers: another letter case or Unicode form", () => {
    const lower = "/users/me/library/application support/beermockjudge/data";
    const nfd = `${"/Users/me/맥주 심사".normalize("NFD")}/x`;
    const fs = fakeFs({ [USER_DATA]: { id: [1, 0] }, [lower]: { id: [1, 0] }, "/Users/me/맥주 심사": { id: [1, 0] }, [nfd]: { id: [1, 0] } });
    expect(folderInside(lower, [USER_DATA], fs, { path: path.posix })).toEqual({ kind: "inside", root: USER_DATA });
    expect(folderInside(nfd, ["/Users/me/맥주 심사"], fs, { path: path.posix })).toEqual({ kind: "inside", root: "/Users/me/맥주 심사" });
  });

  it("refuses by the real path's text: a link elsewhere whose target is inside (no inode numbers, so text alone)", () => {
    const link = "/Users/me/Downloads/link";
    const fs = fakeFs({ [SERVER]: { id: [1, 0] }, [`${SERVER}/public`]: { id: [1, 0] }, [link]: { id: [1, 0], real: `${SERVER}/public` } });
    expect(folderInside(link, [SERVER], fs, { path: path.posix })).toEqual({ kind: "inside", root: SERVER });
  });

  it("refuses by the given path's text alone: a link inside a root whose real path is elsewhere (no inode numbers)", () => {
    const fs = fakeFs({ [USER_DATA]: { id: [1, 0] }, [`${USER_DATA}/link`]: { id: [1, 0], real: "/tmp/elsewhere" }, "/tmp/elsewhere": { id: [1, 0] } });
    expect(folderInside(`${USER_DATA}/link`, [USER_DATA], fs, { path: path.posix })).toEqual({ kind: "inside", root: USER_DATA });
  });

  it("refuses by a missing root's real-path text alone: /link/BeerMockJudge, whose /link leads to /real, and the candidate /real/BeerMockJudge (no inode numbers)", () => {
    const fs = fakeFs({ "/link": { id: [1, 0], real: "/real" }, "/real": { id: [1, 0] } });
    expect(folderInside("/real/BeerMockJudge", ["/link/BeerMockJudge"], fs, { mayBeMissing: true, path: path.posix })).toEqual({
      kind: "inside",
      root: "/link/BeerMockJudge",
    });
  });

  it("anchors a root that doesn't exist yet on its nearest existing folder: a firmlink spelling of it, missing too, is refused", () => {
    // The smoke's folder on a first run: the real folder doesn't exist, and realpath keeps the
    // /System/Volumes/Data spelling, so neither the root's identity nor any text can see it.
    const appData = "/Users/me/Library/Application Support";
    const spelled = `/System/Volumes/Data${appData}`;
    const fs = fakeFs({ [appData]: { id: [1, 50] }, [spelled]: { id: [1, 50] } });
    const check = (candidate: string, roots = [USER_DATA], files = fs) => folderInside(candidate, roots, files, { mayBeMissing: true, path: path.posix });
    expect(insideByText(`${spelled}/BeerMockJudge`, USER_DATA, path.posix)).toBe(false);
    expect(check(`${spelled}/BeerMockJudge`)).toEqual({ kind: "inside", root: USER_DATA });
    expect(check(`${spelled}/beermockjudge/data`)).toEqual({ kind: "inside", root: USER_DATA });
    expect(check(`${spelled}/BeerMockJudge2`)).toBeNull();
    expect(check(`${spelled}/Other/BeerMockJudge`)).toBeNull();
    expect(check(spelled)).toBeNull();
    // Without the shared identity nothing else would catch it.
    const other = fakeFs({ [appData]: { id: [1, 50] }, [spelled]: { id: [1, 51] } });
    expect(check(`${spelled}/BeerMockJudge`, [USER_DATA], other)).toBeNull();
    // Two parts missing: the anchor is the nearest folder that exists, with both parts below it.
    const library = "/Users/me/Library";
    const deep = fakeFs({ [library]: { id: [1, 40] }, [`/System/Volumes/Data${library}`]: { id: [1, 40] } });
    expect(check(`/System/Volumes/Data${USER_DATA}`, [USER_DATA], deep)).toEqual({ kind: "inside", root: USER_DATA });
    expect(check(`/System/Volumes/Data${library}/Application Support/Other`, [USER_DATA], deep)).toBeNull();
  });

  it("refuses by the real path's identity walk: a link into Resources/server/public whose real path is a firmlink spelling", () => {
    const link = "/Users/me/Downloads/link";
    const realSpelled = `/System/Volumes/Data${SERVER}/public`;
    const fs = fakeFs({
      [SERVER]: { id: [1, 100] },
      [`/System/Volumes/Data${SERVER}`]: { id: [1, 100] },
      [realSpelled]: { id: [1, 200] },
      [link]: { id: [1, 200], real: realSpelled },
    });
    expect(folderInside(link, [SERVER], fs, { path: path.posix })).toEqual({ kind: "inside", root: SERVER });
  });

  it("refuses by the given path's identity walk: a folder named through the server folder that leads elsewhere", () => {
    const given = `/System/Volumes/Data${SERVER}/elsewhere`;
    const fs = fakeFs({
      [SERVER]: { id: [1, 100] },
      [`/System/Volumes/Data${SERVER}`]: { id: [1, 100] },
      [given]: { id: [1, 300], real: "/tmp/elsewhere" },
      "/tmp/elsewhere": { id: [1, 300] },
    });
    expect(folderInside(given, [SERVER], fs, { path: path.posix })).toEqual({ kind: "inside", root: SERVER });
  });

  it("never refuses a sibling sharing the prefix", () => {
    const fs = fakeFs({ [USER_DATA]: {}, [`${USER_DATA}2`]: {}, [`${USER_DATA}.old/x`]: {} });
    expect(folderInside(`${USER_DATA}2`, [USER_DATA], fs, { path: path.posix })).toBeNull();
    expect(folderInside(`${USER_DATA}.old/x`, [USER_DATA], fs, { path: path.posix })).toBeNull();
  });

  it("fails closed: a candidate or an ancestor it can't read or resolve, or a root it can't read", () => {
    const base = { [SERVER]: {}, "/Users/me/Downloads/x": {} };
    const check = (fs: IdentityFs) => folderInside("/Users/me/Downloads/x", [SERVER], fs, { path: path.posix });
    expect(check(fakeFs({ ...base, "/Users/me/Downloads/x": { realError: "ELOOP" } }))).toEqual({ kind: "unchecked", path: "/Users/me/Downloads/x", code: "ELOOP" });
    expect(check(fakeFs({ ...base, "/Users/me/Downloads": { statError: "EACCES" } }))).toMatchObject({ kind: "unchecked", code: "EACCES" });
    // A root that stat can't read refuses even when its real path resolves: only ENOENT is skipped.
    expect(check(fakeFs({ ...base, [SERVER]: { statError: "EACCES" } }))).toEqual({ kind: "unchecked", path: SERVER, code: "EACCES" });
    expect(check(fakeFs({ ...base, [SERVER]: { realError: "EIO" } }))).toEqual({ kind: "unchecked", path: SERVER, code: "EIO" });
    // A chosen folder that doesn't exist can't be checked either.
    expect(folderInside("/Users/me/Downloads/gone", [SERVER], fakeFs(base), { path: path.posix })).toEqual({
      kind: "unchecked",
      path: "/Users/me/Downloads/gone",
      code: "ENOENT",
    });
  });

  it("passes a folder elsewhere when a root doesn't exist (ENOENT), and still compares that root's text", () => {
    const fs = fakeFs({ "/Users/me/Downloads/x": {}, "/Users/me/Library/Application Support": {} });
    expect(folderInside("/Users/me/Downloads/x", [USER_DATA], fs, { path: path.posix })).toBeNull();
    // Neither exists yet (a first run): the smoke's folder spelled as the real one is still refused.
    expect(folderInside(`${USER_DATA.toUpperCase()}/data`, [USER_DATA], fs, { mayBeMissing: true, path: path.posix })).toEqual({ kind: "inside", root: USER_DATA });
  });

  it("with mayBeMissing, takes the real path of the nearest existing folder and skips missing parts", () => {
    const link = "/tmp/link";
    const fs = fakeFs({ "/Users/me/Library/Application Support": {}, [link]: { real: "/Users/me/Library/Application Support" }, "/tmp/other": {} });
    // The smoke's folder below a link to the app data folder, neither existing yet: the real one by text.
    expect(folderInside(`${link}/BeerMockJudge`, [USER_DATA], fs, { mayBeMissing: true, path: path.posix })).toEqual({ kind: "inside", root: USER_DATA });
    expect(folderInside("/tmp/other/BeerMockJudge", [USER_DATA], fs, { mayBeMissing: true, path: path.posix })).toBeNull();
    // Only a missing part is walked past.
    const loop = fakeFs({ "/tmp/loop": { realError: "ELOOP" } });
    expect(folderInside("/tmp/loop/BeerMockJudge", [USER_DATA], loop, { mayBeMissing: true, path: path.posix })).toEqual({
      kind: "unchecked",
      path: "/tmp/loop/BeerMockJudge",
      code: "ELOOP",
    });
  });

  it("works on Windows paths", () => {
    const local = "C:\\Users\\김\\AppData\\Local";
    const fs = fakeFs({ [`${local}\\BeerMockJudge\\data`]: {}, [`${local}\\Temp\\smoke`]: {} }, path.win32);
    expect(folderInside(`${local}\\BeerMockJudge\\data`, [`${local}\\BeerMockJudge`], fs, { path: path.win32 })).toMatchObject({ kind: "inside" });
    expect(folderInside(`${local}\\Temp\\smoke`, [`${local}\\BeerMockJudge`], fs, { path: path.win32 })).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("folderInside on the real file system (POSIX links)", () => {
  let dir: string;
  let server: string;
  let userData: string;

  beforeAll(() => {
    // The real path, so the expected roots are spelled as realpathSync.native spells them.
    dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "beer-mock-judge-folders-")));
    server = path.join(dir, "BeerMockJudge.app", "Contents", "Resources", "server");
    userData = path.join(dir, "BeerMockJudge");
    for (const folder of [path.join(server, "public"), path.join(userData, "data"), path.join(dir, "BeerMockJudge2"), path.join(dir, "Downloads"), path.join(dir, "elsewhere")]) {
      mkdirSync(folder, { recursive: true });
    }
    symlinkSync(path.join(server, "public"), path.join(dir, "Downloads", "public-link"));
    symlinkSync(server, path.join(dir, "Downloads", "server-link"));
    symlinkSync(path.join(dir, "elsewhere"), path.join(server, "out-link"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const roots = () => [server, userData];

  it("passes Downloads and a sibling sharing the prefix", () => {
    expect(folderInside(path.join(dir, "Downloads"), roots(), nodeIdentityFs)).toBeNull();
    expect(folderInside(path.join(dir, "BeerMockJudge2"), roots(), nodeIdentityFs)).toBeNull();
  });

  it("refuses a link elsewhere that leads into the server's public folder, and a folder below a linked ancestor", () => {
    expect(folderInside(path.join(dir, "Downloads", "public-link"), roots(), nodeIdentityFs)).toEqual({ kind: "inside", root: server });
    expect(folderInside(path.join(dir, "Downloads", "server-link", "public"), roots(), nodeIdentityFs)).toEqual({ kind: "inside", root: server });
  });

  it("refuses a folder named through the server folder even when it leads elsewhere", () => {
    expect(folderInside(path.join(server, "out-link"), roots(), nodeIdentityFs)).toEqual({ kind: "inside", root: server });
  });

  it("refuses a folder that doesn't exist (ENOENT), and allows it with mayBeMissing when it is elsewhere", () => {
    expect(folderInside(path.join(dir, "Downloads", "gone"), roots(), nodeIdentityFs)).toMatchObject({ kind: "unchecked", code: "ENOENT" });
    expect(folderInside(path.join(dir, "Downloads", "gone", "BeerMockJudge"), roots(), nodeIdentityFs, { mayBeMissing: true })).toBeNull();
    expect(folderInside(path.join(dir, "Downloads", "server-link", "gone"), roots(), nodeIdentityFs, { mayBeMissing: true })).toEqual({ kind: "inside", root: server });
  });

  it.runIf(process.platform === "darwin")("refuses the /System/Volumes/Data firmlink spelling of a root's subfolder by identity", () => {
    const spelled = path.join("/System/Volumes/Data", userData, "data");
    expect(nodeIdentityFs.realpath(spelled)).toBe(spelled);
    expect(insideByText(spelled, userData)).toBe(false);
    expect(folderInside(spelled, roots(), nodeIdentityFs)).toEqual({ kind: "inside", root: userData });
  });

  it.runIf(process.platform === "darwin")("refuses the firmlink spelling of a root that doesn't exist yet, missing too, by the root's nearest existing folder", () => {
    const missingRoot = path.join(dir, "Downloads", "BeerMockJudge");
    const spelled = path.join("/System/Volumes/Data", missingRoot);
    expect(insideByText(spelled, missingRoot)).toBe(false);
    expect(folderInside(spelled, [missingRoot], nodeIdentityFs, { mayBeMissing: true })).toEqual({ kind: "inside", root: missingRoot });
    expect(folderInside(path.join("/System/Volumes/Data", dir, "Downloads", "Other"), [missingRoot], nodeIdentityFs, { mayBeMissing: true })).toBeNull();
  });
});
