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

/** An IPv6 literal's eight 16-bit groups, from `URL.hostname`'s form (`[…]`, hex, at most one `::`), or null. */
function ipv6Groups(hostname: string): number[] | null {
  if (!hostname.startsWith("[") || !hostname.endsWith("]")) return null;
  const text = hostname.slice(1, -1);
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : Number.NaN)));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<number>(halves.length === 2 ? missing : 0).fill(0), ...tail];
  return groups.some(Number.isNaN) ? null : groups;
}

/** 127.0.0.0/8 (this computer) or 0.0.0.0/8 (which reaches this computer too), from an IPv4 address's first octet. */
function isLoopbackOctet(first: number): boolean {
  return first === 127 || first === 0;
}

/**
 * Whether a URL's host is a loopback address: read from the parsed `URL.hostname`,
 * never from the URL's text, which can spell one address many ways. The URL
 * parser already turns `127.1`, `0x7f000001`, `2130706433`, `0177.0.0.1` and
 * `127.0.0.1.` into `127.0.0.1` and `0` into `0.0.0.0`, but keeps
 * `localhost.`, `a.localhost` and an IPv4-mapped IPv6 address as IPv6:
 * - `localhost` and every `*.localhost`, with or without trailing dots
 *   (Chromium resolves them all to loopback);
 * - IPv4 127.0.0.0/8 and 0.0.0.0/8;
 * - IPv6 `::1` and `::`, and an IPv4 address of those two ranges inside an
 *   IPv6 one: mapped (`::ffff:7f00:1`), compatible (`::7f00:1`) or
 *   translated (`::ffff:0:7f00:1`).
 * Not seen here, though they reach this computer too: a name that resolves
 * to loopback through DNS or a hosts file, and this computer's own LAN and
 * link-local addresses (`192.168.0.5`, `fe80::…`).
 */
export function isLoopbackHost(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.+$/, "");
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  const ipv4 = /^(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.exec(name);
  if (ipv4) return isLoopbackOctet(Number(ipv4[1]));
  const groups = ipv6Groups(name);
  if (groups === null) return false;
  const zeros = (from: number, to: number) => groups.slice(from, to).every((group) => group === 0);
  const embedsIpv4 = (zeros(0, 5) && (groups[5] === 0 || groups[5] === 0xffff)) || (zeros(0, 4) && groups[4] === 0xffff && groups[5] === 0);
  // `::` and `::1` are the compatible form of 0.0.0.0 and 0.0.0.1.
  return embedsIpv4 && isLoopbackOctet(groups[6] >> 8);
}

/**
 * What the window does with a navigation to `url`:
 * - `allow` only for the current server's `local` origin, compared exactly
 *   (scheme, host and port: `http://localhost:<local>` or another port is a
 *   different origin), and never with user info in the URL;
 * - `deny` for any other loopback URL (`isLoopbackHost`: another port,
 *   another spelling of loopback, the LAN port over https on loopback),
 *   whether a server is ready or not: another local program can listen
 *   there, and neither the window (whose cookies go to every port of the
 *   host) nor the system browser should hand it a page's address, which can
 *   hold an invite code (`/join/<code>`);
 * - `external` for any other `http:` or `https:` URL without user info,
 *   which opens in the system browser: this computer's own LAN or link-local
 *   address on another port too, and a name that resolves to loopback
 *   through DNS or a hosts file, which `isLoopbackHost` can't see;
 * - `deny` for everything else (`file:`, `javascript:`, `data:`, custom
 *   schemes, URLs that don't parse), and for the local origin too while no
 *   server is ready (`allowedOrigin` null).
 *
 * Where it applies (main.ts): `will-frame-navigate`, `will-navigate`,
 * `will-redirect` and the window-open handler. Electron emits the first two
 * only for navigations the page starts, not for `loadURL`, `reload()` or a
 * Back the app starts; of those, only a redirect reaches `will-redirect`. So
 * the app loads nothing but the local origin itself and its own `data:`
 * status page (`statusPage` in pages.ts: no script, `default-src 'none'`),
 * never calls `reload()`, and clears the history it would go back through
 * (recovery.ts).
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
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "deny";
  if (isLoopbackHost(parsed.hostname)) return "deny";
  return "external";
}

/**
 * The only permission the window may use: `clipboard-sanitized-write` (the
 * invite link's copy button), and only from the current `local` origin.
 * Everything else is denied, in the request and the check handlers alike.
 */
export function permissionAllowed(permission: string, requestingOrigin: string | null | undefined, allowedOrigin: string | null): boolean {
  return permission === "clipboard-sanitized-write" && allowedOrigin !== null && requestingOrigin === allowedOrigin;
}
