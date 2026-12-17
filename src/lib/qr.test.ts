import QRCode from "qrcode";
import { describe, expect, it } from "vitest";
import { QR_QUIET_ZONE, qrSvgPath } from "./qr";

/** The dark modules a path draws, as "row,col" in symbol coordinates. */
function darkModules(d: string): Set<string> {
  return new Set([...d.matchAll(/M(\d+) (\d+)h1v1h-1z/g)].map(([, x, y]) => `${Number(y) - QR_QUIET_ZONE},${Number(x) - QR_QUIET_ZONE}`));
}

describe("qrSvgPath", () => {
  const url = "http://192.168.0.23:3000/join/ABCDE12345";

  it("draws exactly the dark modules of the symbol for the text, inside the quiet zone", () => {
    const { modules } = QRCode.create(url, { errorCorrectionLevel: "M" });
    const { size, d } = qrSvgPath(url);
    expect(size).toBe(modules.size + 2 * QR_QUIET_ZONE);
    const expected = new Set<string>();
    for (let r = 0; r < modules.size; r++) for (let c = 0; c < modules.size; c++) if (modules.get(r, c)) expected.add(`${r},${c}`);
    expect(darkModules(d)).toEqual(expected);
  });

  it("starts with the top-left finder pattern (a dark 7×7 ring)", () => {
    const dark = darkModules(qrSvgPath(url).d);
    for (let i = 0; i < 7; i++) {
      expect(dark.has(`0,${i}`) && dark.has(`6,${i}`) && dark.has(`${i},0`) && dark.has(`${i},6`)).toBe(true);
    }
    expect(dark.has("1,1")).toBe(false);
  });

  it("differs when one character of the code differs", () => {
    expect(qrSvgPath(url).d).not.toBe(qrSvgPath(url.replace("12345", "12346")).d);
  });
});
