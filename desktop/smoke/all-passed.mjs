// Reads a vitest run's output on stdin, echoes it, and exits 0 only when it
// says "Tests  N passed (N)": every test ran and passed, none skipped, todo
// or failed (vitest itself exits 0 with skipped tests).
//
//   <run vitest> 2>&1 | node smoke/all-passed.mjs
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  text += chunk;
  process.stdout.write(chunk);
});
process.stdin.on("end", () => {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\u001b\[[0-9;]*m/g, "");
  const match = /Tests\s+(\d+) passed \((\d+)\)/.exec(plain);
  const ok = match !== null && match[1] === match[2] && Number(match[1]) > 0;
  process.stdout.write(ok ? `all ${match[1]} tests passed, none skipped\n` : "FAIL: not every test ran and passed (see the summary above)\n");
  process.exitCode = ok ? 0 : 1;
});
