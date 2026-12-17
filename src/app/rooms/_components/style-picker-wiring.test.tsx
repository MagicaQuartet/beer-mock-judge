import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EntryState } from "@/lib/rooms/validation";

// The state the entry form's wrappers hold (#53, PR #54): StylePicker's search
// and selection, and EntryFormView's action-result counter in the picker's
// key. There is no DOM test environment, so react's state hooks are mocked
// (as in src/app/history/import-form.test.tsx), the components are called as
// plain functions, and the elements they return are inspected.

vi.mock("@/app/actions/rooms", () => ({ addEntry: vi.fn(), updateEntry: vi.fn() }));

const hooks = vi.hoisted(() => ({
  /** Queued [value, setter] pairs, one per useState call; unqueued calls get [initial, no-op]. */
  states: [] as [unknown, unknown][],
  /** The initial value of each useState call, in order. */
  initials: [] as unknown[],
  ref: { current: null } as { current: unknown },
  effects: [] as { effect: () => void; deps: unknown }[],
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      hooks.initials.push(initial);
      return hooks.states.shift() ?? [initial, () => {}];
    },
    useRef: () => hooks.ref,
    useEffect: (effect: () => void, deps?: unknown) => {
      hooks.effects.push({ effect, deps });
    },
  };
});

const { EntryFormView } = await import("./entry-form");
const { StylePicker, StylePickerView } = await import("./style-picker");

type ViewProps = Parameters<typeof StylePickerView>[0];
type El = { type?: unknown; key?: string | null; props?: Record<string, unknown> & { children?: unknown } };

function find(tree: unknown, match: (el: El) => boolean): El {
  const found: El[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    const el = node as El;
    if (match(el)) found.push(el);
    walk(el.props?.children);
  };
  walk(tree);
  expect(found).toHaveLength(1);
  return found[0];
}

beforeEach(() => {
  hooks.states = [];
  hooks.initials = [];
  hooks.ref = { current: null };
  hooks.effects = [];
});

describe("StylePicker", () => {
  function picker(setQuery = vi.fn(), setStyleId = vi.fn()) {
    hooks.states = [
      ["ipa", setQuery],
      ["21A", setStyleId],
    ];
    const el = StylePicker({ groups: [], initialStyleId: "20B" }) as ReactElement<ViewProps>;
    return { el, setQuery, setStyleId };
  }

  it("starts with an empty search and initialStyleId, and hands the View its state and setters", () => {
    const { el, setQuery, setStyleId } = picker();
    expect(hooks.initials).toEqual(["", "20B"]);
    expect(el.type).toBe(StylePickerView);
    expect(el.props.query).toBe("ipa");
    expect(el.props.styleId).toBe("21A");
    expect(el.props.onStyleChange).toBe(setStyleId);
    expect(el.props.selectRef).toBe(hooks.ref);
    el.props.onQueryChange("stout");
    expect(setQuery).toHaveBeenCalledWith("stout");
    // No select yet, so there is no live value to follow.
    expect(setStyleId).not.toHaveBeenCalled();
  });

  it("takes the select's live value before each search, so a pick React never saw is kept", () => {
    hooks.ref = { current: { value: "8A" } };
    const { el, setQuery, setStyleId } = picker();
    el.props.onQueryChange("zzz");
    expect(setStyleId).toHaveBeenCalledWith("8A");
    expect(setQuery).toHaveBeenCalledWith("zzz");
    expect(setStyleId.mock.invocationCallOrder[0]).toBeLessThan(setQuery.mock.invocationCallOrder[0]);
  });

  it("takes the select's live value once on mount", () => {
    hooks.ref = { current: { value: "8A" } };
    const { setStyleId } = picker();
    expect(hooks.effects).toHaveLength(1);
    expect(hooks.effects[0].deps).toEqual([]);
    hooks.effects[0].effect();
    expect(setStyleId).toHaveBeenCalledWith("8A");
  });

  it("follows nothing on mount when the select isn't there", () => {
    const { setStyleId } = picker();
    hooks.effects[0].effect();
    expect(setStyleId).not.toHaveBeenCalled();
  });

  it("the View hands the ref to the select", () => {
    const selectRef = { current: null };
    const tree = StylePickerView({
      groups: [],
      query: "",
      styleId: "",
      selectRef,
      onQueryChange: () => {},
      onStyleChange: () => {},
    });
    expect(find(tree, (el) => el.props?.name === "styleId").props!.ref).toBe(selectRef);
  });
});

describe("EntryFormView's result counter in the picker key", () => {
  /** Calls EntryFormView with `state`, its counter hook holding `seen`. */
  function form(state: EntryState, seen?: { state: EntryState; count: number }) {
    const setSeen = vi.fn();
    if (seen) hooks.states = [[seen, setSeen]];
    const tree = EntryFormView({ mode: "add", roomId: "r1", styleGroups: [], state, action: () => {}, pending: false });
    return { key: find(tree, (el) => el.type === StylePicker).key, setSeen };
  }

  it("starts at 0 with the form's first state", () => {
    const first: EntryState = {};
    expect(form(first).key).toBe("style:null:0");
    expect(hooks.initials).toHaveLength(1);
    const initial = hooks.initials[0] as { state: EntryState; count: number };
    expect(initial.state).toBe(first);
    expect(initial.count).toBe(0);
  });

  it("keeps the count while the state is the same object, so a refresh doesn't remount the picker", () => {
    const state: EntryState = { ok: true };
    const { key, setSeen } = form(state, { state, count: 2 });
    expect(key).toBe("style:null:2");
    expect(setSeen).not.toHaveBeenCalled();
  });

  it("counts every new result, even one equal to the last (the same success or failure twice)", () => {
    const last: EntryState = { ok: true };
    const next: EntryState = { ...last };
    const { key, setSeen } = form(next, { state: last, count: 2 });
    expect(setSeen).toHaveBeenCalledTimes(1);
    expect(setSeen.mock.calls[0][0]).toEqual({ state: next, count: 3 });
    expect(setSeen.mock.calls[0][0].state).toBe(next);
    expect(key).toBe("style:null:3");
  });

  it("puts the echo before the count", () => {
    const failed: EntryState = {
      fieldErrors: { label: "x" },
      values: { label: "", notes: "", styleId: "21A" },
    };
    expect(form(failed, { state: failed, count: 1 }).key).toBe('style:{"label":"","notes":"","styleId":"21A"}:1');
  });
});
