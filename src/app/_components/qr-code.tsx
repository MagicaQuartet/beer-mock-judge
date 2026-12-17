import { qrSvgPath } from "@/lib/qr";

/**
 * A QR code as inline SVG, rendered on the server (no client JS, no external
 * service). Dark modules on a white square in both themes, so phones can
 * scan it.
 */
export function QrCode({ text, label, className }: { text: string; label: string; className?: string }) {
  const { size, d } = qrSvgPath(text);
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className={className}
      data-qr=""
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
