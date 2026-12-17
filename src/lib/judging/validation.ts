import { z } from "zod";
import type { FormState } from "@/lib/form";
import { DESCRIPTOR_KEYS, joinDescriptors } from "@/lib/judging/guide";
import { draftTotal, SECTION_MAX, SECTIONS, scoreTotal, type Section } from "@/lib/judging/scoring";
import {
  COMMENT_FIELDS,
  SCORE_FIELDS,
  type CommentField,
  type FinalSheetContent,
  type ScoreField,
  type SheetContent,
} from "@/lib/judging/sheet";
import { idSchema } from "@/lib/rooms/validation";
import { cleanUserText, codePointLength } from "@/lib/text";

// Server-side input bounds for scoresheets (rooms.md "Sheet integrity and
// input bounds"). The DB has no limits; these schemas are the only cap.

export const COMMENT_MAX = 1000;
/** Most revisions one sheet may have, the blind submission (revision 1) included. */
export const MAX_REVISIONS = 20;

/** Form field names → values, as the sheet form posts them (descriptors is multi-value). */
export type SheetFields = Record<ScoreField | CommentField, string> & { descriptors: string[] };
export type SheetState = FormState<SheetFields, ScoreField | CommentField | "descriptors"> & { notice?: string };

const SCORE_INPUT = /^\s*\d{1,2}\s*$/;

/**
 * One section score. A draft may leave it blank (stored as null, never as a
 * stand-in 0); a submission may not. Integers only, 0 to the section's max.
 */
function scoreSchema(section: Section, mode: "draft" | "final") {
  const max = SECTION_MAX[section];
  const range = `0~${max} 사이의 정수로 입력해 주세요.`;
  return z
    .string({ error: "점수를 입력해 주세요." })
    .superRefine((s, ctx) => {
      if (s.trim() === "") {
        if (mode === "final") ctx.addIssue({ code: "custom", message: "점수를 입력해 주세요." });
        return;
      }
      if (!SCORE_INPUT.test(s) || Number(s) > max) ctx.addIssue({ code: "custom", message: range });
    })
    .transform((s) => (s.trim() === "" ? null : Number(s)));
}

const commentSchema = z
  .string({ error: "입력값을 확인해 주세요." })
  .transform((s) => cleanUserText(s, { multiline: true }))
  .refine((s) => codePointLength(s) <= COMMENT_MAX, `코멘트는 ${COMMENT_MAX}자 이하여야 합니다.`);

const allowed = new Set(DESCRIPTOR_KEYS);
const descriptorsSchema = z
  .array(z.string(), { error: "특징 선택을 확인해 주세요." })
  .max(DESCRIPTOR_KEYS.length, "특징 선택을 확인해 주세요.")
  .refine((keys) => keys.every((k) => allowed.has(k)), "목록에 있는 특징만 고를 수 있습니다.");

function sheetSchema(mode: "draft" | "final") {
  const shape: Record<string, z.ZodType> = { entryId: idSchema, descriptors: descriptorsSchema };
  for (const section of SECTIONS) {
    shape[`${section}Score`] = scoreSchema(section, mode);
    shape[`${section}Comment`] = commentSchema;
  }
  return z.object(shape);
}

const draftSchema = sheetSchema("draft");
const finalSchema = sheetSchema("final");

/** Raw form input: one value per score/comment field, every descriptor value. */
export type SheetInput = Partial<Record<ScoreField | CommentField, string>> & {
  entryId?: string;
  descriptors?: string[];
};

type Parsed<C> = { success: true; entryId: string; content: C } | { success: false; error: z.ZodError };

/**
 * Validate a sheet. `draft` allows blank scores (null, and the total is the
 * sum of the entered ones); `final` (submit and revise) requires every score.
 * On success returns the content to store, with the total computed here and
 * descriptors normalised to our allowlist order.
 */
export function parseSheet(input: SheetInput, mode: "final"): Parsed<FinalSheetContent>;
export function parseSheet(input: SheetInput, mode: "draft"): Parsed<SheetContent>;
export function parseSheet(input: SheetInput, mode: "draft" | "final"): Parsed<SheetContent>;
export function parseSheet(input: SheetInput, mode: "draft" | "final"): Parsed<SheetContent> {
  const parsed = (mode === "draft" ? draftSchema : finalSchema).safeParse({
    ...input,
    // A missing comment is an empty one; a missing score is a blank one.
    ...Object.fromEntries(COMMENT_FIELDS.map((f) => [f, input[f] ?? ""])),
    ...Object.fromEntries(SCORE_FIELDS.map((f) => [f, input[f] ?? ""])),
    descriptors: input.descriptors ?? [],
  });
  if (!parsed.success) return { success: false, error: parsed.error };
  const data = parsed.data as Record<string, unknown>;
  const scores = Object.fromEntries(SECTIONS.map((s) => [s, data[`${s}Score`] as number | null])) as Record<
    Section,
    number | null
  >;
  const total =
    mode === "final" ? scoreTotal(scores as Record<Section, number>) : draftTotal(scores);
  const content = { descriptors: joinDescriptors(data.descriptors as string[]), total } as SheetContent;
  for (const section of SECTIONS) {
    content[`${section}Score`] = scores[section];
    content[`${section}Comment`] = data[`${section}Comment`] as string;
  }
  return { success: true, entryId: data.entryId as string, content };
}
