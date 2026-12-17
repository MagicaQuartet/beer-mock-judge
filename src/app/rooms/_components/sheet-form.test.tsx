import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SheetState } from "@/lib/judging/validation";

// The sheet form in the states an action can return: per-field errors (each
// linked to its control), the alert summary, echoed values and the notice.
// SheetFormView takes the state directly, so no action has to run.

vi.mock("@/app/actions/judging", () => ({ saveOrSubmitSheet: vi.fn(), reviseSheet: vi.fn() }));
const { SheetFormView } = await import("./sheet-form");

const noop = () => {};
function render(state: SheetState, initial: Parameters<typeof SheetFormView>[0]["initial"] = { scores: {}, comments: {}, descriptors: [] }) {
  return renderToStaticMarkup(
    <SheetFormView entryId="e1" mode="draft" version="v1" initial={initial} state={state} action={noop} pending={false} />,
  );
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The text of the element with `id`. */
function textById(html: string, id: string): string {
  return html.match(new RegExp(`id="${escapeRe(id)}"[^>]*>([^<]*)<`))?.[1] ?? "";
}
/** The opening tag of the control (or fieldset) matched by `selector`. */
function tag(html: string, re: RegExp): string {
  const m = html.match(re);
  expect(m, String(re)).not.toBeNull();
  return m![0];
}
/** Every text an element's aria-describedby points at. */
function describedBy(html: string, openingTag: string): string[] {
  const ids = openingTag.match(/aria-describedby="([^"]*)"/)?.[1].split(" ") ?? [];
  return ids.map((id) => textById(html, id));
}

const ERRORS: SheetState = {
  fieldErrors: {
    aromaScore: "0~12 사이의 정수로 입력해 주세요.",
    flavorScore: "점수를 입력해 주세요.",
    overallComment: "코멘트는 1000자 이하여야 합니다.",
    descriptors: "목록에 있는 특징만 고를 수 있습니다.",
  },
  values: {
    aromaScore: "13",
    flavorScore: "",
    overallComment: "되돌려 받은 코멘트",
    descriptors: ["caramel", "skunk"],
  },
};

describe("SheetFormView error state", () => {
  it("announces the field errors with a role=alert summary", () => {
    const html = render(ERRORS);
    expect(html).toMatch(/<p role="alert"[^>]*>입력 내용을 확인해 주세요\.<\/p>/);
  });

  it.each([
    ["aromaScore", /<input[^>]*name="aromaScore"[^>]*>/, "0~12 사이의 정수로 입력해 주세요."],
    ["flavorScore", /<input[^>]*name="flavorScore"[^>]*>/, "점수를 입력해 주세요."],
    ["overallComment", /<textarea[^>]*name="overallComment"[^>]*>/, "코멘트는 1000자 이하여야 합니다."],
  ])("links the %s error to its control and marks it invalid", (_name, re, message) => {
    const html = render(ERRORS);
    const control = tag(html, re);
    expect(control).toContain('aria-invalid="true"');
    expect(describedBy(html, control)).toContain(message);
  });

  it("keeps the prompt linked next to a comment's error", () => {
    const html = render(ERRORS);
    expect(describedBy(html, tag(html, /<textarea[^>]*name="overallComment"[^>]*>/))).toEqual([
      "코멘트는 1000자 이하여야 합니다.",
      "이 맥주를 한 문장으로 소개한다면 어떻게 말할지, 양조자에게 가장 먼저 전하고 싶은 말을 적어 보세요.",
    ]);
  });

  it("links the descriptor group's error to the fieldset", () => {
    const html = render(ERRORS);
    const fieldset = tag(html, /<fieldset[^>]*aria-describedby="[^"]*"[^>]*>(?=<legend[^>]*>특징 표시)/);
    expect(describedBy(html, fieldset)).toEqual(["목록에 있는 특징만 고를 수 있습니다."]);
  });

  it("does not mark fields without an error", () => {
    const html = render(ERRORS);
    expect(tag(html, /<input[^>]*name="appearanceScore"[^>]*>/)).not.toContain("aria-invalid");
    expect(tag(html, /<fieldset[^>]*>(?=<legend[^>]*>향)/)).not.toContain("aria-describedby");
  });

  it("refills the fields from the echoed values, not the stored sheet", () => {
    const html = render(ERRORS, {
      scores: { aroma: 5, flavor: 10 },
      comments: { overall: "저장된 코멘트" },
      descriptors: ["bready"],
    });
    expect(tag(html, /<input[^>]*name="aromaScore"[^>]*>/)).toContain('value="13"');
    expect(tag(html, /<input[^>]*name="flavorScore"[^>]*>/)).toContain('value=""');
    expect(html).toContain(">되돌려 받은 코멘트</textarea>");
    expect(html).not.toContain("저장된 코멘트");
    expect(tag(html, /<input[^>]*value="caramel"[^>]*>/)).toContain("checked");
    expect(tag(html, /<input[^>]*value="skunk"[^>]*>/)).toContain("checked");
    expect(tag(html, /<input[^>]*value="bready"[^>]*>/)).not.toContain("checked");
  });
});

describe("SheetFormView other states", () => {
  it("shows the notice as a status message, with no alert", () => {
    const html = render({ notice: "임시 저장했습니다." });
    expect(html).toMatch(/<p role="status"[^>]*>임시 저장했습니다\.<\/p>/);
    expect(html).not.toContain('role="alert"');
  });

  it("renders a draft's blank (null) score as an empty field and a stored 0 as 0", () => {
    const html = render({}, { scores: { aroma: 0, flavor: null }, comments: {}, descriptors: [] });
    expect(tag(html, /<input[^>]*name="aromaScore"[^>]*>/)).toContain('value="0"');
    expect(tag(html, /<input[^>]*name="flavorScore"[^>]*>/)).toContain('value=""');
  });
});

describe("SheetFormView total preview", () => {
  /** The text of the 합계 미리보기 line, tags dropped. */
  function previewText(html: string): string {
    return tag(html, /<p[^>]*aria-live="polite"[^>]*>[\s\S]*?<\/p>/).replace(/<[^>]*>/g, "");
  }

  it("sums the stored scores and names their band", () => {
    const html = render({}, {
      scores: { aroma: 8, appearance: 2, flavor: 14, mouthfeel: 3, overall: 7 },
      comments: {},
      descriptors: [],
    });
    expect(previewText(html)).toBe("합계 미리보기: 34 / 50점 · 스타일을 잘 살렸지만 다듬을 곳이 있음");
  });

  it("shows - and no band while a score is blank", () => {
    const html = render({}, {
      scores: { aroma: 8, appearance: 2, flavor: null, mouthfeel: 3, overall: 7 },
      comments: {},
      descriptors: [],
    });
    expect(previewText(html)).toBe("합계 미리보기: -");
  });

  it("shows - for an echoed score out of range", () => {
    const html = render({
      values: { aromaScore: "13", appearanceScore: "2", flavorScore: "14", mouthfeelScore: "3", overallScore: "7" },
    });
    expect(previewText(html)).toBe("합계 미리보기: -");
  });
});
