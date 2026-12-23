import { randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { CritiqueNotes } from "@/lib/judging/critique";
import type { SheetContent } from "@/lib/judging/sheet";
import {
  HISTORY_FILE_MAX_BYTES,
  HISTORY_FORMAT,
  HISTORY_FORMAT_VERSION,
  historyExportSchema,
  MAX_SESSIONS,
  MAX_TOTAL_CRITIQUES,
  MAX_TOTAL_REVISIONS,
  MAX_TOTAL_SHEETS,
  type ExportContent,
  type ExportCritique,
  V1_DESCRIPTOR_KEYS,
  V1_USERNAME_MAX,
  type ExportSession,
  type HistoryExport,
} from "@/lib/rooms/export-format";
import { liveCopies, liveCopyWins, liveRoomWhere } from "@/lib/rooms/equivalence";
import { ROOM_STATUS } from "@/lib/rooms/status";
import { getRoomView, type RoomViewDb } from "@/lib/rooms/view";

// The history export (#36), paged (PR #37: decisions.md "Export paging").
// Each finished room goes through getRoomView, the
// single loader that already drops other judges' drafts, applies canViewSheet
// and gates results with visibleEntryResults, and (#47) loads every critique
// canViewCritiques lets the user see, so the file holds exactly what the user
// could see on the room and entry pages. Fields are mapped one by one (never
// spread): ids other than the room's source key, the invite code, the
// version and participant ids never reach the file. The user's own archived
// sessions are re-exported under their original key, so A → B → C keeps one
// identity per session.

export type ExportDb = RoomViewDb & Pick<PrismaClient, "room" | "user" | "archivedSession" | "instanceMeta">;

/**
 * This server's id in export files. The migration seeds it; the upsert is
 * only a fallback for a database whose row went missing (an idempotent write
 * of a random id, not tied to any user).
 */
export async function getInstanceId(db: Pick<PrismaClient, "instanceMeta">): Promise<string> {
  const row = await db.instanceMeta.findUnique({ where: { id: 1 }, select: { instanceId: true } });
  if (row) return row.instanceId;
  const created = await db.instanceMeta.upsert({
    where: { id: 1 },
    create: { id: 1, instanceId: randomBytes(16).toString("hex") },
    update: {},
    select: { instanceId: true },
  });
  return created.instanceId;
}

/** The caps of one export file (one page). Tests may pass smaller ones. */
export type ExportLimits = { sessions: number; sheets: number; revisions: number; critiques: number; bytes: number };
export const EXPORT_LIMITS: ExportLimits = {
  sessions: MAX_SESSIONS,
  sheets: MAX_TOTAL_SHEETS,
  revisions: MAX_TOTAL_REVISIONS,
  critiques: MAX_TOTAL_CRITIQUES,
  bytes: HISTORY_FILE_MAX_BYTES,
};

export const EXPORT_TOO_LARGE = `이 세션 하나가 파일 한 개의 한도(채점표 ${MAX_TOTAL_SHEETS.toLocaleString("en-US")}개, 수정 이력 ${MAX_TOTAL_REVISIONS.toLocaleString("en-US")}개, 첨삭 ${MAX_TOTAL_CRITIQUES.toLocaleString("en-US")}개, ${HISTORY_FILE_MAX_BYTES / 1024 / 1024}MB)를 넘어 내보낼 수 없습니다. 이 세션을 건너뛰고 이전 기록을 이어서 받을 수 있습니다.`;
export const EXPORT_INVALID = "내보낼 수 없는 기록이 있어 파일을 만들지 못했습니다. 운영자에게 문의해 주세요.";
/** One imported session the current file schema refuses (#47 N2): skipped like a too-large one, never the whole page. */
export const EXPORT_UNEXPORTABLE =
  "이 가져온 기록은 지금의 기록 파일 형식에 맞지 않아 내보낼 수 없습니다. 이 세션을 건너뛰고 이전 기록을 이어서 받을 수 있습니다.";
/** The page named by `until` no longer fits one file (a critique was written in between, #47). */
export const EXPORT_CHANGED = "내보내는 동안 기록이 바뀌었습니다. 내보내기 화면을 다시 열어 주세요.";

/**
 * Where a page starts: sessions strictly older than this one. Live rooms come
 * first (newest createdAt first), then imported sessions (newest importedAt
 * first). Written as "L.<ms>.<id>" or "A.<ms>.<id>" in the `before` query.
 */
export type ExportCursor = { phase: "live" | "archive"; at: Date; id: string };

const CURSOR = /^([LA])\.(\d{1,15})\.([A-Za-z0-9-]{1,64})$/;

export function formatExportCursor(c: ExportCursor): string {
  return `${c.phase === "live" ? "L" : "A"}.${c.at.getTime()}.${c.id}`;
}

/** The `before` query value: null when absent, "invalid" when malformed. */
export function parseExportCursor(raw: string | null): ExportCursor | null | "invalid" {
  if (raw === null || raw === "") return null;
  const m = CURSOR.exec(raw);
  if (!m) return "invalid";
  return { phase: m[1] === "L" ? "live" : "archive", at: new Date(Number(m[2])), id: m[3] };
}

/**
 * "?before=…&asOf=…&until=…" for a page link; each part is left out when
 * null. Only the download links carry `until` (the page's last session).
 */
export function exportQuery(before: string | null, asOf: Date | null, until: string | null = null): string {
  const parts = [
    ...(before ? [`before=${encodeURIComponent(before)}`] : []),
    ...(asOf ? [`asOf=${asOf.getTime()}`] : []),
    ...(until ? [`until=${encodeURIComponent(until)}`] : []),
  ];
  return parts.length ? `?${parts.join("&")}` : "";
}

/** The `asOf` query value (ms since epoch): null when absent, "invalid" when malformed. */
export function parseExportAsOf(raw: string | null): Date | null | "invalid" {
  if (raw === null || raw === "") return null;
  return /^\d{1,15}$/.test(raw) ? new Date(Number(raw)) : "invalid";
}

export type HistoryExportResult =
  /** `last`: the cursor of the page's last session (null when empty), the download links' `until`. */
  | { ok: true; data: HistoryExport; json: string; next: string | null; last: string | null }
  /**
   * The first session of the page alone is over a cap ("too-large"), or is an
   * imported session the file schema refuses ("unexportable", #47); `skip`
   * resumes after it.
   */
  | { ok: false; kind: "too-large" | "unexportable"; error: string; skip: string }
  /** With `until`: the sessions from `before` through `until` no longer fit one file (#47). */
  | { ok: false; kind: "changed"; error: string }
  /** A bug: the file would not pass the importer's schema. */
  | { ok: false; kind: "invalid"; error: string };

/**
 * One page of the user's history as a file of the latest version: their
 * CLOSED and TERMINATED rooms where they have a sheet (LOBBY and JUDGING
 * rooms can still change, and dedupe on import would freeze a stale copy),
 * then the sessions they imported. A page holds the newest sessions that fit
 * under every cap, read one at a time with running counts, and stops before
 * the first that doesn't; `next` is where the following page starts. Dedupe
 * on import is per session, so the pages import in any order.
 *
 * `until` (#47) pins a page that /history/export already showed: the page is
 * exactly the sessions from `before` through `until`, and if they no longer
 * all fit (a CLOSED room's critiques grew in between) the answer is "changed",
 * never a shorter file: a shorter one would leave a session in neither file.
 *
 * Each imported session is checked against the file schema on its own as it
 * is loaded (#47 N2): one the schema refuses (stored under an older rule, or
 * by a bug) ends the page before it, or, first on the page, answers
 * "unexportable" with a skip cursor, so it can never turn every page into an error.
 */
export async function buildHistoryExport(
  db: ExportDb,
  userId: string,
  options: {
    before?: ExportCursor | null;
    until?: ExportCursor | null;
    asOf?: Date | null;
    now?: Date;
    limits?: Partial<ExportLimits>;
  } = {},
): Promise<HistoryExportResult> {
  const limits = { ...EXPORT_LIMITS, ...options.limits };
  const until = options.until ?? null;
  const user = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { username: true } });
  const instanceId = await getInstanceId(db);

  const header = fileHeader(user.username, instanceId, options.now ?? new Date());
  const sessions: ExportSession[] = [];
  // The file is the header with the sessions inside "[]", comma-separated.
  let bytes = jsonBytes({ ...header, sessions: [] });
  let sheets = 0;
  let revisions = 0;
  let critiques = 0;
  let last: ExportCursor | null = null;
  let next: string | null = null;
  const changed = { ok: false, kind: "changed", error: EXPORT_CHANGED } as const;

  const walk: Walk = {
    userId,
    instanceId,
    username: user.username,
    exportedAt: header.exportedAt,
    before: options.before ?? null,
    asOf: options.asOf ?? null,
  };
  for await (const candidate of candidates(db, walk)) {
    // Past the page /history/export showed: it ends here.
    if (until && comesAfter(candidate.cursor, until)) {
      next = formatExportCursor(until);
      break;
    }
    // A page full on sessions ends before the next one is loaded.
    if (sessions.length >= limits.sessions) {
      if (until) return changed;
      next = formatExportCursor(last!);
      break;
    }
    const session = await candidate.load();
    // Gone, or no longer a participant, since the list was read.
    if (!session) continue;
    // An imported session alone through the importer's schema (#47 N2): an
    // archive is untrusted and was stored under whatever rules held then. A
    // live room failing it is a bug, left to the whole-file check below.
    const valid = candidate.cursor.phase === "live" || historyExportSchema.safeParse({ ...header, sessions: [session] }).success;
    const s = session.entries.flatMap((e) => e.sheets);
    const cost = {
      sheets: s.length,
      revisions: s.reduce((n, sh) => n + sh.revisions.length, 0),
      critiques: s.reduce((n, sh) => n + sh.critiques.length, 0),
      bytes: jsonBytes(session) + (sessions.length > 0 ? 1 : 0),
    };
    const fits =
      sheets + cost.sheets <= limits.sheets &&
      revisions + cost.revisions <= limits.revisions &&
      critiques + cost.critiques <= limits.critiques &&
      bytes + cost.bytes <= limits.bytes;
    if (!valid || !fits) {
      if (until) return changed;
      if (sessions.length === 0) {
        const skip = formatExportCursor(candidate.cursor);
        return valid
          ? { ok: false, kind: "too-large", error: EXPORT_TOO_LARGE, skip }
          : { ok: false, kind: "unexportable", error: EXPORT_UNEXPORTABLE, skip };
      }
      next = formatExportCursor(last!);
      break;
    }
    sessions.push(session);
    sheets += cost.sheets;
    revisions += cost.revisions;
    critiques += cost.critiques;
    bytes += cost.bytes;
    last = candidate.cursor;
  }

  const data: HistoryExport = { ...header, sessions };
  // The importer's own check: never hand out a file it would refuse.
  if (!historyExportSchema.safeParse(data).success) return { ok: false, kind: "invalid", error: EXPORT_INVALID };
  const json = JSON.stringify(data);
  // The running count is exact; this only guards it.
  if (Buffer.byteLength(json, "utf8") > limits.bytes) return { ok: false, kind: "invalid", error: EXPORT_INVALID };
  return { ok: true, data, json, next, last: last ? formatExportCursor(last) : null };
}

/** A file's header around its sessions, as buildHistoryExport writes it. */
function fileHeader(username: string, instanceId: string, now: Date) {
  return {
    format: HISTORY_FORMAT,
    version: HISTORY_FORMAT_VERSION,
    exportedAt: now.toISOString(),
    exporter: { username },
    source: { instanceId },
  } as const;
}

/** The bytes `value` takes as JSON in a file (UTF-8). */
export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** "[]": the bytes of a sheet's critiques when it has none. */
export const EMPTY_LIST_BYTES = 2;

/**
 * The most one session may take in a file (#47 byte bound): one file's cap
 * less the largest header, whose exporter name is V1_USERNAME_MAX characters
 * of 4 bytes each (usernames are ASCII today; this holds whatever they
 * become), and whose instance id and date have fixed lengths. A session
 * within it fits a page alone, so it never answers too-large on bytes. The
 * import keeps every session it writes or refreshes within it, since PR #49
 * (src/lib/rooms/import.ts). A row stored before PR #49 was never measured
 * and may already be over: a refresh measures it first and skips it if so,
 * and it stays too-large on export, with its skip link.
 */
export const SESSION_MAX_BYTES =
  HISTORY_FILE_MAX_BYTES -
  jsonBytes({ ...fileHeader(String.fromCodePoint(0x10ffff).repeat(V1_USERNAME_MAX), "0".repeat(32), new Date(0)), sessions: [] });

/**
 * Whether `c` comes after `bound` in the walk's order: live rooms before
 * imported sessions, each newest first, ties by id descending (the same order
 * the candidates are read in, so `until` is inclusive).
 */
export function comesAfter(c: ExportCursor, bound: ExportCursor): boolean {
  if (c.phase !== bound.phase) return c.phase === "archive";
  const dt = c.at.getTime() - bound.at.getTime();
  if (dt !== 0) return dt < 0;
  return c.id < bound.id;
}

/** Rows per id query while walking the candidates. */
const BATCH = 50;

type Candidate = { cursor: ExportCursor; load(): Promise<ExportSession | null> };
type Walk = {
  userId: string;
  instanceId: string;
  username: string;
  /** The file's exportedAt: a live CLOSED room's `critiquesAsOf`. */
  exportedAt: string;
  before: ExportCursor | null;
  asOf: Date | null;
};

/**
 * The imported sessions the export takes for `userId`: theirs, with a sheet
 * of theirs, imported by `asOf` when a snapshot is set.
 */
function archiveWhere(userId: string, asOf: Date | null) {
  return {
    userId,
    entries: { some: { sheets: { some: { isMine: true } } } },
    ...(asOf ? { importedAt: { lte: asOf } } : {}),
  };
}

/**
 * The user's exportable sessions, newest first: live rooms, then imported
 * ones, from `before`, within the `asOf` snapshot. Cursors are comparison
 * bounds only, always beside the `userId` scope.
 */
async function* candidates(db: ExportDb, w: Walk): AsyncGenerator<Candidate> {
  if (w.before === null || w.before.phase === "live") {
    let after = w.before;
    for (;;) {
      const rooms = await db.room.findMany({
        where: { ...liveRoomWhere(w.userId, w.asOf), ...olderThan("createdAt", after) },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: BATCH,
        select: { id: true, createdAt: true, closedAt: true, terminatedAt: true, status: true },
      });
      // The same key as one of this user's imported sessions: the equivalence
      // rule (./equivalence.ts) decides which copy the file holds; a
      // TERMINATED room loses to a CLOSED archive.
      const archived = new Map(
        rooms.length === 0
          ? []
          : (
              await db.archivedSession.findMany({
                where: { ...archiveWhere(w.userId, w.asOf), sourceInstanceId: w.instanceId, sourceRoomId: { in: rooms.map((r) => r.id) } },
                select: { sourceRoomId: true, status: true },
              })
            ).map((a) => [a.sourceRoomId, a.status]),
      );
      for (const room of rooms) {
        const archiveStatus = archived.get(room.id);
        if (archiveStatus !== undefined && !liveCopyWins(room.status, archiveStatus)) continue;
        yield {
          cursor: { phase: "live", at: room.createdAt, id: room.id },
          load: () => liveSession(db, room, w),
        };
      }
      if (rooms.length < BATCH) break;
      const tail = rooms[rooms.length - 1];
      after = { phase: "live", at: tail.createdAt, id: tail.id };
    }
  }
  let after = w.before?.phase === "archive" ? w.before : null;
  for (;;) {
    const archives = await db.archivedSession.findMany({
      where: { ...archiveWhere(w.userId, w.asOf), ...olderThan("importedAt", after) },
      orderBy: [{ importedAt: "desc" }, { id: "desc" }],
      take: BATCH,
      select: { id: true, importedAt: true, sourceInstanceId: true, sourceRoomId: true, status: true },
    });
    // An archive of a room this export also takes live (same key): the
    // equivalence rule keeps exactly one copy (the live room on equal status,
    // else the CLOSED one), since two copies of one key would fail the file's
    // own duplicate check.
    const own = archives.filter((a) => a.sourceInstanceId === w.instanceId).map((a) => a.sourceRoomId);
    const live = await liveCopies(db, w.userId, own, w.asOf);
    for (const a of archives) {
      const liveStatus = a.sourceInstanceId === w.instanceId ? live.get(a.sourceRoomId) : undefined;
      if (liveStatus !== undefined && liveCopyWins(liveStatus, a.status)) continue;
      yield {
        cursor: { phase: "archive", at: a.importedAt, id: a.id },
        load: async () => {
          // One session at a time: never one nested read of the whole archive.
          const row = await db.archivedSession.findFirst({ where: { id: a.id, userId: w.userId }, select: ARCHIVE_SELECT });
          return row ? archiveSession(row) : null;
        },
      };
    }
    if (archives.length < BATCH) break;
    const tail = archives[archives.length - 1];
    after = { phase: "archive", at: tail.importedAt, id: tail.id };
  }
}

function olderThan<K extends "createdAt" | "importedAt">(key: K, cursor: ExportCursor | null) {
  if (cursor === null) return {};
  return { OR: [{ [key]: { lt: cursor.at } }, { [key]: cursor.at, id: { lt: cursor.id } }] } as Record<string, unknown>;
}

async function liveSession(
  db: ExportDb,
  room: { id: string; closedAt: Date | null; terminatedAt: Date | null },
  w: Walk,
): Promise<ExportSession | null> {
  // Every critique the user could see (canViewCritiques: a CLOSED room's
  // FINALIZED entries; none in a TERMINATED room), read as this page is built.
  const view = await getRoomView(db, room.id, w.userId, { allCritiques: true });
  if (!view) return null;
  return {
    sourceInstanceId: w.instanceId,
    sourceRoomId: view.id,
    title: view.title,
    status: view.status as ExportSession["status"],
    isSolo: view.isSolo,
    headName: view.headName,
    exportedBy: w.username,
    // The time the room finished: closeRoom's closedAt, or terminatedAt.
    closedAt: iso(room.closedAt ?? room.terminatedAt),
    // When these critiques were read: this export (D4, #47). A TERMINATED room carries none.
    critiquesAsOf: view.status === ROOM_STATUS.CLOSED ? w.exportedAt : null,
    entries: view.entries.map((entry) => ({
      position: entry.position,
      label: entry.label,
      notes: entry.notes,
      style: { id: entry.style.id, name: entry.style.name },
      status: entry.status as ExportSession["entries"][number]["status"],
      consensus: entry.consensus ? { score: entry.consensus.score, summary: entry.consensus.summary } : null,
      place: entry.place,
      sheets: entry.sheets.map((sheet) => ({
        author: sheet.author,
        isMine: sheet.isMine,
        submittedAt: iso(sheet.submittedAt),
        updatedAt: sheet.updatedAt.toISOString(),
        content: fileContent(sheet.content),
        revisions: sheet.revisions.map((r) => ({
          revision: r.revision,
          createdAt: r.createdAt.toISOString(),
          content: fileContent(r.content) as ExportSheetFinal,
        })),
        // Viewer's own first, then join order, as the entry page lists them.
        critiques: (sheet.critiques?.items ?? []).map((c) => ({
          author: c.author,
          isMine: c.isMine,
          updatedAt: c.updatedAt.toISOString(),
          notes: fileNotes(c.notes),
        })),
      })),
    })),
  };
}

type ExportSheetFinal = ExportSession["entries"][number]["sheets"][number]["revisions"][number]["content"];

/** The stored note columns → the file's notes, field by field. */
function fileNotes(n: CritiqueNotes): ExportCritique["notes"] {
  return {
    aroma: n.aromaNote,
    appearance: n.appearanceNote,
    flavor: n.flavorNote,
    mouthfeel: n.mouthfeelNote,
    overall: n.overallNote,
    general: n.generalNote,
  };
}

function iso(date: Date | null): string | null {
  return date === null ? null : date.toISOString();
}

/**
 * Stored keys → the file's list, in v1 order, against the FROZEN v1 list (not
 * the live one): a key retired from the app still round-trips through
 * imports and re-exports.
 */
function v1Descriptors(stored: string): string[] {
  const picked = new Set(stored.split(","));
  return V1_DESCRIPTOR_KEYS.filter((k) => picked.has(k));
}

/** Stored content → the file's content: descriptors as an allowlisted key list. */
function fileContent(c: SheetContent): ExportContent {
  return {
    aromaScore: c.aromaScore,
    aromaComment: c.aromaComment,
    appearanceScore: c.appearanceScore,
    appearanceComment: c.appearanceComment,
    flavorScore: c.flavorScore,
    flavorComment: c.flavorComment,
    mouthfeelScore: c.mouthfeelScore,
    mouthfeelComment: c.mouthfeelComment,
    overallScore: c.overallScore,
    overallComment: c.overallComment,
    descriptors: v1Descriptors(c.descriptors),
    total: c.total,
  };
}

const CONTENT_SELECT = {
  aromaScore: true,
  aromaComment: true,
  appearanceScore: true,
  appearanceComment: true,
  flavorScore: true,
  flavorComment: true,
  mouthfeelScore: true,
  mouthfeelComment: true,
  overallScore: true,
  overallComment: true,
  descriptors: true,
  total: true,
} as const;

/** What archiveSession reads of an imported session (one session at a time). */
export const ARCHIVE_SELECT = {
  sourceInstanceId: true,
  sourceRoomId: true,
  title: true,
  status: true,
  isSolo: true,
  headName: true,
  exporterUsername: true,
  closedAt: true,
  critiquesAsOf: true,
  entries: {
    orderBy: { position: "asc" },
    select: {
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
          ...CONTENT_SELECT,
          author: true,
          isMine: true,
          submittedAt: true,
          updatedAt: true,
          revisions: { orderBy: { revision: "asc" }, select: { ...CONTENT_SELECT, revision: true, createdAt: true } },
          critiques: {
            orderBy: { ordinal: "asc" },
            select: {
              author: true,
              isMine: true,
              updatedAt: true,
              aromaNote: true,
              appearanceNote: true,
              flavorNote: true,
              mouthfeelNote: true,
              overallNote: true,
              generalNote: true,
            },
          },
        },
      },
    },
  },
} as const satisfies Prisma.ArchivedSessionSelect;

export type ArchiveRow = Prisma.ArchivedSessionGetPayload<{ select: typeof ARCHIVE_SELECT }>;
export type ArchiveCritiqueRow = ArchiveRow["entries"][number]["sheets"][number]["critiques"][number];

/** An archived session, back in file form under its original key. */
export function archiveSession(a: ArchiveRow): ExportSession {
  return {
    sourceInstanceId: a.sourceInstanceId,
    sourceRoomId: a.sourceRoomId,
    title: a.title,
    status: a.status as ExportSession["status"],
    isSolo: a.isSolo,
    headName: a.headName,
    exportedBy: a.exporterUsername,
    closedAt: iso(a.closedAt),
    // The source server's stamp, as stored: one session key, one clock (D4, #47).
    critiquesAsOf: iso(a.critiquesAsOf),
    entries: a.entries.map((e) => ({
      position: e.position,
      label: e.label,
      notes: e.notes,
      style: { id: e.styleId, name: e.styleName },
      status: e.status as ExportSession["entries"][number]["status"],
      consensus: e.consensusScore === null ? null : { score: e.consensusScore, summary: e.consensusSummary },
      place: e.place,
      sheets: e.sheets.map((s) => ({
        author: s.author,
        isMine: s.isMine,
        submittedAt: iso(s.submittedAt),
        updatedAt: s.updatedAt.toISOString(),
        content: fileContent(s),
        revisions: s.revisions.map((r) => ({
          revision: r.revision,
          createdAt: r.createdAt.toISOString(),
          content: fileContent(r) as ExportSheetFinal,
        })),
        critiques: archiveCritiques(s.critiques),
      })),
    })),
  };
}

/** An archived sheet's critiques in file form, in their stored order. */
export function archiveCritiques(list: ArchiveCritiqueRow[]): ExportCritique[] {
  return list.map((c) => ({
    author: c.author,
    isMine: c.isMine,
    updatedAt: c.updatedAt.toISOString(),
    notes: fileNotes(c),
  }));
}

/**
 * An archived session's size in a file, in the parts the archive stores (#47
 * byte bound): `critiqueBytes`, each sheet's critiques array (by entry, then
 * sheet, in `a`'s order), and `exportBytes`, the rest (the session with every
 * critiques array empty). JSON.stringify writes each part verbatim inside the
 * whole, so `total` is exactly exportBytes + Σ(critiqueBytes − 2), and a
 * refresh can move it by arithmetic on the stored numbers alone. The stored
 * sizes are in the current file version: a format change that alters what
 * archiveSession writes must re-measure both columns for every stored row
 * (invariants/rooms/history.md).
 */
export function archiveSessionBytes(a: ArchiveRow): { total: number; exportBytes: number; critiqueBytes: number[][] } {
  const session = archiveSession(a);
  const critiqueBytes = session.entries.map((e) => e.sheets.map((sh) => jsonBytes(sh.critiques)));
  const total = jsonBytes(session);
  const critiqueParts = critiqueBytes.flat().reduce((n, b) => n + b - EMPTY_LIST_BYTES, 0);
  return { total, exportBytes: total - critiqueParts, critiqueBytes };
}
