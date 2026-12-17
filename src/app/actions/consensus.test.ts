import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { overrideOnce } from "@/test/db-overrides";
import { makeRoom, makeSheet, makeUser, resetRooms, roomSnapshot, seedTestStyles } from "@/test/rooms";

// Action-level tests for the head's consensus and ranking actions
// (finalizeEntry in judging.ts, closeRoom in rooms.ts), against a REAL
// throwaway SQLite client behind the `@/lib/db` mock, as in judging.test.ts.
// `db` is the unwrapped client for setup and assertions; the actions see it
// through withOverrides, so a test can feed one call a stale read.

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

const { finalizeEntry, reviseSheet } = await import("./judging");
const { closeRoom } = await import("./rooms");

const NOT_FINALIZABLE = "이미 처리되었거나 지금은 이 출품을 확정할 수 없습니다. 화면을 새로고침해 주세요.";
const NOT_CLOSABLE = "이미 처리되었거나 아직 확정되지 않은 출품이 있어 순위를 정할 수 없습니다. 화면을 새로고침해 주세요.";
const BAD_ORDER = "순위에 방의 출품이 모두 한 번씩 들어가야 합니다. 화면을 새로고침해 주세요.";
const SCORE_ERROR = "합의 점수는 13~50 사이의 정수로 입력해 주세요.";
const BUSY = "요청이 몰려 처리하지 못했습니다. 입력한 내용은 그대로 있으니 잠시 후 다시 시도해 주세요.";
const BUSY_ACTION = "요청이 몰려 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.";

function form(fields: Record<string, string>, order: string[] = []): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  for (const id of order) fd.append("order", id);
  return fd;
}

/** What a call ended in: a redirect URL, a 404, or the returned state. */
async function outcome(promise: Promise<unknown>) {
  try {
    return { state: (await promise) as Record<string, unknown> };
  } catch (err) {
    if (err instanceof RedirectSentinel) return { redirect: err.url };
    if (err instanceof NotFoundSentinel) return { notFound: true };
    throw err;
  }
}

type User = { id: string; username: string };
let head: User;
let judge: User;
let third: User;
let outsider: User;

beforeAll(async () => {
  await seedTestStyles(db);
});
afterAll(() => testDb.cleanup());
afterEach(() => overrides.clear());
beforeEach(async () => {
  await resetRooms(db);
  head = await makeUser(db, "head");
  judge = await makeUser(db, "judge");
  third = await makeUser(db, "third");
  outsider = await makeUser(db, "outsider");
  currentUser.mockResolvedValue(null);
});

function as(user: User | null) {
  currentUser.mockResolvedValue(user);
}

const setEntry = (id: string, data: Record<string, unknown>) => db.entry.update({ where: { id }, data });
const versionOf = async (roomId: string) => (await db.room.findUniqueOrThrow({ where: { id: roomId } })).version;

/**
 * A JUDGING room (head, judge, third) with two entries. The first is REVEALED
 * with every sheet submitted: head 30, judge 40, third 34 (range 30–40); the
 * second is still JUDGING.
 */
async function revealedRoom(options: { status?: "JUDGING" | "CLOSED" | "TERMINATED" | "LOBBY" } = {}) {
  const room = await makeRoom(db, head.id, {
    status: options.status ?? "JUDGING",
    judges: [judge.id, third.id],
    entries: 2,
    inviteCode: null,
  });
  const [entry, other] = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
  await makeSheet(db, entry.id, head.id, { submitted: true, flavor: 10 }); // 30
  await makeSheet(db, entry.id, judge.id, { submitted: true, flavor: 20 }); // 40
  await makeSheet(db, entry.id, third.id, { submitted: true }); // 34
  await setEntry(entry.id, { status: "REVEALED", revealedAt: new Date() });
  return { roomId: room.id, entryId: entry.id, otherEntryId: other.id };
}
const consensusForm = (entryId: string, fields: Record<string, string> = {}) =>
  form({ entryId, score: "35", summary: "몰트와 홉의 균형이 좋음", ...fields });

/** Make requireHead's participant read see `patch` on the room, whatever the DB says. */
function staleRoomRead(patch: Record<string, unknown>) {
  overrides.set("participant.findUnique", async (args: Parameters<typeof db.participant.findUnique>[0]) => {
    const row = (await db.participant.findUnique(args)) as { room?: Record<string, unknown> } | null;
    if (row?.room) Object.assign(row.room, patch);
    return row;
  });
}

type Delegate = Record<string, (args: unknown) => Promise<unknown>>;
type Make = (real: Delegate) => (args: never) => unknown;
/**
 * Run the action's transaction with `"model.method"` inside it replaced; `make`
 * gets the real tx delegate. The `@/lib/db` overrides don't reach the
 * transaction client (#24), so this wraps `$transaction` itself (as in
 * judging.test.ts).
 */
function overrideInTx(replacements: Record<string, Make>) {
  overrides.set("$transaction", (cb: (tx: unknown) => Promise<unknown>, options: unknown) =>
    db.$transaction(
      (tx) =>
        cb(
          new Proxy(tx, {
            get(target, prop) {
              const value = target[prop as keyof typeof target];
              if (typeof prop !== "string" || !Object.keys(replacements).some((k) => k.startsWith(`${prop}.`))) {
                return value;
              }
              return new Proxy(value as object, {
                get(delegate, m) {
                  const real = delegate as Delegate;
                  const make = replacements[`${prop}.${String(m)}`];
                  return make ? make(real) : real[m as string];
                },
              });
            },
          }),
        ),
      options as never,
    ),
  );
}

// ---------------------------------------------------------------------------
// finalizeEntry

describe("finalizeEntry authorization", () => {
  it("redirects a logged-out caller to login and changes nothing", async () => {
    const { roomId, entryId } = await revealedRoom();
    const before = await roomSnapshot(db, roomId);
    expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).redirect).toMatch(/^\/login(\?next=|$)/);
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it.each([
    ["a non-participant", () => outsider],
    ["a participating judge who is not the head", () => judge],
  ])("404s %s and changes nothing", async (_who, user) => {
    const { roomId, entryId } = await revealedRoom();
    const before = await roomSnapshot(db, roomId);
    as(user());
    expect(await outcome(finalizeEntry({}, consensusForm(entryId)))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("404s unknown and malformed entry ids", async () => {
    as(head);
    for (const entryId of ["nope", "", "x".repeat(500)]) {
      expect(await outcome(finalizeEntry({}, consensusForm(entryId)))).toEqual({ notFound: true });
    }
  });

  it("acts only on the entry's own room: the head of room A can't finalize room B's entry", async () => {
    await revealedRoom(); // headed by `head`
    const other = await makeUser(db, "otherhead");
    const roomB = await makeRoom(db, other.id, { status: "JUDGING", judges: [head.id], entries: 1, inviteCode: null });
    const entryB = await db.entry.findFirstOrThrow({ where: { roomId: roomB.id } });
    await makeSheet(db, entryB.id, other.id, { submitted: true });
    await makeSheet(db, entryB.id, head.id, { submitted: true });
    await setEntry(entryB.id, { status: "REVEALED" });
    const before = await roomSnapshot(db, roomB.id);
    as(head);
    expect(await outcome(finalizeEntry({}, consensusForm(entryB.id, { roomId: "ignored" })))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, roomB.id)).toEqual(before);
  });

  it("authorizes on Room.headUserId, never Participant.role", async () => {
    const { roomId, entryId } = await revealedRoom();
    // The judge's row claims HEAD; the room's head is still `head`.
    await db.participant.updateMany({ where: { roomId, userId: judge.id }, data: { role: "HEAD" } });
    const before = await roomSnapshot(db, roomId);
    as(judge);
    expect(await outcome(finalizeEntry({}, consensusForm(entryId)))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, roomId)).toEqual(before);

    // Hand the room to the judge (role still JUDGE for `head`): now the judge may finalize.
    await db.participant.updateMany({ where: { roomId, userId: judge.id }, data: { role: "JUDGE" } });
    await db.room.update({ where: { id: roomId }, data: { headUserId: judge.id } });
    as(head);
    expect(await outcome(finalizeEntry({}, consensusForm(entryId)))).toEqual({ notFound: true });
    as(judge);
    expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).state).toEqual({});
  });

  it("404s a judge in a room whose head deleted their account", async () => {
    const { roomId, entryId } = await revealedRoom();
    await db.user.delete({ where: { id: head.id } });
    const before = await roomSnapshot(db, roomId);
    as(judge);
    expect(await outcome(finalizeEntry({}, consensusForm(entryId)))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("the head check is in the write too: a stale read naming the judge as head can't finalize", async () => {
    const { roomId, entryId } = await revealedRoom();
    const before = await roomSnapshot(db, roomId);
    staleRoomRead({ headUserId: judge.id });
    as(judge);
    expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).state).toMatchObject({ error: NOT_FINALIZABLE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });
});

describe("finalizeEntry", () => {
  it("records the consensus, finalizes the entry and bumps the version once", async () => {
    const { roomId, entryId, otherEntryId } = await revealedRoom();
    const before = await versionOf(roomId);
    as(head);
    const res = await outcome(
      finalizeEntry({}, consensusForm(entryId, { score: " 35 ", summary: "  몰트\r\n‮홉  " })),
    );
    expect(res.state).toEqual({});
    const entry = await db.entry.findUniqueOrThrow({ where: { id: entryId } });
    expect(entry).toMatchObject({ status: "FINALIZED", consensusScore: 35, consensusSummary: "몰트\n홉", place: null });
    expect(entry.finalizedAt).toBeInstanceOf(Date);
    expect(await versionOf(roomId)).toBe(before + 1);
    // Only the named entry.
    expect(await db.entry.findUniqueOrThrow({ where: { id: otherEntryId } })).toMatchObject({
      status: "JUDGING",
      consensusScore: null,
    });
  });

  it("finalizes only the named entry while a sibling in the same room is REVEALED too", async () => {
    const { roomId, entryId, otherEntryId } = await revealedRoom();
    for (const user of [head, judge, third]) await makeSheet(db, otherEntryId, user.id, { submitted: true });
    await setEntry(otherEntryId, { status: "REVEALED" });
    as(head);
    expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).state).toEqual({});
    expect((await db.entry.findUniqueOrThrow({ where: { id: entryId } })).status).toBe("FINALIZED");
    expect(await db.entry.findUniqueOrThrow({ where: { id: otherEntryId } })).toMatchObject({
      status: "REVEALED",
      consensusScore: null,
      consensusSummary: null,
      finalizedAt: null,
    });
    void roomId;
  });

  it("stores an empty (or invisible-only) summary as null", async () => {
    const { entryId } = await revealedRoom();
    as(head);
    await outcome(finalizeEntry({}, consensusForm(entryId, { summary: " ​ " })));
    expect((await db.entry.findUniqueOrThrow({ where: { id: entryId } })).consensusSummary).toBeNull();
  });

  it("a FINALIZED entry's sheets can no longer be revised", async () => {
    const { roomId, entryId } = await revealedRoom();
    as(head);
    await outcome(finalizeEntry({}, consensusForm(entryId)));
    const before = await roomSnapshot(db, roomId);
    as(judge);
    const fd = form({
      entryId,
      aromaScore: "1",
      appearanceScore: "1",
      flavorScore: "1",
      mouthfeelScore: "1",
      overallScore: "1",
    });
    expect((await outcome(reviseSheet({}, fd))).state).toMatchObject({ error: expect.any(String) });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("a second finalize (stale form) gets the friendly error and keeps the first consensus", async () => {
    const { roomId, entryId } = await revealedRoom();
    as(head);
    await outcome(finalizeEntry({}, consensusForm(entryId, { score: "35" })));
    const before = await roomSnapshot(db, roomId);
    const res = await outcome(finalizeEntry({}, consensusForm(entryId, { score: "36", summary: "다시" })));
    expect(res.state).toEqual({ error: NOT_FINALIZABLE, values: { score: "36", summary: "다시" } });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  describe("validation (score 13–50, summary ≤ 500)", () => {
    it.each(["13", "50", "35"])("accepts %s", async (score) => {
      const { entryId } = await revealedRoom();
      await db.scoresheet.updateMany({ where: { entryId }, data: { total: Number(score) } });
      as(head);
      expect((await outcome(finalizeEntry({}, consensusForm(entryId, { score })))).state).toEqual({});
    });

    it.each(["12", "51", "0", "", "abc", "35.5", "-20", "100"])("rejects %j with nothing written", async (score) => {
      const { roomId, entryId } = await revealedRoom();
      const before = await roomSnapshot(db, roomId);
      as(head);
      const res = await outcome(finalizeEntry({}, consensusForm(entryId, { score })));
      expect(res.state).toMatchObject({ fieldErrors: { score: SCORE_ERROR }, values: { score: score.slice(0, 3) } });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it("rejects a missing score", async () => {
      const { entryId } = await revealedRoom();
      as(head);
      const res = await outcome(finalizeEntry({}, form({ entryId, summary: "" })));
      expect(res.state).toMatchObject({ fieldErrors: { score: SCORE_ERROR } });
    });

    it("accepts a 500-code-point summary and rejects 501, counting an emoji once", async () => {
      const { roomId, entryId } = await revealedRoom();
      as(head);
      const tooLong = "🍺".repeat(501);
      const res = await outcome(finalizeEntry({}, consensusForm(entryId, { summary: tooLong })));
      expect(res.state).toMatchObject({ fieldErrors: { summary: "합의 요약은 500자 이하여야 합니다." } });
      expect((await db.entry.findUniqueOrThrow({ where: { id: entryId } })).status).toBe("REVEALED");
      expect((await outcome(finalizeEntry({}, consensusForm(entryId, { summary: "🍺".repeat(500) })))).state).toEqual({});
      expect((await db.entry.findUniqueOrThrow({ where: { id: entryId } })).consensusSummary).toBe("🍺".repeat(500));
      void roomId;
    });

    it("clamps the echoed values", async () => {
      const { entryId } = await revealedRoom();
      as(head);
      const res = await outcome(finalizeEntry({}, consensusForm(entryId, { score: "123456", summary: "가".repeat(5000) })));
      const values = res.state!.values as { score: string; summary: string };
      expect(values.score).toBe("123");
      expect(values.summary.length).toBe(1000);
    });
  });

  describe("status guards", () => {
    it.each(["LOBBY", "CLOSED", "TERMINATED"] as const)("refuses a %s room and changes nothing", async (status) => {
      const { roomId, entryId } = await revealedRoom({ status });
      const before = await roomSnapshot(db, roomId);
      as(head);
      expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).state).toMatchObject({ error: NOT_FINALIZABLE });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it.each(["JUDGING", "FINALIZED", "PENDING"])("refuses a %s entry and changes nothing", async (entryStatus) => {
      const { roomId, entryId } = await revealedRoom();
      await setEntry(entryId, { status: entryStatus });
      const before = await roomSnapshot(db, roomId);
      as(head);
      expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).state).toMatchObject({ error: NOT_FINALIZABLE });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it("refuses a JUDGING entry before the range is computed: no judge's total leaks in the blind phase", async () => {
      // Head 30 and judge 40 submitted, third not yet: the entry is still blind.
      const room = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id, third.id], entries: 1, inviteCode: null });
      const entry = await db.entry.findFirstOrThrow({ where: { roomId: room.id } });
      await makeSheet(db, entry.id, head.id, { submitted: true, flavor: 10 }); // 30
      await makeSheet(db, entry.id, judge.id, { submitted: true, flavor: 20 }); // 40
      const before = await roomSnapshot(db, room.id);
      as(head);
      // 45 would be outside 30–40: a warning here would reveal the judge's score.
      const res = await outcome(finalizeEntry({}, consensusForm(entry.id, { score: "45", summary: "" })));
      expect(res.state).toEqual({ error: NOT_FINALIZABLE, values: { score: "45", summary: "" } });
      expect(JSON.stringify(res.state)).not.toMatch(/40|30~/);
      expect(await roomSnapshot(db, room.id)).toEqual(before);
    });

    it("refuses a JUDGING entry while a sibling entry is REVEALED (the lock names the entry)", async () => {
      const { roomId, entryId, otherEntryId } = await revealedRoom();
      // Swap: the target is JUDGING, its sibling is REVEALED with every sheet submitted.
      for (const user of [head, judge, third]) await makeSheet(db, otherEntryId, user.id, { submitted: true });
      await setEntry(otherEntryId, { status: "REVEALED" });
      await setEntry(entryId, { status: "JUDGING" });
      const before = await roomSnapshot(db, roomId);
      as(head);
      expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).state).toMatchObject({ error: NOT_FINALIZABLE });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it("refuses a solo room (Room.isSolo, not the participant count)", async () => {
      const { roomId, entryId } = await revealedRoom();
      await db.room.update({ where: { id: roomId }, data: { isSolo: true } });
      const before = await roomSnapshot(db, roomId);
      as(head);
      expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).state).toMatchObject({ error: NOT_FINALIZABLE });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it("a shared room stays non-solo after every other judge is gone: the lone head records a consensus", async () => {
      const { roomId, entryId } = await revealedRoom();
      await db.user.deleteMany({ where: { id: { in: [judge.id, third.id] } } });
      as(head);
      expect((await outcome(finalizeEntry({}, consensusForm(entryId, { score: "30" })))).state).toEqual({});
      expect((await db.entry.findUniqueOrThrow({ where: { id: entryId } })).consensusScore).toBe(30);
      void roomId;
    });

    it.each([
      ["has no sheet", async (entryId: string) => db.scoresheet.deleteMany({ where: { entryId, participant: { userId: head.id } } })],
      [
        "has only a draft",
        async (entryId: string) =>
          db.scoresheet.updateMany({ where: { entryId, participant: { userId: head.id } }, data: { submittedAt: null } }),
      ],
    ])("refuses while the head %s for the entry", async (_case, breakSheet) => {
      const { roomId, entryId, otherEntryId } = await revealedRoom();
      await breakSheet(entryId);
      // The sibling is REVEALED too and the head HAS submitted for it: the lock's
      // entry filter (id, status and sheet together) must name this entry.
      for (const user of [head, judge, third]) await makeSheet(db, otherEntryId, user.id, { submitted: true });
      await setEntry(otherEntryId, { status: "REVEALED" });
      const before = await roomSnapshot(db, roomId);
      as(head);
      expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).state).toMatchObject({ error: NOT_FINALIZABLE });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it.each([
      ["a CLOSED room", "CLOSED", "REVEALED"],
      ["a TERMINATED room", "TERMINATED", "REVEALED"],
      ["a JUDGING entry", "JUDGING", "JUDGING"],
    ] as const)("the guard is the write: refuses %s that the read calls JUDGING", async (_c, roomStatus, entryStatus) => {
      const { roomId, entryId } = await revealedRoom({ status: roomStatus === "JUDGING" ? "JUDGING" : roomStatus });
      await setEntry(entryId, { status: entryStatus });
      const before = await roomSnapshot(db, roomId);
      staleRoomRead({ status: "JUDGING" });
      overrides.set("entry.findUnique", async (args: Parameters<typeof db.entry.findUnique>[0]) => {
        const row = await db.entry.findUnique({ where: args.where });
        return row && { ...row, status: "REVEALED" };
      });
      as(head);
      expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).state).toMatchObject({ error: NOT_FINALIZABLE });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });
  });

  it("the entry write is conditional too: a lock that wrongly passes still finalizes nothing", async () => {
    const { roomId, entryId } = await revealedRoom();
    await setEntry(entryId, { status: "JUDGING" });
    const before = await roomSnapshot(db, roomId);
    // The guard write "succeeds" without touching the room (as a broken lock would).
    overrideInTx({ "room.updateMany": () => async () => ({ count: 1 }) });
    as(head);
    expect((await outcome(finalizeEntry({}, consensusForm(entryId)))).state).toMatchObject({ error: NOT_FINALIZABLE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  describe("outside the judges' range: a soft warning, then the head's confirmation", () => {
    const warning = (score: number) =>
      `합의 점수 ${score}점이 심사위원 점수 범위(30~40점) 밖입니다. 이 점수로 확정하려면 한 번 더 확정을 눌러 주세요.`;

    it.each(["30", "40"])("no warning at the range edge %s", async (score) => {
      const { entryId } = await revealedRoom();
      as(head);
      expect((await outcome(finalizeEntry({}, consensusForm(entryId, { score })))).state).toEqual({});
    });

    it.each([29, 41])("warns for %i with nothing written, then finalizes on confirmation", async (score) => {
      const { roomId, entryId } = await revealedRoom();
      const before = await roomSnapshot(db, roomId);
      as(head);
      const first = await outcome(finalizeEntry({}, consensusForm(entryId, { score: String(score), summary: "요약" })));
      expect(first.state).toEqual({
        warning: warning(score),
        acknowledge: `${score}@30-40`,
        values: { score: String(score), summary: "요약" },
      });
      expect(await roomSnapshot(db, roomId)).toEqual(before);

      const second = await outcome(
        finalizeEntry({}, consensusForm(entryId, { score: String(score), summary: "요약", acknowledged: `${score}@30-40` })),
      );
      expect(second.state).toEqual({});
      expect(await db.entry.findUniqueOrThrow({ where: { id: entryId } })).toMatchObject({
        status: "FINALIZED",
        consensusScore: score,
      });
    });

    it("warns again for a different score than the one confirmed", async () => {
      const { roomId, entryId } = await revealedRoom();
      const before = await roomSnapshot(db, roomId);
      as(head);
      const res = await outcome(finalizeEntry({}, consensusForm(entryId, { score: "45", acknowledged: "44@30-40" })));
      expect(res.state).toMatchObject({ warning: warning(45), acknowledge: "45@30-40" });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it("uses the totals in the database at write time: a revise after the warning moves the range", async () => {
      const { roomId, entryId } = await revealedRoom();
      as(head);
      await outcome(finalizeEntry({}, consensusForm(entryId, { score: "45" })));
      // The judge revises 40 → 45 after the warning was shown: the range is now 30–45, so 45 is inside.
      await db.scoresheet.updateMany({ where: { entryId, participant: { userId: judge.id } }, data: { total: 45 } });
      expect((await outcome(finalizeEntry({}, consensusForm(entryId, { score: "45" })))).state).toEqual({});
      void roomId;
    });

    it("the old confirmation doesn't carry over to a moved range", async () => {
      const { roomId, entryId } = await revealedRoom();
      await db.scoresheet.updateMany({ where: { entryId, participant: { userId: judge.id } }, data: { total: 38 } });
      const before = await roomSnapshot(db, roomId);
      as(head);
      // Confirmed against 30–40, but the range is now 30–38.
      const res = await outcome(finalizeEntry({}, consensusForm(entryId, { score: "45", acknowledged: "45@30-40" })));
      expect(res.state).toMatchObject({ acknowledge: "45@30-38" });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it("counts only this entry's sheets: another entry's 20 doesn't widen the range", async () => {
      const { entryId, otherEntryId } = await revealedRoom();
      await makeSheet(db, otherEntryId, head.id, { submitted: true, flavor: 0 }); // 20, another entry
      as(head);
      // Still 30–40, so 25 warns.
      const res = await outcome(finalizeEntry({}, consensusForm(entryId, { score: "25" })));
      expect(res.state).toMatchObject({ acknowledge: "25@30-40" });
    });
  });

  describe("busy database", () => {
    it.each([
      ["P2028", { code: "P2028" }],
      ["P2024", { code: "P2024" }],
      ["P1008", { errorCode: "P1008" }],
    ])("%s is a retryable form error that keeps the input", async (_code, shape) => {
      const { roomId, entryId } = await revealedRoom();
      const before = await roomSnapshot(db, roomId);
      overrideOnce(overrides, "$transaction", async () => {
        throw Object.assign(new Error("busy"), shape);
      });
      as(head);
      const res = await outcome(finalizeEntry({}, consensusForm(entryId, { summary: "지우면 안 되는 요약" })));
      expect(res.state).toEqual({ error: BUSY, values: { score: "35", summary: "지우면 안 되는 요약" } });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it("other errors still throw", async () => {
      const { entryId } = await revealedRoom();
      overrideOnce(overrides, "$transaction", async () => {
        throw Object.assign(new Error("boom"), { code: "P2003" });
      });
      as(head);
      await expect(finalizeEntry({}, consensusForm(entryId))).rejects.toThrow("boom");
    });

    it("waits up to 10 s for the shared connection", async () => {
      const { entryId } = await revealedRoom();
      const seen: unknown[] = [];
      overrideOnce(overrides, "$transaction", (cb: Parameters<typeof db.$transaction>[0], options: unknown) => {
        seen.push(options);
        return db.$transaction(cb as never, options as never);
      });
      as(head);
      await outcome(finalizeEntry({}, consensusForm(entryId)));
      expect(seen).toEqual([{ maxWait: 10_000, timeout: 10_000 }]);
    });
  });
});

// ---------------------------------------------------------------------------
// closeRoom

/** A JUDGING room (head, judge) with three FINALIZED entries; consensus 30, 40, 35. */
async function finalizedRoom(options: { status?: "JUDGING" | "CLOSED" | "TERMINATED" | "LOBBY" } = {}) {
  const room = await makeRoom(db, head.id, {
    status: options.status ?? "JUDGING",
    judges: [judge.id],
    entries: 3,
    inviteCode: null,
  });
  const entries = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
  for (const [i, score] of [30, 40, 35].entries()) {
    await setEntry(entries[i].id, { status: "FINALIZED", consensusScore: score, finalizedAt: new Date() });
  }
  return { roomId: room.id, ids: entries.map((e) => e.id) };
}
const closeForm = (roomId: string, order: string[]) => form({ roomId }, order);
const placesOf = async (roomId: string) =>
  (await db.entry.findMany({ where: { roomId }, orderBy: { position: "asc" }, select: { place: true } })).map((e) => e.place);

describe("closeRoom authorization", () => {
  it("redirects a logged-out caller to login and changes nothing", async () => {
    const { roomId, ids } = await finalizedRoom();
    const before = await roomSnapshot(db, roomId);
    expect((await outcome(closeRoom({}, closeForm(roomId, ids)))).redirect).toMatch(/^\/login(\?next=|$)/);
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it.each([
    ["a non-participant", () => outsider],
    ["a participating judge who is not the head", () => judge],
  ])("404s %s and changes nothing", async (_who, user) => {
    const { roomId, ids } = await finalizedRoom();
    const before = await roomSnapshot(db, roomId);
    as(user());
    expect(await outcome(closeRoom({}, closeForm(roomId, ids)))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("404s unknown and malformed room ids", async () => {
    as(head);
    for (const roomId of ["nope", "x".repeat(500)]) {
      expect(await outcome(closeRoom({}, closeForm(roomId, [])))).toEqual({ notFound: true });
    }
  });

  it("authorizes on Room.headUserId, never Participant.role", async () => {
    const { roomId, ids } = await finalizedRoom();
    await db.participant.updateMany({ where: { roomId, userId: judge.id }, data: { role: "HEAD" } });
    const before = await roomSnapshot(db, roomId);
    as(judge);
    expect(await outcome(closeRoom({}, closeForm(roomId, ids)))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("the head check is in the write too: a stale read naming the judge as head can't close", async () => {
    const { roomId, ids } = await finalizedRoom();
    const before = await roomSnapshot(db, roomId);
    staleRoomRead({ headUserId: judge.id });
    as(judge);
    expect((await outcome(closeRoom({}, closeForm(roomId, ids)))).state).toEqual({ error: NOT_CLOSABLE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });
});

describe("closeRoom", () => {
  it("writes place 1..n in the posted order, closes the room and bumps the version once", async () => {
    const { roomId, ids } = await finalizedRoom();
    // A second populated room: the entry list read must be scoped to this room.
    const other = await makeUser(db, "otherhead");
    const otherRoom = await makeRoom(db, other.id, { status: "JUDGING", judges: [judge.id], entries: 2, inviteCode: null });
    await db.entry.updateMany({ where: { roomId: otherRoom.id }, data: { status: "FINALIZED", consensusScore: 33 } });
    const otherBefore = await roomSnapshot(db, otherRoom.id);
    const before = await versionOf(roomId);
    as(head);
    // Not the default order: the head may rank as they like.
    expect((await outcome(closeRoom({}, closeForm(roomId, [ids[0], ids[2], ids[1]])))).state).toEqual({});
    expect(await placesOf(roomId)).toEqual([1, 3, 2]);
    const room = await db.room.findUniqueOrThrow({ where: { id: roomId } });
    expect(room.status).toBe("CLOSED");
    expect(room.closedAt).toBeInstanceOf(Date);
    expect(room.version).toBe(before + 1);
    expect(await roomSnapshot(db, otherRoom.id)).toEqual(otherBefore);
  });

  it("closes a solo room (its entries were finalized on submit)", async () => {
    const room = await makeRoom(db, head.id, { status: "JUDGING", entries: 2, inviteCode: null });
    await db.room.update({ where: { id: room.id }, data: { isSolo: true } });
    const ids = (await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } })).map((e) => e.id);
    for (const id of ids) await setEntry(id, { status: "FINALIZED" });
    as(head);
    expect((await outcome(closeRoom({}, closeForm(room.id, [ids[1], ids[0]])))).state).toEqual({});
    expect(await placesOf(room.id)).toEqual([2, 1]);
  });

  it("a second close (stale form) gets the friendly error and keeps the first ranking", async () => {
    const { roomId, ids } = await finalizedRoom();
    as(head);
    await outcome(closeRoom({}, closeForm(roomId, ids)));
    const before = await roomSnapshot(db, roomId);
    expect((await outcome(closeRoom({}, closeForm(roomId, [...ids].reverse())))).state).toEqual({ error: NOT_CLOSABLE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it.each(["REVEALED", "JUDGING"])("refuses while any entry is %s, and changes nothing", async (status) => {
    const { roomId, ids } = await finalizedRoom();
    await setEntry(ids[1], { status, consensusScore: null });
    const before = await roomSnapshot(db, roomId);
    as(head);
    expect((await outcome(closeRoom({}, closeForm(roomId, ids)))).state).toEqual({ error: NOT_CLOSABLE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it.each(["LOBBY", "CLOSED", "TERMINATED"] as const)("refuses a %s room and changes nothing", async (status) => {
    const { roomId, ids } = await finalizedRoom({ status });
    const before = await roomSnapshot(db, roomId);
    as(head);
    expect((await outcome(closeRoom({}, closeForm(roomId, ids)))).state).toEqual({ error: NOT_CLOSABLE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("refuses a room with no entries", async () => {
    const room = await makeRoom(db, head.id, { status: "JUDGING", inviteCode: null });
    as(head);
    const otherRoom = await finalizedRoom();
    // A well-formed id so the input bound passes; the room has nothing to rank.
    expect((await outcome(closeRoom({}, closeForm(room.id, [otherRoom.ids[0]])))).state).toEqual({ error: NOT_CLOSABLE });
    expect((await db.room.findUniqueOrThrow({ where: { id: room.id } })).status).toBe("JUDGING");
  });

  it("the guard is the write: refuses a TERMINATED room that the read calls JUDGING", async () => {
    const { roomId, ids } = await finalizedRoom({ status: "TERMINATED" });
    const before = await roomSnapshot(db, roomId);
    staleRoomRead({ status: "JUDGING" });
    as(head);
    expect((await outcome(closeRoom({}, closeForm(roomId, ids)))).state).toEqual({ error: NOT_CLOSABLE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  describe("the order must be an exact permutation of the room's entries", () => {
    const cases: [string, (ids: string[], foreign: string) => string[]][] = [
      ["empty", () => []],
      ["missing one", (ids) => ids.slice(0, 2)],
      ["a duplicate in place of one", (ids) => [ids[0], ids[1], ids[1]]],
      ["a duplicate added", (ids) => [...ids, ids[0]]],
      ["another room's entry in place of one", (ids, foreign) => [ids[0], ids[1], foreign]],
      ["another room's entry added", (ids, foreign) => [...ids, foreign]],
      ["an unknown id in place of one", (ids) => [ids[0], ids[1], "nope"]],
      ["a malformed id", (ids) => [ids[0], ids[1], "x".repeat(500)]],
      ["more than 20 ids", (ids) => [...ids, ...Array.from({ length: 18 }, (_, i) => `extra${i}`)]],
    ];

    it.each(cases)("refuses %s and changes nothing", async (_case, make) => {
      const { roomId, ids } = await finalizedRoom();
      const other = await makeUser(db, "otherhead");
      const foreignRoom = await makeRoom(db, other.id, { status: "JUDGING", entries: 1, inviteCode: null });
      const foreign = (await db.entry.findFirstOrThrow({ where: { roomId: foreignRoom.id } })).id;
      await setEntry(foreign, { status: "FINALIZED" });
      const before = await roomSnapshot(db, roomId);
      const foreignBefore = await roomSnapshot(db, foreignRoom.id);
      as(head);
      expect((await outcome(closeRoom({}, closeForm(roomId, make(ids, foreign))))).state).toEqual({ error: BAD_ORDER });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
      expect(await roomSnapshot(db, foreignRoom.id)).toEqual(foreignBefore);
    });

    // The bound runs before the transaction: shown by a room that is NOT
    // closable (an entry still REVEALED), where only the pre-check answers
    // BAD_ORDER, and by the transaction never being opened.
    it.each([
      ["empty", () => []],
      ["21 ids", (ids: string[]) => [...ids, ...Array.from({ length: 18 }, (_, i) => `extra${i}`)]],
      ["a malformed id", (ids: string[]) => [ids[0], ids[1], "x".repeat(65)]],
      ["an empty id", (ids: string[]) => [ids[0], ids[1], ""]],
    ])("rejects %s before opening the transaction", async (_case, make) => {
      const { roomId, ids } = await finalizedRoom();
      await setEntry(ids[1], { status: "REVEALED", consensusScore: null });
      const before = await roomSnapshot(db, roomId);
      let transactions = 0;
      overrides.set("$transaction", (...args: Parameters<typeof db.$transaction>) => {
        transactions += 1;
        return (db.$transaction as (...a: unknown[]) => unknown)(...args);
      });
      as(head);
      expect((await outcome(closeRoom({}, closeForm(roomId, make(ids))))).state).toEqual({ error: BAD_ORDER });
      expect(transactions).toBe(0);
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it("accepts 20 entries (the cap)", async () => {
      const room = await makeRoom(db, head.id, { status: "JUDGING", entries: 20, inviteCode: null });
      await db.entry.updateMany({ where: { roomId: room.id }, data: { status: "FINALIZED" } });
      const ids = (await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "desc" } })).map((e) => e.id);
      as(head);
      expect((await outcome(closeRoom({}, closeForm(room.id, ids)))).state).toEqual({});
      expect(await placesOf(room.id)).toEqual(Array.from({ length: 20 }, (_, i) => 20 - i));
    });
  });

  it("each place write is conditional on the room: a stale entry list naming another room's entry refuses", async () => {
    const { roomId, ids } = await finalizedRoom();
    const other = await makeUser(db, "otherhead");
    const foreignRoom = await makeRoom(db, other.id, { status: "JUDGING", entries: 1, inviteCode: null });
    const foreign = (await db.entry.findFirstOrThrow({ where: { roomId: foreignRoom.id } })).id;
    await setEntry(foreign, { status: "FINALIZED" });
    const before = await roomSnapshot(db, roomId);
    const foreignBefore = await roomSnapshot(db, foreignRoom.id);
    const order = [ids[0], ids[1], foreign];
    // The in-transaction read claims the foreign entry is this room's.
    overrideInTx({ "entry.findMany": () => async () => order.map((id) => ({ id })) });
    as(head);
    expect((await outcome(closeRoom({}, closeForm(roomId, order)))).state).toEqual({ error: BAD_ORDER });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
    expect(await roomSnapshot(db, foreignRoom.id)).toEqual(foreignBefore);
  });

  describe("busy database", () => {
    it.each([
      ["P2028", { code: "P2028" }],
      ["P2024", { code: "P2024" }],
      ["P1008", { errorCode: "P1008" }],
    ])("%s is a retryable error that changes nothing", async (_code, shape) => {
      const { roomId, ids } = await finalizedRoom();
      const before = await roomSnapshot(db, roomId);
      overrideOnce(overrides, "$transaction", async () => {
        throw Object.assign(new Error("busy"), shape);
      });
      as(head);
      expect((await outcome(closeRoom({}, closeForm(roomId, ids)))).state).toEqual({ error: BUSY_ACTION });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });

    it("other errors still throw", async () => {
      const { roomId, ids } = await finalizedRoom();
      overrideOnce(overrides, "$transaction", async () => {
        throw Object.assign(new Error("boom"), { code: "P2003" });
      });
      as(head);
      await expect(closeRoom({}, closeForm(roomId, ids))).rejects.toThrow("boom");
    });

    it("waits up to 10 s for the shared connection", async () => {
      const { roomId, ids } = await finalizedRoom();
      const seen: unknown[] = [];
      overrideOnce(overrides, "$transaction", (cb: Parameters<typeof db.$transaction>[0], options: unknown) => {
        seen.push(options);
        return db.$transaction(cb as never, options as never);
      });
      as(head);
      await outcome(closeRoom({}, closeForm(roomId, ids)));
      expect(seen).toEqual([{ maxWait: 10_000, timeout: 10_000 }]);
    });
  });
});
