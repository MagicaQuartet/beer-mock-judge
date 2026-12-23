import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "@/test/sqlite";
import {
  at,
  contentWithTotal,
  fileCritique,
  fileDraft,
  fileEntry,
  fileSession,
  fileSheet,
  historyFile,
  manySessions,
  SOURCE_INSTANCE,
} from "@/test/history-file";
import { makeCritique, makeRoom, makeSheet, makeUser, resetRooms, seedTestStyles } from "@/test/rooms";
import {
  buildHistoryExport,
  comesAfter,
  EXPORT_CHANGED,
  EXPORT_INVALID,
  EXPORT_TOO_LARGE,
  EXPORT_UNEXPORTABLE,
  formatExportCursor,
  getInstanceId,
  parseExportCursor,
  type ExportCursor,
  type ExportDb,
  type ExportLimits,
} from "./export";
import { historyExportSchema, MAX_SESSIONS, MAX_TOTAL_SHEETS } from "./export-format";
import { storeHistoryImport } from "./import";

// The history export (#36) against real SQLite: it must hold exactly what
// the user could see on the room pages, and nothing that identifies rows here.

let db: PrismaClient;
let cleanup: () => Promise<void>;
type User = { id: string; username: string };
let head: User;
let judge: User;
let third: User;
let outsider: User;

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  await seedTestStyles(db);
});
afterAll(() => cleanup());
beforeEach(async () => {
  await db.archivedSession.deleteMany();
  await resetRooms(db);
  head = await makeUser(db, "head");
  judge = await makeUser(db, "judge");
  third = await makeUser(db, "third");
  outsider = await makeUser(db, "outsider");
});

async function exportFor(userId: string) {
  const result = await buildHistoryExport(db, userId, { now: new Date(Date.UTC(2026, 9, 20)) });
  if (!result.ok) throw new Error(result.error);
  return result;
}

// Every literal the export must leave out is set by a fixture below.
const HIDDEN = {
  blindSheet: "BLIND-PHASE-SHEET",
  othersDraft: "OTHERS-DRAFT",
  terminatedOther: "TERMINATED-OTHER-SHEET",
  terminatedSummary: "TERMINATED-SUMMARY",
  judgingRoom: "JUDGING-ROOM",
  lobbyRoom: "LOBBY-ROOM",
  outsiderRoom: "OUTSIDER-ROOM",
  noSheetRoom: "NO-SHEET-ROOM",
  invite: "LEAKINVITE",
  // Critiques (#47) the entry pages never showed the judge, each inserted by a fixture.
  terminatedCritique: "TERMINATED-ROOM-CRITIQUE",
  unfinalizedCritique: "UNFINALIZED-ENTRY-CRITIQUE",
  draftCritique: "CRITIQUE-ON-OTHERS-DRAFT",
  strangerCritique: "NON-PARTICIPANT-CRITIQUE",
} as const;

/** Critiques the entry page showed the judge (#47): they are in the file. */
const SHOWN = {
  myCritique: "MY-CRITIQUE-ON-HEADS-SHEET",
  othersCritique: "OTHERS-CRITIQUE-ON-MY-SHEET",
} as const;

/**
 * The judge's world: a CLOSED room with a results entry, a blind-phase entry
 * and an entry where another judge left a draft; a TERMINATED room whose
 * consensus columns are set; a JUDGING and a LOBBY room; another user's room.
 * Critiques (#47): two the judge could see, and one per rule that hides one.
 */
async function world() {
  const fourth = await makeUser(db, "fourth");
  const closed = await makeRoom(db, head.id, {
    status: "CLOSED",
    judges: [judge.id, third.id, fourth.id],
    entries: 3,
    inviteCode: HIDDEN.invite,
    title: "완료된 방",
  });
  await db.room.update({ where: { id: closed.id }, data: { closedAt: new Date(Date.UTC(2026, 9, 10)) } });
  const [results, blind, drafty] = await db.entry.findMany({ where: { roomId: closed.id }, orderBy: { position: "asc" } });
  const headResults = await makeSheet(db, results.id, head.id, { submitted: true, comment: "HEAD-VISIBLE" });
  const judgeResults = await makeSheet(db, results.id, judge.id, { submitted: true, flavor: 10, revisions: [32] });
  await makeSheet(db, results.id, third.id, { submitted: true, flavor: 20 });
  // The fourth judge never submitted here: a draft on a FINALIZED entry.
  const fourthDraft = await makeSheet(db, results.id, fourth.id, { comment: "FOURTH-DRAFT" });
  await db.entry.update({
    where: { id: results.id },
    data: { status: "FINALIZED", consensusScore: 35, consensusSummary: "합의 요약", place: 1 },
  });
  // Critiques (#43) the entry page shows the judge: in the v2 file (#47).
  await makeCritique(db, headResults.id, judge.id, { generalNote: SHOWN.myCritique });
  await makeCritique(db, judgeResults.id, third.id, { aromaNote: SHOWN.othersCritique });
  // A critique on another judge's draft: the draft never leaves, nor its critique.
  await makeCritique(db, fourthDraft.id, judge.id, { generalNote: HIDDEN.draftCritique });
  // Still in the blind phase (JUDGING): the head's sheet must not leave.
  await makeSheet(db, blind.id, head.id, { submitted: true, comment: HIDDEN.blindSheet });
  await makeSheet(db, blind.id, judge.id, { submitted: true });
  // Revealed, but the third judge's row is a draft: dropped before canViewSheet.
  const judgeDrafty = await makeSheet(db, drafty.id, judge.id, { submitted: true });
  await makeSheet(db, drafty.id, third.id, { comment: HIDDEN.othersDraft });
  await db.entry.update({ where: { id: drafty.id }, data: { status: "REVEALED" } });
  // A critique on a visible sheet of an entry that isn't FINALIZED.
  await makeCritique(db, judgeDrafty.id, third.id, { generalNote: HIDDEN.unfinalizedCritique });

  const terminated = await makeRoom(db, head.id, {
    status: "TERMINATED",
    judges: [judge.id],
    entries: 2,
    inviteCode: null,
    title: "종료된 방",
  });
  // Finished by terminateRoom: no closedAt, a terminatedAt (exported as the session's closedAt).
  await db.room.update({ where: { id: terminated.id }, data: { terminatedAt: new Date(Date.UTC(2026, 9, 11, 9)) } });
  const [tEntry, tSecond] = await db.entry.findMany({ where: { roomId: terminated.id }, orderBy: { position: "asc" } });
  await makeSheet(db, tEntry.id, head.id, { submitted: true, comment: HIDDEN.terminatedOther });
  await makeSheet(db, tEntry.id, judge.id, { comment: "MY-TERMINATED-DRAFT" });
  // The columns are set on purpose: the gate, not the data, must hide them.
  await db.entry.update({
    where: { id: tEntry.id },
    data: { status: "FINALIZED", consensusScore: 30, consensusSummary: HIDDEN.terminatedSummary, place: 1 },
  });
  // terminateRoom deletes a room's critiques; this one is left on purpose, on
  // the judge's own (exported) sheet of a FINALIZED entry: the gate must hide it.
  const tJudge = await makeSheet(db, tSecond.id, judge.id, { submitted: true });
  await db.entry.update({ where: { id: tSecond.id }, data: { status: "FINALIZED" } });
  await makeCritique(db, tJudge.id, head.id, { generalNote: HIDDEN.terminatedCritique });

  const judging = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], entries: 1, inviteCode: null, title: HIDDEN.judgingRoom });
  const [jEntry] = await db.entry.findMany({ where: { roomId: judging.id } });
  await makeSheet(db, jEntry.id, judge.id, { submitted: true });
  await makeRoom(db, head.id, { status: "LOBBY", judges: [judge.id], entries: 1, title: HIDDEN.lobbyRoom });
  const other = await makeRoom(db, outsider.id, { status: "CLOSED", entries: 1, inviteCode: null, title: HIDDEN.outsiderRoom });
  const [oEntry] = await db.entry.findMany({ where: { roomId: other.id } });
  await makeSheet(db, oEntry.id, outsider.id, { submitted: true });
  // A finished room the judge is in but never wrote a sheet in.
  const noSheet = await makeRoom(db, head.id, { status: "CLOSED", judges: [judge.id], entries: 1, inviteCode: null, title: HIDDEN.noSheetRoom });
  const [nEntry] = await db.entry.findMany({ where: { roomId: noSheet.id } });
  await makeSheet(db, nEntry.id, head.id, { submitted: true });
  // A critique on the judge's results sheet whose author is a participant of
  // another room (the outsider's): saveCritique never writes one, the loader's
  // `author: { roomId }` filter must drop it.
  const stranger = await db.participant.findFirstOrThrow({ where: { roomId: other.id, userId: outsider.id }, select: { id: true } });
  await db.sheetCritique.create({ data: { sheetId: judgeResults.id, authorId: stranger.id, generalNote: HIDDEN.strangerCritique } });
  return { closed: closed.id, terminated: terminated.id, results, blind, drafty, tEntry };
}

describe("buildHistoryExport: what it leaves out", () => {
  it("never holds other judges' drafts, blind-phase sheets, a TERMINATED room's other sheets and results, or critiques the judge couldn't see", async () => {
    await world();
    const { json } = await exportFor(judge.id);
    for (const literal of Object.values(HIDDEN)) expect(json).not.toContain(literal);
    // The fixture's visible critiques are in, so the literals above are hidden by the gates, not missing.
    for (const literal of Object.values(SHOWN)) expect(json).toContain(literal);
  });

  it("holds no ids from this server except each room's source key", async () => {
    const w = await world();
    const { json } = await exportFor(judge.id);
    const ids = [
      ...(await db.user.findMany({ select: { id: true } })).map((u) => u.id),
      ...(await db.participant.findMany({ select: { id: true } })).map((p) => p.id),
      ...(await db.entry.findMany({ select: { id: true } })).map((e) => e.id),
      ...(await db.scoresheet.findMany({ select: { id: true } })).map((s) => s.id),
      ...(await db.sheetCritique.findMany({ select: { id: true } })).map((c) => c.id),
    ];
    expect(await db.sheetCritique.count()).toBeGreaterThan(0);
    for (const id of ids) expect(json).not.toContain(id);
    expect(json).toContain(w.closed);
    expect(json).not.toContain('"version"' + ":0");
    expect(json).not.toContain("inviteCode");
  });
});

describe("buildHistoryExport: what it holds", () => {
  it("only the user's CLOSED and TERMINATED rooms, as the room page shows them", async () => {
    const w = await world();
    const { data } = await exportFor(judge.id);
    const instanceId = await getInstanceId(db);
    expect(data).toMatchObject({
      format: "bjcp-history",
      version: 2,
      exportedAt: "2026-10-20T00:00:00.000Z",
      exporter: { username: "judge" },
      source: { instanceId },
    });
    expect(data.sessions.map((s) => [s.sourceRoomId, s.status]).sort()).toEqual(
      [
        [w.closed, "CLOSED"],
        [w.terminated, "TERMINATED"],
      ].sort(),
    );
    const closed = data.sessions.find((s) => s.sourceRoomId === w.closed)!;
    expect(closed).toMatchObject({
      sourceInstanceId: instanceId,
      title: "완료된 방",
      isSolo: false,
      headName: "head",
      closedAt: "2026-10-10T00:00:00.000Z",
    });
    const [results, blind, drafty] = closed.entries;
    expect(results).toMatchObject({
      position: 1,
      label: "출품 1",
      style: { id: "1A", name: "American Light Lager" },
      status: "FINALIZED",
      consensus: { score: 35, summary: "합의 요약" },
      place: 1,
    });
    // Mine first, then join order; the judge's sheet carries both revisions.
    expect(results.sheets.map((s) => [s.author, s.isMine, s.content.total])).toEqual([
      ["judge", true, 32],
      ["head", false, 34],
      ["third", false, 40],
    ]);
    expect(results.sheets[0].revisions.map((r) => [r.revision, r.content.total])).toEqual([
      [1, 30],
      [2, 32],
    ]);
    expect(results.sheets[1].content.aromaComment).toBe("HEAD-VISIBLE");
    expect(blind.sheets.map((s) => s.author)).toEqual(["judge"]);
    expect(blind.consensus).toBeNull();
    expect(drafty.sheets.map((s) => s.author)).toEqual(["judge"]);

    // Critiques (#47), field by field, read as of this export.
    expect(closed.critiquesAsOf).toBe("2026-10-20T00:00:00.000Z");
    const critique = await db.sheetCritique.findFirstOrThrow({ where: { generalNote: SHOWN.myCritique }, select: { updatedAt: true } });
    expect(results.sheets[1].critiques).toEqual([
      {
        author: "judge",
        isMine: true,
        updatedAt: critique.updatedAt.toISOString(),
        notes: { aroma: "", appearance: "", flavor: "", mouthfeel: "", overall: "", general: SHOWN.myCritique },
      },
    ]);
    expect(results.sheets[0].critiques.map((c) => [c.author, c.isMine, c.notes.aroma, c.notes.general])).toEqual([
      ["third", false, SHOWN.othersCritique, "총평"],
    ]);
    expect(results.sheets[2].critiques).toEqual([]);
    // The entry isn't FINALIZED: its sheet goes, with no critiques.
    expect(drafty.sheets[0].critiques).toEqual([]);

    const terminated = data.sessions.find((s) => s.sourceRoomId === w.terminated)!;
    expect(terminated.closedAt).toBe("2026-10-11T09:00:00.000Z");
    expect(closed.exportedBy).toBe("judge");
    expect(terminated.entries[0]).toMatchObject({ status: "FINALIZED", consensus: null, place: null });
    expect(terminated.entries[0].sheets).toEqual([
      expect.objectContaining({ author: "judge", isMine: true, submittedAt: null, revisions: [] }),
    ]);
    expect(terminated.entries[0].sheets[0].content.aromaComment).toBe("MY-TERMINATED-DRAFT");
    // A TERMINATED room carries no critiques, and no time they were read.
    expect(terminated.critiquesAsOf).toBeNull();
    expect(terminated.entries[1].sheets.map((s) => [s.author, s.critiques])).toEqual([["judge", []]]);
    // The file it hands out passes the importer's own schema.
    expect(historyExportSchema.safeParse(data).success).toBe(true);
  });

  it("re-exports the user's own imported sessions field for field under their original key, and nobody else's", async () => {
    // Every field archiveSession maps has a distinct, non-default value.
    const rich = fileSession("roomFromA", {
      sourceInstanceId: "c".repeat(32),
      title: "가져온 방",
      headName: "seoul_head",
      exportedBy: "alice",
      closedAt: at(500),
      // #47: the source server's stamp and critiques travel A → B → C unchanged, in file order.
      critiquesAsOf: at(600),
      isSolo: false,
      entries: [
        fileEntry(1, [
          {
            ...fileSheet("alice", true, { totals: [30, 36], updatedMinute: 45 }),
            content: { ...contentWithTotal(36), descriptors: ["bready", "floral"] },
            critiques: [fileCritique("zed", false, { minute: 510 }), fileCritique("amy", false, { minute: 505 })],
          },
          fileSheet("zed", false, {
            totals: [33],
            minute: 3,
            critiques: [
              fileCritique("alice", true, {
                minute: 520,
                notes: { aroma: "향\n메모", appearance: "외관", flavor: "맛", mouthfeel: "질감", overall: "전체", general: "" },
              }),
            ],
          }),
          fileSheet("amy", false, { totals: [40, 38, 39], minute: 5 }),
        ], { notes: "병 라벨 없음", consensus: { score: 37, summary: "균형\n좋음" }, place: 2, style: { id: "1A", name: "American Light Lager" } }),
        fileEntry(2, [fileSheet("alice", true)], { place: 1, consensus: { score: 41, summary: null } }),
      ],
    });
    const terminated = fileSession("termFromA", {
      sourceInstanceId: "c".repeat(32),
      status: "TERMINATED",
      exportedBy: "alice",
      closedAt: null,
      entries: [fileEntry(1, [fileDraft("alice", 9)], { status: "JUDGING" })],
    });
    const parsed = historyExportSchema.parse(historyFile([rich, terminated]));
    await db.$transaction((tx) => storeHistoryImport(tx, judge.id, parsed));
    const notMine = historyExportSchema.parse(historyFile([fileSession("othersArchive", { title: "남의 가져온 방" })]));
    await db.$transaction((tx) => storeHistoryImport(tx, outsider.id, notMine));

    const { data } = await exportFor(judge.id);
    const bySource = (a: { sourceRoomId: string }, b: { sourceRoomId: string }) => a.sourceRoomId.localeCompare(b.sourceRoomId);
    expect([...data.sessions].sort(bySource)).toEqual([...parsed.sessions].sort(bySource));
    expect(JSON.stringify(data)).not.toContain("남의 가져온 방");
  });

  it("an empty history is a valid empty file", async () => {
    const { data, next } = await exportFor(judge.id);
    expect(data.sessions).toEqual([]);
    expect(next).toBeNull();
  });

  it("leaves out finished rooms, and imported sessions, where the user has no sheet", async () => {
    // Terminated from LOBBY: the judge never wrote a sheet. The head's sheet doesn't count.
    const room = await makeRoom(db, head.id, { status: "TERMINATED", judges: [judge.id], entries: 1, inviteCode: null, title: "NO-SHEET-ROOM" });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, head.id, { submitted: true });
    const noMine = historyExportSchema.parse(
      historyFile([fileSession("noMine", { title: "NO-SHEET-ARCHIVE", entries: [fileEntry(1, [fileSheet("zed", false)])] })]),
    );
    await db.$transaction((tx) => storeHistoryImport(tx, judge.id, noMine));
    const { data } = await exportFor(judge.id);
    expect(data.sessions).toEqual([]);
    // The head, who has a sheet there, gets it.
    expect((await exportFor(head.id)).data.sessions.map((s) => s.title)).toEqual(["NO-SHEET-ROOM"]);
  });
});

let roomClock = 0;
/** `n` CLOSED rooms headed by `userId`, each with `entries` entries and one submitted own sheet per entry. */
async function closedRooms(userId: string, n: number, options: { entries?: number; title?: (i: number) => string } = {}) {
  for (let i = 0; i < n; i++) {
    const room = await makeRoom(db, userId, { status: "CLOSED", entries: options.entries ?? 1, inviteCode: null, title: options.title?.(i) ?? `방 ${i}` });
    // Distinct createdAt, oldest first, so pages are deterministic.
    await db.room.update({ where: { id: room.id }, data: { createdAt: new Date(Date.UTC(2026, 0, 1) + roomClock++ * 60_000) } });
    const participant = await db.participant.findFirstOrThrow({ where: { roomId: room.id }, select: { id: true } });
    const entries = await db.entry.findMany({ where: { roomId: room.id }, select: { id: true } });
    await db.scoresheet.createMany({
      data: entries.map((e) => ({ entryId: e.id, participantId: participant.id, total: 0, submittedAt: new Date(), aromaScore: 0, appearanceScore: 0, flavorScore: 0, mouthfeelScore: 0, overallScore: 0 })),
    });
  }
}

/** Every page from the start, following `next`. */
async function allPages(userId: string, limits?: Partial<ExportLimits>) {
  const pages: { titles: string[]; next: string | null }[] = [];
  let before: ExportCursor | null = null;
  for (;;) {
    const r = await buildHistoryExport(db, userId, { before, limits });
    if (!r.ok) throw new Error(r.error);
    pages.push({ titles: r.data.sessions.map((s) => s.title), next: r.next });
    if (!r.next) return pages;
    before = parseExportCursor(r.next) as ExportCursor;
  }
}

describe("buildHistoryExport: pages and caps", () => {
  // The tests that seed hundreds of rooms or thousands of sheets slow down
  // several-fold under parallel load, so each has an explicit timeout
  // (gotchas/testing/runs-and-timing.md, #71).
  it(`one page at ${MAX_SESSIONS} sessions; at ${MAX_SESSIONS + 1} the oldest goes to the next page`, async () => {
    await closedRooms(judge.id, MAX_SESSIONS);
    const first = await exportFor(judge.id);
    expect(first.data.sessions).toHaveLength(MAX_SESSIONS);
    expect(first.next).toBeNull();
    await closedRooms(judge.id, 1, { title: () => "가장 새 방" });
    const pages = await allPages(judge.id);
    expect(pages.map((p) => p.titles.length)).toEqual([MAX_SESSIONS, 1]);
    // Newest first: the new room leads page 1, the oldest ("방 0") is alone on page 2.
    expect(pages[0].titles[0]).toBe("가장 새 방");
    expect(pages[1].titles).toEqual(["방 0"]);
  }, 60_000);

  it("live rooms come first, then imported sessions, and the pages cover each exactly once", async () => {
    await closedRooms(judge.id, 3);
    await db.$transaction((tx) => storeHistoryImport(tx, judge.id, historyExportSchema.parse(historyFile([fileSession("a1", { title: "가져온 1" })]))));
    await db.$transaction((tx) => storeHistoryImport(tx, judge.id, historyExportSchema.parse(historyFile([fileSession("a2", { title: "가져온 2" })]))));
    const pages = await allPages(judge.id, { sessions: 2 });
    expect(pages.map((p) => p.titles)).toEqual([["방 2", "방 1"], ["방 0", "가져온 2"], ["가져온 1"]]);
  });

  it("counts only the user's own rooms", async () => {
    for (let i = 0; i < MAX_SESSIONS; i++) {
      const r = await makeRoom(db, outsider.id, { status: "CLOSED", entries: 1, inviteCode: null, title: `남의 방 ${i}` });
      const [e] = await db.entry.findMany({ where: { roomId: r.id } });
      await makeSheet(db, e.id, outsider.id, { submitted: true });
    }
    await closedRooms(judge.id, 1);
    const r = await exportFor(judge.id);
    expect(r.data.sessions.map((s) => s.title)).toEqual(["방 0"]);
    expect(r.next).toBeNull();
  }, 60_000);

  it("stops loading rooms once the page is full", async () => {
    await closedRooms(judge.id, 5);
    let loads = 0;
    const counting = new Proxy(db, {
      get(target, prop) {
        if (prop === "room") {
          const room = target.room;
          return {
            findMany: room.findMany.bind(room),
            findUnique: (a: never) => (loads++, room.findUnique(a)),
          };
        }
        return Reflect.get(target, prop);
      },
    }) as unknown as ExportDb;
    const r = await buildHistoryExport(counting, judge.id, { limits: { sessions: 2 } });
    expect(r.ok && r.data.sessions.length).toBe(2);
    // Only the two on the page: a page full on sessions stops before loading the next (PR #37 round 2).
    expect(loads).toBe(2);
  });

  it("sheets: exactly at the limit is one page, one over splits", async () => {
    await closedRooms(judge.id, 2, { entries: 3 });
    expect((await allPages(judge.id, { sheets: 6 })).map((p) => p.titles.length)).toEqual([2]);
    expect((await allPages(judge.id, { sheets: 5 })).map((p) => p.titles.length)).toEqual([1, 1]);
  });

  it(`sheets at the real cap: ${MAX_TOTAL_SHEETS} on one page, ${MAX_TOTAL_SHEETS + 1} split`, async () => {
    await closedRooms(judge.id, 100, { entries: 20 });
    const one = await exportFor(judge.id);
    expect(one.data.sessions.flatMap((s) => s.entries.flatMap((e) => e.sheets))).toHaveLength(MAX_TOTAL_SHEETS);
    expect(one.next).toBeNull();
    await closedRooms(judge.id, 1);
    expect((await allPages(judge.id)).map((p) => p.titles.length)).toEqual([100, 1]);
  }, 60_000);

  it("revisions: exactly at the limit is one page, one over splits", async () => {
    // Two rooms, one own sheet each with 3 revisions (blind + 2 revises).
    for (const title of ["older", "newer"]) {
      const room = await makeRoom(db, judge.id, { status: "CLOSED", entries: 1, inviteCode: null, title });
      const [e] = await db.entry.findMany({ where: { roomId: room.id } });
      await makeSheet(db, e.id, judge.id, { submitted: true, revisions: [33, 32] });
    }
    expect((await allPages(judge.id, { revisions: 6 })).map((p) => p.titles.length)).toEqual([2]);
    expect((await allPages(judge.id, { revisions: 5 })).map((p) => p.titles.length)).toEqual([1, 1]);
  });

  it("bytes: a file of exactly the limit is one page, one byte less splits", async () => {
    await closedRooms(judge.id, 2);
    const whole = await exportFor(judge.id);
    const size = Buffer.byteLength(whole.json, "utf8");
    const exact = await buildHistoryExport(db, judge.id, { now: new Date(Date.UTC(2026, 9, 20)), limits: { bytes: size } });
    expect(exact.ok && [exact.data.sessions.length, exact.next]).toEqual([2, null]);
    expect((await allPages(judge.id, { bytes: size - 1 })).map((p) => p.titles.length)).toEqual([1, 1]);
  });

  it("a single session over a cap is refused with a cursor that skips it", async () => {
    await closedRooms(judge.id, 1, { title: () => "작은 방" });
    const big = await makeRoom(db, judge.id, { status: "CLOSED", entries: 20, inviteCode: null, title: "큰 방" });
    await db.room.update({ where: { id: big.id }, data: { createdAt: new Date(Date.UTC(2026, 5, 1)) } });
    const long = "가".repeat(1000);
    for (const e of await db.entry.findMany({ where: { roomId: big.id } })) {
      await makeSheet(db, e.id, judge.id, { submitted: true, comment: long, revisions: [33, 32, 31, 30, 29, 28, 27, 26, 25] });
    }
    await db.scoresheet.updateMany({ data: { flavorComment: long, overallComment: long, mouthfeelComment: long, appearanceComment: long } });
    await db.scoresheetRevision.updateMany({ data: { flavorComment: long, overallComment: long, mouthfeelComment: long, appearanceComment: long } });
    // 20 sheets × 10 snapshots × 5 comments × 3 KB ≈ 3 MB of comments in one room: over the cap alone.
    const refused = await buildHistoryExport(db, judge.id);
    expect(refused).toEqual({ ok: false, kind: "too-large", error: EXPORT_TOO_LARGE, skip: `L.${Date.UTC(2026, 5, 1)}.${big.id}` });
    const after = await buildHistoryExport(db, judge.id, { before: parseExportCursor(refused.ok ? null : (refused as { skip: string }).skip) as ExportCursor });
    expect(after.ok && after.data.sessions.map((s) => s.title)).toEqual(["작은 방"]);
  }, 60_000);

  it("answers invalid, not a file, when its own output fails the import schema", async () => {
    await db.style.create({ data: { id: "X1", categoryNumber: 99, categoryName: "x", name: "bad id", sortOrder: 99 } });
    const room = await makeRoom(db, judge.id, { status: "CLOSED", entries: 1, inviteCode: null });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await db.entry.update({ where: { id: e.id }, data: { styleId: "X1" } });
    await makeSheet(db, e.id, judge.id, { submitted: true });
    expect(await buildHistoryExport(db, judge.id)).toEqual({ ok: false, kind: "invalid", error: EXPORT_INVALID });
    await db.entry.deleteMany({ where: { styleId: "X1" } });
    await db.style.delete({ where: { id: "X1" } });
  });
});

describe("export cursors", () => {
  it("round-trip, and anything else is invalid", () => {
    const c = { phase: "archive" as const, at: new Date(1_700_000_000_123), id: "0b1e-uuid-like" };
    expect(formatExportCursor(c)).toBe("A.1700000000123.0b1e-uuid-like");
    expect(parseExportCursor(formatExportCursor(c))).toEqual(c);
    expect(parseExportCursor("L.5.cmabc")).toEqual({ phase: "live", at: new Date(5), id: "cmabc" });
    expect(parseExportCursor(null)).toBeNull();
    expect(parseExportCursor("")).toBeNull();
    for (const bad of ["X.1.a", "L.a.b", "L.1.", "L.1.a/b", "L.1.<script>", `L.1.${"a".repeat(65)}`]) {
      expect(parseExportCursor(bad)).toBe("invalid");
    }
  });
});

describe("getInstanceId", () => {
  it("returns the id the migration seeded, the same every time", async () => {
    const id = await getInstanceId(db);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(await getInstanceId(db)).toBe(id);
  });

  it("creates one if the row is missing, then keeps it", async () => {
    const seeded = await getInstanceId(db);
    await db.instanceMeta.deleteMany();
    const created = await getInstanceId(db);
    expect(created).toMatch(/^[0-9a-f]{32}$/);
    expect(created).not.toBe(seeded);
    expect(await getInstanceId(db)).toBe(created);
    expect(await db.instanceMeta.count()).toBe(1);
  });
});

describe("buildHistoryExport: paging edge cases (PR #37 round 2)", () => {
  async function importFile(userId: string, sessions: ReturnType<typeof manySessions>) {
    await db.$transaction((tx) => storeHistoryImport(tx, userId, historyExportSchema.parse(historyFile(sessions))));
  }

  it("imported sessions from one file share an importedAt, and still page without loss across the 50-row batch", async () => {
    await importFile(judge.id, manySessions(55));
    const importedAt = await db.archivedSession.findMany({ select: { importedAt: true } });
    expect(new Set(importedAt.map((r) => r.importedAt.getTime())).size).toBe(1);
    const all = manySessions(55).map((s) => s.title).sort();

    const pages = await allPages(judge.id, { sessions: 20 });
    expect(pages.map((p) => p.titles.length)).toEqual([20, 20, 15]);
    const titles = pages.flatMap((p) => p.titles);
    expect(new Set(titles).size).toBe(55);
    expect([...titles].sort()).toEqual(all);

    // One at a time, every boundary falls inside the tie.
    const ones = (await allPages(judge.id, { sessions: 1 })).flatMap((p) => p.titles);
    expect(ones).toHaveLength(55);
    expect([...ones].sort()).toEqual(all);

    // And one default-limit export holds all 55 (the walk reads a second batch).
    const one = await exportFor(judge.id);
    expect(one.data.sessions.map((s) => s.title).sort()).toEqual(all);
    expect(one.next).toBeNull();
  }, 30_000);

  it("live rooms tied on createdAt page by id, each exactly once", async () => {
    await closedRooms(judge.id, 3);
    await db.room.updateMany({ where: { headUserId: judge.id }, data: { createdAt: new Date(Date.UTC(2026, 2, 1)) } });
    const ids = (await db.room.findMany({ where: { headUserId: judge.id }, orderBy: { id: "desc" }, select: { title: true } })).map((r) => r.title);
    const pages = await allPages(judge.id, { sessions: 1 });
    // Newest first means id descending within the tie.
    expect(pages.map((p) => p.titles)).toEqual(ids.map((t) => [t]));
  });

  it("more than 50 live rooms are walked in batches", async () => {
    await closedRooms(judge.id, 55);
    const pages = await allPages(judge.id, { sessions: 30 });
    expect(pages.map((p) => p.titles.length)).toEqual([30, 25]);
    expect(new Set(pages.flatMap((p) => p.titles)).size).toBe(55);
  }, 30_000);

  it("a live room and an archive with the same key: the live room is exported, once", async () => {
    // A LOBBY room without the judge; the judge imports a session for it (not a participant then).
    const room = await makeRoom(db, head.id, { status: "LOBBY", entries: 1, inviteCode: null, title: "지금의 방" });
    const instanceId = await getInstanceId(db);
    await db.$transaction((tx) =>
      storeHistoryImport(tx, judge.id, historyExportSchema.parse(historyFile([fileSession(room.id, { sourceInstanceId: instanceId, title: "가져온 옛 방" })]))),
    );
    // Then the judge joins, submits, and the room closes.
    await db.participant.create({ data: { roomId: room.id, userId: judge.id } });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, judge.id, { submitted: true });
    await db.room.update({ where: { id: room.id }, data: { status: "CLOSED", closedAt: new Date() } });

    const r = await exportFor(judge.id);
    const same = r.data.sessions.filter((s) => s.sourceInstanceId === instanceId && s.sourceRoomId === room.id);
    expect(same.map((s) => s.title)).toEqual(["지금의 방"]);
    expect(r.data.sessions).toHaveLength(1);
  });

  it("an asOf snapshot: a room that finishes after it is in neither page, and the pages still cover the rest once", async () => {
    await closedRooms(judge.id, 3);
    const asOf = new Date();
    // A room created in the middle of the order, finishing after the snapshot.
    const late = await makeRoom(db, judge.id, { status: "CLOSED", entries: 1, inviteCode: null, title: "늦게 끝난 방" });
    const rooms = await db.room.findMany({ where: { headUserId: judge.id, title: { startsWith: "방" } }, orderBy: { createdAt: "asc" } });
    await db.room.update({ where: { id: late.id }, data: { createdAt: new Date(rooms[1].createdAt.getTime() + 1), closedAt: new Date(asOf.getTime() + 60_000) } });
    const [e] = await db.entry.findMany({ where: { roomId: late.id } });
    await makeSheet(db, e.id, judge.id, { submitted: true });
    for (const r of rooms) await db.room.update({ where: { id: r.id }, data: { closedAt: new Date(asOf.getTime() - 60_000) } });

    const pages: string[][] = [];
    let before: ExportCursor | null = null;
    for (;;) {
      const r = await buildHistoryExport(db, judge.id, { before, asOf, limits: { sessions: 2 } });
      if (!r.ok) throw new Error(r.error);
      pages.push(r.data.sessions.map((s) => s.title));
      if (!r.next) break;
      before = parseExportCursor(r.next) as ExportCursor;
    }
    expect(pages).toEqual([["방 2", "방 1"], ["방 0"]]);
    // Without the snapshot the late room is in.
    expect((await allPages(judge.id, { sessions: 2 })).flatMap((p) => p.titles)).toContain("늦게 끝난 방");
    // A TERMINATED room counts by terminatedAt.
    await db.room.update({ where: { id: late.id }, data: { status: "TERMINATED", closedAt: null, terminatedAt: new Date(asOf.getTime() - 1) } });
    const r = await buildHistoryExport(db, judge.id, { asOf });
    expect(r.ok && r.data.sessions.map((s) => s.title)).toContain("늦게 끝난 방");
  });

  it("an asOf snapshot leaves out sessions imported after it", async () => {
    await importFile(judge.id, [fileSession("before", { title: "먼저 가져옴" })]);
    const asOf = new Date(Date.now() + 1000);
    await importFile(judge.id, [fileSession("after", { title: "나중에 가져옴" })]);
    await db.archivedSession.updateMany({ where: { sourceRoomId: "after" }, data: { importedAt: new Date(asOf.getTime() + 1000) } });
    const r = await buildHistoryExport(db, judge.id, { asOf });
    expect(r.ok && r.data.sessions.map((s) => s.title)).toEqual(["먼저 가져옴"]);
  });

  it("both reads of imported sessions are scoped to the user, each on its own", async () => {
    await importFile(judge.id, [fileSession("mine", { title: "내 것" })]);
    await importFile(outsider.id, [fileSession("theirs", { title: "남의 것" })]);
    const lists: { where?: { userId?: string } }[] = [];
    const loads: { where?: { userId?: string } }[] = [];
    const recording = new Proxy(db, {
      get(target, prop) {
        if (prop === "archivedSession") {
          const a = target.archivedSession;
          return {
            findMany: (args: never) => (lists.push(args), a.findMany(args)),
            findFirst: (args: never) => (loads.push(args), a.findFirst(args)),
          };
        }
        return Reflect.get(target, prop);
      },
    }) as unknown as ExportDb;
    const r = await buildHistoryExport(recording, judge.id);
    expect(r.ok && r.data.sessions.map((s) => s.title)).toEqual(["내 것"]);
    expect(lists.length).toBeGreaterThan(0);
    expect(loads.length).toBe(1);
    for (const a of lists) expect(a.where?.userId).toBe(judge.id);
    for (const a of loads) expect(a.where?.userId).toBe(judge.id);
  });
});

describe("buildHistoryExport: the equivalence rule, each condition on its false side (PR #37 round 3)", () => {
  /** Import one session of `roomId` from this server for `userId`, while the room is in whatever state it is now. */
  async function importOwn(userId: string, roomId: string, session: Parameters<typeof fileSession>[1] = {}) {
    const instanceId = await getInstanceId(db);
    const file = historyExportSchema.parse(historyFile([fileSession(roomId, { sourceInstanceId: instanceId, ...session })]));
    return db.$transaction((tx) => storeHistoryImport(tx, userId, file));
  }
  const titlesOf = async (options: Parameters<typeof buildHistoryExport>[2] = {}) => {
    const r = await buildHistoryExport(db, judge.id, options);
    if (!r.ok) throw new Error(r.error);
    return r.data.sessions.map((s) => s.title);
  };

  it("an archive of a LOBBY or JUDGING room I'm in is kept (the room isn't a live copy)", async () => {
    const lobby = await makeRoom(db, head.id, { status: "LOBBY", judges: [judge.id], entries: 1, inviteCode: null, title: "대기 방" });
    const judging = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], entries: 1, inviteCode: null, title: "심사 방" });
    const [je] = await db.entry.findMany({ where: { roomId: judging.id } });
    await makeSheet(db, je.id, judge.id, { submitted: true });
    await importOwn(judge.id, lobby.id, { title: "대기 방의 기록" });
    await importOwn(judge.id, judging.id, { title: "심사 방의 기록" });
    expect((await titlesOf()).sort()).toEqual(["대기 방의 기록", "심사 방의 기록"]);
  });

  it("an archive of a CLOSED room without me is kept", async () => {
    const room = await makeRoom(db, head.id, { status: "CLOSED", entries: 1, inviteCode: null, title: "남의 완료 방" });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, head.id, { submitted: true });
    expect(await importOwn(judge.id, room.id, { title: "남의 방의 기록" })).toMatchObject({ created: 1 });
    expect(await titlesOf()).toEqual(["남의 방의 기록"]);
  });

  it("a room that finishes after asOf leaves its archive in that snapshot; without asOf the live room is taken", async () => {
    const room = await makeRoom(db, head.id, { status: "LOBBY", judges: [judge.id], entries: 1, inviteCode: null, title: "지금의 방" });
    await importOwn(judge.id, room.id, { title: "가져온 옛 기록" });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, judge.id, { submitted: true });
    const asOf = new Date(Date.now() + 60_000);
    await db.room.update({ where: { id: room.id }, data: { status: "CLOSED", closedAt: new Date(asOf.getTime() + 60_000) } });
    expect(await titlesOf({ asOf })).toEqual(["가져온 옛 기록"]);
    expect(await titlesOf()).toEqual(["지금의 방"]);
    // At exactly asOf, the room counts as finished (lte), so the live room wins.
    await db.room.update({ where: { id: room.id }, data: { closedAt: asOf } });
    expect(await titlesOf({ asOf })).toEqual(["지금의 방"]);
  });

  it("a session imported at exactly asOf is in that snapshot (lte)", async () => {
    await importOwn(judge.id, "elsewhere", { sourceInstanceId: "c".repeat(32), title: "경계 기록" });
    const { importedAt } = await db.archivedSession.findFirstOrThrow({ where: { sourceRoomId: "elsewhere" } });
    expect(await titlesOf({ asOf: importedAt })).toEqual(["경계 기록"]);
    expect(await titlesOf({ asOf: new Date(importedAt.getTime() - 1) })).toEqual([]);
  });

  it("a TERMINATED room's live copy counts by terminatedAt at exactly asOf (lte)", async () => {
    const room = await makeRoom(db, judge.id, { status: "TERMINATED", entries: 1, inviteCode: null, title: "종료 경계" });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, judge.id, { submitted: true });
    const at = new Date(Date.UTC(2026, 4, 1));
    await db.room.update({ where: { id: room.id }, data: { terminatedAt: at } });
    expect(await titlesOf({ asOf: at })).toEqual(["종료 경계"]);
    expect(await titlesOf({ asOf: new Date(at.getTime() - 1) })).toEqual([]);
  });

  it("P1: a TERMINATED room with me but no sheet of mine doesn't stand for my CLOSED session", async () => {
    const room = await makeRoom(db, head.id, { status: "TERMINATED", judges: [judge.id], entries: 1, inviteCode: null, title: "종료된 방" });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, head.id, { submitted: true });
    expect(await importOwn(judge.id, room.id, { title: "완료된 기록" })).toEqual({ created: 1, skipped: 0, live: 0, refreshed: 0 });
    expect(await titlesOf()).toEqual(["완료된 기록"]);
  });

  it("P2: a room I'm in that ended TERMINATED loses to my CLOSED archive of it: exactly one copy, the CLOSED one", async () => {
    const room = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], entries: 1, inviteCode: null, title: "다시 끝난 방" });
    const closed = { title: "완료된 기록", entries: [fileEntry(1, [fileSheet("judge", true)], { consensus: { score: 40, summary: null }, place: 1 })] };
    expect(await importOwn(judge.id, room.id, closed)).toMatchObject({ created: 1 });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, judge.id, {});
    await db.room.update({ where: { id: room.id }, data: { status: "TERMINATED", terminatedAt: new Date() } });

    const r = await buildHistoryExport(db, judge.id);
    if (!r.ok) throw new Error(r.error);
    const same = r.data.sessions.filter((s) => s.sourceRoomId === room.id);
    expect(same).toHaveLength(1);
    expect(same[0]).toMatchObject({ title: "완료된 기록", status: "CLOSED" });
    expect(same[0].entries[0].consensus).toEqual({ score: 40, summary: null });
    // And paged one at a time, still one copy (the live phase leaves the room out).
    expect((await allPages(judge.id, { sessions: 1 })).flatMap((p) => p.titles)).toEqual(["완료된 기록"]);
  });

  it("the other way round: a CLOSED live room beats my TERMINATED archive of it", async () => {
    const room = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], entries: 1, inviteCode: null, title: "끝난 지금의 방" });
    const terminated = { title: "종료된 옛 기록", status: "TERMINATED" as const, entries: [fileEntry(1, [fileSheet("judge", true)])] };
    expect(await importOwn(judge.id, room.id, terminated)).toMatchObject({ created: 1 });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, judge.id, { submitted: true });
    await db.room.update({ where: { id: room.id }, data: { status: "CLOSED", closedAt: new Date() } });
    expect(await titlesOf()).toEqual(["끝난 지금의 방"]);
  });

  it("equal statuses (both TERMINATED): the live room is kept, not the archive", async () => {
    const room = await makeRoom(db, judge.id, { status: "TERMINATED", entries: 1, inviteCode: null, title: "지금 종료된 방" });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, judge.id, { submitted: true });
    // Imported while the room was unfinished, so not skipped; both copies are TERMINATED now.
    await db.room.update({ where: { id: room.id }, data: { status: "JUDGING" } });
    const terminated = { title: "종료된 옛 기록", status: "TERMINATED" as const, entries: [fileEntry(1, [fileSheet("judge", true)])] };
    expect(await importOwn(judge.id, room.id, terminated)).toMatchObject({ created: 1 });
    await db.room.update({ where: { id: room.id }, data: { status: "TERMINATED", terminatedAt: new Date() } });
    expect(await titlesOf()).toEqual(["지금 종료된 방"]);
  });

  it("a CLOSED archive imported after asOf doesn't knock a TERMINATED live room out of that snapshot", async () => {
    const room = await makeRoom(db, judge.id, { status: "JUDGING", entries: 1, inviteCode: null, title: "스냅샷 안 종료 방" });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, judge.id, { submitted: true });
    const asOf = new Date(Date.now() - 60_000);
    await db.room.update({ where: { id: room.id }, data: { status: "TERMINATED", terminatedAt: new Date(asOf.getTime() - 60_000) } });
    // The CLOSED archive arrives after the snapshot (imported now, after asOf).
    await db.room.update({ where: { id: room.id }, data: { status: "JUDGING" } });
    expect(await importOwn(judge.id, room.id, { title: "늦게 가져온 완료 기록" })).toMatchObject({ created: 1 });
    await db.room.update({ where: { id: room.id }, data: { status: "TERMINATED" } });
    expect(await titlesOf({ asOf })).toEqual(["스냅샷 안 종료 방"]);
    // Without the snapshot, the CLOSED archive wins.
    expect(await titlesOf()).toEqual(["늦게 가져온 완료 기록"]);
  });

  it("an archive with no sheet of mine never knocks out the live room", async () => {
    const room = await makeRoom(db, judge.id, { status: "TERMINATED", entries: 1, inviteCode: null, title: "내 종료 방" });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, judge.id, { submitted: true });
    await importOwn(judge.id, room.id, { title: "남의 것만 있는 기록", entries: [fileEntry(1, [fileSheet("zed", false)])] });
    expect(await titlesOf()).toEqual(["내 종료 방"]);
  });
});

describe("buildHistoryExport: critiques (#47)", () => {
  let clock = 0;
  /**
   * A CLOSED room headed by `head` with the judge and third in it, one
   * FINALIZED entry with the judge's submitted sheet, and `n` critiques on it
   * (by head, third, then the judge). Each room is created one minute after
   * the last, so the last one created is the newest.
   */
  async function critiquedRoom(title: string, n: number) {
    const room = await makeRoom(db, head.id, { status: "CLOSED", judges: [judge.id, third.id], entries: 1, inviteCode: null, title });
    await db.room.update({ where: { id: room.id }, data: { createdAt: new Date(Date.UTC(2026, 6, 1) + clock++ * 60_000) } });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    const sheet = await makeSheet(db, e.id, judge.id, { submitted: true });
    await db.entry.update({ where: { id: e.id }, data: { status: "FINALIZED" } });
    const authors = [head.id, third.id, judge.id];
    for (let i = 0; i < n; i++) await makeCritique(db, sheet.id, authors[i]);
    return { roomId: room.id, sheetId: sheet.id };
  }
  const cursor = (raw: string | null) => parseExportCursor(raw) as ExportCursor;

  it("lists the user's own critique first, then the others in join order, as the entry page does", async () => {
    const r = await critiquedRoom("순서", 0);
    // Written in reverse: third, then the judge, then the head.
    await makeCritique(db, r.sheetId, third.id);
    await makeCritique(db, r.sheetId, judge.id);
    await makeCritique(db, r.sheetId, head.id);
    const { data } = await exportFor(judge.id);
    expect(data.sessions[0].entries[0].sheets[0].critiques.map((c) => [c.author, c.isMine])).toEqual([
      ["judge", true],
      ["head", false],
      ["third", false],
    ]);
  });

  it("critiques: exactly at the limit is one page, one over splits", async () => {
    await critiquedRoom("older", 2);
    await critiquedRoom("newer", 1);
    expect((await allPages(judge.id, { critiques: 3 })).map((p) => p.titles)).toEqual([["newer", "older"]]);
    expect((await allPages(judge.id, { critiques: 2 })).map((p) => p.titles)).toEqual([["newer"], ["older"]]);
  });

  it("a single session over the critique cap is refused with a cursor that skips it", async () => {
    const big = await critiquedRoom("큰 방", 3);
    const refused = await buildHistoryExport(db, judge.id, { limits: { critiques: 2 } });
    expect(refused).toMatchObject({ ok: false, kind: "too-large", error: EXPORT_TOO_LARGE });
    expect(!refused.ok && refused.kind === "too-large" && refused.skip).toMatch(new RegExp(`^L\\.\\d+\\.${big.roomId}$`));
  });

  it("returns the cursor of the page's last session (`last`), the download links' `until`", async () => {
    await critiquedRoom("a", 0);
    const b = await critiquedRoom("b", 0);
    await critiquedRoom("c", 0);
    const page = await buildHistoryExport(db, judge.id, { limits: { sessions: 2 } });
    if (!page.ok) throw new Error(page.error);
    expect(page.data.sessions.map((s) => s.title)).toEqual(["c", "b"]);
    const room = await db.room.findUniqueOrThrow({ where: { id: b.roomId }, select: { createdAt: true } });
    expect(page.last).toBe(formatExportCursor({ phase: "live", at: room.createdAt, id: b.roomId }));
    // The last session is also where the next page starts.
    expect(page.next).toBe(page.last);
    const empty = await buildHistoryExport(db, outsider.id);
    expect(empty.ok && empty.last).toBeNull();
  });

  it("until: the file stops at the page's last session even when more would fit now", async () => {
    await critiquedRoom("a", 0);
    await critiquedRoom("b", 0);
    await critiquedRoom("c", 0);
    const page = await buildHistoryExport(db, judge.id, { limits: { sessions: 2 } });
    if (!page.ok) throw new Error(page.error);
    // Default limits would take all three; `until` keeps the file to the page.
    const download = await buildHistoryExport(db, judge.id, { until: cursor(page.last) });
    expect(download.ok && download.data.sessions.map((s) => s.title)).toEqual(["c", "b"]);
    expect(download.ok && download.next).toBe(page.next);
    const tail = await buildHistoryExport(db, judge.id, { before: cursor(page.next) });
    expect(tail.ok && tail.data.sessions.map((s) => s.title)).toEqual(["a"]);
  });

  it("until closes the gap: a session whose critiques grew after the page was shown answers changed, never a shorter file", async () => {
    // Page 1 holds newest (1) + middle (1) = 2 critiques; oldest (2) doesn't fit under 3.
    await critiquedRoom("oldest", 2);
    await critiquedRoom("middle", 1);
    const newest = await critiquedRoom("newest", 1);
    const limits = { critiques: 3 };
    const page = await buildHistoryExport(db, judge.id, { limits });
    if (!page.ok) throw new Error(page.error);
    expect(page.data.sessions.map((s) => s.title)).toEqual(["newest", "middle"]);

    // Between the page and the download, two more critiques land on the newest room.
    await makeCritique(db, newest.sheetId, third.id);
    await makeCritique(db, newest.sheetId, judge.id);

    expect(await buildHistoryExport(db, judge.id, { limits, until: cursor(page.last) })).toEqual({
      ok: false,
      kind: "changed",
      error: EXPORT_CHANGED,
    });

    // Without `until` (the gap this closes) the download stops one session
    // early, and the page's "이어서 받기" link starts after "middle": it would
    // be in neither file.
    const unpinned = await buildHistoryExport(db, judge.id, { limits });
    expect(unpinned.ok && unpinned.data.sessions.map((s) => s.title)).toEqual(["newest"]);
    const second = await buildHistoryExport(db, judge.id, { limits, before: cursor(page.next) });
    expect(second.ok && second.data.sessions.map((s) => s.title)).toEqual(["oldest"]);

    // Rebuilt now (where the 409 page links back to), the pages cover all three again.
    expect((await allPages(judge.id, limits)).map((p) => p.titles)).toEqual([["newest"], ["middle", "oldest"]]);
  });

  it("until: a page full on sessions with more up to `until` answers changed too", async () => {
    await critiquedRoom("a", 0);
    await critiquedRoom("b", 0);
    const page = await buildHistoryExport(db, judge.id);
    if (!page.ok) throw new Error(page.error);
    expect(page.data.sessions.map((s) => s.title)).toEqual(["b", "a"]);
    const r = await buildHistoryExport(db, judge.id, { limits: { sessions: 1 }, until: cursor(page.last) });
    expect(r).toEqual({ ok: false, kind: "changed", error: EXPORT_CHANGED });
  });

  it("until: a session that shrank since the page still downloads (it only overlaps the next page)", async () => {
    await critiquedRoom("oldest", 2);
    const newest = await critiquedRoom("newest", 2);
    const limits = { critiques: 3 };
    const page = await buildHistoryExport(db, judge.id, { limits });
    if (!page.ok) throw new Error(page.error);
    expect(page.data.sessions.map((s) => s.title)).toEqual(["newest"]);
    await db.sheetCritique.deleteMany({ where: { sheetId: newest.sheetId } });
    const r = await buildHistoryExport(db, judge.id, { limits, until: cursor(page.last) });
    expect(r.ok && r.data.sessions.map((s) => s.title)).toEqual(["newest"]);
  });
});

describe("comesAfter: the walk's order (#47)", () => {
  const c = (phase: "live" | "archive", at: number, id: string): ExportCursor => ({ phase, at: new Date(at), id });

  it("live rooms come before imported sessions, whatever their times", () => {
    expect(comesAfter(c("archive", 9, "z"), c("live", 1, "a"))).toBe(true);
    expect(comesAfter(c("live", 1, "a"), c("archive", 9, "z"))).toBe(false);
  });

  it("newest first within a phase, ties by id descending, and the bound itself is not after it", () => {
    expect(comesAfter(c("live", 1, "a"), c("live", 2, "a"))).toBe(true);
    expect(comesAfter(c("live", 3, "a"), c("live", 2, "a"))).toBe(false);
    expect(comesAfter(c("archive", 2, "a"), c("archive", 2, "b"))).toBe(true);
    expect(comesAfter(c("archive", 2, "c"), c("archive", 2, "b"))).toBe(false);
    expect(comesAfter(c("live", 2, "b"), c("live", 2, "b"))).toBe(false);
  });
});

describe("buildHistoryExport: archives stored under other clocks and older rules (PR #49)", () => {
  const cursor = (raw: string | null) => parseExportCursor(raw) as ExportCursor;
  /** Store one CLOSED session for the judge, its critiques read at `critiquesAsOf`, imported at `importedAt`. */
  async function archive(roomId: string, title: string, critiquesAsOf: string, importedAt: Date) {
    const file = historyExportSchema.parse(
      historyFile(
        [
          fileSession(roomId, {
            title,
            critiquesAsOf,
            entries: [fileEntry(1, [fileSheet("me", true, { critiques: [fileCritique("other")] }), fileSheet("other", false)])],
          }),
        ],
        { exportedAt: critiquesAsOf },
      ),
    );
    await db.$transaction((tx) => storeHistoryImport(tx, judge.id, file));
    return db.archivedSession.update({ where: { userId_sourceInstanceId_sourceRoomId: { userId: judge.id, sourceInstanceId: SOURCE_INSTANCE, sourceRoomId: roomId } }, data: { importedAt }, select: { id: true, importedAt: true } });
  }

  it.each([
    ["an hour", new Date(Date.UTC(2026, 9, 20, 1)).toISOString()],
    ["years", "9999-12-31T23:59:59.999Z"],
  ])("an archive whose critiquesAsOf is %s after the export's clock exports beside a live room, stamp kept (M2)", async (_ahead, stamp) => {
    const now = new Date(Date.UTC(2026, 9, 20));
    await closedRooms(judge.id, 1, { title: () => "라이브 방" });
    await archive("skewed", "앞선 시계", stamp, new Date(Date.UTC(2026, 9, 1)));
    const r = await buildHistoryExport(db, judge.id, { now });
    if (!r.ok) throw new Error(r.error);
    // The live room's critiques are read now; the archive keeps the source server's later stamp.
    expect(r.data.sessions.map((s) => [s.title, s.critiquesAsOf])).toEqual([
      ["라이브 방", now.toISOString()],
      ["앞선 시계", stamp],
    ]);
    expect(r.data.exportedAt).toBe(now.toISOString());
  });

  it("an imported session the schema refuses ends the page before it, and alone answers unexportable with a skip (N2)", async () => {
    await closedRooms(judge.id, 1, { title: () => "라이브 방" });
    await archive("older", "오래된 기록", at(500), new Date(Date.UTC(2026, 9, 1)));
    const bad = await archive("bad", "고장 난 기록", at(500), new Date(Date.UTC(2026, 9, 2)));
    const whole = await buildHistoryExport(db, judge.id);
    expect(whole.ok && whole.data.sessions.map((s) => s.title)).toEqual(["라이브 방", "고장 난 기록", "오래된 기록"]);
    // Its stored critique now sits on an entry that isn't FINALIZED: "critique visibility".
    await db.archivedEntry.updateMany({ where: { sessionId: bad.id }, data: { status: "REVEALED" } });

    const first = await buildHistoryExport(db, judge.id);
    if (!first.ok) throw new Error(first.error);
    expect(first.data.sessions.map((s) => s.title)).toEqual(["라이브 방"]);
    expect(first.next).toBe(first.last);
    const second = await buildHistoryExport(db, judge.id, { before: cursor(first.next) });
    const skip = formatExportCursor({ phase: "archive", at: bad.importedAt, id: bad.id });
    expect(second).toEqual({ ok: false, kind: "unexportable", error: EXPORT_UNEXPORTABLE, skip });
    const third = await buildHistoryExport(db, judge.id, { before: cursor(skip) });
    expect(third.ok && third.data.sessions.map((s) => s.title)).toEqual(["오래된 기록"]);
    // A download pinned to the page shown before the change answers changed, never a shorter file.
    expect(await buildHistoryExport(db, judge.id, { until: cursor(whole.ok ? whole.last : null) })).toEqual({
      ok: false,
      kind: "changed",
      error: EXPORT_CHANGED,
    });
  });
});
