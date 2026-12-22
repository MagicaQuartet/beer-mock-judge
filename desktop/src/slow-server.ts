// A start or a stop that takes long (§5): the splash's hint, and the
// questions while a start waits for its ready line or a stop for the
// server's exit. Electron-free: main.ts makes one call per event (`start`,
// the supervisor's events through `events`, `stop`), and each call pairs its
// own begin and end here, so a test pins every pairing. main.ts hands it the
// timers, the splash, the question (a message box, or the CI smoke's answer),
// the quit, the kill and the supervisor's state.
//
// Nothing here kills the server by itself. Before its ready line the server
// has no kill timer at all (the database step has no bound: README
// "Stopping"); only the user's "강제 종료" at the stop question kills it, and
// only while that stop is still under way (`ServerSupervisor.kill()` marks any
// run as stopping, so a kill of a healthy server would end it as "stopped":
// no dialog, no restart, no server).
import { SLOW_PROMPT_MS, SLOW_START_HINT_MS } from "./constants";
import type { SupervisorEvents, SupervisorState } from "./supervisor";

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

/** Every question's first button, its default, and what closing it (Esc) answers. */
export const KEEP_WAITING = 0;

export type SlowPrompt = {
  kind: "start" | "stop";
  message: string;
  detail: string;
  /** 계속 기다리기 first (`KEEP_WAITING`). */
  buttons: readonly [string, string];
  /** Enter presses 계속 기다리기, never 종료 or 강제 종료. */
  defaultId: typeof KEEP_WAITING;
  /** Esc or closing the box answers 계속 기다리기, never 종료 or 강제 종료. */
  cancelId: typeof KEEP_WAITING;
};

/** A start still waiting for its ready line: wait, or quit the app (the second button). */
export const SLOW_START_PROMPT: SlowPrompt = {
  kind: "start",
  message: "서버가 아직 준비되지 않았습니다.",
  detail: "업데이트 후 데이터를 정리하는 중일 수 있습니다. 계속 기다리거나 앱을 종료할 수 있습니다.",
  buttons: ["계속 기다리기", "종료"],
  defaultId: KEEP_WAITING,
  cancelId: KEEP_WAITING,
};

/** A stop still waiting for the server's exit: wait, or kill it now (the second button). */
export const SLOW_STOP_PROMPT: SlowPrompt = {
  kind: "stop",
  message: "서버가 아직 종료되지 않았습니다.",
  detail: "데이터를 정리하는 중일 수 있습니다. 강제로 종료하면 진행 중인 정리는 취소되고 다음 실행 때 다시 합니다.",
  buttons: ["계속 기다리기", "강제 종료"],
  defaultId: KEEP_WAITING,
  cancelId: KEEP_WAITING,
};

/** The message box main.ts shows for `prompt` (with its title): its default and cancel answer are 계속 기다리기. */
export function slowPromptBox(prompt: SlowPrompt): {
  type: "question";
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
} {
  return { type: "question", message: prompt.message, detail: prompt.detail, buttons: [...prompt.buttons], defaultId: prompt.defaultId, cancelId: prompt.cancelId };
}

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
  /** The supervisor's state (`ServerSupervisor.state`): a start's hint and question act only while `starting`, a stop's only while `stopping`. */
  serverState(): SupervisorState;
};

/**
 * The timers of one start and one stop at a time. main.ts calls:
 * - `start(begin)` as a start begins, after the splash: the hint and the
 *   question are armed, then `begin` (`supervisor.start`) runs;
 * - `events(handlers)` once, for the supervisor's events: its `ready` and
 *   `failed` (an exit nobody asked for) end the start before the handler runs;
 * - `stop(end)` as a stop is asked: the start ends, the stop's question is
 *   armed, `end` (`supervisor.stop`) runs, and when it settles the question
 *   is dropped.
 * Each question comes again `promptMs` after it was answered, while its start
 * or stop still waits (after 강제 종료 too, in case the kill didn't end it).
 * A question acts only for its own start or stop, and only while the
 * supervisor is in that phase (`starting`, `stopping`): asked or answered
 * after that, it never kills and never asks again. 종료 at the start question
 * still quits, whenever it is answered: it is the user's own quit, which stops
 * the server the normal way.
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

  /** A start: its hint and question are armed, then `begin` runs (if it throws, the start is over). */
  start(begin: () => void): void {
    this.starting();
    try {
      begin();
    } catch (error) {
      this.startEnded();
      throw error;
    }
  }

  /** The supervisor's events, with the start ended (its hint and questions dropped) before `ready` and `failed`. */
  events(handlers: SupervisorEvents): SupervisorEvents {
    return {
      ready: (ready) => {
        this.startEnded();
        handlers.ready(ready);
      },
      failed: (exit, context) => {
        this.startEnded();
        handlers.failed(exit, context);
      },
      stopped: (exit) => handlers.stopped(exit),
    };
  }

  /**
   * A stop: the start is over, and the stop asks after `promptMs`, once for
   * each stop (a second stop asked while one waits shares its question); its
   * question is dropped when `end` settles, however it settles.
   */
  async stop(end: () => Promise<void>): Promise<void> {
    const run = this.stopping();
    try {
      await end();
    } finally {
      this.stopEnded(run);
    }
  }

  private starting(): void {
    this.startEnded();
    this.startWaiting = true;
    const run = this.startRun;
    this.hintTimer = this.deps.setTimer(() => {
      this.hintTimer = null;
      if (this.startStillWaits(run)) this.deps.showHint();
    }, this.delays.hintMs);
    this.armStartPrompt(run);
  }

  /** The start is over (ready, or failed): its hint and its questions are dropped. */
  private startEnded(): void {
    this.hintTimer = this.clear(this.hintTimer);
    this.startPromptTimer = this.clear(this.startPromptTimer);
    this.startWaiting = false;
    this.startRun++;
  }

  private stopping(): number {
    this.startEnded();
    if (!this.stopWaiting) {
      this.stopWaiting = true;
      this.armStopPrompt(this.stopRun);
    }
    return this.stopRun;
  }

  /** Stop `run`'s server has exited: its question is dropped (nothing if that stop is already over). */
  private stopEnded(run: number): void {
    if (run !== this.stopRun) return;
    this.stopPromptTimer = this.clear(this.stopPromptTimer);
    this.stopWaiting = false;
    this.stopRun++;
  }

  private startStillWaits(run: number): boolean {
    return this.startWaiting && run === this.startRun && this.deps.serverState() === "starting";
  }

  private stopStillWaits(run: number): boolean {
    return this.stopWaiting && run === this.stopRun && this.deps.serverState() === "stopping";
  }

  private clear(timer: unknown): null {
    if (timer !== null) this.deps.clearTimer(timer);
    return null;
  }

  private armStartPrompt(run: number): void {
    this.startPromptTimer = this.deps.setTimer(() => {
      this.startPromptTimer = null;
      if (!this.startStillWaits(run)) return;
      void this.deps.ask(SLOW_START_PROMPT).then((answer) => {
        if (answer !== KEEP_WAITING) this.deps.quit();
        else if (this.startStillWaits(run)) this.armStartPrompt(run);
      });
    }, this.delays.promptMs);
  }

  /** Asks again `promptMs` after each answer, 강제 종료 included, until the stop ends. */
  private armStopPrompt(run: number): void {
    this.stopPromptTimer = this.deps.setTimer(() => {
      this.stopPromptTimer = null;
      if (!this.stopStillWaits(run)) return;
      void this.deps.ask(SLOW_STOP_PROMPT).then((answer) => {
        if (!this.stopStillWaits(run)) return;
        if (answer !== KEEP_WAITING) this.deps.kill();
        this.armStopPrompt(run);
      });
    }, this.delays.promptMs);
  }
}
