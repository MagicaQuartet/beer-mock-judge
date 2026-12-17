import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { inputClass } from "@/app/_components/form-ui";
import { requireUser } from "@/lib/auth/require-user";
import { invitePath, normalizeInviteCode } from "@/lib/rooms/invite";

export const metadata: Metadata = { title: "초대 코드로 참가" };

/** Code entry: a GET form whose `?code=` is normalised and sent on to /join/CODE (no side effects). */
export default async function JoinByCodePage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string | string[] }>;
}) {
  await requireUser("/join");
  const { code: raw } = await searchParams;
  const code = normalizeInviteCode(raw);
  if (code) redirect(invitePath(code));
  const invalid = typeof raw === "string" && raw.trim() !== "";

  return (
    <div className="mx-auto flex w-full max-w-sm flex-col gap-6">
      <h1 className="text-2xl font-bold">초대 코드로 참가</h1>
      <form method="get" className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium">초대 코드</span>
          <input
            name="code"
            className={`${inputClass} font-mono uppercase tracking-wider`}
            placeholder="XXXXX-XXXXX"
            autoComplete="off"
            autoCapitalize="characters"
            maxLength={40}
            required
            aria-invalid={invalid ? true : undefined}
            aria-describedby={invalid ? "join-code-error" : undefined}
          />
          {invalid && (
            <span id="join-code-error" role="alert" className="text-sm text-red-700 dark:text-red-400">
              초대 코드 10자리를 확인해 주세요.
            </span>
          )}
        </label>
        <button type="submit" className="w-full rounded-md bg-foreground px-4 py-2.5 font-medium text-background">
          다음
        </button>
      </form>
    </div>
  );
}
