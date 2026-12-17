import { describe, expect, it } from "vitest";
import { DESCRIPTOR_KEYS } from "./guide";
import { SECTION_MAX, SECTIONS } from "./scoring";
import { COMMENT_MAX, parseSheet, type SheetInput } from "./validation";

const full: SheetInput = {
  entryId: "e1",
  aromaScore: "8",
  appearanceScore: "2",
  flavorScore: "14",
  mouthfeelScore: "3",
  overallScore: "7",
  aromaComment: "몰트 향",
};

function ok(input: SheetInput, mode: "draft" | "final") {
  const res = parseSheet(input, mode);
  if (!res.success) throw new Error(JSON.stringify(res.error.issues));
  return res;
}
function issues(input: SheetInput, mode: "draft" | "final") {
  const res = parseSheet(input, mode);
  if (res.success) throw new Error("expected failure");
  return Object.fromEntries(res.error.issues.map((i) => [String(i.path[0]), i.message]));
}

describe("parseSheet", () => {
  it("computes the total on the server and fills missing comments with ''", () => {
    const { content, entryId } = ok(full, "final");
    expect(entryId).toBe("e1");
    expect(content.total).toBe(34);
    expect(content.aromaComment).toBe("몰트 향");
    expect(content.flavorComment).toBe("");
    expect(content.descriptors).toBe("");
  });

  it("ignores a total or any other unknown field in the input", () => {
    const { content } = ok({ ...full, total: "50" } as SheetInput, "final");
    expect(content.total).toBe(34);
  });

  it.each(SECTIONS)("accepts %s at 0 and at its max, rejects max + 1, negatives and fractions", (section) => {
    const field = `${section}Score` as const;
    expect(ok({ ...full, [field]: "0" }, "final").content[field]).toBe(0);
    expect(ok({ ...full, [field]: String(SECTION_MAX[section]) }, "final").content[field]).toBe(SECTION_MAX[section]);
    for (const bad of [String(SECTION_MAX[section] + 1), "-1", "1.5", "abc", "1e1", "100"]) {
      expect(issues({ ...full, [field]: bad }, "final")[field]).toBe(`0~${SECTION_MAX[section]} 사이의 정수로 입력해 주세요.`);
    }
  });

  it("lets a draft leave scores blank (stored as null, never 0) but not a submission", () => {
    const blank = { entryId: "e1" };
    const draft = ok(blank, "draft").content;
    expect(draft.total).toBe(0);
    for (const section of SECTIONS) expect(draft[`${section}Score`]).toBeNull();
    // An entered 0 stays 0, distinct from blank; the total sums the entered scores.
    const partial = ok({ entryId: "e1", aromaScore: "0", flavorScore: "12", overallScore: " " }, "draft").content;
    expect([partial.aromaScore, partial.flavorScore, partial.overallScore, partial.total]).toEqual([0, 12, null, 12]);
    const errs = issues(blank, "final");
    for (const section of SECTIONS) expect(errs[`${section}Score`]).toBe("점수를 입력해 주세요.");
  });

  it("still range-checks a draft's non-blank scores", () => {
    expect(issues({ entryId: "e1", flavorScore: "21" }, "draft").flavorScore).toBe("0~20 사이의 정수로 입력해 주세요.");
  });

  it("cleans comments with cleanUserText (NFC, bidi stripped, line breaks kept)", () => {
    const rle = String.fromCodePoint(0x202e);
    const decomposed = "Cafe" + String.fromCodePoint(0x301);
    const { content } = ok({ ...full, aromaComment: `  ㅋㅋ ${rle}${decomposed}\r\n둘째 줄  ` }, "final");
    expect(content.aromaComment).toBe("ㅋㅋ Café\n둘째 줄");
  });

  it("caps comments at 1000 code points, after cleaning", () => {
    const emoji = String.fromCodePoint(0x1f37a);
    expect(ok({ ...full, overallComment: emoji.repeat(COMMENT_MAX) }, "final").content.overallComment).toHaveLength(
      COMMENT_MAX * 2,
    );
    expect(issues({ ...full, overallComment: "가".repeat(COMMENT_MAX + 1) }, "final").overallComment).toBe(
      "코멘트는 1000자 이하여야 합니다.",
    );
    // Stripped characters don't count toward the cap.
    const bidi = String.fromCodePoint(0x202e);
    expect(ok({ ...full, overallComment: "가".repeat(COMMENT_MAX) + bidi.repeat(5) }, "final").success).toBe(true);
  });

  it("accepts every allowlisted descriptor at once (the cap from below)", () => {
    const all = ok({ ...full, descriptors: [...DESCRIPTOR_KEYS].reverse() }, "final").content.descriptors;
    expect(all).toBe(DESCRIPTOR_KEYS.join(","));
  });

  it("accepts only allowlisted descriptors, stored deduplicated in our order", () => {
    const [a, b] = DESCRIPTOR_KEYS;
    expect(ok({ ...full, descriptors: [b, a, b] }, "final").content.descriptors).toBe(`${a},${b}`);
    expect(issues({ ...full, descriptors: [a, "diacetyl"] }, "final").descriptors).toBe(
      "목록에 있는 특징만 고를 수 있습니다.",
    );
    expect(issues({ ...full, descriptors: Array(DESCRIPTOR_KEYS.length + 1).fill(a) }, "final").descriptors).toBe(
      "특징 선택을 확인해 주세요.",
    );
  });

  it("rejects a malformed entry id", () => {
    expect(issues({ ...full, entryId: "x".repeat(65) }, "final").entryId).toBeDefined();
  });
});
