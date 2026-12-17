// Fixtures for history export files (#36; version 2 since #47). Not a test file.
import type {
  ExportCritique,
  ExportEntry,
  ExportSession,
  ExportSheet,
  HistoryExport,
  HistoryExportV1,
} from "@/lib/rooms/export-format";

export const SOURCE_INSTANCE = "a".repeat(32);

const T0 = Date.UTC(2026, 9, 1);
export const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

/** Content totalling 34 (8/2/14/3/7), with optional overrides. */
export function content(overrides: Partial<ExportSheet["content"]> = {}): ExportSheet["content"] {
  return {
    aromaScore: 8,
    aromaComment: "",
    appearanceScore: 2,
    appearanceComment: "",
    flavorScore: 14,
    flavorComment: "",
    mouthfeelScore: 3,
    mouthfeelComment: "",
    overallScore: 7,
    overallComment: "",
    descriptors: [],
    total: 34,
    ...overrides,
  };
}

/** Content whose flavor score absorbs the difference from 34, so `total` is right. */
export function contentWithTotal(total: number): ExportSheet["revisions"][number]["content"] {
  return content({ flavorScore: 14 + (total - 34), total }) as ExportSheet["revisions"][number]["content"];
}

/**
 * A submitted sheet. `revisions` is a count of identical revisions (34 each),
 * or `totals` lists each revision's total (the sheet's own content is the
 * last). `updatedMinute` sets updatedAt apart from submittedAt. `critiques`
 * (#47) are the sheet's, in file order.
 */
export function fileSheet(
  author: string,
  isMine: boolean,
  options: { revisions?: number; totals?: number[]; minute?: number; updatedMinute?: number; critiques?: ExportCritique[] } = {},
): ExportSheet {
  const minute = options.minute ?? 0;
  const totals = options.totals ?? Array.from({ length: options.revisions ?? 1 }, () => 34);
  return {
    author,
    isMine,
    submittedAt: at(minute),
    updatedAt: at(options.updatedMinute ?? minute),
    content: contentWithTotal(totals.at(-1)!),
    revisions: totals.map((total, i) => ({ revision: i + 1, createdAt: at(minute + i), content: contentWithTotal(total) })),
    critiques: options.critiques ?? [],
  };
}

/** The exporter's own draft: no revisions, the given null scores. */
export function fileDraft(author = "me", minute = 0): ExportSheet {
  return {
    author,
    isMine: true,
    submittedAt: null,
    updatedAt: at(minute),
    content: content({ aromaScore: null, overallScore: null, total: 19 }),
    revisions: [],
    critiques: [],
  };
}

/** A critique (#47): only the general note set unless `notes` says otherwise. */
export function fileCritique(
  author: string,
  isMine = false,
  options: { minute?: number; notes?: Partial<ExportCritique["notes"]> } = {},
): ExportCritique {
  return {
    author,
    isMine,
    updatedAt: at(options.minute ?? 200),
    notes: {
      aroma: "",
      appearance: "",
      flavor: "",
      mouthfeel: "",
      overall: "",
      general: `${author}의 총평`,
      ...options.notes,
    },
  };
}

export function fileEntry(position: number, sheets: ExportSheet[], overrides: Partial<ExportEntry> = {}): ExportEntry {
  return {
    position,
    label: `출품 ${position}`,
    notes: null,
    style: { id: "21A", name: "American IPA" },
    status: "FINALIZED",
    consensus: null,
    place: null,
    sheets,
    ...overrides,
  };
}

/** A CLOSED session with no critiques and no `critiquesAsOf` (both valid in v2). */
export function fileSession(roomId: string, overrides: Partial<ExportSession> = {}): ExportSession {
  return {
    sourceInstanceId: SOURCE_INSTANCE,
    sourceRoomId: roomId,
    title: `세션 ${roomId}`,
    status: "CLOSED",
    isSolo: false,
    headName: "headjudge",
    exportedBy: "me",
    closedAt: at(100),
    critiquesAsOf: null,
    entries: [fileEntry(1, [fileSheet("me", true), fileSheet("other", false)])],
    ...overrides,
  };
}

export function historyFile(sessions: ExportSession[], overrides: Partial<HistoryExport> = {}): HistoryExport {
  return {
    format: "bjcp-history",
    version: 2,
    exportedAt: at(1000),
    exporter: { username: "me" },
    source: { instanceId: SOURCE_INSTANCE },
    sessions,
    ...overrides,
  };
}

/** The same file as a clone before #47 wrote it: version 1, no critiques, no critiquesAsOf. */
export function asV1(file: HistoryExport): HistoryExportV1 {
  return {
    ...file,
    version: 1,
    sessions: file.sessions.map((s) => {
      const session = omit(s, "critiquesAsOf");
      return { ...session, entries: session.entries.map((entry) => ({ ...entry, sheets: entry.sheets.map((sh) => omit(sh, "critiques")) })) };
    }),
  };
}

/** A shallow copy of `value` without `key`. */
function omit<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

/** `n` minimal sessions (one entry, one own sheet each). */
export function manySessions(n: number): ExportSession[] {
  return Array.from({ length: n }, (_, i) =>
    fileSession(`room${i}`, { entries: [fileEntry(1, [fileSheet("me", true, { minute: i })])] }),
  );
}
