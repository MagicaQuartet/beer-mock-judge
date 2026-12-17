// The entry's ready line (README "Readiness"; #61 contract item 13), read
// from stdout. Pure.
import { READY_LINE_PREFIX } from "./constants";

export type Ready = {
  /** `PORT`, the HTTPS listener (phones, #82). */
  port: number;
  /** Next's own plain-HTTP listener on 127.0.0.1, the only origin the window loads. */
  local: string;
  /** The SHA-256 fingerprint of the certificate served, `AA:BB:…` (32 bytes). */
  sha256: string;
  /** This start made a new certificate. */
  regenerated: boolean;
};

export type ReadyLine = { kind: "ready"; ready: Ready } | { kind: "invalid"; reason: string };

const LOCAL = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const SHA256 = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/;

/**
 * Reads one stdout line. Returns null for every line that isn't the ready
 * line (the fingerprint line, the database summary, Next's banner), `invalid`
 * for a ready line this shell can't use, and the fields otherwise. The shell
 * always passes `BJCP_TLS_DIR`, so `local` and `tls` must be there; `local`
 * must be `http://127.0.0.1:<n>` with `n` ≠ `PORT`, and the port must be the
 * `PORT` the shell set.
 */
export function parseReadyLine(line: string, expectedPort: number): ReadyLine | null {
  if (!line.startsWith(READY_LINE_PREFIX)) return null;
  let value: unknown;
  try {
    value = JSON.parse(line.slice(READY_LINE_PREFIX.length));
  } catch {
    return { kind: "invalid", reason: "not JSON" };
  }
  if (typeof value !== "object" || value === null) return { kind: "invalid", reason: "not an object" };
  const v = value as { port?: unknown; local?: unknown; tls?: unknown };
  if (v.port !== expectedPort) return { kind: "invalid", reason: "port" };
  const local = typeof v.local === "string" ? LOCAL.exec(v.local) : null;
  const localPort = local ? Number(local[1]) : NaN;
  if (!local || localPort < 1 || localPort > 65535 || localPort === expectedPort) return { kind: "invalid", reason: "local" };
  const tls = typeof v.tls === "object" && v.tls !== null ? (v.tls as { sha256?: unknown; regenerated?: unknown }) : null;
  if (!tls || typeof tls.sha256 !== "string" || !SHA256.test(tls.sha256) || typeof tls.regenerated !== "boolean") {
    return { kind: "invalid", reason: "tls" };
  }
  return {
    kind: "ready",
    ready: { port: expectedPort, local: `http://127.0.0.1:${localPort}`, sha256: tls.sha256, regenerated: tls.regenerated },
  };
}

/**
 * Splits text that arrives in arbitrary chunks into lines. A trailing partial
 * line is held until its newline or `end()`. A `\r` before the newline is
 * dropped.
 */
export function createLineSplitter(onLine: (line: string) => void): { push(chunk: string): void; end(): void } {
  let pending = "";
  const emit = (line: string) => onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  return {
    push(chunk) {
      pending += chunk;
      let index = pending.indexOf("\n");
      while (index !== -1) {
        emit(pending.slice(0, index));
        pending = pending.slice(index + 1);
        index = pending.indexOf("\n");
      }
    },
    end() {
      if (pending !== "") emit(pending);
      pending = "";
    },
  };
}
