// Where "백업 만들기…" may write (#111). Free of Electron; `main.ts` passes
// the app's paths and the real file system.
//
// A copy in the install folder, the server folder or `process.resourcesPath`
// is replaced by the next update or reinstall (and one in the server folder
// stops the server from starting: the entry's exit 25), and one in userData
// or the database's folder sits beside the data it should outlive. So the
// chosen folder is refused when it, or any folder above it, is one of those
// (`folderInside`: by folder identity and by real path). That is also why the
// spawn-error and protocol-error dialogs may advise a reinstall with no
// exit-25 check behind them (exit-dialog.ts): the app puts no data file in
// the install folder.
import path from "node:path";
import { folderInside, type FolderOverlap, type IdentityFs } from "./folder-check";

export type InstallLayout = {
  platform: NodeJS.Platform;
  /** `process.execPath`: the app's executable (npm Electron's when unpackaged). */
  execPath: string;
  /** `process.resourcesPath`. */
  resourcesPath: string;
  /** The bundle the app forks: `<resources>/server`, or the repo's `dist/server` when unpackaged. */
  serverDir: string;
  userData: string;
  database: string;
};

/**
 * The install folder: on macOS the `.app`, three levels above the executable
 * (`<name>.app/Contents/MacOS/<exe>`), on Windows (and Linux) the
 * executable's folder (gotchas/electron.md). A macOS executable outside a
 * `.app` (never the app itself) gives its own folder, so no wide ancestor
 * such as `/` is ever taken for the install folder.
 */
export function installFolder(platform: NodeJS.Platform, execPath: string, p: path.PlatformPath = path): string {
  const exeFolder = p.dirname(execPath);
  if (platform !== "darwin") return exeFolder;
  const app = p.dirname(p.dirname(exeFolder));
  return /\.app$/i.test(app) && p.basename(p.dirname(exeFolder)) === "Contents" ? app : exeFolder;
}

/**
 * The folders a backup may not go into, nor below: the install folder,
 * `process.resourcesPath`, the server folder, userData and the live
 * database's folder. On a packaged app the server folder is inside the
 * resources folder and that inside the install folder; each is listed anyway,
 * since an unpackaged run keeps the server in the repo.
 */
export function protectedFolders(layout: InstallLayout, p: path.PlatformPath = path): string[] {
  return [installFolder(layout.platform, layout.execPath, p), layout.resourcesPath, layout.serverDir, layout.userData, p.dirname(layout.database)];
}

/**
 * The running app's layout: Node's `process` (with Electron's
 * `resourcesPath`), the server folder it forks and its paths.
 */
export function runningLayout(
  proc: { platform: NodeJS.Platform; execPath: string; resourcesPath: string },
  serverDir: string,
  paths: { userData: string; database: string },
): InstallLayout {
  return { platform: proc.platform, execPath: proc.execPath, resourcesPath: proc.resourcesPath, serverDir, userData: paths.userData, database: paths.database };
}

/** The dialog's copy, and the overlap behind it (the in-app smoke reads it). */
export type BackupTargetRefusal = { message: string; detail: string; overlap: FolderOverlap };

export const BACKUP_TARGET_REFUSED = "백업 파일을 이 폴더에 저장할 수 없습니다.";

function refusalDetail(overlap: FolderOverlap): string {
  if (overlap.kind === "unchecked") {
    return (
      `고른 폴더가 맥주 모의 심사의 설치 폴더나 앱 데이터 폴더와 겹치는지 확인하지 못했습니다(${overlap.code}: ${overlap.path}). ` +
      "다운로드 폴더처럼 다른 폴더를 골라 다시 백업해 주세요."
    );
  }
  return (
    `고른 폴더가 맥주 모의 심사의 설치 폴더나 앱 데이터 폴더 안에 있습니다(${overlap.root}). ` +
    "설치 폴더 안의 파일은 앱을 업데이트하거나 다시 설치할 때 지워지고, 앱 데이터 폴더 안의 사본은 원본과 같은 곳에 있어 원본과 함께 잃을 수 있습니다. " +
    "다운로드 폴더처럼 앱 밖의 폴더를 골라 다시 백업해 주세요."
  );
}

/**
 * Why the backup can't be written to `target` (a file path from the save
 * dialog), or null: its folder, or a folder above it, is one of `protected`
 * (`protectedFolders`), or that couldn't be checked (a folder that can't be
 * read or resolved, or doesn't exist: fail closed). Says why and where to
 * save instead: Downloads, which iCloud's Desktop & Documents and OneDrive's
 * folder backup don't sync, unlike 문서 and 바탕화면.
 */
export function backupTargetRefusal(
  target: string,
  protectedList: readonly string[],
  fs: IdentityFs,
  p: path.PlatformPath = path,
): BackupTargetRefusal | null {
  const overlap = folderInside(p.dirname(target), protectedList, fs, { path: p });
  return overlap === null ? null : { message: BACKUP_TARGET_REFUSED, detail: refusalDetail(overlap), overlap };
}

export type BackupTargets = {
  /** `protectedFolders` of the layout, the install folder first. */
  folders: readonly string[];
  /** `backupTargetRefusal` of a target against `folders`. */
  refusal(target: string): BackupTargetRefusal | null;
};

/**
 * The check "백업 만들기…" runs on the chosen file, built once from the
 * running app's layout (`runningLayout`). main.ts hands the same one to the
 * in-app smoke, which checks it on the packaged app.
 */
export function backupTargets(layout: InstallLayout, fs: IdentityFs, p: path.PlatformPath = path): BackupTargets {
  const folders = protectedFolders(layout, p);
  return { folders, refusal: (target) => backupTargetRefusal(target, folders, fs, p) };
}

export const CLOUD_SERVICES = {
  icloud: "iCloud Drive",
  onedrive: "OneDrive",
  dropbox: "Dropbox",
  googleDrive: "Google Drive",
  other: "클라우드 저장소",
} as const;

const GOOGLE_DRIVE_FOLDERS = new Set(["google drive", "my drive", "내 드라이브", "shared drives", "공유 드라이브"]);

/** The service the folder under `~/Library/CloudStorage/` belongs to (`OneDrive-Personal`, `GoogleDrive-<account>`, `Dropbox`, …). */
function cloudStorageProvider(folder: string | undefined): string {
  if (folder === undefined) return CLOUD_SERVICES.other;
  if (folder.startsWith("onedrive")) return CLOUD_SERVICES.onedrive;
  if (folder.startsWith("googledrive")) return CLOUD_SERVICES.googleDrive;
  if (folder.startsWith("dropbox")) return CLOUD_SERVICES.dropbox;
  if (folder.startsWith("icloud")) return CLOUD_SERVICES.icloud;
  return CLOUD_SERVICES.other;
}

/**
 * The cloud service a folder looks synced to, from its path alone, or null.
 * Checks every path given (the path as chosen and its real path), any letter
 * case, `/` or `\`:
 * - iCloud Drive: `~/Library/Mobile Documents/…` (`com~apple~CloudDocs` and
 *   the apps' folders) on macOS, `iCloudDrive` on Windows;
 * - macOS File Provider folders, `~/Library/CloudStorage/<provider>/…`;
 * - OneDrive: a folder whose name starts with `OneDrive` (`OneDrive`,
 *   `OneDrive - <organisation>`), where OneDrive's folder backup also moves
 *   문서 and 바탕화면 on Windows;
 * - Dropbox: `Dropbox` or `Dropbox (<team>)`;
 * - Google Drive: `Google Drive`, `My Drive` / `내 드라이브` or
 *   `Shared drives` / `공유 드라이브` (Drive for desktop's `G:` drive).
 * iCloud's Desktop & Documents sync, or a folder synced by other software,
 * leaves no sign in the path, so null never means "stays on this computer".
 */
export function cloudSyncService(paths: readonly string[]): string | null {
  for (const full of paths) {
    const parts = full
      .split(/[\\/]+/)
      .map((part) => part.toLowerCase().normalize("NFC"))
      .filter((part) => part !== "");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === "mobile documents" || part === "com~apple~clouddocs" || part.startsWith("iclouddrive") || part === "icloud drive") return CLOUD_SERVICES.icloud;
      if (part === "cloudstorage" && parts[i - 1] === "library") return cloudStorageProvider(parts[i + 1]);
      if (part.startsWith("onedrive")) return CLOUD_SERVICES.onedrive;
      if (part === "dropbox" || part.startsWith("dropbox (")) return CLOUD_SERVICES.dropbox;
      if (GOOGLE_DRIVE_FOLDERS.has(part)) return CLOUD_SERVICES.googleDrive;
    }
  }
  return null;
}

/** `cloudSyncService` over the target's folder as chosen and its real path (when it resolves). */
export function cloudSyncFor(target: string, fs: Pick<IdentityFs, "realpath">, p: path.PlatformPath = path): string | null {
  const folder = p.dirname(target);
  const seen = [folder];
  try {
    seen.push(fs.realpath(folder));
  } catch {
    // The path as chosen is still checked; this is a warning, not a refusal.
  }
  return cloudSyncService(seen);
}
