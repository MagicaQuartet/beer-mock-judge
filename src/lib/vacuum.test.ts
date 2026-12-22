import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { deleteUserAccount } from "@/lib/rooms/account-deletion";
import { makeRoom, makeSheet, makeUser, seedTestStyles } from "@/test/rooms";
import { createTestDb } from "@/test/sqlite";
import {
  createVacuumScheduler,
  requestVacuum,
  VACUUM_MIN_GAP_MS,
  type VacuumDb,
  type VacuumResult,
  vacuumDatabase,
  vacuumErrorMessage,
  vacuumIdle,
} from "./vacuum";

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
afterEach(() => {
  vi.useRealTimers();
});

const freePages = async (client: PrismaClient) =>
  Number((await client.$queryRaw<{ freelist_count: bigint }[]>`PRAGMA freelist_count`)[0].freelist_count);

describe("vacuumDatabase", () => {
  it("removes what deletes and updates left in freed overflow pages, and keeps the live rows", async () => {
    const gone = marker("deleted");
    const replaced = marker("replaced");
    const kept = marker("kept");
    const current = marker("current");
    // Long values, so their bytes sit in overflow pages, which a delete puts on the free list as
    // they are. The in-page case (no free page at all) is the next test.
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
    expect(await freePages(db)).toBeGreaterThan(0);

    expect(await vacuumDatabase(db)).toEqual({ ok: true });

    const after = readFileSync(file);
    expect(values.filter((value) => after.includes(value))).toEqual([kept, current]);
    expect(await freePages(db)).toBe(0);
    const titles = await db.room.findMany({ select: { title: true } });
    expect(titles.map((room) => room.title).sort()).toEqual([kept, current].sort());
  });

  // An update to a shorter value frees part of a cell inside its page: no page goes on the free
  // list, so a cleanup gated on `PRAGMA freelist_count > 0` would skip it, and the deletion's
  // secure_delete zeroes only the cells it deletes, not this earlier slack.
  it("removes an earlier draft's text an update left inside a page (no free page), which the author's secure deletion leaves", async () => {
    const own = await createTestDb();
    try {
      const fresh = own.db;
      const ownFile = own.fileUrl.slice("file:".length);
      await seedTestStyles(fresh);
      const head = await makeUser(fresh, "head");
      const me = await makeUser(fresh, "me");
      const room = await makeRoom(fresh, head.id, { status: "JUDGING", judges: [me.id], entries: 1 });
      const entry = await fresh.entry.findFirstOrThrow({ where: { roomId: room.id }, select: { id: true } });
      // A 200-character draft starting with a marker, revised to "ok": the new, shorter cell goes at
      // the end of the old one's space, so the old value's start stays in the page.
      const draft = marker("draft");
      const sheet = await makeSheet(fresh, entry.id, me.id, { comment: draft + "x".repeat(200 - draft.length) });
      await fresh.scoresheet.update({ where: { id: sheet.id }, data: { aromaComment: "ok" } });

      expect(await deleteUserAccount(fresh, me.id)).toBe("overwritten");

      // Positive control: the deletion left it, and there is no free page.
      expect(await fresh.scoresheet.count()).toBe(0);
      expect(readFileSync(ownFile).includes(draft)).toBe(true);
      expect(await freePages(fresh)).toBe(0);

      expect(await vacuumDatabase(fresh)).toEqual({ ok: true });

      expect(readFileSync(ownFile).includes(draft)).toBe(false);
    } finally {
      await own.cleanup();
    }
  });

  it("returns SQLite's refusal instead of throwing (VACUUM can't run inside a transaction)", async () => {
    const result = await db.$transaction((tx) => vacuumDatabase(tx));
    expect(result.ok).toBe(false);
    expect(String(!result.ok && result.error)).toMatch(/cannot VACUUM from within a transaction/);
  });

  it("returns a failed VACUUM's error instead of throwing (a full disk)", async () => {
    const full = new Error("database or disk is full");
    const failing = { $executeRaw: () => Promise.reject(full) } as unknown as VacuumDb;
    expect(await vacuumDatabase(failing)).toEqual({ ok: false, error: full });
  });
});

describe("vacuumErrorMessage", () => {
  it("gives SQLite's own message on one line, from Prisma's meta when there is one", () => {
    const raw = Object.assign(new Error("\nInvalid `prisma.$executeRaw()` invocation:\n\nRaw query failed. Code: `13`. Message: `database or disk is full`"), {
      meta: { code: "13", message: "database or disk is full" },
    });
    expect(vacuumErrorMessage(raw)).toBe("database or disk is full");
    expect(vacuumErrorMessage(new Error("first line\n  second line."))).toBe("first line second line");
    expect(vacuumErrorMessage("text")).toBe("text");
  });
});

describe("createVacuumScheduler", () => {
  const handle = {} as VacuumDb;

  /** A scheduler on fake timers whose VACUUMs finish when the test says so. */
  function scheduler(minGapMs = 1_000) {
    vi.useFakeTimers();
    const runs: { db: VacuumDb; finish: (result: VacuumResult) => void }[] = [];
    const failures: unknown[] = [];
    const instance = createVacuumScheduler({
      minGapMs,
      onFailure: (error) => failures.push(error),
      vacuum: (db) => new Promise((resolve) => runs.push({ db, finish: resolve })),
    });
    return { instance, runs, failures };
  }

  it("runs one VACUUM at once for requests that come together, after the caller's turn", async () => {
    const { instance, runs } = scheduler();
    for (let i = 0; i < 10; i++) instance.request(handle);
    // Never on the caller's own turn.
    expect(runs).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toHaveLength(1);
    expect(runs[0].db).toBe(handle);
    runs[0].finish({ ok: true });
    await instance.idle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs).toHaveLength(1);
  });

  it("runs at most two for any number of deletions: the one running, then one for every request that came meanwhile", async () => {
    const { instance, runs } = scheduler();
    instance.request(handle);
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toHaveLength(1);
    // 50 deletions commit while it runs; it may have started before any of them.
    for (let i = 0; i < 50; i++) instance.request(handle);
    // Never two at once: nothing starts while it runs, however long it takes.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runs).toHaveLength(1);
    runs[0].finish({ ok: true });
    // The second starts once the gap after the first has passed.
    await vi.advanceTimersByTimeAsync(999);
    expect(runs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toHaveLength(2);
    // More while the second waits for its gap or runs: they join it, or get one more.
    runs[1].finish({ ok: true });
    await instance.idle();
    expect(runs).toHaveLength(2);
  });

  it("starts a run no sooner than minGapMs after the previous one ended, and requests while it waits join it", async () => {
    const { instance, runs } = scheduler(1_000);
    instance.request(handle);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(300);
    runs[0].finish({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    instance.request(handle);
    await vi.advanceTimersByTimeAsync(999);
    instance.request(handle);
    expect(runs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toHaveLength(2);
    runs[1].finish({ ok: true });
    await instance.idle();
    expect(runs).toHaveLength(2);
  });

  it("VACUUMs the handle of the latest request", async () => {
    const { instance, runs } = scheduler();
    const other = {} as VacuumDb;
    instance.request(handle);
    instance.request(other);
    await vi.advanceTimersByTimeAsync(0);
    expect(runs[0].db).toBe(other);
    runs[0].finish({ ok: true });
  });

  it("reports a failed VACUUM, and the next request runs it again", async () => {
    const { instance, runs, failures } = scheduler(1_000);
    const full = new Error("database or disk is full");
    instance.request(handle);
    await vi.advanceTimersByTimeAsync(0);
    runs[0].finish({ ok: false, error: full });
    await instance.idle();
    expect(failures).toEqual([full]);
    instance.request(handle);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toHaveLength(2);
    runs[1].finish({ ok: true });
    await instance.idle();
    expect(failures).toEqual([full]);
  });

  it("never throws or stalls: a VACUUM that rejects is a failure, and a logger that throws is ignored", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const instance = createVacuumScheduler({
      minGapMs: 0,
      onFailure: () => {
        throw new Error("logger broke");
      },
      vacuum: () => {
        calls++;
        return Promise.reject(new Error("engine gone"));
      },
    });
    expect(() => instance.request(handle)).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    await instance.idle();
    instance.request(handle);
    await vi.advanceTimersByTimeAsync(0);
    await instance.idle();
    expect(calls).toBe(2);
  });

  it("is idle at once when nothing was asked for", async () => {
    const { instance } = scheduler();
    await expect(instance.idle()).resolves.toBeUndefined();
  });
});

// The app's instance, as the account-deletion action uses it (after the response, `after()`).
describe("requestVacuum", () => {
  it("VACUUMs the database it was given, after the caller's turn", async () => {
    const leftover = marker("leftover");
    const head = await makeUser(db, marker("head"));
    const room = await makeRoom(db, head.id, { title: "가".repeat(3000) + leftover, inviteCode: null });
    await db.room.deleteMany({ where: { id: room.id } });
    expect(readFileSync(file).includes(leftover)).toBe(true);

    requestVacuum(db);
    expect(readFileSync(file).includes(leftover)).toBe(true);
    await vacuumIdle();

    expect(readFileSync(file).includes(leftover)).toBe(false);
  });

  it("logs a failed VACUUM with SQLite's message only, and waits VACUUM_MIN_GAP_MS after the previous run", async () => {
    vi.useFakeTimers();
    const failing = {
      $executeRaw: vi.fn(() =>
        Promise.reject(Object.assign(new Error("Raw query failed. Code: `13`. Message: `database or disk is full`"), { meta: { code: "13", message: "database or disk is full" } })),
      ),
    } as unknown as VacuumDb;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      requestVacuum(failing);
      // The test before ran one moments ago: this one waits for the gap.
      await vi.advanceTimersByTimeAsync(0);
      expect(failing.$executeRaw).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(VACUUM_MIN_GAP_MS);
      await vacuumIdle();
      expect(failing.$executeRaw).toHaveBeenCalledTimes(1);
      expect(logged.mock.calls).toEqual([
        [
          "VACUUM after an account deletion failed; the next account deletion (or the standalone server's next start) retries it: database or disk is full",
        ],
      ]);
    } finally {
      logged.mockRestore();
    }
  });
});
