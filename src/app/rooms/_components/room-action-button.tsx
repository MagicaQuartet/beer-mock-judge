"use client";

import { useActionState } from "react";
import type { RoomActionState } from "@/lib/rooms/validation";
import { FormError } from "@/app/_components/form-ui";

type RoomAction = (prev: RoomActionState, formData: FormData) => Promise<RoomActionState>;

/**
 * A one-button form for a room action (start, terminate, invite, remove…).
 * `fields` become hidden inputs; the server re-checks every one of them. With
 * `confirm`, the button first opens a short confirmation step.
 */
export function RoomActionButton({
  action,
  fields,
  label,
  pendingLabel,
  confirm,
  variant = "secondary",
}: {
  action: RoomAction;
  fields: Record<string, string>;
  label: string;
  pendingLabel?: string;
  confirm?: string;
  variant?: "primary" | "secondary" | "danger";
}) {
  const [state, formAction, pending] = useActionState<RoomActionState, FormData>(action, {});
  const color = {
    primary: "bg-foreground text-background",
    secondary: "border border-black/20 dark:border-white/25",
    danger: "bg-red-600 text-white",
  }[variant];

  const form = (
    <form action={formAction} className="flex flex-col gap-2">
      {Object.entries(fields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <FormError message={state.error} />
      <button
        type="submit"
        disabled={pending}
        className={`rounded-md px-4 py-2 text-sm font-medium ${color} disabled:opacity-60`}
      >
        {pending ? (pendingLabel ?? label) : confirm ? "확인" : label}
      </button>
    </form>
  );

  if (!confirm) return form;
  return (
    <details className="rounded-md border border-black/10 p-3 dark:border-white/15">
      <summary className="cursor-pointer text-sm font-medium">{label}</summary>
      <div className="mt-2 flex flex-col gap-2">
        <p className="text-sm">{confirm}</p>
        {form}
      </div>
    </details>
  );
}
