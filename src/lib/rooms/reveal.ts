import type { RoomTx } from "@/lib/rooms/lock";
import { ENTRY_STATUS, ROOM_STATUS } from "@/lib/rooms/status";

/**
 * Reveal every given entry whose room is JUDGING and for which every current
 * participant has a submitted sheet (rooms.md "Sheet integrity"). A
 * participant with no Scoresheet row counts as unsubmitted. In a solo room
 * (`Room.isSolo`, fixed at start) the entry goes straight to FINALIZED (D3);
 * otherwise JUDGING → REVEALED. Each transition bumps the room's version.
 *
 * Runs inside the caller's transaction, never as a separate request:
 * `submitSheet` and the account-deletion cleanup (step 6). The transition is a
 * conditional write (`status: JUDGING`, room JUDGING), so two last submits
 * that both see "everyone submitted" reveal the entry exactly once; SQLite
 * also serializes the two transactions (on a database with weaker isolation,
 * lock the Room row first; see rooms.md). Returns the ids it moved.
 */
export async function maybeReveal(tx: RoomTx, entryIds: readonly string[]): Promise<string[]> {
  const moved: string[] = [];
  for (const entryId of entryIds) {
    // A cheap skip only; the guard is the conditional write below.
    const entry = await tx.entry.findUnique({
      where: { id: entryId },
      select: { roomId: true, status: true, room: { select: { isSolo: true } } },
    });
    if (!entry || entry.status !== ENTRY_STATUS.JUDGING) continue;

    const participants = await tx.participant.count({ where: { roomId: entry.roomId } });
    const unsubmitted = await tx.participant.count({
      where: { roomId: entry.roomId, sheets: { none: { entryId, submittedAt: { not: null } } } },
    });
    if (participants === 0 || unsubmitted > 0) continue;

    const now = new Date();
    const { count } = await tx.entry.updateMany({
      where: { id: entryId, status: ENTRY_STATUS.JUDGING, room: { status: ROOM_STATUS.JUDGING } },
      data: entry.room.isSolo
        ? { status: ENTRY_STATUS.FINALIZED, revealedAt: now, finalizedAt: now }
        : { status: ENTRY_STATUS.REVEALED, revealedAt: now },
    });
    if (count === 0) continue;
    await tx.room.updateMany({ where: { id: entry.roomId }, data: { version: { increment: 1 } } });
    moved.push(entryId);
  }
  return moved;
}
