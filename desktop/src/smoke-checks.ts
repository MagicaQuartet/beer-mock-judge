// What the CI smoke (smoke.ts, inside the app) and its drivers
// (desktop/smoke/*.mjs, through build/smoke-lib.js) judge, and the smoke's own
// fail-closed bookkeeping (`FailureLedger`), the folders a driver may remove
// and the copies it makes, kept free of Electron so it is unit-tested (#123).
import { cpSync, existsSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { UnaskedExit } from "./exit-dialog";
import { insideByText } from "./folder-check";

/**
 * The file a driver writes in the smoke folder to name the server failure it
 * provokes before launching the app (a non-database file as the database:
 * exit 21). The in-app smoke expects that one failure, once, and fails on
 * any other, or when it never comes.
 */
export const SMOKE_PLAN_FILE = "smoke-expect.json";

/**
 * The exits a driver may plant: the entry's refusals whose dialog offers only
 * 종료 (exit-dialog.ts, `restart: false`), which is what the smoke checks a
 * planted failure's dialog for. 22, 24 and 25 offer 다시 시작 too, and 23
 * shows no dialog until every port has failed (README "Exit codes").
 */
const PLANNABLE_EXITS = [20, 21];

export type SmokePlan = { serverFailure: number };

/** The driver's plan (`SMOKE_PLAN_FILE`'s text, or null without one): exactly `{"serverFailure": <exit code>}`. */
export function parseSmokePlan(text: string | null): { plan: SmokePlan | null } | { error: string } {
  if (text === null) return { plan: null };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: `${SMOKE_PLAN_FILE} isn't JSON` };
  }
  const keys = value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
  const code = (value as { serverFailure?: unknown } | null)?.serverFailure;
  if (keys.length !== 1 || keys[0] !== "serverFailure" || typeof code !== "number" || !PLANNABLE_EXITS.includes(code)) {
    return { error: `${SMOKE_PLAN_FILE} must be {"serverFailure": <one of ${PLANNABLE_EXITS.join(", ")}>}` };
  }
  return { plan: { serverFailure: code } };
}

/**
 * The server's message a failure dialog shows (exit-dialog.ts `detail`: the
 * lines between "서버 메시지:" and the log file's line), or null when it
 * shows none.
 */
export function dialogServerMessage(detail: string): string | null {
  const match = /(?:^|\n)서버 메시지:\n([\s\S]*?)\n\n로그 파일: [^\n]*$/.exec(detail);
  return match ? match[1] : null;
}

/** SYSTEM and the Administrators group: with the account itself, the only SIDs a DACL may grant on the app's TLS folder and key, or own them. */
const ALWAYS_ALLOWED = ["S-1-5-18", "S-1-5-32-544"];
/**
 * Creator Owner and Owner Rights, allowed only in an inherit-only ACE (`IO`),
 * which grants nothing on the object itself; a child it is inherited by gets
 * its own creator's SID instead.
 */
const INHERIT_ONLY_ALLOWED = ["S-1-3-0", "S-1-3-4"];
const ALLOW_TYPES = ["A", "OA", "XA", "ZA"];
const DENY_TYPES = ["D", "OD", "XD"];

/**
 * The full SIDs Windows itself reads from an object's SDDL
 * (`RawSecurityDescriptor`): the owner's, and each DACL entry's in order
 * (null for an entry without one). SDDL writes well-known accounts as aliases,
 * and some only mean something on that computer: the GitHub runner's account
 * is the built-in Administrator (RID 500), which SDDL writes as `LA`, owner
 * `O:LA` included. So the aliases are never matched by name or RID here, only
 * through what Windows resolved them to.
 */
export type ResolvedSids = { owner: string | null; aces: ReadonlyArray<string | null> };

/**
 * What lets anyone but SYSTEM, the Administrators group and `userSid` (the
 * account's own SID, from its token) into the object whose SDDL is `sddl`
 * (`(Get-Acl -LiteralPath …).Sddl`), judged on the full SIDs in `resolved`:
 * an allowing ACE for any other SID (Everyone `WD`, Users `BU`, Authenticated
 * Users `AU`, Guests `BG`, Interactive `IU` among them), an owner outside
 * those three (an owner may always read and change the DACL: READ_CONTROL and
 * WRITE_DAC), a null DACL (`NO_ACCESS_CONTROL`), no DACL, or anything it
 * can't read (a conditional ACE, an unknown ACE type, an entry Windows gave
 * no SID for, or entries that don't line up with Windows'). Empty when
 * nothing does. By SID, never by account name, which Windows localizes. Deny
 * ACEs only take access away and pass.
 */
export function daclProblems(sddl: string, userSid: string, resolved: ResolvedSids): string[] {
  const allowed = new Set([...ALWAYS_ALLOWED, userSid.toUpperCase()]);
  const problems: string[] = [];
  const owner = resolved.owner?.toUpperCase() ?? null;
  if (owner === null) problems.push("no owner SID");
  else if (!allowed.has(owner)) problems.push(`owned by ${owner}, which can always read and change the DACL`);
  const at = sddl.indexOf("D:");
  if (at === -1) return [...problems, "no DACL (D:) in the SDDL"];
  let rest = sddl.slice(at + 2);
  const flags = /^[A-Z_]*/.exec(rest)?.[0] ?? "";
  rest = rest.slice(flags.length);
  if (flags.includes("NO_ACCESS_CONTROL")) problems.push("a null DACL (NO_ACCESS_CONTROL) lets everyone in");
  let index = 0;
  while (rest.startsWith("(")) {
    const end = rest.indexOf(")");
    const ace = end === -1 ? rest.slice(1) : rest.slice(1, end);
    rest = end === -1 ? "" : rest.slice(end + 1);
    const full = resolved.aces[index++]?.toUpperCase() ?? null;
    const fields = ace.split(";");
    if (end === -1 || fields.length !== 6 || ace.includes("(")) {
      problems.push(`an ACE it can't read: (${ace}`);
      continue;
    }
    const [type, aceFlags, , , , sid] = fields;
    if (full === null || (sid.toUpperCase().startsWith("S-") && sid.toUpperCase() !== full)) {
      problems.push(`an ACE whose SID Windows didn't resolve to ${sid}: (${ace}) → ${full ?? "none"}`);
      continue;
    }
    if (DENY_TYPES.includes(type)) continue;
    if (!ALLOW_TYPES.includes(type)) {
      problems.push(`an ACE of type ${type}: (${ace})`);
      continue;
    }
    if (allowed.has(full)) continue;
    const flagPairs: string[] = aceFlags.match(/../g) ?? [];
    if (INHERIT_ONLY_ALLOWED.includes(full) && flagPairs.includes("IO")) continue;
    problems.push(`allows ${sid}${sid.toUpperCase() === full ? "" : ` (${full})`}: (${ace})`);
  }
  if (index !== resolved.aces.length) problems.push(`the SDDL has ${index} ACE(s), Windows read ${resolved.aces.length}`);
  if (rest !== "" && !rest.startsWith("S:")) problems.push(`unread after the DACL: ${rest.slice(0, 80)}`);
  return problems;
}

/** A failure the smoke provokes: keyed by its exit, used once, answered as named. */
export type ExpectedFailure = {
  what: string;
  matches(exit: UnaskedExit): boolean;
  answer: "restart" | "quit";
  /** Runs just before the answer: what caused the failure is released before 다시 시작. */
  beforeAnswer?(): void;
};

/**
 * The smoke's own fail-closed bookkeeping (smoke.ts): the run's first
 * failure, and the one server failure it names before provoking it. Any other
 * server failure fails the run and is answered 종료 (the last button); a named
 * one matches once (a repeat fails), and is answered as named, where a
 * 다시 시작 its dialog doesn't offer fails the run; a named one still pending
 * at the quit fails it too.
 */
export class FailureLedger {
  private first: string | null = null;
  private named: ExpectedFailure | null = null;

  /** The run's first failure, or null. */
  get failure(): string | null {
    return this.first;
  }

  /** Records a failure of the run; the first one is kept. */
  fail(reason: string): void {
    this.first ??= reason;
  }

  /** Names the failure the next step provokes. Throws while another is named: one at a time. */
  expect(failure: ExpectedFailure): void {
    if (this.named !== null) throw new Error(`a failure is already expected: ${this.named.what}`);
    this.named = failure;
  }

  /**
   * A server failure and its dialog: the index of the button to press. For
   * the named failure, `seen` runs first (the smoke records it and checks its
   * dialog), then its `beforeAnswer`; either throwing fails the run.
   */
  answer(exit: UnaskedExit, dialog: { message: string; buttons: readonly string[] }, seen: (named: ExpectedFailure) => void = () => {}): number {
    const last = dialog.buttons.length - 1;
    const named = this.named;
    if (named === null || !named.matches(exit)) {
      this.fail(`server failed: ${dialog.message} (${JSON.stringify(exit)})`);
      return last;
    }
    this.named = null;
    for (const step of [() => seen(named), () => named.beforeAnswer?.()]) {
      try {
        step();
      } catch (error) {
        this.fail(`${named.what}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (named.answer === "quit") return last;
    const restart = dialog.buttons.indexOf("다시 시작");
    if (restart === -1) {
      this.fail(`${named.what}: its dialog offers no 다시 시작 (${dialog.buttons.join(", ")})`);
      return last;
    }
    return restart;
  }

  /** At the quit: a named failure that never came fails the run. Its name, or null when none is pending. */
  finish(): string | null {
    const named = this.named;
    if (named === null) return null;
    this.fail(`${named.what} never came`);
    return named.what;
  }
}

/**
 * Why a smoke driver must not remove `folder` (a recursive rmSync of a folder
 * named on its command line), or null when it may: it must be absolute, lie
 * inside one of `roots` (the runner's RUNNER_TEMP, the OS's temporary
 * folder) without being one, or be exactly one of `exact`, and neither be one
 * of `homes` nor hold one. As text, normalized, lower-cased and NFC
 * (`insideByText`), so on Windows another letter case still matches and `..`
 * can't climb out.
 */
export function removalProblem(
  folder: string,
  roots: readonly string[],
  homes: readonly string[],
  p: path.PlatformPath = path,
  exact: readonly string[] = [],
): string | null {
  if (!p.isAbsolute(folder)) return `${folder} is not absolute`;
  const resolved = p.resolve(folder);
  const usable = roots.filter((root) => root !== "" && p.isAbsolute(root));
  const home = homes.find((h) => h !== "" && insideByText(h, resolved, p));
  if (home !== undefined) return `${resolved} is the home folder (${home}) or holds it`;
  if (exact.some((e) => p.isAbsolute(e) && insideByText(resolved, e, p) && insideByText(e, resolved, p))) return null;
  const root = usable.find((r) => insideByText(r, resolved, p));
  if (root !== undefined) return `${resolved} is a temporary folder's root (${root}) or holds it`;
  if (!usable.some((r) => insideByText(resolved, r, p))) return `${resolved} is not inside ${usable.join(" or ") || "a temporary folder"}`;
  return null;
}

/** The real path of `p`, or null when it can't be read (a folder not made yet). */
function realOrNull(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * The folder name of packaged-server.mjs's WOF copy of the bundle: ASCII, so
 * nothing but the WOF compression differs from a plain install, directly
 * under the account's real %LOCALAPPDATA%, on the volume an install lives on.
 */
export const WOF_CHECK_FOLDER = "bmj-wof-check";

/**
 * Where packaged-server.mjs puts its WOF copy: `WOF_CHECK_FOLDER` under the
 * real path of %LOCALAPPDATA%, or null off a runner (RUNNER_TEMP unset), or
 * when %LOCALAPPDATA% is unset, relative or can't be read.
 */
export function wofCheckFolder(
  env: Readonly<Record<string, string | undefined>> = process.env,
  real: (p: string) => string | null = realOrNull,
  p: path.PlatformPath = path,
): string | null {
  const local = env.LOCALAPPDATA ?? "";
  if ((env.RUNNER_TEMP ?? "") === "" || local === "" || !p.isAbsolute(local)) return null;
  const resolved = real(local);
  return resolved === null ? null : p.join(resolved, WOF_CHECK_FOLDER);
}

/**
 * `removalProblem` for this process: inside RUNNER_TEMP or `os.tmpdir()`,
 * never `os.homedir()`, each as given and as its real path (macOS's /var is
 * /private/var; Windows' TEMP may be a short name), and for `folder` as given
 * and, when it exists, as its real path. On a runner, the WOF copy's folder
 * (`wofCheckFolder`) may be removed too, that one folder exactly.
 */
export function scratchRemovalProblem(
  folder: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  system: { tmpdir: string; homedir: string } = { tmpdir: os.tmpdir(), homedir: os.homedir() },
): string | null {
  const both = (p: string) => [p, realOrNull(p)].filter((x): x is string => x !== null);
  const roots = [env.RUNNER_TEMP ?? "", system.tmpdir].filter((r) => r !== "").flatMap(both);
  const homes = both(system.homedir);
  const wof = wofCheckFolder(env);
  const exact = wof === null ? [] : [wof];
  const real = path.isAbsolute(folder) ? realOrNull(folder) : null;
  return removalProblem(folder, roots, homes, path, exact) ?? (real === null ? null : removalProblem(real, roots, homes, path, exact));
}

/** A byte count as PowerShell printed it (digits only), or null for anything else. */
function byteCount(text: string | null): number | null {
  if (text === null || !/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/** One file `compact /exe` was given: its path for the detail, and its length and stored size as read (null without a reading). */
export type WofReading = { file: string; length: string | null; stored: string | null };

/**
 * The WOF control's verdict over `compact /exe`'s run (its exit code and
 * output) and each file it was given: what shows a file not compressed, or
 * empty when every file is and there is at least one. A file is compressed
 * when compact exited 0, its one line for the file ends with `[OK]`, and the
 * file's stored size (`GetCompressedFileSizeW`) is above 0 and below its
 * length. Not by a reparse tag: while the WOF filter runs, a WOF file shows
 * none (gotchas/tooling/windows-and-binaries.md). A stored size of 0 is a
 * file whose data is elsewhere (a cloud placeholder), not a compressed one.
 * Fails closed: a reading that isn't a plain byte count, or two files of one
 * name (compact's lines name the file alone), is a problem.
 */
export function wofFileProblems(compact: { status: number | null; stdout: string }, files: readonly WofReading[]): string[] {
  if (files.length === 0) return ["no file to compress"];
  const problems: string[] = compact.status === 0 ? [] : [`compact exited ${compact.status}`];
  const lines = compact.stdout.split(/\r?\n/).map((line) => line.trim());
  const names = files.map(({ file }) => file.split(/[\\/]/).at(-1) ?? file);
  files.forEach(({ file, length, stored }, i) => {
    const name = names[i];
    if (names.filter((other) => other === name).length > 1) {
      problems.push(`${file}: another file is named ${name} too, and compact's lines name the file alone`);
      return;
    }
    const own = lines.filter((line) => line.startsWith(name) && /^\s/.test(line.slice(name.length)));
    if (own.length !== 1) problems.push(`${file}: compact printed ${own.length} lines for it, not one`);
    else if (!own[0].endsWith("[OK]")) problems.push(`${file}: compact didn't report it [OK]: ${own[0]}`);
    const bytes = byteCount(length);
    const kept = byteCount(stored);
    if (bytes === null) problems.push(`${file}: no length read (${length ?? "no reading"})`);
    else if (kept === null) problems.push(`${file}: no stored size read (${stored ?? "no reading"})`);
    else if (kept === 0 || kept >= bytes) problems.push(`${file}: ${kept} bytes stored for ${bytes}, so not compressed`);
  });
  return problems;
}

/** The volume's file system from PowerShell's `FS <name>` line (`DriveInfo.DriveFormat`), or null without one. */
export function fileSystemName(output: string): string | null {
  return /^FS (\S+)\s*$/m.exec(output)?.[1] ?? null;
}

/**
 * Why spellcheck-control.mjs's result (its JSON, or null without one) shows
 * nothing to compare the in-app check with, or null when the npm Electron,
 * under `lang`'s locale and without `setSpellCheckerLanguages([])`, began a
 * dictionary download.
 */
export function spellcheckControlProblem(text: string | null, lang: string): string | null {
  if (text === null) return "the spellcheck control wrote no result";
  let result: { locale?: unknown; events?: unknown } | null;
  try {
    result = JSON.parse(text) as { locale?: unknown; events?: unknown } | null;
  } catch {
    return "the spellcheck control's result isn't JSON";
  }
  const locale = result?.locale;
  if (typeof locale !== "string" || !locale.startsWith(lang)) return `the spellcheck control's locale is ${String(locale)}, not ${lang}`;
  const events = Array.isArray(result?.events) ? (result.events as unknown[]) : [];
  const began = events.some((e) => (e as { event?: unknown } | null)?.event === "spellcheck-dictionary-download-begin");
  return began ? null : "the spellcheck control saw no dictionary download begin";
}

/**
 * Copies the folder `from` to `to` for a smoke driver, and what the copy
 * lacks: the copy's error, each of `needed` (relative to `from`), and any
 * entry of `from`, by count. Empty when it is all there. Through Node's JS
 * walk (a `filter`), never its native copy: Node 22.24.0's `cpSync` of a
 * folder without a filter builds the destination from UTF-8 bytes and, on
 * Windows, writes a non-ASCII one to a mis-encoded sibling with no error
 * (gotchas/tooling/windows-and-binaries.md).
 */
export function copyFolderProblems(from: string, to: string, needed: readonly string[]): string[] {
  try {
    cpSync(from, to, { recursive: true, filter: () => true });
  } catch (error) {
    return [`the copy failed: ${error instanceof Error ? error.message : String(error)}`];
  }
  const problems = needed.filter((entry) => !existsSync(path.join(to, entry))).map((entry) => `${entry} is missing from the copy`);
  const count = (folder: string) => {
    try {
      return readdirSync(folder, { recursive: true }).length;
    } catch {
      return -1;
    }
  };
  const [source, copied] = [count(from), count(to)];
  if (source < 0 || copied !== source) problems.push(`the copy has ${copied < 0 ? "no" : copied} of ${source} entries`);
  return problems;
}
