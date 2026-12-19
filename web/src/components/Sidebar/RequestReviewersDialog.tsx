// The dialog behind the Reviewers section's `+` (Issue #840, docs/design.md §43 「依頼を足すダイアログ」):
// a search input over a listbox of candidates, several of which can be ticked before one `Request`.
// Empty input lists the recently requested people (Recent) and GitHub's suggestions (with why each was suggested); typed input searches
// (250 ms debounce, the older request dropped). The shell, Escape / Tab and the focus are `Dialog`'s
// (docs/design.md §48); mounted by `DetailsPanel` only while open.
//
// The input is a plain search box and the list a multi-select listbox whose options take the
// real focus (no combobox / activedescendant). Keys: ArrowDown moves into the list (real focus on the
// option, so Space works); ArrowUp/Down move between options and back up to the input; Space ticks.
// Enter decides and closes: on an option it ticks that one (an already ticked one stays) and sends the ticks
// with it, in the input it sends the ticks (with nothing ticked, the first candidate, unless the search is
// settling). Closing any way at all (✕, Escape, the backdrop, `Request`, Enter) sends what is ticked, once, and
// nothing when nothing is ticked; a dialog unmounted without a close sends nothing (§54 「複数選択のダイアログを
// 閉じたら反映する」, Issue #1527). The request goes on in the background
// (§54 「送ったら閉じる」, Issue #1247): the Reviewers section shows who is being asked, and any failure or what GitHub
// left out is its line (`lib/detailsWrites.ts`); the ones on their way are left out of the candidates.

import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';

import { useRequestReviewers, useReviewerCandidates, useReviewersCache, waitReviewersWritesIdle } from '../../api/queries';
import type { ReviewerCandidate } from '../../api/types';
import { useT } from '../../i18n';
import {
  candidateKey,
  candidatesBody,
  suggestedReasonText,
  visibleCandidates,
} from '../../lib/reviewers';
import { pendingReviewers, submitInBackground, usePending } from '../../lib/detailsWrites';
import { Avatar } from '../Avatar/Avatar';
import { Dialog } from '../Dialog/Dialog';
import { ReviewersIcon } from '../Icons/ReviewersIcon';
import queryStyles from '../NewSessionForm/PickerQueryForm.module.css';
import { useDebouncedValue } from '../NewSessionForm/prLookup';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import styles from './RequestReviewersDialog.module.css';

const LIST_ID = 'request-reviewers-list';
const RECENT_HEADING_ID = 'request-reviewers-recent-heading';
const SUGGESTIONS_HEADING_ID = 'request-reviewers-suggestions-heading';
const DEBOUNCE_MS = 250;

interface Props {
  sessionId: number;
  onClose: () => void;
}

function CandidateRow({
  candidate,
  checked,
  onToggle,
  onKeyDown,
  index,
}: {
  candidate: ReviewerCandidate;
  checked: boolean;
  onToggle: () => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  index: number;
}) {
  const t = useT();
  const reason = suggestedReasonText(candidate.suggested_reason, t);
  return (
    <div
      role="option"
      aria-selected={checked}
      aria-label={candidate.name ? `${candidate.login}${t('common.listSeparator')}${candidate.name}` : candidate.login}
      tabIndex={-1}
      data-index={index}
      className={checked ? `${styles.option} ${styles.optionChecked}` : styles.option}
      onClick={onToggle}
      onKeyDown={onKeyDown}
    >
      <span className={styles.check} aria-hidden="true">
        {checked ? '✓' : ''}
      </span>
      {candidate.kind === 'team' ? (
        <ReviewersIcon size={16} className={styles.teamIcon} />
      ) : (
        <Avatar author={{ login: candidate.login, avatar_url: candidate.avatar_url ?? '', bot: false }} />
      )}
      <span className={styles.optionText}>
        <span className={styles.login}>{candidate.login}</span>
        {candidate.name && <span className={styles.name}>{candidate.name}</span>}
      </span>
      {reason && <span className={styles.reason}>{reason}</span>}
    </div>
  );
}

export function RequestReviewersDialog({ sessionId, onClose }: Props) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  // The picks outlive a change of search: keyed by `candidateKey`, the candidate kept whole.
  const [picked, setPicked] = useState<ReadonlyMap<string, ReviewerCandidate>>(new Map());

  const reviewers = useReviewersCache(sessionId);
  const request = useRequestReviewers(sessionId);
  const qc = useQueryClient();
  const sending = usePending(sessionId);
  const trimmed = query.trim();
  const settled = useDebouncedValue(trimmed, DEBOUNCE_MS);
  // Emptying the input shows the suggestions at once; typing waits for the debounce.
  const q = trimmed === '' ? '' : settled;
  const candidates = useReviewerCandidates(sessionId, q, true);
  const emptyQuery = q === '';
  // The ones being requested are left out too, as the ones already requested are (they are on the way to being).
  const onTheWay = new Set(pendingReviewers(sending).map(candidateKey));
  // The picks still worth sending: what the list leaves out (the author, a pending request, one on its way) is
  // dropped from the picks too, as `DetailsPickDialog` does with `exclude`: asked for since it was ticked, it is not sent again.
  // They stay in `picked`: they are only left out while excluded (a request that is withdrawn counts and is sent again), as `exclude` does there.
  const live = visibleCandidates([...picked.values()], reviewers.data?.author_login ?? null, reviewers.data?.reviewers ?? []).filter(
    (c) => !onTheWay.has(candidateKey(c)),
  );
  const visible = candidates.data
    ? visibleCandidates(candidates.data.items, reviewers.data?.author_login ?? null, reviewers.data?.reviewers ?? []).filter(
        (c) => !onTheWay.has(candidateKey(c)),
      )
    : [];
  // An empty input splits the list into Recent and Suggestions (§43 「直近に依頼した人」); a search is one flat list.
  // The rows, the indexes and Enter's first pick all come from `items`, so they cannot disagree.
  const recent = emptyQuery ? visible.filter((c) => c.recent) : [];
  const rest = emptyQuery ? visible.filter((c) => !c.recent) : visible;
  const items = [...recent, ...rest];
  const searching = q !== trimmed || (candidates.isFetching && !candidates.data);

  function toggle(candidate: ReviewerCandidate) {
    setPicked((prev) => {
      const next = new Map(prev);
      const key = candidateKey(candidate);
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

  // The one way out: sends `chosen` (if any) once, then closes (every close goes through here). It does not send
  // twice because the parent unmounts the dialog in `onClose` (`DetailsPanel`'s close); there is no flag.
  function finish(chosen: ReviewerCandidate[]) {
    if (chosen.length > 0) send(chosen);
    onClose();
  }

  // Enter on a candidate: ticks it (an already ticked one stays) and sends the ticks with it, without waiting for the state.
  function decide(candidate: ReviewerCandidate) {
    finish(live.some((c) => candidateKey(c) === candidateKey(candidate)) ? live : [...live, candidate]);
  }

  function send(chosen: ReviewerCandidate[]) {
    submitInBackground({
      session: sessionId,
      section: 'reviewers',
      change: { kind: 'reviewers', add: chosen },
      send: async () => {
        const result = await request.mutateAsync(candidatesBody(chosen));
        return { notAdded: result.not_added };
      },
      idle: () => waitReviewersWritesIdle(qc, sessionId),
    });
  }

  function onInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return; // confirming an IME conversion
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusOption(0);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (live.length > 0) finish(live);
      else if (!searching && items[0]) decide(items[0]); // not a stale list while the search settles
    }
  }

  function onOptionKeyDown(candidate: ReviewerCandidate, index: number) {
    return (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        focusOption(index + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        focusOption(index - 1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        decide(candidate);
      } else if (e.key === ' ') {
        e.preventDefault();
        toggle(candidate);
      }
    };
  }

  let body;
  if (candidates.isError && !candidates.data) {
    body = (
      <span className={styles.hintError} role="status">
        {t('sidebar.reviewers.candidatesFailed', { message: candidates.error.message })}
      </span>
    );
  } else if (searching) {
    body = (
      <span className={styles.hint} role="status">
        {emptyQuery ? t('sidebar.reviewers.loadingSuggestions') : t('sidebar.reviewers.searching')}
      </span>
    );
  } else if (items.length === 0) {
    body = (
      <span className={styles.hint} role="status">
        {emptyQuery ? t('sidebar.reviewers.noSuggestions') : t('common.noMatches')}
      </span>
    );
  } else {
    const row = (c: ReviewerCandidate, i: number) => (
      <CandidateRow
        key={candidateKey(c)}
        candidate={c}
        index={i}
        checked={picked.has(candidateKey(c))}
        onToggle={() => toggle(c)}
        onKeyDown={onOptionKeyDown(c, i)}
      />
    );
    // The index runs on across both groups so the arrows cross them. An empty group has no heading.
    const group = (id: string, label: string, rows: ReviewerCandidate[], offset: number) =>
      rows.length > 0 && (
        <div role="group" aria-labelledby={id} className={styles.group}>
          <div id={id} role="presentation" className={styles.heading}>
            {label}
          </div>
          {rows.map((c, i) => row(c, offset + i))}
        </div>
      );
    body = (
      <div
        id={LIST_ID}
        ref={listRef}
        className={emptyQuery ? `${styles.list} ${styles.listGrouped}` : styles.list}
        role="listbox"
        aria-multiselectable="true"
        aria-label={t('sidebar.reviewers.candidates')}
      >
        {emptyQuery ? (
          <>
            {group(RECENT_HEADING_ID, t('sidebar.reviewers.recent'), recent, 0)}
            {group(SUGGESTIONS_HEADING_ID, t('sidebar.reviewers.suggestions'), rest, recent.length)}
          </>
        ) : (
          items.map(row)
        )}
      </div>
    );
  }

  return (
    <Dialog title={t('sidebar.reviewers.dialogTitle')} size="sm" isolateKeys initialFocus={inputRef} onClose={() => finish(live)}>
      <div className={styles.body}>
        <div className={`${queryStyles.row} ${styles.search}`}>
          <input
            ref={inputRef}
            className={queryStyles.input}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKeyDown}
            aria-label={t('sidebar.reviewers.search')}
            placeholder={t('sidebar.reviewers.search')}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
        </div>
        {body}
        <ButtonRow
          className={styles.footer}
          start={<span className={styles.count}>{live.length > 0 ? t('sidebar.reviewers.selected', { n: live.length }) : ''}</span>}
        >
          <Button variant="primary" aria-disabled={live.length === 0} onClick={() => live.length > 0 && finish(live)}>
            {t('sidebar.reviewers.request')}
          </Button>
        </ButtonRow>
      </div>
    </Dialog>
  );
}
