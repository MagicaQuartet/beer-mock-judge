import { SECTIONS, type Section } from "@/lib/judging/scoring";

// The one shape of a sheet's content, shared by the actions (write, compare)
// and the room loader (select, map). Scoresheet and ScoresheetRevision store
// the same columns; only a draft Scoresheet may have blank (null) scores.

export type ScoreField = `${Section}Score`;
export type CommentField = `${Section}Comment`;
export const SCORE_FIELDS: readonly ScoreField[] = SECTIONS.map((s) => `${s}Score` as const);
export const COMMENT_FIELDS: readonly CommentField[] = SECTIONS.map((s) => `${s}Comment` as const);

/**
 * A sheet's content as stored on Scoresheet. A score is null while a draft
 * leaves it blank; `total` is then the sum of the scores entered so far.
 */
export type SheetContent = Record<ScoreField, number | null> &
  Record<CommentField, string> & { descriptors: string; total: number };

/** Content with every score set: a submitted sheet, and every ScoresheetRevision. */
export type FinalSheetContent = Record<ScoreField, number> &
  Record<CommentField, string> & { descriptors: string; total: number };

/** Prisma `select` for the content columns (both models share them). */
export const SHEET_CONTENT_SELECT = {
  aromaScore: true,
  aromaComment: true,
  appearanceScore: true,
  appearanceComment: true,
  flavorScore: true,
  flavorComment: true,
  mouthfeelScore: true,
  mouthfeelComment: true,
  overallScore: true,
  overallComment: true,
  descriptors: true,
  total: true,
} as const;

/** Pick the content columns off a Scoresheet or ScoresheetRevision row. */
export function contentOf(row: FinalSheetContent): FinalSheetContent;
export function contentOf(row: SheetContent): SheetContent;
export function contentOf(row: SheetContent): SheetContent {
  const out = { descriptors: row.descriptors, total: row.total } as SheetContent;
  for (const f of SCORE_FIELDS) out[f] = row[f];
  for (const f of COMMENT_FIELDS) out[f] = row[f];
  return out;
}

/** Whether two sheets hold the same content (a revise with no change is refused). */
export function sameContent(a: SheetContent, b: SheetContent): boolean {
  return (
    a.descriptors === b.descriptors &&
    SCORE_FIELDS.every((f) => a[f] === b[f]) &&
    COMMENT_FIELDS.every((f) => a[f] === b[f])
  );
}
