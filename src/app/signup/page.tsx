import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { loginUrl } from "@/lib/auth/require-user";
import { returnToParam } from "@/lib/auth/return-to";
import { getCurrentUser } from "@/lib/auth/session";
import { SignupForm } from "./signup-form";

export const metadata: Metadata = { title: "회원가입" };

export default async function SignupPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const next = returnToParam(await searchParams);
  if (await getCurrentUser()) redirect(next);

  return (
    <div className="mx-auto flex max-w-sm flex-col gap-6">
      <h1 className="text-2xl font-bold">회원가입</h1>
      <SignupForm next={next} />
      <p className="text-center text-sm">
        이미 계정이 있나요?{" "}
        <Link href={loginUrl(next)} className="underline underline-offset-4">
          로그인
        </Link>
      </p>
    </div>
  );
}
