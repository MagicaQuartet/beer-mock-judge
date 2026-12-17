import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, { value: string; options?: Record<string, unknown> }>();
const jar = {
  get: (name: string) => {
    const c = cookieStore.get(name);
    return c ? { name, value: c.value } : undefined;
  },
  set: vi.fn((name: string, value: string, options?: Record<string, unknown>) => {
    cookieStore.set(name, { value, options });
  }),
};

vi.mock("next/headers", () => ({ cookies: async () => jar }));

const dbMock = {
  session: {
    create: vi.fn(),
    findUnique: vi.fn(),
    deleteMany: vi.fn(),
  },
};
vi.mock("@/lib/db", () => ({ db: dbMock }));

const { createSession, destroyCurrentSession, getCurrentUser, purgeExpiredSessions } =
  await import("./session");
const { hashSessionToken, SESSION_COOKIE } = await import("./token");

beforeEach(() => {
  cookieStore.clear();
  vi.clearAllMocks();
});

describe("createSession", () => {
  it("stores only the token hash and puts the raw token in an httpOnly cookie", async () => {
    await createSession("user-1");

    const cookie = cookieStore.get(SESSION_COOKIE);
    expect(cookie).toBeDefined();
    expect(cookie!.options).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });

    const { data } = dbMock.session.create.mock.calls[0][0];
    expect(data.userId).toBe("user-1");
    expect(data.id).toBe(hashSessionToken(cookie!.value));
    expect(data.id).not.toBe(cookie!.value);
    expect(data.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000);
  });
});

describe("getCurrentUser", () => {
  it("returns null without a cookie and never queries the DB", async () => {
    expect(await getCurrentUser()).toBeNull();
    expect(dbMock.session.findUnique).not.toHaveBeenCalled();
  });

  it("looks the session up by token hash and returns the user", async () => {
    cookieStore.set(SESSION_COOKIE, { value: "tok" });
    dbMock.session.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() + 60_000),
      user: { id: "u1", username: "brewer" },
    });

    expect(await getCurrentUser()).toEqual({ id: "u1", username: "brewer" });
    expect(dbMock.session.findUnique.mock.calls[0][0].where).toEqual({
      id: hashSessionToken("tok"),
    });
  });

  it("returns null for an unknown token", async () => {
    cookieStore.set(SESSION_COOKIE, { value: "forged" });
    dbMock.session.findUnique.mockResolvedValue(null);
    expect(await getCurrentUser()).toBeNull();
  });

  it("rejects and deletes an expired session", async () => {
    cookieStore.set(SESSION_COOKIE, { value: "old" });
    dbMock.session.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() - 1),
      user: { id: "u1", username: "brewer" },
    });

    expect(await getCurrentUser()).toBeNull();
    expect(dbMock.session.deleteMany).toHaveBeenCalledWith({
      where: { id: hashSessionToken("old") },
    });
  });
});

describe("destroyCurrentSession", () => {
  it("deletes the session row and clears the cookie", async () => {
    cookieStore.set(SESSION_COOKIE, { value: "tok" });
    await destroyCurrentSession();

    expect(dbMock.session.deleteMany).toHaveBeenCalledWith({
      where: { id: hashSessionToken("tok") },
    });
    const cookie = cookieStore.get(SESSION_COOKIE);
    expect(cookie?.value).toBe("");
    expect(cookie?.options).toMatchObject({ maxAge: 0, httpOnly: true, path: "/" });
  });

  it("still clears the cookie when there is no session", async () => {
    await destroyCurrentSession();
    expect(dbMock.session.deleteMany).not.toHaveBeenCalled();
    expect(jar.set).toHaveBeenCalledOnce();
  });
});

describe("purgeExpiredSessions", () => {
  it("deletes every user's expired sessions", async () => {
    await purgeExpiredSessions();
    const { where } = dbMock.session.deleteMany.mock.calls[0][0];
    expect(Object.keys(where)).toEqual(["expiresAt"]);
    expect(where.expiresAt.lte).toBeInstanceOf(Date);
    expect(Math.abs(where.expiresAt.lte.getTime() - Date.now())).toBeLessThan(5_000);
  });
});

// #59: the set and the clear share one Secure rule, so a cookie set over plain
// HTTP in BJCP_LAN_HTTP mode can also be cleared there (browsers refuse a
// Secure Set-Cookie from an http:// page, which would leave logout half done).
describe("session cookie Secure flag on set and clear", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { flag: undefined, secure: true },
    { flag: "1", secure: false },
    { flag: "true", secure: true },
  ])("production with BJCP_LAN_HTTP=$flag: secure is $secure", async ({ flag, secure }) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BJCP_LAN_HTTP", flag);

    await createSession("user-1");
    expect(cookieStore.get(SESSION_COOKIE)!.options).toMatchObject({
      secure,
      httpOnly: true,
      sameSite: "lax",
      path: "/",
    });

    await destroyCurrentSession();
    expect(cookieStore.get(SESSION_COOKIE)).toMatchObject({ value: "", options: { secure, maxAge: 0 } });
  });
});
