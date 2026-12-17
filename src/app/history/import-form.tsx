"use client";

import { useActionState, useState, type FormEvent } from "react";
import { importHistory } from "@/app/actions/history";
import { FormError, SubmitButton } from "@/app/_components/form-ui";
import { IMPORT_MESSAGES, isFileTooLarge } from "@/lib/rooms/history-limits";
import type { ImportState } from "@/lib/rooms/import";

/**
 * Refuse a file over the cap before uploading it: a body over Next's
 * serverActions.bodySizeLimit never reaches the action, and the user would
 * land on the error page instead of seeing the message (PR #37). The server
 * checks the size again. Returns the message to show, or null to submit.
 */
export function guardImportSubmit(event: Pick<FormEvent<HTMLFormElement>, "currentTarget" | "preventDefault">): string | null {
  const input = event.currentTarget.elements.namedItem("file") as HTMLInputElement | null;
  if (isFileTooLarge(input?.files?.[0])) {
    event.preventDefault();
    return IMPORT_MESSAGES.tooLarge;
  }
  return null;
}

/** What the form shows: the client-side refusal while there is one, else the action's state. */
export function shownState(clientError: string | null, state: ImportState): ImportState {
  return clientError ? { error: clientError } : state;
}

/** Upload a history file exported from this or another server (#36). */
export function ImportHistoryForm() {
  const [state, formAction, pending] = useActionState<ImportState, FormData>(importHistory, {});
  const [clientError, setClientError] = useState<string | null>(null);
  return (
    <ImportHistoryFormView
      state={shownState(clientError, state)}
      action={formAction}
      pending={pending}
      onClientError={setClientError}
    />
  );
}

/**
 * The form itself: the error is an alert, the notice a status, and every
 * submit goes through the size guard first (its message, or null, goes to
 * `onClientError`).
 */
export function ImportHistoryFormView({
  state,
  action,
  pending,
  onClientError,
}: {
  state: ImportState;
  action: (formData: FormData) => void;
  pending: boolean;
  onClientError: (message: string | null) => void;
}) {
  return (
    <form
      action={action}
      onSubmit={(event: FormEvent<HTMLFormElement>) => onClientError(guardImportSubmit(event))}
      className="flex flex-col gap-2"
    >
      <FormError message={state.error} />
      {state.notice && (
        <p role="status" className="rounded-md bg-black/5 px-3 py-2 text-sm dark:bg-white/10">
          {state.notice}
        </p>
      )}
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">기록 파일(JSON, 최대 3MB)</span>
        <input
          type="file"
          name="file"
          accept="application/json,.json"
          required
          aria-describedby="import-hint"
          className="text-sm"
        />
      </label>
      <p id="import-hint" className="text-xs text-black/60 dark:text-white/60">
        가져온 기록은 나만 볼 수 있고 읽기 전용입니다. 다른 심사위원은 이름으로만 저장되며 이 서비스의 계정과 연결되지
        않습니다. 같은 파일을 다시 가져와도 중복되지 않으며, 같은 방을 더 나중에 내보낸 파일이면 첨삭만 새로 반영됩니다.
      </p>
      <SubmitButton pending={pending}>{pending ? "가져오는 중…" : "기록 가져오기"}</SubmitButton>
    </form>
  );
}
