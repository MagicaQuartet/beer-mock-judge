import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { overrideOnce } from "@/test/db-overrides";
import { makeRoom, makeSheet, makeUser, resetRooms, roomSnapshot, seedTestStyles } from "@/test/rooms";

// Action-level tests for the scoresheet server actions, against a REAL
// throwaway SQLite client behind the `@/lib/db` mock (as in rooms.test.ts), so
// the conditional writes, unique constraints, cascades and transactions the
// guards rely on run for real. `db` is the unwrapped client for setup and
// assertions; the actions see it through withOverrides. Overrides don't reach
// the transaction client (#24), so in-transaction stale reads wrap
// `$transaction` the way rooms.test.ts's P2002 test does.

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

vi.mock("@/lib/rooms/reveal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rooms/reveal")>();
  return { ...actual, maybeReveal: vi.fn(actual.maybeReveal) };
});

const { saveDraft, saveOrSubmitSheet, submitSheet, reviseSheet } = await import("./judging");
const { maybeReveal } = await import("@/lib/rooms/reveal");
const realMaybeReveal = (await vi.importActual<typeof import("@/lib/rooms/reveal")>("@/lib/rooms/reveal")).maybeReveal;
const { DESCRIPTOR_KEYS } = await import("@/lib/judging/guide");

const NOT_OPEN = "지금은 이 출품의 채점표를 작성할 수 없습니다. 화면을 새로고침해 주세요.";
const LOCKED = "제출한 채점표는 모든 심사위원이 제출해 공개되기 전까지 고칠 수 없습니다.";
const NOT_REVISABLE = "지금은 이 채점표를 수정할 수 없습니다. 화면을 새로고침해 주세요.";
const NO_CHANGE = "바뀐 내용이 없습니다.";

/** A valid sheet: 8 + 2 + 14 + 3 + 7 = 34. */
const VALID = {
  aromaScore: "8",
  appearanceScore: "2",
  flavorScore: "14",
  mouthfeelScore: "3",
  overallScore: "7",
  aromaComment: "몰트 향이 먼저",
  flavorComment: "",
};

function form(fields: Record<string, string>, descriptors: string[] = []): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  for (const d of descriptors) fd.append("descriptors", d);
  return fd;
}
const sheetForm = (entryId: string, fields: Record<string, string> = {}, descriptors: string[] = []) =>
  form({ entryId, ...VALID, ...fields }, descriptors);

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
let third: User;
let outsider: User;

beforeAll(async () => {
  await seedTestStyles(db);
});
afterAll(() => testDb.cleanup());
afterEach(() => overrides.clear());
beforeEach(async () => {
  await resetRooms(db);
  // mockReset drops any leftover once-implementation, then the real one goes back on.
  vi.mocked(maybeReveal).mockReset();
  vi.mocked(maybeReveal).mockImplementation(realMaybeReveal);
  head = await makeUser(db, "head");
  judge = await makeUser(db, "judge");
  third = await makeUser(db, "third");
  outsider = await makeUser(db, "outsider");
  currentUser.mockResolvedValue(null);
});

function as(user: User | null) {
  currentUser.mockResolvedValue(user);
}

async function judgingRoom(
  options: { status?: "LOBBY" | "JUDGING" | "CLOSED" | "TERMINATED"; judges?: string[]; solo?: boolean } = {},
) {
  const room = await makeRoom(db, head.id, {
    status: options.status ?? "JUDGING",
    judges: options.judges ?? [judge.id, third.id],
    entries: 2,
    inviteCode: null,
  });
  if (options.solo) await db.room.update({ where: { id: room.id }, data: { isSolo: true } });
  const [entry, other] = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
  return { roomId: room.id, entryId: entry.id, otherEntryId: other.id };
}
const setEntry = (id: string, status: string) => db.entry.update({ where: { id }, data: { status } });
const sheetOf = async (entryId: string, user: User) =>
  db.scoresheet.findFirst({
    where: { entryId, participant: { userId: user.id } },
    include: { revisions: { orderBy: { revision: "asc" } } },
  });
const versionOf = async (roomId: string) => (await db.room.findUniqueOrThrow({ where: { id: roomId } })).version;

type Action = (prev: object, fd: FormData) => Promise<unknown>;
const ACTIONS: [string, Action][] = [
  ["saveDraft", saveDraft],
  ["submitSheet", submitSheet],
  ["reviseSheet", reviseSheet],
  ["saveOrSubmitSheet", saveOrSubmitSheet],
];

// ---------------------------------------------------------------------------
// Authorization, the same for every sheet action.

describe.each(ACTIONS)("%s authorization", (_name, action) => {
  it("redirects a logged-out caller to login and changes nothing", async () => {
    const { roomId, entryId } = await judgingRoom();
    const before = await roomSnapshot(db, roomId);
    const res = await outcome(action({}, sheetForm(entryId)));
    expect(res.redirect).toMatch(/^\/login(\?next=|$)/);
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("404s a logged-in non-participant and changes nothing", async () => {
    const { roomId, entryId } = await judgingRoom();
    const before = await roomSnapshot(db, roomId);
    as(outsider);
    expect(await outcome(action({}, sheetForm(entryId)))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("404s unknown and malformed entry ids", async () => {
    as(head);
    for (const entryId of ["nope", "", "x".repeat(500)]) {
      expect(await outcome(action({}, sheetForm(entryId)))).toEqual({ notFound: true });
    }
  });

  it("acts only in the entry's own room: a roomId in the form is ignored, another room's entry 404s", async () => {
    const mine = await judgingRoom();
    const otherHead = await makeUser(db, "otherhead");
    const foreign = await makeRoom(db, otherHead.id, { status: "JUDGING", entries: 1, inviteCode: null });
    const foreignEntry = await db.entry.findFirstOrThrow({ where: { roomId: foreign.id } });
    const before = await roomSnapshot(db, foreign.id);
    as(judge);
    const fd = sheetForm(foreignEntry.id, { roomId: mine.roomId });
    expect(await outcome(action({}, fd))).toEqual({ notFound: true });
    expect(await roomSnapshot(db, foreign.id)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Only the author: the sheet is always the caller's own participation.

describe("only the author writes a sheet", () => {
  it("saveDraft by another participant writes their own sheet and leaves the author's untouched", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, judge.id, { comment: "JUDGE-DRAFT" });
    const judgeSheet = (await sheetOf(entryId, judge))!;
    const judgeParticipant = await db.participant.findFirstOrThrow({ where: { roomId, userId: judge.id } });
    as(third);
    // Ids smuggled into the form are ignored.
    const fd = sheetForm(entryId, {
      aromaComment: "THIRD",
      sheetId: judgeSheet.id,
      participantId: judgeParticipant.id,
      userId: judge.id,
    });
    expect((await outcome(saveDraft({}, fd))).state).toEqual({ notice: "임시 저장했습니다." });
    expect((await sheetOf(entryId, judge))!.aromaComment).toBe("JUDGE-DRAFT");
    expect((await sheetOf(entryId, third))!.aromaComment).toBe("THIRD");
  });

  it("submitSheet by another participant can't submit the author's draft", async () => {
    const { entryId } = await judgingRoom();
    await makeSheet(db, entryId, judge.id, { comment: "JUDGE-DRAFT" });
    as(third);
    await outcome(submitSheet({}, sheetForm(entryId)));
    const judgeSheet = (await sheetOf(entryId, judge))!;
    expect(judgeSheet.submittedAt).toBeNull();
    expect(judgeSheet.revisions).toEqual([]);
    expect((await sheetOf(entryId, third))!.submittedAt).toBeInstanceOf(Date);
  });

  it("submitSheet ignores a smuggled participantId: it submits the caller's own sheet", async () => {
    const { roomId, entryId } = await judgingRoom();
    const judgeParticipant = await db.participant.findFirstOrThrow({ where: { roomId, userId: judge.id } });
    as(third);
    await outcome(submitSheet({}, sheetForm(entryId, { participantId: judgeParticipant.id })));
    expect(await sheetOf(entryId, judge)).toBeNull();
    expect((await sheetOf(entryId, third))!.submittedAt).toBeInstanceOf(Date);
  });

  it("reviseSheet by another participant changes only their own sheet", async () => {
    const { roomId, entryId } = await judgingRoom();
    for (const u of [head, judge, third]) await makeSheet(db, entryId, u.id, { submitted: true, comment: u.username });
    await setEntry(entryId, "REVEALED");
    const judgeParticipant = await db.participant.findFirstOrThrow({ where: { roomId, userId: judge.id } });
    as(third);
    const fd = sheetForm(entryId, { aromaComment: "THIRD-REVISED", participantId: judgeParticipant.id });
    expect((await outcome(reviseSheet({}, fd))).state).toMatchObject({ notice: expect.any(String) });
    expect((await sheetOf(entryId, judge))!.aromaComment).toBe("judge");
    expect((await sheetOf(entryId, judge))!.revisions).toHaveLength(1);
    expect((await sheetOf(entryId, third))!.aromaComment).toBe("THIRD-REVISED");
  });
});

// ---------------------------------------------------------------------------
// Room- and entry-status guards (the guard table in rooms/authorization.md).

describe("status guards", () => {
  const draftOrSubmit: [string, Action][] = [
    ["saveDraft", saveDraft],
    ["submitSheet", submitSheet],
  ];
  const closedCases = [
    ["LOBBY", "PENDING"],
    ["CLOSED", "FINALIZED"],
    ["TERMINATED", "JUDGING"],
    ["TERMINATED", "REVEALED"],
    ["JUDGING", "REVEALED"],
    ["JUDGING", "FINALIZED"],
  ] as const;

  describe.each(draftOrSubmit)("%s", (_name, action) => {
    it.each(closedCases)("refuses a room %s / entry %s and changes nothing", async (roomStatus, entryStatus) => {
      const { roomId, entryId } = await judgingRoom({ status: roomStatus });
      await setEntry(entryId, entryStatus);
      await makeSheet(db, entryId, judge.id, { comment: "BEFORE" });
      const before = await roomSnapshot(db, roomId);
      as(judge);
      expect((await outcome(action({}, sheetForm(entryId)))).state).toMatchObject({ error: NOT_OPEN });
      expect(await roomSnapshot(db, roomId)).toEqual(before);
    });
  });

  it.each([
    ["JUDGING", "JUDGING"],
    ["JUDGING", "FINALIZED"],
    ["CLOSED", "FINALIZED"],
    ["TERMINATED", "REVEALED"],
  ] as const)("reviseSheet refuses a room %s / entry %s and changes nothing", async (roomStatus, entryStatus) => {
    const { roomId, entryId } = await judgingRoom({ status: roomStatus });
    for (const u of [head, judge, third]) await makeSheet(db, entryId, u.id, { submitted: true });
    await setEntry(entryId, entryStatus);
    const before = await roomSnapshot(db, roomId);
    as(judge);
    const res = await outcome(reviseSheet({}, sheetForm(entryId, { aromaComment: "CHANGED" })));
    expect(res.state).toMatchObject({ error: NOT_REVISABLE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  // The lock's entry filter must name THIS entry: a sibling entry in the
  // allowed state must not open the target
  // (findings/testing/actions-and-guards.md).
  it("reviseSheet refuses a JUDGING entry while a sibling entry is REVEALED, keeping the blind revision 1", async () => {
    const { roomId, entryId, otherEntryId } = await judgingRoom();
    for (const u of [head, judge, third]) await makeSheet(db, otherEntryId, u.id, { submitted: true });
    await setEntry(otherEntryId, "REVEALED");
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "BLIND" });
    const before = await roomSnapshot(db, roomId);
    as(judge);
    const res = await outcome(reviseSheet({}, sheetForm(entryId, { aromaComment: "PEEKED", flavorScore: "20" })));
    expect(res.state).toMatchObject({ error: NOT_REVISABLE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
    const sheet = (await sheetOf(entryId, judge))!;
    expect(sheet.revisions.map((r) => [r.revision, r.total, r.aromaComment])).toEqual([[1, 34, "BLIND"]]);
  });

  it.each([
    ["saveDraft", saveDraft],
    ["submitSheet", submitSheet],
  ] as const)("%s refuses a FINALIZED solo entry while a sibling entry is still JUDGING", async (_n, action) => {
    const { roomId, entryId } = await judgingRoom({ judges: [], solo: true });
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "FINAL" });
    await setEntry(entryId, "FINALIZED");
    const before = await roomSnapshot(db, roomId);
    as(head);
    expect((await outcome(action({}, sheetForm(entryId, { aromaComment: "AGAIN" })))).state).toMatchObject({
      error: NOT_OPEN,
    });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("saveDraft refuses a submitted sheet (blind lock) and changes nothing", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "BLIND" });
    const before = await roomSnapshot(db, roomId);
    as(judge);
    expect((await outcome(saveDraft({}, sheetForm(entryId, { aromaComment: "PEEK" })))).state).toMatchObject({
      error: LOCKED,
    });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("submitSheet refuses a second submission and changes nothing", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "BLIND" });
    const before = await roomSnapshot(db, roomId);
    as(judge);
    expect((await outcome(submitSheet({}, sheetForm(entryId, { aromaComment: "AGAIN" })))).state).toMatchObject({
      error: LOCKED,
    });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// The guard is the write, never an earlier read: feed each action a stale read
// that says "allowed" while the DB says "not allowed".

describe("status guards are the write, not an earlier read", () => {
  /** requireParticipant sees the room as JUDGING and the entry read as `entryStatus`, whatever the DB says. */
  function staleReads(entryStatus: string) {
    overrides.set("participant.findUnique", async (args: Parameters<typeof db.participant.findUnique>[0]) => {
      const row = (await db.participant.findUnique(args)) as { room?: { status: string } } | null;
      if (row?.room) row.room.status = "JUDGING";
      return row;
    });
    overrides.set("entry.findUnique", async (args: Parameters<typeof db.entry.findUnique>[0]) => {
      const row = await db.entry.findUnique({ where: args.where });
      return row && { ...row, status: entryStatus };
    });
  }

  type Delegate = Record<string, (args: unknown) => Promise<unknown>>;
  type Make = (real: Delegate) => (args: never) => unknown;

  /**
   * Run the action's transactions with `"model.method"` inside them replaced;
   * `make` gets the real tx delegate. The `@/lib/db` overrides don't reach the
   * transaction client (#24), so this wraps `$transaction` itself.
   */
  function overrideInTx(replacements: Record<string, Make>) {
    overrides.set("$transaction", (cb: (tx: unknown) => Promise<unknown>) =>
      db.$transaction((tx) =>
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
      ),
    );
  }

  /**
   * Reads inside the transaction see the room as JUDGING and the entry in
   * `entryStatus`: a guard moved into an in-transaction read (followed by an
   * unconditional write) would be fooled; the conditional write is not.
   */
  function staleTxReads(entryStatus: string) {
    const fakeRow = (real: Delegate, method: string, status: string) => async (args: never) => {
      const row = (await real[method](args)) as Record<string, unknown> | null;
      return row && { ...row, status };
    };
    overrideInTx({
      "room.findUnique": (real) => fakeRow(real, "findUnique", "JUDGING"),
      "room.findFirst": (real) => fakeRow(real, "findFirst", "JUDGING"),
      "entry.findUnique": (real) => fakeRow(real, "findUnique", entryStatus),
      "entry.findFirst": (real) => fakeRow(real, "findFirst", entryStatus),
    });
  }

  it.each([
    ["saveDraft", "TERMINATED", "JUDGING", saveDraft],
    ["saveDraft", "JUDGING", "REVEALED", saveDraft],
    ["submitSheet", "TERMINATED", "JUDGING", submitSheet],
    ["submitSheet", "JUDGING", "REVEALED", submitSheet],
  ] as const)("%s refuses a room %s / entry %s that the reads call open", async (_n, roomStatus, entryStatus, action) => {
    const { roomId, entryId } = await judgingRoom({ status: roomStatus });
    await setEntry(entryId, entryStatus);
    const before = await roomSnapshot(db, roomId);
    staleReads("JUDGING");
    staleTxReads("JUDGING");
    as(judge);
    expect((await outcome(action({}, sheetForm(entryId)))).state).toMatchObject({ error: NOT_OPEN });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it.each([
    ["TERMINATED", "REVEALED"],
    ["JUDGING", "FINALIZED"],
  ] as const)("reviseSheet refuses a room %s / entry %s that the reads call open", async (roomStatus, entryStatus) => {
    const { roomId, entryId } = await judgingRoom({ status: roomStatus });
    for (const u of [head, judge, third]) await makeSheet(db, entryId, u.id, { submitted: true });
    await setEntry(entryId, entryStatus);
    const before = await roomSnapshot(db, roomId);
    staleReads("REVEALED");
    staleTxReads("REVEALED");
    as(judge);
    expect((await outcome(reviseSheet({}, sheetForm(entryId, { aromaComment: "X" })))).state).toMatchObject({
      error: NOT_REVISABLE,
    });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("submitSheet: the 'not yet submitted' guard is the sheet write itself, not the revision's unique key", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "BLIND" });
    const before = await roomSnapshot(db, roomId);
    // Take the revision constraint out of play: only the sheet write's own where clause can refuse.
    overrideInTx({ "scoresheetRevision.create": () => async () => ({}) });
    as(judge);
    expect((await outcome(submitSheet({}, sheetForm(entryId, { aromaComment: "AGAIN" })))).state).toMatchObject({
      error: LOCKED,
    });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("reviseSheet: a stale 'submitted' read of a draft can't revise it", async () => {
    const { roomId, entryId } = await judgingRoom();
    for (const u of [head, third]) await makeSheet(db, entryId, u.id, { submitted: true });
    await makeSheet(db, entryId, judge.id, { comment: "DRAFT" });
    await setEntry(entryId, "REVEALED"); // impossible normally; isolates the sheet guard
    const before = await roomSnapshot(db, roomId);
    overrideInTx({
      "scoresheet.findUnique": (real) => async (args: never) => ({
        ...((await real.findUnique(args)) as object),
        submittedAt: new Date(),
      }),
    });
    as(judge);
    // The lock write bumps the version; the transaction rolls it back with the rest.
    expect((await outcome(reviseSheet({}, sheetForm(entryId)))).state).toMatchObject({ error: NOT_REVISABLE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Behaviour.

describe("saveDraft", () => {
  it("stores a blank score as null (never 0) and keeps an entered 0", async () => {
    const { entryId } = await judgingRoom();
    as(judge);
    await outcome(saveDraft({}, form({ entryId, aromaScore: "0", flavorScore: "", overallScore: "9" })));
    const sheet = (await sheetOf(entryId, judge))!;
    expect([sheet.aromaScore, sheet.appearanceScore, sheet.flavorScore, sheet.overallScore, sheet.total]).toEqual([
      0, null, null, 9, 9,
    ]);
  });

  it("creates then updates the caller's draft, with no revision and NO version bump", async () => {
    const { roomId, entryId } = await judgingRoom();
    const version = await versionOf(roomId);
    as(judge);
    const [d1, d2] = [DESCRIPTOR_KEYS[0], DESCRIPTOR_KEYS[1]];
    expect((await outcome(saveDraft({}, sheetForm(entryId, {}, [d2, d1])))).state).toEqual({ notice: "임시 저장했습니다." });
    let sheet = (await sheetOf(entryId, judge))!;
    expect(sheet).toMatchObject({ total: 34, submittedAt: null, aromaComment: "몰트 향이 먼저", descriptors: `${d1},${d2}` });
    expect(sheet.revisions).toEqual([]);

    await outcome(saveDraft({}, sheetForm(entryId, { flavorScore: "", aromaComment: "바꿈" })));
    sheet = (await sheetOf(entryId, judge))!;
    expect(sheet).toMatchObject({ total: 20, flavorScore: null, aromaComment: "바꿈", descriptors: "" });
    expect(await db.scoresheet.count()).toBe(1);
    expect(await versionOf(roomId)).toBe(version);
    expect(maybeReveal).not.toHaveBeenCalled();
  });

  it("returns per-field errors and echoes values clamped, with only allowlisted descriptors", async () => {
    const { roomId, entryId } = await judgingRoom();
    const before = await roomSnapshot(db, roomId);
    as(judge);
    const res = await outcome(
      saveDraft({}, sheetForm(entryId, { aromaScore: "13", overallComment: "가".repeat(2500) }, [DESCRIPTOR_KEYS[0], "<script>"])),
    );
    const state = res.state as { fieldErrors: Record<string, string>; values: Record<string, unknown> };
    expect(state.fieldErrors).toEqual({
      aromaScore: "0~12 사이의 정수로 입력해 주세요.",
      overallComment: "코멘트는 1000자 이하여야 합니다.",
      descriptors: "목록에 있는 특징만 고를 수 있습니다.",
    });
    expect(state.values.aromaScore).toBe("13");
    expect((state.values.overallComment as string).length).toBe(2000);
    expect(state.values.descriptors).toEqual([DESCRIPTOR_KEYS[0]]);
    expect(JSON.stringify(state)).not.toContain("<script>");
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });
});

describe("submitSheet", () => {
  it("submits a draft: content from the form, total computed on the server, revision 1, version bumped", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, judge.id, { comment: "DRAFT" });
    const version = await versionOf(roomId);
    as(judge);
    const rle = String.fromCodePoint(0x202e);
    const fd = sheetForm(entryId, { total: "50", flavorComment: ` 쓴맛${rle}이\r\n강함 ` });
    expect((await outcome(submitSheet({}, fd))).state).toEqual({ notice: "제출했습니다." });
    const sheet = (await sheetOf(entryId, judge))!;
    expect(sheet.submittedAt).toBeInstanceOf(Date);
    expect(sheet.total).toBe(34);
    expect(sheet.flavorComment).toBe("쓴맛이\n강함");
    expect(sheet.revisions.map((r) => [r.revision, r.total, r.flavorComment])).toEqual([[1, 34, "쓴맛이\n강함"]]);
    expect(await versionOf(roomId)).toBe(version + 1);
    expect(vi.mocked(maybeReveal).mock.calls.map((c) => c[1])).toEqual([[entryId]]);
    expect((await db.entry.findUniqueOrThrow({ where: { id: entryId } })).status).toBe("JUDGING");
  });

  it("submits without a draft", async () => {
    const { entryId } = await judgingRoom();
    as(judge);
    await outcome(submitSheet({}, sheetForm(entryId)));
    expect((await sheetOf(entryId, judge))!.revisions).toHaveLength(1);
  });

  it("requires every score", async () => {
    const { roomId, entryId } = await judgingRoom();
    const before = await roomSnapshot(db, roomId);
    as(judge);
    const res = await outcome(submitSheet({}, sheetForm(entryId, { mouthfeelScore: "" })));
    expect(res.state).toMatchObject({ fieldErrors: { mouthfeelScore: "점수를 입력해 주세요." } });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("the last submit reveals the entry in the same transaction", async () => {
    const { roomId, entryId, otherEntryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true });
    await makeSheet(db, entryId, third.id, { submitted: true });
    const version = await versionOf(roomId);
    as(judge);
    await outcome(submitSheet({}, sheetForm(entryId)));
    expect((await db.entry.findUniqueOrThrow({ where: { id: entryId } })).status).toBe("REVEALED");
    expect((await db.entry.findUniqueOrThrow({ where: { id: otherEntryId } })).status).toBe("JUDGING");
    expect(await versionOf(roomId)).toBe(version + 2); // submit + reveal
  });

  it("a failure after the reveal rolls back the submission too (one transaction)", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true });
    await makeSheet(db, entryId, third.id, { submitted: true });
    const before = await roomSnapshot(db, roomId);
    vi.mocked(maybeReveal).mockImplementationOnce(async () => {
      throw new Error("boom");
    });
    as(judge);
    await expect(submitSheet({}, sheetForm(entryId))).rejects.toThrow("boom");
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  // Fired together, but the pinned test connection (connection_limit=1)
  // serializes them: this proves "reveal once" for back-to-back last submits.
  // Real contention on a multi-connection pool is judging-contention.test.ts.
  it("two last submits fired together (serialized by the test connection) reveal exactly once", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true });
    const version = await versionOf(roomId);
    const results = await Promise.all(
      [judge, third].map(async (user) => {
        currentUser.mockResolvedValueOnce(user);
        return outcome(submitSheet({}, sheetForm(entryId)));
      }),
    );
    expect(results.map((r) => r.state)).toEqual([{ notice: "제출했습니다." }, { notice: "제출했습니다." }]);
    const revealed = await Promise.all(vi.mocked(maybeReveal).mock.results.map((r) => r.value));
    expect(revealed.flat()).toEqual([entryId]);
    expect((await db.entry.findUniqueOrThrow({ where: { id: entryId } })).status).toBe("REVEALED");
    expect(await versionOf(roomId)).toBe(version + 3); // two submits + one reveal
  });

  it("finalizes the entry in a solo room (D3)", async () => {
    const { roomId, entryId } = await judgingRoom({ judges: [], solo: true });
    as(head);
    await outcome(submitSheet({}, sheetForm(entryId)));
    const entry = await db.entry.findUniqueOrThrow({ where: { id: entryId } });
    expect(entry.status).toBe("FINALIZED");
    expect(entry.finalizedAt).toBeInstanceOf(Date);
    expect(entry.revealedAt).toEqual(entry.finalizedAt);
    // Finalized: read-only from here.
    const before = await roomSnapshot(db, roomId);
    expect((await outcome(reviseSheet({}, sheetForm(entryId, { aromaComment: "X" })))).state).toMatchObject({
      error: NOT_REVISABLE,
    });
    expect((await outcome(saveDraft({}, sheetForm(entryId)))).state).toMatchObject({ error: NOT_OPEN });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });
});

describe("saveOrSubmitSheet", () => {
  it("saves a draft unless intent is exactly 'submit'", async () => {
    const { entryId } = await judgingRoom();
    as(judge);
    for (const intent of ["draft", "SUBMIT", ""]) {
      const fd = sheetForm(entryId);
      fd.set("intent", intent);
      expect((await outcome(saveOrSubmitSheet({}, fd))).state).toEqual({ notice: "임시 저장했습니다." });
    }
    expect((await sheetOf(entryId, judge))!.submittedAt).toBeNull();
    const fd = sheetForm(entryId);
    fd.set("intent", "submit");
    expect((await outcome(saveOrSubmitSheet({}, fd))).state).toEqual({ notice: "제출했습니다." });
    expect((await sheetOf(entryId, judge))!.submittedAt).toBeInstanceOf(Date);
  });
});

describe("reviseSheet", () => {
  async function revealed() {
    const ids = await judgingRoom();
    for (const u of [head, judge, third]) await makeSheet(db, ids.entryId, u.id, { submitted: true });
    await setEntry(ids.entryId, "REVEALED");
    return ids;
  }

  it("updates the live sheet and appends revisions 2, 3…; revision 1 stays the blind score", async () => {
    const { roomId, entryId } = await revealed();
    const version = await versionOf(roomId);
    as(judge);
    expect((await outcome(reviseSheet({}, sheetForm(entryId, { flavorScore: "18" })))).state).toEqual({
      notice: "수정했습니다. 수정 이력에 추가되었습니다.",
    });
    await outcome(reviseSheet({}, sheetForm(entryId, { flavorScore: "16" })));
    const sheet = (await sheetOf(entryId, judge))!;
    expect(sheet.total).toBe(36);
    expect(sheet.revisions.map((r) => [r.revision, r.total])).toEqual([
      [1, 34],
      [2, 38],
      [3, 36],
    ]);
    expect(await versionOf(roomId)).toBe(version + 2);
    expect((await db.entry.findUniqueOrThrow({ where: { id: entryId } })).status).toBe("REVEALED");
  });

  it("refuses a revision with no change, without a version bump", async () => {
    const { roomId, entryId } = await revealed();
    await db.scoresheet.updateMany({ where: { entryId }, data: { aromaComment: VALID.aromaComment } });
    const before = await roomSnapshot(db, roomId);
    as(judge);
    expect((await outcome(reviseSheet({}, sheetForm(entryId)))).state).toMatchObject({ error: NO_CHANGE });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  it("requires every score", async () => {
    const { roomId, entryId } = await revealed();
    const before = await roomSnapshot(db, roomId);
    as(judge);
    expect((await outcome(reviseSheet({}, sheetForm(entryId, { aromaScore: "" })))).state).toMatchObject({
      fieldErrors: { aromaScore: "점수를 입력해 주세요." },
    });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });
});

describe("revision cap (20, the blind submission included)", () => {
  it("allows the 20th revision and refuses the 21st with nothing written", async () => {
    const { roomId, entryId } = await judgingRoom();
    for (const u of [head, third]) await makeSheet(db, entryId, u.id, { submitted: true });
    // Revisions 1..19 already: the blind 34, then 18 revisions with totals
    // 21..33 (in range; makeSheet range-checks every total and throws otherwise).
    await makeSheet(db, entryId, judge.id, {
      submitted: true,
      revisions: Array.from({ length: 18 }, (_, i) => 21 + (i % 13)),
    });
    await setEntry(entryId, "REVEALED");
    as(judge);
    expect((await outcome(reviseSheet({}, sheetForm(entryId, { aromaComment: "20th" })))).state).toEqual({
      notice: "수정했습니다. 수정 이력에 추가되었습니다.",
    });
    expect((await sheetOf(entryId, judge))!.revisions).toHaveLength(20);
    const before = await roomSnapshot(db, roomId);
    expect((await outcome(reviseSheet({}, sheetForm(entryId, { aromaComment: "21st" })))).state).toMatchObject({
      error: "채점표는 블라인드 제출을 포함해 최대 20번까지 저장할 수 있습니다.",
    });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
    expect((await sheetOf(entryId, judge))!.aromaComment).toBe("20th");
  });
});

describe("a busy database is a retryable form error, not a 500", () => {
  it.each([
    ["P2028", { code: "P2028" }],
    ["P2024", { code: "P2024" }],
    ["P1008", { errorCode: "P1008" }],
  ])("%s from the transaction keeps the typed input", async (_code, shape) => {
    const { roomId, entryId } = await judgingRoom();
    const before = await roomSnapshot(db, roomId);
    overrideOnce(overrides, "$transaction", async () => {
      throw Object.assign(new Error("busy"), shape);
    });
    as(judge);
    const res = await outcome(submitSheet({}, sheetForm(entryId, { aromaComment: "지우면 안 되는 코멘트" })));
    expect(res.state).toMatchObject({
      error: "요청이 몰려 처리하지 못했습니다. 입력한 내용은 그대로 있으니 잠시 후 다시 시도해 주세요.",
      values: { aromaComment: "지우면 안 되는 코멘트" },
    });
    expect(await roomSnapshot(db, roomId)).toEqual(before);
  });

  // One pooled connection is shared with page reads, so the default 2 s
  // maxWait is too short when every open page refreshes after a submit.
  it.each([
    ["saveDraft", saveDraft],
    ["submitSheet", submitSheet],
    ["reviseSheet", reviseSheet],
  ])("%s waits up to 10 s for the shared connection", async (_name, action) => {
    const { entryId } = await judgingRoom();
    const seen: unknown[] = [];
    overrideOnce(overrides, "$transaction", (cb: Parameters<typeof db.$transaction>[0], options: unknown) => {
      seen.push(options);
      return db.$transaction(cb as never, options as never);
    });
    as(judge);
    await outcome(action({}, sheetForm(entryId)));
    expect(seen).toEqual([{ maxWait: 10_000, timeout: 10_000 }]);
  });

  it("other errors still throw", async () => {
    const { entryId } = await judgingRoom();
    overrideOnce(overrides, "$transaction", async () => {
      throw Object.assign(new Error("boom"), { code: "P2003" });
    });
    as(judge);
    await expect(saveDraft({}, sheetForm(entryId))).rejects.toThrow("boom");
  });
});
