// Client-safe constants for the history import (#36): no server-only imports,
// so the import form can check a file's size before uploading it (a body over
// serverActions.bodySizeLimit is refused by Next before the action runs, and
// the user would land on the error page).

/** The largest file the importer reads (the server-action body limit is 4 MB). */
export const HISTORY_FILE_MAX_BYTES = 3 * 1024 * 1024;

export const IMPORT_MESSAGES = {
  noFile: "파일을 선택해 주세요.",
  tooLarge: `파일이 너무 큽니다(최대 ${HISTORY_FILE_MAX_BYTES / 1024 / 1024}MB).`,
  notHistory: "기록 파일 형식이 아닙니다.",
  // Any version without a reader. A newer app's file is the likely case (#47).
  badVersion: "지원하지 않는 버전의 기록 파일입니다. 이 앱보다 새로운 버전에서 내보낸 파일이라면 앱을 업데이트한 뒤 다시 가져와 주세요.",
  invalid: "파일 내용이 올바르지 않습니다.",
  // A critiquesAsOf more than a day after this server's clock (PR #49). The
  // stamp comes from the room's own server (kept through A → B → C), and this
  // server's clock may be the wrong one, so name both, not the file's exporter.
  clockAhead: "파일에 적힌 첨삭 시각이 이 서버의 시각보다 하루 넘게 앞서 있습니다. 방이 있던 서버나 이 서버의 시계가 맞는지 확인해 주세요.",
  conflict: "다른 가져오기와 겹쳐 처리하지 못했습니다. 아무것도 저장되지 않았으니 다시 시도해 주세요.",
} as const;

/** Whether a picked file is over the import cap (checked again on the server). */
export function isFileTooLarge(file: { size: number } | null | undefined): boolean {
  return !!file && file.size > HISTORY_FILE_MAX_BYTES;
}
