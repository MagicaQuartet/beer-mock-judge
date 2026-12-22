import type { PrismaClient } from "@/generated/prisma/client";
import { type RoomTx } from "@/lib/rooms/lock";
import { clearConsensus } from "@/lib/rooms/consensus";
import { clearCritiques } from "@/lib/rooms/critiques";
import { maybeReveal } from "@/lib/rooms/reveal";
import { ENTRY_STATUS, ROOM_STATUS } from "@/lib/rooms/status";
import { WRITE_TX_OPTIONS } from "@/lib/tx-options";

// Account deletion with room cleanup, as ONE transaction (rooms.md "Account
// deletion"). /privacy, the sign-up notice and the account page describe
// exactly this through src/app/_components/account-deletion-notice.tsx;
// change the copy with the code.

type CleanupTx = RoomTx & Pick<PrismaClient, "user">;

const UNFINISHED = [ROOM_STATUS.LOBBY, ROOM_STATUS.JUDGING];
/** "Some participant other than the deleting user." */
const others = (userId: string) => ({ userId: { not: userId } });

/**
 * Delete `userId` and clean up their rooms atomically. Idempotent (a gone user is a no-op).
 *
 * Everything this transaction deletes is overwritten with zeros in the
 * database file (#93): Prisma's SQLite is built without SECURE_DELETE, so a
 * plain delete leaves the rows' bytes in free space. The deleting action then
 * VACUUMs (`vacuumDatabase`) for what earlier updates left there.
 */
export async function deleteUserAccount(
  db: Pick<PrismaClient, "$transaction">,
  userId: string,
): Promise<void> {
  await db.$transaction(async (tx) => {
    // First, so every step below is wiped. Per connection, and the interactive
    // transaction holds one; ON, not FAST, which leaves freed and overflow pages
    // (long comments) as they were. It returns a row, hence $queryRaw.
    await tx.$queryRaw`PRAGMA secure_delete=ON`;
    try {
      await cleanupRoomsForDeletedUser(tx, userId);
      // 7. Delete the user. Sessions cascade; Room.headUserId is SetNull.
      await tx.user.deleteMany({ where: { id: userId } });
    } catch (error) {
      await tx.$queryRaw`PRAGMA secure_delete=OFF`.catch(() => undefined);
      throw error;
    }
    // Off again, so other writes on this connection behave the same whether or
    // not a deletion ran on it; the pages above are already zeroed.
    await tx.$queryRaw`PRAGMA secure_delete=OFF`;
    // Explicit options (#27, PR #37): the User cascade includes the imported
    // archive, bounded per user (MAX_ARCHIVED_*) so it deletes well inside the
    // timeout at the bound (measured: decisions.md "Per-user archive row
    // bound"); 10 s leaves room for the queue on the one connection.
  }, WRITE_TX_OPTIONS);
}

/** Steps 1–6 of the account-deletion rule; must run inside the deleting transaction. */
export async function cleanupRoomsForDeletedUser(tx: CleanupTx, userId: string): Promise<void> {
  // 1. Unfinished rooms where the user is a non-head judge (their reveal may now
  //    be due and their participant set changes). Bounded by the user's own
  //    participations.
  const joined = await tx.participant.findMany({
    where: {
      userId,
      room: {
        status: { in: UNFINISHED },
        OR: [{ headUserId: null }, { headUserId: { not: userId } }],
      },
    },
    select: { roomId: true, room: { select: { status: true } } },
  });

  // 2. Headed rooms nobody else is in (solo, or never joined): deleted with their
  //    contents. The "alone" guard is part of the write, not an earlier read,
  //    and the statement doesn't grow with the number of rooms.
  await tx.room.deleteMany({
    where: { headUserId: userId, participants: { none: others(userId) } },
  });

  // 3. Headed unfinished rooms others joined: TERMINATED, as terminateRoom does.
  //    CLOSED rooms keep their results (consensus and place); TERMINATED ones
  //    keep none (cleared below). Runs before step 7, while headUserId is still
  //    set (it is SetNull when the user row goes).
  await tx.room.updateMany({
    where: { headUserId: userId, status: { in: UNFINISHED }, participants: { some: others(userId) } },
    data: {
      status: ROOM_STATUS.TERMINATED,
      inviteCode: null,
      terminatedAt: new Date(),
      version: { increment: 1 },
    },
  });
  //    Nobody may see a TERMINATED room's consensus, so it is cleared, as
  //    terminateRoom does: every TERMINATED room the user heads (the ones just
  //    terminated, and earlier ones). CLOSED rooms keep their results.
  await clearConsensus(tx, { room: { headUserId: userId, status: ROOM_STATUS.TERMINATED } });
  //    Their critiques (#43) are deleted for the same reason, with the same scope
  //    (canViewCritiques is false in a TERMINATED room).
  await clearCritiques(tx, { room: { headUserId: userId, status: ROOM_STATUS.TERMINATED } });

  // 4. The user's participations; their sheets and revisions cascade, and so do
  //    their critiques and every critique of their sheets (#43). This must
  //    run before step 6, so maybeReveal no longer counts the user as a judge
  //    who hasn't submitted (account-deletion.test.ts pins the order).
  await tx.participant.deleteMany({ where: { userId } });

  // 5. Rooms whose head is already gone and that now have no participant left:
  //    nobody can see their text any more, so it is deleted (entries cascade).
  await tx.room.deleteMany({ where: { headUserId: null, participants: { none: {} } } });

  // 6. The remaining judges may now all have submitted; the participant set changed.
  //    Read after step 5, so deleted rooms are never passed on.
  const joinedRoomIds = joined.map((p) => p.roomId);
  const judgingRoomIds = joined.filter((p) => p.room.status === ROOM_STATUS.JUDGING).map((p) => p.roomId);
  const entryIds = judgingRoomIds.length
    ? (
        await tx.entry.findMany({
          where: { roomId: { in: judgingRoomIds }, status: ENTRY_STATUS.JUDGING },
          select: { id: true },
        })
      ).map((e) => e.id)
    : [];
  await maybeReveal(tx, entryIds);
  if (joinedRoomIds.length) {
    await tx.room.updateMany({
      where: { id: { in: joinedRoomIds } },
      data: { version: { increment: 1 } },
    });
  }
}
