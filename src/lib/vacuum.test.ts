import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { makeRoom, makeUser } from "@/test/rooms";
import { createTestDb } from "@/test/sqlite";
import { vacuumDatabase } from "./vacuum";

// #93: what a plain delete or an update leaves in the file's free space, and VACUUM removing it.

const marker = (label: string) => `${label}${randomBytes(8).toString("hex")}`;

let db: PrismaClient;
let file: string;
let cleanup: () => Promise<void>;

beforeAll(async () => {
  let fileUrl: string;
  ({ db, fileUrl, cleanup } = await createTestDb());
  file = fileUrl.slice("file:".length);
});
afterAll(() => cleanup());

describe("vacuumDatabase", () => {
  it("removes what deletes and updates left in the file's free space, and keeps the live rows", async () => {
    const gone = marker("deleted");
    const replaced = marker("replaced");
    const kept = marker("kept");
    const current = marker("current");
    // Long values, so their bytes sit in overflow pages, which a delete puts on the free list as
    // they are: a deterministic leftover. (Bytes freed inside a page may or may not survive: SQLite
    // zeroes a page's gap when it defragments it.)
    const long = (value: string) => "가".repeat(3000) + value;
    const head = await makeUser(db, marker("head"));
    const deleted = await makeRoom(db, head.id, { title: long(gone), inviteCode: null });
    const updated = await makeRoom(db, head.id, { title: long(replaced), inviteCode: null });
    await makeRoom(db, head.id, { title: kept, inviteCode: null });
    // Without secure_delete, as every write but an account deletion runs: the old bytes stay.
    await db.room.deleteMany({ where: { id: deleted.id } });
    await db.room.update({ where: { id: updated.id }, data: { title: current } });
    const values = [gone, replaced, kept, current];
    const before = readFileSync(file);
    expect(values.filter((value) => before.includes(value))).toEqual(values);

    expect(await vacuumDatabase(db)).toEqual({ ok: true });

    const after = readFileSync(file);
    expect(values.filter((value) => after.includes(value))).toEqual([kept, current]);
    const titles = await db.room.findMany({ select: { title: true } });
    expect(titles.map((room) => room.title).sort()).toEqual([kept, current].sort());
  });

  it("returns SQLite's refusal instead of throwing (VACUUM can't run inside a transaction)", async () => {
    const result = await db.$transaction((tx) => vacuumDatabase(tx));
    expect(result.ok).toBe(false);
    expect(String(!result.ok && result.error)).toMatch(/cannot VACUUM from within a transaction/);
  });

  it("returns a failed VACUUM's error instead of throwing (a full disk)", async () => {
    const full = new Error("database or disk is full");
    const failing = { $executeRaw: () => Promise.reject(full) } as unknown as Pick<PrismaClient, "$executeRaw">;
    expect(await vacuumDatabase(failing)).toEqual({ ok: false, error: full });
  });
});
