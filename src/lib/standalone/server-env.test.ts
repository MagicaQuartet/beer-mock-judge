import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { datasourceUrl } from "@/lib/db";
import {
  checkBundle,
  dataFilesIn,
  envFilesIn,
  envFilesProblem,
  isDataFileName,
  isInsideDir,
  isKeyFileName,
  keyFilesIn,
  NUMERIC_PARAMS,
  parseServerEnv,
  pickQueryEngine,
  REQUIRE_MODULE_FLAG,
  requireModuleFlag,
  SOCKET_TIMEOUT_MAX,
  STOP_DISABLING_VARIABLES,
  stripEnvFiles,
  symlinksIn,
} from "@/lib/standalone/server-env";

const tempDirs: string[] = [];
const clients: PrismaClient[] = [];
afterAll(async () => {
  for (const client of clients) await client.$disconnect();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "beer-mock-judge-bundle-"));
  tempDirs.push(dir);
  return dir;
}

describe("parseServerEnv", () => {
  // Next 15.5.28 registers no SIGTERM cleanup under NEXT_MANUAL_SIG_HANDLE, and under either
  // profile variable its cpu-profile.js exits 0 on the first SIGTERM: either way the IPC stop
  // (#80) would leave an orphan serving, or cut requests in flight.
  it.each(["NEXT_MANUAL_SIG_HANDLE", "NEXT_CPU_PROF", "__NEXT_PRIVATE_CPU_PROFILE"])("refuses %s, set to anything, naming it first", (name) => {
    expect(STOP_DISABLING_VARIABLES).toContain(name);
    for (const value of ["1", "true", "0", " "]) {
      expect(parseServerEnv({ DATABASE_URL: "file:/data/beer-mock-judge.db", [name]: value, PORT: "oops" }, path.posix), value).toEqual({
        error:
          `${name}이(가) 설정되어 있어 서버를 시작하지 않습니다. 이 설정은 서버를 끌 때 진행 중인 요청을 마치고 안전하게 끝내는 동작을 막습니다. ` +
          `${name}을(를) 빼고 다시 시작해 주세요.`,
      });
    }
    expect(parseServerEnv({ DATABASE_URL: "file:/data/beer-mock-judge.db", [name]: "" }, path.posix)).toHaveProperty("port", 3000);
  });

  it("refuses exactly the variables that turn off the graceful stop", () => {
    expect(STOP_DISABLING_VARIABLES).toEqual(["NEXT_MANUAL_SIG_HANDLE", "NEXT_CPU_PROF", "__NEXT_PRIVATE_CPU_PROFILE"]);
  });

  it("takes an absolute file: URL and defaults to port 3000 on loopback", () => {
    expect(parseServerEnv({ DATABASE_URL: "file:/data/beer-mock-judge.db" }, path.posix)).toEqual({
      databaseFile: "/data/beer-mock-judge.db",
      databaseUrl: "file:/data/beer-mock-judge.db",
      bootstrapUrl: "file:/data/beer-mock-judge.db?connection_limit=1",
      port: 3000,
      hostname: "127.0.0.1",
      tls: null,
    });
  });

  it("keeps the caller's query for both clients, pins only the bootstrap to one connection, and drops surrounding space", () => {
    const parsed = parseServerEnv(
      { DATABASE_URL: "  file:/Users/me/Library/Application Support/맥주 모의 심사/beer-mock-judge.db?socket_timeout=10&connection_limit=4 \n" },
      path.posix,
    );
    expect(parsed).toMatchObject({
      databaseFile: "/Users/me/Library/Application Support/맥주 모의 심사/beer-mock-judge.db",
      databaseUrl: "file:/Users/me/Library/Application Support/맥주 모의 심사/beer-mock-judge.db?socket_timeout=10&connection_limit=4",
      bootstrapUrl: "file:/Users/me/Library/Application Support/맥주 모의 심사/beer-mock-judge.db?socket_timeout=10&connection_limit=1",
    });
  });

  it("reads # as part of the path (a Windows user name may hold one), and normalizes the path", () => {
    expect(parseServerEnv({ DATABASE_URL: "file:/Users/a#1/data//x/../beer-mock-judge.db" }, path.posix)).toMatchObject({
      databaseFile: "/Users/a#1/data/beer-mock-judge.db",
      databaseUrl: "file:/Users/a#1/data/beer-mock-judge.db",
      bootstrapUrl: "file:/Users/a#1/data/beer-mock-judge.db?connection_limit=1",
    });
  });

  it("accepts a drive path on Windows, with either slash", () => {
    const expected = {
      databaseFile: "C:\\Users\\me\\AppData\\Roaming\\BeerMockJudge\\beer-mock-judge.db",
      databaseUrl: "file:C:\\Users\\me\\AppData\\Roaming\\BeerMockJudge\\beer-mock-judge.db",
      bootstrapUrl: "file:C:\\Users\\me\\AppData\\Roaming\\BeerMockJudge\\beer-mock-judge.db?connection_limit=1",
    };
    expect(parseServerEnv({ DATABASE_URL: "file:C:\\Users\\me\\AppData\\Roaming\\BeerMockJudge\\beer-mock-judge.db" }, path.win32)).toMatchObject(
      expected,
    );
    expect(parseServerEnv({ DATABASE_URL: "file:C:/Users/me/AppData/Roaming/BeerMockJudge/beer-mock-judge.db" }, path.win32)).toMatchObject(
      expected,
    );
  });

  it("never leaves HOSTNAME to Next's 0.0.0.0 default: unset or blank means loopback", () => {
    for (const HOSTNAME of [undefined, "", "   "]) {
      expect(parseServerEnv({ DATABASE_URL: "file:/d.db", HOSTNAME }, path.posix)).toMatchObject({ hostname: "127.0.0.1" });
    }
  });

  it.each(["127.0.0.1", "0.0.0.0", "::", "::1", "localhost", "192.168.0.10", "fec0::1", "fd00::1", "::ffff:127.0.0.1"])("accepts HOSTNAME=%s", (hostname) => {
    expect(parseServerEnv({ DATABASE_URL: "file:/d.db", HOSTNAME: hostname }, path.posix)).toMatchObject({ hostname });
  });

  it("accepts names it doesn't know, and whole numbers for the engine's numeric settings", () => {
    expect(parseServerEnv({ DATABASE_URL: "file:/d.db?foo=bar&socket_timeout=10&pool_timeout=0&x=" }, path.posix)).toMatchObject({
      databaseUrl: "file:/d.db?foo=bar&socket_timeout=10&pool_timeout=0&x=",
    });
  });

  it("accepts up to 9 digits for each numeric setting, and socket_timeout up to the engine's limit", () => {
    expect([...NUMERIC_PARAMS].sort()).toEqual(
      ["connection_limit", "max_connection_lifetime", "max_idle_connection_lifetime", "pool_timeout", "socket_timeout"].sort(),
    );
    expect(SOCKET_TIMEOUT_MAX).toBe(2147483);
    const query = "connection_limit=999999999&pool_timeout=999999999&max_connection_lifetime=999999999&max_idle_connection_lifetime=0&socket_timeout=2147483";
    expect(parseServerEnv({ DATABASE_URL: `file:/d.db?${query}` }, path.posix)).toMatchObject({ databaseUrl: `file:/d.db?${query}` });
  });

  // The engine panics on an empty pair; dropping it keeps the URL the engine reads to name=value pairs.
  it.each([
    ["file:/d.db?a=1&&b=2", "file:/d.db?a=1&b=2"],
    ["file:/d.db?&socket_timeout=5&", "file:/d.db?socket_timeout=5"],
    ["file:/d.db?&", "file:/d.db"],
    ["file:/d.db?", "file:/d.db"],
  ])("drops the empty pairs of %s", (url, databaseUrl) => {
    expect(parseServerEnv({ DATABASE_URL: url }, path.posix)).toMatchObject({ databaseUrl });
  });

  it("reads PORT", () => {
    expect(parseServerEnv({ DATABASE_URL: "file:/d.db", PORT: " 4123 " }, path.posix)).toMatchObject({ port: 4123 });
  });

  it.each([
    ["unset", undefined, /설정되지 않았습니다/],
    ["blank", "  ", /설정되지 않았습니다/],
    ["not a file: URL", "postgresql://user:secret@db/app", /file: URL이 아닙니다/],
    ["a percent-encoded file:// URL", "file:///Users/me/Application%20Support/secret.db", /file:\/\/ 형식/],
    ["relative", "file:./dev.db", /절대 경로가 아닙니다/],
    ["a bare name", "file:dev.db", /절대 경로가 아닙니다/],
    ["in memory", "file::memory:", /절대 경로가 아닙니다/],
    ["an empty path", "file:?connection_limit=1", /절대 경로가 아닙니다/],
    ["a query that isn't name=value", "file:/d/secret.db?oops", /\? 뒤 설정을 읽을 수 없습니다/],
    ["a query with a second ?", "file:/d/secret.db?a=1?b=2", /\? 뒤 설정을 읽을 수 없습니다/],
    // The engine accepts these names but rejects such values only at the first query, in English.
    ["a socket_timeout that isn't a number", "file:/d/secret.db?socket_timeout=abc", /\? 뒤 설정을 읽을 수 없습니다/],
    ["a connection_limit that isn't a whole number", "file:/d/secret.db?connection_limit=1.5", /\? 뒤 설정을 읽을 수 없습니다/],
    ["an empty pool_timeout", "file:/d/secret.db?pool_timeout=", /\? 뒤 설정을 읽을 수 없습니다/],
    ["a value with a space", "file:/d/secret.db?socket_timeout= 3", /\? 뒤 설정을 읽을 수 없습니다/],
    // The engine parses these two as integers too.
    ["a max_connection_lifetime that isn't a number", "file:/d/secret.db?max_connection_lifetime=abc", /\? 뒤 설정을 읽을 수 없습니다/],
    ["a max_idle_connection_lifetime that isn't a number", "file:/d/secret.db?max_idle_connection_lifetime=abc", /\? 뒤 설정을 읽을 수 없습니다/],
    // 20 digits overflow the engine's parse; a socket_timeout over 2147483 s panics it.
    ["a connection_limit of 20 digits", "file:/d/secret.db?connection_limit=99999999999999999999", /\? 뒤 설정을 읽을 수 없습니다/],
    ["a numeric value of 10 digits", "file:/d/secret.db?max_idle_connection_lifetime=1000000000", /\? 뒤 설정을 읽을 수 없습니다/],
    ["a socket_timeout over the engine's limit", "file:/d/secret.db?socket_timeout=2147484", /\? 뒤 설정을 읽을 수 없습니다/],
    ["a 9-digit socket_timeout", "file:/d/secret.db?socket_timeout=999999999", /\? 뒤 설정을 읽을 수 없습니다/],
    ["a value with a #", "file:/d/secret.db?socket_timeout=3#x", /\? 뒤 설정을 읽을 수 없습니다/],
    ["a name with a #", "file:/d/secret.db?a#b=1", /\? 뒤 설정을 읽을 수 없습니다/],
    ["any other value with a #", "file:/d/secret.db?mode=a#b", /\? 뒤 설정을 읽을 수 없습니다/],
    ["any other value with a space", "file:/d/secret.db?mode=a b", /\? 뒤 설정을 읽을 수 없습니다/],
  ])("refuses a DATABASE_URL that is %s, in Korean, without echoing it", (_case, url, message) => {
    const parsed = parseServerEnv({ DATABASE_URL: url }, path.posix);
    expect(parsed).toEqual({ error: expect.stringMatching(message) });
    if (url && url.trim() !== "") expect((parsed as { error: string }).error).not.toContain(url.trim());
    expect((parsed as { error: string }).error).not.toContain("secret");
  });

  it("says which settings take whole numbers and how large, when it refuses a query", () => {
    expect(parseServerEnv({ DATABASE_URL: "file:/d.db?socket_timeout=2147484" }, path.posix)).toEqual({
      error:
        "DATABASE_URL의 ? 뒤 설정을 읽을 수 없습니다. 이름=값 꼴로 &로 이어 쓰고, 값에는 공백이나 #을 넣지 마세요" +
        "(connection_limit, pool_timeout, socket_timeout, max_connection_lifetime, max_idle_connection_lifetime의 값은 " +
        "9자리까지의 숫자만, socket_timeout은 2147483 이하).",
    });
  });

  it("refuses a Windows path on macOS, and on Windows a path with no drive (it would follow the current drive)", () => {
    expect(parseServerEnv({ DATABASE_URL: "file:C:\\data\\d.db" }, path.posix)).toHaveProperty("error");
    for (const url of ["file:/data/d.db", "file:\\data\\d.db", "file:\\\\server\\share\\d.db", "file:C:d.db"]) {
      expect(parseServerEnv({ DATABASE_URL: url }, path.win32), url).toEqual({
        error: expect.stringMatching(/절대 경로가 아닙니다.*file:C:\\Users/),
      });
    }
  });

  it("refuses a relative path on Windows", () => {
    expect(parseServerEnv({ DATABASE_URL: "file:data/d.db" }, path.win32)).toHaveProperty("error");
  });

  it.each(["0", "65536", "80a", "-1", "3000.5"])("refuses PORT=%s", (port) => {
    expect(parseServerEnv({ DATABASE_URL: "file:/d.db", PORT: port }, path.posix)).toEqual({
      error: `PORT는 1–65535 사이의 숫자여야 합니다: ${port}`,
    });
  });

  // `0` and `0x0` bind every interface; a machine name may be one a shell exported.
  // A `%` that isn't an IPv6 zone (`isIP` takes none on IPv4, nor an empty one) is no IP address either.
  it.each(["0", "0x0", "0.0", "my-mac.local", "example.com", "999.1.1.1", ":", "exa mple", "a/b", "127.0.0.1%lo0", "::1%", "a%b"])("refuses HOSTNAME=%s", (hostname) => {
    expect(parseServerEnv({ DATABASE_URL: "file:/d.db", HOSTNAME: hostname }, path.posix)).toEqual({
      error: expect.stringMatching(/^HOSTNAME은 IP 주소나 localhost여야 합니다/),
    });
  });

  // No server can listen there: macOS gives EINVAL, which the port check took for a port in use.
  it.each(["224.0.0.1", "255.255.255.255", "ff02::1", "::ffff:224.0.0.1"])("refuses the multicast or broadcast HOSTNAME=%s, naming it", (hostname) => {
    expect(parseServerEnv({ DATABASE_URL: "file:/d.db", HOSTNAME: hostname }, path.posix)).toEqual({
      error:
        `HOSTNAME ${hostname}은(는) 멀티캐스트나 브로드캐스트 주소라 서버를 열 수 없습니다. ` +
        "127.0.0.1(이 컴퓨터만)이나 0.0.0.0(같은 네트워크 전체), 또는 이 컴퓨터의 LAN 주소를 지정해 주세요.",
    });
  });

  // Without a zone the listen fails (EADDRNOTAVAIL on macOS) and the entry called the address
  // not this computer's; with one, no URL can carry it. Checked before the zone, so that dropping
  // the zone isn't refused a second time.
  it.each(["fe80::1", "FE80::0001", "febf:ffff::1", "fe80::1%en0", "FE80::0001%en0", "fe80::1%5"])(
    "refuses HOSTNAME=%s, an IPv6 link-local address, naming it",
    (hostname) => {
      expect(parseServerEnv({ DATABASE_URL: "file:/d.db", HOSTNAME: hostname }, path.posix)).toEqual({
        error:
          `HOSTNAME ${hostname}은(는) IPv6 링크 로컬 주소(보통 fe80::로 시작하는 주소)라 쓸 수 없습니다. ` +
          "링크 로컬 주소는 영역 ID(%en0 등) 없이는 서버를 열 수 없거나 다른 기기에서 접속할 수 없고, " +
          "영역 ID가 붙은 주소는 URL에 쓸 수 없습니다. " +
          "127.0.0.1(이 컴퓨터만)이나 0.0.0.0(같은 네트워크 전체), 또는 이 컴퓨터의 LAN IPv4 주소(예: 192.168.0.10)를 지정해 주세요.",
      });
    },
  );

  // On macOS the server reports this bind as ::, so Next sent a server action's redirect to [::1],
  // which the IPv4-only listener refused ("failed to get redirect response"). Checked before the
  // zone, like a link-local address.
  it.each(["::ffff:0.0.0.0", "::ffff:0:0", "0:0:0:0:0:ffff:0.0.0.0", "::FFFF:0000:0000", "::ffff:0.0.0.0%lo0"])(
    "refuses HOSTNAME=%s, 0.0.0.0 in IPv6 form, pointing to 0.0.0.0",
    (hostname) => {
      expect(parseServerEnv({ DATABASE_URL: "file:/d.db", HOSTNAME: hostname }, path.posix)).toEqual({
        error:
          `HOSTNAME ${hostname}은(는) 0.0.0.0을 IPv6 형식으로 쓴 주소라 쓸 수 없습니다. ` +
          "이 주소로 열면 서버가 자기 자신에게 보내는 요청이 실패할 수 있습니다. " +
          "같은 네트워크 전체에 열려면 0.0.0.0을, 이 컴퓨터만 쓰려면 127.0.0.1을 지정해 주세요.",
      });
    },
  );

  // Node listens on these, but Next builds every request's URL as http://[HOSTNAME]:PORT/,
  // which a zone makes invalid, so every page answered 500 after a "ready" start.
  it.each(["::1%lo0", "::%lo0", "0::%lo0", "::ffff:127.0.0.1%lo0", "0:0:0:0:0:0:0:0%lo0", "2001:db8::1%en0", "::1%5"])(
    "refuses HOSTNAME=%s, an address with an IPv6 zone, naming it",
    (hostname) => {
      expect(parseServerEnv({ DATABASE_URL: "file:/d.db", HOSTNAME: hostname }, path.posix)).toEqual({
        error:
          `HOSTNAME ${hostname}에는 IPv6 영역 ID(%로 시작하는 부분)가 붙어 있어 쓸 수 없습니다. ` +
          "영역 ID가 붙은 주소는 URL에 쓸 수 없어서 서버가 모든 요청에 실패합니다. " +
          "127.0.0.1(이 컴퓨터만)이나 0.0.0.0(같은 네트워크 전체), 또는 이 컴퓨터의 LAN 주소를 지정해 주세요.",
      });
    },
  );

  it("refuses a zoned multicast address with the multicast message, which is checked first", () => {
    expect(parseServerEnv({ DATABASE_URL: "file:/d.db", HOSTNAME: "ff02::1%lo0" }, path.posix)).toEqual({
      error: expect.stringMatching(/^HOSTNAME ff02::1%lo0은\(는\) 멀티캐스트나 브로드캐스트 주소라/),
    });
  });

  // #75: their 39-character cut doesn't parse, so before the zone was stripped these got the
  // generic zone message instead of naming the class.
  it.each([
    ["fe80:0000:0000:0000:0000:0000:100.100.1.1%lo0", /IPv6 링크 로컬 주소/],
    ["0000:0000:0000:0000:0000:ffff:239.255.255.250%lo0", /멀티캐스트나 브로드캐스트 주소라/],
  ])("names the class of %s, a zoned spelling over 39 characters", (hostname, message) => {
    expect(parseServerEnv({ DATABASE_URL: "file:/d.db", HOSTNAME: hostname }, path.posix)).toEqual({ error: expect.stringMatching(message) });
  });
});

describe("parseServerEnv: HTTPS (BJCP_TLS_DIR, BJCP_LOCAL_PORT)", () => {
  const base = { DATABASE_URL: "file:/d.db", HOSTNAME: "0.0.0.0" };

  it("serves plain HTTP when BJCP_TLS_DIR is unset or blank, and then ignores BJCP_LOCAL_PORT", () => {
    expect(parseServerEnv(base, path.posix)).toMatchObject({ tls: null });
    expect(parseServerEnv({ ...base, BJCP_TLS_DIR: "  ", BJCP_LOCAL_PORT: "abc" }, path.posix)).toMatchObject({ tls: null });
    // BJCP_LAN_HTTP keeps its meaning without TLS.
    expect(parseServerEnv({ ...base, BJCP_LAN_HTTP: "1" }, path.posix)).toMatchObject({ tls: null });
  });

  it("takes an absolute folder, normalized, and lets the OS pick the local port by default", () => {
    expect(parseServerEnv({ ...base, BJCP_TLS_DIR: " /data/tls/../tls/ " }, path.posix)).toMatchObject({
      tls: { dir: "/data/tls", localPort: 0, lanOriginHost: null },
    });
    for (const zero of ["0", "00", " 000 "]) {
      expect(parseServerEnv({ ...base, BJCP_TLS_DIR: "/data/tls", BJCP_LOCAL_PORT: zero }, path.posix), zero).toMatchObject({ tls: { localPort: 0 } });
    }
    expect(parseServerEnv({ ...base, BJCP_TLS_DIR: "/data/tls", BJCP_LOCAL_PORT: " 3701 " }, path.posix)).toMatchObject({
      tls: { dir: "/data/tls", localPort: 3701 },
    });
    expect(parseServerEnv({ ...base, DATABASE_URL: "file:C:/d.db", BJCP_TLS_DIR: "C:/Users/me/AppData/Local/beer-mock-judge/tls" }, path.win32)).toMatchObject({
      tls: { dir: "C:\\Users\\me\\AppData\\Local\\beer-mock-judge\\tls" },
    });
  });

  it.each([
    ["a relative folder", "tls", path.posix],
    ["a home-relative folder", "~/tls", path.posix],
    ["a Windows folder with no drive", "\\Users\\me\\tls", path.win32],
    ["a Windows path on macOS", "C:\\tls", path.posix],
  ])("refuses %s", (_case, dir, pathImpl) => {
    const databaseUrl = pathImpl === path.win32 ? "file:C:/d.db" : "file:/d.db";
    expect(parseServerEnv({ ...base, DATABASE_URL: databaseUrl, BJCP_TLS_DIR: dir }, pathImpl)).toEqual({ error: expect.stringMatching(/^BJCP_TLS_DIR는 HTTPS 인증서를 둘 폴더의 절대 경로여야 합니다/) });
  });

  // D4: BJCP_LAN_HTTP=1 drops Secure from the session cookie, which HTTPS keeps.
  it("refuses BJCP_LAN_HTTP=1 with it, and only the exact value 1, as the cookie reads it", () => {
    expect(parseServerEnv({ ...base, BJCP_TLS_DIR: "/data/tls", BJCP_LAN_HTTP: "1" }, path.posix)).toEqual({
      error: expect.stringMatching(/^BJCP_LAN_HTTP=1과 BJCP_TLS_DIR은 함께 쓸 수 없습니다\./),
    });
    for (const value of ["0", "", "true", " 1"]) {
      expect(parseServerEnv({ ...base, BJCP_TLS_DIR: "/data/tls", BJCP_LAN_HTTP: value }, path.posix), value).toMatchObject({ tls: { dir: "/data/tls" } });
    }
  });

  it.each(["65536", "-1", "abc", "3700.5"])("refuses BJCP_LOCAL_PORT=%s", (localPort) => {
    expect(parseServerEnv({ ...base, BJCP_TLS_DIR: "/data/tls", BJCP_LOCAL_PORT: localPort }, path.posix)).toEqual({
      error: `BJCP_LOCAL_PORT는 0–65535 사이의 숫자여야 합니다(0이면 빈 포트를 고릅니다): ${localPort}`,
    });
  });

  it("refuses a BJCP_LOCAL_PORT equal to PORT", () => {
    expect(parseServerEnv({ ...base, PORT: "3700", BJCP_TLS_DIR: "/data/tls", BJCP_LOCAL_PORT: "3700" }, path.posix)).toEqual({
      error: "BJCP_LOCAL_PORT는 PORT(3700)와 달라야 합니다.",
    });
  });

  it("takes https://<IP address>:<PORT> as BJCP_LAN_ORIGIN, returning the address the certificate must name", () => {
    const tlsWith = (origin: string, port = "3000") => parseServerEnv({ ...base, PORT: port, BJCP_TLS_DIR: "/data/tls", BJCP_LAN_ORIGIN: origin }, path.posix);
    expect(tlsWith(" https://192.168.0.10:3000 ")).toMatchObject({ tls: { dir: "/data/tls", lanOriginHost: "192.168.0.10" } });
    expect(parseServerEnv({ ...base, HOSTNAME: "::", BJCP_TLS_DIR: "/data/tls", BJCP_LAN_ORIGIN: "https://[fd00::10]:3000" }, path.posix)).toMatchObject({
      tls: { lanOriginHost: "fd00::10" },
    });
    expect(tlsWith("https://10.0.0.5", "443")).toMatchObject({ tls: { lanOriginHost: "10.0.0.5" } });
    expect(tlsWith("")).toMatchObject({ tls: { lanOriginHost: null } });
    // Without TLS it keeps its meaning, http:// included.
    expect(parseServerEnv({ ...base, BJCP_LAN_ORIGIN: "http://192.168.0.10:3000" }, path.posix)).toMatchObject({ tls: null });
  });

  // Nothing answers plain HTTP on PORT, and the certificate names IP addresses only, so any
  // other invite QR would open on nothing or on a warning no fingerprint check fixes.
  it.each([
    ["http://", "http://192.168.0.10:3000"],
    ["upper-case HTTP://", "HTTP://192.168.0.10:3000"],
    ["upper-case HTTPS://", "HTTPS://192.168.0.10:3000"],
    ["no scheme", "192.168.0.10:3000"],
    ["a trailing slash", "https://192.168.0.10:3000/"],
    ["a path", "https://192.168.0.10:3000/join"],
    ["another port", "https://192.168.0.10:3001"],
    ["no port (443) when PORT isn't 443", "https://192.168.0.10"],
    ["a machine name", "https://my-laptop.local:3000"],
    ["localhost", "https://localhost:3000"],
    ["IPv4 loopback", "https://127.0.0.1:3000"],
    ["IPv6 loopback", "https://[::1]:3000"],
    ["IPv4-mapped loopback", "https://[::ffff:127.0.0.1]:3000"],
    ["the unspecified address", "https://0.0.0.0:3000"],
    ["an IPv6 link-local address", "https://[fe80::1]:3000"],
    ["a multicast address", "https://224.0.0.1:3000"],
    ["an IPv6 address without brackets", "https://fd00::10:3000"],
    ["a malformed IPv4 address", "https://192.168.0.300:3000"],
    // Spellings lanOrigin lets through, which only NOT_ON_THE_LAN or the family check refuse.
    ["the unspecified IPv6 address written ::0", "https://[::0]:3000"],
    ["IPv6 loopback written in full", "https://[0:0:0:0:0:0:0:1]:3000"],
    ["IPv6 loopback with a zero-padded group", "https://[::0001]:3000"],
    ["another IPv4-mapped loopback address", "https://[::ffff:127.0.0.2]:3000"],
    ["an IPv4-mapped 0.0.0.0/8 address", "https://[::ffff:0.1.2.3]:3000"],
    ["an IPv4 address in brackets", "https://[192.168.0.10]:3000"],
  ])("refuses BJCP_LAN_ORIGIN with %s, with exit 20's message naming PORT", (_case, origin) => {
    expect(parseServerEnv({ ...base, PORT: "3000", BJCP_TLS_DIR: "/data/tls", BJCP_LAN_ORIGIN: origin }, path.posix)).toEqual({
      error:
        "BJCP_TLS_DIR로 HTTPS로 서비스할 때 BJCP_LAN_ORIGIN은 https://<이 서버가 여는 IP 주소>:3000 형식이어야 합니다" +
        `(초대 QR 코드에 들어가는 주소, 예: https://192.168.0.10:3000, IPv6는 https://[fd00::10]:3000): ${origin}`,
    });
  });

  // The QR must lead where the TLS listener answers (lens 2, PR #78 round 2).
  it("takes only an address HOSTNAME serves: its own for a specific one, compared by value; IPv4 for 0.0.0.0; any for ::", () => {
    const tlsWith = (hostname: string, origin: string) =>
      parseServerEnv({ ...base, HOSTNAME: hostname, PORT: "3000", BJCP_TLS_DIR: "/data/tls", BJCP_LAN_ORIGIN: origin }, path.posix);
    expect(tlsWith("192.168.0.10", "https://192.168.0.10:3000")).toMatchObject({ tls: { lanOriginHost: "192.168.0.10" } });
    expect(tlsWith("::ffff:192.168.0.10", "https://192.168.0.10:3000")).toMatchObject({ tls: { lanOriginHost: "192.168.0.10" } });
    expect(tlsWith("fd00::10", "https://[fd00:0:0:0:0:0:0:10]:3000")).toMatchObject({ tls: { lanOriginHost: "fd00:0:0:0:0:0:0:10" } });
    for (const any of ["::", "0:0:0:0:0:0:0:0"]) {
      expect(tlsWith(any, "https://[fd00::10]:3000"), any).toMatchObject({ tls: { lanOriginHost: "fd00::10" } });
      expect(tlsWith(any, "https://192.168.0.10:3000"), any).toMatchObject({ tls: { lanOriginHost: "192.168.0.10" } });
    }
    expect(tlsWith("192.168.0.10", "https://10.9.9.9:3000")).toEqual({
      error: "BJCP_LAN_ORIGIN의 주소 10.9.9.9이(가) HOSTNAME 192.168.0.10과(와) 다릅니다. 초대 QR 코드가 이 서버가 여는 주소를 가리키도록 https://192.168.0.10:3000(으)로 지정해 주세요.",
    });
    expect(tlsWith("fd00::10", "https://[fd00::11]:3000")).toEqual({
      error: "BJCP_LAN_ORIGIN의 주소 fd00::11이(가) HOSTNAME fd00::10과(와) 다릅니다. 초대 QR 코드가 이 서버가 여는 주소를 가리키도록 https://[fd00::10]:3000(으)로 지정해 주세요.",
    });
    expect(tlsWith("0.0.0.0", "https://[fd00::10]:3000")).toEqual({
      error: "HOSTNAME 0.0.0.0은 IPv4로만 열리므로 BJCP_LAN_ORIGIN도 이 컴퓨터의 IPv4 주소여야 합니다(예: https://192.168.0.10:3000): fd00::10",
    });
    // A loopback HOSTNAME refuses any origin, before its format: advice on the format would only
    // lead to this refusal (PR #86 round 2, lens 1 n3).
    for (const loopback of ["127.0.0.1", "127.0.0.2", "localhost", "::1", "::ffff:127.0.0.1"]) {
      for (const origin of ["https://192.168.0.10:3000", "https://192.168.0.10:3001", "https://my.local:3000", "http://192.168.0.10:3000"]) {
        expect(tlsWith(loopback, origin), `${loopback} ${origin}`).toEqual({
          error:
            `HOSTNAME ${loopback}은(는) 이 컴퓨터에서만 접속할 수 있는 주소라 BJCP_LAN_ORIGIN을 쓸 수 없습니다. ` +
            "같은 네트워크에 열 때(HOSTNAME이 0.0.0.0이나 이 컴퓨터의 LAN 주소일 때)만 BJCP_LAN_ORIGIN을 설정해 주세요.",
        });
      }
    }
  });

  // The certificate names an IPv4 address in its IPv4 form only (certificateSan), so a phone sent to
  // the mapped form fails the name check, whatever HOSTNAME is (lens 1 m1, PR #78 round 3).
  it("refuses an IPv4-mapped BJCP_LAN_ORIGIN in any spelling, naming the IPv4 form, and keeps a mapped HOSTNAME's plain origin", () => {
    const tlsWith = (hostname: string, origin: string) =>
      parseServerEnv({ ...base, HOSTNAME: hostname, PORT: "3000", BJCP_TLS_DIR: "/data/tls", BJCP_LAN_ORIGIN: origin }, path.posix);
    for (const [hostname, host] of [
      ["192.168.0.10", "::ffff:c0a8:a"],
      ["192.168.0.10", "::ffff:192.168.0.10"],
      ["::ffff:192.168.0.10", "::FFFF:192.168.0.10"],
      ["::", "::ffff:192.168.0.10"],
      ["::", "0:0:0:0:0:ffff:c0a8:a"],
      ["0:0:0:0:0:0:0:0", "0000:0000:0000:0000:0000:FFFF:C0A8:000A"],
      ["0.0.0.0", "::ffff:192.168.0.10"],
    ]) {
      expect(tlsWith(hostname, `https://[${host}]:3000`), `${hostname} ${host}`).toEqual({
        error:
          `BJCP_LAN_ORIGIN의 주소 ${host}은(는) IPv4 주소 192.168.0.10을(를) IPv6 형식으로 쓴 것입니다. ` +
          "인증서에는 IPv4 형식으로만 들어가 초대 QR 코드로 접속할 수 없으니 https://192.168.0.10:3000(으)로 지정해 주세요.",
      });
    }
    // Neighbours that aren't IPv4-mapped, each an IPv6 address of its own (::a.b.c.d is IPv4-compatible).
    expect(tlsWith("::", "https://[::c0a8:a]:3000")).toMatchObject({ tls: { lanOriginHost: "::c0a8:a" } });
    expect(tlsWith("::", "https://[::ffff:0:c0a8:a]:3000")).toMatchObject({ tls: { lanOriginHost: "::ffff:0:c0a8:a" } });
    expect(tlsWith("::ffff:192.168.0.10", "https://192.168.0.10:3000")).toMatchObject({ tls: { lanOriginHost: "192.168.0.10" } });
    // A loopback HOSTNAME refuses any origin: that comes first, not advice it would then refuse.
    for (const hostname of ["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]) {
      expect(tlsWith(hostname, "https://[::ffff:192.168.0.10]:3000"), hostname).toEqual({
        error: expect.stringMatching(new RegExp(`^HOSTNAME ${hostname.replaceAll(".", "\\.")}은\\(는\\) 이 컴퓨터에서만 접속할 수 있는 주소라 BJCP_LAN_ORIGIN을 쓸 수 없습니다\\. `)),
      });
    }
  });
});

// The bootstrap opens `bootstrapUrl`; the app's client opens `datasourceUrl(DATABASE_URL)`
// after the entry writes `databaseUrl` back. They must name the same file.
describe("parseServerEnv: the bootstrap and the app open the same file", () => {
  async function fileOpenedBy(url: string): Promise<string> {
    const client = new PrismaClient({ datasourceUrl: url });
    clients.push(client);
    const [main] = await client.$queryRaw<{ file: string }[]>`PRAGMA database_list`;
    await client.$disconnect();
    return main.file;
  }

  it.each([
    ["plain", "app.db", ""],
    ["Hangul and spaces", "Application Support/맥주 모의 심사/app.db", ""],
    ["a # in a folder name", "a#1/app.db", ""],
    ["a query", "q/app.db", "?socket_timeout=5"],
    ["the caller's connection_limit", "c/app.db", "?connection_limit=3"],
  ])("%s", async (_case, relative, query) => {
    const dir = realpathSync(tempDir());
    const file = path.join(dir, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    const parsed = parseServerEnv({ DATABASE_URL: ` file:${file}${query} ` });
    if ("error" in parsed) throw new Error(parsed.error);
    expect(parsed.databaseFile).toBe(file);
    expect(await fileOpenedBy(parsed.bootstrapUrl)).toBe(file);
    expect(await fileOpenedBy(datasourceUrl(parsed.databaseUrl)!)).toBe(file);
    expect(existsSync(file)).toBe(true);
  });
});

describe("requireModuleFlag", () => {
  it("asks for the flag only where require() loads ES modules and module.registerHooks is missing", () => {
    expect(REQUIRE_MODULE_FLAG).toBe("--no-experimental-require-module");
    expect(requireModuleFlag({ require_module: true }, {})).toBe(REQUIRE_MODULE_FLAG); // 22.12–22.14, 20.19+, 23.0–23.4
    expect(requireModuleFlag({ require_module: true }, { registerHooks: () => undefined })).toBeNull(); // 22.15+, 23.5+, 24+
    expect(requireModuleFlag({ require_module: false }, {})).toBeNull(); // 22.10–22.11 (off by default), or started with the flag
    expect(requireModuleFlag({}, {})).toBeNull(); // before 20.19 in 20.x and 22.10 in 22.x, incl. before 20.17, where the flag would exit 9
  });
});

describe("pickQueryEngine", () => {
  const all = [
    "libquery_engine-darwin-arm64.dylib.node",
    "libquery_engine-darwin.dylib.node",
    "query_engine-windows.dll.node",
    "libquery_engine-debian-openssl-3.0.x.so.node",
    "libquery_engine-linux-arm64-openssl-3.0.x.so.node",
    "schema.prisma",
  ];

  it("picks this platform's and CPU's own engine", () => {
    expect(pickQueryEngine(all, "darwin", "arm64")).toBe("libquery_engine-darwin-arm64.dylib.node");
    expect(pickQueryEngine(all, "darwin", "x64")).toBe("libquery_engine-darwin.dylib.node");
    expect(pickQueryEngine(all, "win32", "x64")).toBe("query_engine-windows.dll.node");
    expect(pickQueryEngine(all, "linux", "x64")).toBe("libquery_engine-debian-openssl-3.0.x.so.node");
    expect(pickQueryEngine(all, "linux", "arm64")).toBe("libquery_engine-linux-arm64-openssl-3.0.x.so.node");
  });

  it("never takes another platform's or CPU's engine, even when it is the only one", () => {
    expect(pickQueryEngine(["client.ts", "libquery_engine-darwin-arm64.dylib.node"], "win32", "x64")).toBeNull();
    expect(pickQueryEngine(["libquery_engine-darwin-arm64.dylib.node"], "darwin", "x64")).toBeNull();
    expect(pickQueryEngine(["libquery_engine-darwin.dylib.node"], "darwin", "arm64")).toBeNull();
    expect(pickQueryEngine(["query_engine-windows.dll.node"], "win32", "arm64")).toBeNull();
    expect(pickQueryEngine([], "darwin", "arm64")).toBeNull();
    expect(pickQueryEngine(all, "freebsd", "x64")).toBeNull();
  });
});

describe("envFilesIn / envFilesProblem / stripEnvFiles", () => {
  it("finds every .env* file Next would load from the bundle folder, and only files", () => {
    const dir = tempDir();
    for (const name of [".env", ".env.production", ".env.local", "server.js", "environment.txt"]) {
      writeFileSync(path.join(dir, name), "");
    }
    mkdirSync(path.join(dir, ".envdir"));
    expect(envFilesIn(dir)).toEqual([".env", ".env.local", ".env.production"]);
    expect(envFilesProblem(envFilesIn(dir))).toBe(
      "서버 폴더에 환경 설정 파일(.env, .env.local, .env.production)이 있습니다. " +
        "이 서버는 실행할 때 넘겨받은 환경 변수만 쓰니 지우지 말고 그 파일을 서버 폴더 밖의 다른 폴더로 옮긴 뒤 다시 실행해 주세요.",
    );
  });

  // The match is by name alone, and this refusal comes before the data check: a database copy named
  // .env.db must be moved, never deleted (PR #92 round 2, security m1).
  it("says to move a matching file out of the folder, never to delete it, a database copy named .env.db included", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, ".env.db"), "SQLite format 3\0");
    expect(envFilesIn(dir)).toEqual([".env.db"]);
    const message = envFilesProblem(envFilesIn(dir));
    expect(message).toContain("지우지 말고 그 파일을 서버 폴더 밖의 다른 폴더로 옮긴 뒤");
    expect(message).not.toContain("지우고");
  });

  it("ignores case, since Next's load opens .ENV on a case-insensitive volume", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, ".ENV"), "");
    writeFileSync(path.join(dir, ".Env.production"), "");
    expect(envFilesIn(dir)).toEqual([".ENV", ".Env.production"]);
    expect(envFilesProblem(envFilesIn(dir))).toMatch(/\.ENV, \.Env\.production/);
  });

  it("has no problem with a clean folder", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "server.js"), "");
    expect(envFilesIn(dir)).toEqual([]);
    expect(envFilesProblem([])).toBeNull();
  });

  it("strips them for the build and keeps everything else", () => {
    const dir = tempDir();
    for (const name of [".env", ".env.production", ".env.local", "server.js"]) writeFileSync(path.join(dir, name), "");
    expect(stripEnvFiles(dir)).toEqual([".env", ".env.local", ".env.production"]);
    expect(envFilesIn(dir)).toEqual([]);
    expect(existsSync(path.join(dir, "server.js"))).toBe(true);
  });

  it("fails the build when one can't be removed", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, ".env"), "");
    expect(() => stripEnvFiles(dir, () => undefined)).toThrow(/Could not remove \.env/);
  });
});

describe("isDataFileName / dataFilesIn", () => {
  it.each([
    ["dev.db", true],
    ["dev.db-journal", true],
    ["app.DB-wal", true],
    ["app.sqlite-shm", true],
    ["app.sqlite3", true],
    ["beer-mock-judge.backup-20261211T063005Z.db", true],
    ["beer-mock-judge.backup-20261211T063005Z.db.partial", true],
    ["server.js", false],
    ["database.ts", false],
    ["dbg.js", false],
  ])("%s → %s", (name, expected) => {
    expect(isDataFileName(name)).toBe(expected);
  });

  it("finds them anywhere in the bundle, relative to it", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "prisma"), { recursive: true });
    mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(path.join(dir, "server.js"), "");
    writeFileSync(path.join(dir, "prisma", "dev.db"), "");
    writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "");
    expect(dataFilesIn(dir)).toEqual([path.join("prisma", "dev.db")]);
  });
});

describe("isKeyFileName / keyFilesIn", () => {
  it("matches .pem and .key in any letter case, also while being written (.partial), and nothing that only contains them", () => {
    for (const name of ["key.pem", "cert.PEM", "server.key", "a.Key", "key.pem.partial", "cert.pem.PARTIAL", "server.key.partial", "key.pem.4242-0a1b2c3d.partial"]) {
      expect(isKeyFileName(name), name).toBe(true);
    }
    for (const name of ["pem", "key", "pem.partial", "keys.js", "monkey", "pem.js", "cert.crt", "key.pem.bak", "key.pem.4242-0a1b2c3d", ".lock"]) expect(isKeyFileName(name), name).toBe(false);
  });

  it("finds them anywhere in the bundle, relative to it, and not folders of that name", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "a", "b.pem"), { recursive: true });
    writeFileSync(path.join(dir, "a", "b.pem", "x.key"), "");
    writeFileSync(path.join(dir, "a", "index.js"), "");
    expect(keyFilesIn(dir)).toEqual([path.join("a", "b.pem", "x.key")]);
  });
});

describe("symlinksIn", () => {
  // Each kind on its own, relative wherever a link can be: a relative link inside the
  // bundle, one that leaves it, one that leads nowhere, one that climbs out and back in
  // by the folder's name (`server`), and an absolute one that points inside.
  it("reports every symlink, wherever it leads, and nothing else", () => {
    const parent = tempDir();
    const dir = path.join(parent, "server");
    const outside = path.join(parent, "outside");
    mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    mkdirSync(path.join(dir, "a"));
    mkdirSync(outside);
    writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "");
    writeFileSync(path.join(dir, "a", "x.js"), "");
    writeFileSync(path.join(dir, "server.js"), "");
    symlinkSync("pkg", path.join(dir, "node_modules", "alias"));
    symlinkSync(path.join("..", "..", "outside"), path.join(dir, "node_modules", "escaped"));
    symlinkSync(path.join("..", "missing"), path.join(dir, "node_modules", "dangling"));
    symlinkSync(path.join("..", "..", "server", "a", "x.js"), path.join(dir, "a", "climb.js"));
    symlinkSync(path.join(realpathSync(dir), "server.js"), path.join(dir, "absolute"));
    expect(symlinksIn(dir)).toEqual(
      [
        path.join("a", "climb.js"),
        "absolute",
        path.join("node_modules", "alias"),
        path.join("node_modules", "dangling"),
        path.join("node_modules", "escaped"),
      ].sort(),
    );
    expect(symlinksIn(outside)).toEqual([]);
  });
});

describe("checkBundle", () => {
  it("deletes the .env files and keeps everything else", () => {
    const dir = tempDir();
    for (const name of [".env", ".env.production", "server.js"]) writeFileSync(path.join(dir, name), "");
    expect(checkBundle(dir)).toEqual([".env", ".env.production"]);
    expect(readdirSync(dir)).toEqual(["server.js"]);
  });

  it.each([
    ["a traced database", path.join("prisma", "dev.db")],
    ["a pre-migration backup", "app.backup-20261211T063005Z.db"],
  ])("fails on %s: members' data must never ship", (_case, file) => {
    const dir = tempDir();
    mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(dir, file), "");
    expect(() => checkBundle(dir)).toThrow(`Database or backup files ended up in ${dir}: ${file}.`);
  });

  it("fails on a PEM or key file: each install makes its own TLS key, outside the bundle", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "tls"));
    writeFileSync(path.join(dir, "tls", "key.pem"), "");
    writeFileSync(path.join(dir, "server.KEY"), "");
    expect(() => checkBundle(dir)).toThrow(`PEM or key files ended up in ${dir}: server.KEY, ${path.join("tls", "key.pem")}.`);
  });

  it("fails on a symlink, even a relative one inside the bundle", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "server.js"), "");
    symlinkSync("server.js", path.join(dir, "linked.js"));
    expect(() => checkBundle(dir)).toThrow(/^Symlinks ended up in the bundle and may lead elsewhere once it is copied .*: linked\.js\.$/);
  });

  it("strips the .env files before it fails on the rest", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, ".env"), "");
    writeFileSync(path.join(dir, "app.db"), "");
    expect(() => checkBundle(dir)).toThrow(/Database or backup files/);
    expect(readdirSync(dir)).toEqual(["app.db"]);
  });

  it("passes a clean bundle and changes nothing", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(path.join(dir, "server.js"), "");
    writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "");
    expect(checkBundle(dir)).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(["node_modules", "server.js"]);
    expect(readdirSync(path.join(dir, "node_modules"))).toEqual(["pkg"]);
    expect(readdirSync(path.join(dir, "node_modules", "pkg"))).toEqual(["index.js"]);
  });
});

describe("isInsideDir", () => {
  it("is true for the folder itself and below it, on POSIX and Windows", () => {
    expect(isInsideDir("/a/server", "/a/server", path.posix)).toBe(true);
    expect(isInsideDir("/a/server", "/a/server/node_modules", path.posix)).toBe(true);
    expect(isInsideDir("/a/server", "/a/server/..x/node_modules", path.posix)).toBe(true);
    expect(isInsideDir("C:\\app\\server", "C:\\app\\server\\node_modules", path.win32)).toBe(true);
  });

  it("is false next to it, above it and on another drive", () => {
    expect(isInsideDir("/a/server", "/a/server2", path.posix)).toBe(false);
    expect(isInsideDir("/a/server", "/a/node_modules", path.posix)).toBe(false);
    expect(isInsideDir("/a/server", "/node_modules", path.posix)).toBe(false);
    expect(isInsideDir("C:\\app\\server", "C:\\node_modules", path.win32)).toBe(false);
    expect(isInsideDir("C:\\app\\server", "D:\\app\\server\\node_modules", path.win32)).toBe(false);
  });
});
