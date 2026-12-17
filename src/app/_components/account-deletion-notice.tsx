import { DELETED_USER_LABEL } from "@/lib/rooms/status";

// THE single source for what account deletion does to rooms and what text a
// deleted head leaves behind. Used by /privacy §1 and §3, the /account
// deletion confirmation and the sign-up notice; every one of those has a render
// test. It must match deleteUserAccount (src/lib/rooms/account-deletion.ts)
// exactly (rooms.md "Account deletion").
//
// Two sites still carry inline copy next to these constants: the sign-up
// notice's "이 정보와 심사 방 참가 기록, 작성한 채점표와 수정 이력, 첨삭, 가져온 기록이
// 즉시 파기되며" (src/app/signup/signup-form.tsx), and in /privacy §1
// (src/app/privacy/page.tsx) the item list, the sheet-visibility sentence, the
// results-visibility sentence ("방장이 입력한 합의 점수와 요약은 … 종료할 때 합의 점수와
// 요약은 삭제됩니다"), the critique sentence (#43) and the no-personal-info
// sentence's plain list. Critiques (#43) cascade with the author's
// participation and with the critiqued sheet, and terminating a room (step 3)
// deletes all of its critiques. Since #36 /privacy also carries
// inline the 가져온 기록 item and the export paragraph (§1), and the 가져온 기록
// retention item (§3); the sign-up sentence names 가져온 기록 and downloaded files.
// Since #47 downloaded files carry the critiques the exporter could see
// (§1 export paragraph, the sign-up sentence and ARCHIVE_DELETION_NOTICE say
// so), and a newer file of the same session refreshes an archive's critiques
// (§3 가져온 기록 item). Since PR #49 the sign-up sentence, the §3 가져온 기록 item
// and ARCHIVE_DELETION_NOTICE also say that such a file imported here by
// another member stays until that member deletes their account.

/** What a head entered that stays in shared rooms after they leave (free text, and a completed room's results). */
// The consensus (score and summary) and the place survive only in CLOSED (완료)
// rooms: terminating a room, by the head or by account deletion step 3, clears
// its consensus (nobody may see it there), and only closeRoom sets a place.
export const KEPT_ROOM_TEXT_ITEMS = "방 이름, 출품 이름과 메모, 완료된 방의 합의 점수·요약과 순위";

export { DELETED_USER_LABEL };

/** How long the kept text stays (the retention bound, PIPA Art. 30). */
export const KEPT_ROOM_TEXT_RETENTION = "그 방에 참가자가 남아 있는 동안";

/** One-sentence form for the sign-up notice and /privacy §1. */
export const KEPT_ROOM_TEXT_SUMMARY = `다른 참가자가 있는 심사 방에서 방장으로 입력한 내용(${KEPT_ROOM_TEXT_ITEMS})은 계정을 삭제한 뒤에도 ${KEPT_ROOM_TEXT_RETENTION} 그 방의 기록으로 남고, 작성자는 '${DELETED_USER_LABEL}'로 표시됩니다.`;

/**
 * Imported history (#36): ArchivedSession cascades from User, so it goes with
 * the account. Files already downloaded (by me, or by other participants who
 * exported rooms I was in) are outside the service and are not deleted; since
 * #47 they can hold my critiques too. Such a file imported here by another
 * member is that member's archive: it keeps my username and text until they
 * delete their account (rooms.md "Account deletion" item 7, PR #49).
 */
export const ARCHIVE_DELETION_NOTICE =
  "가져온 기록도 함께 삭제되며, 나나 같은 방 참가자가 이미 내려받은 파일(내 아이디와 채점표, 첨삭이 들어 있을 수 있음)은 삭제되지 않습니다. 그런 파일을 다른 회원이 이 서비스에 가져온 기록도 그 회원이 계정을 삭제할 때까지 남습니다.";

/** The full list, for the /account deletion confirmation and /privacy §3. */
export function AccountDeletionRoomItems() {
  return (
    <>
      <li>
        아이디, 비밀번호 해시, 성인 확인 시각, 가입 시각, 로그인 세션 기록, 심사 방 참가 기록, 작성한
        채점표와 수정 이력, 작성한 첨삭은 즉시 삭제됩니다. 내 채점표에 다른 참가자가 남긴 첨삭도 채점표와 함께
        삭제됩니다.
      </li>
      <li>내가 방장인 방 중 다른 참가자가 없는 방은 방 이름과 출품 목록까지 모두 삭제됩니다.</li>
      <li>
        내가 방장이고 다른 참가자가 있는 방은, 진행 중(대기 또는 심사 중)이면 종료되고 그 방의 합의 점수와
        요약, 모든 첨삭은 삭제됩니다. 이 방들과 이미
        끝난 방에서 내가 입력한 내용({KEPT_ROOM_TEXT_ITEMS})은 {KEPT_ROOM_TEXT_RETENTION} 그 방의 기록으로
        남아 다른 참가자에게 보이며, 작성자는 &lsquo;{DELETED_USER_LABEL}&rsquo;로 표시됩니다. 서비스는 이
        기록과 내 아이디 등 계정 정보를 연결해 보관하지 않습니다.
      </li>
      <li>
        다른 사람이 방장인 방에서는 내 참가 기록과 내가 작성한 채점표(수정 이력 포함)와 첨삭, 내 채점표에 다른
        참가자가 남긴 첨삭만 삭제됩니다. 방장이 이미 탈퇴했고 남은 참가자가 없으면 그 방은 모두 삭제됩니다.
      </li>
      {/* Imported archives cascade from the User row (#36); files are outside the service. */}
      <li>{ARCHIVE_DELETION_NOTICE}</li>
    </>
  );
}
