// The database bootstrap the standalone server entry runs before Next starts
// (#60): create the database file's folder, apply the retention rule to the
// pre-migration backups, apply the bundled migrations
// (src/lib/migrations/runner.ts), seed the style reference, so a fresh
// install needs no Prisma CLI and no `npm run db:seed`, and VACUUM (#93).
import { mkdirSync } from "node:fs";
import path from "node:path";
import { type BackupFs, pruneBackups } from "@/lib/migrations/backups";
import { type MigrateDb, MigrationRefusal, migrateDatabase, readMigrations } from "@/lib/migrations/runner";
import { seedStyles } from "@/lib/styles/db";
import { vacuumDatabase, vacuumErrorMessage } from "@/lib/vacuum";

export type BootstrapResult = {
  /** Migrations applied by this start, in order. */
  applied: string[];
  /** The copy taken before applying them, or null. */
  backupFile: string | null;
  /** Style rows upserted (the whole reference, every start). */
  styles: number;
  /** Old copies deleted by the retention rule. */
  prunedBackups: number;
  /** Old copies the retention rule couldn't delete (retried at the next start). */
  unprunedBackups: string[];
  /** SQLite's message when this start's VACUUM failed (retried at the next start; the start goes on), else null. */
  vacuumError: string | null;
  /** A stop asked for while starting came before the VACUUM, so it didn't run (the next start runs it). */
  vacuumSkipped: boolean;
};

/**
 * `db` must be a client pinned to one connection (`connection_limit=1`) that
 * hasn't connected yet: the folder is created first (0700 if it is new: the
 * database holds password hashes and invite codes), and SQLite creates the
 * file itself on the first query.
 *
 * With `checkOpened`, the first query asks SQLite which file it opened
 * (`PRAGMA database_list`, the `main` row's `file`: SQLite's own resolution
 * of the path, links and `..` included) and hands it over; a message back,
 * or no such row, refuses (`MigrationRefusal`, kind "refused") before
 * anything is pruned, backed up, migrated or seeded, so at most the empty
 * file SQLite creates on opening a missing database is left (#87).
 *
 * Old backups are pruned on every start, before migrating, so the 14-day
 * bound holds even when no update ever comes; once this start has made a copy,
 * the older ones go too, so at most one copy is left.
 *
 * Last, every start VACUUMs (`vacuumDatabase`, #93), so what an account
 * deletion's own VACUUM couldn't remove (it failed, or the server stopped
 * first), and rows deleted before #93, don't stay in the file's free space.
 * Best effort: a failure is reported in the result (SQLite's message), never
 * refuses the start. Its time grows with the file (about 5 ms per MB on an
 * Apple M1 Max), so a stop asked for by then (`stopRequested`) skips it; one
 * that comes while it runs waits for it.
 */
export async function bootstrapDatabase(
  db: MigrateDb,
  options: {
    databaseFile: string;
    migrationsDir: string;
    now?: () => Date;
    fs?: BackupFs;
    checkOpened?: (openedFile: string) => string | null;
    /** Whether a stop was asked for while starting (the entry's `stopRequested`): then the VACUUM is skipped. */
    stopRequested?: () => boolean | Promise<boolean>;
  },
): Promise<BootstrapResult> {
  const { databaseFile, fs, checkOpened } = options;
  const now = options.now ?? (() => new Date());
  mkdirSync(path.dirname(databaseFile), { recursive: true, mode: 0o700 });
  if (checkOpened) {
    const databases = await db.$queryRaw<{ name: string; file: string | null }[]>`PRAGMA database_list`;
    const opened = databases.find((row) => row.name === "main")?.file ?? "";
    const problem = checkOpened(opened);
    if (problem !== null) throw new MigrationRefusal(problem);
  }
  const before = pruneBackups(databaseFile, now(), { fs });
  const migrations = readMigrations(options.migrationsDir);
  const { applied, backupFile } = await migrateDatabase(db, { migrations, databaseFile, now, fs });
  const after = backupFile ? pruneBackups(databaseFile, now(), { justMade: backupFile, fs }) : { deleted: [], failed: [] };
  // Idempotent, so it runs every start: an app update that changes the style data takes effect.
  const styles = await seedStyles(db);
  // After migrating, so it also removes what a migration deleted or rewrote.
  const vacuumSkipped = options.stopRequested ? await options.stopRequested() : false;
  const vacuum = vacuumSkipped ? null : await vacuumDatabase(db);
  const unpruned = [...new Set([...before.failed, ...after.failed])].filter((file) => !after.deleted.includes(file));
  return {
    applied,
    backupFile,
    styles,
    prunedBackups: before.deleted.length + after.deleted.length,
    unprunedBackups: unpruned,
    vacuumError: vacuum && !vacuum.ok ? vacuumErrorMessage(vacuum.error) : null,
    vacuumSkipped,
  };
}

/** The line the entry prints once the database is ready. */
export function bootstrapSummary(result: BootstrapResult): string {
  const parts = [
    result.applied.length === 0 ? "마이그레이션 없음(최신 상태)" : `마이그레이션 ${result.applied.length}개 적용`,
  ];
  if (result.backupFile) parts.push(`적용 전 백업: ${result.backupFile}`);
  if (result.prunedBackups > 0) parts.push(`오래된 백업 ${result.prunedBackups}개 삭제`);
  parts.push(`스타일 ${result.styles}개`);
  let line = `데이터베이스 준비 완료: ${parts.join(", ")}.`;
  if (result.unprunedBackups.length > 0) {
    line += ` 오래된 백업 ${result.unprunedBackups.length}개를 지우지 못했습니다(다음 시작 때 다시 시도합니다).`;
  }
  if (result.vacuumError !== null) {
    line += ` 삭제된 정보가 파일에 남지 않게 하는 정리(VACUUM)를 하지 못했습니다(다음 시작 때 다시 시도합니다): ${result.vacuumError}.`;
  }
  return line;
}
