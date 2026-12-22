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
 * Every write goes through `redact` first (`homeRedactor`), and the size is
 * measured on what is written. Writing never throws: a full disk loses log
 * lines, not the server.
 */
export function createRotatingLog(
  file: string,
  fs: LogFs,
  maxBytes = LOG_MAX_BYTES,
  files = LOG_FILES,
  redact: (text: string) => string = (text) => text,
): { write(text: string): void } {
  return {
    write(raw) {
      try {
        const text = redact(raw);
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

/** What may follow a folder's name in a log line without continuing the name: white space, quotes, closing brackets and the punctuation a message puts after a path. */
const AFTER_NAME = " \t\r\n\"'`)]}>,;:|";

/**
 * Hangul (syllables, jamo and compatibility jamo): a Korean message puts its
 * particle right after a path (`${folder}은(는)`, src/lib/standalone/tls.ts),
 * so a name followed by one ends there.
 */
const HANGUL = /^[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]$/;

/** A part of the home folder's path: a name, or a run of separators. */
type HomePart = { name: string } | { separators: true };

/**
 * A function that replaces the home folder with `~` in a log line, so the
 * log a user is asked to send doesn't carry their account name in every path
 * (`/Users/ann/Library/…` becomes `~/Library/…`). It matches the home folder
 * only where its last name ends: followed by a separator, the end of the
 * text, `AFTER_NAME`, Hangul (a particle: `/Users/ann은(는)`), or dots that
 * end a sentence (followed by the end, white space or `AFTER_NAME`:
 * `/Users/ann.`), so `/Users/ann` never touches `/Users/anna` or
 * `/Users/ann.bak`. On Windows the match ignores letter case, and any run of
 * `\` and `/` stands for one separator, so a JSON-escaped path
 * (`C:\\Users\\ann`) matches too; on macOS and Linux only `/` separates. A
 * home folder that is empty, a root (`/`, `C:\`, a UNC share) or not absolute
 * changes nothing. No regular expression is built from the path.
 *
 * Linear in the line's length: a match that fails after reading a run of
 * separators fails from every start inside that run too (the run is read
 * whole either way), so the scan resumes after it.
 */
export function homeRedactor(home: string, platform: NodeJS.Platform): (text: string) => string {
  const windows = platform === "win32";
  const isSeparator = (c: string) => c === "/" || (windows && c === "\\");
  const sameChar = (a: string, b: string) => a === b || (windows && a.toUpperCase() === b.toUpperCase());
  const parts: HomePart[] = [];
  for (const c of home) {
    const last = parts.at(-1);
    if (isSeparator(c)) {
      if (!last || "name" in last) parts.push({ separators: true });
    } else if (last && "name" in last) {
      last.name += c;
    } else {
      parts.push({ name: c });
    }
  }
  if (parts.length > 0 && "separators" in parts[parts.length - 1]) parts.pop();
  const names = parts.flatMap((part) => ("name" in part ? [part.name] : []));
  const absolute = windows
    ? (/^[A-Za-z]:[\\/]/.test(home) && names.length >= 2) || (/^[\\/]{2}[^\\/]/.test(home) && names.length >= 3)
    : home.startsWith("/");
  // A root has no name, and a match of it would read nothing (and never end).
  const homeName = names.at(-1);
  if (!absolute || homeName === undefined) return (text) => text;
  const lastName = windows ? homeName.toUpperCase() : homeName;
  const startsWithSeparators = "separators" in parts[0];

  /** Whether the home folder's last name ends at `at`. */
  const endsName = (text: string, at: number): boolean => {
    if (at === text.length || isSeparator(text[at]) || AFTER_NAME.includes(text[at]) || HANGUL.test(text[at])) return true;
    if (text[at] !== ".") return false;
    let after = at;
    while (text[after] === ".") after++;
    return after === text.length || AFTER_NAME.includes(text[after]);
  };

  /** Where a match of the home folder starting at `start` ends, or -1. */
  const matchAt = (text: string, start: number): number => {
    let at = start;
    for (const part of parts) {
      if ("separators" in part) {
        const from = at;
        while (at < text.length && isSeparator(text[at])) at++;
        if (at === from) return -1;
      } else {
        if (at + part.name.length > text.length) return -1;
        for (let i = 0; i < part.name.length; i++) if (!sameChar(text[at + i], part.name[i])) return -1;
        at += part.name.length;
      }
    }
    return endsName(text, at) ? at : -1;
  };

  return (text) => {
    if (!(windows ? text.toUpperCase() : text).includes(lastName)) return text;
    let out = "";
    let copied = 0;
    let at = 0;
    while (at < text.length) {
      const end = matchAt(text, at);
      if (end === -1) {
        if (startsWithSeparators && isSeparator(text[at])) {
          while (at < text.length && isSeparator(text[at])) at++;
        } else {
          at++;
        }
        continue;
      }
      out += `${text.slice(copied, at)}~`;
      at = end;
      copied = end;
    }
    return out + text.slice(copied);
  };
}

/** One shell event, timestamped. */
export function logLine(now: Date, text: string): string {
  return `[${now.toISOString()}] ${text}\n`;
}
