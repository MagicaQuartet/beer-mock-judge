# Next.js / UI gotchas (index)

Triggers: Next.js, React, a page, a form, a server action, `next dev`, `next start`, `npm run host`, LAN, a cookie, `.env*`, the standalone build or its server, `HOSTNAME`, module resolution in the bundle, HTTPS, a served folder, a stop or SIGTERM, `after()`.

The Next.js gotchas are split by topic (#114). Read the file whose triggers match; each lists its own.

| File | Covers | Read when |
|---|---|---|
| `nextjs/forms-and-ui.md` | Hangul fonts, React 19 form reset and selects, the vendored React, iOS `<option>`, `error.tsx`, `redirect()`, echoed values, no-JS posts, `"use server"` and `page.tsx` exports, `bodySizeLimit`, `<a download>`, export snapshots, client code in server components, `headers()`, encoded params, `server-only`, stale `.next/types` | a page, a form, a client component, `next.config.ts` headers, a typecheck after removing a route |
| `nextjs/dev-and-lan.md` | The `Secure` cookie and `BJCP_LAN_HTTP`, `.env*` at every `next start`, telemetry, driving server actions without a browser and the `Origin` check, `allowedDevOrigins`, dev endpoints, `0.0.0.0` Host, `next dev`'s exit code and request log | `npm run host`, `scripts/host.ts`, phone testing, a server-action e2e or smoke, a cookie flag |
| `nextjs/standalone-build.md` | `.env*` in the bundle, request logs and in-process redaction, the tracing root and symlinks, `HOSTNAME` binding and `__NEXT_PRIVATE_ORIGIN`, the module-resolution confinement and its Node version boundaries, the readiness line, sharp and `/_next/image` | `scripts/build-standalone.ts`, `src/lib/standalone/*`, `next.config.ts` output settings, a Node version bump |
| `nextjs/serving-and-stop.md` | HTTPS through a TLS front, the CSRF check's scheme, the served folders and their symlinks and listing time, Next's SIGTERM cleanup and the variables that defeat it, upgrades, `headersTimeout`, EPIPE, `FRONT_FAILURE_EXIT_MS`, `after()` | the entry's TLS front, `stop.ts`, a served-folder check, `after()` work |
