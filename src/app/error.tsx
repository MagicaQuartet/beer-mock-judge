"use client";

import { useRouter } from "next/navigation";
import { startTransition, useEffect } from "react";

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const router = useRouter();

  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="mx-auto flex max-w-sm flex-col items-center gap-4 py-12 text-center">
      <h1 className="text-2xl font-bold">문제가 발생했습니다</h1>
      <p className="text-sm text-black/70 dark:text-white/70">
        잠시 후 다시 시도해 주세요.
      </p>
      <button
        type="button"
        onClick={() =>
          // reset() alone re-renders with the cached RSC payload; refresh refetches it.
          startTransition(() => {
            router.refresh();
            reset();
          })
        }
        className="rounded-md bg-foreground px-4 py-2 text-background"
      >
        다시 시도
      </button>
    </div>
  );
}
