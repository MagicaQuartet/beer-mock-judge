import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { datasourceUrl } from "./db";

// The URL the app's Prisma singleton opens: relative paths resolved against
// prisma/ (#22) and SQLite pinned to one connection unless the operator chose
// a limit (database-url.ts withSqliteConnectionLimit).
describe("datasourceUrl", () => {
  it("resolves a relative file: URL and pins it to one connection", () => {
    expect(datasourceUrl("file:./dev.db")).toBe(
      `file:${path.join(process.cwd(), "prisma", "dev.db")}?connection_limit=1`,
    );
  });

  it("keeps an operator-set connection_limit", () => {
    expect(datasourceUrl("file:/var/data/app.db?connection_limit=3")).toBe("file:/var/data/app.db?connection_limit=3");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // The default parameter (= process.env.DATABASE_URL) also applies to an
  // explicit undefined, so the env is stubbed rather than passing undefined:
  // the test must not depend on what the shell exports.
  it("is undefined without a DATABASE_URL", () => {
    vi.stubEnv("DATABASE_URL", "");
    expect(datasourceUrl()).toBeUndefined();
    expect(datasourceUrl("")).toBeUndefined();
  });
});
