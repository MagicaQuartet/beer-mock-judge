import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "@/test/sqlite";
import { at, fileCritique, fileDraft, fileEntry, fileSession, fileSheet, historyFile } from "@/test/history-file";
import { makeRoom, makeUser, resetRooms, seedTestStyles } from "@/test/rooms";
import { getArchivedSessionView } from "./archive";
import { historyExportSchema, type ExportSession } from "./export-format";
import { storeHistoryImport } from "./import";

// The archive detail loader (#36): private to the importing user, and the
// visibility rules applied again on read.

let db: PrismaClient;
let cleanup: () => Promise<void>;
let me: { id: string; username: string };
let other: { id: string; username: string };

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  await seedTestStyles(db);
});
afterAll(() => cleanup());
beforeEach(async () => {
  await db.archivedSession.deleteMany();
  await resetRooms(db);
  me = await makeUser(db, "me");
  other = await makeUser(db, "other");
});

async function importFor(userId: string, sessions: ExportSession[]): Promise<string[]> {
  await db.$transaction((tx) => storeHistoryImport(tx, userId, historyExportSchema.parse(historyFile(sessions))));
  const rows = await db.archivedSession.findMany({ where: { userId }, orderBy: { sourceRoomId: "asc" }, select: { id: true } });
  return rows.map((r) => r.id);
}

describe("getArchivedSessionView", () => {
  it("returns the session to the user who imported it, and null to anyone else", async () => {
    const [mine] = await importFor(me.id, [fileSession("r1", { title: "내 기록" })]);
    const [theirs] = await importFor(other.id, [fileSession("r1", { title: "남의 기록" })]);
    expect((await getArchivedSessionView(db, mine, me.id))?.title).toBe("내 기록");
    expect(await getArchivedSessionView(db, mine, other.id)).toBeNull();
    expect(await getArchivedSessionView(db, theirs, me.id)).toBeNull();
    expect((await getArchivedSessionView(db, theirs, other.id))?.title).toBe("남의 기록");
  });

  it("a live room's id, or an unknown one, is null", async () => {
    const room = await makeRoom(db, me.id, { status: "CLOSED", inviteCode: null });
    expect(await getArchivedSessionView(db, room.id, me.id)).toBeNull();
    expect(await getArchivedSessionView(db, "missing", me.id)).toBeNull();
  });

  it("returns room-page shapes: sheets in export order, spread recomputed, results gated", async () => {
    const sheets = [fileSheet("me", true), fileSheet("zed", false), fileSheet("amy", false)];
    sheets[1].content = { ...sheets[1].content, flavorScore: 20, total: 40 };
    const [id] = await importFor(me.id, [
      fileSession("r1", {
        entries: [fileEntry(1, sheets, { consensus: { score: 36, summary: "요약" }, place: 1, notes: "메모" })],
      }),
    ]);
    const view = (await getArchivedSessionView(db, id, me.id))!;
    expect(view).toMatchObject({ status: "CLOSED", headName: "headjudge" });
    // The type carries no placeholders an archive doesn't have.
    for (const absent of ["version", "participants", "viewerIsHead", "inviteCode"]) expect(view).not.toHaveProperty(absent);
    const [entry] = view.entries;
    expect(entry.sheets.map((s) => s.author)).toEqual(["me", "zed", "amy"]);
    expect(entry.mySheet?.author).toBe("me");
    // Current 34/40/34, blind (revision 1) 34/34/34.
    expect(entry.spread).toEqual({ current: 6, blind: 0 });
    expect(entry).toMatchObject({ consensus: { score: 36, summary: "요약" }, place: 1, notes: "메모", style: { id: "21A", name: "American IPA" } });
  });

  it("applies the visibility rules again on read, whatever the rows say", async () => {
    const [id] = await importFor(me.id, [
      fileSession("r1", { entries: [fileEntry(1, [fileSheet("me", true), fileSheet("zed", false)], { consensus: { score: 36, summary: "숨김" }, place: 1 })] }),
    ]);
    // Rows that break the rules (the import never writes these): a TERMINATED status under them.
    await db.archivedSession.update({ where: { id }, data: { status: "TERMINATED" } });
    const [entry] = (await getArchivedSessionView(db, id, me.id))!.entries;
    expect(entry.sheets.map((s) => s.author)).toEqual(["me"]);
    expect(entry.consensus).toBeNull();
    expect(entry.place).toBeNull();
    expect(entry.spread).toBeNull();
    // Another judge's row turned into a draft is dropped too.
    await db.archivedSession.update({ where: { id }, data: { status: "CLOSED" } });
    await db.archivedSheet.updateMany({ where: { author: "zed" }, data: { submittedAt: null } });
    expect((await getArchivedSessionView(db, id, me.id))!.entries[0].sheets.map((s) => s.author)).toEqual(["me"]);
  });

  it("the blind spread uses revision 1 only, and drafts never count", async () => {
    const [id] = await importFor(me.id, [
      fileSession("r1", {
        entries: [
          // Blind: 30 / 34 → 4; now: 36 / 34 → 2.
          fileEntry(1, [fileSheet("me", true, { totals: [30, 33, 36] }), fileSheet("zed", false, { totals: [34] })]),
          // My draft (19) beside two submitted sheets (34, 40): the spread is theirs only.
          fileEntry(2, [fileDraft("me"), fileSheet("zed", false), fileSheet("amy", false, { totals: [40] })]),
        ],
      }),
    ]);
    const [first, second] = (await getArchivedSessionView(db, id, me.id))!.entries;
    expect(first.spread).toEqual({ current: 2, blind: 4 });
    expect(second.spread).toEqual({ current: 6, blind: 6 });
    expect(second.mySheet?.submittedAt).toBeNull();
  });

  it("sheets come in their stored ordinal order, not insertion order", async () => {
    const [id] = await importFor(me.id, [
      fileSession("r1", { entries: [fileEntry(1, [fileSheet("me", true), fileSheet("zed", false), fileSheet("amy", false)])] }),
    ]);
    // Reverse the stored order after the insert, so only orderBy ordinal can explain the result.
    await db.archivedSheet.updateMany({ where: { author: "me" }, data: { ordinal: 2 } });
    await db.archivedSheet.updateMany({ where: { author: "amy" }, data: { ordinal: 0 } });
    expect((await getArchivedSessionView(db, id, me.id))!.entries[0].sheets.map((s) => s.author)).toEqual(["amy", "zed", "me"]);
  });
});

describe("getArchivedSessionView: critiques (#47)", () => {
  const AS_OF = at(500);
  /** One CLOSED session with critiques on my sheet (zed's, then mine, then amy's in the file) and none on zed's. */
  async function critiqued(overrides: Partial<ExportSession> = {}) {
    const [id] = await importFor(me.id, [
      fileSession("r1", {
        critiquesAsOf: AS_OF,
        entries: [
          fileEntry(1, [
            fileSheet("me", true, {
              critiques: [
                fileCritique("zed", false, { minute: 210, notes: { aroma: "향", general: "" } }),
                fileCritique("me", true),
                fileCritique("amy"),
              ],
            }),
            fileSheet("zed", false),
          ]),
        ],
        ...overrides,
      }),
    ]);
    return id;
  }

  it("attaches read-only critiques (no sheet id) to each visible submitted sheet, mine first, then file order", async () => {
    const id = await critiqued();
    const view = (await getArchivedSessionView(db, id, me.id))!;
    expect(view.archive.critiquesAsOf).toEqual(new Date(AS_OF));
    const [mine, zed] = view.entries[0].sheets;
    expect(mine.critiques).toEqual({
      sheetId: null,
      items: [
        { author: "me", isMine: true, updatedAt: new Date(at(200)), notes: expect.objectContaining({ generalNote: "me의 총평" }) },
        {
          author: "zed",
          isMine: false,
          updatedAt: new Date(at(210)),
          notes: { aromaNote: "향", appearanceNote: "", flavorNote: "", mouthfeelNote: "", overallNote: "", generalNote: "" },
        },
        { author: "amy", isMine: false, updatedAt: new Date(at(200)), notes: expect.objectContaining({ generalNote: "amy의 총평" }) },
      ],
    });
    // A sheet with no critiques still gets the (empty) block, as the entry page does.
    expect(zed.critiques).toEqual({ sheetId: null, items: [] });
  });

  it("orders by the stored ordinal, not insertion order", async () => {
    const id = await critiqued();
    await db.archivedCritique.updateMany({ where: { author: "zed" }, data: { ordinal: 9 } });
    const [mine] = (await getArchivedSessionView(db, id, me.id))!.entries[0].sheets;
    expect(mine.critiques!.items.map((c) => c.author)).toEqual(["me", "amy", "zed"]);
  });

  it("gates them again on read: no critiquesAsOf, a TERMINATED status, an entry not FINALIZED, or a draft shows none", async () => {
    const id = await critiqued();
    const attached = async () => (await getArchivedSessionView(db, id, me.id))!.entries[0].sheets.map((s) => s.critiques !== undefined);
    expect(await attached()).toEqual([true, true]);
    await db.archivedSession.update({ where: { id }, data: { critiquesAsOf: null } });
    expect(await attached()).toEqual([false, false]);
    await db.archivedSession.update({ where: { id }, data: { critiquesAsOf: new Date(AS_OF), status: "TERMINATED" } });
    // TERMINATED also hides zed's sheet.
    expect(await attached()).toEqual([false]);
    await db.archivedSession.update({ where: { id }, data: { status: "CLOSED" } });
    await db.archivedEntry.updateMany({ data: { status: "REVEALED" } });
    expect(await attached()).toEqual([false, false]);
    await db.archivedEntry.updateMany({ data: { status: "FINALIZED" } });
    await db.archivedSheet.updateMany({ where: { author: "me" }, data: { submittedAt: null } });
    expect(await attached()).toEqual([false, true]);
  });
});
