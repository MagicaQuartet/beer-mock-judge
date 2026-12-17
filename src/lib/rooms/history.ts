import type { PrismaClient } from "@/generated/prisma/client";
import { canViewArchivedCritiques } from "@/lib/rooms/archive";
import { canViewCritiques, visibleEntryResults } from "@/lib/rooms/visibility";

// The loader for /history (rooms.md "Authorization": the /history exception).
// It lists only the viewer's own sheets: the one own-only guard is the
// `participant: { userId }` filter in the query, so no other judge's sheet is
// ever read. Own sheets are always visible to their author (canViewSheet);
// the entry-level results go through visibleEntryResults, the same gate as
// getRoomView, so a TERMINATED room's rows show no consensus or place.
//
// Imported sessions (#36) are merged in: the viewer's own (`isMine`) archived
// sheets, guarded the same way in the query (`entry: { session: { userId } }`).
// Each source reads HISTORY_LIMIT + 1 rows; the two lists are merged newest
// first and cut to HISTORY_LIMIT.
//
// Each row counts the critiques on the viewer's own sheet (#47), through that
// sheet's relation only (no other sheet is read), gated like the entry page
// (canViewCritiques); a count, never their text.

/** At most this many rows, newest first; one more is read to tell whether any were cut off. */
export const HISTORY_LIMIT = 200;

/**
 * "live": a room on this server (/rooms/[roomId]); "archive": an imported
 * session (/history/archive/[archiveId]), with the username it was first
 * exported by (shown when it isn't the viewer's).
 */
export type HistoryRow = HistoryRowFields &
  ({ source: "live"; roomId: string } | { source: "archive"; archiveId: string; exporterUsername: string });

type HistoryRowFields = {
  roomTitle: string;
  roomStatus: string;
  isSolo: boolean;
  /** The entry's id in its own table (Entry or ArchivedEntry). */
  entryId: string;
  entryPosition: number;
  entryLabel: string;
  entryStatus: string;
  style: { id: string; name: string };
  /** Null for a draft (never submitted). */
  submittedAt: Date | null;
  /** The total at the blind submission (revision 1); null for a draft. */
  blindTotal: number | null;
  /** The sheet's current total (a draft's is the sum of the scores entered so far). */
  total: number;
  consensus: { score: number; summary: string | null } | null;
  place: number | null;
  /**
   * Critiques on this sheet that its entry page shows (#47): 0 unless
   * canViewCritiques holds and the sheet is submitted; live rows count only
   * authors who are participants of the room, as the entry page does.
   */
  critiqueCount: number;
};

export type History = {
  rows: HistoryRow[];
  /** True when the viewer has more than HISTORY_LIMIT sheets and the oldest were left out. */
  truncated: boolean;
};

export async function getMyHistory(
  db: Pick<PrismaClient, "scoresheet" | "archivedSheet">,
  userId: string,
): Promise<History> {
  const live = await liveRows(db, userId);
  const archived = await archivedRows(db, userId);
  // Newest first across both sources. The sort is stable, so ties keep live
  // rows first, each source in its own query order.
  const merged = [...live, ...archived].sort((a, b) => b.at.getTime() - a.at.getTime());
  return {
    rows: merged.slice(0, HISTORY_LIMIT).map(({ row }) => row),
    truncated: merged.length > HISTORY_LIMIT,
  };
}

type Dated = { at: Date; row: HistoryRow };

async function liveRows(db: Pick<PrismaClient, "scoresheet">, userId: string): Promise<Dated[]> {
  const sheets = await db.scoresheet.findMany({
    where: { participant: { userId } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: HISTORY_LIMIT + 1,
    select: {
      createdAt: true,
      total: true,
      submittedAt: true,
      revisions: { where: { revision: 1 }, select: { total: true } },
      // This sheet's critiques only (its own relation): just each author's room, to count.
      critiques: { select: { author: { select: { roomId: true } } } },
      entry: {
        select: {
          id: true,
          position: true,
          label: true,
          status: true,
          consensusScore: true,
          consensusSummary: true,
          place: true,
          style: { select: { id: true, name: true } },
          room: { select: { id: true, title: true, status: true, isSolo: true } },
        },
      },
    },
  });
  // Fields are mapped one by one (never `...entry`), so a column added later
  // can't reach the page without passing the visibility rules.
  return sheets.map(({ entry, ...sheet }): Dated => {
    const { consensus, place } = visibleEntryResults(entry.room.status, entry);
    const row: HistoryRow = {
      source: "live",
      roomId: entry.room.id,
      roomTitle: entry.room.title,
      roomStatus: entry.room.status,
      isSolo: entry.room.isSolo,
      entryId: entry.id,
      entryPosition: entry.position,
      entryLabel: entry.label,
      entryStatus: entry.status,
      style: entry.style,
      submittedAt: sheet.submittedAt,
      // A draft has no revisions, so no blind total.
      blindTotal: sheet.revisions[0]?.total ?? null,
      total: sheet.total,
      consensus,
      place,
      // As the entry page shows them (getRoomView's loadCritiques): its gate, submitted sheets, authors of this room.
      critiqueCount:
        canViewCritiques(entry.room.status, entry.status) && sheet.submittedAt !== null
          ? sheet.critiques.filter((c) => c.author.roomId === entry.room.id).length
          : 0,
    };
    return { at: sheet.createdAt, row };
  });
}

/**
 * The viewer's own sheets in their imported sessions. The own-only guards are
 * the query's `isMine` and `session: { userId }`. Ordered by sortAt (the
 * sheet's submission, or a draft's last edit), since the file carries no
 * creation time.
 */
async function archivedRows(db: Pick<PrismaClient, "archivedSheet">, userId: string): Promise<Dated[]> {
  const sheets = await db.archivedSheet.findMany({
    where: { isMine: true, entry: { session: { userId } } },
    orderBy: [{ sortAt: "desc" }, { id: "desc" }],
    take: HISTORY_LIMIT + 1,
    select: {
      sortAt: true,
      total: true,
      submittedAt: true,
      revisions: { where: { revision: 1 }, select: { total: true } },
      _count: { select: { critiques: true } },
      entry: {
        select: {
          id: true,
          position: true,
          label: true,
          status: true,
          consensusScore: true,
          consensusSummary: true,
          place: true,
          styleId: true,
          styleName: true,
          session: { select: { id: true, title: true, status: true, isSolo: true, exporterUsername: true, critiquesAsOf: true } },
        },
      },
    },
  });
  return sheets.map(({ entry, ...sheet }): Dated => {
    const { session } = entry;
    const { consensus, place } = visibleEntryResults(session.status, entry);
    const row: HistoryRow = {
      source: "archive",
      archiveId: session.id,
      exporterUsername: session.exporterUsername,
      roomTitle: session.title,
      roomStatus: session.status,
      isSolo: session.isSolo,
      entryId: entry.id,
      entryPosition: entry.position,
      entryLabel: entry.label,
      entryStatus: entry.status,
      style: { id: entry.styleId, name: entry.styleName },
      submittedAt: sheet.submittedAt,
      blindTotal: sheet.revisions[0]?.total ?? null,
      total: sheet.total,
      consensus,
      place,
      // As the archive page shows them.
      critiqueCount: canViewArchivedCritiques(session, entry.status) && sheet.submittedAt !== null ? sheet._count.critiques : 0,
    };
    return { at: sheet.sortAt, row };
  });
}
