import { describe, expect, it } from "vitest";
import { inviteOrigin, isLoopbackOrigin, lanOrigin, requestOrigin } from "./request-origin";

const h = (values: Record<string, string>) => new Headers(values);

describe("requestOrigin", () => {
  it("uses the Host header over plain HTTP by default", () => {
    expect(requestOrigin(h({ host: "192.168.0.23:3000" }))).toBe("http://192.168.0.23:3000");
    expect(requestOrigin(h({ host: "localhost:3000" }))).toBe("http://localhost:3000");
    expect(requestOrigin(h({ host: "[::1]:3000" }))).toBe("http://[::1]:3000");
  });

  it("prefers the first x-forwarded-host and honours x-forwarded-proto", () => {
    expect(
      requestOrigin(h({ host: "127.0.0.1:3000", "x-forwarded-host": "beer-mock-judge.example, proxy.internal", "x-forwarded-proto": "https,http" })),
    ).toBe("https://beer-mock-judge.example");
  });

  it("ignores an unknown proto", () => {
    expect(requestOrigin(h({ host: "example.org", "x-forwarded-proto": "javascript" }))).toBe("http://example.org");
  });

  it.each(["", "evil.com/path", "evil.com@other", "a b", "evil.com:3000/x", "evil.com?x", "[::1"])(
    "returns null for host %j",
    (host) => {
      expect(requestOrigin(h(host === "" ? {} : { host }))).toBeNull();
    },
  );
});

describe("isLoopbackOrigin", () => {
  it.each(["http://localhost", "http://localhost:3000", "http://LOCALHOST:3000", "http://127.0.0.1:3000", "http://127.5.5.5", "http://[::1]:3000", "https://[::1]", "http://0.0.0.0:3000", "http://0.1.2.3", "http://[::]:3000"])(
    "is true for %s",
    (origin) => {
      expect(isLoopbackOrigin(origin)).toBe(true);
    },
  );

  it.each(["http://192.168.0.23:3000", "http://10.0.0.1", "http://localhost.example:3000", "http://128.0.0.1", "http://[::2]:3000", "https://beer-mock-judge.example", "http://10.0.0.0:3000", "http://100.0.0.1"])(
    "is false for %s",
    (origin) => {
      expect(isLoopbackOrigin(origin)).toBe(false);
    },
  );
});

describe("lanOrigin", () => {
  it("accepts a plain http(s) origin", () => {
    expect(lanOrigin("http://192.168.0.23:3000")).toBe("http://192.168.0.23:3000");
    expect(lanOrigin(" https://my-laptop.local ")).toBe("https://my-laptop.local");
  });

  it.each([undefined, "", "192.168.0.23:3000", "ftp://192.168.0.23", "http://192.168.0.23:3000/", "http://evil.com/x", "http://a b", "http://u@evil.com", "http://localhost:3000", "http://127.0.0.1:3000"])(
    "rejects %j",
    (value) => {
      expect(lanOrigin(value)).toBeNull();
    },
  );
});

describe("inviteOrigin", () => {
  const LAN = "http://192.168.0.23:3000";

  it("uses the request's origin when it isn't loopback, ignoring the LAN origin", () => {
    expect(inviteOrigin(h({ host: "192.168.0.99:3000" }), LAN)).toEqual({ origin: "http://192.168.0.99:3000", loopback: false });
  });

  it("swaps a loopback origin for the LAN origin", () => {
    expect(inviteOrigin(h({ host: "localhost:3000" }), LAN)).toEqual({ origin: LAN, loopback: true });
    expect(inviteOrigin(h({ host: "127.0.0.1:3000" }), LAN)).toEqual({ origin: LAN, loopback: true });
  });

  it("has no origin on loopback without a (valid) LAN origin", () => {
    expect(inviteOrigin(h({ host: "localhost:3000" }), undefined)).toEqual({ origin: null, loopback: true });
    expect(inviteOrigin(h({ host: "localhost:3000" }), "http://evil.com/x")).toEqual({ origin: null, loopback: true });
  });

  it("has no origin and no loopback flag for an unusable host", () => {
    expect(inviteOrigin(h({ host: "evil.com/x" }), LAN)).toEqual({ origin: null, loopback: false });
  });
});
