import type { Metadata } from "next";
import { requireUser } from "@/lib/auth/require-user";
import { defaultRoomTitle } from "@/lib/rooms/validation";
import { CreateRoomForm } from "./create-room-form";

export const metadata: Metadata = { title: "새 심사 방" };

export default async function NewRoomPage() {
  await requireUser("/rooms/new");
  return (
    <div className="mx-auto flex w-full max-w-sm flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold">새 심사 방</h1>
        <p className="mt-2 text-sm text-black/70 dark:text-white/70">
          방을 만들면 내가 방장이 됩니다. 출품을 추가하고 초대 링크로 다른 심사위원을 부르거나, 혼자 심사할 수
          있습니다.
        </p>
      </div>
      <CreateRoomForm placeholder={defaultRoomTitle()} />
    </div>
  );
}
