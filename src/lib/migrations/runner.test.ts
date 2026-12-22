import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { nodeBackupFs } from "@/lib/migrations/backups";
import { isBusyError, type MigrateDb, migrateDatabase, type Migration, MigrationRefusal, readMigrations } from "@/lib/migrations/runner";

const ROOT = path.resolve(__dirname, "../../..");
const MIGRATIONS = readMigrations(path.join(ROOT, "prisma", "migrations"));
const NAMES = MIGRATIONS.map((migration) => migration.name);

const tempDirs: string[] = [];
const clients: PrismaClient[] = [];
afterAll(async () => {
  for (const client of clients) await client.$disconnect();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** An empty database file in its own temp dir, with a client pinned to one connection as the entry's is. */
function freshDb(): { db: PrismaClient; file: string; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "beer-mock-judge-migrate-"));
  tempDirs.push(dir);
  const file = path.join(dir, "app.db");
  return { db: client(file), file, dir };
}

/** Another pinned client of `file` (a second app start); `query` is appended to the URL. */
function client(file: string, query = ""): PrismaClient {
  const db = new PrismaClient({ datasourceUrl: `file:${file}?connection_limit=1${query}` });
  clients.push(db);
  return db;
}

/** The history read migrateDatabase does before its transactions. */
function historyRead(db: PrismaClient) {
  return db.$queryRaw<unknown[]>`
    SELECT "migration_name" AS "name", "finished_at" IS NOT NULL AS "finished", "rolled_back_at" IS NOT NULL AS "rolledBack"
    FROM "_prisma_migrations"`;
}

/** `db`, except that its history read returns `rows`: what it read before another start applied more. */
function withStaleHistory(db: PrismaClient, rows: unknown[]): MigrateDb {
  return {
    $queryRaw: ((query: TemplateStringsArray, ...values: unknown[]) =>
      query.join("?").includes('AS "name"') ? Promise.resolve(rows) : db.$queryRaw(query, ...values)) as MigrateDb["$queryRaw"],
    $executeRaw: db.$executeRaw.bind(db) as MigrateDb["$executeRaw"],
    $transaction: db.$transaction.bind(db) as MigrateDb["$transaction"],
  };
}

const AT = new Date("2026-12-11T06:30:05.000Z");
const noWait = async () => undefined;

function extra(name: string, sql: string): Migration {
  return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
}

async function schemaOf(db: PrismaClient) {
  return db.$queryRaw<{ type: string; name: string; tbl_name: string; sql: string | null }[]>`
    SELECT "type", "name", "tbl_name", "sql" FROM "sqlite_master" ORDER BY "type", "name"`;
}

async function historyOf(db: PrismaClient) {
  return db.$queryRaw<
    {
      id: string;
      migration_name: string;
      checksum: string;
      logs: string | null;
      rolled_back_at: unknown;
      applied_steps_count: bigint;
      started: string;
      finished: string;
    }[]
  >`
    SELECT "id", "migration_name", "checksum", "logs", "rolled_back_at", "applied_steps_count",
      typeof("started_at") AS "started", typeof("finished_at") AS "finished"
    FROM "_prisma_migrations" ORDER BY "migration_name"`;
}

async function tableNames(db: PrismaClient): Promise<string[]> {
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' ORDER BY "name"`;
  return rows.map((row) => row.name);
}

function backupsIn(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes(".backup-"));
}

/** Runs the repo's Prisma CLI against `file` (no network: the update check is off). */
function prismaCli(args: string[], file: string) {
  return spawnSync(process.execPath, [path.join(ROOT, "node_modules", "prisma", "build", "index.js"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: `file:${file}`, CHECKPOINT_DISABLE: "1", PRISMA_HIDE_UPDATE_MESSAGE: "1" },
  });
}

describe("readMigrations", () => {
  it("lists every migration folder in name order with the file's sha256", () => {
    expect(NAMES).toEqual([...NAMES].sort());
    expect(NAMES[0]).toBe("20261018103706_add_auth");
    const bytes = readFileSync(path.join(ROOT, "prisma", "migrations", NAMES[0], "migration.sql"));
    expect(MIGRATIONS[0].checksum).toBe(createHash("sha256").update(bytes).digest("hex"));
  });
});

describe("migrateDatabase", () => {
  it(
    "gives a fresh database the schema `prisma migrate deploy` gives, and `migrate status` calls it up to date",
    async () => {
      const ours = freshDb();
      const result = await migrateDatabase(ours.db, { migrations: MIGRATIONS, databaseFile: ours.file });
      expect(result).toEqual({ applied: NAMES, backupFile: null });

      const cli = freshDb();
      const deploy = prismaCli(["migrate", "deploy"], cli.file);
      expect(deploy.status, deploy.stderr).toBe(0);

      expect(await schemaOf(ours.db)).toEqual(await schemaOf(cli.db));
      const mine = await historyOf(ours.db);
      const theirs = await historyOf(cli.db);
      const shape = (rows: typeof mine) => rows.map(({ id, ...rest }) => ({ ...rest, uuid: /^[0-9a-f-]{36}$/.test(id) }));
      expect(shape(mine)).toEqual(shape(theirs));
      expect(mine.map((row) => [row.started, row.finished, row.applied_steps_count])).toEqual(
        NAMES.map(() => ["integer", "integer", BigInt(1)]),
      );

      const status = prismaCli(["migrate", "status"], ours.file);
      expect(status.status, status.stdout + status.stderr).toBe(0);
      expect(status.stdout).toContain("Database schema is up to date!");
    },
    60_000,
  );

  it("applies only the missing tail, and a rerun on an up-to-date database writes nothing", async () => {
    const { db, file } = freshDb();
    const first = await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    expect(first.applied).toEqual(NAMES.slice(0, 3));
    const before = await historyOf(db);

    const second = await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file });
    expect(second.applied).toEqual(NAMES.slice(3));
    const after = await historyOf(db);
    expect(after.slice(0, 3)).toEqual(before);
    expect(after.map((row) => row.migration_name)).toEqual(NAMES);

    await db.$disconnect();
    const bytes = readFileSync(file);
    expect(await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file })).toEqual({
      applied: [],
      backupFile: null,
    });
    await db.$disconnect();
    expect(readFileSync(file).equals(bytes)).toBe(true);
  });

  it("backs up a non-empty database before migrating it, and only then", async () => {
    const { db, file, dir } = freshDb();
    expect((await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file })).backupFile).toBeNull();
    expect(backupsIn(dir)).toEqual([]);

    const result = await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file, now: () => AT });
    expect(result.backupFile).toBe(path.join(dir, "app.backup-20261211T063005Z.db"));
    // Written as .partial and renamed once complete: only the final name is left.
    expect(backupsIn(dir)).toEqual(["app.backup-20261211T063005Z.db"]);

    // The copy is the database as it was: three migrations, no later tables.
    const copy = new PrismaClient({ datasourceUrl: `file:${result.backupFile}` });
    clients.push(copy);
    expect((await historyOf(copy)).map((row) => row.migration_name)).toEqual(NAMES.slice(0, 3));
    expect(await tableNames(copy)).not.toContain("SheetCritique");
    expect(await tableNames(db)).toContain("SheetCritique");

    expect((await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file })).backupFile).toBeNull();
    expect(backupsIn(dir)).toHaveLength(1);
  });

  it("refuses a database that records a failed migration, and leaves it as it was", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    // What the Prisma CLI leaves when a migration fails: no finished_at, no rolled_back_at.
    await db.$executeRaw`INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "logs", "started_at", "applied_steps_count")
      VALUES ('failed-row', 'x', ${NAMES[3]}, 'boom', 0, 0)`;
    const tables = await tableNames(db);

    const refusal = migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file });
    await expect(refusal).rejects.toBeInstanceOf(MigrationRefusal);
    await expect(refusal).rejects.toThrow(new RegExp(`실패한\\) 마이그레이션 기록이 있습니다: ${NAMES[3]}`));
    expect(await tableNames(db)).toEqual(tables);
    expect(backupsIn(dir)).toEqual([]);

    // Once marked rolled back (as `prisma migrate resolve --rolled-back` does), the row is ignored.
    await db.$executeRaw`UPDATE "_prisma_migrations" SET "rolled_back_at" = 1 WHERE "id" = 'failed-row'`;
    expect((await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file })).applied).toEqual(NAMES.slice(3));
  });

  // Given before the standalone entry's data check (exit 25), so the server folder is moved aside
  // before a new copy, or out of the app folder before an update: either alone could delete a data
  // file there (#98).
  it("refuses a database that records a migration this build doesn't know (a newer app's), moving the server folder aside first", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file });
    const older = MIGRATIONS.slice(0, -1);
    const refusal = migrateDatabase(db, { migrations: older, databaseFile: file });
    await expect(refusal).rejects.toBeInstanceOf(MigrationRefusal);
    await expect(refusal).rejects.toMatchObject({ kind: "refused" });
    await expect(refusal).rejects.toThrow(
      `이 앱이 모르는 마이그레이션이 데이터베이스에 적용되어 있습니다: ${NAMES.at(-1)}. ` +
        "더 새로운 버전의 앱이 쓰던 데이터베이스일 수 있으니, 서버 폴더를 다른 이름으로 옮겨 두고 최신 버전의 서버 폴더를 새로 복사해 주세요" +
        "(앱이라면 앱 폴더 밖으로 옮긴 뒤 최신 버전으로 업데이트해 주세요).",
    );
    expect(backupsIn(dir)).toEqual([]);
  });

  it("refuses a non-empty database with no migration history", async () => {
    const { db, file } = freshDb();
    await db.$executeRaw`CREATE TABLE "notes" ("id" INTEGER PRIMARY KEY)`;
    await expect(migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file })).rejects.toThrow(
      /_prisma_migrations\)은 없는데 다른 테이블이 있습니다/,
    );
    expect(await tableNames(db)).toEqual(["notes"]);
  });

  it("redefines a table under FK-referencing rows without firing ON DELETE CASCADE", async () => {
    // Prisma 6.19's RedefineTables block for "User", which "Session" references
    // with ON DELETE CASCADE. Inside a transaction its `PRAGMA foreign_keys=OFF`
    // is a no-op, so unless the runner turns foreign keys off around the
    // transaction, DROP TABLE "User" deletes every session.
    const seed = extra(
      "99990101000000_seed_rows",
      `INSERT INTO "User" ("id", "username", "passwordHash", "adultAttestedAt") VALUES ('u1', 'alice', 'hash', CURRENT_TIMESTAMP);
INSERT INTO "Session" ("id", "userId", "expiresAt") VALUES ('s1', 'u1', CURRENT_TIMESTAMP);`,
    );
    const redefine = extra(
      "99990102000000_redefine_user",
      `-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "username" TEXT NOT NULL,
    "passwordHash" TEXT,
    "adultAttestedAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_User" ("adultAttestedAt", "createdAt", "id", "passwordHash", "username") SELECT "adultAttestedAt", "createdAt", "id", "passwordHash", "username" FROM "User";
DROP TABLE "User";
ALTER TABLE "new_User" RENAME TO "User";
CREATE UNIQUE INDEX "User_username_key" ON "User"("username");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
`,
    );
    const { db, file } = freshDb();
    await migrateDatabase(db, { migrations: [...MIGRATIONS, seed], databaseFile: file });
    const result = await migrateDatabase(db, { migrations: [...MIGRATIONS, seed, redefine], databaseFile: file });
    expect(result.applied).toEqual([redefine.name]);

    const session = await db.session.findUnique({ where: { id: "s1" }, include: { user: true } });
    expect(session?.user.username).toBe("alice");
    // Foreign keys are back on afterwards: a dangling userId is rejected.
    expect(await db.$queryRaw`PRAGMA foreign_keys`).toEqual([{ foreign_keys: BigInt(1) }]);
    await expect(
      db.$executeRaw`INSERT INTO "Session" ("id", "userId", "expiresAt") VALUES ('s2', 'NOPE', CURRENT_TIMESTAMP)`,
    ).rejects.toThrow();
  });

  it("rolls a failing migration back whole, records nothing for it and keeps the ones before it", async () => {
    const broken = extra(
      "99990101000000_broken",
      `CREATE TABLE "Half" ("id" INTEGER PRIMARY KEY);
INSERT INTO "NoSuchTable" ("id") VALUES (1);`,
    );
    const { db, file } = freshDb();
    const refusal = migrateDatabase(db, { migrations: [...MIGRATIONS, broken], databaseFile: file });
    await expect(refusal).rejects.toThrow(/99990101000000_broken을\(를\) 적용하지 못해 되돌렸습니다: no such table: NoSuchTable/);

    expect(await tableNames(db)).not.toContain("Half");
    expect((await historyOf(db)).map((row) => row.migration_name)).toEqual(NAMES);
    expect(await db.$queryRaw`PRAGMA foreign_keys`).toEqual([{ foreign_keys: BigInt(1) }]);
  });

  it("refuses a migration that leaves a foreign-key violation, and rolls it back", async () => {
    const orphan = extra(
      "99990101000000_orphan",
      `INSERT INTO "Session" ("id", "userId", "expiresAt") VALUES ('s1', 'nobody', CURRENT_TIMESTAMP);`,
    );
    const { db, file } = freshDb();
    await expect(migrateDatabase(db, { migrations: [...MIGRATIONS, orphan], databaseFile: file })).rejects.toThrow(
      new RegExp(
        `^마이그레이션 99990101000000_orphan이\\(가\\) 외래 키 제약을 어기는 데이터 1건을 남겨 적용하지 않고 되돌렸습니다\\. 그 앞의 마이그레이션 ${NAMES.length}개는 적용되었습니다\\.$`,
      ),
    );
    expect(await db.session.count()).toBe(0);
    expect((await historyOf(db)).map((row) => row.migration_name)).toEqual(NAMES);
  });

  it("runs statements that return rows, semicolons in literals and a trigger body", async () => {
    const custom = extra(
      "99990101000000_custom",
      `PRAGMA foreign_key_check;
SELECT 1;
CREATE TABLE "Note" ("id" INTEGER PRIMARY KEY, "body" TEXT NOT NULL, "edits" INTEGER NOT NULL DEFAULT 0);
INSERT INTO "Note" ("body") VALUES ('a; b; c');
CREATE TRIGGER "Note_edit" AFTER UPDATE OF "body" ON "Note" BEGIN
  UPDATE "Note" SET "edits" = "edits" + 1 WHERE "id" = NEW."id";
END;`,
    );
    const { db, file } = freshDb();
    expect((await migrateDatabase(db, { migrations: [...MIGRATIONS, custom], databaseFile: file })).applied).toContain(
      custom.name,
    );
    await db.$executeRaw`UPDATE "Note" SET "body" = 'd' WHERE "id" = 1`;
    expect(await db.$queryRaw`SELECT "body", "edits" FROM "Note"`).toEqual([{ body: "d", edits: 1 }]);
  });

  it("refuses to migrate when the foreign-keys switch didn't reach the transaction's connection", async () => {
    const { db, file } = freshDb();
    // Stands in for a pooled client whose PRAGMA landed on another connection.
    const unpinned: MigrateDb = {
      $queryRaw: db.$queryRaw.bind(db),
      $transaction: db.$transaction.bind(db) as MigrateDb["$transaction"],
      $executeRaw: ((query: TemplateStringsArray, ...values: unknown[]) =>
        query.join("?").includes("foreign_keys=OFF") ? Promise.resolve(0) : db.$executeRaw(query, ...values)) as MigrateDb["$executeRaw"],
    };
    await expect(migrateDatabase(unpinned, { migrations: MIGRATIONS, databaseFile: file })).rejects.toThrow(
      /connection_limit=1/,
    );
    expect(await tableNames(db)).toEqual([]);
  });

  it("refuses to run with no migrations", async () => {
    const { db, file } = freshDb();
    await expect(migrateDatabase(db, { migrations: [], databaseFile: file })).rejects.toThrow(/missing or empty/);
  });
});

describe("migrateDatabase: the migration contract under the runner", () => {
  const seedUser = extra(
    "99990101000000_seed_user",
    `INSERT INTO "User" ("id", "username", "passwordHash", "adultAttestedAt") VALUES ('u1', 'alice', 'hash', CURRENT_TIMESTAMP);
INSERT INTO "Session" ("id", "userId", "expiresAt") VALUES ('s1', 'u1', CURRENT_TIMESTAMP);`,
  );
  const deleteUser = extra("99990102000000_delete_user", `DELETE FROM "User" WHERE "id" = 'u1';`);

  it("fires no ON DELETE CASCADE inside a migration: a delete that relies on one is refused on a populated database", async () => {
    // The CLI and createTestDb() run this file with foreign keys on, so there the
    // session is cascade-deleted and the migration succeeds (shown at the end).
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: [...MIGRATIONS, seedUser], databaseFile: file });
    const refusal = migrateDatabase(db, { migrations: [...MIGRATIONS, seedUser, deleteUser], databaseFile: file });
    await expect(refusal).rejects.toThrow(/^마이그레이션 99990102000000_delete_user이\(가\) 외래 키 제약을 어기는 데이터 1건을 남겨/);
    expect(await db.user.count()).toBe(1);
    expect(await db.session.count()).toBe(1);
    expect((await historyOf(db)).map((row) => row.migration_name)).not.toContain(deleteUser.name);
    // Nothing applied and the database is unchanged, so the copy taken for this run is gone.
    expect(backupsIn(dir)).toEqual([]);

    await db.$executeRaw`DELETE FROM "User" WHERE "id" = 'u1'`;
    expect(await db.session.count()).toBe(0);
  });

  it("refuses up front, naming the stored data, when the database already breaks a foreign key", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file });
    await db.$executeRaw`PRAGMA foreign_keys=OFF`;
    await db.$executeRaw`INSERT INTO "Session" ("id", "userId", "expiresAt") VALUES ('s1', 'nobody', CURRENT_TIMESTAMP)`;
    await db.$executeRaw`PRAGMA foreign_keys=ON`;
    const index = extra("99990101000000_add_index", `CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");`);

    const refusal = migrateDatabase(db, { migrations: [...MIGRATIONS, index], databaseFile: file });
    await expect(refusal).rejects.toThrow(/^데이터베이스에 이미 외래 키 제약을 어기는 데이터가 1건 있어 마이그레이션을 적용하지 않았습니다\. 업데이트 전부터/);
    expect(backupsIn(dir)).toEqual([]);
    expect((await historyOf(db)).map((row) => row.migration_name)).toEqual(NAMES);
  });
});

describe("migrateDatabase: history rows another start wrote", () => {
  it("skips a migration another start applied after this one read the history, and drops its own copy", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    const stale = await historyRead(db);
    await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file });
    expect(backupsIn(dir)).toHaveLength(1);
    const before = backupsIn(dir);

    // This start still believes migrations 4… are pending: it copies the database, then
    // finds each one recorded inside its transaction and applies nothing.
    const result = await migrateDatabase(withStaleHistory(db, stale), {
      migrations: MIGRATIONS,
      databaseFile: file,
      now: () => new Date("2026-12-12T00:00:00.000Z"),
    });
    expect(result).toEqual({ applied: [], backupFile: null });
    expect((await historyOf(db)).map((row) => row.migration_name)).toEqual(NAMES);
    expect(backupsIn(dir)).toEqual(before);
  });

  it("doesn't count a rolled-back row as applied when it rechecks inside the transaction", async () => {
    const extraTable = extra("99990101000000_extra", `CREATE TABLE "Extra" ("id" INTEGER PRIMARY KEY);`);
    const { db, file } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file });
    // A finished row that `prisma migrate resolve --rolled-back` marked rolled back.
    await db.$executeRaw`INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "rolled_back_at", "started_at", "applied_steps_count")
      VALUES ('old-row', 'x', 1, ${extraTable.name}, 2, 0, 1)`;
    const result = await migrateDatabase(db, { migrations: [...MIGRATIONS, extraTable], databaseFile: file });
    expect(result.applied).toEqual([extraTable.name]);
    expect(await tableNames(db)).toContain("Extra");
  });

  it("ignores a rolled-back row of a migration this build doesn't know", async () => {
    const { db, file } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file });
    await db.$executeRaw`INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "rolled_back_at", "started_at", "applied_steps_count")
      VALUES ('gone-row', 'x', '99990101000000_gone', 1, 0, 0)`;
    expect(await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file })).toEqual({ applied: [], backupFile: null });
  });
});

describe("migrateDatabase: the pre-migration copy", () => {
  const broken = extra(
    "99990101000000_broken",
    `CREATE TABLE "Half" ("id" INTEGER PRIMARY KEY);
INSERT INTO "NoSuchTable" ("id") VALUES (1);`,
  );

  it("deletes its copy when the first pending migration rolls back (the database is unchanged)", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file });
    for (const minute of [0, 1]) {
      const refusal = migrateDatabase(db, {
        migrations: [...MIGRATIONS, broken],
        databaseFile: file,
        now: () => new Date(AT.getTime() + minute * 60_000),
      });
      await expect(refusal).rejects.toThrow(/^마이그레이션 99990101000000_broken을\(를\) 적용하지 못해 되돌렸습니다: no such table: NoSuchTable\.$/);
    }
    expect(backupsIn(dir)).toEqual([]);
  });

  it("keeps its copy and names it when a later migration fails after earlier ones committed", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    const refusal = migrateDatabase(db, { migrations: [...MIGRATIONS, broken], databaseFile: file, now: () => AT });
    const copy = path.join(dir, "app.backup-20261211T063005Z.db");
    await expect(refusal).rejects.toThrow(
      new RegExp(
        `되돌렸습니다: no such table: NoSuchTable\\. 그 앞의 마이그레이션 ${NAMES.length - 3}개는 적용되었습니다\\. 적용 전 백업: ${copy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      ),
    );
    expect(backupsIn(dir)).toEqual(["app.backup-20261211T063005Z.db"]);
  });

  it("keeps its copy after a storage error, even with nothing applied", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    const failingDisk: MigrateDb = {
      $queryRaw: db.$queryRaw.bind(db),
      $executeRaw: db.$executeRaw.bind(db) as MigrateDb["$executeRaw"],
      $transaction: (() => Promise.reject(new Error("Raw query failed. Code: `778`. Message: `disk I/O error`"))) as MigrateDb["$transaction"],
    };
    const refusal = migrateDatabase(failingDisk, { migrations: MIGRATIONS, databaseFile: file, now: () => AT });
    await expect(refusal).rejects.toThrow(/저장 장치 오류.*적용 전 백업: .*app\.backup-20261211T063005Z\.db$/);
    expect(backupsIn(dir)).toEqual(["app.backup-20261211T063005Z.db"]);
  });

  it("refuses, leaving no file under a backup name, when the copy can't be written", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    // A full disk: SQLite leaves the target empty and fails.
    const fullDisk: MigrateDb = {
      $queryRaw: db.$queryRaw.bind(db),
      $transaction: db.$transaction.bind(db) as MigrateDb["$transaction"],
      $executeRaw: ((query: TemplateStringsArray, ...values: unknown[]) => {
        if (!query.join("?").includes("VACUUM INTO")) return db.$executeRaw(query, ...values);
        writeFileSync(String(values[0]), "");
        return Promise.reject(new Error("Raw query failed. Code: `13`. Message: `database or disk is full`"));
      }) as MigrateDb["$executeRaw"],
    };
    const refusal = migrateDatabase(fullDisk, { migrations: MIGRATIONS, databaseFile: file, now: () => AT });
    await expect(refusal).rejects.toBeInstanceOf(MigrationRefusal);
    await expect(refusal).rejects.toThrow(/^업데이트 전에 데이터베이스 사본을 만들지 못해 마이그레이션을 적용하지 않았습니다.*database or disk is full.*남은 공간/);
    expect(backupsIn(dir)).toEqual([]);
    expect((await historyOf(db)).map((row) => row.migration_name)).toEqual(NAMES.slice(0, 3));
  });

  it("refuses to migrate, leaving no copy at all, when the finished copy can't be given its final name", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    let renames = 0;
    const locked = {
      ...nodeBackupFs,
      renameSync: () => {
        renames++;
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      },
    };
    const refusal = migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file, now: () => AT, fs: locked, sleep: noWait });
    await expect(refusal).rejects.toMatchObject({ name: "MigrationRefusal", kind: "busy" });
    await expect(refusal).rejects.toThrow(
      /^업데이트 전에 만든 데이터베이스 사본의 이름을 바꾸지 못해 마이그레이션을 적용하지 않았습니다\(데이터베이스는 그대로입니다\): EPERM.*다시 시작해 주세요\.$/,
    );
    expect(renames).toBeGreaterThan(100);
    expect(backupsIn(dir)).toEqual([]);
    expect((await historyOf(db)).map((row) => row.migration_name)).toEqual(NAMES.slice(0, 3));
  });

  it("refuses as a database refusal (exit 21), not a busy file, when the rename fails for another reason", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    let renames = 0;
    const gone = {
      ...nodeBackupFs,
      renameSync: () => {
        renames++;
        throw Object.assign(new Error("ENOENT: no such file or directory, rename"), { code: "ENOENT" });
      },
    };
    const refusal = migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file, now: () => AT, fs: gone, sleep: noWait });
    await expect(refusal).rejects.toMatchObject({ name: "MigrationRefusal", kind: "refused" });
    await expect(refusal).rejects.toThrow(/^업데이트 전에 만든 데이터베이스 사본의 이름을 바꾸지 못해 마이그레이션을 적용하지 않았습니다.*ENOENT/);
    expect(renames).toBe(1);
    expect(backupsIn(dir)).toEqual([]);
    expect((await historyOf(db)).map((row) => row.migration_name)).toEqual(NAMES.slice(0, 3));
  });

  it("migrates once a rename that was locked for a moment goes through", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    let renames = 0;
    const flaky = {
      ...nodeBackupFs,
      renameSync: (from: string, to: string) => {
        if (++renames <= 2) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        nodeBackupFs.renameSync(from, to);
      },
    };
    const result = await migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file, now: () => AT, fs: flaky, sleep: noWait });
    expect(result).toEqual({ applied: NAMES.slice(3), backupFile: path.join(dir, "app.backup-20261211T063005Z.db") });
    expect(backupsIn(dir)).toEqual(["app.backup-20261211T063005Z.db"]);
  });

  it("refuses in Korean, before writing anything, when the copy's name can't be reserved", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    const readOnly = {
      ...nodeBackupFs,
      openSync: () => {
        throw Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES" });
      },
    };
    const refusal = migrateDatabase(db, { migrations: MIGRATIONS, databaseFile: file, now: () => AT, fs: readOnly });
    await expect(refusal).rejects.toBeInstanceOf(MigrationRefusal);
    await expect(refusal).rejects.toThrow(/^업데이트 전에 데이터베이스 사본을 만들 수 없어 마이그레이션을 적용하지 않았습니다: EACCES.*쓸 수 있는지 확인해 주세요\.$/);
    expect(backupsIn(dir)).toEqual([]);
    expect((await historyOf(db)).map((row) => row.migration_name)).toEqual(NAMES.slice(0, 3));
  });

  it("says another program holds the database when the copy itself meets a lock", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    // What Prisma raises for SQLITE_BUSY on a raw query (P2010, code 5), as an exclusive lock gives.
    const lockedCopy: MigrateDb = {
      $queryRaw: db.$queryRaw.bind(db),
      $transaction: db.$transaction.bind(db) as MigrateDb["$transaction"],
      $executeRaw: ((query: TemplateStringsArray, ...values: unknown[]) => {
        if (!query.join("?").includes("VACUUM INTO")) return db.$executeRaw(query, ...values);
        return Promise.reject(
          Object.assign(new Error("Raw query failed. Code: `5`. Message: `database is locked`"), {
            code: "P2010",
            meta: { code: "5", message: "database is locked" },
          }),
        );
      }) as MigrateDb["$executeRaw"],
    };
    const refusal = migrateDatabase(lockedCopy, { migrations: MIGRATIONS, databaseFile: file, now: () => AT });
    await expect(refusal).rejects.toMatchObject({ name: "MigrationRefusal", kind: "busy" });
    await expect(refusal).rejects.toThrow(/사본을 만들지 못해.*다른 프로그램이 데이터베이스 파일을 쓰고 있습니다/);
    expect(backupsIn(dir)).toEqual([]);
  });
});

describe("migrateDatabase: another start or program on the same file", () => {
  it("lets two starts at the same second both finish, applying each migration once", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    await db.$disconnect();
    const [first, second] = await Promise.all([
      migrateDatabase(client(file), { migrations: MIGRATIONS, databaseFile: file, now: () => AT }),
      migrateDatabase(client(file), { migrations: MIGRATIONS, databaseFile: file, now: () => AT }),
    ]);
    expect([...first.applied, ...second.applied].sort()).toEqual(NAMES.slice(3));
    expect((await historyOf(db)).map((row) => row.migration_name)).toEqual(NAMES);
    // Distinct names (the second start in the same second took `-2`), and no .partial left.
    const kept = [first.backupFile, second.backupFile].filter((file): file is string => file !== null);
    expect(new Set(kept).size).toBe(kept.length);
    expect(backupsIn(dir).sort()).toEqual(kept.map((file) => path.basename(file)).sort());
  });

  it("calls an exclusive lock held by another connection busy (P2010, code 5), before reading anything", async () => {
    const { db, file } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    await db.$disconnect();
    // A DB browser or another server in exclusive locking mode keeps the lock after one write.
    const holder = client(file);
    await holder.$queryRawUnsafe("PRAGMA locking_mode=EXCLUSIVE");
    await holder.$executeRaw`INSERT INTO "User" ("id", "username", "passwordHash", "adultAttestedAt") VALUES ('u8', 'yan', 'h', CURRENT_TIMESTAMP)`;
    try {
      const failure = await migrateDatabase(client(file, "&socket_timeout=1"), { migrations: MIGRATIONS, databaseFile: file }).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: "P2010" });
      expect(String((failure as Error).message)).toContain("database is locked");
      expect(failure).not.toBeInstanceOf(MigrationRefusal);
      expect(isBusyError(failure)).toBe(true);
    } finally {
      await holder.$disconnect();
    }
  });

  it("says another program holds the database, and keeps no copy, when the write lock doesn't come", async () => {
    const { db, file, dir } = freshDb();
    await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile: file });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.$transaction(
      async (tx) => {
        await tx.$executeRaw`INSERT INTO "User" ("id", "username", "passwordHash", "adultAttestedAt") VALUES ('u9', 'zed', 'h', CURRENT_TIMESTAMP)`;
        locked();
        await released;
      },
      { timeout: 60_000 },
    );
    await lockTaken;
    try {
      const refusal = migrateDatabase(client(file, "&socket_timeout=1"), { migrations: MIGRATIONS, databaseFile: file });
      await expect(refusal).rejects.toMatchObject({ name: "MigrationRefusal", kind: "busy" });
      await expect(refusal).rejects.toThrow(
        new RegExp(`^다른 프로그램이 데이터베이스 파일을 쓰고 있어 마이그레이션 ${NAMES[3]}을\\(를\\) 적용하지 못했습니다\\(데이터베이스는 바뀌지 않았습니다\\)\\. `),
      );
      expect(backupsIn(dir)).toEqual([]);
    } finally {
      release();
      await holder;
    }
    expect((await historyOf(db)).map((row) => row.migration_name)).toEqual(NAMES.slice(0, 3));
  });
});
