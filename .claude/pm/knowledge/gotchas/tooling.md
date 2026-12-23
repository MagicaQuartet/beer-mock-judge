# Tooling gotchas (index)

Triggers: the agent's shell, git or GitHub, Node versions, addresses and ports, TLS, Node processes and signals, the file system, Windows, an Electron or installed binary.

The tooling gotchas are split by topic (#114). Read the file whose triggers match; each lists its own.

| File | Covers | Read when |
|---|---|---|
| `tooling/agent-shell.md` | Edit/Write escapes, zsh and bash traps, refused commands in worktree-isolated agents, git and mutation runs, the pinned Node and asdf, shared scratchpad and stopping servers, GitHub run ids and closing keywords, stale `node_modules`, awk byte widths, `wc -w` on Korean text, BigInt and the tsconfig target | any shell, git or `gh` step; running Node or a smoke outside the repo; mutation testing; a line-width check; a word count |
| `tooling/network.md` | What listens where on macOS (`0.0.0.0`, `localhost`, link-local, multicast, broadcast, zones), `BlockList` and `isIP`, libuv's 39-character cut, `URL.hostname` forms, port reuse, `tls.Server` and certificate pinning, X.509 fields, `http.Server` close and upgrade | `src/lib/host/`, `HOSTNAME`, a port probe, `src/lib/standalone/tls.ts`, `server-env.ts`, a certificate, `desktop/src/navigation.ts` |
| `tooling/node-process.md` | The permission model (`--allow-worker`, `--allow-addons`), `NODE_OPTIONS` and other environment, main-module gates, signals and `kill` on Windows, IPC channel timing, exit paths (`beforeExit`), stdio and pipes, optional chaining around side effects | `src/lib/standalone/entry.ts`, `stop.ts`, `fork`, a signal, a child process, `desktop/smoke/*.mjs` output, `smoke?.` |
| `tooling/filesystem.md` | `realpathSync` vs `.native`, `(dev, ino)` identity, `readdirSync`, umask and modes, `rmSync`, locks and `wx`, writable ancestors, sticky bit and ACLs, FIFOs, `cp -R`/`rm -rf` on links, `copyFileSync`, SQLite secure delete and `VACUUM INTO` | a path check, a lock, a backup or copy, `desktop/src/backup.ts`, `folder-check.ts`, `tls.ts` folder checks |
| `tooling/windows-and-binaries.md` | Drive-relative paths, locked files, ENOENT for ENOTDIR, `.native` on special drives and short names, `cpSync` of non-ASCII paths, `icacls` and PowerShell quoting, reparse points and WOF, `fsutil`, installed Electron binaries and fuses, library validation, the `electron` npm package | anything Windows, `desktop/smoke/packaged-server.mjs`, an Electron binary, `.github/workflows/desktop.yml` |
