import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "@/test/sqlite";
import { makeCritique, makeRoom, makeSheet, makeUser, resetRooms, roomSnapshot, seedTestStyles } from "@/test/rooms";

// The account-deletion room cleanup (rooms.md "Account deletion", steps 1-7)
// against real SQLite: cascades, SetNull and the transaction are DB behaviour.

vi.mock("@/lib/rooms/reveal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rooms/reveal")>();
  return { ...actual, maybeReveal: vi.fn(actual.maybeReveal) };
});

const { deleteUserAccount } = await import("./account-deletion");
const { maybeReveal } = await import("@/lib/rooms/reveal");
const realMaybeReveal = (await vi.importActual<typeof import("@/lib/rooms/reveal")>("@/lib/rooms/reveal")).maybeReveal;

let db: PrismaClient;
let cleanup: () => Promise<void>;

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  await seedTestStyles(db);
});
afterAll(() => cleanup());
beforeEach(async () => {
  await resetRooms(db);
  // mockReset drops a once-implementation a failed test left behind; the real one goes back on.
  vi.mocked(maybeReveal).mockReset();
  vi.mocked(maybeReveal).mockImplementation(realMaybeReveal);
});

async function room(id: string) {
  return db.room.findUnique({ where: { id }, include: { participants: true, entries: true } });
}

describe("deleteUserAccount", () => {
  it("deletes the user's imported archives with every row under them, and nobody else's (#36)", async () => {
    const { storeHistoryImport } = await import("./import");
    const { historyExportSchema } = await import("./export-format");
    const { fileSession, historyFile } = await import("@/test/history-file");
    const me = await makeUser(db, "me");
    const other = await makeUser(db, "other");
    const file = historyExportSchema.parse(historyFile([fileSession("r1"), fileSession("r2")]));
    await db.$transaction((tx) => storeHistoryImport(tx, me.id, file));
    await db.$transaction((tx) => storeHistoryImport(tx, other.id, file));
    const counts = async () => [
      await db.archivedSession.count(),
      await db.archivedEntry.count(),
      await db.archivedSheet.count(),
      await db.archivedRevision.count(),
    ];
    // Two users × 2 sessions × 1 entry × 2 sheets × 1 revision.
    expect(await counts()).toEqual([4, 4, 8, 8]);

    await deleteUserAccount(db, me.id);

    expect(await counts()).toEqual([2, 2, 4, 4]);
    expect(await db.archivedSession.count({ where: { userId: other.id } })).toBe(2);
  });

  it("runs in one transaction with WRITE_TX_OPTIONS (#27, PR #37)", async () => {
    const me = await makeUser(db, "me");
    const seen: unknown[] = [];
    const recording = {
      $transaction: (cb: never, options: unknown) => {
        seen.push(options);
        return db.$transaction(cb, options as never);
      },
    } as unknown as Pick<PrismaClient, "$transaction">;
    await deleteUserAccount(recording, me.id);
    expect(seen).toEqual([{ maxWait: 10_000, timeout: 10_000 }]);
  });

  it("deletes an imported archive at every per-user bound (200 sessions, 10,000 sheets, 50,000 revisions, 50,000 critiques) inside its transaction", async () => {
    const { MAX_ARCHIVED_CRITIQUES, MAX_ARCHIVED_REVISIONS, MAX_ARCHIVED_SESSIONS, MAX_ARCHIVED_SHEETS } = await import("./export-format");
    const me = await makeUser(db, "me");
    const comment = "가".repeat(200);
    const blank = { aromaComment: comment, appearanceComment: "", flavorComment: "", mouthfeelComment: "", overallComment: "", descriptors: "" };
    const blankNotes = { aromaNote: "", appearanceNote: "", flavorNote: "", mouthfeelNote: "", overallNote: "" };
    const sessions = MAX_ARCHIVED_SESSIONS;
    const perSession = MAX_ARCHIVED_SHEETS / sessions;
    const revsPerSheet = MAX_ARCHIVED_REVISIONS / MAX_ARCHIVED_SHEETS;
    const critiquesPerSheet = MAX_ARCHIVED_CRITIQUES / MAX_ARCHIVED_SHEETS;
    for (let s = 0; s < sessions; s++) {
      const session = await db.archivedSession.create({
        data: { userId: me.id, sourceInstanceId: "a".repeat(32), sourceRoomId: `r${s}`, title: "t", status: "CLOSED", isSolo: false, headName: "h", exporterUsername: "me", critiquesAsOf: new Date() },
        select: { id: true },
      });
      const entry = await db.archivedEntry.create({
        data: { sessionId: session.id, position: 1, label: "l", styleId: "21A", styleName: "x", status: "FINALIZED" },
        select: { id: true },
      });
      const sheetIds = Array.from({ length: perSession }, (_, i) => `${session.id}-${i}`);
      await db.archivedSheet.createMany({
        data: sheetIds.map((id, i) => ({ id, entryId: entry.id, ordinal: i, author: `a${i}`, isMine: i === 0, total: 34, updatedAt: new Date(), sortAt: new Date(), ...blank })),
      });
      const revisions = sheetIds.flatMap((sheetId) =>
        Array.from({ length: revsPerSheet }, (_, r) => ({ sheetId, revision: r + 1, aromaScore: 8, appearanceScore: 2, flavorScore: 14, mouthfeelScore: 3, overallScore: 7, total: 34, createdAt: new Date(), ...blank })),
      );
      for (let i = 0; i < revisions.length; i += 500) await db.archivedRevision.createMany({ data: revisions.slice(i, i + 500) });
      // A general note of 200 characters on each critique.
      const critiques = sheetIds.flatMap((sheetId) =>
        Array.from({ length: critiquesPerSheet }, (_, o) => ({ sheetId, ordinal: o, author: `c${o}`, isMine: false, ...blankNotes, generalNote: comment, updatedAt: new Date() })),
      );
      for (let i = 0; i < critiques.length; i += 500) await db.archivedCritique.createMany({ data: critiques.slice(i, i + 500) });
    }
    expect([
      await db.archivedSession.count(),
      await db.archivedSheet.count(),
      await db.archivedRevision.count(),
      await db.archivedCritique.count(),
    ]).toEqual([MAX_ARCHIVED_SESSIONS, MAX_ARCHIVED_SHEETS, MAX_ARCHIVED_REVISIONS, MAX_ARCHIVED_CRITIQUES]);

    // No wall-clock assertion (PR #49): SQLite test time swings several-fold
    // when suites run in parallel (gotchas/testing.md). The bound's real guard
    // is the transaction itself: it runs with WRITE_TX_OPTIONS' 10 s timeout
    // (pinned by the test above), so a deletion that outgrew it fails here as
    // a rolled-back transaction. The measured time is in decisions.md ("Per-user
    // archive row bound"); BJCP_MEASURE_DELETION=1 logs it, on an idle machine.
    const started = performance.now();
    await deleteUserAccount(db, me.id);
    if (process.env.BJCP_MEASURE_DELETION) console.log(`deleteUserAccount at every bound: ${Math.round(performance.now() - started)} ms`);

    expect(await db.user.findUnique({ where: { id: me.id } })).toBeNull();
    expect([
      await db.archivedSession.count(),
      await db.archivedSheet.count(),
      await db.archivedRevision.count(),
      await db.archivedCritique.count(),
    ]).toEqual([0, 0, 0, 0]);
  }, 180_000);

  it("deletes the user, their sessions and participations, and nobody else's", async () => {
    const me = await makeUser(db, "me");
    const other = await makeUser(db, "other");
    await db.session.create({ data: { id: "s-me", userId: me.id, expiresAt: new Date(Date.now() + 1e6) } });
    await db.session.create({ data: { id: "s-other", userId: other.id, expiresAt: new Date(Date.now() + 1e6) } });

    await deleteUserAccount(db, me.id);

    expect(await db.user.findUnique({ where: { id: me.id } })).toBeNull();
    expect(await db.session.findMany({ select: { id: true } })).toEqual([{ id: "s-other" }]);
    expect(await db.participant.count({ where: { userId: me.id } })).toBe(0);
    expect(await db.user.findUnique({ where: { id: other.id } })).not.toBeNull();
  });

  it.each(["LOBBY", "JUDGING", "CLOSED", "TERMINATED"] as const)(
    "step 2: deletes a %s room the user heads alone, with its entries",
    async (status) => {
      const me = await makeUser(db, "me");
      const solo = await makeRoom(db, me.id, { status, entries: 2 });

      await deleteUserAccount(db, me.id);

      expect(await room(solo.id)).toBeNull();
      expect(await db.entry.count({ where: { roomId: solo.id } })).toBe(0);
    },
  );

  it.each(["LOBBY", "JUDGING"] as const)(
    "step 3: terminates a shared %s room the user heads, keeps its text, nulls the head",
    async (status) => {
      const me = await makeUser(db, "me");
      const judge = await makeUser(db, "judge");
      const shared = await makeRoom(db, me.id, { status, judges: [judge.id], entries: 2, title: "토요 플라이트" });
      const before = await roomSnapshot(db, shared.id);

      await deleteUserAccount(db, me.id);

      const after = await room(shared.id);
      expect(after).toMatchObject({
        status: "TERMINATED",
        inviteCode: null,
        headUserId: null,
        title: "토요 플라이트",
        version: before!.version + 1,
      });
      expect(after!.terminatedAt).toBeInstanceOf(Date);
      expect(after!.participants.map((p) => p.userId)).toEqual([judge.id]);
      expect(after!.entries.map((e) => e.label)).toEqual(["출품 1", "출품 2"]);
      // (a): no denormalised link to the deleted account remains on the row.
      expect(JSON.stringify(after)).not.toContain(me.id);
      expect(JSON.stringify(after)).not.toContain('"me"');
    },
  );

  it.each(["CLOSED", "TERMINATED"] as const)(
    "step 3: keeps a shared %s room the user heads as it was, head nulled",
    async (status) => {
      const me = await makeUser(db, "me");
      const judge = await makeUser(db, "judge");
      const shared = await makeRoom(db, me.id, { status, judges: [judge.id], entries: 1, inviteCode: null });
      const before = await roomSnapshot(db, shared.id);

      await deleteUserAccount(db, me.id);

      const after = await roomSnapshot(db, shared.id);
      expect(after).toEqual({
        ...before,
        headUserId: null,
        participants: [{ userId: judge.id, role: "JUDGE" }],
      });
    },
  );

  it.each(["LOBBY", "JUDGING"] as const)(
    "steps 4 and 6: leaves a %s room the user joined as a judge, bumping its version",
    async (status) => {
      const head = await makeUser(db, "head");
      const me = await makeUser(db, "me");
      const other = await makeUser(db, "other");
      const joined = await makeRoom(db, head.id, { status, judges: [me.id, other.id], entries: 2 });
      const before = await roomSnapshot(db, joined.id);

      await deleteUserAccount(db, me.id);

      const after = await roomSnapshot(db, joined.id);
      expect(after).toEqual({
        ...before,
        version: before!.version + 1,
        participants: before!.participants.filter((p) => p.userId !== me.id),
      });
    },
  );

  it("step 3: clears the consensus in the headed rooms it terminates, and keeps CLOSED rooms' results", async () => {
    const me = await makeUser(db, "me");
    const other = await makeUser(db, "other");
    const results = { status: "FINALIZED", consensusScore: 41, consensusSummary: "요약" };
    const judging = await makeRoom(db, me.id, { status: "JUDGING", judges: [other.id], entries: 1 });
    // A score with no summary (an empty summary is stored as null) is cleared too.
    const scoreOnly = await makeRoom(db, me.id, { status: "JUDGING", judges: [other.id], entries: 1 });
    await db.entry.updateMany({ where: { roomId: scoreOnly.id }, data: { status: "FINALIZED", consensusScore: 35 } });
    const closed = await makeRoom(db, me.id, { status: "CLOSED", judges: [other.id], entries: 1 });
    // Someone else's JUDGING room with a consensus: not the user's to touch.
    const theirs = await makeRoom(db, other.id, { status: "JUDGING", judges: [me.id], entries: 1 });
    // A TERMINATED room headed by someone else, with a consensus left from before
    // terminate cleared it: the scope is the user's own headed rooms only.
    const theirsTerminated = await makeRoom(db, other.id, { status: "TERMINATED", judges: [me.id], entries: 1 });
    await db.entry.updateMany({ where: { roomId: { in: [judging.id, theirs.id, theirsTerminated.id] } }, data: results });
    await db.entry.updateMany({ where: { roomId: closed.id }, data: { ...results, place: 1 } });

    await deleteUserAccount(db, me.id);

    expect((await room(judging.id))!.status).toBe("TERMINATED");
    expect((await room(judging.id))!.entries).toMatchObject([
      { status: "FINALIZED", consensusScore: null, consensusSummary: null },
    ]);
    expect((await room(scoreOnly.id))!.entries).toMatchObject([{ consensusScore: null, consensusSummary: null }]);
    expect((await room(closed.id))!.entries).toMatchObject([
      { status: "FINALIZED", consensusScore: 41, consensusSummary: "요약", place: 1 },
    ]);
    expect((await room(theirs.id))!.entries).toMatchObject([{ consensusScore: 41, consensusSummary: "요약" }]);
    expect((await room(theirsTerminated.id))!.entries).toMatchObject([{ consensusScore: 41, consensusSummary: "요약" }]);
  });

  it("step 3: deletes the critiques in the headed rooms it terminates, and keeps CLOSED rooms' and other heads' (#43)", async () => {
    const me = await makeUser(db, "me");
    const other = await makeUser(db, "other");
    const third = await makeUser(db, "third");
    /** A room with one FINALIZED entry, sheets by its head and `judge`, and `third`'s critique of each. */
    const critiqued = async (status: "JUDGING" | "CLOSED" | "TERMINATED", headId: string, judgeId: string) => {
      const r = await makeRoom(db, headId, { status, judges: [judgeId, third.id], entries: 1, inviteCode: null });
      const [entry] = await db.entry.findMany({ where: { roomId: r.id } });
      for (const userId of [headId, judgeId]) {
        const sheet = await makeSheet(db, entry.id, userId, { submitted: true });
        await makeCritique(db, sheet.id, third.id);
      }
      await db.entry.update({ where: { id: entry.id }, data: { status: "FINALIZED" } });
      return r.id;
    };
    const judging = await critiqued("JUDGING", me.id, other.id);
    // A room the user headed and terminated earlier, with a row left behind: in scope too.
    const terminated = await critiqued("TERMINATED", me.id, other.id);
    const closed = await critiqued("CLOSED", me.id, other.id);
    const theirs = await critiqued("JUDGING", other.id, me.id);
    // Someone else's TERMINATED room with a row left behind: not the user's to touch.
    const theirsTerminated = await critiqued("TERMINATED", other.id, (await makeUser(db, "fourth")).id);
    const byThird = (roomId: string) =>
      db.sheetCritique.count({ where: { sheet: { entry: { roomId } }, author: { userId: third.id } } });

    await deleteUserAccount(db, me.id);

    expect((await room(judging))!.status).toBe("TERMINATED");
    expect(await byThird(judging)).toBe(0);
    expect(await byThird(terminated)).toBe(0);
    // CLOSED: only the critique of the user's own sheet went (it cascades with the sheet).
    expect(await byThird(closed)).toBe(1);
    // Their room: the critique of the user's sheet cascades; the head's sheet keeps its critique.
    expect(await byThird(theirs)).toBe(1);
    expect(await byThird(theirsTerminated)).toBe(2);
  });

  it("cascades the user's critiques and every critique of their sheets, in every room status, and nobody else's (#43)", async () => {
    const head = await makeUser(db, "head");
    const me = await makeUser(db, "me");
    const other = await makeUser(db, "other");
    const kept: string[] = [];
    for (const status of ["JUDGING", "CLOSED", "TERMINATED"] as const) {
      const r = await makeRoom(db, head.id, { status, judges: [me.id, other.id], entries: 1, inviteCode: null });
      const [entry] = await db.entry.findMany({ where: { roomId: r.id } });
      const mine = await makeSheet(db, entry.id, me.id, { submitted: true });
      const heads = await makeSheet(db, entry.id, head.id, { submitted: true });
      await db.entry.update({ where: { id: entry.id }, data: { status: "FINALIZED" } });
      await makeCritique(db, heads.id, me.id, { generalNote: "BY-ME" });
      await makeCritique(db, mine.id, other.id, { generalNote: "ON-MY-SHEET" });
      await makeCritique(db, mine.id, me.id, { generalNote: "BY-ME-ON-MINE" });
      kept.push((await makeCritique(db, heads.id, other.id, { generalNote: "KEPT" })).id);
    }
    expect(await db.sheetCritique.count()).toBe(12);

    await deleteUserAccount(db, me.id);

    const left = await db.sheetCritique.findMany({ select: { id: true, generalNote: true } });
    expect(left.map((c) => c.id).sort()).toEqual([...kept].sort());
    expect(left.every((c) => c.generalNote === "KEPT")).toBe(true);
  });

  it("step 6: re-runs maybeReveal for the JUDGING entries of JUDGING rooms the user judged", async () => {
    const head = await makeUser(db, "head");
    const me = await makeUser(db, "me");
    const judging = await makeRoom(db, head.id, { status: "JUDGING", judges: [me.id], entries: 2 });
    await makeRoom(db, head.id, { status: "LOBBY", judges: [me.id], entries: 1 });
    // An already-revealed entry is not a candidate.
    await db.entry.updateMany({ where: { roomId: judging.id, position: 2 }, data: { status: "REVEALED" } });
    const [candidate] = await db.entry.findMany({ where: { roomId: judging.id, position: 1 } });

    await deleteUserAccount(db, me.id);

    expect(maybeReveal).toHaveBeenCalledTimes(1);
    expect(vi.mocked(maybeReveal).mock.calls[0][1]).toEqual([candidate.id]);
  });

  it("step 6: the remaining judges all submitted → deleting the one who hadn't reveals the entry", async () => {
    const head = await makeUser(db, "head");
    const me = await makeUser(db, "me");
    const other = await makeUser(db, "other");
    const room = await makeRoom(db, head.id, { status: "JUDGING", judges: [me.id, other.id], entries: 2 });
    const [entry, blind] = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
    await makeSheet(db, entry.id, head.id, { submitted: true });
    await makeSheet(db, entry.id, other.id, { submitted: true });
    await makeSheet(db, entry.id, me.id); // my draft: I'm the one holding the reveal back
    await makeSheet(db, blind.id, head.id, { submitted: true }); // other still owes this one
    const before = await roomSnapshot(db, room.id);

    await deleteUserAccount(db, me.id);

    expect((await db.entry.findUniqueOrThrow({ where: { id: entry.id } })).status).toBe("REVEALED");
    expect((await db.entry.findUniqueOrThrow({ where: { id: blind.id } })).status).toBe("JUDGING");
    // One bump for the participant set (step 6) and one for the reveal.
    expect((await roomSnapshot(db, room.id))!.version).toBe(before!.version + 2);
  });

  it("steps 4 and 5 run before step 6: inside maybeReveal the user's participations and the headless room are gone", async () => {
    const head = await makeUser(db, "head");
    const me = await makeUser(db, "me");
    const other = await makeUser(db, "other");
    const judging = await makeRoom(db, head.id, { status: "JUDGING", judges: [me.id, other.id], entries: 1 });
    // A headless room whose last participant is me: step 5 deletes it.
    const goneHead = await makeUser(db, "gonehead");
    const headless = await makeRoom(db, goneHead.id, { status: "JUDGING", judges: [me.id], entries: 1 });
    await db.user.delete({ where: { id: goneHead.id } });

    const seen: { myParticipations: number; myRoomSheets: number; headlessRooms: number }[] = [];
    vi.mocked(maybeReveal).mockImplementationOnce(async (tx, ids) => {
      seen.push({
        myParticipations: await tx.participant.count({ where: { userId: me.id } }),
        myRoomSheets: await tx.scoresheet.count({ where: { participant: { userId: me.id } } }),
        headlessRooms: await tx.room.count({ where: { id: headless.id } }),
      });
      return [...ids];
    });
    const [entry] = await db.entry.findMany({ where: { roomId: judging.id } });
    await makeSheet(db, entry.id, me.id, { submitted: true });

    await deleteUserAccount(db, me.id);

    expect(seen).toEqual([{ myParticipations: 0, myRoomSheets: 0, headlessRooms: 0 }]);
    // Step 6 got only the surviving JUDGING room's entries (read after step 5).
    expect(vi.mocked(maybeReveal).mock.calls[0][1]).toEqual([entry.id]);
  });

  it("cascades the user's sheets and revisions, in every room status, and nobody else's", async () => {
    const head = await makeUser(db, "head");
    const me = await makeUser(db, "me");
    const other = await makeUser(db, "other");
    const ids: string[] = [];
    for (const status of ["JUDGING", "CLOSED", "TERMINATED"] as const) {
      const room = await makeRoom(db, head.id, { status, judges: [me.id, other.id], entries: 1, inviteCode: null });
      const [entry] = await db.entry.findMany({ where: { roomId: room.id } });
      ids.push((await makeSheet(db, entry.id, me.id, { submitted: true, revisions: [40] })).id);
      await makeSheet(db, entry.id, other.id, { submitted: true });
    }
    expect(await db.scoresheetRevision.count({ where: { scoresheetId: { in: ids } } })).toBe(6);

    await deleteUserAccount(db, me.id);

    expect(await db.scoresheet.count({ where: { id: { in: ids } } })).toBe(0);
    expect(await db.scoresheetRevision.count({ where: { scoresheetId: { in: ids } } })).toBe(0);
    expect(await db.scoresheet.count({ where: { participant: { userId: other.id } } })).toBe(3);
    expect(await db.scoresheetRevision.count()).toBe(3);
  });

  it("does not bump the version of a CLOSED room the user judged", async () => {
    const head = await makeUser(db, "head");
    const me = await makeUser(db, "me");
    const closed = await makeRoom(db, head.id, { status: "CLOSED", judges: [me.id], entries: 1, inviteCode: null });
    const before = await roomSnapshot(db, closed.id);

    await deleteUserAccount(db, me.id);

    const after = await roomSnapshot(db, closed.id);
    expect(after!.version).toBe(before!.version);
    expect(after!.participants).toEqual([{ userId: head.id, role: "HEAD" }]);
  });

  it("bumps only the rooms the user judged, leaving unrelated rooms untouched", async () => {
    const me = await makeUser(db, "me");
    const a = await makeUser(db, "a");
    const b = await makeUser(db, "b");
    const unrelated = await makeRoom(db, a.id, { judges: [b.id], entries: 1 });
    const judged = await makeRoom(db, a.id, { judges: [me.id, b.id], entries: 1 });
    const [unrelatedBefore, judgedBefore] = [await roomSnapshot(db, unrelated.id), await roomSnapshot(db, judged.id)];

    await deleteUserAccount(db, me.id);

    expect(await roomSnapshot(db, unrelated.id)).toEqual(unrelatedBefore);
    expect((await roomSnapshot(db, judged.id))!.version).toBe(judgedBefore!.version + 1);
  });

  it.each(["CLOSED", "TERMINATED"] as const)(
    "step 5: deletes a headless %s room once its last judge leaves, with its entries",
    async (status) => {
      const head = await makeUser(db, "head");
      const me = await makeUser(db, "me");
      const room = await makeRoom(db, head.id, { status, judges: [me.id], entries: 2, inviteCode: null });
      await db.user.delete({ where: { id: head.id } }); // the head left first: headUserId → null

      await deleteUserAccount(db, me.id);

      expect(await db.room.findUnique({ where: { id: room.id } })).toBeNull();
      expect(await db.entry.count({ where: { roomId: room.id } })).toBe(0);
    },
  );

  it("step 5: keeps a headless room while another judge is still in it", async () => {
    const head = await makeUser(db, "head");
    const me = await makeUser(db, "me");
    const other = await makeUser(db, "other");
    const room = await makeRoom(db, head.id, { status: "CLOSED", judges: [me.id, other.id], entries: 1, inviteCode: null });
    await db.user.delete({ where: { id: head.id } });

    await deleteUserAccount(db, me.id);

    expect((await roomSnapshot(db, room.id))!.participants).toEqual([{ userId: other.id, role: "JUDGE" }]);
  });

  it("steps 2-3: handles many headed rooms, guarding in the write itself", async () => {
    const me = await makeUser(db, "me");
    const judge = await makeUser(db, "judge");
    const solo = [];
    const shared = [];
    for (let i = 0; i < 30; i++) solo.push((await makeRoom(db, me.id, { status: i % 2 ? "CLOSED" : "LOBBY" })).id);
    for (let i = 0; i < 20; i++) shared.push((await makeRoom(db, me.id, { judges: [judge.id], status: "JUDGING" })).id);

    await deleteUserAccount(db, me.id);

    expect(await db.room.count({ where: { id: { in: solo } } })).toBe(0);
    const left = await db.room.findMany({ where: { id: { in: shared } }, select: { status: true, headUserId: true } });
    expect(left).toHaveLength(20);
    expect(left.every((r) => r.status === "TERMINATED" && r.headUserId === null)).toBe(true);
  });

  it("is atomic: a failure in the final delete rolls back every room change", async () => {
    const me = await makeUser(db, "me");
    const judge = await makeUser(db, "judge");
    const solo = await makeRoom(db, me.id, { entries: 1 });
    const shared = await makeRoom(db, me.id, { status: "JUDGING", judges: [judge.id], entries: 1 });
    const joined = await makeRoom(db, judge.id, { judges: [me.id] });
    const snapshots = await Promise.all([solo, shared, joined].map((r) => roomSnapshot(db, r.id)));

    const failingDb = {
      $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        db.$transaction((tx) =>
          fn({
            ...tx,
            room: tx.room,
            participant: tx.participant,
            entry: tx.entry,
            style: tx.style,
            user: { deleteMany: () => Promise.reject(new Error("boom")) },
          }),
        ),
    } as unknown as Pick<PrismaClient, "$transaction">;

    await expect(deleteUserAccount(failingDb, me.id)).rejects.toThrow("boom");

    expect(await Promise.all([solo, shared, joined].map((r) => roomSnapshot(db, r.id)))).toEqual(snapshots);
    expect(await db.user.findUnique({ where: { id: me.id } })).not.toBeNull();
    // #93: secure_delete is per connection and not transactional; the failed deletion turned it off again.
    expect(await db.$queryRaw`PRAGMA secure_delete`).toEqual([{ secure_delete: BigInt(0) }]);
  });

  it("is idempotent", async () => {
    const me = await makeUser(db, "me");
    await makeRoom(db, me.id);
    await deleteUserAccount(db, me.id);
    await expect(deleteUserAccount(db, me.id)).resolves.toBeUndefined();
  });
});

// #93: Prisma's SQLite has no SECURE_DELETE, so a plain delete leaves the rows' bytes in the
// file's free space. The deletion overwrites what it deletes (`PRAGMA secure_delete=ON`); the
// VACUUM after it (src/lib/vacuum.ts) is tested in vacuum.test.ts and the action's test.
describe("deleteUserAccount: the deleted member's rows leave the database file (#93)", () => {
  /** A distinctive ASCII value: found in the file's bytes only where it was written. */
  const marker = (label: string) => `${label}${randomBytes(8).toString("hex")}`;
  const bytesOf = (file: string) => (existsSync(file) ? readFileSync(file) : Buffer.alloc(0));

  it("the engine honours PRAGMA secure_delete (ON returns 1), and a deletion leaves it off again", async () => {
    // The pragma answers with its new value; an engine that ignored it would answer 0.
    expect(await db.$queryRaw`PRAGMA secure_delete=ON`).toEqual([{ secure_delete: BigInt(1) }]);
    expect(await db.$queryRaw`PRAGMA secure_delete=OFF`).toEqual([{ secure_delete: BigInt(0) }]);
    const me = await makeUser(db, "me");
    await deleteUserAccount(db, me.id);
    // The pinned client's one connection, which the deletion's transaction used.
    expect(await db.$queryRaw`PRAGMA secure_delete`).toEqual([{ secure_delete: BigInt(0) }]);
  });

  it("overwrites every row it deletes in the file, long comments' overflow pages included, and keeps another member's", async () => {
    // A database of its own: the shared one holds other tests' free space.
    const own = await createTestDb();
    try {
      const fresh = own.db;
      const file = own.fileUrl.slice("file:".length);
      await seedTestStyles(fresh);
      const username = marker("member");
      const commentEnd = marker("comment");
      const headedTitle = marker("solo");
      const myCritique = marker("mycritique");
      const critiqueOfMine = marker("critiqueofmine");
      const archiveTitle = marker("archive");
      const othersComment = marker("otherscomment");

      const me = await makeUser(fresh, username);
      const other = await makeUser(fresh, marker("othermember"));
      // Step 2: a room I head alone.
      await makeRoom(fresh, me.id, { title: headedTitle, entries: 1 });
      // Steps 4 and 7: a room someone else heads where I judged, with five comments of 1,000
      // characters ending in a marker: about 15 KB in one row, so mostly in overflow pages,
      // which `secure_delete=FAST` doesn't wipe.
      const room = await makeRoom(fresh, other.id, { status: "JUDGING", judges: [me.id], entries: 1 });
      const entry = await fresh.entry.findFirstOrThrow({ where: { roomId: room.id }, select: { id: true } });
      const sheet = await makeSheet(fresh, entry.id, me.id, { submitted: true });
      const long = "가".repeat(1000 - commentEnd.length) + commentEnd;
      await fresh.scoresheet.update({
        where: { id: sheet.id },
        data: { aromaComment: long, appearanceComment: long, flavorComment: long, mouthfeelComment: long, overallComment: long },
      });
      const othersSheet = await makeSheet(fresh, entry.id, other.id, { submitted: true, comment: othersComment });
      await makeCritique(fresh, othersSheet.id, me.id, { generalNote: myCritique });
      await makeCritique(fresh, sheet.id, other.id, { generalNote: critiqueOfMine });
      // Step 7's cascade: an imported archive.
      const { storeHistoryImport } = await import("./import");
      const { historyExportSchema } = await import("./export-format");
      const { fileSession, historyFile } = await import("@/test/history-file");
      const archive = historyExportSchema.parse(historyFile([fileSession("r1", { title: archiveTitle })]));
      await fresh.$transaction((tx) => storeHistoryImport(tx, me.id, archive));

      const deleted = [username, commentEnd, headedTitle, myCritique, critiqueOfMine, archiveTitle];
      const found = (bytes: Buffer) => deleted.filter((value) => bytes.includes(value));
      // Positive control: every value is in the file's bytes before the deletion.
      expect(found(bytesOf(file))).toEqual(deleted);

      await deleteUserAccount(fresh, me.id);

      expect(await fresh.user.findUnique({ where: { id: me.id } })).toBeNull();
      expect(found(bytesOf(file))).toEqual([]);
      // Nothing is left beside it either (the rollback journal is deleted at commit).
      for (const suffix of ["-journal", "-wal"]) expect(found(bytesOf(`${file}${suffix}`))).toEqual([]);
      // Another member's sheet stays, readable.
      expect(bytesOf(file).includes(othersComment)).toBe(true);
      expect(await fresh.scoresheet.count({ where: { aromaComment: othersComment } })).toBe(1);
    } finally {
      await own.cleanup();
    }
  });
});
