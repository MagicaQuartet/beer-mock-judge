// The runtime migrator's pre-migration backups (#60): their names, how a copy
// is written so that a final name only ever holds a complete copy, and how
// long copies are kept (decisions.md 2026-12-11, "Pre-migration backup
// retention").
//
// A copy is written by `VACUUM INTO <final>.partial` and renamed to
// `<final>` only once SQLite has finished, so a start that is killed or runs
// out of disk mid-copy leaves at most a `.partial` (and its journal,
// `.partial-journal`); no migration runs until the copy has its final name
// (a rename that keeps failing refuses the start). The `.partial` name is
// reserved with an exclusive create first (`wx`), because `VACUUM INTO`
// accepts an existing empty file: without the reservation, two starts in the
// same second would write into the same file.
//
// Every backup holds every member's data, including accounts deleted later, so
// retention is bounded: at most the newest copy is kept, and it is deleted
// (best effort) at the first start 14 days or more after the time in its
// name, by the clock of that start.
import { closeSync, existsSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";

/** A copy is deleted at the first start this many days after the time in its name. */
export const BACKUP_MAX_AGE_DAYS = 14;
/** How many copies are kept at most (the newest). */
export const BACKUP_KEEP = 1;
/** A `.partial` older than this (by its name) is left over from an interrupted start. */
export const PARTIAL_STALE_MS = 10 * 60_000;
/**
 * A copy whose name's time is at most this far ahead of the clock isn't
 * deleted for being ahead: the clock may have stepped back since (an NTP
 * correction, or a dual-boot machine reading the hardware clock as local
 * time). Its `BACKUP_MAX_AGE_DAYS` still run from its name's time. A copy
 * further ahead counts as expired, so a clock that was far ahead can't keep a
 * copy forever. The bound is in the clock's time: in real time a copy can last
 * `BACKUP_MAX_AGE_DAYS` plus however far the clock that stamped it was
 * ahead of the clock at the start that deletes it (it ran ahead then, or was
 * set back since), when no start sees it more than this far ahead.
 */
export const BACKUP_FUTURE_SKEW_MS = 24 * 60 * 60_000;
const PARTIAL = ".partial";
const JOURNAL = "-journal";
const DAY_MS = 24 * 60 * 60_000;

/** The file operations the backups use; tests inject failures. */
export type BackupFs = {
  existsSync(file: string): boolean;
  openSync(file: string, flags: string, mode: number): number;
  closeSync(fd: number): void;
  renameSync(from: string, to: string): void;
  rmSync(file: string, options: { force: boolean }): void;
  readdirSync(dir: string): string[];
  statSync(file: string): { size: number };
};

export const nodeBackupFs: BackupFs = {
  existsSync,
  openSync,
  closeSync,
  renameSync,
  rmSync,
  readdirSync: (dir) => readdirSync(dir),
  statSync,
};

export type Sleep = (ms: number) => Promise<void>;
const sleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stampOf(at: Date): string {
  return at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function parseStamp(stamp: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(stamp);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
  const at = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return stampOf(at) === stamp ? at : null;
}

/**
 * `<name>.backup-<UTC stamp><ext>` next to the database, e.g.
 * `beer-mock-judge.backup-20261211T063000Z.db`; the `n`th copy of the same second
 * (n ≥ 2) gets `-<n>` after the stamp.
 */
export function backupFilePath(databaseFile: string, at: Date, n = 1): string {
  const ext = path.extname(databaseFile);
  const base = databaseFile.slice(0, databaseFile.length - ext.length);
  return `${base}.backup-${stampOf(at)}${n > 1 ? `-${n}` : ""}${ext}`;
}

/**
 * Picks the copy's final name and reserves `<final>.partial` with an
 * exclusive create (mode 0600), taking the next `-n` while either name is
 * taken. The final name is checked again after the reservation: another
 * start's rename of the same name may land between the first check and the
 * create, and renaming over it would replace that start's copy. Returns the
 * final name; the caller writes the `.partial`.
 */
export function reserveBackupFile(databaseFile: string, at: Date, fs: BackupFs = nodeBackupFs): string {
  for (let n = 1; ; n++) {
    const final = backupFilePath(databaseFile, at, n);
    if (fs.existsSync(final)) continue;
    try {
      fs.closeSync(fs.openSync(final + PARTIAL, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    if (!fs.existsSync(final)) return final;
    try {
      fs.rmSync(final + PARTIAL, { force: true });
    } catch {
      // An empty reservation; a later start's sweep removes it.
    }
  }
}

export function isLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

/**
 * Runs `op`, retrying up to `attempts` times while it fails with EPERM, EBUSY
 * or EACCES, waiting `delay(attempt)` ms in between: on Windows a just-written
 * file is often held for a moment by antivirus or the indexer, and Node
 * retries neither `renameSync` nor a single-file `rmSync` by itself.
 */
export async function retryWhileLocked(
  op: () => void,
  attempts = 10,
  wait: Sleep = sleep,
  delay: (attempt: number) => number = (attempt) => 50 * attempt,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      op();
      return;
    } catch (error) {
      if (attempt >= attempts || !isLockError(error)) throw error;
      await wait(delay(attempt));
    }
  }
}

/** How `finishBackup` retries a locked rename: about 60 s in all, as graceful-fs does on Windows. */
export const RENAME_RETRY = { attempts: 605, delay: (attempt: number) => Math.min(10 * attempt, 100) };

/**
 * Renames a finished `<final>.partial` to `final`, retrying a locked rename
 * for about a minute (`RENAME_RETRY`). If it still fails, the `.partial` is
 * removed (best effort) and the error thrown: the caller refuses to migrate
 * rather than run without a final-named copy.
 */
export async function finishBackup(final: string, fs: BackupFs = nodeBackupFs, wait: Sleep = sleep): Promise<void> {
  try {
    await retryWhileLocked(() => fs.renameSync(final + PARTIAL, final), RENAME_RETRY.attempts, wait, RENAME_RETRY.delay);
  } catch (error) {
    await removeBackup(final + PARTIAL, fs, wait);
    throw error;
  }
}

/** Best-effort delete of a copy (and a journal beside it); false if it couldn't be removed. */
export async function removeBackup(file: string, fs: BackupFs = nodeBackupFs, wait: Sleep = sleep): Promise<boolean> {
  try {
    await retryWhileLocked(() => fs.rmSync(file, { force: true }), 5, wait);
    fs.rmSync(`${file}-journal`, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** The partial name for `final`, where `VACUUM INTO` writes. */
export function partialOf(final: string): string {
  return final + PARTIAL;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type PruneResult = { deleted: string[]; failed: string[] };

/**
 * Applies the retention rule to `databaseFile`'s copies. Only names
 * `backupFilePath` produces (and their `.partial`) are touched; the base name
 * is matched literally, ignoring case on macOS and Windows, whose volumes
 * usually are case-insensitive. A final copy is deleted when:
 * - its name's time is `maxAgeDays` or more before `now`, or more than
 *   `BACKUP_FUTURE_SKEW_MS` after it (a clock that was far ahead would
 *   otherwise keep it forever; a time up to that far ahead isn't expired for
 *   being ahead, and its `maxAgeDays` still run from it);
 * - it is empty (no complete copy is ever empty);
 * - a newer copy is kept (at most `keep`).
 * A `.partial` is deleted when its name's time is more than
 * `PARTIAL_STALE_MS` from `now` (an interrupted start's leftover; one that is
 * younger may be another start's copy in progress). Its journal,
 * `<final>.partial-journal`, which a kill during `VACUUM INTO` leaves beside
 * it (SQLite's 512-byte header, no member data), goes by the same rule, alone
 * too, and is neither counted nor reported as a copy.
 * `justMade` (this start's final copy) is never deleted and takes one of the
 * `keep` places. The rule then leaves alone a copy newer than it (by name:
 * time, then `-n`) that isn't dated after `now`: that is another start's,
 * which may still be running, and the next start's prune handles it.
 * Deletes are best effort: a failure is reported, never thrown, and is
 * retried at the next start.
 */
export function pruneBackups(
  databaseFile: string,
  now: Date,
  options: {
    maxAgeDays?: number;
    keep?: number;
    justMade?: string | null;
    platform?: string;
    fs?: BackupFs;
  } = {},
): PruneResult {
  const { maxAgeDays = BACKUP_MAX_AGE_DAYS, keep = BACKUP_KEEP, justMade = null, platform = process.platform } = options;
  const fs = options.fs ?? nodeBackupFs;
  const dir = path.dirname(databaseFile);
  const ext = path.extname(databaseFile);
  const base = path.basename(databaseFile, ext);
  const ignoreCase = platform === "darwin" || platform === "win32";
  const pattern = new RegExp(
    `^${escapeRegExp(base)}\\.backup-(\\d{8}T\\d{6}Z)(?:-(\\d+))?${escapeRegExp(ext)}(${escapeRegExp(PARTIAL)}(${escapeRegExp(JOURNAL)})?)?$`,
    ignoreCase ? "i" : "",
  );
  const same = (a: string, b: string) =>
    ignoreCase ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);

  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { deleted: [], failed: [] };
  }

  type Stamp = { at: number; n: number; partial: boolean; journal: boolean };
  const parse = (name: string): Stamp | null => {
    const m = pattern.exec(name);
    const at = m ? parseStamp(m[1].toUpperCase()) : null;
    return m && at
      ? { at: at.getTime(), n: Number(m[2] ?? 1), partial: m[3] !== undefined, journal: m[4] !== undefined }
      : null;
  };
  const order = (x: Stamp, y: Stamp) => x.at - y.at || x.n - y.n;
  const mine = justMade === null ? null : parse(path.basename(justMade));

  const doomed: string[] = [];
  const journals: string[] = [];
  const live: (Stamp & { file: string })[] = [];
  for (const name of names) {
    const copy = parse(name);
    if (!copy) continue;
    const file = path.join(dir, name);
    if (justMade !== null && same(file, justMade)) continue;
    const age = now.getTime() - copy.at;
    if (copy.partial) {
      if (Math.abs(age) > PARTIAL_STALE_MS) (copy.journal ? journals : doomed).push(file);
      continue;
    }
    let size: number;
    try {
      size = fs.statSync(file).size;
    } catch {
      continue;
    }
    if (size === 0 || age < -BACKUP_FUTURE_SKEW_MS || age >= maxAgeDays * DAY_MS) doomed.push(file);
    else if (mine === null || order(copy, mine) < 0 || age < 0) live.push({ file, ...copy });
  }
  live.sort((x, y) => order(y, x));
  const slots = Math.max(keep - (justMade !== null ? 1 : 0), 0);
  for (const copy of live.slice(slots)) doomed.push(copy.file);

  const result: PruneResult = { deleted: [], failed: [] };
  for (const file of doomed.sort()) {
    try {
      fs.rmSync(file, { force: true });
      result.deleted.push(file);
    } catch {
      result.failed.push(file);
    }
  }
  for (const file of journals) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Holds no member data; the next start tries again.
    }
  }
  return result;
}
