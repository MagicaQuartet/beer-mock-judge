import type { Prisma } from "@/generated/prisma/client";
import type { RoomStatus } from "@/lib/rooms/status";

/** The room models a transition touches; the singleton and a `$transaction` client both fit. */
export type RoomTx = Pick<
  Prisma.TransactionClient,
  "room" | "participant" | "entry" | "style" | "scoresheet" | "scoresheetRevision" | "sheetCritique"
>;

/**
 * The room-status guard as a WRITE (rooms/authorization.md): bump
 * `Room.version` only if the room is in one of `statuses` (and matches
 * `where`). Run it as the first write of a transaction and abort on `false`;
 * SQLite then holds the write lock for the rest of the transaction, so later
 * reads in it can't race another writer. A separate status read before the
 * write would not be a guard.
 *
 * `where` narrows the guard further (e.g. "and this entry is JUDGING").
 * `bumpVersion: false` is for writes that must not show up in polling
 * (rooms/sheets.md, "Which writes bump Room.version"): `saveDraft`, because
 * drafting in the blind phase must not show; `saveCritique`, because any
 * participant can repeat it without limit while the room is JUDGING or CLOSED,
 * and such a write must not bump the version (or must refuse no-change and be
 * capped). The guard is still a conditional write, it just changes nothing.
 * That keeps polling blind only because Room has no `@updatedAt` column;
 * adding one would make every guard write visible.
 */
export async function lockRoom(
  tx: Pick<RoomTx, "room">,
  roomId: string,
  statuses: readonly RoomStatus[],
  { where = {}, bumpVersion = true }: { where?: Prisma.RoomWhereInput; bumpVersion?: boolean } = {},
): Promise<boolean> {
  const { count } = await tx.room.updateMany({
    where: { ...where, id: roomId, status: { in: [...statuses] } },
    data: { version: { increment: bumpVersion ? 1 : 0 } },
  });
  return count === 1;
}
