// What the window shows, and when (#112): the current server's page once it
// is ready, the page to come back to after a stop or a failure, the reload
// after a renderer crash (`render-process-gone`) and the menu's
// "다시 불러오기". Electron-free: main.ts hands it the window as a
// `PageWindow` and calls one `WindowPages` method per event, so the order of
// each step is unit-tested here.
//
// Nothing here calls `webContents.reload()`: Electron emits `will-navigate`
// and `will-frame-navigate` only for navigations a page starts
// (`ElectronNavigationThrottle`), not for `loadURL`, `reload()` or
// `navigationHistory.goBack()`, so a reload would show whatever URL the window
// holds without the navigation check. The current server's page is loaded by
// its parts instead (`pageToShow`).

import { originOf } from "./navigation";

/** Reloads after crashes within `RENDERER_CRASH_WINDOW_MS`; the next crash shows `RENDERER_GONE_MESSAGE` instead. */
export const RENDERER_CRASH_RELOADS = 3;
export const RENDERER_CRASH_WINDOW_MS = 60_000;

/** The status page after too many crashes in a row. */
export const RENDERER_GONE_MESSAGE = "화면이 계속 비정상적으로 종료되어 다시 불러오지 않았습니다.";
export const RENDERER_GONE_HINT = "보기 메뉴의 '다시 불러오기'를 누르거나, 앱을 종료한 뒤 다시 실행해 주세요.";

/** The status page while a server starts, and before the first one. */
export const STARTING_MESSAGE = "맥주 모의 심사를 준비하는 중입니다…";

/**
 * "다시 불러오기" over a server page asks first, in the backup's words
 * (`BACKUP_STOP_DETAIL`): the load drops what the page holds, and nothing
 * saves a sheet being written. Cancel is the default.
 */
export const RELOAD_MESSAGE = "이 화면을 다시 불러올까요?";
export const RELOAD_DETAIL = "이 창에서 저장하지 않은 입력(작성 중인 심사지 등)은 사라집니다. 먼저 저장한 뒤 다시 불러와 주세요.";
export const RELOAD_BUTTONS = ["다시 불러오기", "취소"];
export const RELOAD_PROCEED = 0;
export const RELOAD_CANCEL = 1;

/**
 * The page the window shows again: the current server's origin with the
 * remembered path (`resumePath`: path, query and hash), or null while no
 * server is ready, when the window shows the status page. Never the URL the
 * window holds, which a navigation the check never saw may have put there.
 */
export function pageToShow(allowedOrigin: string | null, resumePath: string): string | null {
  if (allowedOrigin === null) return null;
  const url = `${allowedOrigin}${resumePath}`;
  return resumePath.startsWith("/") && originOf(url) === allowedOrigin ? url : `${allowedOrigin}/`;
}

export type CrashAction = "reload" | "give-up" | "ignore";

/**
 * Bounds the reloads after renderer crashes: up to `RENDERER_CRASH_RELOADS`
 * within `RENDERER_CRASH_WINDOW_MS`, then one "give-up" (the status page with
 * `RENDERER_GONE_MESSAGE`), then nothing until `resume()` (the user's
 * "다시 불러오기", or a server page loaded after a start), so a page that
 * crashes as it loads, or a status page that does, can't loop.
 */
export class RendererCrashes {
  private times: number[] = [];
  private gaveUp = false;

  crashed(now: number): CrashAction {
    this.times = [...this.times.filter((time) => now - time < RENDERER_CRASH_WINDOW_MS), now];
    if (this.gaveUp) return "ignore";
    if (this.times.length <= RENDERER_CRASH_RELOADS) return "reload";
    this.gaveUp = true;
    return "give-up";
  }

  /** Crashes may reload again; the ones within the window still count. */
  resume(): void {
    this.gaveUp = false;
  }
}

/** The app's one window, as `WindowPages` uses it (main.ts: the BrowserWindow, while it exists). */
export type PageWindow = {
  /** The URL the window holds, or null when there is no window. */
  url(): string | null;
  /** Loads `url`. Settles once the load has ended, loaded or failed (at once without a window), and never rejects. */
  load(url: string): Promise<void>;
  /** Drops every history entry but the last committed one (`navigationHistory.clear()`). */
  clearHistory(): void;
};

/**
 * The window's pages, and the one origin it may show. main.ts calls:
 * - `serverReady(local)` on a server's ready line;
 * - `serverGone()` when a server stops or fails, before anything else
 *   (the page to come back to is read while its origin is still the allowed
 *   one);
 * - `showStatus` for the status page;
 * - `rendererGone(now)` when the window's renderer dies;
 * - `reload()` for "다시 불러오기", once `reloadAsks` has been answered.
 */
export class WindowPages {
  private origin: string | null = null;
  /** The page to show again after a restart or a crash (path, query and hash on the local origin). */
  private resumePath = "/";
  /** The status page's text, shown again by a reload or a crash while no server is ready. */
  private status: { message: string; hint: string | null } = { message: STARTING_MESSAGE, hint: null };
  private readonly crashes = new RendererCrashes();

  constructor(
    private readonly window: PageWindow,
    private readonly statusPage: (message: string, hint: string | null) => string,
  ) {}

  /** The only origin the window may show: the current server's `local`, once ready; null otherwise. */
  get allowedOrigin(): string | null {
    return this.origin;
  }

  showStatus(message: string, hint: string | null = null): void {
    this.status = { message, hint };
    void this.window.load(this.statusPage(message, hint));
  }

  /**
   * A server is ready at `local`: show the remembered page on it, then clear
   * the window's history, so that no Back reaches an earlier server's port,
   * which another program may hold by then (the session cookie goes to every
   * port of 127.0.0.1, and a Back the app starts skips the navigation check).
   * Cleared once the load has ended, loaded or failed: `clear()` keeps only
   * the last committed entry, which until then is still the page before (with
   * a new page pending Chromium still prunes, to that page, and the new one
   * then follows it; it refuses only while an existing entry is pending, as
   * in a reload or a Back). Crashes may reload again.
   */
  serverReady(local: string): void {
    this.origin = local;
    this.crashes.resume();
    const clear = () => this.window.clearHistory();
    void this.window.load(pageToShow(local, this.resumePath) ?? `${local}/`).then(clear, clear);
  }

  /** The server stopped or failed: remember the page the window shows on it, then drop its origin. */
  serverGone(): void {
    this.remember();
    this.origin = null;
  }

  /**
   * Whether "다시 불러오기" asks first (`RELOAD_MESSAGE`): only over a page
   * of the current server that the renderer still shows. Not after a crash,
   * whose page is gone already, nor on a status page (the one after giving
   * up included), nor while no server is ready.
   */
  reloadAsks(crashed: boolean): boolean {
    const url = this.window.url();
    return !crashed && this.origin !== null && url !== null && originOf(url) === this.origin;
  }

  /** "다시 불러오기": crashes may reload again, and the window loads its page again. */
  reload(): void {
    this.crashes.resume();
    this.loadAgain();
  }

  /** The window's renderer died: load its page again, or, past the bound, the status page saying so. */
  rendererGone(now: number): CrashAction {
    const action = this.crashes.crashed(now);
    if (action === "reload") this.loadAgain();
    else if (action === "give-up") void this.window.load(this.statusPage(RENDERER_GONE_MESSAGE, RENDERER_GONE_HINT));
    return action;
  }

  /** The current server's page the window was on, or the status page while none is ready. */
  private loadAgain(): void {
    this.remember();
    void this.window.load(pageToShow(this.origin, this.resumePath) ?? this.statusPage(this.status.message, this.status.hint));
  }

  private remember(): void {
    const url = this.window.url();
    if (url === null || this.origin === null || originOf(url) !== this.origin) return;
    const parsed = new URL(url);
    this.resumePath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }
}
