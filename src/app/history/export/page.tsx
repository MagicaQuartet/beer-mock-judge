import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth/require-user";
import { db } from "@/lib/db";
import { buildHistoryExport, exportQuery, parseExportAsOf, parseExportCursor } from "@/lib/rooms/export";
import { EXPORT_HINT } from "@/app/history/archive-ui";

export const metadata: Metadata = { title: "기록 내보내기" };

const muted = "text-black/60 dark:text-white/60";
const button = "rounded-md border border-black/20 px-3 py-1.5 text-sm font-medium dark:border-white/25";

// One export page (#36, paged in PR #37): what the download at the same
// `before` holds, and where the next page starts. The download routes build
// the same page again, on the same `asOf` snapshot (set here on the first
// page and carried in every link), so a room that finishes in between can't
// shift a session out of both pages; and through `until`, this page's last
// session (#47), so a CLOSED room whose critiques grew in between can't push
// a session out of both files (the download answers 409 instead). Nothing
// here is cached or stored.
export default async function HistoryExportPage({
  searchParams,
}: {
  searchParams: Promise<{ before?: string | string[]; asOf?: string | string[] }>;
}) {
  const params = await searchParams;
  const rawBefore = typeof params.before === "string" ? params.before : null;
  const rawAsOf = typeof params.asOf === "string" ? params.asOf : null;
  const parsedBefore = parseExportCursor(rawBefore);
  const parsedAsOf = parseExportAsOf(rawAsOf);
  const user = await requireUser(
    `/history/export${exportQuery(parsedBefore === "invalid" ? null : rawBefore, parsedAsOf === "invalid" ? null : parsedAsOf)}`,
  );
  if (parsedBefore === "invalid" || parsedAsOf === "invalid") notFound();
  const before = parsedBefore;
  const asOf = parsedAsOf ?? new Date();
  const result = await buildHistoryExport(db, user.id, { before, asOf });
  // The download links pin this page: from `before` through its last session.
  const query = exportQuery(rawBefore, asOf, result.ok ? result.last : null);

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-4">
      <div>
        <Link href="/history" className={`text-sm underline underline-offset-2 ${muted}`}>
          ← 내 심사 기록
        </Link>
        <h1 className="mt-1 text-2xl font-bold">기록 내보내기</h1>
        <p className={`mt-2 text-sm ${muted}`}>
          완료되거나 종료된 방 중 내 채점표가 있는 방과, 가져온 기록을 파일로 내려받습니다. JSON 파일은 다른 서버에서 다시
          가져올 수 있고, CSV 파일은 표 계산 프로그램에서 열 수 있습니다(수정 이력과 첨삭 제외). 파일 하나에 다 담기지 않으면 최근
          기록부터 나눠 받습니다.
        </p>
      </div>

      {result.ok ? (
        result.data.sessions.length === 0 ? (
          <p className="text-sm">{before ? "더 내보낼 이전 기록이 없습니다." : "아직 내보낼 기록이 없습니다."}</p>
        ) : (
          <section className="flex flex-col gap-3" aria-label="이번 파일">
            <p className="text-sm">
              {before ? "이전 기록부터" : "최근 기록부터"} {result.data.sessions.length}개 세션을 담았습니다.
            </p>
            <div className="flex flex-wrap gap-2">
              <a href={`/api/history/export.json${query}`} className={button}>
                JSON으로 내려받기
              </a>
              <a href={`/api/history/export.csv${query}`} className={button}>
                CSV로 내려받기
              </a>
            </div>
            {result.next && (
              <Link href={`/history/export${exportQuery(result.next, asOf)}`} className="self-start text-sm underline underline-offset-2">
                이전 기록 이어서 받기
              </Link>
            )}
          </section>
        )
      ) : (
        <section className="flex flex-col gap-2">
          <p role="alert" className="rounded-md bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-400">
            {result.error}
          </p>
          {(result.kind === "too-large" || result.kind === "unexportable") && (
            <Link href={`/history/export${exportQuery(result.skip, asOf)}`} className="self-start text-sm underline underline-offset-2">
              이 세션을 건너뛰고 이어서 받기
            </Link>
          )}
        </section>
      )}

      <p className={`text-xs ${muted}`}>{EXPORT_HINT}</p>
    </div>
  );
}
