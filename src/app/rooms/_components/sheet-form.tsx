"use client";

import { useActionState, useId, useState, type FormEvent } from "react";
import { reviseSheet, saveOrSubmitSheet } from "@/app/actions/judging";
import { DESCRIPTOR_GROUPS, SECTION_GUIDE, BAND_LABEL } from "@/lib/judging/guide";
import { bandFor, SECTION_MAX, SECTIONS, TOTAL_MAX, type Section } from "@/lib/judging/scoring";
import { COMMENT_MAX, type SheetState } from "@/lib/judging/validation";
import { Field, FieldError, FormAlert, TextareaField } from "@/app/_components/form-ui";

export type SheetFormInitial = {
  /** A draft's blank score is null and renders as an empty field. */
  scores: Partial<Record<Section, number | null>>;
  comments: Partial<Record<Section, string>>;
  descriptors: string[];
};

const buttonBase = "w-full rounded-md px-4 py-2.5 text-base font-medium disabled:opacity-60";

/**
 * The scoresheet form. `draft`: save or submit a sheet that isn't submitted
 * yet (the buttons post `intent`). `revise`: change a submitted sheet after
 * the reveal, which appends a revision. The server re-checks everything,
 * including the total, which is computed there; the one shown here is a
 * preview.
 */
type SheetFormProps = {
  entryId: string;
  mode: "draft" | "revise";
  initial: SheetFormInitial;
  /** Changes whenever the stored sheet changes, so the fields pick up the saved values. */
  version: string;
};

export function SheetForm(props: SheetFormProps) {
  const [state, action, pending] = useActionState<SheetState, FormData>(
    props.mode === "draft" ? saveOrSubmitSheet : reviseSheet,
    {},
  );
  return <SheetFormView {...props} state={state} action={action} pending={pending} />;
}

/**
 * The form itself, for a given action state: rendered by SheetForm, and
 * directly by render tests that need an error or notice state.
 */
export function SheetFormView({
  entryId,
  mode,
  initial,
  version,
  state,
  action,
  pending,
}: SheetFormProps & { state: SheetState; action: (formData: FormData) => void; pending: boolean }) {
  const descriptorsErrorId = `${useId()}-descriptors-error`;
  const errors = state.fieldErrors ?? {};
  const echoed = state.values;
  const scoreText = (s: Section) => {
    if (echoed?.[`${s}Score`] !== undefined) return echoed[`${s}Score`]!;
    const stored = initial.scores[s];
    return stored === undefined || stored === null ? "" : String(stored);
  };
  const commentText = (s: Section) => echoed?.[`${s}Comment`] ?? initial.comments[s] ?? "";
  const picked = new Set(echoed?.descriptors ?? initial.descriptors);
  // After a failed submit, remount the fields with the echoed values (React 19
  // resets the form); after a save, with the stored ones.
  const key = `${version}:${JSON.stringify(echoed ?? null)}`;

  const [preview, setPreview] = useState(() => previewTotal(Object.fromEntries(SECTIONS.map((s) => [s, scoreText(s)]))));
  function onInput(event: FormEvent<HTMLFormElement>) {
    const data = new FormData(event.currentTarget);
    setPreview(previewTotal(Object.fromEntries(SECTIONS.map((s) => [s, String(data.get(`${s}Score`) ?? "")]))));
  }

  return (
    <form action={action} onInput={onInput} className="flex flex-col gap-5">
      <input type="hidden" name="entryId" value={entryId} />
      <FormAlert state={state} />
      {state.notice && (
        <p role="status" className="rounded-md bg-green-600/10 px-3 py-2 text-sm text-green-800 dark:text-green-300">
          {state.notice}
        </p>
      )}

      {SECTIONS.map((section) => (
        <fieldset key={`${section}:${key}`} className="flex flex-col gap-2 rounded-md border border-black/10 p-3 dark:border-white/15">
          <legend className="px-1 font-semibold">
            {SECTION_GUIDE[section].label} <span className="text-sm font-normal">({SECTION_MAX[section]}점)</span>
          </legend>
          <Field
            label={`${SECTION_GUIDE[section].label} 점수 (0~${SECTION_MAX[section]})`}
            name={`${section}Score`}
            type="number"
            inputMode="numeric"
            min={0}
            max={SECTION_MAX[section]}
            step={1}
            defaultValue={scoreText(section)}
            error={errors[`${section}Score`]}
          />
          <TextareaField
            label={`${SECTION_GUIDE[section].label} 코멘트`}
            name={`${section}Comment`}
            rows={3}
            maxLength={COMMENT_MAX}
            defaultValue={commentText(section)}
            error={errors[`${section}Comment`]}
            hint={SECTION_GUIDE[section].prompt}
          />
        </fieldset>
      ))}

      <fieldset
        key={`descriptors:${key}`}
        className="flex flex-col gap-3 rounded-md border border-black/10 p-3 dark:border-white/15"
        aria-describedby={errors.descriptors ? descriptorsErrorId : undefined}
      >
        <legend className="px-1 font-semibold">특징 표시 (선택)</legend>
        {DESCRIPTOR_GROUPS.map((group) => (
          <div key={group.key} className="flex flex-col gap-1">
            <p className="text-sm font-medium">{group.label}</p>
            <div className="grid grid-cols-2 gap-x-3 gap-y-1">
              {group.items.map((d) => (
                <label key={d.key} className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    name="descriptors"
                    value={d.key}
                    defaultChecked={picked.has(d.key)}
                    className="mt-0.5 size-4"
                  />
                  <span>{d.label}</span>
                </label>
              ))}
            </div>
          </div>
        ))}
        <FieldError id={descriptorsErrorId} message={errors.descriptors} />
      </fieldset>

      <p className="text-sm" aria-live="polite">
        합계 미리보기: <strong>{preview === null ? "-" : `${preview} / ${TOTAL_MAX}점`}</strong>
        {preview !== null && ` · ${BAND_LABEL[bandFor(preview).key]}`}
      </p>

      {mode === "draft" ? (
        <div className="flex flex-col gap-2">
          <button type="submit" name="intent" value="draft" disabled={pending} className={`${buttonBase} border border-black/20 dark:border-white/25`}>
            {pending ? "저장 중…" : "임시 저장"}
          </button>
          <button type="submit" name="intent" value="submit" disabled={pending} className={`${buttonBase} bg-foreground text-background`}>
            {pending ? "제출 중…" : "제출"}
          </button>
          <p className="text-xs text-black/60 dark:text-white/60">
            제출하면 모든 심사위원이 제출해 채점표가 공개될 때까지 고칠 수 없습니다. 임시 저장한 내용은 나만 볼 수
            있습니다.
          </p>
        </div>
      ) : (
        <button type="submit" disabled={pending} className={`${buttonBase} bg-foreground text-background`}>
          {pending ? "저장 중…" : "수정 저장"}
        </button>
      )}
    </form>
  );
}

/** Sum of the typed scores when every one is a whole number in range; otherwise null. */
function previewTotal(raw: Record<string, string>): number | null {
  let total = 0;
  for (const section of SECTIONS) {
    const text = (raw[section] ?? "").trim();
    if (!/^\d{1,2}$/.test(text) || Number(text) > SECTION_MAX[section]) return null;
    total += Number(text);
  }
  return total;
}
