import Link from "next/link";

export default function NotFound() {
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center gap-4 py-12 text-center">
      <h1 className="text-2xl font-bold">페이지를 찾을 수 없습니다</h1>
      <p className="text-sm text-black/70 dark:text-white/70">
        주소가 잘못되었거나 삭제된 페이지입니다.
      </p>
      <Link href="/" className="rounded-md bg-foreground px-4 py-2 text-background">
        홈으로
      </Link>
    </div>
  );
}
