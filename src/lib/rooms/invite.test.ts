import { describe, expect, it, vi } from "vitest";
import {
  CROCKFORD_ALPHABET,
  formatInviteCode,
  generateInviteCode,
  invitePath,
  normalizeInviteCode,
} from "./invite";

describe("generateInviteCode", () => {
  it("produces distinct 10-character Crockford codes by default", () => {
    const codes = new Set(Array.from({ length: 200 }, () => generateInviteCode()));
    expect(codes.size).toBe(200);
    for (const code of codes) expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
  });

  it("maps each byte mod 32 into the alphabet", () => {
    const bytes = Uint8Array.from([0, 1, 9, 10, 31, 32, 63, 255, 17, 18]);
    expect(generateInviteCode(() => bytes)).toBe("019AZ0ZZHJ");
    expect(generateInviteCode(() => Uint8Array.from({ length: 10 }, (_, i) => i + 22))).toBe(
      CROCKFORD_ALPHABET.slice(22, 32),
    );
  });

  it("asks the random source for exactly 10 bytes", () => {
    const random = vi.fn((size: number) => new Uint8Array(size));
    expect(generateInviteCode(random)).toBe("0000000000");
    expect(random).toHaveBeenCalledWith(10);
  });
});

describe("normalizeInviteCode", () => {
  it.each([
    ["ABCDE12345", "ABCDE12345"],
    ["abcde-12345", "ABCDE12345"],
    [" ABCDE 12345 ", "ABCDE12345"],
    ["oOiIl12345", "0011112345"],
    ["abode-il345", "AB0DE11345"],
  ])("normalises %j to %j", (raw, expected) => {
    expect(normalizeInviteCode(raw)).toBe(expected);
  });

  it.each([
    [undefined],
    [null],
    [12345],
    [""],
    ["ABCDE1234"],
    ["ABCDE123456"],
    ["ABCDE1234U"],
    ["ABCDE/1234"],
    ["../../etc1"],
    ["A".repeat(41)],
  ])("rejects %j", (raw) => {
    expect(normalizeInviteCode(raw)).toBeNull();
  });

  it("rejects over-long raw input that would otherwise normalise to a valid code", () => {
    // 41 characters raw, "ABCDE12345" after stripping: only the raw bound rejects it.
    const padded = "ABCDE" + " ".repeat(31) + "12345";
    expect(padded).toHaveLength(41);
    expect(normalizeInviteCode(padded)).toBeNull();
    expect(normalizeInviteCode("ABCDE" + " ".repeat(30) + "12345")).toBe("ABCDE12345");
  });
});

describe("display", () => {
  it("formats as XXXXX-XXXXX and links to /join/CODE", () => {
    expect(formatInviteCode("ABCDE12345")).toBe("ABCDE-12345");
    expect(invitePath("ABCDE12345")).toBe("/join/ABCDE12345");
  });
});
