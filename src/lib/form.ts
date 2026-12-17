import type { z } from "zod";

/** Per-field error messages, keyed by form field name. */
export type FieldErrors<V> = Partial<Record<keyof V & string, string>>;

/**
 * Return shape for `useActionState`-driven forms.
 *
 * - `V` describes the form's fields (name → value type).
 * - `fieldErrors` holds a message for each field that failed; the UI renders
 *   it next to that input (and `FormAlert` announces a summary).
 * - `error` is a form-level message that belongs to no single field (e.g.
 *   login's deliberately generic "wrong id or password", or an object-level
 *   zod refinement).
 * - `values` echoes fields back so the form can be refilled (React 19 resets
 *   uncontrolled forms after the action). `Echo` names the keys it may hold
 *   (default: none). The type only stops an inline literal from naming another
 *   key; build `values` with `echoValues` (explicit keys, clamped lengths), and
 *   keep the action tests that assert `JSON.stringify(state)` never contains a
 *   password.
 */
export type FormState<V extends object = Record<string, string>, Echo extends keyof V = never> = {
  error?: string;
  fieldErrors?: FieldErrors<V>;
  values?: Partial<Pick<V, Echo>>;
};

/** Pull named string fields out of FormData; non-string (File) or missing fields become undefined. */
export function formFields<K extends string>(
  formData: FormData,
  keys: readonly K[],
): Record<K, string | undefined> {
  const out = {} as Record<K, string | undefined>;
  for (const key of keys) {
    const value = formData.get(key);
    out[key] = typeof value === "string" ? value : undefined;
  }
  return out;
}

/**
 * The values to echo back in `FormState.values`: only the keys of `maxLengths`
 * (never a password), each clamped to its schema maximum so an oversized
 * submission isn't reflected back (an echoed value appears several times in
 * the response). Missing fields become "".
 */
export function echoValues<K extends string>(
  fields: { readonly [key: string]: string | undefined },
  maxLengths: Record<K, number>,
): Record<K, string> {
  const out = {} as Record<K, string>;
  for (const key of Object.keys(maxLengths) as K[]) {
    out[key] = clamp(fields[key] ?? "", maxLengths[key]);
  }
  return out;
}

function clamp(value: string, max: number): string {
  if (value.length <= max) return value;
  let cut = value.slice(0, max);
  // Don't leave half of a surrogate pair at the end.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

/**
 * The first message for each top-level field in a zod error. Issues without a
 * path (object-level refinements) are skipped; `formErrorsFrom` turns those
 * into the form-level `error`.
 */
export function fieldErrorsFrom<V extends object>(error: z.ZodError): FieldErrors<V> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path[0];
    if (typeof key !== "string" && typeof key !== "number") continue;
    out[String(key)] ??= issue.message;
  }
  return out as FieldErrors<V>;
}

/**
 * Split a zod error into the `FormState` error fields: per-field messages in
 * `fieldErrors`, and the first path-less (object-level) message as `error`.
 * An error with no usable issue still yields a generic `error`, so a failed
 * parse is never reported as success. Keys are present only when set.
 */
export function formErrorsFrom<V extends object>(
  error: z.ZodError,
): Pick<FormState<V>, "error" | "fieldErrors"> {
  const fieldErrors = fieldErrorsFrom<V>(error);
  const formIssue = error.issues.find((issue) => issue.path.length === 0);
  const out: Pick<FormState<V>, "error" | "fieldErrors"> = {};
  if (formIssue) out.error = formIssue.message;
  if (Object.keys(fieldErrors).length > 0) out.fieldErrors = fieldErrors;
  if (!out.error && !out.fieldErrors) out.error = firstError(error);
  return out;
}

export function firstError(error: z.ZodError): string {
  return error.issues[0]?.message ?? "입력값을 확인해 주세요.";
}
