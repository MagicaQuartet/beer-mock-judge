import type { PrismaClient } from "@/generated/prisma/client";
import { CRITIQUE_NOTES_SELECT, notesOf, type CritiqueNotes } from "@/lib/judging/critique";
import { spread } from "@/lib/judging/scoring";
import { contentOf, SHEET_CONTENT_SELECT, type FinalSheetContent, type SheetContent } from "@/lib/judging/sheet";
import { findParticipant } from "@/lib/rooms/participant";
import { DELETED_USER_LABEL, ROOM_STATUS } from "@/lib/rooms/status";
import { MAX_PARTICIPANTS } from "@/lib/rooms/validation";
import { canViewCritiques, canViewSheet, visibleEntryResults } from "@/lib/rooms/visibility";

// The single loader for room pages (rooms.md "Visibility"). Pages render what
// this returns and never filter themselves. Sheets, and every value derived
// from them (totals, revisions, spread), pass through canViewSheet
// (./visibility.ts) here, before anything leaves this function. Critiques
// (#43) pass through canViewCritiques here too, and only ride visible sheets.

export type RoomViewDb = Pick<PrismaClient, "room" | "participant" | "sheetCritique">;

export type RoomView = {
  id: string;
  title: string;
  status: string;
  isSolo: boolean;
  version: number;
  /** The head's username, or "탈퇴한 사용자" once their account is gone. */
  headName: string;
  viewerIsHead: boolean;
  /** Only for the head, and only while the room is in LOBBY. */
  inviteCode: string | null;
  participants: { id: string; username: string; isHead: boolean; isViewer: boolean }[];
  entries: EntryView[];
};

/** Revisions always have every score (they are written by submit and revise). */
export type RevisionView = { revision: number; createdAt: Date; content: FinalSheetContent };

/** A sheet the viewer may see. No user ids: the author is a display name plus `isMine`. */
export type SheetView = {
  author: string;
  isMine: boolean;
  submittedAt: Date | null;
  updatedAt: Date;
  /** A draft's scores may be null (left blank); a submitted sheet's never are. */
  content: SheetContent;
  /** Oldest first; revision 1 is the blind submission. Empty for a draft. */
  revisions: RevisionView[];
  /**
   * The sheet's critiques (#43). Present only when the loader was asked for
   * this entry's critiques (`critiquesFor`, or `allCritiques` for the history
   * export) and every participant may see them (canViewCritiques); absent
   * everywhere else, the room page included. An imported archive's sheet
   * carries them too (getArchivedSessionView, #47).
   */
  critiques?: SheetCritiques;
};

/** A critique of a sheet as every participant sees it. No user or participant ids. */
export type CritiqueView = {
  author: string;
  isMine: boolean;
  updatedAt: Date;
  notes: CritiqueNotes;
};

export type SheetCritiques = {
  /**
   * What the critique form posts; saveCritique re-resolves it to its entry and
   * room. Null in an imported archive (#47), which is read-only: no form.
   */
  sheetId: string | null;
  /** The viewer's own critique first, then the other authors in join order. */
  items: CritiqueView[];
};

export type RoomViewOptions = {
  /** Also load this entry's critiques (the entry page only; the polled room page doesn't). */
  critiquesFor?: string;
  /** Also load every entry's critiques, in one query (the history export only, #47). */
  allCritiques?: boolean;
};

export type EntryView = {
  id: string;
  position: number;
  label: string;
  notes: string | null;
  status: string;
  style: { id: string; name: string };
  /** The viewer's own sheet, draft or submitted, or null if they haven't started one. */
  mySheet: SheetView | null;
  /** Every sheet the viewer may see, theirs first, then in join order. */
  sheets: SheetView[];
  /**
   * Highest minus lowest total over the visible submitted sheets, now and at
   * the blind submission (revision 1); null with fewer than two.
   */
  spread: { current: number; blind: number } | null;
  /**
   * The head's consensus, once the entry is FINALIZED, outside TERMINATED
   * rooms only (visibleEntryResults in ./visibility.ts). Null in solo rooms (D3: no consensus).
   */
  consensus: { score: number; summary: string | null } | null;
  /** 1..n once the room is CLOSED (closeRoom sets it); null before that and in TERMINATED rooms. */
  place: number | null;
};

/**
 * The room as `userId` may see it, or null when they are not a participant
 * (→ 404). This is how pages authorize: participation via findParticipant.
 * With `critiquesFor` (or `allCritiques`, every entry), that entry's visible
 * sheets also carry their critiques when canViewCritiques allows it.
 */
export async function getRoomView(
  db: RoomViewDb,
  roomId: string,
  userId: string,
  options: RoomViewOptions = {},
): Promise<RoomView | null> {
  const participant = await findParticipant(db, roomId, userId);
  if (!participant) return null;
  const room = await db.room.findUnique({
    where: { id: participant.room.id },
    select: {
      id: true,
      title: true,
      status: true,
      isSolo: true,
      version: true,
      headUserId: true,
      inviteCode: true,
      head: { select: { username: true } },
      participants: {
        orderBy: [{ joinedAt: "asc" }, { id: "asc" }],
        select: { id: true, userId: true, user: { select: { username: true } } },
      },
      entries: {
        orderBy: { position: "asc" },
        select: {
          id: true,
          position: true,
          label: true,
          notes: true,
          status: true,
          consensusScore: true,
          consensusSummary: true,
          place: true,
          style: { select: { id: true, name: true } },
          sheets: {
            select: {
              id: true,
              ...SHEET_CONTENT_SELECT,
              submittedAt: true,
              updatedAt: true,
              participant: { select: { userId: true, user: { select: { username: true } } } },
              revisions: { orderBy: { revision: "asc" }, select: { ...SHEET_CONTENT_SELECT, revision: true, createdAt: true } },
            },
          },
        },
      },
    },
  });
  if (!room) return null;

  const joinOrder = new Map(room.participants.map((p, i) => [p.userId, i]));
  const asked = options.allCritiques ? room.entries : room.entries.filter((e) => e.id === options.critiquesFor);
  const critiques = await loadCritiques(db, room, asked, userId, sheetOrder);

  const viewerIsHead = room.headUserId !== null && room.headUserId === userId;
  return {
    id: room.id,
    title: room.title,
    status: room.status,
    isSolo: room.isSolo,
    version: room.version,
    headName: room.head?.username ?? DELETED_USER_LABEL,
    viewerIsHead,
    inviteCode: viewerIsHead && room.status === ROOM_STATUS.LOBBY ? room.inviteCode : null,
    // User ids stay on the server; the page gets display names and flags only.
    participants: room.participants.map((p) => ({
      id: p.id,
      username: p.user.username,
      isHead: room.headUserId !== null && p.userId === room.headUserId,
      isViewer: p.userId === userId,
    })),
    // Entry fields are listed one by one, never spread: a column added later
    // (consensus, place) must not reach the page without passing the
    // visibility rules (visibleEntryResults in ./visibility.ts for entry-level results).
    entries: room.entries.map(({ sheets, ...entry }): EntryView => {
      const visible = sheets
        .filter((sheet) => {
          const isMine = sheet.participant.userId === userId;
          // Another judge's draft is dropped before the visibility rule is even
          // asked (by the reveal there are none; this holds if that ever breaks).
          if (!isMine && sheet.submittedAt === null) return false;
          return canViewSheet({
            roomStatus: room.status,
            entryStatus: entry.status,
            viewerUserId: userId,
            authorUserId: sheet.participant.userId,
          });
        })
        .sort((a, b) => sheetOrder(a.participant.userId) - sheetOrder(b.participant.userId))
        .map((sheet): SheetView => {
          const view: SheetView = {
            author: sheet.participant.user.username,
            isMine: sheet.participant.userId === userId,
            submittedAt: sheet.submittedAt,
            updatedAt: sheet.updatedAt,
            content: contentOf(sheet),
            revisions: sheet.revisions.map((r) => ({
              revision: r.revision,
              createdAt: r.createdAt,
              content: contentOf(r),
            })),
          };
          // Only the asked entries' (canViewCritiques was checked for each), only
          // visible sheets (this map runs after the filter), only submitted ones.
          if (critiques?.entryIds.has(entry.id) && sheet.submittedAt !== null) {
            view.critiques = { sheetId: sheet.id, items: critiques.bySheet.get(sheet.id) ?? [] };
          }
          return view;
        });
      // Derived values come only from what the viewer may see.
      const submitted = visible.filter((s) => s.submittedAt !== null);
      const current = spread(submitted.map((s) => s.content.total));
      const blind = spread(submitted.flatMap((s) => s.revisions.filter((r) => r.revision === 1).map((r) => r.content.total)));
      // Entry-level results: room-level gate (no TERMINATED) plus the entry's FINALIZED gate.
      const { consensus, place } = visibleEntryResults(room.status, entry);
      return {
        id: entry.id,
        position: entry.position,
        label: entry.label,
        notes: entry.notes,
        status: entry.status,
        style: entry.style,
        mySheet: visible.find((s) => s.isMine) ?? null,
        sheets: visible,
        spread: current === null || blind === null ? null : { current, blind },
        consensus,
        place,
      };
    }),
  };

  function sheetOrder(authorUserId: string): number {
    return authorUserId === userId ? -1 : (joinOrder.get(authorUserId) ?? Number.MAX_SAFE_INTEGER);
  }
}

/**
 * The asked entries' critiques, grouped by sheet id, in one query, or null
 * without a query when the viewer may see none of them: nothing asked for
 * (an id not in this room matches no entry), or canViewCritiques fails for
 * every asked entry's room and entry status. The caller attaches them to
 * visible sheets only. Every critique of a sheet is shown to every
 * participant (by then every sheet is visible to all of them).
 */
async function loadCritiques(
  db: Pick<RoomViewDb, "sheetCritique">,
  room: { id: string; status: string },
  asked: { id: string; status: string }[],
  userId: string,
  order: (authorUserId: string) => number,
): Promise<{ entryIds: Set<string>; bySheet: Map<string, CritiqueView[]> } | null> {
  const entryIds = asked.filter((e) => canViewCritiques(room.status, e.status)).map((e) => e.id);
  if (entryIds.length === 0) return null;
  const rows = await db.sheetCritique.findMany({
    // The author's row must be in this room too (saveCritique only writes those).
    where: { sheet: { entryId: { in: entryIds } }, author: { roomId: room.id } },
    select: {
      sheetId: true,
      updatedAt: true,
      ...CRITIQUE_NOTES_SELECT,
      author: { select: { userId: true, user: { select: { username: true } } } },
    },
  });
  const bySheet = new Map<string, CritiqueView[]>();
  for (const row of rows.sort((a, b) => order(a.author.userId) - order(b.author.userId))) {
    const items = bySheet.get(row.sheetId) ?? [];
    items.push({
      author: row.author.user.username,
      isMine: row.author.userId === userId,
      updatedAt: row.updatedAt,
      notes: notesOf(row),
    });
    bySheet.set(row.sheetId, items);
  }
  return { entryIds: new Set(entryIds), bySheet };
}

/**
 * The score an entry ranks by (closeRoom's default order): the consensus, or
 * in a solo room the viewer's own submitted total (D3). Built only from what
 * getRoomView already let through.
 */
export function rankingScore(room: Pick<RoomView, "isSolo">, entry: EntryView): number | null {
  if (entry.consensus) return entry.consensus.score;
  if (room.isSolo && entry.mySheet?.submittedAt) return entry.mySheet.content.total;
  return null;
}

/**
 * What `/join/[code]` may show a non-participant: the title, the head's name
 * and whether the room is full. Nothing else, not even the seat count
 * (decisions.md "/join preview"). Null → 404.
 */
export async function getInvitePreview(
  db: Pick<PrismaClient, "room" | "participant">,
  code: string,
  userId: string,
): Promise<
  | { kind: "participant"; roomId: string }
  | { kind: "preview"; title: string; headName: string; full: boolean }
  | null
> {
  const room = await db.room.findFirst({
    where: { inviteCode: code, status: ROOM_STATUS.LOBBY },
    select: {
      id: true,
      title: true,
      head: { select: { username: true } },
      _count: { select: { participants: true } },
    },
  });
  if (!room) return null;
  if (await findParticipant(db, room.id, userId)) return { kind: "participant", roomId: room.id };
  return {
    kind: "preview",
    title: room.title,
    headName: room.head?.username ?? DELETED_USER_LABEL,
    full: room._count.participants >= MAX_PARTICIPANTS,
  };
}

/**
 * The home page's "내 방" list: the unfinished (LOBBY or JUDGING) rooms the
 * user is a participant of, newest first. Finished rooms live in /history.
 */
export async function listMyRooms(
  db: Pick<PrismaClient, "room">,
  userId: string,
): Promise<{ id: string; title: string; status: string; headName: string }[]> {
  const rooms = await db.room.findMany({
    where: { participants: { some: { userId } }, status: { in: [ROOM_STATUS.LOBBY, ROOM_STATUS.JUDGING] } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 50,
    select: { id: true, title: true, status: true, head: { select: { username: true } } },
  });
  return rooms.map((r) => ({
    id: r.id,
    title: r.title,
    status: r.status,
    headName: r.head?.username ?? DELETED_USER_LABEL,
  }));
}
