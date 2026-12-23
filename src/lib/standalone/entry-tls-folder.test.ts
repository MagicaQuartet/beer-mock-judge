// The standalone entry's tests that hold only on some operating systems, file
// systems or users, kept out of entry.test.ts (#85). The README caller check
// (scripts/caller-check.mjs) runs entry.test.ts and fails on any skipped test,
// so that file skips only by the LAN and the Node version
// (scripts/caller-check.test.ts checks it). `npm test` runs this file; each
// test here runs where its spelling or owner exists (the gate's macOS does)
// and skips elsewhere.
import { fork } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildSync } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { MigrationRefusal } from "@/lib/migrations/runner";
import { bootstrapDatabase } from "@/lib/standalone/bootstrap";
import { EXIT_CODES, openedDatabaseProblem, runServerEntry } from "@/lib/standalone/entry";
import {
  cleanUpEntryTests,
  clients,
  closeRunning,
  databaseInBundle,
  databaseInTlsDir,
  DATA_UNKNOWN,
  databaseUnfollowed,
  FAKE_DB_URL,
  fakeBundle,
  freePort,
  harness,
  IN_BUNDLE_WHY,
  IN_TLS_DIR_WHY,
  linkChain,
  NOT_STARTED_LINE,
  openedEnd,
  openedIn,
  refusesData,
  refusesDatabase,
  refusesServed,
  refusesUnfollowed,
  ROOT,
  startHttps,
  tempDir,
  TOO_MANY_LINKS,
  UNSERVED,
} from "@/test/standalone-entry";

afterAll(cleanUpEntryTests);

describe("runServerEntry", () => {
  describe("with BJCP_TLS_DIR (HTTPS, #74)", () => {
    // A served folder below a file: macOS and Linux report the path as ENOTDIR, which
    // refuses. Windows reports a path through a file as ENOENT (libuv maps
    // ERROR_PATH_NOT_FOUND and ERROR_DIRECTORY to UV_ENOENT), which the entry rightly
    // treats as a missing folder (PR #86 round 1).
    it.skipIf(process.platform === "win32")("refuses with exit 24 a folder Next serves whose path can't be looked up (POSIX ENOTDIR), naming the error", async () => {
      const other = fakeBundle();
      writeFileSync(path.join(other, ".next"), "not a folder");
      let looked: unknown;
      try {
        lstatSync(path.join(other, ".next", "static"));
      } catch (error) {
        looked = (error as NodeJS.ErrnoException).code;
      }
      expect(looked).toBe("ENOTDIR");
      await refusesServed(
        other,
        () => `서버 폴더의 ${path.join(".next", "static")} 폴더(${path.join(other, ".next", "static")})를 확인하지 못했습니다(${looked}). ${UNSERVED}`,
      );
    });

    // Mode 000 keeps only other users out on Windows, and nobody out as root. The data check walks
    // the whole bundle first, so it is the one that names the subfolder (PR #92 round 1), with exit
    // 25: a data file there can't be ruled out, so its remedy deletes nothing (PR #92 round 2).
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("refuses with exit 25 a subfolder of a folder Next serves, or of the bundle, that can't be listed, naming it", async () => {
      for (const parts of [["public", "a", "locked"], ["prisma", "locked"]]) {
        const bundle = fakeBundle();
        const locked = path.join(bundle, ...parts);
        mkdirSync(locked, { recursive: true });
        chmodSync(locked, 0o000);
        try {
          await refusesData(bundle, `서버 폴더(${bundle})의 ${path.join(...parts)}을(를) 확인하지 못했습니다(EACCES). ${DATA_UNKNOWN}`);
        } finally {
          chmodSync(locked, 0o700);
        }
      }
    });

    // A file in a folder Next serves that can't be read for its first bytes (PR #92 round 1): 25, as
    // it may be data (PR #92 round 2).
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("refuses with exit 25 a file in a folder Next serves that can't be read, naming it", async () => {
      const bundle = fakeBundle();
      const file = path.join(bundle, "public", "a", "unreadable.txt");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "x");
      chmodSync(file, 0o000);
      try {
        await refusesData(bundle, `서버 폴더의 public 폴더(${path.join(bundle, "public")})의 ${path.join("a", "unreadable.txt")}을(를) 확인하지 못했습니다(EACCES). ${DATA_UNKNOWN}`);
      } finally {
        chmodSync(file, 0o600);
      }
    });

    // A regular file in place of a folder Next serves that can't be read for its first bytes: 25,
    // never 24, as it may be data (PR #92's final round, security n1; #98).
    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("refuses with exit 25 a file in place of a folder Next serves that can't be read, naming it", async () => {
      const bundle = fakeBundle();
      const file = path.join(bundle, "public");
      rmSync(file, { recursive: true, force: true });
      writeFileSync(file, "x");
      chmodSync(file, 0o000);
      try {
        await refusesData(bundle, `서버 폴더의 public 폴더 자리에 있는 파일(${file})을 확인하지 못했습니다(EACCES). ${DATA_UNKNOWN}`);
      } finally {
        chmodSync(file, 0o600);
      }
    });

    /** Expects `tlsDir` to be refused as overlapping `bundle`, with exit 20 and nothing written. */
    async function refusesOverlap(bundle: string, tlsDir: string) {
      const env = { DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: tlsDir };
      const run = harness(env, bundle);
      expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.config);
      expect(run.stderr.join("")).toMatch(/^BJCP_TLS_DIR\(.*\)이 서버 폴더\(.*\)와 겹칩니다\. /);
      expect(run.log).toEqual(["umask 77", "addons", "confine", "bind 127.0.0.1"]);
      expect(env).toEqual({ DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: tlsDir });
    }

    // Another spelling of the same folder: the file system opens it as the bundle, but its
    // path text differs, also after realpath (gotchas/tooling/filesystem.md). Each runs
    // where the file system has that spelling.
    const upperLast = (dir: string) => path.join(path.dirname(dir), path.basename(dir).toUpperCase());
    const probe = tempDir("beer-mock-judge-case-");
    const CASE_INSENSITIVE = existsSync(upperLast(probe));
    it.runIf(CASE_INSENSITIVE)("refuses BJCP_TLS_DIR inside the bundle, or holding it, spelled in another letter case", async () => {
      const bundle = fakeBundle();
      expect(upperLast(bundle)).not.toBe(bundle);
      await refusesOverlap(bundle, path.join(upperLast(bundle), "tls"));
      await refusesOverlap(bundle, path.join(upperLast(bundle), "data", "tls"));
      await refusesOverlap(bundle, upperLast(path.dirname(bundle)));
      expect(existsSync(path.join(bundle, "tls"))).toBe(false);
    });

    it.runIf(CASE_INSENSITIVE)("refuses a database in the bundle, or in BJCP_TLS_DIR, spelled in another letter case (#87)", async () => {
      const bundle = fakeBundle();
      const inBundle = path.join(upperLast(bundle), "public", "app.db");
      await refusesDatabase(bundle, inBundle, {}, databaseInBundle(inBundle, bundle));
      const tlsDir = path.join(tempDir(), "tls");
      mkdirSync(tlsDir);
      const inTls = path.join(upperLast(tlsDir), "app.db");
      await refusesDatabase(fakeBundle(), inTls, { BJCP_TLS_DIR: tlsDir }, databaseInTlsDir(inTls, tlsDir));
    });

    // The entry makes BJCP_TLS_DIR before the database's folder, so a database named below it in
    // another letter case, before either exists, is opened there: only the check right after the open
    // sees it, with exit 21 and an empty file left (PR #92 round 1, lens 1 m2 and adversarial D).
    it.runIf(CASE_INSENSITIVE)("refuses with exit 21 a database SQLite opens in a BJCP_TLS_DIR named in another letter case, made after the first check", async () => {
      const x = tempDir();
      const tlsDir = path.join(x, "TLS");
      const databaseFile = path.join(x, "tls", "app.db");
      const run = harness({ DATABASE_URL: `file:${databaseFile}`, BJCP_TLS_DIR: tlsDir }, fakeBundle(), {
        // As ensureCertificate makes it, before the bootstrap.
        ensureCertificate: async () => {
          mkdirSync(tlsDir, { mode: 0o700 });
          return { key: "KEY", cert: "CERT", sha256: "AA:BB", regenerated: null, addresses: [] };
        },
        bootstrap: bootstrapDatabase,
      });
      expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.database);
      const opened = path.join(tlsDir, "app.db");
      expect(run.stderr.join("")).toBe(`${openedIn(databaseFile, `BJCP_TLS_DIR(${tlsDir})`, opened)}${IN_TLS_DIR_WHY} ${openedEnd(opened)}`);
      expect(statSync(opened).size).toBe(0);
      expect(readdirSync(tlsDir)).toEqual(["app.db"]);
    });

    const nfcProbe = path.join(tempDir("beer-mock-judge-nfd-"), "번들");
    mkdirSync(nfcProbe);
    const NFD_EQUAL = existsSync(nfcProbe.normalize("NFD"));
    it.runIf(NFD_EQUAL)("refuses BJCP_TLS_DIR or a database inside a bundle named in Hangul, spelled in the other Unicode form (NFD)", async () => {
      const bundle = path.join(tempDir(), "번들".normalize("NFC"));
      cpSync(fakeBundle(), bundle, { recursive: true });
      const tlsDir = path.join(bundle.normalize("NFD"), "tls");
      expect(tlsDir).not.toBe(path.join(bundle, "tls"));
      await refusesOverlap(bundle, tlsDir);
      const databaseFile = path.join(bundle.normalize("NFD"), "app.db");
      await refusesDatabase(bundle, databaseFile, {}, databaseInBundle(databaseFile, bundle));
    });

    // macOS: /System/Volumes/Data/<path> is a firmlink spelling of /<path>, which realpath keeps.
    const FIRMLINK = "/System/Volumes/Data";
    const firmlinkAlias = (dir: string) => path.join(FIRMLINK, dir);
    const sameInode = (a: string, b: string) => {
      try {
        const [x, y] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
        return x.dev === y.dev && x.ino === y.ino;
      } catch {
        return false;
      }
    };
    it.runIf(process.platform === "darwin" && sameInode(probe, firmlinkAlias(probe)))(
      "refuses BJCP_TLS_DIR inside the bundle, or holding it, and a database in the bundle or in BJCP_TLS_DIR, through the /System/Volumes/Data firmlink",
      async () => {
        const bundle = fakeBundle();
        expect(realpathSync.native(firmlinkAlias(bundle))).not.toBe(bundle);
        await refusesOverlap(bundle, path.join(firmlinkAlias(bundle), "tls"));
        await refusesOverlap(bundle, firmlinkAlias(path.dirname(bundle)));
        // Only the folder identity sees it: the text differs even with symlinks resolved (#87).
        const databaseFile = path.join(firmlinkAlias(bundle), "public", "app.db");
        await refusesDatabase(bundle, databaseFile, {}, databaseInBundle(databaseFile, bundle));
        const tlsDir = path.join(tempDir(), "tls");
        mkdirSync(tlsDir);
        const inTls = path.join(firmlinkAlias(tlsDir), "app.db");
        await refusesDatabase(fakeBundle(), inTls, { BJCP_TLS_DIR: tlsDir }, databaseInTlsDir(inTls, tlsDir));
        // The check right after the open compares identities as well: here the folder is named
        // through the firmlink and SQLite's file by its real path (PR #92 round 1).
        const outside = path.join(tempDir(), "app.db");
        const opened = path.join(tlsDir, "app.db");
        writeFileSync(opened, "");
        expect(openedDatabaseProblem(fakeBundle(), outside, firmlinkAlias(tlsDir), opened)).toBe(
          `${openedIn(outside, `BJCP_TLS_DIR(${firmlinkAlias(tlsDir)})`, opened)}${IN_TLS_DIR_WHY} ${openedEnd(opened).slice(0, -`\n${NOT_STARTED_LINE}`.length)}`,
        );
        const inPublic = path.join(bundle, "public", "app.db");
        mkdirSync(path.dirname(inPublic));
        writeFileSync(inPublic, "");
        expect(openedDatabaseProblem(firmlinkAlias(bundle), outside, null, inPublic)).toBe(
          `${openedIn(outside, `서버 폴더(${firmlinkAlias(bundle)})`, inPublic)}${IN_BUNDLE_WHY} ${openedEnd(inPublic).slice(0, -`\n${NOT_STARTED_LINE}`.length)}`,
        );
      },
    );
  });
});

// Where SQLite really opens the database, with the real bootstrap and a real client on a fake
// bundle: SQLite's unix VFS resolves the path itself (a `..` after a link that exists climbs from
// where the link leads; a missing part stays text; up to 201 links), which the check before the open
// can't follow, so the check right after the open refuses with 21 and leaves at most an empty file
// (PR #92 round 1, adversarial A and N1; gotchas/sqlite.md). POSIX only: SQLite's win32 VFS leaves
// links to the OS, and a symlink there needs a privilege.
describe("runServerEntry: where SQLite opened the database (#87)", () => {
  const POSIX = process.platform !== "win32";

  /** A start on `bundle` with the real bootstrap and a real Prisma client. */
  async function start(bundle: string, databaseFile: string, extra: Record<string, string> = {}) {
    const run = harness({ DATABASE_URL: `file:${databaseFile}`, ...extra }, bundle, { bootstrap: bootstrapDatabase });
    const code = await runServerEntry(run.deps);
    return { code, stderr: run.stderr.join(""), started: run.log.filter((line) => line.startsWith("watchReady") || line.startsWith("start ")) };
  }

  /** The files under `dir` named as a backup. */
  const backupsIn = (dir: string) => readdirSync(dir, { recursive: true }).filter((name) => String(name).includes(".backup-"));

  /** A bundle with `.next/static/chunks/`, and a folder outside it holding `sub`, a link to that folder. */
  function linkedChunks() {
    const bundle = fakeBundle();
    mkdirSync(path.join(bundle, ".next", "static", "chunks"), { recursive: true });
    const out = tempDir();
    symlinkSync(path.join(bundle, ".next", "static", "chunks"), path.join(out, "sub"));
    return { bundle, out };
  }

  it.runIf(POSIX)("refuses with exit 21 a database SQLite opens in the bundle through `..` after a link, leaving an empty file; the next start refuses it with 20", async () => {
    const { bundle, out } = linkedChunks();
    const databaseFile = path.join(out, "app.db");
    symlinkSync("sub/../x.db", databaseFile);
    const opened = path.join(bundle, ".next", "static", "x.db");
    const first = await start(bundle, databaseFile);
    expect(first.code).toBe(EXIT_CODES.database);
    expect(first.stderr).toBe(`${openedIn(databaseFile, `서버 폴더(${bundle})`, opened)}${IN_BUNDLE_WHY} ${openedEnd(opened)}`);
    expect(first.started).toEqual([]);
    expect(statSync(opened).size).toBe(0);
    expect([...backupsIn(bundle), ...backupsIn(out)]).toEqual([]);
    // The file exists now, so the check before the open finds it.
    const second = await start(bundle, databaseFile);
    expect(second.code).toBe(EXIT_CODES.config);
    expect(second.stderr).toMatch(databaseInBundle(databaseFile, bundle));
    expect(second.stderr).toContain(`실제 위치: ${opened})`);
    expect(statSync(opened).size).toBe(0);
  });

  it.runIf(POSIX)("refuses with exit 21, on every start, a database SQLite opens in the bundle past a part that doesn't exist, which no realpath follows", async () => {
    const { bundle, out } = linkedChunks();
    const databaseFile = path.join(out, "L");
    symlinkSync("nothere/../sub/../app.db", databaseFile);
    const opened = path.join(bundle, ".next", "static", "app.db");
    for (const run of ["first", "second"]) {
      const started = await start(bundle, databaseFile);
      expect(started.code, run).toBe(EXIT_CODES.database);
      expect(started.stderr, run).toBe(`${openedIn(databaseFile, `서버 폴더(${bundle})`, opened)}${IN_BUNDLE_WHY} ${openedEnd(opened)}`);
      expect(started.started, run).toEqual([]);
      expect(statSync(opened).size, run).toBe(0);
    }
    expect([...backupsIn(bundle), ...backupsIn(out)]).toEqual([]);
  });

  it.runIf(POSIX)("refuses a path of more than 40 links with exit 20 before the open; given one, the check after the open refuses 45 and 80 links by SQLite's own path", async () => {
    const bundle = fakeBundle();
    mkdirSync(path.join(bundle, "public"));
    for (const n of [45, 80]) {
      const target = path.join(bundle, "public", `c${n}.db`);
      const head = linkChain(n, target);
      const started = await start(bundle, head);
      expect(started.code, `${n}`).toBe(EXIT_CODES.config);
      // The OS stops first (macOS at 32 links, Linux at 40).
      expect(started.stderr, `${n}`).toBe(databaseUnfollowed(head, "ELOOP"));
      expect(existsSync(target), `${n}`).toBe(false);
      const client = new PrismaClient({ datasourceUrl: `file:${head}?connection_limit=1` });
      clients.push(client);
      const refusal = bootstrapDatabase(client, {
        databaseFile: head,
        migrationsDir: path.join(bundle, "prisma", "migrations"),
        checkOpened: (opened) => openedDatabaseProblem(bundle, head, null, opened),
      });
      await expect(refusal, `${n}`).rejects.toThrow(MigrationRefusal);
      await expect(refusal, `${n}`).rejects.toThrow(openedIn(head, `서버 폴더(${bundle})`, target));
      expect(statSync(target).size, `${n}`).toBe(0);
    }
    expect(backupsIn(bundle)).toEqual([]);
  });

  // A loop of links ends the walk before the open, refused with nothing created (PR #92 round 1,
  // lens 3 m1). Here, not in entry.test.ts: without its bound the walk spins synchronously, and the
  // README caller check, which runs that file, has no time limit of its own.
  it.runIf(POSIX)("refuses with exit 20 a database path through a loop of links, or a link the walk folds back onto itself, creating nothing", async () => {
    const t = tempDir();
    symlinkSync("b", path.join(t, "a"));
    symlinkSync("a", path.join(t, "b"));
    await refusesUnfollowed(fakeBundle(), path.join(t, "a", "app.db"), {}, "ELOOP");
    symlinkSync("app2.db", path.join(t, "app.db"));
    symlinkSync("app.db", path.join(t, "app2.db"));
    await refusesUnfollowed(fakeBundle(), path.join(t, "app.db"), {}, "ELOOP");
    // The walk folds `..` as text, so this link leads back to itself there; the OS and SQLite would
    // follow it into the bundle (lens 1 R1).
    const { bundle, out } = linkedChunks();
    const databaseFile = path.join(out, "app.db");
    symlinkSync("sub/../app.db", databaseFile);
    await refusesUnfollowed(bundle, databaseFile, {}, TOO_MANY_LINKS);
    expect(existsSync(path.join(bundle, ".next", "static", "app.db"))).toBe(false);
    // BJCP_TLS_DIR through the loop: whether it overlaps the bundle can't be told either.
    const tlsDir = path.join(t, "a", "tls");
    const run = harness({ DATABASE_URL: FAKE_DB_URL, BJCP_TLS_DIR: tlsDir }, bundle);
    expect(await runServerEntry(run.deps)).toBe(EXIT_CODES.config);
    expect(run.stderr.join("")).toBe(
      `BJCP_TLS_DIR(${tlsDir})이 서버 폴더(${bundle})와 겹치는지 확인하지 못했습니다(ELOOP). 심볼릭 링크를 거치지 않는, 서버 폴더 밖의 다른 폴더를 지정해 주세요.\n${NOT_STARTED_LINE}`,
    );
    expect(run.log).toEqual(["umask 77", "addons", "confine", "bind 127.0.0.1"]);
  });
});

describe("runEntryProcess", () => {
  describe("HTTPS (BJCP_TLS_DIR), with real sockets and a stand-in for Next", () => {
    afterAll(closeRunning);

    // As the entry calls ensureCertificate (its default uid): a folder another user owns is
    // refused before anything in it changes (lens 3, PR #78 round 2).
    it.skipIf(process.getuid === undefined || process.getuid() === 0 || statSync("/usr/bin").uid === process.getuid?.())(
      "refuses a BJCP_TLS_DIR another user owns (/usr/bin) with exit 24, leaving it as it was",
      async () => {
        const before = statSync("/usr/bin").mode;
        const data = path.join(tempDir(), "data");
        const run = await startHttps({ DATABASE_URL: `file:${path.join(data, "app.db")}`, PORT: String(await freePort()), BJCP_TLS_DIR: "/usr/bin" });
        expect(run.proc.exitCode).toBe(EXIT_CODES.tls);
        expect(run.proc.written.err.join("")).toBe(
          "HTTPS 인증서 폴더(BJCP_TLS_DIR: /usr/bin)의 소유자가 이 서버를 실행한 사용자가 아닙니다. 다른 사용자가 개인 키를 바꾸거나 읽을 수 있으니 자신의 사용자 폴더 아래의 폴더를 지정해 주세요.\n" +
            NOT_STARTED_LINE,
        );
        expect(statSync("/usr/bin").mode).toBe(before);
        expect(existsSync(data)).toBe(false);
      },
      15_000,
    );
  });
});

// The entry's exit path once it stops watching (`unwatch()`), in real forked children, under the
// storm of SIGTERMs that ended the bundle by the signal (PR #89 round 2: 7 of 7 without the handler,
// 16 of 16 with it but a natural end). POSIX only: a signal on Windows ends a process at once
// (`TerminateProcess`), and entry.test.ts sends no real signal but SIGKILL (#90, lens 3 n1).
describe("stopOnDisconnect, over a real IPC channel, under a storm of signals", () => {
  // Watches, says so, and waits for the parent's "go", sent once the storm is under way (20 signals
  // sent), so a loaded machine can't let the child finish before the storm starts (PR #92 round 2,
  // lens 1 M1: 2 of 5 full runs sent 3 and 0); then works through turns of the loop while the storm
  // runs (each signal reaching JS between them), stops watching with exit code 20 and ends by itself,
  // as a refusal does. `once` drops the message listener, so the channel doesn't keep it alive.
  const CHILD = `
const { stopOnDisconnect } = require(process.env.STOP_MODULE);
setTimeout(() => process.exit(99), 8000).unref();
const stop = stopOnDisconnect(process);
process.send("watching");
let turns = 0;
const work = () => {
  const until = Date.now() + 1;
  while (Date.now() < until) {}
  if (++turns < 60) return setImmediate(work);
  stop.unwatch();
  process.exitCode = 20;
};
process.once("message", () => setImmediate(work));
`;

  let files: { child: string; stop: string } | undefined;
  /** CHILD as a file, and stop.ts compiled alone by esbuild, as `npm run build:standalone` compiles the entry. */
  function scripts() {
    if (files) return files;
    const dir = tempDir("beer-mock-judge-storm-");
    files = { child: path.join(dir, "child.cjs"), stop: path.join(dir, "stop.cjs") };
    writeFileSync(files.child, CHILD);
    buildSync({ entryPoints: [path.join(ROOT, "src", "lib", "standalone", "stop.ts")], bundle: true, platform: "node", format: "cjs", outfile: files.stop, logLevel: "silent" });
    return files;
  }

  /**
   * Forks CHILD with an IPC channel the parent keeps open, sends it a SIGTERM every millisecond from
   * when it watches until it exits, tells it to start its work once 20 have been sent, and resolves
   * with how it ended. `child.kill()` signals only a child not yet reaped, so no other process gets
   * one; a child still running after 10 s gets SIGKILL.
   */
  function underStorm(): Promise<{ code: number | null; signal: NodeJS.Signals | null; sent: number }> {
    const { child: childFile, stop } = scripts();
    return new Promise((resolve) => {
      // Run under Electron in Node mode, `process.execPath` is Electron: without this the child would start as an app.
      const electron = process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE } : {};
      const child = fork(childFile, [], {
        execArgv: [],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: { NODE_ENV: "production", PATH: process.env.PATH, STOP_MODULE: stop, ...electron },
      });
      let sent = 0;
      let storm: NodeJS.Timeout | undefined;
      const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
      child.once("message", () => {
        storm = setInterval(() => {
          if (child.kill("SIGTERM")) sent++;
          if (sent === 20 && child.connected) child.send("go");
        }, 1);
      });
      child.once("exit", (code, signal) => {
        clearInterval(storm);
        clearTimeout(deadline);
        resolve({ code, signal, sent });
      });
    });
  }

  it.runIf(process.platform !== "win32")("ends with the entry's own code, never by the signal, however many SIGTERMs come as it ends", async () => {
    for (let run = 0; run < 5; run++) {
      const ended = await underStorm();
      expect({ code: ended.code, signal: ended.signal }, `run ${run}`).toEqual({ code: 20, signal: null });
      expect(ended.sent, `run ${run}`).toBeGreaterThan(10);
    }
  }, 60_000);
});
