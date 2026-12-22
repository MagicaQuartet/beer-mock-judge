// What the CI smoke and its drivers judge (#123): the driver's plan, a dialog's server message, a DACL.
import { describe, expect, it } from "vitest";
import { exitOutcome } from "./exit-dialog";
import { daclProblems, dialogServerMessage, parseSmokePlan, SMOKE_PLAN_FILE } from "./smoke-checks";

describe("parseSmokePlan", () => {
  it("reads exactly one planted exit code, and no plan without the file", () => {
    expect(SMOKE_PLAN_FILE).toBe("smoke-expect.json");
    expect(parseSmokePlan(null)).toEqual({ plan: null });
    expect(parseSmokePlan('{"serverFailure":21}')).toEqual({ plan: { serverFailure: 21 } });
    expect(parseSmokePlan('{"serverFailure":22}')).toEqual({ plan: { serverFailure: 22 } });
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
  const USER = "S-1-5-21-1111111111-2222222222-3333333333-500";
  const inherited = `O:BAG:S-1-5-21-1111111111-2222222222-3333333333-513D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${USER})`;

  it("passes an ACL that only SYSTEM, Administrators and the account itself are in (a per-user profile's)", () => {
    expect(daclProblems(inherited, USER)).toEqual([]);
    expect(daclProblems(`O:${USER}G:SYD:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-32-544)(A;;FA;;;${USER.toLowerCase()})`, USER)).toEqual([]);
    // A file's: no inheritance flags. Deny ACEs pass; an SACL after the DACL is left alone.
    expect(daclProblems(`O:BAG:SYD:(D;;WD;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;${USER})S:AI(AU;SA;FA;;;WD)`, USER)).toEqual([]);
    // Creator Owner and Owner Rights only in an inherit-only ACE.
    expect(daclProblems(`D:(A;OICIIO;GA;;;CO)(A;CIOIIO;GA;;;OW)(A;;FA;;;SY)`, USER)).toEqual([]);
  });

  it("flags Everyone (the control's grant), Users, Authenticated Users, Guests, Interactive and any other account", () => {
    for (const sid of ["WD", "S-1-1-0", "BU", "AU", "BG", "IU", "S-1-5-21-1111111111-2222222222-3333333333-1001"]) {
      const problems = daclProblems(`${inherited}(A;OICI;0x1200a9;;;${sid})`, USER);
      expect(problems, sid).toEqual([`allows ${sid}: (A;OICI;0x1200a9;;;${sid})`]);
    }
    expect(daclProblems(`D:(A;OICI;GA;;;CO)`, USER)).toEqual(["allows CO: (A;OICI;GA;;;CO)"]);
    expect(daclProblems(`D:(OA;;CR;ab721a53-1e2f-11d0-9819-00aa0040529b;;WD)`, USER)).toHaveLength(1);
  });

  it("fails closed on what it can't read: no DACL, a null DACL, a conditional ACE, an unknown type", () => {
    expect(daclProblems(`O:BAG:SY`, USER)).toEqual(["no DACL (D:) in the SDDL"]);
    expect(daclProblems(`O:BAG:SYD:NO_ACCESS_CONTROL`, USER)).toEqual(["a null DACL (NO_ACCESS_CONTROL) lets everyone in"]);
    expect(daclProblems(`D:(XA;;FX;;;S-1-1-0;(@User.Title=="PM"))`, USER).length).toBeGreaterThan(0);
    expect(daclProblems(`D:(ZZ;;FA;;;SY)`, USER)).toEqual(["an ACE of type ZZ: (ZZ;;FA;;;SY)"]);
    expect(daclProblems(`D:(A;;FA;;;SY`, USER)).toEqual(["an ACE it can't read: (A;;FA;;;SY"]);
    expect(daclProblems(`D:(A;;FA;;SY)`, USER)).toEqual(["an ACE it can't read: (A;;FA;;SY"]);
  });

  it("finds the DACL after an owner or group whose short name ends in D", () => {
    expect(daclProblems(`O:DDG:EDD:(A;;FA;;;WD)`, USER)).toEqual(["allows WD: (A;;FA;;;WD)"]);
  });
});
