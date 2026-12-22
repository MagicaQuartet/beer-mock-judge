import path from "node:path";
import { describe, expect, it } from "vitest";
import { appPaths } from "./paths";
import {
  buildServerEnv,
  LOOPBACK_HOST,
  MACOS_CHILD_VARIABLES,
  SERVER_ENV_KEYS,
  serverExecArgv,
  serverForkOptions,
  WINDOWS_SPAWN_VARIABLES,
} from "./server-env";

// Everything a user's or CI's environment might carry that must never reach
// the entry (README "Contract for callers", "Stopping").
const HOSTILE = {
  NODE_OPTIONS: "--require /tmp/x.js --heapsnapshot-signal=SIGTERM",
  NODE_UNIQUE_ID: "1",
  NODE_PATH: "/tmp/mods",
  NODE_ENV: "development",
  NEXT_MANUAL_SIG_HANDLE: "1",
  NEXT_CPU_PROF: "1",
  __NEXT_PRIVATE_CPU_PROFILE: "x",
  NEXT_TELEMETRY_DISABLED: "1",
  PRISMA_QUERY_ENGINE_LIBRARY: "/tmp/engine.node",
  DEBUG: "*",
  BJCP_LAN_HTTP: "1",
  BJCP_LAN_ORIGIN: "https://192.168.0.10:3000",
  DATABASE_URL: "file:/tmp/other.db",
  PORT: "3000",
  HOSTNAME: "0.0.0.0",
  BJCP_TLS_DIR: "/tmp/tls",
  BJCP_LOCAL_PORT: "3001",
  ELECTRON_RUN_AS_NODE: "0",
  TMPDIR: "/tmp",
  SQLITE_TMPDIR: "/var/tmp",
  TMP: "C:\\Temp",
  LANG: "ko_KR.UTF-8",
};

const mac = appPaths("/Users/me/Library/Application Support/BeerMockJudge", path.posix);
const win = appPaths("C:\\Users\\김\\AppData\\Local\\BeerMockJudge", path.win32);

describe("buildServerEnv", () => {
  it("is exactly the entry's variables and the platform's, on macOS", () => {
    const env = buildServerEnv({ platform: "darwin", parentEnv: { ...HOSTILE, PATH: "/usr/bin:/bin", HOME: "/Users/me" }, paths: mac, port: 23456 });
    expect(env).toEqual({
      NODE_ENV: "production",
      DATABASE_URL: "file:/Users/me/Library/Application Support/BeerMockJudge/data/beer-mock-judge.db",
      PORT: "23456",
      HOSTNAME: "127.0.0.1",
      BJCP_TLS_DIR: "/Users/me/Library/Application Support/BeerMockJudge/tls",
      BJCP_LOCAL_PORT: "0",
      ELECTRON_RUN_AS_NODE: "1",
      SQLITE_TMPDIR: "/Users/me/Library/Application Support/BeerMockJudge/data/sqlite-tmp",
      PATH: "/usr/bin:/bin",
      HOME: "/Users/me",
    });
  });

  it("is exactly the entry's variables and the platform's, on Windows, whatever the names' case", () => {
    const env = buildServerEnv({
      platform: "win32",
      parentEnv: { ...HOSTILE, Path: "C:\\Windows\\system32", USERPROFILE: "C:\\Users\\김", SYSTEMROOT: "C:\\Windows", HOME: "C:\\msys" },
      paths: win,
      port: 10000,
    });
    expect(env).toEqual({
      NODE_ENV: "production",
      DATABASE_URL: "file:C:\\Users\\김\\AppData\\Local\\BeerMockJudge\\data\\beer-mock-judge.db",
      PORT: "10000",
      HOSTNAME: "127.0.0.1",
      BJCP_TLS_DIR: "C:\\Users\\김\\AppData\\Local\\BeerMockJudge\\tls",
      BJCP_LOCAL_PORT: "0",
      ELECTRON_RUN_AS_NODE: "1",
      SQLITE_TMPDIR: "C:\\Users\\김\\AppData\\Local\\BeerMockJudge\\data\\sqlite-tmp",
      PATH: "C:\\Windows\\system32",
      USERPROFILE: "C:\\Users\\김",
      SystemRoot: "C:\\Windows",
    });
  });

  it("never sets BJCP_LAN_HTTP or BJCP_LAN_ORIGIN, and always sets BJCP_TLS_DIR, on every platform", () => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      const env = buildServerEnv({ platform, parentEnv: HOSTILE, paths: platform === "win32" ? win : mac, port: 20000 });
      expect(env).not.toHaveProperty("BJCP_LAN_HTTP");
      expect(env).not.toHaveProperty("BJCP_LAN_ORIGIN");
      expect(env.BJCP_TLS_DIR).toBeTruthy();
      expect(env.HOSTNAME).toBe(LOOPBACK_HOST);
      for (const key of Object.keys(env)) expect(SERVER_ENV_KEYS).toContain(key);
      expect(SERVER_ENV_KEYS).not.toContain("BJCP_LAN_HTTP");
      expect(SERVER_ENV_KEYS).not.toContain("BJCP_LAN_ORIGIN");
    }
  });

  // A VACUUM copies the whole database to SQLite's temporary folder, which on macOS is the
  // shared /var/tmp unless SQLITE_TMPDIR names another. TMPDIR would move os.tmpdir() too.
  it("sets SQLITE_TMPDIR to the folder inside data/, on every platform, and never TMPDIR, TMP or TEMP", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      const paths = platform === "win32" ? win : mac;
      const env = buildServerEnv({ platform, parentEnv: HOSTILE, paths, port: 20000 });
      expect(env.SQLITE_TMPDIR).toBe(paths.sqliteTemp);
      expect(paths.sqliteTemp).toBe((platform === "win32" ? path.win32 : path.posix).join(paths.data, "sqlite-tmp"));
      for (const key of ["TMPDIR", "TMP", "TEMP"]) expect(env).not.toHaveProperty(key);
    }
    expect(SERVER_ENV_KEYS).toContain("SQLITE_TMPDIR");
    for (const key of ["TMPDIR", "TMP", "TEMP"]) expect(SERVER_ENV_KEYS).not.toContain(key);
  });

  it("leaves out platform variables the shell doesn't have", () => {
    expect(buildServerEnv({ platform: "darwin", parentEnv: {}, paths: mac, port: 20000 })).not.toHaveProperty("PATH");
    expect(buildServerEnv({ platform: "win32", parentEnv: {}, paths: win, port: 20000 })).not.toHaveProperty("SystemRoot");
  });

  it("refuses a data path with '?', which the entry would read as a query", () => {
    expect(() => buildServerEnv({ platform: "darwin", parentEnv: {}, paths: appPaths("/Users/a?b/BeerMockJudge", path.posix), port: 20000 })).toThrow("'?'");
  });

  it("keeps '#', spaces and Hangul in the path as they are", () => {
    const env = buildServerEnv({ platform: "darwin", parentEnv: {}, paths: appPaths("/Users/맥주 #1/BeerMockJudge", path.posix), port: 20000 });
    expect(env.DATABASE_URL).toBe("file:/Users/맥주 #1/BeerMockJudge/data/beer-mock-judge.db");
  });

  it("refuses a port that isn't a TCP port", () => {
    for (const port of [0, 65536, 1.5, Number.NaN]) expect(() => buildServerEnv({ platform: "darwin", parentEnv: {}, paths: mac, port })).toThrow();
  });
});

describe("WINDOWS_SPAWN_VARIABLES and MACOS_CHILD_VARIABLES", () => {
  it("name only the account's identity, folders and text encoding, nothing that changes what Node runs", () => {
    for (const key of [...WINDOWS_SPAWN_VARIABLES, ...MACOS_CHILD_VARIABLES]) expect(key).not.toMatch(/^(NODE|NEXT|BJCP|PRISMA|ELECTRON|DEBUG|DYLD|LD_)/);
  });
});

describe("serverExecArgv", () => {
  it("is the permission model with read everywhere, write to data/ and tls/ only, and addons (D2a)", () => {
    expect(serverExecArgv(mac)).toEqual([
      "--permission",
      "--allow-fs-read=*",
      "--allow-fs-write=/Users/me/Library/Application Support/BeerMockJudge/data",
      "--allow-fs-write=/Users/me/Library/Application Support/BeerMockJudge/tls",
      "--allow-addons",
    ]);
  });

  it("grants no worker or child process, and no preload or signal flag", () => {
    const flags = serverExecArgv(win).join(" ");
    for (const banned of ["--allow-worker", "--allow-child-process", "--require", "--import", "-r ", "--heapsnapshot-signal", "--report-signal", "--report-on-signal", "--inspect", "--no-experimental-require-module"]) {
      expect(flags).not.toContain(banned);
    }
  });

  it("gives each write grant its own flag, so a comma in a path stays in its path", () => {
    const flags = serverExecArgv(appPaths("/Users/kim, lee/BeerMockJudge", path.posix));
    expect(flags).toContain("--allow-fs-write=/Users/kim, lee/BeerMockJudge/data");
    expect(flags).toContain("--allow-fs-write=/Users/kim, lee/BeerMockJudge/tls");
  });
});

describe("serverForkOptions", () => {
  it("forks with an IPC channel, read pipes, the given env and flags, and no console window", () => {
    const env = buildServerEnv({ platform: "darwin", parentEnv: {}, paths: mac, port: 20000 });
    const options = serverForkOptions({ env, execArgv: ["--permission"], serverDir: "/app/Resources/server" });
    expect(options).toEqual({
      env,
      execArgv: ["--permission"],
      cwd: "/app/Resources/server",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
      serialization: "json",
    });
  });
});
