import type { PrismaClient } from "@/generated/prisma/client";
import { ROOM_STATUS } from "@/lib/rooms/status";

// When a live room on this server and an imported session of it (same key:
// this server's instance id and the room's id) both exist for one user, which
// copy holds the history? One rule, used by the import's restore skip
// (src/lib/rooms/import.ts) and by the export's live-wins dedupe
// (src/lib/rooms/export.ts), PR #37 round 3:
//
// - The live room counts only if the export would take it: CLOSED or
//   TERMINATED, the user a participant WITH a sheet of theirs, and finished by
//   the `asOf` snapshot when one is set (liveRoomWhere).
// - It is equivalent to the session only when their statuses are equal; then
//   the live room wins (it is the current data) and the import skips.
// - When the statuses differ, the CLOSED copy wins: it holds the results
//   (consensus, places, every revealed sheet) a TERMINATED copy lacks.

const FINISHED = [ROOM_STATUS.CLOSED, ROOM_STATUS.TERMINATED];

/** The live rooms the export takes for `userId` (and the only ones that can stand for a session). */
export function liveRoomWhere(userId: string, asOf: Date | null) {
  return {
    participants: { some: { userId } },
    status: { in: FINISHED },
    entries: { some: { sheets: { some: { participant: { userId } } } } },
    ...(asOf ? { AND: [{ OR: [{ closedAt: { lte: asOf } }, { terminatedAt: { lte: asOf } }] }] } : {}),
  };
}

/** Of `roomIds`, the rooms that qualify as live copies for `userId`, with their status. */
export async function liveCopies(
  db: Pick<PrismaClient, "room">,
  userId: string,
  roomIds: readonly string[],
  asOf: Date | null,
): Promise<Map<string, string>> {
  if (roomIds.length === 0) return new Map();
  const rooms = await db.room.findMany({
    where: { id: { in: [...roomIds] }, ...liveRoomWhere(userId, asOf) },
    select: { id: true, status: true },
  });
  return new Map(rooms.map((r) => [r.id, r.status]));
}

/** A qualifying live room holds the same history as the session: the import skips it. */
export function isEquivalent(liveStatus: string, sessionStatus: string): boolean {
  return liveStatus === sessionStatus;
}

/** Both copies exist: true when the live room is exported, false when the archive is. */
export function liveCopyWins(liveStatus: string, archiveStatus: string): boolean {
  return isEquivalent(liveStatus, archiveStatus) || liveStatus === ROOM_STATUS.CLOSED;
}
