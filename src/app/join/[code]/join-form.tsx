"use client";

import { useActionState } from "react";
import { joinRoom } from "@/app/actions/rooms";
import type { RoomActionState } from "@/lib/rooms/validation";
import { FormError, SubmitButton } from "@/app/_components/form-ui";

export function JoinForm({ code }: { code: string }) {
  const [state, action, pending] = useActionState<RoomActionState, FormData>(joinRoom, {});
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="code" value={code} />
      <FormError message={state.error} />
      <SubmitButton pending={pending}>{pending ? "참가하는 중…" : "참가"}</SubmitButton>
    </form>
  );
}
