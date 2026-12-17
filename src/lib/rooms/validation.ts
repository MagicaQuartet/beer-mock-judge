import { z } from "zod";
import type { FormState } from "@/lib/form";
import { cleanUserText, codePointLength, hasVisibleText } from "@/lib/text";

// Input bounds for rooms and entries (rooms.md "Sheet integrity and input
// bounds"). The DB has no length limits; these schemas are the only cap.
// Free text is cleaned first (src/lib/text.ts), then capped in code points.

export const ROOM_TITLE_MAX = 60;
export const ENTRY_LABEL_MAX = 60;
export const ENTRY_NOTES_MAX = 200;
export const MAX_ENTRIES = 20;
export const MAX_PARTICIPANTS = 12;
/** Most unfinished (LOBBY or JUDGING) rooms one user may head at a time. */
export const MAX_ACTIVE_HEADED_ROOMS = 20;
/** Upper bound for an id taken from a form or URL (cuid is 25 chars). */
const ID_MAX = 64;
const STYLE_ID = /^[0-9]{1,2}[A-Z]$/;

/** Shown under every free-text room field: the text outlives a head's account (D7). */
export const NO_PERSONAL_INFO_HINT = "이름 등 개인정보는 적지 마세요.";

export { hasVisibleText };

/** A free-text field: cleaned, then capped at `max` code points. */
function freeText(max: number, tooLong: string, options: { multiline?: boolean; required?: string } = {}) {
  return z
    .string({ error: options.required ?? "입력값을 확인해 주세요." })
    .transform((s) => cleanUserText(s, options))
    .refine((s) => codePointLength(s) <= max, tooLong);
}

export const idSchema = z.string().min(1).max(ID_MAX);

/** Today's date in Korea, as YYYY-MM-DD. */
export function defaultRoomTitle(now: Date = new Date()): string {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return `플라이트 ${date}`;
}

export const createRoomSchema = z.object({
  // Empty (or invisible) → the action substitutes defaultRoomTitle().
  title: freeText(ROOM_TITLE_MAX, `방 이름은 ${ROOM_TITLE_MAX}자 이하여야 합니다.`),
});
export type CreateRoomFields = { title: string };
export type CreateRoomState = FormState<CreateRoomFields, "title">;

const entryFields = {
  label: freeText(ENTRY_LABEL_MAX, `출품 이름은 ${ENTRY_LABEL_MAX}자 이하여야 합니다.`, {
    required: "출품 이름을 입력해 주세요.",
  }).refine(
    hasVisibleText,
    "출품 이름을 입력해 주세요.",
  ),
  notes: freeText(ENTRY_NOTES_MAX, `메모는 ${ENTRY_NOTES_MAX}자 이하여야 합니다.`, { multiline: true })
    .optional()
    // "" (or invisible only) → null for the String? column.
    .transform((s) => (s && hasVisibleText(s) ? s : null)),
  styleId: z.string({ error: "스타일을 선택해 주세요." }).regex(STYLE_ID, "스타일을 선택해 주세요."),
};

export const addEntrySchema = z.object({ roomId: idSchema, ...entryFields });
export const updateEntrySchema = z.object({ entryId: idSchema, ...entryFields });

export type EntryFields = { label: string; notes: string; styleId: string };
export type EntryState = FormState<EntryFields, "label" | "notes" | "styleId"> & { ok?: boolean };

/** State for the one-button room actions (start, terminate, invite, delete, join). */
export type RoomActionState = { error?: string };
