import type { Metadata } from "next";
import Link from "next/link";
import { requireUser } from "@/lib/auth/require-user";
import { db } from "@/lib/db";
import { entryPath, roomPath } from "@/lib/rooms/access";
import { archivePath } from "@/lib/rooms/archive";
import { getMyHistory, HISTORY_LIMIT, type HistoryRow } from "@/lib/rooms/history";
import { ROOM_STATUS, ROOM_STATUS_LABEL } from "@/lib/rooms/status";
import { ArchiveBadge, critiqueCountLabel, EXPORT_HINT, exportedByLabel } from "./archive-ui";
import { ImportHistoryForm } from "./import-form";

export const metadata: Metadata = { title: "내 심사 기록" };

const muted = "text-black/60 dark:text-white/60";
const button = "self-start rounded-md border border-black/20 px-3 py-1.5 text-sm font-medium dark:border-white/25";

// Renders what getMyHistory returns and never filters: the loader keeps only
// the viewer's own sheets (live and imported) and gates the consensus and place.
export default async function HistoryPage() {
  const user = await requireUser("/history");
  const { rows, truncated } = await getMyHistory(db, user.id);

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-bold">내 심사 기록</h1>
        <p className={`mt-2 text-sm ${muted}`}>
          내가 작성한 채점표만 최근 것부터 보여 줍니다. 종료된 방에서는 내 채점표만 보이고 합의 점수와 순위는
          보이지 않습니다.
        </p>
      </div>
      {rows.length === 0 ? (
        <p className={`text-sm ${muted}`}>아직 작성한 채점표가 없습니다.</p>
      ) : (
        <ul className="flex flex-col gap-3" aria-label="내 채점표">
          {rows.map((row) => (
            <HistoryItem key={`${row.source}:${row.entryId}`} row={row} viewer={user.username} />
          ))}
        </ul>
      )}
      {truncated && <p className={`text-sm ${muted}`}>최근 {HISTORY_LIMIT}개까지만 보여 줍니다.</p>}

      <section className="flex flex-col gap-3 border-t border-black/10 pt-4 dark:border-white/15">
        <h2 className="text-lg font-semibold">기록 내보내기</h2>
        <p className={`text-sm ${muted}`}>
          완료되거나 종료된 방 중 내 채점표가 있는 방과 가져온 기록을 JSON(다른 서버에서 다시 가져오기용) 또는 CSV(표 계산
          프로그램용) 파일로 내려받습니다.
        </p>
        <Link href="/history/export" className={button}>
          내보낼 파일 보기
        </Link>
        <p className={`text-xs ${muted}`}>{EXPORT_HINT}</p>
      </section>

      <section className="flex flex-col gap-3 border-t border-black/10 pt-4 dark:border-white/15">
        <h2 className="text-lg font-semibold">기록 가져오기</h2>
        <ImportHistoryForm />
      </section>
    </div>
  );
}

function HistoryItem({ row, viewer }: { row: HistoryRow; viewer: string }) {
  const terminated = row.roomStatus === ROOM_STATUS.TERMINATED;
  const archived = row.source === "archive";
  const roomHref = row.source === "archive" ? archivePath(row.archiveId) : roomPath(row.roomId);
  const entryHref =
    row.source === "archive" ? `${archivePath(row.archiveId)}#entry-${row.entryPosition}` : entryPath(row.roomId, row.entryId);
  return (
    <li className="rounded-md border border-black/10 p-4 dark:border-white/15">
      <div className={`flex flex-wrap items-baseline justify-between gap-x-3 text-xs ${muted}`}>
        <Link href={roomHref} className="min-w-0 break-words underline-offset-2 hover:underline">
          {row.roomTitle}
        </Link>
        <span className="shrink-0">
          {archived && <ArchiveBadge />}
          {ROOM_STATUS_LABEL[row.roomStatus] ?? row.roomStatus}
          {row.isSolo && " · 혼자 심사"}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-2">
        <Link href={entryHref} className="min-w-0 break-words font-medium underline-offset-2 hover:underline">
          {row.entryLabel}
        </Link>
        {/* A count only (#47); the critiques themselves are on the entry or archive page. */}
        {row.critiqueCount > 0 && <span className={`shrink-0 text-xs ${muted}`}>{critiqueCountLabel(row.critiqueCount)}</span>}
      </div>
      <p className={`text-sm ${muted}`}>
        {row.style.id} {row.style.name}
      </p>
      {row.source === "archive" && row.exporterUsername !== viewer && (
        <p className={`text-xs ${muted}`}>{exportedByLabel(row.exporterUsername)}</p>
      )}
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className={muted}>내 점수</dt>
        <dd>{myScore(row)}</dd>
        {row.consensus && (
          <>
            <dt className={muted}>합의 점수</dt>
            <dd>{row.consensus.score}점</dd>
          </>
        )}
        {row.place !== null && (
          <>
            <dt className={muted}>순위</dt>
            <dd>{row.place}위</dd>
          </>
        )}
      </dl>
      {terminated && <p className={`mt-2 text-xs ${muted}`}>종료된 방이라 합의 점수와 순위는 없습니다.</p>}
    </li>
  );
}

/** "34점", "블라인드 30점 → 최종 34점" once revised, or a draft's running total ("미제출" once the room is TERMINATED). */
function myScore(row: HistoryRow): string {
  if (row.submittedAt === null) {
    // A TERMINATED room's draft can never be submitted now (imported sessions are always finished).
    return row.roomStatus === ROOM_STATUS.TERMINATED ? `미제출 (${row.total}점)` : `작성 중 (${row.total}점)`;
  }
  if (row.blindTotal !== null && row.blindTotal !== row.total) {
    return `블라인드 ${row.blindTotal}점 → 최종 ${row.total}점`;
  }
  return `${row.total}점`;
}
