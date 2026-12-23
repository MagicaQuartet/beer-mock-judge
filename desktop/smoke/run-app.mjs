// The in-app smoke (§13; #112, #123), run in CI on each runner against the
// packaged app; never on the developer's machine (profile "Agent safety").
// desktop/smoke/README.md describes every driver and how each check fails
// closed.
//
//   node smoke/run-app.mjs --app <packaged executable> --dir <absolute folder> [--timeout <s>]
//                          [--profile <absolute folder>] [--lang <code> --spellcheck-control <its JSON>]
//                          [--refusal-dir <absolute folder>]
//
// Starts the app with BEER_MOCK_JUDGE_SMOKE_DIR=<dir>, which keeps its data in
// <dir>/BeerMockJudge and runs src/smoke.ts inside it. Its checks, in order
// (desktop/smoke/README.md lists each one): the splash before the first ready
// line; the server child's env, permission model, file limit and (Windows)
// temporary folder; the window's origin and isolation; a signup and its Secure
// cookie on http://127.0.0.1, written in session-data/ (the cookie files of an
// earlier version, which this driver plants first, removed); the invite
// link's 링크 복사 in a new room (a real click, the clipboard read back, the
// permission asked for by name); a restart on a new port keeping the session
// with the history cleared; blocked navigation and window.open (other
// loopback addresses included); renderer crashes (reloaded, then given up on,
// then brought back by the menu's 다시 불러오기); a server killed on a page and
// started again from its dialog onto that page, the dead server's origin
// dropped when it failed; exit 22 from the database locked across a restart,
// its dialog and log line, and its 다시 시작 (pressed once the smoke released
// the lock) reaching ready; on macOS a paused server (SIGSTOP): the splash's
// hint, the slow start's question, the slow stop's question answered
// 강제 종료, then a clean start; SQLite's temporary folder and session-data/
// at 0700 (macOS); the Time Machine exclusions (macOS); the log's home folder
// as ~ (the log must lie under the home folder) and no VACUUM error in any
// start's summary; the backup's protected folders and copy; this driver's
// second launch while the first was starting; with --lang, no spellcheck
// dictionary download; and, as the app quits, that the quit's stop ended the
// server with exit 0 and every failure the smoke named came. The app quits
// itself and writes <dir>/smoke-report.json. This driver then checks the
// report (every check, no failure, ok, `completed: true`, and the --lang check
// when --lang is given), that the app exited 0, that the install folder the
// app protects from backups is the one it launched (the .app on macOS, the
// executable's folder on Windows), and that no server it started is left
// running.
//
// While it runs, a second launch on the same data, started as soon as the
// first wrote its first log line (while its server starts), must be turned
// away by the single-instance lock (per userData) and quit by itself with 0,
// never reaching main(). Before all that, a launch with
// BEER_MOCK_JUDGE_SMOKE_DIR set to the folder above the real app folder (which
// would make the smoke's folder the real one) must be refused: exit
// SMOKE_DIR_REFUSED_EXIT, with the real folder left as it was
// (src/smoke-dir.ts). On a timeout it kills the app, or the second, by its PID.
//
// --profile (Windows): a simulated account folder, e.g. one whose name has
// Hangul and a space. Every launch gets USERPROFILE, LOCALAPPDATA, APPDATA,
// TEMP and TMP inside it, and runs a copy of the app's folder at
// <profile>\AppData\Local\Programs\beer-mock-judge-desktop, where the
// per-user installer puts it, copied through Node's JS walk (Node 22.24.0's
// native folder copy writes a non-ASCII destination to a mis-encoded sibling
// on Windows: gotchas/tooling/windows-and-binaries.md) and checked before any
// launch. Give a --dir inside it too, so the log lies under the home folder.
//
// --lang <code>: launches with Chromium's --lang=<code>, whose locale picks
// the spellcheck dictionary a session queues (Windows downloads a missing one).
// It needs --spellcheck-control, the JSON spellcheck-control.mjs wrote in an
// earlier step: the app's "no download" check counts only when that control
// shows a download (`spellcheckControlProblem`, a check here too), and is a
// SKIP otherwise.
//
// A check whose control or precondition failed is printed as SKIP, never PASS
// (that one's own FAIL counts): the one-launch-line check needs the second
// launch to have run, and the planted file's check needs exit 21 to have come.
//
// --refusal-dir: after the main run, one more launch on a fresh smoke folder
// there, with a file that isn't a database planted as the database and a plan
// naming exit 21 (`SMOKE_PLAN_FILE`). The app must show exit 21's dialog and
// log line, answer 종료, quit by itself with 0, and leave the file byte for
// byte, with no backup or journal beside it.
//
// It removes only folders inside RUNNER_TEMP or the OS's temporary folder
// (`scratchRemovalProblem`): the --profile install copy and --refusal-dir are
// checked before anything runs.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

// The app's own helpers (build/smoke-lib.js), so the real folder is the one the app computes.
const lib = createRequire(import.meta.url)("../build/smoke-lib.js");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i === -1 || !process.argv[i + 1]) {
    if (fallback !== undefined) return fallback;
    throw new Error(`missing ${name}`);
  }
  return process.argv[i + 1];
}

/** An absolute folder argument in the platform's form (on Windows, with \ only), or null when it isn't given. */
function folderArg(name) {
  const value = arg(name, "");
  if (value === "") return null;
  if (!path.isAbsolute(value)) throw new Error(`${name} must be absolute`);
  return path.resolve(value);
}

let app = path.resolve(arg("--app"));
const dir = arg("--dir");
const timeoutMs = Number(arg("--timeout", "360")) * 1000;
const profile = folderArg("--profile");
const lang = arg("--lang", "");
const spellcheckControl = arg("--spellcheck-control", "");
const refusalDir = folderArg("--refusal-dir");
if (!path.isAbsolute(dir)) throw new Error("--dir must be absolute");
if (lang !== "" && !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(lang)) throw new Error("--lang must be a locale such as ko or en-US");
if (lang !== "" && spellcheckControl === "") throw new Error("--lang needs --spellcheck-control <the JSON spellcheck-control.mjs wrote>");
const appArgs = lang === "" ? [] : [`--lang=${lang}`];

let failures = 0;
/** An invite link's code, out of a line for the public Actions log (the in-app smoke already leaves it out of its report). */
const withoutCodes = (line) => line.replace(/\/join\/[^/?#"\s\\]+/g, "/join/<code>");
const check = (name, ok, detail) => {
  if (!ok) failures++;
  process.stdout.write(withoutCodes(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`) + "\n");
};
/** A check whose control or precondition failed: SKIP, never PASS; that one's FAIL already counts. */
const skip = (name, reason) => process.stdout.write(withoutCodes(`SKIP ${name} — skipped: ${reason}`) + "\n");
/** `check`, or `skip` with `reason` when the control (`controlOk`) failed. */
const gated = (controlOk, reason, name, ok, detail) => (controlOk ? check(name, ok, detail) : skip(name, reason));
const summary = () => {
  process.stdout.write(failures ? `in-app smoke FAILED (${failures})\n` : "in-app smoke passed\n");
  process.exitCode = failures ? 1 : 0;
};

/** Removes `folder`, which must lie inside RUNNER_TEMP or the temporary folder (a folder named on the command line). */
function removeScratch(folder) {
  const problem = lib.scratchRemovalProblem(folder);
  if (problem !== null) throw new Error(`refusing to remove ${folder}: ${problem}`);
  rmSync(folder, { recursive: true, force: true });
}

// Where the per-user installer puts the app under --profile (a copy: the packaged folder stays as built).
const installed = profile === null ? null : path.join(profile, "AppData", "Local", "Programs", "beer-mock-judge-desktop");
for (const [name, folder] of [
  ["--profile's install copy", installed],
  ["--refusal-dir", refusalDir],
]) {
  const problem = folder === null ? null : lib.scratchRemovalProblem(folder);
  if (problem !== null) throw new Error(`${name} would be removed, and may not be: ${problem}`);
}

/** Every launch's environment: this driver's, or the simulated account's (--profile). */
let launchEnv = { ...process.env };
if (profile !== null) {
  if (process.platform !== "win32") throw new Error("--profile is for Windows");
  const local = path.join(profile, "AppData", "Local");
  const roaming = path.join(profile, "AppData", "Roaming");
  const temp = path.join(local, "Temp");
  for (const folder of [local, roaming, temp]) mkdirSync(folder, { recursive: true });
  launchEnv = { ...launchEnv, USERPROFILE: profile, LOCALAPPDATA: local, APPDATA: roaming, TEMP: temp, TMP: temp };
  removeScratch(installed);
  // Every launch below runs this copy: the files it relies on must be there, or nothing runs.
  const needed = [path.basename(app), path.join("resources", "app.asar"), path.join("resources", "server", "server-entry.js"), path.join("resources", "server", ".next", "static")];
  const copyProblems = lib.copyFolderProblems(path.dirname(app), installed, needed);
  app = path.join(installed, path.basename(app));
  process.stdout.write(`profile ${profile}\napp ${app}\n`);
  check(`the app's folder was copied whole to ${installed}, ${path.basename(app)}, app.asar and the server's .next/static included`, copyProblems.length === 0, copyProblems);
  if (copyProblems.length > 0) {
    // Every launch would fail to spawn: stop here (--profile is Windows-only, where stdout to a pipe is written synchronously).
    summary();
    process.exit();
  }
}
mkdirSync(dir, { recursive: true });

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Chromium's fatal messages reach stderr only with logging on.
const envWith = (smokeDir) => ({ ...launchEnv, BEER_MOCK_JUDGE_SMOKE_DIR: smokeDir, ELECTRON_ENABLE_LOGGING: "1", ELECTRON_ENABLE_STACK_DUMPING: "1" });
/** Starts the app with `smokeDir`; resolves with how it exited, killing it by its PID after `ms`. */
function launch(ms, smokeDir = dir) {
  const proc = spawn(app, appArgs, { env: envWith(smokeDir), stdio: "inherit" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (proc.pid) process.kill(proc.pid, "SIGKILL");
  }, ms);
  return new Promise((resolve) => {
    proc.on("error", (error) => resolve({ error: error.message, timedOut }));
    proc.on("exit", (code, signal) => resolve({ code, signal, timedOut }));
  }).finally(() => clearTimeout(timer));
}

/**
 * The app's report in `smokeDir`, its checks printed as `[label]` lines; null when it wrote none.
 * A report the app cut short (a quit before its last step, `completed` not true) fails, whatever
 * its checks say. A check the app skipped (its control failed in the app, `skipped`) is a SKIP
 * line, as is one `skipReason` returns a reason for (its control ran outside the app); the report
 * isn't ok with a skip in it.
 */
function readReport(smokeDir, label, skipReason = () => null) {
  const reportFile = path.join(smokeDir, "smoke-report.json");
  if (!existsSync(reportFile)) {
    check(`${label}: smoke-report.json written`, false);
    return null;
  }
  const report = JSON.parse(readFileSync(reportFile, "utf8"));
  for (const c of report.checks ?? []) {
    const reason = typeof c.skipped === "string" ? c.skipped : skipReason(c);
    if (reason !== null) skip(`[${label}] ${c.name}`, reason);
    else check(`[${label}] ${c.name}`, c.ok === true, c.detail);
  }
  check(`${label}: report has no failure`, report.failure === null, report.failure ?? undefined);
  check(`${label}: report ran to its last step (completed)`, report.completed === true, { checks: (report.checks ?? []).length });
  check(`${label}: report is ok`, report.ok === true);
  return report;
}

// The real app folder as the app computes it (paths.ts userDataFolder), from the environment the
// app gets, and the smoke folder that would make the smoke's folder that one.
const appData =
  process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Application Support")
    : (launchEnv.APPDATA ?? launchEnv.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"));
const realUserData = lib.userDataFolder(process.platform, launchEnv, appData);
const realParent = path.dirname(realUserData);
/** Every entry under the real app folder with its size and modification time, or null when it doesn't exist. */
const realSnapshot = () =>
  existsSync(realUserData)
    ? readdirSync(realUserData, { recursive: true })
        .map((entry) => {
          const stat = lstatSync(path.join(realUserData, entry));
          return `${entry}:${stat.size}:${stat.mtimeMs}`;
        })
        .sort()
    : null;
const realBefore = realSnapshot();
const reportBefore = existsSync(path.join(realParent, "smoke-report.json"));
const refused = await launch(60_000, realParent);
const realAfter = realSnapshot();

// main() writes the log's first line, and runs only once the app holds the single-instance lock
// (main.ts), then goes on without a break to start its server: the second launch goes as soon as
// that line is there, to reach the first app while its server starts.
const logFile = path.join(dir, "BeerMockJudge", "logs", "main.log");
const LAUNCH_LINE = /맥주 모의 심사 \S+ 시작 \(Electron /;
const launchLines = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter((line) => LAUNCH_LINE.test(line)).length : 0);
// Where versions before session-data/ had Chromium keep the cookie database (userData itself on
// macOS, its Network/ on Windows): the app removes these at launch, and the in-app smoke checks
// that none is left (src/smoke.ts).
for (const name of ["Cookies", "Cookies-journal", path.join("Network", "Cookies"), path.join("Network", "Cookies-journal")]) {
  const file = path.join(dir, "BeerMockJudge", name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "planted by desktop/smoke/run-app.mjs\n");
}
let firstDone = false;
const first = launch(timeoutMs).then((result) => {
  firstDone = true;
  return result;
});
const second = (async () => {
  for (let waited = 0; launchLines() === 0 && !firstDone && waited < timeoutMs; waited += 50) await sleep(50);
  if (launchLines() === 0) return { notLaunched: "the first launch never wrote its log line" };
  const started = Date.now();
  return { ...(await launch(60_000)), ms: Date.now() - started };
})();
const exit = await first;
const secondExit = await second;
const timedOut = exit.timedOut;

check(
  `a smoke folder that is the real app folder's parent (${realParent}) is refused: exit ${lib.SMOKE_DIR_REFUSED_EXIT}`,
  !refused.timedOut && refused.signal === null && refused.code === lib.SMOKE_DIR_REFUSED_EXIT,
  refused,
);
// Says something only about a launch that ran and was refused: one that never started touched nothing.
check(
  "the refused launch left the real app folder as it was, and wrote no report beside it",
  refused.code === lib.SMOKE_DIR_REFUSED_EXIT &&
    JSON.stringify(realAfter) === JSON.stringify(realBefore) &&
    existsSync(path.join(realParent, "smoke-report.json")) === reportBefore,
  { refused, realUserData, before: realBefore, after: realAfter },
);
check("app exited on its own, with 0", !timedOut && exit.code === 0, exit);
check(
  "a second launch on the same data quit by itself with 0 (single-instance lock)",
  secondExit.notLaunched === undefined && !secondExit.timedOut && secondExit.signal === null && secondExit.code === 0,
  secondExit,
);
// Says something only when the second launch ran: one that never started wrote no line either.
if (secondExit.notLaunched === undefined && secondExit.error === undefined) {
  check("only the first launch reached main() (one launch line in the log)", launchLines() === 1, { launchLines: launchLines() });
} else {
  skip("only the first launch reached main() (one launch line in the log)", "the second launch never ran");
}
// The app's "no spellcheck download" check (with --lang) says something only when the control,
// run in an earlier step (spellcheck-control.mjs), showed a download: that control is a check here.
const langCheck = `with --lang=${lang} `;
const spellcheckGate =
  lang === "" ? null : lib.spellcheckControlProblem(existsSync(spellcheckControl) ? readFileSync(spellcheckControl, "utf8") : null, lang);
if (lang !== "") check(`the spellcheck control (${spellcheckControl}) showed a dictionary download with --lang=${lang}`, spellcheckGate === null, spellcheckGate ?? undefined);
const report = readReport(dir, "app", (c) => (spellcheckGate !== null && typeof c.name === "string" && c.name.startsWith(langCheck) ? spellcheckGate : null));
if (report !== null) {
  process.stdout.write(`electron ${report.versions?.electron}, chrome ${report.versions?.chrome}, node ${report.versions?.node}, ${report.platform}-${report.arch}\n`);
  if (lang !== "") {
    check(`the report has the ${langCheck.trim()} spellcheck check`, (report.checks ?? []).some((c) => typeof c.name === "string" && c.name.startsWith(langCheck)), {
      checks: (report.checks ?? []).length,
    });
  }
  // The folder main.ts protects first (backup-target.ts installFolder), from the app's own
  // process.execPath, against the executable this driver launched.
  const launchedInstall = process.platform === "darwin" ? path.resolve(app, "..", "..", "..") : path.dirname(app);
  const sameFolder = (a, b) => {
    try {
      const [x, y] = [realpathSync.native(a), realpathSync.native(b)];
      return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
    } catch {
      return false;
    }
  };
  check(
    `the install folder the app protects from backups is the one launched (${launchedInstall})`,
    typeof report.protectedFolders?.[0] === "string" && sameFolder(report.protectedFolders[0], launchedInstall),
    { layout: report.layout, protectedFolders: report.protectedFolders },
  );
  // Give a dying server a moment, then nothing the app started may be left.
  await sleep(2000);
  const left = (report.serverPids ?? []).filter((pid) => typeof pid === "number" && alive(pid));
  check("no server process left after quitting", (report.serverPids ?? []).length > 0 && left.length === 0, { serverPids: report.serverPids, left });
}

// Exit 21 shown live: a file that isn't a database where the database goes, and the plan that
// names it, so the app expects exactly that failure (src/smoke.ts).
if (refusalDir !== null) {
  removeScratch(refusalDir);
  const paths = lib.appPaths(path.join(refusalDir, "BeerMockJudge"));
  mkdirSync(paths.data, { recursive: true });
  const planted = Buffer.from("이 파일은 데이터베이스가 아닙니다 (desktop/smoke/run-app.mjs)\n".repeat(128), "utf8");
  writeFileSync(paths.database, planted);
  writeFileSync(path.join(refusalDir, lib.SMOKE_PLAN_FILE), `${JSON.stringify({ serverFailure: 21 })}\n`);
  // Longer than the app's own watchdog for a planted failure (src/smoke.ts, 120 s), so the app
  // writes its report before this kill could come.
  const refusal = await launch(180_000, refusalDir);
  check("with a file that isn't a database as the database, the app quit by itself with 0 (exit 21's dialog answered 종료)", !refusal.timedOut && refusal.signal === null && refusal.code === 0, refusal);
  const report21 = readReport(refusalDir, "exit 21");
  const beside = readdirSync(paths.data).filter((name) => name !== path.basename(paths.database) && name !== path.basename(paths.sqliteTemp));
  // Says something only about a launch that ran, met the file (the app saw exit 21) and quit by
  // itself: one that never met it left the file untouched too.
  const met = refusal.code === 0 && (report21?.provoked ?? []).some((p) => p?.exit?.code === 21);
  gated(met, "the app never saw exit 21", "the planted file is left byte for byte, with no backup or journal beside it", readFileSync(paths.database).equals(planted) && beside.length === 0, {
    refusal,
    besideIt: beside,
  });
}

summary();
