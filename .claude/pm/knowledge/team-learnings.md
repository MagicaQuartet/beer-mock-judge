# Team learnings — staging area

Process learnings not yet concrete enough to codify into the profile, a
rubric extension, or a workflow doc. The PM sweeps this during knowledge
triage and promotes entries when they firm up.

## Briefs, issues and invariants

- **When turning a design brief into invariants, walk every terminal or irregular state through every read and write rule.** In #11 the leave/remove, forced-reveal and ABANDONED paths contradicted the blind-phase rules for three review rounds until they were removed. — PR #16
- **Profile short forms point at the file that holds the full rule; they don't restate it**, since a paraphrase drifts. — PR #16
- **An invariant that describes a cascading transaction lists its steps in order**; "before the user row is deleted" beside a reliance on the cascade was unimplementable until numbered. — PR #16
- **Qualify a brief's or erratum's shorthand when copying it into an invariant** ("every mutation requires JUDGING" needed its exceptions); shorthand reads as an absolute rule to an implementer. — PR #16
- **After an erratum, edit or annotate every downstream issue it touches**, or an implementer reading only the issue builds removed features. — #11, #12
- **Before dispatching, check that the files a brief references exist on the PR head the implementer starts from.** `gh issue develop` branches from the remote base at call time, so if a PR merged after the knowledge was read, re-read it there. — PR #4, #112
- **A cap added "to bound X" is checked against everything X does**, and the decision states exactly what it bounds (the headed-room cap misses finished solo rooms). — PR #23, #24
- **Moving code into a shared module can take it out of a risk class's path glob**: update the profile's `## Risk classes` in the same PR. — PR #23
- **`rubric/security.md` is still the empty template; #21 tracks filling it.**

## Writing knowledge

- **Reproduce tool and framework behaviour before recording it, never from memory; check that the cited code does what the entry says; and run a deliberate breakage before claiming what a test or smoke check catches.** Run any "otherwise X happens" claim from a fix prompt first. — PR #20, PR #34, PR #124
- **Checks for a curation PR** (#114, PR #128), each at the PR's head: split decisions on their headings and compare each archive record exactly with the text it replaced; list the records with "Rejected:", "Accepted" or "Trade-off" whose condensed form has none; extract backticked tokens, `#N` and version strings per store before and after, Triggers lines and index Read-when cells included; prove a code diff comment-only with `ts.createPrinter({ removeComments: true })` on both sides, not the raw scanner. Measure budgets with `wc -w` (`gotchas/tooling/agent-shell.md`).
- **Splitting a store**: the old path becomes an index (a Triggers line, then a `File | Covers | Read when` table), and each topic file carries its own Triggers line plus "Part of … (index: …)". — PR #128
- **Read the pinned Node's own `lib/` with `strings <node> | grep <symbol>`**, since its built-in JS is embedded in the binary, to check a claim against that exact version. — PR #92

## Review technique

- **Cheap mutation testing works as a review technique**: one substitution at a time, run vitest, restore (stage real edits first, `gotchas/tooling/agent-shell.md`). Mutants stay import-valid (a ReferenceError is a fake kill), and a survivor counts as "test missing" only if it changes behaviour. Before calling one equivalent, look for an earlier call on the same input and for the file system it ran on; say "untestable here" when only another file system could witness it. — PR #4, PR #17, PR #92; `../findings/testing.md`
- **An implementer's "N/N mutants killed" covers only the mutants they chose.** Reviewers mutate each where-field, scope filter, pre-transaction bound and page gate themselves, and implementers report which classes their set covered. — PR #32
- **Confirm a hang-prone fixture stays outside the caller check three ways**: the mutant on `entry.test.ts` alone (passes), on the sibling file (hangs), and under `node scripts/caller-check.mjs` (full count, none skipped). The caller check has no time limit. — PR #92
- **Run the acceptance smoke on the built bundle before committing a fix for a signal or exit defect**; fake-process tests alone let one fail on the bundle. — PR #89, #90
- **Fixing a CI step that failed early lets the code behind it run for the first time**, so a delta review expects new failures there. — PR #124
- **`gh run view <run> --job <job> --log | grep -E 'PASS|FAIL'` lists every smoke check with its detail**, without downloading artifacts. — PR #119

## Fix prompts, task docs and PR bodies

- **Check every numbered step of a multi-step fix prompt against the code**, not just the headline, and map each step in the reply. — PR #26
- **Write stale-read fix prompts with `withOverrides`** (and `overrideInTx` inside a transaction), never `vi.spyOn` on Prisma delegates (`gotchas/testing/vitest-and-db.md`). — PR #23, PR #30
- **An address mapping that declines an item gives a reason, and the PM checks a refutation against the file before passing it on.** — PR #32
- **Re-check the whole PR body after every address round**, since it becomes the squash commit: diff each hook it names against the code. — PR #26, PR #34
- **A task doc marks which review ids are resolvable threads and which are conversation comments**, and cites the run's log for any file location a fix is built around. — PR #115, PR #124

## Parallel PRs and merges

- **Concurrent PRs editing the same `.claude/pm` files conflict and duplicate entries.** Check the other open PRs' pushed heads, record the merge order, land each rule in one PR, and resolve each rebase step straight to the final text. Before choosing the order, `git merge-tree --write-tree --name-only <headA> <headB>` lists every conflicted file without a checkout (git 2.38+); read the clean hunks too, since they can hide meaning conflicts. — PR #7, PR #16, PR #17, PR #76
- **Verify a knowledge-file merge item by item**: split Triggers lines on ", " and index cells on "; " and ", ", and check the union of both sides; when both sides add to one findings bullet's repeat record ("Seen N×: …", "Repeats (N): …" or "Repeat (PR …)" lines), keep the union and recount. — PR #116, PR #120
- **Check a base merge-in file by file**: a conflicted file holds the union of its four versions' lines; an auto-merged file passes patch-id equality (`git diff <base> <p1> -- <f> | git patch-id` equals `git diff <p2> <merge> -- <f> | git patch-id`). — PR #124

## CI and the gate

- **A macos-15 arm64 job cancelled after about 15 minutes in the queue ("not acquired by Runner … capacity constraints", no steps ran) is infrastructure.** Treat it as not run, re-run only that job, and re-check `gh pr checks` before reviewing. — PR #115, PR #124
- **When the root suite fails in bulk (timeouts near 1,040 s, LAN ENETUNREACH), check whether the machine slept, and re-run the gate from the start.** — PR #124
