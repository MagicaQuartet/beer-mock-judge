// Keyword search for the entry form's style picker (#53). Client-safe: it
// imports nothing, so the client component can pull it in without the DB.

/** A style as the picker lists it: its code ("21A") and name. */
export type StyleOption = { id: string; name: string };

/** One category of the picker, its styles in guideline order. */
export type StyleOptionGroup = { number: number; name: string; styles: StyleOption[] };

export type StyleSearchResult = {
  /** Whether the query has any token; an empty or whitespace-only query shows every style. */
  active: boolean;
  /** The groups to show, in their given order, each with only its shown styles; groups left empty are dropped. */
  groups: StyleOptionGroup[];
  /** How many styles match the query. A kept selection that doesn't match is not counted. */
  matches: number;
};

/**
 * The comparison form of a query or a style field: lowercased, compatibility
 * forms folded, and diacritics and invisible characters stripped ("Kölsch" →
 * "kolsch", fullwidth "ＩＰＡ" → "ipa", a pasted zero-width space, soft hyphen
 * or braille blank U+2800 dropped). Unlike the comparison-key rule in
 * gotchas/unicode.md, control characters (\p{Cc}) stay on purpose, so a tab or
 * a newline still splits tokens. Only for comparing; nothing displays it.
 */
function searchKey(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\p{M}\p{Default_Ignorable_Code_Point}\p{Cf}\u{2800}]/gu, "");
}

/**
 * Narrows the picker's groups to the styles matching `query`. The query is
 * trimmed and split on whitespace; a style matches when every token appears,
 * case-insensitively, somewhere in its code, its name, or its category's
 * number and name ("american stout" matches all of 20, "American Porter and
 * Stout"). Styles and groups keep their order.
 *
 * `keepId`, the style currently selected, is always kept in its own group
 * even when it doesn't match, so filtering never removes the option the form
 * would submit.
 */
export function searchStyleGroups(
  groups: ReadonlyArray<StyleOptionGroup>,
  query: string,
  keepId = "",
): StyleSearchResult {
  const tokens = searchKey(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return {
      active: false,
      groups: [...groups],
      matches: groups.reduce((n, group) => n + group.styles.length, 0),
    };
  }

  let matches = 0;
  const shown: StyleOptionGroup[] = [];
  for (const group of groups) {
    const category = `${group.number} ${group.name}`;
    const styles = group.styles.filter((style) => {
      // Fields are joined with a space, and a token never holds one, so a
      // token can't match across two fields.
      const haystack = searchKey(`${style.id} ${style.name} ${category}`);
      const match = tokens.every((token) => haystack.includes(token));
      if (match) matches++;
      return match || style.id === keepId;
    });
    if (styles.length > 0) shown.push({ ...group, styles });
  }
  return { active: true, groups: shown, matches };
}
