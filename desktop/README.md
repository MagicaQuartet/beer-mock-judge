# 맥주 모의 심사 desktop app

An Electron shell that runs the standalone server (`npm run build:standalone`)
on this computer and shows it in a window, on loopback only (#81; design brief
in #61). Sharing over Wi-Fi is #82.

## Layout

- `src/main.ts`: the main process. Everything else in `src/` is free of
  Electron and unit-tested: the server's env and Node flags
  (`server-env.ts`), the ready line (`ready.ts`), the server lifecycle
  (`supervisor.ts`), exit dialogs, ports, settings, navigation policy, the
  log, backup and the menu.
- `scripts/`: the esbuild build of the main process, the installer build
  (`dist.ts` and its packaging checks), the licence notices and the icon.
- `smoke/`: the drivers CI runs against the packaged app
  (`.github/workflows/desktop.yml`).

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
`%LOCALAPPDATA%\BeerMockJudge` (Windows): `data/` (the database and the server's
pre-migration copies), `tls/` (the HTTPS certificate; excluded from Time
Machine), `logs/` and `settings.json`. Uninstalling leaves it in place.
