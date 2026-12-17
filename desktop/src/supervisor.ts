// The server's lifecycle (§3, §5; README "Stopping", "The caller's half"):
// one entry child at a time, started, read, stopped and replaced. Electron-free:
// `main.ts` gives it a `fork`, the tests a fake child.
import { createRedactingWriter } from "@/lib/host/lan";
import type { UnaskedExit } from "./exit-dialog";
import { createLineSplitter, parseReadyLine, type Ready } from "./ready";

/** What the supervisor uses of a `ChildProcess`. */
export interface ServerChild {
  readonly pid?: number | undefined;
  readonly connected: boolean;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  disconnect(): void;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "close", listener: () => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}

export type SupervisorDeps = {
  /** Forks the entry with `PORT=port`. May throw. */
  spawn(port: number): ServerChild;
  /** Appends to the log. Child output arrives here already redacted, as whole lines. */
  log(text: string): void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** SIGKILL this long after asking a ready child to stop (`KILL_AFTER_MS`). */
  killAfterMs: number;
  /** Finish a run this long after `exit` if its pipes never close. */
  closeGraceMs?: number;
};

export type SupervisorEvents = {
  /** The current child printed a usable ready line, and no stop was asked of it. */
  ready(ready: Ready): void;
  /** The current child exited without being asked to (after any port retries). */
  failed(exit: UnaskedExit, context: { stderrTail: string; triedPorts: readonly number[] }): void;
  /** A child the shell asked to stop has exited, with whatever code: never an error. */
  stopped(exit: { code: number | null; signal: NodeJS.Signals | null; killedByUs: boolean }): void;
};

export type SupervisorState = "idle" | "starting" | "ready" | "stopping";

type Run = {
  child: ServerChild;
  port: number;
  stopRequested: boolean;
  ready: boolean;
  killedByUs: boolean;
  killTimer: unknown;
  graceTimer: unknown;
  exited: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: string;
  protocolError?: string;
  finished: boolean;
  stderrTail: string[];
  flush(): void;
  done: Promise<void>;
  resolveDone(): void;
};

const STDERR_TAIL_LINES = 12;

/**
 * Lines left out of the stderr tail that dialogs show (the log keeps them):
 * Node's PERM0001 SecurityWarning, which `--allow-addons` prints in English at
 * every start ("… could invalidate the permission model"), and Node's
 * "(Use `… --trace-warnings …`)" hint after a warning.
 */
export function isWarningNoise(line: string): boolean {
  const text = line.trimEnd();
  return /^\(node:\d+\) \[PERM0001\] /.test(text) || /^\(Use `.* --trace-warnings \.\.\.` to show where the warning was created\)$/.test(text);
}

export class ServerSupervisor {
  private run: Run | null = null;
  private ports: readonly number[] = [];
  private triedPorts: number[] = [];

  constructor(
    private readonly deps: SupervisorDeps,
    private readonly events: SupervisorEvents,
  ) {}

  get state(): SupervisorState {
    const run = this.run;
    if (!run || run.finished) return "idle";
    if (run.stopRequested) return "stopping";
    return run.ready ? "ready" : "starting";
  }

  /** The PID of the child still running, if any (for the smoke report). */
  get pid(): number | undefined {
    return this.run && !this.run.finished ? this.run.child.pid : undefined;
  }

  /**
   * Starts a child on the first of `ports`, moving to the next on exit 23
   * (`portCandidates`). Only once the previous child has exited: it keeps the
   * database open until then.
   */
  start(ports: readonly number[]): void {
    if (this.run && !this.run.finished) throw new Error("The previous server has not exited yet.");
    if (ports.length === 0) throw new Error("No port to start on.");
    this.ports = ports;
    this.triedPorts = [];
    this.spawnAt(0);
  }

  /**
   * Asks the current child to stop and resolves once it has exited, with any
   * code: `child.disconnect()` alone, and only while `child.connected`. Once
   * the child is ready, SIGKILL follows `killAfterMs` after asking; before
   * that no timer is armed (the database step has no bound), until a ready
   * line arrives, which re-arms it from that line.
   */
  stop(): Promise<void> {
    const run = this.run;
    if (!run || run.finished) return Promise.resolve();
    if (!run.stopRequested) {
      run.stopRequested = true;
      this.deps.log("서버에 종료를 요청했습니다.\n");
      if (run.child.connected) run.child.disconnect();
      if (run.ready) this.armKill(run);
    }
    return run.done;
  }

  /** SIGKILL now: only the user's choice at the slow-stop prompt, never automatic before ready. */
  kill(): void {
    const run = this.run;
    if (!run || run.finished || run.exited) return;
    run.stopRequested = true;
    run.killedByUs = true;
    this.deps.log("서버를 강제로 종료합니다.\n");
    run.child.kill("SIGKILL");
  }

  private spawnAt(index: number): void {
    const port = this.ports[index];
    this.triedPorts.push(port);
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => (resolveDone = resolve));
    let child: ServerChild;
    try {
      child = this.deps.spawn(port);
    } catch (error) {
      const run = this.newRun(null, port, done, resolveDone);
      run.spawnError = error instanceof Error ? error.message : String(error);
      this.finish(run);
      return;
    }
    const run = this.newRun(child, port, done, resolveDone);
    this.deps.log(`서버를 시작합니다 (PORT ${port}, PID ${child.pid ?? "?"}).\n`);
    const lines = createLineSplitter((line) => this.onStdoutLine(run, line));
    const out = createRedactingWriter((text) => {
      this.deps.log(text);
      lines.push(text);
    });
    const err = createRedactingWriter((text) => {
      this.deps.log(text);
      run.stderrTail.push(...text.split("\n").filter((line) => line.trim() !== "" && !isWarningNoise(line)));
      run.stderrTail.splice(0, Math.max(0, run.stderrTail.length - STDERR_TAIL_LINES));
    });
    run.flush = () => {
      out.end();
      err.end();
      lines.end();
    };
    // Read both pipes until they close: on Windows a pipe nobody reads blocks
    // the entry's writes, and with them its stop.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => out.push(chunk));
    child.stderr?.on("data", (chunk: string) => err.push(chunk));
    child.on("error", (error) => {
      // `fork` failed (no PID), or a late `disconnect()` raced the channel's
      // close (ERR_IPC_DISCONNECTED): log it; the exit decides the rest.
      this.deps.log(`서버 프로세스 오류: ${error.message}\n`);
      if (child.pid === undefined && !run.exited) {
        run.spawnError = error.message;
        this.armGrace(run);
      }
    });
    child.on("exit", (code, signal) => {
      run.exited = true;
      run.code = code;
      run.signal = signal;
      this.deps.log(`서버가 종료되었습니다 (${signal ?? `코드 ${code}`}).\n`);
      this.clearKill(run);
      this.armGrace(run);
    });
    child.on("close", () => this.finish(run));
  }

  private newRun(child: ServerChild | null, port: number, done: Promise<void>, resolveDone: () => void): Run {
    const run: Run = {
      child: child ?? ({ connected: false, stdout: null, stderr: null } as unknown as ServerChild),
      port,
      stopRequested: false,
      ready: false,
      killedByUs: false,
      killTimer: null,
      graceTimer: null,
      exited: child === null,
      code: null,
      signal: null,
      finished: false,
      stderrTail: [],
      flush: () => {},
      done,
      resolveDone,
    };
    this.run = run;
    return run;
  }

  private onStdoutLine(run: Run, line: string): void {
    const parsed = parseReadyLine(line, run.port);
    if (parsed === null) return;
    if (run.stopRequested || run !== this.run) {
      // A ready line after asking: the stop runs as soon as it is out, and
      // the server it names closes at once. Never load it; the 15 s count
      // from this line.
      if (parsed.kind === "ready" && !run.ready) {
        run.ready = true;
        this.armKill(run);
      }
      return;
    }
    if (parsed.kind === "invalid") {
      run.protocolError = `ready line: ${parsed.reason}`;
      this.deps.log(`서버의 준비 알림을 읽지 못해 서버를 중지합니다 (${parsed.reason}).\n`);
      run.ready = true;
      this.stopInvalid(run);
      return;
    }
    run.ready = true;
    this.events.ready(parsed.ready);
  }

  /** Stops a child whose ready line was unusable; its exit is then reported as a failure, not a stop. */
  private stopInvalid(run: Run): void {
    run.stopRequested = true;
    if (run.child.connected) run.child.disconnect();
    this.armKill(run);
  }

  private armKill(run: Run): void {
    this.clearKill(run);
    run.killTimer = this.deps.setTimer(() => {
      run.killTimer = null;
      if (run.exited) return;
      run.killedByUs = true;
      this.deps.log("서버가 제때 종료되지 않아 강제로 종료합니다.\n");
      run.child.kill("SIGKILL");
    }, this.deps.killAfterMs);
  }

  private clearKill(run: Run): void {
    if (run.killTimer !== null) this.deps.clearTimer(run.killTimer);
    run.killTimer = null;
  }

  private armGrace(run: Run): void {
    if (run.graceTimer !== null || run.finished) return;
    run.graceTimer = this.deps.setTimer(() => this.finish(run), this.deps.closeGraceMs ?? 2_000);
  }

  private finish(run: Run): void {
    if (run.finished) return;
    run.finished = true;
    this.clearKill(run);
    if (run.graceTimer !== null) this.deps.clearTimer(run.graceTimer);
    run.graceTimer = null;
    run.flush();
    run.resolveDone();
    if (run !== this.run) return;
    if (run.protocolError !== undefined) {
      this.events.failed(this.unasked(run), { stderrTail: run.stderrTail.join("\n"), triedPorts: [...this.triedPorts] });
      return;
    }
    if (run.stopRequested) {
      this.events.stopped({ code: run.code, signal: run.signal, killedByUs: run.killedByUs });
      return;
    }
    if (run.code === 23 && run.spawnError === undefined && this.triedPorts.length < this.ports.length) {
      this.deps.log(`PORT ${run.port}을(를) 다른 프로그램이 쓰고 있어 다음 포트로 시작합니다.\n`);
      this.spawnAt(this.triedPorts.length);
      return;
    }
    this.events.failed(this.unasked(run), { stderrTail: run.stderrTail.join("\n"), triedPorts: [...this.triedPorts] });
  }

  private unasked(run: Run): UnaskedExit {
    return {
      code: run.code,
      signal: run.signal,
      killedByUs: run.killedByUs,
      beforeReady: !run.ready,
      ...(run.spawnError !== undefined ? { spawnError: run.spawnError } : {}),
      ...(run.protocolError !== undefined ? { protocolError: run.protocolError } : {}),
    };
  }
}
