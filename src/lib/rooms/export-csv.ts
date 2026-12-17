import { descriptorLabel, SECTION_GUIDE } from "@/lib/judging/guide";
import { SECTIONS } from "@/lib/judging/scoring";
import type { HistoryExport } from "@/lib/rooms/export-format";
import { ROOM_STATUS_LABEL } from "@/lib/rooms/status";

// The human-readable history export (#36): one CSV row per visible sheet,
// built from buildHistoryExport's output, so it holds exactly what the JSON
// holds minus the revision history (final content and the blind total only)
// and the critiques (#47: the CSV stays one row per sheet).
// UTF-8 with a BOM so Excel opens Korean correctly; any cell that a
// spreadsheet could read as a formula is prefixed with "'".

const BOM = "﻿";

export const CSV_HEADER: readonly string[] = [
  "방 이름",
  "방 상태",
  "종료일",
  "출품 번호",
  "출품 이름",
  "스타일 번호",
  "스타일 이름",
  "작성자",
  "내 채점표",
  "제출 시각",
  "블라인드 합계",
  "현재 합계",
  ...SECTIONS.map((s) => SECTION_GUIDE[s].label),
  "특징",
  ...SECTIONS.map((s) => `${SECTION_GUIDE[s].label} 코멘트`),
  "합의 점수",
  "합의 요약",
  "순위",
];

const dateTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatDate(iso: string | null): string {
  return iso === null ? "" : dateTime.format(new Date(iso));
}

/** One cell: formula-like leading characters neutralised, then quoted when needed. */
export function csvCell(value: string | number | null): string {
  let s = value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function historyCsv(file: HistoryExport): string {
  const rows: (string | number | null)[][] = [];
  for (const session of file.sessions) {
    for (const entry of session.entries) {
      for (const sheet of entry.sheets) {
        const c = sheet.content;
        rows.push([
          session.title,
          ROOM_STATUS_LABEL[session.status] ?? session.status,
          formatDate(session.closedAt ?? null),
          entry.position,
          entry.label,
          entry.style.id,
          entry.style.name,
          sheet.author,
          sheet.isMine ? "Y" : "N",
          formatDate(sheet.submittedAt),
          sheet.revisions.find((r) => r.revision === 1)?.content.total ?? null,
          c.total,
          ...SECTIONS.map((s) => c[`${s}Score`]),
          c.descriptors.map((k) => descriptorLabel(k) ?? k).join(", "),
          ...SECTIONS.map((s) => c[`${s}Comment`]),
          entry.consensus?.score ?? null,
          entry.consensus?.summary ?? null,
          entry.place ?? null,
        ]);
      }
    }
  }
  return BOM + [CSV_HEADER, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
