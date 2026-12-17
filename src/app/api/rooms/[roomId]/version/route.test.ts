import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRoom, makeUser, resetRooms, seedTestStyles } from "@/test/rooms";

// The polling endpoint: participant-only, never cached, { version, status } only.

const { testDb } = await vi.hoisted(async () => {
  const { createTestDb } = await import("@/test/sqlite");
  return { testDb: await createTestDb() };
});
const db = testDb.db;
vi.mock("@/lib/db", () => ({ db: testDb.db }));

const currentUser = vi.fn<() => Promise<{ id: string; username: string } | null>>();
vi.mock("@/lib/auth/session", () => ({ getCurrentUser: () => currentUser() }));

const { GET } = await import("./route");

beforeAll(() => seedTestStyles(db));
afterAll(() => testDb.cleanup());
beforeEach(async () => {
  await resetRooms(db);
  currentUser.mockResolvedValue(null);
});

async function get(roomId: string) {
  const res = await GET(new Request(`http://test/api/rooms/${roomId}/version`), {
    params: Promise.resolve({ roomId }),
  });
  return { status: res.status, cache: res.headers.get("Cache-Control"), body: await res.json() };
}

describe("GET /api/rooms/[roomId]/version", () => {
  it("returns only version and status to a participant, uncached", async () => {
    const head = await makeUser(db, "head");
    const room = await makeRoom(db, head.id, { entries: 1 });
    await db.room.update({ where: { id: room.id }, data: { version: 7 } });
    currentUser.mockResolvedValue(head);
    expect(await get(room.id)).toEqual({ status: 200, cache: "no-store", body: { version: 7, status: "LOBBY" } });
  });

  it("serves a judge too, including in a room whose head deleted their account", async () => {
    const head = await makeUser(db, "head");
    const judge = await makeUser(db, "judge");
    const room = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], inviteCode: null });
    currentUser.mockResolvedValue(judge);
    expect(await get(room.id)).toEqual({ status: 200, cache: "no-store", body: { version: 0, status: "JUDGING" } });
    await db.user.delete({ where: { id: head.id } });
    expect(await get(room.id)).toEqual({ status: 200, cache: "no-store", body: { version: 0, status: "JUDGING" } });
  });

  it("404s a logged-out caller, a non-participant and a missing room alike, uncached", async () => {
    const head = await makeUser(db, "head");
    const outsider = await makeUser(db, "outsider");
    const room = await makeRoom(db, head.id);
    const notFound = { status: 404, cache: "no-store", body: { error: "not found" } };

    expect(await get(room.id)).toEqual(notFound);
    currentUser.mockResolvedValue(outsider);
    expect(await get(room.id)).toEqual(notFound);
    expect(await get("missing")).toEqual(notFound);
    expect(await get("x".repeat(500))).toEqual(notFound);
  });
});
