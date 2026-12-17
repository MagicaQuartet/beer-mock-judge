import { createHash, randomBytes } from "node:crypto";

export const SESSION_COOKIE = "session";
// Fixed from login, never renewed (`sessionExpiry` runs only in `createSession`). /privacy §6 and
// the README ("Login over plain HTTP", "보안 주의") state it as 30 days from login: change them
// together (pinned in src/app/auth-pages.test.tsx). Adding renewal would make that copy false.
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** A fresh, unguessable session token (32 random bytes, base64url). Goes only in the cookie. */
export function generateSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The session row id: sha256(token) as hex. The DB never stores the raw token. */
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function sessionExpiry(now: Date = new Date()): Date {
  return new Date(now.getTime() + SESSION_TTL_MS);
}

export function isSessionExpired(expiresAt: Date, now: Date = new Date()): boolean {
  return expiresAt.getTime() <= now.getTime();
}

/**
 * Whether the session cookie is `Secure`: in a production build, unless the
 * opt-in plain-HTTP LAN flag `BJCP_LAN_HTTP` is exactly "1" (#59); never in
 * dev or test (`next dev`, so `npm run host`, has always been non-Secure).
 *
 * Browsers drop a `Secure` cookie over `http://<LAN IP>`, so login would
 * silently fail there. Set the flag only for serving over plain HTTP on a
 * trusted LAN: an operator running `npm start` or the standalone bundle
 * (`dist/server/server-entry.js`) by hand for that purpose; never on an
 * HTTPS or internet-facing deployment. The desktop app (#61) serves the LAN
 * over HTTPS instead (`BJCP_TLS_DIR`, #74), so it keeps `Secure`; the
 * standalone entry refuses the flag together with `BJCP_TLS_DIR`
 * (decisions.md 2026-12-15).
 * Any other value, or none, keeps `Secure` (decisions.md 2026-12-11).
 * `NODE_ENV` is inlined at build time, the flag is read at runtime: set it on
 * the command (or in the environment) that starts the built server, never in
 * a `.env*` file, which `next start` also loads at startup.
 */
export function sessionCookieSecure(): boolean {
  return process.env.NODE_ENV === "production" && process.env.BJCP_LAN_HTTP !== "1";
}

export function sessionCookieOptions(expiresAt: Date) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    // Production builds (`next start`) set a Secure cookie by default: serve over HTTPS or localhost.
    // For plain-HTTP LAN use `npm run host` (dev), or start the build with BJCP_LAN_HTTP=1.
    secure: sessionCookieSecure(),
    path: "/",
    expires: expiresAt,
  };
}
