import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { backupFilePath, nodeBackupFs } from "@/lib/migrations/backups";
import { type MigrateDb, MigrationRefusal, migrateDatabase, readMigrations } from "@/lib/migrations/runner";
import { bootstrapDatabase, bootstrapSummary } from "@/lib/standalone/bootstrap";
import { parseServerEnv } from "@/lib/standalone/server-env";
import { BJCP_2021_STYLES } from "@/lib/styles/bjcp2021";

const MIGRATIONS_DIR = path.resolve(__dirname, "../../../prisma/migrations");
const MIGRATIONS = readMigrations(MIGRATIONS_DIR);
const NAMES = MIGRATIONS.map((migration) => migration.name);
const DAY = 24 * 60 * 60_000;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "beer-mock-judge-bootstrap-"));
  tempDirs.push(dir);
  return dir;
}

describe("bootstrapDatabase", () => {
  it("creates the folder, migrates and seeds a fresh database, then only re-seeds", async () => {
    const root = tempDir();
    // A path like the desktop app's data folder: missing folders, a space and Hangul.
    const env = parseServerEnv({ DATABASE_URL: `file:${path.join(root, "Application Support", "맥주 모의 심사", "beer-mock-judge.db")}` });
    if ("error" in env) throw new Error(env.error);

    const db = new PrismaClient({ datasourceUrl: env.bootstrapUrl });
    try {
      const first = await bootstrapDatabase(db, { databaseFile: env.databaseFile, migrationsDir: MIGRATIONS_DIR });
      expect(first).toEqual({
        applied: NAMES,
        backupFile: null,
        styles: BJCP_2021_STYLES.length,
        prunedBackups: 0,
        unprunedBackups: [],
        vacuumError: null,
        vacuumSkipped: false,
      });
      expect(existsSync(env.databaseFile)).toBe(true);
      expect(await db.style.count()).toBe(BJCP_2021_STYLES.length);
      // The folders it creates are the owner's only: the database holds password hashes.
      if (process.platform !== "win32") expect(statSync(path.dirname(env.databaseFile)).mode & 0o777).toBe(0o700);

      // A seeded row that drifted is put back; nothing is migrated or backed up again.
      await db.style.update({ where: { id: BJCP_2021_STYLES[0].id }, data: { name: "바뀜" } });
      const second = await bootstrapDatabase(db, { databaseFile: env.databaseFile, migrationsDir: MIGRATIONS_DIR });
      expect(second).toMatchObject({ applied: [], backupFile: null, styles: BJCP_2021_STYLES.length });
      expect((await db.style.findUnique({ where: { id: BJCP_2021_STYLES[0].id } }))?.name).toBe(BJCP_2021_STYLES[0].name);
      expect(await db.style.count()).toBe(BJCP_2021_STYLES.length);
      expect(readdirSync(path.dirname(env.databaseFile))).toEqual(["beer-mock-judge.db"]);
    } finally {
      await db.$disconnect();
    }
  });

  it("prunes old copies on every start, even with nothing to migrate, and leaves at most this start's", async () => {
    const dir = tempDir();
    const databaseFile = path.join(dir, "app.db");
    const db = new PrismaClient({ datasourceUrl: `file:${databaseFile}?connection_limit=1` });
    try {
      await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, 3), databaseFile });
      const now = new Date("2026-12-11T06:30:05.000Z");
      const weekOld = backupFilePath(databaseFile, new Date(now.getTime() - 7 * DAY));
      writeFileSync(weekOld, "SQLite format 3\0");

      // An update: this start's copy is kept and the week-old one goes.
      const update = await bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now });
      expect(update).toMatchObject({ applied: NAMES.slice(3), backupFile: backupFilePath(databaseFile, now), prunedBackups: 1 });
      expect(readdirSync(dir).sort()).toEqual(["app.backup-20261211T063005Z.db", "app.db"]);

      // No update for 14 days: the next start deletes it anyway.
      const later = await bootstrapDatabase(db, {
        databaseFile,
        migrationsDir: MIGRATIONS_DIR,
        now: () => new Date(now.getTime() + 14 * DAY),
      });
      expect(later).toMatchObject({ applied: [], backupFile: null, prunedBackups: 1 });
      expect(readdirSync(dir)).toEqual(["app.db"]);
    } finally {
      await db.$disconnect();
    }
  });
});

/** A database with the first `count` migrations applied (no copy: it was empty). */
async function migratedTo(count: number): Promise<{ dir: string; databaseFile: string; db: PrismaClient }> {
  const dir = tempDir();
  const databaseFile = path.join(dir, "app.db");
  const db = new PrismaClient({ datasourceUrl: `file:${databaseFile}?connection_limit=1` });
  await migrateDatabase(db, { migrations: MIGRATIONS.slice(0, count), databaseFile });
  return { dir, databaseFile, db };
}

/**
 * A member row deleted as every write but an account deletion deletes (no secure_delete, #93),
 * with a username long enough to sit in overflow pages, which the delete puts on the free list as
 * they are. Returns the value, checked to be in the file's bytes (the positive control).
 */
async function deletedRowLeftIn(db: PrismaClient, databaseFile: string): Promise<string> {
  const value = `deleted${randomBytes(8).toString("hex")}`;
  const id = `u${randomBytes(4).toString("hex")}`;
  await db.$executeRaw`INSERT INTO "User" ("id", "username", "passwordHash", "adultAttestedAt") VALUES (${id}, ${"가".repeat(3000) + value}, 'x', 0)`;
  await db.$executeRaw`DELETE FROM "User" WHERE "id" = ${id}`;
  expect(readFileSync(databaseFile).includes(value)).toBe(true);
  return value;
}

describe("bootstrapDatabase: retention at every start", () => {
  const now = new Date("2026-12-11T06:30:05.000Z");
  const COPY = "SQLite format 3\0";

  it("never deletes this start's copy, even next to a newer-looking one from a clock that was ahead", async () => {
    const { dir, databaseFile, db } = await migratedTo(3);
    try {
      const ahead = backupFilePath(databaseFile, new Date(now.getTime() + 60 * 60_000));
      writeFileSync(ahead, COPY);
      const result = await bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now });
      expect(result).toMatchObject({ applied: NAMES.slice(3), backupFile: backupFilePath(databaseFile, now), prunedBackups: 1 });
      expect(readdirSync(dir).sort()).toEqual(["app.backup-20261211T063005Z.db", "app.db"]);
    } finally {
      await db.$disconnect();
    }
  });

  it("prunes an expired copy even when the start is then refused", async () => {
    const { dir, databaseFile, db } = await migratedTo(3);
    try {
      writeFileSync(backupFilePath(databaseFile, new Date(now.getTime() - 15 * DAY)), COPY);
      await db.$executeRaw`INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "logs", "started_at", "applied_steps_count")
        VALUES ('failed-row', 'x', ${NAMES[3]}, 'boom', 0, 0)`;
      const refusal = bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now });
      await expect(refusal).rejects.toBeInstanceOf(MigrationRefusal);
      expect(readdirSync(dir)).toEqual(["app.db"]);
    } finally {
      await db.$disconnect();
    }
  });

  // The hook the entry uses to refuse a database SQLite opened in the bundle or BJCP_TLS_DIR (exit 21):
  // given SQLite's own answer, and run before anything is pruned, copied, migrated or seeded. Plain
  // paths, so this holds on every OS; the link layouts that need it are in entry-tls-folder.test.ts
  // (PR #92 round 2, lens 1 m1 and lens 3 m1).
  it("hands checkOpened the file SQLite opened and, on a refusal, prunes, copies, migrates, seeds and vacuums nothing", async () => {
    const { dir, databaseFile, db } = await migratedTo(3);
    try {
      const expired = backupFilePath(databaseFile, new Date(now.getTime() - 15 * DAY));
      writeFileSync(expired, COPY);
      const leftover = await deletedRowLeftIn(db, databaseFile);
      const seen: string[] = [];
      const refusal = bootstrapDatabase(db, {
        databaseFile,
        migrationsDir: MIGRATIONS_DIR,
        now: () => now,
        checkOpened: (file) => {
          seen.push(file);
          return "refused here";
        },
      });
      await expect(refusal).rejects.toBeInstanceOf(MigrationRefusal);
      // "refused", which the entry maps to exit 21: "busy" would be 22, "close the other program and
      // start again", for a database in the wrong place. The entry's own tests stand a fake bootstrap
      // in for this one, so only these two pin the kind (PR #92's final round, code m2; #98).
      await expect(refusal).rejects.toMatchObject({ kind: "refused" });
      await expect(refusal).rejects.toThrow("refused here");
      expect(seen.map((file) => realpathSync.native(file))).toEqual([realpathSync.native(databaseFile)]);
      expect(readdirSync(dir).sort()).toEqual([path.basename(expired), "app.db"].sort());
      const rows = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "_prisma_migrations"`;
      expect(Number(rows[0].n)).toBe(3);
      // No VACUUM (#93) either: the file SQLite opened may not be the one the operator meant.
      expect(readFileSync(databaseFile).includes(leftover)).toBe(true);
    } finally {
      await db.$disconnect();
    }
  });

  it("leaves only the empty file SQLite created when checkOpened refuses a first start, and goes on when it returns null", async () => {
    const dir = tempDir();
    const databaseFile = path.join(dir, "new", "app.db");
    const refused = new PrismaClient({ datasourceUrl: `file:${databaseFile}?connection_limit=1` });
    try {
      const refusal = bootstrapDatabase(refused, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now, checkOpened: () => "refused here" });
      await expect(refusal).rejects.toMatchObject({ kind: "refused" });
      await expect(refusal).rejects.toThrow("refused here");
      expect(readdirSync(path.dirname(databaseFile))).toEqual(["app.db"]);
      expect(statSync(databaseFile).size).toBe(0);
    } finally {
      await refused.$disconnect();
    }
    const { databaseFile: migrated, db } = await migratedTo(3);
    try {
      const expired = backupFilePath(migrated, new Date(now.getTime() - 15 * DAY));
      writeFileSync(expired, COPY);
      const result = await bootstrapDatabase(db, { databaseFile: migrated, migrationsDir: MIGRATIONS_DIR, now: () => now, checkOpened: () => null });
      expect(result).toMatchObject({ applied: NAMES.slice(3), backupFile: backupFilePath(migrated, now), prunedBackups: 1 });
      expect(existsSync(expired)).toBe(false);
    } finally {
      await db.$disconnect();
    }
  });

  it("reports an old copy it couldn't delete, and the summary says so", async () => {
    const { dir, databaseFile, db } = await migratedTo(MIGRATIONS.length);
    try {
      const stuck = backupFilePath(databaseFile, new Date(now.getTime() - 15 * DAY));
      writeFileSync(stuck, COPY);
      const fs = {
        ...nodeBackupFs,
        rmSync: (file: string, options: { force: boolean }) => {
          if (file === stuck) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          nodeBackupFs.rmSync(file, options);
        },
      };
      const result = await bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now, fs });
      expect(result).toMatchObject({ applied: [], prunedBackups: 0, unprunedBackups: [stuck] });
      expect(bootstrapSummary(result)).toMatch(/ 오래된 백업 1개를 지우지 못했습니다\(다음 시작 때 다시 시도합니다\)\.$/);
      expect(readdirSync(dir).sort()).toEqual([path.basename(stuck), "app.db"].sort());
    } finally {
      await db.$disconnect();
    }
  });

  it("doesn't report a copy the first prune couldn't delete once the second one did", async () => {
    const { dir, databaseFile, db } = await migratedTo(3);
    try {
      const old = backupFilePath(databaseFile, new Date(now.getTime() - 15 * DAY));
      writeFileSync(old, COPY);
      let tries = 0;
      const fs = {
        ...nodeBackupFs,
        rmSync: (file: string, options: { force: boolean }) => {
          if (file === old && ++tries === 1) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          nodeBackupFs.rmSync(file, options);
        },
      };
      const result = await bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now, fs });
      expect(result).toMatchObject({ applied: NAMES.slice(3), prunedBackups: 1, unprunedBackups: [] });
      expect(readdirSync(dir).sort()).toEqual(["app.backup-20261211T063005Z.db", "app.db"]);
    } finally {
      await db.$disconnect();
    }
  });
});

// #93: an account deletion VACUUMs after it commits; a start VACUUMs too, so one that failed (or a
// server stopped before it ran) is retried, and rows deleted before #93 leave the file.
describe("bootstrapDatabase: VACUUM at every start (#93)", () => {
  const now = new Date("2026-12-22T06:30:05.000Z");

  /** Migrated and seeded by a first start, so a later start writes nothing that could reuse a freed page. */
  async function started(): Promise<{ databaseFile: string; db: PrismaClient }> {
    const { databaseFile, db } = await migratedTo(MIGRATIONS.length);
    await bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now });
    return { databaseFile, db };
  }

  it("rewrites the file at a start with nothing to migrate, so a deleted row's bytes don't survive it", async () => {
    const { databaseFile, db } = await started();
    try {
      const leftover = await deletedRowLeftIn(db, databaseFile);
      const result = await bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now });
      expect(result).toMatchObject({ applied: [], backupFile: null, vacuumError: null, vacuumSkipped: false });
      expect(readFileSync(databaseFile).includes(leftover)).toBe(false);
    } finally {
      await db.$disconnect();
    }
  });

  // An update to a shorter value leaves the old value's start inside its page, with no page on the
  // free list: a start that VACUUMed only when `PRAGMA freelist_count` > 0 would keep it.
  it("rewrites the file at a start with nothing to migrate when no page is free, so an update's in-page leftover doesn't survive it", async () => {
    const { databaseFile, db } = await started();
    try {
      const value = `edited${randomBytes(8).toString("hex")}`;
      await db.$executeRaw`INSERT INTO "User" ("id", "username", "passwordHash", "adultAttestedAt") VALUES ('e1', ${value + "x".repeat(200 - value.length)}, 'x', 0)`;
      await db.$executeRaw`UPDATE "User" SET "username" = 'ok' WHERE "id" = 'e1'`;
      // Positive control: in the file, and no free page.
      expect(readFileSync(databaseFile).includes(value)).toBe(true);
      expect(await db.$queryRaw`PRAGMA freelist_count`).toEqual([{ freelist_count: BigInt(0) }]);

      const result = await bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now });

      expect(result).toMatchObject({ applied: [], vacuumError: null, vacuumSkipped: false });
      expect(readFileSync(databaseFile).includes(value)).toBe(false);
    } finally {
      await db.$disconnect();
    }
  });

  it("VACUUMs after migrating, so what a migration deletes doesn't stay in the file either", async () => {
    const { databaseFile, db } = await started();
    try {
      // The bundled migrations plus one that deletes a row: a plain delete, no secure_delete.
      const migrationsDir = tempDir();
      for (const migration of MIGRATIONS) {
        mkdirSync(path.join(migrationsDir, migration.name));
        writeFileSync(path.join(migrationsDir, migration.name, "migration.sql"), migration.sql);
      }
      mkdirSync(path.join(migrationsDir, "29991231000000_delete_a_member"));
      writeFileSync(path.join(migrationsDir, "29991231000000_delete_a_member", "migration.sql"), `DELETE FROM "User" WHERE "id" = 'm1';\n`);
      const value = `migrated${randomBytes(8).toString("hex")}`;
      await db.$executeRaw`INSERT INTO "User" ("id", "username", "passwordHash", "adultAttestedAt") VALUES ('m1', ${"가".repeat(3000) + value}, 'x', 0)`;
      let atVacuum: { members: number; inFile: boolean } | null = null;
      const watched: MigrateDb = {
        $queryRaw: db.$queryRaw.bind(db),
        $transaction: db.$transaction.bind(db) as MigrateDb["$transaction"],
        $executeRaw: (async (query: TemplateStringsArray, ...values: unknown[]) => {
          if (query.join("?") === "VACUUM") {
            const rows = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "User" WHERE "id" = 'm1'`;
            atVacuum = { members: Number(rows[0].n), inFile: readFileSync(databaseFile).includes(value) };
          }
          return db.$executeRaw(query, ...values);
        }) as MigrateDb["$executeRaw"],
      };

      const result = await bootstrapDatabase(watched, { databaseFile, migrationsDir, now: () => now });

      expect(result).toMatchObject({ applied: ["29991231000000_delete_a_member"], vacuumError: null });
      // Positive control: when the VACUUM came, the migration had deleted the row and left its bytes.
      expect(atVacuum).toEqual({ members: 0, inFile: true });
      expect(readFileSync(databaseFile).includes(value)).toBe(false);
    } finally {
      await db.$disconnect();
    }
  });

  it("skips the VACUUM when a stop was asked for by then, and the next start runs it", async () => {
    const { databaseFile, db } = await started();
    try {
      const leftover = await deletedRowLeftIn(db, databaseFile);
      let asked = 0;
      const stopped = await bootstrapDatabase(db, {
        databaseFile,
        migrationsDir: MIGRATIONS_DIR,
        now: () => now,
        stopRequested: async () => {
          asked++;
          return true;
        },
      });
      expect(asked).toBe(1);
      expect(stopped).toMatchObject({ styles: BJCP_2021_STYLES.length, vacuumError: null, vacuumSkipped: true });
      expect(readFileSync(databaseFile).includes(leftover)).toBe(true);

      const next = await bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now, stopRequested: () => false });
      expect(next).toMatchObject({ vacuumError: null, vacuumSkipped: false });
      expect(readFileSync(databaseFile).includes(leftover)).toBe(false);
    } finally {
      await db.$disconnect();
    }
  });

  it("migrates with a pre-migration copy that never held the deleted row's bytes, and leaves none in the file", async () => {
    const { databaseFile, db } = await migratedTo(3);
    try {
      const kept = `kept${randomBytes(8).toString("hex")}`;
      await db.$executeRaw`INSERT INTO "User" ("id", "username", "passwordHash", "adultAttestedAt") VALUES ('k1', ${kept}, 'x', 0)`;
      const leftover = await deletedRowLeftIn(db, databaseFile);
      const result = await bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now });
      expect(result).toMatchObject({ applied: NAMES.slice(3), backupFile: backupFilePath(databaseFile, now), vacuumError: null });
      // The copy is `VACUUM INTO`: live rows only, as it always was.
      const copy = readFileSync(backupFilePath(databaseFile, now));
      expect([copy.includes(kept), copy.includes(leftover)]).toEqual([true, false]);
      const live = readFileSync(databaseFile);
      expect([live.includes(kept), live.includes(leftover)]).toEqual([true, false]);
    } finally {
      await db.$disconnect();
    }
  });

  it("goes on when the VACUUM fails (a full disk), says so in the summary, and the next start retries it", async () => {
    const { databaseFile, db } = await started();
    try {
      const leftover = await deletedRowLeftIn(db, databaseFile);
      const vacuums: string[] = [];
      const fullDisk: MigrateDb = {
        $queryRaw: db.$queryRaw.bind(db),
        $transaction: db.$transaction.bind(db) as MigrateDb["$transaction"],
        $executeRaw: ((query: TemplateStringsArray, ...values: unknown[]) => {
          if (query.join("?") !== "VACUUM") return db.$executeRaw(query, ...values);
          vacuums.push("VACUUM");
          // The shape Prisma gives a raw query on SQLITE_FULL (run, #93).
          const full = new Error("\nInvalid `prisma.$executeRaw()` invocation:\n\n\nRaw query failed. Code: `13`. Message: `database or disk is full`");
          return Promise.reject(Object.assign(full, { code: "P2010", meta: { code: "13", message: "database or disk is full" } }));
        }) as MigrateDb["$executeRaw"],
      };
      const failed = await bootstrapDatabase(fullDisk, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now });
      expect(vacuums).toEqual(["VACUUM"]);
      expect(failed).toMatchObject({ applied: [], styles: BJCP_2021_STYLES.length, vacuumError: "database or disk is full" });
      // SQLite's own message, so whoever reads the log knows what to fix.
      expect(bootstrapSummary(failed)).toMatch(
        / 삭제된 정보가 파일에 남지 않게 하는 정리\(VACUUM\)를 하지 못했습니다\(다음 시작 때 다시 시도합니다\): database or disk is full\.$/,
      );
      expect(readFileSync(databaseFile).includes(leftover)).toBe(true);

      const next = await bootstrapDatabase(db, { databaseFile, migrationsDir: MIGRATIONS_DIR, now: () => now });
      expect(next).toMatchObject({ vacuumError: null });
      expect(readFileSync(databaseFile).includes(leftover)).toBe(false);
    } finally {
      await db.$disconnect();
    }
  });
});

describe("bootstrapSummary", () => {
  const base = { applied: [], backupFile: null, styles: 108, prunedBackups: 0, unprunedBackups: [], vacuumError: null, vacuumSkipped: false };

  it("says what the start did", () => {
    expect(bootstrapSummary(base)).toBe("데이터베이스 준비 완료: 마이그레이션 없음(최신 상태), 스타일 108개.");
    expect(bootstrapSummary({ ...base, applied: ["a", "b"], backupFile: "/d/x.backup-1.db", prunedBackups: 1 })).toBe(
      "데이터베이스 준비 완료: 마이그레이션 2개 적용, 적용 전 백업: /d/x.backup-1.db, 오래된 백업 1개 삭제, 스타일 108개.",
    );
  });

  it("says when an old copy couldn't be deleted", () => {
    expect(bootstrapSummary({ ...base, applied: ["a"], backupFile: "/d/x.backup-1.db", unprunedBackups: ["/d/old", "/d/older"] })).toBe(
      "데이터베이스 준비 완료: 마이그레이션 1개 적용, 적용 전 백업: /d/x.backup-1.db, 스타일 108개. " +
        "오래된 백업 2개를 지우지 못했습니다(다음 시작 때 다시 시도합니다).",
    );
  });

  it("says when the VACUUM failed, with SQLite's message (#93)", () => {
    expect(bootstrapSummary({ ...base, vacuumError: "database or disk is full" })).toBe(
      "데이터베이스 준비 완료: 마이그레이션 없음(최신 상태), 스타일 108개. " +
        "삭제된 정보가 파일에 남지 않게 하는 정리(VACUUM)를 하지 못했습니다(다음 시작 때 다시 시도합니다): database or disk is full.",
    );
  });
});
