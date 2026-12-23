import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Static check of the room FKs in the generated SQL. SQLite migrations may
// redefine a table later (RedefineTables: CREATE TABLE "new_X", copy, drop,
// rename), so the LAST definition of the owning TABLE is what counts: a later
// redefinition that drops or changes the constraint must fail this test
// (gotchas/testing/vitest-and-db.md).
const migrationsDir = path.resolve(__dirname, "../../../prisma/migrations");
const allSql = readdirSync(migrationsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .sort((a, b) => a.name.localeCompare(b.name))
  .map((d) => readFileSync(path.join(migrationsDir, d.name, "migration.sql"), "utf8"))
  .join("\n");

/** The body of the last `CREATE TABLE "<table>"` or `CREATE TABLE "new_<table>"`. */
function lastTableDefinition(sql: string, table: string): string {
  const re = new RegExp(`CREATE TABLE "(?:new_)?${table}" \\(([\\s\\S]*?)\\n\\);`, "g");
  const matches = [...sql.matchAll(re)];
  expect(matches.length, `no CREATE TABLE for ${table}`).toBeGreaterThan(0);
  return matches.at(-1)![1];
}

describe("room migrations", () => {
  it.each([
    // A head's shared rooms survive their account (rooms/account-deletion.md).
    ["Room", "Room_headUserId_fkey", "headUserId", "User", "ON DELETE SET NULL"],
    // PIPA withdrawal removes the user's participations (and, via them, their sheets).
    ["Participant", "Participant_userId_fkey", "userId", "User", "ON DELETE CASCADE"],
    ["Participant", "Participant_roomId_fkey", "roomId", "Room", "ON DELETE CASCADE"],
    ["Entry", "Entry_roomId_fkey", "roomId", "Room", "ON DELETE CASCADE"],
    // A style still referenced by an entry can't be deleted out from under it.
    ["Entry", "Entry_styleId_fkey", "styleId", "Style", "ON DELETE RESTRICT"],
    // A user's sheets go with their participation (User → Participant → Scoresheet → Revision).
    ["Scoresheet", "Scoresheet_participantId_fkey", "participantId", "Participant", "ON DELETE CASCADE"],
    ["Scoresheet", "Scoresheet_entryId_fkey", "entryId", "Entry", "ON DELETE CASCADE"],
    ["ScoresheetRevision", "ScoresheetRevision_scoresheetId_fkey", "scoresheetId", "Scoresheet", "ON DELETE CASCADE"],
    // Critiques (#43) go with the sheet, and with their author's participation (account deletion).
    ["SheetCritique", "SheetCritique_sheetId_fkey", "sheetId", "Scoresheet", "ON DELETE CASCADE"],
    ["SheetCritique", "SheetCritique_authorId_fkey", "authorId", "Participant", "ON DELETE CASCADE"],
    // Imported history (#36) is private to the user and goes with the account (PIPA withdrawal).
    ["ArchivedSession", "ArchivedSession_userId_fkey", "userId", "User", "ON DELETE CASCADE"],
    ["ArchivedEntry", "ArchivedEntry_sessionId_fkey", "sessionId", "ArchivedSession", "ON DELETE CASCADE"],
    ["ArchivedSheet", "ArchivedSheet_entryId_fkey", "entryId", "ArchivedEntry", "ON DELETE CASCADE"],
    ["ArchivedRevision", "ArchivedRevision_sheetId_fkey", "sheetId", "ArchivedSheet", "ON DELETE CASCADE"],
    // Archived critiques (#47) go with their sheet, so with the account too.
    ["ArchivedCritique", "ArchivedCritique_sheetId_fkey", "sheetId", "ArchivedSheet", "ON DELETE CASCADE"],
  ])("%s's last definition has %s with %s → %s %s", (table, constraint, column, target, onDelete) => {
    const body = lastTableDefinition(allSql, table);
    expect(body).toContain(
      `CONSTRAINT "${constraint}" FOREIGN KEY ("${column}") REFERENCES "${target}" ("id") ${onDelete}`,
    );
  });

  it("looks at the last redefinition, not the first", () => {
    const redefined = `${allSql}\nCREATE TABLE "new_Participant" (\n    "id" TEXT NOT NULL PRIMARY KEY\n);`;
    expect(lastTableDefinition(redefined, "Participant")).not.toContain("Participant_userId_fkey");
  });
});

describe("sheet critiques migration (#43)", () => {
  it("allows one critique per (sheet, author), and cascades from both the sheet and the author's participation", async () => {
    const { createTestDb } = await import("@/test/sqlite");
    const { makeCritique, makeRoom, makeSheet, makeUser, seedTestStyles } = await import("@/test/rooms");
    const { db, cleanup } = await createTestDb();
    try {
      await seedTestStyles(db);
      const head = await makeUser(db, "head");
      const judge = await makeUser(db, "judge");
      const room = await makeRoom(db, head.id, { status: "CLOSED", judges: [judge.id], entries: 1, inviteCode: null });
      const entry = await db.entry.findFirstOrThrow({ where: { roomId: room.id } });
      const headSheet = await makeSheet(db, entry.id, head.id, { submitted: true });
      const judgeSheet = await makeSheet(db, entry.id, judge.id, { submitted: true });
      await makeCritique(db, headSheet.id, judge.id);
      await makeCritique(db, judgeSheet.id, head.id);
      await expect(makeCritique(db, headSheet.id, judge.id)).rejects.toMatchObject({ code: "P2002" });

      // The sheet goes: its critique goes with it.
      await db.scoresheet.delete({ where: { id: judgeSheet.id } });
      expect(await db.sheetCritique.count()).toBe(1);
      // The author's participation goes: their critique goes with it.
      await db.participant.deleteMany({ where: { userId: judge.id } });
      expect(await db.sheetCritique.count()).toBe(0);
    } finally {
      await cleanup();
    }
  });
});

describe("archived critiques migration (#47)", () => {
  it("allows one critique per (sheet, ordinal), and a user's archived critiques go with the account", async () => {
    const { createTestDb } = await import("@/test/sqlite");
    const { makeUser } = await import("@/test/rooms");
    const { db, cleanup } = await createTestDb();
    try {
      const user = await makeUser(db, "me");
      const session = await db.archivedSession.create({
        data: { userId: user.id, sourceInstanceId: "a".repeat(32), sourceRoomId: "r1", title: "t", status: "CLOSED", isSolo: false, headName: "h", exporterUsername: "me", critiquesAsOf: new Date() },
      });
      const entry = await db.archivedEntry.create({ data: { sessionId: session.id, position: 1, label: "l", styleId: "21A", styleName: "x", status: "FINALIZED" } });
      const sheet = await db.archivedSheet.create({
        data: { entryId: entry.id, ordinal: 0, author: "me", isMine: true, total: 34, updatedAt: new Date(), sortAt: new Date(), submittedAt: new Date(), aromaComment: "", appearanceComment: "", flavorComment: "", mouthfeelComment: "", overallComment: "", descriptors: "" },
      });
      const critique = (ordinal: number) =>
        db.archivedCritique.create({
          data: { sheetId: sheet.id, ordinal, author: `a${ordinal}`, isMine: false, aromaNote: "", appearanceNote: "", flavorNote: "", mouthfeelNote: "", overallNote: "", generalNote: "g", updatedAt: new Date() },
        });
      await critique(0);
      await critique(1);
      await expect(critique(1)).rejects.toMatchObject({ code: "P2002" });
      await db.user.delete({ where: { id: user.id } });
      expect([await db.archivedSession.count(), await db.archivedCritique.count()]).toEqual([0, 0]);
    } finally {
      await cleanup();
    }
  });

  it("gives every sheet stored before it a critiqueBytes of an empty critiques list (PR #49 legacy rows)", async () => {
    // The refresh's byte arithmetic takes a legacy sheet's default as exact.
    const { createTestDb } = await import("@/test/sqlite");
    const { EMPTY_LIST_BYTES } = await import("@/lib/rooms/export");
    const { db, cleanup } = await createTestDb();
    try {
      const rows = await db.$queryRaw<{ name: string; dflt_value: string; notnull: bigint | number }[]>`
        SELECT name, dflt_value, "notnull" FROM pragma_table_info('ArchivedSheet') WHERE name = 'critiqueBytes'`;
      expect(rows.map((r) => [r.name, r.dflt_value, Number(r.notnull)])).toEqual([["critiqueBytes", "2", 1]]);
      expect([Buffer.byteLength(JSON.stringify([])), EMPTY_LIST_BYTES]).toEqual([2, 2]);
    } finally {
      await cleanup();
    }
  });
});

describe("history archive migration (#36)", () => {
  it("seeds this server's instance id, so the export GET normally has nothing to write", async () => {
    const { createTestDb } = await import("@/test/sqlite");
    const { db, cleanup } = await createTestDb();
    try {
      const rows = await db.instanceMeta.findMany();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: 1, instanceId: expect.stringMatching(/^[0-9a-f]{32}$/) });
    } finally {
      await cleanup();
    }
  });
});
