import type { Prisma } from "@/generated/prisma/client";
import type { RoomTx } from "@/lib/rooms/lock";

/**
 * Clear the consensus score and summary of the entries matching `where`. Run it
 * inside the transaction that made their room TERMINATED (terminateRoom,
 * account-deletion step 3): nobody may see a TERMINATED room's consensus
 * (canViewEntryResults), so it is not kept. Status, `finalizedAt` and `place`
 * stay (a TERMINATED room never has a place: only closeRoom sets it).
 */
export async function clearConsensus(tx: Pick<RoomTx, "entry">, where: Prisma.EntryWhereInput): Promise<void> {
  await tx.entry.updateMany({
    where: { ...where, OR: [{ consensusScore: { not: null } }, { consensusSummary: { not: null } }] },
    data: { consensusScore: null, consensusSummary: null },
  });
}
