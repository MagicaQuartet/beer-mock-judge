"use client";

import { useEffect, useState } from "react";

/**
 * The invite link with a copy button. `origin` is the server's choice (the
 * LAN origin when the head is on the hosting laptop's localhost, #40); without
 * one, the origin the head is using. The shown and the copied URL are the same
 * value, so the page tests that pin the shown link pin the copy too.
 */
export function InviteLink({ path, origin: serverOrigin = null }: { path: string; origin?: string | null }) {
  const [copied, setCopied] = useState(false);
  // Set after mount so the server render and hydration agree.
  const [browserOrigin, setBrowserOrigin] = useState("");
  useEffect(() => setBrowserOrigin(window.location.origin), []);
  const url = `${serverOrigin ?? browserOrigin}${path}`;

  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <code className="min-w-0 flex-1 break-all rounded bg-black/5 px-2 py-1 text-xs dark:bg-white/10">{url}</code>
      <button
        type="button"
        className="rounded-md border border-black/20 px-3 py-1.5 text-sm dark:border-white/25"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(url);
            setCopied(true);
          } catch {
            setCopied(false);
          }
        }}
      >
        {copied ? "복사됨" : "링크 복사"}
      </button>
    </div>
  );
}
