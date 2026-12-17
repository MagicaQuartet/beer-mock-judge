import { describe, expect, it } from "vitest";
import { BJCP_2021_STYLES } from "@/lib/styles/bjcp2021";
import { styleOptionGroups } from "@/lib/styles/db";
import { searchStyleGroups } from "@/lib/styles/search";

// The picker's groups, built by the room page's own helper from the seeded styles.
const GROUPS = styleOptionGroups(BJCP_2021_STYLES);

const ids = (query: string, keepId?: string) =>
  searchStyleGroups(GROUPS, query, keepId).groups.flatMap((g) => g.styles.map((s) => s.id));
const groupNumbers = (query: string, keepId?: string) =>
  searchStyleGroups(GROUPS, query, keepId).groups.map((g) => g.number);

describe("searchStyleGroups", () => {
  it("shows every style and group for an empty or whitespace-only query", () => {
    for (const query of ["", "   ", "\t \n"]) {
      const result = searchStyleGroups(GROUPS, query);
      expect(result.active, JSON.stringify(query)).toBe(false);
      expect(result.groups).toEqual(GROUPS);
      expect(result.matches).toBe(108);
    }
    expect(GROUPS).toHaveLength(34);
  });

  it('"ipa" matches the IPAs by name and all of category 21 ("IPA")', () => {
    const result = searchStyleGroups(GROUPS, "ipa");
    expect(result.active).toBe(true);
    expect(ids("ipa")).toEqual(["12C", "21A", "21B", "21C", "22A"]);
    expect(result.matches).toBe(5);
    expect(groupNumbers("ipa")).toEqual([12, 21, 22]);
  });

  it('"21a" matches exactly 21A', () => {
    expect(ids("21a")).toEqual(["21A"]);
    expect(groupNumbers("21a")).toEqual([21]);
  });

  it("is case-insensitive, trims, and ignores token order and repeated whitespace", () => {
    for (const query of ["IPA", "  Ipa ", "iPa"]) expect(ids(query), query).toEqual(ids("ipa"));
    expect(ids("21A")).toEqual(["21A"]);
    expect(ids("  stout   american ")).toEqual(ids("american stout"));
  });

  it('"american stout" matches all of category 20 through its name, "American Porter and Stout"', () => {
    expect(ids("american stout")).toEqual(["20A", "20B", "20C"]);
  });

  it('"dark lager" matches styles by name and category 8 through its name, "Dark European Lager"', () => {
    expect(ids("dark lager")).toEqual(["2C", "3D", "8A", "8B"]);
  });

  it("requires every token: a token no matching style has empties the result", () => {
    expect(ids("stout")).toContain("20B");
    expect(ids("ipa")).toContain("21A");
    expect(ids("ipa stout")).toEqual([]);
  });

  it("matches a token against the category number", () => {
    expect(ids("21")).toEqual(["21A", "21B", "21C"]);
  });

  it("shows nothing for a query no style matches", () => {
    const result = searchStyleGroups(GROUPS, "zzz");
    expect(result).toEqual({ active: true, groups: [], matches: 0 });
  });

  it("ignores diacritics, so a phone keyboard finds Kölsch, Märzen and Bière de Garde", () => {
    expect(ids("kolsch")).toEqual(["5B"]);
    expect(ids("Kölsch")).toEqual(["5B"]);
    expect(ids("marzen")).toEqual(["6A"]);
    expect(ids("biere de garde")).toEqual(["24C"]);
  });

  it("ignores invisible characters pasted into a query, but still splits on tabs and newlines", () => {
    const zwsp = String.fromCodePoint(0x200b);
    const softHyphen = String.fromCodePoint(0xad);
    expect(ids(`ipa${zwsp}`)).toEqual(ids("ipa"));
    expect(ids(`i${softHyphen}pa`)).toEqual(ids("ipa"));
    expect(ids(`21${zwsp}a`)).toEqual(["21A"]);
    // One character per stripped class, so no class hides behind another:
    // U+3164 is only Default_Ignorable (and folds to U+1160, also only that),
    // U+FFF9 only Cf, and U+2800 (braille blank) is in neither.
    for (const cp of [0x3164, 0xfff9, 0x2800]) {
      expect(ids(`ipa${String.fromCodePoint(cp)}`), cp.toString(16)).toEqual(ids("ipa"));
    }
    const tab = String.fromCodePoint(0x9);
    const newline = String.fromCodePoint(0xa);
    expect(ids(`american${tab}stout`)).toEqual(["20A", "20B", "20C"]);
    expect(ids(`dark${newline}lager`)).toEqual(ids("dark lager"));
  });

  it("keeps each group's name and number and its styles' names, and nothing else", () => {
    const [group] = searchStyleGroups(GROUPS, "21a").groups;
    expect(group).toEqual({ number: 21, name: "IPA", styles: [{ id: "21A", name: "American IPA" }] });
  });

  describe("the kept selection", () => {
    it("stays in its own group, in place, when it doesn't match, and isn't counted", () => {
      const result = searchStyleGroups(GROUPS, "american stout", "21A");
      expect(ids("american stout", "21A")).toEqual(["20A", "20B", "20C", "21A"]);
      expect(result.groups.map((g) => [g.number, g.name])).toEqual([
        [20, "American Porter and Stout"],
        [21, "IPA"],
      ]);
      expect(result.matches).toBe(3);
    });

    it("keeps its guideline position between matching styles of its group", () => {
      // "hazy" matches only 21C; the kept 21A comes before it, as in the guide.
      expect(ids("hazy", "21A")).toEqual(["21A", "21C"]);
    });

    it("is the only style shown when nothing matches, with no match counted", () => {
      const result = searchStyleGroups(GROUPS, "zzz", "5B");
      expect(result.groups).toEqual([{ number: 5, name: "Pale Bitter European Beer", styles: [{ id: "5B", name: "Kölsch" }] }]);
      expect(result.matches).toBe(0);
    });

    it("is listed once, and counted, when it matches", () => {
      expect(ids("ipa", "21A")).toEqual(ids("ipa"));
      expect(searchStyleGroups(GROUPS, "ipa", "21A").matches).toBe(5);
    });

    it("adds nothing when no style is selected or the id is unknown", () => {
      expect(ids("zzz", "")).toEqual([]);
      expect(ids("zzz", "99Z")).toEqual([]);
    });
  });
});
