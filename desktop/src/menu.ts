// The application menu (§8). Electron-free: `main.ts` passes the template
// to `Menu.buildFromTemplate`. 모임 (sharing) is #82's.
import type { MenuItemConstructorOptions } from "electron";

export const APP_NAME = "맥주 모의 심사";

export type MenuHandlers = {
  about(): void;
  openDataFolder(): void;
  backup(): void;
  openLogFolder(): void;
  /** Loads the current server's page again (`WindowPages.reload`), asking first over a live one, never `webContents.reload()`. */
  reload(): void;
  quit(): void;
};

export function menuTemplate(platform: NodeJS.Platform, handlers: MenuHandlers, devTools: boolean): MenuItemConstructorOptions[] {
  const about: MenuItemConstructorOptions = { label: `${APP_NAME} 정보`, click: () => handlers.about() };
  const quit: MenuItemConstructorOptions = {
    label: `${APP_NAME} 종료`,
    accelerator: platform === "darwin" ? "Command+Q" : "Alt+F4",
    click: () => handlers.quit(),
  };
  const file: MenuItemConstructorOptions = {
    label: "파일",
    submenu: [
      { label: "데이터 폴더 열기", click: () => handlers.openDataFolder() },
      { label: "백업 만들기…", click: () => handlers.backup() },
      { label: "로그 폴더 열기", click: () => handlers.openLogFolder() },
      ...(platform === "darwin" ? [] : [{ type: "separator" } as const, quit]),
    ],
  };
  // Without the edit roles, ⌘C and ⌘V don't reach the page on macOS.
  const edit: MenuItemConstructorOptions = { label: "편집", role: "editMenu" };
  // Not the `reload` role: it calls webContents.reload(), which the navigation check never sees.
  const view: MenuItemConstructorOptions = {
    label: "보기",
    submenu: [
      { label: "다시 불러오기", accelerator: "CmdOrCtrl+R", click: () => handlers.reload() },
      { type: "separator" },
      { label: "실제 크기", role: "resetZoom" },
      { label: "확대", role: "zoomIn" },
      { label: "축소", role: "zoomOut" },
      ...(devTools ? [{ type: "separator" } as const, { role: "toggleDevTools" } as const] : []),
    ],
  };
  if (platform === "darwin") {
    return [
      {
        label: APP_NAME,
        submenu: [about, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, quit],
      },
      file,
      edit,
      view,
      { label: "윈도우", role: "windowMenu" },
    ];
  }
  return [file, edit, view, { label: "도움말", submenu: [about] }];
}
