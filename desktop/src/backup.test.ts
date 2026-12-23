// writeBackup on real files. CI also runs this file under Electron's Node
// (desktop.yml, electron-node), where the app's main process loads node:sqlite.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BACKUP_TARGET_CHANGED, BACKUP_WORK_PREFIX, removeBackupWork, writeBackup } from "./backup";

const GONE = "GONE-MEMBER-".repeat(300);

describe("writeBackup", () => {
  let dir: string;
  let database: string;
  let out: string;
  /** The app folder, where writeBackup makes its private work folder. */
  let work: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "beer-mock-judge-backup-"));
    database = path.join(dir, "data", "beer-mock-judge.db");
    out = path.join(dir, "saved");
    work = path.join(dir, "app");
    mkdirSync(path.dirname(database));
    mkdirSync(out);
    mkdirSync(work, { mode: 0o700 });
    const db = new DatabaseSync(database);
    // As the server's SQLite: no secure_delete, so deleted rows stay in the file's free space.
    db.exec("PRAGMA secure_delete = OFF; CREATE TABLE member (name TEXT)");
    db.prepare("INSERT INTO member VALUES (?), (?)").run("KEPT-MEMBER", GONE);
    db.prepare("DELETE FROM member WHERE name = ?").run(GONE);
    db.close();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("copies the live rows without the deleted ones' bytes, which a file copy keeps", async () => {
    expect(readFileSync(database).includes("GONE-MEMBER-")).toBe(true);
    const target = path.join(out, "backup.db");
    await writeBackup(database, target, work);
    expect(readFileSync(target).includes("GONE-MEMBER-")).toBe(false);
    const copy = new DatabaseSync(target, { readOnly: true });
    expect(copy.prepare("SELECT name FROM member").all().map((row) => row.name)).toEqual(["KEPT-MEMBER"]);
    copy.close();
    // Nothing else is left beside the copy (no journal), and the database is as it was.
    expect(readdirSync(out)).toEqual(["backup.db"]);
    expect(readdirSync(path.dirname(database))).toEqual(["beer-mock-judge.db"]);
  });

  it.skipIf(process.platform === "win32")("makes the copy readable by its owner only", async () => {
    const target = path.join(out, "backup.db");
    await writeBackup(database, target, work);
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  it("never writes an existing file, and leaves it as it was", async () => {
    const target = path.join(out, "backup.db");
    writeFileSync(target, "someone's file");
    await expect(writeBackup(database, target, work)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(target, "utf8")).toBe("someone's file");
  });

  it("refuses the live database as its own target, which stays whole", async () => {
    const before = readFileSync(database);
    await expect(writeBackup(database, database, work)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(database).equals(before)).toBe(true);
  });

  // O_CREAT|O_EXCL ("wx") refuses a link at the final part of the path, whether or not its target
  // exists, and never writes the target (gotchas/tooling/filesystem.md). A link above it is
  // followed, which is why the menu checks the real folder first (backupTargetRefusal).
  it.skipIf(process.platform === "win32")("refuses a symlink at the target, dangling or not, and never writes the link's target", async () => {
    const victim = path.join(dir, "victim.txt");
    writeFileSync(victim, "someone's file");
    const link = path.join(out, "backup.db");
    symlinkSync(victim, link);
    await expect(writeBackup(database, link, work)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(victim, "utf8")).toBe("someone's file");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    const nowhere = path.join(dir, "not-yet.db");
    const dangling = path.join(out, "dangling.db");
    symlinkSync(nowhere, dangling);
    await expect(writeBackup(database, dangling, work)).rejects.toMatchObject({ code: "EEXIST" });
    expect(existsSync(nowhere)).toBe(false);
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("follows a symlinked folder above the target", async () => {
    const elsewhere = path.join(dir, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(out, "folder-link"));
    await writeBackup(database, path.join(out, "folder-link", "backup.db"), work);
    expect(readdirSync(elsewhere)).toEqual(["backup.db"]);
  });

  it("removes the file it made when the copy fails, and its work folder", async () => {
    const notADatabase = path.join(dir, "data", "notes.txt");
    writeFileSync(notADatabase, "not a database, but long enough to have a header-sized start ".repeat(4));
    const target = path.join(out, "backup.db");
    await expect(writeBackup(notADatabase, target, work)).rejects.toThrow();
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(work)).toEqual([]);
  });

  it("makes the copy in a private work folder in the app folder, and leaves none behind", async () => {
    const seen: string[][] = [];
    // VACUUM INTO runs after the hook: the folder it writes in is the one left at the end, if any.
    await writeBackup(database, path.join(out, "backup.db"), work, { afterReserve: () => seen.push(readdirSync(work)) });
    expect(seen).toEqual([[]]);
    expect(readdirSync(work)).toEqual([]);
  });

  // VACUUM INTO opens its output by path and follows links (gotchas/sqlite.md), so the copy is
  // made elsewhere and written through the reserved file, which stays open.
  it.skipIf(process.platform === "win32")("writes only the file it reserved: a link swapped in at the target afterwards is never written", async () => {
    const victim = path.join(dir, "victim.txt");
    writeFileSync(victim, "someone's file");
    const target = path.join(out, "backup.db");
    const moved = path.join(out, "moved.db");
    const swap = () => {
      renameSync(target, moved);
      symlinkSync(victim, target);
    };
    await expect(writeBackup(database, target, work, { afterReserve: swap })).rejects.toThrow(BACKUP_TARGET_CHANGED);
    expect(readFileSync(victim, "utf8")).toBe("someone's file");
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    // The copy went into the reserved file, wherever it now is, with its mode.
    const copy = new DatabaseSync(moved, { readOnly: true });
    expect(copy.prepare("SELECT name FROM member").all().map((row) => row.name)).toEqual(["KEPT-MEMBER"]);
    copy.close();
    expect(statSync(moved).mode & 0o777).toBe(0o600);
    expect(readdirSync(work)).toEqual([]);
  });

  it("never makes a removed reservation again, and says the file is gone", async () => {
    const target = path.join(out, "backup.db");
    await expect(writeBackup(database, target, work, { afterReserve: () => unlinkSync(target) })).rejects.toThrow(BACKUP_TARGET_CHANGED);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(out)).toEqual([]);
    expect(readdirSync(work)).toEqual([]);
  });

  it("removes the work folders an earlier backup cut short left behind, even when this one is refused", async () => {
    const leftover = () => {
      mkdirSync(path.join(work, `${BACKUP_WORK_PREFIX}old`, "nested"), { recursive: true, mode: 0o700 });
      writeFileSync(path.join(work, `${BACKUP_WORK_PREFIX}old`, "copy.db"), "a full copy");
    };
    leftover();
    await writeBackup(database, path.join(out, "backup.db"), work);
    expect(readdirSync(work)).toEqual([]);
    leftover();
    await expect(writeBackup(database, path.join(out, "backup.db"), work)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readdirSync(work)).toEqual([]);
  });
});

describe("removeBackupWork", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "beer-mock-judge-work-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("removes only the work folders, and a link among them without following it", () => {
    const app = path.join(dir, "app");
    const elsewhere = path.join(dir, "elsewhere");
    mkdirSync(path.join(app, `${BACKUP_WORK_PREFIX}a`), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(app, "data"), { mode: 0o700 });
    mkdirSync(elsewhere, { mode: 0o700 });
    writeFileSync(path.join(app, `${BACKUP_WORK_PREFIX}a`, "copy.db"), "x");
    writeFileSync(path.join(app, "data", "beer-mock-judge.db"), "x");
    writeFileSync(path.join(app, "settings.json"), "{}");
    writeFileSync(path.join(elsewhere, "keep.txt"), "x");
    if (process.platform !== "win32") symlinkSync(elsewhere, path.join(app, `${BACKUP_WORK_PREFIX}link`));
    removeBackupWork(app);
    expect(readdirSync(app).sort()).toEqual(["data", "settings.json"]);
    expect(readdirSync(elsewhere)).toEqual(["keep.txt"]);
    // A folder that doesn't exist is nothing to remove.
    expect(() => removeBackupWork(path.join(dir, "gone"))).not.toThrow();
  });
});
