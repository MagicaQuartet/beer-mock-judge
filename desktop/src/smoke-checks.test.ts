// What the CI smoke and its drivers judge (#123): the driver's plan, a dialog's server message, a
// DACL, the smoke's failure ledger, the folders a driver may remove and the copies it makes, and
// the WOF and spellcheck controls' verdicts, and a drive's file system.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exitOutcome, type UnaskedExit } from "./exit-dialog";
import {
  copyFolderProblems,
  daclProblems,
  dialogServerMessage,
  type ExpectedFailure,
  FailureLedger,
  fileSystemName,
  parseSmokePlan,
  removalProblem,
  scratchRemovalProblem,
  SMOKE_PLAN_FILE,
  spellcheckControlProblem,
  WOF_CHECK_FOLDER,
  wofCheckFolder,
  wofFileProblems,
  type WofReading,
} from "./smoke-checks";

describe("parseSmokePlan", () => {
  it("reads exactly one planted exit code, and no plan without the file", () => {
    expect(SMOKE_PLAN_FILE).toBe("smoke-expect.json");
    expect(parseSmokePlan(null)).toEqual({ plan: null });
    expect(parseSmokePlan('{"serverFailure":21}')).toEqual({ plan: { serverFailure: 21 } });
    expect(parseSmokePlan('{"serverFailure":20}')).toEqual({ plan: { serverFailure: 20 } });
  });

  it("takes only the refusals whose dialog offers 종료 alone, the one the smoke checks a planted failure for", () => {
    const ctx = { logPath: "/log", stderrTail: "", redact: (t: string) => t, triedPorts: [10000], portTries: 10 };
    for (const code of [20, 21, 22, 23, 24, 25]) {
      const outcome = exitOutcome({ code, signal: null, killedByUs: false, beforeReady: true }, ctx);
      const onlyQuit = outcome.kind === "dialog" && !outcome.restart;
      expect("plan" in parseSmokePlan(`{"serverFailure":${code}}`), `exit ${code}`).toBe(onlyQuit);
    }
  });

  it("refuses anything else, so a typo never runs the smoke without its plan", () => {
    for (const text of ["", "21", "[]", "null", '{"serverFailure":"21"}', '{"serverFailure":1}', '{"serverFailure":21,"x":1}', '{"failure":21}', '{"serverFailure":21.5}']) {
      expect(parseSmokePlan(text), text).toHaveProperty("error");
    }
  });
});

describe("dialogServerMessage", () => {
  const ctx = (stderrTail: string) => ({ logPath: "C:\\Users\\김\\AppData\\Local\\BeerMockJudge\\logs\\main.log", stderrTail, redact: (t: string) => t, triedPorts: [10000], portTries: 10 });
  const detailOf = (code: number, tail: string) => {
    const outcome = exitOutcome({ code, signal: null, killedByUs: false, beforeReady: true }, ctx(tail));
    if (outcome.kind !== "dialog") throw new Error("no dialog");
    return outcome.detail;
  };

  it("is the entry's stderr lines as the exit dialog shows them (exits 21 and 22)", () => {
    const tail = "데이터베이스를 준비하지 못했습니다: \nRaw query failed. Code: `26`. Message: `file is not a database`\n서버를 시작하지 않았습니다.";
    expect(dialogServerMessage(detailOf(21, tail))).toBe(tail);
    expect(dialogServerMessage(detailOf(22, "다른 프로그램이 데이터베이스 파일을 쓰고 있어 데이터베이스를 준비하지 못했습니다."))).toBe(
      "다른 프로그램이 데이터베이스 파일을 쓰고 있어 데이터베이스를 준비하지 못했습니다.",
    );
  });

  it("is null when the dialog shows no server message", () => {
    expect(dialogServerMessage(detailOf(21, ""))).toBeNull();
    expect(dialogServerMessage("서버 메시지:")).toBeNull();
  });
});

describe("daclProblems (Windows ACL by SID)", () => {
  // The win-x64 runner of run 51028377493 (job 157546841304): its account is the built-in
  // Administrator (RID 500), which SDDL writes as LA, the owner included. Its two real SDDLs, and the
  // full SIDs RawSecurityDescriptor reads from them there, as packaged-server.mjs prints them.
  const RUNNER = "S-1-5-21-1326781838-1725453237-3268527573-500";
  const RUNNER_TLS = "O:LAG:S-1-5-21-1326781838-1725453237-3268527573-513D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;LA)";
  const RUNNER_KEY = "O:LAG:S-1-5-21-1326781838-1725453237-3268527573-513D:(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;LA)";
  const RUNNER_RESOLVED = { owner: RUNNER, aces: ["S-1-5-18", "S-1-5-32-544", RUNNER] };

  /** What Windows resolves each SID in `sddl` to, on a computer whose `LA` is `la` (a stand-in for RawSecurityDescriptor). */
  const resolvedOn = (sddl: string, la = RUNNER) => {
    const aliases: Record<string, string> = {
      SY: "S-1-5-18",
      BA: "S-1-5-32-544",
      LA: la,
      WD: "S-1-1-0",
      BU: "S-1-5-32-545",
      AU: "S-1-5-11",
      BG: "S-1-5-32-546",
      IU: "S-1-5-4",
      CO: "S-1-3-0",
      OW: "S-1-3-4",
      ED: "S-1-5-9",
    };
    const full = (sid: string) => aliases[sid] ?? sid;
    const owner = /^O:(.+?)(?=G:|D:|S:|$)/.exec(sddl)?.[1];
    const dacl = sddl.slice(sddl.indexOf("D:") + 2).split("S:")[0];
    const aces = [...dacl.matchAll(/\(([^()]*)\)/g)].map((m) => full(m[1].split(";")[5] ?? ""));
    return { owner: owner === undefined ? null : full(owner), aces };
  };

  it("passes the runner's real ACLs: SYSTEM, Administrators and LA, owner LA, when LA is the account (RID 500)", () => {
    expect(daclProblems(RUNNER_TLS, RUNNER, RUNNER_RESOLVED)).toEqual([]);
    expect(daclProblems(RUNNER_KEY, RUNNER, RUNNER_RESOLVED)).toEqual([]);
  });

  it("flags the same ACLs for any other account: LA is that computer's Administrator, never matched by RID", () => {
    const other = "S-1-5-21-1326781838-1725453237-3268527573-1001";
    expect(daclProblems(RUNNER_TLS, other, RUNNER_RESOLVED)).toEqual([
      `owned by ${RUNNER}, which can always read and change the DACL`,
      `allows LA (${RUNNER}): (A;OICIID;FA;;;LA)`,
    ]);
    // Another computer's Administrator (RID 500 too) is not this account either.
    const elsewhere = "S-1-5-21-9-9-9-500";
    expect(daclProblems(RUNNER_KEY, elsewhere, RUNNER_RESOLVED)).toHaveLength(2);
  });

  it("passes an ACL that only SYSTEM, Administrators and the account itself are in, owned by one of them (a per-user profile's)", () => {
    const USER = "S-1-5-21-1111111111-2222222222-3333333333-1001";
    const inherited = `O:BAG:S-1-5-21-1111111111-2222222222-3333333333-513D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${USER})`;
    expect(daclProblems(inherited, USER, resolvedOn(inherited))).toEqual([]);
    const own = `O:${USER}G:SYD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-32-544)(A;;FA;;;${USER.toLowerCase()})`;
    expect(daclProblems(own, USER, resolvedOn(own))).toEqual([]);
    // A file's: no inheritance flags. Deny ACEs pass; an SACL after the DACL is left alone.
    const file = `O:SYG:SYD:(D;;WD;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;${USER})S:AI(AU;SA;FA;;;WD)`;
    expect(daclProblems(file, USER, resolvedOn(file))).toEqual([]);
    // Creator Owner and Owner Rights only in an inherit-only ACE.
    const creator = `O:SYD:(A;OICIIO;GA;;;CO)(A;CIOIIO;GA;;;OW)(A;;FA;;;SY)`;
    expect(daclProblems(creator, USER, resolvedOn(creator))).toEqual([]);
  });

  it("flags Everyone (the control's grant), Users, Authenticated Users, Guests, Interactive and any other account", () => {
    for (const sid of ["WD", "S-1-1-0", "BU", "AU", "BG", "IU", "S-1-5-21-1111111111-2222222222-3333333333-1002"]) {
      const sddl = `${RUNNER_TLS}(A;OICI;0x1200a9;;;${sid})`;
      const problems = daclProblems(sddl, RUNNER, resolvedOn(sddl));
      expect(problems, sid).toHaveLength(1);
      expect(problems[0], sid).toMatch(new RegExp(`^allows ${sid}( \\(S-[0-9-]+\\))?: \\(A;OICI;0x1200a9;;;${sid}\\)$`));
    }
    // What the run's control folder read: Everyone granted, by icacls.
    const control = `O:LAG:S-1-5-21-1326781838-1725453237-3268527573-513D:AI(A;OICI;FR;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;LA)`;
    expect(daclProblems(control, RUNNER, resolvedOn(control))).toEqual(["allows WD (S-1-1-0): (A;OICI;FR;;;WD)"]);
    expect(daclProblems(`O:SYD:(A;OICI;GA;;;CO)`, RUNNER, resolvedOn(`O:SYD:(A;OICI;GA;;;CO)`))).toEqual(["allows CO (S-1-3-0): (A;OICI;GA;;;CO)"]);
    const object = `O:SYD:(OA;;CR;ab721a53-1e2f-11d0-9819-00aa0040529b;;WD)`;
    expect(daclProblems(object, RUNNER, resolvedOn(object))).toHaveLength(1);
  });

  it("flags an owner outside SYSTEM, Administrators and the account, or none", () => {
    const sddl = `O:BUG:SYD:(A;;FA;;;SY)`;
    expect(daclProblems(sddl, RUNNER, resolvedOn(sddl))).toEqual(["owned by S-1-5-32-545, which can always read and change the DACL"]);
    const other = `O:S-1-5-21-1-2-3-1002D:(A;;FA;;;SY)`;
    expect(daclProblems(other, RUNNER, resolvedOn(other))).toEqual(["owned by S-1-5-21-1-2-3-1002, which can always read and change the DACL"]);
    expect(daclProblems(`D:(A;;FA;;;SY)`, RUNNER, { owner: null, aces: ["S-1-5-18"] })).toEqual(["no owner SID"]);
  });

  it("fails closed on what it can't read: no DACL, a null DACL, a conditional ACE, an unknown type, an unresolved or misaligned SID", () => {
    expect(daclProblems(`O:BAG:SY`, RUNNER, { owner: "S-1-5-32-544", aces: [] })).toEqual(["no DACL (D:) in the SDDL"]);
    expect(daclProblems(`O:BAG:SYD:NO_ACCESS_CONTROL`, RUNNER, { owner: "S-1-5-32-544", aces: [] })).toEqual(["a null DACL (NO_ACCESS_CONTROL) lets everyone in"]);
    expect(daclProblems(`O:SYD:(XA;;FX;;;S-1-1-0;(@User.Title=="PM"))`, RUNNER, { owner: "S-1-5-18", aces: ["S-1-1-0"] }).length).toBeGreaterThan(0);
    expect(daclProblems(`O:SYD:(ZZ;;FA;;;SY)`, RUNNER, { owner: "S-1-5-18", aces: ["S-1-5-18"] })).toEqual(["an ACE of type ZZ: (ZZ;;FA;;;SY)"]);
    expect(daclProblems(`O:SYD:(A;;FA;;;SY`, RUNNER, { owner: "S-1-5-18", aces: ["S-1-5-18"] })).toEqual(["an ACE it can't read: (A;;FA;;;SY"]);
    expect(daclProblems(`O:SYD:(A;;FA;;SY)`, RUNNER, { owner: "S-1-5-18", aces: ["S-1-5-18"] })).toEqual(["an ACE it can't read: (A;;FA;;SY"]);
    // An alias Windows gave no SID for, an entry Windows didn't list, or a full SID that isn't the one Windows read there.
    expect(daclProblems(`O:SYD:(A;;FA;;;LA)`, RUNNER, { owner: "S-1-5-18", aces: [null] })).toEqual(["an ACE whose SID Windows didn't resolve to LA: (A;;FA;;;LA) → none"]);
    expect(daclProblems(`O:SYD:(A;;FA;;;SY)(A;;FA;;;LA)`, RUNNER, { owner: "S-1-5-18", aces: ["S-1-5-18"] })).toEqual([
      "an ACE whose SID Windows didn't resolve to LA: (A;;FA;;;LA) → none",
      "the SDDL has 2 ACE(s), Windows read 1",
    ]);
    expect(daclProblems(`O:SYD:(A;;FA;;;S-1-5-18)`, RUNNER, { owner: "S-1-5-18", aces: ["S-1-1-0"] })).toEqual([
      "an ACE whose SID Windows didn't resolve to S-1-5-18: (A;;FA;;;S-1-5-18) → S-1-1-0",
    ]);
    expect(daclProblems(`O:SYD:(A;;FA;;;SY)`, RUNNER, { owner: "S-1-5-18", aces: ["S-1-5-18", "S-1-1-0"] })).toEqual(["the SDDL has 1 ACE(s), Windows read 2"]);
  });

  it("finds the DACL after an owner or group whose short name ends in D", () => {
    const sddl = `O:BAG:EDD:(A;;FA;;;WD)`;
    expect(daclProblems(sddl, RUNNER, resolvedOn(sddl))).toEqual(["allows WD (S-1-1-0): (A;;FA;;;WD)"]);
  });
});

describe("FailureLedger (the smoke's expected failures)", () => {
  const exit = (code: number): UnaskedExit => ({ code, signal: null, killedByUs: false, beforeReady: true });
  const dialog = (buttons: string[]) => ({ message: "서버를 시작하지 못했습니다. (오류 코드 22)", buttons });
  const named = (answer: "restart" | "quit", code = 22, beforeAnswer?: () => void): ExpectedFailure => ({
    what: `exit ${code}`,
    matches: (e) => e.code === code,
    answer,
    ...(beforeAnswer ? { beforeAnswer } : {}),
  });

  it("an unnamed failure fails the run and is answered 종료 (the last button)", () => {
    const ledger = new FailureLedger();
    expect(ledger.answer(exit(1), dialog(["다시 시작", "종료"]))).toBe(1);
    expect(ledger.failure).toMatch(/^server failed: /);
    // A failure the named one doesn't match is unnamed too.
    const other = new FailureLedger();
    other.expect(named("restart", 22));
    expect(other.answer(exit(21), dialog(["종료"]))).toBe(0);
    expect(other.failure).toMatch(/^server failed: /);
  });

  it("a named failure matches once, answered as named; a repeat fails the run", () => {
    const ledger = new FailureLedger();
    const order: string[] = [];
    ledger.expect(named("restart", 22, () => order.push("beforeAnswer")));
    expect(ledger.answer(exit(22), dialog(["다시 시작", "종료"]), (n) => order.push(`seen ${n.what}`))).toBe(0);
    expect(order).toEqual(["seen exit 22", "beforeAnswer"]);
    expect(ledger.failure).toBeNull();
    expect(ledger.finish()).toBeNull();
    expect(ledger.answer(exit(22), dialog(["다시 시작", "종료"]))).toBe(1);
    expect(ledger.failure).toMatch(/^server failed: /);
  });

  it("a named 다시 시작 its dialog doesn't offer fails the run, answered 종료", () => {
    const ledger = new FailureLedger();
    ledger.expect(named("restart", 21));
    expect(ledger.answer(exit(21), dialog(["종료"]))).toBe(0);
    expect(ledger.failure).toBe("exit 21: its dialog offers no 다시 시작 (종료)");
  });

  it("a named failure that never came fails the run at the quit", () => {
    const ledger = new FailureLedger();
    ledger.expect(named("quit", 21));
    expect(ledger.finish()).toBe("exit 21");
    expect(ledger.failure).toBe("exit 21 never came");
  });

  it("a named quit is answered with the last button, whatever the dialog offers", () => {
    for (const buttons of [["종료"], ["다시 시작", "종료"]]) {
      const ledger = new FailureLedger();
      ledger.expect(named("quit", 22));
      expect(ledger.answer(exit(22), dialog(buttons))).toBe(buttons.length - 1);
      expect(ledger.failure).toBeNull();
    }
  });

  it("keeps the first failure; one name at a time; a check that throws fails the run, and the answer still comes", () => {
    const ledger = new FailureLedger();
    ledger.fail("timed out");
    ledger.fail("later");
    expect(ledger.failure).toBe("timed out");
    const one = new FailureLedger();
    one.expect(named("restart"));
    expect(() => one.expect(named("quit"))).toThrow("a failure is already expected: exit 22");
    const throwing = new FailureLedger();
    let released = false;
    throwing.expect(named("restart", 22, () => (released = true)));
    const press = throwing.answer(exit(22), dialog(["다시 시작", "종료"]), () => {
      throw new Error("no log");
    });
    expect([press, released, throwing.failure]).toEqual([0, true, "exit 22: no log"]);
  });
});

describe("removalProblem (what a smoke driver may rmSync)", () => {
  const W = path.win32;
  const roots = ["D:\\a\\_temp", "C:\\Users\\runneradmin\\AppData\\Local\\Temp"];
  const homes = ["C:\\Users\\runneradmin"];

  it("passes a folder inside RUNNER_TEMP or the temporary folder, in any letter case (Windows)", () => {
    expect(removalProblem("D:\\a\\_temp\\Users\\맥주 사용자\\AppData\\Local\\Programs\\beer-mock-judge-desktop", roots, homes, W)).toBeNull();
    expect(removalProblem("d:/A/_TEMP/spellcheck control", roots, homes, W)).toBeNull();
    expect(removalProblem("C:\\Users\\runneradmin\\AppData\\Local\\Temp\\x", roots, homes, W)).toBeNull();
    expect(removalProblem("/tmp/smoke/x", ["/tmp/smoke"], ["/Users/runner"], path.posix)).toBeNull();
  });

  it("refuses a root itself, anything outside the roots, the home folder or a folder holding it, and a relative path", () => {
    expect(removalProblem("D:\\a\\_temp", roots, homes, W)).toMatch(/temporary folder's root/);
    expect(removalProblem("D:\\a", roots, homes, W)).toMatch(/temporary folder's root/);
    expect(removalProblem("D:\\a\\_temp\\..\\beer-mock-judge", roots, homes, W)).toMatch(/is not inside/);
    expect(removalProblem("D:\\a\\_temp2\\x", roots, homes, W)).toMatch(/is not inside/);
    expect(removalProblem("C:\\Users\\RUNNERADMIN", roots, homes, W)).toMatch(/home folder/);
    expect(removalProblem("C:\\Users", roots, homes, W)).toMatch(/home folder/);
    expect(removalProblem("spellcheck control", roots, homes, W)).toMatch(/not absolute/);
    expect(removalProblem("/Users/runner", ["/Users/runner/work/_temp"], ["/Users/runner"], path.posix)).toMatch(/home folder/);
    expect(removalProblem("/tmp/x", [], [], path.posix)).toMatch(/is not inside a temporary folder/);
  });

  it("passes an `exact` folder only as itself: not its parent, a sibling, a child or a way out of it", () => {
    const wof = "C:\\Users\\runneradmin\\AppData\\Local\\bmj-wof-check";
    expect(removalProblem(wof, roots, homes, W, [wof])).toBeNull();
    expect(removalProblem("c:/users/RUNNERADMIN/appdata/local/BMJ-WOF-CHECK/", roots, homes, W, [wof])).toBeNull();
    expect(removalProblem(wof, roots, homes, W)).toMatch(/is not inside/);
    // %LOCALAPPDATA% holds the temporary folder (%LOCALAPPDATA%\Temp).
    expect(removalProblem("C:\\Users\\runneradmin\\AppData\\Local", roots, homes, W, [wof])).toMatch(/temporary folder's root/);
    expect(removalProblem(`${wof}2`, roots, homes, W, [wof])).toMatch(/is not inside/);
    expect(removalProblem(`${wof}\\server`, roots, homes, W, [wof])).toMatch(/is not inside/);
    expect(removalProblem(`${wof}\\..\\Programs`, roots, homes, W, [wof])).toMatch(/is not inside/);
    // A home folder is refused even when named as exact.
    expect(removalProblem("C:\\Users\\runneradmin", roots, homes, W, ["C:\\Users\\runneradmin"])).toMatch(/home folder/);
  });
});

describe("wofCheckFolder (where packaged-server.mjs puts its WOF copy)", () => {
  const W = path.win32;
  const local = "C:\\Users\\runneradmin\\AppData\\Local";
  const real = (p: string) => (p.toLowerCase() === local.toLowerCase() ? "C:\\Users\\runneradmin\\AppData\\Local" : null);

  it("is the fixed ASCII folder under the real %LOCALAPPDATA%, only on a runner", () => {
    expect(wofCheckFolder({ RUNNER_TEMP: "D:\\a\\_temp", LOCALAPPDATA: "c:\\users\\runneradmin\\appdata\\local" }, real, W)).toBe(
      `C:\\Users\\runneradmin\\AppData\\Local\\${WOF_CHECK_FOLDER}`,
    );
    expect(WOF_CHECK_FOLDER).toMatch(/^[\x20-\x7e]+$/);
  });

  it("is null without RUNNER_TEMP, without an absolute %LOCALAPPDATA%, or when its real path can't be read", () => {
    expect(wofCheckFolder({ LOCALAPPDATA: local }, real, W)).toBeNull();
    expect(wofCheckFolder({ RUNNER_TEMP: "", LOCALAPPDATA: local }, real, W)).toBeNull();
    expect(wofCheckFolder({ RUNNER_TEMP: "D:\\a\\_temp" }, real, W)).toBeNull();
    expect(wofCheckFolder({ RUNNER_TEMP: "D:\\a\\_temp", LOCALAPPDATA: "AppData\\Local" }, real, W)).toBeNull();
    expect(wofCheckFolder({ RUNNER_TEMP: "D:\\a\\_temp", LOCALAPPDATA: "E:\\Local" }, real, W)).toBeNull();
  });
});

describe("scratchRemovalProblem (on this file system)", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  /** A runner's folders in a fresh scratch folder: LOCALAPPDATA, RUNNER_TEMP, the temporary folder and the home folder. */
  const runner = () => {
    const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "smoke-removal-")));
    made.push(base);
    const local = path.join(base, "Local");
    mkdirSync(local);
    const system = { tmpdir: path.join(base, "Temp"), homedir: path.join(base, "home") };
    return { base, local, system, env: { RUNNER_TEMP: path.join(base, "_temp"), LOCALAPPDATA: local } };
  };

  it("lets a runner remove the WOF copy's folder under %LOCALAPPDATA%, and nothing else there", () => {
    const { local, system, env } = runner();
    const wof = path.join(local, WOF_CHECK_FOLDER);
    expect(scratchRemovalProblem(wof, env, system)).toBeNull();
    mkdirSync(wof);
    expect(scratchRemovalProblem(wof, env, system)).toBeNull();
    expect(scratchRemovalProblem(local, env, system)).toMatch(/is not inside/);
    expect(scratchRemovalProblem(path.join(local, "Programs"), env, system)).toMatch(/is not inside/);
    expect(scratchRemovalProblem(path.join(wof, "server"), env, system)).toMatch(/is not inside/);
  });

  it("refuses the WOF copy's folder off a runner (no RUNNER_TEMP)", () => {
    const { local, system, env } = runner();
    expect(scratchRemovalProblem(path.join(local, WOF_CHECK_FOLDER), { LOCALAPPDATA: env.LOCALAPPDATA }, system)).toMatch(/is not inside/);
  });

  it("refuses the WOF copy's folder when it is a link to a folder elsewhere (judged on its real path too)", () => {
    const { base, local, system, env } = runner();
    const elsewhere = path.join(base, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(local, WOF_CHECK_FOLDER), "junction");
    expect(scratchRemovalProblem(path.join(local, WOF_CHECK_FOLDER), env, system)).toMatch(/elsewhere is not inside/);
  });
});

describe("wofFileProblems (the WOF control: compact's [OK] and each file's stored size)", () => {
  // compact /exe:xpress4k's output and the four files' lengths and stored sizes on win-x64 (run
  // 51205840416 job 158160835626), where fsutil found no reparse point on any of them.
  const folder = "C:\\Users\\runneradmin\\AppData\\Local\\bmj-wof-check\\server";
  const stdout = [
    `Compressing files in ${folder}\\public\\`,
    "",
    "wof-check.txt          120832 :     12288 = 9.8 to 1 [OK]",
    "",
    ` Compressing files in ${folder}\\.next\\static\\chunks\\`,
    "",
    "framework-acd67e14855de5a2.js    182716 :     90112 = 2.0 to 1 [OK]",
    "",
    ` Compressing files in ${folder}\\.next\\static\\chunks\\`,
    "",
    "255-b1e2483a7e02feee.js    174133 :     81920 = 2.1 to 1 [OK]",
    "",
    ` Compressing files in ${folder}\\.next\\static\\chunks\\`,
    "",
    "4bd1b696-c023c6e3521b1417.js    173019 :     86016 = 2.0 to 1 [OK]",
    "",
    "4 files within 4 directories were compressed.",
    "650,700 total bytes of data are stored in 270,336 bytes.",
    "The compression ratio is 2.4 to 1.",
  ].join("\r\n");
  const compact = { status: 0, stdout };
  const files: WofReading[] = [
    { file: "public\\wof-check.txt", length: "120832", stored: "12288" },
    { file: ".next\\static\\chunks\\framework-acd67e14855de5a2.js", length: "182716", stored: "90112" },
    { file: ".next\\static\\chunks\\255-b1e2483a7e02feee.js", length: "174133", stored: "81920" },
    { file: ".next\\static\\chunks\\4bd1b696-c023c6e3521b1417.js", length: "173019", stored: "86016" },
  ];
  const withFirst = (change: Partial<WofReading>) => [{ ...files[0], ...change }, ...files.slice(1)];

  it("passes the run's files: compact exited 0 with [OK] on each, and each is stored in fewer bytes than its length", () => {
    expect(wofFileProblems(compact, files)).toEqual([]);
  });

  it("fails a file stored in as many bytes as its length (not compressed), or in 0 (its data elsewhere)", () => {
    expect(wofFileProblems(compact, withFirst({ stored: "120832" }))).toEqual(["public\\wof-check.txt: 120832 bytes stored for 120832, so not compressed"]);
    expect(wofFileProblems(compact, withFirst({ stored: "120833" }))).toEqual(["public\\wof-check.txt: 120833 bytes stored for 120832, so not compressed"]);
    expect(wofFileProblems(compact, withFirst({ stored: "0" }))).toEqual(["public\\wof-check.txt: 0 bytes stored for 120832, so not compressed"]);
  });

  it("fails closed on a reading that isn't a plain byte count, or none", () => {
    for (const stored of [null, "", "error 2", "12,288", "1.2288E+4", "-1", " 12288", "99999999999999999999"]) {
      expect(wofFileProblems(compact, withFirst({ stored })), String(stored)).toEqual([`public\\wof-check.txt: no stored size read (${stored ?? "no reading"})`]);
    }
    expect(wofFileProblems(compact, withFirst({ length: null }))).toEqual(["public\\wof-check.txt: no length read (no reading)"]);
    expect(wofFileProblems(compact, withFirst({ length: "120,832" }))).toEqual(["public\\wof-check.txt: no length read (120,832)"]);
  });

  it("fails without compact's exit 0 or its [OK] line for each file, even when the sizes pass", () => {
    expect(wofFileProblems({ status: 1, stdout }, files)).toEqual(["compact exited 1"]);
    expect(wofFileProblems({ status: null, stdout: "" }, files.slice(0, 1))).toEqual([
      "compact exited null",
      "public\\wof-check.txt: compact printed 0 lines for it, not one",
    ]);
    const failed = stdout.replace("12288 = 9.8 to 1 [OK]", "12288 = 9.8 to 1 [ERR]");
    expect(wofFileProblems({ status: 0, stdout: failed }, files)).toEqual([
      "public\\wof-check.txt: compact didn't report it [OK]: wof-check.txt          120832 :     12288 = 9.8 to 1 [ERR]",
    ]);
    const twice = stdout.replace("wof-check.txt          120832", "wof-check.txt          120832 :     12288 = 9.8 to 1 [OK]\r\nwof-check.txt          120832");
    expect(wofFileProblems({ status: 0, stdout: twice }, files)).toEqual(["public\\wof-check.txt: compact printed 2 lines for it, not one"]);
    // A line for another file whose name starts with this one's is not this file's line.
    const other = stdout.replace("wof-check.txt   ", "wof-check.txt.map   ");
    expect(wofFileProblems({ status: 0, stdout: other }, files)).toEqual(["public\\wof-check.txt: compact printed 0 lines for it, not one"]);
  });

  it("fails two files of one name, whose lines compact can't tell apart, and an empty list", () => {
    const twin = { file: "public\\framework-acd67e14855de5a2.js", length: "182716", stored: "90112" };
    expect(wofFileProblems(compact, [...files, twin])).toEqual([
      ".next\\static\\chunks\\framework-acd67e14855de5a2.js: another file is named framework-acd67e14855de5a2.js too, and compact's lines name the file alone",
      "public\\framework-acd67e14855de5a2.js: another file is named framework-acd67e14855de5a2.js too, and compact's lines name the file alone",
    ]);
    expect(wofFileProblems(compact, [])).toEqual(["no file to compress"]);
  });
});

describe("fileSystemName (DriveInfo.DriveFormat through PowerShell)", () => {
  it("reads the FS line, or null without one", () => {
    expect(fileSystemName("FS NTFS\r\n")).toBe("NTFS");
    expect(fileSystemName("FS ReFS\n")).toBe("ReFS");
    expect(fileSystemName("")).toBeNull();
    // Only a whole line of its own: not "FS" inside another line, nor with more after the name.
    expect(fileSystemName("Cannot read FS of the drive\r\n")).toBeNull();
    expect(fileSystemName("FS NTFS (not ready)\r\n")).toBeNull();
    expect(fileSystemName("Exception calling \".ctor\" with \"1\" argument(s): \"The device is not ready.\"\r\n")).toBeNull();
  });
});

describe("spellcheckControlProblem (the in-app spellcheck check's control)", () => {
  const began = JSON.stringify({ locale: "ko", events: [{ event: "spellcheck-dictionary-download-begin", language: "ko" }] });

  it("is null when the control, under the same locale, began a dictionary download", () => {
    expect(spellcheckControlProblem(began, "ko")).toBeNull();
    expect(spellcheckControlProblem(JSON.stringify({ locale: "ko-KR", events: [{ event: "spellcheck-dictionary-download-begin" }] }), "ko")).toBeNull();
  });

  it("names what the control lacks: no result, not JSON, another locale, no download", () => {
    expect(spellcheckControlProblem(null, "ko")).toMatch(/wrote no result/);
    expect(spellcheckControlProblem("{", "ko")).toMatch(/isn't JSON/);
    expect(spellcheckControlProblem("null", "ko")).toMatch(/locale is undefined/);
    expect(spellcheckControlProblem(JSON.stringify({ locale: "en-US", events: JSON.parse(began).events }), "ko")).toMatch(/locale is en-US/);
    expect(spellcheckControlProblem(JSON.stringify({ locale: "ko", events: [{ event: "spellcheck-dictionary-initialized" }] }), "ko")).toMatch(/no dictionary download/);
    expect(spellcheckControlProblem(JSON.stringify({ locale: "ko" }), "ko")).toMatch(/no dictionary download/);
  });
});

describe("copyFolderProblems (a driver's copy of the app or the bundle)", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  const scratch = () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "smoke-copy-"));
    made.push(folder);
    return folder;
  };

  it("copies the folder into a Hangul path with a space, and reports nothing missing", () => {
    const from = path.join(scratch(), "win-unpacked");
    mkdirSync(path.join(from, "resources", "server", ".next", "static"), { recursive: true });
    writeFileSync(path.join(from, "BeerMockJudge.exe"), "exe");
    writeFileSync(path.join(from, "resources", "server", ".next", "static", "a.js"), "js");
    const to = path.join(scratch(), "맥주 사용자", "beer-mock-judge-desktop");
    expect(copyFolderProblems(from, to, ["BeerMockJudge.exe", path.join("resources", "server", ".next", "static")])).toEqual([]);
    expect(readFileSync(path.join(to, "resources", "server", ".next", "static", "a.js"), "utf8")).toBe("js");
  });

  it("names what the copy lacks, and a copy that failed, never throwing", () => {
    const from = scratch();
    writeFileSync(path.join(from, "a.txt"), "a");
    const to = path.join(scratch(), "copy");
    expect(copyFolderProblems(from, to, ["BeerMockJudge.exe"])).toEqual(["BeerMockJudge.exe is missing from the copy"]);
    expect(copyFolderProblems(path.join(from, "missing"), path.join(scratch(), "x"), [])[0]).toMatch(/^the copy failed: /);
  });
});
