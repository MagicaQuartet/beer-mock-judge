"use client";

import { useActionState } from "react";
import { deleteAccount } from "@/app/actions/auth";
import type { DeleteAccountState } from "@/lib/auth/validation";
import { Field, FormAlert, SubmitButton } from "@/app/_components/form-ui";

export function DeleteAccountForm() {
  const [state, action, pending] = useActionState<DeleteAccountState, FormData>(deleteAccount, {});

  return (
    <form action={action} className="flex flex-col gap-4">
      <FormAlert state={state} />
      <Field
        label="비밀번호 확인"
        name="password"
        type="password"
        error={state.fieldErrors?.password}
        autoComplete="current-password"
        maxLength={128}
        required
      />
      <SubmitButton pending={pending} variant="danger">
        {pending ? "삭제 중…" : "계정 영구 삭제"}
      </SubmitButton>
    </form>
  );
}
