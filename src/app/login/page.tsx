import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { returnToParam, withReturnTo } from "@/lib/auth/return-to";
import { getCurrentUser } from "@/lib/auth/session";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "로그인" };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const next = returnToParam(await searchParams);
  if (await getCurrentUser()) redirect(next);

  return (
    <div className="mx-auto flex max-w-sm flex-col gap-6">
      <h1 className="text-2xl font-bold">로그인</h1>
      <LoginForm next={next} />
      <p className="text-center text-sm">
        계정이 없나요?{" "}
        <Link href={withReturnTo("/signup", next)} className="underline underline-offset-4">
          회원가입
        </Link>
      </p>
    </div>
  );
}
