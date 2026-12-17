// The vitest reporter scripts/caller-check.mjs adds (PR #86 round 2): writes
// {"inverted": [<full name>, …]} to the file BJCP_CALLER_CHECK_INVERTED
// names, listing every test registered as expected to fail (vitest's `fails`,
// in any spelling: `it.fails`, the options object's `fails` key, a computed
// or renamed one). Vitest reports such a test as passed when its body fails,
// and clears its errors, so the JSON report can't show it. A `fails` flag set
// inside a test body while it runs (`ctx.task.fails = true`) never reaches
// the reporter: only review catches that. Writes nothing when the variable is
// unset, which the caller check refuses. Plain JavaScript with only `node:`
// built-ins.
import { writeFileSync } from "node:fs";

export default class InvertedTestsReporter {
  /** @param {ReadonlyArray<{ children: { allTests(): Iterable<{ options: { fails?: boolean }; fullName: string }> } }>} testModules */
  onTestRunEnd(testModules) {
    const out = process.env.BJCP_CALLER_CHECK_INVERTED;
    if (!out) return;
    const inverted = [];
    for (const testModule of testModules) {
      for (const test of testModule.children.allTests()) if (test.options.fails) inverted.push(test.fullName);
    }
    writeFileSync(out, JSON.stringify({ inverted }));
  }
}
