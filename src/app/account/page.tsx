import type { Metadata } from "next";
import { AccountDeletionRoomItems } from "@/app/_components/account-deletion-notice";
import { logout } from "@/app/actions/auth";
import { requireUser } from "@/lib/auth/require-user";
import { DeleteAccountForm } from "./delete-account-form";

export const metadata: Metadata = { title: "내 계정" };

export default async function AccountPage() {
  const user = await requireUser("/account");

  return (
    <div className="mx-auto flex max-w-sm flex-col gap-8">
      <section className="flex flex-col gap-3">
        <h1 className="text-2xl font-bold">내 계정</h1>
        <p className="text-sm">
          아이디: <span className="font-medium">{user.username}</span>
        </p>
        <form action={logout}>
          <button
            type="submit"
            className="w-full rounded-md border border-black/20 px-4 py-2.5 text-base dark:border-white/25"
          >
            로그아웃
          </button>
        </form>
      </section>

      <section className="flex flex-col gap-3 rounded-md border border-red-500/40 p-4">
        <h2 className="text-lg font-bold text-red-700 dark:text-red-400">계정 삭제</h2>
        <p className="text-sm">계정 삭제는 즉시 처리되며 되돌릴 수 없습니다.</p>
        <ul className="list-disc pl-5 text-sm">
          <AccountDeletionRoomItems />
        </ul>
        <p className="text-sm">계속하려면 비밀번호를 다시 입력해 주세요.</p>
        <DeleteAccountForm />
      </section>
    </div>
  );
}
