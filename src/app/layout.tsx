import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { logout } from "@/app/actions/auth";
import { getCurrentUser } from "@/lib/auth/session";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "맥주 모의 심사",
    template: "%s | 맥주 모의 심사",
  },
  description: "BJCP 스타일 양식을 참고해 혼자 또는 여럿이 블라인드로 맥주 심사를 연습하는 서비스",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const user = await getCurrentUser();

  return (
    <html lang="ko">
      <body className="flex min-h-dvh flex-col antialiased">
        <header className="border-b border-black/10 dark:border-white/15">
          <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-4 py-3">
            <Link href="/" className="text-lg font-bold">
              맥주 모의 심사
            </Link>
            <nav className="flex items-center gap-3 text-sm">
              {user ? (
                <>
                  <Link href="/history" className="rounded px-2 py-1 hover:bg-black/5 dark:hover:bg-white/10">
                    내 기록
                  </Link>
                  <Link href="/account" className="max-w-[10rem] truncate underline-offset-4 hover:underline">
                    {user.username}
                  </Link>
                  <form action={logout}>
                    <button type="submit" className="rounded px-2 py-1 hover:bg-black/5 dark:hover:bg-white/10">
                      로그아웃
                    </button>
                  </form>
                </>
              ) : (
                <>
                  <Link href="/login" className="rounded px-2 py-1 hover:bg-black/5 dark:hover:bg-white/10">
                    로그인
                  </Link>
                  <Link
                    href="/signup"
                    className="rounded bg-foreground px-3 py-1 text-background hover:opacity-90"
                  >
                    회원가입
                  </Link>
                </>
              )}
            </nav>
          </div>
        </header>

        <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-6">{children}</main>

        <footer className="border-t border-black/10 text-xs text-black/60 dark:border-white/15 dark:text-white/60">
          <div className="mx-auto max-w-3xl px-4 py-4">
            <p>
              BJCP 스타일 양식을 참고한 비공식 서비스이며 BJCP와 무관합니다.{" "}
              <a
                href="https://www.bjcp.org"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-2"
              >
                www.bjcp.org
              </a>
            </p>
            <p className="mt-2">
              <Link href="/privacy" className="underline underline-offset-2">
                개인정보 처리방침
              </Link>
            </p>
          </div>
        </footer>
      </body>
    </html>
  );
}
