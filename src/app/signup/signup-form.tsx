"use client";

import Link from "next/link";
import { useActionState } from "react";
import { signup } from "@/app/actions/auth";
import type { SignupState } from "@/lib/auth/validation";
import { KEPT_ROOM_TEXT_SUMMARY } from "@/app/_components/account-deletion-notice";
import { Field, FieldError, FormAlert, SubmitButton } from "@/app/_components/form-ui";

/** `next` is the already-sanitised return-to path; the action re-checks it. */
export function SignupForm({ next }: { next: string }) {
  const [state, action, pending] = useActionState<SignupState, FormData>(signup, {});
  const errors = state.fieldErrors ?? {};

  return (
    <form action={action} className="flex flex-col gap-4">
      <input type="hidden" name="next" value={next} />
      <FormAlert state={state} />
      <Field
        label="아이디"
        name="username"
        // React 19 resets the form after the action; refill the username from the returned state.
        key={`username:${state.values?.username ?? ""}`}
        defaultValue={state.values?.username}
        error={errors.username}
        autoComplete="username"
        autoCapitalize="none"
        required
        minLength={3}
        maxLength={20}
        pattern="[A-Za-z0-9_]{3,20}"
        hint="영문, 숫자, 밑줄(_) 3~20자 (대소문자 구분 없음)"
      />
      <Field
        label="비밀번호"
        name="password"
        type="password"
        error={errors.password}
        autoComplete="new-password"
        required
        minLength={8}
        maxLength={128}
        hint="8자 이상"
      />
      <Field
        label="비밀번호 확인"
        name="passwordConfirm"
        type="password"
        error={errors.passwordConfirm}
        autoComplete="new-password"
        required
        minLength={8}
        maxLength={128}
      />
      <div className="flex flex-col gap-1">
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="adult"
            required
            aria-invalid={errors.adult ? true : undefined}
            aria-describedby={errors.adult ? "signup-adult-error" : undefined}
            className="mt-0.5 size-4"
          />
          <span>만 19세 이상입니다. (필수)</span>
        </label>
        <FieldError id="signup-adult-error" message={errors.adult} />
      </div>

      <section className="rounded-md bg-black/5 px-3 py-2 text-xs text-black/70 dark:bg-white/10 dark:text-white/70">
        <h2 className="mb-1 font-medium">개인정보 안내</h2>
        <p>
          회원 식별과 로그인 유지를 위해 아이디, 비밀번호의 암호화된 값(해시), 가입 시각, 로그인 세션
          기록을 저장하고, 성인 확인 기록으로 확인 시각을 저장합니다. 이메일이나 실명은 수집하지
          않습니다. 계정을 삭제하면 이 정보와 심사 방 참가 기록, 작성한 채점표와 수정 이력, 첨삭, 가져온 기록이
          즉시 파기되며, 나나 같은 방 참가자가 이미 내려받은 기록 파일(내 아이디와 채점표, 첨삭이 들어 있을 수 있음)은 삭제되지
          않습니다. 그런 파일을 다른 회원이 이 서비스에 가져온 기록도 그 회원이 계정을 삭제할 때까지 남습니다. 다만{" "}
          {KEPT_ROOM_TEXT_SUMMARY} 삭제한 정보가 백업이나 로그 등에 남을 수 있는 경우와 그 기간은{" "}
          <Link href="/privacy" className="underline underline-offset-2">
            개인정보 처리방침
          </Link>{" "}
          3항에 적혀 있습니다.
        </p>
      </section>

      <SubmitButton pending={pending}>{pending ? "가입 중…" : "가입하기"}</SubmitButton>
    </form>
  );
}
