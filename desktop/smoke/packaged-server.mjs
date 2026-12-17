// The packaged-server smoke (§10 (b), §13 items 3, 4, 5 and 11), run in CI on
// each runner after `npm run dist`; never on the developer's machine with an
// Electron binary (profile "Agent safety").
//
//   node smoke/packaged-server.mjs --exec <binary> --server <Resources/server> --port <n>
//
// It forks the bundle the way the app does (build/smoke-lib.js: the app's own
// env builder, Node flags and fork options, D2/D2a) with the packaged
// Electron binary in RUN_AS_NODE mode as `--exec`, in a data folder whose path
// holds Hangul and a space, and checks: the ready line; `/` and `/styles` on
// `local`; a pinned HTTPS GET on PORT with the ready line's fingerprint; an
// empty reply to plain HTTP on PORT; a response under way finishing across an
// IPC stop that exits 0; a second start reusing the certificate; exits 20, 23
// and 24 reaching the parent; and no ERR_ACCESS_DENIED from Next writing into
// the bundle under --permission. Prints one PASS/FAIL line per check and exits
// 1 on any failure.
import { fork, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import * as fs from "node:fs";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const root = path.join(realpathSync.native(os.tmpdir()), `맥주 모의 심사 smoke ${process.pid}`);

let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}\n`);
}

function setup(name) {
  const paths = lib.appPaths(path.join(root, name, "BeerMockJudge"));
  // As the app does before every fork.
  lib.prepareFolders(paths, fs, process.platform);
  return paths;
}

/** Forks the entry as the app does; resolves when it exits. */
function start(paths, extraEnv = {}) {
  const env = { ...lib.buildServerEnv({ platform: process.platform, parentEnv: process.env, paths, port }), ...extraEnv };
  const child = fork(path.join(serverDir, "server-entry.js"), [], {
    ...lib.serverForkOptions({ env, execArgv: lib.serverExecArgv(paths), serverDir }),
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

function noAccessDenied(run, what) {
  const text = run.stderr.join("");
  check(`${what}: nothing under --permission was denied (no ERR_ACCESS_DENIED)`, !text.includes("ERR_ACCESS_DENIED"), text.slice(-2000));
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
  const plain = await get(`http://127.0.0.1:${port}/`);
  check("plain HTTP on PORT gets no answer", plain.status === undefined, plain.status ?? plain.error);

  const dataFiles = statSync(paths.database, { throwIfNoEntry: false });
  check("database created under the Hangul path", Boolean(dataFiles?.isFile()), paths.database);
  if (process.platform !== "win32") {
    check("tls folder is 0700", (statSync(paths.tls).mode & 0o777) === 0o700, (statSync(paths.tls).mode & 0o777).toString(8));
    check("key.pem is 0600", (statSync(path.join(paths.tls, "key.pem")).mode & 0o777) === 0o600);
  }

  // 2. A response already under way when the stop is asked finishes, and the stop exits 0.
  const flown = await get(`${local}/styles`, {}, () => first.child.connected && first.child.disconnect());
  const firstExit = await stopAndWait(first, "first stop");
  check("response under way during the stop completed", flown.status === 200 && flown.body.includes("</html>"), flown.status ?? flown.error);
  check("IPC disconnect stops with exit 0", firstExit.code === 0, firstExit);
  noAccessDenied(first, "first start");

  // 3. A second start on the same data reuses the certificate.
  const second = start(paths);
  const again = await awaitReady(second, "second ready line");
  check("ready line (second start)", again?.kind === "ready", again ?? output(second));
  check("second start reused the certificate", again?.ready?.regenerated === false && again?.ready?.sha256 === sha256);
  const secondExit = await stopAndWait(second, "second stop");
  check("second stop exits 0", secondExit.code === 0, secondExit);
  noAccessDenied(second, "second start");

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
