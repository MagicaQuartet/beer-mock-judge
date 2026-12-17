"use client";

import { useActionState } from "react";
import { login } from "@/app/actions/auth";
import type { LoginState } from "@/lib/auth/validation";
import { Field, FormError, SubmitButton } from "@/app/_components/form-ui";

/** `next` is the already-sanitised return-to path; the action re-checks it. */
export function LoginForm({ next }: { next: string }) {
  const [state, action, pending] = useActionState<LoginState, FormData>(login, {});

  return (
    <form action={action} className="flex flex-col gap-4">
      <input type="hidden" name="next" value={next} />
      {/* Login errors stay form-level on purpose: no hint about which field was wrong. */}
      <FormError message={state.error} />
      <Field
        label="아이디"
        name="username"
        // React 19 resets the form after the action; refill the username from the returned state.
        key={`username:${state.values?.username ?? ""}`}
        defaultValue={state.values?.username}
        autoComplete="username"
        autoCapitalize="none"
        required
        maxLength={64}
      />
      <Field
        label="비밀번호"
        name="password"
        type="password"
        autoComplete="current-password"
        maxLength={128}
        required
      />
      <SubmitButton pending={pending}>{pending ? "로그인 중…" : "로그인"}</SubmitButton>
    </form>
  );
}
