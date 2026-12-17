import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { BJCP_2021_STYLES } from "@/lib/styles/bjcp2021";
import { groupByCategory, listStyles, seedStyles } from "@/lib/styles/db";
import { createTestDb } from "@/test/sqlite";

describe("seedStyles / listStyles (real SQLite)", () => {
  let db: PrismaClient;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ db, cleanup } = await createTestDb());
  });
  afterEach(async () => {
    await cleanup();
  });

  it("starts empty after migrations", async () => {
    expect(await listStyles(db)).toEqual([]);
  });

  it("seeds all 108 styles, in guideline order", async () => {
    expect(await seedStyles(db)).toBe(108);
    const styles = await listStyles(db);
    expect(styles).toHaveLength(108);
    expect(styles).toEqual(BJCP_2021_STYLES);
  });

  it("is idempotent and restores edited rows", async () => {
    await seedStyles(db);
    await db.style.update({ where: { id: "21A" }, data: { name: "Edited" } });
    await seedStyles(db);
    expect(await db.style.count()).toBe(108);
    expect((await db.style.findUnique({ where: { id: "21A" } }))?.name).toBe("American IPA");
  });

  // A required field set to null makes the upsert after 50 good ones throw.
  const failingStyles = [
    ...BJCP_2021_STYLES.slice(0, 50),
    { ...BJCP_2021_STYLES[50], name: null as unknown as string },
  ];

  it("is atomic: a failure partway leaves a fresh DB empty", async () => {
    await expect(seedStyles(db, failingStyles)).rejects.toThrow();
    expect(await db.style.count()).toBe(0);
  });

  it("is atomic: a failed re-seed leaves the previous state unchanged", async () => {
    await seedStyles(db);
    await db.style.update({ where: { id: "1A" }, data: { name: "Edited" } });
    await expect(seedStyles(db, failingStyles)).rejects.toThrow();
    expect(await db.style.count()).toBe(108);
    expect((await db.style.findUnique({ where: { id: "1A" } }))?.name).toBe("Edited");
  });

  it("never deletes styles missing from the list", async () => {
    await seedStyles(db);
    await seedStyles(db, BJCP_2021_STYLES.slice(1));
    expect(await db.style.count()).toBe(108);
  });

  it("listStyles accepts an interactive-transaction client", async () => {
    await seedStyles(db);
    const styles = await db.$transaction((tx) => listStyles(tx));
    expect(styles).toHaveLength(108);
  });
});

describe("groupByCategory", () => {
  it("groups the reference into 34 ordered categories", () => {
    const categories = groupByCategory(BJCP_2021_STYLES);
    expect(categories.map((c) => c.number)).toEqual(Array.from({ length: 34 }, (_, i) => i + 1));
    expect(categories.flatMap((c) => c.styles)).toEqual(BJCP_2021_STYLES);
    expect(categories[20]).toMatchObject({ number: 21, name: "IPA" });
  });

  it("returns no categories for no styles", () => {
    expect(groupByCategory([])).toEqual([]);
  });
});
