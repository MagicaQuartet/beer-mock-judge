import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Page-level tests for the return-to redirect sinks and the markup that carries
// `next` (hidden field, cross-links). Actions are covered in actions/auth.test.ts.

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

// The forms import the server actions; stub them so no DB/cookie code loads.
vi.mock("@/app/actions/auth", () => ({
  login: vi.fn(async () => ({})),
  signup: vi.fn(async () => ({})),
  logout: vi.fn(async () => undefined),
  deleteAccount: vi.fn(async () => ({})),
}));

// The root layout imports its stylesheet; Tailwind's PostCSS plugin doesn't load under vitest.
vi.mock("./globals.css", () => ({}));

const { default: LoginPage } = await import("./login/page");
const { default: SignupPage } = await import("./signup/page");
const { default: AccountPage } = await import("./account/page");
const { default: PrivacyPage } = await import("./privacy/page");
const { SESSION_TTL_MS } = await import("@/lib/auth/token");

type Page = (props: { searchParams: Promise<{ next?: string | string[] }> }) => Promise<React.ReactNode>;

async function redirectOf(promise: Promise<unknown>): Promise<string | null> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (err === null) return null;
  if (!(err instanceof RedirectSentinel)) throw err;
  return err.url;
}

async function render(page: Page, next?: string | string[]): Promise<string> {
  const params = next === undefined ? {} : { next };
  return renderToStaticMarkup(await page({ searchParams: Promise.resolve(params) }));
}

/** The value of the form's hidden `next` input (exactly one must exist). */
function hiddenNext(html: string): string {
  const matches = [...html.matchAll(/<input type="hidden" name="next" value="([^"]*)"\/>/g)];
  expect(matches).toHaveLength(1);
  return matches[0][1].replaceAll("&amp;", "&");
}

function hrefs(html: string, path: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)]
    .map((m) => m[1].replaceAll("&amp;", "&"))
    .filter((h) => h === path || h.startsWith(`${path}?`));
}

const KOREAN = "/search?q=" + "맥주".repeat(30);
const KOREAN_ENCODED = "/search?q=" + "%EB%A7%A5%EC%A3%BC".repeat(30);

beforeEach(() => {
  getCurrentUser.mockReset();
});

describe.each([
  ["login", LoginPage as Page, "/signup"],
  ["signup", SignupPage as Page, "/login"],
] as const)("/%s page", (_name, page, crossLink) => {
  describe("logged in", () => {
    beforeEach(() => getCurrentUser.mockResolvedValue({ id: "u1", username: "brewer" }));

    it("redirects to a safe next", async () => {
      expect(await redirectOf(render(page, "/join/ABC"))).toBe("/join/ABC");
    });

    it("redirects to the normalised Korean next", async () => {
      expect(await redirectOf(render(page, KOREAN))).toBe(KOREAN_ENCODED);
    });

    it.each(["//evil.com/join/ABC", "https://evil.com/join/ABC", "/\\evil.com/x", "/.//evil.com/x"])(
      "redirects to / for the unsafe next %j",
      async (next) => {
        expect(await redirectOf(render(page, next))).toBe("/");
      },
    );

    it("redirects to / when next is missing or repeated", async () => {
      expect(await redirectOf(render(page))).toBe("/");
      expect(await redirectOf(render(page, ["/join/ABC", "/x"]))).toBe("/");
    });
  });

  describe("logged out", () => {
    beforeEach(() => getCurrentUser.mockResolvedValue(null));

    it("carries a safe next in the hidden field and the cross-link", async () => {
      const html = await render(page, "/join/ABC");
      expect(hiddenNext(html)).toBe("/join/ABC");
      expect(hrefs(html, crossLink)).toContain(`${crossLink}?next=%2Fjoin%2FABC`);
    });

    it("carries the normalised Korean next through unchanged", async () => {
      const html = await render(page, KOREAN);
      expect(hiddenNext(html)).toBe(KOREAN_ENCODED);
      expect(hrefs(html, crossLink)).toContain(
        `${crossLink}?${new URLSearchParams({ next: KOREAN_ENCODED })}`,
      );
    });

    it.each(["//evil.com/join/ABC", "https://evil.com/join/ABC", "/.//evil.com/x"])(
      "replaces the unsafe next %j with / and drops it from the cross-link",
      async (next) => {
        const html = await render(page, next);
        expect(hiddenNext(html)).toBe("/");
        // The page's own cross-link (the header links are in the layout, not the page).
        expect(hrefs(html, crossLink)).toEqual([crossLink]);
        expect(html).not.toContain("evil.com");
      },
    );
  });
});

describe("/account page", () => {
  it("sends a logged-out visitor to /login?next=/account", async () => {
    getCurrentUser.mockResolvedValue(null);
    expect(await redirectOf((AccountPage as () => Promise<unknown>)())).toBe("/login?next=%2Faccount");
  });

  it("renders for a logged-in user", async () => {
    getCurrentUser.mockResolvedValue({ id: "u1", username: "brewer" });
    const html = renderToStaticMarkup(await (AccountPage as () => Promise<React.ReactElement>)());
    expect(html).toContain("brewer");
  });
});

// ---------------------------------------------------------------------------
// Compliance copy (D7, #11 carry-overs b and c): every site that shows the
// account-deletion disclosure gets its own render test, so dropping the shared
// copy from one page fails here (findings/privacy-copy.md).

/** Visible text: scripts and tags dropped, entities decoded, whitespace collapsed. */
function textOf(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/g, "")
    .replace(/<[^>]*>/g, "")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ");
}

// The expected copy is spelled out literally, never imported from the module
// under test: a constant compared with itself can't catch a wrong edit to it.

/** Distinctive parts of each item of the account-deletion room disclosure. */
const DELETION_ITEMS = [
  // #43: critiques go with their author, with the critiqued sheet, and when a room is terminated.
  "아이디, 비밀번호 해시, 성인 확인 시각, 가입 시각, 로그인 세션 기록, 심사 방 참가 기록, 작성한 채점표와 수정 이력, 작성한 첨삭은 즉시 삭제됩니다. 내 채점표에 다른 참가자가 남긴 첨삭도 채점표와 함께 삭제됩니다.",
  "내가 방장인 방 중 다른 참가자가 없는 방은 방 이름과 출품 목록까지 모두 삭제됩니다.",
  "진행 중(대기 또는 심사 중)이면 종료되고 그 방의 합의 점수와 요약, 모든 첨삭은 삭제됩니다.",
  "내가 입력한 내용(방 이름, 출품 이름과 메모, 완료된 방의 합의 점수·요약과 순위)은 그 방에 참가자가 남아 있는 동안 그 방의 기록으로 남아 다른 참가자에게 보이며, 작성자는 ‘탈퇴한 사용자’로 표시됩니다.",
  "서비스는 이 기록과 내 아이디 등 계정 정보를 연결해 보관하지 않습니다.",
  "다른 사람이 방장인 방에서는 내 참가 기록과 내가 작성한 채점표(수정 이력 포함)와 첨삭, 내 채점표에 다른 참가자가 남긴 첨삭만 삭제됩니다. 방장이 이미 탈퇴했고 남은 참가자가 없으면 그 방은 모두 삭제됩니다.",
  // #36: imported archives cascade from the account; downloaded files don't. #47: they can hold my critiques.
  // PR #49: another member's import of such a file is theirs, kept until they delete their account.
  "가져온 기록도 함께 삭제되며, 나나 같은 방 참가자가 이미 내려받은 파일(내 아이디와 채점표, 첨삭이 들어 있을 수 있음)은 삭제되지 않습니다. 그런 파일을 다른 회원이 이 서비스에 가져온 기록도 그 회원이 계정을 삭제할 때까지 남습니다.",
];
/** The one-sentence kept-text disclosure (sign-up notice and /privacy §1). */
const KEPT_TEXT_SUMMARY =
  "다른 참가자가 있는 심사 방에서 방장으로 입력한 내용(방 이름, 출품 이름과 메모, 완료된 방의 합의 점수·요약과 순위)은 계정을 삭제한 뒤에도 그 방에 참가자가 남아 있는 동안 그 방의 기록으로 남고, 작성자는 '탈퇴한 사용자'로 표시됩니다.";

/** Copy that over- or mis-states what deletion does; must never come back. */
const WRONG_DELETION_CLAIMS = [
  "작성한 내용이 즉시 파기",
  "작성한 모든 내용",
  "계정과 연결되는 정보가 남지 않습니다",
  "계속됩니다",
  // #36: the service can't reach files people downloaded.
  "내려받은 파일도 삭제",
  "내려받은 파일도 함께 삭제",
  // PR #37: say whose downloads (mine and other participants').
  "며, 이미 내려받은",
  // PR #37 round 2: a file from this server is imported too (after a restore), so not "from another server" only.
  "다른 서버에서 내보낸",
  // #47: files carry critiques now; the old disclaimers must not survive.
  "첨삭은 파일에 들어가지 않습니다",
  "(내 아이디와 채점표가 들어 있을 수 있음)",
];

describe("account-deletion disclosure", () => {
  it("/account shows every item before the password field", async () => {
    getCurrentUser.mockResolvedValue({ id: "u1", username: "brewer" });
    const html = renderToStaticMarkup(await (AccountPage as () => Promise<React.ReactElement>)());
    const text = textOf(html);
    for (const item of DELETION_ITEMS) expect(text).toContain(item);
    for (const wrong of WRONG_DELETION_CLAIMS) expect(text).not.toContain(wrong);
    expect(html.indexOf("서비스는 이 기록과")).toBeLessThan(html.indexOf('name="password"'));
  });

  it("/privacy §1 lists the room items and the kept text, and §3 shows every item", () => {
    const text = textOf(renderToStaticMarkup(<PrivacyPage />));
    // #100: the service's name; a rename alone changes no processing, so the effective date stays.
    expect(text).toContain("맥주 모의 심사(이하 “서비스”)는 회원의 개인정보를 필요한 최소한으로만 처리하며");
    const s1 = text.slice(text.indexOf("1. 처리하는 개인정보 항목"), text.indexOf("2. 처리 목적"));
    expect(s1).toContain("심사 방 참가 기록(참가한 방, 방장 여부, 참가 시각)");
    expect(s1).toContain("작성한 채점표와 수정 이력(점수, 코멘트, 고른 특징, 작성·제출·수정 시각)");
    expect(s1).toContain(
      "내가 제출한 채점표와 수정 이력은 그 출품의 모든 참가자가 제출한 뒤 같은 방 참가자에게 내 아이디와 함께 공개되며, 종료된 방에서는 다른 참가자에게 보이지 않습니다. 임시 저장한 채점표는 나만 볼 수 있습니다.",
    );
    expect(s1).toContain("방장으로서 입력한 내용(방 이름, 출품 이름과 메모, 합의 점수와 요약, 순위)");
    expect(s1).toContain(
      "방장이 입력한 합의 점수와 요약은 그 출품이 확정되면, 순위는 심사가 완료되면 같은 방 참가자에게 보이며, 종료된 방에서는 누구에게도 보이지 않고 종료할 때 합의 점수와 요약은 삭제됩니다.",
    );
    expect(s1).toContain("방장이 적는 방 이름, 출품 이름과 메모, 합의 요약에는 이름 등 개인정보를 적지 마세요.");
    expect(s1).toContain(KEPT_TEXT_SUMMARY);
    expect(s1).toContain("이름 등 개인정보를 적지 마세요.");
    const s2 = text.slice(text.indexOf("2. 처리 목적"), text.indexOf("3. 보유 기간 및 파기"));
    expect(s2).toContain("심사 연습 방 운영(참가자 확인, 방과 출품 정보 표시, 채점표 작성과 공개, 확정된 채점표 첨삭)");
    // #43 (2026-12-07): critiques, their visibility and deletion.
    expect(s1).toContain("작성한 첨삭(확정된 출품의 채점표에 남긴 항목별 메모와 총평, 작성·수정 시각)");
    expect(s1).toContain(
      "출품이 확정된 뒤 채점표에 남긴 첨삭은 같은 방 참가자에게 내 아이디와 함께 보이며, 종료된 방에서는 누구에게도 보이지 않고 종료할 때 삭제됩니다. 첨삭은 그 채점표가 삭제되면(채점표를 쓴 사람이 계정을 삭제한 경우 포함) 함께 삭제됩니다.",
    );
    expect(text).toContain(
      "2026년 12월 7일: 첨삭 항목과 공개 범위, 처리 목적, 방 종료와 계정 삭제 시 첨삭 삭제, 기록 파일에 첨삭이 들어가지 않음 추가",
    );
    // #47 (2026-12-08): files and imported archives carry critiques; a newer file refreshes them; the new effective date.
    expect(text).toContain(
      "2026년 12월 8일: 기록 파일과 가져온 기록에 첨삭 포함(완료된 방에서 볼 수 있었던 첨삭과 쓴 참가자의 아이디), 같은 방을 더 나중에 내보낸 파일을 가져오면 가져온 기록의 첨삭 갱신, 다른 회원이 가져온 기록은 그 회원이 계정을 삭제할 때까지 남음, 처리 목적과 보관 기간 변경",
    );
    expect(text).toContain(
      "2026년 10월 19일: 심사 방 참가 기록과 방 정보(합의 점수·요약과 순위 포함) 항목, 채점표와 수정 이력 항목과 공개 범위, 계정 삭제 시 심사 방 처리 방법(남는 기록의 보관 기간, 방장과 참가자가 모두 없는 방의 삭제 포함) 추가",
    );
    // #36 (2026-10-20): export disclosure, imported archives, and the new effective date.
    // #36, with #47's critiques: what a file and an imported archive hold.
    expect(s1).toContain(
      "가져온 기록(기록 파일을 가져온 경우: 방 이름과 상태, 방이 끝난 시각, 출품, 그 방에서 볼 수 있었던 채점표와 수정 이력, 첨삭, 방장과 다른 심사위원의 아이디, 합의 점수와 요약, 순위, 파일을 내보낸 아이디, 가져온 시각, 첨삭을 읽어 온 시각)",
    );
    expect(s1).toContain(
      "같은 방 참가자는 완료되거나 종료된 방에서 자신이 볼 수 있었던 심사 기록을 파일로 내려받을 수 있으며, 이 파일에는 그 참가자에게 보이던 다른 심사위원의 아이디와 채점표(수정 이력 포함), 완료된 방에서 보이던 첨삭(첨삭을 쓴 참가자의 아이디와 메모, 수정 시각)이 들어 있습니다. 파일에는 방장의 아이디와 방장이 입력한 내용(방 이름, 출품 이름과 메모, 합의 점수와 요약, 순위)과 내가 가져온 기록도 함께 들어갑니다. 내 아이디와 채점표, 첨삭, 방장으로 입력한 내용도 다른 참가자가 내려받은 파일에 들어갈 수 있습니다. 내려받은 파일은 서비스 밖에 저장되므로 서비스가 관리하거나 삭제할 수 없으며, 계정을 삭제해도 삭제되지 않습니다. 가져온 기록은 가져온 회원 본인에게만 보이며, 그 안의 아이디는 이름으로만 저장되고 이 서비스의 계정과 연결하지 않습니다.",
    );
    expect(s2).toContain("내 심사 기록 보관(기록 파일 내보내기와 가져오기, 가져온 기록의 첨삭 갱신)");
    // #113 (2026-12-23): the copies and records that stay; the new effective date (#93's 12-22 before it).
    expect(text).toContain("이 개인정보 처리방침은 2026년 12월 23일부터 시행합니다.");
    expect(text).not.toContain("2026년 12월 22일부터 시행합니다");
    expect(text).not.toContain("2026년 12월 17일부터 시행합니다");
    expect(text).not.toContain("2026년 12월 16일부터 시행합니다");
    expect(text).not.toContain("2026년 12월 15일");
    expect(text).not.toContain("2026년 12월 11일부터 시행합니다");
    expect(text).not.toContain("2026년 10월 19일부터 시행합니다");
    expect(text).not.toContain("2026년 10월 20일부터 시행합니다");
    expect(text).not.toContain("2026년 12월 7일부터 시행합니다");
    expect(text).not.toContain("2026년 12월 8일부터 시행합니다");
    expect(text).toContain(
      "2026년 10월 20일: 심사 기록 내보내기(다른 심사위원의 아이디와 채점표 포함, 내려받은 파일은 계정 삭제 시에도 삭제되지 않음)와 가져온 기록 항목, 처리 목적, 보관 기간 추가",
    );
    const s3 = text.slice(text.indexOf("3. 보유 기간 및 파기"), text.indexOf("4. 제3자 제공"));
    for (const item of DELETION_ITEMS) expect(s3).toContain(item);
    expect(s3).toContain(
      "가져온 기록: 계정을 삭제할 때까지 보관하며, 계정을 삭제하면 즉시 삭제됩니다. 같은 방을 더 나중에 내보낸 파일을 가져오면 그 기록의 첨삭만 새 파일의 것으로 바뀝니다. 나나 같은 방 참가자가 이미 내려받은 기록 파일은 서비스 밖에 있으므로 삭제되지 않습니다. 그런 파일을 다른 회원이 이 서비스에 가져온 기록도 그 회원이 계정을 삭제할 때까지 남습니다.",
    );
    for (const wrong of WRONG_DELETION_CLAIMS) expect(text).not.toContain(wrong);
  });

  // #59: an instance someone runs on their own computer (`npm run host`, the bundle by hand),
  // served over plain HTTP with BJCP_LAN_HTTP=1 or in dev mode (src/lib/auth/token.ts); #74: the
  // desktop app serves the LAN over HTTPS instead (BJCP_TLS_DIR).
  it("/privacy §6 describes the cookie in both modes and §8 names the instance's operator", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    const text = textOf(html);
    const s6 = text.slice(text.indexOf("6. 개인정보의 안전성 확보조치"), text.indexOf("7. 쿠키의 사용 및 거부"));
    expect(s6).toContain("로그인 쿠키는 HttpOnly로 설정해 스크립트에서 읽을 수 없습니다.");
    expect(s6).toContain(
      "운영 모드로 실행한 서비스는 기본적으로 로그인 쿠키를 Secure로도 설정해 HTTPS 연결이나 같은 컴퓨터 안의 localhost 접속으로만 전송합니다. 같은 Wi-Fi 안에서 암호화되지 않은 HTTP로 서비스하는 설정으로 실행한 경우와 개발 모드로 실행한 경우에는 Secure를 설정하지 않습니다.",
    );
    // PR #64 round 1: everything exchanged (not only what I type), tampering, the 30-day cookie,
    // and the password, which outlives logout because there is no password change (#67).
    expect(s6).toContain(
      "http://로 시작하는 주소로 접속하면 비밀번호와 로그인 쿠키를 비롯해 주고받는 모든 내용(다른 심사위원의 공개된 채점표와 첨삭, 초대 코드 포함)이 암호화되지 않은 채 전송됩니다. 같은 네트워크의 다른 기기는 이를 엿볼 수 있고, 오가는 화면을 바꿔 보낼 수도 있습니다.",
    );
    expect(s6).toContain(
      "가로챈 로그인 쿠키로는 다른 기기에서도 내 계정을 쓸 수 있습니다. 그 쿠키로 로그인한 내 기기에서 로그아웃하거나, 계정을 삭제하거나, 로그인한 지 30일이 지나면 그 쿠키는 더 쓸 수 없지만, 로그아웃은 가로챈 쿠키만 끊을 뿐입니다. 비밀번호도 암호화되지 않은 채 전송되고 이 서비스에는 비밀번호를 바꾸는 기능이 없으므로, 가로챈 비밀번호로는 계정을 삭제할 때까지 다시 로그인할 수 있습니다.",
    );
    // PR #64 round 2: §6 (and the README's plain-HTTP notes) state the session lifetime as 30일 from
    // login, with no renewal. The copy above is literal, so tie it to the constant: change both together.
    expect(SESSION_TTL_MS / (24 * 60 * 60 * 1000)).toBe(30);
    // PR #78 round 1: the closing advice covers both kinds of address, not only http:// (the
    // bullet above it), so an https:// member is told too.
    expect(s6).toContain(
      "그러니 http://로 시작하는 주소든 자체 서명 인증서를 쓰는 https:// 주소든 집이나 모임 전용 Wi-Fi처럼 믿을 수 있는 네트워크에서만 이용하고, 다른 사이트에서 쓰는 비밀번호는 절대 쓰지 마세요.",
    );
    expect(s6).not.toContain("그러니 이런 주소는");
    // Logging out cuts off a copied cookie only; it must not read as ending the exposure.
    // Forward guard: this wording never shipped (it was in a round-1 fix prompt); the positive
    // literal "로그아웃은 가로챈 쿠키만 끊을 뿐입니다" above carries the rule.
    expect(s6).not.toContain("로그아웃하세요");
    // #74: with BJCP_TLS_DIR the entry serves the LAN over HTTPS only (nothing on PORT answers
    // http://) and keeps Secure (it refuses BJCP_LAN_HTTP=1 with it). The certificate is
    // self-signed, so the warning comes back (Chrome keeps an exception for a week; a new
    // certificate or address warns again): it must not read as a one-time step.
    expect(s6).toContain(
      "HTTPS로 서비스하는 설정으로 실행한 서비스(데스크톱 앱은 이 설정으로 실행합니다)는 같은 Wi-Fi 안의 접속도 https://로 시작하는 주소로만 받아 주고받는 내용을 암호화하고, 로그인 쿠키에 Secure를 설정합니다. 이때 같은 포트의 http:// 주소로는 아무 응답도 하지 않습니다.",
    );
    expect(s6).toContain(
      "이 HTTPS에 쓰는 인증서는 서비스를 실행한 컴퓨터가 스스로 만든 것(자체 서명 인증서)이라, 브라우저는 처음 접속할 때와 그 뒤에도 때때로(브라우저가 정한 기간이 지났을 때, 인증서를 새로 만들었을 때, 그 컴퓨터의 주소가 바뀌었을 때 등) 경고를 보여 줍니다. 경고 화면이나 브라우저의 인증서 정보에서 볼 수 있는 인증서 지문(SHA-256)이 서비스를 실행한 사람이 알려 주는 지문과 같은지 확인한 뒤에만 계속 진행하세요. 확인하지 않고 진행하면 같은 네트워크의 다른 기기가 중간에서 이 서버인 척하며 비밀번호를 비롯한 주고받는 내용을 엿보거나 바꿀 수 있습니다. 이렇게 가로챈 비밀번호와 로그인 쿠키도 아래 http:// 접속에서 가로챈 것과 똑같이 쓰일 수 있어, 비밀번호는 계정을 삭제할 때까지 다시 로그인하는 데 쓰일 수 있습니다.",
    );
    for (const wrong of ["처음 한 번만", "한 번만 허용", "안전한 인증서", "경고 화면에서 볼 수 있는"]) expect(s6).not.toContain(wrong);
    // The round-0 wording: "HTTPS로만" (browsers also send Secure cookies to localhost) and "입력한 내용" only.
    expect(s6).not.toContain("HTTPS로만");
    expect(s6).not.toContain("입력한 내용이 암호화되지 않은 채");

    const s8 = text.slice(text.indexOf("8. 개인정보 보호책임자 및 문의"), text.indexOf("9. 시행일"));
    // #113: the database isn't the only place (the copies and records of §3, the operator's backup
    // file), so §8 points to §3 instead of saying "에만"; it only points, and says nothing of the
    // cloud itself (§3 and §4 do). The developer can receive member data in a log the operator
    // sends when reporting a problem (the exit dialogs ask for it), so the "never receives" is
    // qualified by that.
    expect(s8).toContain(
      "이 서비스는 실행한 컴퓨터마다 따로 운영됩니다. 모임에서 노트북 한 대를 서버로 쓰는 경우처럼 누군가 자기 컴퓨터에서 이 서비스를 실행하면, 회원 정보와 심사 기록은 그 컴퓨터의 데이터베이스에 저장되며 서비스는 이를 개발자나 제3자에게 보내지 않습니다(참가자가 직접 내려받는 기록 파일은 1항, 그 컴퓨터에 남는 사본과 기록, 실행한 사람이 만들어 보관하는 백업 파일은 3항 참고). 서비스 개발자는, 실행한 사람이 문제를 알리며 보낸 로그(3항의 “앱 로그”)에 들어 있는 경우를 빼면, 다른 사람이 실행한 서비스의 정보를 받지 않으므로 그 정보를 열람, 정정, 삭제할 수 없습니다.",
    );
    expect(s8).not.toContain("데이터베이스에만 저장");
    expect(s8).not.toContain("서비스 개발자는 다른 사람이 실행한 서비스의 정보를 받지 않으므로");
    expect(s8).not.toMatch(/클라우드|동기화/);
    expect(s8).toContain("운영자 및 개인정보 보호책임자: 지금 이용하는 이 서비스를 실행한 사람");
    expect(s8).toContain(
      "문의처: 위 운영자에게 요청해 주세요. 모임에서 이용한다면 서버로 쓰는 컴퓨터에서 이 서비스를 실행한 사람입니다.",
    );

    expect(text).toContain(
      "2026년 12월 11일: 운영자와 개인정보 보호책임자, 문의처를 이 서비스를 실행한 사람으로 변경(회원 정보와 심사 기록은 실행한 컴퓨터의 데이터베이스에만 저장되고 개발자에게 보내지 않음, 참가자가 직접 내려받는 기록 파일은 제외), 같은 Wi-Fi 안에서 암호화되지 않은 HTTP로 서비스할 때 로그인 쿠키에 Secure를 설정하지 않음과 HTTP 접속의 위험 추가",
    );
    // PR #64 round 1: the history line keeps §8's qualifier (database only; downloaded files aside).
    expect(text).not.toContain("정보는 실행한 컴퓨터에만 저장되고");
    expect(text).toContain(
      "2026년 12월 16일: HTTPS로 서비스하는 설정(데스크톱 앱)에서 같은 Wi-Fi 안의 접속을 암호화하고 로그인 쿠키에 Secure를 설정함과 자체 서명 인증서의 경고와 지문 확인, HTTPS 접속에도 믿을 수 있는 네트워크와 비밀번호 재사용 주의 적용 추가",
    );
    // #81 (2026-12-17): pre-migration copies, backup files, OS backups and uninstalling, in §3;
    // reworded by #113 (the #113 test below pins each item as it reads now).
    const retention = text.slice(text.indexOf("3. 보유 기간 및 파기"), text.indexOf("4. 제3자 제공"));
    expect(retention).toContain("계정을 삭제하거나 정보가 바뀌어도, 그 전에 만들어진 다음 사본과 기록에는 이전 정보가 남을 수 있습니다.");
    expect(text).toContain(
      "2026년 12월 17일: 보유 기간에 업데이트 전 백업(가장 최근 사본 하나, 만든 지 14일이 지난 뒤 앱을 처음 실행할 때 삭제), 데스크톱 앱의 백업 파일(실행한 사람이 보관), 운영체제의 백업에 남는 사본, 앱을 삭제해도 데이터 폴더가 남음 추가",
    );

    // The repository's issue board is not a channel for users' private requests, public or not.
    expect(html).not.toContain("github.com/MagicaQuartet");
    for (const wrong of [
      "공개 게시판",
      "GitHub 이슈",
      "서비스 운영자 (GitHub",
      // A blanket "Secure in production" is false once BJCP_LAN_HTTP=1 is set.
      "운영 환경에서는 Secure로 설정해",
    ]) {
      expect(text).not.toContain(wrong);
    }
  });

  // #93: an account deletion overwrites what it deletes (or, on a full disk or a timeout, deletes
  // without overwriting) and then has the file VACUUMed (src/lib/vacuum.ts: right after, or a minute
  // after the previous VACUUM); a failed VACUUM is retried by the next deletion, and the desktop app
  // (the standalone entry) at every start. The claim covers the database file only: the rollback journal and VACUUM's
  // temporary file are unlinked, not overwritten, and an SSD keeps its own earlier copies.
  it("/privacy §3 says what an account deletion does to the database file, and claims only the file (#93)", () => {
    const text = textOf(renderToStaticMarkup(<PrivacyPage />));
    const s3 = text.slice(text.indexOf("3. 보유 기간 및 파기"), text.indexOf("4. 제3자 제공"));
    expect(s3).toContain(
      "데이터베이스 파일에 남는 흔적: 데이터베이스는 지운 내용을 파일의 빈 공간에 한동안 남겨 둘 수 있습니다. 계정을 삭제하면 삭제하는 정보가 있던 자리를 데이터베이스 파일 안에서 덮어써 지우고, 이어서 파일 전체를 다시 정리(VACUUM)해 그 전에 고치거나 지운 내용(채점표를 고치기 전의 내용, 방을 종료할 때 지운 합의 점수 등)이 남긴 흔적도 없앱니다. 디스크 공간이 부족하거나 시간이 너무 오래 걸려 덮어쓰지 못하면 덮어쓰지 않고 삭제하며, 그 흔적도 이 정리로 없앱니다. 정리는 삭제를 마친 직후에 하되, 앞선 정리가 끝난 지 1분이 지나지 않았으면 1분이 지난 뒤에 합니다. 계정 삭제가 아닌 삭제와 수정이 남긴 흔적은 그다음 정리 때 없어집니다. 정리하지 못하면(디스크 공간이 부족하거나 그 전에 서버가 멈춘 경우 등) 다음에 계정이 삭제될 때 다시 정리하며, 데스크톱 앱은 시작할 때마다 정리합니다. 이 정리는 데이터베이스 파일에 대한 것입니다. 작업 중에 잠시 만들었다가 지우는 임시 파일(변경을 되돌리기 위한 저널 등)은 지우기만 할 뿐 덮어쓰지 않으며, 저장 장치(SSD 등)가 내부에 보관하는 이전 기록은 저장 장치가 관리하므로, 그런 곳에는 지운 내용이 한동안 남을 수 있습니다.",
    );
    expect(text).toContain(
      "2026년 12월 22일: 계정을 삭제하면 삭제하는 정보를 데이터베이스 파일 안에서 덮어써 지우고(덮어쓰지 못하면 정리로 없앰) 파일 전체를 다시 정리함(앞선 정리 뒤 1분이 지나지 않았으면 1분 뒤에 정리, 정리하지 못하면 다음 계정 삭제 때나 데스크톱 앱을 시작할 때 다시 정리, 임시 파일과 저장 장치 내부의 이전 기록은 제외) 추가",
    );
    // Claims the code doesn't make good: it wipes the file, not the disk, and only after the VACUUM.
    for (const wrong of ["복구할 수 없", "완전히 삭제", "디스크에서도", "흔적이 전혀", "0으로 덮어"]) expect(text).not.toContain(wrong);
  });

  // #113: what the desktop app keeps in its app data folder (userData) and what uninstalling leaves
  // (desktop/src/constants.ts, paths.ts; desktop/src/privacy-copy.test.ts ties the names and the
  // log's numbers to the code), where SQLite's temporary copy goes per OS, the log, the backup's
  // work folder, Time Machine (tls/ and session-data/, run 51014138257), and the operator's backup:
  // the app refuses a folder that looks synced (decision D1', desktop/src/backup.ts
  // `cloudSyncRefusal`), §3 says so with the steps for a sync it can't see, and §4 says a copy the
  // operator makes with another tool is their own 위탁 or 국외 이전; §8 only points to §3. The
  // effective date is 2026-12-23, the day this version is written (domain/pipa.md), with its own
  // history line, which names the statements withdrawn or narrowed (the #49 precedent).
  it("/privacy §3, §4 and §5 say where copies and records stay, and the app refuses synced folders (#113, D1')", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    const text = textOf(html);
    const s3 = text.slice(text.indexOf("3. 보유 기간 및 파기"), text.indexOf("4. 제3자 제공"));
    expect(s3).toContain(
      "회원 정보는 회원 탈퇴(계정 삭제) 시 데이터베이스에서 즉시 삭제하는 방식으로 파기합니다. 데이터베이스는 서비스를 실행한 컴퓨터에 있으며, 데스크톱 앱에서는 앱 데이터 폴더(macOS는 ~/Library/Application Support/BeerMockJudge, Windows는 %LOCALAPPDATA%\\BeerMockJudge) 안의 데이터 폴더(data)에 있습니다. 계정을 삭제하면 다음과 같이 처리됩니다.",
    );
    expect(s3).toContain(
      "임시 파일이 만들어지는 곳: 저널은 데이터베이스 파일 옆에 만들어집니다. 정리(VACUUM)할 때는 데이터베이스 전체의 임시 사본도 만들었다가 지우는데, 그 사본은 macOS의 데스크톱 앱에서는 데이터 폴더 안의 sqlite-tmp 폴더에 만들어집니다. 앱은 서버를 시작할 때마다 이 폴더를 만들며, 서버가 실행되는 동안 이 폴더가 지워지면 다음 시작 때까지는 /var/tmp에 만들어집니다. Windows에서는 데스크톱 앱이든 아니든 그 계정의 임시 폴더(%TEMP% 등)에, 데스크톱 앱 없이 macOS나 Linux에서 실행하면 SQLITE_TMPDIR나 TMPDIR 환경 변수가 가리키는 폴더(둘 다 없으면 /var/tmp 등)에 만들어집니다.",
    );
    expect(s3).toContain("계정을 삭제하거나 정보가 바뀌어도, 그 전에 만들어진 다음 사본과 기록에는 이전 정보가 남을 수 있습니다.");
    // The 14 days are read on that computer's clock at each start (domain/pipa.md).
    expect(s3).toContain(
      "업데이트 전 백업: 업데이트로 데이터베이스 구조가 바뀔 때, 바꾸기 전에 모든 회원의 정보가 든 데이터베이스 전체를 같은 데이터 폴더에 복사해 둡니다. 가장 최근 사본 하나만 남기며, 그 사본은 그 컴퓨터의 시계로 만든 지 14일이 지난 뒤 앱을 처음 실행할 때 삭제됩니다(데스크톱 앱 없이 실행하는 경우에는 서비스를 처음 실행할 때). 그 컴퓨터의 시계가 틀렸다면 그만큼 더 남을 수 있습니다. 그때 지우지 못하면 다음 실행 때 다시 시도합니다.",
    );
    const backupFile =
      "백업 파일: 데스크톱 앱의 “백업 만들기”로 만든 파일에는 만든 시점의 모든 회원 정보와 심사 기록이 들어 있으며, 서비스를 실행한 사람이 고른 폴더에 저장되어 그 사람이 직접 지울 때까지 남습니다. 서비스는 이 파일을 관리하거나 삭제하지 않습니다. 앱은 iCloud Drive, OneDrive, Dropbox, Google Drive 같은 클라우드 저장 서비스와 동기화되는 폴더로 보이는 곳에는 이 파일을 저장하지 않습니다. 다만 폴더 경로로는 알아볼 수 없는 동기화(macOS의 데스크톱과 문서 폴더를 iCloud에 동기화하는 경우 등)는 알아보지 못해 저장하며, 그런 폴더에 저장된 파일은 그 클라우드 서비스에도 올라갑니다. 앱은 저장한 뒤 그런 폴더라면 바로 옮기라고 안내합니다. 클라우드에 올라간 파일은 실행한 사람이 동기화되는 폴더 밖으로 옮기고 그 클라우드 서비스의 휴지통과 이전 버전에서도 지워야 없어지며, 지울 수 없는 사본은 그 클라우드 서비스가 정한 보관 기간 동안 남습니다. 실행한 사람이 다른 도구(클라우드 백업, 동기화 등)로 이 파일이나 데이터베이스를 클라우드 서비스에 복사하는 것은 그 사람이 하는 처리 위탁이나 국외 이전이며, 그 책임은 실행한 사람에게 있습니다(4항).";
    const workFolder =
      "백업 작업 폴더: “백업 만들기”는 백업 파일을 쓰는 동안 앱 데이터 폴더 안의 작업 폴더(이름이 .backup-work-로 시작)에 데이터베이스 전체의 사본을 잠시 만들고, 백업이 끝나거나 실패하면 지웁니다. 백업 도중 앱이 멈춰 남은 작업 폴더는 다음에 앱을 시작하거나 백업할 때 지우며, 그때도 지우지 못하면 그다음에 다시 시도합니다. 지우기만 할 뿐 덮어쓰지는 않습니다.";
    const log =
      "앱 로그: 데스크톱 앱은 문제를 알리는 데 쓰는 로그 파일(앱 데이터 폴더의 logs/main.log)에 서버의 출력과 앱의 동작을 기록합니다. 홈 폴더의 경로는 ~로 바꿔 적지만, 서버의 오류 메시지에는 회원이 입력한 내용 등 회원 정보가 들어갈 수 있습니다. 로그 파일이 1MB가 되면 새 파일로 넘어가며 최근 파일 3개만 남기고 더 오래된 파일은 지웁니다(덮어쓰지는 않습니다). 그래서 로그에 적힌 내용은 나중에 쌓이는 기록에 밀려 이 3개 파일에서 빠질 때까지 남으며, 그 기간은 기록이 쌓이는 속도에 따라 달라 정해져 있지 않습니다. 계정을 삭제하거나 앱을 삭제해도 로그는 지워지지 않습니다. 앱은 로그를 다른 사람에게 보내기 전에 열어 확인하고 회원 정보를 가리라고 안내합니다.";
    const osBackup =
      "운영체제의 백업: 서비스를 실행한 컴퓨터의 백업 기능(macOS의 Time Machine 등)이 앱 데이터 폴더나 데이터베이스를 복사했다면, 그 사본은 그 백업 기능의 보관 기간을 따릅니다. 데스크톱 앱은 실행할 때마다 HTTPS 인증서 폴더(tls)와 로그인 쿠키가 든 폴더(session-data)를 Time Machine 백업에서 제외하지만, 데이터 폴더와 로그는 제외하지 않습니다. 다른 백업 도구나 Windows의 백업은 이 두 폴더도 복사할 수 있습니다.";
    const uninstall =
      "앱 삭제: 데스크톱 앱을 삭제해도 앱 데이터 폴더와 그 안의 파일은 지워지지 않습니다. 데이터 폴더(data: 회원 정보와 심사 기록이 든 데이터베이스와 업데이트 전 백업, SQLite의 임시 폴더 sqlite-tmp), HTTPS 인증서 폴더(tls: 인증서와 개인 키), 로그 폴더(logs), 로그인 쿠키가 든 폴더(session-data: 이 컴퓨터의 앱 창에서 로그인한 계정의 쿠키가 암호화되지 않은 채 들어 있으며, 로그아웃하거나 계정을 삭제하거나 로그인한 지 30일이 지날 때까지 로그인에 쓰일 수 있음), 설정 파일(settings.json)과 백업 도중 남은 작업 폴더(.backup-work-…)가 모두 그대로 남습니다. 정보를 모두 지우려면 서비스를 실행한 사람이 앱 데이터 폴더 전체를 직접 삭제해야 합니다.";
    for (const item of [backupFile, workFolder, log, osBackup, uninstall]) expect(s3).toContain(item);
    // The session cookie's 30 days in the uninstall item are SESSION_TTL_MS, as §6's are.
    expect(SESSION_TTL_MS / (24 * 60 * 60 * 1000)).toBe(30);
    // Retention the service doesn't set is worded by its event, never as a number of days.
    for (const item of [backupFile, log]) expect(item).not.toMatch(/[0-9]+ ?일/);

    // The app's refusal itself is pinned in desktop/src/backup-target.test.ts (`cloudSyncRefusal`).
    expect(backupFile).not.toMatch(/다시 묻|그래도 저장|기본 선택은 취소/);
    const s4 = text.slice(text.indexOf("4. 제3자 제공 및 처리 위탁"), text.indexOf("5. 정보주체의 권리"));
    // "처리를 위탁하지 않습니다" holds for what the service does; a copy the operator makes with
    // another tool is the operator's own 위탁 or 국외 이전 (D1').
    expect(s4).toContain(
      "서비스는 개인정보를 제3자에게 제공하거나 처리를 위탁하지 않습니다. 데스크톱 앱도 백업 파일을 클라우드 저장 서비스와 동기화되는 폴더로 보이는 곳에는 저장하지 않습니다(앱이 알아보지 못하는 동기화는 3항의 “백업 파일” 참고). 이는 서비스가 하는 처리에 대한 것입니다. 서비스를 실행한 사람이 다른 도구(클라우드 백업, 동기화 등)로 데이터베이스나 백업 파일을 복사해 클라우드 서비스 등에 맡기면 그것은 그 사람이 하는 처리 위탁이나 국외 이전이며, 그 책임은 실행한 사람에게 있습니다.",
    );
    const s5 = text.slice(text.indexOf("5. 정보주체의 권리"), text.indexOf("6. 개인정보의 안전성 확보조치"));
    // A pointer to §3 qualifies no duration §3 doesn't state: no "한동안".
    expect(s5).toContain(
      "삭제(회원 탈퇴): 로그인 후 내 계정 페이지에서 비밀번호를 다시 입력하면 계정을 즉시 삭제할 수 있습니다. 삭제한 뒤에도 정보가 남을 수 있는 사본과 기록, 그리고 그 보관 기간은 3항에 적혀 있습니다.",
    );
    expect(s5).not.toContain("한동안");
    // "앱 데이터 폴더" is userData here; the desktop dialogs' "앱 폴더" is the install folder.
    expect(text).not.toContain("앱 폴더");

    expect(text).toContain("이 개인정보 처리방침은 2026년 12월 23일부터 시행합니다.");
    // It names what it withdraws (§8's 12-11 "에만") and narrows (§4), not only what it adds.
    expect(text).toContain(
      "2026년 12월 23일: 보유 기간에 데스크톱 앱의 앱 데이터 폴더와 임시 파일이 만들어지는 곳, 업데이트 전 백업의 14일은 그 컴퓨터의 시계로 셈, 백업 파일(앱은 클라우드와 동기화되는 폴더로 보이는 곳에 저장하지 않으며, 알아보지 못한 동기화 폴더에 저장된 파일은 그 클라우드 서비스에 올라감), 백업 작업 폴더, 앱 로그(회원 정보가 들어갈 수 있고 계정이나 앱을 삭제해도 남음), Time Machine에서 제외하는 폴더(인증서 폴더와 로그인 쿠키가 든 폴더), 앱을 삭제해도 앱 데이터 폴더 전체가 남음 추가. " +
        "8항의 “실행한 컴퓨터의 데이터베이스에만 저장”(2026년 12월 11일)을 철회하고 3항의 사본과 기록을 가리키도록 변경, 8항에 실행한 사람이 문제를 알리며 보낸 로그는 개발자가 받을 수 있음 추가, 4항의 “처리를 위탁하지 않음”을 서비스가 하는 처리로 좁히고 실행한 사람이 다른 도구로 클라우드 서비스 등에 맡기는 사본은 그 사람의 처리 위탁이나 국외 이전임을 추가",
    );
    expect(text).not.toContain("4항과 8항에도 안내");
    // #93's line of 2026-12-22 stays as it was: one history line per effective date.
    expect(text).toContain(
      "2026년 12월 22일: 계정을 삭제하면 삭제하는 정보를 데이터베이스 파일 안에서 덮어써 지우고(덮어쓰지 못하면 정리로 없앰) 파일 전체를 다시 정리함(앞선 정리 뒤 1분이 지나지 않았으면 1분 뒤에 정리, 정리하지 못하면 다음 계정 삭제 때나 데스크톱 앱을 시작할 때 다시 정리, 임시 파일과 저장 장치 내부의 이전 기록은 제외) 추가",
    );
    expect(text.split("2026년 12월 22일:")).toHaveLength(2);
    expect(text.split("2026년 12월 23일:")).toHaveLength(2);

    for (const wrong of [
      // Chromium keeps the cookie at session-data/'s top on macOS, in its Network/ only on Windows (#112).
      "Network",
      // The app folder's name before #100.
      "MaekjuNote",
      "맥주 노트",
      // §8 before #113: the database is not the only place (§3), and not "only on that computer".
      "데이터베이스에만 저장되며",
      // §3 before #113: the data folder alone, and Time Machine excluding the certificate folder only.
      "데이터 폴더를 직접 삭제",
      "HTTPS 인증서 폴더를 Time Machine 백업에서 제외합니다",
      "서비스를 실행한 사람이 보관하고 직접 지울 때까지",
    ]) {
      expect(text).not.toContain(wrong);
    }
    // §4 must never stand as a bare "no outsourcing" again: what it covers, and the operator's copies, follow it.
    expect(s4).not.toMatch(/처리를 위탁하지 않습니다\.\s*$/);
  });

  it("the sign-up notice says what is deleted and what stays, with no blanket promise", async () => {
    getCurrentUser.mockResolvedValue(null);
    const html = renderToStaticMarkup(await (SignupPage as Page)({ searchParams: Promise.resolve({}) }));
    const text = textOf(html);
    expect(text).toContain(
      "계정을 삭제하면 이 정보와 심사 방 참가 기록, 작성한 채점표와 수정 이력, 첨삭, 가져온 기록이 즉시 파기되며, 나나 같은 방 참가자가 이미 내려받은 기록 파일(내 아이디와 채점표, 첨삭이 들어 있을 수 있음)은 삭제되지 않습니다. 그런 파일을 다른 회원이 이 서비스에 가져온 기록도 그 회원이 계정을 삭제할 때까지 남습니다. 다만 " +
        KEPT_TEXT_SUMMARY,
    );
    // #113: "즉시 파기" points to /privacy §3, where the copies and records that stay are listed.
    // No "한동안": the pointer claims no duration §3 doesn't state.
    expect(text).toContain(KEPT_TEXT_SUMMARY + " 삭제한 정보가 백업이나 로그 등에 남을 수 있는 경우와 그 기간은 개인정보 처리방침 3항에 적혀 있습니다.");
    expect(text).not.toContain("한동안");
    expect(html).toMatch(/<a\b[^>]*href="\/privacy"[^>]*>개인정보 처리방침<\/a>/);
    for (const wrong of WRONG_DELETION_CLAIMS) expect(text).not.toContain(wrong);
  });

  it("/account's 즉시 points to /privacy §3, next to the deletion items (#113)", async () => {
    getCurrentUser.mockResolvedValue({ id: "u1", username: "brewer" });
    const html = renderToStaticMarkup(await (AccountPage as () => Promise<React.ReactElement>)());
    const text = textOf(html);
    expect(text).toContain(
      "계정 삭제는 즉시 처리되며 되돌릴 수 없습니다. 삭제한 정보가 백업이나 로그 등에 남을 수 있는 경우와 그 기간은 개인정보 처리방침 3항에 적혀 있습니다.",
    );
    expect(text).not.toContain("한동안");
    expect(html).toMatch(/<a\b[^>]*href="\/privacy"[^>]*>개인정보 처리방침<\/a>/);
    // Before the password field, with the deletion items.
    expect(html.indexOf("3항에 적혀 있습니다")).toBeLessThan(html.indexOf('name="password"'));
  });
});

describe("root layout", () => {
  it("carries the unofficial, not-affiliated footer on every page", async () => {
    const { default: RootLayout } = await import("./layout");
    getCurrentUser.mockResolvedValue(null);
    const html = renderToStaticMarkup(await RootLayout({ children: <p>본문</p> }));
    expect(textOf(html)).toContain("BJCP 스타일 양식을 참고한 비공식 서비스이며 BJCP와 무관합니다. www.bjcp.org");
    expect(html).toContain('href="https://www.bjcp.org"');
    expect(html).not.toContain('href="/history"');
  });

  it("names the service 맥주 모의 심사 in the header and the page title, never BJCP (#100)", async () => {
    const { default: RootLayout, metadata } = await import("./layout");
    getCurrentUser.mockResolvedValue(null);
    const html = renderToStaticMarkup(await RootLayout({ children: <p>본문</p> }));
    expect(html).toMatch(/<a\b[^>]*href="\/"[^>]*>맥주 모의 심사<\/a>/);
    expect(metadata.title).toEqual({ default: "맥주 모의 심사", template: "%s | 맥주 모의 심사" });
    expect(JSON.stringify(metadata.title)).not.toContain("BJCP");
  });

  it("links a logged-in user to their judging history", async () => {
    const { default: RootLayout } = await import("./layout");
    getCurrentUser.mockResolvedValue({ id: "u1", username: "me" });
    const html = renderToStaticMarkup(await RootLayout({ children: <p>본문</p> }));
    expect(html).toMatch(/<a\b[^>]*href="\/history"[^>]*>내 기록<\/a>/);
  });
});
