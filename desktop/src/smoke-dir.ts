// The CI smoke's folder (BEER_MOCK_JUDGE_SMOKE_DIR; smoke.ts runs the smoke):
// the app then keeps its files in `<dir>/BeerMockJudge` instead of the user's
// app folder. Kept out of smoke.ts, which imports Electron, so the check is
// unit-tested.
import path from "node:path";
import { APP_FOLDER } from "./constants";
import { folderInside, type IdentityFs } from "./folder-check";

/** The app's exit code when the smoke folder is refused, before anything is written (EX_USAGE). */
export const SMOKE_DIR_REFUSED_EXIT = 64;

/** The smoke folder: `BEER_MOCK_JUDGE_SMOKE_DIR` when it is an absolute path, otherwise null (no smoke). */
export function smokeDirFrom(env: Readonly<Record<string, string | undefined>>): string | null {
  const dir = env.BEER_MOCK_JUDGE_SMOKE_DIR;
  return dir && path.isAbsolute(dir) ? dir : null;
}

/** The app folder the smoke uses in place of the real one. */
export function smokeUserData(dir: string, p: path.PlatformPath = path): string {
  return p.join(dir, APP_FOLDER);
}

/**
 * Why `dir` can't be the smoke folder, or null. The smoke signs up a user and
 * writes its own database, certificate, log and settings in
 * `smokeUserData(dir)`, so that folder may not be the app's real one
 * (`realUserData()`, `userDataFolder` in paths.ts) nor inside it: a `dir`
 * equal to the OS's app data folder (macOS) or `%LOCALAPPDATA%` (Windows)
 * would make it the real one, and a `dir` equal to the real folder, or
 * inside it, would put it inside. Compared as `folderInside` does (folder
 * identity up the path, with symlinks resolved, and case-folded text), for a
 * folder that may not exist yet. A real folder that can't be named (no
 * `LOCALAPPDATA`) or a path that can't be checked refuses as well. Any other
 * folder passes, the runners' temp folders included (`%LOCALAPPDATA%\Temp\…`
 * on Windows is beside the real folder, not in it).
 */
export function smokeDirProblem(dir: string, realUserData: () => string, fs: IdentityFs, p: path.PlatformPath = path): string | null {
  let real: string;
  try {
    real = realUserData();
  } catch (error) {
    return `BEER_MOCK_JUDGE_SMOKE_DIR is refused: the app's real data folder can't be determined (${error instanceof Error ? error.message : String(error)}).`;
  }
  const smokeFolder = smokeUserData(dir, p);
  const overlap = folderInside(smokeFolder, [real], fs, { mayBeMissing: true, path: p });
  if (overlap === null) return null;
  if (overlap.kind === "unchecked") {
    return `BEER_MOCK_JUDGE_SMOKE_DIR is refused: whether ${smokeFolder} is the app's real data folder (${real}) or inside it can't be checked (${overlap.code}: ${overlap.path}).`;
  }
  return `BEER_MOCK_JUDGE_SMOKE_DIR is refused: the smoke would keep its files in ${smokeFolder}, which is the app's real data folder (${real}) or inside it. Use another folder.`;
}
