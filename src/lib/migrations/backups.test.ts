import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  BACKUP_FUTURE_SKEW_MS,
  BACKUP_KEEP,
  BACKUP_MAX_AGE_DAYS,
  type BackupFs,
  backupFilePath,
  finishBackup,
  nodeBackupFs,
  PARTIAL_STALE_MS,
  pruneBackups,
  removeBackup,
  RENAME_RETRY,
  reserveBackupFile,
  retryWhileLocked,
} from "@/lib/migrations/backups";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "beer-mock-judge-backups-"));
  tempDirs.push(dir);
  return dir;
}

/** Files named `names` in a new temp dir, each with `content` (a non-empty copy by default). */
function folderWith(names: string[], content = "SQLite format 3\0"): string {
  const dir = tempDir();
  for (const name of names) writeFileSync(path.join(dir, name), content);
  return dir;
}

const NOW = new Date("2026-12-11T06:30:05.000Z");
const daysBefore = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60_000);
const name = (at: Date, suffix = "") => path.basename(backupFilePath("/x/app.db", at)).replace(".db", `${suffix}.db`);
const noWait = async () => undefined;
const errno = (code: string) => Object.assign(new Error(code), { code });

describe("backupFilePath", () => {
  it("names the copy after the database and the UTC time, with -n for a later copy of the same second", () => {
    const at = new Date("2026-12-11T06:30:05.123Z");
    expect(backupFilePath("/data/beer-mock-judge.db", at)).toBe("/data/beer-mock-judge.backup-20261211T063005Z.db");
    expect(backupFilePath("/data/x.db", at, 3)).toBe("/data/x.backup-20261211T063005Z-3.db");
    expect(backupFilePath("/data/noext", at)).toBe("/data/noext.backup-20261211T063005Z");
  });
});

describe("reserveBackupFile", () => {
  it("reserves <final>.partial (owner-only) and skips a name whose final or partial is taken", () => {
    const dir = folderWith(["app.backup-20261211T063005Z.db", "app.backup-20261211T063005Z-2.db.partial"]);
    const final = reserveBackupFile(path.join(dir, "app.db"), NOW);
    expect(final).toBe(path.join(dir, "app.backup-20261211T063005Z-3.db"));
    expect(statSync(`${final}.partial`).size).toBe(0);
    if (process.platform !== "win32") expect(statSync(`${final}.partial`).mode & 0o777).toBe(0o600);
    // The same second again: the reservation just made is taken too.
    expect(reserveBackupFile(path.join(dir, "app.db"), NOW)).toBe(path.join(dir, "app.backup-20261211T063005Z-4.db"));
  });

  it("takes the next name when another start's rename lands between its check and its reservation", () => {
    // Start A has written X.partial; start C checks X (absent), then A renames X.partial to X.
    const dir = folderWith(["app.backup-20261211T063005Z.db.partial"], "copy of start A");
    const x = path.join(dir, "app.backup-20261211T063005Z.db");
    let raced = false;
    const fs = {
      ...nodeBackupFs,
      existsSync: (file: string) => {
        const exists = nodeBackupFs.existsSync(file);
        if (file === x && !raced) {
          raced = true;
          renameSync(`${x}.partial`, x);
        }
        return exists;
      },
    };
    expect(reserveBackupFile(path.join(dir, "app.db"), NOW, fs)).toBe(path.join(dir, "app.backup-20261211T063005Z-2.db"));
    expect(readFileSync(x, "utf8")).toBe("copy of start A");
    expect(readdirSync(dir).sort()).toEqual(["app.backup-20261211T063005Z-2.db.partial", "app.backup-20261211T063005Z.db"]);
  });

  it("passes on an error other than EEXIST", () => {
    const fs = { ...nodeBackupFs, openSync: () => { throw errno("EACCES"); } };
    expect(() => reserveBackupFile("/nowhere/app.db", NOW, fs)).toThrow("EACCES");
  });
});

describe("retryWhileLocked, finishBackup and removeBackup", () => {
  it("retries while the file is locked (EBUSY, EPERM, EACCES), then gives up", async () => {
    let calls = 0;
    await retryWhileLocked(() => {
      if (++calls < 3) throw errno("EBUSY");
    }, 10, noWait);
    expect(calls).toBe(3);

    calls = 0;
    await retryWhileLocked(() => {
      if (++calls < 3) throw errno("EACCES");
    }, 10, noWait);
    expect(calls).toBe(3);

    calls = 0;
    await expect(retryWhileLocked(() => { calls++; throw errno("EPERM"); }, 4, noWait)).rejects.toThrow("EPERM");
    expect(calls).toBe(4);

    calls = 0;
    await expect(retryWhileLocked(() => { calls++; throw errno("ENOSPC"); }, 4, noWait)).rejects.toThrow("ENOSPC");
    expect(calls).toBe(1);
  });

  it("renames a finished .partial to its final name", async () => {
    const dir = folderWith(["app.backup-20261211T063005Z.db.partial"]);
    const final = path.join(dir, "app.backup-20261211T063005Z.db");
    await finishBackup(final, nodeBackupFs, noWait);
    expect(readdirSync(dir)).toEqual(["app.backup-20261211T063005Z.db"]);
  });

  it("retries a locked rename for about a minute, then removes the .partial and throws", async () => {
    const dir = folderWith(["app.backup-20261211T063005Z.db.partial"]);
    const final = path.join(dir, "app.backup-20261211T063005Z.db");
    let renames = 0;
    const waits: number[] = [];
    const locked = { ...nodeBackupFs, renameSync: () => { renames++; throw errno("EPERM"); } };
    await expect(finishBackup(final, locked, async (ms) => void waits.push(ms))).rejects.toThrow("EPERM");
    expect(renames).toBe(RENAME_RETRY.attempts);
    const total = waits.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeGreaterThanOrEqual(59_000);
    expect(total).toBeLessThanOrEqual(61_000);
    expect(Math.max(...waits)).toBe(100);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("removes a copy and a journal beside it; false when it can't", async () => {
    const dir = folderWith(["c.db", "c.db-journal"]);
    expect(await removeBackup(path.join(dir, "c.db"), nodeBackupFs, noWait)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    const stuck = { ...nodeBackupFs, rmSync: () => { throw errno("EBUSY"); } };
    expect(await removeBackup(path.join(dir, "c.db"), stuck, noWait)).toBe(false);
  });
});

describe("pruneBackups", () => {
  it("keeps one copy for at most 14 days, judged by the time in its name", () => {
    expect([BACKUP_KEEP, BACKUP_MAX_AGE_DAYS]).toEqual([1, 14]);
    const fresh = name(daysBefore(13));
    const old = name(daysBefore(15));
    const dir = folderWith(["app.db", fresh, old]);
    const result = pruneBackups(path.join(dir, "app.db"), NOW);
    expect(result).toEqual({ deleted: [path.join(dir, old)], failed: [] });
    expect(readdirSync(dir).sort()).toEqual(["app.db", fresh].sort());

    // A copy made exactly 14 days ago is due; the mtime (just now) doesn't matter.
    const due = name(daysBefore(14));
    writeFileSync(path.join(dir, due), "SQLite format 3\0");
    expect(pruneBackups(path.join(dir, "app.db"), NOW).deleted).toEqual([path.join(dir, due)]);
  });

  it("keeps only the newest copy, counting -n as later within the same second", () => {
    const a = name(daysBefore(3));
    const b = name(daysBefore(1));
    const b2 = name(daysBefore(1), "-2");
    const dir = folderWith(["app.db", a, b, b2]);
    expect(pruneBackups(path.join(dir, "app.db"), NOW).deleted).toEqual([path.join(dir, a), path.join(dir, b)].sort());
    expect(readdirSync(dir).sort()).toEqual(["app.db", b2].sort());
  });

  it("keeps a copy up to a day in the future (the clock stepped back), and deletes one further ahead", () => {
    expect(BACKUP_FUTURE_SKEW_MS).toBe(24 * 60 * 60_000);
    const minutesAhead = name(new Date(NOW.getTime() + 5 * 60_000));
    const dayAhead = name(new Date(NOW.getTime() + BACKUP_FUTURE_SKEW_MS));
    const twoDaysAhead = name(daysBefore(-2));
    const dir = folderWith(["app.db", minutesAhead, dayAhead, twoDaysAhead]);
    // A day ahead isn't expired for being ahead, and is the newest; the 5-minute one goes as older.
    expect(pruneBackups(path.join(dir, "app.db"), NOW).deleted).toEqual([path.join(dir, minutesAhead), path.join(dir, twoDaysAhead)].sort());
    expect(readdirSync(dir).sort()).toEqual(["app.db", dayAhead].sort());
    const alone = folderWith(["app.db", minutesAhead]);
    expect(pruneBackups(path.join(alone, "app.db"), NOW).deleted).toEqual([]);
  });

  it("never deletes the copy this start made, and counts it as the newest", () => {
    const mine = name(daysBefore(0));
    const older = name(daysBefore(1));
    const dir = folderWith(["app.db", mine, older]);
    const result = pruneBackups(path.join(dir, "app.db"), daysBefore(-30), { justMade: path.join(dir, mine) });
    expect(result.deleted).toEqual([path.join(dir, older)]);
    expect(readdirSync(dir).sort()).toEqual(["app.db", mine].sort());
  });

  it("leaves a copy newer than this start's to the start that made it, but not one dated in the future", () => {
    const at = new Date("2026-12-11T06:30:05.000Z");
    const x = path.basename(backupFilePath("/x/app.db", at));
    const x2 = path.basename(backupFilePath("/x/app.db", at, 2));
    const x3 = path.basename(backupFilePath("/x/app.db", at, 3));
    const older = name(daysBefore(1));
    const ahead = name(new Date(NOW.getTime() + 60 * 60_000));
    const dir = folderWith(["app.db", x, x2, x3, older, ahead]);
    const result = pruneBackups(path.join(dir, "app.db"), NOW, { justMade: path.join(dir, x2) });
    expect(result.deleted).toEqual([x, older, ahead].map((file) => path.join(dir, file)).sort());
    expect(readdirSync(dir).sort()).toEqual(["app.db", x2, x3].sort());
  });

  it("never lets an empty copy push out a good one", () => {
    const good = name(daysBefore(2));
    const empty = name(daysBefore(1));
    const dir = folderWith(["app.db", good]);
    writeFileSync(path.join(dir, empty), "");
    expect(pruneBackups(path.join(dir, "app.db"), NOW).deleted).toEqual([path.join(dir, empty)]);
    expect(readdirSync(dir).sort()).toEqual(["app.db", good].sort());
  });

  it("sweeps a .partial left by an interrupted start, but not one another start may still be writing", () => {
    expect(PARTIAL_STALE_MS).toBe(10 * 60_000);
    const minutes = (m: number) => name(new Date(NOW.getTime() + m * 60_000), "") + ".partial";
    const [stale, live, aheadLive, aheadStale] = [minutes(-11), minutes(-1), minutes(1), minutes(11)];
    const dir = folderWith(["app.db", stale, live, aheadLive, aheadStale]);
    expect(pruneBackups(path.join(dir, "app.db"), NOW).deleted).toEqual([path.join(dir, aheadStale), path.join(dir, stale)].sort());
    expect(readdirSync(dir).sort()).toEqual(["app.db", live, aheadLive].sort());
  });

  it("sweeps a stale .partial's journal, with it or alone, without counting it as a copy", () => {
    const minutes = (m: number) => name(new Date(NOW.getTime() + m * 60_000), "") + ".partial";
    // Dated ahead (the clock stepped back) as a .partial is: further than 10 minutes is stale too.
    const [stale, orphan, live, aheadStale, aheadLive] = [minutes(-11), minutes(-12), minutes(-1), minutes(11), minutes(1)];
    const journals = [stale, orphan, live, aheadStale, aheadLive].map((partial) => `${partial}-journal`);
    const finalJournal = `${name(daysBefore(1))}-journal`;
    const dir = folderWith(["app.db", stale, live, ...journals, finalJournal]);
    expect(pruneBackups(path.join(dir, "app.db"), NOW)).toEqual({ deleted: [path.join(dir, stale)], failed: [] });
    expect(readdirSync(dir).sort()).toEqual(["app.db", live, `${live}-journal`, `${aheadLive}-journal`, finalJournal].sort());
  });

  // A journal beside a final copy is no copy: matched as one, it would be the newest and push the
  // real copy out (BACKUP_KEEP is 1; PR #92 round 1, lens 3 m2).
  it("never counts a final copy's journal as a copy, so the copy it stands beside stays", () => {
    const copy = name(daysBefore(2));
    const stray = `${name(daysBefore(1))}-journal`;
    const dir = folderWith(["app.db", copy, stray]);
    expect(pruneBackups(path.join(dir, "app.db"), NOW)).toEqual({ deleted: [], failed: [] });
    expect(readdirSync(dir).sort()).toEqual(["app.db", copy, stray].sort());
  });

  it("reports nothing when a stale journal can't be removed, and still removes its .partial", () => {
    const partial = name(new Date(NOW.getTime() - 11 * 60_000), "") + ".partial";
    const dir = folderWith(["app.db", partial, `${partial}-journal`]);
    const removed: string[] = [];
    const fs: BackupFs = {
      ...nodeBackupFs,
      rmSync(file, options) {
        if (file.endsWith("-journal")) throw errno("EBUSY");
        removed.push(file);
        rmSync(file, options);
      },
    };
    expect(pruneBackups(path.join(dir, "app.db"), NOW, { fs })).toEqual({ deleted: [path.join(dir, partial)], failed: [] });
    expect(removed).toEqual([path.join(dir, partial)]);
    expect(readdirSync(dir).sort()).toEqual(["app.db", `${partial}-journal`].sort());
  });

  it("touches only this database's copies: another database's, look-alikes and the database itself stay", () => {
    const stamp = "20261210T000000Z";
    const mine = [`맥주 모의 심사(1).backup-${stamp}.db`, `맥주 모의 심사(1).backup-20261201T000000Z.db`];
    const others = [
      "맥주 모의 심사(1).db",
      `맥주 모의 심사.backup-${stamp}.db`,
      `맥주 모의 심사(1)x.backup-${stamp}.db`,
      `맥주 모의 심사(1).backup-${stamp}.db.bak`,
      `맥주 모의 심사(1).backup-${stamp}.sqlite`,
      `맥주 모의 심사(1).backup-latest.db`,
      "notes.txt",
    ];
    const dir = folderWith([...mine, ...others]);
    const result = pruneBackups(path.join(dir, "맥주 모의 심사(1).db"), NOW, { maxAgeDays: 1 });
    expect(result.deleted).toEqual(mine.map((file) => path.join(dir, file)).sort());
    expect(readdirSync(dir).sort()).toEqual(others.sort());
  });

  it("matches the name case-insensitively on macOS and Windows only", () => {
    const copy = "APP.backup-20261101T000000Z.DB"; // 40 days old
    const dir = folderWith([copy]);
    expect(pruneBackups(path.join(dir, "app.db"), NOW, { platform: "linux" }).deleted).toEqual([]);
    expect(pruneBackups(path.join(dir, "app.db"), NOW, { platform: "darwin" }).deleted).toEqual([path.join(dir, copy)]);
    writeFileSync(path.join(dir, copy), "SQLite format 3\0");
    expect(pruneBackups(path.join(dir, "app.db"), NOW, { platform: "win32" }).deleted).toEqual([path.join(dir, copy)]);
  });

  it("reports a copy it couldn't delete and goes on with the rest, without throwing", () => {
    const a = name(daysBefore(20));
    const b = name(daysBefore(30));
    const dir = folderWith(["app.db", a, b]);
    const fs = {
      ...nodeBackupFs,
      rmSync: (file: string, options: { force: boolean }) => {
        if (file.endsWith(a)) throw errno("EBUSY");
        nodeBackupFs.rmSync(file, options);
      },
    };
    expect(pruneBackups(path.join(dir, "app.db"), NOW, { fs })).toEqual({ deleted: [path.join(dir, b)], failed: [path.join(dir, a)] });
  });

  it("does nothing when the folder doesn't exist yet", () => {
    expect(pruneBackups(path.join(tempDir(), "missing", "app.db"), NOW)).toEqual({ deleted: [], failed: [] });
  });
});
