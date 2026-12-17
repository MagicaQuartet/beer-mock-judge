import { EventEmitter } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  childEnv,
  childExitCode,
  forwardStopSignals,
  portIsFree,
  HOST_WARNING,
  pipeRedacted,
  probePort,
  stylesProblem,
  createRedactingWriter,
  DEFAULT_PORT,
  hostUrls,
  parseHostOptions,
  preflightDatabaseFile,
  preflightProblem,
  redactInviteCodes,
  selectLanAddresses,
  startupBanner,
  type NetInterfaces,
} from "./lan";

const v4 = (address: string, internal = false) => ({ address, family: "IPv4", internal });
const v6 = (address: string) => ({ address, family: "IPv6", internal: false });

describe("selectLanAddresses", () => {
  it("returns the Wi-Fi address of a typical macOS laptop and skips everything else", () => {
    const interfaces: NetInterfaces = {
      lo0: [v4("127.0.0.1", true), { address: "::1", family: "IPv6", internal: true }],
      en0: [v6("fe80::1c2a:1"), v4("192.168.0.23")],
      awdl0: [v6("fe80::aa")],
      utun3: [v4("100.101.102.103")],
      bridge100: [v4("192.168.64.1")],
      en5: [v4("169.254.10.20")],
    };
    expect(selectLanAddresses(interfaces)).toEqual(["192.168.0.23"]);
  });

  it("drops loopback even when not flagged internal, and link-local, and 0.x", () => {
    expect(selectLanAddresses({ en0: [v4("127.0.0.2"), v4("169.254.1.1"), v4("0.0.0.0"), v4("10.0.0.5")] })).toEqual([
      "10.0.0.5",
    ]);
  });

  it("drops an internal address that is otherwise private", () => {
    expect(selectLanAddresses({ en0: [v4("192.168.1.2", true), v4("192.168.1.3")] })).toEqual(["192.168.1.3"]);
  });

  it("ignores IPv6 but accepts Node 18.0's numeric family", () => {
    expect(
      selectLanAddresses({
        en0: [v6("2001:db8::1"), v6("::ffff:192.168.1.8"), { address: "192.168.1.9", family: 4, internal: false }],
      }),
    ).toEqual(["192.168.1.9"]);
  });

  it("skips malformed addresses", () => {
    expect(selectLanAddresses({ en0: [v4("192.168.1.256"), v4("not-an-ip"), v4("192.168.1.10")] })).toEqual([
      "192.168.1.10",
    ]);
  });

  it("puts private addresses before others, keeping OS order within each, and drops duplicates", () => {
    const interfaces: NetInterfaces = {
      en0: [v4("203.0.113.7"), v4("172.16.0.4")],
      en1: [v4("10.1.2.3"), v4("172.16.0.4")],
      eth0: [v4("172.32.0.1"), v4("192.168.2.2"), v4("172.31.255.1")],
    };
    // 172.32.x and 203.0.113.x are outside RFC 1918.
    expect(selectLanAddresses(interfaces)).toEqual([
      "172.16.0.4",
      "10.1.2.3",
      "192.168.2.2",
      "172.31.255.1",
      "203.0.113.7",
      "172.32.0.1",
    ]);
  });

  it("prefers a physical interface over a virtual one, even a public address over a private one", () => {
    expect(selectLanAddresses({ docker0: [v4("172.17.0.1")], eth0: [v4("203.0.113.9")] })).toEqual(["203.0.113.9"]);
  });

  it("skips a Hyper-V/WSL switch listed before Wi-Fi (Windows)", () => {
    expect(selectLanAddresses({ "vEthernet (WSL)": [v4("172.24.0.1")], "Wi-Fi": [v4("192.168.0.23")] })).toEqual([
      "192.168.0.23",
    ]);
  });

  it.each([
    "lo",
    "docker0",
    "br-1a2b",
    "veth12",
    "virbr0",
    "vmnet8",
    "vboxnet0",
    "utun0",
    "tun0",
    "tap0",
    "tailscale0",
    "wg0",
    "zt0",
    "bridge100",
    "llw0",
    "vEthernet (WSL)",
    "vEthernet (Default Switch)",
    "VMware Network Adapter VMnet8",
    "VirtualBox Host-Only Network",
    "lxcbr0",
    "lxdbr0",
    "cni0",
    "podman0",
    "flannel.1",
    "nordlynx",
  ])(
    "treats %s as virtual",
    (name) => {
      expect(selectLanAddresses({ [name]: [v4("192.168.50.1")], en0: [v4("203.0.113.1")] })).toEqual(["203.0.113.1"]);
    },
  );

  it("falls back to virtual interfaces when nothing physical is left", () => {
    expect(selectLanAddresses({ utun2: [v4("100.64.0.9")], bridge100: [v4("192.168.64.1")] })).toEqual([
      "192.168.64.1",
      "100.64.0.9",
    ]);
  });

  it("returns nothing when there is no usable address", () => {
    expect(selectLanAddresses({ lo0: [v4("127.0.0.1", true)], en0: undefined })).toEqual([]);
    expect(selectLanAddresses({})).toEqual([]);
  });
});

describe("parseHostOptions", () => {
  it("defaults to auto-detected host and port 3000", () => {
    expect(parseHostOptions([], {})).toEqual({ help: false, host: null, port: DEFAULT_PORT });
  });

  it("reads HOST_ADDR and PORT", () => {
    expect(parseHostOptions([], { HOST_ADDR: " 192.168.0.9 ", PORT: "4000" })).toEqual({
      help: false,
      host: "192.168.0.9",
      port: 4000,
    });
  });

  it("lets flags override the environment, in both spellings", () => {
    const env = { HOST_ADDR: "192.168.0.9", PORT: "4000" };
    expect(parseHostOptions(["--host", "10.0.0.2", "--port", "5000"], env)).toEqual({ help: false, host: "10.0.0.2", port: 5000 });
    expect(parseHostOptions(["--host=my-laptop.local", "-p", "5001"], env)).toEqual({
      help: false,
      host: "my-laptop.local",
      port: 5001,
    });
    expect(parseHostOptions(["--port=5002"], env)).toEqual({ help: false, host: "192.168.0.9", port: 5002 });
  });

  it("recognises --help", () => {
    expect(parseHostOptions(["--help"], {})).toMatchObject({ help: true });
    expect(parseHostOptions(["-h"], {})).toMatchObject({ help: true });
  });

  it.each([
    [["--bogus"]],
    [["--host"]],
    [["--host="]],
    [["--port"]],
    [["--host", "http://192.168.0.1"]],
    [["--host", "192.168.0.1/join"]],
    [["--host", "a b"]],
    [["--port", "0"]],
    [["--port", "65536"]],
    [["--port", "30a0"]],
    [["--port", "-1"]],
    [["--port", "3000.5"]],
  ])("rejects %j", (argv) => {
    expect(parseHostOptions(argv, {})).toHaveProperty("error");
  });

  it("rejects an all-numeric host that is not a valid IPv4 address, and accepts one that is", () => {
    expect(parseHostOptions(["--host", "999.1.1.1"], {})).toHaveProperty("error");
    expect(parseHostOptions(["--host", "192.168.0"], {})).toHaveProperty("error");
    expect(parseHostOptions(["--host", "192.168.0.255"], {})).toMatchObject({ host: "192.168.0.255" });
  });

  it("accepts the port bounds", () => {
    expect(parseHostOptions(["-p", "1"], {})).toMatchObject({ port: 1 });
    expect(parseHostOptions(["-p", "65535"], {})).toMatchObject({ port: 65535 });
  });

  it("rejects a bad PORT or HOST_ADDR from the environment", () => {
    expect(parseHostOptions([], { PORT: "abc" })).toHaveProperty("error");
    expect(parseHostOptions([], { HOST_ADDR: "evil/path" })).toHaveProperty("error");
  });
});

describe("hostUrls", () => {
  const interfaces: NetInterfaces = { en0: [v4("192.168.0.23")], en1: [v4("10.0.0.4")] };

  it("builds base URLs from the detected addresses", () => {
    expect(hostUrls({ host: null, port: 3000 }, interfaces)).toEqual(["http://192.168.0.23:3000", "http://10.0.0.4:3000"]);
  });

  it("uses only the override when one is given", () => {
    expect(hostUrls({ host: "my-laptop.local", port: 4000 }, interfaces)).toEqual(["http://my-laptop.local:4000"]);
  });
});

describe("startupBanner", () => {
  it("prints the base URL, the QR text and the other addresses, and no path", () => {
    const banner = startupBanner(["http://192.168.0.23:3000", "http://10.0.0.4:3000"], "<QR>", 3000);
    expect(banner).toContain("  http://192.168.0.23:3000\n");
    expect(banner).toContain("<QR>");
    expect(banner).toContain("다른 주소:\n  http://10.0.0.4:3000");
    expect(banner).not.toMatch(/:3000\//);
    expect(banner).not.toContain("/join");
  });

  it("warns that the connection is plain HTTP for trusted networks only", () => {
    const banner = startupBanner(["http://192.168.0.23:3000"], null, 3000);
    expect(banner).toContain(HOST_WARNING);
    expect(HOST_WARNING).toContain("암호화되지 않은 HTTP");
    expect(HOST_WARNING).toContain("믿을 수 있는 네트워크");
    expect(HOST_WARNING).toContain("같은 비밀번호는 쓰지 마세요");
    expect(HOST_WARNING).toContain("편집기로 파일을 여는 기능");
  });

  it("explains what to do when no address was found", () => {
    const banner = startupBanner([], null, 4000);
    expect(banner).toContain("--host");
    expect(banner).toContain("http://localhost:4000");
  });
});

describe("preflightDatabaseFile", () => {
  const schemaDir = path.resolve("/repo/prisma");

  it("names the file the app opens, with # part of the path", () => {
    expect(preflightDatabaseFile("file:./dev.db", schemaDir)).toBe(path.join(schemaDir, "dev.db"));
    expect(preflightDatabaseFile("file:./r#1/dev.db?socket_timeout=3", schemaDir)).toBe(path.join(schemaDir, "r#1", "dev.db"));
    const inHashFolder = path.resolve("/Users/me/C#/beer-mock-judge/prisma");
    expect(preflightDatabaseFile("file:./dev.db", inHashFolder)).toBe(path.join(inHashFolder, "dev.db"));
  });

  it("is null for no URL or no file", () => {
    expect(preflightDatabaseFile(undefined, schemaDir)).toBeNull();
    expect(preflightDatabaseFile("file::memory:", schemaDir)).toBeNull();
    expect(preflightDatabaseFile("postgresql://localhost/db", schemaDir)).toBeNull();
  });

  it("lets the preflight find a database under a # folder", () => {
    const file = path.join(schemaDir, "r#1", "dev.db");
    const state = { hasEnvFile: true, databaseUrl: "file:./r#1/dev.db", hasPrismaClient: true, fileExists: (p: string) => p === file };
    expect(preflightProblem({ ...state, databaseFile: preflightDatabaseFile(state.databaseUrl, schemaDir) })).toBeNull();
  });
});

describe("preflightProblem", () => {
  const ready = {
    hasEnvFile: true,
    databaseUrl: "file:./dev.db",
    hasPrismaClient: true,
    databaseFile: "/repo/prisma/dev.db",
    fileExists: (p: string) => p === "/repo/prisma/dev.db",
  };

  it("is null when everything is in place", () => {
    expect(preflightProblem(ready)).toBeNull();
  });

  it("asks for .env on a fresh clone", () => {
    expect(preflightProblem({ ...ready, hasEnvFile: false, databaseUrl: undefined })).toContain("cp .env.example .env");
  });

  it("names DATABASE_URL when .env exists without it", () => {
    expect(preflightProblem({ ...ready, databaseUrl: undefined })).toContain("DATABASE_URL");
  });

  it("accepts DATABASE_URL from the environment without a .env file", () => {
    expect(preflightProblem({ ...ready, hasEnvFile: false })).toBeNull();
  });

  it("asks for npm install when the Prisma client is missing", () => {
    expect(preflightProblem({ ...ready, hasPrismaClient: false })).toContain("npm install");
  });

  it("asks for migrate dev when the database file is missing", () => {
    expect(preflightProblem({ ...ready, fileExists: () => false })).toContain("npx prisma migrate dev");
  });

  it("doesn't check a file for a non-file database URL", () => {
    expect(preflightProblem({ ...ready, databaseFile: null, fileExists: () => false })).toBeNull();
  });
});

describe("stylesProblem", () => {
  it("passes a seeded database", () => {
    expect(stylesProblem(1)).toBeNull();
  });
  it("asks for the seed when the style table is empty", () => {
    expect(stylesProblem(0)).toContain("npm run db:seed");
  });
  it("asks for migrations when the table can't be read", () => {
    expect(stylesProblem(null)).toContain("npx prisma migrate dev");
  });
});

describe("probePort", () => {
  it("is false for a port in use and true once it is free", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    const { port } = server.address() as AddressInfo;
    expect(await probePort(port)).toBe(false);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await probePort(port)).toBe(true);
    // The probe releases the port again.
    expect(await probePort(port)).toBe(true);
  });

  it("treats an address this machine doesn't have as free (EADDRNOTAVAIL)", async () => {
    expect(await probePort(0, "192.0.2.1")).toBe(true);
  });
});

describe("portIsFree", () => {
  it("probes 0.0.0.0, 127.0.0.1 and ::1, and is free only when all are", async () => {
    const asked: string[] = [];
    const free = await portIsFree(3000, async (port, host) => {
      asked.push(`${host}:${port}`);
      return true;
    });
    expect(free).toBe(true);
    expect(asked).toEqual(["0.0.0.0:3000", "127.0.0.1:3000", "::1:3000"]);
    for (const busy of ["0.0.0.0", "127.0.0.1", "::1"]) {
      expect(await portIsFree(3000, async (_, host) => host !== busy)).toBe(false);
    }
  });

  it.each(["127.0.0.1", "::1"])("refuses a port another server holds on %s only", async (host) => {
    const server = createServer();
    const listening = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(0, host, () => resolve(true));
    });
    if (!listening) return; // no IPv6 loopback on this machine
    const { port } = server.address() as AddressInfo;
    try {
      expect(await portIsFree(port)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("childEnv", () => {
  it("passes the first URL as BJCP_LAN_ORIGIN and keeps the rest of the environment", () => {
    expect(childEnv(["http://192.168.0.23:3000", "http://10.0.0.4:3000"], { PATH: "/bin" }, false)).toEqual({
      PATH: "/bin",
      BJCP_LAN_ORIGIN: "http://192.168.0.23:3000",
    });
  });

  it("sets no LAN origin when no address was found, and FORCE_COLOR only on a terminal", () => {
    expect(childEnv([], { PATH: "/bin", BJCP_LAN_ORIGIN: undefined }, true)).toEqual({
      PATH: "/bin",
      BJCP_LAN_ORIGIN: undefined,
      FORCE_COLOR: "1",
    });
  });
});

describe("forwardStopSignals", () => {
  const setup = () => {
    const proc = new EventEmitter();
    const killed: string[] = [];
    const stop = forwardStopSignals(proc, { kill: (signal) => killed.push(signal) });
    return { proc, killed, stop };
  };

  it.each(["SIGINT", "SIGTERM"] as const)("forwards %s and counts the stop as a success", (signal) => {
    const { proc, killed, stop } = setup();
    proc.emit(signal);
    expect(killed).toEqual([signal]);
    expect(stop.exitCode(null, signal)).toBe(0);
    expect(stop.exitCode(0, null)).toBe(0);
  });

  it("counts an exit nobody asked for as a failure", () => {
    const { killed, stop } = setup();
    expect(stop.exitCode(0, null)).toBe(1);
    expect(stop.exitCode(null, "SIGTERM")).toBe(1);
    expect(killed).toEqual([]);
  });
});

describe("childExitCode", () => {
  it("is 0 only after a stop we asked for", () => {
    expect(childExitCode(null, "SIGINT", true)).toBe(0);
    expect(childExitCode(null, "SIGTERM", true)).toBe(0);
    expect(childExitCode(0, null, true)).toBe(0);
    expect(childExitCode(130, null, true)).toBe(0);
  });

  it("fails when the server exits on its own, even with 0 (next dev on EADDRINUSE)", () => {
    expect(childExitCode(0, null, false)).toBe(1);
    expect(childExitCode(3, null, false)).toBe(3);
    expect(childExitCode(null, null, false)).toBe(1);
  });

  it("fails when the server dies from a signal we didn't send", () => {
    expect(childExitCode(null, "SIGKILL", false)).toBe(1);
    expect(childExitCode(null, "SIGKILL", true)).toBe(1);
    expect(childExitCode(null, "SIGSEGV", true)).toBe(1);
    expect(childExitCode(null, "SIGINT", false)).toBe(1);
  });
});

describe("invite codes in server output", () => {
  const CODE = "ABCDE12345";
  const lines = [
    ` GET /join/${CODE} 200 in 35ms`,
    ` POST /join/${CODE} 303 in 12ms`,
    ` GET /join/abcde-12345 307 in 5ms`,
    ` GET /JOIN/${CODE} 404 in 5ms`,
    ` GET /join/ABCDE%2012345 307 in 5ms`,
    ` GET /login?next=%2Fjoin%2F${CODE} 200 in 20ms`,
    ` GET /signup?next=%252Fjoin%252F${CODE}&x=1 200 in 20ms`,
    ` GET /login?next=/join/${CODE} 200 in 20ms`,
    ` GET /join?code=${CODE} 307 in 4ms`,
    ` GET /join?x=1&code=ABCDE-12345 307 in 4ms`,
    ` GET /join?code=ABCDE+12345 307 in 4ms`,
    ` GET /login?next=%2fjoin%2fabcde-12345 200`,
    ` GET /login?next=%2Fjoin%2Fabcde-12345 200`,
    ` GET /login?next=%2Fjoin/${CODE} 200`,
    ` GET /login?next=/join%2F${CODE} 200`,
    ` GET /join%2F${CODE} 404`,
    ` GET /%6Aoin/${CODE} 404`,
    ` GET /login?next=%2F%6Aoin%2F${CODE} 200`,
    ` GET /login?next=%252f%256Aoin%252F${CODE} 200`,
    ` GET /%4Aoin/${CODE} 404`,
    ` GET /join?c%6Fde=${CODE} 307`,
    ` GET /join/ABCDE%2D12345 307`,
    ` GET /login?next=%25252Fjoin%25252F${CODE} 200`,
    ` GET /login?next=%2525252525252Fjoin%2525252525252F${CODE} 200`,
    ` GET /login?next=%2Fjoin%3Fcode%3D${CODE} 200`,
    ` GET /join?code%3D${CODE} 307`,
    ` GET /join?x=1%26code=${CODE} 307`,
    ` GET /login?next=/join%5C${CODE} 200`,
    ` GET /join\\${CODE} 404`,
    ` GET /join?CODE=${CODE} 307`,
  ];

  it.each(lines)("redacts %s", (line) => {
    const out = redactInviteCodes(line);
    expect(out).not.toMatch(/ABCDE/i);
    expect(out).not.toContain("12345");
    expect(out).toContain("[초대 코드 숨김]");
  });

  it("keeps the rest of the line, and lines without a code, as they are", () => {
    expect(redactInviteCodes(` GET /join/${CODE} 200 in 35ms`)).toBe(" GET /join/[초대 코드 숨김] 200 in 35ms");
    expect(redactInviteCodes(" GET /rooms/abc 200 in 35ms")).toBe(" GET /rooms/abc 200 in 35ms");
    expect(redactInviteCodes(" GET /join 200 in 3ms")).toBe(" GET /join 200 in 3ms");
  });

  it("keeps an ANSI colour reset after the path", () => {
    expect(redactInviteCodes(`\x1b[1m GET /join/${CODE}\x1b[0m 200`)).toBe("\x1b[1m GET /join/[초대 코드 숨김]\x1b[0m 200");
  });

  it("leaves a line with encoded slashes but no code exactly as it was", () => {
    expect(redactInviteCodes(" GET /login?next=%2Frooms%2Fabc 200")).toBe(" GET /login?next=%2Frooms%2Fabc 200");
  });

  it("the writer redacts a code split across chunks, and flushes the last partial line", () => {
    const written: string[] = [];
    const writer = createRedactingWriter((text) => written.push(text));
    writer.push(" ✓ Ready in 1.2s\n GET /jo");
    writer.push(`in/ABCDE`);
    writer.push(`12345 200 in 3ms\n GET /join/${CODE}`);
    writer.end();
    const out = written.join("");
    expect(out).not.toContain("ABCDE");
    expect(out).toBe(
      " ✓ Ready in 1.2s\n GET /join/[초대 코드 숨김] 200 in 3ms\n GET /join/[초대 코드 숨김]",
    );
  });

  it("the writer holds a partial line until its newline", () => {
    const written: string[] = [];
    const writer = createRedactingWriter((text) => written.push(text));
    writer.push(" GET /join/ABC");
    expect(written).toEqual([]);
    writer.push("DE12345 200\n");
    expect(written.join("")).toBe(" GET /join/[초대 코드 숨김] 200\n");
  });
});

describe("pipeRedacted", () => {
  it("redacts both streams, each to its own sink, and flushes the last partial line", () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const out: string[] = [];
    const err: string[] = [];
    const piped = pipeRedacted({ stdout, stderr }, (t) => out.push(t), (t) => err.push(t));
    stdout.write(" GET /jo");
    stdout.write("in/ABCDE");
    stdout.write("12345 200 OUT\n");
    stdout.write(" GET /join/QRSTV67890");
    stderr.write(" POST /login?next=%2Fjoin%2FAB");
    stderr.write("CDE12345 ERR\n");
    stderr.write(" GET /join?code=QRSTV67890");
    piped.flush();
    const o = out.join("");
    const e = err.join("");
    for (const text of [o, e]) {
      expect(text).not.toContain("ABCDE");
      expect(text).not.toContain("12345");
      expect(text).not.toContain("QRSTV");
    }
    expect(o).toBe(" GET /join/[초대 코드 숨김] 200 OUT\n GET /join/[초대 코드 숨김]");
    expect(e).toBe(" POST /login?next=/join/[초대 코드 숨김] ERR\n GET /join?code=[초대 코드 숨김]");
  });

  it("decodes a multibyte character split across chunks, on both streams", () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const out: string[] = [];
    const err: string[] = [];
    pipeRedacted({ stdout, stderr }, (t) => out.push(t), (t) => err.push(t));
    const bytes = Buffer.from("✓ 준비\n");
    for (const stream of [stdout, stderr]) {
      stream.write(bytes.subarray(0, 2));
      stream.write(bytes.subarray(2));
    }
    expect(out.join("")).toBe("✓ 준비\n");
    expect(err.join("")).toBe("✓ 준비\n");
  });
});
