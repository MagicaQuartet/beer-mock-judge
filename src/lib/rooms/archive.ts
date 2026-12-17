import type { PrismaClient } from "@/generated/prisma/client";
import { CRITIQUE_NOTES_SELECT, notesOf } from "@/lib/judging/critique";
import { spread } from "@/lib/judging/scoring";
import { contentOf, SHEET_CONTENT_SELECT } from "@/lib/judging/sheet";
import { canViewCritiques, canViewSheet, visibleEntryResults } from "@/lib/rooms/visibility";
import type { CritiqueView, EntryView, RoomView, SheetView } from "@/lib/rooms/view";

// The loader for /history/archive/[id] (#36; rooms.md "/history exception").
// An imported session is private to the user who imported it: the one guard
// is `where: { id, userId }`, so any other id (someone else's archive, a live
// room id, garbage) is the same null → 404. It never goes through
// findParticipant: an archive has no participants, only display names.
//
// It returns the room page's shapes (RoomView/EntryView/SheetView), so the
// read-only sheet and critique components render it unchanged. The visibility
// rules were checked on import (export-format.ts); they are applied again here
// (canViewSheet, visibleEntryResults, canViewCritiques), so a row that somehow
// broke them still shows nothing it shouldn't.

/**
 * The room page's shape minus what an archive doesn't have: no version to
 * poll, no participant list, no head of its own, no invite.
 */
export type ArchivedSessionView = Omit<RoomView, "version" | "participants" | "viewerIsHead" | "inviteCode"> & {
  archive: {
    exporterUsername: string;
    closedAt: Date | null;
    importedAt: Date;
    /** When the source server read the critiques (#47); null when the file carried none (v1, TERMINATED). */
    critiquesAsOf: Date | null;
  };
};

const EXPORTER = "exporter";

/**
 * Whether an archived entry's critiques show (#47), on the archive page and
 * as /history's count: where the live entry page would show them
 * (canViewCritiques on the stored statuses), and only when the file carried
 * critiques (`critiquesAsOf` set; a v1 file's session has none).
 */
export function canViewArchivedCritiques(session: { status: string; critiquesAsOf: Date | null }, entryStatus: string): boolean {
  return session.critiquesAsOf !== null && canViewCritiques(session.status, entryStatus);
}

export async function getArchivedSessionView(
  db: Pick<PrismaClient, "archivedSession">,
  id: string,
  userId: string,
): Promise<ArchivedSessionView | null> {
  const session = await db.archivedSession.findFirst({
    where: { id, userId },
    select: {
      id: true,
      title: true,
      status: true,
      isSolo: true,
      headName: true,
      exporterUsername: true,
      closedAt: true,
      importedAt: true,
      critiquesAsOf: true,
      entries: {
        orderBy: { position: "asc" },
        select: {
          id: true,
          position: true,
          label: true,
          notes: true,
          styleId: true,
          styleName: true,
          status: true,
          consensusScore: true,
          consensusSummary: true,
          place: true,
          sheets: {
            orderBy: { ordinal: "asc" },
            select: {
              ...SHEET_CONTENT_SELECT,
              author: true,
              isMine: true,
              submittedAt: true,
              updatedAt: true,
              revisions: { orderBy: { revision: "asc" }, select: { ...SHEET_CONTENT_SELECT, revision: true, createdAt: true } },
              critiques: {
                orderBy: { ordinal: "asc" },
                select: { ...CRITIQUE_NOTES_SELECT, author: true, isMine: true, updatedAt: true },
              },
            },
          },
        },
      },
    },
  });
  if (!session) return null;

  return {
    id: session.id,
    title: session.title,
    status: session.status,
    isSolo: session.isSolo,
    headName: session.headName,
    archive: {
      exporterUsername: session.exporterUsername,
      closedAt: session.closedAt,
      importedAt: session.importedAt,
      critiquesAsOf: session.critiquesAsOf,
    },
    entries: session.entries.map(({ sheets, ...entry }): EntryView => {
      const critiquing = canViewArchivedCritiques(session, entry.status);
      const visible = sheets
        .filter((sheet) =>
          (sheet.isMine || sheet.submittedAt !== null) &&
          canViewSheet({
            roomStatus: session.status,
            entryStatus: entry.status,
            viewerUserId: EXPORTER,
            authorUserId: sheet.isMine ? EXPORTER : `other:${sheet.author}`,
          }),
        )
        .map((sheet): SheetView => {
          const view: SheetView = {
            author: sheet.author,
            isMine: sheet.isMine,
            submittedAt: sheet.submittedAt,
            updatedAt: sheet.updatedAt,
            content: contentOf(sheet),
            revisions: sheet.revisions.map((r) => ({ revision: r.revision, createdAt: r.createdAt, content: contentOf(r) })),
          };
          if (critiquing && sheet.submittedAt !== null) {
            // Read-only (no sheet id to post to); the viewer's own first, then the file's order.
            const items = sheet.critiques.map(
              (c): CritiqueView => ({ author: c.author, isMine: c.isMine, updatedAt: c.updatedAt, notes: notesOf(c) }),
            );
            view.critiques = { sheetId: null, items: [...items.filter((c) => c.isMine), ...items.filter((c) => !c.isMine)] };
          }
          return view;
        });
      const submitted = visible.filter((s) => s.submittedAt !== null);
      const current = spread(submitted.map((s) => s.content.total));
      const blind = spread(submitted.flatMap((s) => s.revisions.filter((r) => r.revision === 1).map((r) => r.content.total)));
      const { consensus, place } = visibleEntryResults(session.status, entry);
      return {
        id: entry.id,
        position: entry.position,
        label: entry.label,
        notes: entry.notes,
        status: entry.status,
        style: { id: entry.styleId, name: entry.styleName },
        mySheet: visible.find((s) => s.isMine) ?? null,
        sheets: visible,
        spread: current === null || blind === null ? null : { current, blind },
        consensus,
        place,
      };
    }),
  };
}

/** The detail page of an imported session. */
export function archivePath(id: string): string {
  return `/history/archive/${encodeURIComponent(id)}`;
}
