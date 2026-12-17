import { ENTRY_STATUS, ROOM_STATUS } from "@/lib/rooms/status";

/**
 * Whether `viewer` may see a sheet written by `author` for an entry, and
 * every value derived from that sheet: total, section scores, comments,
 * descriptors, revisions and the spread. The one per-sheet visibility rule
 * (rooms.md "Visibility"); `getRoomView` applies it, the UI never filters.
 *
 * - Your own sheet, draft or submitted: always.
 * - TERMINATED room: only your own, even for entries already revealed.
 * - Otherwise another judge's sheet only once the entry is REVEALED or
 *   FINALIZED (every participant has submitted by then).
 * - No head exemption: the head is a judge like any other.
 *
 * Entry-level results that aren't one sheet (consensus, place) are gated by
 * `canViewEntryResults` instead.
 */
export function canViewSheet(input: {
  roomStatus: string;
  entryStatus: string;
  viewerUserId: string;
  authorUserId: string;
}): boolean {
  if (input.viewerUserId === input.authorUserId) return true;
  if (input.roomStatus === ROOM_STATUS.TERMINATED) return false;
  return input.entryStatus === ENTRY_STATUS.REVEALED || input.entryStatus === ENTRY_STATUS.FINALIZED;
}

/**
 * Whether a participant may see an entry's room-level results (the
 * consensus score and summary, the place set on close, and anything derived
 * from them such as the consensus-outside-range warning). False in a
 * TERMINATED room: there each participant sees only their own sheets. Callers
 * also need the entry's own status gate (e.g. FINALIZED for a consensus).
 */
export function canViewEntryResults(roomStatus: string): boolean {
  return roomStatus !== ROOM_STATUS.TERMINATED;
}

/**
 * Whether participants may see, and write, the critiques of an entry's sheets
 * (#43): once the entry is FINALIZED, while the room is JUDGING or CLOSED.
 * Never in a TERMINATED room (its critiques are deleted on terminate,
 * clearCritiques); LOBBY has no FINALIZED entry. Every sheet of a FINALIZED
 * entry is already visible to every participant (canViewSheet), so there is
 * no per-sheet exception, and no head exemption either. The same statuses are
 * saveCritique's guard write.
 */
export function canViewCritiques(roomStatus: string, entryStatus: string): boolean {
  const roomOpen = roomStatus === ROOM_STATUS.JUDGING || roomStatus === ROOM_STATUS.CLOSED;
  return roomOpen && entryStatus === ENTRY_STATUS.FINALIZED;
}

/**
 * An entry's results as a participant may see them: the consensus once the
 * entry is FINALIZED, the place once closeRoom has set it on a FINALIZED
 * entry, and neither in a TERMINATED room (canViewEntryResults). The one place
 * these gates are applied; `getRoomView` and `/history` both go through it.
 */
export function visibleEntryResults(
  roomStatus: string,
  entry: { status: string; consensusScore: number | null; consensusSummary: string | null; place: number | null },
): { consensus: { score: number; summary: string | null } | null; place: number | null } {
  if (!canViewEntryResults(roomStatus) || entry.status !== ENTRY_STATUS.FINALIZED) {
    return { consensus: null, place: null };
  }
  return {
    consensus: entry.consensusScore === null ? null : { score: entry.consensusScore, summary: entry.consensusSummary },
    place: entry.place,
  };
}
