import type { UnifiedDisplayItem } from './hunks';

/** Items that carry their own row / unit, so the strip can read its unit off them directly. Issue #113 s2: the
 * `since-viewed-*` items carry their unit `key`; Issue #229: `uline` / `since-viewed-uline` are Unified's counterparts. */
function isLineItem(it: UnifiedDisplayItem): boolean {
  return (
    it.type === 'row' ||
    it.type === 'gap' ||
    it.type === 'folded' ||
    it.type === 'since-viewed-header' ||
    it.type === 'since-viewed-row' ||
    it.type === 'uline' ||
    it.type === 'since-viewed-uline'
  );
}

/**
 * The item the sticky declaration strip (docs/design.md §7 "sticky 帯") reads its unit from, given the first item
 * below the file header (`firstIndex`). `null` when the strip must not show.
 *
 * - A line item is its own source.
 * - A thread card or draft editor hangs off the row just above it, so it counts as that row (the strip stays up while
 *   one scrolls under the header instead of blinking out for its height).
 * - A peek card does NOT (Issue #1456, §10 "ピークのヘッダーの追従"): while one is at the top, its header is stuck under the
 *   file header and names the declaration being read, so the strip stays hidden.
 */
export function stripSourceItem(displayItems: readonly UnifiedDisplayItem[], firstIndex: number): UnifiedDisplayItem | null {
  const first = displayItems[firstIndex];
  if (!first) return null;
  if (first.type === 'peek') return null;
  if (isLineItem(first)) return first;
  for (let i = firstIndex - 1; i >= 0; i--) {
    const prev = displayItems[i];
    if (isLineItem(prev)) return prev;
  }
  return first;
}
