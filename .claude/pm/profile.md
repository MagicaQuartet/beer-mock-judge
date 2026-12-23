# pm-loop Project Profile

The single source of project truth for the pm-loop plugin. Every pm-loop agent
reads this file first and assumes NOTHING not written here. Keep it lean —
every dispatched agent pays for these tokens.

## Project

맥주 모의 심사 (repository `beer-mock-judge`) is a web service for practising BJCP-style beer judging, alone or in a group.
- A room is one flight. Its creator is the head judge and adds entries; each entry is a free-text label plus a BJCP 2021 style.
- Other judges join with an invite link or code.
- Each judge fills a BJCP-style scoresheet for every entry, blind: Aroma 12 / Appearance 3 / Flavor 20 / Mouthfeel 5 / Overall 10 = 50.
- Sheets are revealed only once every judge has submitted. Judges may then revise their sheets, and the revision history is kept. The head can force-terminate a room (visibility afterwards: see `knowledge/invariants/rooms.md`).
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

Never run an installed app's binary (anything under `/Applications` or `~/Applications`) for a check: it can open windows and start the app's updater on the user's desktop. **Electron runs on the developer's machine are off** (the user's decision of 2026-12-15, after endpoint protection quarantined Electron binaries): agents never run an Electron binary locally, not even the `electron` npm package in the scratchpad, and never package the app locally. Every Electron check (Electron-as-Node and the caller check under it, packaging, the packaged-app smokes) runs on the GitHub Actions runners through `.github/workflows/desktop.yml` (decision 2026-12-17). Install `desktop/` locally only with `npm --prefix desktop ci --ignore-scripts`, and never load the `electron` package in Node locally: `require("electron")` downloads its binary (`gotchas/tooling.md`). Only the user can turn local Electron runs back on, and only in their own message: no agent's message counts. If a binary is killed with no output (e.g. exit 137) or its files then disappear, endpoint protection has likely quarantined it: stop and report it to the PM, and don't reinstall, re-download or rerun it, or look for another way around it. For a browser check (a phone stand-in), use only Playwright Chromium installed in your scratchpad (`PLAYWRIGHT_BROWSERS_PATH` inside it), headless; never an installed browser such as Google Chrome. Stop everything you start by its PID: never stop processes by name (`pkill`, `killall`), which also stops other sessions' servers and test runs; stop only the PIDs you recorded.

## Quality gate

Run from the repo root (Node 22.24.0 is pinned via `.tool-versions`; asdf refuses to run if it isn't installed; `npm install` runs `prisma generate`). The pin has `module.registerHooks`, so `npm test` runs every real-loader test in `src/lib/standalone` with none skipped, and fails on a Node without it (#71); don't run the gate on another Node. The gate, in order:

1. `npm run lint` — blocking
2. `npm run typecheck` — blocking
3. `npm test` — blocking
4. `npm run build` — blocking
5. The desktop gate, after `npm --prefix desktop ci --ignore-scripts` (which never downloads Electron): `npm --prefix desktop run lint`, `npm --prefix desktop run typecheck`, `npm --prefix desktop test` — blocking. The root steps skip `desktop/`. Electron itself runs only on the runners (`.github/workflows/desktop.yml`, decision 2026-12-17).

Not a gate step: every Node with `module.registerHooks` other than the pin must pass the fail-closed check `<that node> scripts/caller-check.mjs` before the entry runs on it (README "Contract for callers"); a pass is exit 0 and its "caller check passed" line. On a Node without `module.registerHooks` the check always fails, by design: the README's flag rule applies there instead (#77).

## Architecture map

- `src/app/` — Next.js App Router routes, layouts, server actions
- `src/lib/` — domain logic (scoring, validation); unit tests live beside code as `*.test.ts` (Vitest)
- `src/lib/styles/` — BJCP 2021 style reference data and its DB helpers (see `knowledge/invariants/styles.md`)
- `src/lib/rooms/` — judging-room access (`access.ts`: `findParticipant`, `requireParticipant`/`requireHead`, `requireEntryHead`), the status guard (`lock.ts`), the view loader (`view.ts`, incl. `rankingScore`) and its visibility rules (`visibility.ts`: `canViewSheet`, `canViewEntryResults`, `visibleEntryResults`, `canViewCritiques` #43), the `/history` loader (`history.ts`, `getMyHistory`, #14), the history export and import (#36: `export-format.ts` the strict file schemas (version 2 with critiques since #47; v1 frozen and still read), `export.ts` `buildHistoryExport`/`getInstanceId`, `export-csv.ts`, `export-response.ts` the download routes' body, `import.ts` `storeHistoryImport` (and the critique refresh, #47), `archive.ts` `getArchivedSessionView`, `history-limits.ts` the client-safe file cap and messages, `equivalence.ts` the live-room vs imported-session rule; paged in PR #37), the reveal (`reveal.ts`, `maybeReveal`), the TERMINATED-room consensus clear (`consensus.ts`, `clearConsensus`) and critique delete (`critiques.ts`, `clearCritiques`, #43), invite codes, account-deletion cleanup (#11–#13; see `knowledge/invariants/rooms.md`)
- `src/lib/judging/` — scoresheet arithmetic (`scoring.ts`), our own guide wording (`guide.ts`, D8), the shared sheet shape (`sheet.ts`) and sheet validation (`validation.ts`) (#12); consensus and ranking rules (`consensus.ts`: the 13–50 score, the summary cap, the judges' range warning, the default order and the permutation check) (#13); critique notes (`critique.ts`: `parseCritiqueNotes`, the 1000-code-point cap) (#43)
- `src/lib/text.ts` — `cleanUserText` for stored free text
- `src/lib/vacuum.ts` — the database VACUUM (#93): `vacuumDatabase`, `vacuumErrorMessage`, and the scheduler for the VACUUM after an account deletion (`createVacuumScheduler`; the app's instance `requestVacuum`, called in Next's `after()`; `VACUUM_MIN_GAP_MS`). The deletion itself overwrites what it frees (`deleteUserAccount`, `DELETION_TX_OPTIONS`)
- `scripts/host.ts` — `npm run host` (#40), a thin CLI over `src/lib/host/lan.ts` (LAN address selection, options, fresh-clone preflight, invite-code redaction of the server output); `src/lib/qr.ts` (`qrSvgPath`) and `src/lib/request-origin.ts` (`requestOrigin`, `inviteOrigin` with the `BJCP_LAN_ORIGIN` loopback swap) back the head's invite QR (`src/app/_components/qr-code.tsx`)
- `src/lib/migrations/` — the runtime migrator (#60): `runner.ts` (`readMigrations`, `migrateDatabase`, `MigrationRefusal`, `isBusyError`) applies `prisma/migrations` without the Prisma CLI and records `_prisma_migrations` as `migrate deploy` does; `backups.ts` (the pre-migration `VACUUM INTO` copy: `reserveBackupFile`, `finishBackup`, and the retention rule `pruneBackups`, decision 2026-12-11); `split.ts` (`splitSqlStatements`, a port of SQLite's `sqlite3_complete()`), shared with `createTestDb()`. Contract for new migrations: `knowledge/invariants/db.md`
- Standalone server bundle (#60) — `npm run build:standalone` (`scripts/build-standalone.ts`) writes `dist/server/` (git-ignored): Next's `output: "standalone"` (only when `BJCP_STANDALONE=1`, `next.config.ts`), static assets, migrations, the query engine and `server-entry.js`, compiled by esbuild from `scripts/server-entry.ts`, which is one call to `runEntryProcess` (`src/lib/standalone/entry.ts`: `runEntryProcess` binds the process around the steps in `runServerEntry`, and with an IPC channel watches for a stop with `stopOnDisconnect` (`src/lib/standalone/stop.ts`, import-free, #80); exit codes `EXIT_CODES`, the ready line `READY_PREFIX`, `installOutputRedaction`, `confineModuleResolution` with its `_resolveFilename` check `resolvedOutside` and, where Node has `module.registerHooks`, `syncConfinementHook`, otherwise the ESM hook `esmConfinementHook`, `announceWhenListening` (which, with `BJCP_TLS_DIR`, also starts the HTTPS front, a `tls.Server` handing sockets to Next's server on `LOCAL_HOST`), `bundledEngine`, `addonsAllowed`, `hostBindable` with its interface check (`os.networkInterfaces()`) and probe `listenError`, `tlsDirProblem`, the start-time database check `databaseFileProblem` (a fast path) and the one right after SQLite opens the file, `openedDatabaseProblem` (passed to the bootstrap as `checkOpened`), `bundleDataProblem` over the bundle's data files (exit 25 `EXIT_CODES.dataInBundle`), `servedKeyFiles` over the keys and links in the folders Next serves without login `SERVED_DIRS`, `portAvailable`). The entry reads `DATABASE_URL`/`PORT`/`HOSTNAME`/`BJCP_TLS_DIR`/`BJCP_LOCAL_PORT` (`src/lib/standalone/server-env.ts`: `parseServerEnv` with `parseTlsSettings` and the refused `STOP_DISABLING_VARIABLES`, `BUNDLE`, `pickQueryEngine`, `envFilesIn`, the query check `NUMERIC_PARAMS`/`SOCKET_TIMEOUT_MAX`, the build's `checkBundle` (`stripEnvFiles`, `dataFilesIn`, `keyFilesIn`, `symlinksIn`) and its Node flag `requireModuleFlag`, and `dataHeaderFilesIn` with `startsWithDataHeader`, which only the entry uses; host and port parsing in `src/lib/host/address.ts`, shared with `npm run host` except `isBindAddress` and its `isMulticastOrBroadcast`, `isIpv6LinkLocal` and `isMappedIpv4Wildcard` (each checks a zone-stripped value, `withoutZone`), which only the entry uses), makes or reuses the HTTPS certificate (`src/lib/standalone/tls.ts`: `ensureCertificate` with its folder checks `unsafeAncestor` and `lockFolder`, `certificateProblem`, `generateCertificate`, `mustCoverAddresses`, exit 24 `EXIT_CODES.tls`), redacts its own output (`src/lib/host/redact-output.ts`), migrates, seeds and VACUUMs (`src/lib/standalone/bootstrap.ts`, `bootstrapDatabase`, which also prunes old backups; the VACUUM since #93), then starts Next's `server.js` in-process. The desktop app (#61) forks it
- `scripts/caller-check.mjs` (#71) — the README caller check: plain ESM run as `<that node> scripts/caller-check.mjs`; runs `src/lib/standalone/entry.test.ts` of its own checkout (found from `import.meta.url`) in a vitest child of the same executable, and passes (exit 0 and a line naming the Node, Electron and binary) only when vitest exits 0 and every test passed with none skipped and none registered as expected to fail (`fails`, which vitest reports as passed). It runs whenever loaded; the verdict on vitest's JSON report is `reportProblem` in `scripts/caller-check-report.mjs`, and on the `fails` tests its reporter (`scripts/caller-check-reporter.mjs`) lists, `invertedProblem` beside it. That file skips only by LAN and by Node version: tests that need an operating system, file system or user live in `src/lib/standalone/entry-tls-folder.test.ts`, and `scripts/caller-check.test.ts` fails on any other `runIf`/`skipIf`/`skip`, or a `fails`, in it, in the spellings it knows (#85; a text check, so a determined rename gets past it). Under Electron 45.8.0's Node (24.24.0) it passes with none skipped on Linux, macOS arm64, macOS x64 and Windows x64 (public run 50038654258 at ee409d8; PR #91 fixed the HTTPS tests that failed there at first, `gotchas/electron.md`); no CI job runs it under a plain Node on Windows or Linux (#98, 2026-12-22)
- `desktop/` (#81) — the Electron shell, its own package (Electron 45.8.0 pinned, electron-builder 26.18.0, its own lockfile and gate; `desktop/README.md`). `src/main.ts` is the only file importing Electron: one instance, userData and Chromium's `sessionData` (`paths.ts`: `userDataFolder`, `appPaths`, `prepareFolders`, `timeMachineExclusions`, `removeEarlierCookies`), the window and its navigation and permission handlers, the menu, backup, 정보 and the quit sequence. The rest of `src/` is Electron-free and unit-tested: the fork (`server-env.ts`: `buildServerEnv`, the D2a flags `serverExecArgv`, `serverForkOptions`), the ready line (`ready.ts`: `parseReadyLine`), the lifecycle (`supervisor.ts`: `ServerSupervisor`, the README stop contract), exit dialogs (`exit-dialog.ts`: `exitOutcome`, `LOG_MAY_HOLD_MEMBER_DATA`), D4 ports (`ports.ts`), `settings.ts`, `navigation.ts` (`navigationDecision`, `isLoopbackHost`, `permissionAllowed`), `pages.ts` (`windowPreferences`), `log.ts` (`homeRedactor`), what the window shows, the renderer crash recovery and 다시 불러오기 (`recovery.ts`: `WindowPages`, which `main.ts` calls once per event, `pageToShow`, `RendererCrashes`, #112), `backup.ts`, where a backup may go (`backup-target.ts`: `protectedFolders`, `backupTargetRefusal`, `cloudSyncService`, over `folder-check.ts`'s `folderInside`, #111), `menu.ts`; `smoke.ts` runs the CI smoke inside the app when `BEER_MOCK_JUDGE_SMOKE_DIR` is set (`smoke-dir.ts`: `smokeDirFrom`, and `smokeDirProblem`, which refuses the real app folder). `scripts/`: `build-main.ts` (esbuild), `dist.ts` (`npm run desktop:dist -- --arch`, `builderConfig` with the fuses, `afterPack` copying `dist/server` into Resources/server with the checks in `pack-check.ts`), `third-party-notices.ts` (D9, fail-closed; rules in `notices-lib.ts`), `make-icon.ts`. `smoke/`: the runner drivers (`packaged-server.mjs`, `run-app.mjs`, `all-passed.mjs`)
- `src/test/` — real-SQLite test harness (`createTestDb()`, see `knowledge/invariants/db.md`), room and sheet fixtures (`rooms.ts`: `makeRoom`, `makeSheet`, `roomSnapshot`), per-call DB overrides (`db-overrides.ts`), and the fakes and real-socket helpers the two entry test files share (`standalone-entry.ts`: `fakeBundle`, `harness`, `startHttps`, #85; `withIpc`, a fake IPC channel that delivers its close as Node does, #80)
- `prisma/schema.prisma` — data model (SQLite via `DATABASE_URL`, see `.env.example`); migrations in `prisma/migrations/`
- `src/generated/prisma/` — generated Prisma client (git-ignored; never edit)

## Security model

Accounts are username/password with server-side sessions (see `knowledge/invariants/auth.md`).

Authorization is enforced server-side, in server actions and route handlers, never only in the UI. Every check starts from `getCurrentUser()`. The acting user comes only from the session; resource ids from the URL or form are re-resolved on the server to their room before the access check.

Rooms (#11–#14): who may read or change what, in which room and entry status, is defined in `knowledge/invariants/rooms.md`. That file is the single source for visibility (blind phase, CLOSED and TERMINATED rooms, derived values, no head exemption), the role-plus-status guard table, the `/join` and `/history` exceptions, invite join, input bounds and account-deletion room cleanup. Don't restate those rules here; read the file.

All user-generated text is rendered escaped (no raw HTML).

- Named sensitive flows: account deletion (including room cleanup; rule in `knowledge/invariants/rooms.md`), login return-to redirect (rule in `knowledge/invariants/auth.md`), invite join, scoresheet visibility (blind phase), sheet submit/revise, and head-judge-only transitions (start, finalize, close, terminate). The double-execution and room-status guards are defined in `knowledge/invariants/rooms.md`.
- CLOSED-room writes and the `Room.version` rule: see `knowledge/invariants/rooms.md` (Authorization, Visibility, and "Which writes bump `Room.version`" under Sheet integrity and input bounds).

## Risk classes

- `auth`: paths [src/lib/auth/**, src/app/actions/auth.ts, src/app/login/**, src/app/signup/**, src/app/account/**, src/app/privacy/**, src/app/_components/account-deletion-notice.tsx, src/lib/rooms/account-deletion.ts, src/lib/vacuum.ts (the VACUUM after an account deletion and at every start, #93), src/lib/migrations/backups.ts (pre-migration copies of every account, #60), src/lib/standalone/tls.ts (the LAN HTTPS key and certificate, #74), src/middleware.ts, src/proxy.ts], keywords [hashPassword, verifyPassword, passwordSchema, signupSchema, adultAttestedAt, oauth, createSession, rotateSession, BJCP_LAN_HTTP, BJCP_TLS_DIR, announceWhenListening, insecureOriginOverTls, tlsDirProblem, databaseFileProblem, openedDatabaseProblem, checkOpened, servedKeyFiles, bundleDataProblem, dataHeaderFilesIn, sessionCookieSecure, safeReturnTo, next=, deleteAccount, deleteUserAccount, secure_delete, vacuumDatabase, KEPT_ROOM_TEXT, pruneBackups, onDelete, SetNull, 탈퇴] → code-reviewers 3, security yes, compliance yes, tests-required yes
- `rooms`: paths [scripts/host.ts, scripts/server-entry.ts, scripts/build-standalone.ts, scripts/caller-check.mjs, scripts/caller-check-report.mjs, scripts/caller-check-reporter.mjs, scripts/caller-check.test.ts, src/test/standalone-entry.ts (the fakes and real-socket helpers the caller-checked entry tests use, #85), .tool-versions (the gate's Node, which decides whether the real-loader confinement tests run, #71), next.config.ts (the standalone build's output, tracing and image settings), src/lib/standalone/** (the standalone entry's bind address, `.env` refusal, redaction, module confinement and engine pin, #60), src/lib/host/**, src/lib/request-origin.ts, src/lib/qr.ts, src/app/_components/qr-code.tsx, src/lib/rooms/**, src/lib/judging/**, src/app/rooms/**, src/app/join/**, src/app/history/**, src/app/api/rooms/**, src/app/api/history/**, src/app/actions/rooms.ts, src/app/actions/judging.ts, src/app/actions/history.ts, src/app/page.tsx (the viewer's LOBBY/JUDGING rooms, `listMyRooms`)], keywords [headUserId, inviteCode, joinRoom, requireParticipant, requireHead, findParticipant, lockRoom, getRoomView, maybeReveal, saveDraft, submitSheet, reviseSheet, ScoresheetRevision, finalizeEntry, consensusScore, closeRoom, terminateRoom] → code-reviewers 2, security yes, compliance no, tests-required yes
- `schema`: paths [prisma/**, src/lib/db.ts, src/lib/tx-options.ts (WRITE_TX_OPTIONS, PR #37), src/lib/database-url.ts (the URL resolution and the SQLite `connection_limit` pin, PR #26), src/lib/migrations/** (the runtime migrator, #60), src/lib/standalone/bootstrap.ts, src/test/sqlite.ts], keywords [—] → code-reviewers 2, security no, compliance no, tests-required no
- `ugc`: paths [src/lib/text.ts], keywords [consensusSummary, cleanUserText, dangerouslySetInnerHTML, markdown, upload] → code-reviewers 2, security yes, compliance no, tests-required yes
- `bjcp-content`: paths [src/lib/judging/guide.ts, src/lib/styles/**, src/app/styles/**, prisma/seed*], keywords [style guideline, style description, scoring guide, band label, flaw] → code-reviewers 2, security no, compliance yes, tests-required no
- `desktop`: paths [desktop/** (the Electron shell: the server's env and Node flags, the stop, window security, packaging, fuses and notices, #81), .github/workflows/desktop.yml (where every Electron run happens)], keywords [buildServerEnv, serverExecArgv, serverForkOptions, ServerSupervisor, navigationDecision, permissionAllowed, electronFuses, BEER_MOCK_JUDGE_SMOKE_DIR, prepareFolders] → code-reviewers 2, security yes, compliance yes, tests-required yes

When security-relevant test code moves to a new file (a shared fake or helper), add that file to the class's paths in the same PR: otherwise a small edit there alone gets the light tier and no security review (PR #86 round 1).

Keyword matching is a case-insensitive substring match on the diff, so keywords must be specific identifiers: check each one with `grep -ril <kw> src` before adding it, and keep it only if it matches just the code it is meant to catch. That is why `login`, `session`, `signup`, `password`, `returnTo`, `redirect`, `BJCP`, `scoresheet` and `descriptor` are deliberately absent: they match imports, nav links, `BJCP_2021_STYLES` or the `Scoresheet` model in almost every diff. The paths carry those areas instead. A `schema` diff that touches `onDelete`/`SetNull`, `headUserId` or `inviteCode` also matches `auth` or `rooms`, so it gets security review.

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
- Existing features: explore `src/app/`, `src/lib/styles/`, `src/lib/rooms/` (rooms, invites, start/terminate, reveal, #11–#12) and `src/lib/judging/` (scoresheets, revisions, spread, #12; consensus and ranking, #13); `/history` lists your own sheets (#14).
- Domain knowledge: `.claude/pm/knowledge/domain/`.
