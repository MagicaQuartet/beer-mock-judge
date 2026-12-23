import { describe, expect, it } from "vitest";
import { cleanUserText, codePointLength, hasVisibleText } from "./text";

// Characters are built with String.fromCodePoint so the test source has no
// invisible literals (.claude/pm/knowledge/gotchas/tooling/agent-shell.md).
const cp = (...points: number[]) => String.fromCodePoint(...points);

describe("cleanUserText", () => {
  it("turns line breaks and tabs into spaces in single-line text", () => {
    expect(cleanUserText(`a\nb\r\nc\rd\te${cp(0x2028)}f${cp(0x2029)}g${cp(0x85)}h`)).toBe("a b c d e f g h");
  });

  it("keeps line breaks (normalised to \\n) in multi-line text", () => {
    expect(cleanUserText(`a\r\nb\rc${cp(0x2028)}d\te`, { multiline: true })).toBe("a\nb\nc\nd e");
  });

  it("strips the remaining control characters", () => {
    expect(cleanUserText(`a${cp(0x00)}b${cp(0x07)}c${cp(0x1b)}d${cp(0x7f)}e${cp(0x9f)}f`)).toBe("abcdef");
  });

  it.each([
    ["LRE..RLO", [0x202a, 0x202b, 0x202c, 0x202d, 0x202e]],
    ["LRI..PDI", [0x2066, 0x2067, 0x2068, 0x2069]],
    ["LRM, RLM, ALM", [0x200e, 0x200f, 0x061c]],
    ["tag characters", [0xe0020, 0xe0041, 0xe007f]],
  ])("strips %s", (_name, points) => {
    expect(cleanUserText(`x${points.map((p) => cp(p)).join("")}y`)).toBe("xy");
  });

  it("keeps ZWJ/ZWNJ and VS15/VS16, which emoji and joining scripts need", () => {
    const manCook = cp(0x1f468, 0x200d, 0x1f373);
    const heart = cp(0x2764, 0xfe0f);
    const zwnj = `a${cp(0x200c)}b`;
    expect(cleanUserText(manCook)).toBe(manCook);
    expect(cleanUserText(heart)).toBe(heart);
    expect(cleanUserText(zwnj)).toBe(zwnj);
  });

  it("applies NFC after stripping, so a mark next to a removed character recomposes", () => {
    expect(cleanUserText(`Cafe${cp(0x202e)}${cp(0x301)}`)).toBe("Café");
    expect(cleanUserText(`Cafe${cp(0x301)}`)).toHaveLength(4);
  });

  // NFKC would rewrite every one of these (compatibility jamo → conjoining
  // jamo or a syllable, ½ → 1⁄2, ₂ → 2, Ｉ → I). Stored text must come back as typed.
  it.each(["맛있음ㅋㅋ ㅠㅠ", "ㄱㅏ", "5½% ABV", "CO₂", "①번 출품", "ＩＰＡ"])("keeps %j unchanged", (text) => {
    expect(cleanUserText(text)).toBe(text);
  });

  it("trims after cleaning", () => {
    expect(cleanUserText(`\t ${cp(0x202e)} 맥주 \n`)).toBe("맥주");
  });
});

describe("codePointLength", () => {
  it("counts a supplementary character once", () => {
    expect(codePointLength(cp(0x1f37a).repeat(3))).toBe(3);
    expect(cp(0x1f37a).repeat(3).length).toBe(6);
  });
});

describe("hasVisibleText", () => {
  it("treats ignorable, format and Hangul filler characters as invisible", () => {
    expect(hasVisibleText(cp(0x200b, 0x3164, 0xffa0, 0x2800, 0x20))).toBe(false);
    expect(hasVisibleText("맥주")).toBe(true);
    expect(hasVisibleText(`${cp(0x200b)}A`)).toBe(true);
  });
});
