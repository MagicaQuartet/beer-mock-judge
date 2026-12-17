import { z } from "zod";
import type { FormState } from "@/lib/form";

const USERNAME_REQUIRED = "아이디를 입력해 주세요.";
const PASSWORD_REQUIRED = "비밀번호를 입력해 주세요.";
const PASSWORD_TOO_LONG = "비밀번호는 128자 이하여야 합니다.";

/** Longest sign-up username (after trimming); also the echo clamp for the sign-up form. */
export const USERNAME_MAX = 20;
/** Longest username the login form accepts; also its echo clamp. */
export const LOGIN_USERNAME_MAX = 64;

export const usernameSchema = z
  .string({ error: USERNAME_REQUIRED })
  .trim()
  .toLowerCase()
  .regex(new RegExp(`^[a-z0-9_]{3,${USERNAME_MAX}}$`), "아이디는 영문, 숫자, 밑줄(_)로 3~20자여야 합니다.");

export const passwordSchema = z
  .string({ error: PASSWORD_REQUIRED })
  .min(8, "비밀번호는 8자 이상이어야 합니다.")
  .max(128, PASSWORD_TOO_LONG);

export const signupSchema = z
  .object({
    username: usernameSchema,
    password: passwordSchema,
    passwordConfirm: z.string({ error: "비밀번호 확인을 입력해 주세요." }),
    // An unchecked checkbox is simply absent from the form data.
    adult: z.literal("on", { error: "만 19세 이상만 가입할 수 있습니다." }),
  })
  .refine((data) => data.password === data.passwordConfirm, {
    error: "비밀번호가 일치하지 않습니다.",
    path: ["passwordConfirm"],
  });

/**
 * Login is deliberately looser than sign-up: it only bounds input size. Any
 * failure is reported with the same generic message by the action.
 */
export const loginSchema = z.object({
  username: z.string({ error: USERNAME_REQUIRED }).trim().toLowerCase().min(1, USERNAME_REQUIRED).max(LOGIN_USERNAME_MAX),
  password: z.string({ error: PASSWORD_REQUIRED }).min(1, PASSWORD_REQUIRED).max(128, PASSWORD_TOO_LONG),
});

export const deleteAccountSchema = z.object({
  password: z
    .string({ error: PASSWORD_REQUIRED })
    .min(1, PASSWORD_REQUIRED)
    .max(128, PASSWORD_TOO_LONG),
});

// --- Form-state shapes for the auth forms (see FormState in @/lib/form) -----
// `next` is the hidden return-to field; it is sanitised by safeReturnTo.

export type SignupFields = {
  username: string;
  password: string;
  passwordConfirm: string;
  adult: string;
  next: string;
};
/** Only the username is echoed back; passwords never are. */
export type SignupState = FormState<SignupFields, "username">;

export type LoginFields = { username: string; password: string; next: string };
/** Login reports only a form-level `error`, never per-field hints, so it has no `fieldErrors`. */
export type LoginState = Omit<FormState<LoginFields, "username">, "fieldErrors">;

export type DeleteAccountFields = { password: string };
export type DeleteAccountState = FormState<DeleteAccountFields>;
