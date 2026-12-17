import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth/require-user";
import type { CurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { findParticipant } from "@/lib/rooms/participant";
import { idSchema } from "@/lib/rooms/validation";

export { findParticipant };

// Room authorization for server actions (rooms.md "Authorization"). Pages
// authorize through getRoomView (src/lib/rooms/view.ts); both use
// findParticipant. The acting user comes from the session only; the room id
// is untrusted and is resolved against the caller's own Participant row.

export type RoomAccess = {
  user: CurrentUser;
  participantId: string;
  isHead: boolean;
  room: { id: string; status: string; headUserId: string | null; isSolo: boolean };
};

export function roomPath(roomId: string): string {
  return `/rooms/${encodeURIComponent(roomId)}`;
}

/** The scoresheet page for one entry. */
export function entryPath(roomId: string, entryId: string): string {
  return `${roomPath(roomId)}/entries/${encodeURIComponent(entryId)}`;
}

/**
 * The caller's access to `roomId`. Logged out → login redirect back to the
 * room; not a participant (or no such room, or a malformed id) → 404, so a
 * room's existence doesn't leak. Pass `user` when the caller already resolved it.
 */
export async function requireParticipant(roomId: unknown, user?: CurrentUser): Promise<RoomAccess> {
  const id = idSchema.safeParse(roomId);
  const actor = user ?? (await requireUser(id.success ? roomPath(id.data) : "/"));
  const participant = await findParticipant(db, roomId, actor.id);
  if (!participant) notFound();

  const { room } = participant;
  return {
    user: actor,
    participantId: participant.id,
    // Head status comes from Room.headUserId only, never Participant.role.
    isHead: room.headUserId !== null && room.headUserId === actor.id,
    room: { id: room.id, status: room.status, headUserId: room.headUserId, isSolo: room.isSolo },
  };
}

/**
 * `requireParticipant` plus "the caller is the head". A room whose head
 * deleted their account (headUserId null) has no head, so nobody inherits
 * head powers. A judge reaching a head-only action gets the same 404.
 */
export async function requireHead(roomId: unknown, user?: CurrentUser): Promise<RoomAccess> {
  const access = await requireParticipant(roomId, user);
  if (!access.isHead) notFound();
  return access;
}

/**
 * Resolve an entry id from the form to its room (taken from the database,
 * never from the form), then `requireHead` on that room. Logged out → login
 * first, so a logged-out caller learns nothing about the entry; a malformed
 * or unknown id → 404.
 */
export async function requireEntryHead(entryId: unknown): Promise<RoomAccess & { entryId: string }> {
  const user = await requireUser("/");
  const id = idSchema.safeParse(entryId);
  if (!id.success) notFound();
  const entry = await db.entry.findUnique({ where: { id: id.data }, select: { id: true, roomId: true } });
  if (!entry) notFound();
  const access = await requireHead(entry.roomId, user);
  return { ...access, entryId: entry.id };
}
