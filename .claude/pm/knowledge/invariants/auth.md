# Auth invariants (index)

Triggers: login, signup, session, password, cookie, authorization, account deletion, redirect or return-to, CSRF or `Origin`, an outbound request, `BJCP_TLS_DIR` or the certificate, a served folder, a refusal's exit code or remedy, a desktop dialog, the desktop log, the desktop session data, a CI log or artifact.

The auth invariants are split by topic (#114). Read the file whose triggers match; each lists its own.

| File | Covers | Read when |
|---|---|---|
| `auth/sessions-and-login.md` | `getCurrentUser`, hashed tokens, cookie flags and `BJCP_LAN_HTTP`, `__Host-`, the 30-day bearer cookie, no outbound requests, `rotateSession` and the four deletion paths, passwords, usernames, cascades from `User`, CSRF and the TLS `Origin` check, `safeReturnTo`, side-effect-free GETs | `src/lib/auth/*`, `src/app/actions/auth.ts`, login or sign-up pages, a new user-owned model, /privacy §3, §4, §6, §8 |
| `auth/standalone-refusals.md` | `BJCP_TLS_DIR` and its lock, Windows ACLs, tests that walk real ancestors, the served-folder checks (24, 25) and their limits, remedies that must not delete, remedy order, exit-code separation, move remedies, the 15 s stop wait | `src/lib/standalone/entry.ts` or `tls.ts`, a refusal message, `EXIT_CODES` |
| `auth/desktop.md` | Exit dialogs that point at the entry's messages, deletion advice in dialogs, the log's member-data line and `homeRedactor`, "앱 데이터 폴더" in /privacy, `session-data/`, the smoke account and `smokeDirProblem`, public CI logs and artifacts | `desktop/src/exit-dialog.ts`, `log.ts`, `paths.ts`, `main.ts`, `smoke*.ts`, `.github/workflows/desktop.yml` |
