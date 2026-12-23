// The standalone entry's stop on a closed IPC channel (#80, part of #61's D6).
// It imports nothing, so entry.test.ts can compile it alone with esbuild and run
// it in a real forked child, where only a real channel shows how Node behaves.

/** What `stopOnDisconnect` uses of `process`. */
export type StopProcess = {
  /** Node sets it only when the process was started with an IPC channel (`fork`, or "ipc" in `stdio`), and keeps it once the channel closes. */
  send?: unknown;
  /** False once the channel has closed. */
  connected?: boolean;
  once(event: "disconnect", listener: () => void): unknown;
  once(event: "beforeExit", listener: (code: number) => void): unknown;
  on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  removeListener(event: "disconnect" | "SIGTERM" | "SIGINT", listener: () => void): unknown;
  emit(event: "SIGTERM", signal: "SIGTERM"): boolean;
  /**
   * `process.exit`: when nothing listens for SIGTERM once the server is ready,
   * so nothing could ever stop it; and from the "beforeExit" event once
   * unwatched, with the code the process is ending with (`unwatch()`).
   */
  exit(code: number): unknown;
};

/** What the entry does with a stop that `stopOnDisconnect` watches for. */
export type StopRequest = {
  /** Whether a stop was asked for: the entry then neither migrates nor starts Next, if it hasn't yet. */
  requested(): boolean;
  /**
   * `requested()` after one turn of the event loop. Node reads the channel's
   * end only in the loop's poll phase, so a close the parent made before the
   * entry ran (or while it ran without turning the loop: a reused
   * certificate, the port probes) shows only then. Each stop checkpoint
   * awaits this. An immediate, not a timer: due timers run before the loop's
   * first poll, so a timer yield after a few ms of work misses the close.
   */
  settled(): Promise<boolean>;
  /**
   * Called once the server is ready (its ready line written). On the next
   * tick, by when Next's own "listening" listener, which runs after the
   * entry's and registers its SIGTERM cleanup, has run: the startup signal
   * handler goes (Next's cleanup handles a signal from then on), and a stop
   * asked for before then runs.
   */
  ready(): void;
  /**
   * Stops watching. Node keeps a process alive while its channel is open and
   * the process has a "disconnect" or "message" listener, so the entry calls
   * this whenever it ends without Next running (a refusal, a crash, the HTTPS
   * listener failing): the open channel then no longer keeps it alive, and
   * it ends once its work is done. Until it has ended, a SIGTERM or SIGINT
   * must not take Node's default, which would end it by the signal instead of
   * its code (0, or a refusal's), as a storm of them on the bundle did, 7 of
   * 7: so the startup signal handler stays, asking for nothing from then on
   * (removing it restores the default at once; Node's signal handles are
   * unref'd, so it keeps nothing alive), and the process ends through
   * `process.exit` from its "beforeExit" event, with the same code. A natural
   * end runs Node's teardown after that event, which closes the signal
   * handles and so restores the default for the last milliseconds (a storm
   * still ended 16 of 16 runs by the signal with the handler kept);
   * `process.exit` skips it, as Next's own cleanup does. Node emits
   * "beforeExit" only once the loop has drained (a pending pipe write keeps
   * it alive), so no write is cut off; and never on a fatal error, so an
   * uncaught exception or unhandled rejection still prints its stack and
   * exits 1 through Node's own path, and every "exit" listener still runs
   * (`process.exit` from the "exit" event, as before, hid the first and
   * skipped the later listeners: PR #89 round 3).
   * Without a channel none of this runs: a start by hand keeps Node's
   * default for every signal.
   */
  unwatch(): void;
};

/**
 * Treats the IPC channel closing as a stop request (#80): the desktop shell's
 * `child.disconnect()`, or the shell dying, which closes the channel (run on
 * macOS under Node 22.24.0, and under Electron 45.8.0's Node (24.24.0) on
 * Linux, macOS and Windows by the caller check's real-channel tests in
 * entry.test.ts). On Windows a child forked without `detached`, as the shell
 * forks it, is in a job object that ends it with the shell
 * (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, by reading libuv), racing that close:
 * it may get no drain or only part of one, and a migration or a VACUUM under
 * way is cut off. Windows shutting down, restarting or logging off, and the
 * installer or uninstaller run while the app is open, end it with no stop
 * either (README "How to ask"). Node's `kill()` on Windows ends a process
 * at once (`TerminateProcess`, for SIGTERM as for SIGKILL), so a signal
 * can't ask the entry there to stop gracefully.
 *
 * From when this runs until the server is ready, a SIGTERM or SIGINT is the
 * same stop request, not Node's default (which ends the process at once,
 * mid-migration included): #61's quit sequence sends SIGTERM on POSIX
 * besides the disconnect, and Ctrl+C in a terminal sends SIGINT to the child
 * too. Only these two: SIGHUP (a terminal closing) and SIGQUIT keep Node's
 * default throughout, ending the process at once. A signal before this runs
 * (while Node loads the bundle: up to about 75 ms after `fork`, on macOS;
 * not measured on Windows or Linux) still ends the process, before
 * anything is touched. The handler goes on the tick after the ready
 * line, once Next's own cleanup is registered; never sooner, since removing
 * the last listener restores Node's default. When the entry ends without
 * Next, it stays.
 *
 * Once the server is ready, a stop runs Next's SIGTERM cleanup by emitting
 * "SIGTERM" on the process: the listeners stop accepting, requests in flight
 * finish, then Next exits 0; with BJCP_TLS_DIR, connections still open 10 s
 * later are closed on both listeners (`TLS_SHUTDOWN_DEADLINE_MS`). Never
 * `process.kill(process.pid, "SIGTERM")`, which on Windows would end the
 * process at once, and never a bare `process.exit`, which drops requests in
 * flight, except when nothing listens for SIGTERM (a Next that no longer
 * registers its cleanup): then nothing would ever stop the server, so it
 * exits 1. It emits at most once, and Next's cleanup ignores a second SIGTERM
 * or SIGINT, so a real signal during the drain changes nothing. It writes
 * nothing, since the caller may be gone.
 *
 * Null, watching nothing, without an IPC channel: a start by hand keeps
 * Node's default for every signal, as before. A channel that closed before
 * the entry ran counts as a stop asked for, from `settled()` on.
 */
export function stopOnDisconnect(proc: StopProcess): StopRequest | null {
  if (typeof proc.send !== "function") return null;
  let requested = proc.connected === false;
  let ready = false;
  let sent = false;
  let watching = true;
  const stop = () => {
    if (sent) return;
    sent = true;
    if (!proc.emit("SIGTERM", "SIGTERM")) proc.exit(1);
  };
  const onStop = () => {
    if (!watching) return;
    requested = true;
    if (ready) stop();
  };
  const dropSignalHandler = () => {
    proc.removeListener("SIGTERM", onStop);
    proc.removeListener("SIGINT", onStop);
  };
  if (!requested) proc.once("disconnect", onStop);
  proc.on("SIGTERM", onStop);
  proc.on("SIGINT", onStop);
  return {
    requested: () => requested,
    async settled() {
      await new Promise((resolve) => setImmediate(resolve));
      return requested;
    },
    ready() {
      ready = true;
      process.nextTick(() => {
        // First, so that the emit reaches only Next's listeners and its result says whether any exists.
        dropSignalHandler();
        if (requested) stop();
      });
    },
    unwatch() {
      if (!watching) return;
      watching = false;
      proc.removeListener("disconnect", onStop);
      proc.once("beforeExit", (code) => proc.exit(code));
    },
  };
}
