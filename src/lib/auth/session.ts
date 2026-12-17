import { cookies } from "next/headers";
import { cache } from "react";
import { db } from "@/lib/db";
import {
  SESSION_COOKIE,
  generateSessionToken,
  hashSessionToken,
  isSessionExpired,
  sessionCookieOptions,
  sessionExpiry,
} from "./token";

export type CurrentUser = { id: string; username: string };

/**
 * Create a DB session for `userId` and set the session cookie.
 * Only callable from a server action / route handler (cookie write).
 */
export async function createSession(userId: string): Promise<void> {
  const token = generateSessionToken();
  const expiresAt = sessionExpiry();
  await db.session.create({
    data: { id: hashSessionToken(token), userId, expiresAt },
  });
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, sessionCookieOptions(expiresAt));
}

/**
 * Delete every user's already-expired sessions. Runs on each login/sign-up;
 * the privacy policy's retention wording depends on this.
 */
export async function purgeExpiredSessions(): Promise<void> {
  await db.session.deleteMany({ where: { expiresAt: { lte: new Date() } } });
}

/**
 * The logged-in user for this request, or null. Server-side only — every
 * authorization check must go through this (never trust UI state).
 * Expired sessions are rejected and their row deleted.
 */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;

  const id = hashSessionToken(token);
  const session = await db.session.findUnique({
    where: { id },
    select: { expiresAt: true, user: { select: { id: true, username: true } } },
  });
  if (!session) return null;

  if (isSessionExpired(session.expiresAt)) {
    await db.session.deleteMany({ where: { id } });
    return null;
  }
  return session.user;
});

/** Delete the current session row (if any) and clear the cookie. Server action only. */
export async function destroyCurrentSession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    await db.session.deleteMany({ where: { id: hashSessionToken(token) } });
  }
  clearSessionCookie(jar);
}

export function clearSessionCookie(jar: Awaited<ReturnType<typeof cookies>>): void {
  jar.set(SESSION_COOKIE, "", { ...sessionCookieOptions(new Date(0)), maxAge: 0 });
}
