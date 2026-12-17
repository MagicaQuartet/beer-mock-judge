import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/require-user";
import { db } from "@/lib/db";
import { roomPath } from "@/lib/rooms/access";
import { invitePath, normalizeInviteCode } from "@/lib/rooms/invite";
import { getInvitePreview } from "@/lib/rooms/view";
import { JoinForm } from "./join-form";

export const metadata: Metadata = { title: "심사 방 참가" };

/** The `[code]` param can arrive still percent-encoded (e.g. "%20"); decode it like `?code=`. */
function decodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

// GET only shows a preview; joining is the POST action (rooms.md "Invite join").
// The code is a bearer secret: Referrer-Policy is set in next.config.ts, and
// app code never logs it.
export default async function JoinPage({ params }: { params: Promise<{ code: string }> }) {
  const { code: raw } = await params;
  const decoded = decodeParam(raw);
  const code = decoded === null ? null : normalizeInviteCode(decoded);
  if (!code) notFound();
  const user = await requireUser(invitePath(code));
  // Canonical URL (e.g. "abcde-12345" → "/join/ABCDE12345").
  if (raw !== code) redirect(invitePath(code));

  const preview = await getInvitePreview(db, code, user.id);
  if (!preview) notFound();
  if (preview.kind === "participant") redirect(roomPath(preview.roomId));

  // Title, head name and a full/not-full state only (decisions.md "/join preview").
  return (
    <div className="mx-auto flex w-full max-w-sm flex-col gap-6">
      <div className="flex flex-col gap-1">
        <p className="text-sm text-black/60 dark:text-white/60">심사 방 초대</p>
        <h1 className="break-words text-2xl font-bold">{preview.title}</h1>
        <p className="text-sm">방장: {preview.headName}</p>
      </div>
      {preview.full ? (
        <p role="alert" className="rounded-md bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-400">
          방이 가득 찼습니다.
        </p>
      ) : (
        <JoinForm code={code} />
      )}
    </div>
  );
}
