import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_TTL_MS,
  generateSessionToken,
  hashSessionToken,
  isSessionExpired,
  sessionCookieOptions,
  sessionExpiry,
} from "./token";

describe("generateSessionToken", () => {
  it("is 32 random bytes in base64url", () => {
    const token = generateSessionToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
  });

  it("does not repeat", () => {
    const tokens = new Set(Array.from({ length: 100 }, generateSessionToken));
    expect(tokens.size).toBe(100);
  });
});

describe("hashSessionToken", () => {
  it("is sha256 hex of the token and never the token itself", () => {
    const token = generateSessionToken();
    const id = hashSessionToken(token);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id).toBe(createHash("sha256").update(token).digest("hex"));
    expect(id).not.toContain(token);
  });

  it("is deterministic", () => {
    expect(hashSessionToken("abc")).toBe(hashSessionToken("abc"));
    expect(hashSessionToken("abc")).not.toBe(hashSessionToken("abd"));
  });
});

describe("session expiry", () => {
  it("expires 30 days after creation", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    expect(SESSION_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(sessionExpiry(now).toISOString()).toBe("2026-01-31T00:00:00.000Z");
  });

  it("treats a session as expired at and after expiresAt", () => {
    const expiresAt = new Date("2026-01-31T00:00:00Z");
    expect(isSessionExpired(expiresAt, new Date("2026-01-30T23:59:59Z"))).toBe(false);
    expect(isSessionExpired(expiresAt, expiresAt)).toBe(true);
    expect(isSessionExpired(expiresAt, new Date("2026-02-01T00:00:00Z"))).toBe(true);
  });
});

describe("sessionCookieOptions", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is httpOnly, lax, root-scoped and carries the expiry", () => {
    const expiresAt = new Date("2026-01-31T00:00:00Z");
    expect(sessionCookieOptions(expiresAt)).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      expires: expiresAt,
    });
  });

  it("is secure only in production", () => {
    vi.stubEnv("BJCP_LAN_HTTP", undefined);
    vi.stubEnv("NODE_ENV", "production");
    expect(sessionCookieOptions(new Date()).secure).toBe(true);
    vi.stubEnv("NODE_ENV", "development");
    expect(sessionCookieOptions(new Date()).secure).toBe(false);
    vi.stubEnv("NODE_ENV", "test");
    expect(sessionCookieOptions(new Date()).secure).toBe(false);
  });

  // #59: the opt-in plain-HTTP LAN flag. Only the exact value "1" turns Secure off.
  describe("BJCP_LAN_HTTP", () => {
    // Values that look like "on" but aren't the one enabling value, plus "off" values.
    const NOT_ENABLING = ["", "0", "true", "TRUE", "yes", "on", "01", "1.0", " 1", "1 ", "1\n", "11", "-1", "１"];

    it("drops Secure in production when it is exactly 1", () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("BJCP_LAN_HTTP", "1");
      expect(sessionCookieOptions(new Date()).secure).toBe(false);
    });

    it("keeps Secure in production when unset", () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("BJCP_LAN_HTTP", undefined);
      expect(process.env.BJCP_LAN_HTTP).toBeUndefined();
      expect(sessionCookieOptions(new Date()).secure).toBe(true);
    });

    it.each(NOT_ENABLING)("keeps Secure in production for %j", (value) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("BJCP_LAN_HTTP", value);
      expect(sessionCookieOptions(new Date()).secure).toBe(true);
    });

    it.each(["development", "test"])("leaves %s unchanged: never Secure, flag on, off or malformed", (mode) => {
      vi.stubEnv("NODE_ENV", mode);
      for (const value of [undefined, "1", ...NOT_ENABLING]) {
        vi.stubEnv("BJCP_LAN_HTTP", value);
        expect(sessionCookieOptions(new Date()).secure).toBe(false);
      }
    });

    it("changes nothing else about the cookie", () => {
      const expiresAt = new Date("2026-01-31T00:00:00Z");
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("BJCP_LAN_HTTP", undefined);
      const secure = sessionCookieOptions(expiresAt);
      vi.stubEnv("BJCP_LAN_HTTP", "1");
      const lan = sessionCookieOptions(expiresAt);
      expect(lan).toEqual({ ...secure, secure: false });
      expect(lan).toEqual({ httpOnly: true, sameSite: "lax", secure: false, path: "/", expires: expiresAt });
    });
  });
});
