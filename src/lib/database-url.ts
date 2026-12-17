import path from "node:path";

/**
 * A SQLite `file:` URL's two parts, the one place they are told apart:
 * `filePath` is everything after `file:` up to the first `?`, and `query` what
 * follows that `?` ("" if none). A `#` is part of the path: Prisma's SQLite
 * connector and CLI split the URL only at `?` (a Windows user name may contain
 * `#`, so `%APPDATA%` paths can). Null for a non-`file:` URL.
 */
export function splitSqliteUrl(url: string): { filePath: string; query: string } | null {
  if (!url.startsWith("file:")) return null;
  const rest = url.slice("file:".length);
  const queryAt = rest.indexOf("?");
  return queryAt === -1 ? { filePath: rest, query: "" } : { filePath: rest.slice(0, queryAt), query: rest.slice(queryAt + 1) };
}

/**
 * The file a SQLite `file:` URL names, as written (`splitSqliteUrl`), or null
 * for a non-`file:` URL, an empty path or `:memory:`.
 */
export function sqliteFilePath(url: string): string | null {
  const filePath = splitSqliteUrl(url)?.filePath ?? "";
  return filePath === "" || filePath === ":memory:" ? null : filePath;
}

/**
 * Makes a relative SQLite `file:` URL absolute, resolved against `baseDir`.
 *
 * The Prisma CLI (migrate) resolves `file:./dev.db` against the schema
 * directory (`prisma/`). So does the generated client when it runs unbundled,
 * as in `prisma/seed.ts` under tsx: it resolves against `__dirname` plus the
 * schema's relativePath (`../../../prisma`). Only a client bundled by Next
 * (`next dev` / `next build`) goes wrong. There it tries
 * `resolve(dirname, "../../../prisma")` from its compiled chunk directory and,
 * when that path is missing, falls back to the chunk directory itself (e.g.
 * `.next/server/app/styles/`). The app then silently opened a fresh, empty
 * database and failed with P2021 (#22). Because of that fallback, the bug was
 * intermittent. Resolving the URL ourselves against `prisma/` makes the CLI and
 * the app agree.
 *
 * Absolute `file:` paths (including `file:///…`), an empty `file:`, `:memory:`
 * and non-`file:` URLs are returned as is. Any `?query` (e.g.
 * `connection_limit=1`) is kept, and a `#` is part of the path
 * (`splitSqliteUrl`). `pathImpl` exists so tests can check Windows paths.
 * Callers use the default.
 */
export function resolveSqliteUrl(
  url: string,
  baseDir: string,
  pathImpl: path.PlatformPath = path,
): string {
  const parts = splitSqliteUrl(url);
  if (parts === null) return url;
  const { filePath } = parts;
  if (filePath === "" || filePath === ":memory:" || pathImpl.isAbsolute(filePath)) return url;
  return `file:${pathImpl.resolve(baseDir, filePath)}${url.slice("file:".length + filePath.length)}`;
}

/**
 * The directory the Prisma CLI resolves relative SQLite paths against: the
 * schema's directory. `next dev`, `next build` and `next start` run from the
 * repo root, so `process.cwd()` is the repo root there.
 */
export function prismaSchemaDir(cwd: string = process.cwd()): string {
  return path.join(cwd, "prisma");
}

/**
 * Pins a SQLite `file:` URL to one pooled connection (`connection_limit=1`)
 * unless the operator already set a `connection_limit`.
 *
 * SQLite runs one write transaction at a time anyway (interactive
 * transactions start with BEGIN IMMEDIATE). With Prisma's default pool,
 * eleven or more simultaneous interactive transactions (e.g. a full room of
 * judges submitting at once) each hold a connection while waiting on the
 * database lock and time out after about 5 s (P2028), which the actions then
 * report as a 500. With one connection they queue inside Prisma instead and
 * finish in order. Non-`file:` URLs are returned as is. A `#` is part of the
 * path, as in `resolveSqliteUrl`: the limit goes after the whole path, never
 * in front of a `#`.
 */
export function withSqliteConnectionLimit(url: string): string {
  const parts = splitSqliteUrl(url);
  if (parts === null) return url;
  const { query } = parts;
  if (query.split("&").some((pair) => pair.split("=")[0] === "connection_limit")) return url;
  const separator = !url.includes("?") ? "?" : query === "" || query.endsWith("&") ? "" : "&";
  return `${url}${separator}connection_limit=1`;
}
