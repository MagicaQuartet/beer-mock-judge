// What the window loads again after its page's process dies
// (`render-process-gone`), and what the menu's "다시 불러오기" loads (#112).
// Pure.
//
// Neither ever calls `webContents.reload()`: Electron emits `will-navigate`
// and `will-frame-navigate` only for navigations a page starts
// (`ElectronNavigationThrottle`), not for `loadURL`, `reload()` or
// `navigationHistory.goBack()`, so a reload would show whatever URL the window
// holds without the navigation check. They load the current server's page by
// its parts instead.

import { originOf } from "./navigation";

/** Reloads after crashes within `RENDERER_CRASH_WINDOW_MS`; the next crash shows `RENDERER_GONE_MESSAGE` instead. */
export const RENDERER_CRASH_RELOADS = 3;
export const RENDERER_CRASH_WINDOW_MS = 60_000;

/** The status page after too many crashes in a row. */
export const RENDERER_GONE_MESSAGE = "화면이 계속 비정상적으로 종료되어 다시 불러오지 않았습니다.";
export const RENDERER_GONE_HINT = "보기 메뉴의 '다시 불러오기'를 누르거나, 앱을 종료한 뒤 다시 실행해 주세요.";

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
