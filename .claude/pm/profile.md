# pm-loop Project Profile

The single source of project truth for the pm-loop plugin. Every pm-loop agent
reads this file first and assumes NOTHING not written here. Keep it lean —
every dispatched agent pays for these tokens.

## Project

맥주 모의 심사 (repository `beer-mock-judge`) is a web service for practising BJCP-style beer judging, alone or in a group.
- A room is one flight. Its creator is the head judge and adds entries; each entry is a free-text label plus a BJCP 2021 style.
- Other judges join with an invite link or code.
- Each judge fills a BJCP-style scoresheet for every entry, blind: Aroma 12 / Appearance 3 / Flavor 20 / Mouthfeel 5 / Overall 10 = 50.
- Sheets are revealed only once every judge has submitted. Judges may then revise their sheets, and the revision history is kept. The head can force-terminate a room (visibility afterwards: `knowledge/invariants/rooms/visibility.md`).
- The head judge records a consensus score and summary for each entry and ranks the flight. A solo room has no consensus: submitting the sheet finalizes the entry, and ranking uses the sheet totals.

It is not a review site, and it has no beer database: entries are often homebrew. User data is minimal: username/password with adult attestation. The only personal view is your own judging history.

- Personal side project, but built to a quality real users can rely on — not a throwaway prototype.
- Mobile web must work well (judging happens at the table).
- UI language: Korean first.
- BJCP materials are copyrighted and "BJCP" is a third-party name. Follow `.claude/pm/knowledge/domain/bjcp-licensing.md` for anything that touches style data, scoresheet wording, scoring-guide labels, descriptor lists, or branding.

## VCS

- Base branch (work branches off it, PRs merge into it): main
- Merge style: squash (fixed in v1 — the loop's merge procedure always squash-merges).
- Branch naming: `<type>/issue-<n>` (e.g. `feat/issue-3`)
- Commit & PR title format: Conventional Commits `<type>(<scope>): <title>`, English
- PR body conventions: `Closes #<n>`, then `## Summary` and `## Test plan` sections.

## Agent safety

- Never run an installed app's binary (anything under `/Applications` or `~/Applications`) for a check: it can open windows and start the app's updater on the user's desktop.
- **Electron runs on the developer's machine are off** (the user's decision of 2026-12-15, after endpoint protection quarantined Electron binaries). Agents never run an Electron binary locally, not even the `electron` npm package in the scratchpad, and never package the app locally. Every Electron check runs on the GitHub Actions runners through `.github/workflows/desktop.yml`. Install `desktop/` locally only with `npm --prefix desktop ci --ignore-scripts`, and never load the `electron` package in Node: `require("electron")` downloads its binary (`gotchas/tooling/windows-and-binaries.md`). Only the user can turn local Electron runs back on, and only in their own message; no agent's message counts.
- If a binary is killed with no output (e.g. exit 137) or its files then disappear, endpoint protection has likely quarantined it: stop and report it to the PM. Don't reinstall, re-download or rerun it, or look for a way around it.
- For a browser check (a phone stand-in), use only Playwright Chromium installed in your scratchpad (`PLAYWRIGHT_BROWSERS_PATH` inside it), headless; never an installed browser such as Google Chrome.
- Stop everything you start by its recorded PID. Never stop processes by name (`pkill`, `killall`), which also stops other sessions' servers and test runs.

## Quality gate

Run from the repo root on Node 22.24.0, pinned via `.tool-versions` (asdf refuses to run if it isn't installed; `npm install` runs `prisma generate`). The pin has `module.registerHooks`, so `npm test` runs every real-loader test in `src/lib/standalone` with none skipped; don't run the gate on another Node (#71). The gate, in order:

1. `npm run lint` — blocking
2. `npm run typecheck` — blocking
3. `npm test` — blocking
4. `npm run build` — blocking
5. The desktop gate, after `npm --prefix desktop ci --ignore-scripts` (which never downloads Electron): `npm --prefix desktop run lint`, `npm --prefix desktop run typecheck`, `npm --prefix desktop test` — blocking. The root steps skip `desktop/`.

Not a gate step: every Node with `module.registerHooks` other than the pin must pass `<that node> scripts/caller-check.mjs` (exit 0 and its "caller check passed" line) before the entry runs on it. On a Node without `module.registerHooks` it always fails by design, and the README's flag rule applies instead (#77). It passes with none skipped under Electron 45.8.0's Node on all four runners; no CI job runs it under a plain Node on Windows or Linux (#98).

## Architecture map

- `src/app/` — Next.js App Router routes, layouts, server actions.
- `src/lib/` — domain logic, with Vitest tests beside the code (`*.test.ts`):
  - `styles/` the BJCP 2021 style data (`knowledge/invariants/styles.md`);
  - `rooms/` room access and status guards, the room view and its visibility rules, reveal, consensus clear, invites, account-deletion cleanup, `/history`, and the history export, import and archive (`knowledge/invariants/rooms.md`);
  - `judging/` scoresheet arithmetic, our own guide wording (`guide.ts`), sheet validation, consensus and ranking, critique notes;
  - `auth/` sessions, passwords and return-to; `text.ts` `cleanUserText`; `vacuum.ts` the VACUUM and its scheduler (#93);
  - `migrations/` the runtime migrator, pre-migration backups and the SQL splitter (contract: `knowledge/invariants/db.md`);
  - `standalone/` the standalone server entry (`entry.ts`, `stop.ts`, `server-env.ts`, `tls.ts`, `bootstrap.ts`), and `host/` LAN addresses, bind-address parsing and output redaction.
- `scripts/` — `host.ts` (`npm run host`); `build-standalone.ts` and `server-entry.ts`, which build the bundle `dist/server/` (`npm run build:standalone`; README "Contract for callers"); `caller-check.mjs` (#71), which runs `src/lib/standalone/entry.test.ts` under a given Node and passes only with every test passed and none skipped.
- `desktop/` — the Electron shell, its own package with its own lockfile and gate (`desktop/README.md`). Only `src/main.ts` and `src/smoke.ts` import Electron at run time; the rest of `src/` is Electron-free and unit-tested. `scripts/` builds and packages (`dist.ts`, `third-party-notices.ts`); `smoke/` holds the runner drivers (`smoke/README.md`).
- `src/test/` — `createTestDb()` (`knowledge/invariants/db.md`), room and sheet fixtures, `db-overrides.ts`, and the entry tests' shared fakes (`standalone-entry.ts`).
- `prisma/schema.prisma` and `prisma/migrations/` (SQLite via `DATABASE_URL`, see `.env.example`); `src/generated/prisma/` is generated (git-ignored; never edit).

## Security model

Accounts are username/password with server-side sessions (`knowledge/invariants/auth/sessions-and-login.md`).

Authorization is enforced server-side, in server actions and route handlers, never only in the UI. Every check starts from `getCurrentUser()`. The acting user comes only from the session; resource ids from the URL or form are re-resolved on the server to their room before the access check.

Rooms (#11–#14): who may read or change what, in which room and entry status, is defined in `knowledge/invariants/rooms.md` and its topic files, the single source for visibility, the role-plus-status guard table, the `/join` and `/history` exceptions, invite join, input bounds, which writes bump `Room.version`, and account-deletion room cleanup. Don't restate those rules here.

All user-generated text is rendered escaped (no raw HTML).

- Named sensitive flows: account deletion (including room cleanup: `knowledge/invariants/rooms/account-deletion.md`), login return-to redirect (`knowledge/invariants/auth/sessions-and-login.md`), invite join, scoresheet visibility (blind phase), sheet submit/revise, and head-judge-only transitions (start, finalize, close, terminate). The room-status guards: `knowledge/invariants/rooms/authorization.md`; the double-execution guard: `knowledge/invariants/rooms/sheets.md`.

## Risk classes

- `auth`: paths [src/lib/auth/**, src/app/actions/auth.ts, src/app/login/**, src/app/signup/**, src/app/account/**, src/app/privacy/**, src/app/_components/account-deletion-notice.tsx, src/lib/rooms/account-deletion.ts, src/lib/vacuum.ts, src/lib/migrations/backups.ts, src/lib/standalone/tls.ts, src/middleware.ts, src/proxy.ts], keywords [hashPassword, verifyPassword, passwordSchema, signupSchema, adultAttestedAt, oauth, createSession, rotateSession, BJCP_LAN_HTTP, BJCP_TLS_DIR, announceWhenListening, insecureOriginOverTls, tlsDirProblem, databaseFileProblem, openedDatabaseProblem, checkOpened, servedKeyFiles, bundleDataProblem, dataHeaderFilesIn, startsWithDataHeader, sessionCookieSecure, safeReturnTo, next=, deleteAccount, deleteUserAccount, secure_delete, vacuumDatabase, KEPT_ROOM_TEXT, pruneBackups, onDelete, SetNull, 탈퇴] → code-reviewers 3, security yes, compliance yes, tests-required yes
- `rooms`: paths [scripts/host.ts, scripts/server-entry.ts, scripts/build-standalone.ts, scripts/caller-check.mjs, scripts/caller-check-report.mjs, scripts/caller-check-reporter.mjs, scripts/caller-check.test.ts, src/test/standalone-entry.ts, .tool-versions, next.config.ts, src/lib/standalone/**, src/lib/host/**, src/lib/request-origin.ts, src/lib/qr.ts, src/app/_components/qr-code.tsx, src/lib/rooms/**, src/lib/judging/**, src/app/rooms/**, src/app/join/**, src/app/history/**, src/app/api/rooms/**, src/app/api/history/**, src/app/actions/rooms.ts, src/app/actions/judging.ts, src/app/actions/history.ts, src/app/page.tsx], keywords [headUserId, inviteCode, joinRoom, requireParticipant, requireHead, findParticipant, lockRoom, getRoomView, maybeReveal, saveDraft, submitSheet, reviseSheet, ScoresheetRevision, finalizeEntry, consensusScore, closeRoom, terminateRoom] → code-reviewers 2, security yes, compliance no, tests-required yes
- `schema`: paths [prisma/**, src/lib/db.ts, src/lib/tx-options.ts, src/lib/database-url.ts, src/lib/migrations/**, src/lib/standalone/bootstrap.ts, src/test/sqlite.ts], keywords [—] → code-reviewers 2, security no, compliance no, tests-required no
- `ugc`: paths [src/lib/text.ts], keywords [consensusSummary, cleanUserText, dangerouslySetInnerHTML, markdown, upload] → code-reviewers 2, security yes, compliance no, tests-required yes
- `bjcp-content`: paths [src/lib/judging/guide.ts, src/lib/styles/**, src/app/styles/**, prisma/seed*], keywords [style guideline, style description, scoring guide, band label, flaw] → code-reviewers 2, security no, compliance yes, tests-required no
- `desktop`: paths [desktop/**, .github/workflows/desktop.yml], keywords [buildServerEnv, serverExecArgv, serverForkOptions, ServerSupervisor, navigationDecision, permissionAllowed, electronFuses, BEER_MOCK_JUDGE_SMOKE_DIR, prepareFolders] → code-reviewers 2, security yes, compliance yes, tests-required yes

When security-relevant test code moves to a new file (a shared fake or helper), add that file to the class's paths in the same PR, or an edit there alone gets the light tier and no security review.

Keyword matching is a case-insensitive substring match on the diff, so keywords must be specific identifiers: check each with `grep -ril <kw> src` before adding it, and keep it only if it matches just the code it is meant to catch. That is why `login`, `session`, `signup`, `password`, `returnTo`, `redirect`, `BJCP`, `scoresheet` and `descriptor` are deliberately absent; the paths carry those areas. A `schema` diff touching `onDelete`/`SetNull`, `headUserId` or `inviteCode` also matches `auth` or `rooms`, so it gets security review.

Baseline when no class matches: 2 code-reviewers, security 1, compliance per
its mode below. Operational-docs globs (files that govern this loop and thus
never count as "docs-only"): `.claude/pm/**`

Light tier: on

## Compliance

- Mode: minimal
- Domains: 개인정보보호법 (PIPA — member data), 청소년보호법 (judging content is login-only; the public `/styles` reference lists style names/numbers only; see `knowledge/domain/youth-protection.md`), BJCP copyright & name policy (see `knowledge/domain/bjcp-licensing.md`)

## Tooling

- Issue tracker: GitHub Issues via `gh` (the only supported host in v1) — repo `MagicaQuartet/beer-mock-judge`.
- Issue templates: none
- Labels/conventions: `feat` / `fix` / `chore`

## Planner research axes

- Reference products: BJCP competition practice (judge exams, club "calibration" sessions), and competition software flows (flight/table assignment, consensus entry).
- Reference standard: the BJCP 2021 Beer Style Guidelines. We show style names and numbers only; descriptions and Overall Impression text we treat as permission-tier (stricter than the FAQ; see `knowledge/domain/bjcp-licensing.md`). For the scoresheet, use its structure only.
- Judging procedure: `knowledge/domain/bjcp-judging.md` is a summary, partly verified against the BJCP Judge Procedures Manual; check its (verify) items on bjcp.org before relying on them.
- Existing features: explore `src/app/`, `src/lib/styles/`, `src/lib/rooms/` and `src/lib/judging/`; `/history` lists your own sheets (#14).
- Domain knowledge: `.claude/pm/knowledge/domain/`.

## Knowledge budgets

Word budgets for the knowledge stores (#114): this file 1,500; `findings/index.md` 800; each file under `findings/`, `knowledge/invariants/`, `knowledge/gotchas/` and `knowledge/domain/` 2,500; `knowledge/decisions.md` 3,000; `knowledge/team-learnings.md` 1,500; `knowledge/decisions-archive.md` none. A store that can't meet its budget is listed here:

- `.claude/pm/profile.md`: 1,750 — the risk classes' paths and keywords (about 600 words) and the agent-safety rules are operational and can't be shortened without changing routing or safety, and this section adds about 150.
- `.claude/pm/knowledge/decisions.md`: 5,450 — 60 active decisions, each condensed to its rule, its reason and the options it rejected; the full records are in `decisions-archive.md`.
