// The CI smoke run of the packaged app (§13), driven by
// desktop/smoke/run-app.mjs (desktop/smoke/README.md). Only active when
// BEER_MOCK_JUDGE_SMOKE_DIR names an absolute folder (smoke-dir.ts refuses
// the real app folder and anything inside it before anything is written): the
// app then keeps all its files in `<dir>/BeerMockJudge` instead of the user's
// folder, opens no external URL (it records them), uses shorter delays for a
// slow start or stop (slow-server.ts), and answers its own dialogs: 취소 for
// 다시 불러오기's question, 계속 기다리기 for a slow start's or stop's
// question (강제 종료 once, for the server it paused itself), and 종료 after
// a server failure, except the one failure it provoked and named, keyed by its
// exit and used once (`expectFailure`), which it answers as named (다시 시작).
// Any other failure fails the run, and so does a named one that never comes
// (`FailureLedger` in smoke-checks.ts, unit-tested). Once the server is ready,
// it runs the checks below in its real window and writes
// `<dir>/smoke-report.json` before quitting the normal way, with
// `completed: true` only when every step ran (the driver requires it).
//
// With a plan from the driver in the smoke folder (`SMOKE_PLAN_FILE`, e.g.
// exit 21 from a non-database file planted as the database), it instead
// expects that failure before any ready line, checks its dialog and log line,
// answers 종료, and reports.
//
// It gives nothing a local program couldn't already do: the RunAsNode fuse is
// on (D2), so this binary runs any script as Node anyway.
import { execFile, fork } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, clipboard, Menu, type MenuItem, session } from "electron";
import { BACKUP_WORK_PREFIX, writeBackup } from "./backup";
import type { BackupTargets, InstallLayout } from "./backup-target";
import { LOG_AND_MESSAGE_MAY_HOLD_MEMBER_DATA, type UnaskedExit } from "./exit-dialog";
import { APP_NAME } from "./menu";
import type { AppPaths } from "./paths";
import type { Ready } from "./ready";
import { type CrashAction, RENDERER_CRASH_RELOADS, RENDERER_GONE_MESSAGE, STARTING_MESSAGE } from "./recovery";
import { buildServerEnv, MACOS_CHILD_VARIABLES, serverExecArgv, serverForkOptions, WINDOWS_SPAWN_VARIABLES } from "./server-env";
import { KEEP_WAITING, SLOW_START_HINT, SMOKE_SLOW_DELAYS, type SlowPrompt } from "./slow-server";
import { dialogServerMessage, type ExpectedFailure, FailureLedger, parseSmokePlan, SMOKE_PLAN_FILE, type SmokePlan } from "./smoke-checks";
import type { SupervisorState } from "./supervisor";

/** What a server failure's dialog shows (main.ts builds it from `exitOutcome`); the smoke checks it and picks a button. */
export type FailureDialog = { title: string; message: string; detail: string; buttons: string[] };

export type SmokeHooks = {
  externalOpened(url: string): void;
  /** The window's renderer died, and what main.ts did about it (recovery.ts). */
  rendererGone(reason: string, action: CrashAction): void;
  serverReady(ready: Ready): void;
  /**
   * A server failure and its dialog: recorded, and answered with the index of
   * the button pressed: as named for the one failure the smoke (or the
   * driver's plan) provoked, else 종료 (the last), failing the run.
   */
  serverFailed(exit: UnaskedExit, dialog: FailureDialog): number;
  serverStopped(exit: { code: number | null; signal: string | null; killedByUs: boolean }): void;
  /** A slow start's or stop's question (slow-server.ts): 계속 기다리기, or 강제 종료 once, for the server the smoke paused. */
  slowPrompt(prompt: SlowPrompt): number;
  /** A permission the window's session was asked for, by name, and the handlers' answer (main.ts). */
  permissionAsked(handler: "request" | "check", permission: string, allowed: boolean): void;
  /** A second launch reached this app (`second-instance`), with the supervisor's state at that moment. */
  secondInstance(state: SupervisorState): void;
  finish(): void;
};

/** One check; `skipped` names the failed control it depends on (then `ok` is false, so the report isn't ok). */
type Check = { name: string; ok: boolean; detail?: unknown; skipped?: string };

type SeenFailure = { what: string; exit: UnaskedExit; dialog: FailureDialog; at: number; allowedOrigin: string | null };

const PROBE = `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const out = {
  envKeys: Object.keys(process.env).sort(),
  execPath: process.execPath,
  execArgv: process.execArgv,
  versions: { node: process.versions.node, electron: process.versions.electron ?? null },
  permissionModel: typeof (process.permission && process.permission.has) === "function",
  temp: { TEMP: process.env.TEMP ?? null, TMP: process.env.TMP ?? null, tmpdir: os.tmpdir() },
};
const fds = [];
try { for (let i = 0; i < 1100; i++) fds.push(fs.openSync(__filename, "r")); } catch (e) { out.fdError = e.code; }
out.fdOpened = fds.length;
for (const fd of fds) fs.closeSync(fd);
const attempt = (file) => { try { fs.writeFileSync(file, "x"); return "written"; } catch (e) { return e.code || String(e); } };
out.writeInData = attempt(path.join(process.argv[2], "smoke-probe.txt"));
out.writeOutside = attempt(path.join(process.argv[3], "smoke-probe-outside.txt"));
process.send(out, () => process.disconnect());
`;

/** The extended attribute `tmutil addexclusion` (without -p) sets on the folder itself (macOS, run). */
const TM_EXCLUDE_ATTRIBUTE = "com.apple.metadata:com_apple_backup_excludeItem";

/** The menu item labelled `label` in `items` or their submenus. */
function menuItem(items: MenuItem[], label: string): MenuItem | undefined {
  for (const item of items) {
    if (item.label === label) return item;
    const inner = item.submenu ? menuItem(item.submenu.items, label) : undefined;
    if (inner) return inner;
  }
  return undefined;
}

/** Where Chromium keeps the cookie database below its profile folder: the top on macOS, `Network/` on Windows (CI run 51006799031). */
const COOKIE_DATABASES = ["Cookies", path.join("Network", "Cookies")];

/** The names in `folder`, or the error's code. */
function namesIn(folder: string): string[] | string {
  try {
    return readdirSync(folder);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? String(error);
  }
}

const SMOKE_USER = "smoketest";
const SMOKE_PASSWORD = "smoke-pass-81-check";

/** The session's spellcheck events (Electron's `Session`); a download is an outbound request /privacy doesn't allow for. */
const SPELLCHECK_EVENTS = [
  "spellcheck-dictionary-initialized",
  "spellcheck-dictionary-download-begin",
  "spellcheck-dictionary-download-success",
  "spellcheck-dictionary-download-failure",
] as const;

/** An invite link in a check's detail, without its code. */
const withoutCode = (url: string | null) => url?.replace(/\/join\/[^/?#]*/, "/join/<code>") ?? null;

/** The in-app watchdog: the whole run, and a run with a planted failure (shorter than the driver's 180 s for it). */
const RUN_MS = 300_000;
const PLANNED_RUN_MS = 120_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function startSmoke(options: {
  dir: string;
  window: BrowserWindow;
  paths: AppPaths;
  serverDir: string;
  /** main.ts's own backup check and the layout it was built from (backup-target.ts). */
  backup: { layout: InstallLayout; targets: BackupTargets };
  restart(): Promise<void>;
  quit(): void;
  allowedOrigin(): string | null;
  pid(): number | undefined;
  serverState(): SupervisorState;
  /** Writes one event to the app's log, as main.ts does (through its home folder redaction). */
  logEvent(text: string): void;
}): SmokeHooks {
  const { dir, window, paths, serverDir } = options;
  const win32 = process.platform === "win32";
  const checks: Check[] = [];
  const external: string[] = [];
  const rendererEvents: Array<{ reason: string; action: CrashAction }> = [];
  const readies: Ready[] = [];
  const readyTimes: number[] = [];
  const serverPids: Array<number | undefined> = [];
  const provoked: SeenFailure[] = [];
  const slowPrompts: Array<{ kind: SlowPrompt["kind"]; answer: number; at: number; pid: number | undefined }> = [];
  const permissions: Record<string, { request: number; check: number; allowed: number }> = {};
  const secondInstances: Array<{ state: SupervisorState; windows: number; at: number }> = [];
  const spellcheck: Array<{ event: string; language: string; at: number }> = [];
  /** The window's committed loads: the status page (and whether it said STARTING_MESSAGE) or a server page. */
  const navigations: Array<{ at: number; status: boolean; starting: boolean }> = [];
  let waiters: Array<(ready: Ready) => void> = [];
  let stopExit: { code: number | null; signal: string | null; killedByUs: boolean } | null = null;
  /** The run's first failure and the failure it names before provoking it. */
  const ledger = new FailureLedger();
  /** Set as the last step of run(), or of a planted failure's checks: a report without it is cut short. */
  let completed = false;
  /** Set just before the smoke stops the server it paused: the stop's question is answered 강제 종료, once. */
  let forceStop = false;
  /** What a run must release on every path (a held database lock, a paused server), the watchdog's included. */
  const cleanups = new Set<() => void>();
  let written = false;

  const check = (name: string, ok: boolean, detail?: unknown) => checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  /**
   * `check`, or, when its control failed (`controlOk`, itself a failed check), a skip: never a
   * pass. The driver prints it as SKIP.
   */
  const gated = (controlOk: boolean, reason: string, name: string, ok: boolean, detail?: unknown) => {
    if (controlOk) check(name, ok, detail);
    else checks.push({ name, ok: false, skipped: reason });
  };
  const home = os.homedir();
  /** Whether `text` holds the home folder: on Windows in either case, with \ and / alike (as `homeRedactor`). */
  const windowsForm = (text: string) => text.replaceAll("/", "\\").toLowerCase();
  const homeIn = (text: string) => home !== "" && (win32 ? windowsForm(text).includes(windowsForm(home)) : text.includes(home));
  const readLog = () => {
    try {
      return readFileSync(paths.log, "utf8");
    } catch {
      return "";
    }
  };

  // The driver's plan (exit 21 from a planted file): that failure, before any ready line, and nothing else.
  let plan: SmokePlan | null = null;
  const planFile = path.join(dir, SMOKE_PLAN_FILE);
  const planned = parseSmokePlan(existsSync(planFile) ? readFileSync(planFile, "utf8") : null);
  if ("error" in planned) ledger.fail(planned.error);
  else plan = planned.plan;
  if (plan !== null) {
    const code = plan.serverFailure;
    ledger.expect({ what: `exit ${code} (the driver's plan)`, matches: exitCode(code), answer: "quit" });
  }

  // The session main.ts set up just before this, in the same turn as its first access, with no
  // spellcheck language (setSpellCheckerLanguages([])). Recorded from here on: the downloads come later.
  const ses = session.defaultSession;
  const languagesAtStart = ses.getSpellCheckerLanguages();
  const spelled = (event: string) => (_event: unknown, language: string) => spellcheck.push({ event, language, at: Date.now() });
  ses.on(SPELLCHECK_EVENTS[0], spelled(SPELLCHECK_EVENTS[0]));
  ses.on(SPELLCHECK_EVENTS[1], spelled(SPELLCHECK_EVENTS[1]));
  ses.on(SPELLCHECK_EVENTS[2], spelled(SPELLCHECK_EVENTS[2]));
  ses.on(SPELLCHECK_EVENTS[3], spelled(SPELLCHECK_EVENTS[3]));

  const statusOf = (url: string) => {
    try {
      return url.startsWith("data:") ? decodeURIComponent(url) : null;
    } catch {
      return null;
    }
  };
  window.webContents.on("did-navigate", (_event, url) => {
    const status = statusOf(url);
    if (navigations.length < 500) navigations.push({ at: Date.now(), status: status !== null, starting: status?.includes(STARTING_MESSAGE) ?? false });
  });

  const report = () => {
    if (written) return;
    written = true;
    const failure = ledger.failure;
    const ok = failure === null && completed && checks.length > 0 && checks.every((c) => c.ok);
    writeFileSync(
      path.join(dir, "smoke-report.json"),
      `${JSON.stringify(
        {
          ok,
          failure,
          completed,
          plan,
          checks,
          readies,
          serverPids,
          external,
          rendererEvents,
          provoked: provoked.map(({ what, exit, at }) => ({ what, exit, at })),
          slowPrompts,
          permissions,
          secondInstances,
          spellcheck,
          stopExit,
          layout: options.backup.layout,
          protectedFolders: options.backup.targets.folders,
          versions: process.versions,
          platform: process.platform,
          arch: process.arch,
        },
        null,
        2,
      )}\n`,
    );
  };
  const runCleanups = () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // The next one still runs.
      }
    }
    cleanups.clear();
  };
  const nextReady = () => new Promise<Ready>((resolve) => waiters.push(resolve));
  const loaded = async (url: string) => {
    await window.loadURL(url);
    await delay(500);
  };
  const urlPath = () => new URL(window.webContents.getURL()).pathname;
  const js = <T>(code: string) => window.webContents.executeJavaScript(code) as Promise<T>;
  /** Polls `test` every 250 ms until it holds or `ms` pass; a page JS call that never answers counts as false after 2 s. */
  const until = async (test: () => boolean | Promise<boolean>, ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; Date.now() < end; await delay(250)) {
      const ok = await Promise.race([Promise.resolve().then(test).catch(() => false), delay(2000).then(() => false)]);
      if (ok) return true;
    }
    return false;
  };
  /** `promise`, or `fallback` once `ms` pass: a step that hangs still reaches its check and its `finally`. */
  const within = <T, F>(promise: Promise<T>, ms: number, fallback: F) => Promise.race([promise, delay(ms).then(() => fallback)]);
  const tmutilExcluded = (folder: string) =>
    new Promise<string>((resolve) => execFile("/usr/bin/tmutil", ["isexcluded", folder], (error, stdout) => resolve(error ? `error: ${error.message}` : stdout.trim())));
  /** Whether `folder` itself carries the exclusion (`tmutil isexcluded` also says [Excluded] below an excluded folder). */
  const ownExclusion = (folder: string) =>
    new Promise<boolean>((resolve) => execFile("/usr/bin/xattr", ["-p", TM_EXCLUDE_ATTRIBUTE, folder], (error) => resolve(error === null)));
  /** The status page's text, decoded from the data: URL the window holds (pages.ts `statusPage`). */
  const statusText = () => statusOf(window.webContents.getURL()) ?? "";
  /** Whether the window is back on `url`, with a live renderer, within 30 s. */
  const backOn = (url: string) =>
    until(async () => !window.webContents.isCrashed() && !window.webContents.isLoading() && (await js<string>("location.href")) === url, 30_000);
  /** Crashes the window's renderer and waits for main.ts to handle it; returns what it did. */
  const crash = async (): Promise<CrashAction | undefined> => {
    const seen = rendererEvents.length;
    window.webContents.forcefullyCrashRenderer();
    await until(() => rendererEvents.length > seen, 15_000);
    return rendererEvents.length > seen ? rendererEvents[seen].action : undefined;
  };
  /** Names the failure the next step provokes; the failure itself must come within that step. */
  const expectFailure = (failureExpected: ExpectedFailure) => ledger.expect(failureExpected);

  /**
   * The dialog main.ts showed for a provoked failure (#123): its title, its
   * message with the exit code and its buttons; the log's "서버 실패:" line
   * with that message; and its server message, which is the entry's stderr as
   * the log has it. (The stderr of exits 21 and 22 names no path, so this says
   * nothing about the home folder's redaction: the log's own check does.)
   */
  const dialogChecks = (label: string, seen: SeenFailure | undefined, code: number, buttons: string[]) => {
    if (seen === undefined) {
      check(`${label}: the dialog was shown`, false);
      return;
    }
    const { dialog } = seen;
    check(
      `${label}: the dialog's title, its message with (오류 코드 ${code}) and its buttons (${buttons.join(", ")})`,
      dialog.title === APP_NAME && dialog.message.includes(`(오류 코드 ${code})`) && JSON.stringify(dialog.buttons) === JSON.stringify(buttons),
      { title: dialog.title, message: dialog.message, buttons: dialog.buttons },
    );
    const log = readLog();
    const logLines = log.split(/\r?\n/);
    check(`${label}: the log has its message as a "서버 실패:" line`, logLines.some((line) => line.endsWith(`서버 실패: ${dialog.message}`)), {
      message: dialog.message,
    });
    const serverMessage = dialogServerMessage(dialog.detail);
    const lines = serverMessage?.split("\n") ?? [];
    check(
      `${label}: the dialog shows the entry's stderr as the log has it, and the log file`,
      serverMessage !== null && lines.every((line) => log.includes(line)) && !homeIn(serverMessage) && dialog.detail.endsWith(`\n로그 파일: ${paths.log}`),
      { serverMessage, missingFromLog: lines.filter((line) => !log.includes(line)), homeInMessage: serverMessage !== null && homeIn(serverMessage) },
    );
  };

  const probe = (port: number) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const file = path.join(dir, "probe.cjs");
      writeFileSync(file, PROBE);
      const env = buildServerEnv({ platform: process.platform, parentEnv: process.env, paths, port });
      const child = fork(file, [paths.data, dir], serverForkOptions({ env, execArgv: serverExecArgv(paths), serverDir }));
      let result: Record<string, unknown> | null = null;
      child.stdout?.resume();
      child.stderr?.resume();
      child.on("message", (message) => (result = message as Record<string, unknown>));
      child.on("error", reject);
      child.on("exit", (code, signal) => (result ? resolve({ ...result, expectedEnvKeys: Object.keys(env).sort() }) : reject(new Error(`probe exited ${code ?? signal}`))));
    });

  async function run(first: Ready): Promise<void> {
    // 0. What happened before the first ready line: the splash, and a second launch while starting.
    const firstReadyAt = readyTimes[0];
    check(
      "the splash (STARTING_MESSAGE status page) showed before the first ready line",
      navigations.some((n) => n.starting && n.at <= firstReadyAt),
      { navigations: navigations.filter((n) => n.at <= firstReadyAt) },
    );
    await delay(1500);
    // 1. The forked child, through Electron's own fork, with the app's options.
    const p = await probe(first.port);
    // Windows: libuv adds its required variables to every child (WINDOWS_SPAWN_VARIABLES);
    // macOS: CoreFoundation sets __CF_USER_TEXT_ENCODING in the child itself.
    const got = (p.envKeys as string[]).map((k) => (win32 ? k.toUpperCase() : k));
    const built = (p.expectedEnvKeys as string[]).map((k) => (win32 ? k.toUpperCase() : k));
    const added = win32 ? WINDOWS_SPAWN_VARIABLES : process.platform === "darwin" ? MACOS_CHILD_VARIABLES : [];
    const allowed = new Set<string>([...built, ...added]);
    check(
      "child env is the built env (plus libuv's variables on Windows, CoreFoundation's on macOS)",
      built.every((k) => got.includes(k)) && got.every((k) => allowed.has(k)),
      { got: p.envKeys, expected: p.expectedEnvKeys },
    );
    check("child runs Electron as Node", typeof (p.versions as { electron?: unknown }).electron === "string", p.versions);
    if (process.platform === "darwin") check("child runs as the macOS Helper", String(p.execPath).includes("Helper"), p.execPath);
    check("child has the permission model", p.permissionModel === true, p.execArgv);
    check("child may write in data/", p.writeInData === "written", p.writeInData);
    check("child may not write outside data/ and tls/", p.writeOutside === "ERR_ACCESS_DENIED", p.writeOutside);
    check("child can open over 1024 files (raised soft fd limit)", Number(p.fdOpened) >= 1100, { opened: p.fdOpened, error: p.fdError });
    if (win32) {
      // SERVER_ENV_KEYS has no TEMP or TMP: libuv adds the app's TEMP to the child, and Windows' SQLite
      // puts its temporary files, the VACUUM's copy among them, where GetTempPathW says (TMP, else TEMP).
      const temp = p.temp as { TEMP: string | null; TMP: string | null; tmpdir: string };
      const sqliteTemp = temp.TMP ?? temp.TEMP;
      check("the server child's temporary folder (TMP, else TEMP: Windows SQLite's) is the account's, under the home folder", sqliteTemp !== null && homeIn(sqliteTemp), {
        temp,
        appTemp: { TEMP: process.env.TEMP ?? null, TMP: process.env.TMP ?? null },
      });
    }

    // 2. The window (its settings are `windowPreferences`, unit-tested).
    check("window loaded the local origin", window.webContents.getURL().startsWith(`${first.local}/`), first.local);
    check("page sees no Node", (await js<string>("typeof require + '/' + typeof process")) === "undefined/undefined");

    // 3. Sign up, then the Secure cookie on http://127.0.0.1.
    await loaded(`${first.local}/signup`);
    await js(`(() => {
      const set = (name, value) => { const el = document.querySelector('[name="' + name + '"]'); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
      set('username', ${JSON.stringify(SMOKE_USER)});
      set('password', ${JSON.stringify(SMOKE_PASSWORD)});
      set('passwordConfirm', ${JSON.stringify(SMOKE_PASSWORD)});
      document.querySelector('[name="adult"]').checked = true;
      document.querySelector('form').requestSubmit();
      return true;
    })()`);
    for (let i = 0; i < 40 && urlPath() === "/signup"; i++) await delay(500);
    const cookies = await session.defaultSession.cookies.get({ url: first.local, name: "session" });
    check("signed up (left /signup)", urlPath() !== "/signup", urlPath());
    check("session cookie is Secure and HttpOnly on http://127.0.0.1", cookies.length === 1 && cookies[0].secure === true && cookies[0].httpOnly === true, cookies.map((c) => ({ secure: c.secure, httpOnly: c.httpOnly, domain: c.domain })));
    // The folder the app excludes from Time Machine (paths.ts `sessionData`) must be where Chromium
    // writes the cookie: the app makes the folder itself, so a check of the folder alone can't show
    // that. None in userData or its Network/, where versions before session-data/ had it: the driver
    // plants an earlier version's files there, which main.ts removes at launch.
    await session.defaultSession.cookies.flushStore();
    check("Electron's sessionData is the app's session-data/ folder", app.getPath("sessionData") === paths.sessionData, {
      sessionData: app.getPath("sessionData"),
      expected: paths.sessionData,
    });
    const cookieDatabases = (folder: string) => COOKIE_DATABASES.filter((name) => existsSync(path.join(folder, name)));
    const earlier = [...COOKIE_DATABASES, "Cookies-journal", path.join("Network", "Cookies-journal")].filter((name) => existsSync(path.join(paths.userData, name)));
    check(
      "Chromium writes the session cookie in session-data/, and no cookie file is left in userData or userData/Network",
      cookieDatabases(paths.sessionData).length > 0 && earlier.length === 0,
      {
        cookieDatabases: cookieDatabases(paths.sessionData),
        leftInUserData: earlier,
        sessionData: namesIn(paths.sessionData),
        sessionDataNetwork: namesIn(path.join(paths.sessionData, "Network")),
        userData: namesIn(paths.userData),
        userDataNetwork: namesIn(path.join(paths.userData, "Network")),
      },
    );

    // 3b. The invite link's 링크 복사 in a new room: the window focused, a real click with a user
    //     gesture, the copy through the session's permission handlers, read back here. The link
    //     holds the room's invite code: kept out of the log, and out of the report.
    await loaded(`${first.local}/rooms/new`);
    await js(`(() => { document.querySelector('input[name="title"]').form.requestSubmit(); return true; })()`);
    const inRoom = await until(() => /^\/rooms\/[^/]+$/.test(urlPath()) && urlPath() !== "/rooms/new" && !window.webContents.isLoading(), 30_000);
    const copyButton = `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "링크 복사")`;
    // The link has its origin once InviteLink has hydrated (set after mount), and only then does the button copy.
    const linkShown =
      inRoom && (await until(() => js<boolean>(`Boolean(${copyButton}?.parentElement?.querySelector("code")?.textContent.startsWith("http"))`), 15_000));
    window.show();
    if (process.platform === "darwin") app.focus({ steal: true });
    window.focus();
    window.webContents.focus();
    await delay(500);
    const page = await js<{ link: string | null; focused: boolean }>(`(() => {
      const button = ${copyButton};
      return { link: button?.parentElement?.querySelector("code")?.textContent ?? null, focused: document.hasFocus() };
    })()`).catch(() => ({ link: null, focused: false }));
    const placeholder = "desktop smoke: the clipboard before 링크 복사";
    await clipboard.writeText(placeholder);
    await window.webContents.executeJavaScript(`(() => { ${copyButton}.click(); return true; })()`, true).catch(() => undefined);
    const saidCopied = await until(() => js<boolean>(`[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "복사됨")`), 5_000);
    const pasted = await clipboard.readText();
    const copied = page.link !== null && page.link.startsWith(`${first.local}/join/`) && pasted === page.link;
    // Only when it failed: the error InviteLink swallows (the button just stays 링크 복사).
    const copyError =
      copied && saidCopied
        ? null
        : await window.webContents
            .executeJavaScript(`navigator.clipboard.writeText("desktop smoke").then(() => "written", (e) => e.name + ": " + e.message)`, true)
            .catch((error: unknown) => String(error));
    check("링크 복사 (a click with a user gesture) puts the page's invite link on the clipboard and says 복사됨", linkShown && copied && saidCopied, {
      inRoom,
      linkShown,
      focused: page.focused,
      link: withoutCode(page.link),
      clipboard: pasted === placeholder ? "(unchanged)" : withoutCode(pasted),
      saidCopied,
      copyError,
    });
    const clipboardWrite = permissions["clipboard-sanitized-write"];
    check(
      "the copy asked the session's handlers for clipboard-sanitized-write by that name, and they allowed it",
      clipboardWrite !== undefined && clipboardWrite.allowed > 0,
      { asked: permissions },
    );

    // 4. A restart moves `local` to a new port; the login survives (cookies are per host).
    const next = nextReady();
    await options.restart();
    const second = await next;
    await delay(1500);
    check("restart gave a new local port", second.local !== first.local, { first: first.local, second: second.local });
    check("allowlist moved to the new origin", options.allowedOrigin() === second.local);
    // Electron's navigation events skip a Back the app starts, and the cookie goes to every port of
    // 127.0.0.1: the ready handler clears the history once the new server's page has loaded.
    const history = window.webContents.navigationHistory;
    const cleared = await until(() => window.webContents.getURL().startsWith(`${second.local}/`) && !history.canGoBack(), 15_000);
    check("after the restart the window can't go back to the old port (history cleared)", cleared, {
      url: withoutCode(window.webContents.getURL()),
      canGoBack: history.canGoBack(),
      entries: history.length(),
    });
    await loaded(`${second.local}/history`);
    check("still logged in after the port change", urlPath() === "/history", urlPath());

    // 5. Navigation and new windows.
    const before = window.webContents.getURL();
    // Another loopback address (the old server's port, the LAN port over https on loopback, another
    // spelling of loopback): neither loaded nor sent to the system browser, since a page's address
    // can carry an invite code to whatever listens there.
    const loopbackLinks = [`${first.local}/join/SMOKECODE`, `https://127.0.0.1:${second.port}/join/SMOKECODE`, `http://localhost.:${new URL(second.local).port}/`];
    for (const href of loopbackLinks) {
      await js(`(() => { const a = document.createElement("a"); a.href = ${JSON.stringify(href)}; document.body.appendChild(a); a.click(); a.remove(); return true; })()`).catch(() => undefined);
      await delay(1000);
    }
    await js(`window.open(${JSON.stringify(`${first.local}/join/SMOKEOPEN`)}) === null`).catch(() => undefined);
    await delay(1000);
    check(
      "a link or window.open to another port of 127.0.0.1 neither loads nor goes to the system browser",
      window.webContents.getURL() === before && BrowserWindow.getAllWindows().length === 1 && !external.some((u) => /\/\/(127\.|localhost|\[)/.test(u)),
      { url: window.webContents.getURL(), external },
    );
    await js(`location.href = "https://example.com/smoke-navigate"; true`).catch(() => undefined);
    await delay(1500);
    // The system browser getting the address shows the navigation was asked for and handled; only
    // then does "stays out of the window" say anything.
    const sentOut = external.includes("https://example.com/smoke-navigate");
    check("external navigation goes to the system browser", sentOut, external);
    gated(sentOut, "the navigation never reached the app's handler", "external navigation stays out of the window", window.webContents.getURL() === before, window.webContents.getURL());
    const opened = await js<boolean>(`window.open("https://example.org/smoke-open") === null`);
    await delay(1000);
    check("window.open is denied", opened && BrowserWindow.getAllWindows().length === 1);
    check("window.open's URL goes to the system browser", external.includes("https://example.org/smoke-open"), external);
    await js(`location.href = "file:///"; true`).catch(() => undefined);
    await delay(1000);
    check("file: navigation is denied, not opened", window.webContents.getURL() === before && !external.some((u) => u.startsWith("file:")));

    // 5b. A renderer crash: main.ts loads the current server's page it was on again (never reload()).
    window.webContents.forcefullyCrashRenderer();
    const recovered = await until(
      async () => !window.webContents.isCrashed() && !window.webContents.isLoading() && (await js<string>("location.href")) === before,
      30_000,
    );
    check("after a renderer crash the window is back on the same page of the current server", recovered && rendererEvents.length === 1 && rendererEvents[0].action === "reload", {
      url: window.webContents.getURL(),
      rendererEvents,
    });

    // 5c. Crashes in a row: the app gives up and says so; the app menu's 다시 불러오기 brings the page
    //     back without asking (a status page holds nothing to lose), and crashes are handled again.
    for (let i = 0; i < RENDERER_CRASH_RELOADS + 2 && rendererEvents.at(-1)?.action === "reload"; i++) {
      await backOn(before);
      await crash();
    }
    const gaveUp = rendererEvents.at(-1)?.action === "give-up";
    const goneShown = await until(() => !window.webContents.isLoading() && statusText().includes(RENDERER_GONE_MESSAGE), 15_000);
    check("after repeated renderer crashes the window says it gave up (RENDERER_GONE_MESSAGE)", gaveUp && goneShown, { url: window.webContents.getURL().slice(0, 40), rendererEvents });
    const reloadItem = menuItem(Menu.getApplicationMenu()?.items ?? [], "다시 불러오기");
    reloadItem?.click();
    const backByMenu = await backOn(before);
    check("the app menu's 다시 불러오기 brings the server's page back after the app gave up", reloadItem !== undefined && backByMenu, {
      menuItem: reloadItem !== undefined,
      url: window.webContents.getURL().slice(0, 60),
    });
    // The crashes of the last minute still count, so this one gives up again at once; without
    // 다시 불러오기's resume it would be ignored.
    const afterMenu = await crash();
    check("after 다시 불러오기 a renderer crash is handled again, not ignored", afterMenu === "give-up" || afterMenu === "reload", { action: afterMenu, rendererEvents });
    if (afterMenu === "give-up") {
      await until(() => !window.webContents.isLoading() && statusText().includes(RENDERER_GONE_MESSAGE), 15_000);
      menuItem(Menu.getApplicationMenu()?.items ?? [], "다시 불러오기")?.click();
    }
    await backOn(before);

    // 5d. The server dies on a page other than the root: the dialog's 다시 시작 (answered by this
    //     smoke for that failure only) starts a new server, which shows that same page, with no Back
    //     to the old port. Killed from outside, it ends by SIGKILL on macOS, and with code 1 on
    //     Windows (TerminateProcess).
    await loaded(`${second.local}/account`);
    const killedPid = options.pid();
    const killed = provoked.length;
    const next3 = nextReady();
    expectFailure({
      what: "the smoke's own SIGKILL of the server",
      matches: (exit) => !exit.killedByUs && exit.spawnError === undefined && (exit.signal === "SIGKILL" || (win32 && exit.signal === null && exit.code === 1)),
      answer: "restart",
    });
    if (killedPid !== undefined) process.kill(killedPid, "SIGKILL");
    const third = await within(next3, 90_000, null);
    const killFailure = provoked[killed];
    const resumed =
      third !== null && (await until(() => window.webContents.getURL() === `${third.local}/account` && !history.canGoBack(), 20_000));
    check("after the server died on /account, 다시 시작 shows /account on the new server, with no Back to the old port", resumed && killFailure !== undefined, {
      killedPid,
      killFailure: killFailure ? { exit: killFailure.exit, message: killFailure.dialog.message } : null,
      third: third?.local ?? null,
      url: window.webContents.getURL().slice(0, 60),
      canGoBack: history.canGoBack(),
    });
    check("the dead server's origin was dropped when it failed", killFailure !== undefined && killFailure.allowedOrigin === null, killFailure?.allowedOrigin);

    // 5e. Exit 22: a connection holds BEGIN EXCLUSIVE on the live database across a restart. The new
    //     server can't prepare the database (exit 22); its dialog's 다시 시작 is pressed only once
    //     the lock is released, and then reaches ready. Released on every path, before 다시 시작.
    const { DatabaseSync } = await import("node:sqlite");
    const lock: { holder: InstanceType<typeof DatabaseSync> | null; lockedAt: number | null; releasedAt: number | null; error: string | null } = {
      holder: null,
      lockedAt: null,
      releasedAt: null,
      error: null,
    };
    const release = () => {
      const holder = lock.holder;
      if (holder === null) return;
      lock.holder = null;
      try {
        holder.exec("ROLLBACK");
      } catch {
        // Closing ends the transaction anyway.
      }
      try {
        holder.close();
      } finally {
        lock.releasedAt = Date.now();
      }
    };
    cleanups.add(release);
    const busy = provoked.length;
    let fourth: Ready | null = null;
    try {
      try {
        lock.holder = new DatabaseSync(paths.database);
        lock.holder.exec("PRAGMA busy_timeout = 10000");
        lock.holder.exec("BEGIN EXCLUSIVE");
        lock.lockedAt = Date.now();
      } catch (error) {
        lock.error = error instanceof Error ? error.message : String(error);
        release();
      }
      if (lock.lockedAt !== null) {
        expectFailure({ what: "exit 22 (the smoke holds BEGIN EXCLUSIVE on the database)", matches: exitCode(22), answer: "restart", beforeAnswer: release });
        const next4 = nextReady();
        await within(options.restart(), 60_000, undefined);
        fourth = await within(next4, 120_000, null);
      }
    } finally {
      release();
      cleanups.delete(release);
    }
    const busyFailure = provoked[busy];
    check("a held BEGIN EXCLUSIVE on the live database makes the restart's server exit 22", busyFailure !== undefined && busyFailure.exit.code === 22, {
      lockError: lock.error,
      exit: busyFailure?.exit ?? null,
    });
    dialogChecks("exit 22", busyFailure, 22, ["다시 시작", "종료"]);
    const fourthAt = fourth === null ? null : readyTimes[readies.indexOf(fourth)];
    const { lockedAt, releasedAt } = lock;
    // The smoke releases the lock just before it presses 다시 시작 (`beforeAnswer`), so the order
    // below is how the step ran, not something the app chose: this checks that 다시 시작 reached ready.
    check(
      "다시 시작 after exit 22, pressed once the smoke released the lock, reaches ready",
      busyFailure !== undefined && lockedAt !== null && releasedAt !== null && fourthAt !== null && busyFailure.at <= releasedAt && fourthAt > releasedAt,
      { lockedAt, failedAt: busyFailure?.at ?? null, releasedAt, readyAt: fourthAt },
    );
    const backAfterBusy = fourth !== null && (await until(() => window.webContents.getURL() === `${fourth.local}/account`, 20_000));
    check("after exit 22's 다시 시작 the window is back on /account on the new server", backAfterBusy, window.webContents.getURL().slice(0, 60));

    // 5f. A slow start and stop (macOS, where a server can be paused: SIGSTOP), with the smoke's
    //     shorter delays: the splash's hint and the start's question while the server is paused,
    //     then the stop's question answered 강제 종료, then a clean start. The paused server is
    //     resumed on every path: there is no kill timer before its ready line, so a quit would wait
    //     for it forever.
    if (process.platform === "darwin") {
      let paused: number | undefined;
      const resume = () => {
        if (paused !== undefined && options.pid() === paused) {
          try {
            process.kill(paused, "SIGCONT");
          } catch {
            // Gone already.
          }
        }
        paused = undefined;
      };
      cleanups.add(resume);
      const prompts = slowPrompts.length;
      let fifth: Ready | null = null;
      let hinted = false;
      let asked = false;
      let waitedOn = false;
      let pausedPid: number | undefined;
      try {
        await within(options.restart(), 60_000, undefined);
        pausedPid = options.pid();
        if (options.serverState() === "starting" && pausedPid !== undefined) {
          paused = pausedPid;
          process.kill(paused, "SIGSTOP");
          hinted = await until(() => statusText().includes(SLOW_START_HINT), SMOKE_SLOW_DELAYS.hintMs + 10_000);
          asked = await until(() => slowPrompts.slice(prompts).some((q) => q.kind === "start"), SMOKE_SLOW_DELAYS.promptMs + 10_000);
          waitedOn = options.serverState() === "starting" && options.pid() === paused;
          forceStop = true;
          const next5 = nextReady();
          await within(options.restart(), 60_000, undefined);
          fifth = await within(next5, 60_000, null);
        }
      } finally {
        resume();
        forceStop = false;
        cleanups.delete(resume);
      }
      const askedHere = slowPrompts.slice(prompts);
      check("a slow start (server paused) shows the splash's hint", hinted, { statusText: statusText().slice(0, 200) });
      check("a slow start asks 계속 기다리기 / 종료, and 계속 기다리기 keeps the start going", asked && waitedOn, { askedHere, pausedPid });
      check(
        "a slow stop asks, and only its 강제 종료 kills the paused server",
        askedHere.some((q) => q.kind === "stop" && q.answer !== KEEP_WAITING) && stopExit?.killedByUs === true && stopExit.signal === "SIGKILL",
        { askedHere, stopExit },
      );
      const cleanStart = fifth !== null && options.pid() !== pausedPid && (await until(() => window.webContents.getURL() === `${fifth.local}/account`, 20_000));
      check("after 강제 종료 a clean start: a new server is ready, and the window is back on its page", cleanStart, {
        ready: fifth?.local ?? null,
        url: window.webContents.getURL().slice(0, 60),
      });
    }

    // 5g. Files: SQLite's temporary folder, Chromium's session data, Time Machine, the log's home folder.
    if (!win32) {
      const modeOf = (folder: string) => {
        try {
          return statSync(folder).mode & 0o777;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code ?? String(error);
        }
      };
      const shown = (mode: number | string) => (typeof mode === "number" ? mode.toString(8) : mode);
      const mode = modeOf(paths.sqliteTemp);
      check("SQLite's temporary folder (SQLITE_TMPDIR) exists in data/, 0700", mode === 0o700, { folder: paths.sqliteTemp, mode: shown(mode) });
      const sessionMode = modeOf(paths.sessionData);
      check("Chromium's session-data/ is 0700", sessionMode === 0o700, { folder: paths.sessionData, mode: shown(sessionMode) });
    }
    if (process.platform === "darwin") {
      // `tmutil isexcluded` says [Excluded] for anything below an excluded folder, and the runner's
      // temporary folders may be one: the folder's own attribute is what the app set. The control
      // first: an attribute read that finds one on logs/ too says nothing about the others.
      const control = await ownExclusion(paths.logs);
      check("logs/ has no exclusion attribute of its own (the control)", !control, { tmutil: await tmutilExcluded(paths.logs), ownAttribute: control });
      for (const folder of [paths.tls, paths.sessionData]) {
        const answer = await tmutilExcluded(folder);
        const own = await ownExclusion(folder);
        gated(!control, "logs/ carries the attribute too", `${path.basename(folder)}/ is excluded from Time Machine by its own attribute`, answer.startsWith("[Excluded]") && own, {
          tmutil: answer,
          ownAttribute: own,
        });
      }
    }
    options.logEvent(`smoke: home ${home} log ${paths.log}`);
    const logText = readLog();
    // The log must lie under the home folder for this to say anything (#123: the driver's profile on Windows).
    check("the log lies under the home folder, which it writes as ~", homeIn(paths.log) && logText.includes("smoke: home ~ log ~") && !homeIn(logText), {
      homeInLog: homeIn(logText),
      logUnderHome: homeIn(paths.log),
    });
    // Every start that got as far writes its database summary; a failed VACUUM is named in it (#93).
    const summaries = logText.split(/\r?\n/).filter((line) => line.includes("데이터베이스 준비 완료"));
    check("every start's database summary in the log reports no VACUUM error", summaries.length >= readies.length && !summaries.some((line) => line.includes("VACUUM")), {
      starts: readies.length,
      summaries: summaries.length,
      withVacuumError: summaries.filter((line) => line.includes("VACUUM")),
    });

    // 6. Where a backup may go: main.ts's own check (backup-target.ts) on the packaged layout,
    //    which the driver also compares with the executable it launched.
    const { layout, targets } = options.backup;
    const install = targets.folders[0];
    const same = (a: string, b: string) => (win32 ? a.toLowerCase() === b.toLowerCase() : a === b);
    const packaged =
      process.platform === "darwin"
        ? install.endsWith(".app") &&
          same(layout.execPath, path.join(install, "Contents", "MacOS", path.basename(layout.execPath))) &&
          same(layout.resourcesPath, path.join(install, "Contents", "Resources"))
        : same(install, path.dirname(layout.execPath)) && same(layout.resourcesPath, path.join(install, "resources"));
    check(
      "the install folder is the packaged .app (macOS) or the executable's folder (Windows), with resources and the server inside",
      packaged && same(layout.serverDir, path.join(layout.resourcesPath, "server")),
      { layout, folders: targets.folders },
    );
    const protectedTargets: Array<[string, string]> = [
      ["the install folder", path.join(install, "b.db")],
      ["the resources folder", path.join(layout.resourcesPath, "b.db")],
      ["the server's served .next/static", path.join(layout.serverDir, ".next", "static", "b.db")],
      ["userData", path.join(paths.userData, "b.db")],
      ["the data folder", path.join(paths.data, "b.db")],
    ];
    let allRefused = true;
    for (const [where, target] of protectedTargets) {
      const refusal = targets.refusal(target);
      allRefused &&= refusal?.overlap.kind === "inside";
      check(`a backup in ${where} is refused as inside a protected folder`, refusal?.overlap.kind === "inside", { target, overlap: refusal?.overlap ?? null });
    }
    // A check that refuses nothing would pass this too: it counts only once the refusals above came.
    const free = path.join(dir, "b.db");
    const freeRefusal = targets.refusal(free);
    gated(allRefused, "a protected folder wasn't refused", "a backup in the smoke folder passes", freeRefusal === null, { target: free, overlap: freeRefusal?.overlap ?? null });

    // 7. writeBackup in this app's Node: node:sqlite, and the copy written through the file it
    //    reserved (on Windows, that file's fstat and lstat identities must agree).
    const source = path.join(dir, "backup-source.db");
    const seed = new DatabaseSync(source);
    seed.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('smoke')");
    seed.close();
    const copy = path.join(dir, "backup-copy.db");
    let backupError: string | null = null;
    let rows: unknown[] = [];
    try {
      await writeBackup(source, copy, paths.userData);
      const read = new DatabaseSync(copy, { readOnly: true });
      rows = read.prepare("SELECT v FROM t").all().map((row) => row.v);
      read.close();
    } catch (error) {
      backupError = error instanceof Error ? error.message : String(error);
    }
    const leftover = readdirSync(paths.userData).filter((name) => name.startsWith(BACKUP_WORK_PREFIX));
    check("writeBackup copies through the file it reserved and leaves no work folder", backupError === null && rows.length === 1 && rows[0] === "smoke" && leftover.length === 0, {
      error: backupError,
      rows,
      leftover,
    });

    // 8. A second launch while the first was starting (the driver's, as soon as main() wrote its
    //    first line): main() runs without a break from `ready` through startServer(), so it came
    //    while the server started. Still one window.
    check(
      "a second launch reached this app while its server was starting, and the app kept one window",
      secondInstances.length === 1 && secondInstances[0].state === "starting" && secondInstances[0].windows === 1 && BrowserWindow.getAllWindows().length === 1,
      { secondInstances: secondInstances.map((s) => ({ ...s, msBeforeFirstReady: firstReadyAt - s.at })), windows: BrowserWindow.getAllWindows().length },
    );
    // 9. Spellcheck: with no spellcheck language, the session downloads no Hunspell dictionary. Run
    //    with --lang=<code> (Windows, where a missing dictionary is downloaded) to make Chromium's
    //    locale one with a dictionary; smoke/spellcheck-control.mjs shows the download without
    //    main.ts's setSpellCheckerLanguages([]). Chromium keeps a downloaded one in Dictionaries/.
    const lang = app.commandLine.getSwitchValue("lang");
    if (lang !== "") {
      const downloads = spellcheck.filter((e) => e.event.includes("download"));
      const dictionaries = namesIn(path.join(paths.sessionData, "Dictionaries"));
      const kept = Array.isArray(dictionaries) ? dictionaries.filter((name) => name.endsWith(".bdic")) : [];
      check(
        `with --lang=${lang} the session queued no spellcheck dictionary download`,
        app.getLocale().startsWith(lang) && languagesAtStart.length === 0 && downloads.length === 0 && kept.length === 0,
        { locale: app.getLocale(), languagesAtStart, languagesNow: ses.getSpellCheckerLanguages(), events: spellcheck, dictionaries },
      );
    }

    check("server child is running", options.pid() !== undefined);
    completed = true;
  }

  /** The planted failure's own checks, in its dialog's turn: the run has no ready line to wait for. */
  function planChecks(seen: SeenFailure): void {
    const code = seen.exit.code ?? -1;
    dialogChecks(`exit ${code} (planted)`, seen, code, ["종료"]);
    if (code === 21) {
      check("exit 21's dialog asks for the log and says the log and the message may hold member data", seen.dialog.detail.includes(LOG_AND_MESSAGE_MAY_HOLD_MEMBER_DATA), {
        detail: seen.dialog.detail.split("\n").slice(0, 4),
      });
    }
    completed = true;
  }

  // A planted failure comes within seconds: its watchdog ends well inside the driver's own limit
  // for that launch (run-app.mjs, 180 s), so the app, not the driver's kill, writes the report.
  const watchdog = setTimeout(
    () => {
      ledger.fail("timed out");
      runCleanups();
      report();
      options.quit();
    },
    plan !== null ? PLANNED_RUN_MS : RUN_MS,
  );

  return {
    externalOpened(url) {
      external.push(url);
    },
    rendererGone(reason, action) {
      rendererEvents.push({ reason, action });
    },
    serverReady(ready) {
      readies.push(ready);
      readyTimes.push(Date.now());
      serverPids.push(options.pid());
      const pending = waiters;
      waiters = [];
      for (const resolve of pending) resolve(ready);
      if (readies.length !== 1) return;
      if (plan !== null || ledger.failure !== null) {
        if (plan !== null) ledger.fail(`the server became ready, but the driver planted exit ${plan.serverFailure}`);
        options.quit();
        return;
      }
      run(ready).then(
        () => options.quit(),
        (error: unknown) => {
          ledger.fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
          runCleanups();
          options.quit();
        },
      );
    },
    serverFailed(exit, dialog) {
      // The ledger answers: 종료 for any failure but the named one, which is recorded and checked first.
      return ledger.answer(exit, dialog, (named) => {
        const seen = { what: named.what, exit, dialog, at: Date.now(), allowedOrigin: options.allowedOrigin() };
        provoked.push(seen);
        if (plan !== null) planChecks(seen);
      });
    },
    serverStopped(exit) {
      stopExit = exit;
    },
    slowPrompt(prompt) {
      const answer = prompt.kind === "stop" && forceStop ? 1 : KEEP_WAITING;
      if (answer !== KEEP_WAITING) forceStop = false;
      slowPrompts.push({ kind: prompt.kind, answer, at: Date.now(), pid: options.pid() });
      return answer;
    },
    permissionAsked(handler, permission, allowed) {
      const seen = (permissions[permission] ??= { request: 0, check: 0, allowed: 0 });
      seen[handler]++;
      if (allowed) seen.allowed++;
    },
    secondInstance(state) {
      secondInstances.push({ state, windows: BrowserWindow.getAllWindows().length, at: Date.now() });
    },
    finish() {
      clearTimeout(watchdog);
      runCleanups();
      if (plan !== null) {
        check(
          `the driver's planted failure (exit ${plan.serverFailure}) came before any ready line, was answered 종료, and the app quit with no server running`,
          provoked.length === 1 && readies.length === 0 && stopExit === null && options.pid() === undefined,
          { provoked: provoked.map(({ what, exit }) => ({ what, exit })), readies: readies.length, stopExit },
        );
      } else {
        check("the quit's stop ended the server (exit 0)", stopExit?.code === 0, stopExit);
      }
      const missing = ledger.finish();
      check("every failure the smoke named arrived", missing === null, missing ?? undefined);
      report();
    },
  };
}

/** A refusal keyed by its exit code (README "Exit codes"): no signal, and the entry did start. */
function exitCode(code: number): (exit: UnaskedExit) => boolean {
  return (exit) => exit.code === code && exit.signal === null && exit.spawnError === undefined && exit.protocolError === undefined;
}
