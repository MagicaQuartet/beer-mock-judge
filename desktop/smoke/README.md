# Smoke drivers

The scripts here check the packaged app on the GitHub Actions runners, in the
`package` job of `.github/workflows/desktop.yml` (mac-arm64 and win-x64). That
job runs on a pull request labelled `desktop:package`, or by hand. They run
Electron, so agents never run them on the developer's machine: no npm
Electron, no packaged app, no installed app.

Every driver prints one `PASS` or `FAIL` line per check, or `SKIP` for a
check whose control or precondition failed, and exits 1 if any check failed.
A check fails closed:

- what it couldn't read or wait for (no report, no SDDL, a timeout, a copy
  that came out incomplete) counts as a failure, never as a pass;
- a check that a thing did *not* happen counts only when what would make it
  happen ran: the refused launch must have exited `SMOKE_DIR_REFUSED_EXIT`
  before "the real folder was left as it was" passes, and the exit 21 launch
  must have quit with 0, with the app seeing exit 21, before "the planted file
  is left byte for byte" counts;
- a check that depends on a control or a precondition is checked after it,
  and is a `SKIP`, never a `PASS`, when that failed (the control's own `FAIL`
  counts, and the app's report isn't ok with a skip in it). The controls that
  show the thing *does* happen without the fix: the spellcheck download
  (`spellcheck-control.mjs`, run before the in-app smoke, which reads its
  result), the ACL (a folder granted Everyone), the WOF files (compact's `[OK]`
  and each file's stored size below its length), Time Machine (`logs/` has no
  attribute of its own) and the backup refusals (each protected folder
  refused). A control measures the effect itself, never a side signal of it.
  The preconditions: the pinned HTTPS GET on PORT before "plain HTTP gets no
  answer", a ready start before its "no `ERR_ACCESS_DENIED`", the second
  launch having run before "one launch line", and the system browser getting
  the address before "external navigation stays out of the window". With no
  control: no `ERR_ACCESS_DENIED` under `--permission`, no VACUUM error in a
  start's summary, no Node in the page, nothing beside the planted database
  file, and the blocked loopback and `file:` navigations;
- a failure the smoke provokes is named before it is provoked, keyed by its
  exit and used once. Any other failure fails the run, and so does a named one
  that never comes (`FailureLedger` in `src/smoke-checks.ts`, unit-tested);
- the app's report counts only with `completed: true`, which the in-app smoke
  sets as its last step: a quit in the middle (a dialog answered 종료) leaves
  a report that fails, whatever its checks say.

The drivers remove only folders inside `RUNNER_TEMP` or the temporary folder,
never the home folder or one holding it (`scratchRemovalProblem`), checked
before anything runs. The one exception is the WOF copy's folder,
`bmj-wof-check` right under the real `%LOCALAPPDATA%` (`wofCheckFolder`): that
folder exactly, only on a runner (`RUNNER_TEMP` set), and judged by its real
path too. They copy folders through Node's JS walk (`copyFolderProblems`):
Node 22.24.0's native folder copy writes a non-ASCII destination to a
mis-encoded sibling on Windows (`gotchas/tooling/windows-and-binaries.md`).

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
- an empty reply to plain HTTP on PORT, once the pinned HTTPS GET answered;
- the TLS files:
  - on macOS, the TLS folder is 0700 and the key 0600;
  - on Windows, the TLS folder's and `key.pem`'s ACL lets in only SYSTEM,
    Administrators and the account, and one of them owns each. It is judged
    by `daclProblems` in `src/smoke-checks.ts` on the full SIDs Windows reads
    from `(Get-Acl).Sddl` (`RawSecurityDescriptor`): SDDL writes the runner's
    account, the built-in Administrator, as the alias `LA`, owner included.
    The control, checked first, is a folder granted Everyone with `icacls`,
    which must be flagged;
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
  `public/` and `.next/static/` (`compact /exe:xpress4k`, as CompactOS does).
  The copy is at an ASCII path on the volume an install lives on:
  `%LOCALAPPDATA%\bmj-wof-check\server` (the real path). It must hold
  `server-entry.js`, `server.js` and `.next/static/` and every entry of the
  bundle. The control measures the compression: compact exits 0 and reports
  each file `[OK]`, and each file's stored size (`GetCompressedFileSizeW`,
  read through PowerShell) is above 0 and below its length
  (`wofFileProblems`). Not a reparse tag: while the WOF filter runs, a WOF
  file shows none, so `fsutil reparsepoint query` is only a diagnostic line.
  The control's detail holds compact's output, the sizes read and the
  volume's file system (`DriveInfo.DriveFormat`), and a line before it gives
  the runner's work drive's file system. When the control fails, its `FAIL`
  says the runner showed no WOF-compressed file, and the start, its served
  files, its stop and its `ERR_ACCESS_DENIED` check are skipped. Otherwise
  the start must be ready (not exit 24) and serve those files unchanged. The
  packaged bundle itself is never changed;
- no `ERR_ACCESS_DENIED` under `--permission`, for each start that was ready.

## `run-app.mjs`

```
node smoke/run-app.mjs --app <packaged executable> --dir <absolute folder> [--timeout <s>]
                       [--profile <absolute folder>] [--lang <code> --spellcheck-control <its JSON>]
                       [--refusal-dir <absolute folder>]
```

It launches the packaged app with `BEER_MOCK_JUDGE_SMOKE_DIR=<dir>`. The app
then keeps its files in `<dir>/BeerMockJudge`, never in the user's folder, and
runs `src/smoke.ts` (below) in its real window. The driver itself checks:

- a launch whose smoke folder would be the real app folder is refused with
  `SMOKE_DIR_REFUSED_EXIT`, and the real folder is left as it was (only when
  that launch was refused);
- a second launch on the same data, sent as soon as the first wrote its log's
  first line, quits by itself with 0 and never reaches `main()` (one launch
  line in the log, a `SKIP` when the second launch never ran);
- the app quits by itself with 0, and its report has no failure, ran to its
  last step (`completed: true`) and says ok. With `--lang`, the report must
  hold the `with --lang=<code> …` check;
- the install folder the app protects from backups is the one launched;
- no server the app started is left running.

On Windows CI it runs with the options below.

- `--profile`: a simulated account folder, `…\Users\맥주 사용자`.
  - Every launch gets USERPROFILE, LOCALAPPDATA, APPDATA, TEMP and TMP inside
    it.
  - It runs a copy of the app at `AppData\Local\Programs\beer-mock-judge-desktop`,
    where the per-user installer puts it. The copy must hold the executable,
    `resources/app.asar`, the server's `server-entry.js` and `.next/static/`,
    and every entry of the app's folder, or nothing launches and the run
    fails there.
  - Give a `--dir` inside it: the log must lie under the home folder for the
    `~` check to say anything. Without it, the runner's `D:\a\_temp` is
    outside the home folder and `%LOCALAPPDATA%`.
- `--lang ko`: Chromium's `--lang`. The locale picks the spellcheck dictionary
  a session queues, and Windows downloads a missing one. It needs
  `--spellcheck-control`, the JSON `spellcheck-control.mjs` wrote: the driver
  checks that it shows a download (`spellcheckControlProblem`), and the app's
  `with --lang=…` check is a `SKIP` when it doesn't.
- `--refusal-dir`: one more launch on a fresh smoke folder with two files in
  it:
  - a file that isn't a database, planted as the database;
  - `smoke-expect.json` naming exit 21 (`SMOKE_PLAN_FILE`; only exits 20 and
    21, the refusals whose dialog offers 종료 alone).

  The app must show exit 21's dialog and log line, answer 종료, and quit by
  itself with 0. The file must be left byte for byte (a `SKIP` unless the app
  saw exit 21). The driver kills this launch after 180 s; the app's own
  watchdog for a planted failure ends it after 120 s, so the app writes the
  report first.

### The in-app smoke (`src/smoke.ts`)

Active only when `BEER_MOCK_JUDGE_SMOKE_DIR` names an absolute folder that
isn't the real app folder or inside it (`src/smoke-dir.ts`). It answers the
app's own dialogs. Two of them it answers only for a failure it named:

- 다시 시작, for its own SIGKILL of the server and for exit 22;
- 강제 종료, for the slow stop of the server it paused.

Any other server failure is answered 종료 and fails the run. A watchdog ends a
run that hangs, after releasing what it holds: the database lock, a paused
server. It fires after 300 s, inside the driver's `--timeout` (360 s in CI),
or after 120 s for a planted failure.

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
  the new server, and the dead server's origin was dropped when it failed;
- exit 22, with `BEGIN EXCLUSIVE` held on the live database across a restart:
  - the dialog's title, message and buttons;
  - the log's `서버 실패:` line;
  - the server message, as the log has it, and the log file's path (exit 22's
    message names no path, so this says nothing about the home folder: the
    log's own check below does);
  - 다시 시작, pressed once the smoke released the lock, reaches ready;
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
  `session-data/Dictionaries/`;
- as the app quits: the quit's stop ended the server with exit 0, and every
  failure the smoke named came. Then it writes the report, `completed: true`
  only if the steps above all ran.

## `spellcheck-control.mjs`

```
node smoke/spellcheck-control.mjs --electron <npm Electron> --dir <absolute folder> [--lang <code>]
```

Windows only: the control for the in-app smoke's spellcheck check. It runs a
bare main under the npm Electron with `--lang=ko` and touches
`session.defaultSession` at `ready`, without `main.ts`'s
`setSpellCheckerLanguages([])`. It fails unless a dictionary download begins.
If the runner can't show one, the in-app check shows nothing either.

It stands in for "the same launch without the fix" because the packaged app
can't be built twice in one job, and the npm Electron is the same Electron
(45.8.0) as the packaged one, with the same locale. What it shows: this
Electron, under this locale, on this runner, downloads a dictionary when
nothing sets the spellcheck languages. What it doesn't show: that the
packaged app without the call would download (its fuses, its asar and
`main.ts`'s other session settings are absent here), nor that the packaged
app's quiet comes from that one call rather than something else in it.

It empties `--dir` first, so it takes only a folder inside `RUNNER_TEMP` or
the temporary folder that is empty or holds its own
`spellcheck-control-main.cjs`. It loads `build/smoke-lib.js`, so it runs
after the build, and before the in-app smoke, whose driver reads its
`spellcheck-control.json`.

## `mac-launch-probe.mjs`

macOS only, and only after a failed in-app smoke. It narrows down why the
packaged app traps at launch by starting re-signed copies with changed bundle
names. It is diagnostic and checks nothing.

## `all-passed.mjs`

It reads a vitest run's output on stdin and exits 0 only if every test ran
and passed. Vitest itself exits 0 with skipped tests. CI pipes the TLS tests
under npm Electron through it.
