"use client";

import { useActionState, useId } from "react";
import { saveCritique } from "@/app/actions/judging";
import { FormAlert, TextareaField } from "@/app/_components/form-ui";
import { NOTE_MAX, type CritiqueNotes, type CritiqueState, type NoteField } from "@/lib/judging/critique";
import { CRITIQUE_GUIDE, SECTION_GUIDE } from "@/lib/judging/guide";
import { SECTIONS } from "@/lib/judging/scoring";

type CritiqueFormProps = {
  /** The sheet being critiqued; the server re-resolves it to its entry and room. */
  sheetId: string;
  /** The viewer's stored critique of this sheet, or null when they have none. */
  initial: CritiqueNotes | null;
  /**
   * Changes whenever the stored critique changes (saved or cleared), so the
   * fields pick up the stored values. A polling refresh keeps it, so a
   * half-typed critique survives the refresh.
   */
  version: string;
};

/**
 * The viewer's own critique of one sheet (#43): five section notes and a
 * general one, all optional. Saving with every note empty clears it. The
 * server takes the author from the session, never from this form.
 */
export function CritiqueForm(props: CritiqueFormProps) {
  const [state, action, pending] = useActionState<CritiqueState, FormData>(saveCritique, {});
  return <CritiqueFormView {...props} state={state} action={action} pending={pending} />;
}

/** The form for a given action state: rendered by CritiqueForm, and directly by render tests. */
export function CritiqueFormView({
  sheetId,
  initial,
  version,
  state,
  action,
  pending,
}: CritiqueFormProps & { state: CritiqueState; action: (formData: FormData) => void; pending: boolean }) {
  const sectionHintId = `${useId()}-section-hint`;
  const errors = state.fieldErrors ?? {};
  const echoed = state.values;
  const text = (field: NoteField) => echoed?.[field] ?? initial?.[field] ?? "";
  // After a failed save, remount the fields with the echoed values (React 19
  // resets the form); after a save or a clear, with the stored ones.
  const key = `${version}:${JSON.stringify(echoed ?? null)}`;

  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="sheetId" value={sheetId} />
      <FormAlert state={state} />
      {state.notice && (
        <p role="status" className="rounded-md bg-green-600/10 px-3 py-2 text-sm text-green-800 dark:text-green-300">
          {state.notice}
        </p>
      )}
      <p id={sectionHintId} className="text-xs text-black/60 dark:text-white/60">
        {CRITIQUE_GUIDE.sectionHint}
      </p>
      <div key={key} className="flex flex-col gap-3">
        {SECTIONS.map((section) => (
          <TextareaField
            key={section}
            label={SECTION_GUIDE[section].label}
            name={`${section}Note`}
            rows={2}
            maxLength={NOTE_MAX}
            defaultValue={text(`${section}Note`)}
            error={errors[`${section}Note`]}
            aria-describedby={sectionHintId}
          />
        ))}
        <TextareaField
          label={CRITIQUE_GUIDE.generalLabel}
          name="generalNote"
          rows={3}
          maxLength={NOTE_MAX}
          defaultValue={text("generalNote")}
          error={errors.generalNote}
          hint={CRITIQUE_GUIDE.generalHint}
        />
      </div>
      <p className="text-xs text-black/60 dark:text-white/60">모든 칸을 비우고 저장하면 내 첨삭이 지워집니다.</p>
      <p className="text-xs text-black/60 dark:text-white/60">{CRITIQUE_GUIDE.exportNote}</p>
      <button
        type="submit"
        disabled={pending}
        className="w-full rounded-md bg-foreground px-4 py-2.5 text-base font-medium text-background disabled:opacity-60"
      >
        {pending ? "저장 중…" : "첨삭 저장"}
      </button>
    </form>
  );
}
