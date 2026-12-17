import type { ReactNode } from "react";
import { formatTime } from "@/app/rooms/_components/sheet-view";
import { CRITIQUE_GUIDE, SECTION_GUIDE } from "@/lib/judging/guide";
import { SECTIONS } from "@/lib/judging/scoring";
import type { CritiqueView } from "@/lib/rooms/view";

// A sheet's critiques, listed (#43, #47). This file imports no client
// component, so the read-only archive page (/history/archive/[id]) renders it
// without shipping the critique form's code; the entry page's CritiqueBlock
// (./critique-view.tsx) adds the form as `children`. Like sheet-view.tsx, it
// never decides visibility: the loaders attach critiques only where they show.

const muted = "text-black/60 dark:text-white/60";

/**
 * What a read-only list says when a sheet has none. Not "yet": nobody can add
 * one on an archive page. An archive's critiques change only when its owner
 * imports a newer file of the same session (the critique refresh, #47).
 */
export const ARCHIVED_CRITIQUES_EMPTY = "첨삭이 없습니다.";

/** The heading with the count, every critique (in the order given), or `emptyText`; then `children`. */
export function CritiqueList({ items, emptyText, children }: { items: CritiqueView[]; emptyText: string; children?: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-t border-black/10 pt-3 dark:border-white/15">
      <h4 className="text-sm font-semibold">
        첨삭{items.length > 0 && <span className={`font-normal ${muted}`}> {items.length}개</span>}
      </h4>
      {items.length === 0 ? (
        <p className={`text-sm ${muted}`}>{emptyText}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((critique) => (
            <li key={critique.author}>
              <CritiqueItem critique={critique} />
            </li>
          ))}
        </ul>
      )}
      {children}
    </section>
  );
}

/** One critique: each non-empty section note beside its section, then the general note. */
function CritiqueItem({ critique }: { critique: CritiqueView }) {
  const sections = SECTIONS.filter((section) => critique.notes[`${section}Note`] !== "");
  return (
    <div className="flex flex-col gap-1 rounded-md bg-black/5 px-3 py-2 dark:bg-white/10">
      <h5 className="text-sm font-semibold">
        {critique.isMine ? "내 첨삭" : `${critique.author}의 첨삭`}
        <span className={`font-normal ${muted}`}> · {formatTime(critique.updatedAt)}</span>
      </h5>
      <dl className="flex flex-col gap-1">
        {sections.map((section) => (
          <div key={section}>
            <dt className="text-sm font-medium">{SECTION_GUIDE[section].label}</dt>
            <dd className="whitespace-pre-wrap break-words text-sm">{critique.notes[`${section}Note`]}</dd>
          </div>
        ))}
        {critique.notes.generalNote !== "" && (
          <div>
            <dt className="text-sm font-medium">{CRITIQUE_GUIDE.generalLabel}</dt>
            <dd className="whitespace-pre-wrap break-words text-sm">{critique.notes.generalNote}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}
