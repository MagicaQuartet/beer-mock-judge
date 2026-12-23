# 맥주 모의 심사 desktop app

An Electron shell that runs the standalone server (`npm run build:standalone`)
on this computer and shows it in a window, on loopback only (#81; design brief
in #61). Sharing over Wi-Fi is #82.

## Layout

- `src/main.ts`: the main process. `src/smoke.ts`, the CI smoke, imports
  Electron too: `main.ts` runs it only when `BEER_MOCK_JUDGE_SMOKE_DIR` is
  set, and no unit test imports it. Everything else in `src/` is free of
  Electron at run time (`menu.ts` and `pages.ts` take only its types) and
  unit-tested: the server's env and Node flags (`server-env.ts`), the ready
  line (`ready.ts`), the server lifecycle (`supervisor.ts`), exit dialogs,
  ports, settings, navigation policy, the log, backup, the menu, and what
  the smoke judges (`smoke-checks.ts`).
- `scripts/`: the esbuild build of the main process, the installer build
  (`dist.ts` and its packaging checks), the licence notices and the icon.
- `smoke/`: the drivers CI runs against the packaged app
  (`.github/workflows/desktop.yml`): what each one checks, and how a check
  fails closed, is in [`smoke/README.md`](smoke/README.md).

## Commands

From the repo root, on Node 22.24.0:

| Command | Does |
|---|---|
| `npm --prefix desktop ci --ignore-scripts` | installs the tools without downloading Electron (lint, typecheck, tests) |
| `npm --prefix desktop run lint`, `typecheck`, `test` | the desktop gate |
| `npm run desktop:dev` | builds the main process and starts Electron on `dist/server` (needs `npm run build:standalone` and an Electron download) |
| `npm run desktop:dist -- --arch <arm64\|x64>` | builds `release/BeerMockJudge-mac-<arch>.dmg` or `release/BeerMockJudge-win-x64.exe`, for this computer's arch only |

Agents never run Electron on the developer's machine; every Electron run,
build and installer check happens on the GitHub Actions runners.

## Signing

Optional and read from the environment. With neither `CSC_LINK` nor
`CSC_NAME` set, macOS builds are ad-hoc signed (no hardened runtime) and
Windows builds are unsigned. Real signing and notarization belong to the
release workflow (#62).

## Data

Kept in `~/Library/Application Support/BeerMockJudge` (macOS) or
`%LOCALAPPDATA%\BeerMockJudge` (Windows). Uninstalling leaves it in place.

- `data/`: the database and the server's pre-migration copies, and
  `data/sqlite-tmp/`, where the server's SQLite puts its temporary files on
  macOS (`SQLITE_TMPDIR`; a VACUUM's copy of the whole database among them,
  which would otherwise go to the shared `/var/tmp`) while that folder
  exists. The app makes it again at every start; removed while the app runs,
  the next copy goes to `/var/tmp`. Windows' SQLite ignores that variable and
  uses the account's temp folder (`%TEMP%`).
- `tls/`: the HTTPS certificate and its private key.
- `session-data/`: what the window's Chromium keeps (Electron's
  `sessionData`): the cookie database with the session cookie in plain text
  (cookie encryption is off), at the folder's top on macOS and in its
  `Network/` on Windows, and Local Storage, the caches and the rest.
  Chromium's few other files, the single-instance lock among them, stay in
  the app folder itself.
- `logs/`: the server's output and the app's own events, with the home folder
  written as `~`. It can still hold member data, so the dialogs that ask for
  it say to check it before sending it. `main.log` moves on at 1 MiB
  (`LOG_MAX_BYTES`) and the newest 3 files are kept (`LOG_FILES`); the
  oldest is removed, not overwritten. So a line stays until later output
  pushes it out of those files, a time set by how fast the log grows, not
  by a date; account deletion and uninstalling leave it (/privacy §3).
- `settings.json`.
- `.backup-work-*`: 백업 만들기's work folder, holding a `VACUUM INTO` copy
  of the whole database while a backup is written. It is removed when the
  backup ends or fails, and one a crash left behind at the next launch or
  backup; best effort (a removal that fails is tried again the next time),
  and removed, not overwritten.

The /privacy page names these folders and files and the log's limits;
`src/privacy-copy.test.ts` fails when they change without it.

On macOS the app excludes `tls/` and `session-data/` from Time Machine at
every launch. Other backup tools can still copy them. A version before
`session-data/` kept the cookie database in the app folder itself (macOS) or
its `Network/` (Windows); the app removes those `Cookies` and
`Cookies-journal` files at launch, so after updating you log in once more.

On Windows, the server gets no graceful stop when the app is killed,
when Windows shuts down, restarts or logs off, or when the installer or
uninstaller runs while the app is open. A request in flight, a migration or
VACUUM under way, a backup being written (left empty or partial at its
target) and unsaved input in the window are cut off; committed data
survives, as after a SIGKILL. The main README's "How to ask" says how each
case is known.

So quit the app before running the installer or uninstaller. If the app is
open, the NSIS installer asks in an OK/Cancel box, then ends it with
`Stop-Process` and forces it about a second later if it is still running;
without PowerShell it uses `taskkill /IM`, then `/F` (app-builder-lib
26.18.0, `templates/nsis/include/allowOnlyOneInstallerInstance.nsh`).
