"use server";

import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/require-user";
import { db, WRITE_TX_OPTIONS } from "@/lib/db";
import { echoValues, formErrorsFrom, formFields } from "@/lib/form";
import { BUSY_RETRY_ACTION_MESSAGE, BUSY_RETRY_MESSAGE, isBusyRetryable, isUniqueViolation } from "@/lib/prisma-errors";
import { findParticipant, requireEntryHead, requireHead, roomPath } from "@/lib/rooms/access";
import { isPermutation } from "@/lib/judging/consensus";
import { generateInviteCode, invitePath, normalizeInviteCode } from "@/lib/rooms/invite";
import { clearConsensus } from "@/lib/rooms/consensus";
import { clearCritiques } from "@/lib/rooms/critiques";
import { lockRoom } from "@/lib/rooms/lock";
import { ENTRY_STATUS, PARTICIPANT_ROLE, ROOM_STATUS } from "@/lib/rooms/status";
import {
  addEntrySchema,
  createRoomSchema,
  defaultRoomTitle,
  ENTRY_LABEL_MAX,
  ENTRY_NOTES_MAX,
  hasVisibleText,
  idSchema,
  MAX_ACTIVE_HEADED_ROOMS,
  MAX_ENTRIES,
  MAX_PARTICIPANTS,
  ROOM_TITLE_MAX,
  updateEntrySchema,
  type CreateRoomFields,
  type CreateRoomState,
  type EntryFields,
  type EntryState,
  type RoomActionState,
} from "@/lib/rooms/validation";

// Room actions. Guards per rooms/authorization.md: actor ids from the
// session, resource ids re-resolved to their room, and every room-status guard
// is a conditional write inside the transaction (lockRoom / updateMany where
// status).

const ALREADY_DONE = "이미 처리되었습니다. 화면을 새로고침해 주세요.";
const INVALID_INVITE = "초대 코드가 유효하지 않거나 이미 시작된 방입니다.";
const ROOM_FULL = `참가 인원(최대 ${MAX_PARTICIPANTS}명)이 가득 찼습니다.`;
const STYLE_MISSING = "스타일을 선택해 주세요.";
const HEADED_ROOMS_FULL = `진행 중인 방(대기 또는 심사 중)은 한 번에 최대 ${MAX_ACTIVE_HEADED_ROOMS}개까지 만들 수 있습니다. 끝난 방을 종료하거나 삭제한 뒤 다시 시도해 주세요.`;
const INVITE_RETRIES = 3;

/** Thrown inside a transaction to roll it back and report `message` to the form. */
class RoomActionError extends Error {
  constructor(
    message: string,
    public field?: keyof EntryFields,
  ) {
    super(message);
  }
}

/** Thrown inside joinRoom's transaction when the user turns out to be in already. */
class AlreadyJoined extends Error {}

/** Retry `fn` when a fresh invite code collides with an existing one (P2002 on inviteCode). */
async function withFreshInviteCode<T>(fn: (code: string) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(generateInviteCode());
    } catch (err) {
      if (isUniqueViolation(err) && attempt < INVITE_RETRIES) continue;
      throw err;
    }
  }
}

/** Run a single-statement room write; a busy database becomes a retryable form error. */
async function busyAware<T>(write: () => Promise<T>): Promise<T | { busy: true }> {
  try {
    return await write();
  } catch (err) {
    if (isBusyRetryable(err)) return { busy: true };
    throw err;
  }
}

// --- Room lifecycle ---------------------------------------------------------

export async function createRoom(_prev: CreateRoomState, formData: FormData): Promise<CreateRoomState> {
  const user = await requireUser("/rooms/new");
  const fields = formFields(formData, ["title"] as const);
  const values = echoValues(fields, { title: ROOM_TITLE_MAX });
  const parsed = createRoomSchema.safeParse({ title: fields.title ?? "" });
  if (!parsed.success) return { ...formErrorsFrom<CreateRoomFields>(parsed.error), values };
  const title = hasVisibleText(parsed.data.title) ? parsed.data.title : defaultRoomTitle();

  let room: { id: string };
  try {
    room = await withFreshInviteCode((inviteCode) =>
      db.$transaction(async (tx) => {
        // The cap bounds the unfinished rooms account deletion must terminate in one
        // transaction. Finished solo rooms (also deleted there) are not capped yet (#24).
        // Counted inside the creating transaction (SQLite: BEGIN IMMEDIATE), so two
        // concurrent creates can't both pass it.
        const active = await tx.room.count({
          where: { headUserId: user.id, status: { in: [ROOM_STATUS.LOBBY, ROOM_STATUS.JUDGING] } },
        });
        if (active >= MAX_ACTIVE_HEADED_ROOMS) throw new RoomActionError(HEADED_ROOMS_FULL);
        return tx.room.create({
          data: {
            title,
            headUserId: user.id,
            inviteCode,
            participants: { create: { userId: user.id, role: PARTICIPANT_ROLE.HEAD } },
          },
          select: { id: true },
        });
      }, WRITE_TX_OPTIONS),
    );
  } catch (err) {
    if (err instanceof RoomActionError) return { error: err.message, values };
    if (isBusyRetryable(err)) return { error: BUSY_RETRY_MESSAGE, values };
    throw err;
  }
  redirect(roomPath(room.id));
}

export async function startRoom(_prev: RoomActionState, formData: FormData): Promise<RoomActionState> {
  const { room } = await requireHead(formData.get("roomId"));
  try {
    await db.$transaction(async (tx) => {
      const started = await tx.room.updateMany({
        where: { id: room.id, status: ROOM_STATUS.LOBBY },
        data: {
          status: ROOM_STATUS.JUDGING,
          inviteCode: null,
          startedAt: new Date(),
          version: { increment: 1 },
        },
      });
      if (started.count === 0) throw new RoomActionError(ALREADY_DONE);
      // Read after the first write: SQLite holds the write lock, so no join or entry edit can interleave.
      const entries = await tx.entry.count({ where: { roomId: room.id } });
      if (entries === 0) throw new RoomActionError("출품을 1개 이상 추가해야 시작할 수 있습니다.");
      const participants = await tx.participant.count({ where: { roomId: room.id } });
      await tx.room.update({ where: { id: room.id }, data: { isSolo: participants === 1 } });
      await tx.entry.updateMany({
        where: { roomId: room.id, status: ENTRY_STATUS.PENDING },
        data: { status: ENTRY_STATUS.JUDGING },
      });
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    if (err instanceof RoomActionError) return { error: err.message };
    if (isBusyRetryable(err)) return { error: BUSY_RETRY_ACTION_MESSAGE };
    throw err;
  }
  revalidatePath(roomPath(room.id));
  return {};
}

/**
 * Terminate the room for everyone: head only, room LOBBY or JUDGING. One
 * transaction: the conditional status write is the guard, and only when it
 * changed the room are the entries' consensus score and summary cleared, and
 * the critiques of its sheets deleted (#43). Nobody may see either in a
 * TERMINATED room (canViewEntryResults, canViewCritiques), so they are not
 * kept (PIPA Art. 21). The entries stay FINALIZED (their sheets read-only);
 * `place` is only ever set by closeRoom, so a TERMINATED room has none.
 */
export async function terminateRoom(_prev: RoomActionState, formData: FormData): Promise<RoomActionState> {
  const { room } = await requireHead(formData.get("roomId"));
  try {
    await db.$transaction(async (tx) => {
      const { count } = await tx.room.updateMany({
        where: { id: room.id, status: { in: [ROOM_STATUS.LOBBY, ROOM_STATUS.JUDGING] } },
        data: {
          status: ROOM_STATUS.TERMINATED,
          inviteCode: null,
          terminatedAt: new Date(),
          version: { increment: 1 },
        },
      });
      if (count === 0) throw new RoomActionError(ALREADY_DONE);
      await clearConsensus(tx, { roomId: room.id });
      await clearCritiques(tx, { roomId: room.id });
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    if (err instanceof RoomActionError) return { error: err.message };
    if (isBusyRetryable(err)) return { error: BUSY_RETRY_ACTION_MESSAGE };
    throw err;
  }
  revalidatePath(roomPath(room.id));
  return {};
}

// The closing write's count 0 has several causes (already closed or terminated,
// a stale form, an entry not yet finalized), so the message covers all of them.
const NOT_CLOSABLE =
  "이미 처리되었거나 아직 확정되지 않은 출품이 있어 순위를 정할 수 없습니다. 화면을 새로고침해 주세요.";
const BAD_ORDER = "순위에 방의 출품이 모두 한 번씩 들어가야 합니다. 화면을 새로고침해 주세요.";

/**
 * Rank the flight and close the room: head only, room JUDGING, every entry
 * FINALIZED. `order` (entry ids, place 1 first, `formData.getAll`) must name
 * every entry of the room exactly once. Writes place 1..n and sets the room
 * CLOSED, in one transaction whose first write is the guard: the room update
 * itself, conditional on the status, the head and the entries.
 */
export async function closeRoom(_prev: RoomActionState, formData: FormData): Promise<RoomActionState> {
  const { room, user } = await requireHead(formData.get("roomId"));
  const raw = formData.getAll("order");
  // Bound the input before any DB work; the exact check is under the lock.
  if (raw.length === 0 || raw.length > MAX_ENTRIES || raw.some((v) => !idSchema.safeParse(v).success)) {
    return { error: BAD_ORDER };
  }
  const order = raw as string[];
  try {
    await db.$transaction(async (tx) => {
      const closed = await tx.room.updateMany({
        where: {
          id: room.id,
          status: ROOM_STATUS.JUDGING,
          headUserId: user.id,
          entries: { some: {}, every: { status: ENTRY_STATUS.FINALIZED } },
        },
        data: { status: ROOM_STATUS.CLOSED, closedAt: new Date(), version: { increment: 1 } },
      });
      if (closed.count === 0) throw new RoomActionError(NOT_CLOSABLE);
      // Read after the guard write: SQLite holds the write lock, so the set can't change.
      const entries = await tx.entry.findMany({ where: { roomId: room.id }, select: { id: true } });
      if (!isPermutation(order, entries.map((e) => e.id))) throw new RoomActionError(BAD_ORDER);
      for (const [i, entryId] of order.entries()) {
        const { count } = await tx.entry.updateMany({
          where: { id: entryId, roomId: room.id, status: ENTRY_STATUS.FINALIZED },
          data: { place: i + 1 },
        });
        if (count !== 1) throw new RoomActionError(BAD_ORDER);
      }
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    if (err instanceof RoomActionError) return { error: err.message };
    if (isBusyRetryable(err)) return { error: BUSY_RETRY_ACTION_MESSAGE };
    throw err;
  }
  revalidatePath(roomPath(room.id));
  return {};
}

export async function deleteRoom(_prev: RoomActionState, formData: FormData): Promise<RoomActionState> {
  const { room, user } = await requireHead(formData.get("roomId"));
  // Participants and entries cascade.
  const res = await busyAware(() =>
    db.room.deleteMany({ where: { id: room.id, status: ROOM_STATUS.LOBBY, headUserId: user.id } }),
  );
  if ("busy" in res) return { error: BUSY_RETRY_ACTION_MESSAGE };
  if (res.count === 0) return { error: ALREADY_DONE };
  redirect("/");
}

// --- Invites ----------------------------------------------------------------

export async function regenerateInvite(_prev: RoomActionState, formData: FormData): Promise<RoomActionState> {
  const { room } = await requireHead(formData.get("roomId"));
  const res = await busyAware(() =>
    withFreshInviteCode((inviteCode) =>
      db.room.updateMany({
        where: { id: room.id, status: ROOM_STATUS.LOBBY },
        data: { inviteCode, version: { increment: 1 } },
      }),
    ),
  );
  if ("busy" in res) return { error: BUSY_RETRY_ACTION_MESSAGE };
  if (res.count === 0) return { error: ALREADY_DONE };
  revalidatePath(roomPath(room.id));
  return {};
}

export async function disableInvite(_prev: RoomActionState, formData: FormData): Promise<RoomActionState> {
  const { room } = await requireHead(formData.get("roomId"));
  const res = await busyAware(() =>
    db.room.updateMany({
      where: { id: room.id, status: ROOM_STATUS.LOBBY },
      data: { inviteCode: null, version: { increment: 1 } },
    }),
  );
  if ("busy" in res) return { error: BUSY_RETRY_ACTION_MESSAGE };
  if (res.count === 0) return { error: ALREADY_DONE };
  revalidatePath(roomPath(room.id));
  return {};
}

/** Join the LOBBY room whose invite code is `code` (POST only; the /join GET never joins). */
export async function joinRoom(_prev: RoomActionState, formData: FormData): Promise<RoomActionState> {
  const code = normalizeInviteCode(formData.get("code"));
  // The joining user is always the session user, never an id from the form.
  const user = await requireUser(code ? invitePath(code) : "/");
  if (!code) notFound();

  // No status filter here on purpose: the LOBBY guard is the conditional write
  // below (rooms/authorization.md), so it is the one guard and is tested as
  // such.
  const room = await db.room.findUnique({ where: { inviteCode: code }, select: { id: true } });
  if (!room) return { error: INVALID_INVITE };
  // Already in (also when the room has since started): go to the room.
  if (await findParticipant(db, room.id, user.id)) redirect(roomPath(room.id));

  try {
    await db.$transaction(async (tx) => {
      // The code must still be this room's and the room in LOBBY at write time.
      if (!(await lockRoom(tx, room.id, [ROOM_STATUS.LOBBY], { where: { inviteCode: code } }))) {
        throw new RoomActionError(INVALID_INVITE);
      }
      // Re-check membership under the lock, before the seat cap: a double submit
      // for the last seat must land in the room, not on "full". Throwing rolls
      // back the version bump.
      if (await findParticipant(tx, room.id, user.id)) throw new AlreadyJoined();
      const seats = await tx.participant.count({ where: { roomId: room.id } });
      if (seats >= MAX_PARTICIPANTS) throw new RoomActionError(ROOM_FULL);
      await tx.participant.create({
        data: { roomId: room.id, userId: user.id, role: PARTICIPANT_ROLE.JUDGE },
      });
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    if (err instanceof RoomActionError) return { error: err.message };
    if (isBusyRetryable(err)) return { error: BUSY_RETRY_ACTION_MESSAGE };
    // AlreadyJoined, or a P2002 from a concurrent insert outside our lock: the user is in.
    if (!(err instanceof AlreadyJoined) && !isUniqueViolation(err)) throw err;
  }
  redirect(roomPath(room.id));
}

// --- Entries (head only, LOBBY only) -----------------------------------------

function entryValues(fields: Record<string, string | undefined>) {
  return echoValues(fields, { label: ENTRY_LABEL_MAX, notes: ENTRY_NOTES_MAX, styleId: 8 });
}

function entryError(err: unknown, values: ReturnType<typeof entryValues>): EntryState {
  if (isBusyRetryable(err)) return { error: BUSY_RETRY_MESSAGE, values };
  if (!(err instanceof RoomActionError)) throw err;
  return err.field ? { fieldErrors: { [err.field]: err.message }, values } : { error: err.message, values };
}

export async function addEntry(_prev: EntryState, formData: FormData): Promise<EntryState> {
  const fields = formFields(formData, ["roomId", "label", "notes", "styleId"] as const);
  const { room } = await requireHead(fields.roomId);
  const values = entryValues(fields);
  const parsed = addEntrySchema.safeParse({ ...fields, roomId: room.id });
  if (!parsed.success) return { ...formErrorsFrom<EntryFields>(parsed.error), values };
  const { label, notes, styleId } = parsed.data;

  try {
    await db.$transaction(async (tx) => {
      if (!(await lockRoom(tx, room.id, [ROOM_STATUS.LOBBY]))) throw new RoomActionError(ALREADY_DONE);
      const count = await tx.entry.count({ where: { roomId: room.id } });
      if (count >= MAX_ENTRIES) {
        throw new RoomActionError(`출품은 최대 ${MAX_ENTRIES}개까지 추가할 수 있습니다.`);
      }
      if (!(await tx.style.findUnique({ where: { id: styleId }, select: { id: true } }))) {
        throw new RoomActionError(STYLE_MISSING, "styleId");
      }
      // Positions stay contiguous 1..n (removeEntry renumbers), so the next one is count + 1.
      await tx.entry.create({ data: { roomId: room.id, position: count + 1, label, notes, styleId } });
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    return entryError(err, values);
  }
  revalidatePath(roomPath(room.id));
  return { ok: true };
}

export async function updateEntry(_prev: EntryState, formData: FormData): Promise<EntryState> {
  const fields = formFields(formData, ["entryId", "label", "notes", "styleId"] as const);
  const { room, entryId } = await requireEntryHead(fields.entryId);
  const values = entryValues(fields);
  const parsed = updateEntrySchema.safeParse({ ...fields, entryId });
  if (!parsed.success) return { ...formErrorsFrom<EntryFields>(parsed.error), values };
  const { label, notes, styleId } = parsed.data;

  try {
    await db.$transaction(async (tx) => {
      if (!(await lockRoom(tx, room.id, [ROOM_STATUS.LOBBY]))) throw new RoomActionError(ALREADY_DONE);
      if (!(await tx.style.findUnique({ where: { id: styleId }, select: { id: true } }))) {
        throw new RoomActionError(STYLE_MISSING, "styleId");
      }
      const { count } = await tx.entry.updateMany({
        where: { id: entryId, roomId: room.id },
        data: { label, notes, styleId },
      });
      if (count === 0) throw new RoomActionError(ALREADY_DONE);
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    return entryError(err, values);
  }
  revalidatePath(roomPath(room.id));
  return { ok: true };
}

export async function removeEntry(_prev: RoomActionState, formData: FormData): Promise<RoomActionState> {
  const { room, entryId } = await requireEntryHead(formData.get("entryId"));
  try {
    await db.$transaction(async (tx) => {
      if (!(await lockRoom(tx, room.id, [ROOM_STATUS.LOBBY]))) throw new RoomActionError(ALREADY_DONE);
      const entry = await tx.entry.findFirst({
        where: { id: entryId, roomId: room.id },
        select: { position: true },
      });
      if (!entry) throw new RoomActionError(ALREADY_DONE);
      await tx.entry.deleteMany({ where: { id: entryId, roomId: room.id } });
      // Close the gap; ascending order keeps each target position free for @@unique([roomId, position]).
      const later = await tx.entry.findMany({
        where: { roomId: room.id, position: { gt: entry.position } },
        orderBy: { position: "asc" },
        select: { id: true, position: true },
      });
      for (const e of later) {
        await tx.entry.update({ where: { id: e.id }, data: { position: e.position - 1 } });
      }
    }, WRITE_TX_OPTIONS);
  } catch (err) {
    if (err instanceof RoomActionError) return { error: err.message };
    if (isBusyRetryable(err)) return { error: BUSY_RETRY_ACTION_MESSAGE };
    throw err;
  }
  revalidatePath(roomPath(room.id));
  return {};
}
