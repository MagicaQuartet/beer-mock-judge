import { describe, expect, it } from "vitest";
import {
  acknowledgementKey,
  consensusSchema,
  defaultRanking,
  isOutsideRange,
  isPermutation,
  judgesRange,
} from "./consensus";

describe("consensusSchema", () => {
  const parse = (score: unknown, summary?: unknown) => consensusSchema.safeParse({ entryId: "e1", score, summary });

  it.each([
    ["13", 13],
    ["50", 50],
    [" 35 ", 35],
    ["035", null],
  ])("score %j → %s", (input, expected) => {
    const res = parse(input);
    if (expected === null) expect(res.success).toBe(false);
    else expect(res.success && res.data.score).toBe(expected);
  });

  it.each(["12", "51", "0", "", "abc", "35.5", "-20", "1e1", undefined, 35])("rejects score %j", (input) => {
    expect(parse(input).success).toBe(false);
  });

  it("cleans the summary (multiline, bidi stripped, NFC, trimmed) and caps it at 500 code points", () => {
    const res = parse("35", "  첫 줄\r\n‮둘째 줄  ");
    expect(res.success && res.data.summary).toBe("첫 줄\n둘째 줄");
    expect(parse("35", "가".repeat(500)).success).toBe(true);
    expect(parse("35", "가".repeat(501)).success).toBe(false);
    // Code points, not UTF-16 units: 500 emoji fit.
    expect(parse("35", "🍺".repeat(500)).success).toBe(true);
    // Counted after cleaning: stripped characters don't count.
    expect(parse("35", `${"가".repeat(500)}‮‮`).success).toBe(true);
  });

  it.each([undefined, "", "   ", "​ㅤ"])("an empty summary %j becomes null", (summary) => {
    const res = parse("35", summary);
    expect(res.success && res.data.summary).toBeNull();
  });

  it("keeps Korean compatibility jamo (NFC, never NFKC)", () => {
    const res = parse("35", "ㅋㅋ 좋아요");
    expect(res.success && res.data.summary).toBe("ㅋㅋ 좋아요");
  });
});

describe("judges' range", () => {
  it("is min–max of the totals, or null without any", () => {
    expect(judgesRange([34, 30, 40])).toEqual({ min: 30, max: 40 });
    expect(judgesRange([33])).toEqual({ min: 33, max: 33 });
    expect(judgesRange([])).toBeNull();
  });

  it("is inclusive at both edges", () => {
    const range = { min: 30, max: 40 };
    expect([29, 30, 40, 41].map((s) => isOutsideRange(s, range))).toEqual([true, false, false, true]);
    expect(isOutsideRange(13, null)).toBe(false);
  });

  it("acknowledges one score against one range", () => {
    expect(acknowledgementKey(45, { min: 30, max: 40 })).toBe("45@30-40");
  });
});

describe("defaultRanking", () => {
  it("orders by score, highest first, ties by position, unscored last", () => {
    expect(
      defaultRanking([
        { id: "a", position: 1, score: 30 },
        { id: "b", position: 2, score: 40 },
        { id: "c", position: 3, score: null },
        { id: "d", position: 4, score: 40 },
        { id: "e", position: 5, score: 35 },
        { id: "f", position: 6, score: null },
      ]),
    ).toEqual(["b", "d", "e", "a", "c", "f"]);
  });

  it("breaks ties by position even when the input is out of order", () => {
    expect(
      defaultRanking([
        { id: "late", position: 3, score: 40 },
        { id: "early", position: 1, score: 40 },
        { id: "unscored-early", position: 0, score: null },
      ]),
    ).toEqual(["early", "late", "unscored-early"]);
  });
});

describe("isPermutation", () => {
  const ids = ["a", "b", "c"];
  it.each([
    [["c", "a", "b"], true],
    [["a", "b", "c"], true],
    [["a", "b"], false],
    [["a", "b", "b"], false],
    [["a", "b", "c", "a"], false],
    [["a", "b", "x"], false],
    [["a", "b", "c", "x"], false],
    [[], false],
  ])("%j → %s", (order, expected) => {
    expect(isPermutation(order, ids)).toBe(expected);
  });

  it("an empty room has only the empty order", () => {
    expect(isPermutation([], [])).toBe(true);
  });
});
