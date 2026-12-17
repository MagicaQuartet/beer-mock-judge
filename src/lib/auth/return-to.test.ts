import { describe, expect, it } from "vitest";
import { RETURN_TO_MAX_LENGTH, returnToParam, safeReturnTo, withReturnTo } from "./return-to";

const KOREAN_NEXT = "/search?q=" + "맥주".repeat(30);
const KOREAN_NEXT_ENCODED = "/search?q=" + "%EB%A7%A5%EC%A3%BC".repeat(30);

describe("safeReturnTo", () => {
  it.each([
    ["/", "/"],
    ["/join/ABC", "/join/ABC"],
    ["/join/ABCDE12345?x=1#top", "/join/ABCDE12345?x=1#top"],
    ["/account", "/account"],
    ["/rooms/a/../b", "/rooms/b"],
    ["/%2F%2Fevil.com", "/%2F%2Fevil.com"], // encoded slashes stay an in-site path
    [KOREAN_NEXT, KOREAN_NEXT_ENCODED],
  ])("keeps the same-origin path %j", (raw, expected) => {
    expect(safeReturnTo(raw)).toBe(expected);
  });

  // Every bad input here would produce something OTHER than "/" if the layer
  // named in the comment were removed, so each layer is pinned by a test.
  it.each([
    // Layer 1 (raw pre-check): without it these resolve to an in-site path.
    ["join/ABC"], // → "/join/ABC"
    ["./join"], // → "/join"
    ["?next=/x"], // → "/?next=/x"
    ["#frag"], // → "/#frag"
    ["%2F%2Fevil.com"], // → "/%2F%2Fevil.com"
    ["/a\\b"], // → "/a/b"
    ["/join/\tABC"], // → "/join/ABC"
    ["/join/\nABC"], // → "/join/ABC"
    // Backslash/tab spellings of "//host": layer 2 would also catch these.
    ["/\\evil.com/x"],
    ["/\t/evil.com/x"],
    ["/\u0000/evil.com"],
    ["/\u007f/evil.com"],
    ["/\u0085/evil.com"],
    [" /join/ABC"],
    // Layer 2 (origin check): without it the host is dropped and the path kept.
    ["//evil.com/join/ABC"], // → "/join/ABC"
    ["///evil.com/x"], // → "/x"
    ["//evil.com"],
    // Layer 3 (normalised-output check): dot segments normalise to "//host".
    ["/.//evil.com/x"], // → "//evil.com/x"
    ["/a/..//evil.com/x"], // → "//evil.com/x"
    ["/././/evil.com"], // → "//evil.com"
    // Absolute URLs and schemes.
    ["https://evil"],
    ["https://evil.com/path"],
    ["http:evil.com"],
    ["javascript:alert(1)"],
    ["JaVaScRiPt:alert(1)"],
    ["data:text/html,<script>alert(1)</script>"],
    ["\\\\evil.com"],
    [""],
  ])("rejects %j", (raw) => {
    expect(safeReturnTo(raw)).toBe("/");
  });

  it("rejects non-strings", () => {
    expect(safeReturnTo(undefined)).toBe("/");
    expect(safeReturnTo(null)).toBe("/");
    expect(safeReturnTo(["/join/ABC"])).toBe("/");
    expect(safeReturnTo(42)).toBe("/");
  });

  it("caps the normalised output, not the raw input", () => {
    const max = "/" + "a".repeat(RETURN_TO_MAX_LENGTH - 1);
    expect(safeReturnTo(max)).toBe(max);
    expect(safeReturnTo(max + "a")).toBe("/");
    // Short raw input whose percent-encoded form is too long.
    const hangul = "/" + "맥".repeat(Math.ceil(RETURN_TO_MAX_LENGTH / 9));
    expect(hangul.length).toBeLessThan(RETURN_TO_MAX_LENGTH);
    expect(safeReturnTo(hangul)).toBe("/");
    // Long raw input whose normalised form is short is fine (only the raw parse bound applies).
    const dotty = "/" + "./".repeat(RETURN_TO_MAX_LENGTH / 2 + 10) + "join/ABC";
    expect(dotty.length).toBeGreaterThan(RETURN_TO_MAX_LENGTH);
    expect(safeReturnTo(dotty)).toBe("/join/ABC");
    expect(safeReturnTo("/" + "a".repeat(4 * RETURN_TO_MAX_LENGTH))).toBe("/");
  });

  it("survives a second pass (page → hidden field → action)", () => {
    const once = safeReturnTo(KOREAN_NEXT);
    expect(once).not.toBe("/");
    expect(safeReturnTo(once)).toBe(once);
  });

  it("is idempotent and only ever returns a single-slash same-origin path (seeded fuzz)", () => {
    const parts = ["/", "//", "\\", ".", "..", "a", "evil.com", "%2F", "?", "#", "\t", ":", "맥", " ", "@", "x="];
    let seed = 12345;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let i = 0; i < 5000; i++) {
      let s = rand(4) === 0 ? "" : "/";
      for (let j = rand(8); j >= 0; j--) s += parts[rand(parts.length)];
      const out = safeReturnTo(s);
      expect(safeReturnTo(out), `input ${JSON.stringify(s)}`).toBe(out);
      expect(out.startsWith("/") && !out.startsWith("//"), `input ${JSON.stringify(s)}`).toBe(true);
      expect(new URL(out, "https://site.example").origin).toBe("https://site.example");
    }
  });
});

describe("withReturnTo", () => {
  it("appends an encoded next for a non-root path", () => {
    expect(withReturnTo("/signup", "/join/ABC")).toBe("/signup?next=%2Fjoin%2FABC");
    expect(withReturnTo("/login", "/join/ABC?x=1&y=2")).toBe(
      "/login?next=%2Fjoin%2FABC%3Fx%3D1%26y%3D2",
    );
  });

  it("adds to an existing query instead of a second '?'", () => {
    expect(withReturnTo("/login?ref=home", "/join/ABC")).toBe("/login?ref=home&next=%2Fjoin%2FABC");
  });

  it("omits next when it is the default or unsafe", () => {
    expect(withReturnTo("/signup", "/")).toBe("/signup");
    expect(withReturnTo("/signup", undefined)).toBe("/signup");
    expect(withReturnTo("/signup", "//evil.com")).toBe("/signup");
  });
});

describe("returnToParam", () => {
  it("sanitises a single value and ignores repeated keys", () => {
    expect(returnToParam({ next: "/join/ABC" })).toBe("/join/ABC");
    expect(returnToParam({ next: "https://evil" })).toBe("/");
    expect(returnToParam({ next: ["/join/ABC", "/x"] })).toBe("/");
    expect(returnToParam({})).toBe("/");
  });
});
