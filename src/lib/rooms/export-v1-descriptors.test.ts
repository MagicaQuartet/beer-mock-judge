import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { createTestDb } from "@/test/sqlite";
import { asV1, contentWithTotal, fileEntry, fileSession, fileSheet, historyFile } from "@/test/history-file";
import { makeUser, seedTestStyles } from "@/test/rooms";

// The import and re-export mappers read descriptors against the FROZEN v1
// list (PR #37 round 2). Simulate the app retiring "cloying" from its live
// list: a v1 file holding it must still keep it through import and re-export.

vi.mock("@/lib/judging/guide", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/judging/guide")>();
  const live = actual.DESCRIPTOR_KEYS.filter((k) => k !== "cloying");
  return {
    ...actual,
    DESCRIPTOR_KEYS: live,
    parseDescriptors: (stored: string) => live.filter((k) => stored.split(",").includes(k)),
    joinDescriptors: (keys: readonly string[]) => live.filter((k) => keys.includes(k)).join(","),
  };
});

const { parseHistoryFile, storeHistoryImport } = await import("./import");
const { buildHistoryExport } = await import("./export");

let db: PrismaClient;
let cleanup: () => Promise<void>;
beforeAll(async () => {
  ({ db, cleanup } = await createTestDb());
  await seedTestStyles(db);
});
afterAll(() => cleanup());

it("a v1 key the live list no longer has survives import and re-export", async () => {
  const me = await makeUser(db, "me");
  const sheet = { ...fileSheet("me", true), content: { ...contentWithTotal(34), descriptors: ["bready", "cloying"] } };
  // A real version-1 file, through the v1 reader and fromV1 (PR #49).
  const v1 = asV1(historyFile([fileSession("r1", { entries: [fileEntry(1, [sheet])] })]));
  expect(v1.version).toBe(1);
  const parsed = parseHistoryFile(JSON.stringify(v1));
  if (!parsed.ok) throw new Error(parsed.error);
  await db.$transaction((tx) => storeHistoryImport(tx, me.id, parsed.data));
  expect((await db.archivedSheet.findFirstOrThrow()).descriptors).toBe("bready,cloying");
  const r = await buildHistoryExport(db, me.id);
  expect(r.ok && r.data.sessions[0].entries[0].sheets[0].content.descriptors).toEqual(["bready", "cloying"]);
});
