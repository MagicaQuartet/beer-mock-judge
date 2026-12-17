import { z } from "zod";
import type { FormState } from "@/lib/form";
import { idSchema } from "@/lib/rooms/validation";
import { cleanUserText, codePointLength, hasVisibleText } from "@/lib/text";

// Consensus and ranking rules (#13; rooms.md "Sheet integrity and input
// bounds"). The DB has no limits; this schema is the only cap.

/** D9: the consensus score is an integer from 13 to 50 (our product choice). */
export const CONSENSUS_MIN = 13;
export const CONSENSUS_MAX = 50;
/** The consensus summary, in code points after cleanUserText. */
export const SUMMARY_MAX = 500;

export type ConsensusFields = { score: string; summary: string };
export type ConsensusState = FormState<ConsensusFields, "score" | "summary"> & {
  /** The soft out-of-range warning: nothing was written yet. */
  warning?: string;
  /** The score and range the warning was about (acknowledgementKey); the form posts it back to confirm. */
  acknowledge?: string;
};

const SCORE_INPUT = /^\s*\d{1,2}\s*$/;
const SCORE_MESSAGE = `합의 점수는 ${CONSENSUS_MIN}~${CONSENSUS_MAX} 사이의 정수로 입력해 주세요.`;

export const consensusSchema = z.object({
  entryId: idSchema,
  score: z
    .string({ error: SCORE_MESSAGE })
    .regex(SCORE_INPUT, SCORE_MESSAGE)
    .transform(Number)
    .refine((n) => n >= CONSENSUS_MIN && n <= CONSENSUS_MAX, SCORE_MESSAGE),
  summary: z
    .string()
    .optional()
    .transform((s) => cleanUserText(s ?? "", { multiline: true }))
    .refine((s) => codePointLength(s) <= SUMMARY_MAX, `합의 요약은 ${SUMMARY_MAX}자 이하여야 합니다.`)
    // "" (or invisible only) → null for the String? column.
    .transform((s) => (hasVisibleText(s) ? s : null)),
});

/** Lowest and highest of the judges' submitted totals, or null with none. */
export function judgesRange(totals: readonly number[]): { min: number; max: number } | null {
  if (totals.length === 0) return null;
  return { min: Math.min(...totals), max: Math.max(...totals) };
}

/**
 * What the form posts back to confirm one out-of-range score against one
 * range ("score@min-max"): a different score, or a range that moved (a judge
 * revised), warns again.
 */
export function acknowledgementKey(score: number, range: { min: number; max: number }): string {
  return `${score}@${range.min}-${range.max}`;
}

/** Whether `score` falls outside the judges' range (the soft warning, D9). */
export function isOutsideRange(score: number, range: { min: number; max: number } | null): boolean {
  return range !== null && (score < range.min || score > range.max);
}

export function outOfRangeWarning(score: number, range: { min: number; max: number }): string {
  return `합의 점수 ${score}점이 심사위원 점수 범위(${range.min}~${range.max}점) 밖입니다. 이 점수로 확정하려면 한 번 더 확정을 눌러 주세요.`;
}

/**
 * The default flight order: highest score first (the consensus score, or the
 * sheet total in a solo room), entries without a score last, ties broken by
 * position. Returns entry ids, place 1 first.
 */
export function defaultRanking(entries: readonly { id: string; position: number; score: number | null }[]): string[] {
  return [...entries]
    .sort((a, b) => {
      if (a.score !== b.score) {
        if (a.score === null) return 1;
        if (b.score === null) return -1;
        return b.score - a.score;
      }
      return a.position - b.position;
    })
    .map((e) => e.id);
}

/** Whether `order` names every one of `entryIds` exactly once and nothing else. */
export function isPermutation(order: readonly string[], entryIds: readonly string[]): boolean {
  if (order.length !== entryIds.length) return false;
  const wanted = new Set(entryIds);
  const seen = new Set<string>();
  for (const id of order) {
    if (!wanted.has(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}
