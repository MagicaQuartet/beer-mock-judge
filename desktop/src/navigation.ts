// The window's navigation and permission policy (§7). Pure.

export type NavigationDecision = "allow" | "external" | "deny";

/** `url`'s origin, or null when it doesn't parse. */
export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * What the window does with a navigation to `url`:
 * - `allow` only for the current server's `local` origin, compared exactly
 *   (scheme, host and port: `http://localhost:<local>` or another port is a
 *   different origin), and never with user info in the URL;
 * - `external` for any other `http:` or `https:` URL without user info,
 *   which opens in the system browser;
 * - `deny` for everything else (`file:`, `javascript:`, `data:`, custom
 *   schemes, URLs that don't parse), and for every URL while no server is
 *   ready (`allowedOrigin` null).
 */
export function navigationDecision(url: string, allowedOrigin: string | null): NavigationDecision {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "deny";
  }
  if (parsed.username !== "" || parsed.password !== "") return "deny";
  if (allowedOrigin !== null && parsed.origin === allowedOrigin) return "allow";
  if (parsed.protocol === "http:" || parsed.protocol === "https:") return "external";
  return "deny";
}

/**
 * The only permission the window may use: `clipboard-sanitized-write` (the
 * invite link's copy button), and only from the current `local` origin.
 * Everything else is denied, in the request and the check handlers alike.
 */
export function permissionAllowed(permission: string, requestingOrigin: string | null | undefined, allowedOrigin: string | null): boolean {
  return permission === "clipboard-sanitized-write" && allowedOrigin !== null && requestingOrigin === allowedOrigin;
}
