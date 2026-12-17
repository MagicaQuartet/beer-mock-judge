import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/**
 * Password hashing with node:crypto scrypt.
 *
 * Encoded format: `scrypt$N$r$p$saltB64$hashB64`. Parameters are stored with
 * the hash so they can be raised later without breaking existing accounts.
 */

const N = 16384;
const R = 8;
const P = 1;
const SALT_BYTES = 16;
const KEY_BYTES = 64;
// Upper bounds accepted when parsing a stored hash, so a corrupted row can't
// make verification burn unbounded CPU/memory.
const MAX_N = 1 << 17;
const MAX_R = 16;
const MAX_P = 4;
const MAX_SALT_BYTES = 64;
const MAX_KEY_BYTES = 128;

function scryptAsync(
  password: string,
  salt: Buffer,
  keyLength: number,
  params: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      keyLength,
      { ...params, maxmem: 256 * params.N * params.r + 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await scryptAsync(password, salt, KEY_BYTES, { N, r: R, p: P });
  return ["scrypt", N, R, P, salt.toString("base64"), key.toString("base64")].join("$");
}

function parseInt10(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  return Number.parseInt(value, 10);
}

/** Constant-time comparison against a stored hash. Malformed hashes never verify. */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = parseInt10(parts[1]);
  const r = parseInt10(parts[2]);
  const p = parseInt10(parts[3]);
  if (n === null || r === null || p === null) return false;
  // N must be a power of two greater than 1.
  if (n < 2 || n > MAX_N || (n & (n - 1)) !== 0) return false;
  if (r < 1 || r > MAX_R || p < 1 || p > MAX_P) return false;

  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");
  if (salt.length === 0 || expected.length === 0) return false;
  if (salt.length > MAX_SALT_BYTES || expected.length > MAX_KEY_BYTES) return false;

  let actual: Buffer;
  try {
    actual = await scryptAsync(password, salt, expected.length, { N: n, r, p });
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Computed eagerly at module load so the first unknown-user login costs one
// scrypt like every other failed login, not two.
const dummyHash: Promise<string> = hashPassword(randomBytes(32).toString("base64url"));

/**
 * A fixed (per-process) hash to verify against when the username doesn't
 * exist, so a failed login costs the same time either way.
 */
export function getDummyHash(): Promise<string> {
  return dummyHash;
}
