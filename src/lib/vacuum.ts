// Rewrites the SQLite database file with only its live rows (#93).
//
// Prisma's SQLite is built without SECURE_DELETE, so a deleted or replaced
// row's bytes stay in the file's free space (a freed page, or the slack
// inside a page) until SQLite happens to reuse it. `deleteUserAccount` zeroes
// what its own transaction deletes (`PRAGMA secure_delete=ON`), but not the
// earlier versions an update left behind (a sheet's earlier draft text, a
// replaced critique) nor rows deleted before that fix; and on a full disk or
// a timeout it deletes without zeroing. VACUUM leaves none of them in the
// file: it copies the live rows into a temporary database and writes that
// back over the file, which it then truncates. Like any write, it needs
// SQLite's default rollback journal for that (Prisma's engine runs
// journal_mode=delete, and nothing here sets WAL).
//
// Run after each account deletion (`requestVacuum`, off the request path,
// coalesced) and at every standalone start (`bootstrapDatabase`), which
// retries one that failed. Never inside a transaction (SQLite refuses) or a
// migration (invariants/db.md). It needs free disk space of about twice what
// it keeps (the temporary copy and the rollback journal), and those two files
// are unlinked when it ends, not overwritten: the claim is about the database
// file only. It holds the database while it runs, and its time grows with the
// file: about 5 ms per MB on an Apple M1 Max (decisions.md 2026-12-22).
import type { PrismaClient } from "@/generated/prisma/client";

export type VacuumDb = Pick<PrismaClient, "$executeRaw">;

export type VacuumResult = { ok: true } | { ok: false; error: unknown };

/** VACUUM the database. Never throws: a failure (a full disk, another program's lock) comes back as `ok: false`. */
export async function vacuumDatabase(db: VacuumDb): Promise<VacuumResult> {
  try {
    await db.$executeRaw`VACUUM`;
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

/** SQLite's message for a failed VACUUM (Prisma's `meta.message` when it has one), one line, without a closing period. */
export function vacuumErrorMessage(error: unknown): string {
  const meta = (error as { meta?: { message?: unknown } } | null)?.meta;
  const message = typeof meta?.message === "string" ? meta.message : error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim().replace(/\.+$/, "");
}

/**
 * The shortest time from the end of one VACUUM the scheduler runs to the
 * start of the next. Account deletions are open to anyone who signs up (and
 * nothing rate-limits them yet, #5), and each VACUUM holds the app's one
 * connection for as long as the whole file takes; so however fast deletions
 * come, VACUUM holds it for at most one run per minute (plus the one that may
 * already be running when a deletion commits).
 */
export const VACUUM_MIN_GAP_MS = 60_000;

export type VacuumScheduler = {
  /**
   * Asks for a VACUUM of `db` and returns at once; never throws. At most one
   * VACUUM runs and one waits: a request while one waits joins it, and a
   * request while one runs (which may have started before the caller's
   * commit) gets one more run after it. A run starts no sooner than
   * `minGapMs` after the previous one ended.
   */
  request(db: VacuumDb): void;
  /** Resolves once no VACUUM is waiting or running. */
  idle(): Promise<void>;
};

export function createVacuumScheduler(options: {
  minGapMs: number;
  /** Told about a failed VACUUM; the next request retries it. */
  onFailure: (error: unknown) => void;
  now?: () => number;
  vacuum?: (db: VacuumDb) => Promise<VacuumResult>;
}): VacuumScheduler {
  const now = options.now ?? (() => Date.now());
  const vacuum = options.vacuum ?? vacuumDatabase;
  let target: VacuumDb | null = null;
  let waiting = false;
  let running = false;
  let again = false;
  let lastEnd: number | null = null;
  let idlers: (() => void)[] = [];

  const schedule = () => {
    waiting = true;
    const delay = lastEnd === null ? 0 : Math.max(0, lastEnd + options.minGapMs - now());
    setTimeout(() => void run(), delay);
  };

  const run = async () => {
    waiting = false;
    running = true;
    const result = await vacuum(target as VacuumDb).catch((error: unknown): VacuumResult => ({ ok: false, error }));
    running = false;
    lastEnd = now();
    if (!result.ok) {
      try {
        options.onFailure(result.error);
      } catch {
        // A failing logger must not stop the scheduler.
      }
    }
    if (again) {
      again = false;
      schedule();
      return;
    }
    const resolved = idlers;
    idlers = [];
    for (const resolve of resolved) resolve();
  };

  return {
    request(db) {
      target = db;
      if (waiting) return;
      if (running) {
        again = true;
        return;
      }
      schedule();
    },
    idle() {
      if (!waiting && !running) return Promise.resolve();
      return new Promise((resolve) => idlers.push(resolve));
    },
  };
}

// One per server process: the VACUUM after an account deletion. A module
// instance, so every deletion the process runs shares it.
const afterDeletion = createVacuumScheduler({
  minGapMs: VACUUM_MIN_GAP_MS,
  // Never the member's id or name: SQLite's message only.
  onFailure: (error) =>
    console.error(
      "VACUUM after an account deletion failed; the next account deletion (or the standalone server's next start) " +
        `retries it: ${vacuumErrorMessage(error)}`,
    ),
});

/**
 * Has the app's database VACUUMed after an account deletion: at once when no
 * VACUUM ran in the last `VACUUM_MIN_GAP_MS`, otherwise once that has passed,
 * together with every other deletion in between (`createVacuumScheduler`).
 * Call it after the response (Next's `after()`), and don't await anything it
 * starts: Next's stop waits for pending `after()` work, and a stop must not
 * wait for a VACUUM a minute away. A process that ends first leaves the bytes
 * to the next deletion or the standalone server's next start.
 */
export function requestVacuum(db: VacuumDb): void {
  afterDeletion.request(db);
}

/** Resolves once the deletion VACUUM is idle (tests). */
export function vacuumIdle(): Promise<void> {
  return afterDeletion.idle();
}
