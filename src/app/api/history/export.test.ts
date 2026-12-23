import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeCritique, makeRoom, makeSheet, makeUser, resetRooms, seedTestStyles } from "@/test/rooms";
import { at, fileCritique, fileEntry, fileSession, fileSheet, historyFile } from "@/test/history-file";
import type { ExportLimits } from "@/lib/rooms/export";
import { historyExportSchema } from "@/lib/rooms/export-format";
import { storeHistoryImport } from "@/lib/rooms/import";

// The two history download routes (#36, paged in PR #37): login-only, never
// cached, a download on success and a readable page on error, and only the
// session user's own history.

const { testDb } = await vi.hoisted(async () => {
  const { createTestDb } = await import("@/test/sqlite");
  return { testDb: await createTestDb() };
});
const db = testDb.db;
vi.mock("@/lib/db", () => ({ db: testDb.db }));

const currentUser = vi.fn<() => Promise<{ id: string; username: string } | null>>();
vi.mock("@/lib/auth/session", () => ({ getCurrentUser: () => currentUser() }));

// The real export, with smaller per-file caps when a test sets them (the 409
// test, #47): reaching the real 10,000-critique cap through fixtures is slow.
const caps = vi.hoisted(() => ({ limits: undefined as Partial<ExportLimits> | undefined }));
vi.mock("@/lib/rooms/export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rooms/export")>();
  return {
    ...actual,
    buildHistoryExport: (...[d, userId, options]: Parameters<typeof actual.buildHistoryExport>) =>
      actual.buildHistoryExport(d, userId, { ...options, limits: caps.limits }),
  };
});

const { GET: getJson } = await import("./export.json/route");
const { GET: getCsv } = await import("./export.csv/route");

beforeAll(() => seedTestStyles(db));
afterAll(() => testDb.cleanup());
beforeEach(async () => {
  await resetRooms(db);
  currentUser.mockResolvedValue(null);
  caps.limits = undefined;
});

const req = (path: string, before?: string) =>
  new Request(`http://test${path}${before === undefined ? "" : `?before=${encodeURIComponent(before)}`}`);

let clock = 0;
async function closedRoomWithMySheet(userId: string, title: string) {
  const room = await makeRoom(db, userId, { status: "CLOSED", entries: 1, inviteCode: null, title });
  await db.room.update({ where: { id: room.id }, data: { createdAt: new Date(Date.UTC(2026, 0, 1) + clock++ * 60_000) } });
  const [entry] = await db.entry.findMany({ where: { roomId: room.id } });
  await makeSheet(db, entry.id, userId, { submitted: true });
  return room.id;
}

describe.each([
  ["export.json", getJson, "/api/history/export.json", "application/json; charset=utf-8", /^attachment; filename="beer-mock-judge-history-\d{8}\.json"$/],
  ["export.csv", getCsv, "/api/history/export.csv", "text/csv; charset=utf-8", /^attachment; filename="beer-mock-judge-history-\d{8}\.csv"$/],
])("GET /api/history/%s", (_name, GET, path, type, disposition) => {
  it("401s a logged-out caller with a page, uncached", async () => {
    const res = await GET(req(path));
    expect(res.status).toBe(401);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toBeNull();
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const html = await res.text();
    expect(html).toContain("로그인이 필요합니다.");
    expect(html).toContain('<a href="/login?next=%2Fhistory%2Fexport">로그인</a>');
  });

  it("builds the file on the asOf snapshot: a room finished after it is not in the file", async () => {
    const me = await makeUser(db, "me");
    await closedRoomWithMySheet(me.id, "스냅샷 전 방");
    const lateId = await closedRoomWithMySheet(me.id, "스냅샷 뒤 방");
    const asOf = Date.UTC(2026, 3, 1);
    await db.room.updateMany({ where: { id: { not: lateId } }, data: { closedAt: new Date(asOf - 1000) } });
    await db.room.update({ where: { id: lateId }, data: { closedAt: new Date(asOf + 1000) } });
    currentUser.mockResolvedValue(me);
    const body = await (await GET(new Request(`http://test${path}?asOf=${asOf}`))).text();
    expect(body).toContain("스냅샷 전 방");
    expect(body).not.toContain("스냅샷 뒤 방");
    const bad = await GET(new Request(`http://test${path}?asOf=soon`));
    expect(bad.status).toBe(400);
    expect(bad.headers.get("X-Content-Type-Options")).toBe("nosniff");
    // Each anchor of the digits-only rule rejects its own input (PR #37 round 3).
    for (const value of ["123abc", "abc123"]) {
      expect((await GET(new Request(`http://test${path}?asOf=${value}`))).status).toBe(400);
    }
    // An empty asOf= (or before=) is absent, not malformed.
    const empty = await GET(new Request(`http://test${path}?asOf=&before=`));
    expect(empty.status).toBe(200);
    expect(await empty.text()).toContain("스냅샷 뒤 방");
  });

  it("downloads the session user's own history, uncached", async () => {
    const me = await makeUser(db, "me");
    const other = await makeUser(db, "someone");
    await closedRoomWithMySheet(me.id, "내 완료된 방");
    await closedRoomWithMySheet(other.id, "남의 완료된 방");
    currentUser.mockResolvedValue(me);
    const res = await GET(req(path));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Type")).toBe(type);
    expect(res.headers.get("Content-Disposition")).toMatch(disposition);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const body = await res.text();
    expect(body).toContain("내 완료된 방");
    expect(body).not.toContain("남의 완료된 방");
  });

  it("serves the page that `before` names, as a separate file", async () => {
    const me = await makeUser(db, "me");
    const older = await closedRoomWithMySheet(me.id, "이전 방");
    const newer = await closedRoomWithMySheet(me.id, "최근 방");
    currentUser.mockResolvedValue(me);
    const newerRow = await db.room.findUniqueOrThrow({ where: { id: newer } });
    const res = await GET(req(path, `L.${newerRow.createdAt.getTime()}.${newer}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/-more\.(json|csv)"$/);
    const body = await res.text();
    expect(body).toContain("이전 방");
    expect(body).not.toContain("최근 방");
    expect(older).toBeTruthy();
  });

  it("400s a malformed cursor", async () => {
    currentUser.mockResolvedValue(await makeUser(db, "me"));
    const res = await GET(req(path, "../etc"));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("내보내기 위치가 올바르지 않습니다.");
  });

  it("413s a session too big for one file, with a page that links past it and back", async () => {
    const me = await makeUser(db, "me");
    const room = await makeRoom(db, me.id, { status: "CLOSED", entries: 20, inviteCode: null });
    const long = "가".repeat(1000);
    for (const e of await db.entry.findMany({ where: { roomId: room.id } })) {
      await makeSheet(db, e.id, me.id, { submitted: true, comment: long, revisions: [33, 32, 31, 30, 29, 28, 27, 26, 25] });
    }
    await db.scoresheet.updateMany({ data: { flavorComment: long, overallComment: long, mouthfeelComment: long, appearanceComment: long } });
    await db.scoresheetRevision.updateMany({ data: { flavorComment: long, overallComment: long, mouthfeelComment: long, appearanceComment: long } });
    const created = (await db.room.findUniqueOrThrow({ where: { id: room.id } })).createdAt.getTime();
    currentUser.mockResolvedValue(me);
    const res = await GET(req(path));
    expect(res.status).toBe(413);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBeNull();
    const html = await res.text();
    expect(html).toContain("이 세션 하나가 파일 한 개의 한도(채점표 2,000개, 수정 이력 10,000개, 첨삭 10,000개, 3MB)를 넘어 내보낼 수 없습니다.");
    expect(html).toContain(`href="/history/export?before=${encodeURIComponent(`L.${created}.${room.id}`)}"`);
    // On a snapshot, the skip link keeps it (PR #37 round 3).
    await db.room.update({ where: { id: room.id }, data: { closedAt: new Date(Date.UTC(2026, 0, 1)) } });
    const asOf = Date.UTC(2030, 0, 1);
    const snap = await GET(new Request(`http://test${path}?asOf=${asOf}`));
    expect(snap.status).toBe(413);
    expect(await snap.text()).toContain(`href="/history/export?before=${encodeURIComponent(`L.${created}.${room.id}`)}&asOf=${asOf}"`);
    expect(html).toContain('href="/history/export"');
    // Its fixtures write 20 entries of long sheets: slow when suites run in parallel
    // (gotchas/testing/runs-and-timing.md).
  }, 30_000);

  it("422s an imported session the file schema refuses (PR #49), with a page that links past it and back", async () => {
    const me = await makeUser(db, "me");
    const file = historyExportSchema.parse(
      historyFile([
        fileSession("bad", {
          critiquesAsOf: at(500),
          entries: [fileEntry(1, [fileSheet("me", true, { critiques: [fileCritique("other")] }), fileSheet("other", false)])],
        }),
      ]),
    );
    await db.$transaction((tx) => storeHistoryImport(tx, me.id, file));
    const bad = await db.archivedSession.findFirstOrThrow({ select: { id: true, importedAt: true } });
    // Its critique now sits on an entry that isn't FINALIZED: the schema refuses the session.
    await db.archivedEntry.updateMany({ data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(me);
    const res = await GET(req(path));
    expect(res.status).toBe(422);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBeNull();
    const html = await res.text();
    expect(html).toContain(
      "이 가져온 기록은 지금의 기록 파일 형식에 맞지 않아 내보낼 수 없습니다. 이 세션을 건너뛰고 이전 기록을 이어서 받을 수 있습니다.",
    );
    expect(html).toContain(
      `<a href="/history/export?before=${encodeURIComponent(`A.${bad.importedAt.getTime()}.${bad.id}`)}">이 세션을 건너뛰고 이어서 받기</a>`,
    );
    expect(html).toContain('href="/history/export"');
  });

  it("serves exactly the page `until` names (#47), and 400s a malformed one", async () => {
    const me = await makeUser(db, "me");
    await closedRoomWithMySheet(me.id, "가장 이전 방");
    const middle = await closedRoomWithMySheet(me.id, "중간 방");
    await closedRoomWithMySheet(me.id, "가장 최근 방");
    currentUser.mockResolvedValue(me);
    const { createdAt } = await db.room.findUniqueOrThrow({ where: { id: middle } });
    const res = await GET(new Request(`http://test${path}?until=${encodeURIComponent(`L.${createdAt.getTime()}.${middle}`)}`));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("가장 최근 방");
    expect(body).toContain("중간 방");
    expect(body).not.toContain("가장 이전 방");
    for (const value of ["../etc", "L.1.", "X.1.a"]) {
      const bad = await GET(new Request(`http://test${path}?until=${encodeURIComponent(value)}`));
      expect(bad.status).toBe(400);
      expect(await bad.text()).toContain("내보내기 위치가 올바르지 않습니다.");
    }
  });

  it("409s when the page `until` names no longer fits one file (#47), linking back to the same page and snapshot", async () => {
    const me = await makeUser(db, "me");
    const judge = await makeUser(db, "judge");
    /** A CLOSED room of mine with the judge in it, my sheet on a FINALIZED entry, and `n` critiques on it. */
    async function critiqued(title: string, n: number) {
      const room = await makeRoom(db, me.id, { status: "CLOSED", judges: [judge.id], entries: 1, inviteCode: null, title });
      const createdAt = new Date(Date.UTC(2026, 0, 1) + clock++ * 60_000);
      await db.room.update({ where: { id: room.id }, data: { createdAt, closedAt: new Date(Date.UTC(2026, 1, 1)) } });
      const [entry] = await db.entry.findMany({ where: { roomId: room.id } });
      const sheet = await makeSheet(db, entry.id, me.id, { submitted: true });
      await db.entry.update({ where: { id: entry.id }, data: { status: "FINALIZED" } });
      for (const author of [judge.id, me.id].slice(0, n)) await makeCritique(db, sheet.id, author);
      return { cursor: `L.${createdAt.getTime()}.${room.id}`, sheetId: sheet.id };
    }
    const oldest = await critiqued("가장 이전 방", 1);
    const middle = await critiqued("중간 방", 0);
    const newest = await critiqued("가장 최근 방", 0);
    currentUser.mockResolvedValue(me);
    caps.limits = { critiques: 1 };
    const asOf = Date.UTC(2030, 0, 1);
    // The page from `before` (newest) held middle (0) and oldest (1): one critique, at the cap.
    const query = `?before=${encodeURIComponent(newest.cursor)}&asOf=${asOf}&until=${encodeURIComponent(oldest.cursor)}`;
    expect((await GET(new Request(`http://test${path}${query}`))).status).toBe(200);
    // Then a critique lands on the middle room: the page no longer fits.
    await makeCritique(db, middle.sheetId, judge.id);
    const res = await GET(new Request(`http://test${path}${query}`));
    expect(res.status).toBe(409);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBeNull();
    const html = await res.text();
    expect(html).toContain("내보내는 동안 기록이 바뀌었습니다. 내보내기 화면을 다시 열어 주세요.");
    expect(html).toContain(
      `<a href="/history/export?before=${encodeURIComponent(newest.cursor)}&asOf=${asOf}">내보내기 화면 다시 열기</a>`,
    );
  });

  it("500s when the file would fail the import schema (a bug, not the user's)", async () => {
    const me = await makeUser(db, "me");
    await db.style.upsert({ where: { id: "X1" }, create: { id: "X1", categoryNumber: 99, categoryName: "x", name: "bad", sortOrder: 99 }, update: {} });
    const room = await makeRoom(db, me.id, { status: "CLOSED", entries: 1, inviteCode: null });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await db.entry.update({ where: { id: e.id }, data: { styleId: "X1" } });
    await makeSheet(db, e.id, me.id, { submitted: true });
    currentUser.mockResolvedValue(me);
    const res = await GET(req(path));
    expect(res.status).toBe(500);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.text()).toContain("내보낼 수 없는 기록이 있어 파일을 만들지 못했습니다. 운영자에게 문의해 주세요.");
    await db.entry.deleteMany({ where: { styleId: "X1" } });
  });
});

it("the JSON body is the file the importer reads; the CSV starts with a BOM", async () => {
  const me = await makeUser(db, "me");
  await closedRoomWithMySheet(me.id, "방");
  currentUser.mockResolvedValue(me);
  const json = JSON.parse(await (await getJson(req("/api/history/export.json"))).text());
  expect(json).toMatchObject({ format: "bjcp-history", version: 2, exporter: { username: "me" } });
  const csv = new Uint8Array(await (await getCsv(req("/api/history/export.csv"))).arrayBuffer());
  expect([...csv.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
});
