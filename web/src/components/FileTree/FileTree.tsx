import { useVirtualizer } from '@tanstack/react-virtual';
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useFiles, useSetFileState } from '../../api/queries';
import type { ChangeKind, CheckAnnotation, DeclSummary, FileEntry } from '../../api/types';
import { useT } from '../../i18n';
import { DeclStatusBadge } from '../DeclStatusBadge/DeclStatusBadge';
import { imageSizeSummary } from '../../lib/bytes';
import { declLabel } from '../../lib/decls';
import { matchedPaths, pruneTree } from '../../lib/developFiles';
import { buildFileTree, fileFilterKeys, flattenFiles, flattenTreeRows } from '../../lib/fileTree';
import { isHiddenByViewed } from '../../lib/hideViewed';
import { useAnnotationPlacement } from '../../lib/useSessionAnnotations';
import { AnnotationMark } from '../DiffView/AnnotationMark';
import { isSvgPath } from '../../lib/paths';
import { currentInFileName, fileHeaderText, fileNameMatchesInBasename, markTokens, type FileNameSearchMatch } from '../../lib/search';
import { useJumpTo, type JumpTo } from '../../lib/useJumpTo';
import { useAppStore, useSelectionFor } from '../../store';
import { useFlash } from '../../lib/useFlash';
import { Chevron } from '../Chevron/Chevron';
import { TextInput } from '../Field/TextInput';
import { CheckIcon } from '../Icons/CheckIcon';
import { ExclamationIcon } from '../Icons/ExclamationIcon';
import { useSearchContext } from '../Search/searchContextValue';
import { EmptyMark } from '../Sidebar/EmptyMark';
import { Badge } from '../Badge/Badge';
import styles from './FileTree.module.css';

/**
 * Every row (directory, file, declaration) is this tall, in px (docs/design.md §106): the height a `13px` row with `3px` padding came to before the
 * rows were virtualized. `FileTree` sets it inline on each `.vrow`, and the virtualizer lays rows out by it without measuring them.
 */
const ROW_HEIGHT = 22;

const EMPTY_FILE_NAME_MATCHES: FileNameSearchMatch[] = [];

/** The basename (docs/design.md §20 "検索" 段階 2a "a5"), highlighted where
 * a `FileNameSearchMatch` overlaps it — `fileNameMatchesInBasename`'s own
 * doc explains why only the OVERLAPPING portion, and why `currentPacked` is
 * still compared against each match's ORIGINAL (full-header-text) offset. */
function FileTreeName({
  basename,
  headerTextLength,
  matches,
  currentPacked,
}: {
  basename: string;
  headerTextLength: number;
  matches: FileNameSearchMatch[];
  currentPacked: string | null;
}) {
  if (matches.length === 0) return <>{basename}</>;
  const inBasename = fileNameMatchesInBasename(matches, headerTextLength, basename.length);
  if (inBasename.length === 0) return <>{basename}</>;
  const marked = markTokens(
    [{ content: basename }],
    inBasename.map((m) => ({ start: m.start, end: m.end, current: currentPacked === `${m.origStart}` })),
  );
  return (
    <>
      {marked.map((t, i) =>
        t.mark === 'none' ? (
          <span key={i}>{t.content}</span>
        ) : (
          <mark key={i} className={t.mark === 'current' ? styles.searchCurrentMark : styles.searchMatchMark}>
            {t.content}
          </mark>
        ),
      )}
    </>
  );
}

function changeBadge(kind: ChangeKind): { letter: string; className: string } {
  switch (kind.type) {
    case 'added':
      return { letter: 'A', className: styles.badgeA };
    case 'modified':
      return { letter: 'M', className: styles.badgeM };
    case 'deleted':
      return { letter: 'D', className: styles.badgeD };
    case 'renamed':
      return { letter: 'R', className: styles.badgeR };
  }
}

type JumpFn = JumpTo['jumpTo'];
type SetFileStateFn = (args: Parameters<ReturnType<typeof useSetFileState>['mutate']>[0]) => void;

const NO_ANNOTATIONS: CheckAnnotation[] = [];

interface FileRowProps {
  entry: FileEntry;
  depth: number;
  /** `jumpTo` of `useJumpTo`, as `FileTree` passes it: the same function for as long as the tree lives (§106). */
  onJump: JumpFn;
  /** The file has declaration children to show (`fileDecls` is not empty): it gets the disclosure chevron. */
  hasChildren: boolean;
  /** Whether this file's declaration children are currently shown — lifted
   * up to `FileTree`'s own state (a single `string | null` naming the ONE
   * file currently expanded, not a `Set`; see `FileTree`'s own
   * `expandedDeclFile`) so it survives this row being unmounted: a row is
   * drawn only while it is in view (§106) and its directory is open.
   * Defaults to collapsed for every file regardless of how many
   * declarations it has. */
  childrenExpanded: boolean;
  /** Stable, takes the path (§106): the row makes its own `() => onToggleChildren(entry.path)`. */
  onToggleChildren: (path: string) => void;
  /** Issue #427: this file's CI annotations that bind to its diff (`AnnotationMark`). */
  annotations: readonly CheckAnnotation[];
}

/**
 * One file's row (its declaration children are rows of their own, `DeclRow`). A real component (not
 * inlined into `FileTree`'s render, and declared at module scope, not
 * nested inside `FileTree`) specifically so it can call `useFlash` — a
 * plain helper function invoked once per file from inside `FileTree`'s own
 * render couldn't call hooks at all (conditionally/variably many times per
 * render violates the rules of hooks), and a function *nested inside*
 * `FileTree` would be a fresh component type on every one of `FileTree`'s
 * own re-renders, remounting every row (losing this exact flash state)
 * each time.
 *
 * The highlight is transient, not "is this the selected file": it fades
 * after `useFlash`'s duration rather than staying on indefinitely, since a
 * permanent highlight becomes misleading once the user scrolls the diff
 * pane away from this file on their own.
 *
 * The row is split into two buttons (a disclosure-chevron SLOT, always
 * reserved so every file's badge/name column lines up whether or not that
 * particular file has children, plus the file's own button) rather than
 * one — nesting an interactive chevron inside the file's own full-row
 * button would be invalid HTML (and require `stopPropagation` gymnastics to
 * keep a chevron click from also `selectPath`-ing the file).
 */
const FileRow = memo(function FileRow({
  entry,
  depth,
  onJump,
  hasChildren,
  childrenExpanded,
  onToggleChildren,
  annotations,
}: FileRowProps) {
  const t = useT();
  const selection = useSelectionFor(entry.path);
  // M3 段階 4: a FileTree click is an explicit jump, not a plain
  // selection — see `useJumpTo`'s own contract (reveals a hidden/
  // collapsed target before jumping, which `store.ts`'s raw `jumpTo`
  // itself no longer does).
  // Keyed on `selection.nonce` (not just `selection.path === entry.path`)
  // so re-clicking the same, already-flashing row restarts the flash
  // instead of it being a no-op — same reasoning as FileDiffSection's
  // header flash. j/k navigation goes through the same `selectPath` action,
  // so it flashes the row it lands on too, which is intended.
  // Flash (and so the accent bar `.fileRowActive` carries) only for a
  // FILE-level selection: a declaration selection inside this file marks
  // the declaration row instead, and flashing the file too read as the
  // file also having the cursor. `selection.flash` (docs/design.md §20
  // "検索"): `false` for a search landing (a landing
  // with no covering declaration selects the file with `decl: null` too,
  // but must not flash — see `Selection.flash`'s own doc, `store.ts`).
  // §106: rows are mounted again as the list scrolls, filters or folds, and a mount is not a selection: flash only for a selection made
  // while this row is mounted (its nonce differs from the one it was mounted with). A row that mounts in the same commit as the selection
  // (a jump to a file `h` hid shows it again) does not flash either.
  const [mountedNonce] = useState(selection.nonce);
  const flash = useFlash(
    selection.path === entry.path && selection.decl === null && selection.flash && selection.nonce !== mountedNonce,
    selection.nonce,
  );
  // docs/design.md §20 "検索": `open` gated explicitly —
  // see `FileDiffSection.tsx`'s own `matchCount` doc for why.
  const searchCtx = useSearchContext();
  const matchCount = searchCtx.open ? searchCtx.fileMatchCount(entry.path) : 0;
  // 段階 2a "a5": the tree row's own basename highlighting — see
  // `FileTreeName`'s own doc.
  const basename = entry.path.split('/').pop() ?? entry.path;
  const renameFrom = entry.kind.type === 'renamed' ? entry.kind.from : null;
  const headerTextLength = fileHeaderText(entry.path, renameFrom).length;
  const fileNameMatches = searchCtx.open ? searchCtx.fileNameMatches(entry.path) : EMPTY_FILE_NAME_MATCHES;
  const currentPacked = useAppStore((s) => currentInFileName(fileNameMatches, s.searchCurrent));

  const badge = changeBadge(entry.kind);
  // The durable "cursor" (what `v`/`n`/`p` act on): the selected file when
  // no declaration is selected, else the selected declaration below. Kept
  // apart from the transient `flash` tint so it survives the flash fading.
  const fileCurrent = selection.path === entry.path && selection.decl === null;
  const rowClassName = [
    styles.fileRow,
    flash ? styles.fileRowActive : '',
    fileCurrent ? styles.current : '',
  ].join(' ');
  const rowTitle = entry.too_large ? t('files.rowTooLarge', { path: entry.path }) : entry.path;
  const rowContent = (
    <>
      <span className={`${styles.badge} ${badge.className}`}>{badge.letter}</span>
      {entry.too_large && (
        <span className={styles.largeBadge} title={t('files.tooLargeTitle')}>
          {t('files.large')}
        </span>
      )}
      <span className={entry.viewed ? `${styles.fileName} ${styles.viewedFile}` : styles.fileName}>
        <FileTreeName basename={basename} headerTextLength={headerTextLength} matches={fileNameMatches} currentPacked={currentPacked} />
      </span>
      {/* Issue #305 (docs/design.md §23 "画面"): `viewed` is only so because
          the "Mark generated files as viewed" setting is on. Right after the
          name (which is what gets ellipsized, `flex-shrink: 0` here), so the
          counts and `.markSlot` columns stay put on every row. */}
      {entry.auto_viewed && (
        <Badge look="outline" tone="muted" title={t('common.autoViewedTitle')}>
          {t('common.autoViewed')}
        </Badge>
      )}
      {/* #108: same "bytes instead of +n -n for a raster image" swap as
          `FileHeader.tsx` — a binary image entry's own line counts are
          always 0, so leaving `+n -n` here would read as "unchanged". */}
      <span className={styles.counts}>
        {entry.image && !isSvgPath(entry.path) ? (
          imageSizeSummary(entry.image)
        ) : (
          <>
            {entry.added > 0 && <span className={styles.added}>+{entry.added}</span>}
            {entry.removed > 0 && <span className={styles.removed}>-{entry.removed}</span>}
            {(entry.whitespace ?? 0) > 0 && (
              <span className={styles.indentOnly} title={t('files.indentOnlyLines', { n: entry.whitespace ?? 0 })}>
                ⇥{entry.whitespace}
              </span>
            )}
          </>
        )}
        {matchCount > 0 && (
          <span className={styles.searchMatchBadge} title={t('common.matches', { n: matchCount })}>
            {matchCount}
          </span>
        )}
      </span>
      {/* Issue #427 (docs/design.md §29 "Files の区画"): the heaviest CI annotation level and
          the count, between the counts and the viewed slot. */}
      <AnnotationMark annotations={annotations} />
      <span className={styles.markSlot}>
        {entry.changed_since_viewed ? (
          <span className={styles.changedMark} title={t('common.changedSinceViewed')}>
            <ExclamationIcon size={12} />
          </span>
        ) : (
          entry.viewed && (
            <span className={styles.viewedMark} title={t('common.viewed')}>
              <CheckIcon size={12} />
            </span>
          )
        )}
      </span>
    </>
  );

  return (
    <div className={styles.fileRowWrap} style={{ paddingLeft: 8 + depth * 14 }}>
      <span className={styles.fileToggle}>
        {hasChildren && (
          <button
            type="button"
            className={styles.fileToggleButton}
            onClick={() => onToggleChildren(entry.path)}
            aria-label={childrenExpanded ? t('common.hideDeclarations') : t('common.showDeclarations')}
            title={childrenExpanded ? t('common.hideDeclarations') : t('common.showDeclarations')}
          >
            <Chevron open={childrenExpanded} size={12} />
          </button>
        )}
      </span>
      <button type="button" className={rowClassName} onClick={() => onJump(entry.path, null)} title={rowTitle}>
        {rowContent}
      </button>
    </div>
  );
});

/**
 * One declaration child of the open file (§106): its own row, below the file's. `unchanged` ones and hidden Viewed ones never get here
 * (`flattenTreeRows`, `fileDecls`).
 */
const DeclRow = memo(function DeclRow({
  entry,
  decl,
  depth,
  onJump,
  onSetFileState,
}: {
  entry: FileEntry;
  decl: DeclSummary;
  depth: number;
  onJump: JumpFn;
  onSetFileState: SetFileStateFn;
}) {
  const t = useT();
  const selection = useSelectionFor(entry.path);
  function onClick() {
    // "クリックでそのファイルを展開してアンカー行へスクロール" — expand
    // the file first if it's collapsed; `SplitDiff`'s own scroll-to-
    // declaration effect (keyed off `selection`) then takes over the
    // precise row-level scroll once that file's diff mounts.
    if (entry.collapsed) {
      onSetFileState({ path: entry.path, patch: { collapsed: false } });
    }
    onJump(entry.path, decl.key);
  }
  return (
    <div className={styles.declRowWrap} style={{ paddingLeft: 8 + depth * 14 }}>
      <button
        type="button"
        className={selection.path === entry.path && selection.decl === decl.key ? `${styles.declRow} ${styles.current}` : styles.declRow}
        onClick={onClick}
        title={declLabel(decl, entry.path)}
      >
        <DeclStatusBadge status={decl.status} size="tree" />
        <span className={styles.declName}>{declLabel(decl, entry.path)}</span>
        <span className={styles.markSlot}>
          {decl.changed_since_viewed ? (
            <span className={styles.changedMark} title={t('common.changedSinceViewed')}>
              <ExclamationIcon size={12} />
            </span>
          ) : (
            decl.viewed && (
              <span className={styles.viewedMark} title={t('common.viewed')}>
                <CheckIcon size={12} />
              </span>
            )
          )}
        </span>
      </button>
    </div>
  );
});

/**
 * A directory's row (§106). Drawn again only for a change of its own props: the folded state and the filter's.
 */
const DirRow = memo(function DirRow({
  path,
  name,
  depth,
  collapsed,
  frozen,
  onToggleDir,
}: {
  path: string;
  name: string;
  depth: number;
  collapsed: boolean;
  /** A filter is on (the deferred text): every directory is open and none can be folded (docs/design.md §13「ファイル名の絞り込み」). */
  frozen: boolean;
  onToggleDir: (path: string) => void;
}) {
  return (
    <button
      type="button"
      className={frozen ? `${styles.dirRow} ${styles.dirRowFrozen}` : styles.dirRow}
      style={{ paddingLeft: 8 + depth * 14 }}
      aria-disabled={frozen ? true : undefined}
      onClick={frozen ? undefined : () => onToggleDir(path)}
    >
      <span className={styles.disclosure}>
        <Chevron open={!collapsed} size={12} />
      </span>
      <span className={styles.dirName}>{name}</span>
    </button>
  );
});


interface Props {
  sessionId: number;
}

export function FileTree({ sessionId }: Props) {
  const t = useT();
  const filesQuery = useFiles(sessionId);
  const { boundByPath } = useAnnotationPlacement(sessionId);
  const hideViewed = useAppStore((s) => s.hideViewed);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());
  // The ONE file whose declaration children are currently shown, or `null`
  // for none — a single `string | null`, not a `Set<string>` (2026-09-19,
  // from the real app: "only one file's declarations expanded at a time"),
  // so "expanding a file collapses whichever other one was expanded" falls
  // out of a plain assignment rather than needing separate bookkeeping to
  // enforce it. Lives at THIS level (not a local `useState` inside
  // `FileRow`) specifically so it survives a `FileRow` being unmounted and
  // remounted by collapsing and re-expanding an ancestor directory —
  // session-scoped only (reset on reload), same as `collapsedDirs` right
  // above it, never persisted server-side.
  const [expandedDeclFile, setExpandedDeclFile] = useState<string | null>(null);
  // Drives two things, both reacting to EVERY selection change (`nonce`,
  // which bumps on every `selectPath`/`selectDecl`/`focusUnit` call,
  // including a re-selection that lands on the same target — see
  // `store.ts`'s own doc on `Selection.nonce`), not just a `path`/`decl`
  // value change: two `n` presses landing on two different declarations
  // WITHIN THE SAME FILE share that same path, so a path-only key would see
  // the second as "nothing changed" and skip re-expanding — leaving the
  // cursor invisible if the user had manually collapsed the children in
  // between the two. Adjusted during render (the codebase's usual pattern,
  // see DiffView's `prevConnectionStatus`) rather than in an effect.
  //
  //  - A declaration selection (n/p, a tree click, or a click in the code)
  //    always opens ITS file's children, unconditionally replacing
  //    whichever other file was expanded (even if this file was ALREADY the
  //    one expanded — cheap enough, and re-asserting it is exactly what
  //    re-opens a file the user manually collapsed in between two
  //    selections that share the same path, per the paragraph above).
  //  - A plain file-level selection (a tree click on the file row itself,
  //    j/k, or `focusUnit` from clicking the header) collapses the
  //    currently expanded file ONLY when it's landing on some OTHER file —
  //    landing back on the very file whose children are already shown
  //    (e.g. a click on that file's own row, or `v`/`focusUnit` on it) must
  //    leave it expanded (the user explicitly rejected collapsing in that
  //    case): a plain move within the SAME file never touches
  //    `expandedDeclFile` at all.
  //
  // The previous nonce starts as `null`, not as the live value, so a first
  // mount always reconciles once against whatever is selected rather than
  // silently agreeing with it. Nothing depends on that today — `b` no
  // longer remounts this component (App.tsx hides the sidebar instead of
  // unmounting it, so the reader's expansions survive), and the only real
  // mount happens with a fresh, empty selection — but a mount that
  // disagreed with the store would otherwise stay wrong until the next
  // selection change.
  const selection = useAppStore((s) => s.selection);
  const [prevSelectionNonce, setPrevSelectionNonce] = useState<number | null>(null);
  if (selection.nonce !== prevSelectionNonce) {
    setPrevSelectionNonce(selection.nonce);
    if (selection.decl !== null) {
      setExpandedDeclFile(selection.path);
    } else if (selection.path !== expandedDeclFile) {
      setExpandedDeclFile(null);
    }
  }

  const files = filesQuery.data ?? [];
  // Whole files `hideViewed` hides never enter the tree at all — unlike a
  // partially-viewed file's declaration children (left out by `fileDecls` in
  // `flattenTreeRows`), there's no row here for one to hang off of. Keyed on
  // `filesQuery.data` itself (not the `files` fallback above, a fresh `[]`
  // identity every render while data is still loading) so this doesn't
  // recompute every render for no reason.
  const visibleFiles = useMemo(
    () => (filesQuery.data ?? []).filter((f) => !isHiddenByViewed(f, hideViewed)),
    [filesQuery.data, hideViewed],
  );
  const fullTree = useMemo(() => buildFileTree(visibleFiles), [visibleFiles]);

  // docs/design.md §13「ファイル名の絞り込み」(Issue #1557): the filter box above the tree. Only this tree is cut down — the diff,
  // `j`/`k`/`n`/`p`/`v`, the search and the header's `viewed/total` read the whole list. The text lives in the store (it is the
  // session's, and `/` reaches it). The tree follows the input a render later (`useDeferredValue`, as the Develop `Files` filter
  // does, §103: the list of rows below is made from the deferred values only), and the lower-case keys are made once per list, so a
  // keystroke only matches and prunes.
  const filterText = useAppStore((s) => s.filesFilter);
  const setFilesFilter = useAppStore((s) => s.setFilesFilter);
  const deferredFilter = useDeferredValue(filterText);
  const filtering = deferredFilter.trim() !== '';
  const allFiles = filesQuery.data;
  const filterPaths = useMemo(() => (allFiles ?? []).map((f) => f.path), [allFiles]);
  const filterKeys = useMemo(() => fileFilterKeys(allFiles ?? []), [allFiles]);
  // Matched among every file, hidden ones too: telling "nothing matches" from "all that match are hidden by `h`" needs both.
  const matched = useMemo(() => matchedPaths(filterPaths, filterKeys, deferredFilter), [filterPaths, filterKeys, deferredFilter]);
  const tree = useMemo(() => pruneTree(fullTree, matched), [fullTree, matched]);
  const shownCount = useMemo(() => (filtering ? flattenFiles(tree).length : 0), [filtering, tree]);
  // `/` asks for the focus (and the whole text selected); the request waits in the store until this box is drawn.
  const inputRef = useRef<HTMLInputElement>(null);
  const focusRequest = useAppStore((s) => s.filesFilterFocus);
  useEffect(() => {
    if (focusRequest === null) return;
    inputRef.current?.focus();
    inputRef.current?.select();
    useAppStore.getState().consumeFilesFilterFocus(focusRequest.nonce);
  }, [focusRequest]);
  // Enter opens the first file shown, the same jump as pressing its row; worked out from the box's own text, not the deferred one.
  const { jumpTo } = useJumpTo(sessionId);
  // `useJumpTo`'s `jumpTo` and the mutation's `mutate` are made again when the files, `hideViewed` or the session's state change, but the rows
  // take them as props (§106: they are memoized), so the rows get these, the same functions for as long as the tree lives, calling the latest.
  const jumpRef = useRef(jumpTo);
  const { mutate: setFileState } = useSetFileState(sessionId);
  const setFileStateRef = useRef(setFileState);
  // A layout effect, so a click right after a render already calls the latest.
  useLayoutEffect(() => {
    jumpRef.current = jumpTo;
    setFileStateRef.current = setFileState;
  });
  const stableJump = useCallback<JumpFn>((path, decl, opts) => jumpRef.current(path, decl, opts), []);
  const stableSetFileState = useCallback<SetFileStateFn>((args) => setFileStateRef.current(args), []);
  function onFilterKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // An Enter / Esc that settles or cancels an IME conversion is the IME's.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      const kept = matchedPaths(filterPaths, filterKeys, e.currentTarget.value);
      const first = flattenFiles(pruneTree(fullTree, kept))[0];
      if (first === undefined) return;
      jumpTo(first.path, null);
      e.currentTarget.blur();
    } else if (e.key === 'Escape') {
      // Claimed here (not left to the sidebar card's or a dialog's Esc): it clears the text, or else leaves the box.
      e.preventDefault();
      e.stopPropagation();
      if (e.currentTarget.value !== '') setFilesFilter('');
      else e.currentTarget.blur();
    }
  }

  // Stable, so a row that takes them as props (they are passed to rows made from the deferred values) does not change for a keystroke in the filter box.
  const toggleDir = useCallback((path: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const toggleDeclChildren = useCallback((path: string) => {
    // Collapses if `path` is already the one expanded (the toggle
    // affordance), otherwise expands it — replacing whatever else was
    // expanded, same "at most one" rule the selection effect above follows.
    // A manual expand of a file that isn't the current focus stays exactly
    // that way (nothing here ties it to `selection`): it's the SAME
    // `expandedDeclFile` state either way, so it only collapses once focus
    // later moves to some other file, per that effect's own rule.
    setExpandedDeclFile((prev) => (prev === path ? null : path));
  }, []);

  // §106: the tree as one array of rows (directories, files, the open file's declarations), from the deferred values only (a keystroke in the
  // filter box does not make them again), and only the rows in view (and 20 past each edge) are drawn. Every row is `ROW_HEIGHT` tall, so none
  // is measured; the tree does not scroll to the selection.
  const rows = useMemo(
    () => flattenTreeRows(tree, collapsedDirs, filtering, expandedDeclFile, hideViewed),
    [tree, collapsedDirs, filtering, expandedDeclFile, hideViewed],
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 20,
  });

  return (
    <div className={styles.root}>
      {/* Nothing to filter once the list has loaded empty (while it loads, or when that failed, the box stays). */}
      {!(filesQuery.isSuccess && files.length === 0) && (
      <div className={styles.filter}>
        <TextInput
          ref={inputRef}
          size="sm"
          className={styles.filterInput}
          value={filterText}
          onChange={(e) => setFilesFilter(e.target.value)}
          onKeyDown={onFilterKeyDown}
          placeholder={t('files.filter')}
          aria-label={t('files.filter')}
          spellCheck={false}
          autoComplete="off"
        />
        {filtering && (
          <span className={styles.filterCount} data-files-filter-count>
            {shownCount}
          </span>
        )}
      </div>
      )}
      <div className={styles.list} ref={scrollRef}>
        {filesQuery.isError && (
          <div className={styles.empty}>{t('common.filesLoadFailed', { message: filesQuery.error.message })}</div>
        )}
        {filesQuery.isSuccess && files.length === 0 && (
          <div className={styles.empty}>{t('common.noChangedFilesSession')}</div>
        )}
        {/* `hideViewed` has emptied the tree: the logo, dimmed, with a
            line of its own rather than a repeat of the diff pane's
            message — saying the same sentence twice on one screen read as
            clutter, and the snake staring at nothing says it better
            (2026-09-20, from the real app). `EmptyMark` (shared with
            `CallsTree`) centers within whatever height this panel actually
            has (`EmptyMark.module.css`'s own `flex: 1`, since docs/design.md
            §13's vertical Files/Calls split) — no longer a fixed `60vh` the
            way the diff pane's own "everything viewed" check still is.
            `icon="sleeping"` (Issue #78, `docs/logo/generator/reactions.py`):
            the snake's own dedicated still for this state, shut eyes and no
            tongue, rather than the plain dimmed favicon every other empty
            state keeps. */}
        {filesQuery.isSuccess && files.length > 0 && !filtering && visibleFiles.length === 0 && (
          <EmptyMark text={t('files.nothingLeft')} icon="sleeping" />
        )}
        {/* §13「ファイル名の絞り込み」: nothing is left of what the filter matches — nothing matches, or what does is hidden by `h`. */}
        {filesQuery.isSuccess && files.length > 0 && filtering && shownCount === 0 && (
          <div className={styles.empty}>{matched !== null && matched.size > 0 ? t('files.filterAllHidden') : t('files.filterNoMatch')}</div>
        )}
        <div className={styles.rows} style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((item) => {
            const row = rows[item.index];
            const place = { transform: `translateY(${item.start}px)`, height: ROW_HEIGHT };
            if (row.kind === 'dir') {
              return (
                <div key={`d:${row.path}`} className={styles.vrow} style={place}>
                  <DirRow
                    path={row.path}
                    name={row.name}
                    depth={row.depth}
                    // A filter opens every directory it leaves (what the reader folded is kept, and comes back with the filter gone).
                    collapsed={!filtering && collapsedDirs.has(row.path)}
                    frozen={filtering}
                    onToggleDir={toggleDir}
                  />
                </div>
              );
            }
            if (row.kind === 'decl') {
              return (
                <div key={`c:${row.entry.path}\n${row.decl.key}`} className={styles.vrow} style={place}>
                  <DeclRow entry={row.entry} decl={row.decl} depth={row.depth} onJump={stableJump} onSetFileState={stableSetFileState} />
                </div>
              );
            }
            return (
              <div key={`f:${row.entry.path}`} className={styles.vrow} style={place}>
                <FileRow
                  entry={row.entry}
                  depth={row.depth}
                  onJump={stableJump}
                  hasChildren={row.hasDecls}
                  childrenExpanded={expandedDeclFile === row.entry.path}
                  onToggleChildren={toggleDeclChildren}
                  annotations={boundByPath.get(row.entry.path) ?? NO_ANNOTATIONS}
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
