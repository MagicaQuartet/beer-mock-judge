// Room / entry / participant status values. The DB columns are plain strings
// (SQLite has no enums); these unions are the only values code may write.
// Transitions and guards: .claude/pm/knowledge/invariants/rooms.md

export const ROOM_STATUS = {
  LOBBY: "LOBBY",
  JUDGING: "JUDGING",
  CLOSED: "CLOSED",
  TERMINATED: "TERMINATED",
} as const;
export type RoomStatus = (typeof ROOM_STATUS)[keyof typeof ROOM_STATUS];

export const ENTRY_STATUS = {
  PENDING: "PENDING",
  JUDGING: "JUDGING",
  REVEALED: "REVEALED",
  FINALIZED: "FINALIZED",
} as const;
export type EntryStatus = (typeof ENTRY_STATUS)[keyof typeof ENTRY_STATUS];

export const PARTICIPANT_ROLE = { HEAD: "HEAD", JUDGE: "JUDGE" } as const;
export type ParticipantRole = (typeof PARTICIPANT_ROLE)[keyof typeof PARTICIPANT_ROLE];

/**
 * CLOSED and TERMINATED rooms are final: no status leaves them, and the poller
 * stops there. Not a write guard: a CLOSED room still takes critiques
 * (`saveCritique`, #43, whose lockRoom write is the guard), so a CLOSED page
 * can change without polling (rooms.md "Authorization").
 */
export function isFinalRoomStatus(status: string): boolean {
  return status === ROOM_STATUS.CLOSED || status === ROOM_STATUS.TERMINATED;
}

export const ROOM_STATUS_LABEL: Record<string, string> = {
  LOBBY: "대기 중",
  JUDGING: "심사 중",
  CLOSED: "완료",
  TERMINATED: "종료됨",
} satisfies Record<RoomStatus, string>;

export const ENTRY_STATUS_LABEL: Record<string, string> = {
  PENDING: "대기",
  JUDGING: "채점 중",
  REVEALED: "공개됨",
  FINALIZED: "확정",
} satisfies Record<EntryStatus, string>;

/** Display name for a room head whose account was deleted (headUserId = null). */
export const DELETED_USER_LABEL = "탈퇴한 사용자";
