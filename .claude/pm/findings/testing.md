# Recurring finding: testing (index)

Triggers: any test change, a mutation check or kill list, a fixture, a fake, a smoke check, a script's or `main.ts`'s wiring.

The testing findings are split by topic (#114). Read the file whose triggers match your change; each file lists its own triggers.

| File | Covers | Read when |
|---|---|---|
| `testing/actions-and-guards.md` | Action-level tests of sensitive flows, a guard that is the write, caps, fallbacks that mask each other, scope filters (sibling entry, second room, same author, whole rows), checks inside and before a transaction, layered refusals | server actions, authz, `lockRoom`, a conditional write, a scoped query, a cap, a `??`, an OR, a refusal layer |
| `testing/fixtures.md` | Fixtures that can fail: page props, env stubs, negative assertions, N+2 orders, re-serializing mappers and sizes, batched walks, schema versions, skip filters, parameters and defaults at every caller, step order, spec numbers, byte-level checks, singletons | a fixture, a default or option, `asOf`, a skip list, `bootstrapDatabase`'s order, a byte check, a constant from the spec |
| `testing/wiring.md` | A tested helper whose wiring isn't (forms, CLIs, the standalone entry, adapters, `main.ts`), a value computed twice, claims about what a test or mutant shows, `smoke?.` hooks | a script or entry point, an injectable function, `main.ts`, a PR body or reply claiming what a test pins |
| `testing/platform-and-timing.md` | Fail-on-skip files, POSIX-only tests, two-path walks, loop guards, text guards over source, umask, real-process races, fakes whose timing or form differs from the runtime | `runIf`/`skipIf`, a forked child, a fake event or channel, `folderInside`, `guardedLock`, `skipsIn` |
| `testing/smoke-and-copy.md` | Desktop smoke controls and gated checks, folder and Time Machine checks, the failure ledger, drivers, per-package notices rules, copy-to-code ties | `desktop/smoke/`, `desktop/src/smoke*.ts`, `notices`, `privacy-copy.test.ts` |
