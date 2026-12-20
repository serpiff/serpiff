import qrcode from 'qrcode-generator';
import { useMemo } from 'react';

/** Modules of white around the code, which a scanner needs (the QR standard says 4). */
const QUIET_ZONE = 4;

/** The QR code of `value` as an inline SVG (`qrcode-generator`, the matrix only; no markup is parsed). Always black
 * on white whatever the theme, since scanners expect dark modules on a light ground. `null` when `value` is too long
 * for a QR code. */
export function QrCode({ value, label, size = 200 }: { value: string; label: string; size?: number }) {
  const drawn = useMemo(() => {
    try {
      const qr = qrcode(0, 'M');
      qr.addData(value);
      qr.make();
      const count = qr.getModuleCount();
      let d = '';
      for (let row = 0; row < count; row++) {
        for (let col = 0; col < count; col++) {
          if (qr.isDark(row, col)) d += `M${col + QUIET_ZONE},${row + QUIET_ZONE}h1v1h-1z`;
        }
      }
      return { d, total: count + QUIET_ZONE * 2 };
    } catch {
      return null;
    }
  }, [value]);
  if (drawn === null) return null;
  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${drawn.total} ${drawn.total}`}
      shapeRendering="crispEdges"
    >
      <rect width={drawn.total} height={drawn.total} fill="#ffffff" />
      <path d={drawn.d} fill="#000000" />
    </svg>
  );
}
