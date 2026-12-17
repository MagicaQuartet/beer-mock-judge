import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Static check on the generated SQL. A real-DB cascade test is tracked separately (#6).
const migrationsDir = path.resolve(__dirname, "../../../prisma/migrations");
const allSql = readdirSync(migrationsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .sort((a, b) => a.name.localeCompare(b.name))
  .map((d) => readFileSync(path.join(migrationsDir, d.name, "migration.sql"), "utf8"))
  .join("\n");

describe("auth migrations", () => {
  it("deletes a user's sessions with the user (Session_userId_fkey ON DELETE CASCADE)", () => {
    // Directory names sort chronologically; a later SQLite table redefinition wins, so check the last one.
    const matches = [
      ...allSql.matchAll(
        /CONSTRAINT "Session_userId_fkey" FOREIGN KEY \("userId"\) REFERENCES "User" \("id"\)([^,\n)]*)/g,
      ),
    ];
    expect(matches.length, "Session_userId_fkey not found in migrations").toBeGreaterThan(0);
    expect(matches.at(-1)![1]).toContain("ON DELETE CASCADE");
  });
});
