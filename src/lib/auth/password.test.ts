import { describe, expect, it } from "vitest";
import { getDummyHash, hashPassword, verifyPassword } from "./password";

describe("hashPassword", () => {
  it("encodes scrypt params, salt and key", async () => {
    const encoded = await hashPassword("correct horse");
    const parts = encoded.split("$");
    expect(parts).toHaveLength(6);
    expect(parts.slice(0, 4)).toEqual(["scrypt", "16384", "8", "1"]);
    expect(Buffer.from(parts[4], "base64")).toHaveLength(16);
    expect(Buffer.from(parts[5], "base64")).toHaveLength(64);
    expect(encoded).not.toContain("correct horse");
  });

  it("uses a random salt per hash", async () => {
    const [a, b] = await Promise.all([hashPassword("same-password"), hashPassword("same-password")]);
    expect(a).not.toBe(b);
  });
});

describe("verifyPassword", () => {
  it("accepts the right password and rejects a wrong one", async () => {
    const encoded = await hashPassword("s3cret-pass");
    expect(await verifyPassword("s3cret-pass", encoded)).toBe(true);
    expect(await verifyPassword("s3cret-pasS", encoded)).toBe(false);
    expect(await verifyPassword("", encoded)).toBe(false);
  });

  it("handles non-ASCII passwords", async () => {
    const encoded = await hashPassword("맥주좋아요🍺");
    expect(await verifyPassword("맥주좋아요🍺", encoded)).toBe(true);
    expect(await verifyPassword("맥주좋아요", encoded)).toBe(false);
  });

  it.each([
    "",
    "plaintext",
    "bcrypt$16384$8$1$c2FsdA==$a2V5",
    "scrypt$16384$8$1$$a2V5",
    "scrypt$16384$8$1$c2FsdA==$",
    "scrypt$abc$8$1$c2FsdA==$a2V5",
    "scrypt$1000$8$1$c2FsdA==$a2V5", // N not a power of two
    "scrypt$262144$8$1$c2FsdA==$a2V5", // N above the 2^17 bound
    "scrypt$4294967296$8$1$c2FsdA==$a2V5", // N absurdly large
    "scrypt$16384$17$1$c2FsdA==$a2V5", // r above bound
    "scrypt$16384$8$5$c2FsdA==$a2V5", // p above bound
    "scrypt$16384$0$1$c2FsdA==$a2V5",
    "scrypt$16384$8$1$c2FsdA==$a2V5$extra",
  ])("rejects malformed hash %j without throwing", async (encoded) => {
    await expect(verifyPassword("anything", encoded)).resolves.toBe(false);
  });

  it("rejects an oversized salt (> 64 bytes)", async () => {
    const salt = Buffer.alloc(65, 1).toString("base64");
    const key = Buffer.alloc(64, 1).toString("base64");
    await expect(verifyPassword("anything", `scrypt$16384$8$1$${salt}$${key}`)).resolves.toBe(false);
  });

  it("rejects an oversized key (> 128 bytes)", async () => {
    const salt = Buffer.alloc(16, 1).toString("base64");
    const key = Buffer.alloc(129, 1).toString("base64");
    await expect(verifyPassword("anything", `scrypt$16384$8$1$${salt}$${key}`)).resolves.toBe(false);
  });
});

describe("getDummyHash", () => {
  it("returns the same valid hash each call", async () => {
    const a = await getDummyHash();
    const b = await getDummyHash();
    expect(a).toBe(b);
    expect(a.startsWith("scrypt$16384$8$1$")).toBe(true);
    expect(await verifyPassword("password123", a)).toBe(false);
  });
});
