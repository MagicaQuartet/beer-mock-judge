import { describe, expect, it } from "vitest";
import { EXIT_CODES } from "@/lib/standalone/entry";
import { PORT_TRIES } from "./constants";
import {
  DATA_FOLDER_STAYS,
  exitOutcome,
  LOG_AND_MESSAGE_MAY_HOLD_MEMBER_DATA,
  LOG_MAY_HOLD_MEMBER_DATA,
  NO_REGISTER_HOOKS,
  startFailureMessage,
  type UnaskedExit,
} from "./exit-dialog";
import { homeRedactor } from "./log";

const LOG = "/Users/me/Library/Application Support/BeerMockJudge/logs/main.log";
const ctx = { logPath: LOG, stderrTail: "", redact: homeRedactor("/Users/me", "darwin"), triedPorts: [20000], portTries: PORT_TRIES };
const exit = (code: number | null, extra: Partial<UnaskedExit> = {}): UnaskedExit => ({ code, signal: null, killedByUs: false, beforeReady: true, ...extra });
const dialog = (o: ReturnType<typeof exitOutcome>) => {
  if (o.kind !== "dialog") throw new Error("expected a dialog");
  return o;
};
/** A dialog's own lines, in order, when the server wrote nothing to stderr (the log line follows them). */
const linesOf = (code: number) => {
  const lines = dialog(exitOutcome(exit(code), ctx)).detail.split("\n");
  expect(lines.slice(-2)).toEqual(["", `로그 파일: ${LOG}`]);
  return lines.slice(0, -2);
};
/** Any mention of deleting: 삭제, or a form of 지우다 (지우, 지운, 지워, 지웁). */
const DELETION = /지[우운워웁]|삭제/;

describe("exitOutcome", () => {
  it("matches the entry's exit codes", () => {
    expect(EXIT_CODES).toMatchObject({ crash: 1, config: 20, database: 21, databaseBusy: 22, portInUse: 23, tls: 24, dataInBundle: 25 });
  });

  it("names the log file in every dialog", () => {
    for (const code of [1, 20, 21, 22, 24, 25, 0, 9, null]) {
      expect(dialog(exitOutcome(exit(code), ctx)).detail).toContain(`로그 파일: ${LOG}`);
    }
  });

  it("shows the entry's own message", () => {
    const d = dialog(exitOutcome(exit(21), { ...ctx, stderrTail: "업데이트 전 백업: /x/beer-mock-judge.db.backup-1.db" }));
    expect(d.detail).toContain("업데이트 전 백업: /x/beer-mock-judge.db.backup-1.db");
  });

  // A dialog can be copied or photographed and sent on, like the log.
  it("shows the entry's message with the home folder as ~, as the log writes it", () => {
    const tail = "업데이트 전 백업: /Users/me/Library/Application Support/BeerMockJudge/data/beer-mock-judge.db.backup-1.db\n폴더 /Users/me은(는) 다른 사용자도 쓸 수 있습니다.";
    for (const code of [1, 20, 21, 22, 24, 25]) {
      const d = dialog(exitOutcome(exit(code), { ...ctx, stderrTail: tail }));
      expect(d.detail, String(code)).toContain(
        "\n서버 메시지:\n업데이트 전 백업: ~/Library/Application Support/BeerMockJudge/data/beer-mock-judge.db.backup-1.db\n폴더 ~은(는) 다른 사용자도 쓸 수 있습니다.\n\n로그 파일: ",
      );
    }
  });

  it("20: a setup problem, asks for the log, no restart", () => {
    expect(dialog(exitOutcome(exit(20), ctx))).toMatchObject({ message: "설정 문제로 서버를 시작하지 못했습니다. (오류 코드 20)", restart: false });
    expect(linesOf(20)).toEqual([
      "앱의 버그일 수 있습니다. 문제를 알릴 때 아래 로그 파일을 함께 보내 주세요.",
      "로그 파일에 회원 정보가 들어 있을 수 있습니다. 다른 사람에게 보내기 전에 파일을 열어 확인하고, 회원 정보는 가린 뒤 보내 주세요.",
    ]);
  });

  // The shell picks the database path, so a database the entry finds in the bundle or the
  // certificate folder, or can't resolve (EISDIR on a Windows RAM disk), is a problem to report:
  // the entry's DATABASE_URL advice is for someone starting it by hand (#92).
  it("21: the database, no restart; where it is or can't be resolved: send the log, leave the data folder, not the DATABASE_URL advice", () => {
    expect(dialog(exitOutcome(exit(21), ctx))).toMatchObject({ message: "데이터베이스를 준비하지 못해 서버를 시작하지 않았습니다. (오류 코드 21)", restart: false });
    expect(linesOf(21)).toEqual([
      "아래 서버 메시지가 원인과, 남아 있다면 업데이트 전 백업 파일의 위치를 알려 줍니다.",
      "메시지가 데이터베이스나 그 폴더가 서버 폴더 또는 인증서 폴더 안에 있다고 하거나, 실제 경로를 확인하지 못했다고 하면(RAM 디스크나 가상 디스크 등) 앱이 데이터를 두는 위치의 문제입니다. 메시지의 DATABASE_URL 안내는 따르지 말고, 데이터 폴더는 그대로 둔 채 문제를 알릴 때 아래 로그 파일을 함께 보내 주세요.",
      "로그 파일에 회원 정보가 들어 있을 수 있습니다. 다른 사람에게 보내기 전에 파일을 열어 확인하고, 회원 정보는 가린 뒤 보내 주세요.",
    ]);
  });

  it("22: another program holds the data file; try again", () => {
    expect(dialog(exitOutcome(exit(22), ctx))).toMatchObject({
      restart: true,
      message: expect.stringContaining("다른 프로그램이나 이미 실행 중인 맥주 모의 심사가 데이터 파일을 쓰고 있습니다"),
    });
  });

  it("23: the next port while tries are left, then a dialog naming the ports and IPv6", () => {
    expect(exitOutcome(exit(23), { ...ctx, triedPorts: [20000] })).toEqual({ kind: "next-port" });
    expect(exitOutcome(exit(23), { ...ctx, triedPorts: Array.from({ length: PORT_TRIES - 1 }, (_, i) => 20000 + i) })).toEqual({ kind: "next-port" });
    const tried = Array.from({ length: PORT_TRIES }, (_, i) => 20000 + i);
    const d = dialog(exitOutcome(exit(23), { ...ctx, triedPorts: tried }));
    expect(d.message).toContain("20000, 20001");
    expect(d.message).toContain("20009");
    expect(d.detail).toContain("IPv6");
  });

  it("24: the certificate folder, or a key, PEM file or link in the app's served files, with the reinstall advice; never deleting the data folder; retried with TLS, never without", () => {
    expect(dialog(exitOutcome(exit(24), ctx))).toMatchObject({
      message: "HTTPS 인증서 폴더나 앱의 서버 파일(키, 인증서, 링크)에 문제가 있어 서버를 시작하지 못했습니다. (오류 코드 24)",
      restart: true,
    });
    const lines = linesOf(24);
    expect(lines).toEqual([
      "아래 서버 메시지가 인증서 폴더(tls)나 그 위 폴더를 가리키면, 그 폴더나 링크의 소유자·권한을 고치거나 메시지가 알려 주는 잠금 파일을 지운 뒤 다시 시도해 주세요.",
      "메시지가 앱의 서버 파일(public, static 등)에 든 키, 인증서(PEM) 파일이나 링크를 가리키면 설치된 앱 파일이 바뀐 것입니다. 메시지에 나온 서버 폴더(server)를 앱 폴더 밖으로 옮긴 뒤 다시 설치해 주세요. 다시 설치할 때는 앱을 삭제한 뒤 새로 설치하고, 덮어쓰지 마세요.",
      "회원 정보와 심사 기록이 든 데이터 폴더는 지우지 마세요. 앱을 다시 설치해도 그대로 남습니다.",
    ]);
    expect(lines.join("\n")).not.toMatch(/폴더를 (지워|삭제)/);
    // #113: the move comes before the reinstall, as the entry's own step says ("앱이라면 앱 폴더 밖으로
    // 옮긴 뒤 다시 설치"): exit 25's check finds only data files by name or SQLite header, so a
    // reinstall first could take a differently named one with it.
    const served = lines[1];
    expect(served.indexOf("앱 폴더 밖으로 옮긴 뒤")).toBeGreaterThan(-1);
    expect(served.indexOf("앱 폴더 밖으로 옮긴 뒤")).toBeLessThan(served.indexOf("앱을 삭제한 뒤"));
  });

  // 25's remedy must not delete: reinstalling the app first would delete the files it names (#92,
  // one exit code, one kind of remedy).
  it("25: a data file in the app's server files: move it and the files named after it out of the app and certificate folders; never delete it, nor reinstall first; send the log", () => {
    expect(dialog(exitOutcome(exit(25), ctx))).toMatchObject({
      message: "앱의 서버 파일 안에서 데이터 파일이 발견되어 서버를 시작하지 않았습니다. (오류 코드 25)",
      restart: true,
    });
    const lines = linesOf(25);
    expect(lines).toEqual([
      "아래 서버 메시지가 가리키는 파일과, 그 옆에서 이름이 그 파일 이름으로 시작하는 파일(-journal, -wal, -shm 등)을 모두 앱 폴더와 인증서 폴더(tls) 밖의 다른 폴더로 옮긴 뒤 다시 시작해 주세요.",
      "그 파일들은 지우지 마세요. 회원 정보와 심사 기록이 든 데이터베이스나 그 백업일 수 있습니다.",
      "앱을 먼저 삭제하거나 다시 설치하지 마세요. 그러면 그 파일들도 함께 지워집니다.",
      "메시지가 파일이나 폴더를 확인하지 못했다고 하면, 지우지 말고 읽을 수 있게 권한을 고친 뒤 다시 시작해 주세요.",
      "그 파일이 왜 그곳에 있는지 모르겠다면 문제를 알릴 때 아래 로그 파일을 함께 보내 주세요.",
      "로그 파일에 회원 정보가 들어 있을 수 있습니다. 다른 사람에게 보내기 전에 파일을 열어 확인하고, 회원 정보는 가린 뒤 보내 주세요.",
    ]);
    // No line advises a deletion or a reinstall except as a "don't" (every form of 지우다: 지우, 지운, 지워, 지웁).
    for (const line of lines) {
      if (DELETION.test(line) || line.includes("설치")) expect(line, line).toMatch(/마세요|지우지 말고|지워집니다/);
    }
  });

  it("a crash, a signal or an unasked 0 may restart; a SIGKILL nobody here sent names security software", () => {
    for (const e of [exit(1, { beforeReady: false }), exit(null, { signal: "SIGSEGV" }), exit(0), exit(9)]) {
      expect(dialog(exitOutcome(e, ctx)).restart).toBe(true);
    }
    expect(dialog(exitOutcome(exit(null, { signal: "SIGKILL" }), ctx)).detail).toContain("보안 프로그램");
    expect(dialog(exitOutcome(exit(null, { signal: "SIGKILL", killedByUs: true }), ctx)).detail).not.toContain("보안 프로그램");
    expect(dialog(exitOutcome(exit(1, { beforeReady: false }), ctx)).message).toContain("예기치 않게");
    expect(dialog(exitOutcome(exit(1), ctx)).message).toContain("시작하는 중");
  });

  // Reinstall advice with no exit-25 check behind it: it holds because the backup never writes
  // into the install folder (backupTargetRefusal), and it says, as 24 does, that the data stays (#111).
  it("a spawn or protocol error: reinstall, with 24's line that the data folder stays; no restart; nothing else deleted", () => {
    const linesFor = (e: UnaskedExit) => {
      const d = dialog(exitOutcome(e, ctx));
      expect(d.restart).toBe(false);
      const lines = d.detail.split("\n");
      expect(lines.slice(-2)).toEqual(["", `로그 파일: ${LOG}`]);
      return lines.slice(0, -2);
    };
    const spawn = linesFor(exit(null, { spawnError: "ENOENT" }));
    expect(spawn).toEqual([
      "앱을 삭제한 뒤 다시 설치해 보세요.",
      "회원 정보와 심사 기록이 든 데이터 폴더는 지우지 마세요. 앱을 다시 설치해도 그대로 남습니다.",
      "(ENOENT)",
    ]);
    const protocol = linesFor(exit(0, { protocolError: "ready line: local" }));
    expect(protocol).toEqual([
      "앱 파일이 손상되었거나 서로 맞지 않습니다. 앱을 삭제한 뒤 다시 설치해 주세요.",
      "회원 정보와 심사 기록이 든 데이터 폴더는 지우지 마세요. 앱을 다시 설치해도 그대로 남습니다.",
      "(ready line: local)",
    ]);
    // The only deletions advised are the app's own and, the one exception, exit 24's lock file
    // (it holds no member data); anything else mentioned is a "don't".
    const lockLine = "아래 서버 메시지가 인증서 폴더(tls)나 그 위 폴더를 가리키면, 그 폴더나 링크의 소유자·권한을 고치거나 메시지가 알려 주는 잠금 파일을 지운 뒤 다시 시도해 주세요.";
    expect(linesOf(24)).toContain(lockLine);
    for (const line of [...spawn, ...protocol, ...linesOf(24)]) {
      if (DELETION.test(line) && line !== lockLine) expect(line, line).toMatch(/앱을 삭제한 뒤|지우지 마세요/);
    }
  });

  it("a crash asks for the log if it happens again, and says the log may hold member data", () => {
    for (const e of [exit(1, { beforeReady: false }), exit(null, { signal: "SIGKILL" }), exit(0)]) {
      const lines = dialog(exitOutcome(e, ctx)).detail.split("\n");
      expect(lines.slice(-4)).toEqual([
        "다시 시작하거나 종료할 수 있습니다. 같은 일이 되풀이되면 아래 로그 파일을 함께 알려 주세요.",
        "로그 파일에 회원 정보가 들어 있을 수 있습니다. 다른 사람에게 보내기 전에 파일을 열어 확인하고, 회원 정보는 가린 뒤 보내 주세요.",
        "",
        `로그 파일: ${LOG}`,
      ]);
    }
  });

  // Every message that asks for the log says the same line, written out once here; the ones that
  // only name the log file don't.
  it("says the log may hold member data in every message that asks for it, and only there", () => {
    expect(LOG_MAY_HOLD_MEMBER_DATA).toBe("로그 파일에 회원 정보가 들어 있을 수 있습니다. 다른 사람에게 보내기 전에 파일을 열어 확인하고, 회원 정보는 가린 뒤 보내 주세요.");
    const asks = (text: string) => /로그 파일을 함께 (보내|알려) 주세요/.test(text);
    const all = [
      ...[1, 20, 21, 22, 24, 25, 0, 9, null].map((code) => exit(code)),
      exit(23),
      exit(null, { spawnError: "ENOENT" }),
      exit(0, { protocolError: "ready line" }),
    ].map((e) => dialog(exitOutcome(e, { ...ctx, triedPorts: Array.from({ length: PORT_TRIES }, (_, i) => 20000 + i) })).detail);
    for (const detail of all) expect(detail.includes(LOG_MAY_HOLD_MEMBER_DATA), detail).toBe(asks(detail));
    expect(all.filter(asks)).toHaveLength(7);
    // With the server's message shown below, the line covers that message too, in the same place.
    expect(LOG_AND_MESSAGE_MAY_HOLD_MEMBER_DATA).toBe("로그 파일과 아래 서버 메시지에 회원 정보가 들어 있을 수 있습니다. 다른 사람에게 보내기 전에 확인하고, 회원 정보는 가린 뒤 보내 주세요.");
    const withTail = [
      ...[1, 20, 21, 22, 24, 25, 0, 9, null].map((code) => exit(code)),
      exit(23),
      exit(null, { spawnError: "ENOENT" }),
      exit(0, { protocolError: "ready line" }),
    ].map((e) => dialog(exitOutcome(e, { ...ctx, stderrTail: "서버의 메시지", triedPorts: Array.from({ length: PORT_TRIES }, (_, i) => 20000 + i) })).detail);
    for (const [i, detail] of withTail.entries()) {
      expect(detail.includes(LOG_AND_MESSAGE_MAY_HOLD_MEMBER_DATA), detail).toBe(asks(detail));
      expect(detail, detail).not.toContain(LOG_MAY_HOLD_MEMBER_DATA);
      expect(detail.replace(`\n\n서버 메시지:\n서버의 메시지`, "").replace(LOG_AND_MESSAGE_MAY_HOLD_MEMBER_DATA, LOG_MAY_HOLD_MEMBER_DATA), detail).toBe(all[i]);
    }
    expect(withTail.filter(asks)).toHaveLength(7);
    expect(startFailureMessage(LOG)).toBe(
      [
        "맥주 모의 심사를 시작하지 못했습니다.",
        "",
        "같은 일이 되풀이되면 문제를 알릴 때 아래 로그 파일을 함께 보내 주세요.",
        "로그 파일에 회원 정보가 들어 있을 수 있습니다. 다른 사람에게 보내기 전에 파일을 열어 확인하고, 회원 정보는 가린 뒤 보내 주세요.",
        "",
        `로그 파일: ${LOG}`,
      ].join("\n"),
    );
  });

  it("shares exit 24's data line with every reinstall message, the main process's own included", () => {
    expect(DATA_FOLDER_STAYS).toBe("회원 정보와 심사 기록이 든 데이터 폴더는 지우지 마세요. 앱을 다시 설치해도 그대로 남습니다.");
    expect(linesOf(24)).toContain(DATA_FOLDER_STAYS);
    expect(NO_REGISTER_HOOKS).toBe(
      "이 앱의 Node.js에 module.registerHooks가 없어 서버를 실행할 수 없습니다. 앱을 다시 설치해 주세요.\n\n" +
        "회원 정보와 심사 기록이 든 데이터 폴더는 지우지 마세요. 앱을 다시 설치해도 그대로 남습니다.",
    );
  });
});
