import { describe, expect, it } from "vitest";
import { READY_PREFIX } from "@/lib/standalone/entry";
import { READY_LINE_PREFIX } from "./constants";
import { createLineSplitter, parseReadyLine } from "./ready";

const SHA = Array.from({ length: 32 }, (_, i) => i.toString(16).toUpperCase().padStart(2, "0")).join(":");
const line = (fields: Record<string, unknown>) => `${READY_LINE_PREFIX}${JSON.stringify(fields)}`;
const good = { address: "127.0.0.1", port: 23456, local: "http://127.0.0.1:53412", tls: { sha256: SHA, regenerated: false } };

describe("parseReadyLine", () => {
  it("uses the entry's own prefix, followed by one space", () => {
    expect(READY_LINE_PREFIX).toBe(`${READY_PREFIX} `);
  });

  it("reads the ready line the entry prints with BJCP_TLS_DIR", () => {
    expect(parseReadyLine(line(good), 23456)).toEqual({
      kind: "ready",
      ready: { port: 23456, local: "http://127.0.0.1:53412", sha256: SHA, regenerated: false },
    });
    expect(parseReadyLine(line({ ...good, tls: { sha256: SHA, regenerated: true } }), 23456)).toMatchObject({ ready: { regenerated: true } });
  });

  it("ignores every other line, the fingerprint line and Next's banner included", () => {
    for (const other of [
      "",
      `HTTPS 인증서 SHA-256 지문: ${SHA}`,
      "   ▲ Next.js 15.5.28",
      "   - Local:        http://127.0.0.1:53412",
      "BJCP_SERVER_READY_X {}",
      `x${line(good)}`,
    ]) {
      expect(parseReadyLine(other, 23456)).toBeNull();
    }
  });

  it("refuses a ready line this shell can't use", () => {
    const cases: Array<[string, string]> = [
      [`${READY_LINE_PREFIX}{`, "not JSON"],
      [`${READY_LINE_PREFIX}null`, "not an object"],
      [line({ ...good, port: 23457 }), "port"],
      [line({ ...good, port: "23456" }), "port"],
      [line({ address: "127.0.0.1", port: 23456 }), "local"],
      [line({ ...good, local: "http://127.0.0.1:23456" }), "local"],
      [line({ ...good, local: "http://localhost:53412" }), "local"],
      [line({ ...good, local: "https://127.0.0.1:53412" }), "local"],
      [line({ ...good, local: "http://127.0.0.1:53412/" }), "local"],
      [line({ ...good, local: "http://127.0.0.1:0" }), "local"],
      [line({ ...good, local: "http://127.0.0.1:65536" }), "local"],
      [line({ ...good, local: "http://user@127.0.0.1:53412" }), "local"],
      [line({ ...good, tls: undefined }), "tls"],
      [line({ ...good, tls: { sha256: SHA.toLowerCase(), regenerated: false } }), "tls"],
      [line({ ...good, tls: { sha256: SHA.slice(3), regenerated: false } }), "tls"],
      [line({ ...good, tls: { sha256: `${SHA}:00`, regenerated: false } }), "tls"],
      [line({ ...good, tls: { sha256: SHA, regenerated: "false" } }), "tls"],
    ];
    for (const [text, reason] of cases) expect(parseReadyLine(text, 23456), text).toEqual({ kind: "invalid", reason });
  });
});

describe("createLineSplitter", () => {
  it("joins chunks split anywhere, the ready line included", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((l) => lines.push(l));
    const text = `first\r\n${line(good)}\nlast`;
    for (const char of text) splitter.push(char);
    expect(lines).toEqual(["first", line(good)]);
    splitter.end();
    expect(lines).toEqual(["first", line(good), "last"]);
    splitter.end();
    expect(lines).toHaveLength(3);
  });

  it("emits several lines from one chunk, empty ones included", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((l) => lines.push(l));
    splitter.push("a\n\nb\n");
    expect(lines).toEqual(["a", "", "b"]);
  });
});
