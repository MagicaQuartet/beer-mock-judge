import { randomBytes } from "node:crypto";

// Invite codes: 10 Crockford base32 characters (50 bits) from a CSPRNG.
// Stored in plaintext by design (decision D4 in .claude/pm/knowledge/decisions.md).
// The code is a bearer secret: never log it.

/** Crockford base32 alphabet (no I, L, O, U). */
export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const INVITE_CODE_LENGTH = 10;

const CANONICAL_CODE = new RegExp(`^[${CROCKFORD_ALPHABET}]{${INVITE_CODE_LENGTH}}$`);
/** Bound on raw user input before normalising (a formatted code plus some spaces). */
const RAW_MAX_LENGTH = 40;

/** A fresh code. `random` is injectable for tests only; app code uses the CSPRNG default. */
export function generateInviteCode(random: (size: number) => Uint8Array = randomBytes): string {
  // 32 symbols = 5 bits each; 256 is a multiple of 32, so `byte % 32` is unbiased.
  const bytes = random(INVITE_CODE_LENGTH);
  let code = "";
  for (let i = 0; i < INVITE_CODE_LENGTH; i++) code += CROCKFORD_ALPHABET[bytes[i] % 32];
  return code;
}

/**
 * The canonical code for user input, or null if it can't be one: uppercase,
 * strip "-" and whitespace, and map the Crockford look-alikes O→0 and I/L→1.
 */
export function normalizeInviteCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > RAW_MAX_LENGTH) return null;
  const code = raw
    .toUpperCase()
    .replace(/[-\s]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  return CANONICAL_CODE.test(code) ? code : null;
}

/** "ABCDE12345" → "ABCDE-12345" for display. */
export function formatInviteCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

export function invitePath(code: string): string {
  return `/join/${code}`;
}
