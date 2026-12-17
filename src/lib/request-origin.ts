/** A plain `name[:port]` / `IPv4[:port]` / `[IPv6][:port]` host. */
const HOST = /^(?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;

/**
 * The site origin a request reached us at, for links shown back to the same
 * viewer: `x-forwarded-host` (first value) or `Host`, and `x-forwarded-proto`
 * when it is http or https (else http). Null when the host isn't a plain
 * `name[:port]` / `IPv4[:port]` / `[IPv6][:port]`, so a forged header can't
 * inject anything into the URL.
 */
export function requestOrigin(headers: { get(name: string): string | null }): string | null {
  const host = (headers.get("x-forwarded-host") ?? headers.get("host"))?.split(",")[0].trim() ?? "";
  if (!HOST.test(host)) return null;
  const forwardedProto = headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : "http";
  return `${proto}://${host}`;
}

/**
 * Whether an origin's host is unreachable from a phone: this machine only
 * (`localhost`, 127.0.0.0/8, `[::1]`) or the unspecified address (0.0.0.0/8,
 * `[::]`), which `next dev -H 0.0.0.0` prints as its "Network" URL and some
 * browsers open on the laptop itself.
 */
export function isLoopbackOrigin(origin: string): boolean {
  const host = origin.replace(/^https?:\/\//, "").replace(/:\d{1,5}$/, "").toLowerCase();
  return (
    host === "localhost" || host === "[::1]" || host === "[::]" || /^(?:127|0)\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * `BJCP_LAN_ORIGIN` as `npm run host` sets it (`http://<LAN IP>:<port>`), or
 * null when it is unset or not a plain http(s) origin.
 */
export function lanOrigin(value: string | undefined): string | null {
  const m = value?.trim().match(/^(https?):\/\/([^/?#]+)$/);
  return m && HOST.test(m[2]) && !isLoopbackOrigin(value!.trim()) ? `${m[1]}://${m[2]}` : null;
}

/**
 * The origin to build an invite link and QR code on: the request's own
 * origin, except that a loopback one (the head on the hosting laptop's
 * `localhost`) is replaced by the LAN origin `npm run host` passed in, since
 * no phone can reach `localhost`. `origin` is null when there is none to use;
 * `loopback` says that was because the page was opened on loopback.
 */
export function inviteOrigin(
  headers: { get(name: string): string | null },
  lanOriginEnv: string | undefined,
): { origin: string | null; loopback: boolean } {
  const origin = requestOrigin(headers);
  if (origin === null || !isLoopbackOrigin(origin)) return { origin, loopback: false };
  return { origin: lanOrigin(lanOriginEnv), loopback: true };
}
