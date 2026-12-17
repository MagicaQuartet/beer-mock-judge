import type { PrismaClient } from "@/generated/prisma/client";
import { idSchema } from "@/lib/rooms/validation";

/**
 * The one "is this user in this room" lookup: the user's own Participant row
 * for `roomId`, with the room fields guards need, or null (also for a
 * malformed id). Every participant check goes through this: requireParticipant
 * (actions), getRoomView (pages), and directly getInvitePreview, joinRoom (its
 * early and in-transaction membership checks) and the version route.
 * Authorize the head on `room.headUserId` only, never on `Participant.role`.
 */
export async function findParticipant(
  db: Pick<PrismaClient, "participant">,
  roomId: unknown,
  userId: string,
) {
  const id = idSchema.safeParse(roomId);
  if (!id.success) return null;
  return db.participant.findUnique({
    where: { roomId_userId: { roomId: id.data, userId } },
    select: {
      id: true,
      room: { select: { id: true, status: true, headUserId: true, isSolo: true, version: true } },
    },
  });
}
