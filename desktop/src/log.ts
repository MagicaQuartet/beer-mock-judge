// The shell's log file (§5): the server's redacted output and the shell's own
// events, rotated at 1 MB with 3 files kept (main.log, main.1.log, main.2.log).
// The shell logs origins only (a URL path can carry `/join/CODE`), and never
// env values.
import type { PathLike } from "node:fs";
import path from "node:path";

export type LogFs = {
  appendFileSync(file: PathLike, data: string, options: { mode: number }): void;
  statSync(file: PathLike, options: { throwIfNoEntry: false }): { size: number } | undefined;
  renameSync(from: PathLike, to: PathLike): void;
  rmSync(file: PathLike, options: { force: true }): void;
};

export const LOG_MAX_BYTES = 1024 * 1024;
export const LOG_FILES = 3;

/** `main.log` → `main.1.log`, `main.2.log`, … */
export function rotatedName(file: string, index: number): string {
  if (index === 0) return file;
  const ext = path.extname(file);
  return `${file.slice(0, file.length - ext.length)}.${index}${ext}`;
}

/**
 * A log that appends synchronously (the output is small and a crash must not
 * lose the last lines) and rotates once the file would pass `maxBytes`.
 * Writing never throws: a full disk loses log lines, not the server.
 */
export function createRotatingLog(file: string, fs: LogFs, maxBytes = LOG_MAX_BYTES, files = LOG_FILES): { write(text: string): void } {
  return {
    write(text) {
      try {
        const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
        if (size > 0 && size + Buffer.byteLength(text) > maxBytes) {
          fs.rmSync(rotatedName(file, files - 1), { force: true });
          for (let i = files - 2; i >= 0; i--) {
            if (fs.statSync(rotatedName(file, i), { throwIfNoEntry: false })) fs.renameSync(rotatedName(file, i), rotatedName(file, i + 1));
          }
        }
        fs.appendFileSync(file, text, { mode: 0o600 });
      } catch {
        // Best effort.
      }
    },
  };
}

/** One shell event, timestamped. */
export function logLine(now: Date, text: string): string {
  return `[${now.toISOString()}] ${text}\n`;
}
