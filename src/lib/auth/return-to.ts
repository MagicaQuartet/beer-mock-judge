/**
 * Where to send the user after login / sign-up, from an untrusted `?next=`
 * value. Only same-origin paths survive; anything else becomes "/".
 *
 * Three layers, each with its own job (return-to.test.ts has a case that
 * fails if any one is removed):
 *  1. Raw pre-check: a string that starts with "/", has no backslash (browsers
 *     read "\" as "/") and no control characters (the URL parser strips tabs
 *     and newlines), within a raw size bound.
 *  2. Origin check: resolve against a placeholder origin with the WHATWG URL
 *     parser and require the origin to be unchanged. This is what rejects
 *     "//host" and "///host".
 *  3. Output check: the NORMALISED path must still start with exactly one "/"
 *     ("/.//evil.com" normalises to "//evil.com", which a browser would treat
 *     as protocol-relative) and fit RETURN_TO_MAX_LENGTH.
 *
 * The cap applies to the normalised output, so the function is idempotent:
 * whatever it returns survives a second pass (page → hidden field → action).
 */
const PLACEHOLDER_ORIGIN = "http://return-to.invalid";
/** Maximum length of a returned (normalised, percent-encoded) path. */
export const RETURN_TO_MAX_LENGTH = 1024;
/** Raw inputs longer than this are rejected before parsing (bounds parser work). */
const RAW_MAX_LENGTH = 2 * RETURN_TO_MAX_LENGTH;
const FALLBACK = "/";

// C0 controls, DEL, C1 controls, and backslash.
const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\\]/;

export function safeReturnTo(raw: unknown): string {
  // 1. Raw pre-check.
  if (typeof raw !== "string") return FALLBACK;
  if (raw.length === 0 || raw.length > RAW_MAX_LENGTH) return FALLBACK;
  if (raw[0] !== "/") return FALLBACK;
  if (FORBIDDEN_CHARS.test(raw)) return FALLBACK;

  // 2. Origin check.
  let url: URL;
  try {
    url = new URL(raw, PLACEHOLDER_ORIGIN);
  } catch {
    return FALLBACK;
  }
  if (url.origin !== PLACEHOLDER_ORIGIN) return FALLBACK;

  // 3. Output check.
  const path = url.pathname + url.search + url.hash;
  if (!path.startsWith("/") || path.startsWith("//")) return FALLBACK;
  if (path.length > RETURN_TO_MAX_LENGTH) return FALLBACK;
  return path;
}

/**
 * `path` with `next=<returnTo>` added to its query, e.g. the login / sign-up
 * cross-links or a logged-out redirect to `/login`. `returnTo` is
 * re-sanitised, and the default "/" is left off.
 */
export function withReturnTo(path: string, returnTo: unknown): string {
  const next = safeReturnTo(returnTo);
  if (next === FALLBACK) return path;
  const url = new URL(path, PLACEHOLDER_ORIGIN);
  url.searchParams.set("next", next);
  return url.pathname + url.search + url.hash;
}

/** The sanitised `next` from a page's `searchParams`. A repeated key arrives as an array and is ignored. */
export function returnToParam(searchParams: { next?: string | string[] }): string {
  return safeReturnTo(searchParams.next);
}
