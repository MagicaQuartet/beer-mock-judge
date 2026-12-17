"use client";

import { useActionState, useState } from "react";
import { addEntry, updateEntry } from "@/app/actions/rooms";
import {
  ENTRY_LABEL_MAX,
  ENTRY_NOTES_MAX,
  NO_PERSONAL_INFO_HINT,
  type EntryState,
} from "@/lib/rooms/validation";
import type { StyleOptionGroup } from "@/lib/styles/search";
import { Field, FormAlert, SubmitButton, TextareaField } from "@/app/_components/form-ui";
import { StylePicker } from "@/app/rooms/_components/style-picker";

export type { StyleOptionGroup };

type Props = { styleGroups: StyleOptionGroup[] } & (
  | { mode: "add"; roomId: string }
  | { mode: "edit"; entry: { id: string; label: string; notes: string | null; styleId: string } }
);

/** Add an entry to a LOBBY room, or edit one (head only; the server re-checks both). */
export function EntryForm(props: Props) {
  const [state, action, pending] = useActionState<EntryState, FormData>(
    props.mode === "add" ? addEntry : updateEntry,
    {},
  );
  return <EntryFormView {...props} state={state} action={action} pending={pending} />;
}

/** The form for a given action state: rendered by EntryForm, and directly by render tests. */
export function EntryFormView(
  props: Props & { state: EntryState; action: (formData: FormData) => void; pending: boolean },
) {
  const { state, action, pending } = props;
  const results = useResultCount(state);
  const errors = state.fieldErrors ?? {};
  // After a failed submit, refill from the echoed values (React 19 resets the form).
  const initial =
    state.values ??
    (props.mode === "edit"
      ? { label: props.entry.label, notes: props.entry.notes ?? "", styleId: props.entry.styleId }
      : { label: "", notes: "", styleId: "" });
  const key = JSON.stringify(state.values ?? null);

  return (
    <form action={action} className="flex flex-col gap-3">
      {props.mode === "add" ? (
        <input type="hidden" name="roomId" value={props.roomId} />
      ) : (
        <input type="hidden" name="entryId" value={props.entry.id} />
      )}
      <FormAlert state={state} />
      <Field
        key={`label:${key}`}
        label="출품 이름"
        name="label"
        defaultValue={initial.label}
        error={errors.label}
        required
        maxLength={ENTRY_LABEL_MAX}
        hint={NO_PERSONAL_INFO_HINT}
      />
      {/* The picker remounts after every action result, not only when the
          echo changes. First, React marks a select's default option only when
          the select mounts and never moves it when `defaultValue` changes, so
          after a successful edit the form reset would put a mounted select
          back on the style it mounted with, and the next save from this form
          would send the old style back. Second, after a successful add the
          old search and choice would stay listed. The key's format and the
          counter are pinned in style-picker-wiring.test.tsx. */}
      <StylePicker
        key={`style:${key}:${results}`}
        groups={props.styleGroups}
        initialStyleId={initial.styleId ?? ""}
        error={errors.styleId}
      />
      <TextareaField
        key={`notes:${key}`}
        label="메모 (선택)"
        name="notes"
        rows={2}
        defaultValue={initial.notes}
        error={errors.notes}
        maxLength={ENTRY_NOTES_MAX}
        hint={NO_PERSONAL_INFO_HINT}
      />
      <SubmitButton pending={pending}>
        {props.mode === "add" ? (pending ? "추가 중…" : "출품 추가") : pending ? "저장 중…" : "저장"}
      </SubmitButton>
    </form>
  );
}

/**
 * How many action results the form has had. Each result is a new state
 * object, and React 19 resets the form in the commit that renders it, so a
 * child keyed on this count remounts in that same commit, before the reset.
 */
function useResultCount(state: EntryState): number {
  const [seen, setSeen] = useState({ state, count: 0 });
  if (seen.state === state) return seen.count;
  // Storing information from previous renders: React re-renders at once.
  const next = { state, count: seen.count + 1 };
  setSeen(next);
  return next.count;
}
