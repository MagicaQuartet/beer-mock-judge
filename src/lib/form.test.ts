import { describe, expect, it } from "vitest";
import { z } from "zod";
import { echoValues, fieldErrorsFrom, firstError, formErrorsFrom, formFields } from "./form";

describe("echoValues", () => {
  it("copies only the listed keys, never others", () => {
    const fields = { username: "brewer", password: "s3cret-pass", passwordConfirm: "s3cret-pass" };
    const out = echoValues(fields, { username: 20 });
    expect(out).toEqual({ username: "brewer" });
    expect(JSON.stringify(out)).not.toContain("s3cret-pass");
  });

  it("clamps an over-limit value to its maximum", () => {
    expect(echoValues({ username: "x".repeat(5000) }, { username: 64 })).toEqual({
      username: "x".repeat(64),
    });
  });

  it("maps a missing field to an empty string", () => {
    expect(echoValues({}, { username: 20 })).toEqual({ username: "" });
  });

  it("does not leave half a surrogate pair when clamping", () => {
    expect(echoValues({ name: "ab🍺" }, { name: 3 })).toEqual({ name: "ab" });
  });
});

describe("formFields", () => {
  it("returns strings and drops files / missing keys", () => {
    const fd = new FormData();
    fd.set("username", "brewer");
    fd.set("password", new Blob(["x"]), "file.txt");
    expect(formFields(fd, ["username", "password", "adult"] as const)).toEqual({
      username: "brewer",
      password: undefined,
      adult: undefined,
    });
  });
});

describe("firstError", () => {
  it("returns the first issue's message", () => {
    const result = z.object({ a: z.string().min(2, "짧아요") }).safeParse({ a: "x" });
    expect(result.success).toBe(false);
    expect(firstError(result.error!)).toBe("짧아요");
  });

  it("falls back to a generic Korean message", () => {
    expect(firstError(new z.ZodError([]))).toBe("입력값을 확인해 주세요.");
  });
});

describe("fieldErrorsFrom", () => {
  type V = { username: string; password: string; confirm: string };
  const schema = z
    .object({
      username: z.string().min(3, "아이디가 짧아요").regex(/^[a-z]+$/, "영문만"),
      password: z.string().min(8, "비밀번호가 짧아요"),
      confirm: z.string(),
    })
    .refine((d) => d.password === d.confirm, { error: "불일치", path: ["confirm"] });

  it("keeps the first message per top-level field", () => {
    const result = schema.safeParse({ username: "1", password: "short", confirm: "short" });
    expect(result.success).toBe(false);
    expect(fieldErrorsFrom<V>(result.error!)).toEqual({
      username: "아이디가 짧아요",
      password: "비밀번호가 짧아요",
    });
  });

  it("includes refinement issues that name a path", () => {
    const result = schema.safeParse({ username: "abc", password: "long-enough", confirm: "other" });
    expect(fieldErrorsFrom<V>(result.error!)).toEqual({ confirm: "불일치" });
  });

  it("skips issues without a path (fieldErrorsFrom)", () => {
    const result = z
      .object({ a: z.string() })
      .refine(() => false, { error: "폼 전체 오류" })
      .safeParse({ a: "x" });
    expect(result.success).toBe(false);
    expect(fieldErrorsFrom(result.error!)).toEqual({});
  });
});

describe("formErrorsFrom", () => {
  type V = { a: string; b: string };

  it("puts field issues in fieldErrors", () => {
    const result = z.object({ a: z.string().min(2, "a가 짧아요"), b: z.string() }).safeParse({ a: "x", b: "y" });
    expect(formErrorsFrom<V>(result.error!)).toEqual({ fieldErrors: { a: "a가 짧아요" } });
  });

  it("turns an object-level refinement into the form-level error", () => {
    const result = z
      .object({ a: z.string(), b: z.string() })
      .refine((d) => d.a === d.b, { error: "a와 b가 같아야 해요" })
      .safeParse({ a: "x", b: "y" });
    expect(formErrorsFrom<V>(result.error!)).toEqual({ error: "a와 b가 같아야 해요" });
  });

  it("returns both when an error carries both kinds of issue", () => {
    const error = new z.ZodError([
      { code: "custom", path: ["b"], message: "b 오류", input: "" },
      { code: "custom", path: [], message: "폼 오류", input: {} },
    ]);
    expect(formErrorsFrom<V>(error)).toEqual({ error: "폼 오류", fieldErrors: { b: "b 오류" } });
  });

  it("falls back to a generic error when there is no usable issue", () => {
    expect(formErrorsFrom(new z.ZodError([]))).toEqual({ error: "입력값을 확인해 주세요." });
  });
});
