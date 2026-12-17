import { ARCHIVED_CRITIQUES_EMPTY, CritiqueList } from "@/app/rooms/_components/critique-list";
import { CritiqueForm } from "@/app/rooms/_components/critique-form";
import { CRITIQUE_GUIDE } from "@/lib/judging/guide";
import type { SheetCritiques } from "@/lib/rooms/view";
import { bjcpStyleUrlForId } from "@/lib/styles/bjcp2021";

// Critiques of a finalized entry's sheets (#43). Like sheet-view.tsx, these
// components never decide visibility: getRoomView attaches `critiques` to a
// sheet only when every participant may see them (canViewCritiques). The
// read-only archive page renders ./critique-list.tsx directly (#47), so it
// ships none of the form's code.

const link = "underline underline-offset-2";

/**
 * Once per entry page, above the sheets: what a critique is (practice only)
 * and the style's own page on bjcp.org (a link only: no guideline text here,
 * see domain/bjcp-licensing.md). The source and copyright line is the entry
 * page's own, shown at every status (styles.md).
 */
export function CritiqueIntro({ style }: { style: { id: string; name: string } }) {
  return (
    <section aria-labelledby="critique-intro" className="flex flex-col gap-2 rounded-md bg-black/5 px-3 py-2 text-sm dark:bg-white/10">
      <h2 id="critique-intro" className="font-semibold">
        첨삭
      </h2>
      <p>{CRITIQUE_GUIDE.practiceNote}</p>
      <p>
        <a href={bjcpStyleUrlForId(style.id)} target="_blank" rel="noopener noreferrer" className={link}>
          {style.id} {style.name} 스타일 가이드라인 보기 (bjcp.org)
        </a>
      </p>
    </section>
  );
}

/**
 * Inside a sheet card: every critique of the sheet, then the viewer's own
 * critique form, collapsed until opened. Without a sheet to post to
 * (`sheetId: null`, an imported archive's) it lists them with no form.
 */
export function CritiqueBlock({ critiques }: { critiques: SheetCritiques }) {
  const { sheetId, items } = critiques;
  if (sheetId === null) return <CritiqueList items={items} emptyText={ARCHIVED_CRITIQUES_EMPTY} />;
  const mine = items.find((c) => c.isMine) ?? null;
  return (
    <CritiqueList items={items} emptyText="아직 첨삭이 없습니다.">
      <details className="rounded-md border border-black/10 p-3 dark:border-white/15">
        <summary className="cursor-pointer text-sm font-medium">{mine ? "내 첨삭 고치기" : "첨삭 쓰기"}</summary>
        <div className="mt-3">
          <CritiqueForm sheetId={sheetId} initial={mine?.notes ?? null} version={mine ? String(mine.updatedAt.getTime()) : "new"} />
        </div>
      </details>
    </CritiqueList>
  );
}

