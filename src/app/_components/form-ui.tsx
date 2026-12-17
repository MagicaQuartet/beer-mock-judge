import { useId, type ComponentProps, type ReactNode } from "react";

export const inputClass =
  "w-full rounded-md border border-black/20 bg-transparent px-3 py-2 text-base outline-none focus:border-foreground aria-[invalid=true]:border-red-600 dark:border-white/25 dark:aria-[invalid=true]:border-red-400";

type FieldWiring = { label: string; hint?: ReactNode; error?: string };

/**
 * The shared error/hint wiring for every field kind: ids for the error and
 * hint, `aria-invalid` when there is an error, and an `aria-describedby` that
 * keeps any ids the caller passed.
 */
function useFieldWiring(hint: ReactNode, error: string | undefined, callerDescribedBy: string | undefined) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, hintId, callerDescribedBy].filter(Boolean).join(" ") || undefined;
  return {
    errorId,
    hintId,
    controlProps: { "aria-invalid": error ? (true as const) : undefined, "aria-describedby": describedBy },
  };
}

function FieldHint({ id, hint }: { id?: string; hint: ReactNode }) {
  if (!hint) return null;
  return (
    <span id={id} className="text-xs text-black/60 dark:text-white/60">
      {hint}
    </span>
  );
}

/** A labelled text input. `error` (from `FormState.fieldErrors`) is shown under it and linked via aria-describedby. */
export function Field({
  label,
  hint,
  error,
  "aria-describedby": callerDescribedBy,
  ...props
}: FieldWiring & ComponentProps<"input">) {
  const { errorId, hintId, controlProps } = useFieldWiring(hint, error, callerDescribedBy);
  return (
    <label className="flex flex-col gap-1">
      <span className="text-sm font-medium">{label}</span>
      <input className={inputClass} aria-invalid={controlProps["aria-invalid"]} {...props} aria-describedby={controlProps["aria-describedby"]} />
      <FieldError id={errorId} message={error} />
      <FieldHint id={hintId} hint={hint} />
    </label>
  );
}

/** A labelled `<select>` with the same error/hint wiring as `Field`. */
export function SelectField({
  label,
  hint,
  error,
  children,
  "aria-describedby": callerDescribedBy,
  ...props
}: FieldWiring & ComponentProps<"select">) {
  const { errorId, hintId, controlProps } = useFieldWiring(hint, error, callerDescribedBy);
  return (
    <label className="flex flex-col gap-1">
      <span className="text-sm font-medium">{label}</span>
      <select className={inputClass} aria-invalid={controlProps["aria-invalid"]} {...props} aria-describedby={controlProps["aria-describedby"]}>
        {children}
      </select>
      <FieldError id={errorId} message={error} />
      <FieldHint id={hintId} hint={hint} />
    </label>
  );
}

/** A labelled `<textarea>` with the same error/hint wiring as `Field`. */
export function TextareaField({
  label,
  hint,
  error,
  "aria-describedby": callerDescribedBy,
  ...props
}: FieldWiring & ComponentProps<"textarea">) {
  const { errorId, hintId, controlProps } = useFieldWiring(hint, error, callerDescribedBy);
  return (
    <label className="flex flex-col gap-1">
      <span className="text-sm font-medium">{label}</span>
      <textarea className={inputClass} aria-invalid={controlProps["aria-invalid"]} {...props} aria-describedby={controlProps["aria-describedby"]} />
      <FieldError id={errorId} message={error} />
      <FieldHint id={hintId} hint={hint} />
    </label>
  );
}

/** A checkbox with its label to the right and the same error/hint wiring as `Field`. */
export function CheckboxField({
  label,
  hint,
  error,
  "aria-describedby": callerDescribedBy,
  ...props
}: Omit<FieldWiring, "label"> & { label: ReactNode } & Omit<ComponentProps<"input">, "type">) {
  const { errorId, hintId, controlProps } = useFieldWiring(hint, error, callerDescribedBy);
  return (
    <div className="flex flex-col gap-1">
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 size-4"
          aria-invalid={controlProps["aria-invalid"]}
          {...props}
          aria-describedby={controlProps["aria-describedby"]}
        />
        <span>{label}</span>
      </label>
      <FieldError id={errorId} message={error} />
      <FieldHint id={hintId} hint={hint} />
    </div>
  );
}

/**
 * The per-field error line, rendered by `Field`, `SelectField`, `TextareaField`
 * and `CheckboxField`. Use it directly only for a control none of those cover
 * (e.g. a checkbox group), and link it with aria-describedby yourself.
 */
export function FieldError({ id, message }: { id?: string; message?: string }) {
  if (!message) return null;
  return (
    <span id={id} className="text-sm text-red-700 dark:text-red-400">
      {message}
    </span>
  );
}

/** Summary announced when an action returns only per-field errors. */
export const FIELD_ERRORS_SUMMARY = "입력 내용을 확인해 주세요.";

/**
 * The form's alert region for a `FormState`: the form-level `error` if there is
 * one, otherwise a summary whenever `fieldErrors` is non-empty, so screen
 * readers announce server-side validation failures (the per-field messages
 * themselves are not live regions).
 */
export function FormAlert({ state }: { state: { error?: string; fieldErrors?: object } }) {
  const hasFieldErrors = !!state.fieldErrors && Object.keys(state.fieldErrors).length > 0;
  return <FormError message={state.error ?? (hasFieldErrors ? FIELD_ERRORS_SUMMARY : undefined)} />;
}

export function FormError({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <p role="alert" className="rounded-md bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-400">
      {message}
    </p>
  );
}

export function SubmitButton({
  pending,
  children,
  variant = "primary",
}: {
  pending: boolean;
  children: ReactNode;
  variant?: "primary" | "danger";
}) {
  const color =
    variant === "danger" ? "bg-red-600 text-white" : "bg-foreground text-background";
  return (
    <button
      type="submit"
      disabled={pending}
      className={`w-full rounded-md px-4 py-2.5 text-base font-medium ${color} disabled:opacity-60`}
    >
      {children}
    </button>
  );
}
