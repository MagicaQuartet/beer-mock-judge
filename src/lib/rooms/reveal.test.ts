import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "@/test/sqlite";
import { makeRoom, makeSheet, makeUser, resetRooms, seedTestStyles } from "@/test/rooms";
import { maybeReveal } from "./reveal";

// maybeReveal against real SQLite (rooms.md "Sheet integrity"): it counts the
// room's Participant rows, and a participant with no sheet is unsubmitted.

let db: PrismaClient;
let cleanup: () => Promise<void>;
type User = { id: string; username: string };
let head: User;
let a: User;
let b: User;

beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  await seedTestStyles(db);
});
afterAll(() => cleanup());
beforeEach(async () => {
  await resetRooms(db);
  head = await makeUser(db, "head");
  a = await makeUser(db, "a");
  b = await makeUser(db, "b");
});

async function judgingRoom(options: { judges?: string[]; isSolo?: boolean; status?: "JUDGING" | "TERMINATED" | "CLOSED" } = {}) {
  const room = await makeRoom(db, head.id, { status: options.status ?? "JUDGING", judges: options.judges ?? [a.id, b.id], entries: 2, inviteCode: null });
  if (options.isSolo) await db.room.update({ where: { id: room.id }, data: { isSolo: true } });
  const entries = await db.entry.findMany({ where: { roomId: room.id }, orderBy: { position: "asc" } });
  return { roomId: room.id, entryId: entries[0].id, otherEntryId: entries[1].id };
}
const reveal = (ids: string[]) => db.$transaction((tx) => maybeReveal(tx, ids));
const entryOf = (id: string) => db.entry.findUniqueOrThrow({ where: { id } });
const versionOf = async (id: string) => (await db.room.findUniqueOrThrow({ where: { id } })).version;

describe("maybeReveal", () => {
  it("reveals once every participant has submitted, sets revealedAt and bumps the version once", async () => {
    const { roomId, entryId, otherEntryId } = await judgingRoom();
    // Another populated room with no sheets: the counts must be scoped to this room.
    const outsider = await makeUser(db, "outsider");
    await makeRoom(db, outsider.id, { status: "JUDGING", judges: [head.id, a.id], entries: 1, inviteCode: null });
    for (const u of [head, a, b]) await makeSheet(db, entryId, u.id, { submitted: true });
    const before = await versionOf(roomId);

    expect(await reveal([entryId, otherEntryId])).toEqual([entryId]);

    const entry = await entryOf(entryId);
    expect(entry.status).toBe("REVEALED");
    expect(entry.revealedAt).toBeInstanceOf(Date);
    expect(entry.finalizedAt).toBeNull();
    expect((await entryOf(otherEntryId)).status).toBe("JUDGING");
    expect(await versionOf(roomId)).toBe(before + 1);
  });

  it("doesn't reveal while a participant has no sheet at all", async () => {
    const { roomId, entryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true });
    await makeSheet(db, entryId, a.id, { submitted: true });
    const before = await versionOf(roomId);
    expect(await reveal([entryId])).toEqual([]);
    expect((await entryOf(entryId)).status).toBe("JUDGING");
    expect(await versionOf(roomId)).toBe(before);
  });

  it("doesn't reveal while a participant only has a draft", async () => {
    const { entryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true });
    await makeSheet(db, entryId, a.id, { submitted: true });
    await makeSheet(db, entryId, b.id);
    expect(await reveal([entryId])).toEqual([]);
  });

  it("doesn't count a submitted sheet for another entry", async () => {
    const { entryId, otherEntryId } = await judgingRoom();
    await makeSheet(db, entryId, head.id, { submitted: true });
    await makeSheet(db, entryId, a.id, { submitted: true });
    await makeSheet(db, otherEntryId, b.id, { submitted: true });
    expect(await reveal([entryId])).toEqual([]);
  });

  it("never reveals an entry of a room with no participants left, even when other rooms have some", async () => {
    const { entryId } = await judgingRoom();
    await db.participant.deleteMany({ where: { room: { entries: { some: { id: entryId } } } } });
    await makeRoom(db, head.id, { status: "JUDGING", judges: [a.id], entries: 1, inviteCode: null });
    expect(await reveal([entryId])).toEqual([]);
    expect((await entryOf(entryId)).status).toBe("JUDGING");
  });

  it("finalizes instead of revealing in a solo room (D3, Room.isSolo)", async () => {
    const { roomId, entryId } = await judgingRoom({ judges: [], isSolo: true });
    await makeSheet(db, entryId, head.id, { submitted: true });
    const before = await versionOf(roomId);
    expect(await reveal([entryId])).toEqual([entryId]);
    const entry = await entryOf(entryId);
    expect(entry.status).toBe("FINALIZED");
    expect(entry.finalizedAt).toBeInstanceOf(Date);
    expect(await versionOf(roomId)).toBe(before + 1);
  });

  it("uses the fixed isSolo flag, not the current participant count", async () => {
    // A shared room down to its head (the others deleted their accounts) is not solo: it reveals.
    const { entryId } = await judgingRoom({ judges: [] });
    await makeSheet(db, entryId, head.id, { submitted: true });
    expect(await reveal([entryId])).toEqual([entryId]);
    expect((await entryOf(entryId)).status).toBe("REVEALED");
  });

  it.each(["TERMINATED", "CLOSED"] as const)("never touches an entry of a %s room", async (status) => {
    const { roomId, entryId } = await judgingRoom({ status });
    for (const u of [head, a, b]) await makeSheet(db, entryId, u.id, { submitted: true });
    const before = await versionOf(roomId);
    expect(await reveal([entryId])).toEqual([]);
    expect((await entryOf(entryId)).status).toBe("JUDGING");
    expect(await versionOf(roomId)).toBe(before);
  });

  it("is a no-op for an entry already revealed, and for unknown ids", async () => {
    const { roomId, entryId } = await judgingRoom();
    for (const u of [head, a, b]) await makeSheet(db, entryId, u.id, { submitted: true });
    expect(await reveal([entryId])).toEqual([entryId]);
    const version = await versionOf(roomId);
    expect(await reveal([entryId, "missing"])).toEqual([]);
    expect(await versionOf(roomId)).toBe(version);
  });

  // Both transactions are started together, but the pinned test connection
  // runs them one after the other: this is a sequential double-run. Real
  // contention is in src/app/actions/judging-contention.test.ts.
  it("reveals exactly once when two transactions are started together", async () => {
    const { roomId, entryId } = await judgingRoom();
    for (const u of [head, a, b]) await makeSheet(db, entryId, u.id, { submitted: true });
    const before = await versionOf(roomId);
    const results = await Promise.all([reveal([entryId]), reveal([entryId])]);
    expect(results.flat()).toEqual([entryId]);
    expect(await versionOf(roomId)).toBe(before + 1);
  });

  it("the transition is the conditional write: a stale 'still JUDGING' read can't reveal twice", async () => {
    const { roomId, entryId } = await judgingRoom();
    for (const u of [head, a, b]) await makeSheet(db, entryId, u.id, { submitted: true });
    expect(await reveal([entryId])).toEqual([entryId]);
    const version = await versionOf(roomId);
    // The entry read inside the transaction says JUDGING; the DB says REVEALED.
    const moved = await db.$transaction((tx) =>
      maybeReveal(
        new Proxy(tx, {
          get(target, prop) {
            if (prop !== "entry") return target[prop as keyof typeof target];
            const real = target.entry;
            return {
              findUnique: async (args: Parameters<typeof real.findUnique>[0]) => ({
                ...(await real.findUnique({ ...args, select: { roomId: true, room: { select: { isSolo: true } } } })),
                status: "JUDGING",
              }),
              updateMany: (args: Parameters<typeof real.updateMany>[0]) => real.updateMany(args),
            };
          },
        }),
        [entryId],
      ),
    );
    expect(moved).toEqual([]);
    expect(await versionOf(roomId)).toBe(version);
  });
});
