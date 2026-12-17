import { describe, expect, it } from "vitest";
import {
  BAND_LABEL,
  CRITIQUE_GUIDE,
  DESCRIPTOR_GROUPS,
  DESCRIPTOR_KEYS,
  descriptorLabel,
  joinDescriptors,
  parseDescriptors,
  SECTION_GUIDE,
} from "./guide";
import { SCORE_BANDS, SECTIONS } from "./scoring";

describe("guide", () => {
  it("labels every section and every band", () => {
    for (const section of SECTIONS) expect(SECTION_GUIDE[section].label).not.toBe("");
    expect(Object.keys(BAND_LABEL).sort()).toEqual(SCORE_BANDS.map((b) => b.key).sort());
  });

  it("has unique descriptor keys and labels, safe to store comma-joined", () => {
    const labels = DESCRIPTOR_GROUPS.flatMap((g) => g.items.map((d) => d.label));
    expect(new Set(DESCRIPTOR_KEYS).size).toBe(DESCRIPTOR_KEYS.length);
    expect(new Set(labels).size).toBe(labels.length);
    for (const key of DESCRIPTOR_KEYS) expect(key).toMatch(/^[a-zA-Z]+$/);
  });

  // D8 (bjcp-licensing.md): our own wording only. A cheap guard against the
  // official sheet's English labels creeping in as keys or labels.
  it("uses none of the official scoresheet's English names as keys or labels", () => {
    const official = [
      "outstanding", "excellent", "very good", "good", "fair", "problematic",
      "acetaldehyde", "alcoholic", "astringent", "diacetyl", "dms", "estery", "grassy",
      "light-struck", "metallic", "musty", "oxidized", "phenolic", "solvent", "sour/acidic",
      "sulfur", "vegetal", "yeasty",
    ];
    const ours = [
      ...DESCRIPTOR_KEYS,
      ...DESCRIPTOR_GROUPS.flatMap((g) => [g.label, ...g.items.map((d) => d.label)]),
      ...Object.values(BAND_LABEL),
    ].map((s) => s.toLowerCase());
    for (const name of official) expect(ours).not.toContain(name);
  });

  it("parses and joins only allowlisted keys, deduplicated, in display order", () => {
    const [a, b, c] = DESCRIPTOR_KEYS;
    expect(joinDescriptors([c, a, a, "nope"])).toBe(`${a},${c}`);
    expect(parseDescriptors(`${c},bogus,,${b}`)).toEqual([b, c]);
    expect(parseDescriptors("")).toEqual([]);
    expect(descriptorLabel(a)).toBe(DESCRIPTOR_GROUPS[0].items[0].label);
    expect(descriptorLabel("bogus")).toBeUndefined();
  });
});

// D8 and the band-label decision (decisions.md): the copy is spelled out here
// so any rewording is a visible, reviewed change.
describe("our wording, literally", () => {
  it("labels the six bands in our own words", () => {
    expect(BAND_LABEL).toEqual({
      top: "우승 후보로 손색없음",
      medal: "입상을 노릴 만함",
      solid: "스타일을 잘 살렸지만 다듬을 곳이 있음",
      offStyle: "스타일에서 벗어나거나 아쉬운 점이 큼",
      flawed: "눈에 띄는 문제가 맛을 가림",
      rework: "레시피나 공정을 다시 살펴볼 것",
    });
    // No direct equivalent of the official one-word band names.
    const banned = ["탁월", "뛰어남", "훌륭함", "우수", "매우 좋음", "아주 좋음", "좋음", "보통", "괜찮음", "문제 있음"];
    for (const label of Object.values(BAND_LABEL)) for (const word of banned) expect(label).not.toBe(word);
  });

  it("words the critique block our own way: practice only, generic hints with no attribute list (#43)", () => {
    expect(CRITIQUE_GUIDE).toEqual({
      practiceNote:
        "첨삭은 심사가 끝난 뒤 채점표를 스타일 가이드라인과 견주어 보는 연습입니다. 채점표의 점수와 합의, 순위는 바뀌지 않습니다.",
      sectionHint: "가이드라인에 비추어 이 항목의 코멘트와 점수가 알맞았는지, 놓친 점은 없는지 적어 보세요.",
      generalLabel: "총평",
      generalHint: "채점표 전체를 두고 작성자에게 가장 먼저 전하고 싶은 말을 적어 보세요.",
      exportNote: "방이 완료되면 이 방 참가자는 내 아이디와 첨삭이 담긴 기록 파일을 내려받을 수 있습니다. 참가자가 이미 내려받은 파일 속 첨삭은 나중에 고치거나 지워도 바뀌지 않습니다.",
    });
    const hints = CRITIQUE_GUIDE.sectionHint + CRITIQUE_GUIDE.generalHint;
    for (const word of ["색", "투명", "거품", "탄산", "바디", "알코올", "몰트", "홉", "에스테르", "균형"]) {
      expect(hints).not.toContain(word);
    }
  });

  it("prompts appearance and mouthfeel without listing the official attributes", () => {
    expect(SECTION_GUIDE.appearance.prompt).toBe("잔을 빛에 비춰 보았을 때의 첫인상과, 잠시 둔 뒤 달라진 점을 적어 보세요.");
    expect(SECTION_GUIDE.mouthfeel.prompt).toBe(
      "입에 머금었을 때 가볍게 흩어지는지 묵직하게 남는지, 목 넘김 뒤에 어떤 감촉이 남는지 적어 보세요.",
    );
    for (const word of ["색", "투명", "거품", "탄산", "바디", "알코올", "떫"]) {
      expect(SECTION_GUIDE.appearance.prompt + SECTION_GUIDE.mouthfeel.prompt).not.toContain(word);
    }
  });
});
