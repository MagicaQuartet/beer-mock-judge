import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  deleteRoom,
  disableInvite,
  regenerateInvite,
  removeEntry,
  startRoom,
  terminateRoom,
} from "@/app/actions/rooms";
import { requireUser } from "@/lib/auth/require-user";
import { db } from "@/lib/db";
import { entryPath, roomPath } from "@/lib/rooms/access";
import { formatInviteCode, invitePath } from "@/lib/rooms/invite";
import {
  ENTRY_STATUS,
  ENTRY_STATUS_LABEL,
  isFinalRoomStatus,
  ROOM_STATUS,
  ROOM_STATUS_LABEL,
} from "@/lib/rooms/status";
import { idSchema, MAX_ENTRIES, MAX_PARTICIPANTS } from "@/lib/rooms/validation";
import { defaultRanking } from "@/lib/judging/consensus";
import { inviteOrigin } from "@/lib/request-origin";
import { getRoomView, rankingScore, type EntryView, type RoomView } from "@/lib/rooms/view";
import { BJCP_GUIDELINES_URL } from "@/lib/styles/bjcp2021";
import { listStyles, styleOptionGroups } from "@/lib/styles/db";
import { EntryForm, type StyleOptionGroup } from "@/app/rooms/_components/entry-form";
import { QrCode } from "@/app/_components/qr-code";
import { InviteLink } from "@/app/rooms/_components/invite-link";
import { RoomActionButton } from "@/app/rooms/_components/room-action-button";
import { RoomPoller } from "@/app/rooms/_components/room-poller";
import { RankingForm } from "@/app/rooms/_components/ranking-form";
import { SpreadNotice } from "@/app/rooms/_components/sheet-view";

export const metadata: Metadata = { title: "심사 방" };

const muted = "text-black/60 dark:text-white/60";
const card = "rounded-md border border-black/10 p-4 dark:border-white/15";

export default async function RoomPage({ params }: { params: Promise<{ roomId: string }> }) {
  const { roomId } = await params;
  if (!idSchema.safeParse(roomId).success) notFound();
  const user = await requireUser(roomPath(roomId));
  // Pages authorize through the single loader: null for a non-participant or a
  // missing room, so both are the same 404.
  const room = await getRoomView(db, roomId, user.id);
  if (!room) notFound();

  const editable = room.viewerIsHead && room.status === ROOM_STATUS.LOBBY;
  // Only read when there is an invite to show (the head, in LOBBY).
  const invite = room.inviteCode ? inviteOrigin(await headers(), process.env.BJCP_LAN_ORIGIN) : null;
  const closed = room.status === ROOM_STATUS.CLOSED;
  // A CLOSED room lists the flight in its final order.
  const entries = closed ? [...room.entries].sort((a, b) => (a.place ?? Infinity) - (b.place ?? Infinity)) : room.entries;
  const styleGroups: StyleOptionGroup[] = editable ? styleOptionGroups(await listStyles(db)) : [];

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
      {!isFinalRoomStatus(room.status) && (
        <RoomPoller roomId={room.id} version={room.version} status={room.status} />
      )}

      <header className="flex flex-col gap-1">
        <p className={`text-sm ${muted}`}>
          {ROOM_STATUS_LABEL[room.status] ?? room.status}
          {room.isSolo ? " · 혼자 심사" : ""}
        </p>
        <h1 className="break-words text-2xl font-bold">{room.title}</h1>
        <p className={`text-sm ${muted}`}>방장: {room.headName}</p>
      </header>

      <StatusNotice room={room} />

      {room.inviteCode && (
        <InvitePanel
          roomId={room.id}
          code={room.inviteCode}
          origin={invite?.origin ?? null}
          loopback={invite?.loopback ?? false}
        />
      )}
      {editable && !room.inviteCode && (
        <section className={`${card} flex flex-col gap-2`}>
          <h2 className="font-semibold">초대</h2>
          <p className={`text-sm ${muted}`}>초대가 꺼져 있습니다.</p>
          <RoomActionButton action={regenerateInvite} fields={{ roomId: room.id }} label="초대 코드 만들기" />
        </section>
      )}

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">
          {closed ? "결과" : "출품"} <span className={`text-sm font-normal ${muted}`}>{room.entries.length}개</span>
        </h2>
        {room.entries.length === 0 ? (
          <p className={`text-sm ${muted}`}>아직 출품이 없습니다.</p>
        ) : (
          <ol className="flex flex-col gap-2">
            {entries.map((entry) => (
              <li key={entry.id} className={card}>
                <div className="flex items-baseline justify-between gap-3">
                  <p className="min-w-0 break-words font-medium">
                    {entry.place !== null && <span className="mr-2 text-lg font-bold">{entry.place}위</span>}
                    {entry.position}. {entry.label}
                  </p>
                  {room.status !== ROOM_STATUS.LOBBY && (
                    <span className={`shrink-0 text-xs ${muted}`}>{ENTRY_STATUS_LABEL[entry.status] ?? entry.status}</span>
                  )}
                </div>
                <p className={`text-sm ${muted}`}>
                  {entry.style.id} {entry.style.name}
                </p>
                {entry.notes && <p className="mt-1 whitespace-pre-wrap break-words text-sm">{entry.notes}</p>}
                {room.status !== ROOM_STATUS.LOBBY && <EntrySheets room={room} entry={entry} />}
                {editable && (
                  <div className="mt-3 flex flex-col gap-2">
                    <details>
                      <summary className="cursor-pointer text-sm">수정</summary>
                      <div className="mt-2">
                        <EntryForm
                          mode="edit"
                          styleGroups={styleGroups}
                          entry={{ id: entry.id, label: entry.label, notes: entry.notes, styleId: entry.style.id }}
                        />
                      </div>
                    </details>
                    <RoomActionButton
                      action={removeEntry}
                      fields={{ entryId: entry.id }}
                      label="출품 삭제"
                      confirm="이 출품을 삭제할까요?"
                      variant="danger"
                    />
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}
        {editable && room.entries.length < MAX_ENTRIES && (
          <div className={card}>
            <h3 className="mb-3 font-semibold">출품 추가</h3>
            <EntryForm mode="add" roomId={room.id} styleGroups={styleGroups} />
          </div>
        )}
        {room.entries.length > 0 && (
          <p className={`text-xs ${muted}`}>
            스타일 출처:{" "}
            <a href={BJCP_GUIDELINES_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
              BJCP 2021 Beer Style Guidelines
            </a>
            , Copyright © 2021 Beer Judge Certification Program, Inc.
          </p>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-lg font-semibold">
          참가자{" "}
          <span className={`text-sm font-normal ${muted}`}>
            {room.participants.length}
            {room.status === ROOM_STATUS.LOBBY ? ` / ${MAX_PARTICIPANTS}명` : "명"}
          </span>
        </h2>
        <ul className="flex flex-wrap gap-2">
          {room.participants.map((p) => (
            <li key={p.id} className="rounded-full border border-black/15 px-3 py-1 text-sm dark:border-white/20">
              {p.username}
              {p.isHead ? " (방장)" : ""}
              {p.isViewer ? " · 나" : ""}
            </li>
          ))}
        </ul>
      </section>

      {room.viewerIsHead && <HeadControls room={room} />}
    </div>
  );
}

function StatusNotice({ room }: { room: RoomView }) {
  const text = {
    [ROOM_STATUS.LOBBY]: room.viewerIsHead
      ? "출품을 추가하고 참가자를 초대한 뒤 심사를 시작하세요. 시작하면 출품을 바꾸거나 새로 참가할 수 없습니다."
      : "방장이 심사를 시작하기를 기다리는 중입니다.",
    [ROOM_STATUS.JUDGING]: allFinalized(room)
      ? room.viewerIsHead
        ? "모든 출품이 확정되었습니다. 아래에서 순위를 정하고 심사를 마치세요."
        : "모든 출품이 확정되었습니다. 방장이 순위를 정하면 심사가 끝납니다."
      : "출품마다 채점표를 작성해 제출하세요. 다른 심사위원의 점수는 그 출품을 모든 심사위원이 제출한 뒤에 공개됩니다.",
    [ROOM_STATUS.CLOSED]: "심사가 끝났습니다. 순위와 합의 점수, 심사위원별 점수를 볼 수 있습니다.",
    [ROOM_STATUS.TERMINATED]:
      "방장이 심사를 종료했습니다. 이 방은 읽기 전용이며, 다른 심사위원의 채점표는 볼 수 없습니다.",
  }[room.status];
  if (!text) return null;
  return <p className="rounded-md bg-black/5 px-3 py-2 text-sm dark:bg-white/10">{text}</p>;
}

function allFinalized(room: RoomView): boolean {
  return room.entries.length > 0 && room.entries.every((e) => e.status === ENTRY_STATUS.FINALIZED);
}

/**
 * The viewer's own sheet status and, once visible, the judges' totals and
 * spread; for a finalized entry the consensus and every visible judge's final
 * and blind totals. Everything here comes filtered from getRoomView.
 */
function EntrySheets({ room, entry }: { room: RoomView; entry: EntryView }) {
  const mine = entry.mySheet;
  const canWrite = room.status === ROOM_STATUS.JUDGING && entry.status === ENTRY_STATUS.JUDGING && !mine?.submittedAt;
  const revisable = room.status === ROOM_STATUS.JUDGING && entry.status === ENTRY_STATUS.REVEALED;
  const finalized = room.status !== ROOM_STATUS.TERMINATED && entry.status === ENTRY_STATUS.FINALIZED;
  const myStatus = !mine
    ? "작성 전"
    : mine.submittedAt
      ? `제출함 · ${mine.content.total}점`
      : "임시 저장";
  const others = entry.sheets.filter((s) => !s.isMine && s.submittedAt);
  return (
    <div className="mt-3 flex flex-col gap-2 text-sm">
      {entry.consensus && <ConsensusSummary consensus={entry.consensus} />}
      {finalized ? (
        <JudgeTotals sheets={entry.sheets} />
      ) : (
        <>
          <p>내 채점표: {myStatus}</p>
          {others.length > 0 && (
            <p>
              공개된 점수: {others.map((s) => `${s.author} ${s.content.total}점`).join(" · ")}
            </p>
          )}
        </>
      )}
      <SpreadNotice spread={entry.spread} revisable={revisable} />
      <Link href={entryPath(room.id, entry.id)} className="self-start rounded-md border border-black/20 px-3 py-1.5 font-medium dark:border-white/25">
        {canWrite ? "채점표 작성" : "채점표 보기"}
      </Link>
    </div>
  );
}

function ConsensusSummary({ consensus }: { consensus: NonNullable<EntryView["consensus"]> }) {
  return (
    <div className="rounded-md bg-black/5 px-3 py-2 dark:bg-white/10">
      <p>
        합의 점수 <strong>{consensus.score}점</strong>
      </p>
      {consensus.summary && <p className="mt-1 whitespace-pre-wrap break-words">{consensus.summary}</p>}
    </div>
  );
}

/** Each visible judge's final total and blind (revision 1) total. */
function JudgeTotals({ sheets }: { sheets: EntryView["sheets"] }) {
  const submitted = sheets.filter((s) => s.submittedAt !== null);
  if (submitted.length === 0) return null;
  return (
    <ul className="flex flex-col gap-0.5" aria-label="심사위원별 점수">
      {submitted.map((s) => {
        const blind = s.revisions.find((r) => r.revision === 1)?.content.total;
        return (
          <li key={s.author}>
            {s.isMine ? "나" : s.author}: 최종 {s.content.total}점
            {blind !== undefined && <span className={muted}> · 블라인드 {blind}점</span>}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The head's invite section (getRoomView returns the code only to the head in
 * LOBBY). The QR code holds the full join URL on the origin this request came
 * in on, or on `npm run host`'s LAN origin when the head opened the page on
 * localhost (`inviteOrigin`), so it matches the address participants reach. A
 * loopback page with no LAN origin gets a hint instead; the QR is also left
 * out when the request's host can't be read.
 */
function InvitePanel({
  roomId,
  code,
  origin,
  loopback,
}: {
  roomId: string;
  code: string;
  origin: string | null;
  loopback: boolean;
}) {
  return (
    <section className={`${card} flex flex-col gap-3`}>
      <h2 className="font-semibold">초대</h2>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        {origin && (
          <QrCode
            text={`${origin}${invitePath(code)}`}
            label="초대 링크 QR 코드"
            className="h-44 w-44 shrink-0 self-center rounded"
          />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <p className="text-sm">
            초대 코드: <span className="font-mono text-lg font-bold tracking-wider">{formatInviteCode(code)}</span>
          </p>
          {origin && <p className={`text-xs ${muted}`}>휴대폰 카메라로 QR 코드를 찍으면 바로 참가할 수 있습니다.</p>}
          {!origin && loopback && (
            <p className={`text-xs ${muted}`} data-loopback-hint="">
              QR 코드를 보려면 휴대폰에서 접속할 수 있는 주소(노트북 IP)로 이 페이지를 열어 주세요.
            </p>
          )}
        </div>
      </div>
      {/* Only a loopback page needs the server's (LAN) origin; otherwise the
          link keeps the origin the head is actually using. */}
      <InviteLink path={invitePath(code)} origin={loopback ? origin : null} />
      <p className={`text-xs ${muted}`}>
        링크나 코드를 아는 사람은 누구나 시작 전까지 참가할 수 있습니다. 시작하면 초대가 꺼집니다.
      </p>
      <div className="grid grid-cols-2 gap-2">
        <RoomActionButton action={regenerateInvite} fields={{ roomId }} label="새 코드 만들기" />
        <RoomActionButton action={disableInvite} fields={{ roomId }} label="초대 끄기" />
      </div>
    </section>
  );
}

function HeadControls({ room }: { room: RoomView }) {
  if (isFinalRoomStatus(room.status)) return null;
  return (
    <section className="flex flex-col gap-3 border-t border-black/10 pt-4 dark:border-white/15">
      <h2 className="text-lg font-semibold">방장 메뉴</h2>
      {room.status === ROOM_STATUS.LOBBY && (
        <RoomActionButton
          action={startRoom}
          fields={{ roomId: room.id }}
          label="심사 시작"
          pendingLabel="시작하는 중…"
          variant="primary"
        />
      )}
      <RoomActionButton
        action={terminateRoom}
        fields={{ roomId: room.id }}
        label="심사 종료"
        confirm="심사를 종료하면 모든 참가자에게 방이 끝나며 되돌릴 수 없습니다. 종료 후에는 각자 자신의 채점표만 볼 수 있고, 확정된 출품의 합의 점수와 요약, 참가자들이 남긴 첨삭은 모두 삭제됩니다."
        variant="danger"
      />
      {room.status === ROOM_STATUS.JUDGING && allFinalized(room) && (
        <div className="flex flex-col gap-2">
          <h3 className="font-semibold">순위 정하기</h3>
          <RankingForm
            roomId={room.id}
            solo={room.isSolo}
            items={rankingItems(room)}
          />
        </div>
      )}
      {room.status === ROOM_STATUS.LOBBY && (
        <RoomActionButton
          action={deleteRoom}
          fields={{ roomId: room.id }}
          label="방 삭제"
          confirm="방과 출품 목록이 모두 삭제되며 되돌릴 수 없습니다."
          variant="danger"
        />
      )}
    </section>
  );
}

/** The ranking form's rows, in the default order (highest score first, ties by position). */
function rankingItems(room: RoomView) {
  const byId = new Map(room.entries.map((e) => [e.id, e]));
  const order = defaultRanking(room.entries.map((e) => ({ id: e.id, position: e.position, score: rankingScore(room, e) })));
  return order.map((id) => {
    const entry = byId.get(id)!;
    const score = rankingScore(room, entry);
    return {
      id,
      position: entry.position,
      label: entry.label,
      scoreText: score === null ? "점수 없음" : `${room.isSolo ? "채점 합계" : "합의 점수"} ${score}점`,
    };
  });
}
