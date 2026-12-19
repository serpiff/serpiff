// The stack's list (Issue #1336, docs/design.md §74 「ポップオーバー」): the entries of the stacked pull request from the top
// one down, then the base branch. A display component: the data, what a row does (`rowAction`) and what pressing it
// does (`onSelect`) come in as props; the moves themselves (open or create a session, Review and Develop alike) are the
// caller's. The anchor is passed in (the chip, or the "…" button) and the popover is mounted while open (`open && <StackPopover …>`).
//
// Each row is a `<div>` with two siblings, never nested: the row button (position, state, `#N title`, the action's
// word, or a spinner while it is pressed) and a `↗` link to the PR on GitHub. Arrow keys move over the row buttons, the disabled and current ones too (they
// are `aria-disabled`, not `disabled`, so they stay focusable and their `title` can be read); the `↗` links are reached by Tab.

import { useEffect, useRef } from 'react';
import type { KeyboardEvent, RefObject } from 'react';

import type { PrStack, PrStackEntry } from '../../api/types';
import { useT } from '../../i18n';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { pullRequestUrl } from '../../lib/githubUrl';
import { ExternalLinkIcon } from '../ExternalLinkIcon/ExternalLinkIcon';
import { PrStateIcon } from '../Icons/PrStateIcon';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { Popover } from '../Popover/Popover';
import styles from './StackPopover.module.css';

/** What a row does when pressed: `current` is the session on screen (not pressable, drawn by its background), `open` goes to the PR's session,
 * `create` makes one, `disabled` cannot (`reason` is its `title`). */
export type StackRowAction = { kind: 'current' } | { kind: 'open' } | { kind: 'create' } | { kind: 'disabled'; reason: string };

interface Props {
  anchorRef: RefObject<HTMLElement | null>;
  align?: 'start' | 'end';
  stack: PrStack;
  /** For the PR links (`https://github.com/{owner}/{name}/pull/{N}`). */
  repo: { owner: string; name: string };
  rowAction: (entry: PrStackEntry) => StackRowAction;
  onSelect: (entry: PrStackEntry) => void;
  /** A move is going on (a session being made or read): the `open` and `create` rows wait. */
  busy?: boolean;
  /** The row that was pressed and is not finished: it shows a spinner for `kind` (`creating` / `switching`) and keeps the focus
   * (`aria-disabled`). The other rows only wait. */
  pending?: { number: number; kind: 'creating' | 'switching' } | null;
  /** The last re-read failed (the rows are the one before). */
  refreshFailed?: boolean;
  onClose: () => void;
}

const ROW = 'data-stack-row';

export function StackPopover({ anchorRef, align, stack, repo, rowAction, onSelect, busy = false, pending = null, refreshFailed = false, onClose }: Props) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  // The top entry first, as GitHub's stack page lists them.
  const rows = [...stack.entries].sort((a, b) => b.position - a.position);
  const more = stack.total - stack.entries.length;

  // The row of the session on screen (the first row when there is none).
  function homeRow(): HTMLElement | null {
    return panelRef.current?.querySelector<HTMLElement>(`[${ROW}][aria-current]`) ?? panelRef.current?.querySelector<HTMLElement>(`[${ROW}]`) ?? null;
  }
  // Focus starts there, and it is kept in sight (the list can be 100 rows long).
  useEffect(() => {
    const home = homeRow();
    home?.focus({ preventScroll: true });
    home?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  // A re-read that removes the row the focus was on drops it to `<body>`: back to the home row. The element that had the
  // focus inside the panel is kept (`onFocus`), and only its going away (not connected, the focus on `<body>`) moves it;
  // focus that is outside the panel, or on something that is still there, is left alone.
  const focused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const was = focused.current;
    if (was !== null && !was.isConnected && document.activeElement === document.body) {
      focused.current = null;
      homeRow()?.focus({ preventScroll: true });
    }
  });

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const buttons = [...(panelRef.current?.querySelectorAll<HTMLElement>(`[${ROW}]`) ?? [])];
    if (buttons.length === 0) return;
    e.preventDefault();
    // From the row the focus is in: its `↗` link counts as that row's button.
    const line = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-stack-line]');
    const at = buttons.indexOf(line?.querySelector<HTMLElement>(`[${ROW}]`) ?? (document.activeElement as HTMLElement));
    const next =
      e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : at === -1 ? 0 : (at + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
    buttons[next]?.scrollIntoView?.({ block: 'nearest' });
  }

  return (
    <Popover
      anchorRef={anchorRef}
      ref={panelRef}
      role="dialog"
      aria-label={t('stack.heading', { n: stack.number })}
      padding="menu"
      align={align}
      onClose={onClose}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        focused.current = e.target as HTMLElement;
      }}
    >
      <div className={styles.header} data-stack-header="">
        <span className={styles.heading}>{t('stack.heading', { n: stack.number })}</span>
        <a className={styles.link} href={stack.url} title={t('stack.openStack')} aria-label={t('stack.openStack')} {...externalLinkClickHandlers(stack.url)}>
          <ExternalLinkIcon size={12} />
        </a>
      </div>
      <div className={styles.separator} />
      {refreshFailed && (
        <div className={styles.failed} role="status">
          {t('stack.refreshFailed')}
        </div>
      )}
      {more > 0 && <div className={styles.more}>{t('stack.more', { n: more })}</div>}
      {rows.map((entry) => {
        const action = rowAction(entry);
        const movable = action.kind === 'open' || action.kind === 'create';
        const isPending = pending !== null && pending.number === entry.number && movable;
        const waiting = (busy || pending !== null) && movable;
        const inert = action.kind === 'current' || action.kind === 'disabled' || waiting;
        const url = pullRequestUrl(repo, entry.number);
        const word = action.kind === 'open' ? t('stack.open') : action.kind === 'create' ? t('stack.create') : '';
        const reason = action.kind === 'disabled' ? action.reason : isPending ? t(pending.kind === 'creating' ? 'stack.creating' : 'stack.switching') : null;
        const title = reason === null ? entry.title : `${entry.title}\n${reason}`;
        return (
          <div key={entry.number} className={styles.row} data-stack-line="" data-current={action.kind === 'current' ? '' : undefined}>
            <button
              type="button"
              {...{ [ROW]: '' }}
              className={styles.main}
              aria-current={action.kind === 'current' ? 'true' : undefined}
              aria-disabled={inert ? 'true' : undefined}
              title={title}
              data-testid="stack-row"
              data-action={action.kind}
              data-pending={isPending ? '' : undefined}
              aria-busy={isPending ? 'true' : undefined}
              onClick={(e) => {
                // A click does not focus a button in WKWebView: the row takes the focus itself, and keeps it while it works.
                e.currentTarget.focus({ preventScroll: true });
                if (!inert) onSelect(entry);
              }}
            >
              <span className={styles.position}>{entry.position}</span>
              <PrStateIcon state={entry.state === 'merged' ? 'merged' : entry.state === 'closed' ? 'closed' : 'open'} draft={entry.state === 'draft'} size={13} />
              <span className={styles.name}>
                <span className={styles.number}>#{entry.number}</span> {entry.title}
              </span>
              {isPending && <span className={styles.hidden}>{reason}</span>}
              <span className={styles.word}>{isPending ? <RunSpinner size={12} /> : word}</span>
            </button>
            <a className={styles.link} href={url} title={t('stack.openPr', { n: entry.number })} aria-label={t('stack.openPr', { n: entry.number })} {...externalLinkClickHandlers(url)}>
              <ExternalLinkIcon size={12} />
            </a>
          </div>
        );
      })}
      {stack.base_ref !== '' && (
        <div className={styles.base} title={stack.base_ref}>
          <span className={styles.hidden}>{t('stack.baseBranch')} </span>
          {stack.base_ref}
        </div>
      )}
    </Popover>
  );
}
