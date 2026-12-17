// The shell's own page (the splash shown while the server starts, restarts
// or stops) and the window's settings (§7). Pure.
import type { WebPreferences } from "electron";

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * A `data:` page with a message and an optional hint. It runs no script and
 * loads nothing (`default-src 'none'`).
 */
export function statusPage(message: string, hint: string | null): string {
  const html =
    "<!doctype html><html lang=\"ko\"><head><meta charset=\"utf-8\">" +
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">" +
    "<title>맥주 모의 심사</title><style>" +
    "body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;" +
    "font-family:system-ui,-apple-system,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;color:#3b2a14;background:#fdf6e9}" +
    "p{margin:.4em 1em;text-align:center}.hint{color:#7a6448;font-size:.9em}</style></head><body>" +
    `<p>${escapeHtml(message)}</p>${hint ? `<p class="hint">${escapeHtml(hint)}</p>` : ""}</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/**
 * The app window's settings (§7): no preload, so nothing the server renders
 * reaches Node or IPC; a sandboxed, context-isolated renderer; no `<webview>`;
 * no spellcheck in the renderer (the session's Hunspell download is stopped
 * separately, in main.ts); dev tools only in an unpackaged app.
 */
export function windowPreferences(devTools: boolean): WebPreferences {
  return {
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webviewTag: false,
    spellcheck: false,
    devTools,
    safeDialogs: true,
    navigateOnDragDrop: false,
  };
}
