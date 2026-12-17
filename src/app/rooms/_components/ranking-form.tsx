"use client";

import { useActionState, useState } from "react";
import { closeRoom } from "@/app/actions/rooms";
import type { RoomActionState } from "@/lib/rooms/validation";
import { FormError } from "@/app/_components/form-ui";

export type RankingItem = { id: string; position: number; label: string; scoreText: string };

const smallButton = "rounded-md border border-black/20 px-2 py-1 text-sm disabled:opacity-40 dark:border-white/25";

/**
 * The head's flight ranking. Starts from the default order (computed on the
 * server), lets the head move entries up and down, and posts the order as
 * `order` (entry ids, place 1 first) to closeRoom, which checks it is a
 * permutation of the room's entries. Without JavaScript the default order
 * posts as is.
 */
export function RankingForm({ roomId, items, solo }: { roomId: string; items: RankingItem[]; solo: boolean }) {
  const [state, action, pending] = useActionState<RoomActionState, FormData>(closeRoom, {});
  return <RankingFormView roomId={roomId} items={items} solo={solo} state={state} action={action} pending={pending} />;
}

export function RankingFormView({
  roomId,
  items,
  solo,
  state,
  action,
  pending,
}: {
  roomId: string;
  items: RankingItem[];
  solo: boolean;
  state: RoomActionState;
  action: (formData: FormData) => void;
  pending: boolean;
}) {
  const [order, setOrder] = useState(items);
  function move(from: number, to: number) {
    setOrder((current) => {
      const next = [...current];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      return next;
    });
  }
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="roomId" value={roomId} />
      <FormError message={state.error} />
      <ol className="flex flex-col gap-2" aria-label="순위">
        {order.map((item, i) => (
          <li
            key={item.id}
            className="flex items-center gap-3 rounded-md border border-black/10 p-3 dark:border-white/15"
          >
            <input type="hidden" name="order" value={item.id} />
            <span className="w-10 shrink-0 text-lg font-bold tabular-nums">{i + 1}위</span>
            <span className="min-w-0 flex-1 break-words">
              {item.position}. {item.label}
              <span className="block text-sm text-black/60 dark:text-white/60">{item.scoreText}</span>
            </span>
            <span className="flex shrink-0 gap-1">
              <button
                type="button"
                className={smallButton}
                disabled={i === 0}
                onClick={() => move(i, i - 1)}
                aria-label={`${item.label} 한 칸 위로`}
              >
                ↑
              </button>
              <button
                type="button"
                className={smallButton}
                disabled={i === order.length - 1}
                onClick={() => move(i, i + 1)}
                aria-label={`${item.label} 한 칸 아래로`}
              >
                ↓
              </button>
            </span>
          </li>
        ))}
      </ol>
      <p className="text-xs text-black/60 dark:text-white/60">
        기본 순서는 {solo ? "채점 합계" : "합의 점수"}가 높은 순(같으면 출품 번호 순)입니다. 순위를 확정하면 심사가 끝나며 되돌릴 수
        없습니다.
      </p>
      <button
        type="submit"
        disabled={pending}
        className="w-full rounded-md bg-foreground px-4 py-2.5 text-base font-medium text-background disabled:opacity-60"
      >
        {pending ? "확정하는 중…" : "순위 확정하고 심사 마치기"}
      </button>
    </form>
  );
}
