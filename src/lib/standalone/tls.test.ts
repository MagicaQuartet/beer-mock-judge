import "reflect-metadata";
import { createPrivateKey, KeyObject, webcrypto, X509Certificate } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, type Stats, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as x509 from "@peculiar/x509";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CERT_BACKDATE_MS,
  CERT_RENEW_DAYS,
  CERT_VALIDITY_DAYS,
  certificateAddresses,
  certificateProblem,
  certificateSan,
  ensureCertificate,
  generateCertificate,
  ipBytes,
  ipText,
  LEFTOVER_AGE_MS,
  LOCK_FILE,
  LOCK_WAIT_MS,
  MAX_EARLIER_ADDRESSES,
  mustCoverAddresses,
  nodeTlsFs,
  SUBJECT,
  TLS_FILES,
  type TlsFs,
} from "@/lib/standalone/tls";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-15T09:00:00Z");

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Already gone.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "beer-mock-judge-tls-")));
  tempDirs.push(dir);
  return dir;
}

const mode = (file: string) => statSync(file).mode & 0o777;

/** Sets `file`'s modification time `ms` back. */
const age = (file: string, ms: number) => utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));

/**
 * `fs` whose `openSync` and `lstatSync` count their calls at `lock` and throw ESENTINEL after
 * 1000 each: a lock loop that retries without waiting is a synchronous loop no test timeout
 * interrupts, so this makes it fail instead of hanging the worker. Both are counted because a
 * loop that swallows open errors swallows the open sentinel too (LK12, PR #78 round 3).
 */
function guardedLock(lock: string, fs: TlsFs = nodeTlsFs): { fs: TlsFs; opens: () => number; lstats: () => number } {
  let opens = 0;
  let lstats = 0;
  const sentinel = () => Object.assign(new Error("looping"), { code: "ESENTINEL" });
  const openSync: TlsFs["openSync"] = (file, flags, m) => {
    if (file === lock && ++opens > 1000) throw sentinel();
    return fs.openSync(file, flags, m);
  };
  const lstatSync: TlsFs["lstatSync"] = (file) => {
    if (file === lock && ++lstats > 1000) throw sentinel();
    return fs.lstatSync(file);
  };
  return { fs: { ...fs, openSync, lstatSync }, opens: () => opens, lstats: () => lstats };
}

/** The per-start temp file names `ensureCertificate` writes: `<name>.<pid>-<hex>.partial`. */
const TEMP = (name: string) => new RegExp(`^${name.replace(".", "\\.")}\\.${process.pid}-[0-9a-f]{8}\\.partial$`);

// The key of a pair made by "another install".
let otherKey = "";
beforeAll(async () => {
  otherKey = (await generateCertificate(["127.0.0.1"], NOW)).key;
});

describe("ipBytes / ipText", () => {
  it("reads every spelling of an address as the same bytes, an IPv4-mapped one as IPv4", () => {
    const same = (spellings: string[]) => new Set(spellings.map((s) => ipBytes(s)!.toString("hex"))).size;
    expect(same(["::1", "0:0:0:0:0:0:0:1", "0000:0000:0000:0000:0000:0000:0000:0001", "::0001"])).toBe(1);
    expect(same(["fd00::1", "FD00:0:0:0:0:0:0:1", "fd00:0::0:1"])).toBe(1);
    expect(same(["192.168.0.10", "::ffff:192.168.0.10", "::FFFF:c0a8:a", "0:0:0:0:0:ffff:192.168.0.10"])).toBe(1);
    expect(ipBytes("::ffff:192.168.0.10")).toHaveLength(4);
    // The IPv4-compatible form is a different (IPv6) address.
    expect(ipBytes("::192.168.0.10")).toHaveLength(16);
    expect(ipBytes("fe80::1%en0")!.toString("hex")).toBe(ipBytes("fe80::1")!.toString("hex"));
    for (const notIp of ["localhost", "", "999.1.1.1", "::g", "1.2.3"]) expect(ipBytes(notIp), notIp).toBeNull();
  });

  it("writes dotted IPv4 or eight hex groups, which the certificate generator reads", () => {
    expect(ipText(ipBytes("::ffff:10.0.0.1")!)).toBe("10.0.0.1");
    expect(ipText(ipBytes("::1")!)).toBe("0:0:0:0:0:0:0:1");
    expect(ipText(ipBytes("2001:DB8::a:1")!)).toBe("2001:db8:0:0:0:0:a:1");
    expect(ipText(ipBytes("::10.0.0.1")!)).toBe("0:0:0:0:0:0:a00:1");
  });
});

describe("mustCoverAddresses", () => {
  const lan = () => ["192.168.0.10", "10.0.0.5"];

  it("covers a specific HOSTNAME itself, by value", () => {
    expect(mustCoverAddresses("192.168.0.10", lan)).toEqual(["192.168.0.10"]);
    expect(mustCoverAddresses("::ffff:192.168.0.10", lan)).toEqual(["192.168.0.10"]);
    expect(mustCoverAddresses("FD00::0001", lan)).toEqual(["fd00:0:0:0:0:0:0:1"]);
    expect(mustCoverAddresses("127.0.0.1", lan)).toEqual(["127.0.0.1"]);
  });

  it("covers the LAN addresses for 0.0.0.0 and every spelling of ::", () => {
    for (const wildcard of ["0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0"]) {
      expect(mustCoverAddresses(wildcard, lan), wildcard).toEqual(["192.168.0.10", "10.0.0.5"]);
    }
  });

  it("adds nothing for localhost, and counts an unreadable interface list as empty", () => {
    expect(mustCoverAddresses("localhost", lan)).toEqual([]);
    const unreadable = () => {
      throw new Error("uv_interface_addresses returned Unknown system error 1");
    };
    expect(mustCoverAddresses("0.0.0.0", unreadable)).toEqual([]);
  });
});

describe("certificateSan", () => {
  it("names loopback, then the current addresses, then earlier ones, each address once by value", () => {
    expect(certificateSan(["192.168.0.10", "::ffff:192.168.0.10"], ["0:0:0:0:0:0:0:1", "10.0.0.5", "::ffff:192.168.0.10"])).toEqual([
      "127.0.0.1",
      "0:0:0:0:0:0:0:1",
      "192.168.0.10",
      "10.0.0.5",
    ]);
  });

  it("reads a certificate's addresses as Node prints them back, by value", async () => {
    const { cert } = await generateCertificate(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10", "fd00:0:0:0:0:0:0:1"], NOW);
    expect(certificateAddresses(new X509Certificate(cert))).toEqual(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10", "fd00:0:0:0:0:0:0:1"]);
  });

  // The spec's number, pinned as a literal: a change to the constant alone fails here.
  it("keeps at most 8 earlier addresses, the most recent first", () => {
    expect(MAX_EARLIER_ADDRESSES).toBe(8);
    const earlier = Array.from({ length: 10 }, (_, i) => `10.0.0.${i + 1}`);
    const san = certificateSan(["192.168.0.10"], earlier);
    expect(san).toHaveLength(11);
    expect(san).toEqual(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10", ...earlier.slice(0, 8)]);
  });

  // Anyone who connects reads the certificate; a public address tells where the laptop was before.
  it("carries over only addresses that are only ever local, and keeps a current public one", () => {
    const local = ["10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.1", "100.64.0.1", "169.254.1.1", "fd00:0:0:0:0:0:0:5", "fe80:0:0:0:0:0:0:5"];
    const publicOnes = ["203.0.113.5", "172.32.0.1", "100.128.0.1", "8.8.8.8", "2001:db8:0:0:0:0:0:1", "::ffff:198.51.100.7"];
    expect(certificateSan(["198.51.100.20"], [...publicOnes, ...local])).toEqual(["127.0.0.1", "0:0:0:0:0:0:0:1", "198.51.100.20", ...local]);
    expect(certificateSan(["192.168.0.10"], ["::ffff:10.0.0.9"])).toEqual(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10", "10.0.0.9"]);
    // Near the top of 100.64/10, both halves of fc00::/7, and near the top of fe80::/10, so a narrower range drops one.
    const topOfRanges = ["100.127.255.254", "fc00:0:0:0:0:0:0:5", "fdff:0:0:0:0:0:0:5", "febf:0:0:0:0:0:0:5"];
    expect(certificateSan(["192.168.0.10"], topOfRanges)).toEqual(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10", ...topOfRanges]);
  });
});

/** A pair like `generateCertificate`'s but without the EKU extension (an older tool's certificate), or without `DNS:localhost`. */
async function otherToolsCertificate(addresses: string[], { eku = false, localhost = true } = {}): Promise<{ key: string; cert: string }> {
  const crypto = webcrypto as unknown as Crypto;
  const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
  const keys = (await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
  const cert = await x509.X509CertificateGenerator.createSelfSigned(
    {
      name: "CN=test",
      notBefore: new Date(NOW.getTime() - DAY),
      notAfter: new Date(NOW.getTime() + 300 * DAY),
      signingAlgorithm: algorithm,
      keys,
      extensions: [
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        ...(eku ? [new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth])] : []),
        new x509.SubjectAlternativeNameExtension([
          ...(localhost ? [{ type: "dns" as const, value: "localhost" }] : []),
          ...addresses.map((value) => ({ type: "ip" as const, value })),
        ]),
      ],
    },
    crypto,
  );
  return { key: KeyObject.from(keys.privateKey).export({ type: "pkcs8", format: "pem" }) as string, cert: cert.toString("pem") };
}

describe("generateCertificate", () => {
  it("makes a P-256/SHA-256 server certificate phones accept: SAN, KU, EKU, CA:false, 397 days", async () => {
    const { key, cert } = await generateCertificate(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10", "fd00:0:0:0:0:0:0:1"], NOW);
    const node = new X509Certificate(cert);
    expect(node.subjectAltName).toBe(
      "DNS:localhost, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1, IP Address:192.168.0.10, IP Address:FD00:0:0:0:0:0:0:1",
    );
    expect(node.checkIP("192.168.0.10")).toBe("192.168.0.10");
    expect(node.checkIP("fd00::1")).toBe("fd00::1");
    expect(node.checkIP("192.168.0.11")).toBeUndefined();
    expect(node.checkHost("localhost")).toBe("localhost");
    expect(node.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]); // EKU serverAuth (Node calls the EKU list keyUsage)
    expect(node.ca).toBe(false);
    expect(node.checkPrivateKey(createPrivateKey(key))).toBe(true);
    expect(node.verify(node.publicKey)).toBe(true); // self-signed
    expect(createPrivateKey(key).asymmetricKeyDetails).toEqual({ namedCurve: "prime256v1" });
    expect(key).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);
    // Validity: 397 days from a day before now (literals: the spec's numbers, not the constants').
    expect([CERT_VALIDITY_DAYS, CERT_BACKDATE_MS]).toEqual([397, 24 * 60 * 60 * 1000]);
    expect(Date.parse(node.validFrom)).toBe(NOW.getTime() - DAY);
    expect(Date.parse(node.validTo) - Date.parse(node.validFrom)).toBe(397 * DAY);
    // The whole name, comma-free: @peculiar/x509 would cut the CN at a comma.
    expect(SUBJECT).toBe("CN=beer-mock-judge self-signed (this computer)");
    expect(node.subject).toBe("CN=beer-mock-judge self-signed (this computer)");

    const parsed = new x509.X509Certificate(cert);
    expect(parsed.signatureAlgorithm).toMatchObject({ name: "ECDSA", hash: { name: "SHA-256" } });
    const ku = parsed.getExtension(x509.KeyUsagesExtension)!;
    expect([ku.usages, ku.critical]).toEqual([x509.KeyUsageFlags.digitalSignature, true]);
    const eku = parsed.getExtension(x509.ExtendedKeyUsageExtension)!;
    expect(eku.usages).toEqual([x509.ExtendedKeyUsage.serverAuth]);
    const basic = parsed.getExtension(x509.BasicConstraintsExtension)!;
    expect([basic.ca, basic.critical]).toEqual([false, true]);
    expect(parsed.getExtension(x509.SubjectKeyIdentifierExtension)).toBeTruthy();
    expect(parsed.subject).toBe(parsed.issuer);
    expect(parsed.subject).not.toMatch(/bjcp/i);
  });

  it("gives every certificate a random positive serial of 128 bits", async () => {
    const serials = await Promise.all([1, 2, 3].map(async () => new X509Certificate((await generateCertificate([], NOW)).cert).serialNumber));
    expect(new Set(serials).size).toBe(3);
    // Node prints the serial's hex without the sign byte the encoder adds when the top bit is set.
    for (const serial of serials) expect(serial.length).toBeLessThanOrEqual(32);
    expect(serials.some((serial) => serial.length >= 30)).toBe(true);
  });
});

describe("certificateProblem", () => {
  const mustCover = ["192.168.0.10"];

  it("finds nothing wrong with a fresh pair for the addresses it covers, in any spelling", async () => {
    const { key, cert } = await generateCertificate(certificateSan(mustCover, []), NOW);
    expect(certificateProblem(cert, key, mustCover, NOW)).toBeNull();
    expect(certificateProblem(cert, key, ["::ffff:192.168.0.10", "::1", "0:0:0:0:0:0:0:1"], NOW)).toBeNull();
  });

  it("finds a key that isn't the certificate's, and a pair that doesn't parse", async () => {
    const one = await generateCertificate(certificateSan(mustCover, []), NOW);
    const other = await generateCertificate(certificateSan(mustCover, []), NOW);
    expect(certificateProblem(one.cert, other.key, mustCover, NOW)).toBe("key");
    expect(certificateProblem("not a certificate", one.key, mustCover, NOW)).toBe("unreadable");
    expect(certificateProblem(one.cert, "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n", mustCover, NOW)).toBe("unreadable");
  });

  it("finds a certificate without the serverAuth extended key usage", async () => {
    const { key, cert } = await otherToolsCertificate(certificateSan(mustCover, []));
    expect(new X509Certificate(cert).keyUsage).toBeUndefined();
    expect(certificateProblem(cert, key, mustCover, NOW)).toBe("eku");
  });

  it("finds one not valid yet, or with fewer than 30 days left", async () => {
    expect(CERT_RENEW_DAYS).toBe(30);
    const { key, cert } = await generateCertificate(certificateSan(mustCover, []), NOW);
    const notAfter = Date.parse(new X509Certificate(cert).validTo);
    expect(certificateProblem(cert, key, mustCover, new Date(NOW.getTime() - DAY - 1000))).toBe("notYetValid");
    expect(certificateProblem(cert, key, mustCover, new Date(NOW.getTime() - DAY))).toBeNull();
    expect(certificateProblem(cert, key, mustCover, new Date(notAfter - 30 * DAY))).toBeNull();
    expect(certificateProblem(cert, key, mustCover, new Date(notAfter - 30 * DAY + 1000))).toBe("expiring");
  });

  it("finds an address it must cover missing, loopback included", async () => {
    const { key, cert } = await generateCertificate(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10"], NOW);
    expect(certificateProblem(cert, key, ["192.168.0.11"], NOW)).toBe("address");
    expect(certificateProblem(cert, key, ["10.0.0.5", "192.168.0.10"], NOW)).toBe("address");
    const noLoopback = await generateCertificate(["192.168.0.10"], NOW);
    expect(certificateProblem(noLoopback.cert, noLoopback.key, mustCover, NOW)).toBe("address");
    // Every address, but not the name localhost.
    const noLocalhost = await otherToolsCertificate(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10"], { eku: true, localhost: false });
    expect(certificateProblem(noLocalhost.cert, noLocalhost.key, mustCover, NOW)).toBe("address");
    const withLocalhost = await otherToolsCertificate(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10"], { eku: true });
    expect(certificateProblem(withLocalhost.cert, withLocalhost.key, mustCover, NOW)).toBeNull();
  });
});

describe("ensureCertificate", () => {
  it("makes the pair on first use: folder 0700, key 0600, no leftovers, fingerprint of the certificate served", async () => {
    const dir = path.join(tempDir(), "data", "tls");
    const pair = await ensureCertificate(dir, ["192.168.0.10"], { now: NOW });
    if ("error" in pair) throw new Error(pair.error);
    expect(pair.regenerated).toBe("unreadable");
    expect(mode(dir)).toBe(0o700);
    expect(mode(path.dirname(dir))).toBe(0o700);
    expect(readdirSync(dir).sort()).toEqual([TLS_FILES.cert, TLS_FILES.key]);
    expect(mode(path.join(dir, TLS_FILES.key))).toBe(0o600);
    expect(mode(path.join(dir, TLS_FILES.cert))).toBe(0o600);
    expect(readFileSync(path.join(dir, TLS_FILES.key), "utf8")).toBe(pair.key);
    expect(readFileSync(path.join(dir, TLS_FILES.cert), "utf8")).toBe(pair.cert);
    const served = new X509Certificate(pair.cert);
    expect(pair.sha256).toBe(served.fingerprint256);
    expect(pair.sha256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(pair.addresses).toEqual(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10"]);
  });

  it("reuses the pair across restarts, setting the folder back to 0700 and the key to 0600", async () => {
    const dir = tempDir();
    const first = await ensureCertificate(dir, ["192.168.0.10"], { now: NOW });
    if ("error" in first) throw new Error(first.error);
    chmodSync(dir, 0o755);
    chmodSync(path.join(dir, TLS_FILES.key), 0o644);
    const again = await ensureCertificate(dir, ["::ffff:192.168.0.10"], { now: new Date(NOW.getTime() + 100 * DAY) });
    if ("error" in again) throw new Error(again.error);
    expect(again).toEqual({ ...first, regenerated: null });
    expect(mode(dir)).toBe(0o700);
    expect(mode(path.join(dir, TLS_FILES.key))).toBe(0o600);
  });

  it("makes a new pair for an address the certificate doesn't name, keeping the earlier addresses", async () => {
    const dir = tempDir();
    const first = await ensureCertificate(dir, ["192.168.0.10"], { now: NOW });
    const moved = await ensureCertificate(dir, ["10.0.0.5"], { now: NOW });
    if ("error" in first || "error" in moved) throw new Error("refused");
    expect(moved.regenerated).toBe("address");
    expect(moved.sha256).not.toBe(first.sha256);
    expect(moved.key).not.toBe(first.key);
    expect(moved.addresses).toEqual(["127.0.0.1", "0:0:0:0:0:0:0:1", "10.0.0.5", "192.168.0.10"]);
    // Back on the first network: both are named, so the same pair is kept.
    const back = await ensureCertificate(dir, ["192.168.0.10"], { now: NOW });
    if ("error" in back) throw new Error(back.error);
    expect([back.regenerated, back.sha256]).toEqual([null, moved.sha256]);
  });

  // Every new pair keeps the earlier certificate's local addresses, whatever made it new (D7).
  it.each<[string, (dir: string) => void, string, boolean]>([
    ["a corrupt key", (dir) => writeFileSync(path.join(dir, TLS_FILES.key), "garbage"), "unreadable", true],
    ["a missing certificate", (dir) => rmSync(path.join(dir, TLS_FILES.cert)), "unreadable", false],
    ["another pair's key", (dir) => writeFileSync(path.join(dir, TLS_FILES.key), otherKey), "key", true],
  ])("makes a new pair over %s", async (_case, damage, reason, keepsEarlier) => {
    const dir = tempDir();
    const first = await ensureCertificate(dir, ["10.0.0.5", "192.168.0.10"], { now: NOW });
    if ("error" in first) throw new Error(first.error);
    damage(dir);
    const again = await ensureCertificate(dir, ["192.168.0.10"], { now: NOW });
    if ("error" in again) throw new Error(again.error);
    expect(again.regenerated).toBe(reason);
    expect(again.sha256).not.toBe(first.sha256);
    expect(certificateProblem(again.cert, again.key, ["192.168.0.10"], NOW)).toBeNull();
    expect(again.addresses.includes("10.0.0.5")).toBe(keepsEarlier);
    expect(readdirSync(dir).sort()).toEqual([TLS_FILES.cert, TLS_FILES.key]);
  });

  it("makes a new pair once fewer than 30 days are left, keeping the earlier addresses", async () => {
    const dir = tempDir();
    const first = await ensureCertificate(dir, ["10.0.0.5"], { now: NOW });
    if ("error" in first) throw new Error(first.error);
    const late = new Date(Date.parse(new X509Certificate(first.cert).validTo) - 29 * DAY);
    const renewed = await ensureCertificate(dir, ["192.168.0.10"], { now: late });
    if ("error" in renewed) throw new Error(renewed.error);
    expect(renewed.regenerated).toBe("expiring");
    expect(renewed.addresses).toEqual(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10", "10.0.0.5"]);
    expect(Date.parse(new X509Certificate(renewed.cert).validFrom)).toBe(late.getTime() - DAY);
  });

  it("drops an earlier public address from the new pair and keeps a local one", async () => {
    const dir = tempDir();
    const first = await ensureCertificate(dir, ["203.0.113.5", "10.0.0.5"], { now: NOW });
    if ("error" in first) throw new Error(first.error);
    const moved = await ensureCertificate(dir, ["192.168.0.10"], { now: NOW });
    if ("error" in moved) throw new Error(moved.error);
    expect(moved.addresses).toEqual(["127.0.0.1", "0:0:0:0:0:0:0:1", "192.168.0.10", "10.0.0.5"]);
  });

  it("removes a crashed start's temp files once they are over 10 minutes old, and leaves a fresh one alone", async () => {
    expect(LEFTOVER_AGE_MS).toBe(10 * 60 * 1000);
    const dir = tempDir();
    const old = [`${TLS_FILES.key}.partial`, `${TLS_FILES.cert}.partial`, `${TLS_FILES.key}.99999-0badcafe.partial`];
    for (const name of old) {
      writeFileSync(path.join(dir, name), "half a file");
      age(path.join(dir, name), 11 * 60 * 1000);
    }
    const fresh = `${TLS_FILES.cert}.88888-0a1b2c3d.partial`;
    writeFileSync(path.join(dir, fresh), "another start's");
    age(path.join(dir, fresh), 9 * 60 * 1000);
    const pair = await ensureCertificate(dir, [], { now: NOW });
    if ("error" in pair) throw new Error(pair.error);
    expect(readdirSync(dir).sort()).toEqual([TLS_FILES.cert, fresh, TLS_FILES.key]);
    expect(readFileSync(path.join(dir, TLS_FILES.key), "utf8")).toBe(pair.key);
  });

  // Two starts at once (the desktop app restarting, a double launch): each takes the folder's
  // lock in turn, so the second finds the first's pair and both serve the pair on disk.
  it("lets two starts at once on one folder serve one matching pair", async () => {
    const dir = tempDir();
    const [a, b] = await Promise.all([ensureCertificate(dir, ["192.168.0.10"], { now: NOW }), ensureCertificate(dir, ["192.168.0.10"], { now: NOW })]);
    if ("error" in a || "error" in b) throw new Error("refused");
    const onDisk = { key: readFileSync(path.join(dir, TLS_FILES.key), "utf8"), cert: readFileSync(path.join(dir, TLS_FILES.cert), "utf8") };
    expect(certificateProblem(onDisk.cert, onDisk.key, ["192.168.0.10"], NOW)).toBeNull();
    for (const pair of [a, b]) expect({ key: pair.key, cert: pair.cert }).toEqual(onDisk);
    expect([a.regenerated, b.regenerated].sort()).toEqual(["unreadable", null].sort());
    expect(readdirSync(dir).sort()).toEqual([TLS_FILES.cert, TLS_FILES.key]);
  });

  it("takes over a lock whose start is gone, or one over 10 minutes old", async () => {
    for (const [why, setUp] of [
      ["gone", (lock: string) => writeFileSync(lock, "4242")],
      ["old", (lock: string) => (writeFileSync(lock, String(process.pid)), age(lock, 11 * 60 * 1000))],
    ] as const) {
      const dir = tempDir();
      setUp(path.join(dir, LOCK_FILE));
      const checked: number[] = [];
      const alive = (pid: number) => (checked.push(pid), pid !== 4242);
      const { fs, opens } = guardedLock(path.join(dir, LOCK_FILE));
      const pair = await ensureCertificate(dir, [], { now: NOW, fs, alive, lockWaitMs: 0 });
      if ("error" in pair) throw new Error(`${why}: ${pair.error}`);
      expect(opens(), why).toBe(2);
      expect(checked, why).toContain(why === "gone" ? 4242 : process.pid);
      expect(readdirSync(dir).sort(), why).toEqual([TLS_FILES.cert, TLS_FILES.key]);
    }
  });

  it("gives up after waiting for a lock another start holds, naming it and leaving it in place", async () => {
    expect(LOCK_WAIT_MS).toBe(5000);
    const dir = tempDir();
    const lock = path.join(dir, LOCK_FILE);
    writeFileSync(lock, "4242");
    const { fs, opens } = guardedLock(lock);
    const started = Date.now();
    const result = await ensureCertificate(dir, [], { now: NOW, fs, alive: () => true, lockWaitMs: 1000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(opens()).toBeGreaterThan(0);
    expect(result).toEqual({
      error:
        `HTTPS 인증서 폴더(BJCP_TLS_DIR: ${dir})를 다른 서버 시작이 쓰고 있어 1초 동안 기다렸지만 끝나지 않았습니다. ` +
        `이 폴더를 쓰는 다른 서버가 없다면 ${lock} 파일을 지우고 다시 시작해 주세요.`,
    });
    expect(readFileSync(lock, "utf8")).toBe("4242");
    expect(readdirSync(dir)).toEqual([LOCK_FILE]);
  });

  // A crashed start's lock that can't be removed (a folder named .lock, an immutable file, a file
  // another program holds open on Windows) must still end in the refusal, not a loop that never
  // yields (guardedLock).
  it("refuses within the wait when a crashed start's lock can't be removed, naming the error", async () => {
    const dir = tempDir();
    const lock = path.join(dir, LOCK_FILE);
    writeFileSync(lock, "4242");
    const { fs, opens } = guardedLock(lock, {
      ...nodeTlsFs,
      rmSync: (file, options) => {
        if (file === lock) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
        nodeTlsFs.rmSync(file, options);
      },
    });
    const started = Date.now();
    const result = await ensureCertificate(dir, [], { now: NOW, fs, alive: (pid) => pid !== 4242, lockWaitMs: 300 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(opens()).toBeGreaterThan(0);
    expect(opens()).toBeLessThan(20);
    expect(result).toEqual({
      error:
        `HTTPS 인증서 폴더(BJCP_TLS_DIR: ${dir})의 잠금 파일 ${lock}을(를) 지울 수 없어 0초 동안 기다렸지만 시작하지 못했습니다(EPERM). ` +
        "이 폴더를 쓰는 다른 서버가 없다면 그 파일(폴더라면 폴더째)을 직접 지우고 다시 시작해 주세요.",
    });
    expect(readFileSync(lock, "utf8")).toBe("4242");
  });

  it("refuses within the wait when .lock is a folder over 10 minutes old", async () => {
    const dir = tempDir();
    const lock = path.join(dir, LOCK_FILE);
    mkdirSync(lock);
    age(lock, 11 * 60 * 1000);
    const { fs, opens } = guardedLock(lock);
    const started = Date.now();
    const result = await ensureCertificate(dir, [], { now: NOW, fs, lockWaitMs: 300 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(opens()).toBeGreaterThan(0);
    expect(opens()).toBeLessThan(20);
    expect(result).toEqual({ error: expect.stringContaining(`잠금 파일 ${lock}을(를) 지울 수 없어 0초 동안 기다렸지만 시작하지 못했습니다(ERR_FS_EISDIR).`) });
    expect(readdirSync(dir)).toEqual([LOCK_FILE]);
  });

  // Reading a FIFO blocks until something writes to it, which a lock never gets: a FIFO .lock would
  // hold the start for good (security nit 1, PR #78 round 3). The fake stands in for one: a real
  // FIFO read by a regression would block the worker past any test timeout.
  it("never reads a .lock that isn't a regular file, and waits for it as for a held lock", async () => {
    const dir = tempDir();
    const lock = path.join(dir, LOCK_FILE);
    writeFileSync(lock, "4242");
    let reads = 0;
    const { fs, opens } = guardedLock(lock, {
      ...nodeTlsFs,
      lstatSync: (file) => Object.assign(nodeTlsFs.lstatSync(file), file === lock ? { isFile: () => false } : {}),
      readFileSync: (file, encoding) => {
        if (file === lock) reads++;
        return nodeTlsFs.readFileSync(file, encoding);
      },
    });
    const started = Date.now();
    // Read, its pid would be a start that is gone, and the lock taken over.
    const result = await ensureCertificate(dir, [], { now: NOW, fs, alive: (pid) => pid !== 4242, lockWaitMs: 300 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(opens()).toBeGreaterThan(0);
    expect(opens()).toBeLessThan(20);
    expect(reads).toBe(0);
    expect(result).toEqual({ error: expect.stringContaining("를 다른 서버 시작이 쓰고 있어 0초 동안 기다렸지만 끝나지 않았습니다.") });
    expect(readdirSync(dir)).toEqual([LOCK_FILE]);
  });

  it("never reads a stored key or certificate that isn't a regular file, and makes a new pair over it", async () => {
    const dir = tempDir();
    const first = await ensureCertificate(dir, [], { now: NOW });
    if ("error" in first) throw new Error(first.error);
    for (const name of [TLS_FILES.key, TLS_FILES.cert]) {
      const file = path.join(dir, name);
      let reads = 0;
      const fs: TlsFs = {
        ...nodeTlsFs,
        lstatSync: (f) => Object.assign(nodeTlsFs.lstatSync(f), f === file ? { isFile: () => false } : {}),
        readFileSync: (f, encoding) => {
          if (f === file) reads++;
          return nodeTlsFs.readFileSync(f, encoding);
        },
      };
      const pair = await ensureCertificate(dir, [], { now: NOW, fs });
      if ("error" in pair) throw new Error(`${name}: ${pair.error}`);
      expect(reads, name).toBe(0);
      expect(pair.regenerated, name).toBe("unreadable");
      expect(readFileSync(path.join(dir, TLS_FILES.key), "utf8"), name).toBe(pair.key);
    }
  });

  // Anything but ENOENT from lstat of a lock that exists is a lock this start can't judge: it waits,
  // then refuses with the code, never retrying at once (lens 3 n1, PR #78 round 3).
  it("refuses within the wait, naming the error, when a held lock can't be checked", async () => {
    const dir = tempDir();
    const lock = path.join(dir, LOCK_FILE);
    writeFileSync(lock, String(process.pid));
    const { fs, opens } = guardedLock(lock, {
      ...nodeTlsFs,
      lstatSync: (file) => {
        if (file === lock) throw Object.assign(new Error("i/o error"), { code: "EIO" });
        return nodeTlsFs.lstatSync(file);
      },
    });
    const started = Date.now();
    const result = await ensureCertificate(dir, [], { now: NOW, fs, lockWaitMs: 300 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(opens()).toBeGreaterThan(0);
    expect(opens()).toBeLessThan(20);
    expect(result).toEqual({ error: expect.stringContaining(`잠금 파일 ${lock}을(를) 지울 수 없어 0초 동안 기다렸지만 시작하지 못했습니다(EIO).`) });
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
  });

  it("removes its lock again when writing its pid there fails", async () => {
    const dir = tempDir();
    const lock = path.join(dir, LOCK_FILE);
    let lockFd = -1;
    const fs: TlsFs = {
      ...nodeTlsFs,
      openSync: (file, flags, m) => {
        const fd = nodeTlsFs.openSync(file, flags, m);
        if (file === lock) lockFd = fd;
        return fd;
      },
      writeFileSync: (fd, data) => {
        if (fd === lockFd) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        nodeTlsFs.writeFileSync(fd, data);
      },
    };
    expect(await ensureCertificate(dir, [], { now: NOW, fs })).toEqual({ error: expect.stringMatching(/저장할 수 없습니다\(ENOSPC\)\. /) });
    // An empty lock would hold every start off for 10 minutes.
    expect(readdirSync(dir)).toEqual([]);
  });

  // Another start took over the same stale lock between this start's read and its removal: the
  // re-check sees a new file there (a rename, so a new inode on every file system) and leaves it.
  it("leaves alone a lock another start took over after this one read it", async () => {
    const dir = tempDir();
    const lock = path.join(dir, LOCK_FILE);
    writeFileSync(lock, "4242");
    let swapped = false;
    const { fs, opens } = guardedLock(lock, {
      ...nodeTlsFs,
      readFileSync: (file, encoding) => {
        const text = nodeTlsFs.readFileSync(file, encoding);
        if (file === lock && !swapped) {
          swapped = true;
          writeFileSync(`${lock}.next`, String(process.pid));
          renameSync(`${lock}.next`, lock);
        }
        return text;
      },
    });
    const result = await ensureCertificate(dir, [], { now: NOW, fs, alive: (pid) => pid !== 4242, lockWaitMs: 300 });
    expect(result).toEqual({ error: expect.stringContaining("를 다른 서버 시작이 쓰고 있어 0초 동안 기다렸지만 끝나지 않았습니다.") });
    expect(opens()).toBeGreaterThan(0);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    expect(readdirSync(dir)).toEqual([LOCK_FILE]);
  });

  // A loop that swallowed this error would find no lock, retry at once and spin (guardedLock).
  it("refuses when the lock can't be created, writing nothing", async () => {
    const dir = tempDir();
    const lock = path.join(dir, LOCK_FILE);
    const { fs, opens, lstats } = guardedLock(lock, {
      ...nodeTlsFs,
      openSync: (file, flags, m) => {
        if (file === lock) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return nodeTlsFs.openSync(file, flags, m);
      },
    });
    expect(await ensureCertificate(dir, [], { now: NOW, fs, lockWaitMs: 300 })).toEqual({ error: expect.stringMatching(/저장할 수 없습니다\(EACCES\)\. /) });
    expect(opens()).toBeGreaterThan(0);
    expect(lstats()).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  // As the entry calls it: no `alive`, so the real process check reads the pid (one no system
  // hands out, so no child has to be started: under Electron that would start the app).
  it("takes over the lock of a start that is gone, with the real process check", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, LOCK_FILE), "2147483646");
    const pair = await ensureCertificate(dir, [], { now: NOW, lockWaitMs: 0 });
    if ("error" in pair) throw new Error(pair.error);
    expect(readdirSync(dir).sort()).toEqual([TLS_FILES.cert, TLS_FILES.key]);
  });

  it("refuses a folder that is a symlink, without setting its target's mode", async () => {
    const target = path.join(tempDir(), "real");
    mkdirSync(target, { mode: 0o755 });
    chmodSync(target, 0o755);
    const link = path.join(tempDir(), "tls");
    symlinkSync(target, link);
    expect(await ensureCertificate(link, [], { now: NOW })).toEqual({
      error: `HTTPS 인증서 폴더(BJCP_TLS_DIR: ${link})가 심볼릭 링크입니다. 개인 키를 둘 폴더는 링크가 아닌 실제 폴더여야 합니다. 자신의 사용자 폴더 아래의 실제 폴더를 지정해 주세요.`,
    });
    expect(mode(target)).toBe(0o755);
    expect(readdirSync(target)).toEqual([]);
  });

  it("refuses a folder another user owns (POSIX), and skips the check where there is no uid (Windows)", async () => {
    const dir = tempDir();
    const fs: TlsFs = { ...nodeTlsFs, lstatSync: (file) => Object.assign(nodeTlsFs.lstatSync(file), { uid: 0 }) };
    expect(await ensureCertificate(dir, [], { now: NOW, fs, uid: 501 })).toEqual({
      error: `HTTPS 인증서 폴더(BJCP_TLS_DIR: ${dir})의 소유자가 이 서버를 실행한 사용자가 아닙니다. 다른 사용자가 개인 키를 바꾸거나 읽을 수 있으니 자신의 사용자 폴더 아래의 폴더를 지정해 주세요.`,
    });
    expect(readdirSync(dir)).toEqual([]);
    const pair = await ensureCertificate(dir, [], { now: NOW, fs, uid: null });
    expect("error" in pair).toBe(false);
  });

  it.skipIf(process.getuid === undefined)("refuses another user's folder with the default uid, as the entry calls it", async () => {
    const dir = tempDir();
    const fs: TlsFs = { ...nodeTlsFs, lstatSync: (file) => Object.assign(nodeTlsFs.lstatSync(file), file === dir ? { uid: process.getuid!() + 1 } : {}) };
    expect(await ensureCertificate(dir, [], { now: NOW, fs })).toEqual({ error: expect.stringContaining("의 소유자가 이 서버를 실행한 사용자가 아닙니다.") });
    expect(readdirSync(dir)).toEqual([]);
  });

  /**
   * The ancestor refusal for `dir`: `folder` (or link) is another user's, or group or others may
   * write it, with the chmod go-w remedy where it is the user's own ("mode"), not root's ("root's mode").
   */
  const ancestorRefusal = (dir: string, folder: string, why: "owner" | "mode" | "root's mode") => ({
    error:
      why === "owner"
        ? `HTTPS 인증서 폴더(BJCP_TLS_DIR: ${dir}) 위의 ${folder}은(는) 다른 사용자의 폴더나 링크라 그 사용자가 바꿀 수 있습니다. ` +
          "그런 폴더 아래에서는 개인 키가 다른 곳에 저장될 수 있으니 자신의 사용자 폴더 아래의 폴더를 지정해 주세요."
        : `HTTPS 인증서 폴더(BJCP_TLS_DIR: ${dir}) 위의 폴더 ${folder}은(는) 그룹이나 다른 사용자도 쓸 수 있습니다(sticky 비트 없이). ` +
          "그런 폴더 아래에서는 개인 키가 다른 곳에 저장될 수 있으니 " +
          (why === "mode" ? `chmod go-w '${folder}' 명령으로 그 쓰기 권한을 없애거나, ` : "") +
          "자신의 사용자 폴더 아래의 다른 폴더를 지정해 주세요.",
  });
  const UID = process.getuid?.() ?? 501;

  // Whoever can change a folder above could swap the folder for a symlink into the bundle's
  // public/ between the checks and the writes (security review, PR #78 round 2). A folder of the
  // user's own that is group-writable (umask 002 on Linux) gets the chmod go-w remedy (lens 1 m4);
  // root's doesn't: that needs sudo and takes others' access away (PR #86 round 1, security 4).
  it("refuses a folder below one another user owns or may write without the sticky bit, and accepts root's or a sticky one", async () => {
    for (const [why, stats, refused] of [
      ["writable by others", { mode: 0o40777 }, "mode"],
      ["writable by its group", { mode: 0o40770 }, "mode"],
      ["writable by others only", { mode: 0o40757 }, "mode"],
      ["root's and writable by its group", { uid: 0, mode: 0o40775 }, "root's mode"],
      ["sticky and writable by others", { mode: 0o41777 }, null],
      ["another user's", { uid: 4242 }, "owner"],
      ["root's", { uid: 0 }, null],
    ] as const) {
      const parent = tempDir();
      const dir = path.join(parent, "tls");
      const fs: TlsFs = { ...nodeTlsFs, lstatSync: (file) => Object.assign(nodeTlsFs.lstatSync(file), file === parent ? stats : {}) };
      const result = await ensureCertificate(dir, [], { now: NOW, fs, uid: UID });
      if (refused) {
        expect(result, why).toEqual(ancestorRefusal(dir, parent, refused));
        expect(readdirSync(dir), why).toEqual([]);
      } else {
        expect("error" in result, why).toBe(false);
      }
    }
    // Windows: no uid, no check.
    const parent = tempDir();
    const fs: TlsFs = { ...nodeTlsFs, lstatSync: (file) => Object.assign(nodeTlsFs.lstatSync(file), file === parent ? { mode: 0o40777 } : {}) };
    expect("error" in (await ensureCertificate(path.join(parent, "tls"), [], { now: NOW, fs, uid: null }))).toBe(false);
  });

  it("quotes the folder for the shell in the chmod go-w remedy", async () => {
    const parent = path.join(tempDir(), "it's mine");
    mkdirSync(parent, { mode: 0o700 });
    const dir = path.join(parent, "tls");
    const fs: TlsFs = { ...nodeTlsFs, lstatSync: (file) => Object.assign(nodeTlsFs.lstatSync(file), file === parent ? { mode: 0o40775 } : {}) };
    const result = await ensureCertificate(dir, [], { now: NOW, fs, uid: UID });
    expect(result).toEqual({ error: expect.stringContaining(`chmod go-w '${parent.replace("'", "'\\''")}' 명령으로 `) });
  });

  it.skipIf(process.platform === "win32")("walks up the real path too, past a symlink on the way", async () => {
    const shared = path.join(tempDir(), "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o777);
    const link = path.join(tempDir(), "link");
    symlinkSync(shared, link);
    const dir = path.join(link, "tls");
    expect(await ensureCertificate(dir, [], { now: NOW })).toEqual(ancestorRefusal(dir, shared, "mode"));
    expect(readdirSync(path.join(shared, "tls"))).toEqual([]);
    chmodSync(shared, 0o1777);
    expect("error" in (await ensureCertificate(dir, [], { now: NOW }))).toBe(false);
  });

  // Whoever can write `shared` can repoint `link`, which the real path never shows (lens 3 m2, U8).
  it.skipIf(process.platform === "win32")("refuses a folder reached through a link in a folder others may write", async () => {
    const shared = path.join(tempDir(), "shared");
    mkdirSync(shared);
    const safe = path.join(tempDir(), "safe");
    mkdirSync(safe, { mode: 0o700 });
    const link = path.join(shared, "link");
    symlinkSync(safe, link);
    const dir = path.join(link, "tls");
    chmodSync(shared, 0o777);
    try {
      expect(await ensureCertificate(dir, [], { now: NOW })).toEqual(ancestorRefusal(dir, shared, "mode"));
      expect(readdirSync(path.join(safe, "tls"))).toEqual([]);
    } finally {
      chmodSync(shared, 0o700);
    }
  });

  // The sticky bit keeps others from renaming what isn't theirs, but a link's owner can still
  // replace it (lens 1 m2, lens 3 m1, security deferred item 2).
  it.skipIf(process.platform === "win32")("refuses a folder reached through another user's link, even in a sticky folder, and accepts the user's or root's", async () => {
    for (const [owner, uid, refused] of [
      ["another user's", UID + 4242, true],
      ["root's", 0, false],
      ["the user's own", UID, false],
    ] as const) {
      const sticky = path.join(tempDir(), "sticky");
      mkdirSync(sticky, { mode: 0o700 });
      const target = path.join(tempDir(), "target");
      mkdirSync(target, { mode: 0o700 });
      const link = path.join(sticky, "link");
      symlinkSync(target, link);
      const dir = path.join(link, "tls");
      // Every link is 0777 on Linux (macOS makes them 0755): a link's mode must not refuse it.
      const fs: TlsFs = {
        ...nodeTlsFs,
        lstatSync: (file) =>
          Object.assign(nodeTlsFs.lstatSync(file), file === sticky ? { mode: 0o41777 } : file === link ? { uid, mode: 0o120777 } : {}),
      };
      const result = await ensureCertificate(dir, [], { now: NOW, fs, uid: UID });
      if (refused) {
        expect(result, owner).toEqual(ancestorRefusal(dir, link, "owner"));
        expect(readdirSync(path.join(target, "tls")), owner).toEqual([]);
      } else {
        expect("error" in result, owner).toBe(false);
      }
    }
  });

  // A link to a link: the middle one is on neither the path as given nor the real path
  // (security deferred item 2).
  it.skipIf(process.platform === "win32")("walks every link of a chain: another user's in the middle, or one in a folder others may write", async () => {
    const target = path.join(tempDir(), "target");
    mkdirSync(target, { mode: 0o700 });
    const middleFolder = tempDir();
    const middle = path.join(middleFolder, "middle");
    symlinkSync(target, middle);
    const first = path.join(tempDir(), "first");
    const relative = path.relative(path.dirname(first), middle);
    symlinkSync(relative, first);
    const dir = path.join(first, "tls");
    // The walk follows `first` as the system does, from its folder, unnormalized (a `..` after a
    // link isn't the link's lexical parent), and names what it walked.
    const viaFirst = `${path.dirname(first)}${path.sep}${relative}`;
    const owned = (stats: Partial<Record<"uid" | "mode", number>>, at: string): TlsFs => ({
      ...nodeTlsFs,
      lstatSync: (file) => Object.assign(nodeTlsFs.lstatSync(file), path.resolve(file) === at ? stats : {}),
    });
    expect(await ensureCertificate(dir, [], { now: NOW, fs: owned({ uid: UID + 4242 }, middle), uid: UID })).toEqual(ancestorRefusal(dir, viaFirst, "owner"));
    expect(await ensureCertificate(dir, [], { now: NOW, fs: owned({ mode: 0o40777 }, middleFolder), uid: UID })).toEqual(
      ancestorRefusal(dir, path.dirname(viaFirst), "mode"),
    );
    expect(readdirSync(path.join(target, "tls"))).toEqual([]);
    expect("error" in (await ensureCertificate(dir, [], { now: NOW }))).toBe(false);
  });

  /**
   * `nodeTlsFs` reporting `stats` for whatever `lstat` finds to be the same file as `at` (by dev
   * and ino), however the walk spells its path: text compares would also match a spelling that
   * lstat resolves elsewhere. `walked` gets the dev:ino of every lstat.
   */
  const sameFileAs = (at: string, stats: Partial<Record<"uid" | "mode", number>>, walked: string[] = []): TlsFs => {
    const { dev, ino } = lstatSync(at);
    return {
      ...nodeTlsFs,
      lstatSync: (file) => {
        const found = nodeTlsFs.lstatSync(file) as Stats;
        walked.push(`${found.dev}:${found.ino}`);
        return found.dev === dev && found.ino === ino ? Object.assign(found, stats) : found;
      },
    };
  };

  // Node's JS realpathSync reads `b/..` in a link's target as text and throws ENOENT here, where
  // the system goes to b's target's parent (PR #86 round 1, lens 1 m1). realpath(3) doesn't.
  it.skipIf(process.platform === "win32")("accepts a folder reached through a link whose target has .. after another link, and checks the folder that .. means", async () => {
    const root = tempDir();
    const one = path.join(root, "deep", "one");
    mkdirSync(path.join(one, "two"), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(one, "sib"), { mode: 0o700 });
    mkdirSync(path.join(root, "rel", "a"), { recursive: true, mode: 0o700 });
    symlinkSync(path.join(one, "two"), path.join(root, "rel", "b"));
    symlinkSync("b/../sib", path.join(root, "rel", "c"));
    symlinkSync("../c", path.join(root, "rel", "a", "link"));
    const dir = path.join(root, "rel", "a", "link", "tls");
    chmodSync(one, 0o775);
    try {
      expect(await ensureCertificate(dir, [], { now: NOW })).toEqual(ancestorRefusal(dir, one, "mode"));
      expect(readdirSync(path.join(one, "sib", "tls"))).toEqual([]);
    } finally {
      chmodSync(one, 0o755);
    }
    const pair = await ensureCertificate(dir, [], { now: NOW });
    if ("error" in pair) throw new Error(pair.error);
    expect(readdirSync(path.join(one, "sib", "tls")).sort()).toEqual([TLS_FILES.cert, TLS_FILES.key]);
  });

  // `ln -s /some/folder/ name`, as tab completion writes it: lstat of the target with its slash
  // follows a link at its end, whose owner would then never be checked (lens 1 m2, lens 3 m2).
  it.skipIf(process.platform === "win32")("checks the owner of a link named by a target with a trailing slash", async () => {
    const target = path.join(tempDir(), "target");
    mkdirSync(target, { mode: 0o700 });
    const mid = tempDir();
    const middle = path.join(mid, "middle");
    symlinkSync(target, middle);
    const first = path.join(tempDir(), "first");
    symlinkSync(`${middle}/`, first);
    const dir = path.join(first, "tls");
    expect(await ensureCertificate(dir, [], { now: NOW, fs: sameFileAs(middle, { uid: UID + 4242 }), uid: UID })).toEqual(ancestorRefusal(dir, middle, "owner"));
    expect(readdirSync(path.join(target, "tls"))).toEqual([]);
  });

  // A target `x/../m` with `x` a link goes to x's target's parent: a walk that normalized it would
  // check the decoy F1/m instead and never see `x` (lens 3 m2: L2b, L2e). Node's JS realpathSync
  // also reads it as F1/m, so the decoy holds a tls folder: that realpath can't fail the test.
  it.skipIf(process.platform === "win32")("follows a relative target's .. as the system does, not as text, and never walks the folder the text names", async () => {
    const root = tempDir();
    for (const folder of ["P/Q", "P/m", "F1/m/tls"]) mkdirSync(path.join(root, folder), { recursive: true, mode: 0o700 });
    const x = path.join(root, "F1", "x");
    symlinkSync(path.join(root, "P", "Q"), x);
    symlinkSync("x/../m", path.join(root, "F1", "first"));
    const dir = path.join(root, "F1", "first", "tls");
    const decoy = lstatSync(path.join(root, "F1", "m"));
    const walked: string[] = [];
    expect(await ensureCertificate(dir, [], { now: NOW, fs: sameFileAs(x, { uid: UID + 4242 }, walked), uid: UID })).toEqual(
      ancestorRefusal(dir, x, "owner"),
    );
    expect(walked).not.toContain(`${decoy.dev}:${decoy.ino}`);
    expect(readdirSync(path.join(root, "F1", "m", "tls"))).toEqual([]);
    expect(readdirSync(path.join(root, "P", "m", "tls"))).toEqual([]);
  });

  // A folder on the walk whose stats can't be read (a rename race, a folder of another user's
  // that can't be searched) refuses: skipping it would fail open (lens 3 m2, R3).
  it("refuses, naming the error, when a folder on the walk can't be checked", async () => {
    const parent = tempDir();
    const dir = path.join(parent, "tls");
    let walking = false;
    const fs: TlsFs = {
      ...nodeTlsFs,
      realpathSync: (file) => {
        const real = nodeTlsFs.realpathSync(file);
        walking = true;
        return real;
      },
      lstatSync: (file) => {
        if (walking && file === parent) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return nodeTlsFs.lstatSync(file);
      },
    };
    expect(await ensureCertificate(dir, [], { now: NOW, fs, uid: UID })).toEqual({ error: expect.stringMatching(/저장할 수 없습니다\(EACCES\)\. /) });
    expect(walking).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  // Walking only the path as given would fail open (security deferred item 2).
  it("refuses, naming the error, when the real path or a link on the way can't be read", async () => {
    const dir = path.join(tempDir(), "tls");
    const realpathFails: TlsFs = {
      ...nodeTlsFs,
      realpathSync: (file) => {
        if (file === dir) throw Object.assign(new Error("gone"), { code: "ENOENT" });
        return nodeTlsFs.realpathSync(file);
      },
    };
    expect(await ensureCertificate(dir, [], { now: NOW, fs: realpathFails, uid: UID })).toEqual({ error: expect.stringMatching(/소유자 전용으로 설정하거나 그 안에 인증서를 저장할 수 없습니다\(ENOENT\)\. /) });
    expect(readdirSync(dir)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses when a link on the way can't be read, or the links never end (ELOOP), without looping", async () => {
    const target = path.join(tempDir(), "target");
    mkdirSync(target, { mode: 0o700 });
    const link = path.join(tempDir(), "link");
    symlinkSync(target, link);
    const dir = path.join(link, "tls");
    const unreadable: TlsFs = {
      ...nodeTlsFs,
      readlinkSync: (file) => {
        if (file === link) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return nodeTlsFs.readlinkSync(file);
      },
    };
    expect(await ensureCertificate(dir, [], { now: NOW, fs: unreadable, uid: UID })).toEqual({ error: expect.stringMatching(/저장할 수 없습니다\(EACCES\)\. /) });
    // A link that (as the fake reports it) leads to itself: the walk follows 40 links, as Linux
    // does, and refuses at the 41st. The sentinel makes a walk without that bound fail instead of
    // hanging the worker.
    let reads = 0;
    const endless: TlsFs = {
      ...nodeTlsFs,
      readlinkSync: (file) => {
        if (++reads > 1000) throw Object.assign(new Error("looping"), { code: "ESENTINEL" });
        return file === link ? link : nodeTlsFs.readlinkSync(file);
      },
    };
    expect(await ensureCertificate(dir, [], { now: NOW, fs: endless, uid: UID })).toEqual({ error: expect.stringMatching(/저장할 수 없습니다\(ELOOP\)\. /) });
    expect(reads).toBe(40);
    expect(readdirSync(path.join(target, "tls"))).toEqual([]);
  });

  // A walk that never stopped at the root would lstat it forever, a synchronous loop no test
  // timeout interrupts: the sentinel makes it fail instead (PR #86 round 2, lens 3 W1).
  it("ends the walk at the root", async () => {
    const dir = path.join(tempDir(), "tls");
    let lstats = 0;
    const counted: TlsFs = {
      ...nodeTlsFs,
      lstatSync: (file) => {
        if (++lstats > 1000) throw Object.assign(new Error("looping"), { code: "ESENTINEL" });
        return nodeTlsFs.lstatSync(file);
      },
    };
    expect(await ensureCertificate(dir, [], { now: NOW, fs: counted, uid: UID })).not.toHaveProperty("error");
    expect(lstats).toBeGreaterThan(0);
  });

  it("refuses, naming the folder and the error code, when the folder can't be created", async () => {
    const parent = tempDir();
    writeFileSync(path.join(parent, "file"), "");
    const dir = path.join(parent, "file", "tls");
    const result = await ensureCertificate(dir, [], { now: NOW });
    expect(result).toEqual({
      error: `HTTPS 인증서 폴더(BJCP_TLS_DIR: ${dir})를 만들거나 소유자 전용으로 설정하거나 그 안에 인증서를 저장할 수 없습니다(ENOTDIR). 폴더와 그 위 폴더의 권한, 남은 디스크 공간을 확인해 주세요.`,
    });
  });

  it("refuses when only setting the folder to 0700 fails, before reading or writing anything in it", async () => {
    const dir = tempDir();
    const opened: string[] = [];
    const fs: TlsFs = {
      ...nodeTlsFs,
      chmodSync: (file, m) => {
        if (file === dir) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
        nodeTlsFs.chmodSync(file, m);
      },
      openSync: (file, flags, m) => (opened.push(file), nodeTlsFs.openSync(file, flags, m)),
    };
    expect(await ensureCertificate(dir, [], { now: NOW, fs })).toEqual({ error: expect.stringMatching(/저장할 수 없습니다\(EPERM\)\. /) });
    expect(opened).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses when the folder can't be written, leaving no key behind", async () => {
    const dir = tempDir();
    chmodSync(dir, 0o500);
    try {
      // Read-only, so the lock's open fails too (guardedLock).
      const { fs, opens } = guardedLock(path.join(dir, LOCK_FILE), { ...nodeTlsFs, chmodSync: () => undefined });
      const result = await ensureCertificate(dir, [], { now: NOW, fs, lockWaitMs: 300 });
      expect(result).toEqual({ error: expect.stringMatching(/인증서를 저장할 수 없습니다\(EACCES\)/) });
      expect(opens()).toBeGreaterThan(0);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses when a rename fails, and removes both temp files and the lock", async () => {
    const dir = tempDir();
    const fs: TlsFs = {
      ...nodeTlsFs,
      renameSync: (from, to) => {
        if (to.endsWith(TLS_FILES.cert)) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        nodeTlsFs.renameSync(from, to);
      },
    };
    const result = await ensureCertificate(dir, [], { now: NOW, fs });
    expect(result).toEqual({ error: expect.stringMatching(/\(ENOSPC\)/) });
    expect(readdirSync(dir)).toEqual([TLS_FILES.key]);
    // The next start finds a key without a certificate and makes the pair again.
    const next = await ensureCertificate(dir, [], { now: NOW });
    if ("error" in next) throw new Error(next.error);
    expect(next.regenerated).toBe("unreadable");
  });

  it("refuses when the key can't be set back to 0600", async () => {
    const dir = tempDir();
    await ensureCertificate(dir, [], { now: NOW });
    const fs: TlsFs = {
      ...nodeTlsFs,
      chmodSync: (file, m) => {
        if (file.endsWith(TLS_FILES.key)) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
        nodeTlsFs.chmodSync(file, m);
      },
    };
    expect(await ensureCertificate(dir, [], { now: NOW, fs })).toEqual({ error: expect.stringMatching(/\(EPERM\)/) });
  });

  it("never writes the key anywhere but the folder, only to new 0600 files, and never prints it", async () => {
    const dir = tempDir();
    const written: [string, string, string][] = [];
    const lockData: string[] = [];
    let lockFd = -1;
    const fs: TlsFs = {
      ...nodeTlsFs,
      openSync: (file, flags, m) => {
        written.push([path.relative(dir, file), flags, m.toString(8)]);
        const fd = nodeTlsFs.openSync(file, flags, m);
        if (path.basename(file) === LOCK_FILE) lockFd = fd;
        return fd;
      },
      writeFileSync: (fd, data) => {
        if (fd === lockFd) lockData.push(data);
        nodeTlsFs.writeFileSync(fd, data);
      },
      // The number is reused once the lock is closed.
      closeSync: (fd) => {
        if (fd === lockFd) lockFd = -1;
        nodeTlsFs.closeSync(fd);
      },
    };
    const logs: unknown[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args) => void logs.push(args)));
    const stdout = vi.spyOn(process.stdout, "write");
    try {
      const pair = await ensureCertificate(dir, [], { now: NOW, fs });
      if ("error" in pair) throw new Error(pair.error);
      // The lock, then the key and the certificate: each created exclusively (wx), never
      // reused or followed.
      expect(written).toEqual([
        [LOCK_FILE, "wx", "600"],
        [expect.stringMatching(TEMP(TLS_FILES.key)), "wx", "600"],
        [expect.stringMatching(TEMP(TLS_FILES.cert)), "wx", "600"],
      ]);
      // The lock names this start, so a later start can tell when it is gone.
      expect(lockData).toEqual([String(process.pid)]);
      expect(logs).toEqual([]);
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
      stdout.mockRestore();
    }
  });
});
