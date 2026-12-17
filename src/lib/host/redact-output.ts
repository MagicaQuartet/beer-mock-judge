// In-process invite-code redaction for a server that runs in this process
// (the standalone server entry, scripts/server-entry.ts, #60), where
// `pipeRedacted` can't help because there is no child to pipe. Every write to
// the stream passes through the same line-buffered `createRedactingWriter`
// that `npm run host` uses (src/lib/host/lan.ts), so console.log/error and
// direct writes alike lose any `/join/<code>` or `code=<code>`.
//
// Next's production server doesn't log request paths (checked on 15.5.28,
// #60), but its error logs and our own may still carry one.
import { StringDecoder } from "node:string_decoder";
import { createRedactingWriter } from "@/lib/host/lan";

type Writable = { write: (...args: never[]) => boolean };

/**
 * Replaces `stream.write` with a redacting one. A write's callback runs on the
 * next tick (the text may wait for its line's end). Returns `flush()` for a
 * last unterminated line, e.g. on exit.
 */
export function redactStreamWrites(stream: Writable): { flush(): void } {
  const original = (stream.write as (chunk: string) => boolean).bind(stream);
  const decoder = new StringDecoder("utf8");
  const writer = createRedactingWriter((text) => {
    original(text);
  });
  const write = (chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof chunk === "string") {
      const binary = typeof encoding === "string" && !/^utf-?8$/i.test(encoding);
      writer.push(binary ? Buffer.from(chunk, encoding as BufferEncoding).toString("utf8") : chunk);
    } else if (chunk instanceof Uint8Array) {
      writer.push(decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
    }
    if (typeof done === "function") process.nextTick(done as () => void);
    return true;
  };
  (stream as { write: unknown }).write = write;
  return {
    flush() {
      writer.push(decoder.end());
      writer.end();
    },
  };
}
