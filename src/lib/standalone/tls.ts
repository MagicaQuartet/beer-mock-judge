// The standalone entry's HTTPS certificate (#74): one per install, made on
// first use in `BJCP_TLS_DIR`, kept while it is valid and covers the addresses
// the server is reached at, and made again otherwise. Self-signed, so a phone
// shows a certificate warning that each judge taps through (again after
// Chrome's week-long exception runs out, and after every regeneration). The
// decisions behind the profile are in .claude/pm/knowledge/decisions.md
// ("LAN HTTPS with a per-install self-signed certificate", D5–D8); the phone
// rules in .claude/pm/knowledge/domain/tls-clients.md.
//
// `reflect-metadata` must load before `@peculiar/x509`: the library's
// dependency injection (tsyringe) throws at import without it. It patches the
// global `Reflect`, which nothing else in the server reads.
import "reflect-metadata";
import { createPrivateKey, KeyObject, randomBytes, webcrypto, X509Certificate } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import * as x509 from "@peculiar/x509";
import { retryWhileLocked } from "@/lib/migrations/backups";

/** The pair's file names in `BJCP_TLS_DIR`. Each is written as `<name>.<pid>-<hex>.partial`, then renamed. */
export const TLS_FILES = { key: "key.pem", cert: "cert.pem" } as const;

/** notAfter − notBefore. Under Apple's 825-day rule for certificates a user trusts; 398 days binds only public roots. */
export const CERT_VALIDITY_DAYS = 397;
/** A certificate with fewer days left than this is made again at start. */
export const CERT_RENEW_DAYS = 30;
/** notBefore is set this far back, so a phone whose clock lags the computer's doesn't see "not yet valid". */
export const CERT_BACKDATE_MS = 24 * 60 * 60 * 1000;
/** How many addresses of the previous certificate a new one keeps besides the current ones. */
export const MAX_EARLIER_ADDRESSES = 8;
/** Always in the certificate: this computer's own names for itself. */
export const BASE_DNS_NAME = "localhost";
export const BASE_ADDRESSES = ["127.0.0.1", "::1"] as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
const ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
/**
 * Apple ignores the CN; Chrome shows it in the certificate viewer. No "BJCP": it is a third-party
 * name. No comma: `@peculiar/x509` reads the name as RFC 4514 text, where a comma starts the next
 * part (gotchas/tooling/network.md).
 */
export const SUBJECT = "CN=beer-mock-judge self-signed (this computer)";

/**
 * The bytes of an IP literal: 4 for IPv4 and for an IPv4-mapped IPv6 address
 * (`::ffff:192.168.0.10` is the IPv4 address a phone reaches), 16 for other
 * IPv6; a zone is ignored. Null for anything else. Comparing these, never
 * the strings, matches every spelling of an address (`::1`, `0:0:0:0:0:0:0:1`,
 * how Node prints a certificate's IPv6 SAN).
 */
export function ipBytes(address: string): Buffer | null {
  const family = isIP(address);
  if (family === 4) return Buffer.from(address.split(".").map(Number));
  if (family !== 6) return null;
  let text = address.split("%")[0].toLowerCase();
  let ipv4: number[] | null = null;
  const embedded = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (embedded) {
    ipv4 = embedded.slice(1).map(Number);
    text = `${text.slice(0, embedded.index)}0:0`;
  }
  const [head, tail] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  const bytes = Buffer.alloc(16);
  groups.forEach((group, i) => bytes.writeUInt16BE(parseInt(group, 16), i * 2));
  if (ipv4) bytes.set(ipv4, 12);
  const mapped = bytes.subarray(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  return mapped ? Buffer.from(bytes.subarray(12)) : bytes;
}

/** How a certificate names the address `bytes`: dotted IPv4, else eight hex groups (no `::`, no embedded IPv4). */
export function ipText(bytes: Buffer): string {
  if (bytes.length === 4) return [...bytes].join(".");
  return Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16)).join(":");
}

/** `address` as `ipText`, or null when it isn't an IP literal. */
function canonical(address: string): string | null {
  const bytes = ipBytes(address);
  return bytes === null ? null : ipText(bytes);
}

/** The certificate's IP addresses (SAN `IP Address:` entries), as `ipText`, in their order. */
export function certificateAddresses(cert: X509Certificate): string[] {
  return (cert.subjectAltName ?? "")
    .split(", ")
    .filter((entry) => entry.startsWith("IP Address:"))
    .flatMap((entry) => canonical(entry.slice("IP Address:".length)) ?? []);
}

/**
 * The addresses the certificate must cover for this `HOSTNAME`, as `ipText`:
 * a specific address itself (an IPv4-mapped one as IPv4); for `0.0.0.0` or
 * `::` in any spelling, the LAN addresses `npm run host` would print
 * (`lanAddresses`, `selectLanAddresses`), which leave out virtual interfaces
 * such as `bridge100` when a physical one exists, so the certificate may not
 * name every address a wildcard serves; for `localhost`, nothing beyond
 * `BASE_DNS_NAME`. A list that can't be read counts as empty.
 */
export function mustCoverAddresses(hostname: string, lanAddresses: () => string[]): string[] {
  const bytes = ipBytes(hostname);
  if (bytes === null) return [];
  if (!bytes.every((b) => b === 0)) return [ipText(bytes)];
  let lan: string[] = [];
  try {
    lan = lanAddresses();
  } catch {
    // os.networkInterfaces() throws in some sandboxes.
  }
  return unique(lan.flatMap((address) => canonical(address) ?? []));
}

function unique(addresses: readonly string[]): string[] {
  return [...new Set(addresses)];
}

/**
 * Addresses that are only ever local: IPv4 private (10/8, 172.16/12,
 * 192.168/16), shared (100.64/10) and link-local (169.254/16), IPv6 unique
 * local (fc00::/7) and link-local (fe80::/10). An IPv4 rule also matches the
 * IPv4-mapped IPv6 form.
 */
const LOCAL_ONLY = new BlockList();
LOCAL_ONLY.addSubnet("10.0.0.0", 8, "ipv4");
LOCAL_ONLY.addSubnet("172.16.0.0", 12, "ipv4");
LOCAL_ONLY.addSubnet("192.168.0.0", 16, "ipv4");
LOCAL_ONLY.addSubnet("100.64.0.0", 10, "ipv4");
LOCAL_ONLY.addSubnet("169.254.0.0", 16, "ipv4");
LOCAL_ONLY.addSubnet("fc00::", 7, "ipv6");
LOCAL_ONLY.addSubnet("fe80::", 10, "ipv6");

/** Whether `address` (as `ipText`) is only ever local (`LOCAL_ONLY`). */
function isLocalOnly(address: string): boolean {
  return LOCAL_ONLY.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
}

/**
 * What the new certificate names, by value and in this order:
 * `BASE_ADDRESSES`, then `mustCover`, then up to `MAX_EARLIER_ADDRESSES` of
 * the previous certificate's other addresses (`earlier`, most recent first)
 * that are only ever local (`LOCAL_ONLY`), so a laptop moving between two
 * networks doesn't get a new certificate (and a new warning on every phone)
 * at each move. A public address isn't carried over: anyone who connects
 * reads the certificate, and a public address can tell which organisation's
 * network the laptop was on before.
 */
export function certificateSan(mustCover: readonly string[], earlier: readonly string[]): string[] {
  const current = unique([...BASE_ADDRESSES, ...mustCover].flatMap((address) => canonical(address) ?? []));
  const kept = unique(earlier.flatMap((address) => canonical(address) ?? [])).filter((address) => !current.includes(address) && isLocalOnly(address));
  return [...current, ...kept.slice(0, MAX_EARLIER_ADDRESSES)];
}

/** Why a stored pair is made again, or "unreadable" when it can't be parsed. */
export type CertificateProblem = "unreadable" | "key" | "eku" | "notYetValid" | "expiring" | "address";

/**
 * Why the stored pair can't be served as it is, or null when it can: it
 * doesn't parse, the key isn't the certificate's, the certificate lacks the
 * serverAuth extended key usage (Apple refuses a server certificate without
 * it), isn't valid yet (the clock went back), has fewer than
 * `CERT_RENEW_DAYS` left, or doesn't name `localhost`, `BASE_ADDRESSES` or
 * one of `mustCover` (by value). Checked with Node's own `X509Certificate`.
 */
export function certificateProblem(certPem: string, keyPem: string, mustCover: readonly string[], now: Date): CertificateProblem | null {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(certPem);
    if (!cert.checkPrivateKey(createPrivateKey(keyPem))) return "key";
  } catch {
    return "unreadable";
  }
  // Node's `keyUsage` lists the *extended* key usages (OIDs such as serverAuth's) and Node has no
  // getter for the key usage bits (run on 18.20.3, 20.14, 22.14, 22.24.0 and 24.3; none has
  // `extKeyUsage`). `extKeyUsage` is read first only in case a later Node adds it under the
  // correct name.
  const usages = (cert as X509Certificate & { extKeyUsage?: string[] }).extKeyUsage ?? cert.keyUsage;
  if (!usages?.includes(SERVER_AUTH)) return "eku";
  if (now.getTime() < Date.parse(cert.validFrom)) return "notYetValid";
  if (Date.parse(cert.validTo) - now.getTime() < CERT_RENEW_DAYS * DAY_MS) return "expiring";
  const named = certificateAddresses(cert);
  const needed = [...BASE_ADDRESSES, ...mustCover].flatMap((address) => canonical(address) ?? []);
  if (cert.checkHost(BASE_DNS_NAME) === undefined || needed.some((address) => !named.includes(address))) return "address";
  return null;
}

/**
 * A new key and self-signed certificate for `addresses` (and `localhost`):
 * ECDSA P-256 with SHA-256; KU digitalSignature (critical; iOS 18.4 requires
 * it); EKU serverAuth; CA:false (critical); a random 128-bit serial;
 * valid for `CERT_VALIDITY_DAYS` from `CERT_BACKDATE_MS` before `now`. PEM
 * text; the key is PKCS#8 and never leaves this process except to
 * `BJCP_TLS_DIR`.
 */
export async function generateCertificate(addresses: readonly string[], now: Date): Promise<{ key: string; cert: string }> {
  const crypto = webcrypto as unknown as Crypto;
  const keys = (await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
  const notBefore = new Date(now.getTime() - CERT_BACKDATE_MS);
  const cert = await x509.X509CertificateGenerator.createSelfSigned(
    {
      serialNumber: randomBytes(16).toString("hex"),
      name: SUBJECT,
      notBefore,
      notAfter: new Date(notBefore.getTime() + CERT_VALIDITY_DAYS * DAY_MS),
      signingAlgorithm: ALGORITHM,
      keys,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
        new x509.SubjectAlternativeNameExtension([
          { type: "dns", value: BASE_DNS_NAME },
          ...addresses.map((address) => ({ type: "ip" as const, value: address })),
        ]),
        await x509.SubjectKeyIdentifierExtension.create(keys.publicKey, false, crypto),
      ],
    },
    crypto,
  );
  const key = KeyObject.from(keys.privateKey).export({ type: "pkcs8", format: "pem" }) as string;
  return { key, cert: cert.toString("pem") };
}

/** What `ensureCertificate` reads of `lstatSync`. */
export type TlsStats = { isSymbolicLink(): boolean; isFile(): boolean; uid: number; mode: number; ino: number; mtimeMs: number };

/** The file operations `ensureCertificate` uses; tests inject failures. */
export type TlsFs = {
  mkdirSync(dir: string, options: { recursive: true; mode: number }): unknown;
  lstatSync(file: string): TlsStats;
  realpathSync(file: string): string;
  readlinkSync(file: string): string;
  chmodSync(file: string, mode: number): void;
  readFileSync(file: string, encoding: "utf8"): string;
  readdirSync(dir: string): string[];
  openSync(file: string, flags: "wx", mode: number): number;
  writeFileSync(fd: number, data: string): void;
  closeSync(fd: number): void;
  renameSync(from: string, to: string): void;
  rmSync(file: string, options: { force: true }): void;
};

export const nodeTlsFs: TlsFs = {
  mkdirSync,
  lstatSync,
  // realpath(3): Node's JS realpathSync reads a `..` after a link in a target as text
  // (gotchas/tooling/filesystem.md).
  realpathSync: (file) => realpathSync.native(file),
  readlinkSync: (file) => readlinkSync(file),
  chmodSync,
  readFileSync,
  readdirSync: (dir) => readdirSync(dir),
  openSync,
  writeFileSync,
  closeSync,
  renameSync,
  rmSync,
};

/** The pair the entry serves, its fingerprint, and whether this start made it (and why). */
export type CertificatePair = {
  key: string;
  cert: string;
  /** SHA-256 of the certificate as `AA:BB:…` (uppercase hex, colon-separated), for people to compare. */
  sha256: string;
  /** Null when the stored pair was kept. */
  regenerated: CertificateProblem | null;
  /** The certificate's IP addresses. */
  addresses: string[];
};

/** The lock file in `BJCP_TLS_DIR` a start holds while it reads, checks and writes the pair. */
export const LOCK_FILE = ".lock";
/** How long a start waits for another start's lock before it gives up (exit 24). */
export const LOCK_WAIT_MS = 5_000;
/** A lock or temp file older than this is a crashed start's leftover: a start needs milliseconds. */
export const LEFTOVER_AGE_MS = 10 * 60 * 1000;
const LOCK_RETRY_MS = 100;

/**
 * `file`'s text, or null when it can't be read or isn't a regular file: a
 * FIFO, a device or a symlink there (only the folder's owner can put one in
 * the 0700 folder) would otherwise block the start for good or lead
 * elsewhere.
 */
function readOrNull(fs: TlsFs, file: string): string | null {
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Whether `pid` is a running process; one that can't be signalled (EPERM) counts as running. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type LockOptions = { pid: number; alive: (pid: number) => boolean; waitMs: number; now: () => number };

/** Why `lockFolder` gave up: another start held the lock, or a crashed start's lock couldn't be removed (`stuck`: the error code). */
type LockRefusal = { stuck: string | null };

/**
 * Removes the crashed start's lock `held` if `lockFile` is still that file
 * (same inode): "removed" (or already gone), "replaced" when another start
 * has put its own lock there since, else the code of the failed removal (a
 * `.lock` that is a folder, an immutable file, a file another program holds
 * open on Windows).
 */
function removeStaleLock(fs: TlsFs, lockFile: string, held: TlsStats): "removed" | "replaced" | { failed: string } {
  try {
    if (fs.lstatSync(lockFile).ino !== held.ino) return "replaced";
    fs.rmSync(lockFile, { force: true });
    return "removed";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    return code === "ENOENT" ? "removed" : { failed: code };
  }
}

/**
 * Takes `lockFile`: creates it exclusively (`wx`, 0600) holding `pid`; if
 * writing the pid fails, the lock is removed before the error is thrown (an
 * empty lock reads as a start still writing its pid). While another start
 * holds it, retries every `LOCK_RETRY_MS` until `waitMs` has passed. A lock
 * whose process is gone (`alive`), or older than `LEFTOVER_AGE_MS`, is a
 * crashed start's and is removed if it is still the same file (inode); that
 * re-check narrows, but doesn't close, the window in which two starts that
 * found the same stale lock both take it over, which at worst leaves a pair
 * on disk that doesn't match and that the next start replaces. Only a lock
 * that is gone is retried at once; every other path waits, so a stale lock
 * that can't be removed ends in a refusal with its error code (`stuck`).
 * Returns true once held; throws on any other failure.
 */
async function lockFolder(fs: TlsFs, lockFile: string, options: LockOptions): Promise<true | LockRefusal> {
  const deadline = options.now() + options.waitMs;
  for (;;) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockFile, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (fd !== null) {
      try {
        try {
          fs.writeFileSync(fd, String(options.pid));
        } finally {
          fs.closeSync(fd);
        }
      } catch (error) {
        try {
          fs.rmSync(lockFile, { force: true });
        } catch {
          // Left behind: taken over once it is over 10 minutes old.
        }
        throw error;
      }
      return true;
    }
    let stuck: string | null = null;
    let held: TlsStats | null = null;
    try {
      held = fs.lstatSync(lockFile);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? String(error);
      if (code === "ENOENT") continue; // Released in the meantime.
      stuck = code;
    }
    if (held !== null) {
      const holder = Number(readOrNull(fs, lockFile));
      // An empty file is a start that has created it and not yet written its pid.
      const gone = Number.isInteger(holder) && holder > 0 && !options.alive(holder);
      if (gone || options.now() - held.mtimeMs > LEFTOVER_AGE_MS) {
        const removal = removeStaleLock(fs, lockFile, held);
        if (removal === "removed") continue;
        if (removal !== "replaced") stuck = removal.failed;
      }
    }
    if (options.now() >= deadline) return { stuck };
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

/**
 * Removes a crashed start's temp files from `dir`: `key.pem.partial` and
 * `cert.pem.partial` (the names before per-start ones) and the per-start
 * `<name>.<pid>-<hex>.partial`, when older than `LEFTOVER_AGE_MS`. A fresh
 * one may be another start's (one that took over a lock it thought stale) and
 * is left alone. Never fails: whatever stays is tried again next start.
 */
function removeLeftovers(fs: TlsFs, dir: string, now: number): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const temp = /^(key|cert)\.pem(\.\d+-[0-9a-f]+)?\.partial$/;
  for (const name of names.filter((n) => temp.test(n))) {
    const file = path.join(dir, name);
    try {
      if (now - fs.lstatSync(file).mtimeMs > LEFTOVER_AGE_MS) fs.rmSync(file, { force: true });
    } catch {
      // Tried again next start.
    }
  }
}

/**
 * Writes `data` to `temp`, created exclusively (`wx`) with mode 0600, so
 * it never follows or reuses what is already there; the caller renames it.
 */
function writeNew(fs: TlsFs, temp: string, data: string): void {
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

/** Options of `ensureCertificate`, for tests: the clock, file operations, process checks and the lock's wait. */
export type EnsureOptions = {
  now?: Date;
  fs?: TlsFs;
  /** The current user's id, which must own the folder; null where there is none (Windows). */
  uid?: number | null;
  pid?: number;
  alive?: (pid: number) => boolean;
  lockWaitMs?: number;
};

/**
 * The pair to serve from `dir` (`BJCP_TLS_DIR`), made first when needed.
 *
 * The folder is the entry's alone: it is created with any missing parent
 * (mode 0700), refused if it is a symlink or, on POSIX, owned by another
 * user (another user could swap or read the key) or below a folder or link
 * another user could change, or one whose path can't be followed
 * (`unsafeAncestor`), and set to 0700 at every start. A start then holds
 * `LOCK_FILE` there while it reads, checks and writes the pair
 * (`lockFolder`), so two starts at once never mix their files, and removes
 * old temp files (`removeLeftovers`).
 *
 * Keeps the stored pair when `certificateProblem` finds nothing, setting
 * the key back to 0600; otherwise makes a new one (`generateCertificate`)
 * for `certificateSan(mustCover, <the old certificate's addresses>)`, writes
 * the key and then the certificate to temp files unique to this start
 * (`<name>.<pid>-<hex>.partial`, 0600) and renames each into place,
 * replacing whatever `key.pem` and `cert.pem` were there. A crash between
 * the two renames leaves a key that doesn't match, which the next start
 * replaces.
 *
 * Windows ignores the modes and has no uid: there the folder's own ACL
 * (under Local AppData for the desktop app) protects the key. Returns a
 * Korean message (the entry's exit 24) when the folder can't be created or
 * set to 0700, is a symlink or another user's, sits below a folder or link
 * another user could change (or one whose path can't be followed), another
 * start holds it (or a crashed start's lock can't be removed) for
 * `lockWaitMs`, or a file can't be written or renamed (a locked rename is
 * retried for about 2 s, `retryWhileLocked`). An unreadable pair is made
 * again, not refused.
 */
export async function ensureCertificate(dir: string, mustCover: readonly string[], options: EnsureOptions = {}): Promise<CertificatePair | { error: string }> {
  const { now = new Date(), fs = nodeTlsFs, uid = process.getuid?.() ?? null, pid = process.pid, alive = processAlive, lockWaitMs = LOCK_WAIT_MS } = options;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stats = fs.lstatSync(dir);
    if (stats.isSymbolicLink()) return tlsFolderRefusal(dir, { reason: "symlink" });
    if (uid !== null && stats.uid !== uid) return tlsFolderRefusal(dir, { reason: "owner" });
    const above = uid === null ? null : unsafeAncestor(fs, dir, uid);
    if (above !== null) return tlsFolderRefusal(dir, { reason: "ancestor", ...above });
    fs.chmodSync(dir, 0o700);
  } catch (error) {
    return tlsFolderError(dir, error);
  }

  const lockFile = path.join(dir, LOCK_FILE);
  try {
    const locked = await lockFolder(fs, lockFile, { pid, alive, waitMs: lockWaitMs, now: Date.now });
    if (locked !== true) return tlsFolderRefusal(dir, { reason: "locked", waitedMs: lockWaitMs, stuck: locked.stuck });
  } catch (error) {
    return tlsFolderError(dir, error);
  }
  try {
    removeLeftovers(fs, dir, Date.now());
    return await settlePair(fs, dir, mustCover, now, pid);
  } finally {
    try {
      fs.rmSync(lockFile, { force: true });
    } catch {
      // A lock left behind is taken over once its process is gone.
    }
  }
}

/** `ensureCertificate`'s steps under the folder's lock. */
async function settlePair(fs: TlsFs, dir: string, mustCover: readonly string[], now: Date, pid: number): Promise<CertificatePair | { error: string }> {
  const keyFile = path.join(dir, TLS_FILES.key);
  const certFile = path.join(dir, TLS_FILES.cert);
  const storedKey = readOrNull(fs, keyFile);
  const storedCert = readOrNull(fs, certFile);
  const problem = storedKey !== null && storedCert !== null ? certificateProblem(storedCert, storedKey, mustCover, now) : "unreadable";
  if (problem === null) {
    try {
      fs.chmodSync(keyFile, 0o600);
    } catch (error) {
      return tlsFolderError(dir, error);
    }
    const cert = new X509Certificate(storedCert!);
    return { key: storedKey!, cert: storedCert!, sha256: cert.fingerprint256, regenerated: null, addresses: certificateAddresses(cert) };
  }

  let earlier: string[] = [];
  try {
    if (storedCert !== null) earlier = certificateAddresses(new X509Certificate(storedCert));
  } catch {
    // A certificate that doesn't parse names nothing to keep.
  }
  const fresh = await generateCertificate(certificateSan(mustCover, earlier), now);
  const suffix = `${pid}-${randomBytes(4).toString("hex")}.partial`;
  const keyTemp = `${keyFile}.${suffix}`;
  const certTemp = `${certFile}.${suffix}`;
  try {
    writeNew(fs, keyTemp, fresh.key);
    writeNew(fs, certTemp, fresh.cert);
    await retryWhileLocked(() => fs.renameSync(keyTemp, keyFile));
    await retryWhileLocked(() => fs.renameSync(certTemp, certFile));
  } catch (error) {
    for (const temp of [keyTemp, certTemp]) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // Best effort: a later start removes it once it is old (`removeLeftovers`).
      }
    }
    return tlsFolderError(dir, error);
  }
  const cert = new X509Certificate(fresh.cert);
  return { ...fresh, sha256: cert.fingerprint256, regenerated: problem, addresses: certificateAddresses(cert) };
}

function tlsFolderError(dir: string, error: unknown): { error: string } {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.message : String(error));
  return {
    error:
      `HTTPS 인증서 폴더(BJCP_TLS_DIR: ${dir})를 만들거나 소유자 전용으로 설정하거나 그 안에 인증서를 저장할 수 없습니다(${code}). ` +
      "폴더와 그 위 폴더의 권한, 남은 디스크 공간을 확인해 주세요.",
  };
}

/** How many symlinks `unsafeAncestor` follows before it refuses (ELOOP): Linux's own limit; macOS stops at 32. */
const MAX_LINKS = 40;

/**
 * A folder or symlink above `BJCP_TLS_DIR` that another user could change,
 * and why: its owner, or its mode, on a folder that is the user's own (`own`)
 * or root's.
 */
type UnsafeAncestor = { folder: string; why: "owner" } | { folder: string; why: "mode"; own: boolean };

/**
 * The first folder or symlink above `dir` that a user other than `uid` or
 * root could change, or null: one another user owns (a link's owner can
 * replace it even in a sticky folder), or a folder that group or others may
 * write without the sticky bit (which keeps them from renaming what isn't
 * theirs). Whoever can change one could swap `dir` for a symlink between
 * these checks and the writes, sending the key into a folder Next serves.
 * Walks up the path as given, up each symlink's target as the system reads
 * it (in the link's folder, unnormalized, so a `..` after a link means what
 * it means to the system), which covers every folder and link of a chain,
 * and up the real path (realpath(3)). Reads mode bits only: an ACL that lets
 * another user write a folder (macOS `chmod +a`, Linux POSIX ACLs) is not
 * seen. Throws when a folder or link on the way, or the real path, can't be
 * read (ENOENT, ELOOP, EACCES): a check that can't see where the path leads
 * fails closed, as `ensureCertificate`'s refusal.
 */
function unsafeAncestor(fs: TlsFs, dir: string, uid: number): UnsafeAncestor | null {
  const starts = [path.dirname(dir), path.dirname(fs.realpathSync(dir))];
  for (let links = 0; starts.length > 0; ) {
    for (let folder = starts.shift()!; ; folder = path.dirname(folder)) {
      const stats = fs.lstatSync(folder);
      if (stats.uid !== uid && stats.uid !== 0) return { folder, why: "owner" };
      if (stats.isSymbolicLink()) {
        // A link's mode means nothing (always 0777 on Linux); where it leads is on the way too.
        if (++links > MAX_LINKS) throw Object.assign(new Error(`more than ${MAX_LINKS} symbolic links`), { code: "ELOOP" });
        // A trailing slash would make lstat follow a link at the end of the target.
        const target = fs.readlinkSync(folder).replace(/(.)\/+$/, "$1");
        starts.push(path.isAbsolute(target) ? target : `${path.dirname(folder)}${path.sep}${target}`);
      } else if ((stats.mode & 0o022) !== 0 && (stats.mode & 0o1000) === 0) {
        return { folder, why: "mode", own: stats.uid === uid };
      }
      if (path.dirname(folder) === folder) break;
    }
  }
  return null;
}

type FolderRefusal =
  | { reason: "symlink" }
  | { reason: "owner" }
  | ({ reason: "ancestor" } & UnsafeAncestor)
  | { reason: "locked"; waitedMs: number; stuck: string | null };

function tlsFolderRefusal(dir: string, refusal: FolderRefusal): { error: string } {
  const where = `HTTPS 인증서 폴더(BJCP_TLS_DIR: ${dir})`;
  if (refusal.reason === "symlink") {
    return { error: `${where}가 심볼릭 링크입니다. 개인 키를 둘 폴더는 링크가 아닌 실제 폴더여야 합니다. 자신의 사용자 폴더 아래의 실제 폴더를 지정해 주세요.` };
  }
  if (refusal.reason === "owner") {
    return {
      error: `${where}의 소유자가 이 서버를 실행한 사용자가 아닙니다. 다른 사용자가 개인 키를 바꾸거나 읽을 수 있으니 자신의 사용자 폴더 아래의 폴더를 지정해 주세요.`,
    };
  }
  if (refusal.reason === "ancestor") {
    const swapped = "그런 폴더 아래에서는 개인 키가 다른 곳에 저장될 수 있으니";
    if (refusal.why === "owner") {
      return {
        error:
          `${where} 위의 ${refusal.folder}은(는) 다른 사용자의 폴더나 링크라 그 사용자가 바꿀 수 있습니다. ` +
          `${swapped} 자신의 사용자 폴더 아래의 폴더를 지정해 주세요.`,
      };
    }
    const writable = `${where} 위의 폴더 ${refusal.folder}은(는) 그룹이나 다른 사용자도 쓸 수 있습니다(sticky 비트 없이). ${swapped}`;
    // Root's (a system or team folder): changing it would take others' access away, and needs sudo.
    if (!refusal.own) return { error: `${writable} 자신의 사용자 폴더 아래의 다른 폴더를 지정해 주세요.` };
    // The user's own, such as one umask 002 made group-writable (Linux user private groups). A space
    // before the particle, so a copied command doesn't take it as part of the path.
    const quoted = `'${refusal.folder.replaceAll("'", "'\\''")}'`;
    return { error: `${writable} chmod go-w ${quoted} 명령으로 그 쓰기 권한을 없애거나, 자신의 사용자 폴더 아래의 다른 폴더를 지정해 주세요.` };
  }
  const lockFile = path.join(dir, LOCK_FILE);
  const seconds = Math.round(refusal.waitedMs / 1000);
  if (refusal.stuck !== null) {
    return {
      error:
        `${where}의 잠금 파일 ${lockFile}을(를) 지울 수 없어 ${seconds}초 동안 기다렸지만 시작하지 못했습니다(${refusal.stuck}). ` +
        "이 폴더를 쓰는 다른 서버가 없다면 그 파일(폴더라면 폴더째)을 직접 지우고 다시 시작해 주세요.",
    };
  }
  return {
    error:
      `${where}를 다른 서버 시작이 쓰고 있어 ${seconds}초 동안 기다렸지만 끝나지 않았습니다. ` +
      `이 폴더를 쓰는 다른 서버가 없다면 ${lockFile} 파일을 지우고 다시 시작해 주세요.`,
  };
}
