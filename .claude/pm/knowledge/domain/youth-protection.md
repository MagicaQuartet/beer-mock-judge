# Youth protection & alcohol content (KR)

Triggers: age gate, 청소년, alcohol advertising, promotion, sales, purchase link, beer images, health claims.

- **What is public and what is login-only.** A logged-out visitor can see:
  - the site title and page metadata (description "BJCP 스타일 양식을 참고해 혼자 또는 여럿이 블라인드로 맥주 심사를 연습하는 서비스");
  - the shared header and footer;
  - the home page: its blurb and the 회원가입 / 로그인 / "BJCP 2021 스타일 목록" buttons (the "내 방" list, the room buttons and the 내 심사 기록 / 내 기록 links are for logged-in users only);
  - the privacy policy (`/privacy`), the sign-up and login pages, and the 404/error/global-error pages;
  - the `/styles` reference (BJCP style names and numbers only, non-commercial, linking out to bjcp.org for descriptions; PR #7);
  - the app icon, a beer glass drawn by `desktop/scripts/make-icon.ts`, as every page's favicon since #108 (judged not promotional, PR #109 review).

  Of these, only `/styles` is alcohol-related content. Judging content is login-only: `/rooms/*`, `/join`, `/join/[code]` and `/history` (#14) redirect a logged-out visitor to login, and `/api/rooms/*` returns 404. That covers rooms, entries with their free-text beer names, sheets and history. Re-check this list whenever a page becomes reachable without login. — profile `## Compliance`, PR #7, #15; PR #16 compliance review C4; routes from PR #23 (2026-10-19)
- **The 청소년보호법 age-gate duty attaches to content designated as 청소년유해매체물, not to whether a page sits behind login.** Login is not, by itself, the legal gate. Our sign-up adult attestation (PR #4) is a voluntary policy gate, not an age-verification measure of the kind the Act requires for designated harmful media (Art. 16). A public, non-commercial style reference does not appear to be such content. This is a judgment call, not legal advice. — PR #16 compliance review (2026-10-19)
- **Re-review triggers:**
  - any alcohol-related content becoming publicly exposed beyond `/styles`;
  - anything that promotes, sells or advertises alcohol (promotional content, sales/purchase links, product images, sponsored content);
  - content that describes how to make alcohol, such as homebrew recipes or production methods (entries are often homebrew). (verify) The 청소년유해매체물 심의기준 (시행령 별표) reportedly covers material that details how 유해약물 are made in a way that encourages it.
  — PR #7 compliance review (2026-10-18); PR #16 compliance review and lens-1 review (2026-10-19)
- **청소년보호법 Art. 28 is a seller duty.** It bars selling or providing harmful drugs/products (alcohol included) to minors, and binds whoever sells or provides them. A non-selling site is not the seller, but purchase links or an in-app sales flow could make the service part of that chain, so add age verification at the point of sale before any such feature. — PR #7 compliance review, 2026-10-19
- **국민건강증진법 Art. 8-2 governs alcohol advertising.** Art. 8-2(2) sets content rules for alcohol ads (e.g. item 5: no unverified claims that drinking benefits health); Art. 8-2(3) lets the Minister of Health and Welfare order corrections or bans of violating ads, with penalties under Art. 31-2. User-written tasting notes are not ads, but anything we publish that promotes a product (sponsored content, brewery promotions) must follow (2). — PR #7 compliance review, 2026-10-19
