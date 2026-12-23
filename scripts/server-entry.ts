// The standalone server entry (#60). `npm run build:standalone` compiles this
// file with esbuild into `dist/server/server-entry.js`, next to Next's
// standalone `server.js`; it never runs from the repo. Run it with Node 20.6
// or later (Electron's bundled Node for the desktop app, #61). Everything it
// does lives in src/lib/standalone/entry.ts (`runEntryProcess`), where it is
// tested; this file only hands it the real process, Prisma client and Node
// modules.
//
// Contract for callers (the desktop shell #61, or a person starting it by hand):
//
//   Environment. The entry itself reads only the variables below and refuses
//   to start beside a `.env*` file. Every other variable still reaches Node,
//   Next and Prisma in this process: NODE_OPTIONS can preload code before
//   this entry runs, and DEBUG, NEXT_* and PRISMA_* change their behaviour.
//   So start it with a minimal environment: these variables plus what the
//   platform needs (PATH, HOME or USERPROFILE, SystemRoot on Windows), and
//   SQLITE_TMPDIR: an owner-only folder next to the database, made before
//   every start, where SQLite puts its temporary files (a VACUUM's copy of
//   the whole database among them) on macOS and Linux instead of the shared
//   /var/tmp. Never TMPDIR for this, which Node's os.tmpdir() follows.
//   Windows' SQLite ignores both (README "Contract for callers").
//     DATABASE_URL  required: `file:` + the native absolute path, e.g.
//                   file:/Users/me/beer-mock-judge.db or
//                   file:C:\Users\me\beer-mock-judge.db; `#` is part of the path;
//                   no file:// URL; an optional ?name=value query is kept (1–9
//                   digits for connection_limit, pool_timeout, socket_timeout
//                   (at most 2147483), max_connection_lifetime and
//                   max_idle_connection_lifetime). The folder is created (0700
//                   on macOS and Linux). Written back as validated. Refused in
//                   the bundle or in BJCP_TLS_DIR, or below either: before
//                   anything is created (20), along the path as given, its
//                   real path and each symlink on it, by folder identity too
//                   (a path it can't follow, a link loop, more than 40 links,
//                   a folder it can't read, is refused as well); and right
//                   after SQLite opens it (21), by the file SQLite really
//                   opened and the folder its backups go to, or when either
//                   can't be resolved (a first start leaves an empty file
//                   there). Keep it outside the app folder; to move one, stop
//                   the server and move, never delete or rename, the real
//                   file, the files beside it named after it (-journal, -wal,
//                   -shm) and the backups beside the path given
//                   (<name>.backup-*).
//     PORT          default 3000
//     HOSTNAME      one of this computer's own addresses, or localhost;
//                   default 127.0.0.1 (this machine only); 0.0.0.0 to serve
//                   every interface over IPv4, :: (in any spelling) over
//                   IPv4 and IPv6. Any address that isn't loopback
//                   (127.0.0.1, ::1, localhost), this computer's LAN address
//                   included, makes the server reachable on the LAN (over
//                   plain HTTP unless BJCP_TLS_DIR is set), so README's
//                   trusted-network warning applies.
//                   Refused, each with a message of its own: a multicast
//                   address or the limited broadcast 255.255.255.255; an
//                   IPv6 link-local address (fe80::1), with or without a
//                   zone, which serves no one; 0.0.0.0 in IPv6 form
//                   (::ffff:0.0.0.0), which breaks Next's own requests on
//                   macOS; and any other IPv6 address with a zone
//                   (::1%lo0), which no URL can carry. Refused as not this
//                   computer's address: a subnet's broadcast address
//                   (192.168.0.255). A caller picking from
//                   os.networkInterfaces(), which lists link-local
//                   addresses without their zone, picks a non-internal IPv4
//                   address.
//     BJCP_TLS_DIR  optional (#74): serve HTTPS on HOSTNAME:PORT with a
//                   self-signed certificate kept in this folder (native
//                   absolute path, outside the bundle, and not a folder
//                   holding it, in any spelling; created, and set to 0700 at
//                   every start; key.pem 0600). The folder is the entry's
//                   alone: it replaces key.pem and cert.pem there at every
//                   new certificate, so an operator's own pair is
//                   overwritten. Refused (24): a symlink, another user's
//                   folder, or (macOS, Linux) one below a folder or symlink
//                   another user owns, or below a folder group or others may
//                   write without the sticky bit (every link on the way
//                   followed; one that can't be is refused too; ACLs aren't
//                   seen). Keep it under your own user data folder, never
//                   /tmp. Made on first use, kept while it is valid for 30
//                   days more and names the address served (HOSTNAME, or
//                   for 0.0.0.0/:: the LAN addresses `npm run host` prints,
//                   and BJCP_LAN_ORIGIN's), made again otherwise. Nothing on
//                   PORT answers plain HTTP then, and Next itself listens on
//                   127.0.0.1 only. Never copy, log or back up the key;
//                   delete the folder if it may have been copied. Restart
//                   the entry when the LAN address changes. Refused with
//                   BJCP_LAN_HTTP=1, or with a BJCP_LAN_ORIGIN other than
//                   https://<the address served>:<PORT> (20): a specific
//                   HOSTNAME itself, by value; for 0.0.0.0 one of this
//                   computer's IPv4 addresses; for :: any of its addresses;
//                   none with a loopback HOSTNAME; an IPv4 address in IPv4
//                   form only, never IPv4-mapped ([::ffff:a.b.c.d]), which
//                   the certificate doesn't name. One whose path can't be
//                   followed to tell whether it overlaps the bundle is refused
//                   too (20). Just before Next starts, with or without
//                   BJCP_TLS_DIR, a file named as a database, journal, WAL or
//                   backup anywhere in the bundle, or one starting with a
//                   SQLite database, journal or WAL header in a folder Next
//                   serves without login or in place of one, or a folder or
//                   file in the bundle the check can't read, refuses (25;
//                   moved out of the bundle and BJCP_TLS_DIR, never deleted),
//                   and then a *.pem or *.key file or a symlink in such a
//                   folder (the bundle's public/, .next/static/ or static/),
//                   or one of those folders that is itself a symlink or isn't
//                   a folder (a file in its place without a data header),
//                   refuses (24). On a stop (below), connections still open
//                   10 s after Next's close are closed, upgraded ones
//                   included, on PORT and on Next's own listener alike.
//     BJCP_LOCAL_PORT  with BJCP_TLS_DIR: Next's own plain-HTTP port on
//                   127.0.0.1; default 0 (the OS picks; the ready line says
//                   which); must differ from PORT
//     BJCP_LAN_ORIGIN, BJCP_LAN_HTTP  passed to the app unchanged (the
//                   invite QR's base URL; the plain-HTTP LAN cookie, #59)
//   Overridden: NODE_ENV is production; PRISMA_QUERY_ENGINE_LIBRARY is set to
//   the bundle's engine whatever the caller passed; looking up a package
//   (`require`, `require("#name")` through a package's `imports` map, or
//   `import()`) is confined to the bundle, so NODE_PATH and every
//   node_modules folder above it are ignored. Where Node has
//   `module.registerHooks` the entry registers only that hook, not the
//   deprecated `module.register`; its CommonJS lookup patches (which also
//   cover `imports` maps) stay on every Node. On that path `import()` rests
//   on `module.registerHooks` alone, which the gate tests only on its pinned
//   Node 22.24.0 (#71), so every Node that has it must pass a check before
//   the entry runs on it, with the flag below or without it. From a repo
//   checkout after `npm ci`, on a computer with IPv6 and a LAN IPv4 address
//   on a /30 or wider subnet, whose temp folder (TMPDIR) and every folder
//   above it are, on macOS and Linux, neither writable by group or others
//   without the sticky bit nor owned by anyone but you or root (the real
//   HTTPS starts there run the ancestor check; `chmod go-w` fixes a folder of
//   your own), and, on Windows, in a shell that may create symlinks
//   (Developer Mode or an elevated one):
//     <that node> scripts/caller-check.mjs
//     ELECTRON_RUN_AS_NODE=1 <electron> scripts/caller-check.mjs
//   must exit 0 and print this line on stdout (" (Electron <version>)" only
//   under Electron):
//     caller check passed on Node <version>[ (Electron <version>)], <binary>: Tests  N passed (N), none skipped.
//   Its Node version, and under Electron its Electron version, must be the
//   ones you ship; <binary> is the executable that ran the check, as
//   process.execPath reports it (symlinks resolved). It runs
//   src/lib/standalone/entry.test.ts and fails on any failed, skipped or todo
//   test, on any test registered as expected to fail (`fails`, which vitest
//   reports as passed; scripts/caller-check-reporter.mjs lists them), or when
//   vitest itself exits non-zero (a plain vitest run, or one with `-t`, exits
//   0 when tests are skipped or filtered out). On a Node that can pass, only
//   the LAN skips a test there: the LAN-address tests without a LAN IPv4
//   address, the subnet-broadcast test with only a /31 or /32. Without IPv6
//   sockets the entry's real starts there fail (its port check probes ::1).
//   Tests that skip by operating system, file system or user live in
//   entry-tls-folder.test.ts, which `npm test` runs and the check doesn't
//   (#85; scripts/caller-check.test.ts keeps them out). It has passed with
//   none skipped under Electron 45.8.0's Node (24.24.0) on Linux, macOS
//   arm64, macOS x64 and Windows x64, on the desktop workflow's runners
//   (.github/workflows/desktop.yml); no CI job runs it under a plain Node on
//   Windows or Linux. On a Node without `module.registerHooks`, or where
//   `require()` doesn't load ES modules (`--no-experimental-require-module`
//   in NODE_OPTIONS), it always fails, by design: such a Node takes the flag
//   rule below instead (#77). For Electron, use the `electron` npm package's
//   binary at the shipped version, from the checkout (never inside a
//   packaged app): a binary whose RunAsNode fuse is off starts the app
//   instead, and a signed, hardened one refuses vitest's unsigned native
//   addon. Not confined: a worker thread or Node child process started from
//   the bundle (each has its own loader); the bundle starts none at run time
//   today.
//
//   Node flag. Where `require()` loads ES modules by default and
//   `module.registerHooks` is missing (Node 20.19+ in 20.x, 22.12–22.14 and
//   23.0–23.4), the static imports of an ES module loaded with `require()`
//   are not confined (none in the bundle today), so start Node there with
//   `--no-experimental-require-module`. In the Node that will run the entry:
//   pass it when `process.features.require_module` is true and
//   `require("node:module").registerHooks` is not a function
//   (`requireModuleFlag`). Drop it on Node 22.15+ in 22.x, 23.5+ in 23.x and
//   24+, where the entry confines those imports itself
//   (`module.registerHooks`; run on 22.24.0 and 24.3, and on 22.15 by Node's
//   source, not run). The flag doesn't replace the check above, which that
//   Node needs either way. Never pass it to Node before 20.17, which exits 9
//   ("bad option"); before 20.19 and 22.12 it isn't needed.
//
//   Readiness: one stdout line `BJCP_SERVER_READY {"address":…,"port":…}`
//   once the server listens (READY_PREFIX); find it by that prefix, since the
//   fingerprint line, the bootstrap summary and Next's banner come first.
//   With BJCP_TLS_DIR it adds `"local":"http://127.0.0.1:<n>"` (Next's own
//   listener) and `"tls":{"sha256":"AA:BB:…","regenerated":true|false}` (the
//   fingerprint of the certificate served, for people to compare with their
//   phone's; take it only from here).
//
//   Exit codes (EXIT_CODES): 20 the environment or the bundle is unusable
//   (DATABASE_URL (also a database file in the bundle or in BJCP_TLS_DIR as
//   the check before the open follows its path, or one whose path that check
//   can't follow: a link loop, more than 40 links, a folder it can't read),
//   PORT, HOSTNAME (including an address this computer doesn't have),
//   BJCP_TLS_DIR (also one overlapping the bundle, or whose path can't be
//   followed to tell) or BJCP_LOCAL_PORT (including BJCP_TLS_DIR with
//   BJCP_LAN_HTTP=1, or with a BJCP_LAN_ORIGIN other than
//   https://<the address served>:<PORT> (an IPv4-mapped address in any
//   spelling included)), a variable that turns off the graceful stop
//   (NEXT_MANUAL_SIG_HANDLE, NEXT_CPU_PROF or __NEXT_PRIVATE_CPU_PROFILE, when
//   not empty), a `.env*` file, no query engine for this platform and CPU,
//   native addons blocked (`--permission` without `--allow-addons`, or
//   `--no-addons`), or module lookup that can't be confined), 21 database
//   refused or not prepared (including when the database file SQLite opened,
//   or the folder its backups go to, is in the bundle or in BJCP_TLS_DIR, or
//   either can't be resolved, checked right after the open, before anything is
//   migrated; a first start leaves an empty file), 22 database file (or the
//   backup being written next to it) held by another program, 23 PORT (or
//   BJCP_LOCAL_PORT) in use, 24 the BJCP_TLS_DIR folder can't be created, set
//   to owner-only or written, is a symlink or another user's, sits below a
//   folder or link another user could change (or one whose path can't be
//   followed), or another start held it (or a crashed start's lock there
//   couldn't be removed) for over 5 s (a pair that can't be read is made
//   again, not refused), or, just before Next starts, with or without
//   BJCP_TLS_DIR, once the data check (25) has passed: a key or PEM file or a
//   symlink in a folder Next serves without login (public/, .next/static/,
//   static/), or one of those folders that is itself a symlink or isn't a
//   folder (a file in its place that starts with a data header, or can't be
//   read, is 25's), 25 just before Next starts, with or without
//   BJCP_TLS_DIR, and before the check of 24: a file named as a database,
//   journal, WAL or backup anywhere in the bundle, or one starting with a
//   SQLite database, journal or WAL header in a folder Next serves without
//   login or in place of one (a hard link or a renamed copy counts), or a
//   folder or file in the bundle the check can't read (a data file can't be
//   ruled out); its message says to move the file, with the files named
//   after it, out of the bundle and BJCP_TLS_DIR, never to delete it, 1
//   crash (including, with BJCP_TLS_DIR, the HTTPS listener failing to
//   listen after Next did, or the OS giving Next's listener PORT itself,
//   ELOCALPORT; and a stop once the server is ready that nothing listens for
//   (no SIGTERM cleanup registered), which would leave the server running).
//   Every refusal prints a Korean message on stderr and exits before the port
//   opens.
//
//   Stopping (#80). Once the server is ready, a stop runs Next's own cleanup:
//   nothing new is accepted on PORT (or, with BJCP_TLS_DIR, on Next's own
//   listener either), requests in flight finish, and the process exits 0 once
//   they have. With BJCP_TLS_DIR, connections still open 10 s later
//   (TLS_SHUTDOWN_DEADLINE_MS) are closed then. Without it nothing bounds a
//   request in flight, nor an upgraded connection (`Upgrade: websocket`),
//   which Next leaves open when no route matches it: the process then outlives
//   the stop until the client closes it, or the caller's SIGKILL ends it.
//   Start the entry with an IPC channel (`fork`, or "ipc" in stdio) and stop
//   it with `child.disconnect()` alone, then wait for its `exit` event; that
//   works on every operating system (run on macOS under Node 22.24.0, and
//   under Electron 45.8.0's Node (24.24.0) on Linux, macOS and Windows by
//   the caller check's real-channel tests), and the caller dying closes the
//   channel too. On Windows, though, a child forked without `detached` (as
//   the desktop shell forks the entry) is in a job object that ends it
//   together with its caller (libuv's JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, by
//   reading libuv), racing that close: it may get no drain or only part of
//   one, and a migration or a VACUUM under way is cut off (committed data
//   survives, as after a SIGKILL); that it leaves no orphan was run (win-x64,
//   public run 50038654258). Windows shutting down, restarting or logging
//   off (Electron emits no quit events then, by reading its docs) and the
//   NSIS installer or uninstaller run while the app is open (Stop-Process on
//   the install folder, by reading app-builder-lib) end it with no graceful
//   stop either, with the same losses (README "How to ask"). Still, on
//   Windows `child.disconnect()` is
//   the only graceful stop another program can ask for: Node's `kill()`
//   there ends the process at once, for SIGTERM as for SIGKILL. With a
//   channel, a SIGTERM or SIGINT is the same stop from the moment the
//   entry's code runs, which can be up to about 75 ms after `fork` (macOS;
//   not measured on Windows or Linux); one before that ends the process by
//   the signal, before anything is touched. Only those two are a stop:
//   SIGHUP (a terminal closing) and SIGQUIT keep Node's default at any point
//   and end the process at once. Without a channel (a start by hand) only a
//   signal stops it, and one before the ready line ends the process at
//   once. A second stop while the first drains (a signal after the channel
//   closed, or a second signal) changes nothing. A stop asked for while it
//   starts lets a migration under way finish, and the start's VACUUM (#93) if
//   it has begun (one not yet begun is skipped, and the next start runs it),
//   then exits 0 before Next starts, writing nothing more (with a channel, a
//   write that fails because the caller is gone is ignored); one after Next
//   loaded stops it once the ready line is out. Timing: send SIGKILL, which
//   ends the process with no cleanup, no sooner than 15 s after asking or, if
//   the ready line came after asking, 15 s after that line (the database step
//   is then over, and the cleanup runs at once); before the ready line, wait
//   for the exit, since the stop first waits for the database step, which has
//   no such bound (about 60 s of locked-rename retry, RENAME_RETRY; up to
//   10 min per migration, MIGRATION_TIMEOUT_MS; a VACUUM whose time grows with
//   the file, about 5 ms per MB on an Apple M1 Max). NEXT_MANUAL_SIG_HANDLE,
//   NEXT_CPU_PROF and __NEXT_PRIVATE_CPU_PROFILE turn the graceful stop off and
//   are refused (20). They are the ones the entry refuses, not every setting
//   that changes the stop: the minimal environment above keeps out the rest,
//   namely NODE_OPTIONS preloads (--require, --import), whose own handler can
//   exit and cut the drain; NODE_OPTIONS flags that act on SIGTERM
//   (--heapsnapshot-signal=SIGTERM writes the process memory, members' data,
//   session tokens and the TLS private key included, into the bundle folder at
//   every stop, and its listener keeps the exit 1 below from firing;
//   --report-signal=SIGTERM with --report-on-signal writes a diagnostic report
//   there); and NODE_UNIQUE_ID, which runs the entry as a cluster worker that
//   never becomes ready. A stop once the server is ready that nothing listens
//   for exits 1, rather than leave the server running.
//
//   The caller's half: keep the channel open while the server should run (only
//   Node's IPC channel counts: `fork`, not Electron's utilityProcess); call
//   `child.disconnect()` only while `child.connected` is true (on a closed
//   channel Node emits 'error', ERR_IPC_DISCONNECTED, on the ChildProcess);
//   ignore a ready line that comes after asking; treat any exit after asking
//   as the end of the stop: 0, or 20, 23 or 24 (the checks before the database
//   step), 21 or 22 (the database step), 25 or 24 (the served-folders checks
//   just before Next starts), or 1 (a crash; but 0 when, after the HTTPS
//   listener failed, a SIGTERM or SIGINT came within FRONT_FAILURE_EXIT_MS and
//   ran Next's cleanup), or no code but the signal when a signal came before
//   the entry's code ran (nothing was touched then), was SIGHUP or SIGQUIT, or
//   was the caller's own SIGKILL; start another entry on the same database
//   only after the old one's `exit` (its listeners close at once, the database
//   only at the exit; PORT can be bound again right after: run on macOS,
//   Windows by reading libuv); read the child's stdout and stderr until its
//   `exit`, or pass "ignore" (on Windows a write to a pipe is synchronous, by
//   reading Node's docs, so a pipe nobody reads blocks the entry, its stop
//   included).
//
//   Output: invite codes are redacted in-process, which misses Node's fatal
//   error printer and native writes, so a caller that keeps a log pipes the
//   child's stdout/stderr through `pipeRedacted` (src/lib/host/lan.ts) too.
import http from "node:http";
import Module, { createRequire } from "node:module";
import tls from "node:tls";
import { PrismaClient } from "@/generated/prisma/client";
import { type ModuleInternals, runEntryProcess } from "@/lib/standalone/entry";

void runEntryProcess(process, {
  bundleDir: __dirname,
  moduleApi: Module as unknown as ModuleInternals,
  http,
  tls,
  createClient: (url) => new PrismaClient({ datasourceUrl: url }),
  requireServer: (serverJs) => {
    createRequire(__filename)(serverJs);
  },
});
