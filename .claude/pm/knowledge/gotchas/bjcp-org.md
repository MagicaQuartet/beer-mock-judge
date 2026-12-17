# bjcp.org — gotchas

Triggers: bjcp.org link, style URL, style list verification.

- **Soft 404s.** Symptom: a guessed `https://www.bjcp.org/style/2021/<cat>/<code>/<slug>/` returns HTTP 200 even when it doesn't exist. Cause: the site serves a generic page instead of a 404. Fix: verify URLs against the `href`s on https://www.bjcp.org/beer-styles/beer-style-guidelines/ (all per-style links are listed there), not by status code. Slugs there = name with diacritics stripped, lowercased, non-alphanumerics → `-` (`styleSlug()` in `src/lib/styles/bjcp2021.ts`). — 2026-10-18
- **Verifying the style list.** Script it: extract the code-level `/style/2021/<cat>/<code>/` hrefs from the guidelines page (108 codes; 21B/27A variants share their parent's code) and diff them against `bjcpStyleUrl()` output for `BJCP_2021_STYLES`. Only the 27A category-page link is expected to differ. — PR #7, 2026-10-18
- **LLM summaries of the style list can hallucinate entries** (one fetch summary invented "7C Kellerbier"). Diff against the raw link list instead. — 2026-10-18
