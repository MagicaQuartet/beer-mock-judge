import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { findParticipant } from "@/lib/rooms/participant";

// Polled by RoomPoller. Participant-only, never cached, and carries no sheet
// data: just { version, status } (rooms/visibility.md). GET only, so it
// needs no Origin check (auth/sessions-and-login.md "CSRF").

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(_request: Request, { params }: { params: Promise<{ roomId: string }> }) {
  const { roomId } = await params;
  const user = await getCurrentUser();
  // Logged out, not a participant and no such room all look the same.
  const participant = user ? await findParticipant(db, roomId, user.id) : null;
  if (!participant) {
    return NextResponse.json({ error: "not found" }, { status: 404, headers: NO_STORE });
  }
  const { version, status } = participant.room;
  return NextResponse.json({ version, status }, { headers: NO_STORE });
}
