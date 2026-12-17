// Shared bits of /history, /history/export and /history/archive/[id] (#36).

/** Shown with the export: the file holds other judges' data too, and outlives the account. */
export const EXPORT_HINT =
  "내려받은 파일에는 완료되거나 종료된 방에서 내가 볼 수 있었던 다른 심사위원의 아이디와 채점표, 첨삭도 들어 있습니다. 파일은 서비스 밖에 저장되므로 계정을 삭제해도 지워지지 않습니다. 다른 사람에게 줄 때 주의하세요.";

export function ArchiveBadge() {
  return <span className="mr-2 rounded-full bg-black/5 px-2 py-0.5 dark:bg-white/10">가져온 기록</span>;
}

/**
 * "원래 아이디: X에서 내보냄": shown when the file's exporter isn't the viewer's
 * username. Clones share no accounts, so this is the normal case; the archive
 * stays private to the importer either way (decision: accept and label).
 */
export function exportedByLabel(username: string): string {
  return `원래 아이디: ${username}에서 내보냄`;
}

// "2026-12-07 14:30" in Korea time, like the CSV's dates.
const snapshotTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/**
 * When an archive's critiques were read on the source server (#47), and how
 * they can change: only a newer file of the same session replaces them.
 */
export function critiquesAsOfNote(asOf: Date): string {
  return `첨삭은 ${snapshotTime.format(asOf)} 기준입니다. 같은 방을 더 나중에 내보낸 파일을 가져오면 첨삭만 새로 반영됩니다.`;
}

/** "첨삭 N개" on a /history row whose sheet has critiques (#47): a count, never their text. */
export function critiqueCountLabel(count: number): string {
  return `첨삭 ${count}개`;
}
