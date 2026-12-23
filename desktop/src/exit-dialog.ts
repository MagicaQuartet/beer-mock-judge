// What the shell does when the server exits without being asked to (§3's
// exit table, as updated for #80/#81, and the README's exit codes as of #92).
// Pure.
//
// An exit after the shell asked for a stop is never shown: it is the end of
// the stop, whatever its code (README "Stopping", "The caller's half").

export type UnaskedExit = {
  code: number | null;
  signal: string | null;
  /** The shell sent this SIGKILL itself (the user's "강제 종료"). */
  killedByUs: boolean;
  /** The child never printed its ready line. */
  beforeReady: boolean;
  /** Set when the child couldn't be started at all (`error` from `fork`). */
  spawnError?: string;
  /** Set when the shell stopped the child because its ready line was unusable (a mismatched bundle). */
  protocolError?: string;
};

export type ExitContext = {
  logPath: string;
  /** The last lines of the entry's redacted stderr: its own Korean message. */
  stderrTail: string;
  /** What the log writes its lines through (`homeRedactor`); the dialog shows `stderrTail` through it too. */
  redact: (text: string) => string;
  /** The ports this start has tried, in order, the last one included, and how many it may try. */
  triedPorts: readonly number[];
  portTries: number;
};

export type ExitOutcome =
  | { kind: "next-port" }
  | { kind: "dialog"; title: string; message: string; detail: string; restart: boolean };

const TITLE = "맥주 모의 심사";

/**
 * Exit 24's line that the data folder stays, shared by every message that
 * advises reinstalling (24, a spawn error, an unusable ready line, and the
 * main process's missing `module.registerHooks`): reinstalling replaces the
 * app's files and never its data folder (userData, outside the install
 * folder on both OSes).
 */
export const DATA_FOLDER_STAYS = "회원 정보와 심사 기록이 든 데이터 폴더는 지우지 마세요. 앱을 다시 설치해도 그대로 남습니다.";

/** The main process's own refusal, before any window: this Electron's Node lacks `module.registerHooks`, which the entry needs. */
export const NO_REGISTER_HOOKS = `이 앱의 Node.js에 module.registerHooks가 없어 서버를 실행할 수 없습니다. 앱을 다시 설치해 주세요.\n\n${DATA_FOLDER_STAYS}`;

/**
 * Said, the same way, in every message that asks the user to send the log
 * (exits 20, 21 and 25, a crash, and the start failure): the log holds the
 * server's output and the shell's events with the home folder replaced by
 * `~` (`homeRedactor`), but a server message can still quote what a member
 * typed, so whoever sends it checks it first. A dialog that also shows the
 * server's message (`stderrTail`, through the same redaction) says
 * `LOG_AND_MESSAGE_MAY_HOLD_MEMBER_DATA` in its place.
 */
export const LOG_MAY_HOLD_MEMBER_DATA = "로그 파일에 회원 정보가 들어 있을 수 있습니다. 다른 사람에게 보내기 전에 파일을 열어 확인하고, 회원 정보는 가린 뒤 보내 주세요.";

/** `LOG_MAY_HOLD_MEMBER_DATA` in a dialog that shows the server's message below it, which can quote member data too. */
export const LOG_AND_MESSAGE_MAY_HOLD_MEMBER_DATA = "로그 파일과 아래 서버 메시지에 회원 정보가 들어 있을 수 있습니다. 다른 사람에게 보내기 전에 확인하고, 회원 정보는 가린 뒤 보내 주세요.";

/** The main process's message when starting failed before any server (`main()` threw). */
export function startFailureMessage(logPath: string): string {
  return ["맥주 모의 심사를 시작하지 못했습니다.", "", "같은 일이 되풀이되면 문제를 알릴 때 아래 로그 파일을 함께 보내 주세요.", LOG_MAY_HOLD_MEMBER_DATA, "", `로그 파일: ${logPath}`].join("\n");
}

/** A dialog's lines, then the server's message (home folder as `~`, as in the log) and the log file. */
function detail(ctx: ExitContext, ...lines: string[]): string {
  const tail = ctx.redact(ctx.stderrTail).trim();
  if (!tail) return [...lines, "", `로그 파일: ${ctx.logPath}`].join("\n");
  const own = lines.map((line) => (line === LOG_MAY_HOLD_MEMBER_DATA ? LOG_AND_MESSAGE_MAY_HOLD_MEMBER_DATA : line));
  return [...own, "", "서버 메시지:", tail, "", `로그 파일: ${ctx.logPath}`].join("\n");
}

/**
 * The dialog (or the next port) for an exit nobody asked for:
 * - 20: a setup problem, which is a bug in the app (the shell picks every
 *   path and variable, including the database path the entry checks against
 *   the bundle and BJCP_TLS_DIR): no restart.
 * - 21: the database was refused or couldn't be prepared; the entry's message
 *   names the cause and any pre-migration backup. Since #92 that includes the
 *   database SQLite opened (or its backup folder) being in the bundle or in
 *   BJCP_TLS_DIR, or a path the entry can't resolve (on Windows, EISDIR on a
 *   RAM disk or some virtual disks). The shell picks that path, so it is a
 *   problem to report: send the log, leave the data folder alone, and ignore
 *   the entry's DATABASE_URL advice, which is for someone starting it by hand.
 * - 22: another program holds the database file: close it, then try again.
 * - 23: `PORT` is in use: the next port, up to `portTries`, then a dialog
 *   that also names disabled IPv6 (the entry's port check probes `::1`).
 * - 24: the certificate folder (BJCP_TLS_DIR), or a key, PEM file or link in
 *   a folder the server serves without login (`public/`, `.next/static/`,
 *   `static/`). The entry's message names which. For the certificate folder:
 *   fix its owner or permissions, or delete the lock file the message names.
 *   For the served files, the message gives the steps, one of four
 *   (`servedKeyFiles`): delete a key or PEM file, delete a link inside a
 *   served folder or the legacy `static` link, or, for a served folder that
 *   is itself a link, move the server folder out and reinstall; with TLS,
 *   which the app always has, each also deletes BJCP_TLS_DIR. So the dialog
 *   points to the message's steps and adds only what the message can't say
 *   (#113, PR #125 round 1): BJCP_TLS_DIR is the app data folder's
 *   certificate folder (`tls`), whose deletion makes a new certificate; and
 *   when the message says to reinstall, the server folder goes first out of
 *   the install folder and the certificate folder, to a folder that isn't
 *   synced, and is deleted once the app runs again. 25's check runs first,
 *   but it finds only files named as a database, journal, WAL or backup, and
 *   SQLite headers in served folders: a data file under another name
 *   outside them would go with a reinstall, so the move comes first. Never
 *   deleting the data folder. Never retried without TLS.
 * - 25: a data file in the app's server files: a file named as a database,
 *   journal, WAL or backup anywhere in the bundle, one starting with a SQLite
 *   header in a served folder, or a bundle folder or file the check can't
 *   read. Move the named files and the files named after them out of the
 *   install folder and the certificate folder, to a folder that isn't
 *   synced; never delete them before that, and never reinstall first (that
 *   deletes them too). Once the app runs again, check the moved files and
 *   delete them unless they are a database or backup still needed. The log
 *   is asked for.
 * - anything else, a signal or 0 (a stop nobody here asked for): a crash,
 *   which may restart. A SIGKILL the shell didn't send may come from
 *   security software.
 * - a spawn error (the fork failed) or an unusable ready line (a mismatched
 *   bundle): reinstall, no restart. No exit-25 check stands behind that
 *   advice, since the entry never got that far or isn't one this shell
 *   knows, and a reinstall deletes whatever is in the install folder. That
 *   holds because the app puts no data file there: its backup refuses the
 *   install, resources, server and app data folders and every folder below
 *   them (`backupTargetRefusal`, #111). Both say, as 24 does, that the data
 *   folder stays (`DATA_FOLDER_STAYS`).
 * Each dialog that asks for the log (20, 21, 25 and a crash) says right
 * after it that the log may hold member data (`LOG_MAY_HOLD_MEMBER_DATA`),
 * and the server's message too when it shows one
 * (`LOG_AND_MESSAGE_MAY_HOLD_MEMBER_DATA`).
 */
export function exitOutcome(exit: UnaskedExit, ctx: ExitContext): ExitOutcome {
  if (exit.spawnError !== undefined) {
    return {
      kind: "dialog",
      title: TITLE,
      message: "서버 프로그램을 실행하지 못했습니다.",
      detail: detail(ctx, "앱을 삭제한 뒤 다시 설치해 보세요.", DATA_FOLDER_STAYS, `(${exit.spawnError})`),
      restart: false,
    };
  }
  if (exit.protocolError !== undefined) {
    return {
      kind: "dialog",
      title: TITLE,
      message: "서버가 알 수 없는 형식으로 응답해 중지했습니다.",
      detail: detail(ctx, "앱 파일이 손상되었거나 서로 맞지 않습니다. 앱을 삭제한 뒤 다시 설치해 주세요.", DATA_FOLDER_STAYS, `(${exit.protocolError})`),
      restart: false,
    };
  }
  switch (exit.code) {
    case 20:
      return {
        kind: "dialog",
        title: TITLE,
        message: "설정 문제로 서버를 시작하지 못했습니다. (오류 코드 20)",
        detail: detail(ctx, "앱의 버그일 수 있습니다. 문제를 알릴 때 아래 로그 파일을 함께 보내 주세요.", LOG_MAY_HOLD_MEMBER_DATA),
        restart: false,
      };
    case 21:
      return {
        kind: "dialog",
        title: TITLE,
        message: "데이터베이스를 준비하지 못해 서버를 시작하지 않았습니다. (오류 코드 21)",
        detail: detail(
          ctx,
          "아래 서버 메시지가 원인과, 남아 있다면 업데이트 전 백업 파일의 위치를 알려 줍니다.",
          "메시지가 데이터베이스나 그 폴더가 서버 폴더 또는 인증서 폴더 안에 있다고 하거나, 실제 경로를 확인하지 못했다고 하면(RAM 디스크나 가상 디스크 등) 앱이 데이터를 두는 위치의 문제입니다. 메시지의 DATABASE_URL 안내는 따르지 말고, 데이터 폴더는 그대로 둔 채 문제를 알릴 때 아래 로그 파일을 함께 보내 주세요.",
          LOG_MAY_HOLD_MEMBER_DATA,
        ),
        restart: false,
      };
    case 22:
      return {
        kind: "dialog",
        title: TITLE,
        message: "다른 프로그램이나 이미 실행 중인 맥주 모의 심사가 데이터 파일을 쓰고 있습니다. (오류 코드 22)",
        detail: detail(ctx, "데이터 파일을 연 프로그램(DB 편집 도구, 백신 검사 등)을 닫은 뒤 다시 시도해 주세요."),
        restart: true,
      };
    case 23:
      if (ctx.triedPorts.length < ctx.portTries) return { kind: "next-port" };
      return {
        kind: "dialog",
        title: TITLE,
        message: `포트 ${ctx.triedPorts.join(", ")}을(를) 모두 다른 프로그램이 쓰고 있어 서버를 시작하지 못했습니다. (오류 코드 23)`,
        detail: detail(
          ctx,
          "그 포트를 쓰는 프로그램을 닫은 뒤 다시 시도해 주세요.",
          "이 컴퓨터에서 IPv6가 꺼져 있어도 이 오류가 납니다. 네트워크 설정에서 IPv6를 켜 주세요.",
        ),
        restart: true,
      };
    case 24:
      return {
        kind: "dialog",
        title: TITLE,
        message: "HTTPS 인증서 폴더나 앱의 서버 파일(키, 인증서, 링크)에 문제가 있어 서버를 시작하지 못했습니다. (오류 코드 24)",
        detail: detail(
          ctx,
          "아래 서버 메시지가 인증서 폴더(tls)나 그 위 폴더를 가리키면, 그 폴더나 링크의 소유자·권한을 고치거나 메시지가 알려 주는 잠금 파일을 지운 뒤 다시 시도해 주세요.",
          "메시지가 앱의 서버 파일(public, static 등)에 든 키, 인증서(PEM) 파일이나 링크를 가리키면 설치된 앱 파일이 바뀐 것입니다. 메시지가 알려 주는 단계를 따르되, 아래 내용을 함께 지켜 주세요.",
          "메시지가 지우라고 하는 BJCP_TLS_DIR 폴더는 앱 데이터 폴더의 인증서 폴더(tls)입니다. 개인 키가 복사됐을 수 있어 지우는 것이며, 지우면 다음 시작에서 새 인증서를 만듭니다.",
          "메시지가 다시 설치하라고 하면, 먼저 메시지에 나온 서버 폴더(server)를 앱의 설치 폴더와 인증서 폴더(tls) 밖의, 동기화되지 않는 폴더(예: 다운로드 폴더)로 옮기세요. 그다음 앱을 삭제한 뒤 새로 설치하고, 덮어쓰지 마세요.",
          "앱이 다시 실행되면 옮긴 서버 폴더에 필요한 파일이 없는지 확인한 뒤 그 폴더를 지우세요. 개인 키나 회원 정보가 든 파일이 남아 있을 수 있습니다.",
          DATA_FOLDER_STAYS,
        ),
        restart: true,
      };
    case 25:
      return {
        kind: "dialog",
        title: TITLE,
        message: "앱의 서버 파일 안에서 데이터 파일이 발견되어 서버를 시작하지 않았습니다. (오류 코드 25)",
        detail: detail(
          ctx,
          "아래 서버 메시지가 가리키는 파일과, 그 옆에서 이름이 그 파일 이름으로 시작하는 파일(-journal, -wal, -shm 등)을 모두 앱 폴더(설치 폴더)와 인증서 폴더(tls) 밖의, 동기화되지 않는 폴더(예: 다운로드 폴더)로 옮긴 뒤 다시 시작해 주세요.",
          "그 파일들은 옮기기 전에 지우지 마세요. 회원 정보와 심사 기록이 든 데이터베이스나 그 백업일 수 있습니다.",
          "앱을 먼저 삭제하거나 다시 설치하지 마세요. 그러면 그 파일들도 함께 지워집니다.",
          "메시지가 파일이나 폴더를 확인하지 못했다고 하면, 지우지 말고 읽을 수 있게 권한을 고친 뒤 다시 시작해 주세요.",
          "앱이 다시 실행되면 옮긴 파일을 확인하고, 아직 필요한 데이터베이스나 백업이 아니면 지우세요.",
          "그 파일이 왜 그곳에 있는지 모르겠다면 문제를 알릴 때 아래 로그 파일을 함께 보내 주세요.",
          LOG_MAY_HOLD_MEMBER_DATA,
        ),
        restart: true,
      };
    default: {
      const how =
        exit.signal !== null ? `신호 ${exit.signal}` : exit.code === 0 ? "정상 종료 코드" : `오류 코드 ${exit.code ?? "없음"}`;
      const security =
        exit.signal === "SIGKILL" && !exit.killedByUs ? ["보안 프로그램이 서버를 종료했을 수 있습니다."] : [];
      return {
        kind: "dialog",
        title: TITLE,
        message: exit.beforeReady
          ? `서버가 시작하는 중에 종료되었습니다. (${how})`
          : `서버가 예기치 않게 종료되었습니다. (${how})`,
        detail: detail(ctx, ...security, "다시 시작하거나 종료할 수 있습니다. 같은 일이 되풀이되면 아래 로그 파일을 함께 알려 주세요.", LOG_MAY_HOLD_MEMBER_DATA),
        restart: true,
      };
    }
  }
}
