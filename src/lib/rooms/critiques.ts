import type { Prisma } from "@/generated/prisma/client";
import type { RoomTx } from "@/lib/rooms/lock";

/**
 * Delete every critique (#43) of the sheets of the entries matching `where`.
 * Run it inside the transaction that made their room TERMINATED (terminateRoom,
 * account-deletion step 3), next to clearConsensus: nobody may see a
 * TERMINATED room's critiques (canViewCritiques), so they are not kept. A
 * relational where clause, so the statement doesn't grow with the rows.
 */
export async function clearCritiques(tx: Pick<RoomTx, "sheetCritique">, where: Prisma.EntryWhereInput): Promise<void> {
  await tx.sheetCritique.deleteMany({ where: { sheet: { entry: where } } });
}
