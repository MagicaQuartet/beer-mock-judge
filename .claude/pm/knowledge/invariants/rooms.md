# Judging rooms — invariants (index)

Triggers: room, flight, participant, head judge, invite, `/join`, scoresheet, draft, revision, reveal, consensus, ranking, critique, `/history`, history export or import, polling, account deletion, `src/lib/rooms/**`, `src/lib/judging/**`, `src/app/rooms/**`, `src/app/join/**`, `src/app/history/**`, `src/app/api/rooms/**`, `src/app/api/history/**`, `src/app/actions/rooms.ts`, `judging.ts`, `history.ts`, `npm run host`, `src/lib/host/**`, `src/lib/request-origin.ts`.

The rooms rules are design invariants from the #11 brief as amended by the human's erratum (https://github.com/MagicaQuartet/beer-mock-judge/issues/11#issuecomment-6258862845; where they disagree, the erratum wins), landed by #11–#14, #36, #43 and #47 and since verified against the code. An implementer may revisit a rule only with a stated reason, recorded in `../decisions.md`. Read this index, then every topic file whose row matches the change (by changed paths or by keywords in the diff).

| Topic file | Covers | Read when the change touches |
|---|---|---|
| `rooms/visibility.md` | room and entry statuses, no leave/kick/forced reveal, what each viewer sees by status (sheets, results, derived values, critiques), the polling route | a status, `getRoomView`, `src/lib/rooms/visibility.ts`, results or critique display, `RoomPoller` |
| `rooms/authorization.md` | `findParticipant`/`requireParticipant`/`requireHead`, head on `headUserId`, re-resolved ids, the `/join`, `/history`, archive-page and home-list exceptions, the role-plus-status guard table, CLOSED/TERMINATED writes | any room or judging action, `src/lib/rooms/access.ts`, `lock.ts`, `history.ts`, `archive.ts`, `listMyRooms` |
| `rooms/sheets.md` | blind lock, revisions, server-side totals, every input bound, the double-execution guard, `maybeReveal`, which writes bump `Room.version` | sheet, consensus or close input, a cap, `reveal.ts`, `lockRoom`'s `bumpVersion`, a new write a participant can repeat |
| `rooms/history.md` | the paged export, cursors and `until`, the live-room vs archive rule, the file schema and its versions, the import, the critique refresh, archive row and byte bounds | `src/lib/rooms/export*.ts`, `import.ts`, `equivalence.ts`, `archive.ts`, `/api/history/**`, `/history/export`, an `Archived*` model |
| `rooms/invite.md` | `/join` preview and joining, the invite code, the QR and loopback origins, `npm run host` redaction, plain-HTTP and HTTPS LAN warnings | `src/app/join/**`, `invite.ts`, `request-origin.ts`, `qr.ts`, `scripts/host.ts`, `src/lib/host/**`, `BJCP_LAN_*`, LAN or certificate copy |
| `rooms/account-deletion.md` | the seven-step deletion transaction, what a deleted head leaves, what outlives the account, the single-source deletion copy | `account-deletion.ts`, `deleteAccount`, `account-deletion-notice.tsx`, deletion or export wording in `/privacy`, sign-up or `/account` |

Sections of the pre-split file (#114) and where they went: Model and Visibility → `rooms/visibility.md`; Authorization (the guard table, the `/history` exception) → `rooms/authorization.md`; Sheet integrity and input bounds ("Which writes bump `Room.version`") → `rooms/sheets.md`; History export and import → `rooms/history.md`; Invite join → `rooms/invite.md` (its standalone-entry bullets → `standalone.md`); Account deletion → `rooms/account-deletion.md`.

The standalone entry's invariants (module confinement, the bundle, its tests and the caller check, stopping) are in `standalone.md`.
