import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { EntryState } from "@/lib/rooms/validation";
import { BJCP_2021_STYLES } from "@/lib/styles/bjcp2021";
import { styleOptionGroups } from "@/lib/styles/db";

// The entry form and its style picker (#53) as static renders. EntryFormView
// takes the action state and StylePickerView the search and selection, so the
// states a DOM would reach by typing are rendered from props here. The
// wrappers' state (StylePicker, the result counter) is pinned with mocked
// hooks in style-picker-wiring.test.tsx.

vi.mock("@/app/actions/rooms", () => ({ addEntry: vi.fn(), updateEntry: vi.fn() }));
const { EntryFormView } = await import("./entry-form");
const { StylePicker, StylePickerView } = await import("./style-picker");

const GROUPS = styleOptionGroups(BJCP_2021_STYLES);
const noop = () => {};
const ENTRY = { id: "e1", label: "내 IPA", notes: "드라이 호핑", styleId: "20B" };

function renderAdd(state: EntryState = {}) {
  return renderToStaticMarkup(
    <EntryFormView mode="add" roomId="r1" styleGroups={GROUPS} state={state} action={noop} pending={false} />,
  );
}
function renderEdit(state: EntryState = {}) {
  return renderToStaticMarkup(
    <EntryFormView mode="edit" entry={ENTRY} styleGroups={GROUPS} state={state} action={noop} pending={false} />,
  );
}
function renderPicker(query: string, styleId = "", error?: string) {
  return renderToStaticMarkup(
    <StylePickerView
      groups={GROUPS}
      query={query}
      styleId={styleId}
      error={error}
      onQueryChange={noop}
      onStyleChange={noop}
    />,
  );
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function textById(html: string, id: string): string {
  return html.match(new RegExp(`id="${escapeRe(id)}"[^>]*>([^<]*)<`))?.[1] ?? "";
}
/** The `<select name="styleId">` opening tag. */
function selectTag(html: string): string {
  const tags = html.match(/<select\b[^>]*\bname="styleId"[^>]*>/g) ?? [];
  expect(tags).toHaveLength(1);
  return tags[0]!;
}
/** Every option of the style select, in order, with whether it is selected. */
function options(html: string): { value: string; selected: boolean }[] {
  const select = html.match(/<select\b[^>]*\bname="styleId"[^>]*>([\s\S]*?)<\/select>/)![1];
  return [...select.matchAll(/<option\b([^>]*)>/g)].map(([, attrs]) => ({
    value: attrs.match(/\bvalue="([^"]*)"/)![1],
    selected: /\bselected=""/.test(attrs),
  }));
}
const optionValues = (html: string) => options(html).map((o) => o.value);
const selectedValues = (html: string) => options(html).filter((o) => o.selected).map((o) => o.value);
const groupLabels = (html: string) => [...html.matchAll(/<optgroup label="([^"]*)"/g)].map(([, label]) => label);
/** The search field: its label's text and the input's opening tag. */
function searchInput(html: string): string {
  const m = html.match(/<label[^>]*><span[^>]*>스타일 검색<\/span>(<input\b[^>]*>)/);
  expect(m, "labelled search field").not.toBeNull();
  return m![1];
}
/** The text of the polite live region (exactly one in the form). */
function liveText(html: string): string {
  const regions = [...html.matchAll(/<p\b[^>]*aria-live="polite"[^>]*>([^<]*)<\/p>/g)];
  expect(regions).toHaveLength(1);
  return regions[0][1];
}

describe("EntryFormView", () => {
  it("has a labelled search field above the style picker that submits nothing itself", () => {
    const html = renderAdd();
    const input = searchInput(html);
    expect(input).toMatch(/\btype="search"/);
    expect(input).toContain('placeholder="예: IPA, Stout, 21A"');
    // Only the select is submitted: the search field has no name.
    expect(input).not.toMatch(/\bname=/);
    // 16 px text, so iOS doesn't zoom on focus.
    expect(input).toMatch(/class="[^"]*\btext-base\b/);
    expect(html.indexOf("스타일 검색")).toBeLessThan(html.indexOf('name="styleId"'));
    expect(liveText(html)).toBe("");
  });

  it("lists every style in its category with nothing selected in add mode", () => {
    const html = renderAdd();
    expect(html).toContain('<input type="hidden" name="roomId" value="r1"/>');
    const select = selectTag(html);
    expect(select).toMatch(/\brequired=""/);
    expect(select).not.toContain("aria-invalid");
    expect(optionValues(html)).toEqual(["", ...BJCP_2021_STYLES.map((s) => s.id)]);
    expect(selectedValues(html)).toEqual([""]);
    expect(groupLabels(html)).toHaveLength(34);
    expect(groupLabels(html)[20]).toBe("21. IPA");
    expect(html).not.toContain('role="alert"');
  });

  it("prefills the entry, its style selected, in edit mode", () => {
    const html = renderEdit();
    expect(html).toContain('<input type="hidden" name="entryId" value="e1"/>');
    expect(html).toMatch(/<input\b[^>]*\bname="label"[^>]*\bvalue="내 IPA"/);
    expect(html).toMatch(/<textarea\b[^>]*\bname="notes"[^>]*>드라이 호핑<\/textarea>/);
    expect(selectedValues(html)).toEqual(["20B"]);
    expect(optionValues(html)).toHaveLength(109);
  });

  it("keeps the echoed style selected after a failed submit, over the entry's own", () => {
    const state: EntryState = {
      fieldErrors: { label: "출품 이름을 입력해 주세요." },
      values: { label: "", notes: "메모", styleId: "21A" },
    };
    expect(selectedValues(renderEdit(state))).toEqual(["21A"]);
    expect(selectedValues(renderAdd(state))).toEqual(["21A"]);
    // An echo without a style (the type allows it) leaves nothing chosen, as before.
    expect(selectedValues(renderEdit({ error: "x", values: { label: "", notes: "" } }))).toEqual([""]);
  });

  it("wires a style error to the select and announces it", () => {
    const state: EntryState = {
      fieldErrors: { styleId: "스타일을 선택해 주세요." },
      values: { label: "내 IPA", notes: "", styleId: "" },
    };
    const html = renderAdd(state);
    expect(html).toMatch(/<p role="alert"[^>]*>입력 내용을 확인해 주세요\.<\/p>/);
    const select = selectTag(html);
    expect(select).toContain('aria-invalid="true"');
    const ids = select.match(/aria-describedby="([^"]*)"/)![1].split(" ");
    expect(ids.map((id) => textById(html, id))).toContain("스타일을 선택해 주세요.");
    expect(selectedValues(html)).toEqual([""]);
  });
});

describe("StylePickerView", () => {
  it("narrows the options to the matching styles and drops empty groups", () => {
    const html = renderPicker("ipa");
    expect(optionValues(html)).toEqual(["", "12C", "21A", "21B", "21C", "22A"]);
    expect(groupLabels(html)).toEqual(["12. Pale Commonwealth Beer", "21. IPA", "22. Strong American Ale"]);
    expect(liveText(html)).toBe("일치하는 스타일 5개");
    // The placeholder stays first, so `required` still refuses an empty choice.
    expect(selectTag(html)).toMatch(/\brequired=""/);
    expect(selectedValues(html)).toEqual([""]);
  });

  it("keeps the selected style, selected and in its group, while it doesn't match", () => {
    const html = renderPicker("american stout", "21A");
    expect(optionValues(html)).toEqual(["", "20A", "20B", "20C", "21A"]);
    expect(selectedValues(html)).toEqual(["21A"]);
    expect(groupLabels(html)).toEqual(["20. American Porter and Stout", "21. IPA"]);
    // The kept style isn't counted as a match.
    expect(liveText(html)).toBe("일치하는 스타일 3개");
  });

  it("says so in Korean when nothing matches, keeping only the placeholder", () => {
    const html = renderPicker("zzz");
    expect(liveText(html)).toBe("일치하는 스타일이 없습니다.");
    expect(optionValues(html)).toEqual([""]);
    expect(groupLabels(html)).toEqual([]);
  });

  it("keeps the selected style when nothing matches", () => {
    const html = renderPicker("zzz", "5B");
    expect(liveText(html)).toBe("일치하는 스타일이 없습니다.");
    expect(options(html)).toEqual([
      { value: "", selected: false },
      { value: "5B", selected: true },
    ]);
  });

  it("shows every style for a whitespace-only query, with nothing announced", () => {
    const html = renderPicker("   ", "20B");
    expect(optionValues(html)).toHaveLength(109);
    expect(selectedValues(html)).toEqual(["20B"]);
    expect(liveText(html)).toBe("");
  });

  it("shows the query in the search field", () => {
    expect(searchInput(renderPicker("dark lager"))).toContain('value="dark lager"');
    expect(optionValues(renderPicker("dark lager"))).toEqual(["", "2C", "3D", "8A", "8B"]);
  });
});

// The handlers. Static renders don't run them, so a wrapper calls the View
// during its own render, keeps the element tree, and calls the props.
type El = { type?: unknown; key?: string | null; props?: Record<string, unknown> & { children?: unknown } };
function walk(node: unknown, visit: (el: El) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) return node.forEach((child) => walk(child, visit));
  const el = node as El;
  visit(el);
  walk(el.props?.children, visit);
}
function find(tree: unknown, match: (el: El) => boolean): El {
  const found: El[] = [];
  walk(tree, (el) => {
    if (match(el)) found.push(el);
  });
  expect(found).toHaveLength(1);
  return found[0];
}
function pickerTree(onQueryChange = vi.fn(), onStyleChange = vi.fn()) {
  let tree: unknown = null;
  function Capture() {
    tree = StylePickerView({ groups: GROUPS, query: "", styleId: "", onQueryChange, onStyleChange });
    return null;
  }
  renderToStaticMarkup(<Capture />);
  return tree;
}
type Handler = (event: unknown) => void;

describe("StylePickerView handlers", () => {
  it("reports the typed query and the chosen style", () => {
    const onQueryChange = vi.fn();
    const onStyleChange = vi.fn();
    const tree = pickerTree(onQueryChange, onStyleChange);
    const search = find(tree, (el) => el.props?.type === "search");
    (search.props!.onChange as Handler)({ target: { value: "stout" } });
    expect(onQueryChange).toHaveBeenCalledWith("stout");
    const select = find(tree, (el) => el.props?.name === "styleId");
    (select.props!.onChange as Handler)({ target: { value: "20B" } });
    expect(onStyleChange).toHaveBeenCalledWith("20B");
  });

  it("leaves the select uncontrolled, so React 19's form reset finds its default option", () => {
    // A client-mounted controlled select has no default-selected option, and
    // the reset after an action would show the placeholder over the echo.
    let tree: unknown = null;
    function Capture() {
      tree = StylePickerView({ groups: GROUPS, query: "", styleId: "21A", onQueryChange: noop, onStyleChange: noop });
      return null;
    }
    renderToStaticMarkup(<Capture />);
    const select = find(tree, (el) => el.props?.name === "styleId");
    expect(select.props!.defaultValue).toBe("21A");
    expect("value" in select.props!).toBe(false);
  });

  it("keeps Enter in the search field from submitting the form", () => {
    const search = find(pickerTree(), (el) => el.props?.type === "search");
    const keyDown = search.props!.onKeyDown as Handler;
    const press = (key: string, isComposing = false) => {
      const preventDefault = vi.fn();
      keyDown({ key, nativeEvent: { isComposing }, preventDefault });
      return preventDefault;
    };
    expect(press("Enter")).toHaveBeenCalled();
    expect(press("a")).not.toHaveBeenCalled();
    // Enter that ends an IME composition only commits the text.
    expect(press("Enter", true)).not.toHaveBeenCalled();
  });
});

// The picker's remount key on a first render, where the result count is 0
// (the count itself is pinned in style-picker-wiring.test.tsx). React 19
// resets the form after every action, and the picker restarts its search and
// selection from the form's `initial` only when it remounts.
function pickerKey(state: EntryState): string | null | undefined {
  let tree: unknown = null;
  function Capture() {
    tree = EntryFormView({ mode: "edit", entry: ENTRY, styleGroups: GROUPS, state, action: noop, pending: false });
    return null;
  }
  renderToStaticMarkup(<Capture />);
  const picker = find(tree, (el) => el.type === StylePicker);
  expect(picker.props!.initialStyleId).toBe(state.values?.styleId ?? ENTRY.styleId);
  return picker.key;
}

describe("EntryFormView style picker key", () => {
  it("is the echo and the result count, with no echo before any submit", () => {
    expect(pickerKey({})).toBe("style:null:0");
  });

  it("changes with the echoed input of a failed submit", () => {
    const failed = (styleId: string): EntryState => ({
      fieldErrors: { label: "x" },
      values: { label: "", notes: "", styleId },
    });
    expect(pickerKey(failed("21A"))).toBe('style:{"label":"","notes":"","styleId":"21A"}:0');
    expect(pickerKey(failed("21A"))).not.toBe(pickerKey(failed("20B")));
  });
});
