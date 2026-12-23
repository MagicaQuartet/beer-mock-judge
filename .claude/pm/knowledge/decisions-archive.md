# Decisions archive

Superseded decision text, moved here from `decisions.md` when a later entry
supersedes it; `decisions.md` keeps a pointer. Read only on demand.

## 2026-12-23 #113 D1: a backup in a cloud-synced folder is disclosed, not forbidden
Superseded on 2026-12-23 by D1' ("The app refuses to write a backup into a synced folder", `decisions.md`). As recorded in the entry "/privacy discloses where copies and records stay, the cloud backup included; Windows stop docs; the app's own licence (#113)":
- **D1, a backup in a cloud-synced folder is disclosed, not forbidden.** /privacy §3 ("백업 파일"), §4 and §8 say that such a file goes to that cloud service and stays until the operator moves it out and removes it from the service's trash and earlier versions, with what can't be removed kept for the service's own retention; no fixed number of days. §8 drops "에만", and the dialogs (`STAYS_HERE_PROMISE` in `desktop/src/backup.ts`) no longer say members were told "이 컴퓨터에만". The app still asks first, cancel by default. For the human: whether disclosure is enough under PIPA Art. 26 (처리위탁) and Art. 28-8 (국외 이전); Art. 58(3) lifts neither.

Correction (PR #125 round 1): §8 never disclosed the cloud backup; it only pointed to §3, the one section that gave the removal steps.
