import { describe, expect, it } from "vitest";
import { addEntrySchema, createRoomSchema, defaultRoomTitle } from "./validation";

const cp = (...points: number[]) => String.fromCodePoint(...points);
const beer = cp(0x1f37a);

describe("defaultRoomTitle", () => {
  it("uses the date in Korea, not UTC", () => {
    // 2026-10-19 16:30 UTC is already 2026-10-20 in Seoul.
    expect(defaultRoomTitle(new Date("2026-10-19T16:30:00Z"))).toBe("플라이트 2026-10-20");
    expect(defaultRoomTitle(new Date("2026-10-19T14:59:00Z"))).toBe("플라이트 2026-10-19");
  });
});

describe("createRoomSchema", () => {
  it("trims and caps the title at 60", () => {
    expect(createRoomSchema.parse({ title: "  a  " }).title).toBe("a");
    expect(createRoomSchema.safeParse({ title: "a".repeat(60) }).success).toBe(true);
    expect(createRoomSchema.safeParse({ title: "a".repeat(61) }).success).toBe(false);
  });

  it("cleans the title before storing it: line breaks become spaces, controls and bidi are stripped", () => {
    expect(createRoomSchema.parse({ title: `a\nb${cp(0x07)}c${cp(0x202e)}d` }).title).toBe("a bcd");
  });

  it("caps after cleaning, in code points", () => {
    // 60 emoji are 120 UTF-16 units but 60 characters.
    expect(createRoomSchema.safeParse({ title: beer.repeat(60) }).success).toBe(true);
    expect(createRoomSchema.safeParse({ title: beer.repeat(61) }).success).toBe(false);
    // Stripped characters don't count against the cap.
    expect(createRoomSchema.safeParse({ title: "a".repeat(60) + cp(0x202e).repeat(10) }).success).toBe(true);
  });
});

describe("addEntrySchema", () => {
  const base = { roomId: "r1", label: "IPA", notes: "", styleId: "21A" };

  it("maps empty or invisible notes to null and keeps line breaks in notes", () => {
    expect(addEntrySchema.parse(base).notes).toBeNull();
    expect(addEntrySchema.parse({ ...base, notes: `  ${cp(0x200b)} ` }).notes).toBeNull();
    expect(addEntrySchema.parse({ ...base, notes: "a\r\nb" }).notes).toBe("a\nb");
    expect(addEntrySchema.parse({ ...base, notes: undefined }).notes).toBeNull();
  });

  it("cleans the label and the notes", () => {
    const parsed = addEntrySchema.parse({
      ...base,
      label: `x${cp(0x202e)}y${cp(0xe0041)}`,
      notes: `n${cp(0x2066)}o\tte`,
    });
    expect(parsed.label).toBe("xy");
    expect(parsed.notes).toBe("no te");
  });

  it("rejects a label that is empty after cleaning", () => {
    expect(addEntrySchema.safeParse({ ...base, label: cp(0x202e, 0x200b) }).success).toBe(false);
  });

  it("caps notes at 200 code points", () => {
    expect(addEntrySchema.safeParse({ ...base, notes: beer.repeat(200) }).success).toBe(true);
    expect(addEntrySchema.safeParse({ ...base, notes: beer.repeat(201) }).success).toBe(false);
  });

  it.each(["21A", "1A", "34C"])("accepts the style id %j", (styleId) => {
    expect(addEntrySchema.safeParse({ ...base, styleId }).success).toBe(true);
  });

  it.each(["", "21", "A", "21a", "123A", "21AB", "21A "])("rejects the style id %j", (styleId) => {
    expect(addEntrySchema.safeParse({ ...base, styleId }).success).toBe(false);
  });

  it("rejects a missing or over-long room id", () => {
    expect(addEntrySchema.safeParse({ ...base, roomId: "" }).success).toBe(false);
    expect(addEntrySchema.safeParse({ ...base, roomId: "r".repeat(65) }).success).toBe(false);
  });
});
