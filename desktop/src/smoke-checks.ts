// What the CI smoke (smoke.ts, inside the app) and its drivers
// (desktop/smoke/*.mjs, through build/smoke-lib.js) judge, kept free of
// Electron so it is unit-tested (#123).

/**
 * The file a driver writes in the smoke folder to name the server failure it
 * provokes before launching the app (a non-database file as the database:
 * exit 21). The in-app smoke expects that one failure, once, and fails on
 * any other, or when it never comes.
 */
export const SMOKE_PLAN_FILE = "smoke-expect.json";

/** The exits a driver may plant: the entry's own refusals (README "Exit codes"). */
const PLANNABLE_EXITS = [20, 21, 22, 23, 24, 25];

export type SmokePlan = { serverFailure: number };

/** The driver's plan (`SMOKE_PLAN_FILE`'s text, or null without one): exactly `{"serverFailure": <exit code>}`. */
export function parseSmokePlan(text: string | null): { plan: SmokePlan | null } | { error: string } {
  if (text === null) return { plan: null };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: `${SMOKE_PLAN_FILE} isn't JSON` };
  }
  const keys = value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
  const code = (value as { serverFailure?: unknown } | null)?.serverFailure;
  if (keys.length !== 1 || keys[0] !== "serverFailure" || typeof code !== "number" || !PLANNABLE_EXITS.includes(code)) {
    return { error: `${SMOKE_PLAN_FILE} must be {"serverFailure": <one of ${PLANNABLE_EXITS.join(", ")}>}` };
  }
  return { plan: { serverFailure: code } };
}

/**
 * The server's message a failure dialog shows (exit-dialog.ts `detail`: the
 * lines between "서버 메시지:" and the log file's line), or null when it
 * shows none.
 */
export function dialogServerMessage(detail: string): string | null {
  const match = /(?:^|\n)서버 메시지:\n([\s\S]*?)\n\n로그 파일: [^\n]*$/.exec(detail);
  return match ? match[1] : null;
}

/** SIDs a DACL may grant on the app's TLS folder and key: SYSTEM and the Administrators group, in SDDL's short form and in full. */
const ALWAYS_ALLOWED = ["SY", "S-1-5-18", "BA", "S-1-5-32-544"];
/**
 * Creator Owner and Owner Rights, allowed only in an inherit-only ACE (`IO`),
 * which grants nothing on the object itself; a child it is inherited by gets
 * its own creator's SID instead.
 */
const INHERIT_ONLY_ALLOWED = ["CO", "S-1-3-0", "OW", "S-1-3-4"];
const ALLOW_TYPES = ["A", "OA", "XA", "ZA"];
const DENY_TYPES = ["D", "OD", "XD"];

/**
 * What lets anyone but SYSTEM, the Administrators group and `userSid` (the
 * account's own SID, from its token) into the object whose SDDL is `sddl`
 * (`(Get-Acl -LiteralPath …).Sddl`): an allowing ACE for any other SID
 * (Everyone `WD`, Users `BU`, Authenticated Users `AU`, Guests `BG`,
 * Interactive `IU` among them), a null DACL (`NO_ACCESS_CONTROL`), no DACL,
 * or anything it can't read (a conditional ACE, an unknown ACE type). Empty
 * when nothing does. By SID, never by account name, which Windows localizes.
 * Deny ACEs only take access away and pass.
 */
export function daclProblems(sddl: string, userSid: string): string[] {
  const at = sddl.indexOf("D:");
  if (at === -1) return ["no DACL (D:) in the SDDL"];
  let rest = sddl.slice(at + 2);
  const flags = /^[A-Z_]*/.exec(rest)?.[0] ?? "";
  rest = rest.slice(flags.length);
  const problems: string[] = [];
  if (flags.includes("NO_ACCESS_CONTROL")) problems.push("a null DACL (NO_ACCESS_CONTROL) lets everyone in");
  const allowed = new Set([...ALWAYS_ALLOWED, userSid.toUpperCase()]);
  while (rest.startsWith("(")) {
    const end = rest.indexOf(")");
    const ace = end === -1 ? rest.slice(1) : rest.slice(1, end);
    rest = end === -1 ? "" : rest.slice(end + 1);
    const fields = ace.split(";");
    if (end === -1 || fields.length !== 6 || ace.includes("(")) {
      problems.push(`an ACE it can't read: (${ace}`);
      continue;
    }
    const [type, aceFlags, , , , sid] = fields;
    if (DENY_TYPES.includes(type)) continue;
    if (!ALLOW_TYPES.includes(type)) {
      problems.push(`an ACE of type ${type}: (${ace})`);
      continue;
    }
    const who = sid.toUpperCase();
    if (allowed.has(who)) continue;
    const flagPairs: string[] = aceFlags.match(/../g) ?? [];
    if (INHERIT_ONLY_ALLOWED.includes(who) && flagPairs.includes("IO")) continue;
    problems.push(`allows ${sid}: (${ace})`);
  }
  if (rest !== "" && !rest.startsWith("S:")) problems.push(`unread after the DACL: ${rest.slice(0, 80)}`);
  return problems;
}
