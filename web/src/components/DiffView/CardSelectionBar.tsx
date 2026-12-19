import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { RefObject } from 'react';

import { useT } from '../../i18n';
import type { DiffRow } from '../../api/types';
import { peekBodyWindowOf, peekLineBaseSelector, peekLineSelector } from '../../lib/peekBody';
import type { PeekChain } from '../../lib/peekChain';
import type { PeekCommentsContext } from '../../lib/peekComments';
import { selectionEndRow } from '../../lib/rangeDrag';
import { rawRowsSignature } from '../../lib/rowsSignature';
import type { LineSelection } from '../../lib/rangeDrag';
import { useJumpToRow } from '../../lib/useJumpToRow';
import { useKeepSelectionEndAboveBar } from '../../lib/useRangeGestures';
import { useAppStore } from '../../store';
import { openCardLineComment, useBodyRows, useCardCommentRules } from './cardData';
import { NarrowSelectionBar } from './NarrowSelectionBar';

/** How long a line of a card that is being brought in may take to appear before the Comment gives up (ms). */
const REVEAL_TIMEOUT_MS = 2000;

/**
 * The narrow screen's selection bar for a selection made in a peek card (docs/design.md §92, §10 "範囲と Suggest change"). The host
 * file's `SplitDiff` draws it, so it stays while the selection does — also while the virtual scroll has the card unmounted (the bar
 * is the diff's, not the card's). What it needs of the card's file (rows, which line takes a comment, head) is read from the same
 * source as the card (`useBodyRows`, `useCardCommentRules`), and its Comment goes through the card's own "+" path
 * (`openCardLineComment`).
 */
export function CardSelectionBar({
  sessionId,
  selection,
  chain,
  comments,
  hostPath,
  hostRows,
  gridRef,
  scrollElRef,
  scrollToPeek,
}: {
  sessionId: number;
  /** A selection with `card`, whose host file is `hostPath`. */
  selection: LineSelection & { card: NonNullable<LineSelection['card']> };
  /** The chain the card belongs to. */
  chain: PeekChain;
  comments: PeekCommentsContext | null;
  hostPath: string;
  hostRows: readonly DiffRow[];
  gridRef: RefObject<HTMLElement | null>;
  scrollElRef: RefObject<HTMLElement | null>;
  /** Scrolls the host's virtualizer to the chain's item; `false` when it cannot (the file is dormant, or the item is not there). */
  scrollToPeek: (originRow: number) => boolean;
}) {
  const t = useT();
  const jumpToRow = useJumpToRow(sessionId);
  const { card } = selection;
  const link = chain[card.depth];
  const decl = link?.decl;
  // A placeholder declaration keeps the hooks unconditional when the chain was cut under us (the store drops the selection next).
  const body = useBodyRows(sessionId, decl ?? chain[0].decl);
  const rules = useCardCommentRules(sessionId, decl?.path ?? '', comments, decl ?? chain[0].decl, body.fileRows, body.headSha, true);
  const rows = body.rows;
  const win = useMemo(() => (rows && link ? peekBodyWindowOf(rows, link, chain[card.depth + 1]) : null), [rows, link, chain, card.depth]);
  const selectionEnd = rows ? selectionEndRow(rows, selection) : null;
  const lineEl = useCallback((): HTMLElement | null => {
    const grid = gridRef.current;
    if (!grid || selectionEnd === null) return null;
    const rowSel = peekLineSelector(card.originRow, card.depth, selectionEnd);
    const baseSel = peekLineBaseSelector(card.originRow, card.depth, selectionEnd);
    return (selection.side === 'left' ? (grid.querySelector<HTMLElement>(baseSel) ?? grid.querySelector<HTMLElement>(rowSel)) : grid.querySelector<HTMLElement>(rowSel)) ?? null;
  }, [gridRef, card.originRow, card.depth, selectionEnd, selection.side]);
  const paneEl = useCallback(() => scrollElRef.current, [scrollElRef]);
  // The card's file was read again while the card was unmounted and its text changed: the selection's lines are other lines now
  // (the card does this itself while it is drawn). Not while the rows are still loading.
  const startedOn = selection.card.rowsSig;
  const nowSig = useMemo(() => (body.fileRows ? rawRowsSignature(body.fileRows) : null), [body.fileRows]);
  const stale = startedOn != null && nowSig !== null && startedOn !== nowSig;
  useEffect(() => {
    if (stale && useAppStore.getState().lineSelection === selection) useAppStore.getState().clearLineSelection();
  }, [stale, selection]);
  // Only when the selection is new or its last line moved: not when the card comes back from the virtual scroll (a card that is not
  // drawn is nothing to keep in view).
  const keepKey = useMemo(() => ({ selection, end: selectionEnd }), [selection, selectionEnd]);
  useKeepSelectionEndAboveBar(true, keepKey, lineEl, paneEl);
  const isInView = useCallback((): boolean => {
    const el = lineEl();
    const pane = paneEl();
    if (!el || !pane) return false;
    const r = el.getBoundingClientRect();
    const p = pane.getBoundingClientRect();
    return r.top >= p.top && r.bottom <= p.bottom;
  }, [lineEl, paneEl]);
  // Brings the line in when the card is not drawn (scrolled away, or its file asleep): to the chain's item, then to the line. Gives up —
  // `false`, nothing opens — if the selection changed meanwhile or the line does not come.
  // The latest of what changes while it waits (the card mounting, the file waking up), not what it was when the button was pressed.
  const latest = useRef({ lineEl, scrollToPeek, hostRows, jumpToRow });
  useLayoutEffect(() => {
    latest.current = { lineEl, scrollToPeek, hostRows, jumpToRow };
  });
  const reveal = useCallback(async (): Promise<boolean> => {
    const started = Date.now();
    let jumped = false;
    while (Date.now() - started < REVEAL_TIMEOUT_MS) {
      if (useAppStore.getState().lineSelection !== selection) return false;
      const el = latest.current.lineEl();
      if (el) {
        el.scrollIntoView?.({ block: 'center' });
        return true;
      }
      if (!latest.current.scrollToPeek(card.originRow) && !jumped) {
        // The file is dormant: the same jump as the diff's own selection (the host's origin row), which wakes it.
        jumped = true;
        const origin = latest.current.hostRows[card.originRow];
        const side = origin?.right ? 'right' : 'left';
        const line = origin?.right?.number ?? origin?.left?.number;
        if (line === undefined) return false;
        await latest.current.jumpToRow(hostPath, side, line);
        continue;
      }
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    return false;
  }, [selection, card.originRow, hostPath]);
  const blocked =
    rules.blockReason === 'held'
      ? t('narrow.bar.blocked.held')
      : rules.blockReason === 'head'
        ? t('narrow.bar.blocked.head')
        : selectionEnd === null || !rules.commentable.get(selectionEnd)?.[selection.side] || (win !== null && (selectionEnd < win.start || selectionEnd >= win.end))
          ? t('narrow.bar.blocked.line')
          : null;
  return (
    <NarrowSelectionBar
      selection={selection}
      blocked={blocked}
      sessionId={sessionId}
      path={selection.path}
      isInView={isInView}
      reveal={reveal}
      onOpenComment={(side, line) =>
        openCardLineComment({ card, path: selection.path, side, line, fileRows: body.fileRows ?? undefined, fileCommentable: rules.fileCommentable, commentMode: rules.modes.comment })
      }
      onClear={() => useAppStore.getState().clearLineSelection()}
    />
  );
}
