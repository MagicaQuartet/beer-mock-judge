import { describe, expect, it } from "vitest";
import { bandFor, isWideSpread, SCORE_BANDS, scoreTotal, SECTION_MAX, SECTIONS, spread, TOTAL_MAX } from "./scoring";

const zero = { aroma: 0, appearance: 0, flavor: 0, mouthfeel: 0, overall: 0 };
const full = { aroma: 12, appearance: 3, flavor: 20, mouthfeel: 5, overall: 10 };

describe("section structure", () => {
  it("is aroma 12, appearance 3, flavor 20, mouthfeel 5, overall 10 = 50", () => {
    expect(SECTIONS).toEqual(["aroma", "appearance", "flavor", "mouthfeel", "overall"]);
    expect(SECTION_MAX).toEqual(full);
    expect(TOTAL_MAX).toBe(50);
  });
});

describe("scoreTotal", () => {
  it("sums the sections, 0 and 50 at the extremes", () => {
    expect(scoreTotal(zero)).toBe(0);
    expect(scoreTotal(full)).toBe(50);
    expect(scoreTotal({ aroma: 8, appearance: 2, flavor: 14, mouthfeel: 3, overall: 7 })).toBe(34);
  });

  it.each(SECTIONS)("rejects %s one above its max, below 0 and non-integers", (section) => {
    expect(() => scoreTotal({ ...zero, [section]: SECTION_MAX[section] + 1 })).toThrow(RangeError);
    expect(() => scoreTotal({ ...zero, [section]: -1 })).toThrow(RangeError);
    expect(() => scoreTotal({ ...zero, [section]: 1.5 })).toThrow(RangeError);
    expect(() => scoreTotal({ ...zero, [section]: Number.NaN })).toThrow(RangeError);
    expect(scoreTotal({ ...zero, [section]: SECTION_MAX[section] })).toBe(SECTION_MAX[section]);
  });
});

describe("spread", () => {
  it("is max minus min, null with fewer than two totals", () => {
    expect(spread([])).toBeNull();
    expect(spread([30])).toBeNull();
    expect(spread([30, 30])).toBe(0);
    expect(spread([30, 38, 33])).toBe(8);
  });

  it("warns strictly above 7", () => {
    expect(isWideSpread(null)).toBe(false);
    expect(isWideSpread(7)).toBe(false);
    expect(isWideSpread(8)).toBe(true);
    expect(isWideSpread(spread([30, 37]))).toBe(false);
    expect(isWideSpread(spread([30, 38]))).toBe(true);
  });
});

describe("bandFor", () => {
  it("covers 0..50 with no gaps or overlaps", () => {
    for (let total = 0; total <= 50; total++) {
      expect(SCORE_BANDS.filter((b) => total >= b.min && total <= b.max)).toHaveLength(1);
    }
  });

  it.each([
    [50, "top"],
    [45, "top"],
    [44, "medal"],
    [38, "medal"],
    [37, "solid"],
    [30, "solid"],
    [29, "offStyle"],
    [21, "offStyle"],
    [20, "flawed"],
    [14, "flawed"],
    [13, "rework"],
    [0, "rework"],
  ])("puts %i in %s", (total, key) => {
    expect(bandFor(total).key).toBe(key);
  });

  it("rejects totals outside 0..50", () => {
    expect(() => bandFor(-1)).toThrow(RangeError);
    expect(() => bandFor(51)).toThrow(RangeError);
    expect(() => bandFor(30.5)).toThrow(RangeError);
  });
});
