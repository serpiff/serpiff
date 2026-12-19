import { useEffect, useRef, useState } from 'react';

import { useFiles } from '../../api/queries';
import { useT } from '../../i18n';
import { isStorybookPanelPathValid, isStoryFileInDiff, storybookDockJumpTarget } from '../../lib/storybook';
import {
  clampStorybookPanelHeight,
  DEFAULT_STORYBOOK_PANEL_HEIGHT,
  MAX_STORYBOOK_PANEL_HEIGHT,
  MIN_STORYBOOK_PANEL_HEIGHT,
  renderedStorybookPanelHeight,
} from '../../lib/storybookPanelHeight';
import { useJumpTo } from '../../lib/useJumpTo';
import { useAppStore } from '../../store';
import { CloseButton } from '../IconButton/CloseButton';
import { StorybookPanel } from './StorybookPanel';
import styles from './StorybookDock.module.css';

/** How far ArrowUp/ArrowDown resize the dock per keypress — same value as
 * `SidebarResizer.tsx`'s own `KEYBOARD_STEP`. */
const KEYBOARD_STEP = 16;

interface Props {
  sessionId: number;
  baseSha: string;
  headSha: string;
  /** `DiffView.tsx`'s own `.root` element height, live via `ResizeObserver`
   * — `null` before the first measurement. Used only to cap the RENDERED
   * height (review "e3"), never the persisted one — see
   * `renderedStorybookPanelHeight`'s own doc. */
  rootHeight: number | null;
}

/**
 * The Storybook dock (Issue #161, docs/design.md §21 "web") — a single,
 * full-width panel below the diff pane's own scroll area
 * (`DiffView.tsx` renders this as a sibling right after `.scrollPane`),
 * showing ONE file's stories at a time without ever replacing that file's
 * own diff (real-app feedback: the reader wants to read the code WHILE
 * looking at the story, not switch between the two). Renders nothing at
 * all while `store.ts`'s `storybookPanelPath` is `null` (the dock closed);
 * `FileHeader.tsx`'s `Stories` toggle (via `FileDiffSection.tsx`) is what
 * opens it, for whichever file's toggle was pressed — pressing a
 * DIFFERENT file's toggle re-points this same dock at that file instead of
 * opening a second one (only one file's stories ever show at once).
 *
 * The dock's own body (`StorybookPanel`/`StoryFrame`) is unchanged from
 * before this component existed — trust prompt, per-side build status,
 * 2-up iframes, Open in browser, all of it. Only where it's mounted (a
 * shared dock instead of inline, per-file) is new.
 */
export function StorybookDock({ sessionId, baseSha, headSha, rootHeight }: Props) {
  const t = useT();
  const path = useAppStore((s) => s.storybookPanelPath);
  const openedFromPath = useAppStore((s) => s.storybookPanelOpenedFromPath);
  const setPath = useAppStore((s) => s.setStorybookPanelPath);
  const height = useAppStore((s) => s.storybookPanelHeight);
  const setHeight = useAppStore((s) => s.setStorybookPanelHeight);
  const { jumpTo } = useJumpTo(sessionId);
  // Issue #604: `StorybookPanel` moves focus here when `Trust this session` is pressed.
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  // Review "e1": closes the dock the instant it's no longer SOME changed
  // file's `stories_path` (a push that stops changing the component that
  // paired with it, in particular) — `isStorybookPanelPathValid` is
  // intentionally its own small function (see that function's own doc for
  // how Issue #161 stage 3 widened it from "is this path still a file in
  // the diff" to this, without this effect itself needing to change at
  // all). `filesQuery.data` is `undefined` until the first successful
  // fetch — this never closes the dock over a load that simply hasn't
  // resolved yet.
  const filesQuery = useFiles(sessionId);
  useEffect(() => {
    if (path === null || filesQuery.data === undefined) return;
    if (!isStorybookPanelPathValid(path, filesQuery.data)) setPath(null);
  }, [path, filesQuery.data, setPath]);

  // Issue #161 stage 3 ("コンポーネントとペアの story"): a paired story that was
  // never itself changed has no diff section of its own — the heading's
  // "go to this file" click falls back to the COMPONENT file whose toggle
  // opened the dock instead (`openedFromPath`), and the heading shows
  // "(not in diff)" so it's clear the two paths differ. `files` defaults to
  // `[]` while the query hasn't resolved yet, same as `storyInDiff` reading
  // `false` in that window — nothing to jump to yet either way.
  const files = filesQuery.data ?? [];
  const storyInDiff = path !== null && isStoryFileInDiff(path, files);

  const [isDragging, setIsDragging] = useState(false);
  // Same "read fresh on every pointermove, don't accumulate a frame-to-
  // frame delta" reasoning as `SidebarResizer.tsx`'s own `dragStart`.
  const dragStart = useRef<{ startY: number; startHeight: number } | null>(null);

  // Review "e5": the resizer element itself unmounts the instant `path`
  // becomes `null` (this component's own early `return null` below removes
  // the WHOLE dock, resizer included, from the DOM) — if that happens while
  // a drag is in progress (the dock closing out from under the pointer,
  // e.g. the `e1` effect above firing mid-drag), the browser silently drops
  // pointer capture along with the element, and `endDrag`'s own cleanup
  // (wired only as that element's OWN event handlers) never runs, leaving
  // `isDragging` stuck `true` (so a later re-open would render the resizer
  // as still "active") and `document.body`'s `.dragging` class — and so
  // every iframe's `pointer-events: none`, `.dragging iframe` in the CSS
  // module — stuck forever.
  //
  // `isDragging` itself is reset during RENDER (React's own "adjusting
  // state when a prop changes" pattern — see `DiffView.tsx`'s
  // `prevConnectionStatus`/`SplitDiff.tsx`'s `prevRows` for the same idiom
  // elsewhere in this codebase), not inside the effect below: doing it in
  // the effect is exactly the unnecessary extra render `react/
  // set-state-in-effect` flags, and `prevPath` only exists to detect "did
  // `path` actually change since last render" so this can't loop.
  const [prevPath, setPrevPath] = useState(path);
  if (path !== prevPath) {
    setPrevPath(path);
    if (path === null) setIsDragging(false);
  }
  // The DOM/ref side of the same cleanup — legitimately effects (a `ref`
  // mutation and a `document.body` class, neither of which is `setState`,
  // so neither is flagged the way `isDragging` above would be). Fires the
  // instant `path` flips to `null`, regardless of how that happened.
  useEffect(() => {
    if (path !== null) return;
    dragStart.current = null;
    document.body.classList.remove(styles.dragging);
  }, [path]);
  // Belt-and-suspenders for the same class: if this component unmounts
  // entirely mid-drag (the whole `DiffView` going away — a session switch —
  // rather than just `path` turning `null`), the effect above never even
  // runs (it needs a re-render with the new `path` to fire, and an unmount
  // has none), so this plain unmount cleanup is what catches THAT case.
  useEffect(() => {
    return () => {
      document.body.classList.remove(styles.dragging);
    };
  }, []);

  if (path === null) return null;

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStart.current = { startY: e.clientY, startHeight: height };
    setIsDragging(true);
    document.body.classList.add(styles.dragging);
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    // The handle sits ABOVE the dock: dragging it UP (a smaller clientY)
    // grows the dock (it eats into the diff pane's own space above), so the
    // sign is inverted from `SidebarResizer.tsx`'s own horizontal drag.
    const dy = dragStart.current.startY - e.clientY;
    setHeight(clampStorybookPanelHeight(dragStart.current.startHeight + dy));
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    dragStart.current = null;
    setIsDragging(false);
    document.body.classList.remove(styles.dragging);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHeight(clampStorybookPanelHeight(height + KEYBOARD_STEP));
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHeight(clampStorybookPanelHeight(height - KEYBOARD_STEP));
    }
  }

  const displayHeight = renderedStorybookPanelHeight(height, rootHeight);
  // Computed once and reused for both the click handler and the `title`
  // below, so the tooltip never promises a different destination than the
  // click actually delivers (review fix a5: the fallback can land somewhere
  // other than `openedFromPath` once that no longer applies).
  const jumpTarget = storybookDockJumpTarget(path, openedFromPath ?? path, files);

  return (
    <>
      <div
        className={isDragging ? `${styles.resizer} ${styles.active}` : styles.resizer}
        role="separator"
        aria-orientation="horizontal"
        aria-valuenow={height}
        aria-valuemin={MIN_STORYBOOK_PANEL_HEIGHT}
        aria-valuemax={MAX_STORYBOOK_PANEL_HEIGHT}
        aria-label={t('diff.storybook.resize')}
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => setHeight(DEFAULT_STORYBOOK_PANEL_HEIGHT)}
        onKeyDown={handleKeyDown}
        title={t('common.resizeHint')}
      />
      <div className={styles.dock} style={{ height: displayHeight }}>
        <div className={styles.header}>
          {/* Same "move to this file in the diff" mechanism as `FileTree`'s
              own file rows — `useJumpTo`'s `jumpTo` reveals a collapsed
              file/hidden-by-`h` file and scrolls to it, same as clicking it
              there would. Issue #161 stage 3 (review fix a5): jumps to the
              story ITSELF when it's in the diff (including under a RENAMED
              entry's old name, review fix c1 — `storybookDockJumpTarget`
              lands on that entry's own, CURRENT path; since Issue #599
              that old name no longer arrives for a rename to a story file,
              and a rename to a non-story file is a story not in the diff,
              Issue #616 / docs/design.md §21), else the component
              whose toggle opened the dock if that's still valid, else
              whichever file currently pairs with this `stories_path` — a
              paired story that was never changed has no diff section of its
              own to land on. `title` is derived from `jumpTarget` itself
              (review fix c1, replacing a separately-computed `storyInDiff`
              boolean that could disagree with where the click actually
              lands — the renamed-story case above is exactly the case where
              they used to). */}
          <button
            type="button"
            className={styles.title}
            onClick={() => jumpTo(jumpTarget, null)}
            title={jumpTarget === path ? t('diff.storybook.goToFile') : t('common.goTo', { target: jumpTarget })}
          >
            {t('diff.storybook.stories', { path })}
          </button>
          {!storyInDiff && (
            <span className={styles.notInDiff} title={t('diff.storybook.notInDiffHint')}>
              {t('diff.storybook.notInDiff')}
            </span>
          )}
          <CloseButton
            ref={closeButtonRef}
            size={20}
            onClick={() => setPath(null)}
            label={t('diff.storybook.closePanel')}
            title={t('common.close')}
          />
        </div>
        <div className={styles.body}>
          {/* `key={path}`, review "d1": without it, switching the dock from
              one file to another reused the SAME `StorybookPanel` instance
              (only its `path` prop changed), so every piece of its own
              internal state — the build mutation's pending/error status
              (Build/Retry disabled, the "Failed to start the build" line),
              a failed side's log-open state, the elapsed-seconds timer —
              carried over from the PREVIOUS file for at least one render,
              and sometimes longer (the mutation object itself doesn't reset
              just because its `path` argument would now be different). A
              fresh `key` forces React to unmount the old instance and mount
              a genuinely new one, the same guarantee `FileDiffSection`'s own
              `key={file.path}` already gives each file's section. */}
          <StorybookPanel
            key={path}
            sessionId={sessionId}
            path={path}
            baseSha={baseSha}
            headSha={headSha}
            closeButtonRef={closeButtonRef}
          />
        </div>
      </div>
    </>
  );
}
