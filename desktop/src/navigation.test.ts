import { describe, expect, it } from "vitest";
import { isLoopbackHost, navigationDecision, originOf, permissionAllowed } from "./navigation";
import { windowPreferences } from "./pages";

const LOCAL = "http://127.0.0.1:53412";

describe("navigationDecision", () => {
  it("allows only the current local origin, compared exactly", () => {
    expect(navigationDecision(`${LOCAL}/`, LOCAL)).toBe("allow");
    expect(navigationDecision(`${LOCAL}/rooms/1?x=1#y`, LOCAL)).toBe("allow");
    expect(navigationDecision("HTTP://127.0.0.1:53412/x", LOCAL)).toBe("allow");
    // The URL parser makes these the local origin itself, as Chromium does.
    for (const url of ["http://127.1:53412/", "http://0x7f000001:53412/", "http://2130706433:53412/", "http://127.0.0.1.:53412/"]) {
      expect(navigationDecision(url, LOCAL), url).toBe("allow");
    }
  });

  it("sends other http(s) URLs to the system browser, whether a server is ready or not", () => {
    for (const url of [
      "https://www.bjcp.org/style/2021/",
      "http://example.com:53412/",
      // This computer's own LAN or link-local address on another port is not loopback.
      "https://192.168.0.10:23456/join/ABCD",
      "http://169.254.10.20:53413/",
      "http://[fe80::1]:53413/",
      "http://[2001:db8::1]/",
      "http://[::ffff:c0a8:1]/",
      "http://127.0.0.1.example.com/",
      "http://localhostx/",
      "http://notlocalhost/",
    ]) {
      expect(navigationDecision(url, LOCAL), url).toBe("external");
      expect(navigationDecision(url, null), url).toBe("external");
    }
  });

  // Another local program can listen on any other loopback port, and a page's address can hold
  // an invite code (/join/<code>): neither the window nor the system browser goes there. This
  // computer's own LAN and link-local addresses are not loopback: those go external (below).
  it("denies every other loopback address, in every spelling, whether a server is ready or not", () => {
    for (const url of [
      "http://127.0.0.1:53413/join/ABCD",
      "http://127.0.0.1/",
      "https://127.0.0.1:53412/",
      "https://127.0.0.1:23456/join/ABCD",
      "http://127.0.0.2:53412/",
      "http://127.255.255.254/",
      "http://127.1:53413/",
      "http://0x7f000001:53413/",
      "http://2130706433:53413/",
      "http://0177.0.0.1:53413/",
      "http://127.0.0.1.:53413/",
      "http://localhost:53412/",
      "http://LOCALHOST:53412/",
      "http://localhost.:53412/",
      "http://localhost..:53412/",
      "http://a.localhost:53412/",
      "http://x.y.LocalHost./",
      "https://localhost/",
      "http://[::1]:53412/",
      "http://[0:0:0:0:0:0:0:1]:53412/",
      "http://[::ffff:127.0.0.1]:53412/",
      "http://[::ffff:7f00:1]:53412/",
      "http://[::ffff:7f12:3456]/",
      "http://[::127.0.0.1]:53412/",
      "http://[::ffff:0:127.0.0.1]:53412/",
      "http://0.0.0.0:53412/",
      "http://0:53412/",
      "http://0.1.2.3/",
      "http://[::]:53412/",
      "http://[::ffff:0.0.0.0]:53412/",
    ]) {
      expect(navigationDecision(url, LOCAL), url).toBe("deny");
      expect(navigationDecision(url, null), url).toBe("deny");
    }
  });

  it("denies URLs with user info, even on the local origin", () => {
    expect(navigationDecision("http://user@127.0.0.1:53412/", LOCAL)).toBe("deny");
    expect(navigationDecision("http://user:pw@127.0.0.1:53412/", LOCAL)).toBe("deny");
    expect(navigationDecision("https://user@example.com/", LOCAL)).toBe("deny");
  });

  it("denies every other scheme and anything that doesn't parse", () => {
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "mailto:a@b.c", "app://x/", "about:blank", "chrome://gpu", "not a url", ""]) {
      expect(navigationDecision(url, LOCAL), url).toBe("deny");
    }
  });

  it("allows nothing while no server is ready, the last local origin included", () => {
    expect(navigationDecision(`${LOCAL}/`, null)).toBe("deny");
    expect(navigationDecision("file:///", null)).toBe("deny");
  });

  it("moves with the allowlist after a restart on a new port, and denies the old one", () => {
    expect(navigationDecision(`${LOCAL}/`, "http://127.0.0.1:53999")).toBe("deny");
    expect(navigationDecision("http://127.0.0.1:53999/history", "http://127.0.0.1:53999")).toBe("allow");
  });
});

describe("isLoopbackHost", () => {
  it("reads URL.hostname's forms of this computer's addresses", () => {
    for (const host of ["localhost", "localhost.", "a.localhost", "127.0.0.1", "127.9.9.9", "0.0.0.0", "[::1]", "[::]", "[::ffff:7f00:1]", "[::7f00:1]", "[::ffff:0:7f00:1]", "[::ffff:0:0]"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ["example.com", "localhost.example.com", "128.0.0.1", "126.255.255.255", "10.0.0.1", "[2001:db8::1]", "[::ffff:c0a8:1]", "[1::1]", "[fe80::1]", "[::1:0:0:1]", "", "[", "[:::]", "[1:2:3:4:5:6:7]"]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});

describe("originOf", () => {
  it("reads an origin, or null", () => {
    expect(originOf(`${LOCAL}/a/b`)).toBe(LOCAL);
    expect(originOf("::")).toBeNull();
  });
});

describe("permissionAllowed", () => {
  it("allows only the clipboard write, from the current local origin", () => {
    expect(permissionAllowed("clipboard-sanitized-write", LOCAL, LOCAL)).toBe(true);
    expect(permissionAllowed("clipboard-sanitized-write", "http://127.0.0.1:1", LOCAL)).toBe(false);
    expect(permissionAllowed("clipboard-sanitized-write", null, LOCAL)).toBe(false);
    expect(permissionAllowed("clipboard-sanitized-write", LOCAL, null)).toBe(false);
    for (const permission of ["clipboard-read", "media", "geolocation", "notifications", "openExternal", "fullscreen", "pointerLock", "hid", "serial", "usb"]) {
      expect(permissionAllowed(permission, LOCAL, LOCAL), permission).toBe(false);
    }
  });
});

describe("windowPreferences", () => {
  it("has no preload, isolates and sandboxes the page, and turns off Node, webviews and spellcheck", () => {
    const prefs = windowPreferences(false);
    expect(prefs).not.toHaveProperty("preload");
    expect(prefs).toMatchObject({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
      spellcheck: false,
      devTools: false,
    });
    expect(windowPreferences(true).devTools).toBe(true);
  });
});
