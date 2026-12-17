import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ConsensusState } from "@/lib/judging/consensus";

// The consensus and ranking forms in the states their actions can return.
// The *View components take the state directly, so no action has to run.

vi.mock("@/app/actions/judging", () => ({ finalizeEntry: vi.fn() }));
vi.mock("@/app/actions/rooms", () => ({ closeRoom: vi.fn() }));
const { ConsensusFormView } = await import("./consensus-form");
const { RankingFormView } = await import("./ranking-form");

const noop = () => {};
const consensus = (state: ConsensusState) =>
  renderToStaticMarkup(<ConsensusFormView entryId="e1" state={state} action={noop} pending={false} />);
const text = (html: string) => html.replace(/<[^>]*>/g, "");

describe("ConsensusFormView", () => {
  it("renders the score and summary fields with the no-personal-info hint linked to the summary", () => {
    const html = consensus({});
    const scoreTag = html.match(/<input\b[^>]*\bname="score"[^>]*>/)![0];
    expect(scoreTag).toContain('min="13"');
    expect(scoreTag).toContain('max="50"');
    const summary = html.match(/<textarea\b[^>]*\bname="summary"[^>]*>/)![0];
    const hintId = summary.match(/aria-describedby="([^"]+)"/)![1];
    expect(html).toContain(`id="${hintId}"`);
    expect(html).toMatch(new RegExp(`id="${hintId}"[^>]*>이름 등 개인정보는 적지 마세요.<`));
    expect(text(html)).toContain("합의 확정");
    expect(html).not.toMatch(/name="acknowledged"/);
    expect(html).not.toContain('role="alert"');
  });

  it("shows the soft warning, posts the acknowledgement back and keeps the typed values", () => {
    const html = consensus({
      warning: "합의 점수 45점이 심사위원 점수 범위(30~40점) 밖입니다. 이 점수로 확정하려면 한 번 더 확정을 눌러 주세요.",
      acknowledge: "45@30-40",
      values: { score: "45", summary: "요약" },
    });
    expect(text(html)).toContain("합의 점수 45점이 심사위원 점수 범위(30~40점) 밖입니다.");
    expect(html).toMatch(/<input\b[^>]*\bname="acknowledged"[^>]*\bvalue="45@30-40"|<input\b[^>]*\bvalue="45@30-40"[^>]*\bname="acknowledged"/);
    expect(html).toMatch(/<input\b[^>]*\bname="score"[^>]*\bvalue="45"/);
    expect(html).toMatch(/<textarea\b[^>]*\bname="summary"[^>]*>요약<\/textarea>/);
    expect(text(html)).toContain("이 점수로 확정");
  });

  it("announces per-field errors with the alert summary and shows each under its field", () => {
    const html = consensus({ fieldErrors: { score: "합의 점수는 13~50 사이의 정수로 입력해 주세요." }, values: { score: "9", summary: "" } });
    expect(html).toMatch(/role="alert"[^>]*>입력 내용을 확인해 주세요.</);
    const score = html.match(/<input\b[^>]*\bname="score"[^>]*>/)![0];
    expect(score).toContain('aria-invalid="true"');
    const errorId = score.match(/aria-describedby="([^"]+)"/)![1].split(" ")[0];
    expect(html).toMatch(new RegExp(`id="${errorId}"[^>]*>합의 점수는 13~50 사이의 정수로 입력해 주세요.<`));
  });

  it("shows a form-level error (stale or busy)", () => {
    expect(consensus({ error: "이미 처리되었거나 지금은 이 출품을 확정할 수 없습니다. 화면을 새로고침해 주세요." })).toMatch(
      /role="alert"[^>]*>이미 처리되었거나/,
    );
  });
});

describe("RankingFormView", () => {
  const items = [
    { id: "b", position: 2, label: "둘째", scoreText: "합의 점수 40점" },
    { id: "a", position: 1, label: "첫째", scoreText: "합의 점수 30점" },
  ];
  const ranking = (state = {}, solo = false) =>
    renderToStaticMarkup(<RankingFormView roomId="r1" items={items} solo={solo} state={state} action={noop} pending={false} />);

  it("posts the order as given (place 1 first) with the room id", () => {
    const html = ranking();
    const order = [...html.matchAll(/<input\b[^>]*\bname="order"[^>]*>/g)].map((m) => m[0].match(/value="([^"]+)"/)![1]);
    expect(order).toEqual(["b", "a"]);
    expect(html).toMatch(/<input\b[^>]*\bname="roomId"[^>]*\bvalue="r1"|<input\b[^>]*\bvalue="r1"[^>]*\bname="roomId"/);
    expect(text(html)).toContain("1위2. 둘째합의 점수 40점");
    expect(text(html)).toContain("2위1. 첫째합의 점수 30점");
    expect(text(html)).toContain("기본 순서는 합의 점수가 높은 순");
    expect(text(ranking({}, true))).toContain("기본 순서는 채점 합계가 높은 순");
  });

  it("disables moving the first entry up and the last one down", () => {
    const html = ranking();
    expect(html).toMatch(/<button\b[^>]*disabled=""[^>]*aria-label="둘째 한 칸 위로"/);
    expect(html).toMatch(/<button\b[^>]*disabled=""[^>]*aria-label="첫째 한 칸 아래로"/);
    expect(html).not.toMatch(/<button\b[^>]*disabled=""[^>]*aria-label="둘째 한 칸 아래로"/);
  });

  it("shows the action's error", () => {
    expect(ranking({ error: "순위에 방의 출품이 모두 한 번씩 들어가야 합니다." })).toMatch(/role="alert"[^>]*>순위에 방의 출품이/);
  });
});
