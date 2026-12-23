# Decisions (ADR log)

Active decisions, dated, newest last. Each entry is condensed to its rule, its
reason, the options it rejected, its accepted risks and trade-offs, its open
legal-check items and its duties ("#N must …") (#114); measurements and
history go in the archive's "Full records". The full record of every entry, with
its measurements, review history and annotations, is in `decisions-archive.md`
under the same heading. **Supersede, then archive**: a reversed decision gets a
new entry pointing at the one it supersedes, and the old entry's text moves to
the archive. Read the relevant entry before changing an area with a recorded
decision; don't silently undo a trade-off.

## 2026-10-18 Stack: Next.js + Prisma (SQLite) + Vitest
Next.js 15 App Router, TypeScript, Tailwind, Prisma 6 on SQLite and Vitest, with Node pinned in `.tool-versions`. "Local-first" means local-development SQLite, not on-device storage. A hosted DB later means a Prisma provider switch and a migration review.

## 2026-10-18 BJCP-style, not BJCP-branded
Only the scoring structure and the freely usable style data are used, with our own form wording and layout and links to bjcp.org for full descriptions. Never brand as BJCP or imply endorsement (`domain/bjcp-licensing.md`). Monetization needs BJCP contact first.

## 2026-10-18 Login rate limiting deferred
Login has no per-IP or per-account throttling (#5), and every attempt costs one scrypt, so floods are a brute-force and CPU vector. Don't expose a deployment publicly before #5.

## 2026-10-18 Username existence is not secret
Sign-up says a username is taken, so usernames can be enumerated. Login's generic error and dummy-hash timing are defence in depth only. Don't build features that assume usernames are secret.

## 2026-10-19 Two DB-access patterns, scoped
Lib functions tested against real SQLite (anything using `$queryRaw`) take an injected `Db` (`Pick<PrismaClient, …>`, never the *Unsafe APIs). Request-scoped helpers and server actions use the `@/lib/db` singleton, mocked in tests. A helper that grows raw SQL moves to the injected pattern (`invariants/db.md`).

## 2026-10-19 Product pivot: beer catalog removed; style reference kept for scoresheets
There is no beer database. PR #7 dropped the `Beer` model and catalog and kept only the BJCP 2021 style reference (`Style`, its seed, `/styles`) for scoresheets.

## 2026-10-19 Form-state contract is per-field, via `src/lib/form.ts`
Every `useActionState` form returns `FormState<V, Echo>`: `fieldErrors` per field (`formErrorsFrom`), a form-level `error`, and `values` echoed through `echoValues` (named keys only, clamped, never a password). `FormAlert` announces a summary. Login is the exception: one generic `error` and no `fieldErrors`. New forms define a `<Form>State` beside their schema and render errors through the `form-ui.tsx` fields. Those fields cover select, textarea and checkbox as well as text.

## 2026-10-19 Pivot: beer reviews → BJCP judging practice (overall ADR)
The product is BJCP-style judging practice, alone or in a group. Rooms refresh by polling, with no websockets. The room's creator is its head judge. Judges score blind. After the reveal, a spread over 7 points shows a warning, judges may revise their sheets, and the head finalizes each entry with a consensus. Solo rooms have no consensus. A room is one flight, ranked at the end. Judging content requires login; `/styles` stays public.

## 2026-10-19 Rooms model: no leave/remove or forced reveal; head can terminate (human decision)
A room has no leaving, no removal, no forced reveal and no ABANDONED status. An entry is revealed only when every participant has submitted. The head may `terminateRoom` from LOBBY or JUDGING. A terminated room is final and read-only, and each participant sees only their own sheets. Sheet, entry-status and consensus writes need JUDGING, and entry edits are LOBBY-only. On account deletion, a headed room with no other participant is deleted and other headed rooms become TERMINATED. A judge's participations cascade, and `maybeReveal` re-runs (`invariants/rooms/`).

## 2026-10-19 Overall Impression is treated as permission-tier
Show style names and numbers only. A translation or adaptation of Overall Impression is permission-tier, so ask the BJCP Communications Director before adding it in any form (`domain/bjcp-licensing.md`).

## 2026-10-19 A deleted head's room text is kept, with a no-personal-info hint
When a head deletes their account, the free text of rooms that survive (title, entry labels and notes, consensus summaries) stays, shown under "탈퇴한 사용자". No copy of the head's name or id is kept, and `headUserId` is set to null. These fields carry a "don't enter personal information" hint. The deletion confirmation and `/privacy` disclose what is kept.

## 2026-10-19 D4: invite codes are stored in plaintext
`Room.inviteCode` is stored in plaintext so the head can see it again. The code only lets someone join a LOBBY room, is cleared at start, terminate and head deletion, can be regenerated or disabled, and holds 50 random bits. This is a deliberate exception, not a precedent for other tokens. The code is a bearer secret: app code never logs it, the join and auth pages send `Referrer-Policy: same-origin`, and `npm run host` redacts it from `next dev`'s log. A deployment's access logs still record the path.

## 2026-10-19 D5: joining and entry edits are LOBBY-only
`joinRoom` and the entry actions require LOBBY, checked by a conditional write (`lockRoom`). So the judges who must submit are fixed at start and can only shrink. A late judge needs a new room. A judge who never submits blocks the room until the head terminates it.

## 2026-10-19 /join preview: title, head name and a full flag only
The preview shows the title, the head's name, and either the join button or "방이 가득 찼습니다". It never shows a count or participant names (`getInvitePreview` returns `full`).

## 2026-10-19 A user may head at most 20 unfinished rooms
`createRoom` refuses a 21st LOBBY or JUDGING room for one head, counted in the creating transaction, so account deletion's terminate step stays bounded. Finished headed rooms are not bounded by this cap (#24).

## 2026-10-19 The blind-phase submit count is observable through `version` (accepted)
`submitSheet` bumps `Room.version`, so a poller can count blind-phase submits. This is accepted, since who submitted and every score stay hidden. Don't add per-judge submit indicators without a new decision.

## 2026-10-19 At most 20 revisions per scoresheet
A sheet holds at most 20 revisions, the blind submission included (`MAX_REVISIONS`). A 21st revise is refused and writes nothing.

## 2026-10-19 Band-label wording
No band label may be a direct Korean equivalent of an official BJCP band name. Labels say what the score means for a judge or brewer, and the numeric ranges stay. `BAND_LABEL` is pinned literally in `guide.test.ts`.

## 2026-10-19 The out-of-range consensus warning asks for one confirmation (implementer)
When a consensus falls outside the judges' range, `finalizeEntry` writes nothing the first time and returns the warning with a key (`score@min-max`). A repost with that key finalizes. A changed score or range warns again. The warning never blocks and is never stored.

## 2026-10-19 Stay a multi-user web app; no on-device app (human decision)
Rejected: an on-device app with local storage, since collecting several judges' sheets in one room needs a shared web room. Rooms, the blind reveal and consensus stay server-side. Don't propose local-only storage in place of rooms.

## 2026-10-20 History export and import: implementer deviations from the #36 brief
History export and import follow the #36 brief: snapshot tables, an export built on `getRoomView`, a strict versioned zod file plus a CSV, an idempotent all-or-nothing import, and accept-and-label on a username mismatch. Deviations kept from the brief:
- The instance id is seeded by the migration, so the export GET writes nothing.
- Busy errors say the input isn't kept (`BUSY_RETRY_ACTION_MESSAGE`).
- A file's `closedAt` is `closedAt` or `terminatedAt`.
- Descriptors are allowlisted keys.
- Archived rows order by `sortAt` and render by `ordinal`.

One imported session can't be deleted short of deleting the account. For the caps see "Per-user archive row bound", and for errors "Export paging".

## 2026-10-20 Export paging (PM decision, PR #37)
Never lock a user out of their history. The export returns one page, the newest sessions that fit every per-file cap, plus a `next` cursor (`?before=`), and `/history/export` links the pages. The CSV pages the same way. Every page link carries an `asOf` snapshot. Dedupe is per session, so pages import in any order, and a live room wins over its own archive. A session too big for any file gets a 413 page with a skip link. A malformed cursor is a 400, and `EXPORT_INVALID` is a 500.

## 2026-10-20 Per-user archive row bound (PM decision, PR #37)
One user's archive is bounded in rows, counted inside the import transaction: 200 sessions, 10,000 sheets, 50,000 revisions and 50,000 critiques (`MAX_ARCHIVED_*`), plus the per-session byte bound of "History file v2". At the full bound, deletion took about 1–2.3 s on an idle machine. It runs in `DELETION_TX_OPTIONS` (30 s), and `account-deletion.test.ts` deletes the full bound in the real transaction, the only check that the cascade fits. Only the importer can fill an archive, so the cost falls on their own deletion. A batch pre-delete was rejected, because it would split the one-transaction deletion.

## 2026-10-20 The v1 file limits are frozen (implementer, PR #37)
v1's limits and descriptor keys are literals (`V1_*`), and tests pin them against the live constants. The mappers read descriptors against `V1_DESCRIPTOR_KEYS`. Raising a cap past v1 is a format change: `parseHistoryFile` dispatches through `HISTORY_READERS`, so a version bump adds a reader and a schema and keeps v1's.

## 2026-10-20 Export is within the disclosed purpose (working assumption, pending legal check)
This is a working assumption, not a final decision. Giving a participant a file of what they were already shown, critiques included, is within the disclosed purpose. It is not third-party provision under PIPA Art. 17. The human confirms this in the pre-launch legal check, together with whether existing members need notice.

## 2026-10-24 LAN hosting runs `next dev`, with no Origin config (implementer, #40)
`npm run host` runs `next dev -H 0.0.0.0` over plain HTTP, with no `allowedOrigins` and no `allowedDevOrigins`, since a phone's `Origin` equals its `Host`. Dev mode exposes Next's dev endpoints, and plain HTTP carries passwords in cleartext, so host only on a trusted network, as the README and the startup banner say. The printed LAN URL reaches the app as `BJCP_LAN_ORIGIN` for invite QRs. Production cookie security is unchanged unless `BJCP_LAN_HTTP=1` is set.

## 2026-10-24 Invite QR codes are encoded locally with `qrcode` (implementer, #40)
The `qrcode` package, which makes no network requests, encodes QR codes as our own server-rendered SVG path (`src/lib/qr.ts`). Never use an external QR service. The join URL's origin is the request's own (`requestOrigin`), and a loopback origin is swapped for `BJCP_LAN_ORIGIN` (`inviteOrigin`). `requestOrigin` trusts `Host` and `X-Forwarded-Host`, which is safe only because the page is private and `no-store`. Behind a TLS proxy that doesn't set `x-forwarded-proto`, join URLs would say `http://`.

## 2026-12-07 Critiques: implementer deviations from the #43 brief
Critiques follow the #43 brief: `SheetCritique`, one `saveCritique` guarded by `lockRoom(tx, roomId, [JUDGING, CLOSED], …)`, and `canViewCritiques`. Deviations kept from the brief:
- `canViewCritiques` is an allowlist (a JUDGING or CLOSED room, a FINALIZED entry), so a new status fails closed.
- The submitted-sheet check is in the lock's where clause.
- An empty or unchanged save writes nothing.
- The loader also requires the author to be a participant in the sheet's room.
- A deleted user's critiques cascade with their Participant rows.

## 2026-12-07 Critique saves don't bump `Room.version` (PM decision, PR #45)
`saveCritique` calls `lockRoom(…, { bumpVersion: false })` and refuses an unchanged save, so repeated saves can't refresh every participant's pages. The rule: a write that any participant can repeat without limit while the room is JUDGING or CLOSED must not bump `Room.version`, or it must refuse a no-change save and be capped. The head's LOBBY edits bump on purpose (`invariants/rooms/sheets.md`).

## 2026-12-08 History file v2: critiques (PM brief, #47)
The history file carries every critique the exporter could see: a CLOSED room, a FINALIZED entry, submitted visible sheets. TERMINATED rooms carry none. Version 2 is v1 plus `critiquesAsOf` and `sheet.critiques`, and the frozen v1 reader stays.
- Re-importing a newer CLOSED copy refreshes the critiques on shared sheets and nothing else. It recomputes `isMine` against the archive's own exporter.
- Download links carry `until`, and the route answers 409 rather than a shorter file.
- Every session the import writes or refreshes must re-export within one file (`exportBytes`, `critiqueBytes`, `SESSION_MAX_BYTES`), or the whole import is refused. A legacy row already over that size is skipped on refresh.
- A file whose `critiquesAsOf` is over 24 h ahead of this server's clock is refused (`clockAhead`). There is no `critiquesAsOf ≤ exportedAt` rule.
- A stored session the file schema refuses costs only that session: a 422 with a skip link.

Accepted by design: another participant's crafted file can replace the critiques in the importer's archive, and critiques can push a live room past 3 MB.

## 2026-12-11 Opt-in non-Secure session cookie for plain-HTTP LAN (#59)
One env flag, `BJCP_LAN_HTTP`, is read at runtime. A production build drops `Secure` from the session cookie only when the flag is exactly `"1"`, and nothing else changes. Rejected: deriving `Secure` from the request's scheme, because a missing proxy header would downgrade a real deployment; and a truthy parse. Set the flag only when serving `npm start` or the bundle by hand over plain HTTP on a trusted LAN. The desktop app serves HTTPS instead, and the entry refuses the flag together with `BJCP_TLS_DIR` (exit 20). #5's `__Host-` prefix must follow `sessionCookieSecure()`, not `NODE_ENV` (`invariants/auth/sessions-and-login.md` "Session cookie flags").

## 2026-12-11 /privacy names the person who runs the instance as its operator and contact (#59, pending legal check)
§8 says each running copy is operated separately. Members' data stays in that computer's database and goes to neither the developer nor third parties. The operator, privacy officer and contact is the person who runs the instance. No contact channel and no person is named (#65). Open for the pre-launch legal check:
- whether a hobby host is a 개인정보처리자 owing the Art. 30/31 details;
- whether the developer needs a role on the page; a developer-run public instance needs the operator's name and a private contact on /privacy (#65), and a request made on a public channel is followed by identity verification;
- whether self-signed LAN TLS meets 안전성 확보조치 기준 Art. 7(1) (Art. 58(3) lifts only Art. 15, 30, 30-3 and 31; `domain/pipa.md`);
- whether the contact change needs advance notice.

## 2026-12-11 Standalone bundle and runtime migrator: implementer details (#60)
The runtime migrator runs SQL through the bundled Prisma engine: `$queryRawUnsafe` per statement, split by a port of `sqlite3_complete()`. It runs one transaction per migration, with foreign keys off around it and `PRAGMA foreign_key_check` before commit, so a failed migration leaves nothing behind and the next start retries it. Migrations match by name, as in `migrate deploy`. `createTestDb()` uses the same splitter (`invariants/db.md`). Next runs in the entry's own process, so invite-code redaction is in-process (`redactStreamWrites`), and the caller still pipes the output through `pipeRedacted`.

## 2026-12-11 Pre-migration backup retention (#60, PR #66 round 1; PM decision)
A pre-migration copy holds every member's rows, so its lifetime is bounded in code. At most the newest complete copy is kept, and it is deleted at the first start 14 days or more after the time in its name (`BACKUP_MAX_AGE_DAYS`, `BACKUP_KEEP`). Pruning runs at every start before migrating, and again after a start that made a copy.
- A copy is written as `.partial` and renamed only when complete, and nothing migrates without one.
- This start's own copy is never pruned. It is deleted when nothing changed.
- A stamp more than a day ahead counts as expired.
- Deletes are best effort and never refuse a start (`src/lib/migrations/backups.ts`, README "Backup").

The 14-day period is open for the pre-launch legal check. Rejected: pruning only after a successful migration, which never fires on an up-to-date database; and picking the newest copy without the `.partial` rename, so a truncated copy could push out the last good one.

## 2026-12-11 Standalone entry contract and refusals (#60, PR #66 round 1)
The entry's steps live in `runServerEntry(deps)` and their binding to a process in `runEntryProcess(proc, io)`. The script is a single call. Exit codes are per class (the README table, `EXIT_CODES`): 20 config, 21 database refused, 22 database busy, 23 port in use, 24 TLS folder or keys and links in a served folder, 25 a data file in the bundle, 1 crash. Readiness is a `BJCP_SERVER_READY {…}` line on stdout. The entry:
- writes the validated `DATABASE_URL` back;
- accepts only IP literals and `localhost` as `HOSTNAME`, refusing zones, link-local, multicast, broadcast, the IPv4-mapped `0.0.0.0` and any address no interface has;
- pins the bundle's query engine;
- confines module lookup to the bundle, with `registerHooks` where Node has it and `module.register` otherwise;
- sets umask 0077;
- needs Node 20.6 or later.

Rejected: polling the port (a race with another listener) and parsing Next's "Ready in" line (no stable format) for readiness. Left accepted: fec0::/10, fc00::/7 and `::` as `HOSTNAME`. Known gap: on a host without IPv6 sockets the port check's `::1` probe counts EAFNOSUPPORT as busy, so every start exits 23 until #42 item 3 (`probePort` in `src/lib/host/lan.ts`).

The caller starts it with a minimal environment (README "Contract for callers"). On a Node that loads ES modules by `require()` but lacks `registerHooks`, the caller also passes `--no-experimental-require-module`. The caller pipes the output through `pipeRedacted`. The desktop app passes `BJCP_TLS_DIR` and `BJCP_LOCAL_PORT=0`, and never `BJCP_LAN_HTTP`. #82 must set `BJCP_LAN_ORIGIN=https://<HOSTNAME>:<PORT>` only while sharing is on, with `HOSTNAME` that same LAN IPv4, must show `tls.sha256`, and must restart the entry when the advertised LAN address changes (README "Serving HTTPS on the LAN").

## 2026-12-15 LAN over HTTPS with a per-install self-signed certificate (#74; human decision 2026-12-11)
The human chose HTTPS with a certificate made per install. The rejected options were plain HTTP with a legal sign-off, and a QR join with no password. Every phone shows a certificate warning, and it comes back. TLS ends in the standalone entry: a `tls.Server` on `HOSTNAME:PORT` hands decrypted sockets to Next's own server. Next listens on `127.0.0.1:<BJCP_LOCAL_PORT>`, the only plain HTTP, which the host's window loads, and the cookie stays `Secure`.
- The certificate is ECDSA P-256, valid 397 days, with SANs for the served and loopback addresses. It is renewed with under 30 days left or when an address is missing.
- The key stays in `BJCP_TLS_DIR` (folder 0700, key 0600) and is never logged, exported or backed up.
- The fingerprint goes in the ready line.

Rejected designs: Next's `selfSignedCertificate`, a swapped-in `https.Server`, a raw TLS pipe or an HTTPS proxy; TLS only off loopback; RSA 2048. Accepted risk: a LAN attacker's certificate gets the same warning, so the README and /privacy ask people to compare the fingerprint; a copied key lets its holder impersonate the host to phones that accepted it. Whether tap-through TLS meets Art. 7(1) is open for the legal check.

## 2026-12-15 HTTPS entry: implementer details beyond the #74 brief
With `BJCP_TLS_DIR` set:
- `BJCP_LAN_ORIGIN` must be `https://<an address the TLS listener answers on>:<PORT>`.
- The folder may not overlap the bundle, by identity or by text. **Folders others can change**: it must be a real folder the user owns, with no ancestor another user can change.
- notBefore is backdated by a day.
- A failed TLS listen, or `ELOCALPORT`, closes Next and exits 1.
- A handshake times out at 10 s. A non-GET request over TLS with a non-https `Origin` gets a 403. A stop destroys what is left after 10 s.
- Two starts take turns on a `.lock`.

Before Next starts, key files and links in a served folder are refused (24), after the data check (25). `checkBundle` refuses key files and their `.partial` temp files.

## 2026-12-15 `@peculiar/x509` and `reflect-metadata` for the certificate (#74)
`@peculiar/x509` ^3.1.0 (MIT) builds the certificate and needs `reflect-metadata` (Apache-2.0) imported first. esbuild bundles both into `server-entry.js`. Licence notices are owed for every package in the shipped bundle, not only these: `THIRD_PARTY_NOTICES`, with the full texts and NOTICE files.

## 2026-12-15 A Node that blocks native addons is refused with exit 20, before any folder (#75)
Before creating anything, the entry asks `process.dlopen` to load a file that can't exist (`addonsAllowed`). ERR_DLOPEN_DISABLED is a config refusal (20) that names `--allow-addons`, or says to drop `--no-addons`. Rejected: exit 21, which blames the database and leaves a folder behind; and `process.permission.has("addon")`, which is false even when the grant is given.

## 2026-12-16 The entry stops on a closed IPC channel through an in-process SIGTERM (#80)
On Windows, `kill()` can't ask a process to drain. So when the entry has an IPC channel, `disconnect` (the shell's `child.disconnect()`, or the shell's death) is a stop request: `stopOnDisconnect` calls `process.emit("SIGTERM", "SIGTERM")` once, which runs Next's own cleanup on every OS.
- Each checkpoint awaits one turn of the loop (`settled`).
- A SIGTERM or SIGINT before the ready line is the same stop request.
- An entry that ends without Next exits from `beforeExit`.
- If Next ever stops registering its handler, a stop finds no listener and the entry exits 1 rather than leave an orphaned server.
- `NEXT_MANUAL_SIG_HANDLE`, `NEXT_CPU_PROF` and `__NEXT_PRIVATE_CPU_PROFILE` are refused (20).
- On Windows the server is not detached, so it ends when the shell crashes (the job object), possibly mid-drain. It stays non-detached so that it never outlives the shell.

Rejected: `process.kill(process.pid)`, a bare `process.exit`, and a "stop" IPC message.

## 2026-12-17 The database stays out of the bundle and `BJCP_TLS_DIR`, and the served folders are checked without TLS too (#87, #88)
A database file in or below the bundle or `BJCP_TLS_DIR` is refused twice. The first check runs before anything is written, by path, identity and links (`databaseFileProblem`, 20). The second is the real boundary: right after the first open, it checks the file SQLite actually opened and its backup folder (`openedDatabaseProblem`, 21). The served-folder checks run with or without TLS. Remedies never delete data: a remedy that removes a link removes only the link, and the server folder is moved aside, never deleted. Move remedies name the real file, its `-journal`, `-wal` and `-shm` files, and its backups. Trade-offs: a file with a data header elsewhere in the bundle under another name isn't seen; a refusal after the open leaves an empty file in the refused folder; and on a Windows volume that bypasses the Volume Mount Manager (ImDisk RAM disks) the post-open check refuses every start with 21.

## 2026-12-17 One exit code, one remedy: a data file in the bundle gets exit 25 (PR #92 round 2)
A remedy that deletes something never shares an exit code with one that must not delete. 25 (`bundleDataProblem`) moves a data file out of the bundle, and it is checked before 24, whose remedies may delete a key, a link or `BJCP_TLS_DIR`. A refusal before 25's check has the server folder moved aside first, never deleted or reinstalled over: 20's engine, addons and confinement refusals, and 21's newer-database refusal. These are rules for the messages' wording, kept by the messages' tests (`invariants/auth/standalone-refusals.md`). The `.env*` refusal says to move the file. Trade-off: a folder in the bundle the check can't read gets 25 even with no data in it, since that can't be ruled out.

## 2026-12-17 Desktop shell: Electron 45.8.0 pinned exactly, electron-builder 26.18.0, in its own package (#81)
`desktop/` is its own npm package with its own lockfile, with `electron` 45.8.0 and `electron-builder` 26.18.0 pinned exactly. The root gate skips it, and it has a gate of its own. Every Electron bump reruns the caller check under the new binary on the runners before it ships. The main process imports repo code through the `@/` alias, bundled by esbuild.

## 2026-12-17 The server is the app's own binary in RUN_AS_NODE mode, forked; fuses (#81)
The main process forks `Resources/server/server-entry.js` with `ELECTRON_RUN_AS_NODE=1` and an environment built from nothing (`buildServerEnv`), so `NODE_OPTIONS`, `BJCP_LAN_HTTP` and `NEXT_*` never reach it. Fuses:
- RunAsNode on;
- NODE_OPTIONS, `--inspect` and file:// privileges off;
- asar integrity and only-load-from-asar on (they cover `app.asar` only);
- cookie encryption off, since on macOS an ad-hoc signature changes its Keychain key with every build.

Accepted: with RunAsNode on, anyone who can start the app's binary with an environment of their choosing gets a Node, as with any installed Node. A copy of Chromium's plain-text cookie is a working login, so session data lives in `session-data/`, excluded from Time Machine; other backup tools, and a Windows backup of `%LOCALAPPDATA%`, can still copy it. mac-arm64 is signed ad hoc again after the fuses are flipped.

## 2026-12-17 The server's permission model: read all, write data/ and tls/, addons, no worker (#81, D2a)
The server runs with `--permission --allow-fs-read=* --allow-fs-write=<data> --allow-fs-write=<tls> --allow-addons`, with no `--allow-worker` and no `--allow-child-process`. A write grant covers a folder's contents only if the folder exists at start, so the shell makes `data/` and `tls/` (0700) before every fork. Runs on all three runners saw no ERR_ACCESS_DENIED.

## 2026-12-17 Installers per arch on native runners; no universal build (#81)
`desktop:dist` builds only this computer's arch, and `afterPack` refuses an engine built for another CPU. CI builds `BeerMockJudge-mac-arm64.dmg` on `macos-15`, `BeerMockJudge-mac-x64.dmg` on `macos-15-intel` (offered by GitHub until August 2027), and `BeerMockJudge-win-x64.exe` (per-user NSIS). The floor is macOS 13 and Windows 10 x64. There is no Windows arm64 or Linux installer. The x64 dmg needs a new plan (#62) before 2027.

## 2026-12-17 Signing is optional and read from the environment (#81)
With neither `CSC_LINK` nor `CSC_NAME` set, macOS builds are ad-hoc signed and Windows builds are unsigned. With either set, electron-builder signs, with the hardened runtime and a JIT-only entitlement. Gatekeeper and SmartScreen warn until #62 signs the builds. `desktop.yml` sets `CSC_FOR_PULL_REQUEST=true` only to keep the ad-hoc signature on PR builds.

## 2026-12-17 Electron runs happen only on GitHub Actions runners (#81)
Locally, agents run only the desktop esbuild build, lint, typecheck and the Electron-free unit tests (`npm --prefix desktop ci --ignore-scripts`). Every Electron run is in `.github/workflows/desktop.yml`, which has no secrets. Runner minutes are kept low: pushes run Linux only, and the package matrix runs only with the `desktop:package` label (mac-x64 only with `desktop:package-full`), once per address round and never as a blind re-run. The in-app smoke is a hook in the shipped app (`BEER_MOCK_JUDGE_SMOKE_DIR`), accepted because it reaches nothing RunAsNode doesn't already give whoever can set the app's environment. The hook refuses, with exit 64, a folder that is or holds the real data folder (`smokeDirProblem`).

## 2026-12-17 macOS bundle names: CFBundleName in NFD, bundle ID io.github.magicaquartet.maekjunote (#81)
On macOS, CFBundleName is written in NFD, byte-identical to the helper apps' names, or the app traps at launch. `afterPack` refuses a mismatch. The bundle ID, now `io.github.magicaquartet.beermockjudge`, must not name BJCP and is fixed from the first release. A test keeps the single-instance socket path under Chromium's 253-byte limit. Rejected: an ASCII productName on macOS (the menu bar and Dock would say MaekjuNote) and NFC helper names (`codesign --deep` dies on them, and HFS+ turns them back into NFD).

## 2026-12-17 Desktop backup and ports (#81)
"백업 만들기…":
- refuses while sharing is on, asks first, and offers Downloads;
- stops the server, and refuses if a `-journal`, `-wal` or `-shm` file is left;
- writes the copy with `VACUUM INTO` from a read-only connection into a file reserved with O_EXCL and mode 0600, made in a private `.backup-work-*` folder that is removed after every attempt and at start;
- restarts the server.

`backupTargetRefusal` refuses a target in or above the install folder, `resourcesPath`, the server folder, userData or the database's folder, by identity and by text, both before and after the stop, and refuses whatever it can't read. A synced folder is refused (D1'); trade-off: one synced with no sign in its path (iCloud's Desktop & Documents) isn't detected. `PORT` is drawn once in 10000–32767 and kept. On exit 23 the next nine ports are tried, for that launch only.

## 2026-12-17 Licence notices: what counts as shipped, and two reviewed exceptions (#81, D9)
`desktop/scripts/third-party-notices.ts` lists the root lockfile's production closure, every package in `dist/server/node_modules`, Next's vendored licence files for the folders that ship, the query engine, and the main process's esbuild inputs. Reviewed exceptions: `caniuse-lite` (CC-BY-4.0); and `client-only` and `@next/env`, which carry React's and Next's MIT texts. Any new licence or missing text fails `desktop:dist`.

## 2026-12-17 Product name: 맥주 모의 심사, ASCII BeerMockJudge (human decision, #100)
The product is 맥주 모의 심사, ASCII BeerMockJudge, with no "BJCP". User-facing text says 맥주 모의 심사. `executableName`, the installers, the CI artifacts and the userData folder say BeerMockJudge. Lower-case names are `beer-mock-judge`: the database, the backup file, the `beer-mock-judge-desktop` package and Windows install folder, and the certificate CN. The bundle ID, the userData folder and the Windows install folder are fixed from the first release.

## 2026-12-17 Repository name: beer-mock-judge (human decision, #103)
The repository is `MagicaQuartet/beer-mock-judge`, so it can't read as an official BJCP project. The history format id `bjcp-history` stays frozen. The `BJCP_*` environment variables await the human's decision.

## 2026-12-17 License: MIT, copyright MagicaQuartet (human decision, #105)
MIT, copyright MagicaQuartet, for our code only; the BJCP style names and numbers stay the BJCP's. `private: true` stays. Production dependencies are permissive. caniuse-lite (CC-BY-4.0) is the reviewed exception, and the LGPL sharp and libvips packages are kept out of the bundle (`outputFileTracingExcludes`).

## 2026-12-22 Deleted members' rows leave the live database file: secure_delete in the deletion, VACUUM after it and at every start (#93)
The decision is to do both:
- `deleteUserAccount` runs `PRAGMA secure_delete=ON` as its transaction's first statement and `OFF` as its last. After a failed transaction it resets the PRAGMA on the client too.
- It runs in `DELETION_TX_OPTIONS` (30 s). On SQLITE_FULL or a timeout it runs once more without overwriting (`"left-for-vacuum"`).
- A coalesced VACUUM follows each deletion, off the request path: `requestVacuum` runs in `after()`, with at most one VACUUM running and one waiting, `VACUUM_MIN_GAP_MS` (60 s) apart, best effort.
- The standalone server VACUUMs at every start, last in `bootstrapDatabase`.

This assumes the rollback journal, not WAL. Rejected:
- secure_delete on every connection, since Prisma has no on-connect hook;
- the PRAGMA alone, which leaves earlier versions of the text;
- VACUUM alone, which isn't atomic with the deletion;
- a VACUUM per deletion on the request path, since a loop of sign-ups and deletions could hold the connection;
- gating the start's VACUUM on `freelist_count`;
- lowering `MAX_ARCHIVED_*` or `SESSION_MAX_BYTES`, which would refuse histories members can import today.

Cost: at the byte bound the deletion takes 3–6 s with the PRAGMA. A VACUUM takes about 5 ms per MB and holds the one connection, which is accepted until #5. The full measurements are in `decisions-archive.md`. /privacy §3 "데이터베이스 파일에 남는 흔적" discloses what remains.

Open for the legal check: does this meet 안전성 확보조치 기준 제13조 (`domain/pipa.md`)? The residues to weigh:
- the rollback journals, which are unlinked, not overwritten;
- the tail a VACUUM truncates off the file;
- VACUUM's temporary copy, which goes in `SQLITE_TMPDIR` (desktop macOS), `%TEMP%` (Windows), or `TMPDIR` or `/var/tmp`;
- snapshots, backups and an SSD's own earlier copies;
- in host mode, which has no start VACUUM, the bytes of other deletes and edits stay until the next account deletion. Does host mode need a bounded VACUUM?
- a deletion that hits a full disk or its timeout leaves the member's own rows unoverwritten until a VACUUM succeeds; on a full disk that VACUUM usually fails too (it needs about twice the kept data free), so in host mode, or after a stop before the deferred VACUUM, those rows stay with no time bound (#118).

## 2026-12-22 Desktop window: other loopback addresses denied, history cleared at every start, renderer crashes reloaded, the log's home folder redacted (#112)
- A navigation to a loopback address other than the current server's origin is denied, in every spelling (`isLoopbackHost`), and never opened in the system browser. Two kinds of address still go to the browser: DNS names that resolve to loopback, and this computer's LAN addresses on other ports.
- The window's history is cleared once each start's page has loaded.
- A renderer crash reloads the current page up to 3 times a minute, then shows a status page. 다시 불러오기 asks first over a live page and never calls `reload()`. `main.ts` calls one `WindowPages` method per event.
- The log writes the home folder as `~` (`homeRedactor`), and every message that asks for the log says it may hold member data. Rejected: redacting the account name wherever it appears, which would also hit words that happen to match it.

## 2026-12-22 Chromium's session data in its own folder, excluded from Time Machine; an earlier version's cookie files removed at launch (#112, PR #119 round 2; "session-data")
Chromium's session data goes in `<userData>/session-data`: `app.setPath("sessionData")` before `ready`, mode 0700, excluded from Time Machine with `tls/` at every launch. If it can't be set, the app doesn't start. An earlier version's `Cookies` and `Cookies-journal`, in userData and in its `Network/`, are deleted at every launch, on purpose: they hold a login the app can no longer use. Rejected: excluding the cookie files themselves, since the attribute doesn't survive the journal being made again.

## 2026-12-22 The slow start's and stop's questions move into slow-server.ts, with shorter delays only in the smoke; the smoke names each failure it provokes (#123)
`SlowServer` holds the splash hint and the slow start's and stop's questions. It is Electron-free and unit-tested. `main.ts` makes one call per event, and each call pairs its begin and end inside `SlowServer`.
- Only 강제 종료 kills, and only while its own stop is under way. Enter and Esc answer 계속 기다리기.
- The smoke's shorter delays apply only under `BEER_MOCK_JUDGE_SMOKE_DIR`.
- A failure's dialog is built before the smoke sees it.
- A failure the smoke provokes is named first, keyed by exit and used once (`FailureLedger`). Any other failure fails the run. The report counts only with `completed: true`.

## 2026-12-23 /privacy discloses where copies and records stay, the cloud backup included; Windows stop docs; the app's own licence (#113)
These are PM defaults D2–D6, which the human may revisit; D1 is superseded by D1'.
- /privacy takes effect 2026-12-23, with its own history line.
- The desktop log's retention is worded by event, and `privacy-copy.test.ts` ties it to `LOG_MAX_BYTES` and `LOG_FILES`.
- Exit 24's dialog adds the move out of the app folder only when the message says to reinstall.
- Windows shutdown and log-off are documented, not handled (README "How to ask").

The app's own LICENSE is the first section of THIRD_PARTY_NOTICES.txt. /privacy's desktop items change in the same PR as `desktop/src`, or `privacy-copy.test.ts` fails. Open for the human: advance notice, and whether the log wording is a retention period under Art. 30.

## 2026-12-23 The app refuses to write a backup into a synced folder (D1', PM decision, #113, PR #125 round 1)
This supersedes D1, now in the archive. Under PIPA Art. 28-8(1), keeping data abroad is a transfer, and a backup the app tells the operator not to sync can hardly be "necessary" (`domain/pipa.md`). So `cloudSyncRefusal` refuses a folder that looks synced before anything is written or stopped. Its dialog has one 확인 button and suggests Downloads or an external drive. `backupDoneDetail` keeps the move-and-remove steps for a sync the app can't detect. /privacy §3 and §4 say the app doesn't write there, and that a copy the operator makes with another tool is their own 위탁 or 국외 이전. This fails closed until the human's legal check settles a legal basis.
