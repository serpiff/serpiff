// The numbers behind ⑤'s confetti (docs/design.md §22 「初回起動の案内」): `docs/logo/generator/reactions.py`'s
// `confetti()` widened from 8 mirrored pairs on a 200px image to 16 pairs across the window.

/** Party Snake stops raining new confetti at 3.2s (`PartySnake`'s `PLAY_MS`). */
export const CONFETTI_STOP_S = 3.2;

export type ConfettiColor = 'removed' | 'added' | 'text';

export interface ConfettiPiece {
  /** Distance of the piece's edge nearest the window's side from that side, in % of the width. */
  inset: number;
  /** The piece hangs off the right edge instead of the left one (the mirrored half of a pair). */
  right: boolean;
  /** A circle (every 4th pair) or a rounded rectangle. */
  round: boolean;
  color: ConfettiColor;
  /** Seconds one fall takes, and when the first one starts. */
  duration: number;
  delay: number;
  /** How many falls in all: the last one starts before `CONFETTI_STOP_S` and still reaches the bottom. */
  iterations: number;
  /** Sideways drift (px, negative = left) and spin (degrees) over one fall. */
  drift: number;
  spin: number;
}

/** Piece sizes (px): the rounded rectangle and the circle. */
export const RECT_SIZE_PX: readonly [number, number] = [15, 10];
export const ROUND_SIZE_PX = 11;

/** A piece's distance from its window side is at least this, so its sideways drift (and the spin's corners) stay inside the window. */
export const EDGE_MIN_PX = 28;

export function pieceWidthPx(p: ConfettiPiece): number {
  return p.round ? ROUND_SIZE_PX : RECT_SIZE_PX[0];
}

/** The piece's distance from its window side, in px, for a window `windowWidth` px wide. */
export function pieceEdgePx(p: ConfettiPiece, windowWidth: number): number {
  return Math.max((p.inset / 100) * windowWidth, EDGE_MIN_PX);
}

/** The left and right ends (px) of everything a piece covers over a fall: its box moved by the whole drift. */
export function pieceSpanPx(p: ConfettiPiece, windowWidth: number): [number, number] {
  const size = pieceWidthPx(p);
  const edge = pieceEdgePx(p, windowWidth);
  const left = p.right ? windowWidth - edge - size : edge;
  return [left + Math.min(0, p.drift), left + size + Math.max(0, p.drift)];
}

/**
 * How many falls a piece makes: the last fall must start before `stopS`, and it then runs to the
 * bottom (the fill mode keeps the piece off the screen before the first fall and after the last).
 * The falls start at `delay + k * duration`, so `k < (stopS - delay) / duration`.
 */
export function iterationCount(delay: number, duration: number, stopS = CONFETTI_STOP_S): number {
  return Math.max(1, Math.ceil((stopS - delay) / duration));
}

const PAIRS = 16;
const GOLDEN = 0.618034;
const COLORS: readonly ConfettiColor[] = ['removed', 'added', 'text'];

/** The 32 pieces: 16 mirrored pairs, the two of a pair alike but for the colour, the start and the drift's direction. */
export function confettiPieces(): ConfettiPiece[] {
  const pieces: ConfettiPiece[] = [];
  for (let k = 0; k < PAIRS * 2; k++) {
    const j = Math.floor(k / 2);
    const side = k % 2;
    // Golden-ratio steps spread the pairs over the left half (3% to 47% of the width).
    const inset = 3 + ((j * GOLDEN) % 1) * 44;
    // Falls last 2 to 3 seconds: the window is a few times taller than the 165px image the original was tuned on.
    const duration = 2 + (j * 0.37) % 1;
    const delay = (j * 0.23 + side * 0.8) % 1.6;
    pieces.push({
      inset,
      right: side === 1,
      round: j % 4 === 3,
      color: COLORS[k % 3]!,
      duration,
      delay,
      iterations: iterationCount(delay, duration),
      drift: (j % 2 === 1 ? 24 : -24) * (side === 1 ? -1 : 1),
      spin: k % 2 === 1 ? 360 : -360,
    });
  }
  return pieces;
}
