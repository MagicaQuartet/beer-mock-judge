// "백업 만들기…" (§5): a copy of the database only, made while the server is
// stopped. `tls/` and the entry's `.backup-*` copies stay out by
// construction. The decisions and the copy are here, free of Electron;
// `main.ts` asks, stops, calls writeBackup and restarts.
import { type BigIntStats, closeSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

/** The files SQLite leaves beside the database while a write is unfinished. */
export function journalFiles(database: string): string[] {
  return [`${database}-journal`, `${database}-wal`, `${database}-shm`];
}

/**
 * Why a backup can't be made now, or null:
 * - while sharing is on (#82): participants would be cut off;
 * - when a journal is left beside the stopped database: a clean stop can
 *   still leave one (a write cut at the entry's 10 s deadline leaves a hot
 *   journal), and copying the database without it would copy a half-written
 *   state. The next start rolls the journal back, so the shell restarts and
 *   asks the user to try again.
 */
export function backupRefusal(state: { sharing: boolean; leftovers: readonly string[] }): string | null {
  if (state.sharing) return "모임이 열려 있는 동안에는 백업할 수 없습니다. 모임을 닫은 뒤 다시 시도해 주세요.";
  if (state.leftovers.length > 0) {
    return "데이터베이스에 마무리되지 않은 쓰기가 남아 있어 지금은 백업하지 않았습니다. 서버를 다시 시작해 정리했으니, 잠시 뒤 다시 시도해 주세요.";
  }
  return null;
}

/** The suggested file name: `beer-mock-judge-backup-YYYYMMDD-HHMMSS.db`, in local time. */
export function backupFileName(now: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  const time = `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  return `beer-mock-judge-backup-${date}-${time}.db`;
}

const BACKUP_CONTENTS = "백업 파일에는 모든 회원의 계정(비밀번호 해시 포함)과 심사 기록이 들어 있습니다.";
const BACKUP_KEEPING = "다른 사람에게 주지 말고 안전한 곳에 보관하세요. 이 파일은 맥주 모의 심사가 관리하거나 삭제하지 않으며, 필요 없어지면 직접 삭제해야 합니다.";

/**
 * Why a synced folder is the wrong place: /privacy §8 tells members their
 * data is stored in this computer's database. §3 ("백업 파일") and §4 also
 * tell them that a backup saved in a synced folder goes to that service, so
 * saving there anyway is disclosed, not forbidden (decision 2026-12-22, #113
 * D1), but it still takes every member's data off this computer. Never "이
 * 컴퓨터에만": /privacy no longer says "only".
 */
const STAYS_HERE_PROMISE = "회원에게는 정보가 이 컴퓨터에 저장된다고 안내되어 있으니";

/** The answer to `cloudSyncConfirm` that writes the backup anyway; any other answer cancels. */
export const CLOUD_PROCEED = 1;

/**
 * Asked before anything is written (and before the server stops) when the
 * chosen folder looks synced (`cloudSyncFor`, backup-target.ts): the copy
 * would leave this computer. Cancel is the default and the Esc answer.
 */
export function cloudSyncConfirm(service: string): {
  type: "warning";
  message: string;
  detail: string;
  buttons: [string, string];
  defaultId: 0;
  cancelId: 0;
} {
  return {
    type: "warning",
    message: `고른 폴더가 ${service} 동기화 폴더로 보입니다.`,
    detail: `${BACKUP_CONTENTS} 이 폴더에 저장하면 이 파일이 이 컴퓨터를 떠나 ${service}에 올라갑니다. ${STAYS_HERE_PROMISE} 동기화되지 않는 폴더(예: 다운로드 폴더)에 저장하세요.`,
    buttons: ["취소", "그래도 저장"],
    defaultId: 0,
    cancelId: 0,
  };
}

/**
 * Shown once the copy is written: the file holds every member's data. When
 * the folder looks synced (`cloudSyncService`, backup-target.ts), which the
 * operator was asked about and chose anyway (`cloudSyncConfirm`), the
 * service's name: the text then starts by saying the copy leaves this
 * computer, says to move it out, and how to remove what was uploaded, bounded
 * by the service's own retention. A folder synced with no sign in its path
 * (iCloud's Desktop & Documents) isn't seen, so the text without a service
 * never says the copy stays here; it says a synced folder takes it along.
 */
export function backupDoneDetail(service: string | null): string {
  if (service === null) {
    return `${BACKUP_CONTENTS} ${BACKUP_KEEPING} 저장한 폴더가 iCloud나 OneDrive 같은 클라우드와 동기화된다면 이 파일도 그 클라우드에 올라갑니다.`;
  }
  return [
    `저장한 폴더가 ${service} 동기화 폴더로 보입니다. ${BACKUP_CONTENTS} 이 파일도 이 컴퓨터를 떠나 ${service}에 올라갑니다.`,
    `${STAYS_HERE_PROMISE} 바로 동기화되지 않는 폴더(예: 다운로드 폴더)로 옮기세요. 옮긴 뒤에는 ${service}의 휴지통과 이전 버전에 남은 사본도 지우세요. 지울 수 없는 사본은 ${service}의 보관 기간 동안 남습니다.`,
    BACKUP_KEEPING,
  ].join("\n\n");
}

/** Asked before the backup stops the server: the window reloads, and nothing autosaves. */
export const BACKUP_STOP_MESSAGE = "백업하는 동안 서버를 잠시 멈춥니다.";
export const BACKUP_STOP_DETAIL = "이 창에서 저장하지 않은 입력(작성 중인 심사지 등)은 사라집니다. 먼저 저장한 뒤 백업해 주세요.";

/** A backup never replaces a file, so an existing one is refused (writeBackup's O_EXCL). */
export const BACKUP_EXISTS = "같은 이름의 파일이 이미 있습니다. 백업은 있는 파일을 덮어쓰지 않으니, 새 이름으로 다시 저장해 주세요.";

/** The name prefix of the private folder in the app folder where `writeBackup` makes its copy. */
export const BACKUP_WORK_PREFIX = ".backup-work-";

/** Thrown when the file `writeBackup` reserved is gone from `target`, or another file is there, once the copy is in it. */
export const BACKUP_TARGET_CHANGED = "백업 파일을 저장하는 동안 그 파일이 옮겨지거나 바뀌어 백업하지 못했습니다. 다시 백업해 주세요.";

/**
 * Removes the work folders a backup cut short (the app killed mid-copy) left
 * in `workDir`: each holds a full copy of the database. Best effort; one it
 * can't remove now is tried again at the next start or backup. `rmSync`
 * removes a link itself, never what it leads to.
 */
export function removeBackupWork(workDir: string): void {
  let names: string[];
  try {
    names = readdirSync(workDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(BACKUP_WORK_PREFIX)) continue;
    try {
      rmSync(path.join(workDir, name), { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Tried again next time.
    }
  }
}

/** Whether `target` is still the file `reserved` describes (by `lstat`, so a link there is not). */
function stillReserved(target: string, reserved: BigIntStats): boolean {
  let now: BigIntStats;
  try {
    now = lstatSync(target, { bigint: true });
  } catch {
    return false;
  }
  // A file system without inode numbers (inode 0) can't tell; a plain file there is taken for it.
  if (reserved.ino === BigInt(0) || now.ino === BigInt(0)) return now.isFile();
  return now.dev === reserved.dev && now.ino === reserved.ino;
}

/** Appends the bytes of `source` to the open file `fd`. */
function copyInto(source: string, fd: number): void {
  const input = openSync(source, "r");
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    for (let read = readSync(input, buffer, 0, buffer.length, null); read > 0; read = readSync(input, buffer, 0, buffer.length, null)) {
      for (let written = 0; written < read; ) written += writeSync(fd, buffer, written, read - written);
    }
  } finally {
    closeSync(input);
  }
}

/** For tests: runs between the reservation of `target` and the copy. */
export type WriteBackupHooks = { afterReserve?(): void };

/**
 * Writes a copy of the stopped database to `target`:
 * - with `VACUUM INTO`, which writes live pages only. A file copy would carry
 *   whatever the live file's free space holds: deleted or replaced rows stay
 *   there until the next VACUUM. An account deletion overwrites its own rows
 *   (`secure_delete`) and asks for one, and the standalone server VACUUMs at
 *   every start (#93), but other deletes and edits, and a VACUUM that failed
 *   or was cut off, leave bytes there until the next one;
 * - into a file this call creates with O_EXCL, mode 0600 (owner only, outside
 *   Windows), and keeps open: SQLite never opens `target`. `VACUUM INTO`
 *   writes into a fresh file in a private folder this call makes in `workDir`
 *   (`mkdtemp`, mode 0700: the app folder), whose bytes are then written
 *   through the open file and synced, and that folder is removed. So nothing
 *   at `target` but the reserved file is ever written, even when `target` is
 *   swapped for a link or removed after the reservation (`VACUUM INTO` opens
 *   its output by path and follows links: gotchas/sqlite.md), and the copy
 *   keeps the reserved file's mode. An existing file, the live database
 *   itself included, fails with EEXIST and is never written. So does a
 *   symlink at `target`, dangling or not (gotchas/tooling.md). A symlinked
 *   folder above `target` is followed, so the caller checks the real folder
 *   first (`backupTargetRefusal`);
 * - from a read-only connection, so the database isn't touched.
 * Once the copy is written, `target` must still be the reserved file (by
 * `lstat`'s device and inode), or it fails with `BACKUP_TARGET_CHANGED`. On
 * any failure the reserved file is removed if it is still at `target`, and
 * the error is thrown. Either way its work folder is removed, with any an
 * earlier backup left behind (`removeBackupWork`). `node:sqlite` is loaded,
 * and the database
 * opened, before anything is created, and here, not at start-up, so a build
 * without it fails only the backup.
 */
export async function writeBackup(database: string, target: string, workDir: string, hooks: WriteBackupHooks = {}): Promise<void> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const fd = openSync(target, "wx", 0o600);
    const reserved = fstatSync(fd, { bigint: true });
    let done = false;
    try {
      hooks.afterReserve?.();
      const copy = path.join(mkdtempSync(path.join(workDir, BACKUP_WORK_PREFIX)), "copy.db");
      db.prepare("VACUUM INTO ?").run(copy);
      copyInto(copy, fd);
      fsyncSync(fd);
      if (!stillReserved(target, reserved)) throw new Error(BACKUP_TARGET_CHANGED);
      done = true;
    } finally {
      closeSync(fd);
      if (!done && stillReserved(target, reserved)) rmSync(target, { force: true });
    }
  } finally {
    db.close();
    // Its own work folder, and any an earlier backup cut short left behind.
    removeBackupWork(workDir);
  }
}
