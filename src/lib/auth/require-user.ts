import { redirect } from "next/navigation";
import { withReturnTo } from "@/lib/auth/return-to";
import { getCurrentUser, type CurrentUser } from "@/lib/auth/session";

/** `/login?next=<returnTo>`; `returnTo` is sanitised by `withReturnTo` (an unsafe one is dropped). */
export function loginUrl(returnTo: unknown): string {
  return withReturnTo("/login", returnTo);
}

/**
 * The logged-in user, or a redirect to the login page that comes back to
 * `returnTo` afterwards. For pages and server actions; route handlers answer
 * with a status code instead.
 */
export async function requireUser(returnTo: string): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) redirect(loginUrl(returnTo));
  return user;
}
