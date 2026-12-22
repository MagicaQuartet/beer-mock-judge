import { describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { isDiskFull, isForeignKeyViolation, isRecordNotFound, isTransactionApiError, isUniqueViolation } from "./prisma-errors";

function known(code: string) {
  return new Prisma.PrismaClientKnownRequestError("boom", { code, clientVersion: "test" });
}

const cases = [
  ["isUniqueViolation", isUniqueViolation, "P2002"],
  ["isRecordNotFound", isRecordNotFound, "P2025"],
  ["isForeignKeyViolation", isForeignKeyViolation, "P2003"],
  ["isTransactionApiError", isTransactionApiError, "P2028"],
] as const;

describe.each(cases)("%s", (_name, check, code) => {
  it(`matches a real PrismaClientKnownRequestError with ${code}`, () => {
    expect(check(known(code))).toBe(true);
  });

  it(`matches a duck-typed error with ${code}`, () => {
    expect(check(Object.assign(new Error("x"), { code }))).toBe(true);
  });

  it("does not match the other codes", () => {
    for (const [, , other] of cases) {
      if (other !== code) expect(check(known(other))).toBe(false);
    }
  });

  it.each([[null], [undefined], ["P2002"], [new Error("plain")], [{ code: 2002 }], [{}]])(
    "does not match %j",
    (value) => {
      expect(check(value)).toBe(false);
    },
  );
});

describe("isDiskFull", () => {
  it("matches what Prisma 6.19.3 gives a model query on SQLITE_FULL (no code, the engine's message)", () => {
    const model = new Prisma.PrismaClientUnknownRequestError(
      'Error occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(SqliteError { extended_code: 13, message: Some("database or disk is full") }), transient: false })',
      { clientVersion: "test" },
    );
    expect(isDiskFull(model)).toBe(true);
  });

  it("matches a raw query's P2010 with meta.code 13, and one wrapped as a cause", () => {
    const raw = new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `13`. Message: `database or disk is full`", {
      code: "P2010",
      clientVersion: "test",
      meta: { code: "13", message: "database or disk is full" },
    });
    expect(isDiskFull(raw)).toBe(true);
    expect(isDiskFull({ code: "P2010", meta: { code: "13" } })).toBe(true);
    expect(isDiskFull(new Error("wrapped", { cause: raw }))).toBe(true);
  });

  it.each([
    [null],
    [undefined],
    ["database or disk is full"],
    [new Error("database is locked")],
    [Object.assign(new Error("Raw query failed. Code: `10`. Message: `disk I/O error`"), { code: "P2010", meta: { code: "10" } })],
    [new Error("extended_code: 130")],
    [{ meta: { code: 13 } }],
    [known("P2028")],
  ])("does not match %s", (value) => {
    expect(isDiskFull(value)).toBe(false);
  });
});
