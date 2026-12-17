import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth/require-user";
import { db } from "@/lib/db";
import { UNOFFICIAL_SHEET_NOTE } from "@/lib/judging/guide";
import { archivePath, getArchivedSessionView } from "@/lib/rooms/archive";
import { ENTRY_STATUS_LABEL, ROOM_STATUS, ROOM_STATUS_LABEL } from "@/lib/rooms/status";
import { idSchema } from "@/lib/rooms/validation";
import { BJCP_GUIDELINES_URL } from "@/lib/styles/bjcp2021";
import { ARCHIVED_CRITIQUES_EMPTY, CritiqueList } from "@/app/rooms/_components/critique-list";
import { formatTime, SheetCard, SpreadNotice } from "@/app/rooms/_components/sheet-view";
import { ArchiveBadge, critiquesAsOfNote, exportedByLabel } from "@/app/history/archive-ui";

export const metadata: Metadata = { title: "가져온 기록" };

const muted = "text-black/60 dark:text-white/60";
const card = "flex flex-col gap-3 rounded-md border border-black/10 p-4 dark:border-white/15";

// An imported session, read-only (#36). Private to the user who imported it:
// getArchivedSessionView looks it up by id AND the session user, so any other
// id is the same 404. Renders what the loader returns and never filters: a
// sheet's critiques (#47) are there only where the loader attached them.
export default async function ArchivedSessionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!idSchema.safeParse(id).success) notFound();
  const user = await requireUser(archivePath(id));
  const session = await getArchivedSessionView(db, id, user.id);
  if (!session) notFound();

  const closed = session.status === ROOM_STATUS.CLOSED;
  const entries = closed
    ? [...session.entries].sort((a, b) => (a.place ?? Infinity) - (b.place ?? Infinity))
    : session.entries;
  const { exporterUsername, closedAt, critiquesAsOf } = session.archive;

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
      <header className="flex flex-col gap-1">
        <Link href="/history" className={`text-sm underline underline-offset-2 ${muted}`}>
          ← 내 심사 기록
        </Link>
        <p className={`text-sm ${muted}`}>
          <ArchiveBadge />
          {ROOM_STATUS_LABEL[session.status] ?? session.status}
          {session.isSolo ? " · 혼자 심사" : ""}
          {closedAt && ` · ${formatTime(closedAt)}`}
        </p>
        <h1 className="break-words text-2xl font-bold">{session.title}</h1>
        <p className={`text-sm ${muted}`}>방장: {session.headName}</p>
        {exporterUsername !== user.username && <p className={`text-sm ${muted}`}>{exportedByLabel(exporterUsername)}</p>}
      </header>

      <p className="rounded-md bg-black/5 px-3 py-2 text-sm dark:bg-white/10">
        기록 파일에서 가져온 읽기 전용 기록입니다. 내보낸 사람이 그때 볼 수 있었던 채점표와 결과, 첨삭만 들어 있습니다.
        {session.status === ROOM_STATUS.TERMINATED && " 종료된 방이라 내 채점표만 있고 합의 점수와 순위, 첨삭은 없습니다."}
      </p>
      {/* Set only when the file carried this session's critiques (a CLOSED room in a v2 file). */}
      {critiquesAsOf && <p className={`text-sm ${muted}`}>{critiquesAsOfNote(critiquesAsOf)}</p>}

      {entries.length === 0 ? (
        <p className={`text-sm ${muted}`}>출품이 없습니다.</p>
      ) : (
        <ol className="flex flex-col gap-4">
          {entries.map((entry) => (
            <li key={entry.id} id={`entry-${entry.position}`} className={card}>
              <div>
                <p className="break-words font-medium">
                  {entry.place !== null && <span className="mr-2 text-lg font-bold">{entry.place}위</span>}
                  {entry.position}. {entry.label}
                </p>
                <p className={`text-sm ${muted}`}>
                  {entry.style.id} {entry.style.name} · {ENTRY_STATUS_LABEL[entry.status] ?? entry.status}
                </p>
                {entry.notes && <p className="mt-1 whitespace-pre-wrap break-words text-sm">{entry.notes}</p>}
              </div>
              {entry.consensus && (
                <section className="flex flex-col gap-1 rounded-md bg-black/5 px-3 py-2 dark:bg-white/10">
                  <h2 className="font-semibold">합의</h2>
                  <p>
                    합의 점수 <strong>{entry.consensus.score}점</strong>
                  </p>
                  {entry.consensus.summary && (
                    <p className="whitespace-pre-wrap break-words text-sm">{entry.consensus.summary}</p>
                  )}
                </section>
              )}
              <SpreadNotice spread={entry.spread} revisable={false} />
              {entry.sheets.length === 0 ? (
                <p className={`text-sm ${muted}`}>볼 수 있는 채점표가 없습니다.</p>
              ) : (
                entry.sheets.map((sheet) => (
                  <SheetCard key={sheet.author} sheet={sheet}>
                    {sheet.critiques && <CritiqueList items={sheet.critiques.items} emptyText={ARCHIVED_CRITIQUES_EMPTY} />}
                  </SheetCard>
                ))
              )}
            </li>
          ))}
        </ol>
      )}

      {/* Every entry shows its BJCP style, so the source line is unconditional (styles.md). */}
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
