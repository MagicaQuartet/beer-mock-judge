// The in-app smoke (§13 items 1, 2, 6, 7, 8, 10 and 12), run in CI on each
// runner against the packaged app; never on the developer's machine
// (profile "Agent safety").
//
//   node smoke/run-app.mjs --app <packaged executable> --dir <absolute folder> [--timeout <s>]
//
// Starts the app with BEER_MOCK_JUDGE_SMOKE_DIR=<dir>, which keeps its data in
// <dir>/BeerMockJudge and runs src/smoke.ts inside it: the window's origin and
// isolation, a signup and its Secure cookie on http://127.0.0.1 (written in
// session-data/, with the cookie files of an earlier version, which this
// driver plants first, removed), a restart on a new port keeping the session
// with the history cleared, blocked navigation and window.open (other
// loopback addresses included), renderer crashes (reloaded, then given up
// on, then brought back by the menu's 다시 불러오기), a server killed on a
// page and started again from its dialog onto that page, SQLite's temporary
// folder, the Time Machine exclusions (macOS), the log's home folder as ~,
// the server child's env, permission model and file limit, and the backup's
// protected folders and copy. The app quits itself and writes
// <dir>/smoke-report.json. This driver then checks the report, that the app
// exited 0, that the install folder the app protects from backups is the one
// it launched (the .app on macOS, the executable's folder on Windows), and
// that no server it started is left running.
// While it runs, a second launch on the same data must be turned away by the
// single-instance lock (per userData) and quit by itself with 0, never
// reaching main(). Before all that, a launch with BEER_MOCK_JUDGE_SMOKE_DIR
// set to the folder above the real app folder (which would make the smoke's
// folder the real one) must be refused: exit SMOKE_DIR_REFUSED_EXIT, with the
// real folder left as it was (src/smoke-dir.ts). On a timeout it kills the
// app, or the second, by its PID.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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

const app = path.resolve(arg("--app"));
const dir = arg("--dir");
const timeoutMs = Number(arg("--timeout", "360")) * 1000;
if (!path.isAbsolute(dir)) throw new Error("--dir must be absolute");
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
const envWith = (smokeDir) => ({ ...process.env, BEER_MOCK_JUDGE_SMOKE_DIR: smokeDir, ELECTRON_ENABLE_LOGGING: "1", ELECTRON_ENABLE_STACK_DUMPING: "1" });
/** Starts the app with `smokeDir`; resolves with how it exited, killing it by its PID after `ms`. */
function launch(ms, smokeDir = dir) {
  const proc = spawn(app, [], { env: envWith(smokeDir), stdio: "inherit" });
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

// The real app folder as the app computes it (paths.ts userDataFolder), and
// the smoke folder that would make the smoke's folder that one.
const appData =
  process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Application Support")
    : (process.env.APPDATA ?? process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"));
const realUserData = lib.userDataFolder(process.platform, process.env, appData);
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

// main() writes the log's first line, and runs only once the app holds the
// single-instance lock (main.ts), so the second launch waits for that line.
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
  for (let waited = 0; launchLines() === 0 && !firstDone && waited < timeoutMs; waited += 250) await sleep(250);
  if (launchLines() === 0) return { notLaunched: "the first launch never wrote its log line" };
  const started = Date.now();
  return { ...(await launch(60_000)), ms: Date.now() - started };
})();
const exit = await first;
const secondExit = await second;
const timedOut = exit.timedOut;

let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) failures++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}\n`);
};

check(
  `a smoke folder that is the real app folder's parent (${realParent}) is refused: exit ${lib.SMOKE_DIR_REFUSED_EXIT}`,
  !refused.timedOut && refused.signal === null && refused.code === lib.SMOKE_DIR_REFUSED_EXIT,
  refused,
);
check(
  "the refused launch left the real app folder as it was, and wrote no report beside it",
  JSON.stringify(realAfter) === JSON.stringify(realBefore) && existsSync(path.join(realParent, "smoke-report.json")) === reportBefore,
  { realUserData, before: realBefore, after: realAfter },
);
check("app exited on its own, with 0", !timedOut && exit.code === 0, exit);
check(
  "a second launch on the same data quit by itself with 0 (single-instance lock)",
  secondExit.notLaunched === undefined && !secondExit.timedOut && secondExit.signal === null && secondExit.code === 0,
  secondExit,
);
check("only the first launch reached main() (one launch line in the log)", launchLines() === 1, { launchLines: launchLines() });
const reportFile = path.join(dir, "smoke-report.json");
if (!existsSync(reportFile)) {
  check("smoke-report.json written", false);
} else {
  const report = JSON.parse(readFileSync(reportFile, "utf8"));
  process.stdout.write(`electron ${report.versions?.electron}, chrome ${report.versions?.chrome}, node ${report.versions?.node}, ${report.platform}-${report.arch}\n`);
  for (const c of report.checks ?? []) check(`[app] ${c.name}`, c.ok === true, c.detail);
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
  check("report has no failure", report.failure === null, report.failure ?? undefined);
  check("report is ok", report.ok === true);
  // Give a dying server a moment, then nothing the app started may be left.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const left = (report.serverPids ?? []).filter((pid) => typeof pid === "number" && alive(pid));
  check("no server process left after quitting", (report.serverPids ?? []).length > 0 && left.length === 0, { serverPids: report.serverPids, left });
}
process.stdout.write(failures ? `in-app smoke FAILED (${failures})\n` : "in-app smoke passed\n");
process.exitCode = failures ? 1 : 0;
