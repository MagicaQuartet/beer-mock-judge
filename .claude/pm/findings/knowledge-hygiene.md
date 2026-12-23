# Recurring finding: knowledge hygiene

Triggers: a PR that removes a feature or a domain (a pivot, a rewrite, deleted routes/models), a PR that moves a helper or changes its behaviour or lands issue #N, any PR that edits `.claude/pm/knowledge/**` or `.claude/pm/findings/**` (incl. a `team-learnings.md` entry that names a code helper), a decision superseded within the same PR, a `lockRoom` or conditional `updateMany` whose status list gains CLOSED or TERMINATED, or a guard-table row that adds a status to a write (a write in a status documented as read-only), a new "every X must Y" rule in `invariants/`, a measured number (a time, a size) written into a bullet or a code comment, a new nullable column or migration default that a bound or a JSDoc claim relies on, a test file added beside another with the same basename, a pointer to an epic's lettered part ("#58 B") or a sentence assigning a duty to another issue ("#N must …", "#N adds …"), in knowledge, `src/` comments or a review fix prompt, a gap recorded as "not yet aligned/done", a PM pointer on an issue to a knowledge section, a PR that relaxes a security property (a cookie flag, a header, a check made optional), a Node or library version boundary or a list of Node versions that ran, written into a bullet or a code comment, a PR body or commit that names the documents a change landed in, a change that makes production use a code path the gate skips (`it.runIf`, a newer Node only), an edit inside a hand-wrapped comment block or paragraph (a file header such as `scripts/server-entry.ts`, a JSDoc, a wrapped README list), a command written in a comment for readers to copy, a merge commit in an address round, an issue split into others (#61 into #80–#82), an exit code's wording (README table, `EXIT_CODES`, the script header, decisions.md), an acceptance criterion citing a guarantee from another PR, a precondition on a path and the folders above it (`TMPDIR`), a change to how a process is asked to stop (a signal, an IPC channel) or how it ends (`process.exit`, an `exit` or `beforeExit` listener), a rule about every write or every action added to one area's `invariants/` file (a transaction boundary), a `findings/index.md` row edit, text after a table row's closing pipe, a result an address round changed (a CI run, a pass count), a rule about every exit code's remedy, a curation that splits or condenses a knowledge store (#114), a `decisions-archive.md` record.

Each class ends with how often it was seen and where; the review threads hold the details.

- **Knowledge goes stale after a pivot or rewrite, including in files the PR didn't touch.** Entries keep naming deleted files, symbols and types, and half-rewritten bullets mix the new domain with the old one's terms or closed issue numbers. Grep all of `.claude/pm/knowledge` for the removed domain's terms and for closed issue numbers (`gh issue list --state closed`), and check every named file and symbol still exists. Grep the claim only, not the provenance after the final " — ". — Seen 1×: PR #7
- **When a behaviour, a name, a mechanism or a verified result changes, the old words survive elsewhere.** In the same commit, grep the whole knowledge base, the profile, the README and `src/`, `scripts/` and `desktop/` comments for the old words, and file what a scope guard keeps you from fixing. Forms seen:
  - a helper's behaviour (NFKC → NFC in `cleanUserText`);
  - a helper's location (`requireEntryHead` moved, one bullet kept the old file);
  - a new wording rule beside the old phrasing ("kept at most 14 days");
  - the stop mechanism ("after SIGTERM", "every OS");
  - how a process ends ("as without", "natural end", "`exit` event");
  - a result an address round changed (the caller check passing under Electron 45.8.0);
  - a claim fixed in knowledge but left in a code comment (`desktop/src/backup.ts`);
  - a stale fact fixed in one store but left in another (`servedKeyFiles`' branches in `docs.md`);
  - a pattern called "the real check" in one store while another records its gaps (the remedy grep).

  — Seen 9×: PR #23, #32, #66, #89 (twice), #98, #116, #128 (twice)
- **An exit code's wording drifts between its five copies**: `EXIT_CODES`, the `runServerEntry` JSDoc, the README table, the `scripts/server-entry.ts` header and decisions.md. Write each new case once, paste the same words into all five, and grep all five for the code's number and the old words in the same commit. One source, with the others pointing to it, would end the class. — Seen 5×: PR #78, #86, #89, #92 (after PR #66, #70)
- **Stale "#N" pointers live in `src/` comments too.** After #N lands, future-tense pointers ("#12 adds…") remain, as do the profile's `## Risk classes` path annotations. The implementer of #N runs `grep -rn '#N' src .claude/pm` before opening the PR and rewrites each pointer to present tense or a code pointer. — Seen 3×: PR #26, #32, #35
- **Duties and planned changes are written where their owner's grep won't find them, or as lasting facts.** Before writing "#N covers X" or "#N must X", in knowledge or a fix prompt, check with `gh issue view N --comments` on every candidate issue. The forms:
  - A fact a planned issue changes is phrased "as of <sha>; #N changes it".
  - Sub-issues are named by number, never by the epic's letter ("#58 B").
  - A duty for an unbuilt issue is written "#N must …", not in the present tense.
  - After an issue is split, grep for the umbrella's number and re-point each duty.
  - A gap written "not yet done/aligned" carries its tracking issue.
  - A PM pointer on an issue names a section that already holds the rule.
  - A PR that relaxes a security property searches the open issues for planned changes to the same artifact (`gh issue list --state open --json number,title,body`), then annotates both sides.

  — Seen 4×: PR #30, #64 (twice), #78
- **A finding that narrows a gotcha's advice must edit the gotcha in the same PR**, and review rules belong in `findings/` or `rubric/`, not `gotchas/`. **A fact about a code helper belongs in its `gotchas/` entry** (and Triggers line); `team-learnings.md` only points to it. — Seen 2×: PR #30, #34
- **A finding that a diff touching only its named file can't reach.** Any edit to a findings file updates, in the same commit, the file's Triggers line, and its `findings/index.md` row's cells when it adds a class or a main path (the index names only the main signals since #114; the Triggers line holds them all). Each signal needs a code-side form that a diff touching only the named file or symbol matches, since "any knowledge edit" adds no reach. After editing `index.md`, `grep -n '^| ' .claude/pm/findings/index.md | grep -v '|$'` must print nothing. Escape `|` inside a code span as `\|` (GFM splits cells there). Render it with `gh api -X POST /markdown -f mode=gfm -F text=@.claude/pm/findings/index.md` and look at each cell. — Seen 8×: PR #30/#31, #35, #45, #66, #70, #89, #92, #125
- **A decision superseded or corrected within the same PR.** An entry new in the PR is edited in place. One already on the base branch follows `decisions.md`'s supersede-then-archive rule and never keeps wrong text with nothing pointing away from it. Moved helpers named in `invariants/` get the same check. After each address round, re-read every knowledge entry the PR added. — Seen 2×: PR #37, #41
- **A PR that adds a write to a status documented as read-only leaves the older read-only statements unqualified.** When the guard table gains a status, grep `read-only` and `읽기 전용` across `src/` and `invariants/` and qualify each hit. — Seen 1×: PR #45
- **A new "every X must Y" rule is worded broader than the code obeys.** Before recording it, grep every existing X site and scope the rule, or name the exceptions. Forms:
  - Writes: the head's LOBBY edits bump `Room.version` on purpose.
  - Stored data: say whether a new bound covers rows that predate it, and what happens to a legacy row already over it ("every row written since PR #N").
  - Version facts: name each Node version that ran, never a range, beside the claim in every place it lands, code comments included. Name the docs or source as the origin of the rest, after reading the API's history table on nodejs.org. Reread every version claim in the commit that records this rule too.
  - Addresses: name a check's real scope ("loopback") and its exceptions together.
  - Remedies: grep each exit code's remedies in every verb form after stripping negations, `지[우운울웠워웁]|제거|삭제|설치|업데이트|업그레이드`; the narrower `지[우운워웁]` class misses 지울, 지웠, 제거 and 업그레이드 (`privacy-copy.md`, #121).

  — Seen 8×: PR #45, #49, #70, #73 (twice), #78, #92, #119
- **A merge in an address round changed content without either parent saying so.** Review a merge's own changes with `git show --cc <merge>`, and keep a merge to conflict resolution, with anything new in its own commit. — Seen 1×: PR #78
- **An acceptance criterion citing "the guarantee from PR #N" was checked on only one path it names.** Check it on every path, at run time as well as build time. — Seen 1×: PR #78
- **A measured number restated outside its decision drifts.** A measured number lives in the decision that records how it was measured. Invariants, findings and code comments point to it. — Seen 1×: PR #49
- **A summary of where a change landed ("X and Y now say …") wasn't checked.** Before writing one in a PR body, a commit or a history line, grep each file or section it names. — Seen 3×: PR #70, #86, #125
- **A bare test-file name that two files share.** Name a test file by its full path whenever another file has the same basename (`find src -name '<basename>'`). When you add one, fix the existing bare pointers. — Seen 1×: PR #49
- **Text spliced inside a bullet made its provenance read wrong**, so "Open items are tracked in #18" seemed to cover the new passages. Extend a bullet after its rule and record the repeat in the file's own format (the "Seen N×: …" list here, "Repeats (N): …" in `testing/`, an indented "Repeat (PR #N, date)" line elsewhere), updating any count; never insert before its closing pointer. — Seen 1×: PR #66
- **A change that moves production onto a path the gate doesn't run named only some of its tests.** Name every test that covers it with an exact command and the result to require (`../knowledge/gotchas/testing/runs-and-timing.md`), and open a tracking issue to bring it into the gate. — Seen 1×: PR #70 (#71)
- **An edit spliced into a hand-wrapped comment block without rewrapping it.** Rewrap the whole paragraph to the block's width and check each block touched (`awk 'length > 79'`). Put a command readers will copy on its own line, even past the width. — Seen 2×: PR #70, #86
- **A precondition worded "no folder above X" leaves X out.** Write "X and every folder above it", and say where the rule applies. — Seen 1×: PR #86
- **Condensing a store loses live content.** Check a curation, split or condense at the PR's head against the text it replaced (`../knowledge/team-learnings.md` "Checks for a curation PR"). Forms:
  - a later condense drops what an earlier commit in the same PR added;
  - a "#N must" duty becomes a fact and loses its anchor;
  - a scoped "every X" rule loses its scope;
  - path signals a past hygiene fix added are dropped (PR #66);
  - platform, version and "read, not run" or "unverified" qualifiers are dropped;
  - accepted-risk and fail-closed clauses are dropped from decisions;
  - open legal-check items survive only in the archive;
  - a re-pointed reference lands on a neighbouring topic file, or a moved file's relative links come out one level short.

  — Seen 1×: PR #128
- **A rule that binds every member-data write was placed in one area's file**, whose Triggers the governed code doesn't match. Put a rule where its trigger lives (here `invariants/db.md`), with at most a one-line pointer in the area that prompted it. — Seen 1×: PR #89
