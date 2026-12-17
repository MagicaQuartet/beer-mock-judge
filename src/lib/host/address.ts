// Port and address checks shared by `npm run host` (src/lib/host/lan.ts) and
// the standalone server entry (src/lib/standalone/server-env.ts). One copy, so
// the two can't drift apart; each caller words its own Korean message.
import { BlockList, isIP } from "node:net";

export const DEFAULT_PORT = 3000;

/** A TCP port written as plain digits, 1–65535; null for anything else. */
export function parsePort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : null;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** The four octets of a dotted IPv4 address, or null. */
export function ipv4Octets(address: string): number[] | null {
  const m = IPV4.exec(address);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every((o) => o <= 255) ? octets : null;
}

const HOST_NAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

/**
 * A DNS name or an IPv4 address to show participants. An all-numeric dotted
 * name is meant as an IPv4 address, so it must be a valid one (`999.1.1.1`
 * and `192.168.0` are refused).
 */
export function isHostName(host: string): boolean {
  if (!HOST_NAME.test(host)) return false;
  return !/^[\d.]+$/.test(host) || ipv4Octets(host) !== null;
}

/** IPv4 multicast, the limited broadcast and IPv6 multicast: no TCP server can listen there. */
const MULTICAST_OR_BROADCAST = new BlockList();
MULTICAST_OR_BROADCAST.addSubnet("224.0.0.0", 4, "ipv4");
MULTICAST_OR_BROADCAST.addAddress("255.255.255.255", "ipv4");
MULTICAST_OR_BROADCAST.addSubnet("ff00::", 8, "ipv6");

/**
 * `host`, an IPv6 literal `isIP` accepts, without its `%zone`. libuv's parser
 * behind `BlockList.check` (`uv_ip6_addr`, libuv 1.52 and earlier) keeps only
 * the first 39 characters before a `%`, so a longer zoned spelling (possible
 * only with an embedded IPv4 part) fails to parse or is read as another
 * address. Stripped first, every spelling is checked by its value.
 */
function withoutZone(host: string): string {
  const zone = host.indexOf("%");
  return zone === -1 ? host : host.slice(0, zone);
}

/**
 * A multicast IP literal or the limited broadcast 255.255.255.255, in any
 * spelling `BlockList` maps (`FF02::1`, an IPv4-mapped `::ffff:224.0.0.1`,
 * but not the IPv4-compatible `::224.0.0.1`), with or without a zone, which
 * is dropped before the check (`withoutZone`). Listening there fails (EINVAL
 * on macOS). A subnet's broadcast address (`192.168.0.255` on a /24) isn't
 * one: it depends on this computer's interfaces, so the standalone entry
 * refuses it at start as an address this computer doesn't have
 * (`hostBindable`).
 */
export function isMulticastOrBroadcast(host: string): boolean {
  const family = isIP(host);
  if (family === 4) return MULTICAST_OR_BROADCAST.check(host, "ipv4");
  return family === 6 && MULTICAST_OR_BROADCAST.check(withoutZone(host), "ipv6");
}

const LINK_LOCAL = new BlockList();
LINK_LOCAL.addSubnet("fe80::", 10, "ipv6");

/**
 * An IPv6 link-local literal (fe80::/10), in any spelling and with or without
 * a zone, which is dropped before the check (`withoutZone`): `fe80::1`,
 * `FE80::0001`, `fe80::1%en0`. Not the deprecated site-local fec0::/10 or a
 * unique local fc00::/7 address, which bind like any other. A link-local
 * address serves no one: without a zone the listen fails (EADDRNOTAVAIL on
 * macOS) or other devices can't reach it, and no URL can carry a zone.
 *
 * The `isIP(host) === 6` gate keeps strings that `isIP` rejects but
 * `BlockList` would still parse and match, such as an empty zone (`fe80::1%`)
 * or two zones (`fe80::1%lo0%en0`), out of this class: `parseServerEnv`
 * refuses them with its generic message.
 */
export function isIpv6LinkLocal(host: string): boolean {
  return isIP(host) === 6 && LINK_LOCAL.check(withoutZone(host), "ipv6");
}

const MAPPED_WILDCARD = new BlockList();
MAPPED_WILDCARD.addAddress("::ffff:0.0.0.0", "ipv6");

/**
 * `0.0.0.0` written as an IPv4-mapped IPv6 address, in any spelling
 * (`::ffff:0.0.0.0`, `::ffff:0:0`), with or without a zone, which is dropped
 * before the check like the other helpers do (`withoutZone`; no spelling of
 * this address is over 39 characters, so here the strip changes nothing).
 * Node listens on every interface over IPv4 there, but macOS reports the
 * bound address as `::`, so Next sends its own requests to `[::1]`, which
 * that listener refuses.
 *
 * The IPv4 `0.0.0.0` never matches: the check passes the `"ipv6"` family,
 * and `0.0.0.0` doesn't parse as IPv6. The `isIP(host) === 6` gate does
 * something else: it keeps strings that `isIP` rejects but `BlockList` would
 * still parse and match, such as an empty zone (`::ffff:0.0.0.0%`), out of
 * this class; `parseServerEnv` refuses them with its generic message.
 */
export function isMappedIpv4Wildcard(host: string): boolean {
  return isIP(host) === 6 && MAPPED_WILDCARD.check(withoutZone(host), "ipv6");
}

/**
 * An address a server may bind: an IP literal (`127.0.0.1`, `0.0.0.0`, `::`,
 * `::1`, a LAN address) or `localhost`. Machine names are refused, since a
 * shell may export the machine's own name as `HOSTNAME`, and so are spellings
 * Node would still bind to every interface, such as `0`, `0x0` and
 * `::ffff:0.0.0.0` (`isMappedIpv4Wildcard`), multicast addresses and the
 * limited broadcast (`isMulticastOrBroadcast`), an IPv6 link-local address
 * (`isIpv6LinkLocal`), and an IPv6 literal with a zone (`::1%lo0`): Node
 * listens there, but no URL can carry a zone, so Next fails every request.
 * Used by the standalone entry only (`parseServerEnv`).
 */
export function isBindAddress(host: string): boolean {
  return (
    host === "localhost" ||
    (isIP(host) !== 0 &&
      !host.includes("%") &&
      !isMulticastOrBroadcast(host) &&
      !isIpv6LinkLocal(host) &&
      !isMappedIpv4Wildcard(host))
  );
}
