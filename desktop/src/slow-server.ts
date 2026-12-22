// A start or a stop that takes long (§5): the splash's hint, and the
// questions while a start waits for its ready line or a stop for the
// server's exit. Electron-free: main.ts calls one `SlowServer` method per
// event, as with `WindowPages`, and hands it the timers, the splash, the
// question (a message box, or the CI smoke's answer), the quit and the kill,
// so each step's timers are unit-tested here.
//
// Nothing here kills the server by itself. Before its ready line the server
// has no kill timer at all (the database step has no bound: README
// "Stopping"); only the user's "강제 종료" at the stop question kills it.
import { SLOW_PROMPT_MS, SLOW_START_HINT_MS } from "./constants";

export type SlowDelays = {
  /** The splash adds `SLOW_START_HINT` this long after a start began. */
  hintMs: number;
  /** A start or a stop still waiting this long asks; 계속 기다리기 asks again this long after the answer. */
  promptMs: number;
};

/**
 * Shorter delays for the CI smoke, which pauses a server and waits for each
 * step: never used without `BEER_MOCK_JUDGE_SMOKE_DIR` (`slowDelays`).
 */
export const SMOKE_SLOW_DELAYS: SlowDelays = { hintMs: 2_000, promptMs: 5_000 };

/**
 * The delays main.ts passes, from its smoke folder (`smokeDirFrom`): the §5
 * values (`SLOW_START_HINT_MS`, `SLOW_PROMPT_MS`) without one, the smoke's
 * shorter ones with one.
 */
export function slowDelays(smokeDir: string | null): SlowDelays {
  return smokeDir === null ? { hintMs: SLOW_START_HINT_MS, promptMs: SLOW_PROMPT_MS } : SMOKE_SLOW_DELAYS;
}

/** The splash's second line once a start has waited `hintMs`. */
export const SLOW_START_HINT = "업데이트 후 데이터를 정리하는 중일 수 있습니다. 조금만 기다려 주세요.";

export type SlowPrompt = {
  kind: "start" | "stop";
  message: string;
  detail: string;
  /** 계속 기다리기 first, the default and the cancel answer (`KEEP_WAITING`). */
  buttons: readonly [string, string];
};

/** Every question's first button, its default, and what closing it answers. */
export const KEEP_WAITING = 0;

/** A start still waiting for its ready line: wait, or quit the app (the second button). */
export const SLOW_START_PROMPT: SlowPrompt = {
  kind: "start",
  message: "서버가 아직 준비되지 않았습니다.",
  detail: "업데이트 후 데이터를 정리하는 중일 수 있습니다. 계속 기다리거나 앱을 종료할 수 있습니다.",
  buttons: ["계속 기다리기", "종료"],
};

/** A stop still waiting for the server's exit: wait, or kill it now (the second button). */
export const SLOW_STOP_PROMPT: SlowPrompt = {
  kind: "stop",
  message: "서버가 아직 종료되지 않았습니다.",
  detail: "데이터를 정리하는 중일 수 있습니다. 강제로 종료하면 진행 중인 정리는 취소되고 다음 실행 때 다시 합니다.",
  buttons: ["계속 기다리기", "강제 종료"],
};

export type SlowServerDeps = {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Shows the splash with `SLOW_START_HINT`. */
  showHint(): void;
  /** Asks `prompt`; resolves with the index of the button chosen. */
  ask(prompt: SlowPrompt): Promise<number>;
  /** 종료 at the start question. */
  quit(): void;
  /** 강제 종료 at the stop question: SIGKILL the server now (`ServerSupervisor.kill`). */
  kill(): void;
};

/**
 * The timers of one start and one stop at a time. main.ts calls:
 * - `starting()` as a start begins, after the splash;
 * - `startEnded()` on the ready line and on the start's failure (an exit
 *   nobody asked for);
 * - `stopping()` as a stop is asked (it ends the start first);
 * - `stopEnded()` once that stop's server has exited.
 * Each question comes again `promptMs` after it was answered, while its start
 * or stop still waits (after 강제 종료 too, in case the kill didn't end it).
 * A question answered after its start or stop ended does nothing but 종료 at
 * the start question, which quits whenever it is answered: never a kill,
 * never another question.
 */
export class SlowServer {
  private hintTimer: unknown = null;
  private startPromptTimer: unknown = null;
  private stopPromptTimer: unknown = null;
  /** Bumped as each start and each stop ends, so an answer can tell whether its own is over. */
  private startRun = 0;
  private startWaiting = false;
  private stopRun = 0;
  private stopWaiting = false;

  constructor(
    private readonly deps: SlowServerDeps,
    private readonly delays: SlowDelays,
  ) {}

  starting(): void {
    this.startEnded();
    this.startWaiting = true;
    const run = this.startRun;
    this.hintTimer = this.deps.setTimer(() => {
      this.hintTimer = null;
      if (this.startWaiting && run === this.startRun) this.deps.showHint();
    }, this.delays.hintMs);
    this.armStartPrompt(run);
  }

  /** The start is over (ready, or failed): its hint and its questions are dropped. */
  startEnded(): void {
    this.hintTimer = this.clear(this.hintTimer);
    this.startPromptTimer = this.clear(this.startPromptTimer);
    this.startWaiting = false;
    this.startRun++;
  }

  /** A stop was asked: the start is over, and the stop asks after `promptMs`, once for each stop. */
  stopping(): void {
    this.startEnded();
    if (this.stopWaiting) return;
    this.stopWaiting = true;
    this.armStopPrompt(this.stopRun);
  }

  /** The stop's server has exited: its question is dropped. */
  stopEnded(): void {
    this.stopPromptTimer = this.clear(this.stopPromptTimer);
    this.stopWaiting = false;
    this.stopRun++;
  }

  private clear(timer: unknown): null {
    if (timer !== null) this.deps.clearTimer(timer);
    return null;
  }

  private armStartPrompt(run: number): void {
    this.startPromptTimer = this.deps.setTimer(() => {
      this.startPromptTimer = null;
      if (!this.startWaiting || run !== this.startRun) return;
      void this.deps.ask(SLOW_START_PROMPT).then((answer) => {
        if (answer !== KEEP_WAITING) this.deps.quit();
        else if (this.startWaiting && run === this.startRun) this.armStartPrompt(run);
      });
    }, this.delays.promptMs);
  }

  /** Asks again `promptMs` after each answer, 강제 종료 included, until the stop ends. */
  private armStopPrompt(run: number): void {
    this.stopPromptTimer = this.deps.setTimer(() => {
      this.stopPromptTimer = null;
      if (!this.stopWaiting || run !== this.stopRun) return;
      void this.deps.ask(SLOW_STOP_PROMPT).then((answer) => {
        if (!this.stopWaiting || run !== this.stopRun) return;
        if (answer !== KEEP_WAITING) this.deps.kill();
        this.armStopPrompt(run);
      });
    }, this.delays.promptMs);
  }
}
