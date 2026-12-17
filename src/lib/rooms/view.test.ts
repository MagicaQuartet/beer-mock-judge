import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "@/test/sqlite";
import { makeCritique, makeRoom, makeSheet, makeUser, resetRooms, seedTestStyles } from "@/test/rooms";
import { getInvitePreview, getRoomView, listMyRooms, rankingScore, type RoomView } from "./view";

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
  await resetRooms(db);
  head = await makeUser(db, "head");
  judge = await makeUser(db, "judge");
  outsider = await makeUser(db, "outsider");
});

describe("getRoomView", () => {
  it("returns null for a non-participant and for a missing room (same 404)", async () => {
    const room = await makeRoom(db, head.id, { judges: [judge.id] });
    expect(await getRoomView(db, room.id, outsider.id)).toBeNull();
    expect(await getRoomView(db, "missing", head.id)).toBeNull();
  });

  it("shows the invite code to the head only, and only in LOBBY", async () => {
    const room = await makeRoom(db, head.id, { judges: [judge.id], inviteCode: "ABCDE12345" });
    expect((await getRoomView(db, room.id, head.id))!.inviteCode).toBe("ABCDE12345");
    expect((await getRoomView(db, room.id, judge.id))!.inviteCode).toBeNull();
    await db.room.update({ where: { id: room.id }, data: { status: "TERMINATED" } });
    expect((await getRoomView(db, room.id, head.id))!.inviteCode).toBeNull();
  });

  it("lists participants by name and flags, without user ids", async () => {
    const room = await makeRoom(db, head.id, { judges: [judge.id], entries: 2 });
    const view = (await getRoomView(db, room.id, judge.id))!;
    expect(view.viewerIsHead).toBe(false);
    expect(view.headName).toBe("head");
    expect(view.participants.map(({ username, isHead, isViewer }) => [username, isHead, isViewer])).toEqual([
      ["head", true, false],
      ["judge", false, true],
    ]);
    expect(view.entries.map((e) => [e.position, e.label, e.style.id])).toEqual([
      [1, "출품 1", "1A"],
      [2, "출품 2", "21A"],
    ]);
    const json = JSON.stringify(view);
    expect(json).not.toContain(head.id);
    expect(json).not.toContain(judge.id);
  });

  it("shows a deleted head as 탈퇴한 사용자, and nobody as head", async () => {
    const room = await makeRoom(db, head.id, { judges: [judge.id] });
    await db.user.delete({ where: { id: head.id } });
    const view = (await getRoomView(db, room.id, judge.id))!;
    expect(view.headName).toBe("탈퇴한 사용자");
    expect(view.viewerIsHead).toBe(false);
    expect(view.participants.some((p) => p.isHead)).toBe(false);
  });
});

// Sheet visibility through the loader (rooms.md "Visibility"): the whole
// output is checked, so a value derived from a hidden sheet (total, spread,
// revision) can't slip out by another field.
describe("getRoomView sheet visibility", () => {
  let third: User;
  beforeEach(async () => {
    third = await makeUser(db, "third");
  });

  async function judgingRoom(status: "JUDGING" | "CLOSED" | "TERMINATED" = "JUDGING") {
    const room = await makeRoom(db, head.id, { status, judges: [judge.id, third.id], entries: 2, inviteCode: null });
    const [entry, other] = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
    return { roomId: room.id, entryId: entry.id, otherEntryId: other.id };
  }
  const setEntry = (id: string, status: string) => db.entry.update({ where: { id }, data: { status } });
  async function entryView(roomId: string, entryId: string, viewer: User) {
    const view = (await getRoomView(db, roomId, viewer.id))!;
    return { view, entry: view.entries.find((e) => e.id === entryId)! };
  }
  /** Nothing of `secret` (a comment) and no total of `total` anywhere in what the viewer gets for the entry. */
  function expectHidden(view: unknown, entry: { sheets: { content: { total: number } }[] }, secret: string, total: number) {
    expect(JSON.stringify(view)).not.toContain(secret);
    expect(entry.sheets.some((s) => s.content.total === total)).toBe(false);
  }

  it("before the reveal: the head sees only their own sheet (no head exemption), no spread", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD-OWN" });
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "JUDGE-SECRET", flavor: 20 }); // 40
    await makeSheet(db, entryId, third.id, { comment: "THIRD-DRAFT", flavor: 1 }); // 21, draft

    const { view, entry } = await entryView(roomId, entryId, head);
    expect(view.viewerIsHead).toBe(true);
    expect(entry.sheets.map((s) => [s.author, s.isMine])).toEqual([["head", true]]);
    expect(entry.mySheet?.content.aromaComment).toBe("HEAD-OWN");
    expect(entry.mySheet?.revisions.map((r) => r.revision)).toEqual([1]);
    expect(entry.spread).toBeNull();
    expectHidden(view, entry, "JUDGE-SECRET", 40);
    expectHidden(view, entry, "THIRD-DRAFT", 21);
  });

  it("before the reveal: a viewer who hasn't submitted sees only their own draft", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD-SECRET", flavor: 19 }); // 39
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "JUDGE-SECRET", flavor: 20 }); // 40
    await makeSheet(db, entryId, third.id, { comment: "THIRD-OWN-DRAFT" });

    const { view, entry } = await entryView(roomId, entryId, third);
    expect(entry.sheets.map((s) => [s.author, s.submittedAt])).toEqual([["third", null]]);
    expect(entry.mySheet?.revisions).toEqual([]);
    expect(entry.spread).toBeNull();
    expectHidden(view, entry, "HEAD-SECRET", 39);
    expectHidden(view, entry, "JUDGE-SECRET", 40);
  });

  it("before the reveal: a viewer with no sheet at all sees none", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD-SECRET", flavor: 19 });
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "JUDGE-SECRET", flavor: 20 });

    const { view, entry } = await entryView(roomId, entryId, third);
    expect(entry.mySheet).toBeNull();
    expect(entry.sheets).toEqual([]);
    expect(entry.spread).toBeNull();
    expectHidden(view, entry, "HEAD-SECRET", 39);
    expectHidden(view, entry, "JUDGE-SECRET", 40);
  });

  it("after the reveal: everyone sees every sheet with its revisions, and both spreads", async () => {
    const { roomId, entryId, otherEntryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD", flavor: 10 }); // 30
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "JUDGE", flavor: 20, revisions: [36] }); // 40 → 36
    await makeSheet(db, entryId, third.id, { submitted: true, comment: "THIRD" }); // 34
    await setEntry(entryId, "REVEALED");
    // The other entry is still blind: the reveal is per entry.
    await makeSheet(db, otherEntryId, judge.id, { submitted: true, comment: "OTHER-ENTRY-SECRET" });

    for (const viewer of [head, judge, third]) {
      const { view, entry } = await entryView(roomId, entryId, viewer);
      expect(entry.sheets[0].isMine).toBe(true);
      expect(entry.sheets.map((s) => s.author).sort()).toEqual(["head", "judge", "third"]);
      const judgeSheet = entry.sheets.find((s) => s.author === "judge")!;
      expect(judgeSheet.revisions.map((r) => [r.revision, r.content.total])).toEqual([
        [1, 40],
        [2, 36],
      ]);
      expect(entry.spread).toEqual({ current: 6, blind: 10 });
      if (viewer !== judge) expect(JSON.stringify(view)).not.toContain("OTHER-ENTRY-SECRET");
      // No user ids, only display names.
      for (const u of [head, judge, third]) expect(JSON.stringify(view)).not.toContain(u.id);
    }
  });

  it("never shows another judge's draft, even on a revealed entry (a state the reveal rule rules out)", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true });
    await makeSheet(db, entryId, judge.id, { submitted: true });
    await makeSheet(db, entryId, third.id, { comment: "THIRD-DRAFT", flavor: 1 }); // 21
    await setEntry(entryId, "REVEALED");
    const { view, entry } = await entryView(roomId, entryId, head);
    expect(entry.sheets.map((s) => s.author).sort()).toEqual(["head", "judge"]);
    expectHidden(view, entry, "THIRD-DRAFT", 21);
  });

  it("blind and current spreads differ when a revision widens the range", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true, flavor: 10 }); // 30
    await makeSheet(db, entryId, judge.id, { submitted: true, revisions: [40] }); // 34 → 40
    await makeSheet(db, entryId, third.id, { submitted: true, flavor: 12 }); // 32
    await setEntry(entryId, "REVEALED");
    const { entry } = await entryView(roomId, entryId, third);
    expect(entry.spread).toEqual({ current: 10, blind: 4 });
  });

  it("returns a draft's blank scores as null, not 0", async () => {
    const { roomId, entryId } = await judgingRoom();
    const sheet = await makeSheet(db, entryId, judge.id);
    await db.scoresheet.update({ where: { id: sheet.id }, data: { flavorScore: null, aromaScore: 0, total: 20 } });
    const { entry } = await entryView(roomId, entryId, judge);
    expect(entry.mySheet?.content).toMatchObject({ flavorScore: null, aromaScore: 0, total: 20 });
  });

  it("maps entry fields explicitly: nothing beyond the listed ones reaches the page", async () => {
    const { roomId, entryId } = await judgingRoom();
    const { entry } = await entryView(roomId, entryId, judge);
    expect(Object.keys(entry).sort()).toEqual(
      ["consensus", "id", "label", "mySheet", "notes", "place", "position", "sheets", "spread", "status", "style"].sort(),
    );
  });

  it("FINALIZED entries of a CLOSED room stay visible to every participant", async () => {
    const { roomId, entryId } = await judgingRoom("CLOSED");
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD" });
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "JUDGE" });
    await makeSheet(db, entryId, third.id, { submitted: true, comment: "THIRD" });
    await setEntry(entryId, "FINALIZED");
    const { entry } = await entryView(roomId, entryId, third);
    expect(entry.sheets).toHaveLength(3);
    expect(entry.spread).toEqual({ current: 0, blind: 0 });
  });

  it.each(["REVEALED", "FINALIZED"])(
    "TERMINATED: every viewer, the head included, sees only their own sheets even for a %s entry",
    async (entryStatus) => {
      const { roomId, entryId, otherEntryId } = await judgingRoom("TERMINATED");
      await makeSheet(db, entryId, head.id, { submitted: true, comment: "SHEET-head", flavor: 10 }); // 30
      await makeSheet(db, entryId, judge.id, { submitted: true, comment: "SHEET-judge", flavor: 20, revisions: [39] });
      await makeSheet(db, entryId, third.id, { submitted: true, comment: "SHEET-third", flavor: 15 }); // 35
      await setEntry(entryId, entryStatus);
      // Drafts too: a JUDGING entry with drafts and a submitted sheet.
      await makeSheet(db, otherEntryId, head.id, { comment: "DRAFT-head" });
      await makeSheet(db, otherEntryId, judge.id, { comment: "DRAFT-judge" });
      await makeSheet(db, otherEntryId, third.id, { submitted: true, comment: "DRAFT-third" });

      for (const viewer of [head, judge, third]) {
        const view = (await getRoomView(db, roomId, viewer.id))!;
        const json = JSON.stringify(view);
        for (const entry of view.entries) {
          expect(entry.sheets.map((s) => s.author)).toEqual([viewer.username]);
          expect(entry.spread).toBeNull();
        }
        for (const other of [head, judge, third].filter((u) => u !== viewer)) {
          expect(json).not.toContain(`SHEET-${other.username}`);
          expect(json).not.toContain(`DRAFT-${other.username}`);
        }
        expect(json).toContain(`SHEET-${viewer.username}`);
        expect(json).toContain(`DRAFT-${viewer.username}`);
      }
      // The judge's own revisions stay theirs to see.
      const { entry } = await entryView(roomId, entryId, judge);
      expect(entry.mySheet?.revisions.map((r) => r.content.total)).toEqual([40, 39]);
    },
  );
});

describe("getInvitePreview", () => {
  it("previews a LOBBY room to a non-participant: title, head name and a full flag only", async () => {
    await makeRoom(db, head.id, { judges: [judge.id], inviteCode: "ABCDE12345", title: "금요 플라이트" });
    expect(await getInvitePreview(db, "ABCDE12345", outsider.id)).toEqual({
      kind: "preview",
      title: "금요 플라이트",
      headName: "head",
      full: false,
    });
  });

  it("is full at 12 participants and not at 11", async () => {
    const judges = [];
    for (let i = 0; i < 10; i++) judges.push((await makeUser(db, `j${i}`)).id);
    const room = await makeRoom(db, head.id, { judges, inviteCode: "ABCDE12345" });
    expect(await getInvitePreview(db, "ABCDE12345", outsider.id)).toMatchObject({ full: false });
    await db.participant.create({ data: { roomId: room.id, userId: judge.id } });
    expect(await getInvitePreview(db, "ABCDE12345", outsider.id)).toMatchObject({ full: true });
  });

  it("points an existing participant at the room", async () => {
    const room = await makeRoom(db, head.id, { judges: [judge.id], inviteCode: "ABCDE12345" });
    expect(await getInvitePreview(db, "ABCDE12345", judge.id)).toEqual({ kind: "participant", roomId: room.id });
  });

  it.each(["JUDGING", "CLOSED", "TERMINATED"])("returns null for a %s room", async (status) => {
    await makeRoom(db, head.id, { status: status as "JUDGING", inviteCode: "ABCDE12345" });
    expect(await getInvitePreview(db, "ABCDE12345", outsider.id)).toBeNull();
  });

  it("returns null for an unknown code", async () => {
    expect(await getInvitePreview(db, "ZZZZZ99999", outsider.id)).toBeNull();
  });
});

describe("listMyRooms", () => {
  it("lists only the user's unfinished (LOBBY or JUDGING) rooms, newest first", async () => {
    const lobby = await makeRoom(db, head.id, { judges: [judge.id], title: "같이" });
    const judging = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], title: "심사 중", inviteCode: null });
    await db.room.update({ where: { id: lobby.id }, data: { createdAt: new Date("2026-01-01") } });
    await db.room.update({ where: { id: judging.id }, data: { createdAt: new Date("2026-02-01") } });
    // Mine but finished: in /history, not here.
    await makeRoom(db, head.id, { status: "CLOSED", judges: [judge.id], title: "끝난 방", inviteCode: null });
    await makeRoom(db, head.id, { status: "TERMINATED", judges: [judge.id], title: "종료된 방", inviteCode: null });
    // Unfinished but not mine.
    await makeRoom(db, outsider.id, { title: "남의 방" });
    await makeRoom(db, outsider.id, { status: "JUDGING", title: "남의 심사", inviteCode: null });
    expect((await listMyRooms(db, judge.id)).map((r) => [r.id, r.title, r.status, r.headName])).toEqual([
      [judging.id, "심사 중", "JUDGING", "head"],
      [lobby.id, "같이", "LOBBY", "head"],
    ]);
  });
});

// Entry-level results (consensus, place) are gated by the room status through
// canViewEntryResults (no TERMINATED) plus each one's own entry-status gate.
describe("getRoomView entry-level results", () => {
  async function resultsRoom(status: "JUDGING" | "CLOSED" | "TERMINATED") {
    const room = await makeRoom(db, head.id, { status, judges: [judge.id], entries: 2, inviteCode: null });
    const [entry, other] = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
    for (const user of [head, judge]) await makeSheet(db, entry.id, user.id, { submitted: true });
    await db.entry.update({
      where: { id: entry.id },
      data: { status: "FINALIZED", consensusScore: 41, consensusSummary: "CONSENSUS-SUMMARY", place: 2 },
    });
    return { roomId: room.id, entryId: entry.id, otherEntryId: other.id };
  }
  const entryOf = async (roomId: string, entryId: string, viewer: User) =>
    (await getRoomView(db, roomId, viewer.id))!.entries.find((e) => e.id === entryId)!;

  it("shows a FINALIZED entry's consensus to every participant while JUDGING", async () => {
    const { roomId, entryId } = await resultsRoom("JUDGING");
    for (const viewer of [head, judge]) {
      const entry = await entryOf(roomId, entryId, viewer);
      expect(entry.consensus).toEqual({ score: 41, summary: "CONSENSUS-SUMMARY" });
    }
  });

  it("shows consensus and place in a CLOSED room", async () => {
    const { roomId, entryId } = await resultsRoom("CLOSED");
    const entry = await entryOf(roomId, entryId, judge);
    expect(entry.consensus).toEqual({ score: 41, summary: "CONSENSUS-SUMMARY" });
    expect(entry.place).toBe(2);
  });

  it("a TERMINATED room shows no consensus, summary or place to anyone, the head included", async () => {
    const { roomId } = await resultsRoom("TERMINATED");
    for (const viewer of [head, judge]) {
      const view = (await getRoomView(db, roomId, viewer.id))!;
      const json = JSON.stringify(view);
      expect(json).not.toContain("CONSENSUS-SUMMARY");
      expect(json).not.toContain("consensusScore");
      for (const entry of view.entries) {
        expect(entry.consensus).toBeNull();
        expect(entry.place).toBeNull();
      }
    }
  });

  it.each(["REVEALED", "JUDGING"])("a %s entry exposes no consensus or place even if the columns are set", async (status) => {
    const { roomId, entryId } = await resultsRoom("CLOSED");
    await db.entry.update({ where: { id: entryId }, data: { status } });
    const entry = await entryOf(roomId, entryId, head);
    expect(entry.consensus).toBeNull();
    expect(entry.place).toBeNull();
    expect(JSON.stringify(entry)).not.toContain("CONSENSUS-SUMMARY");
  });

  it("a solo room has no consensus; the ranking score is the viewer's own submitted total", async () => {
    const room = await makeRoom(db, head.id, { status: "JUDGING", entries: 2, inviteCode: null });
    await db.room.update({ where: { id: room.id }, data: { isSolo: true } });
    const [entry, other] = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
    await makeSheet(db, entry.id, head.id, { submitted: true, flavor: 18 }); // 38
    await makeSheet(db, other.id, head.id, { flavor: 18 }); // a draft does not rank
    await db.entry.update({ where: { id: entry.id }, data: { status: "FINALIZED" } });
    const view = (await getRoomView(db, room.id, head.id))!;
    expect(view.entries.map((e) => e.consensus)).toEqual([null, null]);
    expect(view.entries.map((e) => rankingScore(view, e))).toEqual([38, null]);
  });

  it("a shared room ranks by consensus, never by a sheet total", async () => {
    const { roomId, otherEntryId } = await resultsRoom("JUDGING");
    await makeSheet(db, otherEntryId, head.id, { submitted: true });
    const view = (await getRoomView(db, roomId, head.id))!;
    expect(view.entries.map((e) => rankingScore(view, e))).toEqual([41, null]);
  });
});

describe("getRoomView critiques (#43)", () => {
  let third: User;
  beforeEach(async () => {
    third = await makeUser(db, "third");
  });

  /** A room (head, judge, third) with two entries, every sheet submitted, both FINALIZED. */
  async function critiqueRoom(status: "JUDGING" | "CLOSED" | "TERMINATED" = "JUDGING") {
    const room = await makeRoom(db, head.id, { status, judges: [judge.id, third.id], entries: 2, inviteCode: null });
    const [entry, other] = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
    const sheets: Record<string, string> = {};
    for (const user of [head, judge, third]) {
      sheets[user.username] = (await makeSheet(db, entry.id, user.id, { submitted: true })).id;
      await makeSheet(db, other.id, user.id, { submitted: true });
    }
    await db.entry.updateMany({ where: { roomId: room.id }, data: { status: "FINALIZED", finalizedAt: new Date() } });
    const otherSheet = await db.scoresheet.findFirstOrThrow({ where: { entryId: other.id, participant: { userId: head.id } } });
    return { roomId: room.id, entryId: entry.id, otherEntryId: other.id, sheets, otherSheetId: otherSheet.id };
  }
  const withCritiques = async (roomId: string, entryId: string, viewer: User) =>
    (await getRoomView(db, roomId, viewer.id, { critiquesFor: entryId }))!;
  const entryIn = (view: RoomView, entryId: string) => view.entries.find((e) => e.id === entryId)!;

  it("loads nothing unless asked: the polled room page reads no critique", async () => {
    const { roomId, sheets } = await critiqueRoom();
    await makeCritique(db, sheets.head, judge.id, { generalNote: "CRITIQUE-TEXT" });
    // A loader without the option must not even query the table.
    const guarded = new Proxy(db, {
      get(target, prop) {
        if (prop === "sheetCritique") throw new Error("critiques queried");
        return Reflect.get(target, prop);
      },
    });
    const view = (await getRoomView(guarded, roomId, judge.id))!;
    expect(JSON.stringify(view)).not.toContain("CRITIQUE-TEXT");
    for (const entry of view.entries) for (const sheet of entry.sheets) expect(sheet).not.toHaveProperty("critiques");
  });

  it("attaches critiques to the named entry's sheets only", async () => {
    const { roomId, entryId, otherEntryId, sheets, otherSheetId } = await critiqueRoom();
    await makeCritique(db, sheets.head, judge.id, { generalNote: "ON-FIRST" });
    await makeCritique(db, otherSheetId, judge.id, { generalNote: "ON-OTHER" });
    const view = await withCritiques(roomId, entryId, judge);
    expect(JSON.stringify(view)).toContain("ON-FIRST");
    expect(JSON.stringify(view)).not.toContain("ON-OTHER");
    for (const sheet of entryIn(view, otherEntryId).sheets) expect(sheet).not.toHaveProperty("critiques");
  });

  it("reads only the named entry's critiques: the query's own bound, not just the attach step", async () => {
    const { roomId, entryId, sheets, otherSheetId } = await critiqueRoom();
    await makeCritique(db, sheets.head, judge.id, { generalNote: "ON-FIRST" });
    await makeCritique(db, otherSheetId, judge.id, { generalNote: "ON-OTHER" });
    // The output can't show an over-wide read (critiques attach by this entry's
    // sheet ids), so record the rows the query itself returned.
    const read: { generalNote?: string }[][] = [];
    const recording = new Proxy(db, {
      get(target, prop) {
        if (prop !== "sheetCritique") return Reflect.get(target, prop);
        return {
          findMany: async (args: Parameters<typeof db.sheetCritique.findMany>[0]) => {
            const rows = await db.sheetCritique.findMany(args);
            read.push(rows as { generalNote?: string }[]);
            return rows;
          },
        };
      },
    });
    await getRoomView(recording, roomId, judge.id, { critiquesFor: entryId });
    expect(read).toHaveLength(1);
    expect(read[0].map((r) => r.generalNote)).toEqual(["ON-FIRST"]);
  });

  it("every participant sees every critique of every sheet: theirs first, then join order, with no ids", async () => {
    const { roomId, entryId, sheets } = await critiqueRoom();
    await makeCritique(db, sheets.head, third.id, { aromaNote: "THIRD-AROMA", generalNote: "" });
    await makeCritique(db, sheets.head, head.id, { generalNote: "HEAD-ON-OWN" });
    await makeCritique(db, sheets.head, judge.id, { flavorNote: "JUDGE-FLAVOR" });
    await makeCritique(db, sheets.third, judge.id, { generalNote: "JUDGE-ON-THIRD" });

    for (const viewer of [head, judge, third]) {
      const view = await withCritiques(roomId, entryId, viewer);
      const entry = entryIn(view, entryId);
      const bySheet = Object.fromEntries(entry.sheets.map((s) => [s.author, s.critiques!]));
      expect(bySheet.head.sheetId).toBe(sheets.head);
      const others = [head, judge, third].filter((u) => u !== viewer).map((u) => u.username);
      expect(bySheet.head.items.map((c) => [c.author, c.isMine])).toEqual([
        [viewer.username, true],
        ...others.map((name) => [name, false]),
      ]);
      expect(bySheet.third.items.map((c) => c.author)).toEqual(["judge"]);
      expect(bySheet.judge).toEqual({ sheetId: sheets.judge, items: [] });
      // mySheet is the same view as its entry in `sheets`.
      expect(entry.mySheet?.critiques?.sheetId).toBe(sheets[viewer.username]);

      for (const user of [head, judge, third]) expect(JSON.stringify(view)).not.toContain(user.id);
      // The critiques carry a display name only, never the author's participant row.
      const critiquesJson = JSON.stringify(entry.sheets.map((s) => s.critiques));
      for (const participant of await db.participant.findMany({ where: { roomId } })) {
        expect(critiquesJson).not.toContain(participant.id);
      }
    }
    const judgeView = entryIn(await withCritiques(roomId, entryId, judge), entryId);
    const judgeOnHead = judgeView.sheets.find((s) => s.author === "head")!.critiques!.items[0];
    expect(judgeOnHead.notes).toEqual({
      aromaNote: "",
      appearanceNote: "",
      flavorNote: "JUDGE-FLAVOR",
      mouthfeelNote: "",
      overallNote: "",
      generalNote: "총평",
    });
    expect(judgeOnHead.updatedAt).toBeInstanceOf(Date);
  });

  it("a CLOSED room's FINALIZED entry shows its critiques", async () => {
    const { roomId, entryId, sheets } = await critiqueRoom("CLOSED");
    await makeCritique(db, sheets.judge, head.id, { generalNote: "CLOSED-CRITIQUE" });
    const entry = entryIn(await withCritiques(roomId, entryId, third), entryId);
    expect(entry.sheets.find((s) => s.author === "judge")!.critiques!.items.map((c) => c.notes.generalNote)).toEqual([
      "CLOSED-CRITIQUE",
    ]);
  });

  it("a TERMINATED room shows no critique to anyone, the head included, even if rows were left behind", async () => {
    const { roomId, entryId, sheets } = await critiqueRoom("TERMINATED");
    // terminateRoom deletes them; a row left behind must still not reach anyone.
    await makeCritique(db, sheets.head, head.id, { generalNote: "LEFT-BEHIND-OWN" });
    await makeCritique(db, sheets.judge, judge.id, { generalNote: "LEFT-BEHIND-JUDGE" });
    for (const viewer of [head, judge, third]) {
      const view = await withCritiques(roomId, entryId, viewer);
      expect(JSON.stringify(view)).not.toContain("LEFT-BEHIND");
      for (const sheet of entryIn(view, entryId).sheets) expect(sheet).not.toHaveProperty("critiques");
    }
  });

  it.each(["PENDING", "JUDGING", "REVEALED"])("a %s entry shows no critique, even if rows exist", async (status) => {
    const { roomId, entryId, sheets } = await critiqueRoom("JUDGING");
    await makeCritique(db, sheets.head, judge.id, { generalNote: "TOO-EARLY" });
    await db.entry.update({ where: { id: entryId }, data: { status } });
    const view = await withCritiques(roomId, entryId, judge);
    expect(JSON.stringify(view)).not.toContain("TOO-EARLY");
    for (const sheet of entryIn(view, entryId).sheets) expect(sheet).not.toHaveProperty("critiques");
  });

  it("critiques ride only visible, submitted sheets: never another judge's draft, nor the viewer's own draft", async () => {
    const { roomId, entryId, sheets } = await critiqueRoom();
    // A draft on a FINALIZED entry is a state the reveal rule rules out; it must still not leak.
    await db.scoresheet.update({ where: { id: sheets.third }, data: { submittedAt: null } });
    await makeCritique(db, sheets.third, judge.id, { generalNote: "ON-A-DRAFT" });
    const judgeView = await withCritiques(roomId, entryId, judge);
    expect(JSON.stringify(judgeView)).not.toContain("ON-A-DRAFT");
    expect(JSON.stringify(judgeView)).not.toContain(sheets.third);
    const own = entryIn(await withCritiques(roomId, entryId, third), entryId).mySheet!;
    expect(own.submittedAt).toBeNull();
    expect(own).not.toHaveProperty("critiques");
  });

  it("an entry id of another room loads nothing", async () => {
    const { roomId } = await critiqueRoom();
    const otherHead = await makeUser(db, "otherhead");
    const foreign = await makeRoom(db, otherHead.id, { status: "CLOSED", judges: [judge.id], entries: 1, inviteCode: null });
    const foreignEntry = await db.entry.findFirstOrThrow({ where: { roomId: foreign.id } });
    const foreignSheet = await makeSheet(db, foreignEntry.id, otherHead.id, { submitted: true });
    await db.entry.update({ where: { id: foreignEntry.id }, data: { status: "FINALIZED" } });
    await makeCritique(db, foreignSheet.id, judge.id, { generalNote: "FOREIGN" });
    const view = (await getRoomView(db, roomId, judge.id, { critiquesFor: foreignEntry.id }))!;
    expect(JSON.stringify(view)).not.toContain("FOREIGN");
  });

  it("shows no critique whose author row is in another room", async () => {
    const { roomId, entryId, sheets } = await critiqueRoom();
    const foreign = await makeRoom(db, outsider.id, { status: "CLOSED", entries: 0, inviteCode: null });
    const stranger = await db.participant.findUniqueOrThrow({
      where: { roomId_userId: { roomId: foreign.id, userId: outsider.id } },
    });
    // Not writable through saveCritique (the author is the caller's row in the sheet's room).
    await db.sheetCritique.create({ data: { sheetId: sheets.head, authorId: stranger.id, generalNote: "STRANGER" } });
    const view = await withCritiques(roomId, entryId, judge);
    expect(JSON.stringify(view)).not.toContain("STRANGER");
    expect(JSON.stringify(view)).not.toContain("outsider");
  });

  // The history export (#47) reads every entry's critiques at once.
  describe("allCritiques", () => {
    /** Record each critique query's arguments and rows. */
    function recording() {
      const queries: { args: unknown; notes: string[] }[] = [];
      const proxy = new Proxy(db, {
        get(target, prop) {
          if (prop !== "sheetCritique") return Reflect.get(target, prop);
          return {
            findMany: async (args: Parameters<typeof db.sheetCritique.findMany>[0]) => {
              const rows = await db.sheetCritique.findMany(args);
              queries.push({ args, notes: (rows as { generalNote?: string }[]).map((r) => r.generalNote ?? "") });
              return rows;
            },
          };
        },
      });
      return { proxy, queries };
    }

    it("attaches every FINALIZED entry's critiques in one query, as critiquesFor does for one", async () => {
      const { roomId, entryId, otherEntryId, sheets, otherSheetId } = await critiqueRoom("CLOSED");
      await makeCritique(db, sheets.head, judge.id, { generalNote: "ON-FIRST" });
      await makeCritique(db, otherSheetId, third.id, { generalNote: "ON-OTHER" });
      const { proxy, queries } = recording();
      const view = (await getRoomView(proxy, roomId, judge.id, { allCritiques: true }))!;
      expect(queries).toHaveLength(1);
      expect(queries[0].notes.sort()).toEqual(["ON-FIRST", "ON-OTHER"]);
      const first = entryIn(view, entryId).sheets.find((s) => s.author === "head")!.critiques!;
      expect(first.items.map((c) => [c.author, c.isMine, c.notes.generalNote])).toEqual([["judge", true, "ON-FIRST"]]);
      const other = entryIn(view, otherEntryId).sheets.find((s) => s.author === "head")!.critiques!;
      expect(other).toEqual({ sheetId: otherSheetId, items: [expect.objectContaining({ author: "third", isMine: false })] });
      // Every visible submitted sheet of both entries gets a block, as the entry page shows it.
      for (const id of [entryId, otherEntryId]) expect(entryIn(view, id).sheets.every((s) => s.critiques !== undefined)).toBe(true);
    });

    it("skips entries canViewCritiques hides, reading nothing when none is visible", async () => {
      const { roomId, entryId, otherEntryId, sheets, otherSheetId } = await critiqueRoom("CLOSED");
      await makeCritique(db, sheets.head, judge.id, { generalNote: "ON-FIRST" });
      await makeCritique(db, otherSheetId, third.id, { generalNote: "HIDDEN-REVEALED" });
      await db.entry.update({ where: { id: otherEntryId }, data: { status: "REVEALED" } });
      const view = (await getRoomView(db, roomId, judge.id, { allCritiques: true }))!;
      expect(JSON.stringify(view)).not.toContain("HIDDEN-REVEALED");
      for (const sheet of entryIn(view, otherEntryId).sheets) expect(sheet).not.toHaveProperty("critiques");
      expect(entryIn(view, entryId).sheets.every((s) => s.critiques !== undefined)).toBe(true);

      await db.entry.update({ where: { id: entryId }, data: { status: "REVEALED" } });
      const { proxy, queries } = recording();
      await getRoomView(proxy, roomId, judge.id, { allCritiques: true });
      expect(queries).toHaveLength(0);
    });

    it("a TERMINATED room reads no critique at all", async () => {
      const { roomId, sheets } = await critiqueRoom("TERMINATED");
      await makeCritique(db, sheets.head, head.id, { generalNote: "LEFT-BEHIND" });
      const { proxy, queries } = recording();
      const view = (await getRoomView(proxy, roomId, judge.id, { allCritiques: true }))!;
      expect(queries).toHaveLength(0);
      expect(JSON.stringify(view)).not.toContain("LEFT-BEHIND");
    });

    it("reads only this room's critiques, by authors of this room", async () => {
      const { roomId, sheets } = await critiqueRoom("CLOSED");
      await makeCritique(db, sheets.head, judge.id, { generalNote: "MINE" });
      const foreign = await makeRoom(db, outsider.id, { status: "CLOSED", judges: [judge.id], entries: 1, inviteCode: null });
      const foreignEntry = await db.entry.findFirstOrThrow({ where: { roomId: foreign.id } });
      const foreignSheet = await makeSheet(db, foreignEntry.id, outsider.id, { submitted: true });
      await db.entry.update({ where: { id: foreignEntry.id }, data: { status: "FINALIZED" } });
      await makeCritique(db, foreignSheet.id, judge.id, { generalNote: "FOREIGN-ROOM" });
      const stranger = await db.participant.findUniqueOrThrow({ where: { roomId_userId: { roomId: foreign.id, userId: outsider.id } } });
      await db.sheetCritique.create({ data: { sheetId: sheets.judge, authorId: stranger.id, generalNote: "STRANGER" } });
      const { proxy, queries } = recording();
      await getRoomView(proxy, roomId, judge.id, { allCritiques: true });
      expect(queries.flatMap((q) => q.notes)).toEqual(["MINE"]);
    });
  });
});
