"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth/require-user";
import { db, WRITE_TX_OPTIONS } from "@/lib/db";
import { echoValues, formErrorsFrom, formFields } from "@/lib/form";
import {
  consensusSchema,
  acknowledgementKey,
  isOutsideRange,
  judgesRange,
  outOfRangeWarning,
  SUMMARY_MAX,
  type ConsensusFields,
  type ConsensusState,
} from "@/lib/judging/consensus";
import {
  CRITIQUE_NOTES_SELECT,
  isEmptyCritique,
  NOTE_FIELDS,
  NOTE_MAX,
  parseCritiqueNotes,
  sameNotes,
  type CritiqueFields,
  type CritiqueState,
  type NoteField,
} from "@/lib/judging/critique";
import { DESCRIPTOR_KEYS } from "@/lib/judging/guide";
import { COMMENT_FIELDS, contentOf, SCORE_FIELDS, sameContent } from "@/lib/judging/sheet";
import {
  COMMENT_MAX,
  MAX_REVISIONS,
  parseSheet,
  type SheetFields,
  type SheetInput,
  type SheetState,
} from "@/lib/judging/validation";
import { BUSY_RETRY_MESSAGE, isBusyRetryable, isUniqueViolation } from "@/lib/prisma-errors";
import { entryPath, requireEntryHead, requireParticipant, roomPath } from "@/lib/rooms/access";
import { lockRoom } from "@/lib/rooms/lock";
import { maybeReveal } from "@/lib/rooms/reveal";
import { ENTRY_STATUS, ROOM_STATUS } from "@/lib/rooms/status";
import { idSchema } from "@/lib/rooms/validation";

// Scoresheet actions (the guard table in rooms/authorization.md). The form
// supplies only `entryId`; it is re-resolved to its room, and the author is
// always the session user's own Participant row there. No sheet, participant
// or room id is taken from the form. Every room/entry-status guard is the
// first conditional write of the transaction (lockRoom with an entry filter),
// and the submitted/draft guard is the sheet write's own where clause. The
// critique action (#43, at the end) takes a `sheetId` instead, re-resolved the
// same way.

const NOT_OPEN = "지금은 이 출품의 채점표를 작성할 수 없습니다. 화면을 새로고침해 주세요.";
const LOCKED = "제출한 채점표는 모든 심사위원이 제출해 공개되기 전까지 고칠 수 없습니다.";
const NOT_REVISABLE = "지금은 이 채점표를 수정할 수 없습니다. 화면을 새로고침해 주세요.";
const NO_CHANGE = "바뀐 내용이 없습니다.";
const TOO_MANY_REVISIONS = `채점표는 블라인드 제출을 포함해 최대 ${MAX_REVISIONS}번까지 저장할 수 있습니다.`;

/** Thrown inside a transaction to roll it back and report `message` to the form. */
class SheetError extends Error {}

/** Resolve the entry from the form to its room, and the caller to their participation in it. */
async function requireSheetAuthor(entryId: unknown) {
  // Log-in first, so a logged-out caller learns nothing about the entry.
  const user = await requireUser("/");
  const id = idSchema.safeParse(entryId);
  if (!id.success) notFound();
  const entry = await db.entry.findUnique({ where: { id: id.data }, select: { id: true, roomId: true } });
  if (!entry) notFound();
  const access = await requireParticipant(entry.roomId, user);
  return { roomId: access.room.id, participantId: access.participantId, entryId: entry.id };
}

const SCORE_ECHO_MAX = 2;
// Echo caps are UTF-16 lengths; a comment may be COMMENT_MAX code points.
const COMMENT_ECHO_MAX = COMMENT_MAX * 2;

function sheetInput(formData: FormData): SheetInput {
  const fields = formFields(formData, ["entryId", ...SCORE_FIELDS, ...COMMENT_FIELDS] as const);
  // Multi-value: every ticked checkbox (formFields reads one value per key).
  const descriptors = formData.getAll("descriptors").filter((v): v is string => typeof v === "string");
  return { ...fields, descriptors };
}

function sheetValues(input: SheetInput): SheetState["values"] {
  const caps = Object.fromEntries([
    ...SCORE_FIELDS.map((f) => [f, SCORE_ECHO_MAX]),
    ...COMMENT_FIELDS.map((f) => [f, COMMENT_ECHO_MAX]),
  ]) as Record<keyof Omit<SheetFields, "descriptors">, number>;
  // Only allowlisted descriptor keys are echoed back, never arbitrary input.
  const { descriptors, ...fields } = input;
  const picked = new Set(descriptors ?? []);
  return { ...echoValues(fields, caps), descriptors: DESCRIPTOR_KEYS.filter((k) => picked.has(k)) };
}

/** The form state for an error thrown by a sheet transaction, or rethrow. */
function sheetError(err: unknown, values: SheetState["values"], uniqueMessage: string): SheetState {
  if (err instanceof SheetError) return { error: err.message, values };
  if (isUniqueViolation(err)) return { error: uniqueMessage, values };
  // Pool or transaction timeout under load: nothing was committed; keep the input.
  if (isBusyRetryable(err)) return { error: BUSY_RETRY_MESSAGE, values };
  throw err;
}

function revalidate(roomId: string, entryId: string) {
  revalidatePath(roomPath(roomId));
  revalidatePath(entryPath(roomId, entryId));
}

/**
 * Save the caller's sheet as a draft: room JUDGING, entry JUDGING, sheet not
 * submitted. Blank scores are stored as null. Does NOT bump Room.version, so
 * polling never reveals drafting.
 */
export async function saveDraft(_prev: SheetState, formData: FormData): Promise<SheetState> {
  const input = sheetInput(formData);
  const { roomId, participantId, entryId } = await requireSheetAuthor(input.entryId);
  const values = sheetValues(input);
  const parsed = parseSheet({ ...input, entryId }, "draft");
  if (!parsed.success) return { ...formErrorsFrom<SheetFields>(parsed.error), values };
  const content = parsed.content;

  try {
    await db.$transaction(async (tx) => {
      const open = await lockRoom(tx, roomId, [ROOM_STATUS.JUDGING], {
        where: { entries: { some: { id: entryId, status: ENTRY_STATUS.JUDGING } } },
        bumpVersion: false,
      });
      if (!open) throw new SheetError(NOT_OPEN);
      const { count } = await tx.scoresheet.updateMany({
        where: { entryId, participantId, submittedAt: null },
        data: content,
      });
      // No draft yet: create one. A submitted sheet already holds the unique
      // (entryId, participantId) slot, so this throws P2002 instead.
      if (count === 0) await tx.scoresheet.create({ data: { entryId, participantId, ...content } });
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    return sheetError(err, values, LOCKED);
  }
  revalidate(roomId, entryId);
  return { notice: "임시 저장했습니다." };
}

/**
 * Submit the caller's sheet: room JUDGING, entry JUDGING, not yet submitted.
 * Writes revision 1 (the blind score), then in the same transaction runs
 * maybeReveal, which reveals the entry once everyone has submitted (or, in a
 * solo room, finalizes it).
 */
export async function submitSheet(_prev: SheetState, formData: FormData): Promise<SheetState> {
  const input = sheetInput(formData);
  const { roomId, participantId, entryId } = await requireSheetAuthor(input.entryId);
  const values = sheetValues(input);
  const parsed = parseSheet({ ...input, entryId }, "final");
  if (!parsed.success) return { ...formErrorsFrom<SheetFields>(parsed.error), values };
  const content = parsed.content;

  try {
    await db.$transaction(async (tx) => {
      const open = await lockRoom(tx, roomId, [ROOM_STATUS.JUDGING], {
        where: { entries: { some: { id: entryId, status: ENTRY_STATUS.JUDGING } } },
      });
      if (!open) throw new SheetError(NOT_OPEN);
      const submittedAt = new Date();
      const { count } = await tx.scoresheet.updateMany({
        where: { entryId, participantId, submittedAt: null },
        data: { ...content, submittedAt },
      });
      // No draft: create the sheet submitted. P2002 → it was submitted already.
      if (count === 0) await tx.scoresheet.create({ data: { entryId, participantId, ...content, submittedAt } });
      const sheet = await tx.scoresheet.findUniqueOrThrow({
        where: { entryId_participantId: { entryId, participantId } },
        select: { id: true },
      });
      await tx.scoresheetRevision.create({ data: { scoresheetId: sheet.id, revision: 1, ...content } });
      await maybeReveal(tx, [entryId]);
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    return sheetError(err, values, LOCKED);
  }
  revalidate(roomId, entryId);
  return { notice: "제출했습니다." };
}

/** The draft form's two buttons post here; `intent` picks the action (never anything else). */
export async function saveOrSubmitSheet(prev: SheetState, formData: FormData): Promise<SheetState> {
  return formData.get("intent") === "submit" ? submitSheet(prev, formData) : saveDraft(prev, formData);
}

/**
 * Revise the caller's submitted sheet after the reveal: room JUDGING, entry
 * REVEALED (a FINALIZED entry is read-only), sheet submitted, fewer than
 * MAX_REVISIONS revisions so far. Updates the live sheet and appends the next
 * revision; revision 1 stays the blind score.
 */
export async function reviseSheet(_prev: SheetState, formData: FormData): Promise<SheetState> {
  const input = sheetInput(formData);
  const { roomId, participantId, entryId } = await requireSheetAuthor(input.entryId);
  const values = sheetValues(input);
  const parsed = parseSheet({ ...input, entryId }, "final");
  if (!parsed.success) return { ...formErrorsFrom<SheetFields>(parsed.error), values };
  const content = parsed.content;

  try {
    await db.$transaction(async (tx) => {
      const open = await lockRoom(tx, roomId, [ROOM_STATUS.JUDGING], {
        where: { entries: { some: { id: entryId, status: ENTRY_STATUS.REVEALED } } },
      });
      if (!open) throw new SheetError(NOT_REVISABLE);
      const sheet = await tx.scoresheet.findUnique({ where: { entryId_participantId: { entryId, participantId } } });
      if (!sheet) throw new SheetError(NOT_REVISABLE);
      if (sameContent(contentOf(sheet), content)) throw new SheetError(NO_CHANGE);
      const last = await tx.scoresheetRevision.findFirst({
        where: { scoresheetId: sheet.id },
        orderBy: { revision: "desc" },
        select: { revision: true },
      });
      const next = (last?.revision ?? 0) + 1;
      if (next > MAX_REVISIONS) throw new SheetError(TOO_MANY_REVISIONS);
      const { count } = await tx.scoresheet.updateMany({
        where: { id: sheet.id, submittedAt: { not: null } },
        data: content,
      });
      if (count === 0) throw new SheetError(NOT_REVISABLE);
      await tx.scoresheetRevision.create({ data: { scoresheetId: sheet.id, revision: next, ...content } });
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    // P2002: a concurrent revise took the same revision number; nothing was written.
    return sheetError(err, values, NOT_REVISABLE);
  }
  revalidate(roomId, entryId);
  return { notice: "수정했습니다. 수정 이력에 추가되었습니다." };
}

// --- Consensus (head only) --------------------------------------------------

const NOT_FINALIZABLE = "이미 처리되었거나 지금은 이 출품을 확정할 수 없습니다. 화면을 새로고침해 주세요.";

/** Thrown inside finalizeEntry's transaction to roll it back. */
class ConsensusError extends Error {}
/** Thrown inside finalizeEntry's transaction: the score needs the head's confirmation. */
class OutOfRange extends Error {
  constructor(
    message: string,
    public acknowledgement: string,
  ) {
    super(message);
  }
}

/**
 * Record the head's consensus and finalize the entry (REVEALED → FINALIZED):
 * head only (Room.headUserId), room JUDGING and not solo (Room.isSolo, fixed
 * at start), entry REVEALED, the head's own sheet submitted. All of that is
 * the first write (lockRoom with the entry and sheet filter). A score outside
 * the judges' range (their current submitted totals, read in the
 * transaction) is a soft warning: nothing is written until the head posts the
 * same score and range back as `acknowledged` (acknowledgementKey).
 */
export async function finalizeEntry(_prev: ConsensusState, formData: FormData): Promise<ConsensusState> {
  const fields = formFields(formData, ["entryId", "score", "summary", "acknowledged"] as const);
  const { room, user, participantId, entryId } = await requireEntryHead(fields.entryId);
  // Echo caps are UTF-16 lengths; a summary may be SUMMARY_MAX code points.
  const values = echoValues(fields, { score: 3, summary: SUMMARY_MAX * 2 });
  const parsed = consensusSchema.safeParse({ ...fields, entryId });
  if (!parsed.success) return { ...formErrorsFrom<ConsensusFields>(parsed.error), values };
  const { score, summary } = parsed.data;

  try {
    await db.$transaction(async (tx) => {
      const open = await lockRoom(tx, room.id, [ROOM_STATUS.JUDGING], {
        where: {
          headUserId: user.id,
          isSolo: false,
          entries: {
            some: {
              id: entryId,
              status: ENTRY_STATUS.REVEALED,
              sheets: { some: { participantId, submittedAt: { not: null } } },
            },
          },
        },
      });
      if (!open) throw new ConsensusError(NOT_FINALIZABLE);
      // Under the write lock: no revise can change the totals between this read and the write.
      const sheets = await tx.scoresheet.findMany({
        where: { entryId, submittedAt: { not: null } },
        select: { total: true },
      });
      const range = judgesRange(sheets.map((s) => s.total));
      if (range && isOutsideRange(score, range) && fields.acknowledged !== acknowledgementKey(score, range)) {
        throw new OutOfRange(outOfRangeWarning(score, range), acknowledgementKey(score, range));
      }
      const { count } = await tx.entry.updateMany({
        where: { id: entryId, roomId: room.id, status: ENTRY_STATUS.REVEALED },
        data: {
          status: ENTRY_STATUS.FINALIZED,
          consensusScore: score,
          consensusSummary: summary,
          finalizedAt: new Date(),
        },
      });
      if (count === 0) throw new ConsensusError(NOT_FINALIZABLE);
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    if (err instanceof OutOfRange) return { warning: err.message, acknowledge: err.acknowledgement, values };
    if (err instanceof ConsensusError) return { error: err.message, values };
    if (isBusyRetryable(err)) return { error: BUSY_RETRY_MESSAGE, values };
    throw err;
  }
  revalidate(room.id, entryId);
  return {};
}

// --- Critiques (#43) ---------------------------------------------------------

// The guard write folds in several conditions (room JUDGING or CLOSED, entry
// FINALIZED, sheet submitted), so count 0 has several causes: one fixed
// message covers them all.
const CRITIQUE_NOT_OPEN = "종료된 방이거나 아직 첨삭할 수 없는 채점표입니다. 화면을 새로고침해 주세요.";
const CRITIQUE_SAVED = "첨삭을 저장했습니다.";
const CRITIQUE_CLEARED = "첨삭을 지웠습니다.";
const CRITIQUE_NOTHING = "적은 내용이 없어 저장하지 않았습니다.";
const CRITIQUE_UNCHANGED = "바뀐 내용이 없어 저장하지 않았습니다.";
// Echo caps are UTF-16 lengths; a note may be NOTE_MAX code points.
const NOTE_ECHO_CAPS = Object.fromEntries(NOTE_FIELDS.map((f) => [f, NOTE_MAX * 2])) as Record<NoteField, number>;

/** Thrown inside saveCritique's transaction to roll it back and report `message`. */
class CritiqueError extends Error {}
/** Thrown inside saveCritique's transaction: an all-empty save with no critique to clear. */
class NothingToClear extends Error {}
/** Thrown inside saveCritique's transaction: the notes equal the stored critique's. */
class NothingChanged extends Error {}

/**
 * Resolve the sheet id from the form to its entry and room (from the
 * database), and the caller to their own Participant row in that room: the
 * only author a critique can have. Logged out → login first; malformed or
 * unknown id, or not a participant → 404.
 */
async function requireCritiqueAuthor(sheetId: unknown) {
  const user = await requireUser("/");
  const id = idSchema.safeParse(sheetId);
  if (!id.success) notFound();
  const sheet = await db.scoresheet.findUnique({
    where: { id: id.data },
    select: { id: true, entryId: true, entry: { select: { roomId: true } } },
  });
  if (!sheet) notFound();
  const access = await requireParticipant(sheet.entry.roomId, user);
  return { roomId: access.room.id, authorId: access.participantId, entryId: sheet.entryId, sheetId: sheet.id };
}

/**
 * Save, edit or clear the caller's own critique of a sheet: any participant,
 * any submitted sheet of a FINALIZED entry (their own included), while the
 * room is JUDGING or CLOSED: the one write a CLOSED room takes besides the
 * account-deletion cascade (rooms/authorization.md). The form supplies only
 * `sheetId` and the six notes; the author is the session user's Participant
 * row. The guard is the first write (lockRoom with the entry and sheet
 * filter). All notes empty clears the critique. Never touches a score, the
 * consensus or a place.
 *
 * It doesn't bump Room.version (PM decision, PR #45): a participant can save
 * critiques without limit, and a bump would refresh every participant's open
 * pages, blind drafters included. Others see a critique on their next page
 * load; the caller's own page is revalidated. A save that would change
 * nothing (empty with nothing to clear, or the same notes) writes nothing.
 */
export async function saveCritique(_prev: CritiqueState, formData: FormData): Promise<CritiqueState> {
  const fields = formFields(formData, ["sheetId", ...NOTE_FIELDS] as const);
  const { roomId, authorId, entryId, sheetId } = await requireCritiqueAuthor(fields.sheetId);
  const values = echoValues(fields, NOTE_ECHO_CAPS);
  const parsed = parseCritiqueNotes(fields);
  if (!parsed.success) return { ...formErrorsFrom<CritiqueFields>(parsed.error), values };
  const { notes } = parsed;
  const clearing = isEmptyCritique(notes);

  try {
    await db.$transaction(async (tx) => {
      const open = await lockRoom(tx, roomId, [ROOM_STATUS.JUDGING, ROOM_STATUS.CLOSED], {
        bumpVersion: false,
        where: {
          entries: {
            some: {
              id: entryId,
              status: ENTRY_STATUS.FINALIZED,
              sheets: { some: { id: sheetId, submittedAt: { not: null } } },
            },
          },
        },
      });
      if (!open) throw new CritiqueError(CRITIQUE_NOT_OPEN);
      if (clearing) {
        const { count } = await tx.sheetCritique.deleteMany({ where: { sheetId, authorId } });
        if (count === 0) throw new NothingToClear();
        return;
      }
      // Read after the guard write, so it can't race another writer.
      const stored = await tx.sheetCritique.findUnique({
        where: { sheetId_authorId: { sheetId, authorId } },
        select: CRITIQUE_NOTES_SELECT,
      });
      // The same notes again: no upsert, so updatedAt (the shown time) stays.
      if (stored && sameNotes(stored, notes)) throw new NothingChanged();
      await tx.sheetCritique.upsert({
        where: { sheetId_authorId: { sheetId, authorId } },
        create: { sheetId, authorId, ...notes },
        update: notes,
      });
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    // No write, but the page may be stale (e.g. a critique cleared in another tab).
    if (err instanceof NothingToClear || err instanceof NothingChanged) {
      revalidatePath(entryPath(roomId, entryId));
      return { notice: err instanceof NothingToClear ? CRITIQUE_NOTHING : CRITIQUE_UNCHANGED };
    }
    if (err instanceof CritiqueError) return { error: err.message, values };
    // Pool or transaction timeout under load: nothing was committed; keep the input.
    if (isBusyRetryable(err)) return { error: BUSY_RETRY_MESSAGE, values };
    throw err;
  }
  revalidatePath(entryPath(roomId, entryId));
  return { notice: clearing ? CRITIQUE_CLEARED : CRITIQUE_SAVED };
}
