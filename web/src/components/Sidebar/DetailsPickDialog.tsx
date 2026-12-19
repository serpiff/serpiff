// The shared body of the Details dialogs (Issue #1055, docs/design.md §54 「ダイアログ」): Add assignees,
// Add labels and Set milestone, in the shape of `RequestReviewersDialog` (§43): a search input over a listbox
// of candidates, 250 ms debounce, the older request dropped, ArrowDown/Up between the input and the options,
// Enter in the input, Escape closes (the shell, Escape / Tab and the focus are `Dialog`'s, §48).
//
// `multi`: several can be ticked (Space / click) and one button sends them. Closing the dialog any way at all
// (✕, Escape, the backdrop, the button, Enter) sends what is ticked, once, and nothing when nothing is ticked
// (§54 「複数選択のダイアログを閉じたら反映する」, Issue #1527). Enter decides and closes: on an option it ticks that
// one (an already ticked one stays) and sends the ticks with it; in the input it sends the ticks, or the first
// candidate when nothing is ticked (not while the search is settling). A dialog that goes away without a close
// (unmounted) sends nothing. Not `multi` (Set milestone, Set status): choosing one (Enter or click) sends it at
// once, and closing sends nothing. Either way the dialog closes at the send and `onSubmit` carries on in the
// background (§54 「送ったら閉じる」, Issue #1247): the sections show what is being sent and any failure, so
// nothing here waits. `RequestReviewersDialog`'s styles are shared.

import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useDebouncedValue } from '../NewSessionForm/prLookup';
import { useDetailsCandidates } from '../../api/queries';
import type { DetailsCandidateKind } from '../../api/types';
import { useT } from '../../i18n';
import { isProjectScopeError, scopeTokenSource } from '../../lib/details';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { ScopeNotice } from './ScopeNotice';
import queryStyles from '../NewSessionForm/PickerQueryForm.module.css';
import styles from './RequestReviewersDialog.module.css';

const DEBOUNCE_MS = 250;

interface Props<C> {
  title: string;
  kind: DetailsCandidateKind;
  sessionId: number;
  multi: boolean;
  searchLabel: string;
  emptyText: string;
  /** The submit button (multi). */
  submitLabel?: string;
  keyOf: (c: C) => string;
  /** The accessible name of an option (`aria-label`). */
  nameOf: (c: C, checked: boolean) => string;
  /** What an option shows after the tick box. */
  renderOption: (c: C, checked: boolean) => ReactNode;
  /** Candidates the dialog already has (Set status: the project's options): nothing is fetched, and the
   * search is a case-insensitive part of `nameOf` in the web. */
  localItems?: C[];
  /** Candidates to leave out of the list (already set since the list was read). */
  exclude?: (c: C) => boolean;
  /** Add labels (§54 「ラベルを作る」): picks this holds for (new labels, not in the fetched list) are drawn first,
   * whatever the search says, until they are picked off again. They are rows of the list, so while the list is
   * replaced by a line (searching, a failed fetch, a scope notice) they are not shown either; the picks stay. */
  pinned?: (c: C) => boolean;
  /** A fetched candidate that a pinned pick stands for (the same label, read again after a partial failure) is
   * left out, so the two do not appear side by side. */
  hides?: (candidate: C, pinnedPick: C) => boolean;
  /** A row after the candidates that is not one of them (`Create label "x"`), or null. `settled` is true once
   * the candidates of the query on screen are in (not while typing, debouncing or fetching); `fetched` is the
   * list as the server sent it, `query` the trimmed input, `picked` the live picks (those no longer excluded). */
  trailing?: (ctx: { query: string; settled: boolean; fetched: C[]; picked: ReadonlyMap<string, C> }) => C | null;
  /** What the tick box shows (default `✓` when picked, nothing otherwise). */
  markOf?: (c: C, checked: boolean) => string;
  /** A pick was made (`added`) or taken back; called from the event, not from render. */
  onToggle?: (c: C, added: boolean) => void;
  /** Starts sending the picks and returns at once (`submitInBackground`); the dialog closes right after. */
  onSubmit: (chosen: C[]) => void;
  onClose: () => void;
}

export function DetailsPickDialog<C>({
  title,
  kind,
  sessionId,
  multi,
  searchLabel,
  emptyText,
  submitLabel,
  keyOf,
  nameOf,
  renderOption,
  localItems,
  exclude,
  pinned,
  hides,
  trailing,
  markOf,
  onToggle,
  onSubmit,
  onClose,
}: Props<C>) {
  const t = useT();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  // The picks outlive a change of search: keyed, the candidate kept whole.
  const [picked, setPicked] = useState<ReadonlyMap<string, C>>(new Map());

  const trimmed = query.trim();
  const debounced = useDebouncedValue(trimmed, DEBOUNCE_MS);
  // Emptying the input shows the list at once; typing waits for the debounce.
  const q = trimmed === '' ? '' : debounced;
  const local = localItems !== undefined;
  const candidates = useDetailsCandidates<C>(sessionId, kind, q, !local);
  const needle = trimmed.toLowerCase();
  const items = local
    ? localItems.filter((c) => !exclude?.(c) && nameOf(c, picked.has(keyOf(c))).toLowerCase().includes(needle))
    : candidates.data
      ? candidates.data.items.filter((c) => !exclude?.(c))
      : [];
  // What was picked and has since gone in (a 422 after part of the change landed, then the list was re-read)
  // is no longer a pick: it leaves the count and the next send.
  const live = [...picked.values()].filter((c) => !exclude?.(c));
  const searching = !local && (q !== trimmed || (candidates.isFetching && !candidates.data));
  const settled = !local && q === trimmed && !candidates.isFetching && candidates.isSuccess;
  const lead = pinned ? live.filter(pinned) : [];
  const tail = trailing?.({ query: trimmed, settled, fetched: candidates.data?.items ?? [], picked: new Map(live.map((c) => [keyOf(c), c])) });
  const rows = [...lead, ...items.filter((c) => !pinned?.(c) && !lead.some((p) => hides?.(c, p))), ...(tail ? [tail] : [])];

  function toggle(candidate: C) {
    onToggle?.(candidate, !picked.has(keyOf(candidate)));
    setPicked((prev) => {
      const next = new Map(prev);
      const key = keyOf(candidate);
      if (next.has(key)) next.delete(key);
      else next.set(key, candidate);
      return next;
    });
  }

  function focusOption(index: number) {
    const options = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]');
    if (!options || options.length === 0) return;
    if (index < 0) {
      inputRef.current?.focus();
      return;
    }
    options[Math.min(index, options.length - 1)]?.focus();
  }

  // The one way out of the dialog: sends `chosen` (if any) once, then closes. Every close goes through here,
  // so the button, Enter and ✕ / Escape / the backdrop cannot send twice. It does not send twice because the parent
  // unmounts the dialog in `onClose` (`DetailsPanel`'s close); there is no flag.
  function finish(chosen: C[]) {
    if (chosen.length > 0) onSubmit(chosen);
    onClose();
  }

  /** Enter on `candidate` (multi): ticks it if it is not ticked yet, and sends the ticks with it, without waiting
   * for the state to update. */
  function decide(candidate: C) {
    if (live.some((c) => keyOf(c) === keyOf(candidate))) {
      finish(live);
      return;
    }
    onToggle?.(candidate, true);
    finish([...live, candidate]);
  }

  function choose(candidate: C) {
    if (multi) toggle(candidate);
    else finish([candidate]);
  }

  function onInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return; // confirming an IME conversion
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusOption(0);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (multi && live.length > 0) finish(live);
      else if (!searching && rows[0]) {
        // not a stale list while the search settles
        if (multi) decide(rows[0]);
        else finish([rows[0]]);
      }
    }
  }

  function onOptionKeyDown(candidate: C, index: number) {
    return (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        focusOption(index + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        focusOption(index - 1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (multi) decide(candidate);
        else finish([candidate]);
      } else if (e.key === ' ') {
        e.preventDefault();
        choose(candidate);
      }
    };
  }

  let body;
  if (!local && candidates.isError && !candidates.data && isProjectScopeError(candidates.error)) {
    // Listing the projects to add needs the scope that adding does (§55).
    body = <ScopeNotice mode="change" tokenSource={scopeTokenSource(candidates.error)} />;
  } else if (!local && candidates.isError && !candidates.data) {
    body = (
      <span className={styles.hintError} role="status">
        {t('sidebar.reviewers.candidatesFailed', { message: candidates.error.message })}
      </span>
    );
  } else if (searching) {
    body = (
      <span className={styles.hint} role="status">
        {q === '' ? t('sidebar.details.loadingCandidates') : t('sidebar.reviewers.searching')}
      </span>
    );
  } else if (rows.length === 0) {
    body = (
      <span className={styles.hint} role="status">
        {emptyText}
      </span>
    );
  } else {
    body = (
      <div
        id={listId}
        ref={listRef}
        className={styles.list}
        role="listbox"
        aria-multiselectable={multi ? 'true' : undefined}
        aria-label={t('sidebar.reviewers.candidates')}
      >
        {rows.map((c, i) => {
          const checked = picked.has(keyOf(c));
          const cls = [styles.option, checked ? styles.optionChecked : ''].filter(Boolean).join(' ');
          return (
            <div
              key={keyOf(c)}
              role="option"
              aria-selected={multi ? checked : false}
              aria-label={nameOf(c, checked)}
              tabIndex={-1}
              className={cls}
              onClick={() => choose(c)}
              onKeyDown={onOptionKeyDown(c, i)}
            >
              {multi && (
                <span className={styles.check} aria-hidden="true">
                  {markOf ? markOf(c, checked) : checked ? '✓' : ''}
                </span>
              )}
              {renderOption(c, checked)}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <Dialog title={title} size="sm" isolateKeys initialFocus={inputRef} onClose={() => (multi ? finish(live) : onClose())}>
      <div className={styles.body}>
        <div className={`${queryStyles.row} ${styles.search}`}>
          <input
            ref={inputRef}
            className={queryStyles.input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKeyDown}
            aria-label={searchLabel}
            placeholder={searchLabel}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
        </div>
        {body}
        {multi && (
          <ButtonRow
            className={styles.footer}
            start={<span className={styles.count}>{live.length > 0 ? t('sidebar.reviewers.selected', { n: live.length }) : ''}</span>}
          >
            <Button variant="primary" aria-disabled={live.length === 0} onClick={() => live.length > 0 && finish(live)}>
              {submitLabel}
            </Button>
          </ButtonRow>
        )}
      </div>
    </Dialog>
  );
}
