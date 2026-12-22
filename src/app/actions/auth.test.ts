import { beforeEach, describe, expect, it, vi } from "vitest";

// --- next/headers: an in-memory cookie jar ---------------------------------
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

// --- next/navigation: redirect throws a sentinel, like the real one --------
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

// --- next/server: after() keeps its callbacks, as Next does until the response is sent ---
const afterCallbacks: (() => unknown)[] = [];
vi.mock("next/server", () => ({ after: (callback: () => unknown) => void afterCallbacks.push(callback) }));

// --- @/lib/db ---------------------------------------------------------------
const dbMock = {
  user: { create: vi.fn(), findUnique: vi.fn(), deleteMany: vi.fn() },
  session: { create: vi.fn(), findUnique: vi.fn(), deleteMany: vi.fn() },
  // The action never VACUUMs itself (#93): requestVacuum (mocked below) does, later.
  $executeRaw: vi.fn(),
};
vi.mock("@/lib/db", () => ({ db: dbMock }));

// The VACUUM scheduler (#93) is tested in src/lib/vacuum.test.ts; here: when the action asks for it.
const requestVacuum = vi.fn();
vi.mock("@/lib/vacuum", () => ({ requestVacuum: (db: unknown) => requestVacuum(db) }));

// Real password + session helpers run; verifyPassword is wrapped so calls can be counted.
vi.mock("@/lib/auth/password", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/password")>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});

// Account deletion's room cleanup + user delete is one lib transaction, covered
// against real SQLite in src/lib/rooms/account-deletion.test.ts. Here: who it
// is called for, and when.
const deleteUserAccount = vi.fn(async (...args: [db: unknown, userId: string]): Promise<"overwritten" | "left-for-vacuum"> => {
  void args;
  // The cookie must still be set while the delete runs (cleared only after it).
  deletionSawCookie = cookieStore.has(SESSION_COOKIE);
  return "overwritten";
});
let deletionSawCookie: boolean | undefined;
vi.mock("@/lib/rooms/account-deletion", () => ({
  deleteUserAccount: (db: unknown, userId: string) => deleteUserAccount(db, userId),
}));

const { signup, login, logout, deleteAccount } = await import("./auth");
const { verifyPassword, hashPassword, getDummyHash } = await import("@/lib/auth/password");
const { SESSION_COOKIE, hashSessionToken } = await import("@/lib/auth/token");

/** `next` values that must never be followed (the unit tests in return-to.test.ts cover more). */
const UNSAFE_NEXT = [
  "//evil.com",
  "/\\evil.com",
  "/\t/evil.com",
  "https://evil",
  "javascript:alert(1)",
  "%2F%2Fevil.com",
];

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

async function expectRedirect(promise: Promise<unknown>, url: string) {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RedirectSentinel);
  expect((err as RedirectSentinel).url).toBe(url);
}

/** Log a user in by planting a cookie whose hash resolves to `user`. */
function loggedInAs(user: { id: string; username: string }, token = "existing-token") {
  cookieStore.set(SESSION_COOKIE, { value: token });
  dbMock.session.findUnique.mockResolvedValue({
    expiresAt: new Date(Date.now() + 60_000),
    user,
  });
}

beforeEach(() => {
  cookieStore.clear();
  afterCallbacks.length = 0;
  vi.clearAllMocks();
  dbMock.session.findUnique.mockResolvedValue(null);
  dbMock.session.deleteMany.mockResolvedValue({ count: 0 });
  dbMock.user.deleteMany.mockResolvedValue({ count: 1 });
  dbMock.$executeRaw.mockResolvedValue(0);
});

// ---------------------------------------------------------------------------

describe("signup", () => {
  const valid = {
    username: "Brewer_1",
    password: "s3cret-pass",
    passwordConfirm: "s3cret-pass",
    adult: "on",
  };

  it.each([
    ["missing", { ...valid, adult: undefined }],
    ["not 'on'", { ...valid, adult: "true" }],
  ])("rejects when the adult attestation is %s", async (_label, fields) => {
    const { adult, ...rest } = fields;
    const fd = form(adult === undefined ? rest : { ...rest, adult });
    expect(await signup({}, fd)).toEqual({
      fieldErrors: { adult: "만 19세 이상만 가입할 수 있습니다." },
      values: { username: "Brewer_1" },
    });
    expect(dbMock.user.create).not.toHaveBeenCalled();
  });

  it("rejects a password confirmation mismatch", async () => {
    const res = await signup({}, form({ ...valid, passwordConfirm: "different" }));
    expect(res).toEqual({
      fieldErrors: { passwordConfirm: "비밀번호가 일치하지 않습니다." },
      values: { username: "Brewer_1" },
    });
    expect(dbMock.user.create).not.toHaveBeenCalled();
  });

  it("echoes the raw username but never the password on error", async () => {
    const res = await signup({}, form({ ...valid, username: " Bad Name ", adult: "on" }));
    expect(res.fieldErrors).toEqual({
      username: "아이디는 영문, 숫자, 밑줄(_)로 3~20자여야 합니다.",
    });
    expect(res.values).toEqual({ username: " Bad Name " });
    expect(JSON.stringify(res)).not.toContain(valid.password);
  });

  it("clamps the echoed username to the sign-up maximum", async () => {
    const res = await signup({}, form({ ...valid, username: "u".repeat(5000) }));
    expect(res.values).toEqual({ username: "u".repeat(20) });
  });

  it("reports every invalid field at once, still without echoing passwords", async () => {
    const res = await signup(
      {},
      form({ username: "x", password: "short-1", passwordConfirm: "short-1", next: "/join/ABC" }),
    );
    expect(res).toEqual({
      fieldErrors: {
        username: "아이디는 영문, 숫자, 밑줄(_)로 3~20자여야 합니다.",
        password: "비밀번호는 8자 이상이어야 합니다.",
        adult: "만 19세 이상만 가입할 수 있습니다.",
      },
      values: { username: "x" },
    });
    expect(JSON.stringify(res)).not.toContain("short-1");
  });

  it("deletes a previously planted session when signing up", async () => {
    dbMock.user.create.mockResolvedValue({ id: "u-new" });
    cookieStore.set(SESSION_COOKIE, { value: "prior-token" });

    await expectRedirect(signup({}, form(valid)), "/");

    expect(dbMock.session.deleteMany).toHaveBeenCalledWith({
      where: { id: hashSessionToken("prior-token") },
    });
    expect(cookieStore.get(SESSION_COOKIE)!.value).not.toBe("prior-token");
  });

  it("creates a lowercased user with a scrypt hash, starts a session and redirects", async () => {
    dbMock.user.create.mockResolvedValue({ id: "u-new" });

    await expectRedirect(signup({}, form(valid)), "/");

    const { data } = dbMock.user.create.mock.calls[0][0];
    expect(data.username).toBe("brewer_1");
    expect(data.passwordHash.startsWith("scrypt$")).toBe(true);
    expect(data.passwordHash).not.toContain(valid.password);
    expect(data.adultAttestedAt).toBeInstanceOf(Date);

    // Session rotated: new row for the user, cookie holds the token, expired rows purged.
    const sessionData = dbMock.session.create.mock.calls[0][0].data;
    expect(sessionData.userId).toBe("u-new");
    const cookie = cookieStore.get(SESSION_COOKIE)!;
    expect(sessionData.id).toBe(hashSessionToken(cookie.value));
    expect(dbMock.session.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lte: expect.any(Date) } },
    });
  });

  it("reports a duplicate username (P2002)", async () => {
    dbMock.user.create.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }));
    const res = await signup({}, form(valid));
    expect(res).toEqual({
      fieldErrors: { username: "이미 사용 중인 아이디입니다." },
      values: { username: "Brewer_1" },
    });
    expect(JSON.stringify(res)).not.toContain(valid.password);
    expect(dbMock.session.create).not.toHaveBeenCalled();
  });

  it("redirects to a safe next after sign-up", async () => {
    dbMock.user.create.mockResolvedValue({ id: "u-new" });
    await expectRedirect(signup({}, form({ ...valid, next: "/join/ABCDE12345" })), "/join/ABCDE12345");
    expect(dbMock.session.create.mock.calls[0][0].data.userId).toBe("u-new");
  });

  it.each(UNSAFE_NEXT)("redirects to / instead of the unsafe next %j", async (next) => {
    dbMock.user.create.mockResolvedValue({ id: "u-new" });
    await expectRedirect(signup({}, form({ ...valid, next })), "/");
  });

  it("rethrows other database errors", async () => {
    dbMock.user.create.mockRejectedValue(new Error("disk full"));
    await expect(signup({}, form(valid))).rejects.toThrow("disk full");
  });
});

describe("login", () => {
  it("gives identical errors for unknown user and wrong password, verifying both times", async () => {
    dbMock.user.findUnique.mockResolvedValueOnce(null);
    const unknown = await login({}, form({ username: "Brewer", password: "wrong-password" }));

    const passwordHash = await hashPassword("right-password");
    dbMock.user.findUnique.mockResolvedValueOnce({ id: "u1", passwordHash });
    const wrong = await login({}, form({ username: "Brewer", password: "wrong-password" }));

    expect(unknown).toEqual({
      error: "아이디 또는 비밀번호가 올바르지 않습니다.",
      values: { username: "Brewer" },
    });
    expect(wrong).toEqual(unknown);
    expect(JSON.stringify(unknown)).not.toContain("wrong-password");
    expect(verifyPassword).toHaveBeenCalledTimes(2);
    // The unknown-user path must verify against the real dummy hash, not a cheap stand-in.
    expect(vi.mocked(verifyPassword).mock.calls[0][1]).toBe(await getDummyHash());
    expect(vi.mocked(verifyPassword).mock.calls[1][1]).toBe(passwordHash);
    expect(dbMock.session.create).not.toHaveBeenCalled();
  });

  it("clamps the echoed username to the login maximum", async () => {
    const res = await login({}, form({ username: "u".repeat(5000), password: "whatever-1" }));
    expect(res).toEqual({
      error: "아이디 또는 비밀번호가 올바르지 않습니다.",
      values: { username: "u".repeat(64) },
    });
    expect(dbMock.user.findUnique).not.toHaveBeenCalled();
  });

  it("gives the same generic error for malformed input", async () => {
    expect(await login({}, form({ username: "", password: "" }))).toEqual({
      error: "아이디 또는 비밀번호가 올바르지 않습니다.",
      values: { username: "" },
    });
  });

  it("rotates the session on success", async () => {
    const passwordHash = await hashPassword("right-password");
    dbMock.user.findUnique.mockResolvedValue({ id: "u1", passwordHash });
    cookieStore.set(SESSION_COOKIE, { value: "old-token" });

    await expectRedirect(login({}, form({ username: "Brewer", password: "right-password" })), "/");

    expect(dbMock.user.findUnique.mock.calls[0][0].where).toEqual({ username: "brewer" });
    // Old session deleted, new one created with a different token.
    expect(dbMock.session.deleteMany).toHaveBeenCalledWith({
      where: { id: hashSessionToken("old-token") },
    });
    const cookie = cookieStore.get(SESSION_COOKIE)!;
    expect(cookie.value).not.toBe("old-token");
    expect(dbMock.session.create.mock.calls[0][0].data).toMatchObject({
      id: hashSessionToken(cookie.value),
      userId: "u1",
    });
    expect(dbMock.session.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lte: expect.any(Date) } },
    });
  });
});

describe("login return-to", () => {
  async function loginAs(next?: string) {
    dbMock.user.findUnique.mockResolvedValue({
      id: "u1",
      passwordHash: await hashPassword("right-password"),
    });
    const fields: Record<string, string> = { username: "Brewer", password: "right-password" };
    if (next !== undefined) fields.next = next;
    return login({}, form(fields));
  }

  it("redirects to a safe next", async () => {
    await expectRedirect(loginAs("/join/ABC"), "/join/ABC");
    expect(dbMock.session.create.mock.calls[0][0].data.userId).toBe("u1");
  });

  it("keeps the query string of a safe next", async () => {
    await expectRedirect(loginAs("/join/ABC?from=link"), "/join/ABC?from=link");
  });

  it("redirects to / when next is missing", async () => {
    await expectRedirect(loginAs(), "/");
  });

  it.each(UNSAFE_NEXT)("redirects to / instead of the unsafe next %j", async (next) => {
    await expectRedirect(loginAs(next), "/");
  });

  it("does not redirect (or leak next) when the credentials are wrong", async () => {
    dbMock.user.findUnique.mockResolvedValue(null);
    const res = await login({}, form({ username: "Brewer", password: "nope-nope", next: "/join/ABC" }));
    expect(res).toEqual({
      error: "아이디 또는 비밀번호가 올바르지 않습니다.",
      values: { username: "Brewer" },
    });
  });
});

describe("logout", () => {
  it("deletes the session row, clears the cookie and redirects", async () => {
    cookieStore.set(SESSION_COOKIE, { value: "tok" });
    await expectRedirect(logout(), "/");
    expect(dbMock.session.deleteMany).toHaveBeenCalledWith({
      where: { id: hashSessionToken("tok") },
    });
    expect(cookieStore.get(SESSION_COOKIE)).toMatchObject({ value: "", options: { maxAge: 0 } });
  });
});

describe("deleteAccount", () => {
  const me = { id: "u-me", username: "brewer" };

  it("redirects to /login?next=/account when logged out, deleting nothing", async () => {
    await expectRedirect(deleteAccount({}, form({ password: "whatever" })), "/login?next=%2Faccount");
    expect(deleteUserAccount).not.toHaveBeenCalled();
  });

  it("rejects an empty password without deleting", async () => {
    loggedInAs(me);
    expect(await deleteAccount({}, form({ password: "" }))).toEqual({
      fieldErrors: { password: "비밀번호를 입력해 주세요." },
    });
    expect(deleteUserAccount).not.toHaveBeenCalled();
  });

  it("rejects a wrong password without deleting", async () => {
    loggedInAs(me);
    dbMock.user.findUnique.mockResolvedValue({ passwordHash: await hashPassword("right-password") });
    expect(await deleteAccount({}, form({ password: "wrong-password" }))).toEqual({
      fieldErrors: { password: "비밀번호가 올바르지 않습니다." },
    });
    expect(deleteUserAccount).not.toHaveBeenCalled();
  });

  it("rejects when the session resolves but the user row is missing", async () => {
    loggedInAs(me);
    dbMock.user.findUnique.mockResolvedValue(null);
    expect(await deleteAccount({}, form({ password: "right-password" }))).toEqual({
      fieldErrors: { password: "비밀번호가 올바르지 않습니다." },
    });
    expect(deleteUserAccount).not.toHaveBeenCalled();
  });

  it("deletes only the session user (ignoring ids in the form), clears the cookie, redirects", async () => {
    loggedInAs(me);
    dbMock.user.findUnique.mockResolvedValue({ passwordHash: await hashPassword("right-password") });

    await expectRedirect(
      deleteAccount({}, form({ password: "right-password", id: "u-victim", userId: "u-victim" })),
      "/",
    );

    expect(dbMock.user.findUnique.mock.calls[0][0].where).toEqual({ id: "u-me" });
    // Room cleanup + user delete, for the session user only, through the app's db handle.
    expect(deleteUserAccount).toHaveBeenCalledTimes(1);
    expect(deleteUserAccount).toHaveBeenCalledWith(dbMock, "u-me");
    expect(cookieStore.get(SESSION_COOKIE)).toMatchObject({ value: "", options: { maxAge: 0 } });
  });

  it("runs the deletion before clearing the cookie", async () => {
    loggedInAs(me);
    dbMock.user.findUnique.mockResolvedValue({ passwordHash: await hashPassword("right-password") });
    deletionSawCookie = undefined;

    await expectRedirect(deleteAccount({}, form({ password: "right-password" })), "/");
    expect(deletionSawCookie).toBe(true);
  });

  it("keeps the session (no cookie clear, no redirect) when the deletion fails", async () => {
    loggedInAs(me);
    dbMock.user.findUnique.mockResolvedValue({ passwordHash: await hashPassword("right-password") });
    deleteUserAccount.mockRejectedValueOnce(new Error("disk full"));

    await expect(deleteAccount({}, form({ password: "right-password" }))).rejects.toThrow("disk full");
    expect(cookieStore.get(SESSION_COOKIE)?.value).toBe("existing-token");
    expect(afterCallbacks).toHaveLength(0);
    expect(requestVacuum).not.toHaveBeenCalled();
  });

  // #93: the file is rewritten after the deletion, so its free space keeps nothing deleted; off the
  // request path, since a VACUUM holds the one connection for as long as the whole file takes.
  it("asks for a VACUUM of the app's database after the response, never on the request path", async () => {
    loggedInAs(me);
    dbMock.user.findUnique.mockResolvedValue({ passwordHash: await hashPassword("right-password") });

    await expectRedirect(deleteAccount({}, form({ password: "right-password" })), "/");

    // Nothing ran yet: Next runs after() callbacks once the response is sent.
    expect(requestVacuum).not.toHaveBeenCalled();
    expect(dbMock.$executeRaw).not.toHaveBeenCalled();
    expect(afterCallbacks).toHaveLength(1);
    // The callback only asks (and returns nothing for Next's stop to wait on).
    expect(afterCallbacks[0]()).toBeUndefined();
    expect(requestVacuum).toHaveBeenCalledTimes(1);
    expect(requestVacuum).toHaveBeenCalledWith(dbMock);
    expect(dbMock.$executeRaw).not.toHaveBeenCalled();
  });

  it("logs a line without member data when the deletion couldn't overwrite, and still asks for the VACUUM", async () => {
    loggedInAs(me);
    dbMock.user.findUnique.mockResolvedValue({ passwordHash: await hashPassword("right-password") });
    deleteUserAccount.mockResolvedValueOnce("left-for-vacuum");
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expectRedirect(deleteAccount({}, form({ password: "right-password" })), "/");

      expect(cookieStore.get(SESSION_COOKIE)).toMatchObject({ value: "", options: { maxAge: 0 } });
      expect(warned).toHaveBeenCalledTimes(1);
      const line = String(warned.mock.calls[0][0]);
      expect(line).toBe("An account deletion ran without overwriting (a full disk or a timeout); the VACUUM after it removes the bytes.");
      afterCallbacks[0]();
      expect(requestVacuum).toHaveBeenCalledWith(dbMock);
    } finally {
      warned.mockRestore();
    }
  });

  it("logs nothing when the deletion overwrote what it deleted", async () => {
    loggedInAs(me);
    dbMock.user.findUnique.mockResolvedValue({ passwordHash: await hashPassword("right-password") });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expectRedirect(deleteAccount({}, form({ password: "right-password" })), "/");
      expect(warned).not.toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }
  });
});
