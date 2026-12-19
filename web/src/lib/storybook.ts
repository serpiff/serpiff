// Pure helpers for Storybook (Issue #161, docs/design.md §21) — kept
// framework-free so they're unit-testable with vitest, same convention as
// `lib/paths.ts`'s `isMarkdownPath`/`isSvgPath`. `isStoryFilePath` itself
// lives in `lib/paths.ts` (alongside those two — same "is this file a
// recognized kind" family) — this module used to re-export it here too, for
// `FileDiffSection.tsx`'s own `isStoryFile` gate, but Issue #161 stage 3
// ("コンポーネントとペアの story", review fix a8) replaced that gate with
// `entry.stories_path !== undefined` (a component's PAIRED story now shows
// the toggle too, not just a story file's own path), so nothing in `web/src`
// imports the re-export from here any more — removed rather than kept
// around unused. `isStoryFilePath` itself is untouched and still used
// server-side-equivalently (`serpiff_core::storybook::is_story_file`, via
// `FileEntry.stories_path`); `lib/paths.test.ts` still tests it directly.

import type { FileEntry, StorybookResponse, StorybookSideState, StoryPair } from '../api/types';
import type { T } from '../i18n';
import { isStoryFilePath } from './paths';

/** Whether either side of `data` is currently `queued`/`building` —
 * `api/queries.ts`'s `useStorybookStatus` polls at
 * `STORYBOOK_POLL_INTERVAL_MS` exactly while this is true, and not at all
 * otherwise (docs/design.md §21 "web": "queued / building の間だけ 1 秒ごとに
 * 取り直す"). Pulled out as its own pure function so the polling decision
 * itself is unit-tested without standing up TanStack Query. */
export function storybookIsInProgress(data: Pick<StorybookResponse, 'base' | 'head'> | undefined): boolean {
  if (!data) return false;
  return isInProgressState(data.base.state) || isInProgressState(data.head.state);
}

function isInProgressState(state: StorybookSideState): boolean {
  return state === 'queued' || state === 'building';
}

/** A side's state is "settled" once it can no longer change on its own —
 * `ready` (the build finished, its `index.json` is final) or `absent`
 * (there was never anything to build on this side at all). `idle`/`queued`/
 * `building`/`failed` are all NOT settled: `idle`/`queued`/`building` can
 * still become `ready`, and `failed` can still become `ready` via `Retry`. */
function isSettledState(state: StorybookSideState): boolean {
  return state === 'ready' || state === 'absent';
}

/**
 * Whether trust is genuinely worth asking for at all — `false` when NEITHER
 * side has a Storybook project to build in the first place (review "s7":
 * "両側 absent なら Trust を求めない"). `StorybookPanel` checks this BEFORE
 * `!data.trusted`, so a story file whose covering project (if any) only
 * exists on, say, an unrelated branch never shows "This builds and runs
 * code from the PR" for code that was never going to run regardless of
 * trust.
 */
export function storybookNeedsTrust(data: Pick<StorybookResponse, 'base' | 'head' | 'trusted'>): boolean {
  return !data.trusted && !(data.base.state === 'absent' && data.head.state === 'absent');
}

/**
 * Whether `StorybookPanel` should fire another build `POST` right now —
 * review "m1": a push that moves the head (the head reconcile refetches
 * this query for the new sha and gets back `idle`) or trusting the session
 * from somewhere else entirely (the header's `Trust this PR`,
 * `lib/lspTrust.ts`) both need to restart the ONE-SHOT "POST on mount"
 * behavior this used to be — a session-wide `idle`-and-trusted side is
 * exactly the signal that nothing has ever actually been queued for
 * whatever `GET` just came back. Checked against BOTH sides (not just one)
 * since a push can leave either — or both — `idle` at once.
 */
export function storybookShouldAutoBuild(data: Pick<StorybookResponse, 'base' | 'head' | 'trusted'>): boolean {
  return data.trusted && (data.base.state === 'idle' || data.head.state === 'idle');
}

/**
 * The `added`/`removed` badge `StoryFrame` shows next to a single-sided
 * story's heading (docs/design.md §21 "web") — `null` while it's genuinely
 * on both sides, AND (review "m3") `null` while the side that's MISSING it
 * hasn't actually settled yet (`idle`/`queued`/`building`/`failed`): a
 * story that's `base: true, head: false` doesn't mean "removed" if the head
 * side simply hasn't finished building — it means "not known yet". Only
 * once the other side is `ready` (its `index.json` was actually checked and
 * came up without this story) or `absent` (there was never anything on
 * that side to check) does "removed"/"added" become a fact rather than a
 * guess.
 */
export function storyBadge(
  story: StoryPair,
  baseState: StorybookSideState,
  headState: StorybookSideState,
): 'added' | 'removed' | null {
  if (story.base && story.head) return null;
  if (story.head && !story.base) return isSettledState(baseState) ? 'added' : null;
  if (story.base && !story.head) return isSettledState(headState) ? 'removed' : null;
  return null; // Neither side has it — shouldn't happen in practice, nothing to badge.
}

/**
 * The one-line status `StorybookPanel` shows below the per-side rows when
 * `stories` is empty (review "m4") — `storybookIsInProgress` gets its OWN
 * wording ("Waiting for the build to finish…"), checked FIRST so a still-
 * running build never falls through to one of the "this is how it turned
 * out" messages below by accident. Once nothing is in progress, the message
 * matches whichever settled state actually explains an empty list: a
 * failure (checked before "both absent" — a side can fail after ever
 * having a project at all, which is the more actionable thing to surface),
 * both sides genuinely having no Storybook project, or the generic case
 * (built fine, just no stories in it — including a `missing_in_index` file,
 * whose own separate notice above this already explains why).
 */
export function storybookEmptyMessage(data: Pick<StorybookResponse, 'base' | 'head'>, t: T): string {
  if (storybookIsInProgress(data)) return t('diff.storybook.waiting');
  if (data.base.state === 'failed' || data.head.state === 'failed') {
    return t('diff.storybook.buildFailedSeeAbove');
  }
  if (data.base.state === 'absent' && data.head.state === 'absent') {
    return t('diff.storybook.noProject');
  }
  return t('diff.storybook.noStories');
}

/** The label `StorybookSideStatus` shows for a side's own `state` — plain
 * enough that `absent`/`failed`'s own `reason`/`log_tail` (shown
 * separately, right under this) don't need to be folded into the same
 * string. */
export function storybookSideStatusText(state: StorybookSideState, t: T): string {
  switch (state) {
    case 'absent':
      return t('diff.storybook.state.absent');
    case 'idle':
      return t('diff.storybook.state.idle');
    case 'queued':
      return t('diff.storybook.state.queued');
    case 'building':
      return t('diff.storybook.state.building');
    case 'ready':
      return t('diff.storybook.state.ready');
    case 'failed':
      return t('common.failed');
  }
}

/** `Side.reason` code → text. Takes `string`, not just `StorybookAbsentReason`,
 * so a code this web doesn't know yet is accepted too: that, or `undefined`,
 * gives `null` and the caller shows no reason line rather than a raw code. */
export function storybookAbsentReasonText(reason: string | undefined, t: T): string | null {
  switch (reason) {
    case 'no_file_at_revision':
      return t('diff.storybook.absentReason.noFileAtRevision');
    case 'no_storybook_project':
      return t('diff.storybook.absentReason.noStorybookProject');
    default:
      return null;
  }
}

/** `3s`/`92s` — deliberately not `1m 32s`: a Storybook build is measured in
 * seconds (docs/design.md §21's own measurements: a few seconds, occasionally
 * tens of seconds for a slow `npm ci`), and a build long enough to reach
 * minutes is already well past what this display is meant to reassure the
 * reader about. */
export function formatElapsedSeconds(seconds: number, t: T): string {
  return t('time.seconds', { n: seconds });
}

/** `<url>iframe.html?id=<id>&viewMode=story` — the 2-up preview frame's own
 * `src` (docs/design.md §21 "web"). `sideUrl` is a ready `StorybookSide.url`
 * (already ending in `/`). */
export function storyIframeUrl(sideUrl: string, storyId: string): string {
  return `${sideUrl}iframe.html?id=${encodeURIComponent(storyId)}&viewMode=story`;
}

/** `<url>index.html?path=/story/<id>` — the "Open in browser" link's target
 * (docs/design.md §21 "web": for poking at controls/interactions that the
 * sandboxed 2-up iframe can't). */
export function storyOpenUrl(sideUrl: string, storyId: string): string {
  return `${sideUrl}index.html?path=/story/${encodeURIComponent(storyId)}`;
}

/**
 * Whether the Storybook dock's open `path` still names SOME changed file's
 * `stories_path` — review "e1", widened in Issue #161 stage 3 (docs/
 * design.md §21 "コンポーネントとペアの story") exactly the way that review's
 * own note anticipated: `files.some((f) => f.path === path)` (story
 * detection was "this exact path is itself a story file" back then) became
 * `files.some((f) => f.stories_path === path)` (a component's paired story
 * counts too, whether or not the story itself is in the diff) without the
 * call site (`StorybookDock.tsx`'s effect) needing to change at all. A push
 * (or any other event that refetches the file list) can drop the component
 * that opened the dock right out of the diff entirely, and `StorybookDock.tsx`
 * closes itself (`setStorybookPanelPath(null)`) the moment this goes
 * `false`, rather than keep showing stories for a file that's no longer
 * part of the review.
 */
export function isStorybookPanelPathValid(path: string, files: Pick<FileEntry, 'stories_path'>[]): boolean {
  return files.some((f) => f.stories_path === path);
}

/**
 * The changed file `storyPath` (the dock's own `path` — a story file,
 * possibly one that was never itself changed, paired with some OTHER
 * changed file — Issue #161 stage 3) IS in `files`, if any — its own diff
 * entry, or a RENAMED entry whose OLD (`kind.from`) path is `storyPath` AND
 * whose new path is still a story file. A rename to a non-story file
 * (`A.stories.tsx` -> `Notes.md`) does not count (Issue #616, docs/design.md
 * §21 "story でないファイルへの改名"): the story is no longer a story at head,
 * so its old path is a story NOT in the diff, same as core's
 * `renamed_story_targets`. `undefined` when `storyPath` has no diff presence.
 *
 * Factored out from `isStoryFileInDiff`/`storybookDockJumpTarget` below so
 * both answer the "is this path (possibly under its OLD name) in the diff,
 * and if so which entry" question identically — review fix c1 found the two
 * functions disagreeing on exactly this (see `storybookDockJumpTarget`'s own
 * doc).
 */
function storyDiffEntry<T extends Pick<FileEntry, 'path' | 'kind'>>(
  storyPath: string,
  files: T[],
): T | undefined {
  return files.find(
    (f) =>
      f.path === storyPath ||
      (f.kind.type === 'renamed' && f.kind.from === storyPath && isStoryFilePath(f.path)),
  );
}

/**
 * Whether `storyPath` (the dock's own `path`) is itself a changed file in
 * `files`, i.e. has its own diff section to jump to. `StorybookDock.tsx`
 * uses this for its own heading badge (`(not in diff)`).
 *
 * Review fix a4: also true when `storyPath` is the OLD (`kind.from`) path of
 * a rename to another story file. Before Issue #599, a component-only
 * change's `stories_path` was resolved against whichever side the pairing
 * was found on (core's `stories_path_for_change`), so it was the story's
 * base-side identity even when the story itself was ALSO renamed to another
 * story file in this diff; since #599 core returns the NEW path there, so
 * that old name no longer arrives, but if it does it still hits the rename
 * entry. Without this, such a story would wrongly show "(not in diff)".
 *
 * Issue #616 (docs/design.md §21): the old name of a rename to a NON-story
 * file (`A.stories.tsx` -> `Notes.md`) is what does arrive now, and it is a
 * story not in the diff (false here): the story isn't one at head any more.
 */
export function isStoryFileInDiff(
  storyPath: string,
  files: Pick<FileEntry, 'path' | 'kind'>[],
): boolean {
  return storyDiffEntry(storyPath, files) !== undefined;
}

/**
 * Which file the dock's heading click (`useJumpTo`'s `jumpTo`) should land
 * on — Issue #161 stage 3 (docs/design.md §21 "コンポーネントとペアの story",
 * review fix a5: derived from `files` directly, rather than a pre-computed
 * `storyInDiff` boolean the caller had to get right on its own). In order:
 *
 * 1. `path` (or the OLD `kind.from` of a rename to a story file — review fix
 *    c1, Issue #616) is some file's own diff entry (`storyDiffEntry`, the SAME check
 *    `isStoryFileInDiff` uses) — jump to THAT entry's own (current) `path`.
 *    Before c1 this step only checked `f.path === path` directly, so a
 *    story renamed in this same diff (`isStoryFileInDiff` already correctly
 *    said "in diff" via `kind.from`) fell through to step 2/3 below and
 *    landed on the component instead — the heading's tooltip ("Go to this
 *    file") and the actual click destination disagreed. The story always
 *    wins over the component that opened the dock, if both happen to still
 *    apply.
 * 2. Otherwise, if `openedFromPath` (the component whose toggle opened the
 *    dock) is STILL in the diff AND its `stories_path` still equals `path`
 *    (nothing moved since the dock was opened) — jump to `openedFromPath`.
 * 3. Otherwise, fall back to whichever file in `files` currently has this
 *    `stories_path` (`openedFromPath` itself may have dropped out of the
 *    diff, or stopped pairing with `path`, since the dock was opened — a
 *    push, say).
 * 4. If NOTHING matches (shouldn't happen while the dock is legitimately
 *    open — `isStorybookPanelPathValid` would have closed it first), falls
 *    back to `path` itself as a last resort.
 */
export function storybookDockJumpTarget(
  path: string,
  openedFromPath: string,
  files: Pick<FileEntry, 'path' | 'stories_path' | 'kind'>[],
): string {
  const storyEntry = storyDiffEntry(path, files);
  if (storyEntry) return storyEntry.path;
  const openedFromStillPaired = files.some(
    (f) => f.path === openedFromPath && f.stories_path === path,
  );
  if (openedFromStillPaired) return openedFromPath;
  return files.find((f) => f.stories_path === path)?.path ?? path;
}
