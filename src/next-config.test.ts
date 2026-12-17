import { describe, expect, it } from "vitest";
import nextConfig from "../next.config";

// Invite codes ride in /join/CODE and in ?next=/join/CODE on /login and /signup:
// those pages must not leak the full URL in a cross-origin Referer.
describe("next.config headers", () => {
  it.each(["/join", "/join/:path*", "/login", "/signup"])("sends Referrer-Policy: same-origin on %s", async (source) => {
    const rules = await nextConfig.headers!();
    const rule = rules.find((r) => r.source === source);
    expect(rule?.headers).toContainEqual({ key: "Referrer-Policy", value: "same-origin" });
  });
});

describe("next.config server actions", () => {
  it("accepts a 3 MB history file upload (#36), and widens no origins", () => {
    expect(nextConfig.experimental?.serverActions).toEqual({ bodySizeLimit: "4mb" });
  });
});
