import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "@/test/sqlite";
import {
  asV1,
  at,
  content,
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
import { randomUUID } from "node:crypto";
import type { ExportCritique, ExportSession, HistoryExport, HistoryExportV1 } from "@/lib/rooms/export-format";
import type { ExportCursor } from "@/lib/rooms/export";

// The history import action (#36) against REAL SQLite: server B is the
// `@/lib/db` mock (with withOverrides, as in consensus.test.ts); servers A and C
// are separate throwaway databases, each with its own seeded instance id.

const { testDb, overrides } = await vi.hoisted(async () => {
  const { createTestDb } = await import("@/test/sqlite");
  return { testDb: await createTestDb(), overrides: new Map() };
});
const dbB = testDb.db;
vi.mock("@/lib/db", async (importOriginal) => {
  const { withOverrides } = await import("@/test/db-overrides");
  // The real WRITE_TX_OPTIONS, so the pin test checks the shipped value.
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { WRITE_TX_OPTIONS: actual.WRITE_TX_OPTIONS, db: withOverrides(testDb.db, overrides) };
});

class RedirectSentinel extends Error {
  constructor(public url: string) {
    super(`REDIRECT ${url}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new RedirectSentinel(url);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const currentUser = vi.fn<() => Promise<{ id: string; username: string } | null>>();
vi.mock("@/lib/auth/session", () => ({ getCurrentUser: () => currentUser() }));

const { importHistory } = await import("./history");
const { buildHistoryExport, getInstanceId, SESSION_MAX_BYTES } = await import("@/lib/rooms/export");
const { getArchivedSessionView } = await import("@/lib/rooms/archive");
const { getRoomView } = await import("@/lib/rooms/view");
const { getMyHistory } = await import("@/lib/rooms/history");
const { parseHistoryFile, storeHistoryImport } = await import("@/lib/rooms/import");
const { parseExportCursor } = await import("@/lib/rooms/export");
const { revalidatePath } = await import("next/cache");

const MSG = {
  noFile: "파일을 선택해 주세요.",
  tooLarge: "파일이 너무 큽니다(최대 3MB).",
  notHistory: "기록 파일 형식이 아닙니다.",
  badVersion: "지원하지 않는 버전의 기록 파일입니다. 이 앱보다 새로운 버전에서 내보낸 파일이라면 앱을 업데이트한 뒤 다시 가져와 주세요.",
  invalid: "파일 내용이 올바르지 않습니다.",
  conflict: "다른 가져오기와 겹쳐 처리하지 못했습니다. 아무것도 저장되지 않았으니 다시 시도해 주세요.",
  archiveFull:
    "가져온 기록은 한 사람당 세션 200개, 채점표 10,000개, 수정 이력 50,000개, 첨삭 50,000개까지 보관할 수 있습니다. 아무것도 저장되지 않았습니다.",
  busy: "요청이 몰려 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.",
  clockAhead: "파일에 적힌 첨삭 시각이 이 서버의 시각보다 하루 넘게 앞서 있습니다. 방이 있던 서버나 이 서버의 시계가 맞는지 확인해 주세요.",
  tooBig: (title: string) =>
    `가져오면 다시 내보낼 수 없을 만큼 커지는 세션이 있습니다("${title}": 기록 파일 한 개의 한도 3MB 초과). 아무것도 저장되지 않았습니다.`,
};
const notice = (created: number, skipped: number) => `${created}개 세션을 가져왔습니다(${skipped}개는 이미 있음).`;
const refreshNotice = (created: number, skipped: number, refreshed: number) =>
  `${created}개 세션을 가져왔습니다(${skipped}개는 이미 있음, ${refreshed}개는 첨삭만 새로 반영함).`;

type User = { id: string; username: string };
let dbA: PrismaClient;
let dbC: PrismaClient;
const cleanups: (() => Promise<void>)[] = [];
let me: User;
let other: User;

beforeAll(async () => {
  await seedTestStyles(dbB);
  for (const set of [(d: PrismaClient) => (dbA = d), (d: PrismaClient) => (dbC = d)]) {
    const t = await createTestDb();
    set(t.db);
    await seedTestStyles(t.db);
    cleanups.push(t.cleanup);
  }
});
afterAll(async () => {
  await testDb.cleanup();
  for (const c of cleanups) await c();
});
afterEach(() => overrides.clear());
beforeEach(async () => {
  for (const d of [dbA, dbB, dbC]) {
    await d.archivedSession.deleteMany();
    await resetRooms(d);
  }
  me = await makeUser(dbB, "me");
  other = await makeUser(dbB, "other");
  currentUser.mockResolvedValue(me);
});

function upload(body: string | HistoryExport, name = "history.json"): FormData {
  const fd = new FormData();
  fd.set("file", new File([typeof body === "string" ? body : JSON.stringify(body)], name, { type: "application/json" }));
  return fd;
}

/** Every archive row on B, ids included: "nothing written" compares this before and after. */
async function archiveSnapshot(db: PrismaClient = dbB) {
  return {
    sessions: await db.archivedSession.findMany({ orderBy: { id: "asc" } }),
    entries: await db.archivedEntry.count(),
    sheets: await db.archivedSheet.count(),
    revisions: await db.archivedRevision.count(),
    critiques: await db.archivedCritique.count(),
  };
}
const EMPTY = { sessions: [], entries: 0, sheets: 0, revisions: 0, critiques: 0 };

type Delegate = Record<string, (args: unknown) => Promise<unknown>>;
/** Replace "model.method" inside the action's transaction (the overrides don't reach `tx`, #24). */
function overrideInTx(replacements: Record<string, (real: Delegate) => (args: never) => unknown>) {
  overrides.set("$transaction", (cb: (tx: unknown) => Promise<unknown>, options: unknown) =>
    dbB.$transaction(
      (tx) =>
        cb(
          new Proxy(tx, {
            get(target, prop) {
              const value = target[prop as keyof typeof target];
              if (typeof prop !== "string" || !Object.keys(replacements).some((k) => k.startsWith(`${prop}.`))) return value;
              return new Proxy(value as object, {
                get(delegate, m) {
                  const make = replacements[`${prop}.${String(m)}`];
                  return make ? make(delegate as Delegate) : (delegate as Delegate)[m as string];
                },
              });
            },
          }),
        ),
      options as never,
    ),
  );
}

describe("importHistory: who", () => {
  it("sends a logged-out visitor to login and writes nothing", async () => {
    currentUser.mockResolvedValue(null);
    await expect(importHistory({}, upload(historyFile([fileSession("r1")])))).rejects.toMatchObject({
      url: "/login?next=%2Fhistory",
    });
    expect(await archiveSnapshot()).toEqual(EMPTY);
  });

  it("stores the sessions for the session user only, and refreshes /history", async () => {
    vi.mocked(revalidatePath).mockClear();
    expect(await importHistory({}, upload(historyFile([fileSession("r1")])))).toEqual({ notice: notice(1, 0) });
    const sessions = await dbB.archivedSession.findMany({ select: { userId: true, sourceRoomId: true } });
    expect(sessions).toEqual([{ userId: me.id, sourceRoomId: "r1" }]);
    expect(revalidatePath).toHaveBeenCalledWith("/history");
  });
});

/** On A: a CLOSED room with results and revisions, a TERMINATED room with my draft, a CLOSED solo room. */
async function worldOnA() {
  // Not "headjudge" (the file fixtures' default), so a hard-coded headName would show.
  const head = await makeUser(dbA, "seoul_head");
  const judge = await makeUser(dbA, "me");
  const third = await makeUser(dbA, "third");
  const closed = await makeRoom(dbA, head.id, { status: "CLOSED", judges: [judge.id, third.id], entries: 2, inviteCode: null, title: "토요 플라이트" });
  await dbA.room.update({ where: { id: closed.id }, data: { closedAt: new Date(Date.UTC(2026, 9, 3)) } });
  const [e1, e2] = await dbA.entry.findMany({ where: { roomId: closed.id }, orderBy: { position: "asc" } });
  await dbA.entry.update({ where: { id: e1.id }, data: { notes: "병 라벨 없음" } });
  const headE1 = await makeSheet(dbA, e1.id, head.id, { submitted: true, comment: "몰트 향" });
  // Blind 26, then 30, then 28: three revisions with different totals.
  const judgeE1 = await makeSheet(dbA, e1.id, judge.id, { submitted: true, flavor: 6, revisions: [30, 28] });
  await makeSheet(dbA, e1.id, third.id, { submitted: true, flavor: 20 });
  const headE2 = await makeSheet(dbA, e2.id, head.id, { submitted: true });
  await makeSheet(dbA, e2.id, judge.id, { submitted: true, flavor: 12 });
  await makeSheet(dbA, e2.id, third.id, { submitted: true, flavor: 11 });
  await dbA.scoresheet.updateMany({ where: { entryId: e1.id }, data: { descriptors: "bready,floral" } });
  // The revised sheet's last edit is later than its submission.
  await dbA.scoresheet.updateMany({
    where: { entryId: e1.id, participant: { userId: judge.id } },
    data: { submittedAt: new Date(Date.UTC(2026, 9, 2, 10)), updatedAt: new Date(Date.UTC(2026, 9, 2, 11)) },
  });
  await dbA.entry.update({ where: { id: e1.id }, data: { status: "FINALIZED", consensusScore: 33, consensusSummary: "균형이 좋음\n홉 부족", place: 2 } });
  await dbA.entry.update({ where: { id: e2.id }, data: { status: "FINALIZED", consensusScore: 34, place: 1 } });
  // Critiques (#47): on my sheet by two others, mine on the head's sheet (every note), and one on another entry.
  await makeCritique(dbA, judgeE1.id, third.id, { aromaNote: "향 점수가 후함", generalNote: "" });
  await makeCritique(dbA, judgeE1.id, head.id, { generalNote: "좋은 묘사\n다만 외관이 짧음" });
  await makeCritique(dbA, headE1.id, judge.id, {
    aromaNote: "a",
    appearanceNote: "b",
    flavorNote: "c",
    mouthfeelNote: "d",
    overallNote: "e",
    generalNote: "f",
  });
  await makeCritique(dbA, headE2.id, third.id, { flavorNote: "쓴맛 언급 없음" });

  const terminated = await makeRoom(dbA, head.id, { status: "TERMINATED", judges: [judge.id], entries: 1, inviteCode: null, title: "종료된 방" });
  await dbA.room.update({ where: { id: terminated.id }, data: { terminatedAt: new Date(Date.UTC(2026, 9, 4)) } });
  const [t1] = await dbA.entry.findMany({ where: { roomId: terminated.id } });
  await makeSheet(dbA, t1.id, head.id, { submitted: true });
  await makeSheet(dbA, t1.id, judge.id, { flavor: 3 });
  await dbA.scoresheet.updateMany({ where: { entryId: t1.id, participant: { userId: judge.id } }, data: { aromaScore: null, total: 15 } });

  const solo = await makeRoom(dbA, judge.id, { status: "CLOSED", entries: 1, inviteCode: null, title: "혼자" });
  await dbA.room.update({ where: { id: solo.id }, data: { isSolo: true, closedAt: new Date(Date.UTC(2026, 9, 5)) } });
  const [s1] = await dbA.entry.findMany({ where: { roomId: solo.id } });
  await makeSheet(dbA, s1.id, judge.id, { submitted: true, flavor: 18 });
  await dbA.entry.update({ where: { id: s1.id }, data: { status: "FINALIZED", place: 1 } });
  return { judge, rooms: [closed.id, terminated.id, solo.id] };
}

/**
 * A view with everything server-specific dropped: ids, version, the viewer's
 * head flag, participants, and (#47) each critique block's sheet id (the
 * room's posts to a sheet; an archive's has none).
 */
function comparable(view: object | null): unknown {
  if (view === null) return null;
  const without = (row: object, keys: string[]) => Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)));
  const room = view as { entries: object[] };
  return {
    ...without(room, ["id", "version", "viewerIsHead", "inviteCode", "participants", "archive"]),
    entries: room.entries.map((entry) => withoutKey(without(entry, ["id"]), "sheetId")),
  };
}

/** `value` with `key` dropped from every object in it, at any depth (Dates kept). */
function withoutKey(value: unknown, key: string): unknown {
  if (Array.isArray(value)) return value.map((v) => withoutKey(v, key));
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== key).map(([k, v]) => [k, withoutKey(v, key)]));
}

/** A's room page as the judge saw it, every critique included (the export reads it this way). */
const roomOnA = (roomId: string, userId: string) => getRoomView(dbA, roomId, userId, { allCritiques: true });

async function exportJson(db: PrismaClient, userId: string): Promise<string> {
  const r = await buildHistoryExport(db, userId);
  if (!r.ok) throw new Error(r.error);
  return r.json;
}

describe("importHistory: round trips", () => {
  it("A → B: B's archive view matches A's room view, ignoring ids", async () => {
    const { judge, rooms } = await worldOnA();
    expect(await importHistory({}, upload(await exportJson(dbA, judge.id)))).toEqual({ notice: notice(3, 0) });

    const instanceA = await getInstanceId(dbA);
    for (const roomId of rooms) {
      const archived = await dbB.archivedSession.findUniqueOrThrow({
        where: { userId_sourceInstanceId_sourceRoomId: { userId: me.id, sourceInstanceId: instanceA, sourceRoomId: roomId } },
      });
      const onA = await roomOnA(roomId, judge.id);
      const onB = await getArchivedSessionView(dbB, archived.id, me.id);
      expect(onA).not.toBeNull();
      expect(comparable(onB)).toEqual(comparable(onA));
    }
    // The critiques came along (#47): all four, read-only, and the comparison above isn't vacuous.
    expect(await dbB.archivedCritique.count()).toBe(4);
    const closed = await dbB.archivedSession.findFirstOrThrow({ where: { title: "토요 플라이트" } });
    const view = await getArchivedSessionView(dbB, closed.id, me.id);
    const mySheet = view!.entries[0].mySheet!;
    expect(mySheet.critiques).toMatchObject({ sheetId: null, items: [{ author: "seoul_head" }, { author: "third" }] });
    expect(view!.entries[0].sheets.find((s) => s.author === "seoul_head")!.critiques!.items).toMatchObject([
      { author: "me", isMine: true, notes: { aromaNote: "a", generalNote: "f" } },
    ]);
    // And B's /history lists my four sheets from A.
    const history = await getMyHistory(dbB, me.id);
    expect(history.rows.map((r) => [r.source, r.roomTitle, r.entryLabel, r.total]).sort()).toEqual(
      [
        ["archive", "토요 플라이트", "출품 1", 28],
        ["archive", "토요 플라이트", "출품 2", 32],
        ["archive", "종료된 방", "출품 1", 15],
        ["archive", "혼자", "출품 1", 38],
      ].sort(),
    );
  });

  it("A → B → C: C's archive view still matches A's room view, and keeps the finish time and exporter", async () => {
    const { judge, rooms } = await worldOnA();
    await importHistory({}, upload(await exportJson(dbA, judge.id)));
    const parsed = parseHistoryFile(await exportJson(dbB, me.id));
    if (!parsed.ok) throw new Error(parsed.error);
    const userC = await makeUser(dbC, "carol");
    await dbC.$transaction((tx) => storeHistoryImport(tx, userC.id, parsed.data));

    const instanceA = await getInstanceId(dbA);
    for (const roomId of rooms) {
      const onC = await dbC.archivedSession.findUniqueOrThrow({
        where: { userId_sourceInstanceId_sourceRoomId: { userId: userC.id, sourceInstanceId: instanceA, sourceRoomId: roomId } },
      });
      const roomA = await dbA.room.findUniqueOrThrow({ where: { id: roomId } });
      // The first exporter ("me" on A), not the re-exporter on B ("me" too) nor C's user: pinned below with alice.
      expect(onC.exporterUsername).toBe("me");
      expect(onC.closedAt).toEqual(roomA.closedAt ?? roomA.terminatedAt);
      expect(comparable(await getArchivedSessionView(dbC, onC.id, userC.id))).toEqual(comparable(await roomOnA(roomId, judge.id)));
      // A's stamp for the critiques travels unchanged (one session key, one clock).
      const onB = await dbB.archivedSession.findFirstOrThrow({ where: { sourceRoomId: roomId } });
      expect(onC.critiquesAsOf).toEqual(onB.critiquesAsOf);
    }
  });

  it("A → B → C keeps the first exporter's name for the label", async () => {
    // bob imports alice's file on B, then exports from B; C must still say alice.
    const fromAlice = historyFile([fileSession("r1", { exportedBy: "alice" })], { exporter: { username: "alice" } });
    await importHistory({}, upload(fromAlice));
    const parsed = parseHistoryFile(await exportJson(dbB, me.id));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.exporter.username).toBe("me");
    expect(parsed.data.sessions.map((s) => s.exportedBy)).toEqual(["alice"]);
    const userC = await makeUser(dbC, "carol");
    await dbC.$transaction((tx) => storeHistoryImport(tx, userC.id, parsed.data));
    expect((await dbC.archivedSession.findFirstOrThrow()).exporterUsername).toBe("alice");
  });

  it("a history exported in two pages comes back whole, whichever page is imported first", async () => {
    const judge = await makeUser(dbA, "me");
    for (let i = 0; i < 3; i++) {
      const room = await makeRoom(dbA, judge.id, { status: "CLOSED", entries: 1, inviteCode: null, title: `방 ${i}` });
      await dbA.room.update({ where: { id: room.id }, data: { createdAt: new Date(Date.UTC(2026, 0, 1 + i)) } });
      const [e] = await dbA.entry.findMany({ where: { roomId: room.id } });
      await makeSheet(dbA, e.id, judge.id, { submitted: true });
    }
    const first = await buildHistoryExport(dbA, judge.id, { limits: { sessions: 2 } });
    if (!first.ok || !first.next) throw new Error("expected two pages");
    const second = await buildHistoryExport(dbA, judge.id, { before: parseExportCursor(first.next) as ExportCursor, limits: { sessions: 2 } });
    if (!second.ok || second.next) throw new Error("expected the last page");
    expect([first.data.sessions.length, second.data.sessions.length]).toEqual([2, 1]);

    const titles = async () => (await dbB.archivedSession.findMany({ where: { userId: me.id } })).map((s) => s.title).sort();
    expect(await importHistory({}, upload(second.json))).toEqual({ notice: notice(1, 0) });
    expect(await importHistory({}, upload(first.json))).toEqual({ notice: notice(2, 0) });
    expect(await titles()).toEqual(["방 0", "방 1", "방 2"]);
    // The other order, for the other user; and a repeat adds nothing.
    currentUser.mockResolvedValue(other);
    expect(await importHistory({}, upload(first.json))).toEqual({ notice: notice(2, 0) });
    expect(await importHistory({}, upload(second.json))).toEqual({ notice: notice(1, 0) });
    expect(await importHistory({}, upload(first.json))).toEqual({ notice: notice(0, 2) });
    expect((await dbB.archivedSession.findMany({ where: { userId: other.id } })).map((s) => s.title).sort()).toEqual(["방 0", "방 1", "방 2"]);
  });
});

describe("importHistory: dedupe", () => {
  const file = () => historyFile([fileSession("r1"), fileSession("r2")]);

  it("a second import of the same file writes nothing", async () => {
    await importHistory({}, upload(file()));
    const before = await archiveSnapshot();
    expect(await importHistory({}, upload(file()))).toEqual({ notice: notice(0, 2) });
    expect(await archiveSnapshot()).toEqual(before);
  });

  it("imports only the sessions that are new", async () => {
    await importHistory({}, upload(historyFile([fileSession("r1")])));
    expect(await importHistory({}, upload(file()))).toEqual({ notice: notice(1, 1) });
    expect((await dbB.archivedSession.findMany({ select: { sourceRoomId: true } })).map((s) => s.sourceRoomId).sort()).toEqual(["r1", "r2"]);
  });

  it("the key is per importing user: another user's copy doesn't block mine", async () => {
    currentUser.mockResolvedValue(other);
    await importHistory({}, upload(file()));
    currentUser.mockResolvedValue(me);
    expect(await importHistory({}, upload(file()))).toEqual({ notice: notice(2, 0) });
    expect(await dbB.archivedSession.count({ where: { userId: me.id } })).toBe(2);
  });

  it("the key includes the source server: the same room id from another server is new", async () => {
    await importHistory({}, upload(file()));
    const fromElsewhere = historyFile([fileSession("r1", { sourceInstanceId: "b".repeat(32) })]);
    expect(await importHistory({}, upload(fromElsewhere))).toEqual({ notice: notice(1, 0) });
  });

  it.each(["CLOSED", "TERMINATED"] as const)(
    "a session from this server whose %s room is still here with me and my sheet is skipped, and says so",
    async (status) => {
      const room = await makeRoom(dbB, me.id, { status, entries: 1, inviteCode: null });
      if (status === "TERMINATED") await dbB.room.update({ where: { id: room.id }, data: { terminatedAt: new Date() } });
      const [entry] = await dbB.entry.findMany({ where: { roomId: room.id } });
      await makeSheet(dbB, entry.id, me.id, { submitted: true });
      expect(await importHistory({}, upload(await exportJson(dbB, me.id)))).toEqual({
        notice: "0개 세션을 가져왔습니다(0개는 이미 있음, 1개는 이 서버에 있는 방이라 건너뜀).",
      });
      expect(await archiveSnapshot()).toEqual(EMPTY);
    },
  );

  it("a session from this server whose room finished in another status is imported (not equivalent)", async () => {
    const instanceB = await getInstanceId(dbB);
    // The room here is CLOSED with my sheet; the file says TERMINATED (an older state of it).
    const room = await makeRoom(dbB, me.id, { status: "CLOSED", entries: 1, inviteCode: null });
    const [entry] = await dbB.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(dbB, entry.id, me.id, { submitted: true });
    const f = historyFile([fileSession(room.id, { sourceInstanceId: instanceB, status: "TERMINATED", entries: [fileEntry(1, [fileSheet("me", true)])] })]);
    expect(await importHistory({}, upload(f))).toEqual({ notice: notice(1, 0) });
  });

  it("a session from this server whose finished room has me but no sheet of mine is imported", async () => {
    const instanceB = await getInstanceId(dbB);
    const room = await makeRoom(dbB, other.id, { status: "TERMINATED", judges: [me.id], entries: 1, inviteCode: null });
    const [entry] = await dbB.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(dbB, entry.id, other.id, { submitted: true });
    const f = historyFile([fileSession(room.id, { sourceInstanceId: instanceB })]);
    expect(await importHistory({}, upload(f))).toEqual({ notice: notice(1, 0) });
  });

  it("after a restore that lost the room, a session from this server is imported as an archive", async () => {
    // Exported from B, then B was restored from a copy that predates the room.
    const room = await makeRoom(dbB, me.id, { status: "CLOSED", entries: 1, inviteCode: null, title: "백업 뒤의 방" });
    const [entry] = await dbB.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(dbB, entry.id, me.id, { submitted: true });
    const json = await exportJson(dbB, me.id);
    await dbB.room.delete({ where: { id: room.id } });
    expect(await importHistory({}, upload(json))).toEqual({ notice: notice(1, 0) });
    expect((await dbB.archivedSession.findFirstOrThrow()).title).toBe("백업 뒤의 방");
  });

  it.each(["LOBBY", "JUDGING"] as const)(
    "a session from this server whose room is back in %s (restored) is imported, not skipped",
    async (status) => {
      const instanceB = await getInstanceId(dbB);
      const room = await makeRoom(dbB, me.id, { status, entries: 1, inviteCode: null });
      expect(await importHistory({}, upload(historyFile([fileSession(room.id, { sourceInstanceId: instanceB, title: "끝났던 방" })])))).toEqual({
        notice: notice(1, 0),
      });
      expect((await dbB.archivedSession.findFirstOrThrow()).title).toBe("끝났던 방");
    },
  );

  it("a session from this server whose room is here but without me is imported, not skipped", async () => {
    const instanceB = await getInstanceId(dbB);
    const room = await makeRoom(dbB, other.id, { status: "CLOSED", entries: 1, inviteCode: null });
    const [entry] = await dbB.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(dbB, entry.id, other.id, { submitted: true });
    const f = historyFile([fileSession(room.id, { sourceInstanceId: instanceB })]);
    expect(await importHistory({}, upload(f))).toEqual({ notice: notice(1, 0) });
    // And the other user, who is in it, is told it's a room here.
    currentUser.mockResolvedValue(other);
    expect(await importHistory({}, upload(f))).toEqual({ notice: "0개 세션을 가져왔습니다(0개는 이미 있음, 1개는 이 서버에 있는 방이라 건너뜀)." });
  });

  it("a re-export from B, imported on C, keeps A's key", async () => {
    const instanceA = await getInstanceId(dbA);
    const userA = await makeUser(dbA, "me");
    // The room exists on A with the user in it (ids may be set explicitly in fixtures).
    await dbA.room.create({
      data: {
        id: "roomOnA",
        title: "A의 방",
        status: "CLOSED",
        headUserId: userA.id,
        participants: { create: { userId: userA.id, role: "HEAD" } },
        entries: { create: { position: 1, label: "출품 1", styleId: "21A", status: "FINALIZED" } },
      },
    });
    const [entryA] = await dbA.entry.findMany({ where: { roomId: "roomOnA" } });
    await makeSheet(dbA, entryA.id, userA.id, { submitted: true });
    const fromA = historyFile([fileSession("roomOnA", { sourceInstanceId: instanceA })], { source: { instanceId: instanceA } });
    await importHistory({}, upload(fromA));
    const reExport = await buildHistoryExport(dbB, me.id);
    if (!reExport.ok) throw new Error(reExport.error);
    expect(reExport.data.source.instanceId).toBe(await getInstanceId(dbB));
    expect(reExport.data.sessions.map((s) => [s.sourceInstanceId, s.sourceRoomId])).toEqual([[instanceA, "roomOnA"]]);

    const userC = await makeUser(dbC, "me");
    const parsed = parseHistoryFile(reExport.json);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(await dbC.$transaction((tx) => storeHistoryImport(tx, userC.id, parsed.data))).toEqual({ created: 1, skipped: 0, live: 0, refreshed: 0 });
    expect(await dbC.archivedSession.findMany({ select: { sourceInstanceId: true, sourceRoomId: true } })).toEqual([
      { sourceInstanceId: instanceA, sourceRoomId: "roomOnA" },
    ]);
    // And back on A, where the room still is with the user, it is skipped.
    expect(await dbA.$transaction((tx) => storeHistoryImport(tx, userA.id, parsed.data))).toEqual({ created: 0, skipped: 0, live: 1, refreshed: 0 });
    expect(await dbA.archivedSession.count()).toBe(0);
  });
});

describe("importHistory: critiques (#47)", () => {
  /** Session "r1", CLOSED, critiques read at `minute`: `mine` on my sheet, `others` on the other judge's. */
  const critiqued = (minute: number, mine: ReturnType<typeof fileCritique>[], others: ReturnType<typeof fileCritique>[] = [], overrides: Partial<ExportSession> = {}) =>
    fileSession("r1", {
      critiquesAsOf: at(minute),
      entries: [fileEntry(1, [fileSheet("me", true, { critiques: mine }), fileSheet("other", false, { critiques: others })])],
      ...overrides,
    });
  /** Every stored critique as [sheet author, ordinal, author, isMine, general note], by sheet then file order. */
  const stored = async () =>
    (
      await dbB.archivedCritique.findMany({
        orderBy: [{ sheet: { author: "asc" } }, { ordinal: "asc" }],
        select: { ordinal: true, author: true, isMine: true, generalNote: true, sheet: { select: { author: true } } },
      })
    ).map((c) => [c.sheet.author, c.ordinal, c.author, c.isMine, c.generalNote]);
  const session = () => dbB.archivedSession.findFirstOrThrow({ where: { sourceRoomId: "r1" } });
  /**
   * Every archive row except critiques, the session's critiquesAsOf and the
   * sheets' critiqueBytes (their size, which moves with them): what a refresh
   * must leave alone. exportBytes stays when the stamp keeps its length.
   */
  const restOfArchive = async () => ({
    sessions: withoutKey(await dbB.archivedSession.findMany({ orderBy: { id: "asc" } }), "critiquesAsOf"),
    entries: await dbB.archivedEntry.findMany({ orderBy: { id: "asc" } }),
    sheets: withoutKey(await dbB.archivedSheet.findMany({ orderBy: { id: "asc" } }), "critiqueBytes"),
    revisions: await dbB.archivedRevision.findMany({ orderBy: { id: "asc" } }),
  });

  it("a v1 file still imports, with no critiques and no critiquesAsOf", async () => {
    const v1: HistoryExportV1 = asV1(historyFile([fileSession("r1")]));
    expect(await importHistory({}, upload(v1 as never))).toEqual({ notice: notice(1, 0) });
    expect((await session()).critiquesAsOf).toBeNull();
    expect(await dbB.archivedCritique.count()).toBe(0);
    const view = await getArchivedSessionView(dbB, (await session()).id, me.id);
    expect(view!.entries[0].sheets.map((s) => s.critiques)).toEqual([undefined, undefined]);
  });

  it("a v2 file stores each critique in file order, with its session's critiquesAsOf", async () => {
    const file = historyFile([critiqued(500, [fileCritique("other"), fileCritique("third")], [fileCritique("me", true)])]);
    expect(await importHistory({}, upload(file))).toEqual({ notice: notice(1, 0) });
    expect((await session()).critiquesAsOf).toEqual(new Date(at(500)));
    expect(await stored()).toEqual([
      ["me", 0, "other", false, "other의 총평"],
      ["me", 1, "third", false, "third의 총평"],
      ["other", 0, "me", true, "me의 총평"],
    ]);
    const row = await dbB.archivedCritique.findFirstOrThrow({ where: { author: "other" } });
    expect(row.updatedAt).toEqual(new Date(at(200)));
  });

  it("a newer file of the same session replaces its critiques and critiquesAsOf, and nothing else", async () => {
    await importHistory({}, upload(historyFile([critiqued(500, [fileCritique("other")], [fileCritique("me", true)])])));
    const before = await restOfArchive();
    vi.mocked(revalidatePath).mockClear();
    // The newer copy also differs outside its critiques: none of that is applied.
    const newer = critiqued(600, [fileCritique("third"), fileCritique("other", false, { notes: { general: "고친 총평" } })], [], {
      title: "바뀐 제목",
      headName: "newhead",
    });
    expect(await importHistory({}, upload(historyFile([newer])))).toEqual({ notice: refreshNotice(0, 0, 1) });
    expect(await stored()).toEqual([
      ["me", 0, "third", false, "third의 총평"],
      ["me", 1, "other", false, "고친 총평"],
    ]);
    expect((await session()).critiquesAsOf).toEqual(new Date(at(600)));
    expect(await restOfArchive()).toEqual(before);
    expect(revalidatePath).toHaveBeenCalledWith("/history");
  });

  it.each([
    ["equal", 500],
    ["older", 400],
  ])("an %s critiquesAsOf changes nothing (skipped as already there)", async (_name, minute) => {
    await importHistory({}, upload(historyFile([critiqued(500, [fileCritique("other")])])));
    const before = await archiveSnapshot();
    expect(await importHistory({}, upload(historyFile([critiqued(minute, [fileCritique("third")])])))).toEqual({ notice: notice(0, 1) });
    expect(await archiveSnapshot()).toEqual(before);
    expect(await stored()).toEqual([["me", 0, "other", false, "other의 총평"]]);
  });

  it("after a v1 import, a v2 file of the session brings its critiques in", async () => {
    await importHistory({}, upload(asV1(historyFile([fileSession("r1")])) as never));
    expect(await importHistory({}, upload(historyFile([critiqued(500, [fileCritique("other")])])))).toEqual({
      notice: refreshNotice(0, 0, 1),
    });
    expect(await stored()).toEqual([["me", 0, "other", false, "other의 총평"]]);
    expect((await session()).critiquesAsOf).toEqual(new Date(at(500)));
  });

  it("a stored sheet the newer file lacks keeps its critiques; a file critique on a sheet the archive lacks is dropped", async () => {
    await importHistory({}, upload(historyFile([critiqued(500, [fileCritique("other")], [fileCritique("me", true)])])));
    // "other" deleted their account in between: their sheet is gone from the newer file; "newcomer" is a sheet the archive never had.
    const newer = fileSession("r1", {
      critiquesAsOf: at(600),
      entries: [
        fileEntry(1, [
          fileSheet("me", true, { critiques: [fileCritique("third")] }),
          fileSheet("newcomer", false, { critiques: [fileCritique("me", true)] }),
        ]),
      ],
    });
    expect(await importHistory({}, upload(historyFile([newer])))).toEqual({ notice: refreshNotice(0, 0, 1) });
    expect(await stored()).toEqual([
      ["me", 0, "third", false, "third의 총평"],
      ["other", 0, "me", true, "me의 총평"],
    ]);
    expect(await dbB.archivedSheet.count()).toBe(2);
  });

  it("a newer file exported by another participant keeps the archive's own isMine", async () => {
    await importHistory({}, upload(historyFile([critiqued(500, [], [])])));
    // The other judge's export of the same room: to them, "other" is mine.
    const theirs = fileSession("r1", {
      exportedBy: "other",
      critiquesAsOf: at(600),
      entries: [
        fileEntry(1, [
          fileSheet("other", true, { critiques: [fileCritique("me")] }),
          fileSheet("me", false, { critiques: [fileCritique("other", true)] }),
        ]),
      ],
    });
    expect(await importHistory({}, upload(historyFile([theirs], { exporter: { username: "other" } })))).toEqual({
      notice: refreshNotice(0, 0, 1),
    });
    expect(await stored()).toEqual([
      ["me", 0, "other", false, "other의 총평"],
      ["other", 0, "me", true, "me의 총평"],
    ]);
    expect((await session()).exporterUsername).toBe("me");
  });

  it("a TERMINATED copy of a CLOSED archive never refreshes it", async () => {
    await importHistory({}, upload(historyFile([critiqued(500, [fileCritique("other")])])));
    const before = await archiveSnapshot();
    const terminated = fileSession("r1", { status: "TERMINATED", entries: [fileEntry(1, [fileSheet("me", true)])] });
    expect(await importHistory({}, upload(historyFile([terminated])))).toEqual({ notice: notice(0, 1) });
    expect(await archiveSnapshot()).toEqual(before);
  });

  it("a refresh and a new session in one file commit together", async () => {
    await importHistory({}, upload(historyFile([critiqued(500, [fileCritique("other")])])));
    const file = historyFile([critiqued(600, [fileCritique("third")]), fileSession("r2")]);
    expect(await importHistory({}, upload(file))).toEqual({ notice: refreshNotice(1, 0, 1) });
    expect(await stored()).toEqual([["me", 0, "third", false, "third의 총평"]]);
    expect(await dbB.archivedSession.count()).toBe(2);
  });

  it("A → B → C carries critiques, and a newer export from A refreshes C's copy", async () => {
    const head = await makeUser(dbA, "seoul_head");
    const judge = await makeUser(dbA, "me");
    const room = await makeRoom(dbA, head.id, { status: "CLOSED", judges: [judge.id], entries: 1, inviteCode: null, title: "첨삭 방" });
    const [e] = await dbA.entry.findMany({ where: { roomId: room.id } });
    const sheet = await makeSheet(dbA, e.id, judge.id, { submitted: true });
    await makeSheet(dbA, e.id, head.id, { submitted: true });
    await dbA.entry.update({ where: { id: e.id }, data: { status: "FINALIZED" } });
    await makeCritique(dbA, sheet.id, head.id, { generalNote: "처음 첨삭" });
    const first = await buildHistoryExport(dbA, judge.id, { now: new Date(Date.UTC(2026, 11, 1)) });
    if (!first.ok) throw new Error(first.error);
    expect(await importHistory({}, upload(first.json))).toEqual({ notice: notice(1, 0) });
    // B re-exports; C imports it.
    const fromB = parseHistoryFile(await exportJson(dbB, me.id));
    if (!fromB.ok) throw new Error(fromB.error);
    expect(fromB.data.sessions[0].critiquesAsOf).toBe("2026-12-01T00:00:00.000Z");
    const userC = await makeUser(dbC, "carol");
    await dbC.$transaction((tx) => storeHistoryImport(tx, userC.id, fromB.data));
    // Later on A, a second critique; A's newer file refreshes C's copy (same key, A's clock).
    await makeCritique(dbA, sheet.id, judge.id, { generalNote: "내 첨삭" });
    const second = await buildHistoryExport(dbA, judge.id, { now: new Date(Date.UTC(2026, 11, 2)) });
    if (!second.ok) throw new Error(second.error);
    const parsed = parseHistoryFile(second.json);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(await dbC.$transaction((tx) => storeHistoryImport(tx, userC.id, parsed.data))).toEqual({ created: 0, skipped: 0, live: 0, refreshed: 1 });
    const onC = await dbC.archivedCritique.findMany({ orderBy: { ordinal: "asc" }, select: { author: true, isMine: true, generalNote: true } });
    expect(onC).toEqual([
      { author: "me", isMine: true, generalNote: "내 첨삭" },
      { author: "seoul_head", isMine: false, generalNote: "처음 첨삭" },
    ]);
    // B's older re-export, imported on C again, changes nothing.
    expect(await dbC.$transaction((tx) => storeHistoryImport(tx, userC.id, fromB.data))).toEqual({ created: 0, skipped: 1, live: 0, refreshed: 0 });
  });

  it("a refresh rewrites only this user's copy of this session, entry by entry (PR #49)", async () => {
    // Session "r1" with two entries, each with my sheet and the other judge's,
    // and on each sheet one critique whose note names its entry and sheet.
    const twoEntries = (minute: number, tag: string) =>
      fileSession("r1", {
        critiquesAsOf: at(minute),
        entries: [1, 2].map((p) =>
          fileEntry(p, [
            fileSheet("me", true, { critiques: [fileCritique("third", false, { notes: { general: `${tag}-E${p}-ME` } })] }),
            fileSheet("other", false, { critiques: [fileCritique("me", true, { notes: { general: `${tag}-E${p}-OTHER` } })] }),
          ]),
        ),
      });
    // Another user holds the same key; I hold a second session with the same positions and authors.
    currentUser.mockResolvedValue(other);
    expect(await importHistory({}, upload(historyFile([twoEntries(500, "THEIRS")])))).toEqual({ notice: notice(1, 0) });
    currentUser.mockResolvedValue(me);
    const r2 = fileSession("r2", {
      critiquesAsOf: at(500),
      entries: [1, 2].map((p) => fileEntry(p, [fileSheet("me", true, { critiques: [fileCritique("third", false, { notes: { general: `R2-E${p}` } })] }), fileSheet("other", false)])),
    });
    expect(await importHistory({}, upload(historyFile([twoEntries(500, "OLD"), r2])))).toEqual({ notice: notice(2, 0) });
    // Whole rows of every table a refresh writes (the session's critiquesAsOf
    // and exportBytes, the sheets' critiqueBytes, the critiques), and the rest,
    // for the other user's copy and my other session.
    const scope = { OR: [{ userId: other.id }, { userId: me.id, sourceRoomId: "r2" }] };
    const untouched = async () => ({
      sessions: await dbB.archivedSession.findMany({ where: scope, orderBy: { id: "asc" } }),
      entries: await dbB.archivedEntry.findMany({ where: { session: scope }, orderBy: { id: "asc" } }),
      sheets: await dbB.archivedSheet.findMany({ where: { entry: { session: scope } }, orderBy: { id: "asc" } }),
      revisions: await dbB.archivedRevision.findMany({ where: { sheet: { entry: { session: scope } } }, orderBy: { id: "asc" } }),
      critiques: await dbB.archivedCritique.findMany({ where: { sheet: { entry: { session: scope } } }, orderBy: { id: "asc" } }),
    });
    const before = await untouched();
    expect([before.sessions.length, before.sheets.length, before.critiques.length]).toEqual([2, 8, 6]);

    expect(await importHistory({}, upload(historyFile([twoEntries(600, "NEW")])))).toEqual({ notice: refreshNotice(0, 0, 1) });
    const mine = await dbB.archivedCritique.findMany({
      where: { sheet: { entry: { session: { userId: me.id, sourceRoomId: "r1" } } } },
      select: { generalNote: true, sheet: { select: { author: true, entry: { select: { position: true } } } } },
    });
    expect(mine.map((c) => [c.sheet.entry.position, c.sheet.author, c.generalNote]).sort()).toEqual([
      [1, "me", "NEW-E1-ME"],
      [1, "other", "NEW-E1-OTHER"],
      [2, "me", "NEW-E2-ME"],
      [2, "other", "NEW-E2-OTHER"],
    ]);
    // Whole rows, ids and timestamps included.
    expect(await untouched()).toEqual(before);
  });

  it.each([
    ["on an entry that isn't FINALIZED", (s: ExportSession) => (s.entries[0].status = "REVEALED")],
    ["on my draft", (s: ExportSession) => (s.entries[0].sheets[0] = fileDraft("me"))],
  ])("a stored sheet that can't carry critiques (%s) takes none from a newer file, and the archive still exports (PR #49)", async (_where, spoil) => {
    // The stored copy is unusual but valid; the newer one has my sheet submitted on a FINALIZED entry, critiqued.
    const storedCopy = fileSession("r1", { critiquesAsOf: at(500), entries: [fileEntry(1, [fileSheet("me", true), fileSheet("other", false)])] });
    spoil(storedCopy);
    expect(await importHistory({}, upload(historyFile([storedCopy])))).toEqual({ notice: notice(1, 0) });
    expect(await importHistory({}, upload(historyFile([critiqued(600, [fileCritique("other")])])))).toEqual({
      notice: refreshNotice(0, 0, 1),
    });
    expect(await dbB.archivedCritique.count()).toBe(0);
    expect((await session()).critiquesAsOf).toEqual(new Date(at(600)));
    const r = await buildHistoryExport(dbB, me.id);
    expect(r.ok && r.data.sessions.map((s) => s.sourceRoomId)).toEqual(["r1"]);
  });

  it("a session whose room is here again as an equivalent live copy is counted live, never refreshed (PR #49)", async () => {
    const instanceB = await getInstanceId(dbB);
    const room = await makeRoom(dbB, other.id, { status: "JUDGING", judges: [me.id], entries: 1, inviteCode: null });
    const [entry] = await dbB.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(dbB, entry.id, me.id, { submitted: true });
    const copy = (minute: number, note: string) =>
      fileSession(room.id, {
        sourceInstanceId: instanceB,
        critiquesAsOf: at(minute),
        entries: [fileEntry(1, [fileSheet("me", true, { critiques: [fileCritique("other", false, { notes: { general: note } })] })])],
      });
    // Imported while the room was back in JUDGING (restored from a backup): an archive.
    expect(await importHistory({}, upload(historyFile([copy(500, "보관된 첨삭")])))).toEqual({ notice: notice(1, 0) });
    // Then it closed again here, with my sheet: now an equivalent live copy.
    await dbB.room.update({ where: { id: room.id }, data: { status: "CLOSED", closedAt: new Date() } });
    await dbB.entry.update({ where: { id: entry.id }, data: { status: "FINALIZED" } });
    const before = await archiveSnapshot();
    const critiquesBefore = await dbB.archivedCritique.findMany();
    expect(await importHistory({}, upload(historyFile([copy(600, "새 첨삭")])))).toEqual({
      notice: "0개 세션을 가져왔습니다(0개는 이미 있음, 1개는 이 서버에 있는 방이라 건너뜀).",
    });
    expect(await archiveSnapshot()).toEqual(before);
    expect(await dbB.archivedCritique.findMany()).toEqual(critiquesBefore);
  });

  it("a refresh stores the archive's own critique first, then the file's order (PR #49)", async () => {
    await importHistory({}, upload(historyFile([critiqued(500, [], [])])));
    // The other judge's export: their own critique first, then join order; mine is last there.
    const theirs = fileSession("r1", {
      exportedBy: "other",
      critiquesAsOf: at(600),
      entries: [
        fileEntry(1, [
          fileSheet("other", true, { critiques: [fileCritique("other", true), fileCritique("third"), fileCritique("me")] }),
          fileSheet("me", false),
        ]),
      ],
    });
    expect(await importHistory({}, upload(historyFile([theirs], { exporter: { username: "other" } })))).toEqual({
      notice: refreshNotice(0, 0, 1),
    });
    expect(await stored()).toEqual([
      ["other", 0, "me", true, "me의 총평"],
      ["other", 1, "other", false, "other의 총평"],
      ["other", 2, "third", false, "third의 총평"],
    ]);
    // The re-export lists them in that order, as a live export lists them.
    const r = await buildHistoryExport(dbB, me.id);
    expect(r.ok && r.data.sessions[0].entries[0].sheets.find((s) => s.author === "other")!.critiques.map((c) => [c.author, c.isMine])).toEqual([
      ["me", true],
      ["other", false],
      ["third", false],
    ]);
  });

  it("a fresh import stores the exporter's own critique first, whatever the file's order (PR #49)", async () => {
    // A crafted (or hand-edited) file that lists my critique after another judge's.
    const file = historyFile([
      fileSession("r1", {
        critiquesAsOf: at(500),
        entries: [fileEntry(1, [fileSheet("other", false, { critiques: [fileCritique("third"), fileCritique("me", true)] }), fileSheet("me", true)])],
      }),
    ]);
    expect(await importHistory({}, upload(file))).toEqual({ notice: notice(1, 0) });
    expect(await stored()).toEqual([
      ["other", 0, "me", true, "me의 총평"],
      ["other", 1, "third", false, "third의 총평"],
    ]);
    // The re-export lists them in that order, as a live export lists them.
    const r = await buildHistoryExport(dbB, me.id);
    expect(r.ok && r.data.sessions[0].entries[0].sheets.find((s) => s.author === "other")!.critiques.map((c) => [c.author, c.isMine])).toEqual([
      ["me", true],
      ["third", false],
    ]);
  });
});

describe("importHistory: a bad file writes nothing", () => {
  const valid = () => historyFile([fileSession("r1"), fileSession("r2"), fileSession("r3")]);
  const cp = String.fromCodePoint;

  it.each<[string, () => FormData, string]>([
    ["no file", () => new FormData(), MSG.noFile],
    ["an empty file", () => upload(""), MSG.noFile],
    ["a text field instead of a file", () => (() => { const fd = new FormData(); fd.set("file", "{}"); return fd; })(), MSG.noFile],
    ["malformed JSON", () => upload("{ not json"), MSG.notHistory],
    ["JSON that isn't an object", () => upload("[1, 2]"), MSG.notHistory],
    ["the wrong format", () => upload({ ...valid(), format: "something-else" } as never), MSG.notHistory],
    ["a newer version", () => upload({ ...valid(), version: 3 } as never), MSG.badVersion],
    ["an unknown key", () => upload({ ...valid(), userId: "x" } as never), MSG.invalid],
    [
      "a bad total",
      () => {
        const f = valid();
        f.sessions[1].entries[0].sheets[0].content.total = 50;
        return upload(f);
      },
      MSG.invalid,
    ],
    [
      "an unknown descriptor",
      () => {
        const f = valid();
        f.sessions[1].entries[0].sheets[0].content.descriptors = ["<script>"];
        return upload(f);
      },
      MSG.invalid,
    ],
    [
      "a comment over its cap",
      () => {
        const f = valid();
        f.sessions[1].entries[0].sheets[0].content.flavorComment = "가".repeat(1001);
        return upload(f);
      },
      MSG.invalid,
    ],
    [
      "one bad session out of three (another judge's sheet in a TERMINATED room)",
      () => {
        const f = valid();
        f.sessions[2].status = "TERMINATED";
        return upload(f);
      },
      MSG.invalid,
    ],
    [
      "a critiquesAsOf two days after this server's clock (PR #49)",
      () => {
        const f = valid();
        f.sessions[1].critiquesAsOf = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
        return upload(f);
      },
      MSG.clockAhead,
    ],
  ])("%s", async (_name, make, error) => {
    expect(await importHistory({}, make())).toEqual({ error });
    expect(await archiveSnapshot()).toEqual(EMPTY);
  });

  it("a file of exactly 3 MB is read; one byte more is refused before reading", async () => {
    const json = JSON.stringify(historyFile([fileSession("r1")]));
    const max = 3 * 1024 * 1024;
    expect(await importHistory({}, upload(json + " ".repeat(max - Buffer.byteLength(json))))).toEqual({ notice: notice(1, 0) });
    await dbB.archivedSession.deleteMany();
    const over = new File([json + " ".repeat(max + 1 - Buffer.byteLength(json))], "big.json");
    const text = vi.spyOn(over, "text");
    const fd = new FormData();
    fd.set("file", over);
    expect(await importHistory({}, fd)).toEqual({ error: MSG.tooLarge });
    expect(text).not.toHaveBeenCalled();
    expect(await archiveSnapshot()).toEqual(EMPTY);
  });

  it("strips bidi and control characters from what it stores", async () => {
    const f = historyFile([
      fileSession("r1", {
        title: `악${cp(0x202e)}성 방`,
        headName: `head${cp(0x200f)}`,
        entries: [
          fileEntry(1, [{ ...fileSheet("me", true), content: content({ aromaComment: `향${cp(0x2066)}\u0007좋음` }) }], {
            label: `출품${cp(0xe0041)}`,
          }),
        ],
      }),
    ]);
    await importHistory({}, upload(f));
    const session = await dbB.archivedSession.findFirstOrThrow({ include: { entries: { include: { sheets: true } } } });
    expect([session.title, session.headName, session.entries[0].label, session.entries[0].sheets[0].aromaComment]).toEqual([
      "악성 방",
      "head",
      "출품",
      "향좋음",
    ]);
  });
});

describe("importHistory: a username that isn't mine", () => {
  it("is imported, and the original exporter is kept for the label", async () => {
    const f = historyFile([fileSession("r1", { exportedBy: "someoneelse" })], { exporter: { username: "someoneelse" } });
    expect(await importHistory({}, upload(f))).toEqual({ notice: notice(1, 0) });
    expect(await dbB.archivedSession.findFirstOrThrow({ select: { userId: true, exporterUsername: true } })).toEqual({
      userId: me.id,
      exporterUsername: "someoneelse",
    });
  });
});

describe("importHistory: all or nothing", () => {
  it("a failure after some rows are written rolls every row back (P2002 → retry message)", async () => {
    let reached = false;
    overrideInTx({
      "archivedRevision.createMany": () => async () => {
        // Sessions, entries and sheets are written by now.
        reached = true;
        throw Object.assign(new Error("unique"), { code: "P2002" });
      },
    });
    expect(await importHistory({}, upload(historyFile([fileSession("r1"), fileSession("r2")])))).toEqual({ error: MSG.conflict });
    expect(reached).toBe(true);
    expect(await archiveSnapshot()).toEqual(EMPTY);
  });

  it("a failure after a critique refresh deleted the old critiques rolls the refresh back (#47)", async () => {
    const critiqued = (minute: number, author: string) =>
      fileSession("r1", { critiquesAsOf: at(minute), entries: [fileEntry(1, [fileSheet("me", true, { critiques: [fileCritique(author)] })])] });
    await importHistory({}, upload(historyFile([critiqued(500, "other")])));
    const before = await archiveSnapshot();
    let reached = false;
    overrideInTx({
      "archivedCritique.createMany": () => async () => {
        // The stored critiques are deleted and critiquesAsOf moved by now.
        reached = true;
        throw Object.assign(new Error("unique"), { code: "P2002" });
      },
    });
    expect(await importHistory({}, upload(historyFile([critiqued(600, "third")])))).toEqual({ error: MSG.conflict });
    expect(reached).toBe(true);
    expect(await archiveSnapshot()).toEqual(before);
    expect((await dbB.archivedCritique.findFirstOrThrow()).author).toBe("other");
  });

  it("a busy database is a retryable error, with nothing written", async () => {
    overrideInTx({
      "archivedSheet.createMany": () => async () => {
        throw Object.assign(new Error("busy"), { code: "P2028" });
      },
    });
    expect(await importHistory({}, upload(historyFile([fileSession("r1")])))).toEqual({ error: MSG.busy });
    expect(await archiveSnapshot()).toEqual(EMPTY);
  });

  it("anything else is rethrown, with nothing written", async () => {
    overrideInTx({
      "archivedEntry.createMany": () => async () => {
        throw new Error("boom");
      },
    });
    await expect(importHistory({}, upload(historyFile([fileSession("r1")])))).rejects.toThrow("boom");
    expect(await archiveSnapshot()).toEqual(EMPTY);
  });

  it("runs in one transaction with WRITE_TX_OPTIONS", async () => {
    const seen: unknown[] = [];
    overrides.set("$transaction", (cb: never, options: unknown) => {
      seen.push(options);
      return dbB.$transaction(cb, options as never);
    });
    await importHistory({}, upload(historyFile([fileSession("r1")])));
    expect(seen).toEqual([{ maxWait: 10_000, timeout: 10_000 }]);
  });
});

describe("importHistory: every session the import writes re-exports within one file (PR #49 byte bound)", () => {
  const cp = String.fromCodePoint;
  const MB3 = 3 * 1024 * 1024;
  const COMMENTS = ["aromaComment", "appearanceComment", "flavorComment", "mouthfeelComment", "overallComment"] as const;

  /** One session's bytes in the user's real export (buildHistoryExport), whole and per sheet's critiques. */
  async function exported(userId: string, sourceRoomId: string) {
    const r = await buildHistoryExport(dbB, userId);
    if (!r.ok) throw new Error(r.error);
    const s = r.data.sessions.find((x) => x.sourceRoomId === sourceRoomId)!;
    const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");
    return { total: bytes(s), critiques: s.entries.map((e) => e.sheets.map((sh) => bytes(sh.critiques))) };
  }
  /** The sizes stored for it, and the total they add up to. */
  async function stored(userId: string, sourceRoomId: string) {
    const s = await dbB.archivedSession.findFirstOrThrow({
      where: { userId, sourceRoomId },
      select: {
        exportBytes: true,
        entries: { orderBy: { position: "asc" }, select: { sheets: { orderBy: { ordinal: "asc" }, select: { critiqueBytes: true } } } },
      },
    });
    const critiques = s.entries.map((e) => e.sheets.map((sh) => sh.critiqueBytes));
    const total = s.exportBytes === null ? null : s.exportBytes + critiques.flat().reduce((n, b) => n + b - 2, 0);
    return { total, critiques };
  }
  async function expectExact(sourceRoomId: string, userId = me.id) {
    expect(await stored(userId, sourceRoomId)).toEqual(await exported(userId, sourceRoomId));
  }

  /**
   * A CLOSED session of 20 entries, my sheet and the other judge's on each,
   * 20 revisions each, whose comments of "x" make it exactly `target` bytes in
   * the file. ASCII and dates with milliseconds: its re-export is the same size.
   */
  function sessionOfBytes(id: string, target: number, overrides: Partial<ExportSession> = {}): ExportSession {
    const session = fileSession(id, {
      entries: Array.from({ length: 20 }, (_, i) =>
        fileEntry(i + 1, [fileSheet("me", true, { revisions: 20 }), fileSheet("other", false, { revisions: 20 })]),
      ),
      ...overrides,
    });
    let rest = target - Buffer.byteLength(JSON.stringify(session));
    for (const e of session.entries)
      for (const sh of e.sheets)
        for (const c of [sh.content, ...sh.revisions.map((r) => r.content)])
          for (const f of COMMENTS) {
            const n = Math.min(1000, rest);
            c[f] = "x".repeat(n);
            rest -= n;
          }
    if (rest !== 0) throw new Error(`fixture can't reach ${target} bytes`);
    return session;
  }

  it("stores each new session's size as its real re-export, after cleaning", async () => {
    // U+0F73, U+1D15E and U+0344 take 3, 4 and 2 bytes in the file, twice that after NFC.
    const grows = `${cp(0x0f73)}${cp(0x1d15e)}${cp(0x0344)}`;
    expect(Buffer.byteLength(grows.normalize("NFC"))).toBe(2 * Buffer.byteLength(grows));
    const escaped = `"따옴표" \\ 백슬래시\n줄 🍺`;
    const theirCritique = { ...fileCritique("third", false, { notes: { general: `${grows}${escaped}`, aroma: grows } }), updatedAt: "2026-10-01T09:00:00Z" };
    const file = historyFile([
      fileSession("text", {
        title: `방 ${grows}`,
        // No milliseconds, or more of them: the archive writes ".000Z" and ".123Z".
        critiquesAsOf: "2026-10-01T09:00:00Z",
        closedAt: "2026-10-01T08:00:00.123456Z",
        entries: [
          fileEntry(
            1,
            [
              { ...fileSheet("me", true, { critiques: [theirCritique] }), content: content({ aromaComment: `${grows}${escaped}` }) },
              fileSheet("other", false, { critiques: [fileCritique("third"), fileCritique("me", true)] }),
            ],
            { label: `출품 ${grows}`, notes: escaped, consensus: { score: 35, summary: escaped }, place: 1 },
          ),
          fileEntry(2, [fileSheet("me", true)], { status: "REVEALED" }),
        ],
      }),
      fileSession("draft", { status: "TERMINATED", entries: [fileEntry(1, [fileDraft("me")], { status: "JUDGING" })] }),
    ]);
    expect(await importHistory({}, upload(file))).toEqual({ notice: notice(2, 0) });
    expect(await importHistory({}, upload(asV1(historyFile([fileSession("v1", { title: `v1 ${grows}` })])) as never))).toEqual({
      notice: notice(1, 0),
    });
    // The stored text is the cleaned one, so the stored size is the archive's, not the file's.
    expect((await dbB.archivedSession.findFirstOrThrow({ where: { sourceRoomId: "text" } })).title).toBe(`방 ${grows.normalize("NFC")}`);
    for (const id of ["text", "draft", "v1"]) await expectExact(id);
  });

  it("keeps it exact through refreshes: no stamp to a stamp, stamp to stamp, critiques added, changed and removed, and another judge's file", async () => {
    type Critiques = [mine: ExportCritique[], theirs: ExportCritique[]];
    const copy = (critiquesAsOf: string | null, byEntry: Critiques[]) =>
      fileSession("r1", {
        critiquesAsOf,
        entries: byEntry.map(([mine, theirs], i) =>
          fileEntry(i + 1, [fileSheet("me", true, { critiques: mine }), fileSheet("other", false, { critiques: theirs })]),
        ),
      });
    await importHistory({}, upload(asV1(historyFile([copy(null, [[[], []], [[], []]])])) as never));
    await expectExact("r1");
    const steps: [string, Critiques[]][] = [
      // "null" to a stamp written without milliseconds; critiques added, one growing under NFC.
      ["2026-10-01T09:00:00Z", [[[fileCritique("other", false, { notes: { general: cp(0x0f73).repeat(50) } })], [fileCritique("me", true)]], [[], []]]],
      // Stamp to stamp: one changed, one removed, one added on the other entry.
      [at(600), [[[fileCritique("other", false, { notes: { general: "짧게" } })], []], [[], [fileCritique("third"), fileCritique("me", true)]]]],
      // All removed.
      [at(700), [[[], []], [[], []]]],
    ];
    for (const [stamp, critiques] of steps) {
      expect(await importHistory({}, upload(historyFile([copy(stamp, critiques)])))).toEqual({ notice: refreshNotice(0, 0, 1) });
      await expectExact("r1");
    }
    // The other judge's export: each critique's `isMine` flips when stored
    // ("true" and "false" differ by a byte), and one `updatedAt` has no
    // milliseconds, so the file's critique bytes differ from the archive's on
    // both of these sheets. The stored size must be the archive's.
    const theirs = fileSession("r1", {
      exportedBy: "other",
      critiquesAsOf: at(800),
      entries: [
        fileEntry(1, [
          fileSheet("me", false, { critiques: [fileCritique("other", true)] }),
          fileSheet("other", true, { critiques: [{ ...fileCritique("me", false), updatedAt: "2026-10-01T09:00:00Z" }] }),
        ]),
        fileEntry(2, [fileSheet("me", false), fileSheet("other", true)]),
      ],
    });
    expect(await importHistory({}, upload(historyFile([theirs], { exporter: { username: "other" } })))).toEqual({ notice: refreshNotice(0, 0, 1) });
    await expectExact("r1");
  });

  it("measures a session stored before the sizes were (exportBytes null) once, on its first refresh, and fills it in", async () => {
    let loads = 0;
    const countLoads = () =>
      overrideInTx({
        "archivedSession.findUniqueOrThrow": (real) => (args) => {
          loads++;
          return real.findUniqueOrThrow(args);
        },
      });
    const critiqued = (minute: number, note: string) =>
      fileSession("r1", {
        critiquesAsOf: at(minute),
        entries: [fileEntry(1, [fileSheet("me", true, { critiques: [fileCritique("other", false, { notes: { general: note } })] })])],
      });
    // Imported before this PR: a v1 file, then the migration's null.
    await importHistory({}, upload(asV1(historyFile([fileSession("r1", { entries: [fileEntry(1, [fileSheet("me", true)])] })])) as never));
    await dbB.archivedSession.updateMany({ data: { exportBytes: null } });
    expect((await stored(me.id, "r1")).total).toBeNull();
    countLoads();
    expect(await importHistory({}, upload(historyFile([critiqued(500, "첫 첨삭")])))).toEqual({ notice: refreshNotice(0, 0, 1) });
    expect(loads).toBe(1);
    await expectExact("r1");
    // From then on, by the stored numbers alone: the session's text isn't read in the transaction.
    countLoads();
    expect(await importHistory({}, upload(historyFile([critiqued(600, "두 번째 첨삭")])))).toEqual({ notice: refreshNotice(0, 0, 1) });
    expect(loads).toBe(1);
    await expectExact("r1");
  });

  it("a refresh skips a session stored before the sizes were and already over the bound, counting it as skipped; the rest of the file imports", async () => {
    // Under the longest username, so one byte over the bound is over one file.
    const wide = await makeUser(dbB, "🍺".repeat(20));
    currentUser.mockResolvedValue(wide);
    // Stands in for a PR #37-era import whose cleaned (NFC-grown) text was
    // stored unmeasured: a v1 session at the bound, one byte longer in the
    // database (an empty comment, so every rule still holds), with the
    // migration's null size.
    expect(await importHistory({}, upload(asV1(historyFile([sessionOfBytes("legacy", SESSION_MAX_BYTES)])) as never))).toEqual({
      notice: notice(1, 0),
    });
    const rev = await dbB.archivedRevision.findFirstOrThrow({ where: { overallComment: "" }, orderBy: { id: "asc" } });
    await dbB.archivedRevision.update({ where: { id: rev.id }, data: { overallComment: "x" } });
    await dbB.archivedSession.updateMany({ data: { exportBytes: null } });
    const legacy = async () => {
      const scope = { userId: wide.id, sourceRoomId: "legacy" };
      return {
        sessions: await dbB.archivedSession.findMany({ where: scope }),
        entries: await dbB.archivedEntry.findMany({ where: { session: scope }, orderBy: { id: "asc" } }),
        sheets: await dbB.archivedSheet.findMany({ where: { entry: { session: scope } }, orderBy: { id: "asc" } }),
        revisions: await dbB.archivedRevision.findMany({ where: { sheet: { entry: { session: scope } } }, orderBy: { id: "asc" } }),
        critiques: await dbB.archivedCritique.count({ where: { sheet: { entry: { session: scope } } } }),
      };
    };
    const before = await legacy();
    expect(before.sessions.map((s) => [s.exportBytes, s.critiquesAsOf])).toEqual([[null, null]]);
    expect(await buildHistoryExport(dbB, wide.id)).toMatchObject({ ok: false, kind: "too-large" });

    // A newer copy of it with a critique, beside an unrelated new session.
    const newer = fileSession("legacy", {
      critiquesAsOf: at(500),
      entries: [fileEntry(1, [fileSheet("me", true, { critiques: [fileCritique("other")] }), fileSheet("other", false)])],
    });
    vi.mocked(revalidatePath).mockClear();
    expect(await importHistory({}, upload(historyFile([newer, fileSession("new")])))).toEqual({ notice: notice(1, 1) });
    expect(revalidatePath).toHaveBeenCalledWith("/history");
    expect(await legacy()).toEqual(before);
    await expectExact("new", wide.id);
    // It stays too-large on export, with its skip link, behind the new session's page.
    const page = await buildHistoryExport(dbB, wide.id);
    if (!page.ok || !page.next) throw new Error("expected a page that stops before the legacy session");
    expect(page.data.sessions.map((s) => s.sourceRoomId)).toEqual(["new"]);
    expect(await buildHistoryExport(dbB, wide.id, { before: parseExportCursor(page.next) as ExportCursor })).toMatchObject({
      ok: false,
      kind: "too-large",
      skip: expect.any(String),
    });
  }, 60_000);

  it("the skip reads the session's whole stored size, its sheets' critique bytes included", async () => {
    const copy = (minute: number, note: string) =>
      fileSession("r1", {
        critiquesAsOf: at(minute),
        entries: [fileEntry(1, [fileSheet("me", true, { critiques: [fileCritique("other", false, { notes: { general: note } })] }), fileSheet("other", false)])],
      });
    expect(await importHistory({}, upload(historyFile([copy(500, "처음")])))).toEqual({ notice: notice(1, 0) });
    // Set by hand (no import writes it): a small session whose stored critique bytes alone put it over.
    await dbB.archivedSheet.updateMany({ where: { author: "other" }, data: { critiqueBytes: SESSION_MAX_BYTES } });
    const before = await archiveSnapshot();
    const critiquesBefore = await dbB.archivedCritique.findMany();
    expect(await importHistory({}, upload(historyFile([copy(600, "나중")])))).toEqual({ notice: notice(0, 1) });
    expect(await archiveSnapshot()).toEqual(before);
    expect(await dbB.archivedCritique.findMany()).toEqual(critiquesBefore);
  });

  it("a new session of exactly the bound is stored and exports alone in a 3 MB file under the longest username; one byte more refuses the whole file", async () => {
    const wide = await makeUser(dbB, "🍺".repeat(20));
    currentUser.mockResolvedValue(wide);
    expect(await importHistory({}, upload(historyFile([sessionOfBytes("cap", SESSION_MAX_BYTES)])))).toEqual({ notice: notice(1, 0) });
    await expectExact("cap", wide.id);
    expect((await stored(wide.id, "cap")).total).toBe(SESSION_MAX_BYTES);
    const r = await buildHistoryExport(dbB, wide.id);
    expect(r.ok && [r.data.sessions.length, Buffer.byteLength(r.json)]).toEqual([1, MB3]);

    const before = await archiveSnapshot();
    const over = sessionOfBytes("over", SESSION_MAX_BYTES + 1);
    expect(await importHistory({}, upload(historyFile([over])))).toEqual({ error: MSG.tooBig("세션 over") });
    expect(await archiveSnapshot()).toEqual(before);
    // Beside a small session it refuses that too (a file of both is over 3 MB, so past the action's size check).
    const parsed = parseHistoryFile(JSON.stringify(historyFile([fileSession("small"), over])));
    if (!parsed.ok) throw new Error(parsed.error);
    await expect(dbB.$transaction((tx) => storeHistoryImport(tx, wide.id, parsed.data))).rejects.toThrow(MSG.tooBig("세션 over"));
    expect(await archiveSnapshot()).toEqual(before);
  }, 60_000);

  it("the fresh bound is on the archive's re-export, not on the file's bytes: either can be the larger", async () => {
    // At the bound in the file, 4 bytes over as the archive writes it: one
    // updatedAt loses its milliseconds (the archive writes ".000Z"), and an
    // empty comment takes the 4 bytes back in both.
    const shorter = sessionOfBytes("short", SESSION_MAX_BYTES);
    shorter.entries[0].sheets[0].updatedAt = at(0).replace(".000Z", "Z");
    const rev = shorter.entries[19].sheets[1].revisions[19].content;
    expect(rev.overallComment).toBe("");
    rev.overallComment = "xxxx";
    expect(Buffer.byteLength(JSON.stringify(shorter))).toBe(SESSION_MAX_BYTES);
    const before = await archiveSnapshot();
    expect(await importHistory({}, upload(historyFile([shorter])))).toEqual({ error: MSG.tooBig("세션 short") });
    expect(await archiveSnapshot()).toEqual(before);

    // Three bytes over in the file, exactly the bound as the archive writes it
    // (microseconds, which the archive writes as milliseconds): stored.
    const longer = sessionOfBytes("long", SESSION_MAX_BYTES);
    longer.entries[0].sheets[0].updatedAt = at(0).replace(".000Z", ".000000Z");
    expect(Buffer.byteLength(JSON.stringify(longer))).toBe(SESSION_MAX_BYTES + 3);
    expect(await importHistory({}, upload(historyFile([longer])))).toEqual({ notice: notice(1, 0) });
    expect((await stored(me.id, "long")).total).toBe(SESSION_MAX_BYTES);
    await expectExact("long");
  }, 60_000);

  it("a file within 3 MB whose session NFC grows past the bound is refused, with nothing written", async () => {
    // My sheet on 20 entries, 20 revisions each, comments of 500 × U+0F73 (1,500 bytes; 3,000 after NFC) up to near 3 MB.
    const session = fileSession("nfc", {
      entries: Array.from({ length: 20 }, (_, i) => fileEntry(i + 1, [fileSheet("me", true, { revisions: 20 })])),
    });
    const filler = cp(0x0f73).repeat(500);
    let size = Buffer.byteLength(JSON.stringify(historyFile([session])));
    for (const r of session.entries.flatMap((e) => e.sheets[0].revisions))
      for (const f of COMMENTS) {
        if (size + 1500 > MB3) break;
        r.content[f] = filler;
        size += 1500;
      }
    const json = JSON.stringify(historyFile([session]));
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(MB3);
    expect(Buffer.byteLength(json.normalize("NFC"))).toBeGreaterThan(SESSION_MAX_BYTES + 1_000_000);
    expect(await importHistory({}, upload(json))).toEqual({ error: MSG.tooBig("세션 nfc") });
    expect(await archiveSnapshot()).toEqual(EMPTY);
  }, 60_000);

  it("a refresh to exactly the bound is accepted, one byte more changes nothing, and one that shrinks it is accepted at the bound", async () => {
    const base = SESSION_MAX_BYTES - 1000;
    // Another session of mine with critiques: they never count toward this one's size.
    const neighbour = fileSession("neighbour", {
      critiquesAsOf: at(500),
      entries: [fileEntry(1, [fileSheet("me", true, { critiques: [fileCritique("other")] })])],
    });
    expect(await importHistory({}, upload(historyFile([neighbour])))).toEqual({ notice: notice(1, 0) });
    expect(await importHistory({}, upload(historyFile([sessionOfBytes("r", base, { critiquesAsOf: at(500) })])))).toEqual({ notice: notice(1, 0) });
    expect((await stored(me.id, "r")).total).toBe(base);
    // A critique of exactly 1,000 bytes in the file ("[]" becomes "[{…}]"); the stamp keeps its length.
    const noteLength = 1000 - Buffer.byteLength(JSON.stringify(fileCritique("other", false, { notes: { general: "" } })));
    const newer = (minute: number, length: number) => {
      const s = sessionOfBytes("r", base, { critiquesAsOf: at(500) });
      s.critiquesAsOf = at(minute);
      s.entries[0].sheets[0].critiques = [fileCritique("other", false, { notes: { general: "y".repeat(length) } })];
      return historyFile([s]);
    };
    expect(await importHistory({}, upload(newer(600, noteLength)))).toEqual({ notice: refreshNotice(0, 0, 1) });
    expect((await stored(me.id, "r")).total).toBe(SESSION_MAX_BYTES);
    await expectExact("r");

    const before = await archiveSnapshot();
    const critiquesBefore = await dbB.archivedCritique.findMany();
    const sizesBefore = await stored(me.id, "r");
    expect(await importHistory({}, upload(newer(700, noteLength + 1)))).toEqual({ error: MSG.tooBig("세션 r") });
    expect(await archiveSnapshot()).toEqual(before);
    expect(await dbB.archivedCritique.findMany()).toEqual(critiquesBefore);
    expect(await stored(me.id, "r")).toEqual(sizesBefore);
    // A newer critique that shrinks it is accepted at the bound: the stored critique's bytes come off first.
    expect(await importHistory({}, upload(newer(800, noteLength - 1)))).toEqual({ notice: refreshNotice(0, 0, 1) });
    expect((await stored(me.id, "r")).total).toBe(SESSION_MAX_BYTES - 1);
    await expectExact("r");
  }, 60_000);
});

describe("importHistory: one user's archive is bounded in sessions and rows", () => {
  async function seedArchive(n: number) {
    const parsed = parseHistoryFile(JSON.stringify(historyFile(manySessions(n))));
    if (!parsed.ok) throw new Error(parsed.error);
    await dbB.$transaction((tx) => storeHistoryImport(tx, me.id, parsed.data));
  }

  /**
   * Archived rows for `userId` written directly (fixture: no per-file caps):
   * one session, one entry, `sheets` own sheets and `revisions` revisions
   * spread over them (revision numbers unique per sheet), and `critiques`
   * critiques spread the same way (#47).
   */
  async function seedRows(userId: string, sheets: number, revisions: number, critiques = 0) {
    const sessionId = randomUUID();
    await dbB.archivedSession.create({
      data: { id: sessionId, userId, sourceInstanceId: SOURCE_INSTANCE, sourceRoomId: `rows-${sessionId}`, title: "행", status: "CLOSED", isSolo: false, headName: "h", exporterUsername: "me" },
    });
    const entryId = randomUUID();
    await dbB.archivedEntry.create({ data: { id: entryId, sessionId, position: 1, label: "l", styleId: "21A", styleName: "x", status: "FINALIZED" } });
    const sheetIds = Array.from({ length: sheets }, () => randomUUID());
    const blank = { aromaComment: "", appearanceComment: "", flavorComment: "", mouthfeelComment: "", overallComment: "", descriptors: "" };
    for (let i = 0; i < sheetIds.length; i += 500) {
      await dbB.archivedSheet.createMany({
        data: sheetIds.slice(i, i + 500).map((id, j) => ({ id, entryId, ordinal: i + j, author: `a${i + j}`, isMine: false, total: 0, updatedAt: new Date(), sortAt: new Date(), ...blank })),
      });
    }
    const revs = Array.from({ length: revisions }, (_, k) => ({
      sheetId: sheetIds[k % sheets],
      revision: Math.floor(k / sheets) + 1,
      aromaScore: 0, appearanceScore: 0, flavorScore: 0, mouthfeelScore: 0, overallScore: 0, total: 0, createdAt: new Date(), ...blank,
    }));
    for (let i = 0; i < revs.length; i += 500) await dbB.archivedRevision.createMany({ data: revs.slice(i, i + 500) });
    const crits = Array.from({ length: critiques }, (_, k) => ({
      sheetId: sheetIds[k % sheets],
      ordinal: Math.floor(k / sheets),
      author: `c${Math.floor(k / sheets)}`,
      isMine: false,
      aromaNote: "",
      appearanceNote: "",
      flavorNote: "",
      mouthfeelNote: "",
      overallNote: "",
      generalNote: "총평",
      updatedAt: new Date(),
    }));
    for (let i = 0; i < crits.length; i += 500) await dbB.archivedCritique.createMany({ data: crits.slice(i, i + 500) });
  }

  // #47. A file's critiques count toward the user's bound like its sheets and revisions.
  const CRITIQUE_CAP = 50_000;
  /** A CLOSED session "c-<id>" whose critiques were read at `minute`, with `n` critiques on my sheet. */
  const withCritiques = (id: string, minute: number, n: number) =>
    fileSession(`c-${id}`, {
      critiquesAsOf: at(minute),
      entries: [fileEntry(1, [fileSheet("me", true, { critiques: Array.from({ length: n }, (_, i) => fileCritique(`judge${i}`)) })])],
    });

  it(`${CRITIQUE_CAP.toLocaleString("en-US")} archived critiques are accepted, one more refused with nothing written`, async () => {
    await seedRows(me.id, 100, 0, CRITIQUE_CAP - 2);
    await seedRows(other.id, 10, 0, 100);
    expect(await importHistory({}, upload(historyFile([withCritiques("at", 500, 2)])))).toEqual({ notice: notice(1, 0) });
    const before = await archiveSnapshot();
    expect(await importHistory({}, upload(historyFile([withCritiques("over", 500, 1)])))).toEqual({ error: MSG.archiveFull });
    expect(await archiveSnapshot()).toEqual(before);
  }, 60_000);

  it("a critique refresh is bounded by its net count: replacing 1 with 2 is accepted at the cap, one more is not", async () => {
    await seedRows(me.id, 100, 0, CRITIQUE_CAP - 2);
    // 1 critique: 49,999.
    expect(await importHistory({}, upload(historyFile([withCritiques("s", 500, 1)])))).toEqual({ notice: notice(1, 0) });
    // A newer file of it with 2: net +1, so 50,000 (counting the file's 2 alone would also pass; 1 + 2 would not).
    expect(await importHistory({}, upload(historyFile([withCritiques("s", 600, 2)])))).toEqual({ notice: refreshNotice(0, 0, 1) });
    expect(await dbB.archivedCritique.count({ where: { sheet: { entry: { session: { userId: me.id } } } } })).toBe(CRITIQUE_CAP);
    const before = await archiveSnapshot();
    // Newer again with 3: net +1 over the cap. Nothing changes, critiquesAsOf included.
    expect(await importHistory({}, upload(historyFile([withCritiques("s", 700, 3)])))).toEqual({ error: MSG.archiveFull });
    expect(await archiveSnapshot()).toEqual(before);
    // A refresh that shrinks is accepted even at the cap.
    expect(await importHistory({}, upload(historyFile([withCritiques("s", 800, 1)])))).toEqual({ notice: refreshNotice(0, 0, 1) });
  }, 60_000);

  it("the 200th session is accepted, the 201st refused with nothing written", async () => {
    await seedArchive(199);
    expect(await importHistory({}, upload(historyFile([fileSession("extra1")])))).toEqual({ notice: notice(1, 0) });
    const before = await archiveSnapshot();
    expect(await importHistory({}, upload(historyFile([fileSession("extra2")])))).toEqual({ error: MSG.archiveFull });
    expect(await archiveSnapshot()).toEqual(before);
    // Already-imported sessions still dedupe at the cap, and other users aren't affected.
    expect(await importHistory({}, upload(historyFile([fileSession("extra1")])))).toEqual({ notice: notice(0, 1) });
    currentUser.mockResolvedValue(other);
    expect(await importHistory({}, upload(historyFile([fileSession("extra2")])))).toEqual({ notice: notice(1, 0) });
  });

  it("only the new sessions of a mixed file count toward the cap", async () => {
    await seedArchive(199);
    // room0 is already there; only extra1 is new: 200 in all, accepted.
    const mixed = historyFile([manySessions(1)[0], fileSession("extra1")]);
    expect(await importHistory({}, upload(mixed))).toEqual({ notice: notice(1, 1) });
    expect(await dbB.archivedSession.count({ where: { userId: me.id } })).toBe(200);
  });

  // fileSession's default is one entry with two sheets, one revision each.
  it(`${(10_000).toLocaleString("en-US")} archived sheets are accepted, one more refused with nothing written`, async () => {
    await seedRows(me.id, 9_998, 0);
    // Another user's rows never count.
    await seedRows(other.id, 50, 0);
    expect(await importHistory({}, upload(historyFile([fileSession("at")])))).toEqual({ notice: notice(1, 0) });
    const before = await archiveSnapshot();
    // One more sheet (a draft: no revisions, so only the sheet bound can refuse it).
    const oneSheet = fileSession("over", { status: "TERMINATED", entries: [fileEntry(1, [fileDraft("me")], { status: "JUDGING" })] });
    expect(await importHistory({}, upload(historyFile([oneSheet])))).toEqual({ error: MSG.archiveFull });
    expect(await archiveSnapshot()).toEqual(before);
  }, 60_000);

  it(`${(50_000).toLocaleString("en-US")} archived revisions are accepted, one more refused with nothing written`, async () => {
    await seedRows(me.id, 2_500, 49_998);
    await seedRows(other.id, 10, 100);
    expect(await importHistory({}, upload(historyFile([fileSession("at")])))).toEqual({ notice: notice(1, 0) });
    const before = await archiveSnapshot();
    expect(await importHistory({}, upload(historyFile([fileSession("over", { entries: [fileEntry(1, [fileSheet("me", true)])] })])))).toEqual({ error: MSG.archiveFull });
    expect(await archiveSnapshot()).toEqual(before);
  }, 60_000);

  it("the row bounds count only the file's new sessions, not ones already imported", async () => {
    await seedRows(me.id, 9_996, 0);
    // "old" has 2 sheets: 9,998.
    expect(await importHistory({}, upload(historyFile([fileSession("old")])))).toEqual({ notice: notice(1, 0) });
    // Counting the whole file would be 9,998 + 4 > 10,000; only "new" (2 sheets) is stored: 10,000.
    expect(await importHistory({}, upload(historyFile([fileSession("old"), fileSession("new")])))).toEqual({ notice: notice(1, 1) });
    expect(await dbB.archivedSheet.count({ where: { entry: { session: { userId: me.id } } } })).toBe(10_000);
  }, 60_000);
});

it("SOURCE_INSTANCE differs from each test server's own id (fixture sanity)", async () => {
  for (const d of [dbA, dbB, dbC]) expect(await getInstanceId(d)).not.toBe(SOURCE_INSTANCE);
});
