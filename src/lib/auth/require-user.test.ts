import { beforeEach, describe, expect, it, vi } from "vitest";

class RedirectSentinel extends Error {
  constructor(public url: string) {
    super(`REDIRECT ${url}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new RedirectSentinel(url);
  },
}));
const getCurrentUser = vi.fn();
vi.mock("@/lib/auth/session", () => ({ getCurrentUser: () => getCurrentUser() }));

const { loginUrl, requireUser } = await import("./require-user");

beforeEach(() => getCurrentUser.mockReset());

describe("loginUrl", () => {
  it("adds a safe next and drops an unsafe one", () => {
    expect(loginUrl("/join/ABCDE12345")).toBe("/login?next=%2Fjoin%2FABCDE12345");
    expect(loginUrl("/")).toBe("/login");
    expect(loginUrl("//evil.com/join/x")).toBe("/login");
    expect(loginUrl("https://evil.com/x")).toBe("/login");
  });
});

describe("requireUser", () => {
  it("returns the session user", async () => {
    getCurrentUser.mockResolvedValue({ id: "u1", username: "brewer" });
    await expect(requireUser("/rooms/new")).resolves.toEqual({ id: "u1", username: "brewer" });
  });

  it("redirects a logged-out visitor to login with the return path", async () => {
    getCurrentUser.mockResolvedValue(null);
    await expect(requireUser("/rooms/new")).rejects.toMatchObject({ url: "/login?next=%2Frooms%2Fnew" });
  });
});
