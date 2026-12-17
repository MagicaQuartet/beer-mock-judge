/**
 * BJCP 2021 Beer Style Guidelines — category/style NUMBERS AND NAMES ONLY.
 *
 * Licensing: style naming and numbering may be used freely; full style
 * descriptions may NOT be reproduced. Never add description text here — link
 * to bjcp.org instead. See `.claude/pm/knowledge/domain/bjcp-licensing.md`.
 *
 * Source: https://www.bjcp.org/beer-styles/beer-style-guidelines/
 * (every code/name checked against that page's style links, 2026-10-18).
 * Note: 2021 has no 7C — Kellerbier is a 27A Historical Beer variant.
 *
 * Specialty sub-entries (e.g. "21B Specialty IPA: Black IPA", the 27A
 * Historical Beer variants) share their parent's code and are represented by
 * the parent entry only.
 */

export type BjcpStyle = {
  /** Style code, e.g. "21A". Used as the Style primary key. */
  id: string;
  categoryNumber: number;
  categoryName: string;
  name: string;
  sortOrder: number;
};

type CategoryDef = {
  number: number;
  name: string;
  styles: ReadonlyArray<readonly [letter: string, name: string]>;
};

const CATEGORIES: ReadonlyArray<CategoryDef> = [
  {
    number: 1,
    name: "Standard American Beer",
    styles: [
      ["A", "American Light Lager"],
      ["B", "American Lager"],
      ["C", "Cream Ale"],
      ["D", "American Wheat Beer"],
    ],
  },
  {
    number: 2,
    name: "International Lager",
    styles: [
      ["A", "International Pale Lager"],
      ["B", "International Amber Lager"],
      ["C", "International Dark Lager"],
    ],
  },
  {
    number: 3,
    name: "Czech Lager",
    styles: [
      ["A", "Czech Pale Lager"],
      ["B", "Czech Premium Pale Lager"],
      ["C", "Czech Amber Lager"],
      ["D", "Czech Dark Lager"],
    ],
  },
  {
    number: 4,
    name: "Pale Malty European Lager",
    styles: [
      ["A", "Munich Helles"],
      ["B", "Festbier"],
      ["C", "Helles Bock"],
    ],
  },
  {
    number: 5,
    name: "Pale Bitter European Beer",
    styles: [
      ["A", "German Leichtbier"],
      ["B", "Kölsch"],
      ["C", "German Helles Exportbier"],
      ["D", "German Pils"],
    ],
  },
  {
    number: 6,
    name: "Amber Malty European Lager",
    styles: [
      ["A", "Märzen"],
      ["B", "Rauchbier"],
      ["C", "Dunkles Bock"],
    ],
  },
  {
    number: 7,
    name: "Amber Bitter European Beer",
    styles: [
      ["A", "Vienna Lager"],
      ["B", "Altbier"],
    ],
  },
  {
    number: 8,
    name: "Dark European Lager",
    styles: [
      ["A", "Munich Dunkel"],
      ["B", "Schwarzbier"],
    ],
  },
  {
    number: 9,
    name: "Strong European Beer",
    styles: [
      ["A", "Doppelbock"],
      ["B", "Eisbock"],
      ["C", "Baltic Porter"],
    ],
  },
  {
    number: 10,
    name: "German Wheat Beer",
    styles: [
      ["A", "Weissbier"],
      ["B", "Dunkles Weissbier"],
      ["C", "Weizenbock"],
    ],
  },
  {
    number: 11,
    name: "British Bitter",
    styles: [
      ["A", "Ordinary Bitter"],
      ["B", "Best Bitter"],
      ["C", "Strong Bitter"],
    ],
  },
  {
    number: 12,
    name: "Pale Commonwealth Beer",
    styles: [
      ["A", "British Golden Ale"],
      ["B", "Australian Sparkling Ale"],
      ["C", "English IPA"],
    ],
  },
  {
    number: 13,
    name: "Brown British Beer",
    styles: [
      ["A", "Dark Mild"],
      ["B", "British Brown Ale"],
      ["C", "English Porter"],
    ],
  },
  {
    number: 14,
    name: "Scottish Ale",
    styles: [
      ["A", "Scottish Light"],
      ["B", "Scottish Heavy"],
      ["C", "Scottish Export"],
    ],
  },
  {
    number: 15,
    name: "Irish Beer",
    styles: [
      ["A", "Irish Red Ale"],
      ["B", "Irish Stout"],
      ["C", "Irish Extra Stout"],
    ],
  },
  {
    number: 16,
    name: "Dark British Beer",
    styles: [
      ["A", "Sweet Stout"],
      ["B", "Oatmeal Stout"],
      ["C", "Tropical Stout"],
      ["D", "Foreign Extra Stout"],
    ],
  },
  {
    number: 17,
    name: "Strong British Ale",
    styles: [
      ["A", "British Strong Ale"],
      ["B", "Old Ale"],
      ["C", "Wee Heavy"],
      ["D", "English Barleywine"],
    ],
  },
  {
    number: 18,
    name: "Pale American Ale",
    styles: [
      ["A", "Blonde Ale"],
      ["B", "American Pale Ale"],
    ],
  },
  {
    number: 19,
    name: "Amber and Brown American Beer",
    styles: [
      ["A", "American Amber Ale"],
      ["B", "California Common"],
      ["C", "American Brown Ale"],
    ],
  },
  {
    number: 20,
    name: "American Porter and Stout",
    styles: [
      ["A", "American Porter"],
      ["B", "American Stout"],
      ["C", "Imperial Stout"],
    ],
  },
  {
    number: 21,
    name: "IPA",
    styles: [
      ["A", "American IPA"],
      ["B", "Specialty IPA"],
      ["C", "Hazy IPA"],
    ],
  },
  {
    number: 22,
    name: "Strong American Ale",
    styles: [
      ["A", "Double IPA"],
      ["B", "American Strong Ale"],
      ["C", "American Barleywine"],
      ["D", "Wheatwine"],
    ],
  },
  {
    number: 23,
    name: "European Sour Ale",
    styles: [
      ["A", "Berliner Weisse"],
      ["B", "Flanders Red Ale"],
      ["C", "Oud Bruin"],
      ["D", "Lambic"],
      ["E", "Gueuze"],
      ["F", "Fruit Lambic"],
      ["G", "Gose"],
    ],
  },
  {
    number: 24,
    name: "Belgian Ale",
    styles: [
      ["A", "Witbier"],
      ["B", "Belgian Pale Ale"],
      ["C", "Bière de Garde"],
    ],
  },
  {
    number: 25,
    name: "Strong Belgian Ale",
    styles: [
      ["A", "Belgian Blond Ale"],
      ["B", "Saison"],
      ["C", "Belgian Golden Strong Ale"],
    ],
  },
  {
    number: 26,
    name: "Monastic Ale",
    styles: [
      ["A", "Belgian Single"],
      ["B", "Belgian Dubbel"],
      ["C", "Belgian Tripel"],
      ["D", "Belgian Dark Strong Ale"],
    ],
  },
  {
    number: 27,
    name: "Historical Beer",
    styles: [["A", "Historical Beer"]],
  },
  {
    number: 28,
    name: "American Wild Ale",
    styles: [
      ["A", "Brett Beer"],
      ["B", "Mixed-Fermentation Sour Beer"],
      ["C", "Wild Specialty Beer"],
      ["D", "Straight Sour Beer"],
    ],
  },
  {
    number: 29,
    name: "Fruit Beer",
    styles: [
      ["A", "Fruit Beer"],
      ["B", "Fruit and Spice Beer"],
      ["C", "Specialty Fruit Beer"],
      ["D", "Grape Ale"],
    ],
  },
  {
    number: 30,
    name: "Spiced Beer",
    styles: [
      ["A", "Spice, Herb, or Vegetable Beer"],
      ["B", "Autumn Seasonal Beer"],
      ["C", "Winter Seasonal Beer"],
      ["D", "Specialty Spice Beer"],
    ],
  },
  {
    number: 31,
    name: "Alternative Fermentables Beer",
    styles: [
      ["A", "Alternative Grain Beer"],
      ["B", "Alternative Sugar Beer"],
    ],
  },
  {
    number: 32,
    name: "Smoked Beer",
    styles: [
      ["A", "Classic Style Smoked Beer"],
      ["B", "Specialty Smoked Beer"],
    ],
  },
  {
    number: 33,
    name: "Wood Beer",
    styles: [
      ["A", "Wood-Aged Beer"],
      ["B", "Specialty Wood-Aged Beer"],
    ],
  },
  {
    number: 34,
    name: "Specialty Beer",
    styles: [
      ["A", "Commercial Specialty Beer"],
      ["B", "Mixed-Style Beer"],
      ["C", "Experimental Beer"],
    ],
  },
];

/** bjcp.org slug: strip diacritics, lowercase, non-alphanumerics → "-". */
export function styleSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export const BJCP_2021_STYLES: ReadonlyArray<BjcpStyle> = CATEGORIES.flatMap(
  (category) =>
    category.styles.map(([letter, name]) => ({
      id: `${category.number}${letter}`,
      categoryNumber: category.number,
      categoryName: category.name,
      name,
    })),
).map((style, index) => ({ ...style, sortOrder: index + 1 }));

export const BJCP_GUIDELINES_URL =
  "https://www.bjcp.org/beer-styles/beer-style-guidelines/";

/** Per-style page on bjcp.org, e.g. https://www.bjcp.org/style/2021/21/21A/american-ipa/ */
export function bjcpStyleUrl(style: {
  id: string;
  categoryNumber: number;
  categoryName: string;
  name: string;
}): string {
  // 27A exists on bjcp.org only as named variants; link the category page.
  if (style.id === "27A") {
    return `https://www.bjcp.org/style/2021/27/${styleSlug(style.categoryName)}/`;
  }
  return `https://www.bjcp.org/style/2021/${style.categoryNumber}/${style.id}/${styleSlug(style.name)}/`;
}

/**
 * The bjcp.org page for a style id ("21A"), for pages that hold only an
 * entry's style id and name (the critique block, #43). The table is seeded
 * from BJCP_2021_STYLES with every field re-applied, so the constant gives the
 * same category; an id it doesn't know links the guidelines index instead.
 */
export function bjcpStyleUrlForId(id: string): string {
  const style = BJCP_2021_STYLES.find((s) => s.id === id);
  return style ? bjcpStyleUrl(style) : BJCP_GUIDELINES_URL;
}

/** Display label, e.g. "21A American IPA". */
export function styleLabel(style: { id: string; name: string }): string {
  return `${style.id} ${style.name}`;
}
