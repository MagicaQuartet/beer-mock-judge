// The verdict half of scripts/caller-check.mjs (#71), kept apart so tests can
// import it: importing caller-check.mjs runs the check. No side effects.
// `reportProblem` judges vitest's JSON report, and `invertedProblem` the list
// of tests expected to fail that scripts/caller-check-reporter.mjs writes.

export const CHECKED_FILE = "src/lib/standalone/entry.test.ts";

/**
 * Why vitest's JSON report isn't a clean run of `CHECKED_FILE`, or null when
 * it is: the report covers that one file, at least one test ran, and every
 * test passed (none skipped, todo or failed). The report can't show an
 * unhandled error (vitest 3.2 keeps `success` true and every status
 * `passed`), so the caller also requires vitest's exit code 0.
 * @param {unknown} report vitest's `--reporter=json` output, parsed
 * @returns {string | null}
 */
export function reportProblem(report) {
  if (typeof report !== "object" || report === null || !Array.isArray(report.testResults)) return "vitest wrote no usable report";
  const files = report.testResults;
  const names = files.map((file) => String(file?.name ?? "").replaceAll("\\", "/"));
  if (files.length !== 1 || !names[0].endsWith(`/${CHECKED_FILE}`)) {
    return `the report covers ${names.length === 0 ? "no file" : names.join(", ")}, not ${CHECKED_FILE} alone`;
  }
  const [file] = files;
  const tests = Array.isArray(file.assertionResults) ? file.assertionResults : [];
  if (tests.length === 0) return `no test ran${file.message ? ` (${file.message})` : ""}`;
  const notPassed = tests.filter((test) => test?.status !== "passed");
  if (notPassed.length > 0) {
    const counts = {};
    for (const test of notPassed) counts[test?.status] = (counts[test?.status] ?? 0) + 1;
    const summary = Object.entries(counts)
      .map(([status, n]) => `${n} ${status}`)
      .join(", ");
    return `${summary} of ${tests.length}:\n${notPassed.map((test) => `  - [${test?.status}] ${test?.fullName}`).join("\n")}`;
  }
  if (file.status !== "passed" || report.success !== true) return `the file failed${file.message ? `: ${file.message}` : ""}`;
  return null;
}

/**
 * Why the list scripts/caller-check-reporter.mjs wrote isn't an empty one, or
 * null when it is: a test registered as expected to fail (vitest's `fails`)
 * is reported as passed when its body fails, so `reportProblem` can't see it
 * (PR #86 round 2).
 * @param {unknown} list the reporter's file, parsed
 * @returns {string | null}
 */
export function invertedProblem(list) {
  if (typeof list !== "object" || list === null || !Array.isArray(list.inverted)) {
    return "the reporter wrote no usable list of the tests expected to fail";
  }
  if (list.inverted.length === 0) return null;
  const names = list.inverted.map((name) => `  - [fails] ${name}`).join("\n");
  return `${list.inverted.length} registered as expected to fail (\`fails\`), which vitest reports as passed:\n${names}`;
}
