import { describe, expect, it } from "vitest";
import {
  deleteAccountSchema,
  loginSchema,
  passwordSchema,
  signupSchema,
  usernameSchema,
} from "./validation";

describe("usernameSchema", () => {
  it("normalises to lowercase and trims", () => {
    expect(usernameSchema.parse("  Beer_Lover42 ")).toBe("beer_lover42");
  });

  it.each(["abc", "a_b", "x".repeat(20), "123"])("accepts %j", (u) => {
    expect(usernameSchema.safeParse(u).success).toBe(true);
  });

  it.each(["ab", "x".repeat(21), "has space", "dash-name", "맥주", "a.b", ""])("rejects %j", (u) => {
    const result = usernameSchema.safeParse(u);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe("아이디는 영문, 숫자, 밑줄(_)로 3~20자여야 합니다.");
  });

  it("gives a Korean message when the field is missing", () => {
    expect(usernameSchema.safeParse(undefined).error?.issues[0].message).toBe(
      "아이디를 입력해 주세요.",
    );
  });
});

describe("passwordSchema", () => {
  it("enforces 8–128 characters", () => {
    expect(passwordSchema.safeParse("1234567").success).toBe(false);
    expect(passwordSchema.safeParse("12345678").success).toBe(true);
    expect(passwordSchema.safeParse("x".repeat(128)).success).toBe(true);
    expect(passwordSchema.safeParse("x".repeat(129)).success).toBe(false);
  });

  it("does not trim (spaces are part of the password)", () => {
    expect(passwordSchema.parse("  spaced  ")).toBe("  spaced  ");
  });

  it("gives a Korean message when the field is missing", () => {
    expect(passwordSchema.safeParse(undefined).error?.issues[0].message).toBe(
      "비밀번호를 입력해 주세요.",
    );
  });
});

describe("signupSchema", () => {
  const base = { username: "Brewer", password: "password1", passwordConfirm: "password1" };

  it("requires the adult attestation checkbox", () => {
    const missing = signupSchema.safeParse({ ...base, adult: undefined });
    expect(missing.success).toBe(false);
    expect(missing.error?.issues[0].message).toBe("만 19세 이상만 가입할 수 있습니다.");
    expect(signupSchema.safeParse({ ...base, adult: "off" }).success).toBe(false);
    expect(signupSchema.safeParse({ ...base, adult: "true" }).success).toBe(false);
  });

  it("accepts a valid sign-up and lowercases the username", () => {
    expect(signupSchema.parse({ ...base, adult: "on" })).toEqual({
      username: "brewer",
      password: "password1",
      passwordConfirm: "password1",
      adult: "on",
    });
  });

  it("rejects a password confirmation mismatch", () => {
    const result = signupSchema.safeParse({ ...base, passwordConfirm: "password2", adult: "on" });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toBe("비밀번호가 일치하지 않습니다.");
    expect(result.error?.issues[0].path).toEqual(["passwordConfirm"]);
  });

  it("rejects missing fields", () => {
    expect(signupSchema.safeParse({ adult: "on" }).success).toBe(false);
  });
});

describe("loginSchema", () => {
  it("normalises the username and only bounds sizes", () => {
    expect(loginSchema.parse({ username: " BREWER ", password: "x" })).toEqual({
      username: "brewer",
      password: "x",
    });
    // Accounts are never created with these, but login must not leak that via a different error path.
    expect(loginSchema.safeParse({ username: "ab", password: "short" }).success).toBe(true);
  });

  it("rejects empty or oversized input", () => {
    expect(loginSchema.safeParse({ username: "", password: "x" }).success).toBe(false);
    expect(loginSchema.safeParse({ username: "a", password: "" }).success).toBe(false);
    expect(loginSchema.safeParse({ username: "a".repeat(65), password: "x" }).success).toBe(false);
    expect(loginSchema.safeParse({ username: "a", password: "x".repeat(129) }).success).toBe(false);
  });
});

describe("deleteAccountSchema", () => {
  it("requires a 1–128 character password with Korean messages", () => {
    expect(deleteAccountSchema.safeParse({ password: "" }).error?.issues[0].message).toBe(
      "비밀번호를 입력해 주세요.",
    );
    expect(deleteAccountSchema.safeParse({}).error?.issues[0].message).toBe(
      "비밀번호를 입력해 주세요.",
    );
    expect(
      deleteAccountSchema.safeParse({ password: "x".repeat(129) }).error?.issues[0].message,
    ).toBe("비밀번호는 128자 이하여야 합니다.");
    expect(deleteAccountSchema.safeParse({ password: "x" }).success).toBe(true);
  });
});
