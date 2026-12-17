// Style reference access. Lib functions take an injected handle (see
// .claude/pm/knowledge/invariants/db.md) so they can be tested against real
// SQLite; callers pass the `@/lib/db` singleton (or a seed-script client).
import type { PrismaClient } from "@/generated/prisma/client";
import { BJCP_2021_STYLES, type BjcpStyle } from "@/lib/styles/bjcp2021";
import type { StyleOptionGroup } from "@/lib/styles/search";

/** Style table access; the singleton and an interactive-transaction `tx` both fit. */
export type StyleDb = Pick<PrismaClient, "style">;

/** A client that can open the seed's interactive transaction. */
export type StyleSeedDb = Pick<PrismaClient, "$transaction">;

/**
 * Idempotently upserts the style reference (default: BJCP 2021) in ONE
 * transaction: a failure partway leaves the table as it was. Every field of
 * an existing row is re-applied; rows missing from `styles` are never
 * deleted. Returns the count.
 */
export async function seedStyles(
  db: StyleSeedDb,
  styles: ReadonlyArray<BjcpStyle> = BJCP_2021_STYLES,
): Promise<number> {
  await db.$transaction(
    async (tx) => {
      for (const { id, ...fields } of styles) {
        await tx.style.upsert({
          where: { id },
          create: { id, ...fields },
          update: fields,
        });
      }
    },
    { timeout: 30_000 },
  );
  return styles.length;
}

/** All seeded styles in guideline order. */
export function listStyles(db: StyleDb): Promise<BjcpStyle[]> {
  return db.style.findMany({ orderBy: { sortOrder: "asc" } });
}

export type StyleCategory = {
  number: number;
  name: string;
  styles: BjcpStyle[];
};

/** Groups styles (already in guideline order) by category, keeping order. */
export function groupByCategory(styles: ReadonlyArray<BjcpStyle>): StyleCategory[] {
  const categories: StyleCategory[] = [];
  for (const style of styles) {
    const last = categories.at(-1);
    if (last && last.number === style.categoryNumber) {
      last.styles.push(style);
    } else {
      categories.push({ number: style.categoryNumber, name: style.categoryName, styles: [style] });
    }
  }
  return categories;
}

/**
 * The entry form's style picker groups (#53): the categories with only each
 * style's code and name, since the picker is a client component and its props
 * reach the browser.
 */
export function styleOptionGroups(styles: ReadonlyArray<BjcpStyle>): StyleOptionGroup[] {
  return groupByCategory(styles).map((category) => ({
    number: category.number,
    name: category.name,
    styles: category.styles.map((style) => ({ id: style.id, name: style.name })),
  }));
}
