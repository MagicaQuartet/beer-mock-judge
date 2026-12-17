import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CritiqueNotes, CritiqueState } from "@/lib/judging/critique";

// The critique form (#43) in the states saveCritique can return: a per-field
// error (linked to its control), the alert summary, the form-level error with
// the echoed input, and the notice. CritiqueFormView takes the state directly.

vi.mock("@/app/actions/judging", () => ({ saveCritique: vi.fn() }));
const { CritiqueFormView } = await import("./critique-form");

const noop = () => {};
const STORED: CritiqueNotes = {
  aromaNote: "저장된 향 메모",
  appearanceNote: "",
  flavorNote: "",
  mouthfeelNote: "",
  overallNote: "",
  generalNote: "저장된 총평",
};
function render(state: CritiqueState, initial: CritiqueNotes | null = STORED) {
  return renderToStaticMarkup(
    <CritiqueFormView sheetId="s1" initial={initial} version="v1" state={state} action={noop} pending={false} />,
  );
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function textById(html: string, id: string): string {
  return html.match(new RegExp(`id="${escapeRe(id)}"[^>]*>([^<]*)<`))?.[1] ?? "";
}
function textarea(html: string, name: string): string {
  const m = html.match(new RegExp(`<textarea[^>]*name="${name}"[^>]*>([^<]*)</textarea>`));
  expect(m, name).not.toBeNull();
  return m![0];
}
const valueOf = (html: string, name: string) => textarea(html, name).replace(/^<textarea[^>]*>|<\/textarea>$/g, "");

describe("CritiqueFormView", () => {
  it("posts the sheet id and six notes, prefilled with the stored critique", () => {
    const html = render({});
    expect(html).toContain('<input type="hidden" name="sheetId" value="s1"/>');
    expect(valueOf(html, "aromaNote")).toBe("저장된 향 메모");
    expect(valueOf(html, "flavorNote")).toBe("");
    expect(valueOf(html, "generalNote")).toBe("저장된 총평");
    for (const label of ["향", "외관", "맛", "입안 느낌", "전체 인상", "총평"]) {
      expect(html).toContain(`<span class="text-sm font-medium">${label}</span>`);
    }
    expect(html).toContain("모든 칸을 비우고 저장하면 내 첨삭이 지워집니다.");
    // Beside the clear line, that a downloaded file keeps the old text (PR #49).
    expect(html).toContain(
      "방이 완료되면 이 방 참가자는 내 아이디와 첨삭이 담긴 기록 파일을 내려받을 수 있습니다. 참가자가 이미 내려받은 파일 속 첨삭은 나중에 고치거나 지워도 바뀌지 않습니다.",
    );
    expect(html).toMatch(/<button type="submit"[^>]*>첨삭 저장<\/button>/);
    expect(html).not.toContain('role="alert"');
  });

  it("starts empty without a stored critique", () => {
    const html = render({}, null);
    for (const name of ["aromaNote", "generalNote"]) expect(valueOf(html, name)).toBe("");
  });

  it("links the general note's own hint to its textarea", () => {
    const html = render({});
    const ids = textarea(html, "generalNote").match(/aria-describedby="([^"]*)"/)![1].split(" ");
    expect(ids.map((id) => textById(html, id))).toContain(
      "채점표 전체를 두고 작성자에게 가장 먼저 전하고 싶은 말을 적어 보세요.",
    );
  });

  it("shows a field error on its control, announces it, and refills every note from the echo", () => {
    const state: CritiqueState = {
      fieldErrors: { flavorNote: "첨삭은 항목마다 1000자 이하여야 합니다." },
      values: { ...STORED, aromaNote: "고친 향 메모", flavorNote: "너무 긴 메모", generalNote: "" },
    };
    const html = render(state);
    expect(html).toMatch(/<p role="alert"[^>]*>입력 내용을 확인해 주세요\.<\/p>/);
    const flavor = textarea(html, "flavorNote");
    expect(flavor).toContain('aria-invalid="true"');
    const ids = flavor.match(/aria-describedby="([^"]*)"/)![1].split(" ");
    expect(ids.map((id) => textById(html, id))).toContain("첨삭은 항목마다 1000자 이하여야 합니다.");
    // The echo wins over the stored critique, an emptied note included.
    expect(valueOf(html, "aromaNote")).toBe("고친 향 메모");
    expect(valueOf(html, "flavorNote")).toBe("너무 긴 메모");
    expect(valueOf(html, "generalNote")).toBe("");
  });

  it("shows a form-level error (guard or busy) with the input kept", () => {
    const html = render({
      error: "종료된 방이거나 아직 첨삭할 수 없는 채점표입니다. 화면을 새로고침해 주세요.",
      values: { ...STORED, overallNote: "지우면 안 되는 메모" },
    });
    expect(html).toMatch(/<p role="alert"[^>]*>종료된 방이거나 아직 첨삭할 수 없는 채점표입니다\./);
    expect(valueOf(html, "overallNote")).toBe("지우면 안 되는 메모");
  });

  it("shows the notice as a status", () => {
    const html = render({ notice: "첨삭을 저장했습니다." });
    expect(html).toMatch(/<p role="status"[^>]*>첨삭을 저장했습니다\.<\/p>/);
  });
});

// The fields' remount key. Static renders don't show keys, so a wrapper calls
// CritiqueFormView during its own render (the hooks run in the wrapper) and
// keeps the element tree. React 19 resets a form after every action; the key
// decides when the textareas remount with new default values.
type Tree = { key?: string | null; props?: { name?: string; children?: unknown } };
function fieldsKey(version: string, state: CritiqueState = {}): string | null {
  let tree: unknown = null;
  function Capture() {
    tree = CritiqueFormView({ sheetId: "s1", initial: STORED, version, state, action: noop, pending: false });
    return null;
  }
  renderToStaticMarkup(<Capture />);
  const children = (node: unknown): unknown[] => {
    const c = (node as Tree)?.props?.children;
    return (Array.isArray(c) ? c : [c]).flat(Infinity);
  };
  // The keyed element whose children are the note textareas.
  const find = (node: unknown): string | null => {
    if (!node || typeof node !== "object") return null;
    const el = node as Tree;
    if (el.key != null && children(el).some((c) => (c as Tree)?.props?.name === "aromaNote")) return el.key;
    for (const child of children(el)) {
      const found = find(child);
      if (found !== null) return found;
    }
    return null;
  };
  return find(tree);
}

describe("CritiqueFormView remount key", () => {
  it("stays the same across a refresh with the same stored critique, so typed text survives", () => {
    expect(fieldsKey("v1")).not.toBeNull();
    expect(fieldsKey("v1")).toBe(fieldsKey("v1"));
  });

  it("changes with the stored critique's version, so a save or clear shows the stored notes", () => {
    expect(fieldsKey("v2")).not.toBe(fieldsKey("v1"));
  });

  it("changes with the echoed input of a failed save", () => {
    const echoed: CritiqueState = { error: "x", values: { ...STORED, aromaNote: "고친 메모" } };
    expect(fieldsKey("v1", echoed)).not.toBe(fieldsKey("v1"));
  });
});
