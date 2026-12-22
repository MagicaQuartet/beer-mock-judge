"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { db } from "@/lib/db";
import { getDummyHash, hashPassword, verifyPassword } from "@/lib/auth/password";
import { requireUser } from "@/lib/auth/require-user";
import {
  clearSessionCookie,
  createSession,
  destroyCurrentSession,
  purgeExpiredSessions,
} from "@/lib/auth/session";
import { safeReturnTo } from "@/lib/auth/return-to";
import { deleteUserAccount } from "@/lib/rooms/account-deletion";
import {
  deleteAccountSchema,
  LOGIN_USERNAME_MAX,
  loginSchema,
  signupSchema,
  USERNAME_MAX,
  type DeleteAccountFields,
  type DeleteAccountState,
  type LoginState,
  type SignupFields,
  type SignupState,
} from "@/lib/auth/validation";
import { echoValues, formErrorsFrom, formFields } from "@/lib/form";
import { isUniqueViolation } from "@/lib/prisma-errors";
import { requestVacuum } from "@/lib/vacuum";

const INVALID_CREDENTIALS = "아이디 또는 비밀번호가 올바르지 않습니다.";

/** Replace any current session with a fresh one for `userId`, then purge expired sessions. */
async function rotateSession(userId: string): Promise<void> {
  await destroyCurrentSession();
  await createSession(userId);
  await purgeExpiredSessions();
}

export async function signup(_prev: SignupState, formData: FormData): Promise<SignupState> {
  const fields = formFields(formData, [
    "username",
    "password",
    "passwordConfirm",
    "adult",
    "next",
  ] as const);
  // Echo only the (clamped) username back so the form can be refilled; never the password.
  const values = echoValues(fields, { username: USERNAME_MAX });
  const parsed = signupSchema.safeParse(fields);
  if (!parsed.success) return { ...formErrorsFrom<SignupFields>(parsed.error), values };
  const { username, password } = parsed.data;

  const passwordHash = await hashPassword(password);
  let userId: string;
  try {
    const user = await db.user.create({
      data: { username, passwordHash, adultAttestedAt: new Date() },
      select: { id: true },
    });
    userId = user.id;
  } catch (err) {
    if (isUniqueViolation(err)) {
      return { fieldErrors: { username: "이미 사용 중인 아이디입니다." }, values };
    }
    throw err;
  }

  await rotateSession(userId);
  // `next` is untrusted form data: only a same-origin path survives.
  redirect(safeReturnTo(fields.next));
}

export async function login(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const fields = formFields(formData, ["username", "password", "next"] as const);
  const values = echoValues(fields, { username: LOGIN_USERNAME_MAX });
  const parsed = loginSchema.safeParse(fields);
  // Malformed input gets the same generic message: no hints about which accounts exist.
  if (!parsed.success) return { error: INVALID_CREDENTIALS, values };
  const { username, password } = parsed.data;

  const user = await db.user.findUnique({
    where: { username },
    select: { id: true, passwordHash: true },
  });
  // Always run one scrypt verify so response time doesn't reveal whether the username exists.
  const ok = await verifyPassword(password, user?.passwordHash ?? (await getDummyHash()));
  if (!user || !ok) return { error: INVALID_CREDENTIALS, values };

  await rotateSession(user.id);
  redirect(safeReturnTo(fields.next));
}

export async function logout(): Promise<void> {
  await destroyCurrentSession();
  redirect("/");
}

export async function deleteAccount(
  _prev: DeleteAccountState,
  formData: FormData,
): Promise<DeleteAccountState> {
  // The delete target is always the session's user, never an id from the form.
  const user = await requireUser("/account");

  const parsed = deleteAccountSchema.safeParse(formFields(formData, ["password"] as const));
  if (!parsed.success) return formErrorsFrom<DeleteAccountFields>(parsed.error);

  const record = await db.user.findUnique({
    where: { id: user.id },
    select: { passwordHash: true },
  });
  if (!record || !(await verifyPassword(parsed.data.password, record.passwordHash))) {
    return { fieldErrors: { password: "비밀번호가 올바르지 않습니다." } };
  }

  // One transaction: room cleanup (rooms.md "Account deletion"), then the user
  // row via deleteMany (idempotent under a double submit). Sessions and
  // participations cascade; Room.headUserId is SetNull.
  const deletion = await deleteUserAccount(db, user.id);
  clearSessionCookie(await cookies());
  if (deletion === "left-for-vacuum") {
    console.warn("An account deletion ran without overwriting (a full disk or a timeout); the VACUUM after it removes the bytes.");
  }
  // Rewrite the file so the member's earlier versions (and rows deleted before
  // #93, or left by a deletion that couldn't overwrite) don't stay in its free
  // space. After the response, coalesced with other deletions and at most one
  // run a minute (`requestVacuum`): it holds the one connection for as long as
  // the whole file takes, and deletions are open to anyone. It never throws,
  // and a failure (a full disk) is logged, never undoes or fails the deletion.
  after(() => requestVacuum(db));
  redirect("/");
}
