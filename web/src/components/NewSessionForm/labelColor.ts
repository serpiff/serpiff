// A label chip's colors (Issue #432, docs/design.md §1 「行」): GitHub's own background,
// with a text color picked from how light it is.

export interface LabelColors {
  background: string;
  color: string;
}

const HEX6 = /^[0-9a-fA-F]{6}$/;

/** `color` is GitHub's 6 hex digits without `#`. Light backgrounds get dark text, dark ones
 * white (the perceived brightness, 0 to 255, against 150). `null` for anything else: the
 * caller draws a neutral chip. */
export function labelColors(color: string): LabelColors | null {
  if (!HEX6.test(color)) return null;
  const r = parseInt(color.slice(0, 2), 16);
  const g = parseInt(color.slice(2, 4), 16);
  const b = parseInt(color.slice(4, 6), 16);
  const brightness = (r * 299 + g * 587 + b * 114) / 1000;
  return { background: `#${color.toLowerCase()}`, color: brightness >= 150 ? '#1f2328' : '#ffffff' };
}
