/** docs/design.md §15 「見積もりの高さからの置き換え」(#1561): set on an element whose height is an estimate, not a measurement — a shell's root (§105) and the "Loading diff…" placeholders. */
export const ESTIMATED_HEIGHT_ATTR = 'data-estimated-height';

/** How far below a section's root the placeholder can sit: root > body wrapper > placeholder (one level of slack). */
const MAX_MARKER_DEPTH = 3;

/**
 * The element marking a file section's height as an estimate, or `null`. `el` is the section's root: the shell root
 * carries the mark itself; a real section carries it on a "Loading diff…" placeholder a few levels down
 * (`FileDiffBody`'s body wrapper holds it). Only those levels are looked at, so a real section's whole subtree (its rows)
 * is not walked, and a mark deeper in — say a nested section's, should one ever be placed inside — is not taken for this one's.
 */
export function findEstimatedMarker(el: Element): Element | null {
  if (el.hasAttribute(ESTIMATED_HEIGHT_ATTR)) return el;
  let level: Element[] = [el];
  for (let depth = 0; depth < MAX_MARKER_DEPTH; depth++) {
    const next: Element[] = [];
    for (const parent of level) {
      for (const child of parent.children) {
        if (child.hasAttribute(ESTIMATED_HEIGHT_ATTR)) return child;
        next.push(child);
      }
    }
    level = next;
  }
  return null;
}
