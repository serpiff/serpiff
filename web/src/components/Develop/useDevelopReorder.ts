import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react';

import { useT } from '../../i18n';
import { developRowKey } from '../../lib/develop';
import type { DevelopGroup, DevelopRow, DevelopWorktree } from '../../lib/develop';
import { moveByOne, moveToSlot, orderedWorktrees, repoGrabbable, slotAt, worktreeGrabbable } from '../../lib/developOrder';
import type { DevelopOrderChange } from '../../lib/developOrder';

/** The pointer has to travel this far (px) before a press is a drag; a shorter one is the click it always was (docs/design.md §59 「カードと並べ替え」). */
const DRAG_THRESHOLD = 4;
/** Within this distance (px) of the list's top or bottom edge, a drag scrolls it. */
const SCROLL_EDGE = 36;
const SCROLL_MAX_STEP = 14;

interface Gesture {
  kind: 'repo' | 'worktree';
  repoId: number;
  /** The card being moved: its repository's id or its session's id. */
  id: number;
  /** The range's ids in their current order (repositories, or one repository's worktrees). */
  ids: number[];
  card: HTMLElement;
  pointerId: number;
  startY: number;
  startScroll: number;
  started: boolean;
  /** The range's cards' edges in the list's content coordinates, taken when the drag started. */
  tops: number[];
  bottoms: number[];
  left: number;
  width: number;
  /** Half the space between two cards. */
  gapHalf: number;
  slot: number;
  clientY: number;
  frame: number | null;
}

export interface DropLine {
  top: number;
  left: number;
  width: number;
}

export interface DragState {
  kind: 'repo' | 'worktree';
  id: number;
}

function cardSelector(kind: Gesture['kind'], id: number): string {
  return kind === 'repo' ? `[data-repo-card][data-repo-id="${id}"]` : `[data-worktree-card][data-session-id="${id}"]`;
}

/** Whether a press on `target` may start a drag: not on a button other than the one the card's press already means (`+`, `✕`, add session, "…"). */
function startsOn(target: EventTarget | null, currentTarget: HTMLElement, own: (button: Element) => boolean): boolean {
  if (!(target instanceof Element) || !currentTarget.contains(target)) return false;
  const button = target.closest('button');
  return button === null || own(button);
}

/**
 * Reordering the Develop list's cards by the mouse and by ⌥↑ / ⌥↓ (docs/design.md §59 「カードと並べ替え」). The hook only works out the new
 * order and hands it to `onReorder`; the cache and the server are the caller's. Left out (`onReorder` undefined): nothing is grabbable.
 */
export function useDevelopReorder(groups: readonly DevelopGroup[], onReorder: ((change: DevelopOrderChange) => void) | undefined, scrollRef: RefObject<HTMLDivElement | null>) {
  const t = useT();
  const [drag, setDrag] = useState<DragState | null>(null);
  const [line, setLine] = useState<DropLine | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const gesture = useRef<Gesture | null>(null);
  const latest = useRef({ groups, onReorder });
  useEffect(() => {
    latest.current = { groups, onReorder };
  });
  const teardown = useRef<(() => void) | null>(null);

  const showLine = useCallback((g: Gesture) => {
    const from = g.ids.indexOf(g.id);
    if (g.slot === from || g.slot === from + 1) return setLine(null);
    const n = g.tops.length;
    const y = g.slot === 0 ? g.tops[0] - g.gapHalf : g.slot === n ? g.bottoms[n - 1] + g.gapHalf : (g.bottoms[g.slot - 1] + g.tops[g.slot]) / 2;
    // Above the first repository card there is no gap inside the list (it starts at its top edge), and the list clips what is above it:
    // the line is kept inside, over the card's top border.
    const next = { top: Math.max(0, y - 1), left: g.left, width: g.width };
    setLine((prev) => (prev !== null && prev.top === next.top && prev.left === next.left && prev.width === next.width ? prev : next));
  }, []);

  const update = useCallback(
    (g: Gesture) => {
      const scroll = scrollRef.current;
      if (scroll === null) return;
      const top = scroll.getBoundingClientRect().top;
      g.slot = slotAt(g.clientY - top + scroll.scrollTop, g.tops, g.bottoms);
      g.card.style.transform = `translateY(${g.clientY - g.startY + scroll.scrollTop - g.startScroll}px)`;
      showLine(g);
    },
    [scrollRef, showLine],
  );

  /** The press has moved far enough: take the range's cards' edges and let the card follow the pointer. */
  const begin = useCallback(
    (g: Gesture): boolean => {
      const scroll = scrollRef.current;
      if (scroll === null) return false;
      const box = scroll.getBoundingClientRect();
      const rects = g.ids.map((id) => scroll.querySelector(cardSelector(g.kind, id))?.getBoundingClientRect());
      if (rects.some((r) => r === undefined)) return false;
      const found = rects as DOMRect[];
      g.tops = found.map((r) => r.top - box.top + scroll.scrollTop);
      g.bottoms = found.map((r) => r.bottom - box.top + scroll.scrollTop);
      g.left = found[0].left - box.left + scroll.scrollLeft;
      g.width = found[0].width;
      g.startScroll = scroll.scrollTop;
      g.started = true;
      try {
        g.card.setPointerCapture(g.pointerId);
      } catch {
        // The pointer is already gone (or the environment has no capture): the document's listeners still follow it.
      }
      setDrag({ kind: g.kind, id: g.id });
      return true;
    },
    [scrollRef],
  );

  const stop = useCallback(() => teardown.current?.(), []);

  useEffect(() => stop, [stop]);

  /** A press that may become a drag of the card `g.card`. */
  const press = useCallback(
    (e: ReactPointerEvent<HTMLElement>, g: Pick<Gesture, 'kind' | 'repoId' | 'id' | 'ids' | 'gapHalf'>) => {
      if (e.button !== 0 || (e.pointerType === 'touch') || gesture.current !== null) return;
      const card = e.currentTarget.closest<HTMLElement>(g.kind === 'repo' ? '[data-repo-card]' : '[data-worktree-card]');
      if (card === null) return;
      const state: Gesture = { ...g, card, pointerId: e.pointerId, startY: e.clientY, startScroll: 0, started: false, tops: [], bottoms: [], left: 0, width: 0, slot: 0, clientY: e.clientY, frame: null };
      const startX = e.clientX;
      gesture.current = state;

      let cancelled = false;
      let scrolled: HTMLElement | null = null;
      let savedSelect: string | null = null;
      const scrollStep = () => {
        state.frame = null;
        const scroll = scrollRef.current;
        if (!state.started || cancelled || scroll === null) return;
        const box = scroll.getBoundingClientRect();
        const fromTop = state.clientY - box.top;
        const fromBottom = box.bottom - state.clientY;
        const before = scroll.scrollTop;
        if (fromTop < SCROLL_EDGE) scroll.scrollTop -= Math.ceil((1 - Math.max(fromTop, 0) / SCROLL_EDGE) * SCROLL_MAX_STEP);
        else if (fromBottom < SCROLL_EDGE) scroll.scrollTop += Math.ceil((1 - Math.max(fromBottom, 0) / SCROLL_EDGE) * SCROLL_MAX_STEP);
        if (scroll.scrollTop !== before) update(state);
        state.frame = requestAnimationFrame(scrollStep);
      };
      // The wheel (or anything else) scrolled the list under the pointer: the card and the line follow.
      const onScroll = () => {
        if (state.started && !cancelled) update(state);
      };
      /** The card goes back where it was and the line goes; the listeners stay (Esc keeps them until the release, to swallow its click). */
      const undoLook = () => {
        if (state.frame !== null) cancelAnimationFrame(state.frame);
        state.frame = null;
        if (!state.started) return;
        state.card.style.transform = '';
        try {
          state.card.releasePointerCapture(state.pointerId);
        } catch {
          // Not captured any more.
        }
        setDrag(null);
        setLine(null);
      };
      const dispose = () => {
        if (gesture.current !== state) return;
        gesture.current = null;
        teardown.current = null;
        document.removeEventListener('pointermove', onMove, true);
        document.removeEventListener('pointerup', onUp, true);
        document.removeEventListener('pointercancel', abort, true);
        document.removeEventListener('contextmenu', abort, true);
        document.removeEventListener('keydown', onKey, true);
        window.removeEventListener('blur', abort);
        scrolled?.removeEventListener('scroll', onScroll);
        if (savedSelect !== null) document.body.style.userSelect = savedSelect;
        undoLook();
      };
      // No release is coming (or it does not count): nothing is moved, and no click is swallowed.
      function abort() {
        dispose();
      }
      function onMove(ev: PointerEvent) {
        if (ev.pointerId !== state.pointerId) return;
        // The button went up where we were not told (outside the window, over a native menu).
        if (ev.buttons === 0) return abort();
        state.clientY = ev.clientY;
        if (cancelled) return;
        if (!state.started) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - state.startY) < DRAG_THRESHOLD) return;
          if (!begin(state)) return abort();
          window.getSelection()?.removeAllRanges();
          scrolled = scrollRef.current;
          scrolled?.addEventListener('scroll', onScroll);
          // The list's class goes with the drag state, which Esc clears: the page itself keeps text from being selected until the release.
          savedSelect = document.body.style.userSelect;
          document.body.style.userSelect = 'none';
          state.frame = requestAnimationFrame(scrollStep);
        }
        update(state);
      }
      function onUp(ev: PointerEvent) {
        if (ev.pointerId !== state.pointerId) return;
        const started = state.started;
        const from = state.ids.indexOf(state.id);
        const slot = state.slot;
        dispose();
        if (!started) return;
        // The click the release would make (on the heading's toggle, a row) is not a choice: it ends the drag (or the cancelled one).
        const swallow = (e: Event) => {
          e.stopPropagation();
          e.preventDefault();
        };
        window.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', swallow, true), 0);
        if (cancelled || slot === from || slot === from + 1) return;
        const ids = moveToSlot(state.ids, state.id, slot);
        latest.current.onReorder?.(state.kind === 'repo' ? { repoIds: ids } : { repoId: state.repoId, sessionIds: ids });
      }
      function onKey(ev: globalThis.KeyboardEvent) {
        // A press that has not moved far enough is no drag yet: Esc is not ours.
        if (ev.key !== 'Escape' || !state.started || cancelled) return;
        ev.preventDefault();
        ev.stopPropagation();
        cancelled = true;
        undoLook();
      }
      teardown.current = dispose;
      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerup', onUp, true);
      document.addEventListener('pointercancel', abort, true);
      document.addEventListener('contextmenu', abort, true);
      document.addEventListener('keydown', onKey, true);
      window.addEventListener('blur', abort);
    },
    [begin, scrollRef, update],
  );

  /** `onPointerDown` of a repository's heading. */
  const repoPress = (group: DevelopGroup) => {
    if (onReorder === undefined || !repoGrabbable(group)) return undefined;
    return (e: ReactPointerEvent<HTMLElement>) => {
      // The toggle is the heading's own button (a click on it still folds when it does not move); `+` and `✕` never start a drag.
      if (!startsOn(e.target, e.currentTarget, (b) => b.hasAttribute('aria-expanded'))) return;
      press(e, { kind: 'repo', repoId: group.repo.id, id: group.repo.id, ids: latest.current.groups.map((g) => g.repo.id), gapHalf: 3 });
    };
  };

  /** `onPointerDown` of a worktree's card. */
  const worktreePress = (group: DevelopGroup, worktree: DevelopWorktree) => {
    if (onReorder === undefined || !worktreeGrabbable(worktree, group)) return undefined;
    return (e: ReactPointerEvent<HTMLElement>) => {
      if (!startsOn(e.target, e.currentTarget, (b) => b.hasAttribute('data-row-key'))) return;
      const current = latest.current.groups.find((g) => g.repo.id === group.repo.id) ?? group;
      press(e, { kind: 'worktree', repoId: group.repo.id, id: worktree.sessionId!, ids: orderedWorktrees(current).map((w) => w.sessionId!), gapHalf: 1 });
    };
  };

  // After a move by the keys the card's element moves in the DOM, which drops the focus: it goes back to the button the reader was on, once the new order is drawn.
  const signature = groups.map((g) => `${g.repo.id}:${g.worktrees.map((w) => w.sessionId ?? w.creatingKey ?? 'clone').join(',')}`).join('|');
  const refocus = useRef<{ find: () => HTMLElement | null; from: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  useLayoutEffect(() => {
    const pending = refocus.current;
    if (pending === null || pending.from === signature) return;
    refocus.current = null;
    clearTimeout(pending.timer);
    pending.find()?.focus();
  });
  useEffect(
    () => () => {
      if (refocus.current !== null) clearTimeout(refocus.current.timer);
    },
    [],
  );

  const keyMove = (e: KeyboardEvent, ids: number[], id: number, find: () => HTMLElement | null, change: (ids: number[]) => DevelopOrderChange) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const next = moveByOne(ids, id, e.key === 'ArrowUp' ? -1 : 1);
    if (next === null) return;
    if (refocus.current !== null) clearTimeout(refocus.current.timer);
    refocus.current = { find, from: signature, timer: setTimeout(() => (refocus.current = null), 1000) };
    setAnnouncement(t('develop.reorder.moved', { n: next.indexOf(id) + 1, total: next.length }));
    onReorder?.(change(next));
  };

  /** `onKeyDown` of a repository heading's toggle: ⌥↑ / ⌥↓ move the card. */
  const repoKeyDown = (group: DevelopGroup) => {
    if (onReorder === undefined || !repoGrabbable(group)) return undefined;
    return (e: KeyboardEvent<HTMLElement>) =>
      keyMove(e, groups.map((g) => g.repo.id), group.repo.id, () => scrollRef.current?.querySelector<HTMLElement>(`[data-repo-card][data-repo-id="${group.repo.id}"] h3 button`) ?? null, (repoIds) => ({ repoIds }));
  };

  /** `onKeyDown` of a worktree row's button: ⌥↑ / ⌥↓ move the worktree's card. */
  const rowKeyDown = (group: DevelopGroup, worktree: DevelopWorktree, row: DevelopRow) => {
    if (onReorder === undefined || !worktreeGrabbable(worktree, group)) return undefined;
    const key = developRowKey(row);
    return (e: KeyboardEvent<HTMLElement>) =>
      keyMove(
        e,
        orderedWorktrees(group).map((w) => w.sessionId!),
        worktree.sessionId!,
        () => [...(scrollRef.current?.querySelectorAll<HTMLElement>('[data-row-key]') ?? [])].find((el) => el.getAttribute('data-row-key') === key) ?? null,
        (sessionIds) => ({ repoId: group.repo.id, sessionIds }),
      );
  };

  return { drag, line, announcement, repoPress, worktreePress, repoKeyDown, rowKeyDown, enabled: onReorder !== undefined };
}
