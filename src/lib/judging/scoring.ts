// Scoresheet arithmetic: the section structure (categories and point
// allocation, which is the part of the BJCP scoresheet we may use; see
// .claude/pm/knowledge/domain/bjcp-licensing.md), the server-side total, the
// spread between judges and the numeric score bands. Labels for the bands live
// in ./guide.ts, in our own wording.

export const SECTIONS = ["aroma", "appearance", "flavor", "mouthfeel", "overall"] as const;
export type Section = (typeof SECTIONS)[number];

/** Points per section: 12 / 3 / 20 / 5 / 10. */
export const SECTION_MAX: Readonly<Record<Section, number>> = {
  aroma: 12,
  appearance: 3,
  flavor: 20,
  mouthfeel: 5,
  overall: 10,
};

export const TOTAL_MAX = 50;

/** A spread above this many points shows the warning (the 7-point norm). */
export const SPREAD_WARNING_THRESHOLD = 7;

export type SectionScores = Readonly<Record<Section, number>>;

/**
 * The sheet total. Computed only on the server; never taken from a form.
 * Throws on a score outside its section's range, so a bug upstream can't
 * store an impossible total.
 */
export function scoreTotal(scores: SectionScores): number {
  let total = 0;
  for (const section of SECTIONS) {
    const score = scores[section];
    if (!Number.isInteger(score) || score < 0 || score > SECTION_MAX[section]) {
      throw new RangeError(`${section} score out of range: ${score}`);
    }
    total += score;
  }
  return total;
}

/**
 * The running total of a draft: the sum of the scores entered so far (a blank
 * score is null and adds nothing). Each entered score is range-checked like
 * `scoreTotal`.
 */
export function draftTotal(scores: Readonly<Record<Section, number | null>>): number {
  let total = 0;
  for (const section of SECTIONS) {
    const score = scores[section];
    if (score === null) continue;
    if (!Number.isInteger(score) || score < 0 || score > SECTION_MAX[section]) {
      throw new RangeError(`${section} score out of range: ${score}`);
    }
    total += score;
  }
  return total;
}

/**
 * Highest minus lowest total, or null with fewer than two totals (no spread
 * to speak of). Callers pass only totals the viewer may see.
 */
export function spread(totals: readonly number[]): number | null {
  if (totals.length < 2) return null;
  return Math.max(...totals) - Math.min(...totals);
}

/** Whether a spread is wide enough to warn about (strictly more than 7). */
export function isWideSpread(value: number | null): boolean {
  return value !== null && value > SPREAD_WARNING_THRESHOLD;
}

/** Numeric score bands, highest first. Only the ranges are structure. */
export const SCORE_BANDS = [
  { key: "top", min: 45, max: 50 },
  { key: "medal", min: 38, max: 44 },
  { key: "solid", min: 30, max: 37 },
  { key: "offStyle", min: 21, max: 29 },
  { key: "flawed", min: 14, max: 20 },
  { key: "rework", min: 0, max: 13 },
] as const;
export type ScoreBand = (typeof SCORE_BANDS)[number];
export type ScoreBandKey = ScoreBand["key"];

/** The band a total falls in. Throws for a total outside 0–50. */
export function bandFor(total: number): ScoreBand {
  const band = SCORE_BANDS.find((b) => Number.isInteger(total) && total >= b.min && total <= b.max);
  if (!band) throw new RangeError(`total out of range: ${total}`);
  return band;
}
