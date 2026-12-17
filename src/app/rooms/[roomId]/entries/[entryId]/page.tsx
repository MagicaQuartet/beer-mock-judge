import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth/require-user";
import { db } from "@/lib/db";
import { BAND_LABEL, parseDescriptors, UNOFFICIAL_SHEET_NOTE } from "@/lib/judging/guide";
import { SCORE_BANDS, SECTIONS } from "@/lib/judging/scoring";
import { judgesRange } from "@/lib/judging/consensus";
import { MAX_REVISIONS } from "@/lib/judging/validation";
import { entryPath, roomPath } from "@/lib/rooms/access";
import { ENTRY_STATUS, ENTRY_STATUS_LABEL, isFinalRoomStatus, ROOM_STATUS } from "@/lib/rooms/status";
import { idSchema } from "@/lib/rooms/validation";
import { getRoomView, type EntryView, type RoomView } from "@/lib/rooms/view";
import { BJCP_GUIDELINES_URL } from "@/lib/styles/bjcp2021";
import { ConsensusForm } from "@/app/rooms/_components/consensus-form";
import { CritiqueBlock, CritiqueIntro } from "@/app/rooms/_components/critique-view";
import { RoomPoller } from "@/app/rooms/_components/room-poller";
import { SheetForm } from "@/app/rooms/_components/sheet-form";
import { SheetCard, SpreadNotice } from "@/app/rooms/_components/sheet-view";

export const metadata: Metadata = { title: "채점표" };

const muted = "text-black/60 dark:text-white/60";

export default async function EntryPage({ params }: { params: Promise<{ roomId: string; entryId: string }> }) {
  const { roomId, entryId } = await params;
  if (!idSchema.safeParse(roomId).success || !idSchema.safeParse(entryId).success) notFound();
  const user = await requireUser(entryPath(roomId, entryId));
  // The one loader: authorization (participants only), sheet visibility and,
  // for this entry only, the critiques (canViewCritiques).
  const room = await getRoomView(db, roomId, user.id, { critiquesFor: entryId });
  if (!room) notFound();
  const entry = room.entries.find((e) => e.id === entryId);
  if (!entry) notFound();

  const mine = entry.mySheet;
  const judging = room.status === ROOM_STATUS.JUDGING;
  const canDraft = judging && entry.status === ENTRY_STATUS.JUDGING && !mine?.submittedAt;
  const revisable = judging && entry.status === ENTRY_STATUS.REVEALED && !!mine?.submittedAt;
  // reviseSheet refuses past the cap; don't offer a form it would refuse.
  const revisionsUsedUp = revisable && mine.revisions.length >= MAX_REVISIONS;
  const canRevise = revisable && !revisionsUsedUp;
  const others = entry.sheets.filter((s) => !s.isMine);
  // finalizeEntry re-checks all of this (head, not solo, REVEALED, own sheet submitted).
  const canFinalize =
    judging && room.viewerIsHead && !room.isSolo && entry.status === ENTRY_STATUS.REVEALED && !!mine?.submittedAt;
  // Derived only from the sheets getRoomView let through (the head sees them all once revealed).
  const range = judgesRange(entry.sheets.filter((s) => s.submittedAt !== null).map((s) => s.content.total));
  // getRoomView attached critiques only if every participant may see them (#43).
  const critiquing = entry.sheets.some((s) => s.critiques);

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
      {!isFinalRoomStatus(room.status) && <RoomPoller roomId={room.id} version={room.version} status={room.status} />}

      <header className="flex flex-col gap-1">
        <Link href={roomPath(room.id)} className={`text-sm underline underline-offset-2 ${muted}`}>
          ← {room.title}
        </Link>
        <h1 className="break-words text-2xl font-bold">
          {entry.position}. {entry.label}
        </h1>
        <p className={`text-sm ${muted}`}>
          {entry.style.id} {entry.style.name} · {ENTRY_STATUS_LABEL[entry.status] ?? entry.status}
        </p>
        {entry.notes && <p className="whitespace-pre-wrap break-words text-sm">{entry.notes}</p>}
      </header>

      <EntryNotice room={room} entry={entry} />

      {(canDraft || canRevise) && (
        <section className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold">{canRevise ? "내 채점표 수정" : "내 채점표"}</h2>
          <SheetForm
            entryId={entry.id}
            mode={canRevise ? "revise" : "draft"}
            version={mine ? `${mine.updatedAt.getTime()}:${mine.revisions.length}` : "new"}
            initial={{
              scores: mine ? Object.fromEntries(SECTIONS.map((s) => [s, mine.content[`${s}Score`]])) : {},
              comments: mine ? Object.fromEntries(SECTIONS.map((s) => [s, mine.content[`${s}Comment`]])) : {},
              descriptors: mine ? parseDescriptors(mine.content.descriptors) : [],
            }}
          />
          <BandGuide />
        </section>
      )}

      {revisionsUsedUp && (
        <p className={`text-sm ${muted}`}>수정 횟수(블라인드 제출 포함 최대 {MAX_REVISIONS}번)를 모두 사용했습니다.</p>
      )}

      <SpreadNotice spread={entry.spread} revisable={judging && entry.status === ENTRY_STATUS.REVEALED} />

      {(entry.consensus || entry.place !== null) && (
        <section className="flex flex-col gap-1 rounded-md bg-black/5 px-3 py-2 dark:bg-white/10">
          <h2 className="font-semibold">{entry.consensus ? "합의" : "결과"}</h2>
          {/* A solo room has a place but no consensus (D3). */}
          {entry.place !== null && <p>순위 {entry.place}위</p>}
          {entry.consensus && (
            <p>
              합의 점수 <strong>{entry.consensus.score}점</strong>
            </p>
          )}
          {entry.consensus?.summary && (
            <p className="whitespace-pre-wrap break-words text-sm">{entry.consensus.summary}</p>
          )}
        </section>
      )}

      {canFinalize && (
        <section className="flex flex-col gap-3 rounded-md border border-black/10 p-4 dark:border-white/15">
          <h2 className="text-lg font-semibold">합의 점수 확정 (방장)</h2>
          {range && (
            <p className={`text-sm ${muted}`}>
              심사위원 점수 범위: {range.min}~{range.max}점
            </p>
          )}
          <ConsensusForm entryId={entry.id} />
        </section>
      )}

      {critiquing && <CritiqueIntro style={entry.style} />}

      {mine && (canRevise || !canDraft) && (
        <SheetCard sheet={mine}>{mine.critiques && <CritiqueBlock critiques={mine.critiques} />}</SheetCard>
      )}
      {!mine && !canDraft && <p className={`text-sm ${muted}`}>작성한 채점표가 없습니다.</p>}

      {others.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold">다른 심사위원의 채점표</h2>
          {others.map((sheet) => (
            <SheetCard key={sheet.author} sheet={sheet}>
              {sheet.critiques && <CritiqueBlock critiques={sheet.critiques} />}
            </SheetCard>
          ))}
        </section>
      )}

      {/* The header shows the entry's BJCP style at every status, so the source line is unconditional (styles.md). */}
      <p className={`text-xs ${muted}`}>
        출처:{" "}
        <a href={BJCP_GUIDELINES_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
          BJCP 2021 Beer Style Guidelines
        </a>
        , Copyright © 2021 Beer Judge Certification Program, Inc.
      </p>
      <p className={`text-xs ${muted}`}>{UNOFFICIAL_SHEET_NOTE}</p>
    </div>
  );
}

function EntryNotice({ room, entry }: { room: RoomView; entry: EntryView }) {
  const submitted = !!entry.mySheet?.submittedAt;
  let text: string | null = null;
  if (room.status === ROOM_STATUS.TERMINATED) {
    text = "방장이 심사를 종료한 방입니다. 읽기 전용이며, 내 채점표만 볼 수 있습니다.";
  } else if (room.status === ROOM_STATUS.CLOSED) {
    text = "심사가 끝난 방입니다. 채점표는 읽기 전용입니다.";
  } else if (room.status === ROOM_STATUS.JUDGING) {
    if (entry.status === ENTRY_STATUS.JUDGING) {
      text = submitted
        ? "제출했습니다. 모든 심사위원이 제출하면 채점표가 공개됩니다."
        : "다른 심사위원의 점수는 모든 심사위원이 제출한 뒤에 공개됩니다. 그 전까지는 내 채점표만 보입니다.";
    } else if (entry.status === ENTRY_STATUS.REVEALED) {
      text = room.viewerIsHead
        ? "모든 심사위원이 제출해 채점표가 공개되었습니다. 이 출품이 확정되기 전까지 내 채점표를 수정할 수 있고, 수정할 때마다 이력이 남습니다. 의견을 모은 뒤 아래에서 합의 점수를 확정하세요."
        : "모든 심사위원이 제출해 채점표가 공개되었습니다. 이 출품이 확정되기 전까지 내 채점표를 수정할 수 있고, 수정할 때마다 이력이 남습니다.";
    } else if (entry.status === ENTRY_STATUS.FINALIZED) {
      text = room.isSolo
        ? "혼자 심사하는 방에서는 제출과 함께 출품이 확정됩니다. 채점표는 읽기 전용입니다."
        : "방장이 합의 점수를 확정한 출품입니다. 채점표는 읽기 전용입니다.";
    }
  }
  if (!text) return null;
  return <p className="rounded-md bg-black/5 px-3 py-2 text-sm dark:bg-white/10">{text}</p>;
}

/** The numeric bands with our own labels (guide.ts). */
function BandGuide() {
  return (
    <details className="rounded-md border border-black/10 p-3 text-sm dark:border-white/15">
      <summary className="cursor-pointer font-medium">점수대 안내</summary>
      <ul className="mt-2 flex flex-col gap-1">
        {SCORE_BANDS.map((band) => (
          <li key={band.key}>
            <span className="inline-block w-16 tabular-nums">
              {band.min}–{band.max}
            </span>
            {BAND_LABEL[band.key]}
          </li>
        ))}
      </ul>
    </details>
  );
}
