// Cleaning for user-typed free text that is stored and shown to other people
// (room titles, entry labels, notes, scoresheet comments and consensus
// summaries). See .claude/pm/knowledge/gotchas/unicode.md.
//
// Characters are built with String.fromCodePoint rather than written as
// escapes, because some editing tools turn escapes into literal characters.

const cp = String.fromCodePoint;

/** Line breaks and tabs: become a space (single-line) or "\n" (multi-line). */
const LINE_BREAKS = new RegExp(`\\r\\n|[\\r\\n\\v\\f${cp(0x85)}${cp(0x2028)}${cp(0x2029)}]`, "g");
const TABS = /\t/g;
/** Remaining control characters (C0, DEL, C1), except the "\n" kept in multi-line text. */
const CONTROLS = /[^\P{Cc}\n]/gu;
/**
 * Bidi controls (LRE..RLO, LRI..PDI, LRM, RLM, ALM), which can reorder the
 * surrounding text, and the tag characters U+E0020-E007F, which can hide
 * text. ZWJ/ZWNJ and VS15/VS16 are kept: emoji and joining scripts need them.
 */
const BIDI_AND_TAGS = new RegExp(
  `[${cp(0x202a)}-${cp(0x202e)}${cp(0x2066)}-${cp(0x2069)}${cp(0x200e)}${cp(0x200f)}${cp(0x061c)}${cp(0xe0020)}-${cp(0xe007f)}]`,
  "gu",
);

/**
 * Cleans user text before validation and storage. It strips control, bidi and
 * tag characters, turns line breaks into spaces (or "\n" when `multiline`),
 * applies NFC and trims. Run length caps on the result, counted with
 * `codePointLength`.
 *
 * NFC, not NFKC: this is stored, displayed text. NFKC rewrites Korean
 * compatibility jamo ("ㅋㅋ" becomes conjoining U+110F U+110F, "ㄱㅏ" becomes
 * "가") and folds "½", "₂" and "①". Use NFKC only when building comparison keys.
 */
export function cleanUserText(raw: string, { multiline = false }: { multiline?: boolean } = {}): string {
  return raw
    .replace(LINE_BREAKS, multiline ? "\n" : " ")
    .replace(TABS, " ")
    .replace(CONTROLS, "")
    .replace(BIDI_AND_TAGS, "")
    .normalize("NFC")
    .trim();
}

/** Length in code points, so an emoji or a supplementary character counts once. */
export function codePointLength(s: string): number {
  return Array.from(s).length;
}

// Characters that render as nothing. A field made only of these counts as empty.
const VISIBLE = new RegExp(
  `[^\\p{Default_Ignorable_Code_Point}\\p{Cf}\\p{Cc}\\p{Z}${cp(0x2800)}${cp(0x3164)}${cp(0xffa0)}${cp(0x115f)}${cp(0x1160)}]`,
  "u",
);

export function hasVisibleText(s: string): boolean {
  return VISIBLE.test(s);
}
