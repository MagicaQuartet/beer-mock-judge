# Smoke drivers

The scripts here check the packaged app on the GitHub Actions runners, in the
`package` job of `.github/workflows/desktop.yml` (mac-arm64 and win-x64). That
job runs on a pull request labelled `desktop:package`, or by hand. They run
Electron, so agents never run them on the developer's machine: no npm
Electron, no packaged app, no installed app.

Every driver prints one `PASS` or `FAIL` line per check and exits 1 if any
check failed. A check fails closed:

- what it couldn't read or wait for (no report, no SDDL, a timeout) counts as
  a failure, never as a pass;
- a check that a thing did *not* happen has a control that shows the same
  thing *does* happen without the fix, in the same job (the spellcheck
  download, the ACL, WOF reparse points);
- a failure the smoke provokes is named before it is provoked, keyed by its
  exit and used once. Any other failure fails the run, and so does a named one
  that never comes.

Each step runs even when an earlier one failed, so one failure doesn't hide
the rest. On failure the job uploads the in-app smoke's reports and logs
(`smoke-logs-<runner>`).

## `packaged-server.mjs`

```
node smoke/packaged-server.mjs --exec <binary> --server <Resources/server> --port <n>
```

It forks the packaged server bundle the way the app does, with the app's own
env builder, Node flags and fork options (`build/smoke-lib.js`, built from
`src/smoke-lib.ts`). `--exec` is the packaged binary in RUN_AS_NODE mode: the
macOS Helper, or `BeerMockJudge.exe`. The data folders' path holds Hangul and a
space, under the temporary folder on macOS and under the account's real
`%LOCALAPPDATA%` on Windows, where the app keeps its data. It checks:

- a preflight: the binary runs as Node, also under the permission flags;
- the ready line, `/` and `/styles` on `local`;
- a pinned HTTPS GET on PORT with the ready line's fingerprint;
- an empty reply to plain HTTP on PORT;
- the TLS files:
  - on macOS, the TLS folder is 0700 and the key 0600;
  - on Windows, the TLS folder's and `key.pem`'s ACL lets in only SYSTEM,
    Administrators and the account, by SID (`(Get-Acl).Sddl`, judged by
    `daclProblems` in `src/smoke-checks.ts`). The control is a folder granted
    Everyone with `icacls`, which must be flagged;
- a response under way that finishes across an IPC stop, and the stop exits 0;
- a second start that reuses the certificate;
- these exits reach the parent:
  - 20: `BJCP_LAN_HTTP` with `BJCP_TLS_DIR`;
  - 21: a file that isn't a database as the database. The file must be left
    byte for byte, with nothing beside it;
  - 22: the driver holds the database with `BEGIN EXCLUSIVE` (`node:sqlite`),
    released on every path;
  - 23: PORT in use;
  - 24: a file in place of the TLS folder;
- on Windows, a start from a copy of the bundle with WOF-compressed files in
  `public/` and `.next/static/` (`compact /exe:xpress4k`, as CompactOS does;
  OneDrive's files on demand are reparse points too). The control is
  `fsutil reparsepoint query`, which must show the WOF tag on each file first.
  The start must be ready (not exit 24) and serve those files unchanged. The
  packaged bundle itself is never changed;
- no `ERR_ACCESS_DENIED` under `--permission`.

## `run-app.mjs`

```
node smoke/run-app.mjs --app <packaged executable> --dir <absolute folder> [--timeout <s>]
                       [--profile <absolute folder>] [--lang <code>] [--refusal-dir <absolute folder>]
```

It launches the packaged app with `BEER_MOCK_JUDGE_SMOKE_DIR=<dir>`. The app
then keeps its files in `<dir>/BeerMockJudge`, never in the user's folder, and
runs `src/smoke.ts` (below) in its real window. The driver itself checks:

- a launch whose smoke folder would be the real app folder is refused with
  `SMOKE_DIR_REFUSED_EXIT`, and the real folder is left as it was;
- a second launch on the same data, sent as soon as the first wrote its log's
  first line, quits by itself with 0 and never reaches `main()`;
- the app quits by itself with 0, and its report says ok;
- the install folder the app protects from backups is the one launched;
- no server the app started is left running.

On Windows CI it runs with the options below.

- `--profile`: a simulated account folder, `…\Users\맥주 사용자`.
  - Every launch gets USERPROFILE, LOCALAPPDATA, APPDATA, TEMP and TMP inside
    it.
  - It runs a copy of the app at `AppData\Local\Programs\beer-mock-judge-desktop`,
    where the per-user installer puts it.
  - Give a `--dir` inside it: the log must lie under the home folder for the
    `~` check to say anything. Without it, the runner's `D:\a\_temp` is
    outside the home folder and `%LOCALAPPDATA%`.
- `--lang ko`: Chromium's `--lang`. The locale picks the spellcheck dictionary
  a session queues, and Windows downloads a missing one.
- `--refusal-dir`: one more launch on a fresh smoke folder with two files in
  it:
  - a file that isn't a database, planted as the database;
  - `smoke-expect.json` naming exit 21.

  The app must show exit 21's dialog and log line, answer 종료, and quit by
  itself with 0. The file must be left byte for byte.

### The in-app smoke (`src/smoke.ts`)

Active only when `BEER_MOCK_JUDGE_SMOKE_DIR` names an absolute folder that
isn't the real app folder or inside it (`src/smoke-dir.ts`). It answers the
app's own dialogs. Two of them it answers only for a failure it named:

- 다시 시작, for its own SIGKILL of the server and for exit 22;
- 강제 종료, for the slow stop of the server it paused.

Any other server failure is answered 종료 and fails the run. A watchdog ends a
run that hangs, after releasing what it holds: the database lock, a paused
server.

`main.ts` builds what a failure dialog shows before the smoke sees it. The
smoke checks that dialog and answers it.

Its checks, in order:

- the splash shows before the first ready line;
- the server child, through a probe forked like the server (the `PROBE`
  script):
  - its env, the Node permission model, the file limit;
  - on Windows, its temporary folder (libuv adds TEMP);
- the window's origin, and no Node in the page;
- a signup, and its Secure, HttpOnly cookie on `http://127.0.0.1` in
  `session-data/`;
- 링크 복사 in a new room. It is a real click with a user gesture in the
  focused window. The clipboard, read back in the main process, must equal the
  page's link, and the button must say 복사됨. The permission handlers must
  have been asked for `clipboard-sanitized-write` by name. The invite code is
  kept out of the report and the log;
- a restart on a new port. The login survives, and the history is cleared;
- blocked navigation and `window.open`, other loopback addresses included;
- renderer crashes: reloaded, then given up on, then brought back by the menu's
  다시 불러오기;
- the server killed on a page. Its dialog's 다시 시작 shows that page again on
  the new server;
- exit 22, with `BEGIN EXCLUSIVE` held on the live database across a restart:
  - the dialog's title, message and buttons;
  - the log's `서버 실패:` line;
  - the server message, as the log has it, with the home folder as `~`;
  - 다시 시작 reaches ready only after the lock is released;
- on macOS only, a slow start and stop. The server is paused with SIGSTOP, and
  the smoke uses shorter delays (`SMOKE_SLOW_DELAYS`):
  - the splash's hint;
  - the slow start's question, answered 계속 기다리기;
  - the slow stop's question, where only 강제 종료 kills the server;
  - then a clean start;
- SQLite's temporary folder, `session-data/` modes, and the Time Machine
  exclusions on macOS (`logs/` is the control);
- the log lies under the home folder, which it writes as `~`;
- no start's database summary names a VACUUM error;
- the backup's protected folders, and `writeBackup` in the app's own Node;
- the driver's second launch reached the app while its server was starting,
  and there is still one window;
- with `--lang`: no spellcheck dictionary download, and no `.bdic` in
  `session-data/Dictionaries/`.

## `spellcheck-control.mjs`

```
node smoke/spellcheck-control.mjs --electron <npm Electron> --dir <absolute folder> [--lang <code>]
```

Windows only: the control for the in-app smoke's spellcheck check. It runs a
bare main under the npm Electron with `--lang=ko` and touches
`session.defaultSession` at `ready`, without `main.ts`'s
`setSpellCheckerLanguages([])`. It fails unless a dictionary download begins.
If the runner can't show one, the in-app check shows nothing either.

## `mac-launch-probe.mjs`

macOS only, and only after a failed in-app smoke. It narrows down why the
packaged app traps at launch by starting re-signed copies with changed bundle
names. It is diagnostic and checks nothing.

## `all-passed.mjs`

It reads a vitest run's output on stdin and exits 0 only if every test ran
and passed. Vitest itself exits 0 with skipped tests. CI pipes the TLS tests
under npm Electron through it.
