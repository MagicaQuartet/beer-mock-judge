import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SHEET_CONTENT_SELECT } from "@/lib/judging/sheet";
import { makeCritique, makeManySheets, makeRoom, makeSheet, makeUser, resetRooms, seedTestStyles } from "@/test/rooms";

// Page-level tests for the room and invite pages: every redirect sink (login
// return-to, canonical invite URL, participant → room) and what each viewer
// is shown. Data comes from a real SQLite DB behind the `@/lib/db` mock.

const { testDb } = await vi.hoisted(async () => {
  const { createTestDb } = await import("@/test/sqlite");
  return { testDb: await createTestDb() };
});
const db = testDb.db;
vi.mock("@/lib/db", () => ({ db: testDb.db }));

class RedirectSentinel extends Error {
  constructor(public url: string) {
    super(`REDIRECT ${url}`);
  }
}
class NotFoundSentinel extends Error {}
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new RedirectSentinel(url);
  },
  notFound: () => {
    throw new NotFoundSentinel("NOT_FOUND");
  },
  useRouter: () => ({ refresh: vi.fn() }),
}));

const currentUser = vi.fn<() => Promise<{ id: string; username: string } | null>>();
vi.mock("@/lib/auth/session", () => ({ getCurrentUser: () => currentUser() }));

// The pages' forms import the actions; stub them (covered in actions/rooms.test.ts).
vi.mock("@/app/actions/rooms", () => {
  const stub = vi.fn(async () => ({}));
  return {
    createRoom: stub,
    startRoom: stub,
    terminateRoom: stub,
    deleteRoom: stub,
    regenerateInvite: stub,
    disableInvite: stub,
    joinRoom: stub,
    addEntry: stub,
    updateEntry: stub,
    removeEntry: stub,
    closeRoom: stub,
  };
});

vi.mock("@/app/actions/judging", () => {
  const stub = vi.fn(async () => ({}));
  return {
    saveDraft: stub,
    submitSheet: stub,
    saveOrSubmitSheet: stub,
    reviseSheet: stub,
    finalizeEntry: stub,
    saveCritique: stub,
  };
});

vi.mock("@/app/actions/history", () => ({ importHistory: vi.fn(async () => ({})) }));

// The entry page builds SheetForm's `version`, the form's remount key, so
// record what it was given; the real form still renders.
const sheetFormProps = vi.hoisted(() => [] as { entryId: string; version: string }[]);
vi.mock("@/app/rooms/_components/sheet-form", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/app/rooms/_components/sheet-form")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    SheetForm: (props: Parameters<typeof actual.SheetForm>[0]) => {
      sheetFormProps.push(props);
      return createElement(actual.SheetForm, props);
    },
  };
});

// The room page builds the invite QR from the request's host (#40).
let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));

const { default: NewRoomPage } = await import("./rooms/new/page");
const { default: EntryPage } = await import("./rooms/[roomId]/entries/[entryId]/page");
const { default: RoomPage } = await import("./rooms/[roomId]/page");
const { default: JoinPage } = await import("./join/[code]/page");
const { default: JoinByCodePage } = await import("./join/page");
const { default: HomePage } = await import("./page");
const { default: HistoryPage } = await import("./history/page");
const { default: ArchivedSessionPage } = await import("./history/archive/[id]/page");
const { default: HistoryExportPage } = await import("./history/export/page");
const { storeHistoryImport } = await import("@/lib/rooms/import");
const { historyExportSchema } = await import("@/lib/rooms/export-format");
const { at, fileCritique, fileEntry, fileSession, fileSheet, historyFile } = await import("@/test/history-file");
const { qrSvgPath } = await import("@/lib/qr");

type Outcome = { redirect: string } | { notFound: true } | { html: string };
async function outcome(page: Promise<React.ReactNode>): Promise<Outcome> {
  try {
    return { html: renderToStaticMarkup(await page) };
  } catch (err) {
    if (err instanceof RedirectSentinel) return { redirect: err.url };
    if (err instanceof NotFoundSentinel) return { notFound: true };
    throw err;
  }
}
function html(o: Outcome): string {
  if (!("html" in o)) throw new Error(`expected a render, got ${JSON.stringify(o)}`);
  return o.html;
}

/** The page's visible text: scripts and tags dropped. */
function textOf(page: string): string {
  return page
    .replace(/<script\b[\s\S]*?<\/script>/g, "")
    .replace(/<[^>]*>/g, "")
    .replaceAll("&amp;", "&");
}

const HINT = "이름 등 개인정보는 적지 마세요.";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Asserts that EVERY control named `name` has an aria-describedby target whose
 * text contains the no-personal-info hint (so one field's hint can't stand in
 * for another's). Returns how many controls were checked.
 */
function expectHintOnEach(page: string, name: string): number {
  const controls = [...page.matchAll(new RegExp(`<(?:input|textarea|select)\\b[^>]*\\bname="${name}"[^>]*>`, "g"))];
  expect(controls.length, `no control named ${name}`).toBeGreaterThan(0);
  for (const [tag] of controls) {
    const ids = tag.match(/aria-describedby="([^"]*)"/)?.[1].split(" ") ?? [];
    const texts = ids.map((id) => page.match(new RegExp(`id="${escapeRe(id)}"[^>]*>([^<]*)<`))?.[1] ?? "");
    expect(texts.some((t) => t.includes(HINT)), `${name}: ${tag}`).toBe(true);
  }
  return controls.length;
}

const room = (roomId: string) => outcome(RoomPage({ params: Promise.resolve({ roomId }) }));
const entryPage = (roomId: string, entryId: string) =>
  outcome(EntryPage({ params: Promise.resolve({ roomId, entryId }) }));
const join = (code: string) => outcome(JoinPage({ params: Promise.resolve({ code }) }));
const joinByCode = (code?: string | string[]) =>
  outcome(JoinByCodePage({ searchParams: Promise.resolve(code === undefined ? {} : { code }) }));

type User = { id: string; username: string };
let head: User;
let judge: User;
let outsider: User;

beforeAll(() => seedTestStyles(db));
afterAll(() => testDb.cleanup());
beforeEach(async () => {
  await db.archivedSession.deleteMany();
  await resetRooms(db);
  head = await makeUser(db, "head");
  judge = await makeUser(db, "judge");
  outsider = await makeUser(db, "outsider");
  currentUser.mockResolvedValue(null);
  requestHeaders = new Headers({ host: "192.168.0.23:3000" });
});

describe("/rooms/new", () => {
  it("sends a logged-out visitor to /login?next=/rooms/new", async () => {
    expect(await outcome(NewRoomPage())).toEqual({ redirect: "/login?next=%2Frooms%2Fnew" });
  });

  it("links the no-personal-info hint to the title field", async () => {
    currentUser.mockResolvedValue(head);
    const page = html(await outcome(NewRoomPage()));
    expectHintOnEach(page, "title");
  });
});

describe("/rooms/[roomId]", () => {
  it("sends a logged-out visitor to login and back to the room", async () => {
    const r = await makeRoom(db, head.id);
    expect(await room(r.id)).toEqual({ redirect: `/login?next=%2Frooms%2F${r.id}` });
  });

  it("404s a non-participant and a missing room identically", async () => {
    const r = await makeRoom(db, head.id, { judges: [judge.id] });
    currentUser.mockResolvedValue(outsider);
    expect(await room(r.id)).toEqual({ notFound: true });
    expect(await room("missing")).toEqual({ notFound: true });
  });

  it("shows the head the invite, the entry editor and the head controls", async () => {
    const r = await makeRoom(db, head.id, { judges: [judge.id], entries: 1, inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(head);
    const page = html(await room(r.id));
    expect(page).toContain("ABCDE-12345");
    expect(page).toContain("출품 추가");
    expect(page).toContain("심사 시작");
    expect(page).toContain('value="21A"');
  });

  it("links the no-personal-info hint to every entry label and notes field (add and edit forms)", async () => {
    const r = await makeRoom(db, head.id, { entries: 2 });
    currentUser.mockResolvedValue(head);
    const page = html(await room(r.id));
    expect(expectHintOnEach(page, "label")).toBe(3);
    expect(expectHintOnEach(page, "notes")).toBe(3);
  });

  it("gives the add form and every edit form a style search, each edit form on its entry's stored style", async () => {
    const r = await makeRoom(db, head.id, { entries: 2 });
    currentUser.mockResolvedValue(head);
    const page = html(await room(r.id));
    const selected = [...page.matchAll(/<select\b[^>]*\bname="styleId"[^>]*>([\s\S]*?)<\/select>/g)].map(([, body]) =>
      [...body.matchAll(/<option\b[^>]*\bselected=""[^>]*>/g)].map(([tag]) => tag.match(/\bvalue="([^"]*)"/)![1]),
    );
    // The edit forms of entries 1 (1A) and 2 (21A), then the add form with nothing chosen.
    expect(selected).toEqual([["1A"], ["21A"], [""]]);
    expect(page.match(/<span[^>]*>스타일 검색<\/span><input\b[^>]*\btype="search"/g)).toHaveLength(3);
  });

  it("404s a malformed room id before asking anyone to log in", async () => {
    expect(await room("x".repeat(500))).toEqual({ notFound: true });
  });

  it("shows a judge the room without the invite code or any head control", async () => {
    const r = await makeRoom(db, head.id, { judges: [judge.id], entries: 1, inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(judge);
    const page = html(await room(r.id));
    expect(page).toContain("테스트 플라이트");
    expect(page).toContain("출품 1");
    expect(page).not.toContain("ABCDE");
    expect(page).not.toContain("출품 추가");
    expect(page).not.toContain("방장 메뉴");
  });

  it("shows a TERMINATED room read-only, with a deleted head as 탈퇴한 사용자", async () => {
    const r = await makeRoom(db, head.id, { status: "TERMINATED", judges: [judge.id], entries: 1, inviteCode: null });
    await db.user.delete({ where: { id: head.id } });
    currentUser.mockResolvedValue(judge);
    const page = html(await room(r.id));
    expect(page).toContain("방장: 탈퇴한 사용자");
    expect(page).toContain("방장이 심사를 종료했습니다.");
    expect(page).not.toContain("방장 메뉴");
  });
});

// ---------------------------------------------------------------------------
// The scoresheet page and the room view's sheet summaries. Copy is spelled out
// literally; visibility is the loader's, and these check the page shows only
// what it was given.

const UNOFFICIAL =
  "BJCP 채점 양식의 항목과 배점만 참고한 비공식 연습용 채점표입니다. 항목 안내, 점수대 설명과 특징 목록은 이 서비스가 직접 작성했으며 BJCP와 무관합니다.";
const BLIND_NOTICE =
  "다른 심사위원의 점수는 모든 심사위원이 제출한 뒤에 공개됩니다. 그 전까지는 내 채점표만 보입니다.";
const SPREAD_WARNING = "점수 차가 7점을 넘습니다. 서로의 채점표를 비교해 보고, 필요하면 내 채점표를 수정하세요.";

describe("/rooms/[roomId]/entries/[entryId]", () => {
  async function judging(options: { status?: "JUDGING" | "TERMINATED" | "CLOSED"; judges?: string[] } = {}) {
    const r = await makeRoom(db, head.id, {
      status: options.status ?? "JUDGING",
      judges: options.judges ?? [judge.id],
      entries: 2,
      inviteCode: null,
    });
    const [entry, other] = await db.entry.findMany({ where: { roomId: r.id }, orderBy: { position: "asc" } });
    return { roomId: r.id, entryId: entry.id, otherEntryId: other.id };
  }

  it("sends a logged-out visitor to login and back to the sheet", async () => {
    const { roomId, entryId } = await judging();
    expect(await entryPage(roomId, entryId)).toEqual({
      redirect: `/login?next=%2Frooms%2F${roomId}%2Fentries%2F${entryId}`,
    });
  });

  it("404s a non-participant, an unknown entry and another room's entry alike", async () => {
    const { roomId, entryId } = await judging();
    const otherRoom = await makeRoom(db, outsider.id, { status: "JUDGING", entries: 1, inviteCode: null });
    const foreign = await db.entry.findFirstOrThrow({ where: { roomId: otherRoom.id } });
    currentUser.mockResolvedValue(outsider);
    expect(await entryPage(roomId, entryId)).toEqual({ notFound: true });
    currentUser.mockResolvedValue(judge);
    expect(await entryPage(roomId, "missing")).toEqual({ notFound: true });
    expect(await entryPage(roomId, foreign.id)).toEqual({ notFound: true });
    expect(await entryPage(roomId, "x".repeat(500))).toEqual({ notFound: true });
  });

  it("shows the blank sheet form with our section labels, prompts, bands, descriptors and the unofficial note", async () => {
    const { roomId, entryId } = await judging();
    currentUser.mockResolvedValue(judge);
    const page = html(await entryPage(roomId, entryId));
    const text = textOf(page);
    for (const legend of ["향 (12점)", "외관 (3점)", "맛 (20점)", "입안 느낌 (5점)", "전체 인상 (10점)"]) {
      expect(text).toContain(legend);
    }
    for (const name of ["aromaScore", "appearanceScore", "flavorScore", "mouthfeelScore", "overallScore"]) {
      expect(page).toMatch(new RegExp(`<input[^>]*name="${name}"`));
    }
    expect(page).toMatch(/<input[^>]*name="flavorScore"[^>]*max="20"|<input[^>]*max="20"[^>]*name="flavorScore"/);
    // Each comment's prompt is linked to its textarea.
    const aroma = page.match(/<textarea[^>]*name="aromaComment"[^>]*>/)![0];
    const hintId = aroma.match(/aria-describedby="([^"]*)"/)![1];
    expect(page).toContain(
      `id="${hintId}" class="text-xs text-black/60 dark:text-white/60">잔에 코를 대었을 때 무엇이 먼저 오는지, 시간이 지나며 어떻게 바뀌는지 적어 보세요.<`,
    );
    expect(text).toContain("45–50우승 후보로 손색없음");
    expect(text).toContain("0–13레시피나 공정을 다시 살펴볼 것");
    expect(text).toContain("버터 팝콘 같은 냄새");
    expect(page).toMatch(/<button type="submit" value="draft"[^>]*name="intent">임시 저장</);
    expect(page).toMatch(/<button type="submit" value="submit"[^>]*name="intent">제출</);
    expect(text).toContain("임시 저장");
    expect(text).toContain(
      "제출하면 모든 심사위원이 제출해 채점표가 공개될 때까지 고칠 수 없습니다. 임시 저장한 내용은 나만 볼 수 있습니다.",
    );
    expect(text).toContain(BLIND_NOTICE);
    expect(text).toContain(UNOFFICIAL);
  });

  it("keys the sheet form by the viewer's own sheet: another judge's save keeps it, the viewer's own changes it", async () => {
    const { roomId, entryId } = await judging({ judges: [judge.id, outsider.id] });
    const headDraft = await makeSheet(db, entryId, head.id, { comment: "방장 초안" });
    const versionFor = async (user: { id: string; username: string }) => {
      sheetFormProps.length = 0;
      currentUser.mockResolvedValue(user);
      html(await entryPage(roomId, entryId));
      expect(sheetFormProps).toHaveLength(1);
      return sheetFormProps[0].version;
    };
    expect(await versionFor(judge)).toBe("new");
    const mine = await makeSheet(db, entryId, judge.id, { comment: "내 초안" });
    const first = await versionFor(judge);
    expect(first).not.toBe("new");
    // A polling refresh after another judge's save: same key, typed text survives.
    await db.scoresheet.update({ where: { id: headDraft.id }, data: { aromaComment: "방장 고침" } });
    expect(await versionFor(judge)).toBe(first);
    // The viewer's own save: a new key, so the form shows what was stored.
    // (An explicit later updatedAt, so the test can't race the clock's millisecond.)
    await db.scoresheet.update({ where: { id: mine.id }, data: { aromaComment: "내 고침", updatedAt: new Date(Date.now() + 1000) } });
    expect(await versionFor(judge)).not.toBe(first);
  });

  it("refills the form from the viewer's own draft", async () => {
    const { roomId, entryId } = await judging();
    const draft = await makeSheet(db, entryId, judge.id, { comment: "내 초안", flavor: 17 }); // 37
    // A blank draft score is stored as null; the page must hand it to the form
    // as blank, not 0 (a 0 would be counted in the preview and could be submitted).
    await db.scoresheet.update({ where: { id: draft.id }, data: { appearanceScore: null, total: 35 } });
    currentUser.mockResolvedValue(judge);
    const page = html(await entryPage(roomId, entryId));
    expect(page).toMatch(/<input[^>]*name="flavorScore"[^>]*value="17"/);
    const appearance = page.match(/<input[^>]*name="appearanceScore"[^>]*>/)![0];
    expect(appearance).toMatch(/\bvalue=""/);
    expect(page).toContain(">내 초안</textarea>");
    expect(textOf(page)).toContain("합계 미리보기: -");
  });

  it("before the reveal shows a submitted judge their locked sheet and nobody else's", async () => {
    const { roomId, entryId } = await judging({ judges: [judge.id, outsider.id] });
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "JUDGE-SECRET" });
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD-OWN" });
    currentUser.mockResolvedValue(head);
    const text = textOf(html(await entryPage(roomId, entryId)));
    expect(text).toContain("제출했습니다. 모든 심사위원이 제출하면 채점표가 공개됩니다.");
    expect(text).toContain("HEAD-OWN");
    expect(text).toContain("1차 · 블라인드 제출 · 34점");
    expect(text).not.toContain("JUDGE-SECRET");
    expect(text).not.toContain("judge의 채점표");
    expect(text).not.toContain("점수 차");
    expect(text).not.toContain("임시 저장");
    expect(text).toContain(UNOFFICIAL);
  });

  it("after the reveal: every sheet, both spreads with the warning, the revision timeline and the revise form", async () => {
    const { roomId, entryId } = await judging();
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD", flavor: 6 }); // 26
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "JUDGE", flavor: 20, revisions: [36] }); // 40 → 36
    await db.entry.update({ where: { id: entryId }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(head);
    const page = html(await entryPage(roomId, entryId));
    const text = textOf(page);
    expect(text).toContain(
      "모든 심사위원이 제출해 채점표가 공개되었습니다. 이 출품이 확정되기 전까지 내 채점표를 수정할 수 있고, 수정할 때마다 이력이 남습니다.",
    );
    expect(text).toContain("점수 차: 지금 10점 · 블라인드 제출 때 14점");
    expect(text).toContain(SPREAD_WARNING);
    expect(page).toContain('role="alert"');
    expect(text).toContain("judge의 채점표");
    expect(text).toContain("JUDGE");
    expect(text).toContain("수정 이력");
    expect(text).toContain("1차 · 블라인드 제출 · 40점");
    expect(text).toContain("2차 · 공개 후 수정 · 36점 (-4)");
    expect(text).toContain("수정 저장");
    expect(text).toContain("26 / 50점 · 스타일에서 벗어나거나 아쉬운 점이 큼");
    expect(text).toContain(UNOFFICIAL);
  });

  it("offers the revise form up to the 20-revision cap, and a note instead once it is used up", async () => {
    const { roomId, entryId } = await judging();
    await makeSheet(db, entryId, head.id, { submitted: true });
    // The blind 34 plus 18 revisions: 19 in all, one revision left.
    const mine = await makeSheet(db, entryId, judge.id, {
      submitted: true,
      revisions: Array.from({ length: 18 }, (_, i) => 21 + (i % 13)),
    });
    await db.entry.update({ where: { id: entryId }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(judge);
    const USED_UP = "수정 횟수(블라인드 제출 포함 최대 20번)를 모두 사용했습니다.";

    let page = html(await entryPage(roomId, entryId));
    expect(textOf(page)).toContain("수정 저장");
    expect(textOf(page)).not.toContain(USED_UP);

    const last = await db.scoresheetRevision.findFirstOrThrow({
      where: { scoresheetId: mine.id, revision: 19 },
      select: SHEET_CONTENT_SELECT,
    });
    await db.scoresheetRevision.create({ data: { scoresheetId: mine.id, revision: 20, ...last, aromaComment: "20th" } });
    page = html(await entryPage(roomId, entryId));
    const text = textOf(page);
    expect(text).toContain(USED_UP);
    expect(text).not.toContain("수정 저장");
    expect(page).not.toMatch(/<input[^>]*name="aromaScore"/);
    expect(text).toContain("20차 · 공개 후 수정");
  });

  it("after the reveal shows two other judges' sheets, descriptor labels (not keys) and a + delta", async () => {
    const { roomId, entryId } = await judging({ judges: [judge.id, outsider.id] });
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD" });
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "JUDGE", revisions: [37] }); // 34 → 37
    await makeSheet(db, entryId, outsider.id, { submitted: true, comment: "THIRD" });
    await db.scoresheet.updateMany({ where: { aromaComment: "JUDGE" }, data: { descriptors: "caramel,skunk" } });
    await db.entry.update({ where: { id: entryId }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(head);
    const page = html(await entryPage(roomId, entryId));
    const text = textOf(page);
    expect(text).toContain("judge의 채점표");
    expect(text).toContain("outsider의 채점표");
    expect(text).toContain("2차 · 공개 후 수정 · 37점 (+3)");
    // Scoped to the SheetCard's descriptor list: the head's revise form lists
    // every label as a checkbox, so page-wide text can't tell labels from keys.
    const lists = [...page.matchAll(/<ul[^>]*aria-label="특징 표시"[^>]*>([\s\S]*?)<\/ul>/g)].map((m) => m[1]);
    expect(lists).toHaveLength(1); // only judge's sheet has descriptors
    expect([...lists[0].matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((m) => m[1])).toEqual([
      "캐러멜·토피",
      "햇빛에 상한 듯한 냄새",
    ]);
    expect(page).not.toMatch(/>(caramel|skunk)</);
    // Converged (spread 3): no warning, no alert.
    expect(text).toContain("점수 차: 지금 3점 · 블라인드 제출 때 0점");
    expect(page).not.toContain('role="alert"');
  });

  it("shows only the warning, not the blind note, when the spread is wide now and was at the blind submission", async () => {
    const { roomId, entryId } = await judging();
    await makeSheet(db, entryId, head.id, { submitted: true, flavor: 6 }); // 26
    await makeSheet(db, entryId, judge.id, { submitted: true, flavor: 20, revisions: [38] }); // 40 → 38
    await db.entry.update({ where: { id: entryId }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(judge);
    const text = textOf(html(await entryPage(roomId, entryId)));
    expect(text).toContain("점수 차: 지금 12점 · 블라인드 제출 때 14점");
    expect(text).toContain(SPREAD_WARNING);
    expect(text).not.toContain("블라인드 제출 때는 점수 차가 7점을 넘었습니다.");
  });

  it("a CLOSED room's entry is read-only with the closed notice", async () => {
    const { roomId, entryId } = await judging({ status: "CLOSED" });
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD" });
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "JUDGE" });
    await db.entry.update({ where: { id: entryId }, data: { status: "FINALIZED" } });
    currentUser.mockResolvedValue(judge);
    const text = textOf(html(await entryPage(roomId, entryId)));
    expect(text).toContain("심사가 끝난 방입니다. 채점표는 읽기 전용입니다.");
    expect(text).toContain("head의 채점표");
    expect(text).not.toContain("수정 저장");
  });

  it("a TERMINATED room shows no form for a JUDGING entry, only the viewer's own draft, marked as a draft", async () => {
    const { roomId, entryId } = await judging({ status: "TERMINATED" });
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD-SECRET" });
    const draft = await makeSheet(db, entryId, judge.id, { comment: "MY-DRAFT" });
    await db.scoresheet.update({ where: { id: draft.id }, data: { flavorScore: null, total: 20 } });
    currentUser.mockResolvedValue(judge);
    const page = html(await entryPage(roomId, entryId));
    const text = textOf(page);
    expect(page).not.toContain('name="aromaScore"');
    expect(text).toContain("MY-DRAFT");
    expect(text).toContain("임시 저장됨 (아직 제출하지 않음)");
    expect(text).toContain("입력한 점수 합계 20점");
    expect(text).toContain("맛 - / 20");
    expect(text).not.toContain("HEAD-SECRET");
    expect(text).toContain(UNOFFICIAL);
  });

  it("shows only the blind spread note once the judges converged within 7", async () => {
    const { roomId, entryId } = await judging();
    await makeSheet(db, entryId, head.id, { submitted: true, flavor: 10 }); // 30
    await makeSheet(db, entryId, judge.id, { submitted: true, flavor: 20, revisions: [35] }); // 40 → 35
    await db.entry.update({ where: { id: entryId }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(judge);
    const text = textOf(html(await entryPage(roomId, entryId)));
    expect(text).toContain("점수 차: 지금 5점 · 블라인드 제출 때 10점");
    expect(text).toContain("블라인드 제출 때는 점수 차가 7점을 넘었습니다.");
    expect(text).not.toContain(SPREAD_WARNING);
  });

  it("a TERMINATED room shows only the viewer's own sheet, read-only, even for a revealed entry", async () => {
    const { roomId, entryId } = await judging({ status: "TERMINATED" });
    await makeSheet(db, entryId, head.id, { submitted: true, comment: "HEAD-SECRET", flavor: 6 });
    await makeSheet(db, entryId, judge.id, { submitted: true, comment: "JUDGE-OWN", flavor: 20 });
    await db.entry.update({ where: { id: entryId }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(judge);
    const text = textOf(html(await entryPage(roomId, entryId)));
    expect(text).toContain("방장이 심사를 종료한 방입니다. 읽기 전용이며, 내 채점표만 볼 수 있습니다.");
    expect(text).toContain("JUDGE-OWN");
    expect(text).not.toContain("HEAD-SECRET");
    expect(text).not.toContain("점수 차");
    expect(text).not.toContain("수정 저장");
    expect(text).toContain(UNOFFICIAL);
  });

  it("a solo room's finalized entry is read-only with the solo notice", async () => {
    const r = await makeRoom(db, head.id, { status: "JUDGING", entries: 1, inviteCode: null });
    await db.room.update({ where: { id: r.id }, data: { isSolo: true } });
    const entry = await db.entry.findFirstOrThrow({ where: { roomId: r.id } });
    await makeSheet(db, entry.id, head.id, { submitted: true, comment: "혼자" });
    await db.entry.update({ where: { id: entry.id }, data: { status: "FINALIZED" } });
    currentUser.mockResolvedValue(head);
    const text = textOf(html(await entryPage(r.id, entry.id)));
    expect(text).toContain("혼자 심사하는 방에서는 제출과 함께 출품이 확정됩니다. 채점표는 읽기 전용입니다.");
    expect(text).toContain("혼자");
    expect(text).not.toContain("수정 저장");
    expect(text).not.toContain("임시 저장");
  });
});

describe("critiques on the entry page (#43)", () => {
  const PRACTICE =
    "첨삭은 심사가 끝난 뒤 채점표를 스타일 가이드라인과 견주어 보는 연습입니다. 채점표의 점수와 합의, 순위는 바뀌지 않습니다.";
  const SOURCE = "출처: BJCP 2021 Beer Style Guidelines, Copyright © 2021 Beer Judge Certification Program, Inc.";
  const SECTION_HINT = "가이드라인에 비추어 이 항목의 코멘트와 점수가 알맞았는지, 놓친 점은 없는지 적어 보세요.";

  /** A room (head, judge) whose first entry (style 1A) is FINALIZED with both sheets submitted. */
  async function finalized(status: "JUDGING" | "CLOSED" | "TERMINATED" = "JUDGING", entryStatus = "FINALIZED") {
    const r = await makeRoom(db, head.id, { status, judges: [judge.id], entries: 2, inviteCode: null });
    const [entry] = await db.entry.findMany({ where: { roomId: r.id }, orderBy: { position: "asc" } });
    const headSheet = await makeSheet(db, entry.id, head.id, { submitted: true, comment: "HEAD-SHEET" });
    const judgeSheet = await makeSheet(db, entry.id, judge.id, { submitted: true, comment: "JUDGE-SHEET" });
    await db.entry.update({ where: { id: entry.id }, data: { status: entryStatus, consensusScore: 34 } });
    return { roomId: r.id, entryId: entry.id, headSheetId: headSheet.id, judgeSheetId: judgeSheet.id };
  }
  /** The sheet card (article) whose heading is `title`. */
  function card(page: string, title: string): string {
    const articles = page.split("<article").slice(1);
    const found = articles.find((a) => a.includes(`>${title}</h3>`));
    if (!found) throw new Error(`no card ${title}`);
    return found;
  }

  it("shows the practice note and the style's bjcp.org page once", async () => {
    const { roomId, entryId } = await finalized();
    currentUser.mockResolvedValue(judge);
    const page = html(await entryPage(roomId, entryId));
    const text = textOf(page);
    expect(text.split(PRACTICE)).toHaveLength(2);
    expect(page).toMatch(
      /<a href="https:\/\/www\.bjcp\.org\/style\/2021\/1\/1A\/american-light-lager\/" target="_blank" rel="noopener noreferrer"[^>]*>1A American Light Lager 스타일 가이드라인 보기 \(bjcp\.org\)<\/a>/,
    );
  });

  // The header shows the style at every status, so the source line is the page's, not the critique intro's (styles.md).
  it.each([
    ["a JUDGING entry", "JUDGING", "JUDGING"],
    ["a REVEALED entry", "JUDGING", "REVEALED"],
    ["a FINALIZED entry", "JUDGING", "FINALIZED"],
    ["a CLOSED room's entry", "CLOSED", "FINALIZED"],
    ["a TERMINATED room's entry", "TERMINATED", "FINALIZED"],
  ] as const)("carries the linked BJCP source line exactly once on %s", async (_c, status, entryStatus) => {
    const { roomId, entryId } = await finalized(status, entryStatus);
    currentUser.mockResolvedValue(judge);
    const page = html(await entryPage(roomId, entryId));
    expect(textOf(page).split(SOURCE)).toHaveLength(2);
    expect(page).toMatch(
      /출처: <a href="https:\/\/www\.bjcp\.org\/beer-styles\/beer-style-guidelines\/" target="_blank" rel="noopener noreferrer"[^>]*>BJCP 2021 Beer Style Guidelines<\/a>/,
    );
  });

  it("the head's terminate confirmation says the consensus and every participant's critiques are deleted", async () => {
    const { roomId } = await finalized();
    currentUser.mockResolvedValue(head);
    expect(textOf(html(await room(roomId)))).toContain(
      "심사를 종료하면 모든 참가자에게 방이 끝나며 되돌릴 수 없습니다. 종료 후에는 각자 자신의 채점표만 볼 수 있고, 확정된 출품의 합의 점수와 요약, 참가자들이 남긴 첨삭은 모두 삭제됩니다.",
    );
  });

  it("lists each sheet's critiques: author, non-empty section notes beside their section, then the general note", async () => {
    const { roomId, entryId, headSheetId, judgeSheetId } = await finalized();
    await makeCritique(db, headSheetId, judge.id, { aromaNote: "향 설명이 스타일과 맞음", flavorNote: "", generalNote: "전체적으로 좋음" });
    await makeCritique(db, headSheetId, head.id, { mouthfeelNote: "바디를 과하게 봄", generalNote: "" });
    currentUser.mockResolvedValue(judge);
    const page = html(await entryPage(roomId, entryId));
    const headCard = textOf(card(page, "head의 채점표"));
    expect(headCard).toContain("첨삭 2개");
    expect(headCard).toContain("내 첨삭 · ");
    expect(headCard).toContain("향향 설명이 스타일과 맞음총평전체적으로 좋음");
    expect(headCard).toContain("head의 첨삭 · ");
    expect(headCard).toContain("입안 느낌바디를 과하게 봄");
    // The head's critique has no general note: no empty 총평 line after it.
    expect(headCard).not.toMatch(/바디를 과하게 봄총평/);
    // Mine is listed first.
    expect(headCard.indexOf("내 첨삭")).toBeLessThan(headCard.indexOf("head의 첨삭"));
    const judgeCard = textOf(card(page, "내 채점표"));
    expect(judgeCard).toContain("아직 첨삭이 없습니다.");
    void judgeSheetId;
  });

  it("gives the viewer a collapsed form per sheet, prefilled with their stored critique (blank notes stay blank)", async () => {
    const { roomId, entryId, headSheetId, judgeSheetId } = await finalized();
    await makeCritique(db, headSheetId, judge.id, { aromaNote: "내가 쓴 향 메모", generalNote: "" });
    await makeCritique(db, headSheetId, head.id, { aromaNote: "남의 메모" });
    currentUser.mockResolvedValue(judge);
    const page = html(await entryPage(roomId, entryId));

    const headCard = card(page, "head의 채점표");
    expect(headCard).toMatch(/<details class="[^"]*"><summary[^>]*>내 첨삭 고치기<\/summary>/);
    expect(headCard).toContain(`<input type="hidden" name="sheetId" value="${headSheetId}"/>`);
    expect(headCard).toMatch(/<textarea[^>]*name="aromaNote"[^>]*>내가 쓴 향 메모<\/textarea>/);
    expect(headCard).toMatch(/<textarea[^>]*name="generalNote"[^>]*><\/textarea>/);
    // The form holds only the viewer's own critique, never another author's.
    expect(headCard.slice(headCard.indexOf("<form"))).not.toContain("남의 메모");

    const ownCard = card(page, "내 채점표");
    expect(ownCard).toMatch(/<summary[^>]*>첨삭 쓰기<\/summary>/);
    expect(ownCard).toContain(`<input type="hidden" name="sheetId" value="${judgeSheetId}"/>`);
    for (const name of ["aromaNote", "appearanceNote", "flavorNote", "mouthfeelNote", "overallNote", "generalNote"]) {
      expect(ownCard).toMatch(new RegExp(`<textarea[^>]*name="${name}"[^>]*maxLength="1000"|<textarea[^>]*maxLength="1000"[^>]*name="${name}"`));
    }
    // The shared section hint is linked to each section's textarea.
    const aroma = ownCard.match(/<textarea[^>]*name="aromaNote"[^>]*>/)![0];
    const hintId = aroma.match(/aria-describedby="([^"]*)"/)![1];
    expect(ownCard).toContain(`id="${hintId}" class="text-xs text-black/60 dark:text-white/60">${SECTION_HINT}<`);
    // Nothing outside this form posts a sheet id: exactly one form per sheet.
    expect(page.match(/name="sheetId"/g)).toHaveLength(2);
    // Each form says the room's participants can download critiques (#47).
    expect(textOf(ownCard)).toContain("방이 완료되면 이 방 참가자는 내 아이디와 첨삭이 담긴 기록 파일을 내려받을 수 있습니다. 참가자가 이미 내려받은 파일 속 첨삭은 나중에 고치거나 지워도 바뀌지 않습니다.");
    expect(textOf(headCard)).toContain("방이 완료되면 이 방 참가자는 내 아이디와 첨삭이 담긴 기록 파일을 내려받을 수 있습니다. 참가자가 이미 내려받은 파일 속 첨삭은 나중에 고치거나 지워도 바뀌지 않습니다.");
  });

  it("renders critique text escaped", async () => {
    const { roomId, entryId, headSheetId } = await finalized();
    await makeCritique(db, headSheetId, judge.id, { generalNote: '<script>alert("x")</script><b>굵게</b>' });
    currentUser.mockResolvedValue(head);
    const page = html(await entryPage(roomId, entryId));
    expect(page).not.toContain("<script>alert");
    expect(page).not.toContain("<b>굵게</b>");
    expect(page).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&lt;b&gt;굵게&lt;/b&gt;");
  });

  it("a CLOSED room's entry shows the critiques and the form", async () => {
    const { roomId, entryId, judgeSheetId } = await finalized("CLOSED");
    await makeCritique(db, judgeSheetId, head.id, { generalNote: "CLOSED-CRITIQUE" });
    currentUser.mockResolvedValue(judge);
    const page = html(await entryPage(roomId, entryId));
    expect(textOf(page)).toContain("CLOSED-CRITIQUE");
    expect(textOf(page)).toContain(PRACTICE);
    expect(page.match(/name="sheetId"/g)).toHaveLength(2);
  });

  it("a solo room's finalized entry offers the form on the viewer's own sheet", async () => {
    const r = await makeRoom(db, head.id, { status: "JUDGING", entries: 1, inviteCode: null });
    await db.room.update({ where: { id: r.id }, data: { isSolo: true } });
    const entry = await db.entry.findFirstOrThrow({ where: { roomId: r.id } });
    const sheet = await makeSheet(db, entry.id, head.id, { submitted: true });
    await db.entry.update({ where: { id: entry.id }, data: { status: "FINALIZED" } });
    currentUser.mockResolvedValue(head);
    const page = html(await entryPage(r.id, entry.id));
    expect(page).toContain(`<input type="hidden" name="sheetId" value="${sheet.id}"/>`);
    expect(textOf(page)).toContain(PRACTICE);
  });

  it.each([
    ["a REVEALED entry", "JUDGING", "REVEALED"],
    ["a TERMINATED room's FINALIZED entry", "TERMINATED", "FINALIZED"],
  ] as const)("shows no critique, intro or form for %s, even if rows exist", async (_c, status, entryStatus) => {
    const { roomId, entryId, headSheetId, judgeSheetId } = await finalized(status, entryStatus);
    await makeCritique(db, headSheetId, judge.id, { generalNote: "HIDDEN-CRITIQUE" });
    await makeCritique(db, judgeSheetId, judge.id, { generalNote: "HIDDEN-OWN-CRITIQUE" });
    for (const viewer of [head, judge]) {
      currentUser.mockResolvedValue(viewer);
      const page = html(await entryPage(roomId, entryId));
      const text = textOf(page);
      expect(text).not.toContain("HIDDEN");
      expect(text).not.toContain(PRACTICE);
      expect(text).not.toContain("첨삭");
      expect(page).not.toContain('name="sheetId"');
    }
  });

  it("the room page never carries critique text", async () => {
    const { roomId, headSheetId } = await finalized();
    await makeCritique(db, headSheetId, judge.id, { generalNote: "ENTRY-PAGE-ONLY" });
    currentUser.mockResolvedValue(judge);
    const page = html(await room(roomId));
    expect(page).not.toContain("ENTRY-PAGE-ONLY");
    expect(page).not.toContain('name="sheetId"');
  });
});

describe("/rooms/[roomId] while JUDGING", () => {
  it("shows each entry's own sheet status and a link to its sheet, and no one else's totals before the reveal", async () => {
    const r = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], entries: 2, inviteCode: null });
    const [first, second] = await db.entry.findMany({ where: { roomId: r.id }, orderBy: { position: "asc" } });
    await makeSheet(db, first.id, judge.id, { submitted: true, flavor: 20 }); // 40
    await makeSheet(db, second.id, head.id, { flavor: 3 }); // 23, draft
    currentUser.mockResolvedValue(head);
    const page = html(await room(r.id));
    const text = textOf(page);
    expect(text).toContain(
      "출품마다 채점표를 작성해 제출하세요. 다른 심사위원의 점수는 그 출품을 모든 심사위원이 제출한 뒤에 공개됩니다.",
    );
    expect(text).toContain("내 채점표: 작성 전");
    // A draft's partial total isn't shown as if it were a score.
    expect(text).toContain("내 채점표: 임시 저장채점표");
    expect(text).not.toContain("23점");
    expect(page).toContain(`href="/rooms/${r.id}/entries/${first.id}"`);
    expect(text).toContain("채점표 작성");
    expect(text).not.toContain("공개된 점수");
    expect(text).not.toContain("40점");
  });

  it("shows the revealed totals and the spread warning once everyone has submitted", async () => {
    const r = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], entries: 1, inviteCode: null });
    const entry = await db.entry.findFirstOrThrow({ where: { roomId: r.id } });
    await makeSheet(db, entry.id, judge.id, { submitted: true, flavor: 20 }); // 40
    await makeSheet(db, entry.id, head.id, { submitted: true, flavor: 6 }); // 26
    await db.entry.update({ where: { id: entry.id }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(head);
    const text = textOf(html(await room(r.id)));
    expect(text).toContain("내 채점표: 제출함 · 26점");
    expect(text).toContain("공개된 점수: judge 40점");
    expect(text).toContain(SPREAD_WARNING);
    expect(text).toContain("채점표 보기");
  });

  it.each(["CLOSED", "TERMINATED"] as const)(
    "shows a %s room's own sheet summary, with a read-only link and nothing to write",
    async (status) => {
      const r = await makeRoom(db, head.id, { status, judges: [judge.id], entries: 2, inviteCode: null });
      const [first, second] = await db.entry.findMany({ where: { roomId: r.id }, orderBy: { position: "asc" } });
      await makeSheet(db, first.id, head.id, { submitted: true, flavor: 6 }); // 26
      await makeSheet(db, first.id, judge.id, { submitted: true, flavor: 20 }); // 40
      await db.entry.update({ where: { id: first.id }, data: { status: status === "CLOSED" ? "FINALIZED" : "REVEALED" } });
      void second; // still JUDGING, never written
      currentUser.mockResolvedValue(head);
      const text = textOf(html(await room(r.id)));
      expect(text).toContain("내 채점표: 작성 전");
      expect(text).not.toContain("채점표 작성");
      expect(text).toContain("채점표 보기");
      if (status === "TERMINATED") {
        expect(text).toContain("내 채점표: 제출함 · 26점");
        expect(text).not.toContain("공개된 점수");
        expect(text).not.toContain("40점");
        expect(text).not.toContain("점수 차");
      } else {
        // A finalized entry lists every judge's final and blind totals instead.
        expect(text).toContain("나: 최종 26점 · 블라인드 26점");
        expect(text).toContain("judge: 최종 40점 · 블라인드 40점");
      }
    },
  );
});

describe("/join/[code]", () => {
  it("404s a code that can't be one, before anything else", async () => {
    expect(await join("not-a-code")).toEqual({ notFound: true });
  });

  it("sends a logged-out visitor to login and back to the canonical invite", async () => {
    await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
    expect(await join("abcde-12345")).toEqual({ redirect: "/login?next=%2Fjoin%2FABCDE12345" });
  });

  it("redirects a non-canonical code to the canonical URL", async () => {
    await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(outsider);
    expect(await join("abcde-12345")).toEqual({ redirect: "/join/ABCDE12345" });
  });

  it("sends an existing participant to the room instead of a 404", async () => {
    const r = await makeRoom(db, head.id, { judges: [judge.id], inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(judge);
    expect(await join("ABCDE12345")).toEqual({ redirect: `/rooms/${r.id}` });
  });

  it("previews a LOBBY room to a non-participant: title, head and a POST join form, nothing else", async () => {
    await makeRoom(db, head.id, { judges: [judge.id], entries: 1, inviteCode: "ABCDE12345", title: "금요 플라이트" });
    currentUser.mockResolvedValue(outsider);
    const page = html(await join("ABCDE12345"));
    expect(page).toContain("금요 플라이트");
    expect(page).toContain("방장: head");
    expect(page).toContain('<input type="hidden" name="code" value="ABCDE12345"/>');
    expect(page).not.toContain("출품 1");
    expect(page).not.toContain("judge");
    // No seat count (decisions.md "/join preview").
    expect(page).not.toMatch(/참가자|\d+\s*\/\s*12|12명/);
    expect(textOf(page)).toBe("심사 방 초대금요 플라이트방장: head참가");
  });

  it("has no side effects: a GET neither joins nor bumps the room's version", async () => {
    const r = await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
    const before = await db.room.findUniqueOrThrow({ where: { id: r.id }, include: { participants: true } });
    currentUser.mockResolvedValue(outsider);
    html(await join("ABCDE12345"));
    expect(await db.room.findUniqueOrThrow({ where: { id: r.id }, include: { participants: true } })).toEqual(before);
  });

  it.each([
    ["ABCDE%2012345", "an encoded space"],
    ["abcde%C2%A012345", "an encoded no-break space"],
    ["ABCDE%2D12345", "an encoded hyphen"],
  ])("decodes %s (%s) like ?code= and redirects to the canonical URL", async (raw) => {
    await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(outsider);
    expect(await join(raw)).toEqual({ redirect: "/join/ABCDE12345" });
  });

  it("404s a malformed percent-encoding", async () => {
    currentUser.mockResolvedValue(outsider);
    expect(await join("ABCDE%E0%A412345")).toEqual({ notFound: true });
  });

  it("still shows the join form with 11 participants", async () => {
    const judges = [];
    for (let i = 0; i < 10; i++) judges.push((await makeUser(db, `j${i}`)).id);
    await makeRoom(db, head.id, { judges, inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(outsider);
    const page = html(await join("ABCDE12345"));
    expect(page).toContain('name="code"');
    expect(page).not.toContain("방이 가득 찼습니다.");
  });

  it.each(["JUDGING", "CLOSED", "TERMINATED"] as const)("404s a %s room's (stale) code", async (status) => {
    await makeRoom(db, head.id, { status, inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(outsider);
    expect(await join("ABCDE12345")).toEqual({ notFound: true });
  });

  it("404s an unknown code", async () => {
    currentUser.mockResolvedValue(outsider);
    expect(await join("ZZZZZ99999")).toEqual({ notFound: true });
  });

  it("shows no join form when the room is full", async () => {
    const judges = [];
    for (let i = 0; i < 11; i++) judges.push((await makeUser(db, `j${i}`)).id);
    await makeRoom(db, head.id, { judges, inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(outsider);
    const page = html(await join("ABCDE12345"));
    expect(page).toContain("방이 가득 찼습니다.");
    expect(page).not.toContain('name="code"');
    expect(page).not.toMatch(/참가자|\d+\s*\/\s*12|12명/);
  });
});

describe("/join (code entry)", () => {
  it("sends a logged-out visitor to /login?next=/join", async () => {
    expect(await joinByCode("abcde-12345")).toEqual({ redirect: "/login?next=%2Fjoin" });
  });

  it("normalises the code and goes to the invite page", async () => {
    currentUser.mockResolvedValue(outsider);
    expect(await joinByCode(" abcde-12345 ")).toEqual({ redirect: "/join/ABCDE12345" });
  });

  it("shows the form, with an error for a malformed code", async () => {
    currentUser.mockResolvedValue(outsider);
    expect(html(await joinByCode())).not.toContain('role="alert"');
    expect(html(await joinByCode("nope"))).toContain('role="alert"');
    expect(html(await joinByCode(["ABCDE12345", "x"]))).toContain('name="code"');
  });
});

describe("/ (home)", () => {
  it("lists the viewer's LOBBY and JUDGING rooms only, with the 새 방 만들기 button", async () => {
    await makeRoom(db, head.id, { judges: [judge.id], title: "같이 하는 방" });
    await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], title: "심사 중인 방", inviteCode: null });
    await makeRoom(db, head.id, { status: "CLOSED", judges: [judge.id], inviteCode: null, title: "CLOSED-ROOM" });
    await makeRoom(db, head.id, { status: "TERMINATED", judges: [judge.id], title: "TERMINATED-ROOM", inviteCode: null });
    await makeRoom(db, outsider.id, { title: "OTHERS-ROOM" });
    currentUser.mockResolvedValue(judge);
    const page = html(await outcome(HomePage()));
    const text = textOf(page);
    expect(text).toContain("내 방");
    expect(text).toContain("같이 하는 방");
    expect(text).toContain("심사 중인 방");
    for (const hidden of ["CLOSED-ROOM", "TERMINATED-ROOM", "OTHERS-ROOM"]) expect(text).not.toContain(hidden);
    expect(page).toMatch(/<a\b[^>]*href="\/rooms\/new"[^>]*>새 방 만들기<\/a>/);
    expect(page).toContain('href="/history"');
    expect(page).not.toContain('href="/signup"');
  });

  it("shows a logged-out visitor a short intro and the sign-up/login buttons, no room list", async () => {
    await makeRoom(db, head.id, { title: "누군가의 방" });
    const page = html(await outcome(HomePage()));
    const text = textOf(page);
    expect(text).toContain("맥주 심사를 연습하는 곳입니다");
    expect(text).not.toContain("내 방");
    expect(text).not.toContain("누군가의 방");
    expect(page).toContain('href="/signup"');
    expect(page).toContain('href="/login"');
    expect(page).not.toContain('href="/rooms/new"');
    expect(page).not.toContain('href="/history"');
  });
});

// #14: the viewer's own sheets across rooms (the /history exception in
// rooms/authorization.md).
describe("/history", () => {
  it("sends a logged-out visitor to login and back", async () => {
    expect(await outcome(HistoryPage())).toEqual({ redirect: "/login?next=%2Fhistory" });
  });

  it("shows only the viewer's own sheets; a TERMINATED room's rows have no consensus or place", async () => {
    const closed = await makeRoom(db, head.id, { status: "CLOSED", judges: [judge.id], entries: 1, inviteCode: null, title: "완료 방" });
    const [closedEntry] = await db.entry.findMany({ where: { roomId: closed.id } });
    await makeSheet(db, closedEntry.id, head.id, { submitted: true, flavor: 6 }); // 26, the head's
    await makeSheet(db, closedEntry.id, judge.id, { submitted: true, flavor: 10, revisions: [32] }); // 30 → 32
    await db.entry.update({
      where: { id: closedEntry.id },
      data: { status: "FINALIZED", label: "완료 출품", consensusScore: 41, place: 3 },
    });
    const terminated = await makeRoom(db, head.id, { status: "TERMINATED", judges: [judge.id], entries: 1, inviteCode: null, title: "종료 방" });
    const [terminatedEntry] = await db.entry.findMany({ where: { roomId: terminated.id } });
    await makeSheet(db, terminatedEntry.id, head.id, { submitted: true, flavor: 1 }); // 21, the head's
    await makeSheet(db, terminatedEntry.id, judge.id, { submitted: true, flavor: 17 }); // 37
    await db.entry.update({
      where: { id: terminatedEntry.id },
      data: { status: "FINALIZED", label: "종료 출품", consensusScore: 44, place: 5 },
    });
    const other = await makeRoom(db, outsider.id, { status: "CLOSED", entries: 1, inviteCode: null, title: "남의 방" });
    const [otherEntry] = await db.entry.findMany({ where: { roomId: other.id } });
    await makeSheet(db, otherEntry.id, outsider.id, { submitted: true, flavor: 0 }); // 20

    currentUser.mockResolvedValue(judge);
    const page = html(await outcome(HistoryPage()));
    const items = [...page.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((m) => textOf(m[1]));
    expect(items).toHaveLength(2);
    const closedItem = items.find((t) => t.includes("완료 출품"))!;
    expect(closedItem).toContain("완료 방");
    expect(closedItem).toContain("1A American Light Lager");
    expect(closedItem).toContain("블라인드 30점 → 최종 32점");
    expect(closedItem).toContain("합의 점수41점");
    expect(closedItem).toContain("순위3위");
    const terminatedItem = items.find((t) => t.includes("종료 출품"))!;
    expect(terminatedItem).toContain("종료 방");
    expect(terminatedItem).toContain("37점");
    expect(terminatedItem).not.toContain("합의 점수4");
    expect(terminatedItem).not.toContain("44점");
    expect(terminatedItem).not.toContain("5위");
    expect(terminatedItem).toContain("종료된 방이라 합의 점수와 순위는 없습니다.");
    expect(closedItem).not.toContain("종료된 방이라");
    const text = textOf(page);
    for (const hidden of ["남의 방", "26점", "21점", "20점"]) expect(text).not.toContain(hidden);
    expect(page).toContain(`href="/rooms/${closed.id}/entries/${closedEntry.id}"`);
  });

  it("labels a draft 작성 중 while the room is JUDGING, and 미제출 once it is TERMINATED", async () => {
    const judging = await makeRoom(db, head.id, { status: "JUDGING", judges: [judge.id], entries: 1, inviteCode: null, title: "진행 방" });
    const [judgingEntry] = await db.entry.findMany({ where: { roomId: judging.id } });
    await makeSheet(db, judgingEntry.id, judge.id, { flavor: 4 }); // a draft: 24
    const terminated = await makeRoom(db, head.id, { status: "TERMINATED", judges: [judge.id], entries: 1, inviteCode: null, title: "멈춘 방" });
    const [terminatedEntry] = await db.entry.findMany({ where: { roomId: terminated.id } });
    await makeSheet(db, terminatedEntry.id, judge.id, { flavor: 8 }); // a draft: 28
    currentUser.mockResolvedValue(judge);
    const items = [...html(await outcome(HistoryPage())).matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((m) => textOf(m[1]));
    const judgingItem = items.find((t) => t.includes("진행 방"))!;
    expect(judgingItem).toContain("내 점수작성 중 (24점)");
    expect(judgingItem).not.toContain("미제출");
    const terminatedItem = items.find((t) => t.includes("멈춘 방"))!;
    expect(terminatedItem).toContain("내 점수미제출 (28점)");
    expect(terminatedItem).not.toContain("작성 중");
    expect(terminatedItem).toContain("종료된 방이라 합의 점수와 순위는 없습니다.");
  });

  it("shows the row-cap notice only when sheets were left out", async () => {
    const NOTICE = "최근 200개까지만 보여 줍니다.";
    await makeManySheets(db, judge.id, 200);
    currentUser.mockResolvedValue(judge);
    const atCap = textOf(html(await outcome(HistoryPage())));
    expect(atCap).not.toContain(NOTICE);
    await makeManySheets(db, judge.id, 1);
    const page = html(await outcome(HistoryPage()));
    expect(textOf(page)).toContain(NOTICE);
    expect([...page.matchAll(/<li\b/g)]).toHaveLength(200);
  });

  it("says so when the viewer has no sheets", async () => {
    currentUser.mockResolvedValue(outsider);
    expect(textOf(html(await outcome(HistoryPage())))).toContain("아직 작성한 채점표가 없습니다.");
  });

  it("shows 첨삭 N개 beside a row's entry link when the entry page shows critiques on my sheet, and no text (#47)", async () => {
    const third = await makeUser(db, "third");
    const r = await makeRoom(db, head.id, { status: "CLOSED", judges: [judge.id, third.id], entries: 2, inviteCode: null, title: "평가 방" });
    const [first, second] = await db.entry.findMany({ where: { roomId: r.id }, orderBy: { position: "asc" } });
    const mine = await makeSheet(db, first.id, judge.id, { submitted: true });
    await makeSheet(db, first.id, head.id, { submitted: true });
    await db.entry.update({ where: { id: first.id }, data: { status: "FINALIZED", label: "첨삭 받은 출품" } });
    await makeCritique(db, mine.id, head.id, { generalNote: "ROW-CRITIQUE-TEXT" });
    await makeCritique(db, mine.id, third.id);
    // Not FINALIZED: its critique isn't shown on the entry page, so it isn't counted.
    const unfinal = await makeSheet(db, second.id, judge.id, { submitted: true });
    await db.entry.update({ where: { id: second.id }, data: { status: "REVEALED", label: "확정 전 출품" } });
    await makeCritique(db, unfinal.id, head.id);
    currentUser.mockResolvedValue(judge);
    const page = html(await outcome(HistoryPage()));
    const items = [...page.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
    const critiqued = items.find((i) => i.includes("첨삭 받은 출품"))!;
    expect(critiqued).toMatch(/첨삭 받은 출품<\/a><span[^>]*>첨삭 2개<\/span>/);
    expect(textOf(items.find((i) => i.includes("확정 전 출품"))!)).not.toContain("첨삭");
    expect(page).not.toContain("ROW-CRITIQUE-TEXT");
  });
});

// #36: export links, the import form, imported rows and the archive page.
describe("/history export and import", () => {
  type Session = Parameters<typeof fileSession>[1];
  /** Import one session for `user` (exported by `exporter`), returning the archive id. */
  async function importOne(user: User, roomId: string, session: Session = {}, exporter = user.username) {
    const file = historyExportSchema.parse(
      historyFile([fileSession(roomId, { exportedBy: exporter, ...session })], { exporter: { username: exporter } }),
    );
    await db.$transaction((tx) => storeHistoryImport(tx, user.id, file));
    return (await db.archivedSession.findFirstOrThrow({ where: { userId: user.id, sourceRoomId: roomId } })).id;
  }

  const HINT_TEXT =
    "내려받은 파일에는 완료되거나 종료된 방에서 내가 볼 수 있었던 다른 심사위원의 아이디와 채점표, 첨삭도 들어 있습니다. 파일은 서비스 밖에 저장되므로 계정을 삭제해도 지워지지 않습니다.";

  it("/history links to the export page with the other-judges hint, and has the import form", async () => {
    currentUser.mockResolvedValue(judge);
    const page = html(await outcome(HistoryPage()));
    expect(page).toMatch(/<a\b[^>]*href="\/history\/export"[^>]*>내보낼 파일 보기<\/a>/);
    expect(textOf(page)).toContain(HINT_TEXT);
    expect(page).toMatch(/<input\b(?=[^>]*type="file")(?=[^>]*name="file")[^>]*>/);
    expect(textOf(page)).toContain("기록 가져오기");
  });

  /** A CLOSED room of `user`'s with one submitted sheet of theirs, created at minute `minute`. */
  async function myClosedRoom(user: User, title: string, minute: number) {
    const room = await makeRoom(db, user.id, { status: "CLOSED", entries: 1, inviteCode: null, title });
    const at = new Date(Date.UTC(2026, 0, 1) + minute * 60_000);
    await db.room.update({ where: { id: room.id }, data: { createdAt: at, closedAt: at } });
    const [e] = await db.entry.findMany({ where: { roomId: room.id } });
    await makeSheet(db, e.id, user.id, { submitted: true });
    return db.room.findUniqueOrThrow({ where: { id: room.id } });
  }
  /** A fixed snapshot after every fixture room, so links are deterministic. */
  const AS_OF = String(Date.UTC(2026, 6, 1));
  const exportPage = (params: { before?: string; asOf?: string } = {}) =>
    outcome(HistoryExportPage({ searchParams: Promise.resolve(params) }));
  const q = (before: string | null) => `${before ? `before=${encodeURIComponent(before)}&` : ""}asOf=${AS_OF}`;
  const re = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /** A download link's href as rendered (HTML-escaped): the page's query plus `until`, its last session (#47). */
  const fileHref = (kind: "json" | "csv", before: string | null, until: string) =>
    `/api/history/export.${kind}?${q(before)}&until=${encodeURIComponent(until)}`.replaceAll("&", "&amp;");
  const cursorOf = (room: { id: string; createdAt: Date }) => `L.${room.createdAt.getTime()}.${room.id}`;

  it("/history/export sends a logged-out visitor to login and back, keeping the cursor and snapshot", async () => {
    expect(await exportPage()).toEqual({ redirect: "/login?next=%2Fhistory%2Fexport" });
    const next = `/history/export?${q("L.5.cmabc")}`;
    expect(await exportPage({ before: "L.5.cmabc", asOf: AS_OF })).toEqual({ redirect: `/login?next=${encodeURIComponent(next)}` });
  });

  it("/history/export offers this page's files, with plain links (no download attribute) and the hint", async () => {
    const room = await myClosedRoom(judge, "내보낼 방", 0);
    currentUser.mockResolvedValue(judge);
    const page = html(await exportPage({ asOf: AS_OF }));
    expect(textOf(page)).toContain("최근 기록부터 1개 세션을 담았습니다.");
    // Both links pin this page through its last session (`until`, #47).
    expect(page).toMatch(new RegExp(`<a\\b[^>]*href="${re(fileHref("json", null, cursorOf(room)))}"[^>]*>JSON으로 내려받기</a>`));
    expect(page).toMatch(new RegExp(`<a\\b[^>]*href="${re(fileHref("csv", null, cursorOf(room)))}"[^>]*>CSV로 내려받기</a>`));
    expect(page).not.toMatch(/<a\b[^>]*\bdownload\b/);
    expect(textOf(page)).not.toContain("이전 기록 이어서 받기");
    expect(textOf(page)).toContain(HINT_TEXT);
    expect(textOf(page)).toContain("CSV 파일은 표 계산 프로그램에서 열 수 있습니다(수정 이력과 첨삭 제외).");
  });

  it("/history/export without a snapshot takes one now and carries it into the links", async () => {
    await myClosedRoom(judge, "내보낼 방", 0);
    currentUser.mockResolvedValue(judge);
    const before = Date.now();
    const page = html(await exportPage());
    const m = /href="\/api\/history\/export\.json\?asOf=(\d+)&amp;until=[^"]+"/.exec(page);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(before);
    expect(Number(m![1])).toBeLessThanOrEqual(Date.now());
  });

  // These two seed 201 rooms or ~3 MB of comments and slow down several-fold
  // under parallel load, so each has an explicit timeout
  // (gotchas/testing/runs-and-timing.md, #71).
  it("/history/export links to the next page when the history doesn't fit, and that page's files carry its cursor", async () => {
    for (let i = 0; i < 201; i++) await myClosedRoom(judge, `방 ${i}`, i);
    currentUser.mockResolvedValue(judge);
    const first = html(await exportPage({ asOf: AS_OF }));
    expect(textOf(first)).toContain("최근 기록부터 200개 세션을 담았습니다.");
    // The 200th newest is "방 1" (minute 1): the next page starts after it.
    const oldestOnPage = await db.room.findFirstOrThrow({ where: { title: "방 1" } });
    const cursor = `L.${oldestOnPage.createdAt.getTime()}.${oldestOnPage.id}`;
    expect(first).toMatch(new RegExp(`<a\\b[^>]*href="${re(`/history/export?${q(cursor)}`.replaceAll("&", "&amp;"))}"[^>]*>이전 기록 이어서 받기</a>`));
    // The first page's files end at its last session too.
    expect(first).toContain(`href="${fileHref("json", null, cursor)}"`);
    const second = html(await exportPage({ before: cursor, asOf: AS_OF }));
    expect(textOf(second)).toContain("이전 기록부터 1개 세션을 담았습니다.");
    const oldest = await db.room.findFirstOrThrow({ where: { title: "방 0" } });
    expect(second).toContain(`href="${fileHref("json", cursor, cursorOf(oldest))}"`);
    expect(second).toContain(`href="${fileHref("csv", cursor, cursorOf(oldest))}"`);
    expect(textOf(second)).not.toContain("이전 기록 이어서 받기");
  }, 60_000);

  it("/history/export: a session too big alone shows the error and a link past it", async () => {
    await myClosedRoom(judge, "작은 방", 0);
    const big = await makeRoom(db, judge.id, { status: "CLOSED", entries: 20, inviteCode: null, title: "큰 방" });
    await db.room.update({ where: { id: big.id }, data: { createdAt: new Date(Date.UTC(2026, 5, 1)), closedAt: new Date(Date.UTC(2026, 5, 1)) } });
    const long = "가".repeat(1000);
    for (const e of await db.entry.findMany({ where: { roomId: big.id } })) {
      await makeSheet(db, e.id, judge.id, { submitted: true, comment: long, revisions: [33, 32, 31, 30, 29, 28, 27, 26, 25] });
    }
    await db.scoresheet.updateMany({ data: { flavorComment: long, overallComment: long, mouthfeelComment: long, appearanceComment: long } });
    await db.scoresheetRevision.updateMany({ data: { flavorComment: long, overallComment: long, mouthfeelComment: long, appearanceComment: long } });
    currentUser.mockResolvedValue(judge);
    const page = html(await exportPage({ asOf: AS_OF }));
    expect(page).toMatch(
      /<p\b[^>]*role="alert"[^>]*>이 세션 하나가 파일 한 개의 한도\(채점표 2,000개, 수정 이력 10,000개, 첨삭 10,000개, 3MB\)를 넘어 내보낼 수 없습니다\./,
    );
    const skip = `L.${Date.UTC(2026, 5, 1)}.${big.id}`;
    expect(page).toMatch(new RegExp(`<a\\b[^>]*href="${re(`/history/export?${q(skip)}`.replaceAll("&", "&amp;"))}"[^>]*>이 세션을 건너뛰고 이어서 받기</a>`));
    expect(textOf(page)).not.toContain("JSON으로 내려받기");
    const after = html(await exportPage({ before: skip, asOf: AS_OF }));
    expect(textOf(after)).toContain("이전 기록부터 1개 세션을 담았습니다.");
  }, 60_000);

  it("/history/export: an imported session the file schema refuses, first on the page, shows the error and a link past it (PR #49)", async () => {
    const bad = await importOne(judge, "bad", {
      title: "고장 난 기록",
      critiquesAsOf: at(500),
      entries: [fileEntry(1, [fileSheet(judge.username, true, { critiques: [fileCritique("other")] })])],
    });
    const older = await importOne(judge, "older", { title: "오래된 기록" });
    await db.archivedSession.update({ where: { id: bad }, data: { importedAt: new Date(Date.UTC(2026, 5, 2)) } });
    await db.archivedSession.update({ where: { id: older }, data: { importedAt: new Date(Date.UTC(2026, 5, 1)) } });
    // Its critique now sits on an entry that isn't FINALIZED: the schema refuses the session.
    await db.archivedEntry.updateMany({ where: { sessionId: bad }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(judge);
    const page = html(await exportPage({ asOf: AS_OF }));
    expect(page).toMatch(
      /<p\b[^>]*role="alert"[^>]*>이 가져온 기록은 지금의 기록 파일 형식에 맞지 않아 내보낼 수 없습니다\. 이 세션을 건너뛰고 이전 기록을 이어서 받을 수 있습니다\./,
    );
    const skip = `A.${Date.UTC(2026, 5, 2)}.${bad}`;
    expect(page).toMatch(new RegExp(`<a\\b[^>]*href="${re(`/history/export?${q(skip)}`.replaceAll("&", "&amp;"))}"[^>]*>이 세션을 건너뛰고 이어서 받기</a>`));
    expect(textOf(page)).not.toContain("JSON으로 내려받기");
    const after = textOf(html(await exportPage({ before: skip, asOf: AS_OF })));
    expect(after).toContain("이전 기록부터 1개 세션을 담았습니다.");
    expect(after).toContain("JSON으로 내려받기");
  });

  it("/history/export: nothing to export, an empty later page, and a malformed cursor or snapshot is a 404", async () => {
    currentUser.mockResolvedValue(judge);
    expect(textOf(html(await exportPage()))).toContain("아직 내보낼 기록이 없습니다.");
    const later = textOf(html(await exportPage({ before: "L.5.cmabc", asOf: AS_OF })));
    expect(later).toContain("더 내보낼 이전 기록이 없습니다.");
    expect(later).not.toContain("아직 내보낼 기록이 없습니다.");
    expect(await exportPage({ before: "nope" })).toEqual({ notFound: true });
    expect(await exportPage({ asOf: "yesterday" })).toEqual({ notFound: true });
    // Each anchor of the digits-only rule rejects its own input (PR #37 round 3).
    expect(await exportPage({ asOf: "123abc" })).toEqual({ notFound: true });
    expect(await exportPage({ asOf: "abc123" })).toEqual({ notFound: true });
    // Empty values are absent: the first page, on a snapshot taken now.
    expect(textOf(html(await exportPage({ asOf: "", before: "" })))).toContain("아직 내보낼 기록이 없습니다.");
  });

  it("/history/export builds on the asOf it is given", async () => {
    await myClosedRoom(judge, "스냅샷 전", 0);
    const late = await myClosedRoom(judge, "스냅샷 뒤", 10);
    await db.room.update({ where: { id: late.id }, data: { closedAt: new Date(Date.UTC(2026, 7, 1)) } });
    currentUser.mockResolvedValue(judge);
    const page = textOf(html(await exportPage({ asOf: AS_OF })));
    expect(page).toContain("최근 기록부터 1개 세션을 담았습니다.");
    // A snapshot after it takes both.
    expect(textOf(html(await exportPage({ asOf: String(Date.UTC(2026, 8, 1)) })))).toContain("최근 기록부터 2개 세션을 담았습니다.");
  });

  it("lists an imported sheet with the badge, a link to the archive, and the exporter when it isn't me", async () => {
    const mine = await importOne(judge, "same", { title: "내가 내보낸 방" });
    const foreign = await importOne(judge, "foreign", { title: "남이 내보낸 방" }, "brewer_b");
    currentUser.mockResolvedValue(judge);
    const page = html(await outcome(HistoryPage()));
    const items = [...page.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
    expect(items).toHaveLength(2);
    const same = items.find((i) => i.includes("내가 내보낸 방"))!;
    const other = items.find((i) => i.includes("남이 내보낸 방"))!;
    for (const item of [same, other]) expect(textOf(item)).toContain("가져온 기록");
    expect(same).toContain(`href="/history/archive/${mine}"`);
    expect(same).toContain(`href="/history/archive/${mine}#entry-1"`);
    expect(other).toContain(`href="/history/archive/${foreign}"`);
    expect(textOf(other)).toContain("원래 아이디: brewer_b에서 내보냄");
    expect(textOf(same)).not.toContain("원래 아이디");
    expect(page).not.toContain("/rooms/");
  });

  it("the archive page sends a logged-out visitor to login and back", async () => {
    const id = await importOne(judge, "r1");
    expect(await outcome(ArchivedSessionPage({ params: Promise.resolve({ id }) }))).toEqual({
      redirect: `/login?next=${encodeURIComponent(`/history/archive/${id}`)}`,
    });
  });

  it("the archive page is a 404 for anyone but the importer, and for a malformed id", async () => {
    const id = await importOne(judge, "r1");
    currentUser.mockResolvedValue(outsider);
    expect(await outcome(ArchivedSessionPage({ params: Promise.resolve({ id }) }))).toEqual({ notFound: true });
    currentUser.mockResolvedValue(head);
    expect(await outcome(ArchivedSessionPage({ params: Promise.resolve({ id }) }))).toEqual({ notFound: true });
    currentUser.mockResolvedValue(judge);
    expect(await outcome(ArchivedSessionPage({ params: Promise.resolve({ id: "x".repeat(65) }) }))).toEqual({ notFound: true });
  });

  it("the archive page shows every sheet, the consensus and place, read-only", async () => {
    const id = await importOne(
      judge,
      "r1",
      {
        title: "가져온 토요 플라이트",
        entries: [
          fileEntry(1, [fileSheet("judge", true, { revisions: 2 }), fileSheet("zed", false)], {
            label: "가져온 출품",
            consensus: { score: 36, summary: "합의 요약 문장" },
            place: 1,
          }),
        ],
      },
      "brewer_b",
    );
    currentUser.mockResolvedValue(judge);
    const page = html(await outcome(ArchivedSessionPage({ params: Promise.resolve({ id }) })));
    const text = textOf(page);
    for (const expected of [
      "가져온 토요 플라이트",
      "가져온 기록",
      "방장: headjudge",
      "원래 아이디: brewer_b에서 내보냄",
      "1위",
      "1. 가져온 출품",
      "합의 점수 36점",
      "합의 요약 문장",
      "내 채점표",
      "zed의 채점표",
      "수정 이력",
    ]) {
      expect(text).toContain(expected);
    }
    expect(page).toContain('id="entry-1"');
    // Read-only: no forms at all.
    expect(page).not.toContain("<form");
    expect(text).toContain("기록 파일에서 가져온 읽기 전용 기록입니다.");
    expect(text).not.toContain("다른 서버에서 가져온");
  });

  describe("the archive page's critiques (#47)", () => {
    const SOURCE = "출처: BJCP 2021 Beer Style Guidelines, Copyright © 2021 Beer Judge Certification Program, Inc.";
    const BANNER = "기록 파일에서 가져온 읽기 전용 기록입니다. 내보낸 사람이 그때 볼 수 있었던 채점표와 결과, 첨삭만 들어 있습니다.";
    /** The sheet card (article) whose heading is `title`. */
    const cardOf = (page: string, title: string) => page.split("<article").slice(1).find((a) => a.includes(`>${title}</h3>`))!;
    const archivePage = async (id: string) => html(await outcome(ArchivedSessionPage({ params: Promise.resolve({ id }) })));

    it("lists each sheet's critiques read-only, mine first, with the snapshot time once and the source line", async () => {
      const id = await importOne(judge, "r1", {
        // 2026-10-01 14:30 in Seoul (before the file's exportedAt).
        critiquesAsOf: "2026-10-01T05:30:00.000Z",
        entries: [
          fileEntry(1, [
            fileSheet("judge", true, {
              critiques: [
                fileCritique("zed", false, { notes: { aroma: "향 메모", general: "ZED-ON-MINE" } }),
                fileCritique("judge", true, { notes: { general: "MY-OWN" } }),
              ],
            }),
            fileSheet("zed", false, { critiques: [fileCritique("judge", true, { notes: { general: "MINE-ON-ZED" } })] }),
            fileSheet("amy", false),
          ]),
        ],
      });
      currentUser.mockResolvedValue(judge);
      const page = await archivePage(id);
      const text = textOf(page);
      expect(text).toContain(BANNER);
      expect(text.split("첨삭은 2026-10-01 14:30 기준입니다. 같은 방을 더 나중에 내보낸 파일을 가져오면 첨삭만 새로 반영됩니다.")).toHaveLength(2);
      const mine = textOf(cardOf(page, "내 채점표"));
      expect(mine).toContain("첨삭 2개");
      // Mine first, though the file listed zed's first.
      expect(mine.indexOf("MY-OWN")).toBeLessThan(mine.indexOf("ZED-ON-MINE"));
      expect(mine).toContain("zed의 첨삭 · ");
      expect(mine).toContain("향향 메모");
      expect(textOf(cardOf(page, "zed의 채점표"))).toContain("MINE-ON-ZED");
      expect(textOf(cardOf(page, "amy의 채점표"))).toContain("첨삭이 없습니다.");
      // Read-only: no form, no sheet id, no write-a-critique summary.
      expect(page).not.toContain("<form");
      expect(page).not.toContain('name="sheetId"');
      expect(text).not.toContain("첨삭 쓰기");
      expect(text).not.toContain("아직 첨삭이 없습니다.");
      // The page shows style names: the linked source line, once (styles.md).
      expect(text.split(SOURCE)).toHaveLength(2);
      expect(page).toMatch(
        /출처: <a href="https:\/\/www\.bjcp\.org\/beer-styles\/beer-style-guidelines\/" target="_blank" rel="noopener noreferrer"[^>]*>BJCP 2021 Beer Style Guidelines<\/a>/,
      );
    });

    it("a session without critiquesAsOf (a v1 file) shows no critique block and no snapshot line, but the source line", async () => {
      const id = await importOne(judge, "v1");
      currentUser.mockResolvedValue(judge);
      const page = await archivePage(id);
      for (const title of ["내 채점표", "other의 채점표"]) expect(textOf(cardOf(page, title))).not.toContain("첨삭");
      expect(textOf(page)).not.toContain("기준입니다");
      expect(textOf(page).split(SOURCE)).toHaveLength(2);
    });

    it("a TERMINATED session says it has no critiques, and carries the source line", async () => {
      const id = await importOne(judge, "t1", { status: "TERMINATED", entries: [fileEntry(1, [fileSheet("judge", true)])] });
      currentUser.mockResolvedValue(judge);
      const text = textOf(await archivePage(id));
      expect(text).toContain("종료된 방이라 내 채점표만 있고 합의 점수와 순위, 첨삭은 없습니다.");
      expect(text).not.toContain("기준입니다");
      expect(text.split(SOURCE)).toHaveLength(2);
    });

    it("an entry that isn't FINALIZED shows no critique block, even with critiquesAsOf set", async () => {
      const id = await importOne(judge, "r2", {
        critiquesAsOf: "2026-10-01T05:30:00.000Z",
        entries: [fileEntry(1, [fileSheet("judge", true), fileSheet("zed", false)], { status: "REVEALED" })],
      });
      currentUser.mockResolvedValue(judge);
      const page = await archivePage(id);
      expect(textOf(cardOf(page, "내 채점표"))).not.toContain("첨삭");
      expect(textOf(page)).toContain("기준입니다");
    });
  });

  it("the archive page shows no 원래 아이디 label when I exported it myself", async () => {
    const id = await importOne(judge, "mine", { title: "내가 내보낸 기록" }, "judge");
    currentUser.mockResolvedValue(judge);
    const text = textOf(html(await outcome(ArchivedSessionPage({ params: Promise.resolve({ id }) }))));
    expect(text).toContain("내가 내보낸 기록");
    expect(text).not.toContain("원래 아이디");
  });
});

// #13: consensus on the entry page, ranking on the room page, and the results.
describe("consensus, ranking and results", () => {
  /** A room (head, judge) with two entries: head 26 / judge 40 on the first (spread 14), 34 / 34 on the second. */
  async function scored(status: "JUDGING" | "CLOSED" | "TERMINATED" = "JUDGING") {
    const r = await makeRoom(db, head.id, { status, judges: [judge.id], entries: 2, inviteCode: null });
    const [first, second] = await db.entry.findMany({ where: { roomId: r.id }, orderBy: { position: "asc" } });
    await makeSheet(db, first.id, head.id, { submitted: true, flavor: 6 }); // 26
    await makeSheet(db, first.id, judge.id, { submitted: true, flavor: 20 }); // 40
    await makeSheet(db, second.id, head.id, { submitted: true }); // 34
    await makeSheet(db, second.id, judge.id, { submitted: true }); // 34
    return { roomId: r.id, first: first.id, second: second.id };
  }
  const finalize = (id: string, score: number, summary: string | null = null, place: number | null = null) =>
    db.entry.update({
      where: { id },
      data: { status: "FINALIZED", consensusScore: score, consensusSummary: summary, place, finalizedAt: new Date() },
    });
  const NO_REVISE_WARNING = "점수 차가 7점을 넘습니다.";

  it("offers the head the consensus form on a revealed entry, with the judges' range and the hint", async () => {
    const { roomId, first } = await scored();
    await db.entry.update({ where: { id: first }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(head);
    const page = html(await entryPage(roomId, first));
    const text = textOf(page);
    expect(text).toContain("합의 점수 확정 (방장)");
    expect(text).toContain("심사위원 점수 범위: 26~40점");
    expect(page).toMatch(/<input\b[^>]*\bname="score"[^>]*>/);
    expect(page).toMatch(/<input\b[^>]*\bname="entryId"[^>]*\bvalue="[^"]+"/);
    expectHintOnEach(page, "summary");
    expect(text).toContain("의견을 모은 뒤 아래에서 합의 점수를 확정하세요.");
    // Still revisable, so the spread warning still suggests revising.
    expect(text).toContain(SPREAD_WARNING);
  });

  it("shows a judge no consensus form on a revealed entry", async () => {
    const { roomId, first } = await scored();
    await db.entry.update({ where: { id: first }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(judge);
    const page = html(await entryPage(roomId, first));
    expect(textOf(page)).not.toContain("합의 점수 확정");
    expect(page).not.toMatch(/name="score"/);
  });

  it("shows no consensus form in a solo room", async () => {
    const r = await makeRoom(db, head.id, { status: "JUDGING", entries: 1, inviteCode: null });
    await db.room.update({ where: { id: r.id }, data: { isSolo: true } });
    const entry = await db.entry.findFirstOrThrow({ where: { roomId: r.id } });
    await makeSheet(db, entry.id, head.id, { submitted: true });
    await db.entry.update({ where: { id: entry.id }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(head);
    expect(html(await entryPage(r.id, entry.id))).not.toMatch(/name="score"/);
  });

  it("a finalized entry shows the consensus, no form, and a spread warning without the revise advice", async () => {
    const { roomId, first } = await scored();
    await finalize(first, 33, "몰트 중심, 홉은 약함");
    for (const viewer of [head, judge]) {
      currentUser.mockResolvedValue(viewer);
      const page = html(await entryPage(roomId, first));
      const text = textOf(page);
      expect(text).toContain("합의 점수 33점");
      expect(text).toContain("몰트 중심, 홉은 약함");
      expect(text).toContain("방장이 합의 점수를 확정한 출품입니다.");
      expect(text).toContain(NO_REVISE_WARNING);
      expect(text).not.toContain("필요하면 내 채점표를");
      expect(page).not.toMatch(/name="score"/);
    }
  });

  it("a TERMINATED room shows no consensus anywhere, even for a finalized entry", async () => {
    const { roomId, first } = await scored("TERMINATED");
    await finalize(first, 33, "TERMINATED-SUMMARY", 1);
    for (const viewer of [head, judge]) {
      currentUser.mockResolvedValue(viewer);
      for (const page of [html(await entryPage(roomId, first)), html(await room(roomId))]) {
        const text = textOf(page);
        expect(text).not.toContain("합의 점수");
        expect(text).not.toContain("TERMINATED-SUMMARY");
        expect(text).not.toMatch(/\d+위/);
      }
    }
  });

  it("the room page shows each finalized entry's consensus while judging", async () => {
    const { roomId, first } = await scored();
    await finalize(first, 33, "요약 문장");
    currentUser.mockResolvedValue(judge);
    const text = textOf(html(await room(roomId)));
    expect(text).toContain("합의 점수 33점");
    expect(text).toContain("요약 문장");
    expect(text).toContain("나: 최종 40점 · 블라인드 40점");
    expect(text).toContain("head: 최종 26점 · 블라인드 26점");
  });

  it("once every entry is finalized, the head gets the ranking form in the default order", async () => {
    const { roomId, first, second } = await scored();
    // A tie at 35: position breaks it, so the first entry ranks first.
    await finalize(first, 35);
    await finalize(second, 35);
    currentUser.mockResolvedValue(head);
    const page = html(await room(roomId));
    const order = [...page.matchAll(/<input\b[^>]*\bname="order"[^>]*>/g)].map((m) => m[0].match(/value="([^"]+)"/)![1]);
    expect(order).toEqual([first, second]);
    expect(page).toMatch(/<input\b[^>]*\bname="roomId"[^>]*\bvalue="[^"]+"/);
    const text = textOf(page);
    expect(text).toContain("순위 확정하고 심사 마치기");
    expect(text).toContain("합의 점수 35점");
    expect(text).toContain("모든 출품이 확정되었습니다. 아래에서 순위를 정하고 심사를 마치세요.");

    // Highest consensus first.
    await db.entry.update({ where: { id: second }, data: { consensusScore: 40 } });
    const reordered = [...html(await room(roomId)).matchAll(/name="order"[^>]*value="([^"]+)"|value="([^"]+)"[^>]*name="order"/g)].map(
      (m) => m[1] ?? m[2],
    );
    expect(reordered).toEqual([second, first]);
  });

  it("shows no ranking form while any entry is not finalized, nor to a judge", async () => {
    const { roomId, first, second } = await scored();
    await finalize(first, 35);
    currentUser.mockResolvedValue(head);
    expect(html(await room(roomId))).not.toMatch(/name="order"/);
    await finalize(second, 30);
    currentUser.mockResolvedValue(judge);
    const page = html(await room(roomId));
    expect(page).not.toMatch(/name="order"/);
    expect(textOf(page)).toContain("모든 출품이 확정되었습니다. 방장이 순위를 정하면 심사가 끝납니다.");
  });

  it("a solo room ranks by the sheet total by default", async () => {
    const r = await makeRoom(db, head.id, { status: "JUDGING", entries: 2, inviteCode: null });
    await db.room.update({ where: { id: r.id }, data: { isSolo: true } });
    const [a, b] = await db.entry.findMany({ where: { roomId: r.id }, orderBy: { position: "asc" } });
    await makeSheet(db, a.id, head.id, { submitted: true, flavor: 6 }); // 26
    await makeSheet(db, b.id, head.id, { submitted: true, flavor: 20 }); // 40
    await db.entry.updateMany({ where: { roomId: r.id }, data: { status: "FINALIZED" } });
    currentUser.mockResolvedValue(head);
    const page = html(await room(r.id));
    const order = [...page.matchAll(/<input\b[^>]*\bname="order"[^>]*>/g)].map((m) => m[0].match(/value="([^"]+)"/)![1]);
    expect(order).toEqual([b.id, a.id]);
    expect(textOf(page)).toContain("채점 합계 40점");
    expect(textOf(page)).toContain("기본 순서는 채점 합계가 높은 순");
  });

  it("a CLOSED room lists the results by place: consensus, summary, final and blind totals, the spread", async () => {
    const { roomId, first, second } = await scored("CLOSED");
    // The judge revised 40 → 38 before finalize: final 38, blind 40.
    const judgeSheet = await db.scoresheet.findFirstOrThrow({ where: { entryId: first, participant: { userId: judge.id } } });
    await db.scoresheet.update({ where: { id: judgeSheet.id }, data: { total: 38 } });
    await finalize(first, 30, "첫 출품 요약", 2);
    await finalize(second, 36, "둘째 출품 요약", 1);
    for (const viewer of [head, judge]) {
      currentUser.mockResolvedValue(viewer);
      const page = html(await room(roomId));
      const text = textOf(page);
      expect(text).toContain("결과");
      // Place order: the second entry (1위) comes first.
      expect(text.indexOf("1위2. 출품 2")).toBeGreaterThan(-1);
      expect(text.indexOf("1위2. 출품 2")).toBeLessThan(text.indexOf("2위1. 출품 1"));
      expect(text).toContain("합의 점수 36점");
      expect(text).toContain("둘째 출품 요약");
      expect(text).toContain("합의 점수 30점");
      expect(text).toContain(viewer === judge ? "나: 최종 38점 · 블라인드 40점" : "judge: 최종 38점 · 블라인드 40점");
      expect(text).toContain("점수 차: 지금 12점 · 블라인드 제출 때 14점");
      expect(text).toContain(NO_REVISE_WARNING);
      expect(text).not.toContain("필요하면 내 채점표를");
      expect(page).not.toMatch(/name="order"/);
    }
    currentUser.mockResolvedValue(judge);
    const entryText = textOf(html(await entryPage(roomId, second)));
    expect(entryText).toContain("순위 1위");
    expect(entryText).toContain("합의 점수 36점");
  });

  it("a CLOSED solo room's entry page shows the place, with no consensus", async () => {
    const r = await makeRoom(db, head.id, { status: "CLOSED", entries: 2, inviteCode: null });
    await db.room.update({ where: { id: r.id }, data: { isSolo: true } });
    const [a, b] = await db.entry.findMany({ where: { roomId: r.id }, orderBy: { position: "asc" } });
    await makeSheet(db, a.id, head.id, { submitted: true });
    await makeSheet(db, b.id, head.id, { submitted: true });
    await db.entry.update({ where: { id: a.id }, data: { status: "FINALIZED", place: 2 } });
    await db.entry.update({ where: { id: b.id }, data: { status: "FINALIZED", place: 1 } });
    currentUser.mockResolvedValue(head);
    const text = textOf(html(await entryPage(r.id, a.id)));
    expect(text).toContain("결과순위 2위");
    expect(text).not.toContain("합의 점수");
    expect(textOf(html(await room(r.id)))).toMatch(/1위2\. 출품 2[\s\S]*2위1\. 출품 1/);
  });

  it("an entry with no consensus and no place shows no results box", async () => {
    const { roomId, first } = await scored();
    await db.entry.update({ where: { id: first }, data: { status: "REVEALED" } });
    for (const viewer of [head, judge]) {
      currentUser.mockResolvedValue(viewer);
      const page = html(await entryPage(roomId, first));
      expect(page).not.toMatch(/<h2\b[^>]*>(결과|합의)<\/h2>/);
      expect(textOf(page)).not.toMatch(/순위 \d+위/);
    }
  });

  it("a TERMINATED room gives the head no consensus form, even for a REVEALED entry", async () => {
    const { roomId, first } = await scored("TERMINATED");
    await db.entry.update({ where: { id: first }, data: { status: "REVEALED" } });
    currentUser.mockResolvedValue(head);
    const page = html(await entryPage(roomId, first));
    expect(page).not.toMatch(/name="score"/);
    expect(textOf(page)).not.toContain("합의 점수 확정");
  });
});

describe("/rooms/[roomId] invite QR (#40)", () => {
  const LAN = "http://192.168.0.23:3000";
  /** The QR paths on a page, one per QR code. */
  const qrPaths = (page: string) =>
    [...page.matchAll(/<svg\b[^>]*data-qr=""[^>]*>[\s\S]*?<path d="([^"]*)"/g)].map(([, d]) => d);
  const qrFor = (url: string) => qrSvgPath(url).d;
  /** The server-rendered text of the invite link (`InviteLink`'s <code>). */
  const inviteLinkText = (page: string) => page.match(/<code\b[^>]*>([^<]*\/join\/[^<]*)<\/code>/)?.[1];

  it("shows the head in LOBBY a QR of exactly the join URL on the request's host", async () => {
    const r = await makeRoom(db, head.id, { judges: [judge.id], inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(head);
    const page = html(await room(r.id));
    expect(qrPaths(page)).toEqual([qrFor(`${LAN}/join/ABCDE12345`)]);
    expect(inviteLinkText(page)).toBe("/join/ABCDE12345");
    expect(page).toContain('aria-label="초대 링크 QR 코드"');
    expect(page).toContain("ABCDE-12345");
  });

  it("follows x-forwarded-host and x-forwarded-proto", async () => {
    const r = await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(head);
    requestHeaders = new Headers({ host: "127.0.0.1:3000", "x-forwarded-host": "beer-mock-judge.example", "x-forwarded-proto": "https" });
    expect(qrPaths(html(await room(r.id)))).toEqual([qrFor("https://beer-mock-judge.example/join/ABCDE12345")]);
  });

  it("changes with a regenerated code and disappears when the invite is disabled", async () => {
    const r = await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(head);
    expect(qrPaths(html(await room(r.id)))).toEqual([qrFor(`${LAN}/join/ABCDE12345`)]);

    await db.room.update({ where: { id: r.id }, data: { inviteCode: "QRSTV67890" } });
    const regenerated = html(await room(r.id));
    expect(qrPaths(regenerated)).toEqual([qrFor(`${LAN}/join/QRSTV67890`)]);
    expect(regenerated).not.toContain(qrFor(`${LAN}/join/ABCDE12345`));

    await db.room.update({ where: { id: r.id }, data: { inviteCode: null } });
    const disabled = html(await room(r.id));
    expect(qrPaths(disabled)).toEqual([]);
    expect(disabled).not.toContain("data-qr");
    expect(textOf(disabled)).toContain("초대가 꺼져 있습니다.");
  });

  it("is hidden from a judge in LOBBY", async () => {
    const r = await makeRoom(db, head.id, { judges: [judge.id], inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(judge);
    const page = html(await room(r.id));
    expect(page).not.toContain("data-qr");
    expect(page).not.toContain(qrFor(`${LAN}/join/ABCDE12345`));
  });

  it.each(["JUDGING", "CLOSED", "TERMINATED"] as const)("is hidden from the head in %s, even with a stored code", async (status) => {
    const r = await makeRoom(db, head.id, { status, judges: [judge.id], entries: 1, inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(head);
    const page = html(await room(r.id));
    expect(page).not.toContain("data-qr");
    expect(page).not.toContain("ABCDE");
  });

  describe("on the hosting laptop's loopback address", () => {
    afterEach(() => vi.unstubAllEnvs());

    it.each(["localhost:3000", "127.0.0.1:3000", "[::1]:3000", "0.0.0.0:3000", "[::]:3000"])(
      "%s uses npm run host's LAN origin for the QR and the link",
      async (host) => {
        vi.stubEnv("BJCP_LAN_ORIGIN", LAN);
        const r = await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
        currentUser.mockResolvedValue(head);
        requestHeaders = new Headers({ host });
        const page = html(await room(r.id));
        expect(qrPaths(page)).toEqual([qrFor(`${LAN}/join/ABCDE12345`)]);
        // The shown (and copied) link carries the LAN origin from the server.
        expect(inviteLinkText(page)).toBe(`${LAN}/join/ABCDE12345`);
        expect(page).not.toContain("data-loopback-hint");
      },
    );

    it("shows a hint and no QR when no LAN origin is known", async () => {
      vi.stubEnv("BJCP_LAN_ORIGIN", "");
      const r = await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
      currentUser.mockResolvedValue(head);
      requestHeaders = new Headers({ host: "localhost:3000" });
      const page = html(await room(r.id));
      expect(page).not.toContain("data-qr");
      expect(page).toContain("data-loopback-hint");
      expect(textOf(page)).toContain("휴대폰에서 접속할 수 있는 주소(노트북 IP)로 이 페이지를 열어 주세요.");
      expect(page).toContain("ABCDE-12345");
    });

    it("ignores the LAN origin when the page was opened on a LAN host", async () => {
      vi.stubEnv("BJCP_LAN_ORIGIN", "http://10.9.9.9:3000");
      const r = await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
      currentUser.mockResolvedValue(head);
      const page = html(await room(r.id));
      expect(qrPaths(page)).toEqual([qrFor(`${LAN}/join/ABCDE12345`)]);
      expect(page).not.toContain("10.9.9.9");
      // Off loopback the link keeps the head's own origin, filled in by the browser.
      expect(inviteLinkText(page)).toBe("/join/ABCDE12345");
      expect(page).not.toContain("data-loopback-hint");
    });
  });

  it("is left out, with the code still shown, when the host header is unusable", async () => {
    const r = await makeRoom(db, head.id, { inviteCode: "ABCDE12345" });
    currentUser.mockResolvedValue(head);
    requestHeaders = new Headers({ host: "evil.example/path" });
    const page = html(await room(r.id));
    expect(page).not.toContain("data-qr");
    expect(page).not.toContain("data-loopback-hint");
    expect(page).toContain("ABCDE-12345");
  });
});
