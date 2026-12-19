import type { CSSProperties } from 'react';
import { useMemo } from 'react';

import { EDGE_MIN_PX, RECT_SIZE_PX, ROUND_SIZE_PX, confettiPieces } from './confettiPieces';
import type { ConfettiPiece } from './confettiPieces';
import styles from './Confetti.module.css';

// One keyframe pair per direction of drift and spin (the numbers themselves are in the CSS variables).
const FALL = [
  [styles.fallLeftBack, styles.fallLeftForward],
  [styles.fallRightBack, styles.fallRightForward],
] as const;

function pieceStyle(p: ConfettiPiece): CSSProperties {
  const [width, height] = p.round ? [ROUND_SIZE_PX, ROUND_SIZE_PX] : RECT_SIZE_PX;
  // At least `EDGE_MIN_PX` from the side, so the drift keeps the piece inside; the right half hangs by its right edge.
  const edge = `max(${p.inset}%, ${EDGE_MIN_PX}px)`;
  return {
    left: p.right ? `calc(100% - ${edge} - ${width}px)` : edge,
    width,
    height,
    animationDuration: `${p.duration.toFixed(2)}s`,
    animationDelay: `${p.delay.toFixed(2)}s`,
    animationIterationCount: p.iterations,
  };
}

/**
 * ⑤'s confetti (docs/design.md §22 「初回起動の案内」): 32 pieces falling from above the window to
 * below it, behind everything else on the screen. CSS animations only; the pieces' last fall is
 * the one that starts before 3.2s (`iterationCount`), after which they stay off the screen
 * (`animation-fill-mode: both`). Mounting it starts the rain from the beginning, so ⑤ opened
 * again rains again. Nothing is drawn under `prefers-reduced-motion: reduce`.
 */
export function Confetti() {
  const pieces = useMemo(() => confettiPieces(), []);
  return (
    <div className={styles.layer} aria-hidden="true" data-testid="confetti">
      {pieces.map((p, i) => (
        <span
          key={i}
          className={[
            styles.piece,
            styles[p.color],
            p.round ? styles.round : '',
            FALL[p.drift > 0 ? 1 : 0]![p.spin > 0 ? 1 : 0],
          ].join(' ')}
          style={pieceStyle(p)}
        />
      ))}
    </div>
  );
}
