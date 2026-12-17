import { describe, expect, it } from "vitest";
import { navigationDecision, originOf, permissionAllowed } from "./navigation";
import { windowPreferences } from "./pages";

const LOCAL = "http://127.0.0.1:53412";

describe("navigationDecision", () => {
  it("allows only the current local origin, compared exactly", () => {
    expect(navigationDecision(`${LOCAL}/`, LOCAL)).toBe("allow");
    expect(navigationDecision(`${LOCAL}/rooms/1?x=1#y`, LOCAL)).toBe("allow");
    expect(navigationDecision("HTTP://127.0.0.1:53412/x", LOCAL)).toBe("allow");
  });

  it("sends other http(s) URLs to the system browser: another port, localhost, https, the LAN port", () => {
    for (const url of [
      "http://127.0.0.1:53413/",
      "http://localhost:53412/",
      "https://127.0.0.1:53412/",
      "https://127.0.0.1:23456/",
      "http://[::1]:53412/",
      "https://www.bjcp.org/style/2021/",
      "http://127.0.0.1/",
    ]) {
      expect(navigationDecision(url, LOCAL), url).toBe("external");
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

  it("allows nothing while no server is ready", () => {
    expect(navigationDecision(`${LOCAL}/`, null)).toBe("external");
    expect(navigationDecision("file:///", null)).toBe("deny");
  });

  it("moves with the allowlist after a restart on a new port", () => {
    expect(navigationDecision(`${LOCAL}/`, "http://127.0.0.1:53999")).toBe("external");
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
