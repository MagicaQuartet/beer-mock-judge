// The control for the in-app smoke's spellcheck check (#123), run in CI on the
// Windows runner only; never on the developer's machine (profile "Agent
// safety"). desktop/smoke/README.md describes every driver.
//
//   node smoke/spellcheck-control.mjs --electron <npm Electron> --dir <absolute folder> [--lang <code>]
//
// The in-app smoke run with --lang=ko must see no
// spellcheck-dictionary-download-* event, which says something only if the same
// Electron, with the same locale but without main.ts's
// setSpellCheckerLanguages([]), does download a dictionary there. This runs a
// bare main under the npm Electron (userData in --dir), touches
// session.defaultSession at `ready` as main.ts does, and records the session's
// spellcheck events for up to 30 s. It fails unless the download began: if it
// can't show one on the runner, the in-app check shows nothing either, and
// run-app.mjs, which reads this result (--spellcheck-control), skips it.
//
// It empties --dir first, so it takes only a folder inside RUNNER_TEMP or the
// OS's temporary folder (`scratchRemovalProblem`, from build/smoke-lib.js,
// which the workflow builds before this step), and one that is empty or holds
// this control's own main file.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const lib = createRequire(import.meta.url)("../build/smoke-lib.js");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i === -1 || !process.argv[i + 1]) {
    if (fallback !== undefined) return fallback;
    throw new Error(`missing ${name}`);
  }
  return process.argv[i + 1];
}

const electron = path.resolve(arg("--electron"));
const dir = arg("--dir");
const lang = arg("--lang", "ko");
if (!path.isAbsolute(dir)) throw new Error("--dir must be absolute");
if (!/^[a-z]{2,3}(-[A-Z]{2})?$/.test(lang)) throw new Error("--lang must be a locale such as ko or en-US");
const MAIN_FILE = "spellcheck-control-main.cjs";
const removal = lib.scratchRemovalProblem(dir);
if (removal !== null) throw new Error(`--dir would be emptied, and may not be: ${removal}`);
if (existsSync(dir) && readdirSync(dir).length > 0 && !existsSync(path.join(dir, MAIN_FILE))) {
  throw new Error(`--dir ${dir} holds files and no ${MAIN_FILE}: not this control's folder, so it is left as it is`);
}

const MAIN = `
const { app, session } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.SPELLCHECK_CONTROL_DIR;
app.setPath("userData", path.join(dir, "userData"));
const started = Date.now();
const events = [];
let ses = null;
let done = false;
const finish = (why) => {
  if (done) return;
  done = true;
  fs.writeFileSync(path.join(dir, "spellcheck-control.json"), JSON.stringify({
    why,
    locale: app.getLocale(),
    languages: ses ? ses.getSpellCheckerLanguages() : null,
    events,
  }, null, 2));
  app.quit();
};
app.on("window-all-closed", () => {});
app.whenReady().then(() => {
  // As main.ts does, but without its setSpellCheckerLanguages([]).
  ses = session.defaultSession;
  for (const name of [
    "spellcheck-dictionary-initialized",
    "spellcheck-dictionary-download-begin",
    "spellcheck-dictionary-download-success",
    "spellcheck-dictionary-download-failure",
  ]) {
    ses.on(name, (_event, language) => {
      events.push({ event: name, language, ms: Date.now() - started });
      // Long enough for the download's end to be recorded too.
      if (name === "spellcheck-dictionary-download-begin") setTimeout(() => finish("download began"), 5000);
    });
  }
  setTimeout(() => finish("no download within 30 s"), 30000);
});
`;

rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const main = path.join(dir, MAIN_FILE);
writeFileSync(main, MAIN);

const env = { ...process.env, SPELLCHECK_CONTROL_DIR: dir, ELECTRON_ENABLE_LOGGING: "1" };
delete env.ELECTRON_RUN_AS_NODE;
const proc = spawn(electron, [main, `--lang=${lang}`], { env, stdio: "inherit" });
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  if (proc.pid) process.kill(proc.pid, "SIGKILL");
}, 90_000);
const exit = await new Promise((resolve) => {
  proc.on("error", (error) => resolve({ error: error.message }));
  proc.on("exit", (code, signal) => resolve({ code, signal }));
});
clearTimeout(timer);

// The same verdict run-app.mjs gives this result before it counts the in-app check (--spellcheck-control).
const resultFile = path.join(dir, "spellcheck-control.json");
const text = existsSync(resultFile) ? readFileSync(resultFile, "utf8") : null;
const problem = lib.spellcheckControlProblem(text, lang);
let result = text;
try {
  result = text === null ? null : JSON.parse(text);
} catch {
  // Shown as it was written.
}
const dictionaries = path.join(dir, "userData", "Dictionaries");
const detail = { exit, timedOut, problem, result, dictionaries: existsSync(dictionaries) ? readdirSync(dictionaries) : null };
const ok = !timedOut && problem === null;
process.stdout.write(
  `${ok ? "PASS" : "FAIL"} spellcheck control: the npm Electron with --lang=${lang} and no setSpellCheckerLanguages([]) begins a dictionary download — ${JSON.stringify(detail)}\n`,
);
process.exitCode = ok ? 0 : 1;
