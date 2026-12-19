import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { createPortal } from 'react-dom';

import type { DeclRef } from '../../api/types';
import { pickerCallDot } from '../../lib/callMarks';
import { peekLabel } from '../../lib/decls';
import { peekHeaderLine } from '../../lib/peekChain';
import { isPressOnLayerAbove, pressOrigin } from '../../lib/searchBar';
import { CallMarkDot } from '../DiffView/CallMarkDot';
import { DeclStatusBadge } from '../DeclStatusBadge/DeclStatusBadge';
import styles from './DefinitionPicker.module.css';

interface Props {
  /** The heading, e.g. `2 definitions` (the caller words it: #714's implementations say something else). */
  title: string;
  /**
   * What to choose among, in the caller's order (the server's, narrowed). The list puts the rows with a call mark first (stable; the Viewed
   * state does not reorder them, §10) and the others after, each group in this order.
   */
  candidates: readonly DeclRef[];
  /** Where to open: the click's position, in viewport coordinates. */
  point: { x: number; y: number };
  /** The clicked element: only a scroll of a scroller holding it (or the page) closes the list; without it, any scroll does. */
  anchor?: Element | null;
  onSelect: (decl: DeclRef) => void;
  onClose: () => void;
}

const MARGIN = 8;

/**
 * A pointer-anchored list to choose one of several declarations (docs/design.md §10 「定義が複数あるとき」;
 * #714's implementation candidates use it too). Each row is `path:line` (the line a peek header
 * shows, `peekHeaderLine`), the declaration's label, and the A/M/D badge for one in the diff. An
 * added / modified one in the diff also leads with the §72 call mark (`pickerCallDot`).
 * The rows with a call mark come first, then the others; each group keeps the given order, and the Viewed
 * state does not reorder (§10), so the row active when it opens (the one Enter chooses before any Up / Down) is the top after sorting.
 * Up / Down / Enter / click choose; Esc, a click outside, a scroll or a resize close it.
 *
 * While it is open it takes the keyboard: a `keydown` listener on `document` in the capture phase
 * stops every key before the page's own handlers (j / k / [ / ] ...) see it.
 *
 * `role="listbox"` also makes the sidebar card's Esc (`lib/sidebarCard.ts`'s `inPopover`) and the line
 * selection's Esc (`lib/lineSelectionEscape.ts`'s `OVERLAY`) stand down for it. A mousedown on the list
 * is `preventDefault`ed (like `CommentEditor`'s buttons) so a click keeps the focus where it was
 * (the diff's scroller, the full-file pane): their own keys keep working after a choice.
 *
 * Rendered through a portal to `document.body`, `position: fixed`, like `HoverTooltip`: the call
 * sites sit inside a virtualizer item positioned by a CSS `transform` (the containing block of a
 * fixed descendant) under `overflow: hidden`.
 */
export function DefinitionPicker({ title, candidates: given, point, anchor, onSelect, onClose }: Props) {
  // Rows with a call mark first, the rest after; each group keeps the given order (§10). Viewed is not a sort key.
  const candidates = useMemo(() => {
    const marked = given.filter((c) => pickerCallDot(c));
    if (marked.length === 0 || marked.length === given.length) return given;
    return [...marked, ...given.filter((c) => !pickerCallDot(c))];
  }, [given]);
  const [active, setActive] = useState(0);
  const [placed, setPlaced] = useState<{ left: number; top: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();

  // Latest callbacks/values for the listeners below, which are registered once.
  const live = useRef({ active, candidates, onSelect, onClose, anchor });
  useLayoutEffect(() => {
    live.current = { active, candidates, onSelect, onClose, anchor };
  });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { offsetWidth: w, offsetHeight: h } = el;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(MARGIN, Math.min(point.x, vw - w - MARGIN));
    const below = point.y + 4;
    const top = below + h + MARGIN > vh ? Math.max(MARGIN, point.y - h - 4) : below;
    // eslint-disable-next-line react/set-state-in-effect
    setPlaced({ left, top });
  }, [point.x, point.y, candidates.length]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // Nothing reaches the page (diff keys, the search bar's shortcuts, ...) while the list is open.
      e.stopPropagation();
      const { active: a, candidates: list, onSelect: select, onClose: close } = live.current;
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive((i) => (i + 1) % list.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((i) => (i - 1 + list.length) % list.length);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        select(list[a]);
      }
    }
    function onPointerDown(e: MouseEvent) {
      const origin = pressOrigin(e.target); // an attachment counts as its owner (§48)
      if (origin instanceof Node && ref.current?.contains(origin)) return;
      if (isPressOnLayerAbove(origin, ref.current)) return; // a dialog above takes this press (§48)
      live.current.onClose();
    }
    function onScroll(e: Event) {
      if (e.target instanceof Node && ref.current?.contains(e.target)) return;
      // Only a scroller holding the clicked element moves it away from the pointer.
      const a = live.current.anchor;
      if (a && a.isConnected && e.target instanceof Node && e.target !== a && !e.target.contains(a)) return;
      live.current.onClose();
    }
    const onResize = () => live.current.onClose();
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const style: CSSProperties = placed
    ? { left: placed.left, top: placed.top }
    : { left: 0, top: 0, visibility: 'hidden' }; // measured at the origin: the width is not capped by the room to the right
  const optionId = (i: number) => `${id}-${i}`;

  // The leading slot is only there when some row has a mark (§10); then every row has one, so the paths line up.
  const anyMark = candidates.some((c) => pickerCallDot(c));

  return createPortal(
    <div
      ref={ref}
      className={styles.picker}
      style={style}
      data-testid="definition-picker"
      // Keeps the focus where it was (a click would move it off the diff / the pane).
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className={styles.title} id={`${id}-title`}>
        {title}
      </div>
      <div role="listbox" aria-labelledby={`${id}-title`} aria-activedescendant={optionId(active)}>
        {candidates.map((c, i) => {
          const dot = pickerCallDot(c);
          return (
            <div
              key={`${c.path}:${c.key ?? ''}:${c.resolved_line}:${c.resolved_char}`}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              className={`${styles.row}${i === active ? ` ${styles.active}` : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => onSelect(c)}
            >
              {/* The §72 call mark. Its title is part of the option's accessible name (the Viewed state is
                  conveyed on purpose); a row without one keeps an empty slot of the same width (§10). */}
              {anyMark ? (
                <span className={styles.mark} data-call-mark-slot="">
                  {dot ? <CallMarkDot dot={dot} /> : null}
                </span>
              ) : null}
              <span className={styles.path}>{`${c.path}:${peekHeaderLine({ decl: c, fromLocalIndex: null })}`}</span>
              <span className={styles.label}>{peekLabel(c)}</span>
              {c.in_diff && c.status ? <DeclStatusBadge status={c.status} /> : null}
            </div>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
