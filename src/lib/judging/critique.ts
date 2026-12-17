import { z } from "zod";
import type { FormState } from "@/lib/form";
import { SECTIONS, type Section } from "@/lib/judging/scoring";
import { COMMENT_MAX } from "@/lib/judging/validation";
import { cleanUserText, codePointLength, hasVisibleText } from "@/lib/text";

// Post-judging critiques of a sheet (#43; the critique bullets in rooms.md
// "Visibility", "Authorization", "History export and import", "Sheet
// integrity and input bounds" (this file's cap) and "Account deletion"): one per
// (sheet, author participant), five per-section notes plus a general one, all
// optional. Practice only: a critique never changes a score, the consensus or
// a place. The DB has no length limits; this schema is the only cap.

export type SectionNoteField = `${Section}Note`;
export type NoteField = SectionNoteField | "generalNote";
export const SECTION_NOTE_FIELDS: readonly SectionNoteField[] = SECTIONS.map((s) => `${s}Note` as const);
/** The five section notes in sheet order, then the general note. */
export const NOTE_FIELDS: readonly NoteField[] = [...SECTION_NOTE_FIELDS, "generalNote"];

/** Each note, in code points after cleanUserText: the sheet comment's cap. */
export const NOTE_MAX = COMMENT_MAX;

export type CritiqueNotes = Record<NoteField, string>;

/** Prisma `select` for the note columns of SheetCritique. */
export const CRITIQUE_NOTES_SELECT = {
  aromaNote: true,
  appearanceNote: true,
  flavorNote: true,
  mouthfeelNote: true,
  overallNote: true,
  generalNote: true,
} as const satisfies Record<NoteField, true>;

/** Form field names → values, as the critique form posts them. */
export type CritiqueFields = Record<NoteField, string> & { sheetId: string };
export type CritiqueState = FormState<CritiqueFields, NoteField> & { notice?: string };

const noteSchema = z
  .string({ error: "입력값을 확인해 주세요." })
  .optional()
  .transform((s) => cleanUserText(s ?? "", { multiline: true }))
  .refine((s) => codePointLength(s) <= NOTE_MAX, `첨삭은 항목마다 ${NOTE_MAX}자 이하여야 합니다.`)
  // Blank, or only invisible characters, is an empty note.
  .transform((s) => (hasVisibleText(s) ? s : ""));

const notesSchema = z.object(
  Object.fromEntries(NOTE_FIELDS.map((f) => [f, noteSchema])) as Record<NoteField, typeof noteSchema>,
);

/** Raw form input: one value per note field (missing → empty). */
export type CritiqueInput = Partial<Record<NoteField, string | undefined>>;

/**
 * Validate a critique's notes: each is cleaned (multi-line), capped at
 * NOTE_MAX code points, and an empty or invisible-only note becomes "".
 * Only the note fields are read; nothing else in the input is looked at.
 */
export function parseCritiqueNotes(
  input: CritiqueInput,
): { success: true; notes: CritiqueNotes } | { success: false; error: z.ZodError } {
  const parsed = notesSchema.safeParse(Object.fromEntries(NOTE_FIELDS.map((f) => [f, input[f]])));
  if (!parsed.success) return { success: false, error: parsed.error };
  return { success: true, notes: parsed.data as CritiqueNotes };
}

/** Every note empty: saving it clears the critique. */
export function isEmptyCritique(notes: CritiqueNotes): boolean {
  return NOTE_FIELDS.every((f) => notes[f] === "");
}

/** The same notes, field by field: saving them again would change nothing. */
export function sameNotes(a: CritiqueNotes, b: CritiqueNotes): boolean {
  return NOTE_FIELDS.every((f) => a[f] === b[f]);
}

/** Pick the note columns off a SheetCritique row. */
export function notesOf(row: CritiqueNotes): CritiqueNotes {
  return Object.fromEntries(NOTE_FIELDS.map((f) => [f, row[f]])) as CritiqueNotes;
}
