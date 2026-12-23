// The packaged-server smoke (§10 (b), §13 items 3, 4, 5 and 11; #123), run in
// CI on each runner after `npm run dist`; never on the developer's machine
// with an Electron binary (profile "Agent safety"). desktop/smoke/README.md
// describes every driver.
//
//   node smoke/packaged-server.mjs --exec <binary> --server <Resources/server> --port <n>
//
// It forks the bundle the way the app does (build/smoke-lib.js: the app's own
// env builder, Node flags and fork options, D2/D2a) with the packaged
// Electron binary in RUN_AS_NODE mode as `--exec`, in a data folder whose path
// holds Hangul and a space (under the account's real %LOCALAPPDATA% on
// Windows, where the app keeps its data), and checks: the ready line; `/` and
// `/styles` on `local`; a pinned HTTPS GET on PORT with the ready line's
// fingerprint; an empty reply to plain HTTP on PORT; the TLS folder's and
// key's modes (macOS) or ACL by SID (Windows, against a control folder that
// grants Everyone); a response under way finishing across an IPC stop that
// exits 0; a second start reusing the certificate; exits 20, 21 (a file that
// isn't a database as the database, left byte for byte as it was), 22 (this
// driver holds the database's lock), 23 and 24 reaching the parent; on
// Windows, a start from a copy of the bundle (at an ASCII path under the real
// %LOCALAPPDATA%) whose files in public/ and .next/static/ are WOF-compressed
// (compact /exe, shown by each file's stored size), which must not exit 24;
// and no ERR_ACCESS_DENIED from Next writing into the bundle under --permission.
// Prints one PASS/FAIL line per check, or SKIP for a check whose control or
// precondition failed (that one's FAIL counts), and exits 1 on any failure.
import { fork, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import * as fs from "node:fs";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const lib = createRequire(import.meta.url)("../build/smoke-lib.js");

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1 || !process.argv[index + 1]) throw new Error(`--${name} is required`);
  return process.argv[index + 1];
}

const exec = path.resolve(arg("exec"));
const serverDir = path.resolve(arg("server"));
const port = Number(arg("port"));
const win32 = process.platform === "win32";
// On Windows the app's data folder is under %LOCALAPPDATA%, whose inherited ACL is the TLS key's
// only protection (no owner or ancestor check there): the folders here sit beside it, not on the
// runner's work drive.
const root = path.join(realpathSync.native(win32 ? process.env.LOCALAPPDATA : os.tmpdir()), `맥주 모의 심사 smoke ${process.pid}`);

let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}\n`);
}
/**
 * A check that says something only once its control or precondition passed, printed as SKIP when
 * that failed: never a PASS. Only for a control that is itself a check, whose FAIL already counts.
 */
function skip(name, reason) {
  process.stdout.write(`SKIP ${name} — skipped: ${reason}\n`);
}
/** `check`, or `skip` with `reason` when the control (`controlOk`) failed. */
function gated(controlOk, reason, name, ok, detail) {
  if (controlOk) check(name, ok, detail);
  else skip(name, reason);
}
/** A tool's output for a check's detail: its end, at most `max` characters. */
const bounded = (text, max = 1500) => (text ?? "").trim().slice(-max);

function setup(name) {
  const paths = lib.appPaths(path.join(root, name, "BeerMockJudge"));
  // As the app does before every fork.
  lib.prepareFolders(paths, fs, process.platform);
  return paths;
}

/** Forks the entry of `bundle` (the packaged server) as the app does; resolves when it exits. */
function start(paths, extraEnv = {}, bundle = serverDir) {
  const env = { ...lib.buildServerEnv({ platform: process.platform, parentEnv: process.env, paths, port }), ...extraEnv };
  const child = fork(path.join(bundle, "server-entry.js"), [], {
    ...lib.serverForkOptions({ env, execArgv: lib.serverExecArgv(paths), serverDir: bundle }),
    execPath: exec,
  });
  const run = { child, stdout: [], stderr: [], ready: null, exited: null };
  run.readyPromise = new Promise((resolve) => (run.resolveReady = resolve));
  const lines = lib.createLineSplitter((line) => {
    run.stdout.push(line);
    const parsed = lib.parseReadyLine(line, port);
    if (parsed) {
      run.ready = parsed;
      run.resolveReady(parsed);
    }
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => lines.push(chunk));
  child.stderr.on("data", (chunk) => run.stderr.push(chunk));
  run.exit = new Promise((resolve) => {
    const done = (exited) => {
      if (run.exited) return;
      run.exited = exited;
      lines.end();
      run.resolveReady(null);
      resolve(run.exited);
    };
    child.on("exit", (code, signal) => done({ code, signal }));
    // A fork that can't start (ENOENT) emits 'error' and no 'exit'.
    child.on("error", (error) => {
      run.stderr.push(`[fork error] ${error.message}`);
      if (child.pid === undefined) done({ code: null, signal: null, error: error.code ?? error.message });
    });
  });
  return run;
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: timed out after ${ms} ms`)), ms)))]).finally(() =>
    clearTimeout(timer),
  );
}

function get(url, options = {}, onResponse = () => {}) {
  return new Promise((resolve) => {
    const client = url.startsWith("https:") ? https : http;
    const request = client.get(url, { ...options, agent: false, timeout: 20_000 }, (response) => {
      // Read before the body ends: the socket is detached from the response then.
      const fingerprint = response.socket?.getPeerCertificate?.()?.fingerprint256;
      onResponse();
      const chunks = [];
      response.on("data", (c) => chunks.push(c));
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8"), fingerprint }));
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", (error) => resolve({ error: error.code ?? error.message }));
  });
}

/** Waits for the ready line; on a timeout stops the child (by its handle) and returns null. */
async function awaitReady(run, what) {
  try {
    return await withTimeout(run.readyPromise, 180_000, what);
  } catch (error) {
    process.stdout.write(`${error.message}; stopping pid ${run.child.pid}\n`);
    run.child.kill("SIGKILL");
    await withTimeout(run.exit, 10_000, `${what}: kill`).catch(() => {});
    return null;
  }
}

/** What a failed start printed, for the check's detail. */
const output = (run) => ({ exit: run.exited, stdout: run.stdout.slice(-20).join("\n"), stderr: run.stderr.join("").slice(-2000) });

/**
 * The binary runs as Node at all (RUN_AS_NODE), then under the app's
 * permission flags, each with a minute's limit: a failure here explains a
 * start that never prints its ready line, and stops the run early.
 */
function preflight(paths) {
  const env = { ELECTRON_RUN_AS_NODE: "1", ...(process.env.PATH ? { PATH: process.env.PATH } : {}) };
  const script = "console.log(JSON.stringify({ node: process.version, electron: process.versions.electron ?? null, permission: Boolean(process.permission) }))";
  let ok = true;
  for (const [what, args] of [
    ["runs as Node", ["-e", script]],
    ["runs as Node under the app's permission flags", [...lib.serverExecArgv(paths), "-e", script]],
  ]) {
    const started = Date.now();
    const result = spawnSync(exec, args, { env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
    const passed = result.status === 0 && result.stdout.includes('"node"');
    ok &&= passed;
    check(`preflight: the binary ${what}`, passed, {
      status: result.status,
      signal: result.signal,
      error: result.error?.code,
      ms: Date.now() - started,
      stdout: result.stdout?.slice(-500),
      stderr: result.stderr?.slice(-1500),
    });
  }
  return ok;
}

async function stopAndWait(run, what) {
  if (run.child.connected) run.child.disconnect();
  const exit = await withTimeout(run.exit, 60_000, what);
  return exit;
}

/**
 * The SDDL of each of `targets`, the full SIDs Windows reads from it (its owner's, and each DACL
 * entry's in order: `RawSecurityDescriptor`, which resolves SDDL's aliases such as `LA`, the
 * runner's own account, on this computer), and the account's SID, from PowerShell (Windows): by
 * SID, never by account name, which Windows localizes. The paths go in through the environment, one
 * variable each (no JSON: Windows PowerShell's ConvertFrom-Json hands an array on as one object),
 * and only ASCII comes back, so no console code page is involved. A Get-Acl error stops the script.
 */
function sddlOf(targets) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "'USER ' + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    `for ($i = 0; $i -lt ${targets.length}; $i++) { ` +
      "$sddl = (Get-Acl -LiteralPath ([Environment]::GetEnvironmentVariable('SMOKE_ACL_' + $i))).Sddl; " +
      "'SDDL ' + $i + ' ' + $sddl; " +
      "$raw = New-Object System.Security.AccessControl.RawSecurityDescriptor -ArgumentList $sddl; " +
      "'OWNER ' + $i + ' ' + $(if ($null -ne $raw.Owner) { $raw.Owner.Value } else { '-' }); " +
      "$sids = New-Object System.Collections.Generic.List[string]; " +
      "if ($null -ne $raw.DiscretionaryAcl) { for ($j = 0; $j -lt $raw.DiscretionaryAcl.Count; $j++) { $ace = $raw.DiscretionaryAcl[$j]; " +
      "if ($null -ne $ace.SecurityIdentifier) { $sids.Add($ace.SecurityIdentifier.Value) } else { $sids.Add('-') } } }; " +
      "'ACES ' + $i + ' ' + ($sids -join ',') }",
  ].join("; ");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, ...Object.fromEntries(targets.map((target, i) => [`SMOKE_ACL_${i}`, target])) },
    encoding: "utf8",
    timeout: 60_000,
  });
  const lines = (result.stdout ?? "").split(/\r?\n/).map((line) => line.trimEnd());
  /** The value of the line `<key> <i> <value>` (empty when the value is), or null without one. */
  const field = (key, i) => {
    const line = lines.find((l) => l === `${key} ${i}` || l.startsWith(`${key} ${i} `));
    return line === undefined ? null : line.slice(`${key} ${i}`.length).trim();
  };
  const user = lines.find((line) => line.startsWith("USER "))?.slice(5).trim() ?? null;
  const sddl = targets.map((_, i) => field("SDDL", i));
  const resolved = targets.map((_, i) => {
    const owner = field("OWNER", i);
    const aces = field("ACES", i);
    if (owner === null || aces === null) return null;
    return { owner: owner === "-" ? null : owner, aces: aces === "" ? [] : aces.split(",").map((sid) => (sid === "-" ? null : sid)) };
  });
  return { status: result.status, user, sddl, resolved, stderr: (result.stderr ?? "").slice(-1000) };
}

/**
 * Windows: only SYSTEM, the Administrators group and the account itself may be in the TLS folder's
 * and the key's ACL, or own them (an owner can always read and change the DACL), as %LOCALAPPDATA%
 * gives them (no Everyone, Users, Authenticated Users, Guests or Interactive), judged on the full
 * SIDs Windows resolves (`daclProblems`). The control: a folder beside them granted Everyone must
 * be flagged, or the check sees nothing.
 */
function aclCheck(paths) {
  const control = path.join(root, "acl-control");
  mkdirSync(control, { recursive: true });
  const granted = spawnSync("icacls.exe", [control, "/grant", "*S-1-1-0:(OI)(CI)R"], { encoding: "utf8", timeout: 60_000 });
  const targets = [paths.tls, path.join(paths.tls, "key.pem"), control];
  const { status, user, sddl, resolved, stderr } = sddlOf(targets);
  const problems = sddl.map((text, i) => (text === null || user === null || resolved[i] === null ? ["no SDDL or SIDs read"] : lib.daclProblems(text, user, resolved[i])));
  // The control first: without it, "nothing flagged" below says nothing.
  const controlOk = granted.status === 0 && status === 0 && problems[2].some((problem) => problem.startsWith("allows WD"));
  check("Windows ACL control: a folder granted Everyone (icacls) is flagged", controlOk, {
    icacls: granted.status,
    control: sddl[2],
    resolved: resolved[2],
    problems: problems[2],
  });
  gated(
    controlOk,
    "the ACL control flagged nothing",
    "Windows: tls/ and key.pem under %LOCALAPPDATA% let in only SYSTEM, Administrators and the account, and are owned by one of them (by full SID)",
    status === 0 && problems[0].length === 0 && problems[1].length === 0,
    { user, tls: sddl[0], key: sddl[1], resolved: resolved.slice(0, 2), problems: problems.slice(0, 2), stderr },
  );
}

/**
 * The `count` largest scripts and style sheets under `dir` of at least `min` bytes: text WOF can
 * compress (a font already compressed may be left as it was), and big enough that NTFS doesn't
 * keep it in its file record.
 */
function largestFiles(dir, count, min) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(js|css)$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => ({ file, size: statSync(file).size }))
    .filter(({ size }) => size >= min)
    .sort((a, b) => b.size - a.size)
    .slice(0, count)
    .map(({ file }) => file);
}

/** Runs `script` in Windows PowerShell with `env` added to this process's environment. */
function powershell(script, env, timeout = 60_000) {
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, ...env }, encoding: "utf8", timeout });
}

/**
 * A volume's file system (`DriveInfo.DriveFormat`, through PowerShell), for the WOF check's detail:
 * WOF needs NTFS and the WOF driver on that volume. Not `fsutil fsinfo volumeinfo`, which failed
 * with Error 3 for C:\ and D:\ spawned from here on the runner
 * (gotchas/tooling/windows-and-binaries.md). The drive goes in through the environment, never into
 * the script's text.
 */
function volumeInfo(drive) {
  const info = powershell("$ErrorActionPreference = 'Stop'; 'FS ' + [System.IO.DriveInfo]::new([Environment]::GetEnvironmentVariable('SMOKE_DRIVE')).DriveFormat", {
    SMOKE_DRIVE: drive,
  });
  const fileSystem = lib.fileSystemName(info.stdout ?? "");
  return { drive, status: info.status, fileSystem, ...(fileSystem === null ? { stdout: bounded(info.stdout, 500), stderr: bounded(info.stderr, 500) } : {}) };
}

/**
 * Each of `files`' length and stored size, as the raw text PowerShell printed (null without that
 * line; `wofFileProblems` parses and judges them): the length from `Get-Item`, the stored size from
 * `GetCompressedFileSizeW` (kernel32, through Add-Type), which counts what the file takes on disk, so
 * a WOF-compressed file's is below its length. A failed call (`INVALID_FILE_SIZE`) prints its error
 * instead of a size. The paths go in through the environment, one variable each, never into the
 * script's text; the C# string's quotes are `[char]34`, so the command line holds none. Only ASCII
 * comes back. Any error stops the script, so the sizes after it are missing.
 */
function storedSizes(files) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$q = [char]34",
    "Add-Type -Namespace BmjSmoke -Name Wof -MemberDefinition ('[DllImport(' + $q + 'kernel32.dll' + $q + ', CharSet = CharSet.Unicode, SetLastError = true)] " +
      "public static extern uint GetCompressedFileSizeW(string lpFileName, out uint lpFileSizeHigh);')",
    `for ($i = 0; $i -lt ${files.length}; $i++) { ` +
      "$p = [Environment]::GetEnvironmentVariable('SMOKE_WOF_' + $i); " +
      "'LENGTH ' + $i + ' ' + (Get-Item -LiteralPath $p).Length; " +
      "[uint32]$high = 0; " +
      "$low = [BmjSmoke.Wof]::GetCompressedFileSizeW($p, [ref]$high); " +
      "$err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error(); " +
      "if ($low -eq [uint32]::MaxValue) { 'STORED ' + $i + ' error ' + $err } " +
      "else { 'STORED ' + $i + ' ' + (([uint64]$high -shl 32) -bor [uint64]$low) } }",
  ].join("; ");
  const result = powershell(script, Object.fromEntries(files.map((file, i) => [`SMOKE_WOF_${i}`, file])), 120_000);
  const lines = (result.stdout ?? "").split(/\r?\n/).map((line) => line.trimEnd());
  /** The text after `<key> <i> `, or null without that line. */
  const field = (key, i) => {
    const line = lines.find((l) => l.startsWith(`${key} ${i} `));
    return line === undefined ? null : line.slice(`${key} ${i} `.length);
  };
  return {
    status: result.status,
    error: result.error?.code,
    readings: files.map((_, i) => ({ length: field("LENGTH", i), stored: field("STORED", i) })),
    stderr: bounded(result.stderr, 1000),
  };
}

const WOF_START = "a start from the bundle with WOF-compressed files in public/ and .next/static/ is ready (no exit 24)";
const WOF_SERVED = "the WOF-compressed files are served as they were";
const WOF_STOP = "the WOF start's stop exits 0";
const WOF_DENIED = "WOF start: nothing under --permission was denied (no ERR_ACCESS_DENIED)";

/**
 * Windows: WOF compression (`compact /exe`, what CompactOS uses) stores a file's data compressed
 * behind a reparse point that the WOF filter hides while it runs
 * (gotchas/tooling/windows-and-binaries.md; OneDrive's placeholders, which libuv lists as links,
 * are #126). A copy of the bundle gets WOF-compressed files in public/ and .next/static/ (the
 * folders the entry checks for keys and links before Next serves them), and a start from it must
 * be ready, not exit 24, and serve those files unchanged.
 * The packaged bundle itself stays as built.
 *
 * The control measures the compression itself: compact must report each file [OK], and each
 * file's stored size (`GetCompressedFileSizeW`) must be below its length (`wofFileProblems`). Only
 * then do the start, its served files, its stop and its ERR_ACCESS_DENIED check say anything;
 * otherwise they are skipped, never passed. `fsutil reparsepoint query` of each file is a
 * diagnostic line, not part of the verdict. The copy sits at an ASCII path (`wofCheckFolder`:
 * `bmj-wof-check` under the real %LOCALAPPDATA%, on the volume an install lives on), so nothing but
 * WOF differs from a plain install; compact's output, the sizes read and that volume's file system
 * go in the detail, with the runner's work drive's file system as a diagnostic line. The copy goes
 * through Node's JS walk (`copyFolderProblems`, gotchas/tooling/windows-and-binaries.md).
 */
async function wofCheck() {
  const dependents = [WOF_START, WOF_SERVED, WOF_STOP, WOF_DENIED];
  const work = volumeInfo(path.parse(path.resolve(process.env.RUNNER_TEMP ?? process.cwd())).root);
  process.stdout.write(`WOF diagnostic: the runner's work drive ${JSON.stringify(work)}\n`);
  const wofRoot = lib.wofCheckFolder(process.env);
  const removal = wofRoot === null ? "no WOF copy folder: it needs RUNNER_TEMP and a readable %LOCALAPPDATA%" : lib.scratchRemovalProblem(wofRoot);
  check(`WOF: the copy's folder ${wofRoot ?? "(none)"} may be replaced`, removal === null, removal ?? undefined);
  if (removal !== null) {
    for (const name of dependents) skip(name, "no WOF copy");
    return;
  }
  rmSync(wofRoot, { recursive: true, force: true });
  const copy = path.join(wofRoot, "server");
  const copyProblems = lib.copyFolderProblems(serverDir, copy, ["server-entry.js", "server.js", path.join(".next", "static")]);
  check(`WOF: the bundle was copied whole to ${copy}, server-entry.js, server.js and .next/static included`, copyProblems.length === 0, copyProblems);
  if (copyProblems.length > 0) {
    for (const name of dependents) skip(name, "no WOF copy");
    return;
  }
  const publicFile = path.join(copy, "public", "wof-check.txt");
  mkdirSync(path.dirname(publicFile), { recursive: true });
  const publicText = "WOF-compressed by desktop/smoke/packaged-server.mjs (#123)\n".repeat(2048);
  writeFileSync(publicFile, publicText);
  const statics = largestFiles(path.join(copy, ".next", "static"), 3, 16 * 1024);
  const files = [publicFile, ...statics];
  const compacted = spawnSync("compact.exe", ["/c", "/exe:xpress4k", ...files], { encoding: "utf8", timeout: 120_000 });
  // A diagnostic only: while the WOF filter runs, a WOF file shows no reparse point
  // (gotchas/tooling/windows-and-binaries.md).
  const queries = files.map((file) => {
    const query = spawnSync("fsutil.exe", ["reparsepoint", "query", file], { encoding: "utf8", timeout: 60_000 });
    return { file: path.relative(copy, file), status: query.status, stdout: bounded(query.stdout, 400), stderr: bounded(query.stderr, 200) };
  });
  process.stdout.write(`WOF diagnostic, not part of the verdict: fsutil reparsepoint query ${JSON.stringify(queries)}\n`);
  const sizes = storedSizes(files);
  const readings = files.map((file, i) => ({ file: path.relative(copy, file), ...sizes.readings[i] }));
  const problems = [
    ...(statics.length === 0 ? ["no script or style sheet of 16 KiB in .next/static"] : []),
    ...lib.wofFileProblems({ status: compacted.status, stdout: compacted.stdout ?? "" }, readings),
  ];
  const made = problems.length === 0;
  const detail = {
    volume: volumeInfo(path.parse(copy).root),
    compact: { status: compacted.status, error: compacted.error?.code, stdout: bounded(compacted.stdout), stderr: bounded(compacted.stderr, 500) },
    sizes: { status: sizes.status, error: sizes.error, readings, stderr: sizes.stderr },
    problems,
  };
  check(
    "WOF control: compact /exe:xpress4k compressed each test file in public/ and .next/static/ ([OK], and GetCompressedFileSizeW below its length)",
    made,
    made ? detail : `the runner showed no WOF-compressed file — ${JSON.stringify(detail)}`,
  );
  if (!made) {
    for (const name of dependents) skip(name, "the WOF control showed no compressed file");
    return;
  }
  const run = start(setup("wof"), {}, copy);
  const ready = await awaitReady(run, "WOF start");
  check(WOF_START, ready?.kind === "ready", ready ?? output(run));
  if (ready?.kind !== "ready") {
    for (const name of [WOF_SERVED, WOF_STOP, WOF_DENIED]) skip(name, "the WOF start wasn't ready");
    return;
  }
  const { local } = ready.ready;
  const servedPublic = await get(`${local}/wof-check.txt`);
  const staticFile = statics[0];
  const staticUrl = `${local}/_next/static/${path.relative(path.join(copy, ".next", "static"), staticFile).split(path.sep).join("/")}`;
  const servedStatic = await get(staticUrl);
  check(
    WOF_SERVED,
    servedPublic.status === 200 && servedPublic.body === publicText && servedStatic.status === 200 && servedStatic.body === readFileSync(staticFile, "utf8"),
    { public: servedPublic.status ?? servedPublic.error, static: servedStatic.status ?? servedStatic.error },
  );
  const exit = await stopAndWait(run, "WOF stop");
  check(WOF_STOP, exit.code === 0, exit);
  noAccessDenied(run, "WOF start", true);
}

/**
 * No ERR_ACCESS_DENIED in a start's stderr: says something only about a start that became ready
 * and served (`ran`), so it is skipped otherwise.
 */
function noAccessDenied(run, what, ran) {
  const text = run.stderr.join("");
  gated(ran, `the ${what} wasn't ready`, `${what}: nothing under --permission was denied (no ERR_ACCESS_DENIED)`, !text.includes("ERR_ACCESS_DENIED"), text.slice(-2000));
}

async function main() {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  process.stdout.write(`exec ${exec}\nserver ${serverDir}\ndata root ${root}\n`);

  // 1. A start in a Hangul path with a space.
  const paths = setup("main");
  if (!preflight(paths)) throw new Error("the binary doesn't run as Node; the starts below would only time out");
  const first = start(paths);
  const ready = await awaitReady(first, "first ready line");
  check("ready line (first start)", ready?.kind === "ready", ready ?? output(first));
  if (ready?.kind !== "ready") throw new Error("no server");
  const { local, sha256 } = ready.ready;
  check("first start made a certificate", ready.ready.regenerated === true);

  const home = await get(`${local}/`);
  check("GET / on local", home.status === 200, home.status ?? home.error);
  const styles = await get(`${local}/styles`);
  check("GET /styles on local", styles.status === 200 && styles.body.includes("<html"), styles.status ?? styles.error);

  const certPem = readFileSync(path.join(paths.tls, "cert.pem"));
  const pinned = await get(`https://127.0.0.1:${port}/styles`, { ca: certPem, servername: "127.0.0.1" });
  check("pinned HTTPS GET /styles on PORT", pinned.status === 200, pinned.status ?? pinned.error);
  check("served certificate matches the ready line's fingerprint", pinned.fingerprint === sha256 && new X509Certificate(certPem).fingerprint256 === sha256, {
    served: pinned.fingerprint,
    ready: sha256,
  });
  // Says something only when PORT answers HTTPS: a closed port gives no answer either.
  const plain = await get(`http://127.0.0.1:${port}/`);
  gated(pinned.status === 200, "PORT didn't answer the pinned HTTPS GET", "plain HTTP on PORT gets no answer", plain.status === undefined, plain.status ?? plain.error);

  const dataFiles = statSync(paths.database, { throwIfNoEntry: false });
  check("database created under the Hangul path", Boolean(dataFiles?.isFile()), paths.database);
  if (!win32) {
    check("tls folder is 0700", (statSync(paths.tls).mode & 0o777) === 0o700, (statSync(paths.tls).mode & 0o777).toString(8));
    check("key.pem is 0600", (statSync(path.join(paths.tls, "key.pem")).mode & 0o777) === 0o600);
  } else {
    aclCheck(paths);
  }

  // 2. A response already under way when the stop is asked finishes, and the stop exits 0.
  const flown = await get(`${local}/styles`, {}, () => first.child.connected && first.child.disconnect());
  const firstExit = await stopAndWait(first, "first stop");
  check("response under way during the stop completed", flown.status === 200 && flown.body.includes("</html>"), flown.status ?? flown.error);
  check("IPC disconnect stops with exit 0", firstExit.code === 0, firstExit);
  noAccessDenied(first, "first start", true);

  // 3. A second start on the same data reuses the certificate.
  const second = start(paths);
  const again = await awaitReady(second, "second ready line");
  check("ready line (second start)", again?.kind === "ready", again ?? output(second));
  check("second start reused the certificate", again?.ready?.regenerated === false && again?.ready?.sha256 === sha256);
  const secondExit = await stopAndWait(second, "second stop");
  check("second stop exits 0", secondExit.code === 0, secondExit);
  noAccessDenied(second, "second start", again?.kind === "ready");

  // 4. Exits 20, 23 and 24 reach the parent.
  const lanHttp = start(setup("exit20"), { BJCP_LAN_HTTP: "1" });
  const exit20 = await withTimeout(lanHttp.exit, 60_000, "exit 20");
  check("BJCP_LAN_HTTP=1 with BJCP_TLS_DIR exits 20", exit20.code === 20, { exit: exit20, stderr: lanHttp.stderr.join("").slice(-500) });

  const blocker = net.createServer();
  await new Promise((resolve, reject) => blocker.once("error", reject).listen(port, "127.0.0.1", resolve));
  const busy = start(setup("exit23"));
  const exit23 = await withTimeout(busy.exit, 60_000, "exit 23");
  blocker.close();
  check("PORT in use exits 23", exit23.code === 23, { exit: exit23, stderr: busy.stderr.join("").slice(-500) });

  const blocked = setup("exit24");
  rmSync(blocked.tls, { recursive: true });
  writeFileSync(blocked.tls, "not a folder");
  const tlsRefused = start(blocked);
  const exit24 = await withTimeout(tlsRefused.exit, 60_000, "exit 24");
  check("a file in place of the TLS folder exits 24", exit24.code === 24, { exit: exit24, stderr: tlsRefused.stderr.join("").slice(-500) });

  // 5. Exit 21: a file that isn't a database where the database goes. The entry refuses it and
  //    leaves it as it was: byte for byte, with no pre-migration backup or journal beside it.
  const notDatabase = setup("exit21");
  const planted = Buffer.from("이 파일은 데이터베이스가 아닙니다 (desktop/smoke/packaged-server.mjs)\n".repeat(128), "utf8");
  writeFileSync(notDatabase.database, planted);
  const refused21 = start(notDatabase);
  const exit21 = await withTimeout(refused21.exit, 120_000, "exit 21");
  const beside21 = readdirSync(notDatabase.data).filter((name) => name !== path.basename(notDatabase.database) && name !== path.basename(notDatabase.sqliteTemp));
  check(
    "a file that isn't a database as the database exits 21, and is left byte for byte, with nothing beside it",
    exit21.code === 21 && readFileSync(notDatabase.database).equals(planted) && beside21.length === 0,
    { exit: exit21, besideIt: beside21, stderr: refused21.stderr.join("").slice(-500) },
  );

  // 6. Exit 22: another connection holds the first start's database (BEGIN EXCLUSIVE, this Node's
  //    node:sqlite), released on every path.
  const { DatabaseSync } = await import("node:sqlite");
  const holder = new DatabaseSync(paths.database);
  let exit22 = null;
  let lockedOut = null;
  try {
    holder.exec("PRAGMA busy_timeout = 10000");
    holder.exec("BEGIN EXCLUSIVE");
    lockedOut = start(paths);
    exit22 = await withTimeout(lockedOut.exit, 120_000, "exit 22");
  } finally {
    try {
      holder.exec("ROLLBACK");
    } catch {
      // Closing ends the transaction anyway.
    }
    holder.close();
  }
  check("the database locked by another connection (BEGIN EXCLUSIVE) exits 22", exit22?.code === 22, { exit: exit22, stderr: lockedOut?.stderr.join("").slice(-500) });

  // 7. Windows: WOF-compressed files in the served folders (OneDrive-style reparse points).
  if (win32) await wofCheck();

  const digest = createHash("sha256").update(readFileSync(path.join(serverDir, "server-entry.js"))).digest("hex").slice(0, 16);
  process.stdout.write(`server-entry.js sha256 ${digest}…\n`);
}

main()
  .catch((error) => {
    failures++;
    process.stdout.write(`FAIL ${error instanceof Error ? error.message : String(error)}\n`);
  })
  .finally(() => {
    process.stdout.write(failures === 0 ? "packaged-server smoke passed\n" : `packaged-server smoke FAILED (${failures})\n`);
    process.exit(failures === 0 ? 0 : 1);
  });
