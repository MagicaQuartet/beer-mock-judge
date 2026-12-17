// The CI smoke run of the packaged app (§13; desktop/smoke/README.md). Only
// active when BEER_MOCK_JUDGE_SMOKE_DIR names an absolute folder: the app then
// keeps all its files in `<dir>/BeerMockJudge` instead of the user's folder,
// opens no external URL (it records them), answers its own dialogs with
// "종료", and, once the server is ready, runs the checks below in its real
// window and writes `<dir>/smoke-report.json` before quitting the normal way.
//
// It gives nothing a local program couldn't already do: the RunAsNode fuse is
// on (D2), so this binary runs any script as Node anyway.
import { fork } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { BrowserWindow, session } from "electron";
import type { AppPaths } from "./paths";
import type { Ready } from "./ready";
import { buildServerEnv, MACOS_CHILD_VARIABLES, serverExecArgv, serverForkOptions, WINDOWS_SPAWN_VARIABLES } from "./server-env";

export function smokeDirFrom(env: Readonly<Record<string, string | undefined>>): string | null {
  const dir = env.BEER_MOCK_JUDGE_SMOKE_DIR;
  return dir && path.isAbsolute(dir) ? dir : null;
}

export type SmokeHooks = {
  externalOpened(url: string): void;
  serverReady(ready: Ready): void;
  serverFailed(message: string): void;
  serverStopped(exit: { code: number | null; signal: string | null; killedByUs: boolean }): void;
  finish(): void;
};

type Check = { name: string; ok: boolean; detail?: unknown };

const PROBE = `
const fs = require("node:fs");
const path = require("node:path");
const out = {
  envKeys: Object.keys(process.env).sort(),
  execPath: process.execPath,
  execArgv: process.execArgv,
  versions: { node: process.versions.node, electron: process.versions.electron ?? null },
  permissionModel: typeof (process.permission && process.permission.has) === "function",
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

const SMOKE_USER = "smoketest";
const SMOKE_PASSWORD = "smoke-pass-81-check";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function startSmoke(options: {
  dir: string;
  window: BrowserWindow;
  paths: AppPaths;
  serverDir: string;
  restart(): Promise<void>;
  quit(): void;
  allowedOrigin(): string | null;
  pid(): number | undefined;
}): SmokeHooks {
  const { dir, window, paths, serverDir } = options;
  const checks: Check[] = [];
  const external: string[] = [];
  const readies: Ready[] = [];
  const serverPids: Array<number | undefined> = [];
  let waiters: Array<(ready: Ready) => void> = [];
  let stopExit: unknown = null;
  let failure: string | null = null;
  let written = false;

  const check = (name: string, ok: boolean, detail?: unknown) => checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  const report = () => {
    if (written) return;
    written = true;
    const ok = failure === null && checks.length > 0 && checks.every((c) => c.ok);
    writeFileSync(
      path.join(dir, "smoke-report.json"),
      `${JSON.stringify({ ok, failure, checks, readies, serverPids, external, stopExit, versions: process.versions, platform: process.platform, arch: process.arch }, null, 2)}\n`,
    );
  };
  const nextReady = () => new Promise<Ready>((resolve) => waiters.push(resolve));
  const loaded = async (url: string) => {
    await window.loadURL(url);
    await delay(500);
  };
  const urlPath = () => new URL(window.webContents.getURL()).pathname;
  const js = <T>(code: string) => window.webContents.executeJavaScript(code) as Promise<T>;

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
    await delay(1500);
    // 1. The forked child, through Electron's own fork, with the app's options.
    const p = await probe(first.port);
    // Windows: libuv adds its required variables to every child (WINDOWS_SPAWN_VARIABLES);
    // macOS: CoreFoundation sets __CF_USER_TEXT_ENCODING in the child itself.
    const got = (p.envKeys as string[]).map((k) => (process.platform === "win32" ? k.toUpperCase() : k));
    const built = (p.expectedEnvKeys as string[]).map((k) => (process.platform === "win32" ? k.toUpperCase() : k));
    const added = process.platform === "win32" ? WINDOWS_SPAWN_VARIABLES : process.platform === "darwin" ? MACOS_CHILD_VARIABLES : [];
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

    // 4. A restart moves `local` to a new port; the login survives (cookies are per host).
    const next = nextReady();
    await options.restart();
    const second = await next;
    await delay(1500);
    check("restart gave a new local port", second.local !== first.local, { first: first.local, second: second.local });
    check("allowlist moved to the new origin", options.allowedOrigin() === second.local);
    await loaded(`${second.local}/history`);
    check("still logged in after the port change", urlPath() === "/history", urlPath());

    // 5. Navigation and new windows.
    const before = window.webContents.getURL();
    await js(`location.href = "https://example.com/smoke-navigate"; true`).catch(() => undefined);
    await delay(1500);
    check("external navigation stays out of the window", window.webContents.getURL() === before, window.webContents.getURL());
    check("external navigation goes to the system browser", external.includes("https://example.com/smoke-navigate"), external);
    const opened = await js<boolean>(`window.open("https://example.org/smoke-open") === null`);
    await delay(1000);
    check("window.open is denied", opened && BrowserWindow.getAllWindows().length === 1);
    check("window.open's URL goes to the system browser", external.includes("https://example.org/smoke-open"), external);
    await js(`location.href = "file:///"; true`).catch(() => undefined);
    await delay(1000);
    check("file: navigation is denied, not opened", window.webContents.getURL() === before && !external.some((u) => u.startsWith("file:")));

    check("server child is running", options.pid() !== undefined);
  }

  const watchdog = setTimeout(() => {
    failure = "timed out";
    report();
    options.quit();
  }, 300_000);

  return {
    externalOpened(url) {
      external.push(url);
    },
    serverReady(ready) {
      readies.push(ready);
      serverPids.push(options.pid());
      const pending = waiters;
      waiters = [];
      for (const resolve of pending) resolve(ready);
      if (readies.length !== 1) return;
      run(ready).then(
        () => options.quit(),
        (error: unknown) => {
          failure = error instanceof Error ? error.stack ?? error.message : String(error);
          options.quit();
        },
      );
    },
    serverFailed(message) {
      failure = `server failed: ${message}`;
    },
    serverStopped(exit) {
      stopExit = exit;
    },
    finish() {
      clearTimeout(watchdog);
      checks.push({ name: "the quit's stop ended the server (exit 0)", ok: (stopExit as { code?: unknown } | null)?.code === 0, detail: stopExit });
      report();
    },
  };
}
