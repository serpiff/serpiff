// The common front of the four identifier clicks (Cmd+click peek, Cmd+Option+click implementation,
// Shift jump, Option+click Usages root) in the main diff (`SplitDiff`), a peek card (`PeekPanel`)
// and the full-file pane (`useFullFileLsp`): ask `token-kind` first, and let the caller's own flow
// (the language-server gate, `pinUsagesAt`, the peek toggle, `setPendingDefinition`) run only for
// an `identifier` — docs/design.md §10 "クリックの対象と待っている間の印".

import { fetchTokenKind } from '../api/queries';
import { can } from './capabilities';
import type { Sha } from '../api/types';
import type { IdentAt } from './identifier';
import { isLatestDefinitionClick, nextDefinitionClick } from './lspStartingText';
import type { LspTargetKind } from './peekOutcome';
import type { ToastTone } from './toasts';
import { startClickTrack } from './clickTrack';
import { currentT } from '../i18n';
import { useAppStore, type PendingMarkSurface } from '../store';

/** Where a click landed: enough to find the clicked identifier again by value, for `token-kind` and
 * the pending mark (docs/design.md §10 "クリックの対象と待っている間の印"). */
export interface IdentifierClick {
  /** Which surface the click was made on. */
  surface: PendingMarkSurface;
  sessionId: number;
  path: string;
  /** 1-based line of the clicked side. */
  line: number;
  side: 'left' | 'right';
  ident: IdentAt;
  commit: Sha | null;
  /** A peek card, told apart from other cards of the same `path` (see `PendingMark.cardKey`). */
  cardKey?: string;
  /** The click's position in the viewport and the clicked cell: later texts for the click go to a toast once either has moved off the word (`clickTrack`). */
  point: { x: number; y: number };
  cellEl: HTMLElement;
}

const NOT_IDENTIFIER_KEYS = {
  keyword: 'diff.peek.notIdentifier.keyword',
  string: 'diff.peek.notIdentifier.string',
  comment: 'diff.peek.notIdentifier.comment',
} as const;

/** A click has begun: number it and put its pending mark in the store (shown after
 * `PENDING_MARK_DELAY_MS`). The mark ends where the click's answer lands, see `endIdentifierClick`. */
function clickStarted(click: IdentifierClick, seq: number): void {
  useAppStore.getState().beginPendingMark({
    seq,
    surface: click.surface,
    path: click.path,
    line: click.line,
    side: click.side,
    start: click.ident.start,
    end: click.ident.end,
    commit: click.commit,
    cardKey: click.cardKey,
  });
}

/** The click `seq` is over (answered, refused, dropped or gone): take its pending mark off. A newer
 * click's mark is untouched, so a late answer of an old click cannot clear it. */
export function endIdentifierClick(seq: number): void {
  useAppStore.getState().clearPendingMark(seq);
  // The "opens when it's ready" note ends with the click; a reason shown in its place is shown after this.
  useAppStore.getState().endBusyClickNote(seq);
}

/**
 * Number the click, ask `token-kind`, and call `proceed(seq)` only if the token is an identifier,
 * the click is still the newest, and `isMounted()` still holds. `proceed` reads the owner's
 * current state (rows, peeks, gate) itself, since it runs after the wait. From `proceed` on, the
 * owner ends the click's mark with {@link endIdentifierClick} (or, for an Option+click, the Usages
 * root's answer does).
 */
export function beginIdentifierClick(click: IdentifierClick, isMounted: () => boolean, proceed: (seq: number) => void): void {
  // Nothing happens where code navigation is not offered (`can('codeNavigation')`; an external connection has it, §96).
  if (!can('codeNavigation', useAppStore.getState())) return;
  const seq = nextDefinitionClick();
  // A new click clears the previous click's note (docs/design.md §8 「出ない理由を見せる」 ピーク).
  useAppStore.getState().clearClickNote();
  startClickTrack(seq, click.point, click.cellEl);
  clickStarted(click, seq);
  void fetchTokenKind(click.sessionId, click.path, click.line, click.ident.charStart, click.commit).then(
    (kind) => {
      if (!isMounted()) {
        endIdentifierClick(seq);
        return;
      }
      // A newer click has replaced this one (and its mark).
      if (!isLatestDefinitionClick(seq)) return;
      // The place was redrawn or went away while waiting (its owner cleared the mark): the click is
      // dropped, as one waiting for the language server is when its rows change.
      if (useAppStore.getState().pendingMark?.seq !== seq) return;
      if (kind !== 'identifier') {
        endIdentifierClick(seq);
        // The note is not busy, so it is not cleared by the end above; the order is still end, then show.
        showClickReason(seq, click.point, currentT()(NOT_IDENTIFIER_KEYS[kind]));
        return;
      }
      proceed(seq);
    },
  );
}

/** Says why click `seq` showed nothing (or what it is waiting for), at the click point instead of in a
 * toast (docs/design.md §8 「出ない理由を見せる」 ピーク). A click that is no longer the newest says nothing. */
export function showClickReason(seq: number, point: { x: number; y: number }, text: string, tone: ToastTone = 'info', busy = false): void {
  useAppStore.getState().showClickNote(seq, point, text, tone, busy);
}

/** What `SplitDiff` / `PeekPanel` hand their after-the-wait step: the click's own arguments, so it
 * can be redone against the newest state. */
export interface IdentifierClickArgs {
  rowIndex: number;
  side: 'left' | 'right';
  line: number;
  ident: IdentAt;
  intent: 'peek' | 'jump' | 'usages';
  kind: LspTargetKind;
  clientX: number;
  clientY: number;
  /** The clicked cell: the picker closes only when a scroller holding it scrolls. */
  cellEl: HTMLElement;
  /** The commit the click was made under, as sent to `token-kind` (not re-read after the wait). */
  commit: Sha | null;
}
