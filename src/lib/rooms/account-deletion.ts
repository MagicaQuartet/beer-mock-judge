import type { PrismaClient } from "@/generated/prisma/client";
import { type RoomTx } from "@/lib/rooms/lock";
import { clearConsensus } from "@/lib/rooms/consensus";
import { clearCritiques } from "@/lib/rooms/critiques";
import { maybeReveal } from "@/lib/rooms/reveal";
import { ENTRY_STATUS, ROOM_STATUS } from "@/lib/rooms/status";
import { isDiskFull, isTransactionApiError } from "@/lib/prisma-errors";

// Account deletion with room cleanup, as ONE transaction
// (rooms/account-deletion.md). /privacy, the sign-up notice and the account
// page describe exactly this through
// src/app/_components/account-deletion-notice.tsx; change the copy with the
// code.

type CleanupTx = RoomTx & Pick<PrismaClient, "user">;

const UNFINISHED = [ROOM_STATUS.LOBBY, ROOM_STATUS.JUDGING];
/** "Some participant other than the deleting user." */
const others = (userId: string) => ({ userId: { not: userId } });

/**
 * The deletion's own transaction options (#93). The same 10 s `maxWait` as
 * `WRITE_TX_OPTIONS` (it queues on the one connection like every write), and a
 * 30 s `timeout`: overwriting what it frees makes the deletion's cost grow
 * with the member's bytes, not only their rows. At the byte bound of one
 * member's imported archive (MAX_ARCHIVED_*, `SESSION_MAX_BYTES`: a 750 MB
 * file) it took 3.2–5.8 s against 0.8–1.0 s without overwriting (Apple M1 Max;
 * decisions.md 2026-12-22, "Cost"), so 10 s left less than 2× margin. Past the
 * timeout the deletion runs again without overwriting (`deleteUserAccount`),
 * so the timeout bounds how long the overwriting attempt holds the connection.
 */
export const DELETION_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

/** How the member's rows left the database file: overwritten by the deletion, or left in free space for the VACUUM after it. */
export type AccountDeletion = "overwritten" | "left-for-vacuum";

/**
 * Delete `userId` and clean up their rooms atomically. Idempotent (a gone user is a no-op).
 *
 * Everything this transaction deletes is overwritten with zeros in the
 * database file (#93): Prisma's SQLite is built without SECURE_DELETE, so a
 * plain delete leaves the rows' bytes in free space. The deleting action then
 * has the file VACUUMed (`requestVacuum`) for what earlier updates left there.
 *
 * Overwriting journals every page it frees, so it needs free disk space and
 * time in step with the member's data. When that deletion runs and fails on a
 * full disk (SQLITE_FULL) or runs out of time (P2028), it is rolled back and
 * run once more without overwriting ("left-for-vacuum"), so a member can
 * always leave; the VACUUM after it removes the bytes. Any other failure
 * throws, with nothing deleted. Either way `secure_delete` is off again
 * afterwards, failures included, on the app's one pinned connection.
 */
export async function deleteUserAccount(
  db: Pick<PrismaClient, "$transaction" | "$queryRaw">,
  userId: string,
): Promise<AccountDeletion> {
  let started = false;
  try {
    await db.$transaction(async (tx) => {
      started = true;
      // First, so every step below is wiped. Per connection, and the interactive
      // transaction holds one; ON, not FAST, which leaves freed and overflow pages
      // (long comments) as they were. It returns a row, hence $queryRaw.
      await tx.$queryRaw`PRAGMA secure_delete=ON`;
      try {
        await deleteUserRows(tx, userId);
      } catch (error) {
        // Not transactional: a rollback leaves it on. A timed-out transaction refuses
        // this too ("Transaction already closed"), hence the reset on the client below.
        await tx.$queryRaw`PRAGMA secure_delete=OFF`.catch(() => undefined);
        throw error;
      }
      // Off again, so other writes on this connection behave the same whether or
      // not a deletion ran on it; the pages above are already zeroed.
      await tx.$queryRaw`PRAGMA secure_delete=OFF`;
    }, DELETION_TX_OPTIONS);
    return "overwritten";
  } catch (error) {
    // The transaction is over (rolled back), so the client's next query gets its
    // connection back: the same one under the app's connection_limit=1 pin.
    if (started) await db.$queryRaw`PRAGMA secure_delete=OFF`.catch(() => undefined);
    // A transaction that never started (maxWait) or failed otherwise is not retried.
    if (!started || !(isDiskFull(error) || isTransactionApiError(error))) throw error;
  }
  await db.$transaction((tx) => deleteUserRows(tx, userId), DELETION_TX_OPTIONS);
  return "left-for-vacuum";
}

/** Steps 1–7, inside the deleting transaction. */
async function deleteUserRows(tx: CleanupTx, userId: string): Promise<void> {
  await cleanupRoomsForDeletedUser(tx, userId);
  // 7. Delete the user. Sessions cascade; Room.headUserId is SetNull.
  await tx.user.deleteMany({ where: { id: userId } });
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
