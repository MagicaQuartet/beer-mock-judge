import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHECKED_FILE, invertedProblem, reportProblem } from "./caller-check-report.mjs";
import InvertedTestsReporter from "./caller-check-reporter.mjs";

const FILE = `/repo/${CHECKED_FILE}`;

/** A vitest JSON report of one file, its tests given as [status, name]. */
function report(tests: [string, string][], overrides: { name?: string; status?: string; success?: boolean; message?: string } = {}) {
  return {
    success: overrides.success ?? true,
    testResults: [
      {
        name: overrides.name ?? FILE,
        status: overrides.status ?? "passed",
        message: overrides.message ?? "",
        assertionResults: tests.map(([status, title]) => ({ status, title, fullName: `confineModuleResolution ${title}` })),
      },
    ],
  };
}

describe("reportProblem", () => {
  it("passes a report of the checked file in which every test passed", () => {
    expect(CHECKED_FILE).toBe("src/lib/standalone/entry.test.ts");
    expect(
      reportProblem(
        report([
          ["passed", "a"],
          ["passed", "b"],
        ]),
      ),
    ).toBeNull();
    // Windows paths in the report.
    expect(reportProblem(report([["passed", "a"]], { name: "C:\\repo\\src\\lib\\standalone\\entry.test.ts" }))).toBeNull();
  });

  it("refuses a skipped test, naming it, though vitest exits 0 for it", () => {
    const problem = reportProblem(
      report([
        ["passed", "a"],
        ["skipped", "keeps import() off a planted package with registerHooks alone"],
        ["passed", "b"],
      ]),
    );
    expect(problem).toBe("1 skipped of 3:\n  - [skipped] confineModuleResolution keeps import() off a planted package with registerHooks alone");
  });

  it("refuses a run that a filter or skip emptied, todo and pending tests, and failures, counting each status", () => {
    // `-t` with a regex that matches nothing: every test is reported skipped and vitest exits 0.
    expect(
      reportProblem(
        report([
          ["skipped", "a"],
          ["skipped", "b"],
        ]),
      ),
    ).toMatch(/^2 skipped of 2:\n/);
    expect(reportProblem(report([["todo", "a"]]))).toMatch(/^1 todo of 1:/);
    expect(reportProblem(report([["pending", "a"]]))).toMatch(/^1 pending of 1:/);
    expect(
      reportProblem(
        report([
          ["failed", "a"],
          ["skipped", "b"],
          ["passed", "c"],
          ["failed", "d"],
        ]),
      ),
    ).toMatch(/^2 failed, 1 skipped of 4:\n  - \[failed\] confineModuleResolution a\n  - \[skipped\] confineModuleResolution b\n  - \[failed\] confineModuleResolution d$/);
  });

  it("refuses a report with no test in it", () => {
    expect(reportProblem(report([]))).toBe("no test ran");
    expect(reportProblem(report([], { status: "failed", message: "Failed to load url ./entry" }))).toBe("no test ran (Failed to load url ./entry)");
  });

  it("refuses a file that failed outside its tests, such as in a hook", () => {
    expect(reportProblem(report([["passed", "a"]], { status: "failed", success: false, message: "Hook timed out" }))).toBe("the file failed: Hook timed out");
    expect(reportProblem(report([["passed", "a"]], { success: false }))).toBe("the file failed");
  });

  it("refuses a report of another file, or of more than the checked one", () => {
    expect(reportProblem(report([["passed", "a"]], { name: "/repo/src/lib/standalone/server-env.test.ts" }))).toBe(
      `the report covers /repo/src/lib/standalone/server-env.test.ts, not ${CHECKED_FILE} alone`,
    );
    // A file whose name only ends like the checked one.
    expect(reportProblem(report([["passed", "a"]], { name: "/repo/other-src/lib/standalone/entry.test.tsx" }))).not.toBeNull();
    expect(reportProblem(report([["passed", "a"]], { name: "/repo/xsrc/lib/standalone/entry.test.ts" }))).not.toBeNull();
    const two = report([["passed", "a"]]);
    two.testResults.push({ ...two.testResults[0], name: "/repo/src/lib/standalone/bootstrap.test.ts" });
    expect(reportProblem(two)).toBe(`the report covers ${FILE}, /repo/src/lib/standalone/bootstrap.test.ts, not ${CHECKED_FILE} alone`);
    expect(reportProblem({ success: true, testResults: [] })).toBe(`the report covers no file, not ${CHECKED_FILE} alone`);
  });

  it("refuses anything that isn't a report", () => {
    for (const value of [null, undefined, "", 0, [], {}, { testResults: "x" }]) {
      expect(reportProblem(value)).toBe("vitest wrote no usable report");
    }
  });
});

// Vitest 3.2 reports a failing `fails` test as passed, its errors cleared (PR #86 round 2).
describe("invertedProblem", () => {
  it("passes an empty list", () => {
    expect(invertedProblem({ inverted: [] })).toBeNull();
  });

  it("refuses a list naming tests expected to fail, naming each", () => {
    expect(invertedProblem({ inverted: ["confineModuleResolution a"] })).toBe(
      "1 registered as expected to fail (`fails`), which vitest reports as passed:\n  - [fails] confineModuleResolution a",
    );
    expect(invertedProblem({ inverted: ["a", "b > c"] })).toMatch(/^2 registered as expected to fail .*:\n {2}- \[fails\] a\n {2}- \[fails\] b > c$/);
  });

  it("refuses anything that isn't a list", () => {
    for (const value of [null, undefined, "", 0, [], {}, { inverted: "x" }, { inverted: null }]) {
      expect(invertedProblem(value)).toBe("the reporter wrote no usable list of the tests expected to fail");
    }
  });
});

describe("caller-check-reporter.mjs", () => {
  const temps: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function tempDir(): string {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "beer-mock-judge-caller-check-reporter-")));
    temps.push(dir);
    return dir;
  }
  /** A finished module of `tests`, each [full name, fails], as vitest 3.2 hands it to `onTestRunEnd`. */
  const testModule = (tests: [string, boolean | undefined][]) => ({
    children: { *allTests() { for (const [fullName, fails] of tests) yield { fullName, options: { fails } }; } },
  });

  it("writes the full name of every test expected to fail, across modules, where BJCP_CALLER_CHECK_INVERTED says", () => {
    const out = path.join(tempDir(), "inverted.json");
    vi.stubEnv("BJCP_CALLER_CHECK_INVERTED", out);
    new InvertedTestsReporter().onTestRunEnd([
      testModule([["a", false], ["suite > b", true], ["c", undefined]]),
      testModule([]),
      testModule([["d", true]]),
    ]);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ inverted: ["suite > b", "d"] });
    new InvertedTestsReporter().onTestRunEnd([testModule([["a", false]])]);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ inverted: [] });
  });

  // In a child whose working directory is the folder checked, so a write to a relative default
  // path would land there (PR #86 round 3, lens 3 n2: a listing of a folder the reporter is never
  // told about passed whatever it wrote).
  it("writes nothing when BJCP_CALLER_CHECK_INVERTED is unset, which the caller check refuses", () => {
    const dir = tempDir();
    const url = pathToFileURL(path.join(__dirname, "caller-check-reporter.mjs")).href;
    const modules = '[{ children: { *allTests() { yield { fullName: "a", options: { fails: true } }; } } }]';
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", `import R from ${JSON.stringify(url)}; new R().onTestRunEnd(${modules});`], {
      cwd: dir,
      encoding: "utf8",
      timeout: 20_000,
      env: { NODE_ENV: "test", PATH: process.env.PATH, ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {}) },
    });
    expect([run.status, run.stderr]).toEqual([0, ""]);
    expect(readdirSync(dir)).toEqual([]);
  });
});

/** Whitespace and comments, as JavaScript allows between `.` and a name. */
const GAP = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*`;

/** `text` without its whitespace and comments. */
const squeezed = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*\n|\s+/g, "");

/**
 * Every way `source` can skip a test or invert one, in order, each without
 * its whitespace and comments:
 * - `runIf(<condition>)` or `skipIf(<condition>)` for each `.runIf(…)` or
 *   `.skipIf(…)`, the condition's whitespace collapsed, and `.runIf` or
 *   `.skipIf` not called there (an alias);
 * - `.skip`, `.todo`, `.only` and `.fails` (vitest reports a failing `fails`
 *   test as passed), also with whitespace or a comment after the dot;
 * - `skip(` for a test context's `skip()`;
 * - for the test options object, which skips and inverts as the modifiers
 *   do: `skip:`, `todo:`, `only:` and `fails:`, and the shorthand (`{skip`,
 *   `,fails`);
 * - a modifier's name quoted (`"skip"`, `'fails'`), as in a quoted or
 *   computed key, `it["skip"]`, `it?.["fails"]` or `Reflect.get(it, "skipIf")`;
 * - `it[`, `test[` and `describe[` (also after `?.`) for computed access,
 *   and `Reflect.get(it` and the like;
 * - `}=it`, `}=(test`, `}:typeofit=it` and the like for a modifier
 *   destructured from them;
 * - `onTestFinished`, `onTestFailed` and `task`, with which a test or a
 *   hook can overwrite its own result after its body failed (vitest runs
 *   those callbacks before it reports, PR #86 round 3).
 */
function skipsIn(source: string): string[] {
  const found: string[] = [];
  const pattern = new RegExp(
    [
      String.raw`\.${GAP}(runIf|skipIf)\b`,
      String.raw`\.${GAP}(?:skip|todo|only|fails)\b`,
      String.raw`\bskip\s*\(`,
      String.raw`\b(?:skip|todo|only|fails)\s*:`,
      String.raw`[{,]\s*(?:skip|todo|only|fails)\s*(?=[,}])`,
      String.raw`["'\`](?:skip|skipIf|runIf|todo|only|fails)["'\`]`,
      String.raw`\b(?:it|test|describe)\s*(?:\?\.\s*)?\[`,
      String.raw`\bReflect\s*\.\s*\w+\s*\(\s*\(?\s*(?:it|test|describe)\b`,
      String.raw`\}\s*(?::\s*typeof\s+\w+\s*)?=\s*\(?\s*(?:it|test|describe)\b`,
      String.raw`\bonTest(?:Finished|Failed)\b`,
      String.raw`\btask\b`,
    ].join("|"),
    "g",
  );
  for (let m = pattern.exec(source); m !== null; m = pattern.exec(source)) {
    const open = /^\s*\(/.exec(source.slice(pattern.lastIndex));
    if (m[1] === undefined || open === null) {
      found.push(squeezed(m[0]));
      continue;
    }
    const start = pattern.lastIndex + open[0].length;
    let end = start;
    for (let depth = 1; depth > 0 && end < source.length; end++) {
      if (source[end] === "(") depth++;
      else if (source[end] === ")") depth--;
    }
    found.push(`${m[1]}(${source.slice(start, end - 1).replace(/\s+/g, " ").trim()})`);
  }
  return found;
}

/**
 * Every read of the operating system, CPU or user in `source`, without its
 * whitespace: `process.platform`, `.arch` and the uid and gid getters (also
 * after `?.`), `process[` and `}=process` (computed or destructured),
 * `process.env.OS` and `process.env.SystemRoot` (set only on Windows; also
 * after `?.` and quoted in brackets, `process.env["OS"]`, but not
 * `process.env[name]`, which `childEnv` reads on purpose), and `path.sep`,
 * `path.delimiter` or a bare `sep` (how server-env.ts tells Windows paths
 * apart); and `node:os`'s `platform`, `arch`, `type`, `release`, `version`,
 * `machine` and `userInfo`, called or through `os.`, and its `EOL`.
 */
function osReadsIn(source: string): string[] {
  const reads = new RegExp(
    [
      String.raw`\bprocess\s*\??\.\s*(?:platform|arch|getuid|geteuid|getgid|getegid)\b`,
      String.raw`\bprocess\s*(?:\?\.\s*)?\[`,
      String.raw`\}\s*=\s*\(?\s*process\b`,
      String.raw`\bprocess\s*\??\.\s*env\s*\??\.\s*(?:OS|SystemRoot)\b`,
      String.raw`\bprocess\s*\??\.\s*env\s*(?:\?\.\s*)?\[\s*["'\`](?:OS|SystemRoot)["'\`]\s*\]`,
      String.raw`\bpath\.(?:sep|delimiter)\b`,
      String.raw`\bsep\b`,
      String.raw`\b(?:platform|arch|type|release|version|machine|userInfo)\s*\(\s*\)`,
      String.raw`\bos\.(?:platform|arch|type|release|version|machine|userInfo)\b`,
      String.raw`\bEOL\b`,
    ].join("|"),
    "g",
  );
  return (source.match(reads) ?? []).map((read) => read.replace(/\s+/g, ""));
}

/** Calls that load the module their first argument names, by the callee's last name: `require`, and vitest's `vi.mock` and the like. */
const LOADERS = new Set(["require", "mock", "doMock", "importActual", "importMock"]);

/**
 * The modules `source` loads whose names start with `@/test/` or `.` (its
 * test helpers), in source order. Read from its syntax tree, so every
 * statement counts wherever it stands (a second one on a line, one before a
 * comment, one spread over lines) and a string that only spells one (code a
 * test writes to a file) never does: `import … from`, `export … from`,
 * `import "…"`, `import … = require("…")`, `import("…")`, `require("…")`
 * (also as `<x>.require` or `createRequire(…)("…")`), and vitest's
 * `vi.mock`, `vi.doMock`, `vi.importActual` and `vi.importMock` (PR #86
 * round 3). A name built at run time, or a loader under another name, gets
 * past it.
 */
function helperImportsIn(source: string): string[] {
  const file = ts.createSourceFile("checked.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const literal = (node: ts.Node | undefined) => (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null);
  const loads = (callee: ts.Expression) =>
    callee.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(callee) && LOADERS.has(callee.text)) ||
    (ts.isPropertyAccessExpression(callee) && LOADERS.has(callee.name.text)) ||
    (ts.isCallExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "createRequire");
  const names: string[] = [];
  const visit = (node: ts.Node) => {
    let name: string | null = null;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) name = literal(node.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) name = literal(node.moduleReference.expression);
    else if (ts.isCallExpression(node) && loads(node.expression)) name = literal(node.arguments[0]);
    if (name !== null) names.push(name);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return names.filter((name) => name.startsWith("@/test/") || name.startsWith("."));
}

/**
 * `const <name> = …;` in `source`, up to its `;` outside brackets; null
 * unless `name` is assigned exactly once, there.
 */
function definitionOf(source: string, name: string): string | null {
  if ((source.match(new RegExp(`\\b${name}\\s*=(?![=>])`, "g")) ?? []).length !== 1) return null;
  const start = new RegExp(`\\bconst ${name}\\s*=`).exec(source);
  if (start === null) return null;
  let end = start.index + start[0].length;
  for (let depth = 0; end < source.length; end++) {
    if ("([{".includes(source[end])) depth++;
    else if (")]}".includes(source[end])) depth--;
    else if (source[end] === ";" && depth === 0) break;
  }
  return source.slice(start.index, end + 1);
}

// The caller check fails on any skipped test, so the file it runs may skip only where README
// "Contract for callers" says: without a LAN IPv4 address on a /30 or wider subnet, and on a Node
// without module.registerHooks or require() of ES modules, where the guard test beside those fails
// anyway. A test that holds only on some OS, file system or user goes in
// src/lib/standalone/entry-tls-folder.test.ts instead (#85; PR #78 round 3). The checks below read
// that file and src/test/standalone-entry.ts, whose fakes and helpers it runs, and pin it to that
// one helper, so a new one fails here until they read it too. They check: no skip or inversion
// outside the allowed skips, no read of the OS or the user, the allowed conditions' names defined
// once without a file-system probe, and no `/`-rooted `file:/` path, which isn't absolute on
// Windows (PR #86 round 1).
//
// They are text checks, so they catch only the spellings they know, and a determined rename gets
// past them (`platform as p` imported from node:os, a modifier's name built from parts, a probe
// inside a function an allowed name calls). At run time caller-check.mjs backs them up only for
// skips (any skipped test fails it) and for `fails` registered in any spelling (its reporter lists
// those tests; PR #86 round 2). Nothing backs them up for an early return on an OS read or a
// file-system probe they don't see, for a `fails` flag set inside a test body while it runs
// (`ctx.task.fails`), nor for a test or hook that overwrites its own result once its body failed
// (`onTestFinished` or `onTestFailed` setting `task.result.state = "pass"`: vitest runs those
// callbacks before it reports, so the report and the reporter see a pass; PR #86 round 3). The
// skip check refuses the words `task`, `onTestFinished` and `onTestFailed` for that, but a rename
// gets past it: only review catches those. No static check sees a test that fails only on some OS
// (a POSIX error code, a POSIX path); only a run there does (#81's Windows runner).
describe("the checked file's skips", () => {
  const ALLOWED = [
    "skipIf(SUBNET_BROADCAST === undefined)",
    "skipIf(PROBED_ADDRESS === undefined)",
    "skipIf(LAN === undefined)",
    "runIf(requireLoadsEsm)",
    "runIf(requireLoadsEsm && hasRegisterHooks)",
    "runIf(hasRegisterHooks)",
  ];
  const CONDITIONS = ["SUBNET_BROADCAST", "PROBED_ADDRESS", "LAN", "requireLoadsEsm", "hasRegisterHooks"];
  const HELPERS = "src/test/standalone-entry.ts";
  const read = (file: string) => readFileSync(path.join(__dirname, "..", file), "utf8");
  const FS_PROBE = /\b(?:existsSync|statSync|lstatSync|accessSync|readdirSync|realpathSync|readFileSync)\b/;

  it("finds every way a test file can skip or invert a test", () => {
    const sample = [
      'it.runIf(process.platform === "darwin")("a", () => {});',
      "it.skipIf(\n  process.getuid === undefined || (process.getuid() === 0)\n)(",
      'describe.skip("b", () => {}); test.todo("c"); it.only("d", () => {});',
      'it.skipIf(LAN === undefined).each([1])("e", () => {});',
      'it("f", (ctx) => ctx.skip()); it("g", ({ skip }) => skip ());',
      "// the skip list; Next listens on 127.0.0.1 only",
      'it.fails("h", () => {}); test.fails("i", () => {});',
      'it("j", { skip: true }, () => {}); describe("k", { only : true }, () => {}); it("l", { todo: true, fails: true });',
      'const { skipIf } = it; const {runIf: r} =test; it["skip"]("m", () => {}); describe ["only"]("n");',
      "const s = it.skipIf; s(LAN === undefined)(\"o\"); const t = it.runIf\n(true);",
      // Round 2 (lens 2 m4, security 1, lens 3 n2): shorthand, quoted and computed keys...
      'const skip = c; it("p", { skip }, () => {}); it("q", { timeout: 1, fails }, () => {});',
      "it(\"r\", { \"fails\": true }, () => {}); it(\"s\", { ['todo']: true }); it(\"t\", { [`only`]: true });",
      // ...a name quoted for access, optional chaining, Reflect...
      'it?.["skip"]("u"); (it as any)["fails"]("v"); Reflect.get(it, "skipIf")(c)("w"); Reflect.apply(test, null, []);',
      // ...a comment or a line break after the dot, and other destructurings.
      'it./**/fails("x"); it. fails("y"); it\n  .\n  skipIf(LAN === undefined)("z"); it.// note\nonly("za");',
      "const { skipIf: a }: typeof it = it; const { runIf: b } = (it);",
      // Round 3 (security n1): a result flipped once the body failed.
      'it("zb", ({ onTestFinished }) => {}); onTestFailed(() => {}); it("zc", (ctx) => { ctx.task.result.state = "pass"; });',
    ].join("\n");
    expect(skipsIn(sample)).toEqual([
      'runIf(process.platform === "darwin")',
      "skipIf(process.getuid === undefined || (process.getuid() === 0))",
      ".skip",
      ".todo",
      ".only",
      "skipIf(LAN === undefined)",
      ".skip",
      "{skip",
      "skip(",
      ".fails",
      ".fails",
      "skip:",
      "only:",
      "todo:",
      "fails:",
      "}=it",
      "}=test",
      "it[",
      '"skip"',
      "describe[",
      '"only"',
      ".skipIf",
      "runIf(true)",
      "{skip",
      ",fails",
      '"fails"',
      "'todo'",
      "`only`",
      "it?.[",
      '"skip"',
      '"fails"',
      "Reflect.get(it",
      '"skipIf"',
      "Reflect.apply(test",
      ".fails",
      ".fails",
      "skipIf(LAN === undefined)",
      ".only",
      "}:typeofit=it",
      "}=(it",
      "onTestFinished",
      "onTestFailed",
      "task",
    ]);
  });

  it("finds every read of the operating system or the user", () => {
    const sample = [
      'const a = process.platform === "win32"; const b = process.arch;',
      "process.getuid?.(); process.geteuid; process.getgid(); process.getegid();",
      "platform(); arch( ); os.type(); release(); version(); machine(); userInfo();",
      "const p = os.platform; os.userInfo;",
      "// a platform where tmpdir() and networkInterfaces() differ; process.versions.node; process.features",
      // Round 2 (lens 2 m4, security 1, lens 3 n2): computed, destructured, optional...
      'process["platform"]; process?.["arch"]; const { platform } = process; process?.platform;',
      // ...Windows' own variables, and how server-env.ts tells Windows paths apart.
      'if (process.env.OS === "Windows_NT") {} process.env.SystemRoot; if (path.sep === "\\\\") return; path.delimiter; import { sep } from "node:path";',
      // Round 3 (lens 1 n2, lens 2 n2, lens 3 n1): the bracket and optional forms, and EOL.
      'if (process.env["OS"] === "Windows_NT") return; process.env?.OS; process?.env.SystemRoot; process.env[ \'SystemRoot\' ]; if (os.EOL === "\\r\\n") return;',
      "// not reads: process.env.PATH; path.posix.join; separator; septum; process.env[name]; process.env.OSX",
    ].join("\n");
    expect(osReadsIn(sample)).toEqual([
      "process.platform",
      "process.arch",
      "process.getuid",
      "process.geteuid",
      "process.getgid",
      "process.getegid",
      "platform()",
      "arch()",
      "os.type",
      "release()",
      "version()",
      "machine()",
      "userInfo()",
      "os.platform",
      "os.userInfo",
      "process[",
      "process?.[",
      "}=process",
      "process?.platform",
      "process.env.OS",
      "process.env.SystemRoot",
      "path.sep",
      "path.delimiter",
      "sep",
      'process.env["OS"]',
      "process.env?.OS",
      "process?.env.SystemRoot",
      "process.env['SystemRoot']",
      "EOL",
    ]);
  });

  it("reads each allowed condition's definition, and none of a name defined twice or reassigned", () => {
    const source = "const LAN = pick(list.map((x) => { return x; }))[0];\nconst B = 1;\nconst C = 1;\nC = 2;\nconst D = 1;\nconst D = 2;\nif (B === 1 && B >= 0) {}";
    expect(definitionOf(source, "LAN")).toBe("const LAN = pick(list.map((x) => { return x; }))[0];");
    expect(definitionOf(source, "B")).toBe("const B = 1;");
    expect(definitionOf(source, "C")).toBeNull();
    expect(definitionOf(source, "D")).toBeNull();
    expect(definitionOf(source, "E")).toBeNull();
  });

  it("finds the test helpers a file imports", () => {
    const source = [
      'import { a } from "@/test/one";',
      "import {\n  b,\n  type C,\n} from '../two';",
      'import "./three.ts";',
      'import { d } from "@/lib/standalone/entry";',
      'const e = await import("@/test/four"); const f = await import(`./five`); await import("node:fs");',
      'const g = "import x from \\"./not-an-import\\";"; const h = `require("./nor-this")`;',
      // Round 3 (lens 1 n2, lens 2 n2, lens 3 n1): re-exports, a trailing comment, two on a line, require.
      'export { h } from "./six"; export * from "@/test/seven";',
      'import { i } from "@/test/eight"; // a trailing comment',
      'import { j } from "node:fs"; import { k } from "@/test/nine";',
      'const l = require("./ten"); const m = createRequire(import.meta.url)("./eleven"); import n = require("./twelve");',
      'vi.mock("./thirteen"); await vi.importActual("@/test/fourteen");',
    ].join("\n");
    expect(helperImportsIn(source)).toEqual([
      "@/test/one",
      "../two",
      "./three.ts",
      "@/test/four",
      "./five",
      "./six",
      "@/test/seven",
      "@/test/eight",
      "@/test/nine",
      "./ten",
      "./eleven",
      "./twelve",
      "./thirteen",
      "@/test/fourteen",
    ]);
  });

  it("skips only by the LAN and the Node version, which fails the Node-version guard test", () => {
    const source = read(CHECKED_FILE);
    const skips = skipsIn(source);
    expect(skips.filter((skip) => !ALLOWED.includes(skip))).toEqual([]);
    expect(new Set(skips)).toEqual(new Set(ALLOWED));
    expect(source).toContain('it("runs on a Node with module.registerHooks and require() of ES modules, as the gate\'s pin does"');
    // What the allowed conditions mean: each name defined once, without a file-system probe or an
    // OS read (a LAN that is undefined on one OS would make every LAN test skip there).
    for (const name of CONDITIONS) {
      const definition = definitionOf(source, name);
      expect(definition, name).not.toBeNull();
      expect(definition, name).not.toMatch(FS_PROBE);
      expect(osReadsIn(definition!), name).toEqual([]);
    }
  });

  it("reads neither the operating system nor the user, nor spells a POSIX-rooted file: URL, in the checked file or its helpers", () => {
    for (const file of [CHECKED_FILE, HELPERS]) {
      const source = read(file);
      expect(osReadsIn(source), file).toEqual([]);
      expect(source, file).not.toMatch(/["'`]file:\//);
    }
    expect(skipsIn(read(HELPERS))).toEqual([]);
  });

  // The checks read these two files only (security, PR #86 round 2).
  it("imports no test helper but the one the checks read", () => {
    expect(helperImportsIn(read(CHECKED_FILE))).toEqual([`@/test/${path.basename(HELPERS, ".ts")}`]);
    expect(helperImportsIn(read(HELPERS))).toEqual([]);
  });
});

// Stands in for node_modules/vitest/vitest.mjs: records how it was started, then
// writes FAKE_REPORT (when set) where --outputFile.json points and
// FAKE_INVERTED (when set) where BJCP_CALLER_CHECK_INVERTED points, as the
// reporter would, and exits FAKE_STATUS, or kills itself when FAKE_KILL is set.
const FAKE_VITEST = `import { existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const out = (args.find((a) => a.startsWith("--outputFile.json=")) ?? "").slice("--outputFile.json=".length) || null;
const inverted = process.env.BJCP_CALLER_CHECK_INVERTED ?? null;
writeFileSync(process.env.FAKE_SIDE, JSON.stringify({ execPath: process.execPath, marker: process.env.CALLER_CHECK_MARKER ?? null, cwd: process.cwd(), argv: args, out, reportExisted: out !== null && existsSync(out), inverted, invertedExisted: inverted !== null && existsSync(inverted) }));
if (process.env.FAKE_REPORT && out) writeFileSync(out, process.env.FAKE_REPORT);
if (process.env.FAKE_INVERTED && inverted) writeFileSync(inverted, process.env.FAKE_INVERTED);
if (process.env.FAKE_KILL) process.kill(process.pid, "SIGKILL");
process.exitCode = Number(process.env.FAKE_STATUS);
`;

// Each case starts the real script and the fake vitest, two Node processes.
describe("caller-check.mjs against a fake vitest", { timeout: 30_000 }, () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function tempDir(): string {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "beer-mock-judge-caller-check-test-")));
    temps.push(dir);
    return dir;
  }

  /** A checkout holding copies of the scripts, an empty entry.test.ts and the fake vitest. */
  function checkout({ vitest = true, entryTest = true, reporter = true } = {}) {
    const root = tempDir();
    mkdirSync(path.join(root, "scripts"));
    for (const file of ["caller-check.mjs", "caller-check-report.mjs", ...(reporter ? ["caller-check-reporter.mjs"] : [])]) {
      cpSync(path.join(__dirname, file), path.join(root, "scripts", file));
    }
    if (entryTest) {
      mkdirSync(path.join(root, path.dirname(CHECKED_FILE)), { recursive: true });
      writeFileSync(path.join(root, CHECKED_FILE), "");
    }
    if (vitest) {
      mkdirSync(path.join(root, "node_modules", "vitest"), { recursive: true });
      writeFileSync(path.join(root, "node_modules", "vitest", "vitest.mjs"), FAKE_VITEST);
    }
    const script = path.join(root, "scripts", "caller-check.mjs");
    return { root, script, side: path.join(root, "side.json"), clean: report([["passed", "a"], ["passed", "b"], ["passed", "c"]], { name: path.join(root, CHECKED_FILE) }) };
  }

  /**
   * Runs the checkout's script from another directory, with PATH pointing nowhere (so a bare
   * `node` can't be found). The reporter's list is `opts.inverted`, by default an empty one;
   * null writes none.
   */
  function check(
    c: ReturnType<typeof checkout>,
    opts: { report?: unknown; inverted?: unknown; status?: number; kill?: boolean; args?: string[]; cwd?: string; input?: string } = {},
  ) {
    const inverted = opts.inverted === undefined ? { inverted: [] } : opts.inverted;
    const run = spawnSync(process.execPath, opts.args ?? [c.script], {
      cwd: opts.cwd ?? tempDir(),
      encoding: "utf8",
      timeout: 20_000,
      input: opts.input,
      env: {
        NODE_ENV: "test",
        PATH: "/nonexistent",
        CALLER_CHECK_MARKER: "1",
        FAKE_SIDE: c.side,
        FAKE_STATUS: String(opts.status ?? 0),
        ...(opts.report === undefined ? {} : { FAKE_REPORT: JSON.stringify(opts.report) }),
        ...(inverted === null ? {} : { FAKE_INVERTED: JSON.stringify(inverted) }),
        ...(opts.kill ? { FAKE_KILL: "1" } : {}),
        ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {}),
      },
    });
    const side = existsSync(c.side) ? (JSON.parse(readFileSync(c.side, "utf8")) as Record<string, unknown>) : null;
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, side };
  }

  const binary = `Node ${process.version}${process.versions.electron ? ` (Electron ${process.versions.electron})` : ""}, ${process.execPath}`;
  const passLine = (n: number) => `caller check passed on ${binary}: Tests  ${n} passed (${n}), none skipped.`;

  it("passes on a clean report and exit 0, naming the binary, after starting vitest on this executable in its own checkout", () => {
    const c = checkout();
    const run = check(c, { report: c.clean });
    expect([run.status, run.stderr]).toEqual([0, ""]);
    expect(run.stdout).toContain(passLine(3));
    // The same executable and environment, in the script's checkout (not the working directory).
    expect(run.side).toMatchObject({ execPath: process.execPath, marker: "1", cwd: c.root });
    const argv = run.side?.argv as string[];
    expect(argv.slice(0, 2)).toEqual(["run", CHECKED_FILE]);
    expect(argv).toContain("--reporter=json");
    expect(argv).toContain(`--reporter=${path.join(c.root, "scripts", "caller-check-reporter.mjs")}`);
    // Fresh paths for the report and the reporter's list, outside the checkout, gone after the run.
    const out = run.side?.out as string;
    expect(run.side?.reportExisted).toBe(false);
    expect(out.startsWith(c.root + path.sep)).toBe(false);
    expect(existsSync(path.dirname(out))).toBe(false);
    expect(run.side?.inverted).toBe(path.join(path.dirname(out), "inverted.json"));
    expect(run.side?.invertedExisted).toBe(false);
  });

  it("fails on a test registered as expected to fail, naming it, though the report shows every test passed", () => {
    const c = checkout();
    const run = check(c, { report: c.clean, inverted: { inverted: ["confineModuleResolution b"] } });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `caller check FAILED on ${binary}: 1 registered as expected to fail (\`fails\`), which vitest reports as passed:\n  - [fails] confineModuleResolution b`,
    );
    expect(run.stdout).not.toContain("caller check passed");
  });

  it("fails when the reporter writes no list, or one it can't read", () => {
    const c = checkout();
    for (const inverted of [null, "not a list"]) {
      const run = check(c, { report: c.clean, inverted });
      expect([run.status, run.stderr], String(inverted)).toEqual([1, expect.stringContaining("the reporter wrote no usable list of the tests expected to fail")]);
    }
  });

  it("fails on vitest's exit 1 even when the report shows every test passed, as after an unhandled error", () => {
    const c = checkout();
    const run = check(c, { report: c.clean, status: 1 });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`caller check FAILED on ${binary}: vitest exited 1; every test passed`);
    expect(run.stdout).not.toContain("caller check passed");
  });

  it("fails on a skipped test, naming it", () => {
    const c = checkout();
    const run = check(c, { report: report([["passed", "a"], ["skipped", "keeps import() off a planted package"]], { name: path.join(c.root, CHECKED_FILE) }) });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("1 skipped of 2:\n  - [skipped] confineModuleResolution keeps import() off a planted package");
    expect(run.stdout).not.toContain("caller check passed");
  });

  it("fails when vitest writes no report, or is killed", () => {
    const c = checkout();
    const none = check(c, { status: 0 });
    expect([none.status, none.stderr]).toEqual([1, expect.stringContaining("vitest wrote no usable report")]);
    const killed = check(c, { report: c.clean, kill: true });
    expect([killed.status, killed.stderr]).toEqual([1, expect.stringContaining("vitest exited SIGKILL")]);
  });

  it("never reads a report an earlier run left in the checkout", () => {
    const c = checkout();
    writeFileSync(path.join(c.root, "report.json"), JSON.stringify(c.clean));
    const run = check(c, { status: 0 });
    expect([run.status, run.stderr]).toEqual([1, expect.stringContaining("vitest wrote no usable report")]);
  });

  it("runs the check however Node loads the file, so loading it can't pass silently", () => {
    const c = checkout();
    // By --import, before an unrelated -e script.
    const imported = check(c, { report: c.clean, args: ["--import", pathToFileURL(c.script).href, "-e", "0"] });
    expect([imported.status, imported.side?.cwd]).toEqual([0, c.root]);
    expect(imported.stdout).toContain(passLine(3));
    // From stdin, where the file's place is the working directory: in the checkout's scripts/ it checks...
    rmSync(c.side);
    const source = readFileSync(c.script, "utf8");
    const piped = check(c, { report: c.clean, args: ["--input-type=module"], input: source, cwd: path.join(c.root, "scripts") });
    expect([piped.status, piped.side?.cwd]).toEqual([0, c.root]);
    expect(piped.stdout).toContain(passLine(3));
    // ...and anywhere else it fails.
    rmSync(c.side);
    const elsewhere = check(c, { report: c.clean, args: ["--input-type=module"], input: source });
    expect(elsewhere.status).toBe(1);
    expect([elsewhere.stdout, elsewhere.side]).toEqual(["", null]);
  });

  it("refuses outside a checkout after `npm ci`, before starting vitest", () => {
    for (const c of [checkout({ vitest: false }), checkout({ entryTest: false }), checkout({ reporter: false })]) {
      const run = check(c, { report: c.clean });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`caller check FAILED on ${binary}: this script isn't in a checkout after \`npm ci\``);
      expect([run.stdout, run.side]).toEqual(["", null]);
    }
  });

  it("imports the verdict module without running anything", () => {
    const url = pathToFileURL(path.join(__dirname, "caller-check-report.mjs")).href;
    const run = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(url)}).then((m) => console.log(typeof m.reportProblem))`], {
      cwd: tempDir(),
      encoding: "utf8",
      timeout: 20_000,
    });
    expect([run.stdout.trim(), run.stderr, run.status]).toEqual(["function", "", 0]);
  });
});

// The real vitest and reporter on a planted checked file: vitest itself passes a failing `fails`
// test, which is what the reporter is for (PR #86 round 2, security 1).
describe("caller-check.mjs against the real vitest", { timeout: 60_000 }, () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the scripts in a checkout whose checked file is `source`, with this checkout's vitest linked in. */
  function check(source: string) {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "beer-mock-judge-caller-check-real-")));
    temps.push(root);
    mkdirSync(path.join(root, "scripts"));
    for (const file of ["caller-check.mjs", "caller-check-report.mjs", "caller-check-reporter.mjs"]) {
      cpSync(path.join(__dirname, file), path.join(root, "scripts", file));
    }
    mkdirSync(path.join(root, path.dirname(CHECKED_FILE)), { recursive: true });
    writeFileSync(path.join(root, CHECKED_FILE), source);
    // A real node_modules folder, so vitest's cache stays in the checkout.
    mkdirSync(path.join(root, "node_modules"));
    symlinkSync(path.join(__dirname, "..", "node_modules", "vitest"), path.join(root, "node_modules", "vitest"), "junction");
    return spawnSync(process.execPath, [path.join(root, "scripts", "caller-check.mjs")], {
      cwd: root,
      encoding: "utf8",
      timeout: 50_000,
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {}),
      },
    });
  }

  it("fails on tests expected to fail, in any spelling, and passes the file without them", () => {
    const plain = 'import { expect, it } from "vitest";\nit("adds", () => { expect(1 + 1).toBe(2); });\n';
    const clean = check(plain);
    expect([clean.status, clean.stdout]).toEqual([0, expect.stringContaining("Tests  1 passed (1), none skipped.")]);
    const inverted = check(
      `${plain}it("quoted", { "fails": true }, () => { expect(1).toBe(2); });\nit. fails("spaced", () => { expect(1).toBe(2); });\n` +
        'it("computed", { ["fails"]: true }, () => { expect(1).toBe(2); });\n',
    );
    expect(inverted.status).toBe(1);
    expect(inverted.stderr).toContain(
      "3 registered as expected to fail (`fails`), which vitest reports as passed:\n  - [fails] quoted\n  - [fails] spaced\n  - [fails] computed",
    );
    expect(inverted.stdout).not.toContain("caller check passed");
  });
});
