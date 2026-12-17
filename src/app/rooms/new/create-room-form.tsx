"use client";

import { useActionState } from "react";
import { createRoom } from "@/app/actions/rooms";
import { NO_PERSONAL_INFO_HINT, ROOM_TITLE_MAX, type CreateRoomState } from "@/lib/rooms/validation";
import { Field, FormAlert, SubmitButton } from "@/app/_components/form-ui";

export function CreateRoomForm({ placeholder }: { placeholder: string }) {
  const [state, action, pending] = useActionState<CreateRoomState, FormData>(createRoom, {});

  return (
    <form action={action} className="flex flex-col gap-4">
      <FormAlert state={state} />
      <Field
        label="방 이름 (선택)"
        name="title"
        key={`title:${state.values?.title ?? ""}`}
        defaultValue={state.values?.title}
        error={state.fieldErrors?.title}
        placeholder={placeholder}
        maxLength={ROOM_TITLE_MAX}
        hint={`비워 두면 "${placeholder}"로 만듭니다. ${NO_PERSONAL_INFO_HINT}`}
      />
      <SubmitButton pending={pending}>{pending ? "만드는 중…" : "방 만들기"}</SubmitButton>
    </form>
  );
}
