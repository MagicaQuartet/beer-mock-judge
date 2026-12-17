import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "@/test/sqlite";
import { makeCritique, makeManySheets, makeRoom, makeSheet, makeUser, resetRooms, seedTestStyles } from "@/test/rooms";
import { at, fileCritique, fileDraft, fileEntry, fileSession, fileSheet, historyFile } from "@/test/history-file";
import { historyExportSchema, type ExportSession } from "./export-format";
import { getMyHistory as getHistory, HISTORY_LIMIT } from "./history";
import { storeHistoryImport } from "./import";

const getMyHistory = async (...args: Parameters<typeof getHistory>) => (await getHistory(...args)).rows;

let db: PrismaClient;
let cleanup: () => Promise<void>;
type User = { id: string; username: string };
let head: User;
let judge: User;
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
  outsider = await makeUser(db, "outsider");
});

type RoomStatus = "JUDGING" | "CLOSED" | "TERMINATED";

/**
 * A room (head, judge) with two entries: every participant has a submitted
 * sheet on both, the first FINALIZED with a consensus and place set. Totals:
 * head 26, judge 40 (first); head 34, judge 30 (second).
 */
async function sharedRoom(status: RoomStatus, title: string) {
  const room = await makeRoom(db, head.id, { status, judges: [judge.id], entries: 2, inviteCode: null, title });
  const [first, second] = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
  await makeSheet(db, first.id, head.id, { submitted: true, flavor: 6, comment: "HEAD-COMMENT" }); // 26
  await makeSheet(db, first.id, judge.id, { submitted: true, flavor: 20 }); // 40
  await makeSheet(db, second.id, head.id, { submitted: true }); // 34
  await makeSheet(db, second.id, judge.id, { submitted: true, flavor: 10 }); // 30
  await db.entry.update({
    where: { id: first.id },
    data: { status: "FINALIZED", consensusScore: 41, consensusSummary: "CONSENSUS-SUMMARY", place: 2 },
  });
  await db.entry.update({ where: { id: second.id }, data: { status: "REVEALED" } });
  return { roomId: room.id, first: first.id, second: second.id };
}

describe("getMyHistory", () => {
  it("never includes another user's sheet, in the viewer's rooms or anyone else's", async () => {
    // The viewer's room is CLOSED, so every other judge's sheet there is one
    // the viewer may see on the room page: only the query's own-only filter
    // keeps it out of /history.
    const mine = await sharedRoom("CLOSED", "내 방");
    // A second room the viewer isn't in, with another user's sheet.
    const other = await makeRoom(db, outsider.id, { status: "CLOSED", entries: 1, inviteCode: null, title: "남의 방" });
    const [otherEntry] = await db.entry.findMany({ where: { roomId: other.id } });
    await makeSheet(db, otherEntry.id, outsider.id, { submitted: true, flavor: 0, comment: "OUTSIDER" }); // 20

    const rows = await getMyHistory(db, judge.id);
    expect(rows.map((r) => [r.entryId, r.total]).sort()).toEqual(
      [
        [mine.first, 40],
        [mine.second, 30],
      ].sort(),
    );
    const json = JSON.stringify(rows);
    expect(json).not.toContain("남의 방");
    expect(json).not.toContain(otherEntry.id);
    // No user ids at all, the viewer's own included.
    for (const user of [head, judge, outsider]) expect(json).not.toContain(user.id);

    // And the other users get only their own.
    expect((await getMyHistory(db, head.id)).map((r) => r.total).sort()).toEqual([26, 34]);
    expect((await getMyHistory(db, outsider.id)).map((r) => [r.entryId, r.roomTitle])).toEqual([
      [otherEntry.id, "남의 방"],
    ]);
  });

  it("lists the viewer's sheets newest first", async () => {
    const a = await sharedRoom("CLOSED", "첫 방");
    const b = await sharedRoom("JUDGING", "둘째 방");
    const order = [a.second, b.first, a.first, b.second];
    const judgeSheets = await db.scoresheet.findMany({ where: { participant: { userId: judge.id } } });
    for (const sheet of judgeSheets) {
      const rank = order.indexOf(sheet.entryId);
      await db.scoresheet.update({ where: { id: sheet.id }, data: { createdAt: new Date(Date.UTC(2026, 0, 10 - rank)) } });
    }
    expect((await getMyHistory(db, judge.id)).map((r) => r.entryId)).toEqual(order);
  });

  it("shows room title, entry label, style, the blind and final totals, consensus and place", async () => {
    const { first, second } = await sharedRoom("CLOSED", "결과 방");
    await db.entry.update({ where: { id: second }, data: { status: "FINALIZED", consensusScore: 33, place: 1 } });
    // The judge revised the second entry after the reveal: 30 blind → 32 final.
    const sheet = await db.scoresheet.findFirstOrThrow({ where: { entryId: second, participant: { userId: judge.id } } });
    await db.scoresheet.delete({ where: { id: sheet.id } });
    await makeSheet(db, second, judge.id, { submitted: true, flavor: 10, revisions: [32] });

    const rows = await getMyHistory(db, judge.id);
    const byEntry = new Map(rows.map((r) => [r.entryId, r]));
    expect(byEntry.get(first)).toMatchObject({
      roomTitle: "결과 방",
      roomStatus: "CLOSED",
      isSolo: false,
      entryLabel: "출품 1",
      entryStatus: "FINALIZED",
      style: { id: "1A", name: "American Light Lager" },
      blindTotal: 40,
      total: 40,
      consensus: { score: 41, summary: "CONSENSUS-SUMMARY" },
      place: 2,
    });
    expect(byEntry.get(second)).toMatchObject({
      entryLabel: "출품 2",
      style: { id: "21A", name: "American IPA" },
      blindTotal: 30,
      total: 32,
      consensus: { score: 33, summary: null },
      place: 1,
    });
  });

  it("a TERMINATED room's rows show only the viewer's sheet, with no consensus or place", async () => {
    // The columns are set on purpose: the gate, not the data, must hide them.
    const { first, second } = await sharedRoom("TERMINATED", "종료된 방");
    const rows = await getMyHistory(db, judge.id);
    expect(rows.map((r) => [r.entryId, r.total, r.consensus, r.place]).sort()).toEqual(
      [
        [first, 40, null, null],
        [second, 30, null, null],
      ].sort(),
    );
    const json = JSON.stringify(rows);
    expect(json).not.toContain("CONSENSUS-SUMMARY");
    expect(json).not.toContain("HEAD-COMMENT");
  });

  it("a JUDGING room shows a FINALIZED entry's consensus, and nothing for an entry not yet FINALIZED", async () => {
    const { first, second } = await sharedRoom("JUDGING", "심사 중");
    await db.entry.update({ where: { id: second }, data: { consensusScore: 20, consensusSummary: "EARLY", place: 1 } });
    const byEntry = new Map((await getMyHistory(db, judge.id)).map((r) => [r.entryId, r]));
    expect(byEntry.get(first)!.consensus).toEqual({ score: 41, summary: "CONSENSUS-SUMMARY" });
    expect(byEntry.get(second)!.consensus).toBeNull();
    expect(byEntry.get(second)!.place).toBeNull();
    expect(JSON.stringify([...byEntry.values()])).not.toContain("EARLY");
  });

  it("a draft has no blind total; a solo room shows its place without a consensus", async () => {
    const room = await makeRoom(db, judge.id, { status: "CLOSED", entries: 1, inviteCode: null, title: "혼자" });
    await db.room.update({ where: { id: room.id }, data: { isSolo: true } });
    const [first] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, first.id, judge.id, { submitted: true, flavor: 18 }); // 38
    await db.entry.update({ where: { id: first.id }, data: { status: "FINALIZED", place: 1 } });
    const terminated = await makeRoom(db, judge.id, { status: "TERMINATED", entries: 1, inviteCode: null });
    const [draftEntry] = await db.entry.findMany({ where: { roomId: terminated.id } });
    await makeSheet(db, draftEntry.id, judge.id, { flavor: 4 }); // a draft: 24

    const byEntry = new Map((await getMyHistory(db, judge.id)).map((r) => [r.entryId, r]));
    expect(byEntry.get(first.id)).toMatchObject({ isSolo: true, blindTotal: 38, total: 38, consensus: null, place: 1 });
    expect(byEntry.get(draftEntry.id)).toMatchObject({ submittedAt: null, blindTotal: null, total: 24, consensus: null });
    expect(byEntry.size).toBe(2);
  });

  it("ties on createdAt break by sheet id, newest id first", async () => {
    const { first, second } = await sharedRoom("CLOSED", "같은 시각");
    const when = new Date(Date.UTC(2026, 0, 5));
    await db.scoresheet.updateMany({ where: { participant: { userId: judge.id } }, data: { createdAt: when } });
    const byIdDesc = await db.scoresheet.findMany({
      where: { participant: { userId: judge.id } },
      orderBy: { id: "desc" },
      select: { entryId: true },
    });
    expect(byIdDesc.map((s) => s.entryId).sort()).toEqual([first, second].sort());
    expect((await getMyHistory(db, judge.id)).map((r) => r.entryId)).toEqual(byIdDesc.map((s) => s.entryId));
  });
});

describe("getMyHistory row cap", () => {
  it(`returns all ${HISTORY_LIMIT} sheets at exactly the cap, not truncated`, async () => {
    const entryIds = await makeManySheets(db, judge.id, HISTORY_LIMIT);
    const history = await getHistory(db, judge.id);
    expect(history.truncated).toBe(false);
    expect(history.rows.map((r) => r.entryId)).toEqual(entryIds);
  });

  it(`returns the newest ${HISTORY_LIMIT} of ${HISTORY_LIMIT + 1} sheets, truncated`, async () => {
    const entryIds = await makeManySheets(db, judge.id, HISTORY_LIMIT + 1);
    const history = await getHistory(db, judge.id);
    expect(history.truncated).toBe(true);
    expect(history.rows.map((r) => r.entryId)).toEqual(entryIds.slice(0, HISTORY_LIMIT));
    expect(history.rows.map((r) => r.entryId)).not.toContain(entryIds[HISTORY_LIMIT]);
  });

  it(`never reads more than ${HISTORY_LIMIT + 1} sheets from either source`, async () => {
    // Slicing alone would hide an unbounded read, so pin each query's own bound.
    const live: unknown[] = [];
    const archived: unknown[] = [];
    const recording = {
      scoresheet: {
        findMany: (arg: Parameters<PrismaClient["scoresheet"]["findMany"]>[0]) => {
          live.push(arg);
          return db.scoresheet.findMany(arg);
        },
      },
      archivedSheet: {
        findMany: (arg: Parameters<PrismaClient["archivedSheet"]["findMany"]>[0]) => {
          archived.push(arg);
          return db.archivedSheet.findMany(arg);
        },
      },
    } as unknown as Pick<PrismaClient, "scoresheet" | "archivedSheet">;
    await getHistory(recording, judge.id);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ take: HISTORY_LIMIT + 1 });
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({ take: HISTORY_LIMIT + 1 });
  });
});

// Imported sessions (#36): the viewer's own archived sheets, merged in.
describe("getMyHistory with imported sessions", () => {
  async function importFor(userId: string, sessions: ExportSession[]) {
    await db.$transaction((tx) => storeHistoryImport(tx, userId, historyExportSchema.parse(historyFile(sessions))));
  }
  const day = (d: number) => new Date(Date.UTC(2026, 0, d));
  async function setSortAt(sourceRoomId: string, when: Date) {
    await db.archivedSheet.updateMany({ where: { isMine: true, entry: { session: { sourceRoomId } } }, data: { sortAt: when } });
  }

  /**
   * `count` own archived sheets for `userId` in one session, one entry each,
   * the first newest (a minute apart, from `start`). Returns the entry ids,
   * newest first. Fixture only: more than 20 entries in a session is a state
   * the import never writes.
   */
  async function makeManyArchivedSheets(userId: string, count: number, start: Date): Promise<string[]> {
    await importFor(userId, [fileSession(`bulk-${start.getTime()}`, { entries: [] })]);
    const session = await db.archivedSession.findFirstOrThrow({ where: { userId, sourceRoomId: `bulk-${start.getTime()}` } });
    const entryIds = Array.from({ length: count }, (_, i) => `arch-${start.getTime()}-${String(i).padStart(4, "0")}`);
    await db.archivedEntry.createMany({
      data: entryIds.map((id, i) => ({
        id,
        sessionId: session.id,
        position: i + 1,
        label: `가져온 출품 ${i + 1}`,
        styleId: "21A",
        styleName: "American IPA",
        status: "FINALIZED",
      })),
    });
    await db.archivedSheet.createMany({
      data: entryIds.map((entryId, i) => ({
        entryId,
        ordinal: 0,
        author: "me",
        isMine: true,
        aromaComment: "",
        appearanceComment: "",
        flavorComment: "",
        mouthfeelComment: "",
        overallComment: "",
        descriptors: "",
        total: 30,
        updatedAt: start,
        sortAt: new Date(start.getTime() - i * 60_000),
      })),
    });
    return entryIds;
  }

  it("merges live and imported sheets newest first, and marks the source", async () => {
    const live = await sharedRoom("CLOSED", "이 서버의 방");
    await db.scoresheet.updateMany({ where: { entryId: live.first, participant: { userId: judge.id } }, data: { createdAt: day(10) } });
    await db.scoresheet.updateMany({ where: { entryId: live.second, participant: { userId: judge.id } }, data: { createdAt: day(8) } });
    await importFor(judge.id, [fileSession("newer", { title: "가져온 방 1" }), fileSession("older", { title: "가져온 방 2" })]);
    await setSortAt("newer", day(9));
    await setSortAt("older", day(7));

    const rows = await getMyHistory(db, judge.id);
    expect(rows.map((r) => [r.source, r.roomTitle, r.entryLabel])).toEqual([
      ["live", "이 서버의 방", "출품 1"],
      ["archive", "가져온 방 1", "출품 1"],
      ["live", "이 서버의 방", "출품 2"],
      ["archive", "가져온 방 2", "출품 1"],
    ]);
    const sessions = await db.archivedSession.findMany({ select: { id: true, sourceRoomId: true } });
    const newer = sessions.find((s) => s.sourceRoomId === "newer")!;
    expect(rows[1]).toMatchObject({ source: "archive", archiveId: newer.id, exporterUsername: "me", entryPosition: 1, total: 34, blindTotal: 34 });
    expect(rows[1]).not.toHaveProperty("roomId");
    expect(rows[0]).toMatchObject({ source: "live", roomId: expect.any(String), entryPosition: 1 });
    expect(rows[0]).not.toHaveProperty("archiveId");
    expect(rows[0]).not.toHaveProperty("exporterUsername");
  });

  it("an imported row's blind total is revision 1's, and its order key is the submission, not the last edit", async () => {
    // Submitted at minute 0, last edited (revised) at minute 600; blind 30 → now 36.
    const sheet = fileSheet("me", true, { totals: [30, 33, 36], updatedMinute: 600 });
    await importFor(judge.id, [fileSession("revised", { title: "가져온 수정 방", entries: [fileEntry(1, [sheet])] })]);
    // A live sheet created between the submission and the last edit.
    const live = await sharedRoom("CLOSED", "사이에 만든 방");
    const between = new Date(Date.parse(at(300)));
    await db.scoresheet.updateMany({ where: { participant: { userId: judge.id } }, data: { createdAt: between } });
    const rows = await getMyHistory(db, judge.id);
    expect(rows.map((r) => r.roomTitle)).toEqual(["사이에 만든 방", "사이에 만든 방", "가져온 수정 방"]);
    expect(rows[2]).toMatchObject({ blindTotal: 30, total: 36 });
    expect(live.first).toBeTruthy();
  });

  it("an imported draft sorts by its last edit", async () => {
    await importFor(judge.id, [fileSession("drafty", { title: "가져온 초안", status: "TERMINATED", entries: [fileEntry(1, [fileDraft("me", 600)], { status: "JUDGING" })] })]);
    const live = await sharedRoom("CLOSED", "더 이른 방");
    await db.scoresheet.updateMany({ where: { participant: { userId: judge.id } }, data: { createdAt: new Date(Date.parse(at(300))) } });
    const rows = await getMyHistory(db, judge.id);
    expect(rows.map((r) => r.roomTitle)).toEqual(["가져온 초안", "더 이른 방", "더 이른 방"]);
    expect(rows[0]).toMatchObject({ submittedAt: null, blindTotal: null, total: 19 });
    expect(live.first).toBeTruthy();
  });

  it("lists only the viewer's own sheets in the viewer's own imported sessions", async () => {
    await importFor(judge.id, [fileSession("mine", { title: "내가 가져온 방" })]);
    await importFor(outsider.id, [fileSession("theirs", { title: "OTHER-ARCHIVE" })]);
    const rows = await getMyHistory(db, judge.id);
    // The session also holds "other"'s sheet (isMine false): not a row.
    const mineSheet = await db.archivedSheet.findFirstOrThrow({ where: { isMine: true, entry: { session: { userId: judge.id } } } });
    expect(rows.map((r) => [r.source, r.roomTitle, r.entryId])).toEqual([["archive", "내가 가져온 방", mineSheet.entryId]]);
    expect(JSON.stringify(rows)).not.toContain("OTHER-ARCHIVE");
    expect((await getMyHistory(db, outsider.id)).map((r) => r.roomTitle)).toEqual(["OTHER-ARCHIVE"]);
  });

  it("gates an imported row's results like a live one", async () => {
    await importFor(judge.id, [
      fileSession("closed", { entries: [fileEntry(1, [fileSheet("me", true)], { consensus: { score: 40, summary: "요약" }, place: 1 })] }),
    ]);
    const [row] = await getMyHistory(db, judge.id);
    expect(row).toMatchObject({ consensus: { score: 40, summary: "요약" }, place: 1 });
    // Rows the import never writes: a TERMINATED session with results set.
    await db.archivedSession.updateMany({ data: { status: "TERMINATED" } });
    const [gated] = await getMyHistory(db, judge.id);
    expect(gated).toMatchObject({ consensus: null, place: null });
    expect(JSON.stringify(gated)).not.toContain("요약");
  });

  it(`at exactly ${HISTORY_LIMIT} rows across both sources, nothing is cut`, async () => {
    await makeManySheets(db, judge.id, HISTORY_LIMIT - 1);
    const [entryId] = await makeManyArchivedSheets(judge.id, 1, day(-1));
    const history = await getHistory(db, judge.id);
    expect(history.truncated).toBe(false);
    expect(history.rows).toHaveLength(HISTORY_LIMIT);
    expect(history.rows.at(-1)).toMatchObject({ source: "archive", entryId });
  });

  it(`past ${HISTORY_LIMIT} rows, the oldest across both sources is cut`, async () => {
    // makeManySheets' sheets run from 2026-01-01 back by minutes; the archived one is days older.
    await makeManySheets(db, judge.id, HISTORY_LIMIT);
    await makeManyArchivedSheets(judge.id, 1, day(-1));
    const history = await getHistory(db, judge.id);
    expect(history.truncated).toBe(true);
    expect(history.rows).toHaveLength(HISTORY_LIMIT);
    expect(history.rows.every((r) => r.source === "live")).toBe(true);
  });

  it("an imported sheet newer than every live one pushes the oldest live one out", async () => {
    const live = await makeManySheets(db, judge.id, HISTORY_LIMIT);
    await makeManyArchivedSheets(judge.id, 1, day(2));
    const history = await getHistory(db, judge.id);
    expect(history.truncated).toBe(true);
    expect(history.rows[0].source).toBe("archive");
    expect(history.rows.slice(1).map((r) => r.entryId)).toEqual(live.slice(0, HISTORY_LIMIT - 1));
  });

  it(`an archive-only history is capped too: the newest ${HISTORY_LIMIT} of ${HISTORY_LIMIT + 1}`, async () => {
    const ids = await makeManyArchivedSheets(judge.id, HISTORY_LIMIT + 1, day(5));
    const history = await getHistory(db, judge.id);
    expect(history.truncated).toBe(true);
    expect(history.rows.map((r) => r.entryId)).toEqual(ids.slice(0, HISTORY_LIMIT));
  });

  it(`with ${HISTORY_LIMIT + 2} imported sheets, the newest ${HISTORY_LIMIT} are read, not the oldest`, async () => {
    const ids = await makeManyArchivedSheets(judge.id, HISTORY_LIMIT + 2, day(5));
    const history = await getHistory(db, judge.id);
    expect(history.truncated).toBe(true);
    expect(history.rows.map((r) => r.entryId)).toEqual(ids.slice(0, HISTORY_LIMIT));
  });

  it(`an archive-only history of exactly ${HISTORY_LIMIT} is not cut`, async () => {
    const ids = await makeManyArchivedSheets(judge.id, HISTORY_LIMIT, day(5));
    const history = await getHistory(db, judge.id);
    expect(history.truncated).toBe(false);
    expect(history.rows.map((r) => r.entryId)).toEqual(ids);
  });
});

// #47: each row counts the critiques on the viewer's own sheet, as its entry or archive page shows them.
describe("getMyHistory: critique counts", () => {
  it("counts critiques on my own sheet only, never those on another judge's sheet in the same CLOSED room", async () => {
    const { first, second } = await sharedRoom("CLOSED", "첨삭 방");
    const mySheet = await db.scoresheet.findFirstOrThrow({ where: { entryId: first, participant: { userId: judge.id } } });
    const headSheet = await db.scoresheet.findFirstOrThrow({ where: { entryId: first, participant: { userId: head.id } } });
    await makeCritique(db, mySheet.id, head.id);
    // Another judge's sheet, visible on the room page, with two critiques: none may count on my row.
    const third = await makeUser(db, "third");
    const room = await db.entry.findUniqueOrThrow({ where: { id: first }, select: { roomId: true } });
    await db.participant.create({ data: { roomId: room.roomId, userId: third.id } });
    await makeCritique(db, headSheet.id, judge.id);
    await makeCritique(db, headSheet.id, third.id);
    const rows = await getMyHistory(db, judge.id);
    const byEntry = new Map(rows.map((r) => [r.entryId, r.critiqueCount]));
    expect(byEntry.get(first)).toBe(1);
    // The second entry is REVEALED, not FINALIZED: nothing to count.
    expect(byEntry.get(second)).toBe(0);
    // The head's own row counts the two on their sheet.
    expect(new Map((await getMyHistory(db, head.id)).map((r) => [r.entryId, r.critiqueCount])).get(first)).toBe(2);
  });

  it("counts only authors who are participants of the room, as the entry page does", async () => {
    const { first } = await sharedRoom("CLOSED", "첨삭 방");
    const mySheet = await db.scoresheet.findFirstOrThrow({ where: { entryId: first, participant: { userId: judge.id } } });
    await makeCritique(db, mySheet.id, head.id);
    const elsewhere = await makeRoom(db, outsider.id, { status: "CLOSED", entries: 1, inviteCode: null });
    const stranger = await db.participant.findFirstOrThrow({ where: { roomId: elsewhere.id } });
    await db.sheetCritique.create({ data: { sheetId: mySheet.id, authorId: stranger.id, generalNote: "x" } });
    expect((await getMyHistory(db, judge.id)).find((r) => r.entryId === first)!.critiqueCount).toBe(1);
  });

  it.each([
    ["a JUDGING room's FINALIZED entry", "JUDGING", 1],
    ["a TERMINATED room", "TERMINATED", 0],
  ] as const)("is gated like the entry page: %s", async (_c, status, expected) => {
    const { first } = await sharedRoom(status, "방");
    const mySheet = await db.scoresheet.findFirstOrThrow({ where: { entryId: first, participant: { userId: judge.id } } });
    await makeCritique(db, mySheet.id, head.id);
    expect((await getMyHistory(db, judge.id)).find((r) => r.entryId === first)!.critiqueCount).toBe(expected);
  });

  it("a draft counts nothing, whatever rows exist", async () => {
    const { first } = await sharedRoom("CLOSED", "방");
    const mySheet = await db.scoresheet.findFirstOrThrow({ where: { entryId: first, participant: { userId: judge.id } } });
    await makeCritique(db, mySheet.id, head.id);
    await db.scoresheet.update({ where: { id: mySheet.id }, data: { submittedAt: null } });
    expect((await getMyHistory(db, judge.id)).find((r) => r.entryId === first)!.critiqueCount).toBe(0);
  });

  it("an archived row counts its critiques, gated on the archive's statuses and critiquesAsOf", async () => {
    const file = historyExportSchema.parse(
      historyFile([
        fileSession("r1", {
          critiquesAsOf: at(500),
          entries: [
            fileEntry(1, [fileSheet("me", true, { critiques: [fileCritique("zed"), fileCritique("amy")] }), fileSheet("zed", false, { critiques: [fileCritique("me", true)] })]),
          ],
        }),
      ]),
    );
    await db.$transaction((tx) => storeHistoryImport(tx, judge.id, file));
    const count = async () => (await getMyHistory(db, judge.id)).map((r) => r.critiqueCount);
    // My sheet's two, not zed's sheet's one.
    expect(await count()).toEqual([2]);
    await db.archivedSession.updateMany({ data: { critiquesAsOf: null } });
    expect(await count()).toEqual([0]);
    await db.archivedSession.updateMany({ data: { critiquesAsOf: new Date(at(500)) } });
    await db.archivedEntry.updateMany({ data: { status: "REVEALED" } });
    expect(await count()).toEqual([0]);
    await db.archivedEntry.updateMany({ data: { status: "FINALIZED" } });
    await db.archivedSession.updateMany({ data: { status: "TERMINATED" } });
    expect(await count()).toEqual([0]);
    // An unsubmitted sheet of mine counts nothing, whatever rows exist (PR #49).
    await db.archivedSession.updateMany({ data: { status: "CLOSED" } });
    expect(await count()).toEqual([2]);
    await db.archivedSheet.updateMany({ where: { isMine: true }, data: { submittedAt: null } });
    expect(await count()).toEqual([0]);
  });
});
