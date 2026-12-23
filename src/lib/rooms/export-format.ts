import { z } from "zod";
import { draftTotal, SECTIONS, type Section } from "@/lib/judging/scoring";
import { HISTORY_FILE_MAX_BYTES } from "@/lib/rooms/history-limits";
import { ENTRY_STATUS, ROOM_STATUS } from "@/lib/rooms/status";
import { canViewCritiques, canViewSheet, visibleEntryResults } from "@/lib/rooms/visibility";
import { cleanUserText, codePointLength, hasVisibleText } from "@/lib/text";

// The history export file (#36): version 2 since #47 (critiques), plus the
// frozen version 1. One strict zod schema per version, shared by the exporter
// (src/lib/rooms/export.ts, which checks its own output against the latest)
// and the importer (src/lib/rooms/import.ts, one reader per version). A file
// is untrusted input: every object is strict, every text field is re-cleaned
// with cleanUserText and capped, totals are recomputed, and the visibility
// rules (canViewSheet, visibleEntryResults, canViewCritiques) are re-checked,
// so an imported archive can never hold more than a participant could have seen.
//
// The limits are FROZEN literals (V1_*, V2_* and the per-file caps), not the
// app's live constants: two clones on different commits must still read each
// other's files. A live cap that grows past its literal (or a new descriptor
// key) is a format change: bump HISTORY_FORMAT_VERSION or widen a version
// deliberately. export-format.test.ts fails when that happens.

export const HISTORY_FORMAT = "bjcp-history";
/** The version the exporter writes. Older versions keep their readers (HISTORY_READERS). */
export const HISTORY_FORMAT_VERSION = 2;
export { HISTORY_FILE_MAX_BYTES };

export const V1_USERNAME_MAX = 20;
export const V1_ROOM_TITLE_MAX = 60;
export const V1_ENTRY_LABEL_MAX = 60;
export const V1_ENTRY_NOTES_MAX = 200;
export const V1_COMMENT_MAX = 1000;
export const V1_SUMMARY_MAX = 500;
export const V1_MAX_ENTRIES = 20;
export const V1_MAX_PARTICIPANTS = 12;
export const V1_MAX_REVISIONS = 20;
/** The scoresheet's section points (the structure itself; must equal SECTION_MAX). */
export const V1_SECTION_MAX: Readonly<Record<Section, number>> = { aroma: 12, appearance: 3, flavor: 20, mouthfeel: 5, overall: 10 };
export const V1_CONSENSUS_MIN = 13;
export const V1_CONSENSUS_MAX = 50;
export const V1_DESCRIPTOR_KEYS: readonly string[] = [
  "bready", "caramel", "roasty", "citrusHop", "tropicalHop", "piney", "floral", "bananaClove", "stoneFruit",
  "crisp", "rich", "lively", "flat", "boozy", "butterPopcorn", "cannedCorn", "unripeApple", "staleCardboard",
  "bandAid", "nailPolish", "skunk", "unwantedSour", "harshBitter", "watery", "cloying",
];
/** v2 (#47): each critique note, in code points (the live NOTE_MAX must fit). */
export const V2_NOTE_MAX = 1000;

/** Sessions in one file (one export page). */
export const MAX_SESSIONS = 200;
/** Sheets and revisions in one file (one export page). */
export const MAX_TOTAL_SHEETS = 2000;
export const MAX_TOTAL_REVISIONS = 10_000;
/** Critiques in one file (one export page; v2). */
export const MAX_TOTAL_CRITIQUES = 10_000;
/**
 * What one user's imported archive may hold in all, counted inside the import
 * transaction. Sized by the account-deletion cascade with every bound full
 * (measured, #47), against deleteUserAccount's 10 s timeout (decisions.md
 * "Per-user archive row bound", whose #47 annotation is in
 * decisions-archive.md).
 */
export const MAX_ARCHIVED_SESSIONS = 200;
export const MAX_ARCHIVED_SHEETS = 10_000;
export const MAX_ARCHIVED_REVISIONS = 50_000;
export const MAX_ARCHIVED_CRITIQUES = 50_000;
/** A style name from another server's reference data (ours are at most about 40). */
export const STYLE_NAME_MAX = 100;

const USERNAME_MAX = V1_USERNAME_MAX;
const COMMENT_MAX = V1_COMMENT_MAX;
const SUMMARY_MAX = V1_SUMMARY_MAX;
const MAX_ENTRIES = V1_MAX_ENTRIES;
const MAX_PARTICIPANTS = V1_MAX_PARTICIPANTS;
const MAX_REVISIONS = V1_MAX_REVISIONS;
const ROOM_TITLE_MAX = V1_ROOM_TITLE_MAX;
const ENTRY_LABEL_MAX = V1_ENTRY_LABEL_MAX;
const ENTRY_NOTES_MAX = V1_ENTRY_NOTES_MAX;
const CONSENSUS_MIN = V1_CONSENSUS_MIN;
const CONSENSUS_MAX = V1_CONSENSUS_MAX;
const DESCRIPTOR_KEYS = V1_DESCRIPTOR_KEYS;

const STYLE_ID = /^[0-9]{1,2}[A-Z]$/;
/** 32 hex characters, as the migration seeds InstanceMeta. */
const INSTANCE_ID = /^[0-9a-f]{32}$/;
/** A room id on the source server (a cuid there); only ever compared, never used to look anything up. */
const SOURCE_ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Free text from the file: cleaned like a form field, then capped in code points. */
function text(max: number, options: { multiline?: boolean; required?: boolean } = {}) {
  return z
    .string()
    .transform((s) => cleanUserText(s, { multiline: options.multiline }))
    .refine((s) => codePointLength(s) <= max)
    .refine((s) => !options.required || hasVisibleText(s));
}

/** A display name (a username or "탈퇴한 사용자"); never linked to an account. */
const name = text(USERNAME_MAX, { required: true });
const date = z.iso.datetime();
const comment = text(COMMENT_MAX, { multiline: true });

const allowedDescriptors = new Set(DESCRIPTOR_KEYS);
const descriptors = z
  .array(z.string())
  .max(DESCRIPTOR_KEYS.length)
  .refine((keys) => keys.every((k) => allowedDescriptors.has(k)) && new Set(keys).size === keys.length);

function score(section: Section) {
  return z.number().int().min(0).max(V1_SECTION_MAX[section]);
}

/** Every score present: a submitted sheet's content, and every revision. */
const finalContent = z
  .strictObject({
    aromaScore: score("aroma"),
    aromaComment: comment,
    appearanceScore: score("appearance"),
    appearanceComment: comment,
    flavorScore: score("flavor"),
    flavorComment: comment,
    mouthfeelScore: score("mouthfeel"),
    mouthfeelComment: comment,
    overallScore: score("overall"),
    overallComment: comment,
    descriptors,
    total: z.number().int(),
  })
  .refine((c) => c.total === sumOf(c));

/** A sheet's live content: a draft may leave a score blank (null). */
const sheetContent = z
  .strictObject({
    aromaScore: score("aroma").nullable(),
    aromaComment: comment,
    appearanceScore: score("appearance").nullable(),
    appearanceComment: comment,
    flavorScore: score("flavor").nullable(),
    flavorComment: comment,
    mouthfeelScore: score("mouthfeel").nullable(),
    mouthfeelComment: comment,
    overallScore: score("overall").nullable(),
    overallComment: comment,
    descriptors,
    total: z.number().int(),
  })
  .refine((c) => c.total === sumOf(c));

/** The server-side total of the scores (draftTotal; NaN, never a match, for an out-of-range score). */
function sumOf(c: Record<`${Section}Score`, number | null>): number {
  try {
    return draftTotal(Object.fromEntries(SECTIONS.map((s) => [s, c[`${s}Score`]])) as Record<Section, number | null>);
  } catch {
    return Number.NaN;
  }
}

const revision = z.strictObject({
  revision: z.number().int().min(1).max(MAX_REVISIONS),
  createdAt: date,
  content: finalContent,
});

/** A critique note (v2): cleaned like the form field, capped, and invisible-only text is "". */
const note = z
  .string()
  .transform((s) => cleanUserText(s, { multiline: true }))
  .refine((s) => codePointLength(s) <= V2_NOTE_MAX)
  .transform((s) => (hasVisibleText(s) ? s : ""));

/**
 * A critique of a sheet (v2, #47): its author's display name, whether the
 * exporter wrote it, when it was last saved, and the six notes. No critique,
 * participant, user or sheet id. An all-empty critique doesn't exist (saving
 * one deletes it), so at least one note must be visible.
 */
const critique = z
  .strictObject({
    author: name,
    isMine: z.boolean(),
    updatedAt: date,
    notes: z.strictObject({ aroma: note, appearance: note, flavor: note, mouthfeel: note, overall: note, general: note }),
  })
  .refine((c) => Object.values(c.notes).some((n) => n !== ""));

// Each object below is built per version from a shared shape plus that
// version's own fields. Its rules are plain functions returning issue
// messages, so v1 stays exactly as it shipped while v2 only adds to it.

type Issues = string[];
type Ctx = { addIssue(issue: { code: "custom"; message: string }): void };
function report(ctx: Ctx, issues: Issues): void {
  for (const message of issues) ctx.addIssue({ code: "custom", message });
}

const sheetShape = {
  author: name,
  isMine: z.boolean(),
  submittedAt: date.nullable(),
  updatedAt: date,
  content: sheetContent,
  revisions: z.array(revision).max(MAX_REVISIONS),
};

function sheetIssues(s: {
  isMine: boolean;
  submittedAt: string | null;
  content: Record<`${Section}Score`, number | null>;
  revisions: { revision: number }[];
}): Issues {
  const issues: Issues = [];
  // Revisions run 1..n, oldest first.
  if (!s.revisions.every((r, i) => r.revision === i + 1)) issues.push("revisions");
  if (s.submittedAt === null) {
    // A draft has no revisions, and only the exporter's own draft is ever visible.
    if (s.revisions.length > 0 || !s.isMine) issues.push("draft");
  } else if (SECTIONS.some((sec) => s.content[`${sec}Score`] === null)) {
    issues.push("submitted");
  }
  return issues;
}

/** v2: critiques only on a submitted sheet, one per author, at most one by the exporter. */
function sheetCritiqueIssues(s: { submittedAt: string | null; critiques: { author: string; isMine: boolean }[] }): Issues {
  const issues: Issues = [];
  if (s.critiques.length > 0 && s.submittedAt === null) issues.push("critique on a draft");
  if (new Set(s.critiques.map((c) => c.author)).size !== s.critiques.length) issues.push("critique authors");
  if (s.critiques.filter((c) => c.isMine).length > 1) issues.push("critique isMine");
  return issues;
}

const sheetV1 = z.strictObject(sheetShape).superRefine((s, ctx) => report(ctx, sheetIssues(s)));
const sheetV2 = z
  .strictObject({ ...sheetShape, critiques: z.array(critique).max(MAX_PARTICIPANTS) })
  .superRefine((s, ctx) => report(ctx, [...sheetIssues(s), ...sheetCritiqueIssues(s)]));

const entryShape = {
  position: z.number().int().min(1).max(MAX_ENTRIES),
  label: text(ENTRY_LABEL_MAX, { required: true }),
  notes: text(ENTRY_NOTES_MAX, { multiline: true })
    .nullable()
    .transform((s) => (s !== null && hasVisibleText(s) ? s : null)),
  style: z.strictObject({ id: z.string().regex(STYLE_ID), name: text(STYLE_NAME_MAX, { required: true }) }),
  status: z.enum([ENTRY_STATUS.PENDING, ENTRY_STATUS.JUDGING, ENTRY_STATUS.REVEALED, ENTRY_STATUS.FINALIZED]),
  consensus: z
    .strictObject({
      score: z.number().int().min(CONSENSUS_MIN).max(CONSENSUS_MAX),
      summary: text(SUMMARY_MAX, { multiline: true })
        .nullable()
        .transform((s) => (s !== null && hasVisibleText(s) ? s : null)),
    })
    .nullable(),
  place: z.number().int().min(1).max(MAX_ENTRIES).nullable(),
};

function entryIssues(e: { sheets: { author: string; isMine: boolean }[] }): Issues {
  const issues: Issues = [];
  if (e.sheets.filter((s) => s.isMine).length > 1) issues.push("isMine");
  if (new Set(e.sheets.map((s) => s.author)).size !== e.sheets.length) issues.push("authors");
  return issues;
}

const entryV1 = z
  .strictObject({ ...entryShape, sheets: z.array(sheetV1).max(MAX_PARTICIPANTS) })
  .superRefine((e, ctx) => report(ctx, entryIssues(e)));
const entryV2 = z
  .strictObject({ ...entryShape, sheets: z.array(sheetV2).max(MAX_PARTICIPANTS) })
  .superRefine((e, ctx) => report(ctx, entryIssues(e)));

const sessionShape = {
  sourceInstanceId: z.string().regex(INSTANCE_ID),
  sourceRoomId: z.string().regex(SOURCE_ROOM_ID),
  title: text(ROOM_TITLE_MAX, { required: true }),
  status: z.enum([ROOM_STATUS.CLOSED, ROOM_STATUS.TERMINATED]),
  isSolo: z.boolean(),
  headName: name,
  /** Who exported this session first (kept across re-exports, so the "원래 아이디" label survives A → B → C). */
  exportedBy: name,
  closedAt: date.nullable(),
};

function sessionIssues(s: {
  status: string;
  entries: {
    position: number;
    status: string;
    consensus: { score: number; summary: string | null } | null;
    place: number | null;
    sheets: { author: string; isMine: boolean }[];
  }[];
}): Issues {
  const issues: Issues = [];
  const positions = s.entries.map((e) => e.position);
  if (new Set(positions).size !== positions.length) issues.push("positions");
  const places = s.entries.flatMap((e) => (e.place === null ? [] : [e.place]));
  if (new Set(places).size !== places.length) issues.push("places");
  for (const e of s.entries) {
    // The visibility rules, re-checked on input: results only where
    // visibleEntryResults would show them (a FINALIZED entry outside a
    // TERMINATED room), and only sheets canViewSheet lets the exporter see.
    const allowed = visibleEntryResults(s.status, {
      status: e.status,
      consensusScore: e.consensus?.score ?? null,
      consensusSummary: e.consensus?.summary ?? null,
      place: e.place,
    });
    if ((e.consensus !== null && allowed.consensus === null) || (e.place !== null && allowed.place === null)) {
      issues.push("results");
    }
    const visible = e.sheets.every((sh) =>
      canViewSheet({
        roomStatus: s.status,
        entryStatus: e.status,
        viewerUserId: "exporter",
        authorUserId: sh.isMine ? "exporter" : `other:${sh.author}`,
      }),
    );
    if (!visible) issues.push("visibility");
  }
  return issues;
}

/**
 * v2: critiques only where canViewCritiques lets every participant see them
 * (so never in a TERMINATED session), and `critiquesAsOf` set when the
 * session can carry them: null for a TERMINATED session, never null beside a
 * critique (the archive page shows when its critiques were read).
 */
function sessionCritiqueIssues(s: {
  status: string;
  critiquesAsOf: string | null;
  entries: { status: string; sheets: { critiques: unknown[] }[] }[];
}): Issues {
  const issues: Issues = [];
  if (s.status === ROOM_STATUS.TERMINATED && s.critiquesAsOf !== null) issues.push("critiquesAsOf");
  for (const e of s.entries) {
    if (!e.sheets.some((sh) => sh.critiques.length > 0)) continue;
    if (!canViewCritiques(s.status, e.status)) issues.push("critique visibility");
    if (s.critiquesAsOf === null) issues.push("critiques without critiquesAsOf");
  }
  return issues;
}

const sessionV1 = z
  .strictObject({ ...sessionShape, entries: z.array(entryV1).max(MAX_ENTRIES) })
  .superRefine((s, ctx) => report(ctx, sessionIssues(s)));
const sessionV2 = z
  .strictObject({
    ...sessionShape,
    /**
     * When the source server read this session's critiques: the export's
     * exportedAt for a live room, the stored value for a re-exported archive
     * (one session key, one clock). A newer one refreshes the critiques on
     * import. Not compared with exportedAt (see fileCritiqueIssues).
     */
    critiquesAsOf: date.nullable(),
    entries: z.array(entryV2).max(MAX_ENTRIES),
  })
  .superRefine((s, ctx) => report(ctx, [...sessionIssues(s), ...sessionCritiqueIssues(s)]));

const fileShape = {
  format: z.literal(HISTORY_FORMAT),
  exportedAt: date,
  exporter: z.strictObject({ username: name }),
  source: z.strictObject({ instanceId: z.string().regex(INSTANCE_ID) }),
};

function fileIssues(file: {
  sessions: { sourceInstanceId: string; sourceRoomId: string; entries: { sheets: { revisions: unknown[] }[] }[] }[];
}): Issues {
  const issues: Issues = [];
  const keys = file.sessions.map((s) => `${s.sourceInstanceId}/${s.sourceRoomId}`);
  if (new Set(keys).size !== keys.length) issues.push("duplicate session");
  const sheets = file.sessions.flatMap((s) => s.entries.flatMap((e) => e.sheets));
  if (sheets.length > MAX_TOTAL_SHEETS) issues.push("sheets");
  if (sheets.reduce((n, s) => n + s.revisions.length, 0) > MAX_TOTAL_REVISIONS) issues.push("revisions");
  return issues;
}

/**
 * v2: the per-file critique cap. No rule ties `critiquesAsOf` to the file's
 * `exportedAt` (dropped in PR #49): a re-exported archive keeps the source
 * server's stamp under this server's exportedAt, and the two clocks may
 * differ; both come from the same untrusted file, so the rule protected
 * nothing and only refused honest re-exports. The importer bounds the stamp by
 * its own clock instead (parseHistoryFile in ./import.ts).
 */
function fileCritiqueIssues(file: { sessions: { entries: { sheets: { critiques: unknown[] }[] }[] }[] }): Issues {
  const sheets = file.sessions.flatMap((s) => s.entries.flatMap((e) => e.sheets));
  return sheets.reduce((n, s) => n + s.critiques.length, 0) > MAX_TOTAL_CRITIQUES ? ["critiques"] : [];
}

/**
 * Version 1 (#36), frozen: what clones before #47 write. HISTORY_READERS
 * (./import.ts) still reads it and maps it onto the latest shape.
 */
export const historyExportV1Schema = z
  .strictObject({ ...fileShape, version: z.literal(1), sessions: z.array(sessionV1).max(MAX_SESSIONS) })
  .superRefine((file, ctx) => report(ctx, fileIssues(file)));

/**
 * The latest version, 2 (#47): v1 plus `critiquesAsOf` on each session and
 * `critiques` on each sheet. The exporter writes it and checks its own output
 * against it. Each schema is pinned to its own version, so a bump needs a new
 * schema here and a new reader (the exporter's self-check would refuse every file).
 */
export const historyExportSchema = z
  .strictObject({ ...fileShape, version: z.literal(2), sessions: z.array(sessionV2).max(MAX_SESSIONS) })
  .superRefine((file, ctx) => report(ctx, [...fileIssues(file), ...fileCritiqueIssues(file)]));

/** What the exporter writes (dates as ISO strings): the latest version. */
export type HistoryExport = z.input<typeof historyExportSchema>;
/** A version-1 file, as clones before #47 write it. */
export type HistoryExportV1 = z.input<typeof historyExportV1Schema>;
/** What the importer stores: the latest shape, with every text field re-cleaned. */
export type ParsedHistoryExport = z.output<typeof historyExportSchema>;
export type ParsedHistoryExportV1 = z.output<typeof historyExportV1Schema>;
export type ExportSession = HistoryExport["sessions"][number];
export type ExportEntry = ExportSession["entries"][number];
export type ExportSheet = ExportEntry["sheets"][number];
export type ExportContent = ExportSheet["content"];
export type ExportCritique = ExportSheet["critiques"][number];
