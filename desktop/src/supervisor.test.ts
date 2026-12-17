import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it } from "vitest";
import { READY_LINE_PREFIX } from "./constants";
import type { UnaskedExit } from "./exit-dialog";
import type { Ready } from "./ready";
import { type ServerChild, ServerSupervisor } from "./supervisor";

const SHA = Array.from({ length: 32 }, () => "AB").join(":");
const readyLine = (port: number, local = 53412) =>
  `${READY_LINE_PREFIX}${JSON.stringify({ address: "127.0.0.1", port, local: `http://127.0.0.1:${local}`, tls: { sha256: SHA, regenerated: false } })}\n`;

/** A fake `ChildProcess`: pipes, an IPC flag, and the events Node emits. */
class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  connected = true;
  disconnects = 0;
  kills: string[] = [];
  constructor(
    public port: number,
    public pid: number | undefined = 1000 + port,
  ) {
    super();
  }
  disconnect() {
    if (!this.connected) throw new Error("ERR_IPC_DISCONNECTED: disconnect() on a closed channel");
    this.connected = false;
    this.disconnects++;
  }
  kill(signal?: NodeJS.Signals) {
    this.kills.push(signal ?? "SIGTERM");
    return true;
  }
  /** What Node emits when the child ends: the channel closes, `exit`, then `close` once the pipes end. */
  async end(code: number | null, signal: NodeJS.Signals | null = null) {
    this.connected = false;
    this.emit("exit", code, signal);
    this.stdout.end();
    this.stderr.end();
    await flush();
    this.emit("close", code, signal);
  }
  async print(text: string, stream: "stdout" | "stderr" = "stdout") {
    this[stream].write(text);
    await flush();
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

type Timer = { fn: () => void; ms: number; cleared: boolean };

function setup() {
  const children: FakeChild[] = [];
  const timers: Timer[] = [];
  const logs: string[] = [];
  const events = { ready: [] as Ready[], failed: [] as Array<{ exit: UnaskedExit; stderrTail: string; triedPorts: readonly number[] }>, stopped: [] as unknown[] };
  const supervisor = new ServerSupervisor(
    {
      spawn(port) {
        const child = new FakeChild(port);
        children.push(child);
        return child as unknown as ServerChild;
      },
      log: (text) => logs.push(text),
      setTimer: (fn, ms) => {
        const timer = { fn, ms, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (handle) => {
        (handle as Timer).cleared = true;
      },
      killAfterMs: 15_000,
    },
    {
      ready: (ready) => events.ready.push(ready),
      failed: (exit, context) => events.failed.push({ exit, ...context }),
      stopped: (exit) => events.stopped.push(exit),
    },
  );
  const live = (ms: number) => timers.filter((t) => !t.cleared && t.ms === ms);
  return { supervisor, children, timers, logs, events, live };
}

const PORTS = [20000, 20001, 20002];

describe("ServerSupervisor", () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => {
    s = setup();
  });

  it("reports the ready line of the child it started, and reads both pipes into the log, redacted", async () => {
    s.supervisor.start(PORTS);
    expect(s.supervisor.state).toBe("starting");
    const child = s.children[0];
    expect(child.port).toBe(20000);
    await child.print("GET /join/SECRETCODE 200\n");
    await child.print("오류 /join/OTHERCODE\n", "stderr");
    await child.print(readyLine(20000).slice(0, 25));
    expect(s.events.ready).toEqual([]);
    await child.print(readyLine(20000).slice(25));
    expect(s.events.ready).toEqual([{ port: 20000, local: "http://127.0.0.1:53412", sha256: SHA, regenerated: false }]);
    expect(s.supervisor.state).toBe("ready");
    const log = s.logs.join("");
    expect(log).not.toContain("SECRETCODE");
    expect(log).not.toContain("OTHERCODE");
    expect(log).toContain("/join/");
  });

  it("stops a ready child with disconnect() alone, arms SIGKILL 15 s after asking, and reports the exit as a stop", async () => {
    s.supervisor.start(PORTS);
    const child = s.children[0];
    await child.print(readyLine(20000));
    const stopped = s.supervisor.stop();
    expect(s.supervisor.state).toBe("stopping");
    expect(child.disconnects).toBe(1);
    expect(child.kills).toEqual([]);
    expect(s.live(15_000)).toHaveLength(1);
    // A second request changes nothing.
    void s.supervisor.stop();
    expect(child.disconnects).toBe(1);
    await child.end(0);
    await stopped;
    expect(s.live(15_000)).toHaveLength(0);
    expect(s.events.stopped).toEqual([{ code: 0, signal: null, killedByUs: false }]);
    expect(s.events.failed).toEqual([]);
    expect(s.supervisor.state).toBe("idle");
  });

  it("sends SIGKILL when the 15 s run out, and still reports a stop", async () => {
    s.supervisor.start(PORTS);
    const child = s.children[0];
    await child.print(readyLine(20000));
    const stopped = s.supervisor.stop();
    s.live(15_000)[0].fn();
    expect(child.kills).toEqual(["SIGKILL"]);
    await child.end(null, "SIGKILL");
    await stopped;
    expect(s.events.stopped).toEqual([{ code: null, signal: "SIGKILL", killedByUs: true }]);
    expect(s.events.failed).toEqual([]);
  });

  it("arms no timer for a stop before the ready line, then 15 s from a ready line that comes after asking, which it ignores", async () => {
    s.supervisor.start(PORTS);
    const child = s.children[0];
    const stopped = s.supervisor.stop();
    expect(child.disconnects).toBe(1);
    expect(s.live(15_000)).toHaveLength(0);
    await child.print(readyLine(20000));
    expect(s.events.ready).toEqual([]);
    expect(s.live(15_000)).toHaveLength(1);
    await child.end(0);
    await stopped;
    expect(s.events.stopped).toHaveLength(1);
  });

  it("never calls disconnect() on a closed channel, and treats any exit after asking as the end of the stop", async () => {
    for (const [code, signal] of [
      [0, null],
      [20, null],
      [21, null],
      [22, null],
      [23, null],
      [24, null],
      [1, null],
      [null, "SIGTERM"],
    ] as Array<[number | null, NodeJS.Signals | null]>) {
      const t = setup();
      t.supervisor.start(PORTS);
      const child = t.children[0];
      child.connected = false;
      const stopped = t.supervisor.stop();
      expect(child.disconnects).toBe(0);
      await child.end(code, signal);
      await stopped;
      expect(t.events.failed).toEqual([]);
      expect(t.events.stopped).toEqual([{ code, signal, killedByUs: false }]);
      expect(t.children).toHaveLength(1);
    }
  });

  it("tries the next port on exit 23, only after the old child has exited", async () => {
    s.supervisor.start(PORTS);
    await s.children[0].print("PORT 사용 중\n", "stderr");
    s.children[0].emit("exit", 23, null);
    expect(s.children).toHaveLength(1);
    s.children[0].stdout.end();
    s.children[0].stderr.end();
    await flush();
    s.children[0].emit("close");
    expect(s.children.map((c) => c.port)).toEqual([20000, 20001]);
    await s.children[1].print(readyLine(20001));
    expect(s.events.ready.map((r) => r.port)).toEqual([20001]);
    expect(s.events.failed).toEqual([]);
  });

  it("reports exit 23 once every port is taken", async () => {
    s.supervisor.start(PORTS);
    for (let i = 0; i < PORTS.length; i++) await s.children[i].end(23);
    expect(s.children).toHaveLength(3);
    expect(s.events.failed).toHaveLength(1);
    expect(s.events.failed[0].exit.code).toBe(23);
    expect(s.events.failed[0].triedPorts).toEqual(PORTS);
  });

  it("starts again from the first port after a restart", async () => {
    s.supervisor.start(PORTS);
    await s.children[0].end(23);
    await s.children[1].print(readyLine(20001));
    const stopped = s.supervisor.stop();
    await s.children[1].end(0);
    await stopped;
    s.supervisor.start(PORTS);
    expect(s.children[2].port).toBe(20000);
  });

  it("reports a crash after ready with its code, and one before ready as such", async () => {
    s.supervisor.start(PORTS);
    await s.children[0].print(readyLine(20000));
    await s.children[0].print("크래시\n", "stderr");
    await s.children[0].end(1);
    expect(s.events.failed).toEqual([
      { exit: { code: 1, signal: null, killedByUs: false, beforeReady: false }, stderrTail: "크래시", triedPorts: [20000] },
    ]);
    s.supervisor.start(PORTS);
    await s.children[1].end(21);
    expect(s.events.failed[1].exit).toEqual({ code: 21, signal: null, killedByUs: false, beforeReady: true });
  });

  it("leaves Node's PERM0001 warning and its trace hint out of the dialog's stderr tail, and keeps them in the log", async () => {
    const warning = "(node:4242) [PERM0001] SecurityWarning: The flag --allow-addons must be used with extreme caution. It could invalidate the permission model.";
    const hint = "(Use `맥주 모의 심사 Helper --trace-warnings ...` to show where the warning was created)";
    s.supervisor.start(PORTS);
    await s.children[0].print(`${warning}\n`, "stderr");
    await s.children[0].print(`${hint}\r\n데이터 폴더를 열 수 없습니다.\n`, "stderr");
    await s.children[0].end(21);
    expect(s.events.failed[0].stderrTail).toBe("데이터 폴더를 열 수 없습니다.");
    expect(s.logs.join("")).toContain(warning);
    expect(s.logs.join("")).toContain(hint);
  });

  it("keeps other warnings in the stderr tail", async () => {
    s.supervisor.start(PORTS);
    await s.children[0].print("(node:4242) [DEP0040] DeprecationWarning: The punycode module is deprecated.\n", "stderr");
    await s.children[0].end(1);
    expect(s.events.failed[0].stderrTail).toContain("[DEP0040]");
  });

  it("tells a SIGKILL it didn't send from its own", async () => {
    s.supervisor.start(PORTS);
    await s.children[0].print(readyLine(20000));
    await s.children[0].end(null, "SIGKILL");
    expect(s.events.failed[0].exit).toMatchObject({ signal: "SIGKILL", killedByUs: false });
  });

  it("kills only on request before ready, and reports that as a stop", async () => {
    s.supervisor.start(PORTS);
    const stopped = s.supervisor.stop();
    s.supervisor.kill();
    expect(s.children[0].kills).toEqual(["SIGKILL"]);
    await s.children[0].end(null, "SIGKILL");
    await stopped;
    expect(s.events.stopped).toEqual([{ code: null, signal: "SIGKILL", killedByUs: true }]);
  });

  it("refuses to start while the previous child hasn't exited", async () => {
    s.supervisor.start(PORTS);
    await s.children[0].print(readyLine(20000));
    void s.supervisor.stop();
    expect(() => s.supervisor.start(PORTS)).toThrow("has not exited");
    expect(s.children).toHaveLength(1);
  });

  it("takes readiness only from the new child after a restart", async () => {
    s.supervisor.start(PORTS);
    const old = s.children[0];
    await old.print(readyLine(20000, 50000));
    const stopped = s.supervisor.stop();
    await old.end(0);
    await stopped;
    s.supervisor.start(PORTS);
    // The old child's leftover output can't make the new one ready.
    old.emit("exit", 0, null);
    await s.children[1].print(readyLine(20000, 50001));
    expect(s.events.ready.map((r) => r.local)).toEqual(["http://127.0.0.1:50000", "http://127.0.0.1:50001"]);
  });

  it("stops a child whose ready line it can't use, and reports a failure, not a stop", async () => {
    s.supervisor.start(PORTS);
    await s.children[0].print(`${READY_LINE_PREFIX}{"port":20000}\n`);
    expect(s.events.ready).toEqual([]);
    expect(s.children[0].disconnects).toBe(1);
    await s.children[0].end(0);
    expect(s.events.stopped).toEqual([]);
    expect(s.events.failed[0].exit).toMatchObject({ protocolError: "ready line: local" });
  });

  it("reports a fork that throws as a spawn error", () => {
    const t = setup();
    const failing = new ServerSupervisor(
      { spawn: () => { throw new Error("ENOENT"); }, log: () => {}, setTimer: () => null, clearTimer: () => {}, killAfterMs: 15_000 },
      { ready: () => {}, failed: (exit) => t.events.failed.push({ exit, stderrTail: "", triedPorts: [] }), stopped: () => {} },
    );
    failing.start(PORTS);
    expect(t.events.failed[0].exit).toMatchObject({ spawnError: "ENOENT" });
    expect(failing.state).toBe("idle");
  });

  it("finishes a run whose pipes never close, after the grace period", async () => {
    s.supervisor.start(PORTS);
    s.children[0].emit("exit", 1, null);
    expect(s.events.failed).toEqual([]);
    s.live(2_000)[0].fn();
    expect(s.events.failed).toHaveLength(1);
  });

  it("logs an error event without throwing", async () => {
    s.supervisor.start(PORTS);
    s.children[0].emit("error", new Error("ERR_IPC_DISCONNECTED"));
    expect(s.logs.join("")).toContain("ERR_IPC_DISCONNECTED");
    expect(s.supervisor.state).toBe("starting");
  });
});
