import Link from "next/link";
import { getCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { roomPath } from "@/lib/rooms/access";
import { ROOM_STATUS_LABEL } from "@/lib/rooms/status";
import { listMyRooms } from "@/lib/rooms/view";

const primary = "rounded-md bg-foreground px-4 py-2 text-center font-medium text-background";
const secondary = "rounded-md border border-black/20 px-4 py-2 text-center font-medium dark:border-white/25";
const muted = "text-black/60 dark:text-white/60";

export default async function HomePage() {
  const user = await getCurrentUser();
  // Only the unfinished (LOBBY or JUDGING) rooms; finished ones are in /history.
  const rooms = user ? await listMyRooms(db, user.id) : [];

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
      <section>
        <h1 className="text-2xl font-bold">맥주 심사 연습</h1>
        <p className="mt-2 text-black/70 dark:text-white/70">
          BJCP 스타일 양식의 채점표로 맥주 심사를 연습하는 곳입니다. 혼자 심사하거나, 방을 만들어 다른
          심사위원과 각자 블라인드로 채점한 뒤 점수를 비교하고 방장과 합의 점수를 정할 수 있습니다.
        </p>
      </section>

      <div className="flex flex-col gap-3 sm:flex-row">
        {user ? (
          <>
            <Link href="/rooms/new" className={primary}>
              새 방 만들기
            </Link>
            <Link href="/join" className={secondary}>
              초대 코드로 참가
            </Link>
            <Link href="/history" className={secondary}>
              내 심사 기록
            </Link>
          </>
        ) : (
          <>
            <Link href="/signup" className={primary}>
              회원가입
            </Link>
            <Link href="/login" className={secondary}>
              로그인
            </Link>
          </>
        )}
        <Link href="/styles" className={secondary}>
          BJCP 2021 스타일 목록
        </Link>
      </div>

      {user && (
        <section className="flex flex-col gap-2">
          <h2 className="text-lg font-semibold">내 방</h2>
          <p className={`text-sm ${muted}`}>대기 중이거나 심사 중인 방입니다. 끝난 방의 채점표는 내 심사 기록에 있습니다.</p>
          {rooms.length === 0 ? (
            <p className={`text-sm ${muted}`}>진행 중인 방이 없습니다.</p>
          ) : (
            <ul className="divide-y divide-black/10 dark:divide-white/15">
              {rooms.map((room) => (
                <li key={room.id}>
                  <Link href={roomPath(room.id)} className="flex items-baseline justify-between gap-3 py-2">
                    <span className="min-w-0 break-words font-medium">{room.title}</span>
                    <span className={`shrink-0 text-xs ${muted}`}>
                      {ROOM_STATUS_LABEL[room.status] ?? room.status} · {room.headName}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
