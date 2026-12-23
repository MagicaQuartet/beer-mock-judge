# Recurring review findings — index

Defect classes reviewers keep filing, so implementers prevent them up front.
Fed by the knowledge loop: a reviewer surfaces a repeat in its `## KNOWLEDGE`
block; the PM adds the detail to a per-topic file beside this index. Reviewers
read this index, then every topic file whose row or Triggers line matches the
PR (by changed paths or by keywords in the diff). Each file's Triggers line is
the full list of its signals; a row names only the main ones. A new finding
updates its file's Triggers line, and this row's cells when it adds a class or
a main path.

| Category | Covers | File | Read when the diff touches |
|---|---|---|---|
| privacy-copy | Privacy, retention and deletion copy claiming more than the code does; copy stating a constant with no test tying them; disclosures falsified by a later item or section; copies that may remain with no removal step; regexes over Korean remedies | privacy-copy.md | `src/app/privacy/`, the sign-up and account-deletion notices, `KEPT_ROOM_TEXT_*`, `canViewSheet`, an export or deletion line, `sessionCookieSecure`, operator docs (README hosting, `HOST_WARNING`), `backupDoneDetail`, a regex such as `/지우\|삭제/` |
| testing | Action-level tests of sensitive flows; guards, caps and filters that mask each other; fixtures that can't fail; tested helpers whose wiring isn't; claims about what a test or mutant pins; platform, timing and fake-runtime traps; smoke controls | `testing.md` (index of `testing/*.md`) | any test change, `"use server"`, a scoped query or conditional write, a cap or fallback, a fixture or fake, `scripts/`, `src/lib/standalone/`, `desktop/src/main.ts`, `desktop/smoke/`, a mutant list |
| knowledge-hygiene | Stale knowledge after a change; exit-code wording drift; misplaced or unowned duties; findings edits without their index row; "every X" rules broader than the code; version facts; unchecked summaries; comment splices | knowledge-hygiene.md | any `.claude/pm/**` edit, a removed or moved feature or helper, the PR that lands #N, `EXIT_CODES` wording, a Node version claim, a hand-wrapped comment block, a merge in an address round |
| bjcp-content | Scoresheet prompts, band labels and descriptor lists mirroring the official BJCP wording; a source line missing in a state that shows style data | bjcp-content.md | `src/lib/judging/guide.ts`, scoresheet copy, the `bjcp-content` risk class, the BJCP source line, a style picker |
| resource-bounds | Caps that count containers but not contents; aggregate caps checked late; byte bounds broken by additive writes or legacy rows; whole-database work per user action; quadratic scanners | resource-bounds.md | a per-user cap, a cascade from `User`, an export over many rows, a byte bound, a nullable column a bound reads, VACUUM or `secure_delete`, a hand-written matcher (`homeRedactor`) |
| archive-integrity | Archive writes breaking import-time invariants; schema rules invalidating kept values on re-export; one bad archive failing every export | archive-integrity.md | `src/lib/rooms/import.ts`, writes into `Archived*` tables, `historyExportSchema`, `buildHistoryExport`, `archiveSession`, `critiquesAsOf` |
| fail-closed | Completeness markers and sweeps that lose the only copy; check-then-reserve races; lookups falling back outside the bundle; start checks judged by `listen()` instead of a request; path checks falling back to weaker walks; retry loops that skip their deadline; unchecked recursive deletes | fail-closed.md | `src/lib/standalone/`, `src/lib/migrations/backups.ts`, `src/lib/host/address.ts`, module resolution, a bind address, a TLS front, a lock or retry loop, `realpathSync`, `pathsOf`, `PRAGMA database_list`, `desktop/smoke/*.mjs` |
| docs | Caller contracts stating only the callee's side; timing claims not qualified by phase; remedies that delete member data or skip a sibling message; dialogs paraphrasing the entry; move remedies with no destination; CI ids, test counts and line numbers in docs | docs.md | README "Contract for callers" or "Stopping", the `scripts/server-entry.ts` header, `EXIT_CODES`, a refusal's remedy (`servedKeyFiles`, `databaseFileProblem`, `envFilesProblem`), `exitOutcome`, `MOVED_24`, `NO_FINAL_PATH_REMEDY` |
<!-- | e.g. input-validation | unchecked sizes/ranges | input-validation.md | any request/args parsing | -->
