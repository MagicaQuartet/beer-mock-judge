"use client";

import { useActionState, useState } from "react";
import { finalizeEntry } from "@/app/actions/judging";
import { CONSENSUS_MAX, CONSENSUS_MIN, SUMMARY_MAX, type ConsensusState } from "@/lib/judging/consensus";
import { NO_PERSONAL_INFO_HINT } from "@/lib/rooms/validation";
import { Field, FormAlert, TextareaField } from "@/app/_components/form-ui";

const buttonBase = "w-full rounded-md px-4 py-2.5 text-base font-medium disabled:opacity-60";

/**
 * The head's consensus form for a revealed entry. The server re-checks
 * everything; a score outside the judges' range comes back as a soft warning
 * with the range to confirm, and a second press finalizes.
 */
export function ConsensusForm({ entryId }: { entryId: string }) {
  const [state, action, pending] = useActionState<ConsensusState, FormData>(finalizeEntry, {});
  return <ConsensusFormView entryId={entryId} state={state} action={action} pending={pending} />;
}

/** The form for a given action state: rendered by ConsensusForm, and by render tests. */
export function ConsensusFormView({
  entryId,
  state,
  action,
  pending,
}: {
  entryId: string;
  state: ConsensusState;
  action: (formData: FormData) => void;
  pending: boolean;
}) {
  const errors = state.fieldErrors ?? {};
  // The warning (and its acknowledgement) is about the score that was posted;
  // once the head edits the score it no longer applies. Reset per new state.
  const [edited, setEdited] = useState<{ state: ConsensusState; edited: boolean }>({ state, edited: false });
  const scoreEdited = edited.state === state && edited.edited;
  const warning = scoreEdited ? undefined : state.warning;
  const acknowledge = scoreEdited ? undefined : state.acknowledge;
  // Remount with the echoed values after a refused post (React 19 resets the form).
  const key = JSON.stringify(state.values ?? null);
  return (
    <form action={action} className="flex flex-col gap-4" key={key}>
      <input type="hidden" name="entryId" value={entryId} />
      {acknowledge && <input type="hidden" name="acknowledged" value={acknowledge} />}
      <FormAlert state={state} />
      {warning && (
        <p
          role="alert"
          className="rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200"
        >
          {warning}
        </p>
      )}
      <Field
        label={`합의 점수 (${CONSENSUS_MIN}~${CONSENSUS_MAX})`}
        name="score"
        type="number"
        inputMode="numeric"
        min={CONSENSUS_MIN}
        max={CONSENSUS_MAX}
        step={1}
        required
        defaultValue={state.values?.score ?? ""}
        onChange={(e) => setEdited({ state, edited: e.currentTarget.value !== (state.values?.score ?? "") })}
        error={errors.score}
      />
      <TextareaField
        label="합의 요약 (선택)"
        name="summary"
        rows={4}
        maxLength={SUMMARY_MAX}
        defaultValue={state.values?.summary ?? ""}
        error={errors.summary}
        hint={NO_PERSONAL_INFO_HINT}
      />
      <button type="submit" disabled={pending} className={`${buttonBase} bg-foreground text-background`}>
        {pending ? "확정하는 중…" : warning ? "이 점수로 확정" : "합의 확정"}
      </button>
      <p className="text-xs text-black/60 dark:text-white/60">
        확정하면 이 출품의 채점표는 더 이상 수정할 수 없습니다.
      </p>
    </form>
  );
}
