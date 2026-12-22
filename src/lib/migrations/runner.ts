// The runtime migrator (#60): applies `prisma/migrations/*/migration.sql` to a
// SQLite database without the Prisma CLI, for the self-contained server bundle
// (`npm run build:standalone`, scripts/server-entry.ts). The contract a future
// migration must keep is in .claude/pm/knowledge/invariants/db.md.
//
// It records each migration in `_prisma_migrations` the way `prisma migrate
// deploy` does (same table, checksum = sha256 hex of the file, timestamps in
// epoch milliseconds, applied_steps_count 1), so the CLI and this runner agree
// on what a database holds. Unlike the CLI, which runs a SQLite migration
// statement by statement with no transaction (a failure leaves the statements
// before it applied, plus a "failed" row), each migration here runs in one
// transaction with its history row: it is applied whole or not at all, and a
// failure leaves no row, so the next start simply retries it.
//
// Foreign keys are switched off once on the pinned connection before the
// first pending migration's transaction, and back on after the last one (also
// after a failure). That is SQLite's own recipe for schema changes
// (sqlite.org/lang_altertable.html, "Making Other Kinds Of Table Schema
// Changes"): `PRAGMA foreign_keys` is a no-op inside a transaction, and with
// it on, the DROP TABLE of a Prisma `RedefineTables` block would run the ON
// DELETE CASCADE actions of every table that references the dropped one.
// Each migration runs `PRAGMA foreign_key_check` before its commit instead.
// The same switch means ON DELETE / ON UPDATE actions never fire inside a
// migration here, while they do under the CLI and `createTestDb()`; a
// migration must delete or update child rows itself (invariants/db.md). This
// needs a client pinned to ONE connection (`connection_limit=1`); the runner
// checks that the PRAGMA took effect.
//
// The *Unsafe APIs are used ONLY for the statements of our own bundled
// migration files (`$queryRawUnsafe`) and for Prisma's history-table DDL
// below, a constant (`$executeRawUnsafe`); invariants/db.md names this
// exception. Statements go through `$queryRawUnsafe`, not
// `$executeRawUnsafe`, because the latter fails on any statement that returns
// rows (e.g. `PRAGMA foreign_key_check` in an older Prisma RedefineTables
// block).
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { PrismaClient } from "@/generated/prisma/client";
import {
  type BackupFs,
  finishBackup,
  isLockError,
  nodeBackupFs,
  partialOf,
  removeBackup,
  reserveBackupFile,
  type Sleep,
} from "@/lib/migrations/backups";
import { splitSqlStatements } from "@/lib/migrations/split";

/** One `prisma/migrations/<name>/migration.sql`. */
export type Migration = {
  name: string;
  sql: string;
  /** sha256 hex of the file's bytes, as Prisma records it. */
  checksum: string;
};

/** The migrations under `dir`, in name order (the timestamp prefix makes that apply order). */
export function readMigrations(dir: string): Migration[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => {
      const bytes = readFileSync(path.join(dir, name, "migration.sql"));
      return { name, sql: bytes.toString("utf8"), checksum: createHash("sha256").update(bytes).digest("hex") };
    });
}

/**
 * Why the database wasn't brought up to date; the message is for the person
 * running the app. `kind` is "busy" when another program held the database
 * (nothing is wrong with it: closing that program and starting again works).
 */
export class MigrationRefusal extends Error {
  override name = "MigrationRefusal";
  readonly kind: "refused" | "busy";

  constructor(message: string, options: { cause?: unknown; kind?: "refused" | "busy" } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.kind = options.kind ?? "refused";
  }
}

/** What the runner needs: raw reads and writes, and interactive transactions. */
export type MigrateDb = Pick<PrismaClient, "$queryRaw" | "$executeRaw" | "$transaction">;

export type MigrateResult = {
  /** The migrations applied by this call, in order. */
  applied: string[];
  /**
   * The copy taken before applying them (always under its final name), or
   * null: nothing was pending, the database was empty, or nothing got applied
   * and the copy was deleted.
   */
  backupFile: string | null;
};

/** One migration's transaction may run this long (a table redefinition copies every row). */
export const MIGRATION_TIMEOUT_MS = 10 * 60_000;

/**
 * Prisma's own DDL for its history table (prisma-engines, SQLite flavour),
 * whitespace included, so `sqlite_master` matches a database that
 * `prisma migrate deploy` created.
 */
const CREATE_HISTORY_TABLE = `CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    "id"                    TEXT PRIMARY KEY NOT NULL,
    "checksum"              TEXT NOT NULL,
    "finished_at"           DATETIME,
    "migration_name"        TEXT NOT NULL,
    "logs"                  TEXT,
    "rolled_back_at"        DATETIME,
    "started_at"            DATETIME NOT NULL DEFAULT current_timestamp,
    "applied_steps_count"   INTEGER UNSIGNED NOT NULL DEFAULT 0
)`;

type HistoryRow = { name: string; finished: bigint | number; rolledBack: bigint | number };

/** The messages of `error` and its causes, outermost first. */
function messagesOf(error: unknown): string[] {
  const messages: string[] = [];
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    const meta = (current as { meta?: { message?: unknown } }).meta;
    if (typeof meta?.message === "string") messages.push(meta.message);
    if (current instanceof Error) messages.push(current.message);
    current = (current as { cause?: unknown }).cause;
  }
  return messages;
}

/** SQLite's message for `error` (Prisma's `meta.message` when it has one), without a closing period. */
function sqliteMessage(error: unknown): string {
  const meta = (error as { meta?: { message?: unknown } } | null)?.meta;
  const message = typeof meta?.message === "string" ? meta.message : error instanceof Error ? error.message : String(error);
  return message.trim().replace(/\.+$/, "");
}

/**
 * Another connection holds the database: SQLite's busy wait (Prisma's
 * `socket_timeout`, about 5 s by default) ran out. Prisma reports it as P1008
 * "Socket timeout"; a raw query may say "database is locked".
 */
export function isBusyError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if ((current as { code?: unknown }).code === "P1008") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return messagesOf(error).some((message) =>
    /socket timeout|database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message),
  );
}

/**
 * A storage failure (I/O error, full disk, a corrupt file): the database
 * file's state may rest on its journal, so a backup must be kept. Prisma's
 * raw errors give SQLite's extended code ("Code: `778`" is SQLITE_IOERR_WRITE).
 */
export function isStorageError(error: unknown): boolean {
  return messagesOf(error).some((message) => {
    if (/disk I\/O error|disk is full|malformed|not a database|SQLITE_(IOERR|FULL|CORRUPT|NOTADB)/i.test(message)) return true;
    const code = /Code: `(\d+)`/.exec(message);
    return code !== null && [10, 11, 13, 26].includes(Number(code[1]) & 0xff);
  });
}

/**
 * Brings the database up to `migrations` (from `readMigrations`).
 *
 * Refuses (MigrationRefusal, nothing written) when the database
 * - has tables but no `_prisma_migrations` (not a database these migrations made),
 * - records a failed migration (`finished_at` and `rolled_back_at` both null,
 *   which only the Prisma CLI leaves behind),
 * - records an applied migration that `migrations` lacks (a newer app's database), or
 * - already breaks a foreign key before anything is applied.
 * Rows marked rolled back are ignored, as the CLI does.
 *
 * Otherwise applies every migration not yet recorded, in name order, each in
 * its own transaction; a database already up to date is not written at all.
 * Before the first one, a non-empty database is copied next to itself
 * (`backups.ts`) with `VACUUM INTO`, which gives a consistent copy through the
 * open connection even if a hot journal or WAL file exists; nothing is
 * applied unless the copy got its final name (refused otherwise). The copy is
 * deleted again when nothing got applied and the database is known to be
 * unchanged (a clean rollback, or every migration already applied by another
 * start); it is kept after a storage error.
 */
export async function migrateDatabase(
  db: MigrateDb,
  options: { migrations: readonly Migration[]; databaseFile: string; now?: () => Date; fs?: BackupFs; sleep?: Sleep },
): Promise<MigrateResult> {
  const { migrations, databaseFile } = options;
  const now = options.now ?? (() => new Date());
  const fs = options.fs ?? nodeBackupFs;
  if (migrations.length === 0) throw new Error("No migrations to apply: the bundle's prisma/migrations is missing or empty.");

  const tables = await db.$queryRaw<{ name: string }[]>`
    SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND substr("name", 1, 7) <> 'sqlite_'`;
  const hasHistory = tables.some((table) => table.name === "_prisma_migrations");
  if (tables.length > 0 && !hasHistory) {
    throw new MigrationRefusal(
      "데이터베이스에 마이그레이션 기록(_prisma_migrations)은 없는데 다른 테이블이 있습니다. " +
        "이 앱이 만든 데이터베이스가 아닌 것 같으니 DATABASE_URL이 올바른 파일을 가리키는지 확인해 주세요.",
    );
  }

  const rows = hasHistory
    ? await db.$queryRaw<HistoryRow[]>`
        SELECT "migration_name" AS "name", "finished_at" IS NOT NULL AS "finished", "rolled_back_at" IS NOT NULL AS "rolledBack"
        FROM "_prisma_migrations"`
    : [];
  const active = rows.filter((row) => !Number(row.rolledBack));
  const failed = active.filter((row) => !Number(row.finished)).map((row) => row.name);
  if (failed.length > 0) {
    throw new MigrationRefusal(
      `데이터베이스에 끝나지 않은(실패한) 마이그레이션 기록이 있습니다: ${failed.join(", ")}. ` +
        "적용 전 백업 파일로 되돌리거나, 개발 환경이라면 `npx prisma migrate resolve`로 정리해 주세요.",
    );
  }
  const known = new Set(migrations.map((migration) => migration.name));
  const unknown = active.filter((row) => !known.has(row.name)).map((row) => row.name);
  if (unknown.length > 0) {
    // Given before the standalone entry's check for data files in the bundle (exit 25), so an
    // update or a reinstall over the server folder could delete one: it is moved aside first (#98).
    throw new MigrationRefusal(
      `이 앱이 모르는 마이그레이션이 데이터베이스에 적용되어 있습니다: ${unknown.join(", ")}. ` +
        "더 새로운 버전의 앱이 쓰던 데이터베이스일 수 있으니, 서버 폴더를 다른 이름으로 옮겨 두고 최신 버전의 서버 폴더를 새로 복사해 주세요" +
        "(앱이라면 앱 폴더 밖으로 옮긴 뒤 최신 버전으로 업데이트해 주세요).",
    );
  }

  const done = new Set(active.map((row) => row.name));
  const pending = migrations.filter((migration) => !done.has(migration.name));
  if (pending.length === 0) return { applied: [], backupFile: null };

  let backupFile: string | null = null;
  if (tables.length > 0) {
    // One orphan row fails every migration's own check, so name the real cause up front.
    const violations = await db.$queryRaw<unknown[]>`PRAGMA foreign_key_check`;
    if (violations.length > 0) {
      throw new MigrationRefusal(
        `데이터베이스에 이미 외래 키 제약을 어기는 데이터가 ${violations.length}건 있어 마이그레이션을 적용하지 않았습니다. ` +
          "업데이트 전부터 저장되어 있던 데이터의 문제이며, 데이터베이스는 바뀌지 않았습니다.",
      );
    }
    backupFile = await takeBackup(db, databaseFile, now(), fs, options.sleep);
  }

  const applied: string[] = [];
  let current: Migration | null = null;
  try {
    const [{ foreign_keys: fkSetting }] = await db.$queryRaw<{ foreign_keys: bigint | number }[]>`PRAGMA foreign_keys`;
    const foreignKeysWereOn = Number(fkSetting) === 1;
    if (foreignKeysWereOn) await db.$executeRaw`PRAGMA foreign_keys=OFF`;
    try {
      for (const migration of pending) {
        current = migration;
        if (await applyOne(db, migration, now)) applied.push(migration.name);
      }
    } finally {
      if (foreignKeysWereOn) await db.$executeRaw`PRAGMA foreign_keys=ON`;
    }
  } catch (error) {
    const unchanged = applied.length === 0 && !isStorageError(error);
    if (backupFile !== null && unchanged && (await removeBackup(backupFile, fs, options.sleep))) backupFile = null;
    throw new MigrationRefusal(failureMessage(current?.name ?? pending[0].name, error, applied.length, backupFile), {
      cause: error,
      kind: isBusyError(error) ? "busy" : "refused",
    });
  }
  // Every pending migration was applied by another start in the meantime: the copy duplicates the database.
  if (applied.length === 0 && backupFile !== null && (await removeBackup(backupFile, fs, options.sleep))) backupFile = null;
  return { applied, backupFile };
}

function failureMessage(name: string, error: unknown, appliedCount: number, backupFile: string | null): string {
  let message: string;
  if (error instanceof MigrationRefusal) {
    message = error.message;
  } else if (isBusyError(error)) {
    message =
      `다른 프로그램이 데이터베이스 파일을 쓰고 있어 마이그레이션 ${name}을(를) 적용하지 못했습니다` +
      `${appliedCount === 0 ? "(데이터베이스는 바뀌지 않았습니다)" : ""}. ` +
      "그 파일을 연 프로그램(먼저 실행한 서버, DB 편집 도구 등)을 닫고 다시 시작해 주세요.";
  } else if (isStorageError(error)) {
    message =
      `마이그레이션 ${name}을(를) 적용하는 중 저장 장치 오류가 났습니다: ${sqliteMessage(error)}. ` +
      "데이터베이스 파일이 있는 디스크의 남은 공간과 상태를 확인해 주세요.";
  } else {
    message = `마이그레이션 ${name}을(를) 적용하지 못해 되돌렸습니다: ${sqliteMessage(error)}.`;
  }
  if (appliedCount > 0) message += ` 그 앞의 마이그레이션 ${appliedCount}개는 적용되었습니다.`;
  return backupFile === null ? message : `${message} 적용 전 백업: ${backupFile}`;
}

/**
 * Copies the database to a new backup name (`backups.ts`) and returns it. A
 * copy that fails, or can't be given its final name, leaves no file under a
 * final name and refuses: no migration runs without a complete copy.
 */
async function takeBackup(db: MigrateDb, databaseFile: string, at: Date, fs: BackupFs, sleep?: Sleep): Promise<string> {
  let final: string;
  try {
    final = reserveBackupFile(databaseFile, at, fs);
  } catch (error) {
    throw new MigrationRefusal(
      `업데이트 전에 데이터베이스 사본을 만들 수 없어 마이그레이션을 적용하지 않았습니다: ${sqliteMessage(error)}. ` +
        "데이터베이스 파일이 있는 폴더에 쓸 수 있는지 확인해 주세요.",
      { cause: error },
    );
  }
  try {
    await db.$executeRaw`VACUUM INTO ${partialOf(final)}`;
  } catch (error) {
    await removeBackup(partialOf(final), fs, sleep);
    const reason = isBusyError(error)
      ? "다른 프로그램이 데이터베이스 파일을 쓰고 있습니다. 그 파일을 연 프로그램을 닫고 다시 시작해 주세요."
      : `${sqliteMessage(error)}. 데이터베이스 파일이 있는 디스크의 남은 공간을 확인해 주세요.`;
    throw new MigrationRefusal(
      `업데이트 전에 데이터베이스 사본을 만들지 못해 마이그레이션을 적용하지 않았습니다(데이터베이스는 그대로입니다): ${reason}`,
      { cause: error, kind: isBusyError(error) ? "busy" : "refused" },
    );
  }
  try {
    await finishBackup(final, fs, sleep);
  } catch (error) {
    throw new MigrationRefusal(
      "업데이트 전에 만든 데이터베이스 사본의 이름을 바꾸지 못해 마이그레이션을 적용하지 않았습니다(데이터베이스는 그대로입니다): " +
        `${sqliteMessage(error)}. 그 폴더의 파일을 연 프로그램(백신 검사, 파일 색인, DB 편집 도구 등)을 닫고 다시 시작해 주세요.`,
      { cause: error, kind: isLockError(error) ? "busy" : "refused" },
    );
  }
  return final;
}

/** Applies one migration in its own transaction; false if another process already had. */
async function applyOne(db: MigrateDb, migration: Migration, now: () => Date): Promise<boolean> {
  return db.$transaction(
    async (tx) => {
      const [{ foreign_keys: fkSetting }] = await tx.$queryRaw<{ foreign_keys: bigint | number }[]>`PRAGMA foreign_keys`;
      if (Number(fkSetting) !== 0) {
        // The OFF went to another pooled connection: a DROP TABLE here could cascade.
        throw new Error("Foreign keys are on inside the migration transaction; the client must use connection_limit=1");
      }
      await tx.$executeRawUnsafe(CREATE_HISTORY_TABLE);
      // Another start may have applied it after our history read, while we waited for the write lock.
      const recorded = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM "_prisma_migrations"
        WHERE "migration_name" = ${migration.name} AND "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL`;
      if (recorded.length > 0) return false;

      const startedAt = now().getTime();
      for (const statement of splitSqlStatements(migration.sql)) {
        await tx.$queryRawUnsafe(statement);
      }
      const violations = await tx.$queryRaw<unknown[]>`PRAGMA foreign_key_check`;
      if (violations.length > 0) {
        throw new MigrationRefusal(
          `마이그레이션 ${migration.name}이(가) 외래 키 제약을 어기는 데이터 ${violations.length}건을 남겨 적용하지 않고 되돌렸습니다.`,
        );
      }
      await tx.$executeRaw`
        INSERT INTO "_prisma_migrations"
          ("id", "checksum", "finished_at", "migration_name", "logs", "rolled_back_at", "started_at", "applied_steps_count")
        VALUES (${randomUUID()}, ${migration.checksum}, ${now().getTime()}, ${migration.name}, NULL, NULL, ${startedAt}, 1)`;
      return true;
    },
    { maxWait: 10_000, timeout: MIGRATION_TIMEOUT_MS },
  );
}
