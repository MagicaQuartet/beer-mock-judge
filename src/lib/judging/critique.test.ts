import { describe, expect, it } from "vitest";
import { isEmptyCritique, NOTE_FIELDS, NOTE_MAX, notesOf, parseCritiqueNotes, sameNotes, type CritiqueNotes } from "./critique";

// Built from code points, so no editor can turn them into (or out of) literals.
const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);
const ZWNJ = String.fromCodePoint(0x200c);
const HANGUL_FILLER = String.fromCodePoint(0x3164);

const EMPTY: CritiqueNotes = {
  aromaNote: "",
  appearanceNote: "",
  flavorNote: "",
  mouthfeelNote: "",
  overallNote: "",
  generalNote: "",
};

describe("critique notes (#43)", () => {
  it("has the five section notes in sheet order, then the general note", () => {
    expect(NOTE_FIELDS).toEqual(["aromaNote", "appearanceNote", "flavorNote", "mouthfeelNote", "overallNote", "generalNote"]);
    expect(NOTE_MAX).toBe(1000);
  });

  it("cleans every note as multi-line text and fills missing ones with empty", () => {
    const parsed = parseCritiqueNotes({ aromaNote: `  향은\r\n${RLO}좋음  `, generalNote: "총평\t한 줄" });
    expect(parsed).toEqual({ success: true, notes: { ...EMPTY, aromaNote: "향은\n좋음", generalNote: "총평 한 줄" } });
  });

  it("turns a blank or invisible-only note into empty", () => {
    const parsed = parseCritiqueNotes({ flavorNote: " \n ", overallNote: ZWSP + ZWNJ, generalNote: HANGUL_FILLER });
    expect(parsed).toEqual({ success: true, notes: EMPTY });
  });

  it("keeps Korean compatibility jamo as typed (NFC, never NFKC)", () => {
    const parsed = parseCritiqueNotes({ generalNote: "ㅋㅋ 좋아요" });
    expect(parsed.success && parsed.notes.generalNote).toBe("ㅋㅋ 좋아요");
  });

  it("caps each note at 1000 code points, counting an emoji once", () => {
    expect(parseCritiqueNotes({ aromaNote: "🍺".repeat(1000) }).success).toBe(true);
    const tooLong = parseCritiqueNotes({ mouthfeelNote: "가".repeat(1001) });
    expect(tooLong.success).toBe(false);
    if (!tooLong.success) {
      expect(tooLong.error.issues).toMatchObject([{ path: ["mouthfeelNote"], message: "첨삭은 항목마다 1000자 이하여야 합니다." }]);
    }
  });

  it("reads only the note fields", () => {
    const input = { ...EMPTY, generalNote: "x", authorId: "someone", sheetId: "s" } as Record<string, string>;
    const parsed = parseCritiqueNotes(input);
    expect(parsed.success && Object.keys(parsed.notes).sort()).toEqual([...NOTE_FIELDS].sort());
  });

  it("is empty only when every note is", () => {
    expect(isEmptyCritique(EMPTY)).toBe(true);
    for (const field of NOTE_FIELDS) expect(isEmptyCritique({ ...EMPTY, [field]: "x" })).toBe(false);
  });

  it("is the same only when every note is", () => {
    const notes = { ...EMPTY, aromaNote: "a", generalNote: "g" };
    expect(sameNotes(notes, { ...notes })).toBe(true);
    for (const field of NOTE_FIELDS) expect(sameNotes(notes, { ...notes, [field]: `${notes[field]}!` })).toBe(false);
  });

  it("picks the note columns off a row", () => {
    const row = { ...EMPTY, aromaNote: "a", id: "c1", authorId: "p1" };
    expect(notesOf(row)).toEqual({ ...EMPTY, aromaNote: "a" });
  });
});
