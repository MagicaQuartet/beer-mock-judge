import type { ReactNode } from "react";
import { BAND_LABEL, descriptorLabel, parseDescriptors, SECTION_GUIDE } from "@/lib/judging/guide";
import { bandFor, isWideSpread, SECTION_MAX, SECTIONS, SPREAD_WARNING_THRESHOLD, TOTAL_MAX } from "@/lib/judging/scoring";
import type { SheetContent } from "@/lib/judging/sheet";
import type { EntryView, SheetView } from "@/lib/rooms/view";

// Read-only rendering of what getRoomView returned. These components never
// decide visibility: they show exactly the sheets and spread they are given.

const muted = "text-black/60 dark:text-white/60";

const timeFormat = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function formatTime(date: Date): string {
  return timeFormat.format(date);
}

/** "37점 · <our band label>" */
export function TotalWithBand({ total }: { total: number }) {
  return (
    <>
      <strong>
        {total} / {TOTAL_MAX}점
      </strong>{" "}
      <span className={`text-sm ${muted}`}>· {BAND_LABEL[bandFor(total).key]}</span>
    </>
  );
}

function SheetContentView({ content }: { content: SheetContent }) {
  const descriptors = parseDescriptors(content.descriptors);
  return (
    <div className="flex flex-col gap-2">
      <dl className="flex flex-col gap-2">
        {SECTIONS.map((section) => (
          <div key={section}>
            <dt className="text-sm font-medium">
              {SECTION_GUIDE[section].label}{" "}
              <span className="font-normal">
                {content[`${section}Score`] ?? "-"} / {SECTION_MAX[section]}
              </span>
            </dt>
            {content[`${section}Comment`] && (
              <dd className="whitespace-pre-wrap break-words text-sm">{content[`${section}Comment`]}</dd>
            )}
          </div>
        ))}
      </dl>
      {descriptors.length > 0 && (
        <ul className="flex flex-wrap gap-1" aria-label="특징 표시">
          {descriptors.map((key) => (
            <li key={key} className="rounded-full bg-black/5 px-2 py-0.5 text-xs dark:bg-white/10">
              {descriptorLabel(key)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** One visible sheet with its total, sections and revision timeline; `children` go last (the critique block). */
export function SheetCard({ sheet, children }: { sheet: SheetView; children?: ReactNode }) {
  return (
    <article className="flex flex-col gap-3 rounded-md border border-black/10 p-4 dark:border-white/15">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-semibold">{sheet.isMine ? "내 채점표" : `${sheet.author}의 채점표`}</h3>
        <p>
          {sheet.submittedAt === null ? (
            <span className={`text-sm ${muted}`}>입력한 점수 합계 {sheet.content.total}점</span>
          ) : (
            <TotalWithBand total={sheet.content.total} />
          )}
        </p>
      </header>
      {sheet.submittedAt === null && <p className={`text-sm ${muted}`}>임시 저장됨 (아직 제출하지 않음)</p>}
      <SheetContentView content={sheet.content} />
      {sheet.revisions.length > 0 && <RevisionTimeline revisions={sheet.revisions} />}
      {children}
    </article>
  );
}

/** Revision history, oldest first: revision 1 is the blind submission. */
export function RevisionTimeline({ revisions }: { revisions: SheetView["revisions"] }) {
  return (
    <section className="flex flex-col gap-1 border-t border-black/10 pt-3 dark:border-white/15">
      <h4 className="text-sm font-semibold">수정 이력</h4>
      <ol className="flex flex-col gap-1">
        {revisions.map((r, i) => {
          const prev = revisions[i - 1];
          const delta = prev ? r.content.total - prev.content.total : 0;
          return (
            <li key={r.revision}>
              <details>
                <summary className="cursor-pointer text-sm">
                  {r.revision === 1 ? "1차 · 블라인드 제출" : `${r.revision}차 · 공개 후 수정`} · {r.content.total}점
                  {prev && delta !== 0 && ` (${delta > 0 ? "+" : ""}${delta})`}
                  <span className={muted}> · {formatTime(r.createdAt)}</span>
                </summary>
                <div className="mt-2 pl-3">
                  <SheetContentView content={r.content} />
                </div>
              </details>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/**
 * The spread between the visible submitted totals, now and at the blind
 * submission. `revisable`: sheets can still be revised (room JUDGING, entry
 * REVEALED); only then does the warning suggest revising.
 */
export function SpreadNotice({ spread, revisable }: { spread: EntryView["spread"]; revisable: boolean }) {
  if (!spread) return null;
  const wideNow = isWideSpread(spread.current);
  const wideBlind = isWideSpread(spread.blind);
  return (
    <div
      role={wideNow ? "alert" : undefined}
      className={
        wideNow
          ? "rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200"
          : "rounded-md bg-black/5 px-3 py-2 text-sm dark:bg-white/10"
      }
    >
      <p>
        점수 차: 지금 <strong>{spread.current}점</strong> · 블라인드 제출 때 {spread.blind}점
      </p>
      {wideNow && revisable && (
        <p className="mt-1">
          점수 차가 {SPREAD_WARNING_THRESHOLD}점을 넘습니다. 서로의 채점표를 비교해 보고, 필요하면 내 채점표를
          수정하세요.
        </p>
      )}
      {wideNow && !revisable && <p className="mt-1">점수 차가 {SPREAD_WARNING_THRESHOLD}점을 넘습니다.</p>}
      {!wideNow && wideBlind && (
        <p className="mt-1">블라인드 제출 때는 점수 차가 {SPREAD_WARNING_THRESHOLD}점을 넘었습니다.</p>
      )}
    </div>
  );
}
