// Whether a folder is one of some others or inside one, for the checks that
// keep the app's own folders apart from what the user or CI points it at: the
// backup's target (backup-target.ts) and the CI smoke's folder (smoke-dir.ts).
// Free of Electron; the file system is passed in, so tests can fake every
// answer.
//
// Two checks, either of which refuses:
// - identity: every folder from the candidate up to the root, along the path
//   as given and along its real path, compared with each root by
//   `statSync(…, { bigint: true })`'s `dev` and `ino`. That catches the
//   spellings text can't: another letter case or Unicode form, a firmlink
//   (`/System/Volumes/Data/…`, which `realpathSync.native` keeps), `/.vol`, a
//   Windows short name, a symlink or junction (gotchas/tooling/filesystem.md).
// - text, the backstop for a file system without inode numbers (inode 0): the
//   candidate and each root, as given and as `realpathSync.native` returns
//   them (the on-disk letter case and Unicode form; the JS `realpathSync`
//   keeps the typed ones), lower-cased, then NFC, matched on a separator
//   boundary, so `BeerMockJudge2` is not inside `BeerMockJudge`.
// A root that doesn't exist yet (ENOENT) has no identity of its own, yet a
// candidate that doesn't exist either (the smoke's folder on a first run) can
// still be a spelling of it, such as its firmlink spelling. So such a root is
// anchored on its nearest existing folder's identity, with the missing rest of
// its path: the walk refuses a candidate that reaches that identity with the
// rest of its own path starting with those parts (as text). It is compared as
// text as well.
// Fail closed: anything it can't read gives "unchecked", never a pass.
import { realpathSync, statSync } from "node:fs";
import path from "node:path";

export type Identity = { dev: bigint; ino: bigint };

export type IdentityFs = {
  /** `statSync(p, { bigint: true })`, which follows symlinks. */
  stat(p: string): Identity;
  /** `realpathSync.native(p)`. */
  realpath(p: string): string;
};

export const nodeIdentityFs: IdentityFs = {
  stat: (p) => statSync(p, { bigint: true }),
  realpath: (p) => realpathSync.native(p),
};

/** `inside`: the candidate is `root` or below it. `unchecked`: `path` couldn't be read (`code`), so the answer is unknown. */
export type FolderOverlap = { kind: "inside"; root: string } | { kind: "unchecked"; path: string; code: string };

function codeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string") return code;
  return error instanceof Error ? error.message : String(error);
}

/** A lookup that failed only because a part of the path doesn't exist (ENOENT) or isn't a folder (ENOTDIR). */
function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Same folder: same device and inode. Inode 0 (a file system without inode numbers) never matches. */
export function sameIdentity(a: Identity, b: Identity): boolean {
  return a.ino !== BigInt(0) && a.dev === b.dev && a.ino === b.ino;
}

/** The text key: normalized, without a trailing separator, lower-cased, then NFC (lower-case first: gotchas/unicode.md). */
function textKey(p: string, pathImpl: path.PlatformPath): string {
  let s = pathImpl.normalize(p);
  const root = pathImpl.parse(s).root;
  while (s.length > root.length && (s.endsWith(pathImpl.sep) || s.endsWith("/"))) s = s.slice(0, -1);
  return s.toLowerCase().normalize("NFC");
}

/** Whether `folder` is `root` or below it, by text alone: lower-cased NFC, on a separator boundary. */
export function insideByText(folder: string, root: string, pathImpl: path.PlatformPath = path): boolean {
  const f = textKey(folder, pathImpl);
  const r = textKey(root, pathImpl);
  if (f === r) return true;
  return f.startsWith(r.endsWith(pathImpl.sep) ? r : `${r}${pathImpl.sep}`);
}

/** One part of a path as text: lower-cased, then NFC (as `textKey`). */
function partKey(part: string): string {
  return part.toLowerCase().normalize("NFC");
}

/** Whether `parts` starts with `prefix`, part by part, compared as `partKey`. */
function startsWithParts(parts: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= parts.length && prefix.every((part, i) => partKey(part) === partKey(parts[i]));
}

/** A root that doesn't exist yet: its nearest existing folder's identity, and the parts of the root's path below that folder. */
type Anchor = { id: Identity; rest: string[] };

/**
 * The anchor of `root`, which doesn't exist: walks up past missing parts
 * (ENOENT, ENOTDIR) to the first folder that exists. Any other error is
 * thrown, as is a path none of whose folders exist.
 */
function anchorOf(root: string, fs: IdentityFs, pathImpl: path.PlatformPath): Anchor {
  const rest = [pathImpl.basename(root)];
  let current = pathImpl.dirname(root);
  for (;;) {
    try {
      return { id: fs.stat(current), rest };
    } catch (error) {
      const parent = pathImpl.dirname(current);
      if (!isMissing(error) || parent === current) throw error;
      rest.unshift(pathImpl.basename(current));
      current = parent;
    }
  }
}

/**
 * The real path of `dir`, or, when it doesn't exist yet, of its nearest
 * existing ancestor with the rest appended. Walks up only past a missing part
 * (ENOENT, ENOTDIR); any other error is thrown, since the path may lead
 * anywhere past it.
 */
function realPathOfNearest(dir: string, fs: IdentityFs, pathImpl: path.PlatformPath): string {
  const rest: string[] = [];
  let current = dir;
  for (;;) {
    try {
      return pathImpl.join(fs.realpath(current), ...rest);
    } catch (error) {
      const parent = pathImpl.dirname(current);
      if (!isMissing(error) || parent === current) throw error;
      rest.unshift(pathImpl.basename(current));
      current = parent;
    }
  }
}

export type FolderCheckOptions = {
  /**
   * The candidate may not exist yet (the smoke's folder): its real path is
   * taken from the nearest existing folder above it, and missing parts are
   * skipped in the identity walk. Otherwise (the backup's chosen folder) a
   * candidate that can't be resolved is "unchecked".
   */
  mayBeMissing?: boolean;
  /** `path.posix` or `path.win32` in tests; the OS's own by default. */
  path?: path.PlatformPath;
};

/**
 * Whether the folder `folder` is one of `roots` or inside one, by identity and
 * by text (see the header), or null when it is neither. Every root is checked
 * before the walk, so a root that can't be read refuses even when the
 * candidate is elsewhere.
 */
export function folderInside(folder: string, roots: readonly string[], fs: IdentityFs, options: FolderCheckOptions = {}): FolderOverlap | null {
  const p = options.path ?? path;
  const mayBeMissing = options.mayBeMissing ?? false;
  const given = p.normalize(folder);
  const unchecked = (at: string, error: unknown): FolderOverlap => ({ kind: "unchecked", path: at, code: codeOf(error) });

  let real: string;
  try {
    real = mayBeMissing ? realPathOfNearest(given, fs, p) : fs.realpath(given);
  } catch (error) {
    return unchecked(given, error);
  }

  // A root that exists has its identity; one that doesn't (ENOENT only) has an
  // anchor instead, since a candidate that doesn't exist either may be a
  // spelling of it that no text matches (a firmlink above it).
  const known: Array<{ root: string; id: Identity | null; anchor: Anchor | null; texts: string[] }> = [];
  for (const root of roots) {
    let id: Identity | null = null;
    try {
      id = fs.stat(root);
    } catch (error) {
      if (codeOf(error) !== "ENOENT") return unchecked(root, error);
    }
    try {
      const anchor = id === null ? anchorOf(root, fs, p) : null;
      known.push({ root, id, anchor, texts: [root, id === null ? realPathOfNearest(root, fs, p) : fs.realpath(root)] });
    } catch (error) {
      return unchecked(root, error);
    }
  }

  for (const candidate of [given, real]) {
    const hit = known.find((k) => k.texts.some((text) => insideByText(candidate, text, p)));
    if (hit) return { kind: "inside", root: hit.root };
  }

  for (const start of [given, real]) {
    // `below`: the parts of `start` under the folder being looked at.
    const below: string[] = [];
    for (let at = start; ; ) {
      let id: Identity | null = null;
      try {
        id = fs.stat(at);
      } catch (error) {
        if (!(mayBeMissing && isMissing(error))) return unchecked(at, error);
      }
      if (id !== null) {
        const here = id;
        const hit = known.find(
          (k) => (k.id !== null && sameIdentity(here, k.id)) || (k.anchor !== null && sameIdentity(here, k.anchor.id) && startsWithParts(below, k.anchor.rest)),
        );
        if (hit) return { kind: "inside", root: hit.root };
      }
      const parent = p.dirname(at);
      if (parent === at) break;
      below.unshift(p.basename(at));
      at = parent;
    }
  }
  return null;
}
