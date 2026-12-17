// Test helper (not a test file: vitest only collects *.test.* / *.spec.*).
//
// Creates a throwaway SQLite database in a fresh temp dir and applies every
// `prisma/migrations/*/migration.sql` in directory (timestamp) order, so tests
// exercise real SQL — e.g. raw `$queryRaw` with hard-coded table/column names.
//
// The client gets its URL via `datasourceUrl`, so tests need no DATABASE_URL.
//
// Prisma's SQLite `RedefineTables` migrations toggle `PRAGMA foreign_keys`,
// which is per-connection, so the client is pinned to one connection
// (`connection_limit=1`) to guarantee the PRAGMAs apply to the statements
// after them, as under `prisma migrate`. src/test/sqlite.test.ts covers the
// pin directly (parallel `PRAGMA foreign_keys` reads after setting it OFF,
// which fail without it) and runs a RedefineTables migration over
// FK-referenced rows.
//
// Statements are split by `splitSqlStatements` (src/lib/migrations/split.ts),
// the same splitter the runtime migrator uses, so `;` inside string literals,
// comments and trigger bodies is handled. Unlike the runtime migrator
// (src/lib/migrations/runner.ts), this applies statements with no transaction
// and records no `_prisma_migrations` rows, as before #60.
//
// `$queryRawUnsafe` is used here ONLY because the input is our own trusted
// migration files; app/lib code never uses the *Unsafe APIs, the runtime
// migrator aside (.claude/pm/knowledge/invariants/db.md). It is the query
// form, as in the runtime migrator, because `$executeRawUnsafe` fails on any
// statement that returns rows (e.g. `PRAGMA foreign_key_check`).
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaClient } from "@/generated/prisma/client";
import { splitSqlStatements } from "@/lib/migrations/split";

const MIGRATIONS_DIR = path.resolve(__dirname, "../../prisma/migrations");

/** Splits a Prisma migration file into executable statements. */
export function splitMigration(sql: string): string[] {
  return splitSqlStatements(sql);
}

export async function createTestDb(
  options: { migrationsDir?: string } = {},
): Promise<{
  db: PrismaClient;
  /** The database file as a bare `file:` URL (no query), e.g. for a second client with other pool settings. */
  fileUrl: string;
  cleanup(): Promise<void>;
}> {
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;
  const dir = mkdtempSync(path.join(tmpdir(), "beer-mock-judge-test-db-"));
  const fileUrl = `file:${path.join(dir, "test.db")}`;
  const db = new PrismaClient({ datasourceUrl: `${fileUrl}?connection_limit=1` });

  const cleanup = async () => {
    await db.$disconnect();
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    const migrations = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const name of migrations) {
      const sql = readFileSync(path.join(migrationsDir, name, "migration.sql"), "utf8");
      for (const statement of splitMigration(sql)) {
        await db.$queryRawUnsafe(statement);
      }
    }
  } catch (error) {
    await cleanup();
    throw error;
  }

  return { db, fileUrl, cleanup };
}
