import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeRoom, makeUser, seedTestStyles } from "@/test/rooms";

// Real contention: a full room (12 judges) submitting at the same moment, on a
// client built the way the app builds its own (`withSqliteConnectionLimit`
// over a bare file: URL), not on the test harness's pinned client. Without the
// pin, Prisma's default SQLite pool let each transaction hold a connection
// while waiting for the database lock, and from about 11 at once they timed
// out after ~5 s (P2028 → a 500). gotchas/prisma.md has the details.

const { testDb, appDb } = await vi.hoisted(async () => {
  const { createTestDb } = await import("@/test/sqlite");
  const { PrismaClient } = await import("@/generated/prisma/client");
  const { withSqliteConnectionLimit } = await import("@/lib/database-url");
  const testDb = await createTestDb();
  return { testDb, appDb: new PrismaClient({ datasourceUrl: withSqliteConnectionLimit(testDb.fileUrl) }) };
});
vi.mock("@/lib/db", async (importOriginal) => ({
  WRITE_TX_OPTIONS: (await importOriginal<typeof import("@/lib/db")>()).WRITE_TX_OPTIONS,
  db: appDb,
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const currentUser = vi.fn<() => Promise<{ id: string; username: string } | null>>();
vi.mock("@/lib/auth/session", () => ({ getCurrentUser: () => currentUser() }));

const { submitSheet } = await import("./judging");
const db = testDb.db;

beforeAll(() => seedTestStyles(db));
afterAll(async () => {
  await appDb.$disconnect();
  await testDb.cleanup();
});

const VALID = { aromaScore: "8", appearanceScore: "2", flavorScore: "14", mouthfeelScore: "3", overallScore: "7" };

describe("12 simultaneous submits on the app's connection settings", () => {
  it("all succeed and the entry is revealed exactly once", async () => {
    const users = [];
    for (let i = 0; i < 12; i++) users.push(await makeUser(db, `judge${i}`));
    const room = await makeRoom(db, users[0].id, {
      status: "JUDGING",
      judges: users.slice(1).map((u) => u.id),
      entries: 1,
      inviteCode: null,
    });
    const entry = await db.entry.findFirstOrThrow({ where: { roomId: room.id } });
    const before = (await db.room.findUniqueOrThrow({ where: { id: room.id } })).version;

    const started = Date.now();
    const results = await Promise.all(
      users.map((user) => {
        // Each call reads the session synchronously at its start, in this order.
        currentUser.mockResolvedValueOnce(user);
        const fd = new FormData();
        for (const [k, v] of Object.entries({ entryId: entry.id, ...VALID })) fd.set(k, v);
        return submitSheet({}, fd);
      }),
    );
    const elapsed = Date.now() - started;

    expect(results).toEqual(Array(12).fill({ notice: "제출했습니다." }));
    expect((await db.entry.findUniqueOrThrow({ where: { id: entry.id } })).status).toBe("REVEALED");
    expect(await db.scoresheetRevision.count({ where: { scoresheet: { entryId: entry.id } } })).toBe(12);
    // 12 submits + exactly one reveal.
    expect((await db.room.findUniqueOrThrow({ where: { id: room.id } })).version).toBe(before + 13);
    expect(elapsed).toBeLessThan(5000);
  }, 20_000);
});
