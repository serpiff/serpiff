// The PR picker (Issue #81, docs/design.md §1 "新規セッションフォーム"): a
// dialog opened from `NewSessionForm`'s PR-number field (a button dressed
// as an input, Issue #494), listing the viewer's open pull requests on the
// selected repo so they don't have to know the number by heart. Its input has
// three states (docs/design.md §1 「PR の検索」, Issue #432): empty shows those
// three sections; a number only narrows them by number and Enter / `OK` confirm
// it (docs/design.md §1 「ピッカーの開き方」); anything else is a GitHub search
// over the repo's pull requests, shown as one list. Picking a row either fills
// the number in (the common case — nothing here creates a session) or, for
// a PR already tracked by a session in this repo, opens that session
// directly (docs/design.md §1: 2026-09-22, moved out of the inline form
// after the real app showed the list ate too much of it).
//
// The shell, Escape / Tab and the focus are `Dialog`'s (docs/design.md §48). Mounted/unmounted by the
// PARENT (`NewSessionForm`'s own `prPicker` state), not always-rendered with an internal `open` flag: this
// dialog is scoped to one `NewSessionForm` instance, so a local
// conditional render is simpler — and it's what makes `usePullRequestPicker`'s
// own `refetchOnMount: 'always'` mean "fresh every time this dialog opens"
// for free: the query's observer genuinely mounts fresh each time, rather
// than needing `SetupDialog`'s own explicit `refetch()`-on-open-effect
// (necessary there only because `useSetup()` itself is never unmounted).

import type { InfiniteData, UseInfiniteQueryResult } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from '../../api/client';
import { usePullRequestPicker, usePullRequestSearch } from '../../api/queries';
import type { PullRequestPickerEntry, PullRequestPickerResponse, PullRequestSearchResponse } from '../../api/types';
import { useT } from '../../i18n';
import { parsePrInput } from '../../lib/prInput';
import type { T } from '../../i18n';
import { Dialog } from '../Dialog/Dialog';
import { filterPullRequests } from './pickerFilter';
import { PickerFilterBar } from './PickerFilterBar';
import type { ChangeOptions } from './PickerFilterBar';
import { PickerQueryForm } from './PickerQueryForm';
import queryStyles from './PickerQueryForm.module.css';
import { parsePrNumber, usePrLookup } from './prLookup';
import { pickerInputMode, searchWarnings } from './prSearch';
import { Button } from '../Button/Button';
import { Badge } from '../Badge/Badge';
import styles from './PullRequestPickerDialog.module.css';
import { PullRequestPickerRowBody } from './PullRequestRowParts';

/** The search runs this long after the last keystroke (docs/design.md §1 「間引き」). */
const SEARCH_DEBOUNCE_MS = 300;

/** GitHub serves no result past the first 1000 (docs/github-api.md §18). */
const SEARCH_RESULT_CAP = 1000;

/** The presets below the dropdowns: the sections' own conditions as a search (docs/design.md §1 「プリセット」). */
const PRESETS = [
  { id: 'reviewRequested', query: 'is:open review-requested:@me' },
  { id: 'yours', query: 'is:open author:@me' },
  { id: 'assigned', query: 'is:open assignee:@me' },
] as const;

const TITLE_ID = 'pull-request-picker-title';

/** The PR picker's three groups (`PullRequestPickerResponse`'s own field
 * names) — used as the section's React `key`/`aria-labelledby` anchor. */
type PickerSectionId = 'review_requested' | 'yours' | 'assigned';

/** One row of the PR picker. A plain `<button type="button">` — not a
 * roving-tabindex list — so Tab/Enter work for free. Nothing here is
 * async: a click either fills the PR-number field in (the common case) or
 * opens an already-tracked session, both handled synchronously by the
 * caller, so there's no per-row busy state to show any more (2026-09-22:
 * this used to create a session and show a spinner, before the dialog
 * itself existed).
 *
 * Two lines (docs/design.md §1 「行」); a closed or merged PR is picked just like an open one.
 *
 * `entry.session_id !== null` reads as muted with a right-aligned "created" pill
 * hint. `aria-label` leads with the action ("Use pull request #123: …" to
 * fill the number in, "Open session for pull request #123: …" for an
 * existing one) rather than relying on the visible row text, which a
 * screen reader would otherwise read in a different order (or never speak
 * "Use" at all). */
function PullRequestPickerRow({ entry, asChoice, onSelect }: { entry: PullRequestPickerEntry; asChoice: boolean; onSelect: () => void }) {
  const t = useT();
  const existing = entry.session_id !== null;
  return (
    <button
      type="button"
      className={`${styles.prRow} ${existing ? styles.prRowExisting : ''}`}
      onClick={onSelect}
      title={entry.title}
      aria-label={t(existing && !asChoice ? 'newSession.prPicker.rowOpen' : 'newSession.prPicker.rowUse', { n: entry.number, title: entry.title })}
    >
      <PullRequestPickerRowBody entry={entry} />
      {/* A fixed-width slot, filled or not: without it the pill pushed the
          relative times of the rows that have one out of line with the
          rest. */}
      <span className={styles.prCreatedSlot}>
        {existing && (
          <Badge look="outline" tone="muted" aria-hidden="true">
            {t('newSession.picker.created')}
          </Badge>
        )}
      </span>
    </button>
  );
}

/**
 * The PR picker's three sections (`Review requested`, `Yours`, then `Assigned`) — a
 * section with no PRs is omitted entirely, and if all are empty this shows
 * one muted line instead (docs/design.md §1). Drafts stay in `Yours`
 * exactly where GitHub's own `updated_at` ordering puts them — never sorted
 * down (a common, expected sight: the viewer reviews their own drafts
 * before requesting review).
 *
 * While `query` (a number) filters the list, a section keeps only the PRs whose number starts
 * with it (and drops the `(N of TOTAL)` suffix, which would no longer describe it);
 * with nothing left, one line says what Enter will do with the typed value.
 *
 * Each section is a `role="group"` labelled by its own heading
 * (`aria-labelledby`), so a screen reader announces which group a row
 * belongs to. A section's label also grows a `(N of TOTAL)` suffix once
 * GitHub's own `*_total` (`search.issueCount`, uncapped by the server's
 * `first: 20`) exceeds how many rows actually came back — the truncation
 * is otherwise invisible, and this is what points the reader at the
 * dialog's own input as the way to reach a PR past the cut.
 */
function PullRequestPickerSections({
  data,
  query,
  asChoice,
  onSelect,
}: {
  data: PullRequestPickerResponse;
  query: string;
  asChoice: boolean;
  onSelect: (entry: PullRequestPickerEntry) => void;
}) {
  const t = useT();
  // `#` alone is the start of a number: not a filter yet.
  const filtering = pickerInputMode(query) !== 'empty';
  // Typed as its own variable, not `[...].filter(...)` inline: a `.filter()`
  // chained straight off the array literal loses the literal's contextual
  // type (TS widens `id` to `string`), so this assigns the untouched array
  // to an explicitly-typed variable first and filters that.
  const allSections: { id: PickerSectionId; label: string; entries: PullRequestPickerEntry[]; total: number }[] = [
    {
      id: 'review_requested',
      label: t('newSession.prPicker.reviewRequested'),
      entries: filterPullRequests(data.review_requested, query),
      total: data.review_requested_total,
    },
    { id: 'yours', label: t('newSession.prPicker.yours'), entries: filterPullRequests(data.yours, query), total: data.yours_total },
    {
      id: 'assigned',
      label: t('newSession.prPicker.assigned'),
      entries: filterPullRequests(data.assigned, query),
      total: data.assigned_total,
    },
  ];
  const sections = allSections.filter((s) => s.entries.length > 0);

  if (sections.length === 0 && filtering) {
    const n = parsePrNumber(query);
    return (
      <span className={styles.hint} role="status">
        {n !== undefined ? t('newSession.prPicker.noMatchesNumber', { n }) : t('common.noMatches')}
      </span>
    );
  }
  if (sections.length === 0) {
    return (
      <span className={styles.hint} role="status">
        {t('newSession.prPicker.none')}
      </span>
    );
  }

  return (
    <div className={styles.prPicker}>
      {sections.map((section) => {
        const labelId = `${TITLE_ID}-${section.id}`;
        const truncated = !filtering && section.total > section.entries.length;
        return (
          <div key={section.id} className={styles.prSection} role="group" aria-labelledby={labelId}>
            <div id={labelId} className={styles.prSectionLabel}>
              {truncated
                ? t('newSession.picker.sectionCount', { label: section.label, n: section.entries.length, total: section.total })
                : section.label}
            </div>
            <div className={styles.prList} data-testid="pr-list">
              {/* Scroll shadows, pure CSS (docs/design.md §1 「セクションの高さ」); see
                  PullRequestPickerDialog.module.css. Order matters: a cover paints over
                  its shadow only while the list sits at that end. */}
              <span className={styles.prShadowTop} aria-hidden="true" />
              <span className={styles.prCoverTop} aria-hidden="true" />
              {section.entries.map((entry) => (
                <PullRequestPickerRow key={entry.number} entry={entry} asChoice={asChoice} onSelect={() => onSelect(entry)} />
              ))}
              <span className={styles.prShadowBottom} aria-hidden="true" />
              <span className={styles.prCoverBottom} aria-hidden="true" />
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface Props {
  /** The repo to list pull requests for — always defined in practice: the
   * caller only mounts this dialog while a repo is selected (the field that
   * opens it is disabled otherwise). */
  repoId: number;
  /** The input's first value: the form's current number, or the character
   * typed on the field that opened this. */
  initialQuery: string;
  /** Select the initial value on open (the form's current number), instead
   * of leaving the cursor after it (a typed character). */
  selectAll: boolean;
  /** Closed with nothing chosen (Escape, backdrop click, the × button) —
   * distinct from `onSubmit`/`onOpenSession` below, which also end the
   * dialog but additionally act on the choice; the caller decides how to
   * close in each case (see `NewSessionForm`'s own handlers). */
  onClose: () => void;
  /** A row with no tracking session was picked, or Enter / `OK` confirmed the
   * typed number (`null`: it was emptied) — the caller writes it to the
   * PR-number field and closes. */
  onSubmit: (number: number | null) => void;
  /** A row already tracked by a session was picked — the caller opens it
   * (same as the form's own 409 "Open session #N" affordance). */
  onOpenSession: (sessionId: number) => void;
  /** Every row is a plain choice of its PR (`onSubmit`), also one that has a session: the Develop mode's
   * `Branch or PR` picks a target, it opens nothing (docs/design.md §59). */
  rowsAreChoices?: boolean;
  /** The narrow screen's search page (docs/design.md §93 「PR の検索」): full screen above the soft keyboard, rows of 48px and
   * controls of 36-40px (the input at 16px), nothing wider than the screen. */
  narrow?: boolean;
  /** A GitHub PR URL is accepted in the input (the narrow sheet's field takes one): it is not searched, and Enter / `OK` hand it
   * over as typed. The start of one (`https://gi`) is not searched either; Enter does nothing for it. */
  onSubmitUrl?: (url: string) => void;
  /** The repository's name, shown small beside the heading (the narrow sheet's repository can be one its select does not show). */
  repoName?: string;
}

/** The one line over the list when a search fails: the rate limit is told apart (docs/design.md §1). */
function searchErrorText(error: unknown, t: T): string {
  if (error instanceof ApiError && error.status === 502 && /rate limit/i.test(error.message)) {
    return t('newSession.prPicker.searchRateLimited');
  }
  return t('newSession.prPicker.searchFailed');
}

/** The warnings for typos, as one line (the first, and how many more). */
function warningText(q: string, t: T): string | null {
  const warnings = searchWarnings(q);
  const first = warnings[0];
  if (!first) return null;
  const text =
    first.kind === 'unknownKey'
      ? t('newSession.prPicker.warnUnknownKey', { token: first.token })
      : t('newSession.prPicker.warnUnknownValue', { token: first.token });
  return warnings.length > 1 ? t('newSession.prPicker.warnMore', { text, n: warnings.length - 1 }) : text;
}

/** The search string the list is for: it follows the input 300ms after the last keystroke, or
 * at once through the returned setter (Enter, a preset, a dropdown). */
function useSettledQuery(value: string, initial: string) {
  const [settled, setSettled] = useState(initial);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return [settled, setSettled] as const;
}

/**
 * The search state's one list (docs/design.md §1 「PR の検索」): 25 rows a page, `Load more (25 of 87)`
 * for the next, a note when GitHub's cap of 1000 cuts it, and one line instead of the list when the
 * search fails.
 */
function PullRequestSearchResults({
  search,
  settled,
  asChoice,
  onSelect,
}: {
  asChoice: boolean;
  search: UseInfiniteQueryResult<InfiniteData<PullRequestSearchResponse>>;
  /** Whether the input's search has settled into a string the query is for. */
  settled: boolean;
  onSelect: (entry: PullRequestPickerEntry) => void;
}) {
  const t = useT();
  if (!settled || search.isPending) {
    return (
      <span className={styles.hint} role="status">
        {t('newSession.prPicker.searching')}
      </span>
    );
  }
  if (search.isError && !search.data) {
    return (
      <span className={styles.hintError} role="status">
        {searchErrorText(search.error, t)}
      </span>
    );
  }
  const pages = search.data?.pages ?? [];
  // A PR updated while paging can come on two pages: once is enough (the number is the row's key).
  const items = [...new Map(pages.flatMap((p) => p.items).map((e) => [e.number, e] as const)).values()];
  const total = pages[pages.length - 1]?.total ?? 0;
  if (items.length === 0) {
    return (
      <span className={styles.hint} role="status">
        {t('common.noMatches')}
      </span>
    );
  }
  return (
    <div
      className={`${styles.prResults} ${search.isPlaceholderData ? styles.prResultsStale : ''}`}
      data-testid="pr-search-results"
      aria-busy={search.isPlaceholderData}
    >
      {items.map((entry) => (
        <PullRequestPickerRow key={entry.number} entry={entry} asChoice={asChoice} onSelect={() => onSelect(entry)} />
      ))}
      {search.hasNextPage && !search.isPlaceholderData && (
        <Button
          size="sm"
          busy={search.isFetchingNextPage}
          className={styles.loadMore}
          aria-disabled={search.isFetchingNextPage}
          onClick={() => {
            // Not `disabled`: the button would lose the focus while it loads.
            if (!search.isFetchingNextPage) void search.fetchNextPage();
          }}
        >
          {search.isFetchingNextPage
            ? t('common.loading')
            : t('newSession.prPicker.loadMore', { n: items.length, total })}
        </Button>
      )}
      {search.isFetchNextPageError && (
        <span className={styles.hintError} role="status">
          {searchErrorText(search.error, t)}
        </span>
      )}
      {total > SEARCH_RESULT_CAP && (
        <span className={styles.hint} role="status">
          {t('newSession.prPicker.capNote', { n: SEARCH_RESULT_CAP })}
        </span>
      )}
    </div>
  );
}

/**
 * Mounted by `NewSessionForm` only while its own `prPicker` is set (see
 * this module's own top-of-file doc for why, vs. `SetupDialog`'s
 * always-mounted-with-an-`open`-flag shape) — so there is no `open` prop
 * here at all; existing IS open, and every hook below runs unconditionally,
 * satisfying the Rules of Hooks trivially.
 *
 * The shell, Escape / Tab and the focus are `Dialog`'s (docs/design.md §48). While a filter dropdown's
 * panel is open its own handler takes the Escape (`onKeyDown` below).
 */
export function PullRequestPickerDialog({
  repoId,
  initialQuery,
  selectAll,
  onClose,
  onSubmit,
  onOpenSession,
  rowsAreChoices = false,
  narrow = false,
  onSubmitUrl,
  repoName,
}: Props) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  // A filter dropdown's panel is open: Escape closes it, not the dialog.
  const dropdownOpen = useRef(false);
  const picker = usePullRequestPicker(repoId);
  const [query, setQuery] = useState(initialQuery);
  const typedMode = pickerInputMode(query);
  // With `onSubmitUrl`: a URL, or the start of one (`parsePrInput` says `empty` for it, `pickerInputMode` `search`), is no search string.
  const urlInput = onSubmitUrl ? parsePrInput(query) : null;
  // Only what has `://` or `github.com/` in it is the start of a URL: `git` or `github` is a search for the word.
  const urlState =
    urlInput === null
      ? null
      : urlInput.kind === 'url'
        ? 'url'
        : urlInput.kind === 'empty' && typedMode === 'search' && /:\/\/|github\.com\//i.test(query)
          ? 'partial'
          : null;
  const mode = urlState === null ? typedMode : 'empty';
  // A character that opened the dialog is not looked up (or searched) at once: the next
  // keystroke is probably coming (the form's current number, selected, is).
  const lookup = usePrLookup(repoId, query, true, 400, !selectAll);
  const [settled, setSettled] = useSettledQuery(query, selectAll ? initialQuery : '');
  const settledSearch = pickerInputMode(settled) === 'search' ? settled.trim() : null;
  const search = usePullRequestSearch(repoId, settledSearch ?? '', mode === 'search' && settledSearch !== null);
  const ignored = mode === 'search' && settledSearch !== null ? (search.isPlaceholderData ? [] : (search.data?.pages[0]?.ignored ?? [])) : [];
  const typedNumber = parsePrNumber(query);
  const warning = mode === 'search' ? warningText(query, t) : null;

  // The input, not the dialog: the first thing to do here is type. Looked up when the focus is taken.
  const firstFocus = () => {
    const input = inputRef.current;
    if (input) {
      input.focus();
      if (selectAll) input.select();
      else input.setSelectionRange(input.value.length, input.value.length);
    }
    return input;
  };

  /** The dropdown's own handler closes its panel on Escape; this one leaves that key alone. */
  const leaveEscapeToDropdown = (e: KeyboardEvent) => e.key === 'Escape' && dropdownOpen.current;

  function handleSelect(entry: PullRequestPickerEntry) {
    if (entry.session_id !== null && !rowsAreChoices) {
      onOpenSession(entry.session_id);
    } else {
      onSubmit(entry.number);
    }
  }

  const onDropdownOpenChange = useCallback((open: boolean) => {
    dropdownOpen.current = open;
  }, []);

  /** A preset or a dropdown rewrote the string: search it at once, input ready to go on typing. */
  function applyQuery(next: string, opts?: ChangeOptions) {
    setQuery(next);
    setSettled(next);
    const input = inputRef.current;
    if (input && !opts?.keepFocus) {
      input.focus();
      input.setSelectionRange(next.length, next.length);
    }
  }

  function onFormSubmit() {
    // A search is run at once, not confirmed; a number (or an empty input) is.
    if (mode === 'search') setSettled(query);
    else if (urlState === 'url') onSubmitUrl?.(query.trim());
    else if (urlState === null) onSubmit(typedNumber ?? null);
  }

  return (
    <Dialog
      title={t('newSession.prPicker.title')}
      size="sm"
      isolateKeys
      headerExtra={repoName !== undefined ? <span className={styles.repoName} title={repoName}>{repoName}</span> : undefined}
      className={`${styles.dialog} ${mode === 'search' ? styles.dialogSearch : ''} ${narrow ? styles.dialogNarrow : ''}`}
      initialFocus={firstFocus}
      onClose={onClose}
      onKeyDown={leaveEscapeToDropdown}
    >
      <PickerQueryForm
        inputRef={inputRef}
        value={query}
        onChange={setQuery}
        ariaLabel={t('newSession.prPicker.filterAria')}
        placeholder={t('newSession.prPicker.placeholder')}
        canSubmit={urlState !== 'partial'}
        narrow={narrow}
        onSubmit={onFormSubmit}
      >
        {lookup.text !== null && (
          <span
            className={`${lookup.isErrorText ? queryStyles.previewError : queryStyles.preview} ${queryStyles.previewClamp}`}
            role="status"
            title={lookup.text}
          >
            {lookup.text}
          </span>
        )}
        {ignored.length > 0 && (
          <span className={styles.warning} role="status">
            {t('newSession.prPicker.ignored', { tokens: ignored.join(t('newSession.prPicker.ignoredSeparator')) })}
          </span>
        )}
        {warning !== null && (
          <span className={styles.warning} role="status">
            {warning}
          </span>
        )}
      </PickerQueryForm>
      <PickerFilterBar
        repoId={repoId}
        // A URL (or its start) is no search string: a dropdown adds its token to an empty one, not to the URL.
        query={urlState !== null ? '' : query}
        onChange={applyQuery}
        onOpenChange={onDropdownOpenChange}
        narrow={narrow}
      />
      <div className={styles.presets} role="group" aria-label={t('newSession.prPicker.presetsAria')}>
        {PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`${styles.preset} ${query.trim() === p.query ? styles.presetOn : ''}`}
            aria-pressed={query.trim() === p.query}
            onClick={() => applyQuery(p.query)}
          >
            {t(`newSession.prPicker.${p.id}`)}
          </button>
        ))}
      </div>
      {urlState !== null ? (
        <span className={styles.hint} role="status">
          {t(urlState === 'url' ? 'newSession.prPicker.urlUse' : 'newSession.prPicker.urlPartial')}
        </span>
      ) : mode === 'search' ? (
        <PullRequestSearchResults search={search} settled={settledSearch !== null} asChoice={rowsAreChoices} onSelect={handleSelect} />
      ) : picker.isError ? (
        <span className={styles.hint} role="status">
          {t('newSession.prPicker.loadFailed')}
        </span>
      ) : picker.data ? (
        <PullRequestPickerSections data={picker.data} query={query} asChoice={rowsAreChoices} onSelect={handleSelect} />
      ) : (
        <span className={styles.hint} role="status">
          {t('newSession.prPicker.loading')}
        </span>
      )}
    </Dialog>
  );
}
