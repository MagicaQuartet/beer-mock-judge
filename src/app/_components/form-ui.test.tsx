import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CheckboxField, FIELD_ERRORS_SUMMARY, Field, FormAlert, SelectField, TextareaField } from "./form-ui";

describe("FormAlert", () => {
  it("announces a summary when the action returned only field errors", () => {
    const html = renderToStaticMarkup(<FormAlert state={{ fieldErrors: { username: "x" } }} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain(FIELD_ERRORS_SUMMARY);
  });

  it("prefers the form-level error", () => {
    const html = renderToStaticMarkup(
      <FormAlert state={{ error: "폼 오류", fieldErrors: { username: "x" } }} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("폼 오류");
    expect(html).not.toContain(FIELD_ERRORS_SUMMARY);
  });

  it("renders nothing without errors", () => {
    expect(renderToStaticMarkup(<FormAlert state={{}} />)).toBe("");
    expect(renderToStaticMarkup(<FormAlert state={{ fieldErrors: {} }} />)).toBe("");
  });
});

describe("Field", () => {
  function describedBy(html: string): string[] {
    return html.match(/aria-describedby="([^"]*)"/)?.[1].split(" ") ?? [];
  }

  it("marks the input invalid and links the error and hint", () => {
    const html = renderToStaticMarkup(<Field label="아이디" name="username" error="오류" hint="도움말" />);
    expect(html).toContain('aria-invalid="true"');
    const ids = describedBy(html);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(html).toContain(`id="${id}"`);
    expect(html).toContain("오류");
  });

  it("keeps the caller's aria-describedby alongside its own ids", () => {
    const html = renderToStaticMarkup(
      <Field label="아이디" name="username" error="오류" aria-describedby="external-note" />,
    );
    const ids = describedBy(html);
    expect(ids).toContain("external-note");
    expect(ids).toHaveLength(2);
  });

  it("has no aria-invalid or describedby without an error or hint", () => {
    const html = renderToStaticMarkup(<Field label="아이디" name="username" />);
    expect(html).not.toContain("aria-invalid");
    expect(html).not.toContain("aria-describedby");
  });
});

type WiringProps = { error?: string; hint?: string };
describe.each([
  [
    "SelectField",
    (props: WiringProps) => (
      <SelectField label="스타일" name="styleId" {...props}>
        <option value="">선택</option>
      </SelectField>
    ),
    "<select",
  ],
  ["TextareaField", (props: WiringProps) => <TextareaField label="메모" name="notes" {...props} />, "<textarea"],
  ["CheckboxField", (props: WiringProps) => <CheckboxField label="동의" name="agree" {...props} />, 'type="checkbox"'],
] as const)("%s", (_name, render, controlMarker) => {
  /** The opening tag of the control itself (not the label or the error span). */
  function controlOf(html: string): string {
    const at = html.indexOf(controlMarker);
    return html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1);
  }

  it("marks the control invalid and links the error and hint by id", () => {
    const html = renderToStaticMarkup(render({ error: "오류", hint: "도움말" }));
    const control = controlOf(html);
    expect(control).toContain('aria-invalid="true"');
    const ids = control.match(/aria-describedby="([^"]*)"/)![1].split(" ");
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(html).toContain(`id="${id}"`);
    expect(html).toContain("오류");
    expect(html).toContain("도움말");
  });

  it("has no aria-invalid or describedby without an error or hint", () => {
    const control = controlOf(renderToStaticMarkup(render({})));
    expect(control).not.toContain("aria-invalid");
    expect(control).not.toContain("aria-describedby");
  });
});

describe("SelectField's ref", () => {
  // The style picker reads the select's live value through this ref (#53,
  // PR #54). Static renders don't attach refs, but React 19 keeps `ref` in a
  // host element's props, so the tree SelectField returns shows where it goes.
  it("is put on the <select> it renders", () => {
    const ref = { current: null };
    let tree: unknown = null;
    function Capture() {
      // Called inside a render, so SelectField's useId works.
      tree = SelectField({ label: "스타일", name: "styleId", ref, children: null });
      return null;
    }
    renderToStaticMarkup(<Capture />);
    type El = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } };
    const selects: El[] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach(walk);
      const el = node as El;
      if (el.type === "select") selects.push(el);
      walk(el.props?.children);
    };
    walk(tree);
    expect(selects).toHaveLength(1);
    expect(selects[0].props!.ref).toBe(ref);
  });
});
