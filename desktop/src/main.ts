// The desktop app's main process (#81): runs the standalone server bundle on
// this computer, loopback only, and shows it in one window. Sharing with
// phones (모임 열기) is #82.
//
// Everything that decides something lives in the Electron-free modules beside
// this one, which have unit tests; this file wires them to Electron:
//   paths.ts       the userData layout (§5)
//   server-env.ts  the entry's env, Node flags and fork options (D2, D2a)
//   supervisor.ts  start, ready line, stop, port retry, SIGKILL timer (§3, §5)
//   exit-dialog.ts what an exit nobody asked for shows (§3's exit table)
//   navigation.ts  the navigation and permission policy (§7)
//   pages.ts       the window's settings and the status page
//   menu.ts        the menu (§8); backup.ts "백업 만들기…"; log.ts the log
//   recovery.ts    what the window loads again after a renderer crash or "다시 불러오기"
//   backup-target.ts where a backup may go (#111), folder-check.ts the check
//   smoke-dir.ts   BEER_MOCK_JUDGE_SMOKE_DIR and its refusal of the real folder
//   smoke.ts       the CI smoke run, only with BEER_MOCK_JUDGE_SMOKE_DIR set
import { execFile, fork } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, dialog, Menu, type MessageBoxOptions, session, shell, type WebContents } from "electron";
import {
  BACKUP_EXISTS,
  BACKUP_STOP_DETAIL,
  BACKUP_STOP_MESSAGE,
  backupDoneDetail,
  backupFileName,
  backupRefusal,
  CLOUD_PROCEED,
  cloudSyncConfirm,
  journalFiles,
  removeBackupWork,
  writeBackup,
} from "./backup";
import { backupTargets, cloudSyncFor, runningLayout } from "./backup-target";
import { KILL_AFTER_MS, PORT_TRIES, SLOW_PROMPT_MS, SLOW_START_HINT_MS } from "./constants";
import { exitOutcome, NO_REGISTER_HOOKS, startFailureMessage } from "./exit-dialog";
import { nodeIdentityFs } from "./folder-check";
import { createRotatingLog, homeRedactor, LOG_FILES, LOG_MAX_BYTES, logLine } from "./log";
import { APP_NAME, menuTemplate } from "./menu";
import { navigationDecision, originOf, permissionAllowed } from "./navigation";
import { statusPage, windowPreferences } from "./pages";
import { appPaths, prepareFolders, timeMachineExclusions, userDataFolder } from "./paths";
import { portCandidates } from "./ports";
import { pageToShow, RENDERER_GONE_HINT, RENDERER_GONE_MESSAGE, RendererCrashes } from "./recovery";
import { buildServerEnv, serverExecArgv, serverForkOptions } from "./server-env";
import { loadSettings } from "./settings";
import { startSmoke, type SmokeHooks } from "./smoke";
import { SMOKE_DIR_REFUSED_EXIT, smokeDirFrom, smokeDirProblem, smokeUserData } from "./smoke-dir";
import { ServerSupervisor } from "./supervisor";

// The entry confines module lookup with `module.registerHooks` and must not be
// given `--no-experimental-require-module` (README "Contract for callers").
// Electron 45's Node 24 has it; refuse a build that doesn't.
if (typeof (Module as unknown as { registerHooks?: unknown }).registerHooks !== "function") {
  dialog.showErrorBox(APP_NAME, NO_REGISTER_HOOKS);
  app.exit(1);
}

const smokeDir = smokeDirFrom(process.env);
const realUserData = () => userDataFolder(process.platform, process.env, app.getPath("appData"));
// The CI smoke must never run in the real app folder (smoke-dir.ts). A refused
// folder ends the app here, with userData left unset, and the gate at the end
// of this file keeps main() and the single-instance lock (which writes in
// userData) from running even if app.exit returns.
const smokeRefusal = smokeDir === null ? null : smokeDirProblem(smokeDir, realUserData, nodeIdentityFs);
if (smokeRefusal !== null) {
  process.stderr.write(`${smokeRefusal}\n`);
  app.exit(SMOKE_DIR_REFUSED_EXIT);
}
const userData = smokeDir ? smokeUserData(smokeDir) : realUserData();
// Before `ready`, and before the single-instance lock, which is per userData.
if (smokeRefusal === null) app.setPath("userData", userData);
const paths = appPaths(userData);
const devTools = !app.isPackaged;
const serverDir = app.isPackaged ? path.join(process.resourcesPath, "server") : path.resolve(app.getAppPath(), "..", "dist", "server");
const noticesFile = app.isPackaged
  ? path.join(process.resourcesPath, "THIRD_PARTY_NOTICES.txt")
  : path.join(app.getAppPath(), "build", "THIRD_PARTY_NOTICES.txt");
const chromiumLicenses =
  process.platform === "darwin"
    ? path.join(process.resourcesPath, "LICENSES.chromium.html")
    : path.join(path.dirname(process.execPath), "LICENSES.chromium.html");
// Where a backup may not go (#111): never in the install, resources, server or
// app data folders, nor below them. An update or reinstall deletes what is in
// the first three, and a copy in the last sits beside the data it should
// outlive. The in-app smoke checks this same one on the packaged app.
const backupLayout = runningLayout(process, serverDir, paths);
const backupCheck = backupTargets(backupLayout, nodeIdentityFs);

/** The account's home folder, which the log writes as `~` (`homeRedactor`); none if the OS can't say. */
function homeFolder(): string {
  try {
    return os.homedir();
  } catch {
    return "";
  }
}

/** The home folder as `~`, in the log and in the server message a dialog shows. */
const redactHome = homeRedactor(homeFolder(), process.platform);
const log = createRotatingLog(paths.log, fs, LOG_MAX_BYTES, LOG_FILES, redactHome);
function event(text: string): void {
  log.write(logLine(new Date(), text));
}

let win: BrowserWindow | null = null;
/** The only origin the window may show: the current child's `local`, once ready. */
let allowedOrigin: string | null = null;
/** The page to show again after a restart (path, query and hash on the local origin). */
let resumePath = "/";
let quitState: "running" | "stopping" | "done" = "running";
let startTimers: NodeJS.Timeout[] = [];
let smoke: SmokeHooks | null = null;
/** The status page's text, shown again by a reload or a crash while no server is ready. */
let statusShown: { message: string; hint: string | null } = { message: "맥주 모의 심사를 준비하는 중입니다…", hint: null };
const rendererCrashes = new RendererCrashes();

/** A message box on the window when there is one. */
async function messageBox(options: MessageBoxOptions): Promise<number> {
  const result = win && !win.isDestroyed() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return result.response;
}

function showStatus(message: string, hint: string | null = null): void {
  statusShown = { message, hint };
  if (win && !win.isDestroyed()) void win.loadURL(statusPage(message, hint));
}

/**
 * Shows the current server's page (`resumePath` on `allowedOrigin`) once it
 * is ready, then clears the window's history, so that no Back reaches an
 * earlier server's port, which another program may hold by then: the session
 * cookie goes to every port of 127.0.0.1, and Electron runs its navigation
 * events only for navigations a page starts, not for `loadURL`, `reload()` or
 * `navigationHistory.goBack()`. Every start goes through here: the first, a
 * restart, a backup's and a crash's "다시 시작".
 * Cleared once the load has ended, loaded or failed: `clear()` drops every
 * entry but the last committed one, and does nothing while one is pending.
 */
function showServerPage(): void {
  const window = win;
  const url = pageToShow(allowedOrigin, resumePath);
  if (!window || window.isDestroyed() || url === null) return;
  rendererCrashes.resume();
  const clear = () => {
    if (!window.isDestroyed()) window.webContents.navigationHistory.clear();
  };
  window.loadURL(url).then(clear, clear);
}

/**
 * "다시 불러오기" and the recovery after a renderer crash: the current
 * server's page the window was on, or the status page while none is ready.
 * Never `webContents.reload()` of the URL the window holds (recovery.ts).
 * Nothing while quitting.
 */
function reloadWindow(): void {
  if (!win || win.isDestroyed() || quitState !== "running") return;
  rememberPage();
  const url = pageToShow(allowedOrigin, resumePath) ?? statusPage(statusShown.message, statusShown.hint);
  win.loadURL(url).catch(() => undefined);
}

function rememberPage(): void {
  if (!win || win.isDestroyed() || allowedOrigin === null) return;
  const url = win.webContents.getURL();
  if (originOf(url) !== allowedOrigin) return;
  const parsed = new URL(url);
  resumePath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function clearStartTimers(): void {
  for (const timer of startTimers) clearTimeout(timer);
  startTimers = [];
}

function openExternal(url: string): void {
  if (smoke) {
    smoke.externalOpened(url);
    return;
  }
  void shell.openExternal(url);
}

const supervisor = new ServerSupervisor(
  {
    spawn(port) {
      prepareFolders(paths, fs, process.platform);
      const env = buildServerEnv({ platform: process.platform, parentEnv: process.env, paths, port });
      // Electron's `fork` runs the child as Node (ELECTRON_RUN_AS_NODE; on macOS
      // as the Helper app), which needs the RunAsNode fuse on (§3).
      return fork(path.join(serverDir, "server-entry.js"), [], serverForkOptions({ env, execArgv: serverExecArgv(paths), serverDir }));
    },
    log: (text) => log.write(text),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
    killAfterMs: KILL_AFTER_MS,
  },
  {
    ready(ready) {
      clearStartTimers();
      allowedOrigin = ready.local;
      // Origins only: a page path can hold an invite code.
      event(`서버 준비: ${ready.local} (HTTPS PORT ${ready.port}, 인증서 ${ready.regenerated ? "새로 만듦" : "유지"})`);
      showServerPage();
      smoke?.serverReady(ready);
    },
    failed(exit, context) {
      clearStartTimers();
      // The page to come back to after "다시 시작", read while its origin is still the allowed one.
      rememberPage();
      allowedOrigin = null;
      if (quitState !== "running") return;
      const outcome = exitOutcome(exit, {
        logPath: paths.log,
        stderrTail: context.stderrTail,
        redact: redactHome,
        triedPorts: context.triedPorts,
        portTries: PORT_TRIES,
      });
      if (outcome.kind === "next-port") return;
      event(`서버 실패: ${outcome.message}`);
      smoke?.serverFailed(outcome.message);
      showStatus(outcome.message);
      void (async () => {
        const buttons = outcome.restart ? ["다시 시작", "종료"] : ["종료"];
        const response = smoke
          ? buttons.length - 1
          : await messageBox({ type: "error", title: outcome.title, message: outcome.message, detail: outcome.detail, buttons, defaultId: 0, cancelId: buttons.length - 1 });
        if (outcome.restart && response === 0) startServer();
        else app.quit();
      })();
    },
    stopped(exit) {
      allowedOrigin = null;
      event(`서버 종료 확인 (${exit.signal ?? `코드 ${exit.code}`}${exit.killedByUs ? ", 강제 종료" : ""})`);
      smoke?.serverStopped(exit);
    },
  },
);

/**
 * Starts a server unless one is running or stopping. A crash dialog's
 * "다시 시작" can be answered after a backup has already started a new one;
 * starting again would throw and leave the window on the splash.
 */
function startServer(): void {
  if (supervisor.state !== "idle") return;
  const settings = loadSettings(paths.settings, {
    readText: (file) => {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return null;
      }
    },
    writeText: (file, text) => {
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, text, { mode: 0o600 });
      renameSync(temp, file);
    },
  });
  allowedOrigin = null;
  showStatus("맥주 모의 심사를 준비하는 중입니다…");
  clearStartTimers();
  startTimers.push(
    setTimeout(() => showStatus("맥주 모의 심사를 준비하는 중입니다…", "업데이트 후 데이터를 정리하는 중일 수 있습니다. 조금만 기다려 주세요."), SLOW_START_HINT_MS),
    setTimeout(() => void slowStartPrompt(), SLOW_PROMPT_MS),
  );
  supervisor.start(portCandidates(settings.port));
}

async function slowStartPrompt(): Promise<void> {
  if (supervisor.state !== "starting" || quitState !== "running" || smoke) return;
  const response = await messageBox({
    type: "question",
    title: APP_NAME,
    message: "서버가 아직 준비되지 않았습니다.",
    detail: "업데이트 후 데이터를 정리하는 중일 수 있습니다. 계속 기다리거나 앱을 종료할 수 있습니다.",
    buttons: ["계속 기다리기", "종료"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response === 1) app.quit();
  else startTimers.push(setTimeout(() => void slowStartPrompt(), SLOW_PROMPT_MS));
}

/** Stops the server and waits for its exit, offering "강제 종료" every 3 minutes, never killing on its own. */
async function stopServer(reason: string): Promise<void> {
  clearStartTimers();
  rememberPage();
  allowedOrigin = null;
  showStatus(reason);
  let waiting = true;
  const prompt = async (): Promise<void> => {
    if (!waiting || smoke) return;
    const response = await messageBox({
      type: "question",
      title: APP_NAME,
      message: "서버가 아직 종료되지 않았습니다.",
      detail: "데이터를 정리하는 중일 수 있습니다. 강제로 종료하면 진행 중인 정리는 취소되고 다음 실행 때 다시 합니다.",
      buttons: ["계속 기다리기", "강제 종료"],
      defaultId: 0,
      cancelId: 0,
    });
    if (!waiting) return;
    if (response === 1) supervisor.kill();
    else timer = setTimeout(() => void prompt(), SLOW_PROMPT_MS);
  };
  let timer = setTimeout(() => void prompt(), SLOW_PROMPT_MS);
  await supervisor.stop();
  waiting = false;
  clearTimeout(timer);
}

/** Stop, then start on a new `local` port; the window comes back to the same page (§5 "Restart"). */
async function restartServer(reason: string): Promise<void> {
  await stopServer(reason);
  if (quitState === "running") startServer();
}

/** One backup at a time: macOS keeps the menu live while a save sheet is open. */
let backupRunning = false;

async function backup(): Promise<void> {
  if (backupRunning) return;
  backupRunning = true;
  try {
    await backupOnce();
  } finally {
    backupRunning = false;
  }
}

async function backupOnce(): Promise<void> {
  if (supervisor.state !== "ready") {
    await messageBox({ type: "info", title: APP_NAME, message: "서버가 준비된 뒤에 백업할 수 있습니다.", buttons: ["확인"] });
    return;
  }
  // Refusals that hold before stopping (sharing is #82's; off here).
  const before = backupRefusal({ sharing: false, leftovers: [] });
  if (before) {
    await messageBox({ type: "warning", title: APP_NAME, message: before, buttons: ["확인"] });
    return;
  }
  // The stop reloads the window, and a sheet being written isn't saved on its own.
  const go = await messageBox({
    type: "question",
    title: APP_NAME,
    message: BACKUP_STOP_MESSAGE,
    detail: BACKUP_STOP_DETAIL,
    buttons: ["백업 계속", "취소"],
    defaultId: 0,
    cancelId: 1,
  });
  if (go !== 0) return;
  // Downloads, not Documents: OneDrive's folder backup and iCloud's Desktop &
  // Documents often sync Documents, and the copy holds every member's data.
  const saveOptions = {
    title: "백업 만들기",
    defaultPath: path.join(app.getPath("downloads"), backupFileName(new Date())),
    filters: [{ name: "SQLite 데이터베이스", extensions: ["db"] }],
  };
  const chosen = win && !win.isDestroyed() ? await dialog.showSaveDialog(win, saveOptions) : await dialog.showSaveDialog(saveOptions);
  if (chosen.canceled || !chosen.filePath) return;
  const target = path.resolve(chosen.filePath);
  const refusal = backupCheck.refusal(target);
  if (refusal) {
    await messageBox({ type: "warning", title: APP_NAME, message: refusal.message, detail: refusal.detail, buttons: ["확인"] });
    return;
  }
  // Before anything is written or stopped: a synced folder would upload every
  // member's data, which /privacy says stays on this computer (#111).
  const service = cloudSyncFor(target, nodeIdentityFs);
  if (service !== null && (await messageBox({ title: APP_NAME, ...cloudSyncConfirm(service) })) !== CLOUD_PROCEED) return;
  // Before stopping; writeBackup's O_EXCL refuses it again in any case.
  if (existsSync(target)) {
    await messageBox({ type: "warning", title: APP_NAME, message: BACKUP_EXISTS, buttons: ["확인"] });
    return;
  }
  await stopServer("백업하는 중입니다…");
  let message: string;
  let detail = "";
  let type: "info" | "warning" = "info";
  const leftovers = journalFiles(paths.database).filter((file) => existsSync(file));
  const afterStop = backupRefusal({ sharing: false, leftovers });
  // Checked again after the stop: a folder can be replaced while the dialog and the stop wait.
  const lateRefusal = afterStop ? null : backupCheck.refusal(target);
  if (afterStop) {
    message = afterStop;
  } else if (lateRefusal) {
    message = lateRefusal.message;
    detail = lateRefusal.detail;
    type = "warning";
  } else if (!existsSync(paths.database)) {
    message = "아직 데이터베이스가 없습니다.";
  } else {
    try {
      await writeBackup(paths.database, target, paths.userData);
      const cloud = cloudSyncFor(target, nodeIdentityFs);
      message = "백업 파일을 저장했습니다.";
      detail = backupDoneDetail(cloud);
      if (cloud !== null) type = "warning";
      event("백업 파일을 저장했습니다.");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      message = "백업 파일을 저장하지 못했습니다.";
      detail = code === "EEXIST" ? BACKUP_EXISTS : error instanceof Error ? error.message : String(error);
      event(`백업 파일을 저장하지 못했습니다 (${code ?? "오류"}).`);
    }
  }
  if (quitState === "running") startServer();
  await messageBox({ type, title: APP_NAME, message, detail, buttons: ["확인"] });
}

async function about(): Promise<void> {
  const response = await messageBox({
    type: "info",
    title: `${APP_NAME} 정보`,
    message: `${APP_NAME} ${app.getVersion()}`,
    detail: [
      `Electron ${process.versions.electron}`,
      `Node.js ${process.versions.node}`,
      `Chromium ${process.versions.chrome}`,
      "",
      "이 앱에 포함된 오픈소스 소프트웨어의 라이선스는 아래 버튼으로 볼 수 있습니다.",
    ].join("\n"),
    buttons: ["확인", "오픈소스 라이선스", "Chromium 라이선스"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response === 1) void shell.openPath(noticesFile);
  if (response === 2) void shell.openPath(chromiumLicenses);
}

function guardContents(contents: WebContents): void {
  // Electron emits will-frame-navigate first, for the main frame too, and
  // skips will-navigate once it is prevented: the system browser opens here,
  // for a top-level navigation only (Windows runner, PR #91).
  contents.on("will-frame-navigate", (navigation) => {
    const decision = navigationDecision(navigation.url, allowedOrigin);
    if (decision === "allow") return;
    navigation.preventDefault();
    if (decision === "external" && navigation.isMainFrame) openExternal(navigation.url);
  });
  contents.on("will-navigate", (navigation) => {
    if (navigationDecision(navigation.url, allowedOrigin) !== "allow") navigation.preventDefault();
  });
  contents.on("will-redirect", (navigation) => {
    if (navigationDecision(navigation.url, allowedOrigin) !== "allow") navigation.preventDefault();
  });
  contents.on("will-attach-webview", (attach) => attach.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (navigationDecision(url, allowedOrigin) === "external") openExternal(url);
    return { action: "deny" };
  });
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1100,
    height: 820,
    minWidth: 360,
    minHeight: 480,
    title: APP_NAME,
    backgroundColor: "#fdf6e9",
    webPreferences: windowPreferences(devTools),
  });
  window.on("closed", () => {
    if (win === window) win = null;
  });
  // The page's process died (a crash, the OS ending it for memory): load the page again a few
  // times, then show a message instead (recovery.ts). Nothing while quitting.
  window.webContents.on("render-process-gone", (_event, details) => {
    if (quitState !== "running" || win !== window || window.isDestroyed()) return;
    // The reason only: the page's address can hold an invite code.
    event(`창의 화면 프로세스가 종료되었습니다 (${details.reason})`);
    const action = rendererCrashes.crashed(Date.now());
    if (action === "reload") reloadWindow();
    else if (action === "give-up") window.loadURL(statusPage(RENDERER_GONE_MESSAGE, RENDERER_GONE_HINT)).catch(() => undefined);
    smoke?.rendererGone(details.reason, action);
  });
  return window;
}

/**
 * Excludes `timeMachineExclusions` from Time Machine (macOS), at every launch:
 * a sticky exclusion is an attribute on the folder, which a folder made again
 * doesn't have. Each is made first, since `tmutil` can't exclude a folder that
 * doesn't exist and on a first launch Chromium may not have made `Network/`
 * yet. No root needed.
 */
function excludeFromTimeMachine(folders: string[]): void {
  if (process.platform !== "darwin") return;
  for (const folder of folders) {
    const name = path.basename(folder);
    try {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    } catch (error) {
      event(`${name} 폴더를 만들지 못해 Time Machine 백업에서 제외하지 못했습니다 (${(error as NodeJS.ErrnoException).code ?? "오류"}).`);
      continue;
    }
    execFile("/usr/bin/tmutil", ["addexclusion", folder], (error) => {
      if (error) event(`${name} 폴더를 Time Machine 백업에서 제외하지 못했습니다: ${error.message}`);
    });
  }
}

async function main(): Promise<void> {
  await app.whenReady();
  prepareFolders(paths, fs, process.platform);
  // A backup cut short leaves a full copy in the app folder (writeBackup).
  removeBackupWork(paths.userData);
  excludeFromTimeMachine(timeMachineExclusions(paths));
  event(`맥주 모의 심사 ${app.getVersion()} 시작 (Electron ${process.versions.electron}, Node.js ${process.versions.node})`);

  const ses = session.defaultSession;
  // In the same turn as this first access, on every launch: the Session
  // constructor queues the OS locale's Hunspell dictionaries, and on Windows
  // a missing one is downloaded from a Google server, an outbound request
  // /privacy doesn't allow for. `spellcheck: false` and
  // setSpellCheckerEnabled(false) don't stop that; an empty language list
  // drops the queued loads. A no-op on macOS, which uses the OS checker.
  ses.setSpellCheckerLanguages([]);
  ses.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(permissionAllowed(permission, originOf(details.requestingUrl), allowedOrigin)),
  );
  ses.setPermissionCheckHandler((_contents, permission, requestingOrigin) => permissionAllowed(permission, originOf(requestingOrigin), allowedOrigin));

  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      menuTemplate(
        process.platform,
        {
          about: () => void about(),
          openDataFolder: () => void shell.openPath(paths.data),
          backup: () => void backup(),
          openLogFolder: () => void shell.openPath(paths.logs),
          reload: () => {
            rendererCrashes.resume();
            reloadWindow();
          },
          quit: () => app.quit(),
        },
        devTools,
      ),
    ),
  );

  win = createWindow();
  if (smokeDir) {
    smoke = startSmoke({
      dir: smokeDir,
      window: win,
      paths,
      serverDir,
      backup: { layout: backupLayout, targets: backupCheck },
      restart: () => restartServer("서버를 다시 시작하는 중입니다…"),
      quit: () => app.quit(),
      allowedOrigin: () => allowedOrigin,
      pid: () => supervisor.pid,
      logEvent: event,
    });
  }
  startServer();
}

app.on("web-contents-created", (_event, contents) => guardContents(contents));

app.on("second-instance", () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

// Closing the last window quits, on macOS too: no server keeps running hidden.
app.on("window-all-closed", () => app.quit());

// Hold the quit until the server has exited: `child.disconnect()`, then its
// `exit` (README "Stopping"); only then `app.exit`.
app.on("before-quit", (quit) => {
  if (quitState === "done") return;
  quit.preventDefault();
  if (quitState === "stopping") return;
  quitState = "stopping";
  void stopServer("맥주 모의 심사를 종료하는 중입니다…").then(() => {
    quitState = "done";
    smoke?.finish();
    app.exit(0);
  });
});

// Nothing past this point for a refused smoke folder (above).
if (smokeRefusal === null) {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    main().catch((error: unknown) => {
      event(`시작 실패: ${error instanceof Error ? error.message : String(error)}`);
      dialog.showErrorBox(APP_NAME, startFailureMessage(paths.log));
      app.exit(1);
    });
  }
}
