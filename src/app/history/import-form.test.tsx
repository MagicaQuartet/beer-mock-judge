import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The import form (#36, PR #37): the action's error and notice must reach the
// user, and an oversize file must be refused before the upload (Next refuses a
// body over the server-action limit before the action can answer). The guard
// is tested where the form uses it, not only as a helper.

vi.mock("@/app/actions/history", () => ({ importHistory: vi.fn(async () => ({})) }));

// The wrapper's hooks, so ImportHistoryForm can be called as a plain function
// and its wiring inspected (there is no DOM test environment).
const hooks = vi.hoisted(() => ({
  actionState: [{}, () => {}, false] as unknown[],
  clientError: null as string | null,
  setClientError: (() => {}) as (v: string | null) => void,
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useActionState: () => hooks.actionState,
    useState: () => [hooks.clientError, hooks.setClientError],
  };
});

const { guardImportSubmit, ImportHistoryForm, ImportHistoryFormView, shownState } = await import("./import-form");

const MESSAGE = "파일이 너무 큽니다(최대 3MB).";
const MAX = 3 * 1024 * 1024;

/** A submit event for a form whose file input holds a file of `size` bytes (or none). */
function submitEvent(size: number | null) {
  const preventDefault = vi.fn();
  const file = size === null ? undefined : { size };
  const event = {
    preventDefault,
    currentTarget: { elements: { namedItem: (name: string) => (name === "file" ? { files: file ? [file] : [] } : null) } },
  } as unknown as Parameters<typeof guardImportSubmit>[0];
  return { event, preventDefault };
}

const view = (state: { error?: string; notice?: string }) =>
  renderToStaticMarkup(<ImportHistoryFormView state={state} action={() => {}} pending={false} onClientError={() => {}} />);

describe("ImportHistoryFormView", () => {
  it("shows an error as an alert", () => {
    const html = view({ error: "파일 내용이 올바르지 않습니다." });
    expect(html).toMatch(/<p\b[^>]*role="alert"[^>]*>파일 내용이 올바르지 않습니다\.<\/p>/);
    expect(html).not.toContain('role="status"');
  });

  it("shows the result as a status", () => {
    const html = view({ notice: "1개 세션을 가져왔습니다(0개는 이미 있음)." });
    expect(html).toMatch(/<p\b[^>]*role="status"[^>]*>1개 세션을 가져왔습니다\(0개는 이미 있음\)\.<\/p>/);
    expect(html).not.toContain('role="alert"');
  });

  it("shows neither before anything happened, and has the file input", () => {
    const html = view({});
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('role="status"');
    expect(html).toMatch(/<input\b(?=[^>]*type="file")(?=[^>]*name="file")[^>]*>/);
  });

  it("describes the input with the hint: private, read-only, deduped, and a newer file refreshes only critiques (#47)", () => {
    const html = view({});
    expect(html).toMatch(/<input\b(?=[^>]*type="file")(?=[^>]*aria-describedby="import-hint")[^>]*>/);
    const hint = /<p\b[^>]*id="import-hint"[^>]*>([\s\S]*?)<\/p>/.exec(html)![1].replace(/\s+/g, " ").trim();
    expect(hint).toBe(
      "가져온 기록은 나만 볼 수 있고 읽기 전용입니다. 다른 심사위원은 이름으로만 저장되며 이 서비스의 계정과 연결되지 않습니다. 같은 파일을 다시 가져와도 중복되지 않으며, 같은 방을 더 나중에 내보낸 파일이면 첨삭만 새로 반영됩니다.",
    );
  });

  it("its <form> runs the size guard on submit and reports the result", () => {
    const onClientError = vi.fn();
    const form = ImportHistoryFormView({ state: {}, action: () => {}, pending: false, onClientError }) as ReactElement<{
      onSubmit: (e: unknown) => void;
    }>;
    expect(form.type).toBe("form");

    const big = submitEvent(MAX + 1);
    form.props.onSubmit(big.event);
    expect(big.preventDefault).toHaveBeenCalled();
    expect(onClientError).toHaveBeenLastCalledWith(MESSAGE);

    const small = submitEvent(10);
    form.props.onSubmit(small.event);
    expect(small.preventDefault).not.toHaveBeenCalled();
    expect(onClientError).toHaveBeenLastCalledWith(null);
  });
});

describe("ImportHistoryForm (the wrapper)", () => {
  beforeEach(() => {
    hooks.actionState = [{ notice: "서버 결과" }, () => {}, false];
    hooks.clientError = null;
    hooks.setClientError = vi.fn();
  });

  it("passes its setter as the View's onClientError, so a refusal is kept", () => {
    const el = ImportHistoryForm() as ReactElement<{ onClientError: unknown; state: unknown }>;
    expect(el.props.onClientError).toBe(hooks.setClientError);
    expect(el.props.state).toEqual({ notice: "서버 결과" });
  });

  it("shows the client refusal in place of the action's state", () => {
    hooks.clientError = MESSAGE;
    const el = ImportHistoryForm() as ReactElement<{ state: unknown }>;
    expect(el.props.state).toEqual({ error: MESSAGE });
  });
});

describe("shownState", () => {
  it("the client error wins while set", () => {
    expect(shownState("x", { notice: "n" })).toEqual({ error: "x" });
    expect(shownState(null, { notice: "n" })).toEqual({ notice: "n" });
  });
});

describe("guardImportSubmit", () => {
  const run = (size: number | null) => {
    const { event, preventDefault } = submitEvent(size);
    return { message: guardImportSubmit(event), prevented: preventDefault.mock.calls.length > 0 };
  };

  it("refuses a file over 3 MB without submitting", () => {
    expect(run(MAX + 1)).toEqual({ message: MESSAGE, prevented: true });
  });

  it("lets a file of exactly 3 MB, a small one, or none through to the server", () => {
    for (const size of [MAX, 10, null]) expect(run(size)).toEqual({ message: null, prevented: false });
  });
});
