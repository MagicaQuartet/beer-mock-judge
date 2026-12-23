// main.ts makes one SlowServer call per event (#123), which pairs each begin
// with its end; the timers of each step, and each pairing, are checked here.
import { describe, expect, it } from "vitest";
import { SLOW_PROMPT_MS, SLOW_START_HINT_MS } from "./constants";
import {
  KEEP_WAITING,
  SLOW_START_HINT,
  SLOW_START_PROMPT,
  SLOW_STOP_PROMPT,
  type SlowPrompt,
  slowPromptBox,
  SlowServer,
  slowDelays,
  SMOKE_SLOW_DELAYS,
} from "./slow-server";
import type { SupervisorState } from "./supervisor";

type Timer = { fn: () => void; ms: number; cleared: boolean; fired: boolean };

/**
 * A SlowServer on fake timers, wired as main.ts wires it: `begin` and `end`
 * move the fake supervisor's state as `supervisor.start` and `supervisor.stop`
 * do, and the events go through `slow.events`. Each question waits for the
 * test's answer (`answer`).
 */
function setup(delays = slowDelays(null)) {
  const timers: Timer[] = [];
  const calls: string[] = [];
  const asked: Array<{ prompt: SlowPrompt; answer: (index: number) => void }> = [];
  const server = { state: "idle" as SupervisorState };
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
      serverState: () => server.state,
    },
    delays,
  );
  const events = slow.events({
    ready: () => calls.push("ready"),
    failed: () => calls.push("failed"),
    stopped: () => calls.push("stopped"),
  });
  const live = () => timers.filter((t) => !t.cleared && !t.fired);
  /** Fires the live timers of `ms`, as the clock would. */
  const fire = (ms: number) => {
    for (const timer of live().filter((t) => t.ms === ms)) {
      timer.fired = true;
      timer.fn();
    }
  };
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const answer = async (index: number) => {
    const question = asked.at(-1);
    if (!question) throw new Error("nothing asked");
    question.answer(index);
    await settle();
  };
  /** main.ts's startServer: the supervisor is starting once `begin` ran. */
  const start = () => slow.start(() => void (server.state = "starting"));
  const ready = () => {
    server.state = "ready";
    events.ready({ port: 3780, local: "http://127.0.0.1:1", sha256: "", regenerated: false } as never);
  };
  const failed = () => {
    server.state = "idle";
    events.failed({ code: 21, signal: null, killedByUs: false, beforeReady: true }, { stderrTail: "", triedPorts: [3780] });
  };
  /** main.ts's stopServer: the supervisor is stopping until the returned `exited()` (the server's exit) is called. */
  const stop = () => {
    let exited!: () => void;
    const done = slow.stop(() => {
      server.state = "stopping";
      return new Promise<void>((resolve) => (exited = resolve));
    });
    return {
      done,
      exited: async () => {
        server.state = "idle";
        exited();
        await done;
        await settle();
      },
    };
  };
  return { slow, server, timers, calls, asked, live, fire, answer, settle, start, ready, failed, stop };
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
    s.start();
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
    s.start();
    s.fire(180_000);
    await s.answer(1);
    expect(s.calls).toEqual(["quit"]);
    expect(s.live().filter((t) => t.ms === 180_000)).toEqual([]);
  });

  it("the supervisor's ready event ends the start before main.ts's handler: no hint, no question, nothing armed", async () => {
    const s = setup();
    s.start();
    s.ready();
    expect(s.calls).toEqual(["ready"]);
    expect(s.live()).toEqual([]);
    expect(s.timers.every((t) => t.cleared)).toBe(true);

    // A question already open when the ready line came: 계속 기다리기 asks no more.
    const t = setup();
    t.start();
    t.fire(20_000);
    t.fire(180_000);
    t.ready();
    await t.answer(KEEP_WAITING);
    expect(t.live()).toEqual([]);
    expect(t.calls).toEqual(["hint", "ready"]);
  });

  it("the supervisor's failed event (an exit nobody asked for) ends the start before main.ts's handler", async () => {
    const s = setup();
    s.start();
    s.failed();
    expect(s.calls).toEqual(["failed"]);
    expect(s.live()).toEqual([]);
    // 종료 at a question still open quits: it is what the question offered, and the quit stops the server the normal way.
    const t = setup();
    t.start();
    t.fire(180_000);
    t.failed();
    await t.answer(1);
    expect(t.calls).toEqual(["failed", "quit"]);
    expect(t.live()).toEqual([]);
  });

  it("a start whose begin throws is over at once", () => {
    const s = setup();
    expect(() =>
      s.slow.start(() => {
        throw new Error("The previous server has not exited yet.");
      }),
    ).toThrow("not exited");
    expect(s.live()).toEqual([]);
  });

  it("a new start drops the last one's timers and arms its own", () => {
    const s = setup();
    s.start();
    const first = [...s.live()];
    s.start();
    expect(first.every((t) => t.cleared)).toBe(true);
    expect(s.live()).toHaveLength(2);
  });

  it("a stop ends the start, and asks after 180 s; it never kills by itself, however long it waits", async () => {
    const s = setup();
    s.start();
    void s.stop();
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

  it("강제 종료 kills, and the question comes back while the stop still waits; the server's exit drops it", async () => {
    const s = setup();
    const stop = s.stop();
    s.fire(180_000);
    await s.answer(1);
    expect(s.calls).toEqual(["kill"]);
    expect(s.live().map((t) => t.ms)).toEqual([180_000]);
    await stop.exited();
    expect(s.live()).toEqual([]);
  });

  it("a stop's question is dropped when its end settles, resolved or rejected", async () => {
    const s = setup();
    const stop = s.stop();
    expect(s.live()).toHaveLength(1);
    await stop.exited();
    expect(s.live()).toEqual([]);

    const t = setup();
    await expect(t.slow.stop(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(t.live()).toEqual([]);
    // The next stop asks again: the last one ended.
    void t.stop();
    expect(t.live().map((x) => x.ms)).toEqual([180_000]);
  });

  it("a stop answer after its server exited neither kills nor asks again, nor touches the next start's or stop's server", async () => {
    const s = setup();
    const stop = s.stop();
    s.fire(180_000);
    await stop.exited();
    await s.answer(1);
    expect(s.calls).toEqual([]);
    expect(s.live()).toEqual([]);

    // A restart: the old stop's question is answered 강제 종료 while the new server starts.
    const t = setup();
    const first = t.stop();
    t.fire(180_000);
    await first.exited();
    t.start();
    await t.answer(1);
    expect(t.calls).toEqual([]);
    // Nor during the next stop, which asks its own question.
    const u = setup();
    const one = u.stop();
    u.fire(180_000);
    await one.exited();
    void u.stop();
    await u.answer(1);
    expect(u.calls).toEqual([]);
    expect(u.live().map((x) => x.ms)).toEqual([180_000]);
  });

  it("a stop's question acts only while the supervisor is stopping, even if its end never came", async () => {
    // As if main.ts's stop never settled (a dropped end): the supervisor is starting a new server.
    const s = setup();
    void s.slow.stop(() => {
      s.server.state = "stopping";
      return new Promise<void>(() => {});
    });
    s.fire(180_000);
    expect(s.asked).toHaveLength(1);
    s.server.state = "starting";
    await s.answer(1);
    expect(s.calls).toEqual([]);
    expect(s.live()).toEqual([]);
    // Nor is it asked while the server isn't stopping.
    const t = setup();
    void t.slow.stop(() => new Promise<void>(() => {}));
    t.server.state = "ready";
    t.fire(180_000);
    expect(t.asked).toEqual([]);
  });

  it("a start's hint and question act only while the supervisor is starting, even if its end never came", async () => {
    // As if the ready event never reached SlowServer: the server is ready.
    const s = setup();
    s.start();
    s.server.state = "ready";
    s.fire(20_000);
    s.fire(180_000);
    expect(s.calls).toEqual([]);
    expect(s.asked).toEqual([]);
    // A question open as the state moved on asks no more after 계속 기다리기.
    const t = setup();
    t.start();
    t.fire(180_000);
    t.server.state = "ready";
    await t.answer(KEEP_WAITING);
    t.fire(20_000);
    expect(t.live()).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it("a second stop asked while one waits shares its question, and the first end drops it", async () => {
    const s = setup();
    const first = s.stop();
    const second = s.slow.stop(() => first.done);
    expect(s.live()).toHaveLength(1);
    await first.exited();
    await second;
    expect(s.live()).toEqual([]);
    void s.stop();
    expect(s.live()).toHaveLength(1);
  });

  it("the smoke's delays drive the same steps", async () => {
    const s = setup(SMOKE_SLOW_DELAYS);
    s.start();
    s.fire(SMOKE_SLOW_DELAYS.hintMs);
    s.fire(SMOKE_SLOW_DELAYS.promptMs);
    expect(s.calls).toEqual(["hint"]);
    expect(s.asked.map((q) => q.prompt.kind)).toEqual(["start"]);
    await s.answer(KEEP_WAITING);
    void s.stop();
    s.fire(SMOKE_SLOW_DELAYS.promptMs);
    await s.answer(1);
    expect(s.calls).toEqual(["hint", "kill"]);
  });

  it("the questions' words and buttons, 계속 기다리기 first, and the default and the cancel (Esc) answer", () => {
    expect(SLOW_START_HINT).toBe("업데이트 후 데이터를 정리하는 중일 수 있습니다. 조금만 기다려 주세요.");
    expect(KEEP_WAITING).toBe(0);
    expect(SLOW_START_PROMPT.buttons).toEqual(["계속 기다리기", "종료"]);
    expect(SLOW_STOP_PROMPT.buttons).toEqual(["계속 기다리기", "강제 종료"]);
    for (const prompt of [SLOW_START_PROMPT, SLOW_STOP_PROMPT]) {
      expect(prompt.buttons[KEEP_WAITING]).toBe("계속 기다리기");
      // main.ts shows exactly this box: Enter and Esc both answer 계속 기다리기, never 종료 or 강제 종료.
      expect(slowPromptBox(prompt)).toEqual({
        type: "question",
        message: prompt.message,
        detail: prompt.detail,
        buttons: [...prompt.buttons],
        defaultId: 0,
        cancelId: 0,
      });
    }
  });
});
