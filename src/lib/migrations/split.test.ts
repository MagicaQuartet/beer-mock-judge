import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { splitSqlStatements } from "@/lib/migrations/split";

const MIGRATIONS_DIR = path.resolve(__dirname, "../../../prisma/migrations");

/** The splitter `createTestDb` used before #60: drop `--` lines, split on every `;`. */
function naiveSplit(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe("splitSqlStatements", () => {
  it("splits every existing migration exactly as the naive splitter did", () => {
    // None of today's migrations has a `;` in a literal, a comment inside a
    // statement or a trigger, so both must agree; the runner test then checks
    // the resulting schema against `prisma migrate deploy`.
    const names = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const sql = readFileSync(path.join(MIGRATIONS_DIR, name, "migration.sql"), "utf8");
      expect(splitSqlStatements(sql), name).toEqual(naiveSplit(sql));
    }
  });

  it("splits a Prisma RedefineTables block statement by statement", () => {
    const sql = [
      "-- RedefineTables",
      "PRAGMA defer_foreign_keys=ON;",
      "PRAGMA foreign_keys=OFF;",
      'CREATE TABLE "new_User" ("id" TEXT NOT NULL PRIMARY KEY);',
      'INSERT INTO "new_User" ("id") SELECT "id" FROM "User";',
      'DROP TABLE "User";',
      'ALTER TABLE "new_User" RENAME TO "User";',
      "PRAGMA foreign_keys=ON;",
      "PRAGMA defer_foreign_keys=OFF;",
      "",
    ].join("\n");
    expect(splitSqlStatements(sql)).toEqual([
      "PRAGMA defer_foreign_keys=ON",
      "PRAGMA foreign_keys=OFF",
      'CREATE TABLE "new_User" ("id" TEXT NOT NULL PRIMARY KEY)',
      'INSERT INTO "new_User" ("id") SELECT "id" FROM "User"',
      'DROP TABLE "User"',
      'ALTER TABLE "new_User" RENAME TO "User"',
      "PRAGMA foreign_keys=ON",
      "PRAGMA defer_foreign_keys=OFF",
    ]);
  });

  it("drops leading comments and comment-only statements", () => {
    expect(splitSqlStatements("-- c\nPRAGMA a=1;\n-- only a comment\n;\n/* block */ SELECT 1;\n")).toEqual([
      "PRAGMA a=1",
      "SELECT 1",
    ]);
  });

  it("never splits on a semicolon inside a string, an identifier or a comment", () => {
    const sql = [
      "INSERT INTO \"t\" (\"a\") VALUES ('x;y'), ('it''s; fine');",
      'CREATE TABLE "semi;colon" ([odd;name] TEXT, `back;tick` TEXT);',
      "SELECT 1 /* a; b */ + 2; -- trailing; comment",
      "SELECT 3 -- inner; comment\n;",
    ].join("\n");
    expect(splitSqlStatements(sql)).toEqual([
      "INSERT INTO \"t\" (\"a\") VALUES ('x;y'), ('it''s; fine')",
      'CREATE TABLE "semi;colon" ([odd;name] TEXT, `back;tick` TEXT)',
      "SELECT 1 /* a; b */ + 2",
      "SELECT 3 -- inner; comment",
    ]);
  });

  it("keeps a trigger body, inner semicolons and CASE … END included, in one statement", () => {
    const trigger = [
      "CREATE TEMP TRIGGER \"t_ai\" AFTER INSERT ON \"t\" BEGIN",
      "  UPDATE \"t\" SET \"a\" = CASE WHEN NEW.\"a\" IS NULL THEN 'x;' ELSE NEW.\"a\" END;",
      "  DELETE FROM \"log\";",
      "END",
    ].join("\n");
    expect(splitSqlStatements(`${trigger};\nSELECT 1;`)).toEqual([trigger, "SELECT 1"]);
    expect(splitSqlStatements("create trigger x after delete on t begin select 1; end;")).toEqual([
      "create trigger x after delete on t begin select 1; end",
    ]);
  });

  // Prisma runs only the first statement of a string, so a trigger that swallowed the
  // statements after it would drop them silently (a backfill UPDATE, say).
  it.each(["end ;", "end\n;", "end -- note\n;", "end /* c */;", "END\t\n  ;"])(
    "ends a trigger at the semicolon after %j, with whitespace or a comment between",
    (ending) => {
      const statements = splitSqlStatements(`create trigger x after delete on t begin select 1; ${ending}\nUPDATE t SET a = 1;`);
      expect(statements).toHaveLength(2);
      expect(statements[0]).toMatch(/^create trigger x after delete on t begin select 1; end/i);
      expect(statements[1]).toBe("UPDATE t SET a = 1");
    },
  );

  it("treats END outside a trigger as an ordinary word", () => {
    expect(splitSqlStatements('SELECT CASE WHEN 1 THEN 2 END AS "end"; SELECT 2;')).toEqual([
      'SELECT CASE WHEN 1 THEN 2 END AS "end"',
      "SELECT 2",
    ]);
  });

  it("returns a last statement without a semicolon, and handles CRLF line ends", () => {
    expect(splitSqlStatements("SELECT 1;\r\n-- note\r\nSELECT 2\r\n")).toEqual(["SELECT 1", "SELECT 2"]);
    expect(splitSqlStatements("  \n-- nothing here\n")).toEqual([]);
  });

  it("refuses an unterminated quote", () => {
    expect(() => splitSqlStatements("INSERT INTO t VALUES ('oops);")).toThrow(/quote/);
  });
});
