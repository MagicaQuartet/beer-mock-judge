import { describe, expect, it } from "vitest";
import { contentOf, sameContent, SHEET_CONTENT_SELECT, type SheetContent } from "./sheet";

const sheet: SheetContent = {
  aromaScore: 8,
  aromaComment: "몰트",
  appearanceScore: 2,
  appearanceComment: "",
  flavorScore: 14,
  flavorComment: "",
  mouthfeelScore: 3,
  mouthfeelComment: "",
  overallScore: 7,
  overallComment: "",
  descriptors: "bready",
  total: 34,
};

describe("sheet content", () => {
  it("selects and picks exactly the content columns", () => {
    expect(Object.keys(SHEET_CONTENT_SELECT).sort()).toEqual(Object.keys(sheet).sort());
    expect(contentOf({ ...sheet, id: "x", submittedAt: null } as SheetContent)).toEqual(sheet);
  });

  it("compares scores, comments and descriptors, and tells blank (null) from 0", () => {
    expect(sameContent(sheet, { ...sheet })).toBe(true);
    expect(sameContent(sheet, { ...sheet, aromaComment: "다름" })).toBe(false);
    expect(sameContent(sheet, { ...sheet, flavorScore: 15 })).toBe(false);
    expect(sameContent(sheet, { ...sheet, descriptors: "" })).toBe(false);
    expect(sameContent({ ...sheet, overallScore: 0 }, { ...sheet, overallScore: null })).toBe(false);
  });
});
