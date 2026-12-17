import { describe, expect, it } from "vitest";
import { redactStreamWrites } from "@/lib/host/redact-output";

function fakeStream() {
  const written: string[] = [];
  const stream = {
    write(chunk: string | Uint8Array): boolean {
      written.push(String(chunk));
      return true;
    },
  };
  return { stream, written };
}

describe("redactStreamWrites", () => {
  it("hides invite codes in every line written, as `npm run host` does", () => {
    const { stream, written } = fakeStream();
    redactStreamWrites(stream);
    stream.write("GET /join/ABCDEF1234 200\nGET /login?next=%2Fjoin%2FABCDEF1234 200\n");
    stream.write("POST /join?code=ABCDEF1234 303\nGET /styles 200\n");
    const output = written.join("");
    expect(output).not.toContain("ABCDEF1234");
    expect(output).toContain("/join/[초대 코드 숨김]");
    expect(output).toContain("code=[초대 코드 숨김]");
    expect(output).toContain("GET /styles 200\n");
  });

  it("holds a partial line until its end, so a code split across writes is caught", () => {
    const { stream, written } = fakeStream();
    const output = redactStreamWrites(stream);
    stream.write("GET /jo");
    expect(written).toEqual([]);
    stream.write("in/ABCDE");
    stream.write(Buffer.from("F1234 200\nlast /join/ZZZ"));
    output.flush();
    expect(written.join("")).toBe("GET /join/[초대 코드 숨김] 200\nlast /join/[초대 코드 숨김]");
  });

  it("decodes Buffers split inside a multi-byte character", () => {
    const { stream, written } = fakeStream();
    redactStreamWrites(stream);
    const bytes = Buffer.from("서버 준비 완료\n");
    stream.write(bytes.subarray(0, 4));
    stream.write(bytes.subarray(4));
    expect(written.join("")).toBe("서버 준비 완료\n");
  });

  it("decodes a string written with another encoding, and calls the write callback", async () => {
    const { stream, written } = fakeStream();
    redactStreamWrites(stream);
    const done = new Promise<void>((resolve) => {
      (stream.write as unknown as (c: string, e: string, cb: () => void) => boolean)(
        Buffer.from("GET /join/SECRET 200\n").toString("hex"),
        "hex",
        resolve,
      );
    });
    await done;
    expect(written.join("")).toBe("GET /join/[초대 코드 숨김] 200\n");
  });
});
