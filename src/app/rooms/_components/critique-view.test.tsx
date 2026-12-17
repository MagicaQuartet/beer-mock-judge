import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CritiqueNotes } from "@/lib/judging/critique";
import type { CritiqueView, SheetCritiques } from "@/lib/rooms/view";

// CritiqueBlock builds the critique form's props (#43). The form's `version`
// is its remount key: it must follow the viewer's own stored critique only,
// so a polling refresh (another author's save, a new item) keeps half-typed
// text, and a save or clear of their own picks up the stored notes. The form
// is stubbed to record what it was given.

const formProps = vi.hoisted(() => [] as { sheetId: string; initial: CritiqueNotes | null; version: string }[]);
vi.mock("@/app/rooms/_components/critique-form", () => ({
  CritiqueForm: (props: (typeof formProps)[number]) => {
    formProps.push(props);
    return null;
  },
}));
const { CritiqueBlock } = await import("./critique-view");

const EMPTY: CritiqueNotes = {
  aromaNote: "",
  appearanceNote: "",
  flavorNote: "",
  mouthfeelNote: "",
  overallNote: "",
  generalNote: "",
};
const critique = (author: string, isMine: boolean, at: number, notes: Partial<CritiqueNotes> = {}): CritiqueView => ({
  author,
  isMine,
  updatedAt: new Date(at),
  notes: { ...EMPTY, ...notes },
});

/** The props CritiqueBlock gave the form for `critiques`. */
function propsFor(critiques: SheetCritiques) {
  formProps.length = 0;
  renderToStaticMarkup(<CritiqueBlock critiques={critiques} />);
  expect(formProps).toHaveLength(1);
  return formProps[0];
}

beforeEach(() => {
  formProps.length = 0;
});

describe("CritiqueBlock form props", () => {
  const mine = critique("judge", true, 1_700_000_000_000, { aromaNote: "내 메모" });

  it("prefills the viewer's own critique, keyed by its updatedAt", () => {
    const props = propsFor({ sheetId: "s1", items: [mine] });
    expect(props).toEqual({ sheetId: "s1", initial: mine.notes, version: String(mine.updatedAt.getTime()) });
  });

  it("keeps the version when another author's critique arrives (a polling refresh)", () => {
    const before = propsFor({ sheetId: "s1", items: [mine] });
    const after = propsFor({ sheetId: "s1", items: [mine, critique("head", false, 1_800_000_000_000, { generalNote: "새 글" })] });
    expect(after.version).toBe(before.version);
    expect(after.initial).toEqual(mine.notes);
  });

  it("changes the version when the viewer's own critique changes, and uses a fixed one with none", () => {
    const before = propsFor({ sheetId: "s1", items: [mine] });
    const saved = propsFor({ sheetId: "s1", items: [{ ...mine, updatedAt: new Date(1_700_000_000_001) }] });
    expect(saved.version).not.toBe(before.version);
    const none = propsFor({ sheetId: "s1", items: [critique("head", false, 1_800_000_000_000)] });
    expect(none).toEqual({ sheetId: "s1", initial: null, version: "new" });
  });

  it("with no sheet to post to (an archive's, #47), lists the critiques with no form", () => {
    const html = renderToStaticMarkup(<CritiqueBlock critiques={{ sheetId: null, items: [mine] }} />);
    expect(formProps).toHaveLength(0);
    expect(html).toContain("내 메모");
    expect(html).not.toContain("첨삭 쓰기");
    expect(renderToStaticMarkup(<CritiqueBlock critiques={{ sheetId: null, items: [] }} />)).toContain("첨삭이 없습니다.");
    expect(renderToStaticMarkup(<CritiqueBlock critiques={{ sheetId: "s1", items: [] }} />)).toContain("아직 첨삭이 없습니다.");
  });
});
