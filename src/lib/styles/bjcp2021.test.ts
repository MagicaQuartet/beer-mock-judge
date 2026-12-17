import { describe, expect, it } from "vitest";
import { BJCP_2021_STYLES, bjcpStyleUrl, bjcpStyleUrlForId, styleLabel, styleSlug } from "@/lib/styles/bjcp2021";

describe("BJCP_2021_STYLES", () => {
  it("covers categories 1 through 34", () => {
    const categories = new Set(BJCP_2021_STYLES.map((s) => s.categoryNumber));
    expect([...categories]).toEqual(Array.from({ length: 34 }, (_, i) => i + 1));
  });

  it("has 108 styles with unique ids and contiguous sortOrder", () => {
    expect(BJCP_2021_STYLES).toHaveLength(108);
    expect(new Set(BJCP_2021_STYLES.map((s) => s.id)).size).toBe(108);
    expect(BJCP_2021_STYLES.map((s) => s.sortOrder)).toEqual(
      Array.from({ length: 108 }, (_, i) => i + 1),
    );
  });

  it("ids are the category number followed by a letter", () => {
    for (const style of BJCP_2021_STYLES) {
      expect(style.id).toMatch(new RegExp(`^${style.categoryNumber}[A-G]$`));
    }
  });

  it("matches known 2021 entries", () => {
    const byId = new Map(BJCP_2021_STYLES.map((s) => [s.id, s]));
    expect(byId.get("21A")?.name).toBe("American IPA");
    expect(byId.get("21C")?.name).toBe("Hazy IPA");
    expect(byId.get("5B")?.name).toBe("Kölsch");
    expect(byId.get("34C")?.name).toBe("Experimental Beer");
    // 2021 moved Kellerbier to 27A Historical Beer; there is no 7C.
    expect(byId.has("7C")).toBe(false);
  });

  it("carries only numbers and names (no description text)", () => {
    for (const style of BJCP_2021_STYLES) {
      expect(Object.keys(style).sort()).toEqual(
        ["categoryName", "categoryNumber", "id", "name", "sortOrder"],
      );
    }
  });
});

describe("bjcp.org links", () => {
  it("slugifies names like bjcp.org", () => {
    expect(styleSlug("Kölsch")).toBe("kolsch");
    expect(styleSlug("Bière de Garde")).toBe("biere-de-garde");
    expect(styleSlug("Spice, Herb, or Vegetable Beer")).toBe("spice-herb-or-vegetable-beer");
  });

  it("builds per-style URLs", () => {
    const ipa = BJCP_2021_STYLES.find((s) => s.id === "21A")!;
    expect(bjcpStyleUrl(ipa)).toBe("https://www.bjcp.org/style/2021/21/21A/american-ipa/");
  });

  it("links 27A to the Historical Beer category page", () => {
    const hist = BJCP_2021_STYLES.find((s) => s.id === "27A")!;
    expect(bjcpStyleUrl(hist)).toBe("https://www.bjcp.org/style/2021/27/historical-beer/");
  });

  it("links a style by id alone, and an unknown id to the guidelines index (#43)", () => {
    expect(bjcpStyleUrlForId("21A")).toBe("https://www.bjcp.org/style/2021/21/21A/american-ipa/");
    expect(bjcpStyleUrlForId("27A")).toBe("https://www.bjcp.org/style/2021/27/historical-beer/");
    expect(bjcpStyleUrlForId("7C")).toBe("https://www.bjcp.org/beer-styles/beer-style-guidelines/");
  });

  it("labels styles as code + name", () => {
    expect(styleLabel({ id: "21A", name: "American IPA" })).toBe("21A American IPA");
  });
});
