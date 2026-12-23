import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  HISTORY_FORMAT,
  historyExportSchema,
  historyExportV1Schema,
  MAX_ARCHIVED_CRITIQUES,
  MAX_ARCHIVED_REVISIONS,
  MAX_ARCHIVED_SESSIONS,
  MAX_ARCHIVED_SHEETS,
  type ParsedHistoryExport,
  type ParsedHistoryExportV1,
  V1_DESCRIPTOR_KEYS,
} from "@/lib/rooms/export-format";
import { isEquivalent, liveCopies } from "@/lib/rooms/equivalence";
import {
  ARCHIVE_SELECT,
  archiveCritiques,
  archiveSessionBytes,
  EMPTY_LIST_BYTES,
  getInstanceId,
  jsonBytes,
  SESSION_MAX_BYTES,
  type ArchiveCritiqueRow,
  type ArchiveRow,
} from "@/lib/rooms/export";
import { IMPORT_MESSAGES as BASE_MESSAGES, HISTORY_FILE_MAX_BYTES } from "@/lib/rooms/history-limits";
import { ENTRY_STATUS, ROOM_STATUS } from "@/lib/rooms/status";

// The history import (#36): parse an untrusted file, then store its new
// sessions for one user. The action (src/app/actions/history.ts) runs
// storeHistoryImport inside one transaction, so a file is imported whole or
// not at all. Since #47 a newer file of a session already archived refreshes
// that session's critiques (and nothing else).

export type ImportState = { error?: string; notice?: string };

export const IMPORT_MESSAGES = {
  ...BASE_MESSAGES,
  archiveFull: `가져온 기록은 한 사람당 세션 ${MAX_ARCHIVED_SESSIONS}개, 채점표 ${MAX_ARCHIVED_SHEETS.toLocaleString("en-US")}개, 수정 이력 ${MAX_ARCHIVED_REVISIONS.toLocaleString("en-US")}개, 첨삭 ${MAX_ARCHIVED_CRITIQUES.toLocaleString("en-US")}개까지 보관할 수 있습니다. 아무것도 저장되지 않았습니다.`,
} as const;

/**
 * A session the archive can't keep (#47 byte bound): stored, it would no
 * longer fit one file when re-exported. `title` is the session's (cleaned) title.
 */
export function sessionTooLargeMessage(title: string): string {
  return `가져오면 다시 내보낼 수 없을 만큼 커지는 세션이 있습니다("${title}": 기록 파일 한 개의 한도 ${HISTORY_FILE_MAX_BYTES / 1024 / 1024}MB 초과). 아무것도 저장되지 않았습니다.`;
}

/**
 * created: new sessions stored; skipped: already archived, nothing to change;
 * live: rooms still here as an equivalent live copy; refreshed: archived
 * sessions whose critiques a newer file replaced.
 */
export type ImportResult = { created: number; skipped: number; live: number; refreshed: number };

/** "N개 세션을 가져왔습니다(M개는 이미 있음)." plus, when any, how many were refreshed and how many were rooms on this server. */
export function importNotice({ created, skipped, live, refreshed }: ImportResult): string {
  const refreshNote = refreshed > 0 ? `, ${refreshed}개는 첨삭만 새로 반영함` : "";
  const liveNote = live > 0 ? `, ${live}개는 이 서버에 있는 방이라 건너뜀` : "";
  return `${created}개 세션을 가져왔습니다(${skipped}개는 이미 있음${refreshNote}${liveNote}).`;
}

type Parsed = { ok: true; data: ParsedHistoryExport } | { ok: false; error: string };

/**
 * One reader per file version, each returning the latest parsed shape. A new
 * version adds a reader here and keeps every older one, so files exported by
 * older clones still import (a version bump alone would refuse them all).
 */
export type HistoryReader = (raw: unknown) => Parsed;
export const HISTORY_READERS: Readonly<Record<number, HistoryReader>> = {
  1: (raw) => {
    const parsed = historyExportV1Schema.safeParse(raw);
    return parsed.success ? { ok: true, data: fromV1(parsed.data) } : { ok: false, error: IMPORT_MESSAGES.invalid };
  },
  2: (raw) => {
    const parsed = historyExportSchema.safeParse(raw);
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, error: IMPORT_MESSAGES.invalid };
  },
};

/**
 * A v1 file in the latest shape: it carried no critiques, so every sheet gets
 * none and every session `critiquesAsOf: null` (a later v2 file of the same
 * session then refreshes them). The input passed the strict v1 schema, so it
 * holds exactly the v1 keys.
 */
export function fromV1(file: ParsedHistoryExportV1): ParsedHistoryExport {
  return {
    format: file.format,
    version: 2,
    exportedAt: file.exportedAt,
    exporter: file.exporter,
    source: file.source,
    sessions: file.sessions.map((s) => ({
      ...s,
      critiquesAsOf: null,
      entries: s.entries.map((e) => ({ ...e, sheets: e.sheets.map((sh) => ({ ...sh, critiques: [] })) })),
    })),
  };
}

/**
 * How far a file's `critiquesAsOf` may run ahead of this server's clock (PR
 * #49): a day of clock skew. A later stamp would win every refresh comparison
 * (refreshesCritiques) until real time passed it, so a stored future stamp
 * blocks genuine refreshes of that session for at most this long.
 */
export const CRITIQUES_AS_OF_MAX_AHEAD_MS = 24 * 60 * 60 * 1000;

/**
 * Parse a file's text: JSON, then the format and version (so an old or
 * foreign file gets a clear message), then that version's strict schema,
 * which also re-cleans every text field (cleanUserText) and re-checks every
 * cap; then no session's `critiquesAsOf` more than a day after `now`. That
 * last bound is the importer's own (this server's clock), not the shared
 * schema's: the exporter's self-check must not depend on the clock, and no
 * stamp is ever clamped (one session key keeps one clock, the source's).
 */
export function parseHistoryFile(
  text: string,
  readers: Readonly<Record<number, HistoryReader>> = HISTORY_READERS,
  now: Date = new Date(),
): Parsed {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: IMPORT_MESSAGES.notHistory };
  }
  if (typeof raw !== "object" || raw === null || (raw as { format?: unknown }).format !== HISTORY_FORMAT) {
    return { ok: false, error: IMPORT_MESSAGES.notHistory };
  }
  const version = (raw as { version?: unknown }).version;
  const reader = typeof version === "number" && Object.hasOwn(readers, version) ? readers[version] : undefined;
  if (!reader) return { ok: false, error: IMPORT_MESSAGES.badVersion };
  const parsed = reader(raw);
  if (!parsed.ok) return parsed;
  const latest = now.getTime() + CRITIQUES_AS_OF_MAX_AHEAD_MS;
  if (parsed.data.sessions.some((s) => s.critiquesAsOf !== null && Date.parse(s.critiquesAsOf) > latest)) {
    return { ok: false, error: IMPORT_MESSAGES.clockAhead };
  }
  return parsed;
}

/** Thrown inside the import transaction to roll it back with a message. */
export class ImportError extends Error {}

export type ImportTx = Pick<
  PrismaClient,
  "archivedSession" | "archivedEntry" | "archivedSheet" | "archivedRevision" | "archivedCritique" | "instanceMeta" | "room"
>;

/** Rows per createMany statement, well under SQLite's bound-variable limit. */
const CHUNK = 500;

type FileSession = ParsedHistoryExport["sessions"][number];
type FileCritique = FileSession["entries"][number]["sheets"][number]["critiques"][number];
type StoredSession = {
  id: string;
  sourceInstanceId: string;
  sourceRoomId: string;
  title: string;
  status: string;
  critiquesAsOf: Date | null;
  exporterUsername: string;
  exportBytes: number | null;
};

/**
 * A newer file of a session already archived refreshes its critiques (D4,
 * #47): both copies CLOSED (only CLOSED sessions carry critiques), and the
 * incoming `critiquesAsOf` set and later than the stored one (or the stored
 * one unset, e.g. from a v1 file). Equal or older: nothing to change.
 */
export function refreshesCritiques(stored: Pick<StoredSession, "status" | "critiquesAsOf">, incoming: Pick<FileSession, "status" | "critiquesAsOf">): boolean {
  if (stored.status !== ROOM_STATUS.CLOSED || incoming.status !== ROOM_STATUS.CLOSED) return false;
  if (incoming.critiquesAsOf === null) return false;
  return stored.critiquesAsOf === null || stored.critiquesAsOf.getTime() < Date.parse(incoming.critiquesAsOf);
}

/**
 * Store the file's new sessions for `userId`. Skips sessions this user
 * already has under the same (sourceInstanceId, sourceRoomId), and sessions
 * from this server whose room is still here as an equivalent live copy
 * (./equivalence.ts: finished in the session's own status, the user in it
 * with a sheet). After a restore from an older backup the room may be gone,
 * back in LOBBY or JUDGING, finished differently, or without the user's sheet:
 * then the session is imported like any other, and the export's same rule
 * keeps exactly one copy per key (the CLOSED one when the statuses differ).
 *
 * A session already archived is refreshed instead of skipped when the file's
 * copy has newer critiques (refreshesCritiques): on every sheet both copies
 * share (entry position and author), the file's critiques replace the stored
 * ones; a stored sheet the file lacks keeps its critiques, a file critique on
 * a sheet the archive lacks is dropped, and `critiquesAsOf` moves. Nothing
 * else of the session changes (sheets, results, importedAt, id, exporter):
 * a refreshed critique's `isMine` is whether the archive's own first exporter
 * wrote it, since the newer file may be another participant's export.
 *
 * Every write keeps the session it writes within what one file can hold again
 * (#47 byte bound): each session it stores or refreshes must re-export within
 * SESSION_MAX_BYTES, after cleaning (NFC can double a character's bytes, so a
 * ≤ 3 MB file can hold a session that isn't) and after a refresh (which adds
 * one file's critiques to another file's sheets). A fresh session is measured
 * as archiveSession will write it; a refresh by arithmetic on the stored sizes
 * (`exportBytes`, `critiqueBytes`), without reading the session's text. One
 * session that would go over it refuses the whole file. A stored session that
 * is already over it (a row stored before PR #49, never measured) is not
 * refreshed: it counts as skipped, and the rest of the file imports.
 *
 * Bounds the user's whole archive in rows (critiques by their net count after
 * the refresh), so account deletion stays fast. Run it inside one
 * transaction; it throws ImportError (or a Prisma error) to roll back.
 *
 * The file's ids are never used to authorize anything: the one live lookup
 * (the user's own participations among this server's room ids) only decides
 * whether to skip a session of the importer's own file.
 */
export async function storeHistoryImport(tx: ImportTx, userId: string, file: ParsedHistoryExport): Promise<ImportResult> {
  const instanceId = await getInstanceId(tx);
  const existing = await tx.archivedSession.findMany({
    where: { userId, sourceRoomId: { in: file.sessions.map((s) => s.sourceRoomId) } },
    select: {
      id: true,
      sourceInstanceId: true,
      sourceRoomId: true,
      title: true,
      status: true,
      critiquesAsOf: true,
      exporterUsername: true,
      exportBytes: true,
    },
  });
  const have = new Map<string, StoredSession>(existing.map((s) => [key(s.sourceInstanceId, s.sourceRoomId), s]));
  const ownIds = file.sessions.filter((s) => s.sourceInstanceId === instanceId).map((s) => s.sourceRoomId);
  const liveHere = await liveCopies(tx, userId, ownIds, null);
  const isLive = (s: FileSession) => {
    const liveStatus = s.sourceInstanceId === instanceId ? liveHere.get(s.sourceRoomId) : undefined;
    return liveStatus !== undefined && isEquivalent(liveStatus, s.status);
  };
  const live = file.sessions.filter(isLive).length;
  const notLive = file.sessions.filter((s) => !isLive(s));
  const fresh = notLive
    .filter((s) => !have.has(key(s.sourceInstanceId, s.sourceRoomId)))
    .map((s) => {
      const row = archiveRowOf(s);
      return { row, bytes: archiveSessionBytes(row) };
    });
  const tooLarge = fresh.find((f) => f.bytes.total > SESSION_MAX_BYTES);
  if (tooLarge) throw new ImportError(sessionTooLargeMessage(tooLarge.row.title));
  const refreshes = await planRefreshes(
    tx,
    notLive.flatMap((s) => {
      const stored = have.get(key(s.sourceInstanceId, s.sourceRoomId));
      return stored && refreshesCritiques(stored, s) ? [{ stored, incoming: s }] : [];
    }),
  );

  if (fresh.length > 0 || refreshes.length > 0) {
    const freshSheets = fresh.flatMap((f) => f.row.entries.flatMap((e) => e.sheets));
    const freshRevisions = freshSheets.reduce((n, sh) => n + sh.revisions.length, 0);
    const freshCritiques = freshSheets.reduce((n, sh) => n + sh.critiques.length, 0);
    // A refresh replaces critiques: count what it adds net of what it deletes.
    const refreshDelta = refreshes.reduce((n, r) => n + r.sheets.reduce((m, sh) => m + sh.critiques.length - sh.stored, 0), 0);
    const [sessionCount, sheetCount, revisionCount, critiqueCount] = [
      await tx.archivedSession.count({ where: { userId } }),
      await tx.archivedSheet.count({ where: { entry: { session: { userId } } } }),
      await tx.archivedRevision.count({ where: { sheet: { entry: { session: { userId } } } } }),
      await tx.archivedCritique.count({ where: { sheet: { entry: { session: { userId } } } } }),
    ];
    if (
      sessionCount + fresh.length > MAX_ARCHIVED_SESSIONS ||
      sheetCount + freshSheets.length > MAX_ARCHIVED_SHEETS ||
      revisionCount + freshRevisions > MAX_ARCHIVED_REVISIONS ||
      critiqueCount + freshCritiques + refreshDelta > MAX_ARCHIVED_CRITIQUES
    ) {
      throw new ImportError(IMPORT_MESSAGES.archiveFull);
    }
  }

  const sessions: Prisma.ArchivedSessionCreateManyInput[] = [];
  const entries: Prisma.ArchivedEntryCreateManyInput[] = [];
  const sheets: Prisma.ArchivedSheetCreateManyInput[] = [];
  const revisions: Prisma.ArchivedRevisionCreateManyInput[] = [];
  const critiques: Prisma.ArchivedCritiqueCreateManyInput[] = [];
  // The rows are exactly the ones measured: what archiveSession reads back.
  for (const { row, bytes } of fresh) {
    const sessionId = randomUUID();
    const { entries: rowEntries, ...sessionFields } = row;
    sessions.push({ id: sessionId, userId, ...sessionFields, exportBytes: bytes.exportBytes });
    for (const [e, { sheets: entrySheets, ...entryFields }] of rowEntries.entries()) {
      const entryId = randomUUID();
      entries.push({ id: entryId, sessionId, ...entryFields });
      for (const [ordinal, { revisions: sheetRevisions, critiques: sheetCritiques, ...sheetFields }] of entrySheets.entries()) {
        const sheetId = randomUUID();
        sheets.push({
          id: sheetId,
          entryId,
          ordinal,
          ...sheetFields,
          sortAt: sheetFields.submittedAt ?? sheetFields.updatedAt,
          critiqueBytes: bytes.critiqueBytes[e][ordinal],
        });
        for (const r of sheetRevisions) revisions.push({ sheetId, ...r });
        critiques.push(...critiqueInputs(sheetId, sheetCritiques));
      }
    }
  }
  for (const r of refreshes) {
    const replaced = r.sheets.map((sh) => sh.id);
    if (replaced.length > 0) await tx.archivedCritique.deleteMany({ where: { sheetId: { in: replaced } } });
    for (const sh of r.sheets) {
      critiques.push(...critiqueInputs(sh.id, sh.critiques));
      if (sh.critiqueBytes !== sh.storedBytes) await tx.archivedSheet.update({ where: { id: sh.id }, data: { critiqueBytes: sh.critiqueBytes } });
    }
    await tx.archivedSession.update({ where: { id: r.sessionId }, data: { critiquesAsOf: r.critiquesAsOf, exportBytes: r.exportBytes } });
  }
  await createInChunks(sessions, (data) => tx.archivedSession.createMany({ data }));
  await createInChunks(entries, (data) => tx.archivedEntry.createMany({ data }));
  await createInChunks(sheets, (data) => tx.archivedSheet.createMany({ data }));
  await createInChunks(revisions, (data) => tx.archivedRevision.createMany({ data }));
  await createInChunks(critiques, (data) => tx.archivedCritique.createMany({ data }));
  return {
    created: fresh.length,
    skipped: file.sessions.length - fresh.length - live - refreshes.length,
    live,
    refreshed: refreshes.length,
  };
}

type Refresh = {
  sessionId: string;
  critiquesAsOf: Date;
  /** The session's exportBytes after the refresh (its critiquesAsOf is part of it). */
  exportBytes: number;
  /**
   * The stored sheets both copies share: their id, how many critiques and
   * bytes of them they hold now, and the file's critiques for them as rows
   * (with the archive's own `isMine`) and their bytes.
   */
  sheets: { id: string; stored: number; storedBytes: number; critiques: ArchiveCritiqueRow[]; critiqueBytes: number }[];
};

/**
 * For each session to refresh, the stored sheets it shares with the file's
 * copy, matched by entry position and author. Only sheets that may carry
 * critiques count (submitted, on a FINALIZED entry): a file critique on any
 * other stored sheet is dropped like one on a sheet the archive lacks.
 *
 * Throws ImportError when the refreshed session would no longer fit one file
 * (#47 byte bound), measured on the stored sizes: only its critiques and
 * critiquesAsOf change, so the new size is the stored one plus the difference.
 *
 * Leaves out a stored session that is already over the bound before this
 * file changes anything: only a row stored before PR #49 can be,
 * since PR #37's import stored cleaned (NFC-grown) text unmeasured. It counts
 * as skipped, so one such row doesn't block the file's other sessions or
 * blame the incoming file; it stays too-large on export, with its skip link.
 */
async function planRefreshes(tx: ImportTx, pairs: { stored: StoredSession; incoming: FileSession }[]): Promise<Refresh[]> {
  const plans: Refresh[] = [];
  for (const { stored, incoming } of pairs) {
    const storedExportBytes = stored.exportBytes ?? (await measureExportBytes(tx, stored.id));
    const all = await tx.archivedSheet.aggregate({
      where: { entry: { sessionId: stored.id } },
      _sum: { critiqueBytes: true },
      _count: { _all: true },
    });
    const storedCritiqueBytes = (all._sum.critiqueBytes ?? 0) - EMPTY_LIST_BYTES * all._count._all;
    if (storedExportBytes + storedCritiqueBytes > SESSION_MAX_BYTES) continue;
    const rows = await tx.archivedSheet.findMany({
      where: { entry: { sessionId: stored.id, status: ENTRY_STATUS.FINALIZED }, submittedAt: { not: null } },
      select: { id: true, author: true, critiqueBytes: true, entry: { select: { position: true } }, _count: { select: { critiques: true } } },
    });
    const fromFile = new Map(
      incoming.entries.flatMap((e) => e.sheets.map((sh) => [`${e.position}/${sh.author}`, sh.critiques] as const)),
    );
    const sheets = rows.flatMap((row) => {
      const incomingCritiques = fromFile.get(`${row.entry.position}/${row.author}`);
      // A stored sheet the file lacks (its author may have deleted their account) keeps its critiques.
      if (incomingCritiques === undefined) return [];
      // `isMine` is the archive's own: its first exporter wrote the critique.
      // The newer file may come from another participant of the room, whose
      // `isMine` means them (#47).
      const critiques = critiqueRows(incomingCritiques, (c) => c.author === stored.exporterUsername);
      return [
        {
          id: row.id,
          stored: row._count.critiques,
          storedBytes: row.critiqueBytes,
          critiques,
          critiqueBytes: jsonBytes(archiveCritiques(critiques)),
        },
      ];
    });
    const critiquesAsOf = new Date(incoming.critiquesAsOf!);
    const exportBytes = storedExportBytes - stampBytes(stored.critiquesAsOf) + stampBytes(critiquesAsOf);
    const critiqueBytes = storedCritiqueBytes + sheets.reduce((n, sh) => n + sh.critiqueBytes - sh.storedBytes, 0);
    if (exportBytes + critiqueBytes > SESSION_MAX_BYTES) throw new ImportError(sessionTooLargeMessage(stored.title));
    plans.push({ sessionId: stored.id, critiquesAsOf, exportBytes, sheets });
  }
  return plans;
}

/** The bytes of a session's `critiquesAsOf` in a file. */
function stampBytes(at: Date | null): number {
  return jsonBytes(at === null ? null : at.toISOString());
}

/**
 * A session imported before the sizes were stored (`exportBytes` null):
 * measured on a refresh, read the way the export reads one session, and
 * stored once the refresh writes (a session already over the bound is skipped
 * unwritten, so it is measured again on a later refresh). Only rows stored
 * before PR #49 have a null `exportBytes`; they hold no critiques (the archive
 * had none then), so their sheets' default `critiqueBytes` ("[]", the
 * migration's DEFAULT 2) is already exact. The sizes are in the current file
 * version: a format change must re-measure every stored row
 * (invariants/rooms/history.md).
 */
async function measureExportBytes(tx: ImportTx, sessionId: string): Promise<number> {
  const row = await tx.archivedSession.findUniqueOrThrow({ where: { id: sessionId }, select: ARCHIVE_SELECT });
  return archiveSessionBytes(row).exportBytes;
}

/**
 * A file session as the rows the archive stores, in the shape archiveSession
 * reads back (ARCHIVE_SELECT): what is measured is what is written.
 */
function archiveRowOf(s: FileSession): ArchiveRow {
  return {
    sourceInstanceId: s.sourceInstanceId,
    sourceRoomId: s.sourceRoomId,
    title: s.title,
    status: s.status,
    isSolo: s.isSolo,
    headName: s.headName,
    // The session's first exporter, kept across re-exports (not the file's).
    exporterUsername: s.exportedBy,
    closedAt: dateOrNull(s.closedAt),
    critiquesAsOf: dateOrNull(s.critiquesAsOf),
    entries: s.entries.map((e) => ({
      position: e.position,
      label: e.label,
      notes: e.notes,
      styleId: e.style.id,
      styleName: e.style.name,
      status: e.status,
      consensusScore: e.consensus?.score ?? null,
      consensusSummary: e.consensus?.summary ?? null,
      place: e.place,
      sheets: e.sheets.map((sh) => ({
        ...storedContent(sh.content),
        author: sh.author,
        isMine: sh.isMine,
        submittedAt: dateOrNull(sh.submittedAt),
        updatedAt: new Date(sh.updatedAt),
        revisions: sh.revisions.map((r) => ({ ...storedContent(r.content), revision: r.revision, createdAt: new Date(r.createdAt) })),
        critiques: critiqueRows(sh.critiques, (c) => c.isMine),
      })),
    })),
  };
}

/**
 * A sheet's file critiques as rows: the session exporter's own (`isMine`)
 * first, then file order (join order), the order archiveSession re-exports
 * them in, as a live export lists them.
 */
function critiqueRows(list: FileCritique[], isMine: (c: FileCritique) => boolean): ArchiveCritiqueRow[] {
  const rows = list.map((c) => ({
    author: c.author,
    isMine: isMine(c),
    updatedAt: new Date(c.updatedAt),
    aromaNote: c.notes.aroma,
    appearanceNote: c.notes.appearance,
    flavorNote: c.notes.flavor,
    mouthfeelNote: c.notes.mouthfeel,
    overallNote: c.notes.overall,
    generalNote: c.notes.general,
  }));
  return [...rows.filter((c) => c.isMine), ...rows.filter((c) => !c.isMine)];
}

function critiqueInputs(sheetId: string, rows: ArchiveCritiqueRow[]): Prisma.ArchivedCritiqueCreateManyInput[] {
  return rows.map((c, ordinal) => ({ sheetId, ordinal, ...c }));
}

function key(instanceId: string, roomId: string): string {
  return `${instanceId}/${roomId}`;
}

function dateOrNull(s: string | null): Date | null {
  return s === null ? null : new Date(s);
}

type FileContent = FileSession["entries"][number]["sheets"][number]["content"];

/** File content → the stored columns (descriptors comma-joined in allowlist order). */
function storedContent<C extends FileContent>(c: C) {
  return {
    aromaScore: c.aromaScore as C["aromaScore"],
    aromaComment: c.aromaComment,
    appearanceScore: c.appearanceScore as C["appearanceScore"],
    appearanceComment: c.appearanceComment,
    flavorScore: c.flavorScore as C["flavorScore"],
    flavorComment: c.flavorComment,
    mouthfeelScore: c.mouthfeelScore as C["mouthfeelScore"],
    mouthfeelComment: c.mouthfeelComment,
    overallScore: c.overallScore as C["overallScore"],
    overallComment: c.overallComment,
    // In FROZEN v1 order and against the v1 list, not the live one, so a key
    // the app later retires is kept.
    descriptors: V1_DESCRIPTOR_KEYS.filter((k) => c.descriptors.includes(k)).join(","),
    total: c.total,
  };
}

async function createInChunks<T>(rows: T[], write: (rows: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK) await write(rows.slice(i, i + CHUNK));
}
