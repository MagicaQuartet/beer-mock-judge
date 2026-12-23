# Testing gotchas (index)

Triggers: vitest, test, mock, a page or component test, a test timeout, a skipped test, a mutant run, a child process in a test, a fake, a smoke run.

The testing gotchas are split by topic (#114). Read the file whose triggers match; each lists its own.

| File | Covers | Read when |
|---|---|---|
| `testing/vitest-and-db.md` | The `@` alias, DB doubles (`createTestDb`, mocked `@/lib/db`, hybrid), `withOverrides` and `overrideInTx`, mock and spy traps, env stubs, sequential "concurrent" tests, SQLite-equivalent order mutants, migration-SQL tests, cascade steps, `@updatedAt` races, SQLITE_FULL | a server-action or lib test, a mock, `vi.stubEnv`, a migration test |
| `testing/rendering.md` | Page tests with `renderToStaticMarkup`, `textOf` and `card()` traps, no DOM environment, pinning keys, props, handlers, state and refs without a DOM, `InviteLink`'s clipboard and hydration, a Korean-copy regex | `src/app/**` page or component tests, `rooms-pages.test.tsx`, `auth-pages.test.tsx`, copy guards |
| `testing/runs-and-timing.md` | Timeouts under load and the #107 family, measuring durations, `-t` and skips, vitest's report, reporters and `fails`, vite's Node floor, hang-prone mutants, `ulimit -f`, bundle size | the gate, a slow or flaky test, `scripts/caller-check*`, a mutant run |
| `testing/processes-and-smoke.md` | `module.register` vs `registerHooks` in tests, spawning `process.execPath` (`spawnNode`), stdin modules, `NODE_OPTIONS` preloads, Windows simulation, `FAKE_DB_URL`, fakes' event phases, real-process checks, socket traps, server-action and HTTPS smoke runs, smoke instruments | `src/lib/standalone/*.test.ts`, `src/test/standalone-entry.ts`, a smoke run of the bundle |
