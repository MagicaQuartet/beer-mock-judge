// The caller check in README "Contract for callers" (#71): runs every test in
// src/lib/standalone/entry.test.ts of the checkout this script sits in, under
// the Node that runs it, and passes only when at least one test ran and every
// test passed, none skipped and none registered as expected to fail. Vitest's
// own exit code can't be the check: it exits 0 when tests are skipped (an
// `it.runIf`/`it.skipIf` that doesn't apply on this Node or this computer) or
// filtered out (a `-t` regex that matches nothing). Nor can its JSON report:
// a test expected to fail (`fails`, in any spelling) whose body fails is
// reported as passed, so scripts/caller-check-reporter.mjs lists those tests.
//
//   <that node> scripts/caller-check.mjs
//   ELECTRON_RUN_AS_NODE=1 <electron> scripts/caller-check.mjs
//
// A pass is exit 0 AND this line on stdout ("[ … ]" only under Electron;
// <binary> is process.execPath, symlinks resolved):
//   caller check passed on Node <version>[ (Electron <version>)], <binary>: Tests  N passed (N), none skipped.
// Anything else names the cause on stderr and exits 1. The checkout is the
// one this file is in (after `npm ci`), whatever the working directory. The
// check runs however Node loads this file (as the script, by `--import`, from
// stdin), so loading it can't pass without checking.
//
// Vitest runs as a child of the same executable (`process.execPath`), with
// this process's environment (and BJCP_CALLER_CHECK_INVERTED, where the
// reporter writes), so an Electron run stays in Node mode. No Node flags are
// added, but the caller's NODE_OPTIONS reaches vitest and every one of its
// workers, so it can change the Node under test. Plain JavaScript with only
// `node:` built-ins, so it needs no tsx and no build.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHECKED_FILE, invertedProblem, reportProblem } from "./caller-check-report.mjs";

/** The Node (and Electron) that ran the check, as the pass and fail lines name it. */
function checkedBinary() {
  const electron = process.versions.electron ? ` (Electron ${process.versions.electron})` : "";
  return `Node ${process.version}${electron}, ${process.execPath}`;
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
  const reporter = path.join(root, "scripts", "caller-check-reporter.mjs");
  if (!existsSync(vitest) || !existsSync(path.join(root, CHECKED_FILE)) || !existsSync(reporter)) {
    process.stderr.write(
      `caller check FAILED on ${checkedBinary()}: this script isn't in a checkout after \`npm ci\` (no node_modules/vitest/vitest.mjs, ${CHECKED_FILE} or scripts/caller-check-reporter.mjs under ${root}).\n`,
    );
    return 1;
  }
  const dir = mkdtempSync(path.join(tmpdir(), "beer-mock-judge-caller-check-"));
  try {
    const out = path.join(dir, "report.json");
    const invertedOut = path.join(dir, "inverted.json");
    const run = spawnSync(
      process.execPath,
      [vitest, "run", CHECKED_FILE, "--reporter=default", "--reporter=json", `--outputFile.json=${out}`, `--reporter=${reporter}`],
      { cwd: root, stdio: "inherit", env: { ...process.env, BJCP_CALLER_CHECK_INVERTED: invertedOut } },
    );
    // No file: vitest didn't get that far. reportProblem and invertedProblem say so.
    const parsed = (file) => {
      try {
        return JSON.parse(readFileSync(file, "utf8"));
      } catch {
        return null;
      }
    };
    const report = parsed(out);
    const problem =
      run.status === 0
        ? (reportProblem(report) ?? invertedProblem(parsed(invertedOut)))
        : `vitest exited ${run.status ?? run.signal ?? run.error?.message}${report ? `; ${reportProblem(report) ?? "every test passed"}` : ""}`;
    if (problem !== null) {
      process.stderr.write(`\ncaller check FAILED on ${checkedBinary()}: ${problem}\n`);
      return 1;
    }
    const n = report.testResults[0].assertionResults.length;
    process.stdout.write(`\ncaller check passed on ${checkedBinary()}: Tests  ${n} passed (${n}), none skipped.\n`);
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

process.exitCode = main();
