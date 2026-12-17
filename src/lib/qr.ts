// Server-only: the QR is rendered on the server so `qrcode` (and the invite
// URL it encodes) never ships in a client bundle. Next aliases `server-only`
// itself (no package needed), so a client import fails the build; Vitest
// resolves it to Next's empty module (vitest.config.ts).
import "server-only";
import QRCode from "qrcode";

/** Quiet zone around the symbol, in modules (the spec asks for 4). */
export const QR_QUIET_ZONE = 4;

/**
 * The QR symbol for `text` as one SVG path: a 1×1 square per dark module,
 * offset by the quiet zone, in a `size`×`size` viewBox. Encoded locally with
 * the `qrcode` package (no external service), error correction M.
 */
export function qrSvgPath(text: string): { size: number; d: string } {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: "M" });
  const parts: string[] = [];
  for (let row = 0; row < modules.size; row++) {
    for (let col = 0; col < modules.size; col++) {
      if (modules.get(row, col)) parts.push(`M${col + QR_QUIET_ZONE} ${row + QR_QUIET_ZONE}h1v1h-1z`);
    }
  }
  return { size: modules.size + 2 * QR_QUIET_ZONE, d: parts.join("") };
}
