import { describe, expect, it } from "vitest";
import {
  DEFAULT_PORT,
  ipv4Octets,
  isBindAddress,
  isHostName,
  isIpv6LinkLocal,
  isMappedIpv4Wildcard,
  isMulticastOrBroadcast,
  parsePort,
} from "@/lib/host/address";
import { DEFAULT_PORT as LAN_DEFAULT_PORT } from "@/lib/host/lan";
import { DEFAULT_PORT as STANDALONE_DEFAULT_PORT } from "@/lib/standalone/server-env";

describe("address checks shared by npm run host and the standalone entry", () => {
  it("has one default port", () => {
    expect([LAN_DEFAULT_PORT, STANDALONE_DEFAULT_PORT]).toEqual([DEFAULT_PORT, DEFAULT_PORT]);
  });

  it("parses a port written as 1–65535 in plain digits", () => {
    expect(parsePort("1")).toBe(1);
    expect(parsePort("65535")).toBe(65535);
    for (const raw of ["0", "65536", "80a", "-1", "3000.5", "", " 80", "123456"]) expect(parsePort(raw), raw).toBeNull();
  });

  it("reads dotted IPv4 octets", () => {
    expect(ipv4Octets("192.168.0.255")).toEqual([192, 168, 0, 255]);
    expect(ipv4Octets("999.1.1.1")).toBeNull();
    expect(ipv4Octets("192.168.0")).toBeNull();
  });

  it("takes a DNS name or a valid IPv4 address as a host to show participants", () => {
    for (const host of ["my-laptop.local", "192.168.0.255", "localhost"]) expect(isHostName(host), host).toBe(true);
    for (const host of ["999.1.1.1", "192.168.0", "evil/path", "-bad", "exa mple"]) expect(isHostName(host), host).toBe(false);
  });

  it("takes only IP literals and localhost as a bind address", () => {
    for (const host of ["127.0.0.1", "0.0.0.0", "::", "::1", "192.168.0.10", "localhost", "fec0::1", "fd00::1", "::ffff:127.0.0.1"]) {
      expect(isBindAddress(host), host).toBe(true);
    }
    for (const host of ["0", "0x0", "my-mac.local", "example.com", "999.1.1.1", ":", "LOCALHOST "]) {
      expect(isBindAddress(host), host).toBe(false);
    }
  });

  // net.isIP accepts these, but no URL can carry a zone, so Next would fail every request.
  it("refuses an IPv6 literal with a zone as a bind address", () => {
    for (const host of ["::1%lo0", "::%lo0", "fe80::1%en0", "fe80::1%5", "::ffff:0.0.0.0%lo0"]) expect(isBindAddress(host), host).toBe(false);
  });

  // fe80::/10 by value, zone or not; not the site-local fec0::/10 next to it, nor a unique local fc00::/7 address.
  it("refuses an IPv6 link-local address as a bind address, in any spelling", () => {
    for (const host of ["fe80::1", "FE80::0001", "fe80::1%en0", "febf:ffff::1"]) {
      expect(isIpv6LinkLocal(host), host).toBe(true);
      expect(isBindAddress(host), host).toBe(false);
    }
    for (const host of ["fec0::1", "fd00::1", "fc00::1", "::1", "::", "::ffff:169.254.0.1", "169.254.0.1", "localhost"]) {
      expect(isIpv6LinkLocal(host), host).toBe(false);
    }
  });

  // macOS reports that bind as ::, so Next's own requests go to [::1], which the IPv4-only listener refuses.
  it("refuses 0.0.0.0 in IPv6 form as a bind address, in any spelling, but not 0.0.0.0 itself", () => {
    for (const host of ["::ffff:0.0.0.0", "::ffff:0:0", "0:0:0:0:0:ffff:0.0.0.0", "::FFFF:0000:0000", "::ffff:0.0.0.0%lo0"]) {
      expect(isMappedIpv4Wildcard(host), host).toBe(true);
      expect(isBindAddress(host), host).toBe(false);
    }
    // The check passes the "ipv6" family, and the IPv4 0.0.0.0 doesn't parse as IPv6, so it never
    // matches (with or without the isIP gate, which the next test pins).
    for (const host of ["0.0.0.0", "::", "::0.0.0.0", "::ffff:127.0.0.1", "localhost"]) expect(isMappedIpv4Wildcard(host), host).toBe(false);
    expect(isBindAddress("0.0.0.0")).toBe(true);
  });

  // #75: each helper's `isIP(host) === 6` gate keeps strings that isIP rejects, but that BlockList
  // still parses and matches once their zone is cut off, out of its class (they get parseServerEnv's
  // generic message). Deleting the gate from any one helper fails here.
  it("keeps strings isIP rejects out of the link-local, IPv6-form 0.0.0.0 and multicast classes", () => {
    for (const host of ["fe80::1%", "fe80::1%lo0%en0", "fe80::1%lo 0"]) expect(isIpv6LinkLocal(host), host).toBe(false);
    for (const host of ["::ffff:0.0.0.0%", "::ffff:0.0.0.0%lo0%en0"]) expect(isMappedIpv4Wildcard(host), host).toBe(false);
    for (const host of ["ff02::1%", "ff02::1%lo0%en0"]) expect(isMulticastOrBroadcast(host), host).toBe(false);
    for (const host of ["fe80::1%", "::ffff:0.0.0.0%", "ff02::1%"]) expect(isBindAddress(host), host).toBe(false);
  });

  // #75: libuv's parser behind BlockList.check (libuv 1.52 and earlier) keeps only the first 39
  // characters before a `%`. These spellings are longer (only an embedded IPv4 part makes that
  // possible), and their 39-character cut doesn't parse, so without stripping the zone first they
  // matched no class. A 40-character spelling whose cut still parses (fe80:…:ffff:10.2.3.255%lo0 reads
  // as fe80::ffff:a02:319, still link-local) would pass without the strip, so it proves nothing.
  it("checks a zoned spelling longer than 39 characters by its value", () => {
    const linkLocal = "fe80:0000:0000:0000:0000:0000:100.100.1.1%lo0";
    const multicast = "0000:0000:0000:0000:0000:ffff:239.255.255.250%lo0";
    expect(linkLocal.indexOf("%")).toBe(41);
    expect(multicast.indexOf("%")).toBe(45);
    expect(isIpv6LinkLocal(linkLocal)).toBe(true);
    expect(isMulticastOrBroadcast(multicast)).toBe(true);
    for (const host of [linkLocal, multicast]) expect(isBindAddress(host), host).toBe(false);
    // No spelling of ::ffff:0.0.0.0 is longer than 39 characters (37 with an embedded IPv4 part, 39
    // all in hex), so its strip changes nothing; the longest spelling still matches.
    const mappedWildcard = "0000:0000:0000:0000:0000:ffff:0000:0000%lo0";
    expect(mappedWildcard.indexOf("%")).toBe(39);
    expect(isMappedIpv4Wildcard(mappedWildcard)).toBe(true);
  });

  // No TCP server can listen on these: macOS fails with EINVAL. ff15::1, ff3e::8000:1 and
  // ff80::1 sit past ff00::/9–/13, so a narrower IPv6 range fails here.
  it("refuses multicast addresses and the limited broadcast as a bind address, in any spelling", () => {
    const refused = [
      "224.0.0.1",
      "239.255.255.255",
      "255.255.255.255",
      "ff02::1",
      "FF05::2",
      "ff15::1",
      "ff3e::8000:1",
      "ff80::1",
      "fff2::1",
      "::ffff:224.0.0.1",
      "::ffff:e000:1",
    ];
    for (const host of refused) {
      expect(isMulticastOrBroadcast(host), host).toBe(true);
      expect(isBindAddress(host), host).toBe(false);
    }
    // Their neighbours are ordinary addresses.
    for (const host of ["223.255.255.255", "240.0.0.1", "255.255.255.254", "fec0::1", "::ffff:192.168.0.1", "::", "0.0.0.0"]) {
      expect(isMulticastOrBroadcast(host), host).toBe(false);
      expect(isBindAddress(host), host).toBe(true);
    }
    for (const host of ["localhost", "my-mac.local", "0"]) expect(isMulticastOrBroadcast(host), host).toBe(false);
  });
});
