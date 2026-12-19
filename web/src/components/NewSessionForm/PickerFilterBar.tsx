// The six filter dropdowns under the PR picker's input (Issue #432, docs/design.md §1
// 「ドロップダウン」): Author / Label / Assignee / Reviews / State / Sort. The input's string is
// the only state: each button reads it (`prSearch.ts`) and a choice rewrites it, so a hand-written
// qualifier and the dropdown never disagree. The open panel sits in the flow under the buttons (a
// floating one would be clipped by the dialog's own scrolling).

import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useRepoLabelCandidates, useRepoUserCandidates } from '../../api/queries';
import type { UserCandidateRole } from '../../api/queries';
import type { RepoLabelCandidate, RepoUserCandidate } from '../../api/types';
import { useT } from '../../i18n';
import type { Key } from '../../i18n/en';
import { isPressOnLayerAbove, pressOrigin } from '../../lib/searchBar';
import { isFrontDialogOpen } from '../../store';
import { TextInput } from '../Field/TextInput';
import { labelColors } from './labelColor';
import styles from './PickerFilterBar.module.css';
import { useDebouncedValue } from './prLookup';
import {
  currentSort,
  matchOption,
  ME,
  ownedTokens,
  ownedValues,
  qualifier,
  REVIEWS_OPTIONS,
  selectionCount,
  setFilterTokens,
  SORT_OPTIONS,
  STATE_OPTIONS,
  toggleLabel,
} from './prSearch';
import type { FilterId, FilterOption } from './prSearch';

/** GitHub's Pull requests tab order, with State added. */
const FILTERS: readonly FilterId[] = ['author', 'label', 'assignee', 'reviews', 'state', 'sort'];

const BUTTON_KEY: Record<FilterId, Key> = {
  author: 'newSession.prPicker.filter.author',
  label: 'newSession.prPicker.filter.label',
  assignee: 'newSession.prPicker.filter.assignee',
  reviews: 'newSession.prPicker.filter.reviews',
  state: 'newSession.prPicker.filter.state',
  sort: 'newSession.prPicker.filter.sort',
};

const OPTION_KEY: Record<string, Key> = {
  none: 'newSession.prPicker.reviews.none',
  approved: 'newSession.prPicker.reviews.approved',
  changesRequested: 'newSession.prPicker.reviews.changesRequested',
  reviewedByMe: 'newSession.prPicker.reviews.reviewedByMe',
  notReviewedByMe: 'newSession.prPicker.reviews.notReviewedByMe',
  awaitingMe: 'newSession.prPicker.reviews.awaitingMe',
  open: 'newSession.prPicker.state.open',
  closed: 'newSession.prPicker.state.closed',
  merged: 'newSession.prPicker.state.merged',
  'updated-desc': 'newSession.prPicker.sort.updatedDesc',
  'updated-asc': 'newSession.prPicker.sort.updatedAsc',
  'created-desc': 'newSession.prPicker.sort.createdDesc',
  'created-asc': 'newSession.prPicker.sort.createdAsc',
  'comments-desc': 'newSession.prPicker.sort.commentsDesc',
  'comments-asc': 'newSession.prPicker.sort.commentsAsc',
  'best-match': 'newSession.prPicker.sort.bestMatch',
};

/** The candidates are searched 250ms after the last keystroke. */
const CANDIDATE_DEBOUNCE_MS = 250;

/** `keepFocus`: the panel stays open (Label), so the focus is not moved to the main input. */
export interface ChangeOptions {
  keepFocus?: boolean;
}

interface Props {
  repoId: number;
  /** The input's string. */
  query: string;
  /** A choice rewrote the string. */
  onChange: (query: string, opts?: ChangeOptions) => void;
  /** A panel opened or closed (Escape closes the panel before the dialog). */
  onOpenChange: (open: boolean) => void;
  /** The narrow screen's search page: thumb-sized buttons and candidates, nothing wider than the screen. */
  narrow?: boolean;
}

export function PickerFilterBar({ repoId, query, onChange, onOpenChange, narrow = false }: Props) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpenState] = useState<FilterId | null>(null);
  const buttonRefs = useRef<Partial<Record<FilterId, HTMLButtonElement | null>>>({});
  const panelId = useId();

  function setOpen(next: FilterId | null) {
    setOpenState(next);
    onOpenChange(next !== null);
  }

  useEffect(() => {
    if (open === null) return;
    function onPointerDown(e: MouseEvent) {
      const origin = pressOrigin(e.target); // an attachment counts as its owner (§48)
      if (isPressOnLayerAbove(origin, rootRef.current)) return; // a dialog above takes this press (§48)
      if (rootRef.current && origin instanceof Node && !rootRef.current.contains(origin)) {
        setOpenState(null);
        onOpenChange(false);
      }
    }
    // Escape closes the panel, not the dialog (the dialog's own handler leaves it while one is open).
    function onKeyDown(e: KeyboardEvent) {
      if (isFrontDialogOpen() || e.key !== 'Escape') return;
      if (e.isComposing || e.keyCode === 229) return; // cancelling an IME conversion, not closing
      e.stopImmediatePropagation();
      e.preventDefault();
      setOpenState(null);
      onOpenChange(false);
      // Back to the button that opened it.
      buttonRefs.current[open!]?.focus();
    }
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onOpenChange]);

  return (
    <div className={narrow ? `${styles.bar} ${styles.barNarrow}` : styles.bar} ref={rootRef} role="group" aria-label={t('newSession.prPicker.filter.aria')}>
      <div className={styles.buttons}>
        {FILTERS.map((id) => {
          const owned = ownedTokens(query, id);
          const options = optionsOf(id);
          const count = selectionCount(owned, options);
          const active = owned.length > 0;
          const name = t(BUTTON_KEY[id]);
          const shown = count > 1 ? t('newSession.prPicker.filter.count', { name, n: count }) : name;
          return (
            <button
              key={id}
              ref={(el) => {
                buttonRefs.current[id] = el;
              }}
              type="button"
              className={`${styles.button} ${active ? styles.buttonActive : ''}`}
              aria-expanded={open === id}
              aria-controls={open === id ? panelId : undefined}
              aria-label={active ? t('newSession.prPicker.filter.inUse', { name: shown }) : undefined}
              onClick={() => setOpen(open === id ? null : id)}
            >
              {shown}
              <span className={styles.caret} aria-hidden="true">
                ▾
              </span>
            </button>
          );
        })}
      </div>
      {open !== null && (
        <FilterPanel
          key={open}
          panelId={panelId}
          id={open}
          repoId={repoId}
          query={query}
          onChange={onChange}
          onDone={() => setOpen(null)}
        />
      )}
    </div>
  );
}

function optionsOf(id: FilterId): readonly FilterOption[] | null {
  switch (id) {
    case 'reviews':
      return REVIEWS_OPTIONS;
    case 'state':
      return STATE_OPTIONS;
    case 'sort':
      return SORT_OPTIONS;
    default:
      return null;
  }
}

interface PanelProps {
  panelId: string;
  id: FilterId;
  repoId: number;
  query: string;
  onChange: (query: string, opts?: ChangeOptions) => void;
  onDone: () => void;
}

function FilterPanel({ panelId, id, repoId, query, onChange, onDone }: PanelProps) {
  const t = useT();
  const name = t(BUTTON_KEY[id]);
  const hasOwned = ownedTokens(query, id).length > 0;
  // State's `Any` is its clear.
  const showClear = hasOwned && id !== 'state';
  return (
    <div className={styles.panel} id={panelId} role="group" aria-label={name}>
      {id === 'author' || id === 'assignee' ? (
        <PeopleList id={id} repoId={repoId} query={query} onChange={onChange} onDone={onDone} />
      ) : id === 'label' ? (
        <LabelList repoId={repoId} query={query} onChange={onChange} />
      ) : (
        <FixedList id={id} query={query} onChange={onChange} onDone={onDone} />
      )}
      {showClear && (
        <button
          type="button"
          className={styles.clear}
          onClick={() => {
            onChange(setFilterTokens(query, id, []));
            onDone();
          }}
        >
          {t('newSession.prPicker.filter.clear')}
        </button>
      )}
    </div>
  );
}

function Option({
  selected,
  multi,
  onClick,
  children,
}: {
  selected: boolean;
  multi?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" data-testid="filter-option" aria-pressed={selected} className={styles.option} onClick={onClick}>
      <span className={styles.mark} aria-hidden="true">
        {selected ? (multi ? '☑' : '●') : multi ? '☐' : ''}
      </span>
      {children}
    </button>
  );
}

/** Reviews, State and Sort: a fixed list. */
function FixedList({
  id,
  query,
  onChange,
  onDone,
}: {
  id: 'reviews' | 'state' | 'sort';
  query: string;
  onChange: (q: string, opts?: ChangeOptions) => void;
  onDone: () => void;
}) {
  const t = useT();
  const options = (id === 'reviews' ? REVIEWS_OPTIONS : id === 'state' ? STATE_OPTIONS : SORT_OPTIONS) as readonly FilterOption[];
  const owned = ownedTokens(query, id);
  const selectedId = id === 'sort' ? currentSort(query) : (matchOption(owned, options)?.id ?? null);
  function choose(tokens: string[]) {
    onChange(setFilterTokens(query, id, tokens));
    onDone();
  }
  return (
    <div className={styles.list}>
      {id === 'state' && (
        <Option selected={owned.length === 0} onClick={() => choose([])}>
          {t('newSession.prPicker.state.any')}
        </Option>
      )}
      {options.map((o) => (
        <Option key={o.id} selected={selectedId === o.id} onClick={() => choose(o.tokens)}>
          {t(OPTION_KEY[o.id]!)}
        </Option>
      ))}
    </div>
  );
}

/** The panel's search box: its text and the settled text the candidates are fetched with. */
function useCandidateSearch() {
  const [text, setText] = useState('');
  const settled = useDebouncedValue(text.trim(), CANDIDATE_DEBOUNCE_MS);
  return { text, setText, settled };
}

/** Author and Assignee: `@me`, the typed value as is, and the people the repository offers. */
function PeopleList({
  id,
  repoId,
  query,
  onChange,
  onDone,
}: {
  id: 'author' | 'assignee';
  repoId: number;
  query: string;
  onChange: (q: string, opts?: ChangeOptions) => void;
  onDone: () => void;
}) {
  const t = useT();
  const { text, setText, settled } = useCandidateSearch();
  const role: UserCandidateRole = id === 'author' ? 'mentionable' : 'assignable';
  // Nothing is asked for an empty box: the unfiltered list is in no useful order.
  const candidates = useRepoUserCandidates(repoId, role, settled, settled !== '');
  const typed = text.trim();
  const selected = new Set(ownedValues(query, id).map((v) => v.toLowerCase()));
  const people: RepoUserCandidate[] = settled === '' ? [] : (candidates.data?.users ?? []);

  function choose(login: string) {
    onChange(setFilterTokens(query, id, [qualifier(id, login)]));
    onDone();
  }
  const showTyped = typed !== '' && typed.toLowerCase() !== ME;
  const placeholder = t('newSession.prPicker.filter.searchPeople');
  return (
    <>
      <TextInput
        size="sm"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return; // confirming an IME conversion
          if (e.key === 'Enter') {
            e.preventDefault();
            if (typed !== '') choose(typed);
          }
        }}
        aria-label={placeholder}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        autoFocus
      />
      <div className={styles.list}>
        <Option selected={selected.has(ME)} onClick={() => choose(ME)}>
          <span className={styles.login}>{ME}</span>
        </Option>
        {showTyped && (
          <Option selected={selected.has(typed.toLowerCase())} onClick={() => choose(typed)}>
            {t('newSession.prPicker.filter.useTyped', { value: typed })}
          </Option>
        )}
        {people.map((u) => (
          <Option key={u.login} selected={selected.has(u.login.toLowerCase())} onClick={() => choose(u.login)}>
            {u.avatar_url ? (
              <img className={styles.avatar} src={u.avatar_url} alt="" loading="lazy" referrerPolicy="no-referrer" />
            ) : (
              <span className={styles.avatar} aria-hidden="true" />
            )}
            <span className={styles.login}>{u.login}</span>
            {u.name && <span className={styles.name}>{u.name}</span>}
          </Option>
        ))}
      </div>
    </>
  );
}

/** Label: the repository's labels in their colors; any number can be on. The typed value is a row too
 * (also when the candidates fail or none match). */
function LabelList({
  repoId,
  query,
  onChange,
}: {
  repoId: number;
  query: string;
  onChange: (q: string, opts?: ChangeOptions) => void;
}) {
  const t = useT();
  const { text, setText, settled } = useCandidateSearch();
  const candidates = useRepoLabelCandidates(repoId, settled, true);
  const selected = new Set(ownedValues(query, 'label').map((v) => v.toLowerCase()));
  const labels: RepoLabelCandidate[] = candidates.data?.labels ?? [];
  const typed = text.trim();
  const showTyped = typed !== '' && !labels.some((l) => l.name.toLowerCase() === typed.toLowerCase());
  // The panel stays open, and the focus is not moved to the main input: more labels are probably coming.
  const toggle = (name: string) => onChange(toggleLabel(query, name), { keepFocus: true });
  const placeholder = t('newSession.prPicker.filter.searchLabels');
  return (
    <>
      <TextInput
        size="sm"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return; // confirming an IME conversion
          if (e.key === 'Enter') e.preventDefault();
        }}
        aria-label={placeholder}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        autoFocus
      />
      {(showTyped || labels.length > 0) && (
        <div className={styles.list}>
          {showTyped && (
            <Option multi selected={selected.has(typed.toLowerCase())} onClick={() => toggle(typed)}>
              {t('newSession.prPicker.filter.useTyped', { value: typed })}
            </Option>
          )}
          {labels.map((l) => {
            const colors = labelColors(l.color);
            return (
              <Option key={l.name} multi selected={selected.has(l.name.toLowerCase())} onClick={() => toggle(l.name)}>
                <span className={styles.swatch} style={colors ? { background: colors.background } : undefined} aria-hidden="true" />
                <span className={styles.login}>{l.name}</span>
                {l.description && <span className={styles.name}>{l.description}</span>}
              </Option>
            );
          })}
        </div>
      )}
      {candidates.isError ? (
        <span className={styles.hintError} role="status">
          {t('newSession.prPicker.filter.labelsFailed')}
        </span>
      ) : !candidates.data ? (
        <span className={styles.hint} role="status">
          {t('common.loading')}
        </span>
      ) : labels.length === 0 && !showTyped ? (
        <span className={styles.hint} role="status">
          {t('common.noMatches')}
        </span>
      ) : null}
    </>
  );
}
