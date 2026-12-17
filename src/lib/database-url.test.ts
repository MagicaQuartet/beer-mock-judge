import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { prismaSchemaDir, resolveSqliteUrl, splitSqliteUrl, sqliteFilePath, withSqliteConnectionLimit } from "./database-url";

const base = path.resolve("/repo/prisma");

describe("splitSqliteUrl / sqliteFilePath", () => {
  it("splits at the first ?, with # part of the path", () => {
    expect(splitSqliteUrl("file:/x/a#1/dev.db?socket_timeout=5&b=?")).toEqual({ filePath: "/x/a#1/dev.db", query: "socket_timeout=5&b=?" });
    expect(splitSqliteUrl("file:./dev.db")).toEqual({ filePath: "./dev.db", query: "" });
    expect(splitSqliteUrl("postgresql://localhost/db")).toBeNull();
  });

  it("names the file, or null for no file", () => {
    expect(sqliteFilePath("file:/x/a#1/dev.db?socket_timeout=3")).toBe("/x/a#1/dev.db");
    expect(sqliteFilePath("file:C:\\Users\\a#b\\dev.db")).toBe("C:\\Users\\a#b\\dev.db");
    expect(sqliteFilePath("file:")).toBeNull();
    expect(sqliteFilePath("file:?connection_limit=1")).toBeNull();
    expect(sqliteFilePath("file::memory:")).toBeNull();
    expect(sqliteFilePath("postgresql://localhost/db")).toBeNull();
  });
});

describe("resolveSqliteUrl", () => {
  it("resolves the .env.example URL against the base dir", () => {
    expect(resolveSqliteUrl("file:./dev.db", base)).toBe(`file:${path.join(base, "dev.db")}`);
  });

  it("resolves a bare relative path and parent segments", () => {
    expect(resolveSqliteUrl("file:dev.db", base)).toBe(`file:${path.join(base, "dev.db")}`);
    expect(resolveSqliteUrl("file:../data/app.db", base)).toBe(
      `file:${path.resolve(base, "../data/app.db")}`,
    );
  });

  it("keeps the query string", () => {
    expect(resolveSqliteUrl("file:./dev.db?connection_limit=1", base)).toBe(
      `file:${path.join(base, "dev.db")}?connection_limit=1`,
    );
  });

  it("leaves absolute paths, :memory: and non-file URLs unchanged", () => {
    const absolute = `file:${path.resolve("/var/data/dev.db")}?connection_limit=1`;
    expect(resolveSqliteUrl(absolute, base)).toBe(absolute);
    expect(resolveSqliteUrl("file::memory:", base)).toBe("file::memory:");
    expect(resolveSqliteUrl("postgresql://localhost/db", base)).toBe("postgresql://localhost/db");
  });

  it("leaves file:///abs URLs and an empty file: unchanged", () => {
    expect(resolveSqliteUrl("file:///abs/x.db", base)).toBe("file:///abs/x.db");
    expect(resolveSqliteUrl("file:", base)).toBe("file:");
  });

  it("treats # as part of the path, as Prisma's SQLite connector does", () => {
    expect(resolveSqliteUrl("file:./a#1/dev.db", base)).toBe(`file:${path.join(base, "a#1", "dev.db")}`);
    expect(resolveSqliteUrl("file:./a#1/dev.db?socket_timeout=5", base)).toBe(
      `file:${path.join(base, "a#1", "dev.db")}?socket_timeout=5`,
    );
    expect(resolveSqliteUrl("file:/abs/a#1/x.db", base)).toBe("file:/abs/a#1/x.db");
  });

  it("handles Windows paths with path.win32", () => {
    const winBase = "C:\\repo\\prisma";
    expect(resolveSqliteUrl("file:./dev.db", winBase, path.win32)).toBe(
      "file:C:\\repo\\prisma\\dev.db",
    );
    expect(resolveSqliteUrl("file:C:\\data\\x.db", winBase, path.win32)).toBe(
      "file:C:\\data\\x.db",
    );
  });
});

describe("prismaSchemaDir", () => {
  it("is the prisma/ directory under the given cwd", () => {
    expect(prismaSchemaDir(path.resolve("/repo"))).toBe(path.resolve("/repo/prisma"));
  });

  it("holds schema.prisma when run from the repo root, like next dev", () => {
    expect(existsSync(path.join(prismaSchemaDir(), "schema.prisma"))).toBe(true);
  });
});

describe("withSqliteConnectionLimit", () => {
  it("pins a file: URL to one connection", () => {
    expect(withSqliteConnectionLimit("file:/abs/dev.db")).toBe("file:/abs/dev.db?connection_limit=1");
    expect(withSqliteConnectionLimit("file:/abs/dev.db?socket_timeout=10")).toBe(
      "file:/abs/dev.db?socket_timeout=10&connection_limit=1",
    );
    expect(withSqliteConnectionLimit("file:/abs/dev.db?")).toBe("file:/abs/dev.db?connection_limit=1");
    expect(withSqliteConnectionLimit("file:/abs/dev.db?a=1&")).toBe("file:/abs/dev.db?a=1&connection_limit=1");
    // `#` belongs to the path: the limit goes after it, never in front of it.
    expect(withSqliteConnectionLimit("file:/abs/a#1/dev.db")).toBe("file:/abs/a#1/dev.db?connection_limit=1");
  });

  it("keeps a connection_limit the operator set", () => {
    expect(withSqliteConnectionLimit("file:/abs/dev.db?connection_limit=4")).toBe("file:/abs/dev.db?connection_limit=4");
    expect(withSqliteConnectionLimit("file:/abs/dev.db?a=1&connection_limit=1")).toBe(
      "file:/abs/dev.db?a=1&connection_limit=1",
    );
    // A different parameter that merely contains the name is not a limit.
    expect(withSqliteConnectionLimit("file:/abs/dev.db?my_connection_limit=4")).toBe(
      "file:/abs/dev.db?my_connection_limit=4&connection_limit=1",
    );
  });

  it("leaves non-file URLs alone", () => {
    expect(withSqliteConnectionLimit("postgresql://localhost/db")).toBe("postgresql://localhost/db");
  });
});
