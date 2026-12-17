// Draws the app icon (1024 × 1024) from shapes, with no dependency, into
// resources/icon.png and the web favicon src/app/icon.png: a pint of amber beer
// with a foam head on a dark rounded square.
// electron-builder makes the .icns and .ico from it. Rerun after changing it:
//   npx tsx scripts/make-icon.ts
import { writeFileSync } from "node:fs";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";

const SIZE = 1024;
const SAMPLES = 4; // per axis, for anti-aliasing

type RGBA = [number, number, number, number];

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const over = (dst: RGBA, [r, g, b, a]: RGBA): RGBA => {
  const out = a + dst[3] * (1 - a);
  if (out === 0) return [0, 0, 0, 0];
  return [(r * a + dst[0] * dst[3] * (1 - a)) / out, (g * a + dst[1] * dst[3] * (1 - a)) / out, (b * a + dst[2] * dst[3] * (1 - a)) / out, out];
};

function inRoundedRect(x: number, y: number, x0: number, y0: number, x1: number, y1: number, r: number): boolean {
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

const GLASS_TOP = 330;
const GLASS_BOTTOM = 838;
const halfWidthAt = (y: number) => mix(228, 172, (y - GLASS_TOP) / (GLASS_BOTTOM - GLASS_TOP));

function inGlass(x: number, y: number): boolean {
  if (y < GLASS_TOP || y > GLASS_BOTTOM) return false;
  const half = halfWidthAt(y);
  if (Math.abs(x - 512) > half) return false;
  // Rounded bottom corners.
  const r = 46;
  if (y > GLASS_BOTTOM - r) {
    const cx = 512 + Math.sign(x - 512) * (halfWidthAt(GLASS_BOTTOM) - r);
    if (Math.abs(x - 512) > halfWidthAt(GLASS_BOTTOM) - r) return (x - cx) ** 2 + (y - (GLASS_BOTTOM - r)) ** 2 <= r * r;
  }
  return true;
}

const FOAM: Array<[number, number, number]> = [
  [318, 318, 74],
  [400, 276, 96],
  [512, 254, 110],
  [626, 278, 94],
  [708, 320, 72],
];
const inFoam = (x: number, y: number) =>
  FOAM.some(([cx, cy, r]) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r) || (y >= 300 && y <= 384 && Math.abs(x - 512) <= halfWidthAt(Math.max(y, GLASS_TOP)) + 6);

const BUBBLES: Array<[number, number, number]> = [
  [452, 520, 12],
  [470, 610, 9],
  [560, 470, 10],
  [590, 680, 13],
  [432, 730, 8],
  [540, 760, 9],
];

function shade(x: number, y: number): RGBA {
  let px: RGBA = [0, 0, 0, 0];
  if (!inRoundedRect(x, y, 64, 64, 960, 960, 200)) return px;
  const t = (y - 64) / 896;
  px = [mix(0.13, 0.07, t), mix(0.2, 0.12, t), mix(0.33, 0.22, t), 1];
  if (inGlass(x, y)) {
    const g = clamp01((y - GLASS_TOP) / (GLASS_BOTTOM - GLASS_TOP));
    px = over(px, [mix(0.98, 0.86, g), mix(0.74, 0.47, g), mix(0.2, 0.05, g), 1]);
    // A highlight down the left side.
    const edge = 512 - halfWidthAt(y);
    if (x > edge + 34 && x < edge + 74) px = over(px, [1, 1, 1, 0.28]);
    if (BUBBLES.some(([cx, cy, r]) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r)) px = over(px, [1, 0.97, 0.88, 0.55]);
  }
  if (inFoam(x, y)) {
    const s = clamp01((y - 160) / 230);
    px = over(px, [mix(1, 0.96, s), mix(0.99, 0.92, s), mix(0.95, 0.8, s), 1]);
  }
  return px;
}

export function renderIcon(): Buffer {
  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
  for (let y = 0; y < SIZE; y++) {
    const row = y * (SIZE * 4 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < SIZE; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const [pr, pg, pb, pa] = shade(x + (sx + 0.5) / SAMPLES, y + (sy + 0.5) / SAMPLES);
          r += pr * pa;
          g += pg * pa;
          b += pb * pa;
          a += pa;
        }
      }
      const o = row + 1 + x * 4;
      raw[o] = a ? Math.round((r / a) * 255) : 0;
      raw[o + 1] = a ? Math.round((g / a) * 255) : 0;
      raw[o + 2] = a ? Math.round((b / a) * 255) : 0;
      raw[o + 3] = Math.round((a / (SAMPLES * SAMPLES)) * 255);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  // The desktop icon, and the same image as the web favicon (src/app/icon.png, #108).
  const png = renderIcon();
  for (const out of [path.resolve(import.meta.dirname, "..", "resources", "icon.png"), path.resolve(import.meta.dirname, "..", "..", "src", "app", "icon.png")]) {
    writeFileSync(out, png);
    process.stdout.write(`${out}\n`);
  }
}
