import { describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { isForeignKeyViolation, isRecordNotFound, isUniqueViolation } from "./prisma-errors";

function known(code: string) {
  return new Prisma.PrismaClientKnownRequestError("boom", { code, clientVersion: "test" });
}

const cases = [
  ["isUniqueViolation", isUniqueViolation, "P2002"],
  ["isRecordNotFound", isRecordNotFound, "P2025"],
  ["isForeignKeyViolation", isForeignKeyViolation, "P2003"],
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
