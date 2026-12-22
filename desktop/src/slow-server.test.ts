// main.ts calls one SlowServer method per event (#123); the timers of each step are checked here.
import { describe, expect, it } from "vitest";
import { SLOW_PROMPT_MS, SLOW_START_HINT_MS } from "./constants";
import {
  KEEP_WAITING,
  SLOW_START_HINT,
  SLOW_START_PROMPT,
  SLOW_STOP_PROMPT,
  type SlowPrompt,
  SlowServer,
  slowDelays,
  SMOKE_SLOW_DELAYS,
} from "./slow-server";

type Timer = { fn: () => void; ms: number; cleared: boolean; fired: boolean };

/** A SlowServer on fake timers; each question waits for the test's answer (`answer`). */
function setup(delays = slowDelays(null)) {
  const timers: Timer[] = [];
  const calls: string[] = [];
  const asked: Array<{ prompt: SlowPrompt; answer: (index: number) => void }> = [];
  const slow = new SlowServer(
    {
      setTimer: (fn, ms) => {
        const timer = { fn, ms, cleared: false, fired: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (handle) => void ((handle as Timer).cleared = true),
      showHint: () => calls.push("hint"),
      ask: (prompt) => new Promise<number>((resolve) => asked.push({ prompt, answer: resolve })),
      quit: () => calls.push("quit"),
      kill: () => calls.push("kill"),
    },
    delays,
  );
  const live = () => timers.filter((t) => !t.cleared && !t.fired);
  /** Fires the live timers of `ms`, as the clock would. */
  const fire = (ms: number) => {
    for (const timer of live().filter((t) => t.ms === ms)) {
      timer.fired = true;
      timer.fn();
    }
  };
  const answer = async (index: number) => {
    const question = asked.at(-1);
    if (!question) throw new Error("nothing asked");
    question.answer(index);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { slow, timers, calls, asked, live, fire, answer };
}

describe("SlowServer: the slow start and stop (#123)", () => {
  it("main.ts's delays: the §5 values without a smoke folder, shorter ones with one", () => {
    expect(SLOW_START_HINT_MS).toBe(20_000);
    expect(SLOW_PROMPT_MS).toBe(180_000);
    expect(slowDelays(null)).toEqual({ hintMs: 20_000, promptMs: 180_000 });
    expect(slowDelays("/tmp/smoke")).toEqual(SMOKE_SLOW_DELAYS);
    expect(SMOKE_SLOW_DELAYS.hintMs).toBeLessThan(SMOKE_SLOW_DELAYS.promptMs);
    expect(SMOKE_SLOW_DELAYS.promptMs).toBeLessThan(20_000);
  });

  it("a start shows the hint after 20 s and asks after 180 s; 계속 기다리기 asks again 180 s after the answer", async () => {
    const s = setup();
    s.slow.starting();
    expect(s.live().map((t) => t.ms).sort((a, b) => a - b)).toEqual([20_000, 180_000]);
    s.fire(20_000);
    expect(s.calls).toEqual(["hint"]);
    s.fire(180_000);
    expect(s.asked.map((q) => q.prompt)).toEqual([SLOW_START_PROMPT]);
    // Nothing more is armed while the question is open.
    expect(s.live()).toEqual([]);
    await s.answer(KEEP_WAITING);
    expect(s.live().map((t) => t.ms)).toEqual([180_000]);
    s.fire(180_000);
    expect(s.asked).toHaveLength(2);
    await s.answer(KEEP_WAITING);
    expect(s.calls).toEqual(["hint"]);
  });

  it("종료 at the start question quits and asks no more", async () => {
    const s = setup();
    s.slow.starting();
    s.fire(180_000);
    await s.answer(1);
    expect(s.calls).toEqual(["quit"]);
    expect(s.live().filter((t) => t.ms === 180_000)).toEqual([]);
  });

  it("the ready line or the start's failure clears the hint and the question; an answer after it doesn't ask again", async () => {
    const s = setup();
    s.slow.starting();
    s.slow.startEnded();
    expect(s.live()).toEqual([]);
    expect(s.timers.every((t) => t.cleared)).toBe(true);

    const t = setup();
    t.slow.starting();
    t.fire(20_000);
    t.fire(180_000);
    t.slow.startEnded();
    await t.answer(KEEP_WAITING);
    expect(t.live()).toEqual([]);
    // 종료 still quits: it is what the question offered.
    t.slow.starting();
    t.fire(180_000);
    t.slow.startEnded();
    await t.answer(1);
    expect(t.calls).toEqual(["hint", "quit"]);
  });

  it("a new start drops the last one's timers and arms its own", () => {
    const s = setup();
    s.slow.starting();
    const first = [...s.live()];
    s.slow.starting();
    expect(first.every((t) => t.cleared)).toBe(true);
    expect(s.live()).toHaveLength(2);
  });

  it("a stop ends the start, and asks after 180 s; it never kills by itself, however long it waits", async () => {
    const s = setup();
    s.slow.starting();
    s.slow.stopping();
    expect(s.timers.filter((t) => t.ms === 20_000).every((t) => t.cleared)).toBe(true);
    expect(s.live().map((t) => t.ms)).toEqual([180_000]);
    // Unanswered, nothing happens: no kill, no other question.
    s.fire(180_000);
    expect(s.asked.map((q) => q.prompt)).toEqual([SLOW_STOP_PROMPT]);
    expect(s.live()).toEqual([]);
    for (let i = 0; i < 3; i++) {
      await s.answer(KEEP_WAITING);
      expect(s.live().map((t) => t.ms)).toEqual([180_000]);
      s.fire(180_000);
    }
    expect(s.asked).toHaveLength(4);
    expect(s.calls).toEqual([]);
  });

  it("강제 종료 kills, and the question comes back while the stop still waits", async () => {
    const s = setup();
    s.slow.stopping();
    s.fire(180_000);
    await s.answer(1);
    expect(s.calls).toEqual(["kill"]);
    expect(s.live().map((t) => t.ms)).toEqual([180_000]);
    s.slow.stopEnded();
    expect(s.live()).toEqual([]);
  });

  it("the server's exit clears the stop's question; an answer after it neither kills nor asks again", async () => {
    const s = setup();
    s.slow.stopping();
    s.slow.stopEnded();
    expect(s.live()).toEqual([]);

    const t = setup();
    t.slow.stopping();
    t.fire(180_000);
    t.slow.stopEnded();
    await t.answer(1);
    expect(t.calls).toEqual([]);
    expect(t.live()).toEqual([]);
    // Nor does it touch the next stop's server.
    t.slow.stopping();
    t.fire(180_000);
    t.slow.stopEnded();
    t.slow.stopping();
    await t.answer(1);
    expect(t.calls).toEqual([]);
    expect(t.live().map((x) => x.ms)).toEqual([180_000]);
  });

  it("a second stop asked while one waits shares its question", () => {
    const s = setup();
    s.slow.stopping();
    s.slow.stopping();
    expect(s.live()).toHaveLength(1);
  });

  it("the smoke's delays drive the same steps", async () => {
    const s = setup(SMOKE_SLOW_DELAYS);
    s.slow.starting();
    s.fire(SMOKE_SLOW_DELAYS.hintMs);
    s.fire(SMOKE_SLOW_DELAYS.promptMs);
    expect(s.calls).toEqual(["hint"]);
    expect(s.asked.map((q) => q.prompt.kind)).toEqual(["start"]);
    await s.answer(KEEP_WAITING);
    s.slow.stopping();
    s.fire(SMOKE_SLOW_DELAYS.promptMs);
    await s.answer(1);
    expect(s.calls).toEqual(["hint", "kill"]);
  });

  it("the questions' words and buttons, 계속 기다리기 first", () => {
    expect(SLOW_START_HINT).toBe("업데이트 후 데이터를 정리하는 중일 수 있습니다. 조금만 기다려 주세요.");
    expect(KEEP_WAITING).toBe(0);
    expect(SLOW_START_PROMPT.buttons).toEqual(["계속 기다리기", "종료"]);
    expect(SLOW_STOP_PROMPT.buttons).toEqual(["계속 기다리기", "강제 종료"]);
  });
});
