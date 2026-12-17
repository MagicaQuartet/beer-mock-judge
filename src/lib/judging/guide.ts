import type { ScoreBandKey, Section } from "@/lib/judging/scoring";

// The judging guide shown on our scoresheet: section names, our own prompts,
// band labels and the descriptor allowlist.
//
// Every label, prompt and descriptor here is OUR OWN Korean wording, grouping
// and order (decision D8, .claude/pm/knowledge/domain/bjcp-licensing.md). Do
// not translate, transliterate or mirror the official BJCP scoresheet or
// scoring guide (its band names, its descriptor checklist or its prompts), in
// Korean or in English. Only the structure (five sections, their points and
// the numeric band ranges in ./scoring.ts) comes from the BJCP format.

/** Shown on every scoresheet page: structure only, our own wording, unofficial. */
export const UNOFFICIAL_SHEET_NOTE =
  "BJCP 채점 양식의 항목과 배점만 참고한 비공식 연습용 채점표입니다. 항목 안내, 점수대 설명과 특징 목록은 이 서비스가 직접 작성했으며 BJCP와 무관합니다.";

/** Section names (the scoring categories) and a short prompt of our own for each. */
export const SECTION_GUIDE: Readonly<Record<Section, { label: string; prompt: string }>> = {
  aroma: { label: "향", prompt: "잔에 코를 대었을 때 무엇이 먼저 오는지, 시간이 지나며 어떻게 바뀌는지 적어 보세요." },
  appearance: { label: "외관", prompt: "잔을 빛에 비춰 보았을 때의 첫인상과, 잠시 둔 뒤 달라진 점을 적어 보세요." },
  flavor: {
    label: "맛",
    prompt: "첫 모금부터 삼킨 뒤까지 맛이 어떻게 이어지는지, 이 스타일에서 기대한 맛과 무엇이 같고 다른지 적어 보세요.",
  },
  mouthfeel: {
    label: "입안 느낌",
    prompt: "입에 머금었을 때 가볍게 흩어지는지 묵직하게 남는지, 목 넘김 뒤에 어떤 감촉이 남는지 적어 보세요.",
  },
  overall: {
    label: "전체 인상",
    prompt: "이 맥주를 한 문장으로 소개한다면 어떻게 말할지, 양조자에게 가장 먼저 전하고 싶은 말을 적어 보세요.",
  },
};

/**
 * The critique block on a finalized entry (#43). Our own wording, like the rest
 * of this file: the hints are deliberately generic and name no attribute list
 * (D8), and the guideline itself is only linked, never quoted or translated.
 */
export const CRITIQUE_GUIDE = {
  /** Says what a critique is, and that it changes nothing in the judging. */
  practiceNote:
    "첨삭은 심사가 끝난 뒤 채점표를 스타일 가이드라인과 견주어 보는 연습입니다. 채점표의 점수와 합의, 순위는 바뀌지 않습니다.",
  /** Under each section's note. */
  sectionHint: "가이드라인에 비추어 이 항목의 코멘트와 점수가 알맞았는지, 놓친 점은 없는지 적어 보세요.",
  /** The note on the sheet as a whole. */
  generalLabel: "총평",
  generalHint: "채점표 전체를 두고 작성자에게 가장 먼저 전하고 싶은 말을 적어 보세요.",
  /** Above the save button (#47): the history export carries critiques, outside the service. */
  exportNote: "방이 완료되면 이 방 참가자는 내 아이디와 첨삭이 담긴 기록 파일을 내려받을 수 있습니다. 참가자가 이미 내려받은 파일 속 첨삭은 나중에 고치거나 지워도 바뀌지 않습니다.",
} as const;

/**
 * Our labels for the numeric bands in SCORE_BANDS (scoring.ts). Each says what
 * the score means for a practising judge or brewer; none is a Korean
 * equivalent of the official one-word band names (decisions.md, band-label
 * wording).
 */
export const BAND_LABEL: Readonly<Record<ScoreBandKey, string>> = {
  top: "우승 후보로 손색없음",
  medal: "입상을 노릴 만함",
  solid: "스타일을 잘 살렸지만 다듬을 곳이 있음",
  offStyle: "스타일에서 벗어나거나 아쉬운 점이 큼",
  flawed: "눈에 띄는 문제가 맛을 가림",
  rework: "레시피나 공정을 다시 살펴볼 것",
};

export type Descriptor = { key: string; label: string };
export type DescriptorGroup = { key: string; label: string; items: readonly Descriptor[] };

/**
 * Optional quick-picks a judge can tick, grouped our way: what the beer shows,
 * how it feels, and what to look into. The keys are what we store; they are
 * our own identifiers, not names from an official list.
 */
export const DESCRIPTOR_GROUPS: readonly DescriptorGroup[] = [
  {
    key: "character",
    label: "느껴지는 특징",
    items: [
      { key: "bready", label: "갓 구운 빵·크래커" },
      { key: "caramel", label: "캐러멜·토피" },
      { key: "roasty", label: "커피·다크 초콜릿" },
      { key: "citrusHop", label: "귤껍질·자몽" },
      { key: "tropicalHop", label: "망고·패션프루트" },
      { key: "piney", label: "솔·송진" },
      { key: "floral", label: "꽃·허브" },
      { key: "bananaClove", label: "바나나·정향" },
      { key: "stoneFruit", label: "복숭아·살구" },
    ],
  },
  {
    key: "feel",
    label: "마실 때의 느낌",
    items: [
      { key: "crisp", label: "깔끔하고 가벼움" },
      { key: "rich", label: "진하고 묵직함" },
      { key: "lively", label: "탄산이 활발함" },
      { key: "flat", label: "탄산이 거의 없음" },
      { key: "boozy", label: "알코올이 뜨겁게 느껴짐" },
    ],
  },
  {
    key: "check",
    label: "살펴볼 점",
    items: [
      { key: "butterPopcorn", label: "버터 팝콘 같은 냄새" },
      { key: "cannedCorn", label: "통조림 옥수수 냄새" },
      { key: "unripeApple", label: "덜 익은 사과 맛" },
      { key: "staleCardboard", label: "눅눅한 종이·묵은 냄새" },
      { key: "bandAid", label: "반창고·소독약 냄새" },
      { key: "nailPolish", label: "매니큐어 냄새" },
      { key: "skunk", label: "햇빛에 상한 듯한 냄새" },
      { key: "unwantedSour", label: "의도하지 않은 신맛" },
      { key: "harshBitter", label: "거칠게 남는 쓴맛" },
      { key: "watery", label: "물 탄 듯 밍밍함" },
      { key: "cloying", label: "단맛이 끈적하게 남음" },
    ],
  },
];

/** Every allowed descriptor key, in display order. */
export const DESCRIPTOR_KEYS: readonly string[] = DESCRIPTOR_GROUPS.flatMap((g) => g.items.map((d) => d.key));

const LABEL_BY_KEY = new Map(DESCRIPTOR_GROUPS.flatMap((g) => g.items.map((d) => [d.key, d.label] as const)));

/** The label for a stored key; unknown keys (e.g. retired ones) are dropped by `parseDescriptors`. */
export function descriptorLabel(key: string): string | undefined {
  return LABEL_BY_KEY.get(key);
}

/** Stored form → keys: split the comma-joined column, keep only allowlisted keys, in display order. */
export function parseDescriptors(stored: string): string[] {
  const picked = new Set(stored.split(","));
  return DESCRIPTOR_KEYS.filter((key) => picked.has(key));
}

/** Keys → stored form: allowlisted keys only, deduplicated, in display order. */
export function joinDescriptors(keys: readonly string[]): string {
  const picked = new Set(keys);
  return DESCRIPTOR_KEYS.filter((key) => picked.has(key)).join(",");
}
