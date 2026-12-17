import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTestDb, splitMigration } from "@/test/sqlite";

const REAL_MIGRATIONS = path.resolve(__dirname, "../../prisma/migrations");

// Shape of a Prisma SQLite `RedefineTables` migration: it rebuilds "User"
// while "Session" rows reference it (ON DELETE CASCADE). The sessions survive
// only if the PRAGMAs apply to the same connection as the DROP TABLE.
const SEED_ROWS = `
-- Seed rows so the redefinition has FK-referenced data to carry over.
INSERT INTO "User" ("id", "username", "passwordHash", "adultAttestedAt")
VALUES ('u1', 'alice', 'hash', CURRENT_TIMESTAMP);
INSERT INTO "Session" ("id", "userId", "expiresAt")
VALUES ('s1', 'u1', CURRENT_TIMESTAMP);
`;

const REDEFINE_USER = `
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "username" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "adultAttestedAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "extra" TEXT
);
INSERT INTO "new_User" ("adultAttestedAt", "createdAt", "id", "passwordHash", "username") SELECT "adultAttestedAt", "createdAt", "id", "passwordHash", "username" FROM "User";
DROP TABLE "User";
ALTER TABLE "new_User" RENAME TO "User";
CREATE UNIQUE INDEX "User_username_key" ON "User"("username");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
`;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("splitMigration", () => {
  it("drops comment lines and empty statements", () => {
    expect(splitMigration("-- c\nPRAGMA a=1;\n-- only a comment\n;\nSELECT 1;\n")).toEqual([
      "PRAGMA a=1",
      "SELECT 1",
    ]);
  });
});

describe("createTestDb", () => {
  it("applies the real migrations without DATABASE_URL", async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const { db, cleanup } = await createTestDb();
      try {
        expect(await db.style.count()).toBe(0);
        expect(await db.user.count()).toBe(0);
      } finally {
        await cleanup();
      }
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });

  it("pins one connection, so a PRAGMA applies to every later statement", async () => {
    // Without `connection_limit=1`, Prisma pools several SQLite connections and
    // parallel reads land on connections that never saw the PRAGMA (verified:
    // dropping the pin makes this fail with a mix of 0s and 1s).
    const { db, cleanup } = await createTestDb();
    try {
      await db.$executeRaw`PRAGMA foreign_keys=OFF`;
      const reads = await Promise.all(
        Array.from({ length: 40 }, () => db.$queryRaw<{ foreign_keys: bigint }[]>`PRAGMA foreign_keys`),
      );
      expect(reads.map((rows) => Number(rows[0].foreign_keys))).toEqual(Array(40).fill(0));
    } finally {
      await cleanup();
    }
  });

  it("handles a RedefineTables migration with PRAGMAs and FK-referenced rows", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "beer-mock-judge-test-migrations-"));
    tempDirs.push(dir);
    cpSync(REAL_MIGRATIONS, dir, { recursive: true });
    for (const [name, sql] of [
      ["99990101000000_seed_rows", SEED_ROWS],
      ["99990102000000_redefine_user", REDEFINE_USER],
    ]) {
      mkdirSync(path.join(dir, name));
      writeFileSync(path.join(dir, name, "migration.sql"), sql);
    }

    const { db, cleanup } = await createTestDb({ migrationsDir: dir });
    try {
      // The cascade did not fire: the session still points at its user.
      const session = await db.session.findUnique({ where: { id: "s1" }, include: { user: true } });
      expect(session?.user.username).toBe("alice");
      // Foreign keys are back on afterwards: a dangling userId is rejected.
      await expect(
        db.$executeRaw`INSERT INTO "Session" ("id", "userId", "expiresAt")
          VALUES ('s2', 'NOPE', CURRENT_TIMESTAMP)`,
      ).rejects.toThrow();
    } finally {
      await cleanup();
    }
  });
});
