import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { overrideOnce } from "@/test/db-overrides";
import { makeCritique, makeRoom, makeSheet, makeUser, resetRooms, roomSnapshot, seedTestStyles } from "@/test/rooms";

// Action-level tests for the room server actions. `@/lib/db` is mocked with a
// REAL throwaway SQLite client (createTestDb), so the conditional writes,
// transactions and cascades the guards rely on run for real. Session, redirect
// and notFound are mocked as in auth.test.ts. The actions see the client
// through withOverrides, so a test can feed one call a stale read; `db` here is
// the unwrapped client for setup and assertions.

const { testDb, overrides } = await vi.hoisted(async () => {
  const { createTestDb } = await import("@/test/sqlite");
  return { testDb: await createTestDb(), overrides: new Map() };
});
const db = testDb.db;
vi.mock("@/lib/db", async (importOriginal) => {
  const { withOverrides } = await import("@/test/db-overrides");
  // The real WRITE_TX_OPTIONS, so the "waits up to 10 s" tests check the shipped value.
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { WRITE_TX_OPTIONS: actual.WRITE_TX_OPTIONS, db: withOverrides(testDb.db, overrides) };
});

class RedirectSentinel extends Error {
  constructor(public url: string) {
    super(`REDIRECT ${url}`);
  }
}
class NotFoundSentinel extends Error {}
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new RedirectSentinel(url);
  },
  notFound: () => {
    throw new NotFoundSentinel("NOT_FOUND");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const currentUser = vi.fn<() => Promise<{ id: string; username: string } | null>>();
vi.mock("@/lib/auth/session", () => ({ getCurrentUser: () => currentUser() }));

vi.mock("@/lib/rooms/invite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rooms/invite")>();
  return { ...actual, generateInviteCode: vi.fn(actual.generateInviteCode) };
});

const actions = await import("./rooms");
const { generateInviteCode } = await import("@/lib/rooms/invite");
const {
  addEntry,
  createRoom,
  deleteRoom,
  disableInvite,
  joinRoom,
  regenerateInvite,
  removeEntry,
  startRoom,
  terminateRoom,
  updateEntry,
} = actions;

const ALREADY_DONE = "이미 처리되었습니다. 화면을 새로고침해 주세요.";
const INVALID_INVITE = "초대 코드가 유효하지 않거나 이미 시작된 방입니다.";

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

/** What a call ended in: a redirect URL, a 404, or the returned state. */
async function outcome(promise: Promise<unknown>) {
  try {
    return { state: await promise };
  } catch (err) {
    if (err instanceof RedirectSentinel) return { redirect: err.url };
    if (err instanceof NotFoundSentinel) return { notFound: true };
    throw err;
  }
}

type User = { id: string; username: string };
let head: User;
let judge: User;
let outsider: User;

beforeAll(async () => {
  await seedTestStyles(db);
});
afterAll(() => testDb.cleanup());
afterEach(() => overrides.clear());
beforeEach(async () => {
  await resetRooms(db);
  vi.mocked(generateInviteCode).mockClear();
  head = await makeUser(db, "head");
  judge = await makeUser(db, "judge");
  outsider = await makeUser(db, "outsider");
  currentUser.mockResolvedValue(null);
});

function as(user: User | null) {
  currentUser.mockResolvedValue(user);
}

// ---------------------------------------------------------------------------
// Authorization guards, the same for every head-only action.

const validEntry = { label: "홈브루 IPA", notes: "", styleId: "21A" };

type Call = (ids: { roomId: string; entryId: string }) => Promise<unknown>;
const HEAD_ONLY_ROOM_ACTIONS: [string, Call][] = [
  ["startRoom", ({ roomId }) => startRoom({}, form({ roomId }))],
  ["terminateRoom", ({ roomId }) => terminateRoom({}, form({ roomId }))],
  ["deleteRoom", ({ roomId }) => deleteRoom({}, form({ roomId }))],
  ["regenerateInvite", ({ roomId }) => regenerateInvite({}, form({ roomId }))],
  ["disableInvite", ({ roomId }) => disableInvite({}, form({ roomId }))],
  ["addEntry", ({ roomId }) => addEntry({}, form({ roomId, ...validEntry }))],
];
const HEAD_ONLY_ENTRY_ACTIONS: [string, Call][] = [
  ["updateEntry", ({ entryId }) => updateEntry({}, form({ entryId, ...validEntry }))],
  ["removeEntry", ({ entryId }) => removeEntry({}, form({ entryId }))],
];
const HEAD_ONLY = [...HEAD_ONLY_ROOM_ACTIONS, ...HEAD_ONLY_ENTRY_ACTIONS];

async function lobbyWithEntry() {
  const room = await makeRoom(db, head.id, { judges: [judge.id], entries: 2 });
  const entry = await db.entry.findFirstOrThrow({ where: { roomId: room.id, position: 1 } });
  return { roomId: room.id, entryId: entry.id };
}

describe.each(HEAD_ONLY)("%s guards", (_name, call) => {
  it("redirects a logged-out caller to login and changes nothing", async () => {
    const ids = await lobbyWithEntry();
    const before = await roomSnapshot(db, ids.roomId);
    const res = await outcome(call(ids));
    expect(res.redirect).toMatch(/^\/login(\?next=|$)/);
    expect(await roomSnapshot(db, ids.roomId)).toEqual(before);
  });

  it("404s a logged-in non-participant and changes nothing", async () => {
    const ids = await lobbyWithEntry();
    const before = await roomSnapshot(db, ids.roomId);
    as(outsider);
    expect(await outcome(call(ids))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, ids.roomId)).toEqual(before);
  });

  it("404s a participating judge who is not the head and changes nothing", async () => {
    const ids = await lobbyWithEntry();
    const before = await roomSnapshot(db, ids.roomId);
    as(judge);
    expect(await outcome(call(ids))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, ids.roomId)).toEqual(before);
  });

  it("404s unknown and malformed ids", async () => {
    as(head);
    expect(await outcome(call({ roomId: "nope", entryId: "nope" }))).toEqual({ notFound: true });
    expect(await outcome(call({ roomId: "x".repeat(500), entryId: "x".repeat(500) }))).toEqual({ notFound: true });
  });

  it("acts only on the room the id resolves to: the head of room A can't touch room B", async () => {
    await lobbyWithEntry(); // room A, headed by `head`
    const other = await makeUser(db, "otherhead");
    const roomB = await makeRoom(db, other.id, { judges: [head.id], entries: 1 });
    const entryB = await db.entry.findFirstOrThrow({ where: { roomId: roomB.id } });
    const before = await roomSnapshot(db, roomB.id);
    as(head);
    expect(await outcome(call({ roomId: roomB.id, entryId: entryB.id }))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, roomB.id)).toEqual(before);
  });

  it("404s a judge in a room whose head deleted their account (no one inherits head powers)", async () => {
    const ids = await lobbyWithEntry();
    await db.user.delete({ where: { id: head.id } });
    const before = await roomSnapshot(db, ids.roomId);
    expect(before!.headUserId).toBeNull();
    as(judge);
    expect(await outcome(call(ids))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, ids.roomId)).toEqual(before);
  });
});

// requireParticipant on its own: #11's actions are all head-only, which would
// mask a broken participant lookup, so test the helper directly.
describe("requireParticipant", () => {
  it("resolves the caller's own participation, never someone else's in the same room", async () => {
    const { requireParticipant } = await import("@/lib/rooms/access");
    const room = await makeRoom(db, head.id, { judges: [judge.id] });

    as(outsider);
    await expect(requireParticipant(room.id)).rejects.toBeInstanceOf(NotFoundSentinel);

    as(judge);
    const access = await requireParticipant(room.id);
    const mine = await db.participant.findUniqueOrThrow({
      where: { roomId_userId: { roomId: room.id, userId: judge.id } },
    });
    expect(access).toMatchObject({ participantId: mine.id, isHead: false, user: judge, room: { id: room.id } });

    as(null);
    await expect(requireParticipant(room.id)).rejects.toMatchObject({ url: `/login?next=%2Frooms%2F${room.id}` });
  });
});

// LOBBY-only actions in every other room status.
const LOBBY_ONLY = HEAD_ONLY.filter(([name]) => name !== "terminateRoom");
describe.each(LOBBY_ONLY)("%s room-status guard", (_name, call) => {
  it.each(["JUDGING", "CLOSED", "TERMINATED"] as const)("rejects a %s room and changes nothing", async (status) => {
    const room = await makeRoom(db, head.id, { status, judges: [judge.id], entries: 2, inviteCode: null });
    const entry = await db.entry.findFirstOrThrow({ where: { roomId: room.id } });
    const before = await roomSnapshot(db, room.id);
    as(head);
    const res = await outcome(call({ roomId: room.id, entryId: entry.id }));
    expect(res.state).toMatchObject({ error: ALREADY_DONE });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------

describe("createRoom", () => {
  it("redirects a logged-out caller to /login?next=/rooms/new", async () => {
    expect(await outcome(createRoom({}, form({ title: "x" })))).toEqual({
      redirect: "/login?next=%2Frooms%2Fnew",
    });
    expect(await db.room.count()).toBe(0);
  });

  it("makes the session user the head (ignoring ids in the form) with a fresh invite code", async () => {
    as(head);
    const res = await outcome(
      createRoom({}, form({ title: "  금요 플라이트 ", headUserId: outsider.id, userId: outsider.id })),
    );
    const room = await db.room.findFirstOrThrow({ include: { participants: true } });
    expect(res).toEqual({ redirect: `/rooms/${room.id}` });
    expect(room).toMatchObject({ title: "금요 플라이트", status: "LOBBY", headUserId: head.id, version: 0 });
    expect(room.inviteCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(room.participants.map((p) => [p.userId, p.role])).toEqual([[head.id, "HEAD"]]);
  });

  it.each(["", "   ", "\u3164"])("uses the dated default title for %j", async (title) => {
    as(head);
    await outcome(createRoom({}, form({ title })));
    const room = await db.room.findFirstOrThrow();
    expect(room.title).toMatch(/^플라이트 \d{4}-\d{2}-\d{2}$/);
  });

  it("rejects an over-long title and echoes it clamped", async () => {
    as(head);
    const res = await outcome(createRoom({}, form({ title: "가".repeat(500) })));
    expect(res.state).toEqual({
      fieldErrors: { title: "방 이름은 60자 이하여야 합니다." },
      values: { title: "가".repeat(60) },
    });
    expect(await db.room.count()).toBe(0);
  });

  it("stores a cleaned title: line break → space, bidi override stripped", async () => {
    as(head);
    await outcome(createRoom({}, form({ title: `a\nb${String.fromCodePoint(0x202e)}c` })));
    expect((await db.room.findFirstOrThrow()).title).toBe("a bc");
  });

  describe("unfinished headed-room cap (20)", () => {
    async function headedRooms(n: number, status: "LOBBY" | "JUDGING" | "CLOSED" | "TERMINATED" = "LOBBY") {
      for (let i = 0; i < n; i++) await makeRoom(db, head.id, { status, inviteCode: null });
    }

    it("allows the 20th unfinished room", async () => {
      await headedRooms(10, "LOBBY");
      await headedRooms(9, "JUDGING");
      as(head);
      expect((await outcome(createRoom({}, form({ title: "20번째" })))).redirect).toMatch(/^\/rooms\//);
      expect(await db.room.count({ where: { headUserId: head.id } })).toBe(20);
    });

    it("rejects the 21st with a form error, echoing the title", async () => {
      await headedRooms(20);
      as(head);
      const res = await outcome(createRoom({}, form({ title: "21번째" })));
      expect(res.state).toEqual({
        error:
          "진행 중인 방(대기 또는 심사 중)은 한 번에 최대 20개까지 만들 수 있습니다. 끝난 방을 종료하거나 삭제한 뒤 다시 시도해 주세요.",
        values: { title: "21번째" },
      });
      expect(await db.room.count({ where: { headUserId: head.id } })).toBe(20);
    });

    it("doesn't count CLOSED or TERMINATED rooms, or rooms the user only judges", async () => {
      await headedRooms(10, "CLOSED");
      await headedRooms(10, "TERMINATED");
      await headedRooms(19);
      for (let i = 0; i < 5; i++) await makeRoom(db, outsider.id, { judges: [head.id], inviteCode: null });
      as(head);
      expect((await outcome(createRoom({}, form({ title: "x" })))).redirect).toMatch(/^\/rooms\//);
    });
  });

  it("retries with a new code when the invite code collides", async () => {
    const existing = await makeRoom(db, outsider.id);
    vi.mocked(generateInviteCode).mockReturnValueOnce(existing.inviteCode!);
    as(head);
    const res = await outcome(createRoom({}, form({ title: "x" })));
    expect(res.redirect).toMatch(/^\/rooms\//);
    expect(generateInviteCode).toHaveBeenCalledTimes(2);
    const mine = await db.room.findFirstOrThrow({ where: { headUserId: head.id } });
    expect(mine.inviteCode).not.toBe(existing.inviteCode);
  });
});

describe("startRoom", () => {
  it("needs at least one entry, and rolls back the status change otherwise", async () => {
    const room = await makeRoom(db, head.id, { judges: [judge.id] });
    const before = await roomSnapshot(db, room.id);
    as(head);
    expect((await outcome(startRoom({}, form({ roomId: room.id })))).state).toEqual({
      error: "출품을 1개 이상 추가해야 시작할 수 있습니다.",
    });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });

  it("starts a shared room: JUDGING, invite cleared, entries JUDGING, not solo, version bumped", async () => {
    const room = await makeRoom(db, head.id, { judges: [judge.id], entries: 2 });
    as(head);
    expect((await outcome(startRoom({}, form({ roomId: room.id })))).state).toEqual({});
    const after = await db.room.findUniqueOrThrow({ where: { id: room.id }, include: { entries: true } });
    expect(after).toMatchObject({ status: "JUDGING", inviteCode: null, isSolo: false, version: 1 });
    expect(after.startedAt).toBeInstanceOf(Date);
    expect(after.entries.map((e) => e.status)).toEqual(["JUDGING", "JUDGING"]);
  });

  it("marks a one-participant room solo", async () => {
    const room = await makeRoom(db, head.id, { entries: 1 });
    as(head);
    await outcome(startRoom({}, form({ roomId: room.id })));
    expect(await db.room.findUniqueOrThrow({ where: { id: room.id } })).toMatchObject({ isSolo: true });
  });

  it("is single-shot: a second start reports 이미 처리되었습니다", async () => {
    const room = await makeRoom(db, head.id, { entries: 1 });
    as(head);
    await outcome(startRoom({}, form({ roomId: room.id })));
    expect((await outcome(startRoom({}, form({ roomId: room.id })))).state).toEqual({ error: ALREADY_DONE });
    expect((await db.room.findUniqueOrThrow({ where: { id: room.id } })).version).toBe(1);
  });
});

describe("terminateRoom", () => {
  it("clears the consensus score and summary of the room's entries, keeping them FINALIZED", async () => {
    const room = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], entries: 3, inviteCode: null });
    const [first, second, third] = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
    const finalizedAt = new Date("2026-10-19T00:00:00Z");
    await db.entry.update({
      where: { id: first.id },
      data: { status: "FINALIZED", consensusScore: 41, consensusSummary: "요약", finalizedAt },
    });
    // A consensus with a score but no summary (an empty summary is stored as null),
    // and (unreachable through the actions, but the clear must not depend on it) a
    // summary with no score.
    await db.entry.update({ where: { id: third.id }, data: { status: "FINALIZED", consensusScore: 35, finalizedAt } });
    await db.entry.update({ where: { id: second.id }, data: { consensusSummary: "요약만" } });
    // Another JUDGING room, with a consensus: nothing of it changes, not even its status.
    const other = await makeUser(db, "otherhead");
    const otherRoom = await makeRoom(db, other.id, { status: "JUDGING", entries: 1, inviteCode: null });
    await db.entry.updateMany({ where: { roomId: otherRoom.id }, data: { status: "FINALIZED", consensusScore: 30, consensusSummary: "남의 방" } });
    const otherBefore = await roomSnapshot(db, otherRoom.id);
    as(head);
    expect((await outcome(terminateRoom({}, form({ roomId: room.id })))).state).toEqual({});
    expect(await roomSnapshot(db, otherRoom.id)).toEqual(otherBefore);
    expect((await db.room.findUniqueOrThrow({ where: { id: room.id } })).status).toBe("TERMINATED");
    expect(await db.entry.findUniqueOrThrow({ where: { id: third.id } })).toMatchObject({
      status: "FINALIZED",
      consensusScore: null,
      consensusSummary: null,
    });
    expect(await db.entry.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
      status: "FINALIZED",
      finalizedAt,
      consensusScore: null,
      consensusSummary: null,
      place: null,
    });
    expect(await db.entry.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({
      status: "JUDGING",
      consensusSummary: null,
    });
    expect(await db.entry.findFirstOrThrow({ where: { roomId: otherRoom.id } })).toMatchObject({
      consensusScore: 30,
      consensusSummary: "남의 방",
    });
  });

  it("deletes every critique of the room's sheets in the same transaction, and nobody else's (#43)", async () => {
    const critiqued = async (status: "JUDGING" | "CLOSED", headUserId: string, judgeId: string) => {
      const r = await makeRoom(db, headUserId, { status, judges: [judgeId], entries: 2, inviteCode: null });
      for (const entry of await db.entry.findMany({ where: { roomId: r.id } })) {
        const a = await makeSheet(db, entry.id, headUserId, { submitted: true });
        const b = await makeSheet(db, entry.id, judgeId, { submitted: true });
        await db.entry.update({ where: { id: entry.id }, data: { status: "FINALIZED", finalizedAt: new Date() } });
        await makeCritique(db, a.id, judgeId);
        await makeCritique(db, a.id, headUserId);
        await makeCritique(db, b.id, headUserId);
      }
      return r;
    };
    const room = await critiqued("JUDGING", head.id, judge.id);
    const other = await makeUser(db, "otherhead");
    // Another JUDGING room and a CLOSED one, both with critiques: untouched.
    const otherRoom = await critiqued("JUDGING", other.id, judge.id);
    const closedRoom = await critiqued("CLOSED", other.id, head.id);
    const othersBefore = [await roomSnapshot(db, otherRoom.id), await roomSnapshot(db, closedRoom.id)];
    const countIn = (roomId: string) => db.sheetCritique.count({ where: { sheet: { entry: { roomId } } } });
    expect(await countIn(room.id)).toBe(6);

    as(head);
    expect((await outcome(terminateRoom({}, form({ roomId: room.id })))).state).toEqual({});
    expect(await countIn(room.id)).toBe(0);
    expect([await roomSnapshot(db, otherRoom.id), await roomSnapshot(db, closedRoom.id)]).toEqual(othersBefore);
    expect(await countIn(otherRoom.id)).toBe(6);
    expect(await countIn(closedRoom.id)).toBe(6);
  });

  it("a failure after the critique delete rolls it back with the status write", async () => {
    const room = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], entries: 1, inviteCode: null });
    const entry = await db.entry.findFirstOrThrow({ where: { roomId: room.id } });
    const sheet = await makeSheet(db, entry.id, head.id, { submitted: true });
    await makeSheet(db, entry.id, judge.id, { submitted: true });
    await db.entry.update({ where: { id: entry.id }, data: { status: "FINALIZED" } });
    await makeCritique(db, sheet.id, judge.id);
    const before = await roomSnapshot(db, room.id);
    // The transaction's own client runs the action, then fails before commit.
    overrides.set("$transaction", (cb: (tx: unknown) => Promise<unknown>, options: unknown) =>
      db.$transaction(async (tx) => {
        await cb(tx);
        throw new Error("fail before commit");
      }, options as never),
    );
    as(head);
    await expect(terminateRoom({}, form({ roomId: room.id }))).rejects.toThrow("fail before commit");
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });

  it("a terminate that loses the race (room already CLOSED) clears nothing", async () => {
    const room = await makeRoom(db, head.id, { status: "CLOSED", judges: [judge.id], entries: 1, inviteCode: null });
    await db.entry.updateMany({ where: { roomId: room.id }, data: { status: "FINALIZED", consensusScore: 41, consensusSummary: "결과", place: 1 } });
    // Its critiques stay too (roomSnapshot holds them).
    const entry = await db.entry.findFirstOrThrow({ where: { roomId: room.id } });
    const sheet = await makeSheet(db, entry.id, judge.id, { submitted: true });
    await makeCritique(db, sheet.id, head.id);
    const before = await roomSnapshot(db, room.id);
    // The access read still says JUDGING.
    overrides.set("participant.findUnique", async (args: Parameters<typeof db.participant.findUnique>[0]) => {
      const row = (await db.participant.findUnique(args)) as { room?: { status: string } } | null;
      if (row?.room) row.room.status = "JUDGING";
      return row;
    });
    as(head);
    expect((await outcome(terminateRoom({}, form({ roomId: room.id })))).state).toEqual({ error: ALREADY_DONE });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });

  it.each(["LOBBY", "JUDGING"] as const)("terminates a %s room for everyone", async (status) => {
    const room = await makeRoom(db, head.id, { status, judges: [judge.id], entries: 1 });
    as(head);
    expect((await outcome(terminateRoom({}, form({ roomId: room.id })))).state).toEqual({});
    const after = await db.room.findUniqueOrThrow({ where: { id: room.id }, include: { participants: true } });
    expect(after).toMatchObject({ status: "TERMINATED", inviteCode: null, version: 1 });
    expect(after.terminatedAt).toBeInstanceOf(Date);
    expect(after.participants).toHaveLength(2);
  });

  it.each(["CLOSED", "TERMINATED"] as const)("rejects a %s room and changes nothing", async (status) => {
    const room = await makeRoom(db, head.id, { status, judges: [judge.id], inviteCode: null });
    const before = await roomSnapshot(db, room.id);
    as(head);
    expect((await outcome(terminateRoom({}, form({ roomId: room.id })))).state).toEqual({ error: ALREADY_DONE });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });
});

describe("deleteRoom", () => {
  it("deletes a LOBBY room with its participants and entries and goes home", async () => {
    const room = await makeRoom(db, head.id, { judges: [judge.id], entries: 2 });
    as(head);
    expect(await outcome(deleteRoom({}, form({ roomId: room.id })))).toEqual({ redirect: "/" });
    expect(await db.room.findUnique({ where: { id: room.id } })).toBeNull();
    expect(await db.participant.count()).toBe(0);
    expect(await db.entry.count()).toBe(0);
  });
});

describe("invites", () => {
  it("regenerates the code and bumps the version", async () => {
    const room = await makeRoom(db, head.id);
    as(head);
    expect((await outcome(regenerateInvite({}, form({ roomId: room.id })))).state).toEqual({});
    const after = await db.room.findUniqueOrThrow({ where: { id: room.id } });
    expect(after.inviteCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
    expect(after.inviteCode).not.toBe(room.inviteCode);
    expect(after.version).toBe(1);
  });

  it("disables the code", async () => {
    const room = await makeRoom(db, head.id);
    as(head);
    await outcome(disableInvite({}, form({ roomId: room.id })));
    expect(await db.room.findUniqueOrThrow({ where: { id: room.id } })).toMatchObject({
      inviteCode: null,
      version: 1,
    });
  });
});

describe("entries", () => {
  it("adds entries at positions 1..n with notes normalised and the room version bumped", async () => {
    const room = await makeRoom(db, head.id);
    as(head);
    expect((await outcome(addEntry({}, form({ roomId: room.id, ...validEntry })))).state).toEqual({ ok: true });
    await outcome(addEntry({}, form({ roomId: room.id, label: " 라거 ", notes: " 차갑게 ", styleId: "1A" })));
    const entries = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
    expect(entries.map((e) => [e.position, e.label, e.notes, e.styleId, e.status])).toEqual([
      [1, "홈브루 IPA", null, "21A", "PENDING"],
      [2, "라거", "차갑게", "1A", "PENDING"],
    ]);
    expect((await db.room.findUniqueOrThrow({ where: { id: room.id } })).version).toBe(2);
  });

  it("rejects a style that does not exist, without writing anything", async () => {
    const room = await makeRoom(db, head.id);
    const before = await roomSnapshot(db, room.id);
    as(head);
    const res = await outcome(addEntry({}, form({ roomId: room.id, ...validEntry, styleId: "99Z" })));
    expect(res.state).toEqual({
      fieldErrors: { styleId: "스타일을 선택해 주세요." },
      values: { label: "홈브루 IPA", notes: "", styleId: "99Z" },
    });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });

  it("validates every field and echoes clamped values", async () => {
    const room = await makeRoom(db, head.id);
    as(head);
    const res = await outcome(
      addEntry({}, form({ roomId: room.id, label: "x".repeat(61), notes: "n".repeat(201), styleId: "IPA; DROP" })),
    );
    expect(res.state).toEqual({
      fieldErrors: {
        label: "출품 이름은 60자 이하여야 합니다.",
        notes: "메모는 200자 이하여야 합니다.",
        styleId: "스타일을 선택해 주세요.",
      },
      values: { label: "x".repeat(60), notes: "n".repeat(200), styleId: "IPA; DRO" },
    });
    expect(await db.entry.count()).toBe(0);
  });

  it.each(["", "   ", "\u200b\u3164"])("rejects the invisible label %j", async (label) => {
    const room = await makeRoom(db, head.id);
    as(head);
    const res = await outcome(addEntry({}, form({ roomId: room.id, ...validEntry, label })));
    expect(res.state).toMatchObject({ fieldErrors: { label: "출품 이름을 입력해 주세요." } });
  });

  it("accepts the 20th entry", async () => {
    const room = await makeRoom(db, head.id, { entries: 19 });
    as(head);
    expect((await outcome(addEntry({}, form({ roomId: room.id, ...validEntry })))).state).toEqual({ ok: true });
    expect(await db.entry.findFirst({ where: { roomId: room.id, position: 20 } })).toMatchObject({ label: "홈브루 IPA" });
  });

  it("caps a room at 20 entries", async () => {
    const room = await makeRoom(db, head.id, { entries: 20 });
    as(head);
    const res = await outcome(addEntry({}, form({ roomId: room.id, ...validEntry })));
    expect(res.state).toMatchObject({ error: "출품은 최대 20개까지 추가할 수 있습니다." });
    expect(await db.entry.count({ where: { roomId: room.id } })).toBe(20);
  });

  it("updates an entry in place", async () => {
    const { roomId, entryId } = await lobbyWithEntry();
    as(head);
    const res = await outcome(updateEntry({}, form({ entryId, label: "바뀐 이름", notes: "메모", styleId: "1A" })));
    expect(res.state).toEqual({ ok: true });
    expect(await db.entry.findUniqueOrThrow({ where: { id: entryId } })).toMatchObject({
      roomId,
      position: 1,
      label: "바뀐 이름",
      notes: "메모",
      styleId: "1A",
    });
  });

  it("ignores a roomId smuggled into updateEntry: the entry's own room is used", async () => {
    const { roomId, entryId } = await lobbyWithEntry();
    const otherRoom = await makeRoom(db, head.id);
    as(head);
    await outcome(updateEntry({}, form({ entryId, roomId: otherRoom.id, ...validEntry })));
    expect((await db.entry.findUniqueOrThrow({ where: { id: entryId } })).roomId).toBe(roomId);
  });

  it("removes an entry and closes the position gap", async () => {
    const room = await makeRoom(db, head.id, { entries: 4 });
    const second = await db.entry.findFirstOrThrow({ where: { roomId: room.id, position: 2 } });
    as(head);
    expect((await outcome(removeEntry({}, form({ entryId: second.id })))).state).toEqual({});
    const entries = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
    expect(entries.map((e) => [e.position, e.label])).toEqual([
      [1, "출품 1"],
      [2, "출품 3"],
      [3, "출품 4"],
    ]);
  });
});

// ---------------------------------------------------------------------------

describe("joinRoom", () => {
  async function lobby(options: Parameters<typeof makeRoom>[2] = {}) {
    return makeRoom(db, head.id, { inviteCode: "ABCDE12345", ...options });
  }

  it("sends a logged-out caller to login and back to the invite", async () => {
    await lobby();
    expect(await outcome(joinRoom({}, form({ code: "abcde-12345" })))).toEqual({
      redirect: "/login?next=%2Fjoin%2FABCDE12345",
    });
    expect(await db.participant.count()).toBe(1);
  });

  it("joins the session user (ignoring ids in the form) as a judge and bumps the version", async () => {
    const room = await lobby();
    as(judge);
    const res = await outcome(joinRoom({}, form({ code: "abcde-12345", userId: outsider.id, roomId: "x" })));
    expect(res).toEqual({ redirect: `/rooms/${room.id}` });
    const after = await db.room.findUniqueOrThrow({ where: { id: room.id }, include: { participants: true } });
    expect(after.participants.map((p) => [p.userId, p.role]).sort()).toEqual(
      [
        [head.id, "HEAD"],
        [judge.id, "JUDGE"],
      ].sort(),
    );
    expect(after.version).toBe(1);
  });

  it("normalises look-alike characters (O→0, I/L→1)", async () => {
    const room = await lobby({ inviteCode: "AB0DE11345" });
    as(judge);
    expect(await outcome(joinRoom({}, form({ code: "abode-il345" })))).toEqual({ redirect: `/rooms/${room.id}` });
  });

  it("sends an existing participant to the room without a second row or a version bump", async () => {
    const room = await lobby({ judges: [judge.id] });
    as(judge);
    expect(await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).toEqual({ redirect: `/rooms/${room.id}` });
    expect(await db.participant.count({ where: { roomId: room.id } })).toBe(2);
    expect((await db.room.findUniqueOrThrow({ where: { id: room.id } })).version).toBe(0);
  });

  it("404s a code that can't be a code", async () => {
    as(judge);
    expect(await outcome(joinRoom({}, form({ code: "not a code!" })))).toEqual({ notFound: true });
  });

  it("rejects an unknown code", async () => {
    await lobby();
    as(judge);
    expect((await outcome(joinRoom({}, form({ code: "ZZZZZ99999" })))).state).toEqual({ error: INVALID_INVITE });
    expect(await db.participant.count()).toBe(1);
  });

  it.each(["JUDGING", "CLOSED", "TERMINATED"] as const)("rejects a %s room even with its code", async (status) => {
    const room = await lobby({ status });
    const before = await roomSnapshot(db, room.id);
    as(judge);
    expect((await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).state).toEqual({ error: INVALID_INVITE });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });

  it("rejects a disabled invite", async () => {
    const room = await lobby();
    as(head);
    await outcome(disableInvite({}, form({ roomId: room.id })));
    as(judge);
    expect((await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).state).toEqual({ error: INVALID_INVITE });
  });

  async function otherJudges(n: number) {
    const ids = [];
    for (let i = 0; i < n; i++) ids.push((await makeUser(db, `j${i}`)).id);
    return ids;
  }

  it("accepts the 12th participant", async () => {
    const room = await lobby({ judges: await otherJudges(10) });
    as(judge);
    expect(await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).toEqual({ redirect: `/rooms/${room.id}` });
    expect(await db.participant.count({ where: { roomId: room.id } })).toBe(12);
  });

  it("rejects the 13th participant", async () => {
    const room = await lobby({ judges: await otherJudges(11) });
    as(judge);
    expect((await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).state).toEqual({
      error: "참가 인원(최대 12명)이 가득 찼습니다.",
    });
    expect(await db.participant.count({ where: { roomId: room.id } })).toBe(12);
  });

  // The three "already in" paths each have a test only they pass.
  describe("already a participant", () => {
    it("pre-transaction check: sends a participant to the room even after it started", async () => {
      // The LOBBY lock would refuse this room, so only the early check can redirect.
      const room = await lobby({ status: "JUDGING", judges: [judge.id] });
      as(judge);
      expect(await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).toEqual({ redirect: `/rooms/${room.id}` });
    });

    it("pre-transaction check: a participant of a full room lands in the room, not on 'full'", async () => {
      const room = await lobby({ judges: [judge.id, ...(await otherJudges(10))] });
      as(judge);
      expect(await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).toEqual({ redirect: `/rooms/${room.id}` });
    });

    it("in-transaction check: a stale 'not yet a participant' read at the last seat still lands in the room", async () => {
      const room = await lobby({ judges: [judge.id, ...(await otherJudges(10))] });
      const before = await roomSnapshot(db, room.id);
      // The early lookup misses the row (as in a double submit racing the first one).
      overrideOnce(overrides, "participant.findUnique", async () => null);
      as(judge);
      expect(await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).toEqual({ redirect: `/rooms/${room.id}` });
      // Rolled back: no new row and no version bump.
      expect(await roomSnapshot(db, room.id)).toEqual(before);
    });

    it("P2002 fallback: an insert that collides with an existing row still lands in the room", async () => {
      const room = await lobby({ judges: [judge.id] });
      const before = await roomSnapshot(db, room.id);
      // Both membership reads miss, so only the unique constraint catches the duplicate.
      overrideOnce(overrides, "participant.findUnique", async () => null);
      overrideOnce(overrides, "$transaction", (fn: (tx: unknown) => Promise<unknown>) =>
        db.$transaction((tx) =>
          fn(
            new Proxy(tx, {
              get(target, prop) {
                const value = target[prop as keyof typeof target];
                if (prop !== "participant") return value;
                const real = target.participant;
                return {
                  findUnique: async () => null,
                  count: (args: Parameters<typeof real.count>[0]) => real.count(args),
                  create: (args: Parameters<typeof real.create>[0]) => real.create(args),
                };
              },
            }),
          ),
        ),
      );
      as(judge);
      expect(await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).toEqual({ redirect: `/rooms/${room.id}` });
      expect(await roomSnapshot(db, room.id)).toEqual(before);
    });

    it("two parallel joins by the same user for the last seat both land in the room", async () => {
      const room = await lobby({ judges: await otherJudges(10) });
      as(judge);
      const results = await Promise.all([
        outcome(joinRoom({}, form({ code: "ABCDE12345" }))),
        outcome(joinRoom({}, form({ code: "ABCDE12345" }))),
      ]);
      expect(results).toEqual([{ redirect: `/rooms/${room.id}` }, { redirect: `/rooms/${room.id}` }]);
      expect(await db.participant.count({ where: { roomId: room.id } })).toBe(12);
    });
  });
});

// ---------------------------------------------------------------------------
// The room-status guard must be the write itself, never an earlier read
// (rooms.md "Authorization"). Each test feeds the action a stale read that says
// the action is allowed, while the DB says it isn't: only the conditional write
// can refuse. Overrides are cleared after every test.

describe("status guards are the write, not an earlier read", () => {
  /** Make requireHead/requireParticipant see the room in `status`, whatever the DB says. */
  function staleAccess(status: string) {
    overrides.set("participant.findUnique", async (args: Parameters<typeof db.participant.findUnique>[0]) => {
      const row = (await db.participant.findUnique(args)) as { room?: { status: string } } | null;
      if (row?.room) row.room.status = status;
      return row;
    });
  }

  const cases: [string, "JUDGING" | "CLOSED", string, Call][] = [
    ["addEntry", "JUDGING", "LOBBY", ({ roomId }) => addEntry({}, form({ roomId, ...validEntry }))],
    ["updateEntry", "JUDGING", "LOBBY", ({ entryId }) => updateEntry({}, form({ entryId, ...validEntry }))],
    ["removeEntry", "JUDGING", "LOBBY", ({ entryId }) => removeEntry({}, form({ entryId }))],
    ["startRoom", "JUDGING", "LOBBY", ({ roomId }) => startRoom({}, form({ roomId }))],
    ["regenerateInvite", "JUDGING", "LOBBY", ({ roomId }) => regenerateInvite({}, form({ roomId }))],
    ["disableInvite", "JUDGING", "LOBBY", ({ roomId }) => disableInvite({}, form({ roomId }))],
    ["deleteRoom", "JUDGING", "LOBBY", ({ roomId }) => deleteRoom({}, form({ roomId }))],
    ["terminateRoom", "CLOSED", "JUDGING", ({ roomId }) => terminateRoom({}, form({ roomId }))],
  ];

  it.each(cases)("%s refuses a %s room even when the read says %s", async (_name, actual, stale, call) => {
    const room = await makeRoom(db, head.id, { status: actual, judges: [judge.id], entries: 2, inviteCode: null });
    const entry = await db.entry.findFirstOrThrow({ where: { roomId: room.id } });
    const before = await roomSnapshot(db, room.id);
    staleAccess(stale);
    as(head);
    expect((await outcome(call({ roomId: room.id, entryId: entry.id }))).state).toMatchObject({ error: ALREADY_DONE });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });

  it("joinRoom refuses a code that was disabled after the lookup read it", async () => {
    const room = await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
    await db.room.update({ where: { id: room.id }, data: { inviteCode: null } });
    const before = await roomSnapshot(db, room.id);
    overrideOnce(overrides, "room.findUnique", async () => ({ id: room.id }));
    as(judge);
    expect((await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).state).toEqual({ error: INVALID_INVITE });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });

  it("joinRoom refuses a room that started after the lookup read it", async () => {
    const room = await makeRoom(db, head.id, { status: "JUDGING", inviteCode: "ABCDE12345" });
    const before = await roomSnapshot(db, room.id);
    as(judge);
    expect((await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).state).toEqual({ error: INVALID_INVITE });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// A busy database (pool or transaction timeout) in an action's write is a
// retryable form error, never a 500. Forms that echo their values say the input
// was kept; button-only actions (and join, which echoes nothing) don't.

describe("busy database", () => {
  const BUSY = "요청이 몰려 처리하지 못했습니다. 입력한 내용은 그대로 있으니 잠시 후 다시 시도해 주세요.";
  const BUSY_ACTION = "요청이 몰려 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.";
  const busy = (code: string) => async () => {
    throw Object.assign(new Error("busy"), { code });
  };

  it("createRoom returns the busy error and echoes the title", async () => {
    overrideOnce(overrides, "$transaction", busy("P2028"));
    as(head);
    expect((await outcome(createRoom({}, form({ title: "금요 플라이트" })))).state).toEqual({
      error: BUSY,
      values: { title: "금요 플라이트" },
    });
    expect(await db.room.count()).toBe(0);
  });

  it("joinRoom returns the busy error and adds nobody", async () => {
    const room = await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
    const before = await roomSnapshot(db, room.id);
    overrideOnce(overrides, "$transaction", busy("P2028"));
    as(judge);
    expect((await outcome(joinRoom({}, form({ code: "ABCDE12345" })))).state).toEqual({ error: BUSY_ACTION });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });

  it("addEntry (a transaction) returns the busy error and echoes the entry", async () => {
    const room = await makeRoom(db, head.id);
    overrideOnce(overrides, "$transaction", busy("P2028"));
    as(head);
    expect((await outcome(addEntry({}, form({ roomId: room.id, ...validEntry })))).state).toEqual({
      error: BUSY,
      values: { label: "홈브루 IPA", notes: "", styleId: "21A" },
    });
  });

  it.each([
    ["terminateRoom", "$transaction", ({ roomId }: { roomId: string }) => terminateRoom({}, form({ roomId }))],
    ["disableInvite", "room.updateMany", ({ roomId }: { roomId: string }) => disableInvite({}, form({ roomId }))],
    ["regenerateInvite", "room.updateMany", ({ roomId }: { roomId: string }) => regenerateInvite({}, form({ roomId }))],
    ["deleteRoom", "room.deleteMany", ({ roomId }: { roomId: string }) => deleteRoom({}, form({ roomId }))],
    ["startRoom", "$transaction", ({ roomId }: { roomId: string }) => startRoom({}, form({ roomId }))],
  ])("%s returns the busy error and changes nothing", async (_name, key, call) => {
    const room = await makeRoom(db, head.id, { entries: 1 });
    const before = await roomSnapshot(db, room.id);
    overrideOnce(overrides, key, busy("P2024"));
    as(head);
    expect((await outcome(call({ roomId: room.id }))).state).toEqual({ error: BUSY_ACTION });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });

  // removeEntry has its own catch (it shares no error helper with addEntry/updateEntry).
  it("removeEntry returns the busy error and keeps every entry", async () => {
    const room = await makeRoom(db, head.id, { entries: 2 });
    const [first] = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
    const before = await roomSnapshot(db, room.id);
    overrideOnce(overrides, "$transaction", busy("P2028"));
    as(head);
    expect((await outcome(removeEntry({}, form({ entryId: first.id })))).state).toEqual({ error: BUSY_ACTION });
    expect(await roomSnapshot(db, room.id)).toEqual(before);
  });

  // One pooled connection is shared with page reads, so Prisma's default 2 s
  // maxWait (and 5 s timeout) is too short; every interactive transaction here
  // passes WRITE_TX_OPTIONS (closeRoom's own test is in consensus.test.ts).
  it.each([
    ["createRoom", () => createRoom({}, form({ title: "금요 플라이트" }))],
    ["startRoom", ({ roomId }: { roomId: string }) => startRoom({}, form({ roomId }))],
    ["joinRoom", () => joinRoom({}, form({ code: "ABCDE12345" }))],
    ["addEntry", ({ roomId }: { roomId: string }) => addEntry({}, form({ roomId, ...validEntry }))],
    ["updateEntry", ({ entryId }: { entryId: string }) => updateEntry({}, form({ entryId, ...validEntry }))],
    ["removeEntry", ({ entryId }: { entryId: string }) => removeEntry({}, form({ entryId }))],
    ["terminateRoom", ({ roomId }: { roomId: string }) => terminateRoom({}, form({ roomId }))],
  ] as const)("%s waits up to 10 s for the shared connection", async (name, call) => {
    const room = await makeRoom(db, head.id, { entries: 2, inviteCode: "ABCDE12345" });
    const entry = await db.entry.findFirstOrThrow({ where: { roomId: room.id } });
    const seen: unknown[] = [];
    overrideOnce(overrides, "$transaction", (cb: Parameters<typeof db.$transaction>[0], options: unknown) => {
      seen.push(options);
      return db.$transaction(cb as never, options as never);
    });
    as(name === "joinRoom" ? judge : head);
    await outcome(call({ roomId: room.id, entryId: entry.id }));
    expect(seen).toEqual([{ maxWait: 10_000, timeout: 10_000 }]);
  });
});
