import { MutationObserver, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { ApiError, apiDelete, apiPost, apiPut, postReviewRequestsSeen, putReviewRequestDismissed } from './client';
import {
  applyDeclStatesToFileDiff,
  applyFileStateResponse,
  applyFirstFileStateResponseAnticipatingFold,
  applyPrimaryFileStateResponse,
  createSessionMutationOptions,
  deleteRepoMutationOptions,
  deleteSessionMutationOptions,
  fileDiffQueryOptions,
  dismissReviewRequestMutationOptions,
  markReviewRequestsSeenMutationOptions,
  invalidateViewedDependentQueries,
  isAllDiffsInvalidated,
  keys,
  lspStatusSignature,
  layoutFoldPutFailure,
  refreshBranchPrMutationOptions,
  registerRepoMutationOptions,
  relocateRepoMutationOptions,
  resetFoldsForLayoutSwitch,
  setFileStateMutationOptions,
  updateSettingsMutationOptions,
  onRepoDeleted,
  onSessionDeleted,
  optimisticFileDiffDecls,
  seedDiffCaches,
  withPatchedAllDiffsFileDiff,
  withSessionLastOpened,
  mirrorLastOpenedIntoList,
} from './queries';
import { addNote, getNotes, removeSessionNotes } from '../lib/worktreeNotesStore';
import { useAppStore } from '../store';
import type {
  AllDiffsResponse,
  DeclEntry,
  DeclStateResponse,
  FileDiff,
  FileEntry,
  FileStateResponse,
  LspStatusResponse,
  SessionInfo,
  RenderedDiffResponse,
  ReviewRequestEntry,
  ReviewRequestsResponse,
  SessionFileDiff,
  SessionRecord,
  StatePatchBody,
} from './types';

// `deleteSessionMutationOptions`'s own tests (bottom of this file) need to
// control exactly when the DELETE settles (so they can unsubscribe a
// `MutationObserver` mid-flight, the same "observer gone before the DELETE
// resolves" shape Issue #173 was about) — mocking only `apiDelete` here,
// with every other export left real, is the least invasive way to get that
// without threading a test-only `mutationFn` override through production
// code.
vi.mock('./client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./client')>();
  return { ...actual, apiDelete: vi.fn(), apiPost: vi.fn(), apiPut: vi.fn(), postReviewRequestsSeen: vi.fn(), putReviewRequestDismissed: vi.fn() };
});

function fileEntry(overrides: Partial<FileEntry> = {}): FileEntry {
  return {
    path: 'a.go',
    kind: { type: 'modified' },
    added: 1,
    removed: 1,
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    generated: false,
    viewed_pattern: false,
    auto_viewed: false,
    too_large: false,
    decls: null,
    ...overrides,
  };
}

function declEntry(overrides: Partial<DeclEntry> = {}): DeclEntry {
  return {
    key: 'func:Foo',
    kind: 'func',
    name: 'Foo',
    status: 'modified',
    segments: [{ start: 0, end: 3 }],
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    name_span: null,
    ...overrides,
  };
}

function declState(overrides: Partial<DeclStateResponse> = {}): DeclStateResponse {
  return {
    path: 'a.go',
    key: 'func:Foo',
    viewed: true,
    collapsed: true,
    viewed_hash: 'h',
    changed_since_viewed: false,
    since_viewed: false,
    ...overrides,
  };
}

function response(overrides: Partial<FileStateResponse> = {}): FileStateResponse {
  return {
    path: 'a.go',
    viewed: true,
    collapsed: true,
    viewed_hash: 'h',
    changed_since_viewed: false,
    decls: null,
    auto_viewed: false,
    since_viewed: false,
    ...overrides,
  };
}

describe('applyFileStateResponse', () => {
  it("updates the matching file's own viewed/collapsed/changed_since_viewed, leaving other files alone", () => {
    const files = [fileEntry({ path: 'a.go' }), fileEntry({ path: 'b.go', viewed: true, collapsed: true })];
    const data = response({ path: 'a.go', viewed: true, collapsed: true, changed_since_viewed: false });

    const { files: next } = applyFileStateResponse(files, undefined, 'a.go', data);

    expect(next?.find((f) => f.path === 'a.go')).toMatchObject({
      viewed: true,
      collapsed: true,
      changed_since_viewed: false,
    });
    // Untouched: same object identity, not just equal values.
    expect(next?.find((f) => f.path === 'b.go')).toBe(files[1]);
  });

  it("replaces the file's own since_viewed (Issue #1510) with the response's, and keeps it when the response omits it", () => {
    const files = [fileEntry({ path: 'a.yaml', changed_since_viewed: true, since_viewed: true })];
    const viewed = response({ path: 'a.yaml', viewed: true, changed_since_viewed: false, since_viewed: false });
    expect(applyFileStateResponse(files, undefined, 'a.yaml', viewed).files?.[0].since_viewed).toBe(false);
    const fold = response({ path: 'a.yaml', changed_since_viewed: true, since_viewed: true });
    expect(applyFileStateResponse(files, undefined, 'a.yaml', fold).files?.[0].since_viewed).toBe(true);
  });

  it("maps each response DeclState onto the matching file's DeclSummary by key, leaving unmatched summaries alone", () => {
    const files = [
      fileEntry({
        decls: [
          { key: 'func:Foo', kind: 'func', name: 'Foo', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false },
          { key: 'func:Bar', kind: 'func', name: 'Bar', status: 'unchanged', viewed: false, changed_since_viewed: false, since_viewed: false },
        ],
      }),
    ];
    const data = response({ decls: [declState({ key: 'func:Foo', viewed: true, changed_since_viewed: false, since_viewed: true })] });

    const { files: next } = applyFileStateResponse(files, undefined, 'a.go', data);

    const decls = next?.[0].decls;
    // Issue #113 s2: `since_viewed` copied alongside the other three fields.
    expect(decls?.find((d) => d.key === 'func:Foo')).toMatchObject({ viewed: true, changed_since_viewed: false, since_viewed: true });
    expect(decls?.find((d) => d.key === 'func:Bar')).toMatchObject({ viewed: false });
  });

  it("maps each response DeclState onto the diff's DeclEntry by key, leaving unmatched entries and segments alone", () => {
    const diff: FileDiff = {
      rows: [],
      added: 1,
      removed: 1,
      binary: false,
      too_large: false,
      head_sha: 'deadbeef',
      decls: [declEntry({ key: 'func:Foo' }), declEntry({ key: 'func:Bar', status: 'unchanged' })],
      decls_unavailable: null,
    };
    const data = response({
      decls: [declState({ key: 'func:Foo', viewed: true, collapsed: true, changed_since_viewed: false })],
    });

    const { diff: next } = applyFileStateResponse(undefined, diff, 'a.go', data);

    const foo = next?.decls?.find((d) => d.key === 'func:Foo');
    expect(foo).toMatchObject({ viewed: true, collapsed: true, changed_since_viewed: false });
    // `segments`/`status`/etc. — everything NOT one of DeclState's 3 review
    // fields — must survive untouched (see the doc comment on why this is
    // a field-by-field copy, not a spread).
    expect(foo?.segments).toEqual([{ start: 0, end: 3 }]);
    const bar = next?.decls?.find((d) => d.key === 'func:Bar');
    expect(bar).toMatchObject({ viewed: false, status: 'unchanged' });
  });

  it('passes undefined files/diff through unchanged', () => {
    const data = response();
    expect(applyFileStateResponse(undefined, undefined, 'a.go', data)).toEqual({
      files: undefined,
      diff: undefined,
    });
  });

  it('leaves a non-Go diff (no decls either side) unchanged', () => {
    const diff: FileDiff = {
      rows: [],
      added: 0,
      removed: 0,
      binary: false,
      too_large: false,
      head_sha: 'deadbeef',
      decls: null,
      decls_unavailable: 'unsupported',
    };
    const data = response({ decls: null });
    const { diff: next } = applyFileStateResponse(undefined, diff, 'a.go', data);
    expect(next).toBe(diff);
  });
});

// GitHub Issue #100: marking the LAST changed declaration Viewed flips the
// file's own derived `viewed` (docs/design.md §6 "伝播"), which folds the
// file optimistically (`onMutate`). The decl-patch PUT's response — applied
// first, in `useSetFileState`'s `onSuccess` — never carries that fold: the
// server doesn't propagate `collapsed` from a decl to its file, so the
// response's own `collapsed` is still the file's PRE-toggle value. Applying
// it as-is unfolds the file for one render, until the follow-up whole-file
// `{ collapsed: viewed }` PUT's response folds it again a moment later — a
// visible flicker. `applyFirstFileStateResponseAnticipatingFold` is what
// `onSuccess` uses instead for that first response, to skip the
// in-between state entirely.
describe('applyFirstFileStateResponseAnticipatingFold', () => {
  it("overrides the response's stale file-level `collapsed` to `viewed`, instead of showing the un-propagated value", () => {
    const files = [fileEntry({ path: 'a.go', viewed: false, collapsed: true })];
    // The server's own response for the decl patch that just flipped
    // `viewed` to true: `collapsed` is still `false`, exactly as it was
    // before the toggle (docs/design.md §6: "collapsed は伝播しない").
    const data = response({ viewed: true, collapsed: false });

    const { files: next } = applyFirstFileStateResponseAnticipatingFold(files, undefined, 'a.go', data);

    // Not `data.collapsed` (false, which would flash the file open) —
    // `data.viewed` (true), anticipating the follow-up `{ collapsed }` PUT.
    expect(next?.find((f) => f.path === 'a.go')).toMatchObject({ viewed: true, collapsed: true });
  });

  it('applies the same override the other direction (un-viewing anticipates `collapsed: false`)', () => {
    const files = [fileEntry({ path: 'a.go', viewed: true, collapsed: false })];
    const data = response({ viewed: false, collapsed: true });

    const { files: next } = applyFirstFileStateResponseAnticipatingFold(files, undefined, 'a.go', data);

    expect(next?.find((f) => f.path === 'a.go')).toMatchObject({ viewed: false, collapsed: false });
  });

  it('leaves every other file untouched', () => {
    const files = [fileEntry({ path: 'a.go' }), fileEntry({ path: 'b.go', viewed: true, collapsed: true })];
    const data = response({ viewed: true, collapsed: false });

    const { files: next } = applyFirstFileStateResponseAnticipatingFold(files, undefined, 'a.go', data);

    expect(next?.find((f) => f.path === 'b.go')).toBe(files[1]);
  });

  it('still maps decl states onto the matching file/diff, same as the plain apply', () => {
    const files = [
      fileEntry({
        path: 'a.go',
        viewed: true,
        collapsed: false,
        decls: [{ key: 'func:Foo', kind: 'func', name: 'Foo', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false }],
      }),
    ];
    const data = response({
      viewed: true,
      collapsed: false,
      decls: [declState({ key: 'func:Foo', viewed: true, changed_since_viewed: false })],
    });

    const { files: next } = applyFirstFileStateResponseAnticipatingFold(files, undefined, 'a.go', data);

    expect(next?.[0].decls?.find((d) => d.key === 'func:Foo')).toMatchObject({ viewed: true });
    expect(next?.[0].collapsed).toBe(true);
  });
});

function statePatch(overrides: Partial<StatePatchBody> = {}): StatePatchBody {
  return { viewed: true, ...overrides };
}

// Pins `useSetFileState`'s own `onSuccess` wiring (GitHub Issue #100 review
// note), not just the two apply functions it picks between: `onSuccess`
// calls ONLY `applyPrimaryFileStateResponse` for its primary response, so
// this decision — whether the response counts as `fileFlipped`, and which of
// `applyFileStateResponse` / `applyFirstFileStateResponseAnticipatingFold` it
// applies through as a result — has to live here, in a function a test can
// call directly, rather than inline in the mutation hook where only an
// end-to-end (react-query-mocking) test could reach it. A regression that
// reverted `onSuccess` to always applying through plain
// `applyFileStateResponse` would pass every test above (they call the apply
// functions directly) yet still reintroduce the flicker — these tests catch
// that by asserting on `applyPrimaryFileStateResponse`'s own `fileFlipped`
// and `collapsed` output for each of the three cases it has to tell apart.
describe('applyPrimaryFileStateResponse', () => {
  it("flips: a decl patch whose response changed the file's derived `viewed` applies through the anticipating variant (`collapsed` follows `data.viewed`, not `data.collapsed`)", () => {
    const previousFiles = [fileEntry({ path: 'a.go', viewed: false, collapsed: true })];
    const data = response({ viewed: true, collapsed: false }); // stale, un-propagated `collapsed`
    const patch = statePatch({ decl: 'func:Foo', viewed: true });

    const result = applyPrimaryFileStateResponse(previousFiles, undefined, 'a.go', data, previousFiles, patch);

    expect(result.fileFlipped).toBe(true);
    expect(result.files?.find((f) => f.path === 'a.go')).toMatchObject({ viewed: true, collapsed: true });
  });

  it("no flip: a decl patch whose response did NOT change the file's derived `viewed` applies the server's own `collapsed` as-is", () => {
    const previousFiles = [fileEntry({ path: 'a.go', viewed: true, collapsed: false })];
    // Some other changed decl is still unviewed, so the file's own `viewed`
    // stays `true` — unchanged by this response.
    const data = response({ viewed: true, collapsed: false });
    const patch = statePatch({ decl: 'func:Foo', viewed: true });

    const result = applyPrimaryFileStateResponse(previousFiles, undefined, 'a.go', data, previousFiles, patch);

    expect(result.fileFlipped).toBe(false);
    expect(result.files?.find((f) => f.path === 'a.go')).toMatchObject({ viewed: true, collapsed: false });
  });

  it('whole-file patch (no `decl`) always applies as-is, even though it changes `viewed`', () => {
    const previousFiles = [fileEntry({ path: 'a.go', viewed: false, collapsed: false })];
    const data = response({ viewed: true, collapsed: true });
    const patch = statePatch({ viewed: true }); // no `decl`: this IS the file's own checkbox

    const result = applyPrimaryFileStateResponse(previousFiles, undefined, 'a.go', data, previousFiles, patch);

    expect(result.fileFlipped).toBe(false);
    expect(result.files?.find((f) => f.path === 'a.go')).toMatchObject({ viewed: true, collapsed: true });
  });
});

// m2 review fix (2026-09-26, #131): a Viewed/collapsed toggle used to patch
// only `keys.files`/`keys.fileDiff` optimistically, leaving `keys.allDiffs`
// (search's own snapshot, `lib/useSearch.ts`) stale until the next push —
// `optimisticFileDiffDecls`/`withPatchedAllDiffsFileDiff` are the two pieces
// `useSetFileState`'s `onMutate`/`onSuccess` now also run against that
// cache. This repo's vitest has no hook-mounting test environment at all
// (`lib/searchBar.ts`'s own module doc), so these are exercised directly as
// the pure functions they are, not through the mutation hook itself.
function fileDiff(overrides: Partial<FileDiff> = {}): FileDiff {
  return { rows: [], added: 1, removed: 1, binary: false, too_large: false, head_sha: 'deadbeef', decls: null, decls_unavailable: null, ...overrides };
}

function sessionFileDiff(overrides: Partial<SessionFileDiff> = {}): SessionFileDiff {
  return { path: 'a.go', diff: fileDiff(), rendered: null, ...overrides };
}

describe('optimisticFileDiffDecls', () => {
  it('a decl-level patch touches only the targeted key, pairing collapsed with viewed', () => {
    const decls = [declEntry({ key: 'func:Foo', viewed: false, collapsed: false }), declEntry({ key: 'func:Bar', viewed: false })];
    const patch = statePatch({ decl: 'func:Foo', viewed: true });
    const next = optimisticFileDiffDecls(decls, patch, true);
    expect(next.find((d) => d.key === 'func:Foo')).toMatchObject({ viewed: true, collapsed: true, changed_since_viewed: false });
    expect(next.find((d) => d.key === 'func:Bar')).toMatchObject({ viewed: false, collapsed: false });
  });

  it('a whole-file patch views every declaration but only folds the CHANGED ones', () => {
    const decls = [
      declEntry({ key: 'func:Foo', status: 'modified', viewed: false, collapsed: false }),
      declEntry({ key: 'func:Baz', status: 'unchanged', viewed: false, collapsed: false }),
    ];
    const patch = statePatch({ viewed: true }); // no `decl` — the file's own checkbox
    const next = optimisticFileDiffDecls(decls, patch, true);
    expect(next.find((d) => d.key === 'func:Foo')).toMatchObject({ viewed: true, collapsed: true });
    // `unchanged` rides the hunk gaps — folding it would bury the file.
    expect(next.find((d) => d.key === 'func:Baz')).toMatchObject({ viewed: true, collapsed: false });
  });

  // Issue #113 s2 (docs/design.md §6 "取得" "楽観更新"): viewing a unit
  // clears `since_viewed` the same optimistic way it already clears
  // `changed_since_viewed` — one of `since_viewed`'s own two server-side
  // conditions.
  it('a decl-level viewed:true patch clears since_viewed on the targeted key only', () => {
    const decls = [
      declEntry({ key: 'func:Foo', viewed: false, since_viewed: true }),
      declEntry({ key: 'func:Bar', viewed: false, since_viewed: true }),
    ];
    const next = optimisticFileDiffDecls(decls, statePatch({ decl: 'func:Foo', viewed: true }), true);
    expect(next.find((d) => d.key === 'func:Foo')).toMatchObject({ since_viewed: false });
    expect(next.find((d) => d.key === 'func:Bar')).toMatchObject({ since_viewed: true });
  });

  it('a decl-level viewed:false patch leaves since_viewed unchanged', () => {
    const decls = [declEntry({ key: 'func:Foo', viewed: true, since_viewed: true })];
    const next = optimisticFileDiffDecls(decls, statePatch({ decl: 'func:Foo', viewed: false }), false);
    expect(next.find((d) => d.key === 'func:Foo')).toMatchObject({ since_viewed: true });
  });

  it('a whole-file viewed:true patch clears since_viewed on every declaration', () => {
    const decls = [
      declEntry({ key: 'func:Foo', status: 'modified', viewed: false, since_viewed: true }),
      declEntry({ key: 'func:Baz', status: 'unchanged', viewed: false, since_viewed: false }),
    ];
    const next = optimisticFileDiffDecls(decls, statePatch({ viewed: true }), true);
    expect(next.find((d) => d.key === 'func:Foo')).toMatchObject({ since_viewed: false });
    expect(next.find((d) => d.key === 'func:Baz')).toMatchObject({ since_viewed: false });
  });
});

describe('withPatchedAllDiffsFileDiff', () => {
  it('patches only the named path’s diff, leaving every other file’s entry untouched (same reference)', () => {
    const bFile = sessionFileDiff({ path: 'b.go' });
    const allDiffs: AllDiffsResponse = { files: [sessionFileDiff({ path: 'a.go' }), bFile] };
    const next = withPatchedAllDiffsFileDiff(allDiffs, 'a.go', (diff) => ({ ...diff, decls: [] }));
    expect(next?.files.find((f) => f.path === 'b.go')).toBe(bFile); // untouched — same object
    expect(next?.files.find((f) => f.path === 'a.go')?.diff.decls).toEqual([]);
  });

  it('never touches rows/rendered object identity for the patched file either', () => {
    const rows = [{ left: null, right: { number: 1, text: 'x' }, kind: 'added' as const }];
    const renderedRows: RenderedDiffResponse = { rows: [] };
    const allDiffs: AllDiffsResponse = { files: [sessionFileDiff({ path: 'a.go', diff: fileDiff({ rows, decls: [declEntry()] }), rendered: renderedRows })] };
    const patch = statePatch({ viewed: true });
    const next = withPatchedAllDiffsFileDiff(allDiffs, 'a.go', (diff) =>
      diff.decls ? { ...diff, decls: optimisticFileDiffDecls(diff.decls, patch, true) } : diff,
    );
    const patchedEntry = next?.files.find((f) => f.path === 'a.go');
    expect(patchedEntry?.diff.rows).toBe(rows); // same array reference — `rawIndexCache` still hits
    expect(patchedEntry?.rendered).toBe(renderedRows);
    expect(patchedEntry?.diff.decls?.[0]).toMatchObject({ viewed: true, collapsed: true });
  });

  it('returns the SAME AllDiffsResponse (no write) when the path is not found', () => {
    const allDiffs: AllDiffsResponse = { files: [sessionFileDiff({ path: 'a.go' })] };
    expect(withPatchedAllDiffsFileDiff(allDiffs, 'missing.go', (d) => ({ ...d, decls: [] }))).toBe(allDiffs);
  });

  it('returns the SAME AllDiffsResponse when updateDiff itself is a no-op (same reference)', () => {
    const allDiffs: AllDiffsResponse = { files: [sessionFileDiff({ path: 'a.go' })] };
    expect(withPatchedAllDiffsFileDiff(allDiffs, 'a.go', (d) => d)).toBe(allDiffs);
  });

  it('passes undefined/no-cache straight through', () => {
    expect(withPatchedAllDiffsFileDiff(undefined, 'a.go', (d) => ({ ...d, decls: [] }))).toBeUndefined();
  });
});

describe('applyDeclStatesToFileDiff', () => {
  it('applies the real DeclState onto the matching decl by key, leaving others alone', () => {
    const diff = fileDiff({ decls: [declEntry({ key: 'func:Foo', viewed: false }), declEntry({ key: 'func:Bar', viewed: false })] });
    const next = applyDeclStatesToFileDiff(diff, [declState({ key: 'func:Foo', viewed: true, collapsed: true })]);
    expect(next?.decls?.find((d) => d.key === 'func:Foo')).toMatchObject({ viewed: true, collapsed: true });
    expect(next?.decls?.find((d) => d.key === 'func:Bar')).toMatchObject({ viewed: false });
  });

  it('passes diff through unchanged (same reference) when there are no declStates at all', () => {
    const diff = fileDiff({ decls: [declEntry()] });
    expect(applyDeclStatesToFileDiff(diff, null)).toBe(diff);
    expect(applyDeclStatesToFileDiff(diff, undefined)).toBe(diff);
  });

  // Issue #113 s2 (docs/design.md §6 "伝播"): `since_viewed` is copied
  // alongside the other three fields, not spread — same rule
  // `applyDeclStateToEntry`/`applyDeclStateToSummary` apply.
  it('copies since_viewed from the response onto the matching decl', () => {
    const diff = fileDiff({ decls: [declEntry({ key: 'func:Foo', since_viewed: false })] });
    const next = applyDeclStatesToFileDiff(diff, [declState({ key: 'func:Foo', since_viewed: true })]);
    expect(next?.decls?.find((d) => d.key === 'func:Foo')).toMatchObject({ since_viewed: true });
  });
});

// `seedDiffCaches` runs INSIDE `queryFn` itself (not a `useEffect` watching
// `useAllDiffs`'s own `query.data`), so it runs exactly once per actual
// network response. Driven directly against a real `QueryClient` here (no
// component, no react-query mocking needed — `QueryClient` is
// framework-agnostic on its own).
describe('seedDiffCaches', () => {
  function diff(overrides: Partial<FileDiff> = {}): FileDiff {
    return { rows: [], added: 1, removed: 1, binary: false, too_large: false, head_sha: 'deadbeef', decls: null, decls_unavailable: null, ...overrides };
  }

  function sessionFileDiff(path: string, overrides: Partial<SessionFileDiff> = {}): SessionFileDiff {
    return { path, diff: diff(), rendered: null, ...overrides };
  }

  it('seeds an empty fileDiff cache entry', () => {
    const qc = new QueryClient();
    const data: AllDiffsResponse = { files: [sessionFileDiff('a.go')] };

    seedDiffCaches(qc, 1, data);

    expect(qc.getQueryData(keys.fileDiff(1, 'a.go'))).toBe(data.files[0].diff);
  });

  it('does NOT overwrite a fileDiff key that already has data', () => {
    const qc = new QueryClient();
    const existing = diff({ added: 999 });
    qc.setQueryData(keys.fileDiff(1, 'a.go'), existing);
    const data: AllDiffsResponse = { files: [sessionFileDiff('a.go', { diff: diff({ added: 1 }) })] };

    seedDiffCaches(qc, 1, data);

    expect(qc.getQueryData(keys.fileDiff(1, 'a.go'))).toBe(existing);
  });

  it('seeds an empty renderedDiff cache entry only when the file has a rendered diff', () => {
    const qc = new QueryClient();
    const rendered: RenderedDiffResponse = { rows: [] };
    const data: AllDiffsResponse = {
      files: [sessionFileDiff('a.md', { rendered }), sessionFileDiff('a.go', { rendered: null })],
    };

    seedDiffCaches(qc, 1, data);

    expect(qc.getQueryData(keys.renderedDiff(1, 'a.md'))).toBe(rendered);
    expect(qc.getQueryData(keys.renderedDiff(1, 'a.go'))).toBeUndefined();
  });

  it('does NOT overwrite a renderedDiff key that already has data', () => {
    const qc = new QueryClient();
    const existing: RenderedDiffResponse = { rows: [] };
    qc.setQueryData(keys.renderedDiff(1, 'a.md'), existing);
    const data: AllDiffsResponse = { files: [sessionFileDiff('a.md', { rendered: { rows: [] } })] };

    seedDiffCaches(qc, 1, data);

    expect(qc.getQueryData(keys.renderedDiff(1, 'a.md'))).toBe(existing);
  });

  // docs/design.md §20 "検索": a push can land between `/diffs`' request
  // going out and its response coming back — this response's own per-file
  // content is then stale relative to the session's CURRENT head, even when
  // the fetch itself wasn't cancelled (`useAllDiffs`'s own `signal` check
  // handles that separate case). `currentHeadSha` is the belt-and-braces
  // catch for the rest: compare each file's own `diff.head_sha` against it.
  describe('currentHeadSha', () => {
    it('seeds a file whose diff.head_sha matches currentHeadSha', () => {
      const qc = new QueryClient();
      const data: AllDiffsResponse = { files: [sessionFileDiff('a.go', { diff: diff({ head_sha: 'new-head' }) })] };

      seedDiffCaches(qc, 1, data, 'new-head');

      expect(qc.getQueryData(keys.fileDiff(1, 'a.go'))).toBe(data.files[0].diff);
    });

    it('skips (neither cache entry written) a file whose diff.head_sha is stale relative to currentHeadSha', () => {
      const qc = new QueryClient();
      const rendered: RenderedDiffResponse = { rows: [] };
      const data: AllDiffsResponse = {
        files: [sessionFileDiff('a.md', { diff: diff({ head_sha: 'old-head' }), rendered })],
      };

      seedDiffCaches(qc, 1, data, 'new-head');

      expect(qc.getQueryData(keys.fileDiff(1, 'a.md'))).toBeUndefined();
      expect(qc.getQueryData(keys.renderedDiff(1, 'a.md'))).toBeUndefined();
    });

    it('seeds every file when currentHeadSha is undefined (unknown/unavailable) — same as before this check existed', () => {
      const qc = new QueryClient();
      const data: AllDiffsResponse = { files: [sessionFileDiff('a.go', { diff: diff({ head_sha: 'whatever' }) })] };

      seedDiffCaches(qc, 1, data, undefined);

      expect(qc.getQueryData(keys.fileDiff(1, 'a.go'))).toBe(data.files[0].diff);
    });

    it('checks each file independently — a stale file is skipped while a fresh one in the SAME response is still seeded', () => {
      const qc = new QueryClient();
      const data: AllDiffsResponse = {
        files: [
          sessionFileDiff('stale.go', { diff: diff({ head_sha: 'old-head' }) }),
          sessionFileDiff('fresh.go', { diff: diff({ head_sha: 'new-head' }) }),
        ],
      };

      seedDiffCaches(qc, 1, data, 'new-head');

      expect(qc.getQueryData(keys.fileDiff(1, 'stale.go'))).toBeUndefined();
      expect(qc.getQueryData(keys.fileDiff(1, 'fresh.go'))).toBe(data.files[1].diff);
    });
  });
});

// docs/design.md §20 "検索": a query OBSERVER built with
// `enabled: false` always reports `isStale: false` in TanStack Query v5,
// regardless of the underlying query's real invalidation state — so
// `SearchBar.tsx`'s own always-disabled `useAllDiffs` instance, and
// `lib/useSearch.ts`'s while the bar is closed, can't trust `isStale` at
// all. `isAllDiffsInvalidated` reads the query CLIENT's own state instead,
// which has no such bug — verified here against a REAL `QueryClient`
// (no React, no component — `useAllDiffs`'s `enabled` flag never enters
// into it either way, since this never builds an observer at all).
describe('isAllDiffsInvalidated', () => {
  it('is false for a session with no cached /diffs data at all', () => {
    const qc = new QueryClient();
    expect(isAllDiffsInvalidated(qc, 1)).toBe(false);
  });

  it('is false for a session with no id (undefined)', () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.allDiffs(1), { files: [] });
    expect(isAllDiffsInvalidated(qc, undefined)).toBe(false);
  });

  it('is false right after data is cached, true once invalidated, and false again once fresh data lands', async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.allDiffs(1), { files: [] });
    expect(isAllDiffsInvalidated(qc, 1)).toBe(false);

    await qc.invalidateQueries({ queryKey: keys.allDiffs(1) });
    expect(isAllDiffsInvalidated(qc, 1)).toBe(true);

    // A refetch landing (simulated here by the same `setQueryData` a
    // successful `queryFn` resolution drives) clears the invalidated flag —
    // the same "wait for it" moment `lib/useSearch.ts`'s reattach effect is
    // built to wait out.
    qc.setQueryData(keys.allDiffs(1), { files: [] });
    expect(isAllDiffsInvalidated(qc, 1)).toBe(false);
  });

  it('only invalidates the ONE session it was told to, not another session sharing the same query client', async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.allDiffs(1), { files: [] });
    qc.setQueryData(keys.allDiffs(2), { files: [] });

    await qc.invalidateQueries({ queryKey: keys.allDiffs(1) });

    expect(isAllDiffsInvalidated(qc, 1)).toBe(true);
    expect(isAllDiffsInvalidated(qc, 2)).toBe(false);
  });
});

// Issue #173: deleting the currently-open session used to leave the UI
// stuck on "Failed to load session: …" — `SessionList.tsx`'s per-call
// `deleteSession.mutate(id, { onSuccess })` deselect never ran because its
// observer — `useDeleteSession`, held by `useSessionPanelState` inside
// `SessionSwitcher`/`SessionPanelInline`, not the row itself — unmounts
// along with `DiffView`'s whole header once a session-info refetch races
// the slow DELETE and errors (`DiffView` then renders only its error div in
// place of everything, `SessionSwitcher` included). TanStack Query drops
// per-call mutate callbacks once that happens. `onSessionDeleted` is the
// cache/store cleanup half of the fix (`deleteSessionMutationOptions`,
// tested further below, is the other half: moving both `onSuccess` and
// `onError` into the mutation's own hook-level options) — driven here
// against a real `QueryClient` + the real zustand store, no React involved,
// the same convention `seedDiffCaches`'s own tests already use.
describe('onSessionDeleted', () => {
  beforeEach(() => {
    useAppStore.setState({ selectedSessionId: null });
  });

  afterEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
  });

  it('clears the selection when the deleted session was the selected one', () => {
    const qc = new QueryClient();
    useAppStore.setState({ selectedSessionId: 1 });

    onSessionDeleted(qc, 1);

    expect(useAppStore.getState().selectedSessionId).toBeNull();
  });

  it('removes the session\'s notes for Claude that were not sent, and only its own (docs/design.md §103 「保存」)', () => {
    const qc = new QueryClient();
    addNote(1, { path: 'a.ts', side: 'right', line: 1, startLine: null, range: 'branch', body: 'gone with it', quote: ['x'] });
    addNote(2, { path: 'a.ts', side: 'right', line: 1, startLine: null, range: 'branch', body: 'stays', quote: ['x'] });
    onSessionDeleted(qc, 1);
    expect(getNotes(1)).toEqual([]);
    expect(getNotes(2).map((n) => n.body)).toEqual(['stays']);
    removeSessionNotes(2);
  });

  it('invalidates the review requests, whose rows carry a session_id (Issue #497)', () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.reviewRequests(), { items: [], total: 0 });
    onSessionDeleted(qc, 1);
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });

  it('invalidates the PR search results, whose rows carry a session_id (Issue #432)', () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.pullRequestSearch(1, 'is:open'), { pages: [], pageParams: [] });
    onSessionDeleted(qc, 1);
    expect(qc.getQueryState(keys.pullRequestSearch(1, 'is:open'))?.isInvalidated).toBe(true);
  });

  it("drops a deleted repo's PR searches and candidates (Issue #432)", async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.pullRequestSearch(1, 'x'), { pages: [], pageParams: [] });
    qc.setQueryData(keys.repoLabelCandidates(1, ''), { labels: [] });
    qc.setQueryData(keys.repoUserCandidates(1, 'mentionable', 'a'), { users: [] });
    qc.setQueryData(keys.pullRequestSearch(2, 'x'), { pages: [], pageParams: [] });
    await onRepoDeleted(qc, { repoId: 1, label: 'noi/serpiff', sessionIds: [] });
    expect(qc.getQueryData(keys.pullRequestSearch(1, 'x'))).toBeUndefined();
    expect(qc.getQueryData(keys.repoLabelCandidates(1, ''))).toBeUndefined();
    expect(qc.getQueryData(keys.repoUserCandidates(1, 'mentionable', 'a'))).toBeUndefined();
    expect(qc.getQueryData(keys.pullRequestSearch(2, 'x'))).toBeDefined();
  });

  it('unfolds a folded repo only after the lists are re-read', async () => {
    const qc = new QueryClient();
    useAppStore.setState({ collapsedRepos: new Set([1]) });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const observer = new QueryObserver(qc, { queryKey: keys.sessions(), queryFn: async () => (await gate, []) });
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => expect(qc.isFetching({ queryKey: keys.sessions() })).toBe(1));

    const done = onRepoDeleted(qc, { repoId: 1, label: 'noi/serpiff', sessionIds: [] });
    await new Promise((r) => setTimeout(r, 10));
    expect(useAppStore.getState().collapsedRepos.has(1)).toBe(true);
    release();
    await done;
    expect(useAppStore.getState().collapsedRepos.has(1)).toBe(false);
    unsubscribe();
  });

  it('leaves the selection alone when a DIFFERENT session was deleted', () => {
    const qc = new QueryClient();
    useAppStore.setState({ selectedSessionId: 1 });

    onSessionDeleted(qc, 2);

    expect(useAppStore.getState().selectedSessionId).toBe(1);
  });

  it("removes the deleted session's own cached info/files/diffs (keys.session(id)), leaving another session's — INCLUDING a child key sharing a numeric prefix — alone", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.session(1), { id: 1 });
    qc.setQueryData(keys.files(1), []);
    qc.setQueryData(keys.session(2), { id: 2 }); // a different session's cache: untouched
    // `12` (not just `2`) pins the prefix boundary: `keys.session(1)` is
    // `['session', 1]` — a STRING-prefix match ("1" prefixing "12") would
    // wrongly sweep this up too, whereas TanStack Query's actual key
    // matching is structural (array-element equality), so `['session', 12,
    // 'files']` never matches a `['session', 1]` prefix.
    qc.setQueryData(keys.files(12), []);

    onSessionDeleted(qc, 1);

    expect(qc.getQueryData(keys.session(1))).toBeUndefined();
    expect(qc.getQueryData(keys.files(1))).toBeUndefined();
    expect(qc.getQueryData(keys.files(12))).toEqual([]);
    expect(qc.getQueryData(keys.session(2))).toEqual({ id: 2 });
  });
});

// Tests the actual premise behind `deleteSessionMutationOptions` living at
// the mutation's own hook-level options rather than a per-call `mutate(id,
// { onSuccess })`: a real `MutationObserver` (the same class
// `useMutation`/`useDeleteSession` build one of internally) is subscribed,
// told to mutate, then UNSUBSCRIBED before its `mutationFn` promise ever
// settles — reproducing "the observer's owning component (`SessionSwitcher`/
// `SessionPanelInline`, via `useSessionPanelState`) is gone by the time the
// slow DELETE resolves" without mounting any React at all. `apiDelete` is
// mocked (see the `vi.mock('./client', …)` above) so each test controls
// exactly when/how the DELETE settles.
describe('deleteSessionMutationOptions', () => {
  beforeEach(() => {
    useAppStore.setState({ selectedSessionId: null });
    vi.mocked(apiDelete).mockReset();
  });

  afterEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
  });

  it('clears the selection once the DELETE resolves, even after its MutationObserver already unsubscribed', async () => {
    useAppStore.setState({ selectedSessionId: 7 });
    let resolveDelete!: () => void;
    vi.mocked(apiDelete).mockReturnValue(
      new Promise<void>((resolve) => {
        resolveDelete = () => resolve(undefined);
      }),
    );

    const qc = new QueryClient();
    const observer = new MutationObserver(qc, deleteSessionMutationOptions(qc));
    const unsubscribe = observer.subscribe(() => {});
    const pending = observer.mutate(7);
    // The #173 moment: the component holding this observer is gone before
    // the DELETE settles. A per-call `mutate(id, { onSuccess })` callback
    // would never run after this point.
    unsubscribe();

    resolveDelete();
    await pending;

    expect(useAppStore.getState().selectedSessionId).toBeNull();
  });

  it('leaves the selection alone when a DIFFERENT session was deleted, even after unsubscribing mid-flight', async () => {
    useAppStore.setState({ selectedSessionId: 7 });
    let resolveDelete!: () => void;
    vi.mocked(apiDelete).mockReturnValue(
      new Promise<void>((resolve) => {
        resolveDelete = () => resolve(undefined);
      }),
    );

    const qc = new QueryClient();
    const observer = new MutationObserver(qc, deleteSessionMutationOptions(qc));
    const unsubscribe = observer.subscribe(() => {});
    const pending = observer.mutate(9);
    unsubscribe();

    resolveDelete();
    await pending;

    expect(useAppStore.getState().selectedSessionId).toBe(7);
  });

  it('pushes a danger toast on a failed DELETE, even after its MutationObserver already unsubscribed', async () => {
    let rejectDelete!: (err: Error) => void;
    vi.mocked(apiDelete).mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        rejectDelete = reject;
      }),
    );
    const pushToast = vi.fn();
    useAppStore.setState({ pushToast });

    const qc = new QueryClient();
    const observer = new MutationObserver(qc, deleteSessionMutationOptions(qc));
    const unsubscribe = observer.subscribe(() => {});
    // Asserting the toast, not the rejection itself — `observer.mutate`
    // rejects the same way `mutationFn` did, which this test doesn't care
    // about beyond "don't leave it unhandled".
    const pending = observer.mutate(7).catch(() => {});
    unsubscribe();

    rejectDelete(new Error('worktree busy'));
    await pending;

    expect(pushToast).toHaveBeenCalledWith('Delete failed: worktree busy', 'danger');
  });
});

// Issue #401: the repo deletion's cleanup, driven through a real
// `MutationObserver` over `deleteRepoMutationOptions` (the repo's DELETE is
// slow too, so `onSuccess`/`onError` live at the hook level).
describe('deleteRepoMutationOptions', () => {
  beforeEach(() => {
    vi.mocked(apiDelete).mockReset();
    vi.mocked(apiDelete).mockResolvedValue(undefined);
    useAppStore.setState({
      selectedSessionId: null,
      collapsedRepos: new Set([5, 6]),
      developCollapsedRepos: new Set([5, 6]),
      lspTrustKeptOff: new Set([1, 2, 9]),
    });
  });

  afterEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
  });

  async function run(qc: QueryClient) {
    const observer = new MutationObserver(qc, deleteRepoMutationOptions(qc));
    const unsubscribe = observer.subscribe(() => {});
    await observer.mutate({ repoId: 5, sessionIds: [1, 2], label: 'acme/alpha' });
    unsubscribe();
  }

  it('calls DELETE /api/repos/{id}', async () => {
    await run(new QueryClient());
    expect(apiDelete).toHaveBeenCalledWith('/api/repos/5');
  });

  it('invalidates the review requests (Issue #497)', async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.reviewRequests(), { items: [], total: 0 });
    await run(qc);
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });

  it('drops the deleted repo\'s review-request rows at once, keeping the others', async () => {
    const qc = new QueryClient();
    const row = (repo_id: number, number: number) => ({ repo_id, number });
    qc.setQueryData(keys.reviewRequests(), { items: [row(5, 1), row(6, 2), row(5, 3)], total: 3 });
    await run(qc);
    expect(qc.getQueryData<ReviewRequestsResponse>(keys.reviewRequests())!.items).toEqual([row(6, 2)]);
  });

  it('closes the open session when it belonged to the repo', async () => {
    useAppStore.setState({ selectedSessionId: 2 });
    await run(new QueryClient());
    expect(useAppStore.getState().selectedSessionId).toBeNull();
  });

  it('keeps the open session when it belongs to another repo', async () => {
    useAppStore.setState({ selectedSessionId: 9 });
    await run(new QueryClient());
    expect(useAppStore.getState().selectedSessionId).toBe(9);
  });

  it('lets go of the open Develop worktree when it belonged to the repo, and keeps another repo\'s (Issue #1380)', async () => {
    useAppStore.setState({ developSessionId: 2 });
    await run(new QueryClient());
    expect(useAppStore.getState().developSessionId).toBeNull();
    useAppStore.setState({ developSessionId: 9 });
    await run(new QueryClient());
    expect(useAppStore.getState().developSessionId).toBe(9);
  });

  it('lets go of the open Develop worktree on a 404 too, with no toast', async () => {
    vi.mocked(apiDelete).mockRejectedValue(new ApiError(404, 'gone'));
    useAppStore.setState({ developSessionId: 1, toasts: [] });
    await run(new QueryClient()).catch(() => {});
    expect(useAppStore.getState().developSessionId).toBeNull();
    expect(useAppStore.getState().toasts).toHaveLength(0);
  });

  it('drops the sessions\' caches, Keep off entries and the folded state, and invalidates the lists', async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.session(1), { id: 1 });
    qc.setQueryData(keys.files(2), []);
    qc.setQueryData(keys.session(9), { id: 9 });
    qc.setQueryData(keys.sessions(), []);
    qc.setQueryData(keys.repos(), []);

    await run(qc);

    expect(qc.getQueryData(keys.session(1))).toBeUndefined();
    expect(qc.getQueryData(keys.files(2))).toBeUndefined();
    expect(qc.getQueryData(keys.session(9))).toEqual({ id: 9 });
    expect(qc.getQueryState(keys.sessions())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.repos())?.isInvalidated).toBe(true);
    expect([...useAppStore.getState().lspTrustKeptOff]).toEqual([9]);
    expect([...useAppStore.getState().collapsedRepos]).toEqual([6]);
    expect([...useAppStore.getState().developCollapsedRepos]).toEqual([6]); // the Develop list's fold goes too (Issue #1502)
  });

  it('removes the deleted repo\'s PR picker/preview caches and invalidates the other repos\' picker', async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.pullRequestPicker(5), []);
    qc.setQueryData(keys.pullRequestPreview(5, 3), {});
    qc.setQueryData(keys.pullRequestPicker(6), []);
    qc.setQueryData(keys.pullRequestPreview(6, 3), {});

    await run(qc);

    expect(qc.getQueryData(keys.pullRequestPicker(5))).toBeUndefined();
    expect(qc.getQueryData(keys.pullRequestPreview(5, 3))).toBeUndefined();
    expect(qc.getQueryState(keys.pullRequestPicker(6))?.isInvalidated).toBe(true);
    expect(qc.getQueryData(keys.pullRequestPreview(6, 3))).toEqual({});
  });

  it('forgets the last-used repo only when it was the deleted one', async () => {
    useAppStore.setState({ lastRepoId: 5 });
    await run(new QueryClient());
    expect(useAppStore.getState().lastRepoId).toBeNull();

    useAppStore.setState({ lastRepoId: 6 });
    await run(new QueryClient());
    expect(useAppStore.getState().lastRepoId).toBe(6);
  });

  it('on a failed DELETE: toasts, invalidates the lists, keeps selection/folded state', async () => {
    vi.mocked(apiDelete).mockRejectedValue(new Error('worktree busy'));
    const pushToast = vi.fn();
    useAppStore.setState({ pushToast, selectedSessionId: 1 });
    const qc = new QueryClient();
    qc.setQueryData(keys.sessions(), []);
    qc.setQueryData(keys.repos(), []);
    qc.setQueryData(keys.pullRequestPicker(5), []);
    useAppStore.setState({ lastRepoId: 5 });

    await run(qc).catch(() => {});

    expect(pushToast).toHaveBeenCalledWith('Delete failed: worktree busy', 'danger');
    // Invalidated, not removed.
    expect(qc.getQueryData(keys.pullRequestPicker(5))).toEqual([]);
    expect([...useAppStore.getState().lspTrustKeptOff]).toEqual([1, 2, 9]);
    expect(useAppStore.getState().lastRepoId).toBe(5);
    expect(qc.getQueryState(keys.sessions())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.repos())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.pullRequestPicker(5))?.isInvalidated).toBe(true);
    expect(useAppStore.getState().selectedSessionId).toBe(1);
    expect(useAppStore.getState().collapsedRepos.has(5)).toBe(true);
  });

  it('treats a 404 as already deleted: no toast, cleaned up', async () => {
    vi.mocked(apiDelete).mockRejectedValue(new ApiError(404, 'not found'));
    const pushToast = vi.fn();
    useAppStore.setState({ pushToast, selectedSessionId: 1 });

    await run(new QueryClient()).catch(() => {});

    expect(pushToast).not.toHaveBeenCalled();
    expect(useAppStore.getState().selectedSessionId).toBeNull();
    expect(useAppStore.getState().collapsedRepos.has(5)).toBe(false);
  });

  it('explains a 409 with the repo name', async () => {
    vi.mocked(apiDelete).mockRejectedValue(new ApiError(409, 'conflict'));
    const pushToast = vi.fn();
    useAppStore.setState({ pushToast });

    await run(new QueryClient()).catch(() => {});

    expect(pushToast).toHaveBeenCalledWith(
      'Delete failed: sessions kept being created in acme/alpha while deleting. Try again.',
      'danger',
    );
  });
});

// Issue #229 (docs/design.md §2 "Unified 表示"): a layout switch's fold
// resets — one optimistic write, PUTs one at a time on the session's chain,
// one invalidate at the end, one rollback + toast on failure, a second
// switch taking over what the first hadn't sent yet, and staying out of the
// way of `useSetFileState` mutations (driven here through a real
// `MutationObserver` over `setFileStateMutationOptions`).
type PushToast = ReturnType<typeof useAppStore.getState>['pushToast'];

describe('resetFoldsForLayoutSwitch', () => {
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const collapsedOf = (qc: QueryClient, id: number) =>
    Object.fromEntries((qc.getQueryData<FileEntry[]>(keys.files(id)) ?? []).map((f) => [f.path, f.collapsed]));
  /** Every PUT body sent to `path`, in order. */
  const bodiesFor = (id: number, path: string) =>
    vi
      .mocked(apiPut)
      .mock.calls.filter((c) => c[0] === `/api/sessions/${id}/state/${path}`)
      .map((c) => c[1]);
  /** A PUT that only settles when the test says so. */
  function deferred() {
    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  let pushToast: Mock<PushToast>;
  beforeEach(() => {
    vi.mocked(apiPut).mockReset();
    vi.mocked(apiPut).mockImplementation(async (url) => response({ path: String(url).split('/state/')[1] }) as never);
    pushToast = vi.fn<PushToast>();
    useAppStore.setState({ pushToast });
  });

  afterEach(() => {
    useAppStore.setState(useAppStore.getInitialState());
  });

  // a: Viewed but open -> fold; b: not Viewed but folded -> unfold; c: already matching.
  function seed(id: number) {
    const qc = new QueryClient();
    qc.setQueryData<FileEntry[]>(keys.files(id), [
      fileEntry({ path: 'a.go', viewed: true, collapsed: false }),
      fileEntry({ path: 'b.go', viewed: false, collapsed: true }),
      fileEntry({ path: 'c.go', viewed: false, collapsed: false }),
    ]);
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    return { qc, invalidate };
  }

  it('writes every fold at once, PUTs them in order, and invalidates once at the end', async () => {
    const { qc, invalidate } = seed(101);
    resetFoldsForLayoutSwitch(qc, 101);
    expect(collapsedOf(qc, 101)).toEqual({ 'a.go': true, 'b.go': false, 'c.go': false });
    await flush();

    expect(vi.mocked(apiPut).mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ['/api/sessions/101/state/a.go', { collapsed: true }],
      ['/api/sessions/101/state/b.go', { collapsed: false }],
    ]);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('on a failure, puts back the unsent folds and toasts once', async () => {
    const { qc, invalidate } = seed(102);
    vi.mocked(apiPut).mockRejectedValue(new Error('offline'));

    resetFoldsForLayoutSwitch(qc, 102);
    await flush();

    expect(vi.mocked(apiPut)).toHaveBeenCalledTimes(1);
    expect(collapsedOf(qc, 102)).toEqual({ 'a.go': false, 'b.go': true, 'c.go': false });
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledWith('Folding files failed: offline', 'danger');
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('a second switch stops the first batch and still sends what it had not', async () => {
    const { qc, invalidate } = seed(103);
    const a = deferred();
    vi.mocked(apiPut).mockImplementationOnce(() => a.promise as never);

    resetFoldsForLayoutSwitch(qc, 103);
    await flush(); // a.go's PUT is in flight
    // The cache already shows both folds, so the second switch finds
    // nothing new — b.go must still be sent, by the new batch.
    resetFoldsForLayoutSwitch(qc, 103);
    a.resolve(response());
    await flush();

    expect(vi.mocked(apiPut).mock.calls.map((c) => c[0])).toEqual([
      '/api/sessions/103/state/a.go',
      '/api/sessions/103/state/b.go',
    ]);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('a carried-over entry rolls back to the fold from before the FIRST switch', async () => {
    const { qc } = seed(104);
    const a = deferred();
    vi.mocked(apiPut).mockImplementationOnce(() => a.promise as never);
    vi.mocked(apiPut).mockImplementationOnce(async () => {
      throw new Error('offline');
    });

    resetFoldsForLayoutSwitch(qc, 104); // b.go: true -> false
    await flush();
    // A refetch (no mutation) says b.go is Viewed now, so the second switch
    // wants it folded again — its rollback target must stay the original
    // `true`, not the `false` the first switch wrote.
    qc.setQueryData<FileEntry[]>(keys.files(104), (files) =>
      files?.map((f) => (f.path === 'b.go' ? { ...f, viewed: true, collapsed: false } : f)),
    );
    resetFoldsForLayoutSwitch(qc, 104);
    a.reject(new Error('offline')); // the old job just stops; the new one retries a.go and fails
    await flush();

    expect(collapsedOf(qc, 104)).toEqual({ 'a.go': false, 'b.go': true, 'c.go': false });
    expect(pushToast).toHaveBeenCalledTimes(1);
  });

  it('skips a file the reader toggles during the batch, and never rolls it back', async () => {
    const { qc } = seed(105);
    const a = deferred();
    vi.mocked(apiPut).mockImplementationOnce(() => a.promise as never);

    resetFoldsForLayoutSwitch(qc, 105);
    await flush();
    // The reader folds b.go again (the batch wanted it open).
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 105));
    const pending = observer.mutate({ path: 'b.go', patch: { collapsed: true } }).catch(() => {});
    await flush();
    a.reject(new Error('offline'));
    await flush();
    await pending;

    expect(bodiesFor(105, 'b.go')).toEqual([{ collapsed: true }]); // only the reader's own PUT
    expect(collapsedOf(qc, 105)['b.go']).toBe(true);
    expect(collapsedOf(qc, 105)['a.go']).toBe(false); // rolled back
  });

  it('leaves out a path whose mutation is still running, and that mutation does not refetch mid-batch', async () => {
    const { qc, invalidate } = seed(106);
    const c = deferred();
    const a = deferred();
    vi.mocked(apiPut).mockImplementationOnce(() => c.promise as never);
    vi.mocked(apiPut).mockImplementationOnce(() => a.promise as never);

    // The reader folds c.go just before switching; its PUT is still in flight.
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 106));
    const pending = observer.mutate({ path: 'c.go', patch: { collapsed: true } });
    await flush();
    resetFoldsForLayoutSwitch(qc, 106);
    expect(collapsedOf(qc, 106)['c.go']).toBe(true); // not touched by the batch
    c.resolve(response({ path: 'c.go', viewed: false, collapsed: true }));
    await pending;
    await flush();
    // c.go's own settle happened while the batch still had PUTs to send
    // (a.go's is in flight).
    expect(invalidate).not.toHaveBeenCalled();
    a.resolve(response());
    await flush();

    expect(bodiesFor(106, 'c.go')).toEqual([{ collapsed: true }]);
    expect(bodiesFor(106, 'a.go')).toEqual([{ collapsed: true }]);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('writes the pending folds back after each PUT, over a refetch that landed meanwhile', async () => {
    const { qc } = seed(107);
    const a = deferred();
    const b = deferred();
    vi.mocked(apiPut).mockImplementationOnce(() => a.promise as never);
    vi.mocked(apiPut).mockImplementationOnce(() => b.promise as never);

    resetFoldsForLayoutSwitch(qc, 107);
    await flush();
    // A refetch from elsewhere (an SSE push) brings back b.go's old fold.
    qc.setQueryData<FileEntry[]>(keys.files(107), (files) =>
      files?.map((f) => (f.path === 'b.go' ? { ...f, collapsed: true } : f)),
    );
    a.resolve(response());
    await flush();

    expect(collapsedOf(qc, 107)['b.go']).toBe(false); // b.go's PUT still in flight
    b.resolve(response({ path: 'b.go' }));
    await flush();
  });

  it('skips a path that left the diff (404) and goes on', async () => {
    const { qc, invalidate } = seed(108);
    vi.mocked(apiPut).mockImplementationOnce(async () => {
      throw new ApiError(404, 'file not in diff: a.go', undefined, undefined, undefined, undefined, 'file_not_in_diff');
    });

    resetFoldsForLayoutSwitch(qc, 108);
    await flush();

    expect(bodiesFor(108, 'b.go')).toEqual([{ collapsed: false }]);
    expect(pushToast).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('fails (rolls back, toasts) on any other 404', async () => {
    const { qc } = seed(110);
    vi.mocked(apiPut).mockImplementationOnce(async () => {
      throw new ApiError(404, 'Not Found');
    });

    resetFoldsForLayoutSwitch(qc, 110);
    await flush();

    expect(bodiesFor(110, 'b.go')).toEqual([]);
    expect(collapsedOf(qc, 110)).toEqual({ 'a.go': false, 'b.go': true, 'c.go': false });
    expect(pushToast).toHaveBeenCalledTimes(1);
  });

  it('follows a Viewed change that a refetch brought in before the PUT, and skips a PUT that changes nothing', async () => {
    const { qc, invalidate } = seed(111);
    resetFoldsForLayoutSwitch(qc, 111);
    // Before the job runs, a refetch (a GitHub Viewed import) flips both:
    // a.go is no longer Viewed, b.go now is — each already has the fold
    // that matches, on the server.
    qc.setQueryData<FileEntry[]>(keys.files(111), [
      fileEntry({ path: 'a.go', viewed: false, collapsed: false }),
      fileEntry({ path: 'b.go', viewed: true, collapsed: true }),
      fileEntry({ path: 'c.go', viewed: false, collapsed: false }),
    ]);
    await flush();

    expect(vi.mocked(apiPut)).not.toHaveBeenCalled();
    expect(collapsedOf(qc, 111)).toEqual({ 'a.go': false, 'b.go': true, 'c.go': false });
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('drops pending and refetches when the job ends on an unexpected exception', async () => {
    const { qc, invalidate } = seed(112);
    resetFoldsForLayoutSwitch(qc, 112);
    const getQueryData = vi.spyOn(qc, 'getQueryData').mockImplementation(() => {
      throw new Error('boom');
    });
    await flush();
    getQueryData.mockRestore();

    expect(invalidate).toHaveBeenCalledTimes(1);
    // `pending` is empty again, so a plain toggle's own settle refetches.
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 112));
    await observer.mutate({ path: 'c.go', patch: { collapsed: true } });
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it('a whole-file Viewed patch clears the file\'s since_viewed at once (Issue #1510); a fold-only patch keeps it', async () => {
    const qc = new QueryClient();
    qc.setQueryData<FileEntry[]>(keys.files(116), [fileEntry({ path: 'a.yaml', changed_since_viewed: true, since_viewed: true })]);
    const since = () => qc.getQueryData<FileEntry[]>(keys.files(116))?.[0].since_viewed;
    const pending = deferred();
    vi.mocked(apiPut).mockImplementation(() => pending.promise as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 116));
    const fold = observer.mutate({ path: 'a.yaml', patch: { collapsed: true } });
    await flush();
    expect(since()).toBe(true);
    pending.resolve(response({ path: 'a.yaml', changed_since_viewed: true, since_viewed: true }));
    await fold;
    expect(since()).toBe(true);
    const held = deferred();
    vi.mocked(apiPut).mockImplementation(() => held.promise as never);
    const view = observer.mutate({ path: 'a.yaml', patch: { viewed: true } });
    await flush();
    expect(since()).toBe(false); // before the response lands
    held.resolve(response({ path: 'a.yaml', viewed: true, changed_since_viewed: false, since_viewed: false }));
    await view;
    expect(since()).toBe(false);
  });

  it('a Viewed patch drops the call marks; a fold-only patch does not', async () => {
    const { qc } = seed(113);
    const marks = vi.spyOn(qc, 'invalidateQueries');
    const callMarksCalls = () => marks.mock.calls.filter(([f]) => f && 'predicate' in f).length;
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 113));
    await observer.mutate({ path: 'c.go', patch: { collapsed: true } });
    expect(callMarksCalls()).toBe(0);
    await observer.mutate({ path: 'c.go', patch: { viewed: true } });
    expect(callMarksCalls()).toBe(1);
  });

  it('a Viewed patch resets the remembered definition / implementation answers of the session only', async () => {
    const { qc } = seed(114);
    const keep = [
      ['session', 114, 'lsp', 'hover', 'c.go', 1, 1],
      ['session', 115, 'lsp', 'definition', 'c.go', 1, 1],
      ['commit', 114, 'abc', 'lsp', 'definition', 'c.go', 1, 1],
    ];
    const drop = [
      ['session', 114, 'lsp', 'definition', 'c.go', 1, 1],
      ['session', 114, 'lsp', 'implementation', 'c.go', 1, 1],
    ];
    for (const k of [...keep, ...drop]) qc.setQueryData(k, { targets: [] });
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 114));
    await observer.mutate({ path: 'c.go', patch: { collapsed: true } });
    for (const k of drop) expect(qc.getQueryData(k)).toBeDefined();
    await observer.mutate({ path: 'c.go', patch: { viewed: true } });
    await flush();
    for (const k of drop) expect(qc.getQueryData(k)).toBeUndefined(); // data gone: the next click asks again
    for (const k of keep) expect(qc.getQueryData(k)).toBeDefined();
  });

  it('auto Viewed / a pattern\'s bulk Viewed (invalidateViewedDependentQueries) resets every session\'s definition / implementation answers', async () => {
    const qc = new QueryClient();
    qc.setQueryData(['session', 1, 'lsp', 'definition', 'a', 1, 1], {});
    qc.setQueryData(['session', 2, 'lsp', 'implementation', 'a', 1, 1], {});
    qc.setQueryData(['session', 2, 'lsp', 'hover', 'a', 1, 1], {});
    await invalidateViewedDependentQueries(qc);
    await flush();
    expect(qc.getQueryData(['session', 1, 'lsp', 'definition', 'a', 1, 1])).toBeUndefined();
    expect(qc.getQueryData(['session', 2, 'lsp', 'implementation', 'a', 1, 1])).toBeUndefined();
    expect(qc.getQueryData(['session', 2, 'lsp', 'hover', 'a', 1, 1])).toBeDefined();
  });

  it('a Viewed change while a definition answer is in flight restarts the read and ends in success', async () => {
    const qc = new QueryClient();
    const key = ['session', 116, 'lsp', 'definition', 'c.go', 1, 1];
    let calls = 0;
    const queryFn = () => {
      calls += 1;
      return calls === 1 ? new Promise<{ targets: never[] }>(() => {}) : Promise.resolve({ targets: [] as never[], fresh: true });
    };
    const observer = new QueryObserver(qc, { queryKey: key, queryFn, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    await flush();
    expect(observer.getCurrentResult().fetchStatus).toBe('fetching');
    await invalidateViewedDependentQueries(qc);
    await flush();
    const result = observer.getCurrentResult();
    expect(result.status).toBe('success');
    expect(result.data).toEqual({ targets: [], fresh: true });
    expect(calls).toBe(2);
    unsubscribe();
  });

  it('stops quietly when the session itself is gone (404)', async () => {
    const { qc, invalidate } = seed(109);
    vi.mocked(apiPut).mockImplementationOnce(async () => {
      throw new ApiError(404, 'session not found: 109', undefined, undefined, undefined, undefined, 'session_not_found');
    });

    resetFoldsForLayoutSwitch(qc, 109);
    await flush();

    expect(bodiesFor(109, 'b.go')).toEqual([]);
    expect(pushToast).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe('layoutFoldPutFailure', () => {
  const notFound = (message: string, code?: string) => new ApiError(404, message, undefined, undefined, undefined, undefined, code);

  it('tells a missing file, a missing session or repo, and anything else apart by code', () => {
    expect(layoutFoldPutFailure(notFound('file not in diff: a.go', 'file_not_in_diff'))).toBe('skipPath');
    expect(layoutFoldPutFailure(notFound('session not found: 3', 'session_not_found'))).toBe('sessionGone');
    expect(layoutFoldPutFailure(notFound('repo not found: 2', 'repo_not_found'))).toBe('sessionGone');
    expect(layoutFoldPutFailure(new ApiError(500, 'boom'))).toBe('fail');
    expect(layoutFoldPutFailure(new Error('offline'))).toBe('fail');
  });

  it('does not go by the message', () => {
    expect(layoutFoldPutFailure(notFound('file not in diff: a.go'))).toBe('fail');
    expect(layoutFoldPutFailure(notFound('session not found: 3'))).toBe('fail');
  });

  it('treats every other 404 as a real failure', () => {
    expect(layoutFoldPutFailure(notFound('path not found: /tmp/x'))).toBe('fail');
    expect(layoutFoldPutFailure(notFound('blob not found: abc'))).toBe('fail');
    expect(layoutFoldPutFailure(notFound('Not Found'))).toBe('fail');
  });
});

// Issue #305 (docs/design.md §23): `auto_viewed` follows Viewed writes only.
describe('auto_viewed', () => {
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };

  it('is taken from the PUT response by applyFileStateResponse', () => {
    const files = [fileEntry({ path: 'a.go', viewed: true, auto_viewed: true })];
    const next = applyFileStateResponse(files, undefined, 'a.go', response({ auto_viewed: false })).files;
    expect(next?.[0].auto_viewed).toBe(false);
    const kept = applyFileStateResponse(files, undefined, 'a.go', response({ auto_viewed: true })).files;
    expect(kept?.[0].auto_viewed).toBe(true);
  });

  describe('optimistic update', () => {
    function seedAuto(id: number) {
      const qc = new QueryClient();
      qc.setQueryData(keys.files(id), [
        fileEntry({ path: 'a.go', viewed: true, collapsed: true, generated: true, auto_viewed: true, decls: null }),
      ]);
      vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
      return qc;
    }
    const autoOf = (qc: QueryClient, id: number) => qc.getQueryData<FileEntry[]>(keys.files(id))?.[0].auto_viewed;

    beforeEach(() => {
      vi.mocked(apiPut).mockReset();
    });

    it('drops auto the moment a Viewed PUT is sent, and keeps it for a collapsed-only PUT', async () => {
      const qc = seedAuto(301);
      let resolve!: (v: unknown) => void;
      vi.mocked(apiPut).mockImplementation(() => new Promise((r) => (resolve = r)) as never);

      const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 301));
      const collapsedOnly = observer.mutate({ path: 'a.go', patch: { collapsed: false } });
      await flush();
      expect(autoOf(qc, 301)).toBe(true);
      resolve(response({ viewed: true, collapsed: false, auto_viewed: true }));
      await collapsedOnly;
      expect(autoOf(qc, 301)).toBe(true);

      const viewedOff = observer.mutate({ path: 'a.go', patch: { viewed: false, collapsed: false } });
      await flush();
      expect(autoOf(qc, 301)).toBe(false); // before the response
      resolve(response({ viewed: false, collapsed: false, auto_viewed: false }));
      await viewedOff;
      expect(autoOf(qc, 301)).toBe(false);
    });

    it('drops auto while a declaration Viewed PUT is still pending', async () => {
      const qc = seedAuto(303);
      let resolve!: (v: unknown) => void;
      vi.mocked(apiPut).mockImplementationOnce(() => new Promise((r) => (resolve = r)) as never);
      // the follow-up whole-file fold PUT
      vi.mocked(apiPut).mockResolvedValue(response({ viewed: false, collapsed: false, auto_viewed: false }) as never);
      const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 303));
      const done = observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed: false, collapsed: false } });
      await flush();
      expect(autoOf(qc, 303)).toBe(false);
      resolve(response({ viewed: false, collapsed: false, auto_viewed: false }));
      await done;
    });

    it('drops auto for a declaration Viewed PUT too, and restores it if the PUT fails', async () => {
      const qc = seedAuto(302);
      vi.mocked(apiPut).mockRejectedValue(new Error('offline'));
      const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 302));
      const done = observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed: false } }).catch(() => {});
      await flush();
      await done;
      expect(autoOf(qc, 302)).toBe(true); // rolled back
    });
  });
});

// Issue #505 (docs/design.md §6 "見ていた head との照合").
describe('setFileStateMutationOptions and the viewed head', () => {
  const HEAD = 'a'.repeat(40);
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };
  function seed(id: number) {
    const qc = new QueryClient();
    qc.setQueryData(keys.session(id), { id, head_sha: HEAD } as SessionInfo);
    qc.setQueryData(keys.files(id), [fileEntry({ path: 'a.go', viewed: false, collapsed: false, decls: null })]);
    const invalidate = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    return { qc, invalidate };
  }
  const putBodies = () => vi.mocked(apiPut).mock.calls.map((c) => c[1]);

  beforeEach(() => {
    vi.mocked(apiPut).mockReset();
  });

  it('sends the cached head with a file Viewed PUT and with a declaration Viewed PUT', async () => {
    const { qc } = seed(501);
    vi.mocked(apiPut).mockResolvedValue(response({ viewed: false, collapsed: false }) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 501));
    await observer.mutate({ path: 'a.go', patch: { viewed: true } });
    await observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed: true } });
    expect(putBodies()[0]).toEqual({ viewed: true, head_sha: HEAD });
    expect(putBodies()[1]).toEqual({ decl: 'func:Foo', viewed: true, head_sha: HEAD });
  });

  it('on head_moved keeps the optimistic value, invalidates session / files / diffs and does not toast', async () => {
    const { qc, invalidate } = seed(502);
    const pushToast = vi.fn();
    useAppStore.setState({ pushToast: pushToast as never });
    qc.setQueryData(keys.fileDiff(502, 'a.go'), { rows: [], head_sha: HEAD, decls: null } as unknown as FileDiff);
    qc.setQueryData(keys.allDiffs(502), { files: [] });
    vi.mocked(apiPut).mockRejectedValue(new ApiError(409, 'moved', undefined, undefined, undefined, undefined, 'head_moved'));
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 502));
    await observer.mutate({ path: 'a.go', patch: { viewed: true } }).catch(() => {});
    await flush();

    // Not rolled back to the snapshot (viewed: false).
    expect(qc.getQueryData<FileEntry[]>(keys.files(502))?.[0].viewed).toBe(true);
    const invalidated = invalidate.mock.calls.map((c) => c[0]?.queryKey);
    expect(invalidated).toContainEqual(keys.session(502));
    expect(invalidated).toContainEqual(keys.files(502));
    expect(invalidated).toContainEqual(keys.fileDiff(502, 'a.go'));
    expect(invalidated).toContainEqual(keys.allDiffs(502));
    expect(pushToast).not.toHaveBeenCalled();
    useAppStore.setState(useAppStore.getInitialState());
  });

  const STALE = 'd'.repeat(40);
  const seedStaleDiff = (qc: QueryClient, id: number) => {
    qc.setQueryData(keys.fileDiff(id, 'a.go'), { rows: [], head_sha: STALE, decls: null } as unknown as FileDiff);
    // (`seed` stubs `invalidateQueries`, so mark it stale on the query itself.)
    qc.getQueryCache().find({ queryKey: keys.fileDiff(id, 'a.go'), exact: true })?.invalidate();
  };

  it('ignores an invalidated diff nobody is watching and sends the session head', async () => {
    const { qc } = seed(507);
    seedStaleDiff(qc, 507);
    vi.mocked(apiPut).mockResolvedValue(response() as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 507));
    await observer.mutate({ path: 'a.go', patch: { viewed: true } });
    expect(putBodies()[0]).toEqual({ viewed: true, head_sha: HEAD });
  });

  it('ignores an invalidated diff that only an enabled: false observer (a folded heading) holds', async () => {
    const { qc } = seed(509);
    seedStaleDiff(qc, 509);
    const watcher = new QueryObserver(qc, { queryKey: keys.fileDiff(509, 'a.go'), queryFn: () => new Promise(() => {}), enabled: false });
    const unsubscribe = watcher.subscribe(() => {});
    vi.mocked(apiPut).mockResolvedValue(response() as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 509));
    await observer.mutate({ path: 'a.go', patch: { viewed: true } });
    expect(putBodies()[0]).toEqual({ viewed: true, head_sha: HEAD });
    unsubscribe();
  });

  it('uses an invalidated diff that an enabled observer shows (it still shows the old content)', async () => {
    const { qc } = seed(508);
    seedStaleDiff(qc, 508);
    const watcher = new QueryObserver(qc, { queryKey: keys.fileDiff(508, 'a.go'), queryFn: () => new Promise(() => {}), enabled: true });
    const unsubscribe = watcher.subscribe(() => {});
    vi.mocked(apiPut).mockResolvedValue(response() as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 508));
    await observer.mutate({ path: 'a.go', patch: { viewed: true } });
    expect(putBodies()[0]).toEqual({ viewed: true, head_sha: STALE });
    unsubscribe();
  });

  it('sends the head seen at the click, not the session head at send time', async () => {
    const { qc } = seed(504);
    let release!: (v: unknown) => void;
    vi.mocked(apiPut).mockImplementationOnce(() => new Promise((r) => (release = r)) as never);
    vi.mocked(apiPut).mockResolvedValue(response() as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 504));
    void observer.mutate({ path: 'a.go', patch: { collapsed: true } });
    await flush(); // the first PUT is in flight
    const second = observer.mutate({ path: 'a.go', patch: { viewed: true } });
    await flush(); // queued behind it
    // A refresh lands while the second PUT waits.
    qc.setQueryData(keys.session(504), { id: 504, head_sha: 'b'.repeat(40) } as SessionInfo);
    release(response());
    await second;
    expect(putBodies()[1]).toEqual({ viewed: true, head_sha: HEAD });
  });

  it('sends the head of the diff on screen when it differs from the session head', async () => {
    const { qc } = seed(505);
    const DIFF_HEAD = 'c'.repeat(40);
    qc.setQueryData(keys.fileDiff(505, 'a.go'), { rows: [], head_sha: DIFF_HEAD, decls: null } as unknown as FileDiff);
    vi.mocked(apiPut).mockResolvedValue(response() as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 505));
    await observer.mutate({ path: 'a.go', patch: { viewed: true } });
    expect(putBodies()[0]).toEqual({ viewed: true, head_sha: DIFF_HEAD });
  });

  it('on head_moved with a later operation queued, invalidates only the session', async () => {
    const { qc, invalidate } = seed(506);
    let fail!: (e: unknown) => void;
    vi.mocked(apiPut).mockImplementationOnce(() => new Promise((_, rej) => (fail = rej)) as never);
    vi.mocked(apiPut).mockResolvedValue(response() as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 506));
    const first = observer.mutate({ path: 'a.go', patch: { viewed: true } }).catch(() => {});
    await flush();
    const second = observer.mutate({ path: 'a.go', patch: { viewed: false } });
    await flush();
    invalidate.mockClear();
    fail(new ApiError(409, 'moved', undefined, undefined, undefined, undefined, 'head_moved'));
    await first;
    // (The queued operation's own `onSettled` may refetch `files` later.)
    const invalidated = invalidate.mock.calls.map((c) => c[0]?.queryKey);
    expect(invalidated).toContainEqual(keys.session(506));
    expect(invalidated).not.toContainEqual(keys.fileDiff(506, 'a.go'));
    expect(invalidated).not.toContainEqual(keys.allDiffs(506));
    await second;
  });

  it('rolls back for any other error', async () => {
    const { qc } = seed(503);
    vi.mocked(apiPut).mockRejectedValue(new ApiError(409, 'other'));
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 503));
    await observer.mutate({ path: 'a.go', patch: { viewed: true } }).catch(() => {});
    await flush();
    expect(qc.getQueryData<FileEntry[]>(keys.files(503))?.[0].viewed).toBe(false);
  });
});

// Issue #731 (docs/design.md §6 "見ていた head との照合"): writing the declared
// state into a diff cache that a head change had invalidated must not clear
// the invalidation.
describe('setFileStateMutationOptions keeps invalidated diff caches invalidated (#731)', () => {
  const OLD = 'd'.repeat(40);
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const diffs = () => ({ rows: [], head_sha: OLD, decls: [declEntry()] }) as unknown as FileDiff;
  const queryOf = (qc: QueryClient, queryKey: readonly unknown[]) => qc.getQueryCache().find({ queryKey, exact: true })!;
  function seed(id: number, invalidate: boolean) {
    const qc = new QueryClient();
    qc.setQueryData(keys.session(id), { id, head_sha: OLD } as SessionInfo);
    qc.setQueryData(keys.files(id), [fileEntry({ path: 'a.go', viewed: true, collapsed: true, decls: null })]);
    qc.setQueryData(keys.fileDiff(id, 'a.go'), diffs());
    qc.setQueryData(keys.fileDiffForce(id, 'a.go'), diffs());
    qc.setQueryData(keys.allDiffs(id), { files: [sessionFileDiff({ path: 'a.go', diff: diffs() })] });
    vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    if (invalidate) for (const k of [keys.fileDiff(id, 'a.go'), keys.fileDiffForce(id, 'a.go'), keys.allDiffs(id)]) queryOf(qc, k).invalidate();
    return qc;
  }
  const marks = (qc: QueryClient, id: number) =>
    [keys.fileDiff(id, 'a.go'), keys.fileDiffForce(id, 'a.go'), keys.allDiffs(id)].map((k) => queryOf(qc, k).state.isInvalidated);

  beforeEach(() => {
    vi.mocked(apiPut).mockReset();
  });

  it('keeps the marks after an unfold PUT ({ collapsed: false })', async () => {
    const qc = seed(7311, true);
    vi.mocked(apiPut).mockResolvedValue(response({ viewed: true, collapsed: false, decls: [declState()] }) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7311));
    await observer.mutate({ path: 'a.go', patch: { collapsed: false } });
    expect(marks(qc, 7311)).toEqual([true, true, true]);
  });

  it('keeps the marks right after the optimistic write and after the response of a Viewed-off PUT', async () => {
    const qc = seed(7312, true);
    let release!: (v: unknown) => void;
    vi.mocked(apiPut).mockImplementationOnce(() => new Promise((r) => (release = r)) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7312));
    const done = observer.mutate({ path: 'a.go', patch: { viewed: false, collapsed: false } });
    await flush(); // onMutate ran, the PUT is in flight
    expect(marks(qc, 7312)).toEqual([true, true, true]);
    release(response({ viewed: false, collapsed: false, decls: [declState({ viewed: false })] }));
    await done;
    expect(marks(qc, 7312)).toEqual([true, true, true]);
  });

  it('keeps the marks after the second (fold) PUT of a declaration toggle that flips the file', async () => {
    const qc = seed(7315, true);
    qc.setQueryData(keys.files(7315), [fileEntry({ path: 'a.go', viewed: false, collapsed: false, decls: null })]);
    vi.mocked(apiPut)
      .mockResolvedValueOnce(response({ viewed: true, collapsed: false, decls: [declState()] }) as never)
      .mockResolvedValueOnce(response({ viewed: true, collapsed: true, decls: [declState()] }) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7315));
    await observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed: true } });
    expect(vi.mocked(apiPut)).toHaveBeenCalledTimes(2);
    expect(marks(qc, 7315)).toEqual([true, true, true]);
  });

  it('keeps the marks when the PUT fails and the optimistic write is rolled back', async () => {
    const qc = seed(7313, true);
    vi.mocked(apiPut).mockRejectedValue(new ApiError(500, 'boom'));
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7313));
    await observer.mutate({ path: 'a.go', patch: { viewed: false, collapsed: false } }).catch(() => {});
    await flush();
    expect(marks(qc, 7313)).toEqual([true, true, true]);
    expect(qc.getQueryData<FileDiff>(keys.fileDiff(7313, 'a.go'))?.decls?.[0].viewed).toBe(false); // rolled back
  });

  it('leaves no mark on the new head data that a running refetch brings after the write', async () => {
    const qc = seed(7316, true);
    const NEW = 'e'.repeat(40);
    let land!: (v: FileDiff) => void;
    const watcher = new QueryObserver(qc, {
      queryKey: keys.fileDiff(7316, 'a.go'),
      queryFn: () => new Promise<FileDiff>((r) => (land = r)),
      staleTime: Infinity,
    });
    const unsubscribe = watcher.subscribe(() => {});
    await flush(); // the invalidated, active query refetches (held open)
    vi.mocked(apiPut).mockResolvedValue(response({ viewed: false, collapsed: false, decls: [declState({ viewed: false })] }) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7316));
    await observer.mutate({ path: 'a.go', patch: { viewed: false, collapsed: false } });
    expect(queryOf(qc, keys.fileDiff(7316, 'a.go')).state.isInvalidated).toBe(true);
    land({ rows: [], head_sha: NEW, decls: [declEntry()] } as unknown as FileDiff);
    await flush();
    const q = queryOf(qc, keys.fileDiff(7316, 'a.go'));
    expect((q.state.data as FileDiff | undefined)?.head_sha).toBe(NEW);
    expect(q.state.isInvalidated).toBe(false);
    unsubscribe();
  });

  it('puts no mark on caches that were not invalidated', async () => {
    const qc = seed(7314, false);
    vi.mocked(apiPut).mockResolvedValue(response({ viewed: false, collapsed: false, decls: [declState({ viewed: false })] }) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7314));
    await observer.mutate({ path: 'a.go', patch: { viewed: false, collapsed: false } });
    await observer.mutate({ path: 'a.go', patch: { collapsed: false } });
    expect(marks(qc, 7314)).toEqual([false, false, false]);
  });
});

// Issue #740 (docs/design.md §6 "見ていた head との照合"): a failed PUT rolls a
// diff cache back only while it still holds what this PUT's optimistic write
// put there.
describe('setFileStateMutationOptions rolls diff caches back only when untouched since the optimistic write (#740)', () => {
  const OLD = 'd'.repeat(40);
  const NEW = 'e'.repeat(40);
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const diffAt = (head: string) => ({ rows: [], head_sha: head, decls: [declEntry()] }) as unknown as FileDiff;
  const declViewed = (d: FileDiff | undefined) => d?.decls?.[0].viewed;
  const allDiffsOf = (qc: QueryClient, id: number) =>
    qc.getQueryData<AllDiffsResponse>(keys.allDiffs(id))?.files.find((f) => f.path === 'a.go')?.diff;
  function seed(id: number) {
    const qc = new QueryClient();
    qc.setQueryData(keys.session(id), { id, head_sha: OLD } as SessionInfo);
    qc.setQueryData(keys.files(id), [fileEntry({ path: 'a.go', viewed: false, collapsed: false, decls: null })]);
    qc.setQueryData(keys.fileDiff(id, 'a.go'), diffAt(OLD));
    qc.setQueryData(keys.fileDiffForce(id, 'a.go'), diffAt(OLD));
    qc.setQueryData(keys.allDiffs(id), { files: [sessionFileDiff({ path: 'a.go', diff: diffAt(OLD) })] });
    vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    return qc;
  }
  // A push's refetch landing in all three caches: another head, other rows.
  const landNewHead = (qc: QueryClient, id: number) => {
    const fresh = () => ({ rows: [{ marker: 'new' }], head_sha: NEW, decls: [declEntry()] }) as unknown as FileDiff;
    qc.setQueryData(keys.fileDiff(id, 'a.go'), fresh());
    qc.setQueryData(keys.fileDiffForce(id, 'a.go'), fresh());
    qc.setQueryData(keys.allDiffs(id), { files: [sessionFileDiff({ path: 'a.go', diff: fresh() })] });
  };

  beforeEach(() => {
    vi.mocked(apiPut).mockReset();
  });

  it('restores all three caches when the PUT fails and nothing else wrote them', async () => {
    const qc = seed(7401);
    let fail!: (e: Error) => void;
    vi.mocked(apiPut).mockReturnValue(new Promise((_, reject) => (fail = reject)) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7401));
    const done = observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed: true } }).catch(() => {});
    await flush();
    expect(declViewed(qc.getQueryData<FileDiff>(keys.fileDiff(7401, 'a.go')))).toBe(true);
    expect(declViewed(qc.getQueryData<FileDiff>(keys.fileDiffForce(7401, 'a.go')))).toBe(true);
    expect(declViewed(allDiffsOf(qc, 7401))).toBe(true);
    fail(new ApiError(500, 'boom'));
    await done;
    await flush();
    expect(qc.getQueryData<FileDiff>(keys.fileDiff(7401, 'a.go'))).toEqual(diffAt(OLD));
    expect(qc.getQueryData<FileDiff>(keys.fileDiffForce(7401, 'a.go'))).toEqual(diffAt(OLD));
    expect(allDiffsOf(qc, 7401)).toEqual(diffAt(OLD));
  });

  it('leaves all three caches alone when a push landed a new head in them during the PUT', async () => {
    const qc = seed(7402);
    let fail!: (e: Error) => void;
    vi.mocked(apiPut).mockReturnValue(new Promise((_, reject) => (fail = reject)) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7402));
    const done = observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed: true } }).catch(() => {});
    await flush();
    landNewHead(qc, 7402);
    fail(new ApiError(500, 'boom'));
    await done;
    await flush();
    expect(qc.getQueryData<FileDiff>(keys.fileDiff(7402, 'a.go'))?.head_sha).toBe(NEW);
    expect(qc.getQueryData<FileDiff>(keys.fileDiffForce(7402, 'a.go'))?.head_sha).toBe(NEW);
    expect(allDiffsOf(qc, 7402)?.head_sha).toBe(NEW);
  });

  it('rolls back this file in allDiffs but keeps another file’s newer entry', async () => {
    const qc = seed(7404);
    qc.setQueryData(keys.allDiffs(7404), {
      files: [sessionFileDiff({ path: 'a.go', diff: diffAt(OLD) }), sessionFileDiff({ path: 'b.go', diff: diffAt(OLD) })],
    });
    let fail!: (e: Error) => void;
    vi.mocked(apiPut).mockReturnValue(new Promise((_, reject) => (fail = reject)) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7404));
    const done = observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed: true } }).catch(() => {});
    await flush();
    qc.setQueryData<AllDiffsResponse>(keys.allDiffs(7404), (cur) => ({
      files: cur!.files.map((f) => (f.path === 'b.go' ? { ...f, diff: diffAt(NEW) } : f)),
    }));
    fail(new ApiError(500, 'boom'));
    await done;
    await flush();
    const files = qc.getQueryData<AllDiffsResponse>(keys.allDiffs(7404))!.files;
    expect(files.find((f) => f.path === 'a.go')?.diff).toEqual(diffAt(OLD));
    expect(files.find((f) => f.path === 'b.go')?.diff.head_sha).toBe(NEW);
  });

  it('judges each cache on its own: only the one a push replaced is kept', async () => {
    const qc = seed(7405);
    let fail!: (e: Error) => void;
    vi.mocked(apiPut).mockReturnValue(new Promise((_, reject) => (fail = reject)) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7405));
    const done = observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed: true } }).catch(() => {});
    await flush();
    qc.setQueryData(keys.fileDiff(7405, 'a.go'), diffAt(NEW));
    fail(new ApiError(500, 'boom'));
    await done;
    await flush();
    expect(qc.getQueryData<FileDiff>(keys.fileDiff(7405, 'a.go'))?.head_sha).toBe(NEW);
    expect(qc.getQueryData<FileDiff>(keys.fileDiffForce(7405, 'a.go'))).toEqual(diffAt(OLD));
    expect(allDiffsOf(qc, 7405)).toEqual(diffAt(OLD));
  });

  it('does not touch diff caches when a collapsed-only PUT fails', async () => {
    const qc = seed(7403);
    let fail!: (e: Error) => void;
    vi.mocked(apiPut).mockReturnValue(new Promise((_, reject) => (fail = reject)) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 7403));
    const done = observer.mutate({ path: 'a.go', patch: { collapsed: true } }).catch(() => {});
    await flush();
    landNewHead(qc, 7403);
    fail(new ApiError(500, 'boom'));
    await done;
    await flush();
    expect(qc.getQueryData<FileDiff>(keys.fileDiff(7403, 'a.go'))?.head_sha).toBe(NEW);
    expect(qc.getQueryData<FileDiff>(keys.fileDiffForce(7403, 'a.go'))?.head_sha).toBe(NEW);
    expect(allDiffsOf(qc, 7403)?.head_sha).toBe(NEW);
    expect(qc.getQueryData<FileEntry[]>(keys.files(7403))?.[0].collapsed).toBe(false); // the list still rolls back
  });
});

describe('setFileStateMutationOptions drops a files read from between the two PUTs (#1689)', () => {
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const entry = (viewed: boolean, collapsed: boolean) => fileEntry({ path: 'a.go', viewed, collapsed, decls: null });

  // A declaration toggle to `viewed`, with a `files` read started during the
  // first PUT and still running when the second one is sent.
  async function toggleAcrossRead(id: number, viewed: boolean) {
    const qc = new QueryClient();
    qc.setQueryData(keys.files(id), [entry(!viewed, !viewed)]);
    const reads: ((files: FileEntry[]) => void)[] = [];
    const watcher = new QueryObserver(qc, {
      queryKey: keys.files(id),
      queryFn: () => new Promise<FileEntry[]>((r) => reads.push(r)),
      staleTime: Infinity,
    });
    const unsubscribe = watcher.subscribe(() => {});
    let replyFirst!: (v: unknown) => void;
    let replySecond!: (v: unknown) => void;
    let failSecond!: (e: unknown) => void;
    vi.mocked(apiPut)
      .mockImplementationOnce(() => new Promise((r) => (replyFirst = r)) as never)
      .mockImplementationOnce(
        () =>
          new Promise((r, rej) => {
            replySecond = r;
            failSecond = rej;
          }) as never,
      );
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, id));
    const done = observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed } });
    await flush(); // `onMutate`'s own cancel is over, the first PUT is in flight
    void qc.refetchQueries({ queryKey: keys.files(id) });
    replyFirst(response({ viewed, collapsed: !viewed }));
    await flush(); // the second PUT is in flight
    expect(vi.mocked(apiPut)).toHaveBeenCalledTimes(2);
    reads[0]([entry(viewed, !viewed)]);
    await flush();
    const cached = () => qc.getQueryData<FileEntry[]>(keys.files(id))?.[0];
    return { done, reads, cached, replySecond, failSecond, unsubscribe };
  }

  beforeEach(() => {
    vi.mocked(apiPut).mockReset();
  });

  it.each([
    { id: 16891, viewed: true, name: 'keeps the file folded when marking Viewed' },
    { id: 16892, viewed: false, name: 'keeps the file open when removing Viewed' },
  ])('$name', async ({ id, viewed }) => {
    const { done, cached, replySecond, unsubscribe } = await toggleAcrossRead(id, viewed);
    expect(cached()).toMatchObject({ viewed, collapsed: viewed });
    replySecond(response({ viewed, collapsed: viewed }));
    await done;
    expect(cached()).toMatchObject({ viewed, collapsed: viewed });
    unsubscribe();
  });

  it('still reads files again when the second PUT fails', async () => {
    const { done, reads, cached, failSecond, unsubscribe } = await toggleAcrossRead(16893, true);
    failSecond(new ApiError(500, 'boom'));
    await done;
    await flush();
    expect(reads).toHaveLength(2);
    reads[1]([entry(true, false)]);
    await flush();
    expect(cached()).toMatchObject({ viewed: true, collapsed: false });
    unsubscribe();
  });
});

describe('forced file diff (#52)', () => {
  it('has keys of its own, under the same prefix as the normal ones', () => {
    expect(keys.fileDiffForce(1, 'a.go')).toEqual(['session', 1, 'diff', 'a.go', 'force']);
    expect(keys.fileDiffForce(1, 'a.go')).not.toEqual(keys.fileDiff(1, 'a.go'));
    expect(keys.commitDiffForce(1, 'c1', 'a.go')).toEqual(['commit', 1, 'c1', 'diff', 'a.go', 'force']);
    // A head change drops it with the other session reads.
    expect(keys.fileDiffForce(1, 'a.go').slice(0, 2)).toEqual(keys.session(1));
  });

  it('uses the force keys only when forced', () => {
    expect(fileDiffQueryOptions(1, 'a.go', null).queryKey).toEqual(keys.fileDiff(1, 'a.go'));
    expect(fileDiffQueryOptions(1, 'a.go', null, true).queryKey).toEqual(keys.fileDiffForce(1, 'a.go'));
    expect(fileDiffQueryOptions(1, 'a.go', 'c1', true).queryKey).toEqual(keys.commitDiffForce(1, 'c1', 'a.go'));
    expect(fileDiffQueryOptions(1, 'a.go', 'c1', true).staleTime).toBe(Infinity);
  });

  it('a Viewed PUT carries the head of the forced diff when only that entry is cached', async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.session(602), { id: 602, head_sha: 'b'.repeat(40) } as SessionInfo);
    qc.setQueryData(keys.files(602), [fileEntry({ path: 'a.go' })]);
    vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    qc.setQueryData(keys.fileDiffForce(602, 'a.go'), { rows: [], head_sha: 'c'.repeat(40), decls: null } as unknown as FileDiff);
    vi.mocked(apiPut).mockReset();
    vi.mocked(apiPut).mockResolvedValue(response({ viewed: true }) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 602));
    await observer.mutate({ path: 'a.go', patch: { viewed: true } });
    expect(vi.mocked(apiPut).mock.calls[0][1]).toEqual({ viewed: true, head_sha: 'c'.repeat(40) });
  });

  it('useSetFileState patches the forced entry as well as the normal one, and rolls both back', async () => {
    const HEAD = 'a'.repeat(40);
    const qc = new QueryClient();
    qc.setQueryData(keys.session(601), { id: 601, head_sha: HEAD } as SessionInfo);
    qc.setQueryData(keys.files(601), [fileEntry({ path: 'a.go' })]);
    vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    const forced = { rows: [], head_sha: HEAD, decls: [declEntry()] } as unknown as FileDiff;
    const normal = { rows: [], head_sha: HEAD, decls: [declEntry()] } as unknown as FileDiff;
    qc.setQueryData(keys.fileDiffForce(601, 'a.go'), forced);
    qc.setQueryData(keys.fileDiff(601, 'a.go'), normal);
    let fail: (e: Error) => void = () => {};
    vi.mocked(apiPut).mockReset();
    vi.mocked(apiPut).mockReturnValue(new Promise((_, reject) => (fail = reject)) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 601));
    const done = observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed: true } }).catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(qc.getQueryData<FileDiff>(keys.fileDiffForce(601, 'a.go'))?.decls?.[0].viewed).toBe(true);
    expect(qc.getQueryData<FileDiff>(keys.fileDiff(601, 'a.go'))?.decls?.[0].viewed).toBe(true);
    fail(new Error('boom'));
    await done;
    await new Promise((r) => setTimeout(r, 0));
    expect(qc.getQueryData<FileDiff>(keys.fileDiffForce(601, 'a.go'))).toEqual(forced);
    expect(qc.getQueryData<FileDiff>(keys.fileDiff(601, 'a.go'))).toEqual(normal);
  });
});

describe('invalidateViewedDependentQueries', () => {
  it('marks every session’s files and diffs stale, and nothing else', async () => {
    const qc = new QueryClient();
    const viewed = [
      keys.files(1),
      keys.fileDiff(1, 'a.go'),
      keys.allDiffs(2),
      keys.sinceViewed(2, 'a.go'),
      keys.renderedDiff(2, 'a.md'),
    ];
    const others = [
      keys.session(1),
      keys.threads(1),
      keys.conversation(1),
      keys.review(1),
      keys.storybook(1, 'a.tsx'),
      keys.lspStatus(1),
      keys.lspHover(1, 'a.go', 1, 1),
      keys.source(1, 'a.go'),
      keys.settings(),
      keys.sessions(),
    ];
    for (const k of [...viewed, ...others]) qc.setQueryData(k, {});
    await invalidateViewedDependentQueries(qc);
    expect([...viewed, ...others].filter((k) => qc.getQueryState(k)?.isInvalidated)).toEqual(viewed);
  });
});

describe('useUpdateSettings’s onSuccess', () => {
  beforeEach(() => {
    vi.mocked(apiPut).mockReset();
  });

  async function run(previous: boolean, next: boolean) {
    const qc = new QueryClient();
    qc.setQueryData(keys.settings(), { auto_view_generated: previous });
    qc.setQueryData(keys.files(1), []);
    vi.mocked(apiPut).mockResolvedValue({ auto_view_generated: next } as never);
    const observer = new MutationObserver(qc, updateSettingsMutationOptions(qc));
    await observer.mutate({ auto_view_generated: next });
    await new Promise((r) => setTimeout(r, 0));
    return qc;
  }

  it('stores the response and drops the files when the value changed (a missed SSE)', async () => {
    const qc = await run(false, true);
    expect(qc.getQueryData(keys.settings())).toEqual({ auto_view_generated: true });
    expect(qc.getQueryState(keys.files(1))?.isInvalidated).toBe(true);
  });

  it('puts the response language in the language query too', async () => {
    const qc = new QueryClient();
    vi.mocked(apiPut).mockResolvedValue({ auto_view_generated: false, ui_language: 'ja', language: 'ja' } as never);
    const observer = new MutationObserver(qc, updateSettingsMutationOptions(qc));
    await observer.mutate({ ui_language: 'ja' });
    expect(qc.getQueryData(keys.language())).toEqual({ language: 'ja' });
  });

  it('leaves the files alone when nothing changed', async () => {
    const qc = await run(true, true);
    expect(qc.getQueryState(keys.files(1))?.isInvalidated).toBe(false);
  });
});

// Issue #305: a generated file that is not Viewed still folds on a layout
// switch, through both re-check paths of `resetFoldsForLayoutSwitch`
// (the up-front `writePending` and the per-PUT `currentTarget`).
describe('resetFoldsForLayoutSwitch with a generated file', () => {
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };
  beforeEach(() => {
    vi.mocked(apiPut).mockReset();
    vi.mocked(apiPut).mockImplementation(async (url) => response({ path: String(url).split('/state/')[1] }) as never);
  });

  it('targets collapsed = true for a not-Viewed generated file, in the cache and in the PUT', async () => {
    const qc = new QueryClient();
    vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    qc.setQueryData<FileEntry[]>(keys.files(120), [
      fileEntry({ path: 'gen.go', viewed: false, generated: true, collapsed: false }),
      fileEntry({ path: 'plain.go', viewed: false, collapsed: true }),
    ]);
    resetFoldsForLayoutSwitch(qc, 120);
    const collapsed = () => Object.fromEntries(qc.getQueryData<FileEntry[]>(keys.files(120))!.map((f) => [f.path, f.collapsed]));
    expect(collapsed()).toEqual({ 'gen.go': true, 'plain.go': false });
    await flush();
    expect(vi.mocked(apiPut).mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ['/api/sessions/120/state/gen.go', { collapsed: true }],
      ['/api/sessions/120/state/plain.go', { collapsed: false }],
    ]);
    // (This is the up-front write; the per-PUT write-back is covered below.)
    expect(collapsed()['gen.go']).toBe(true);
  });

  it('keeps folding it when a refetch lands mid-batch with viewed still false', async () => {
    const qc = new QueryClient();
    vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    qc.setQueryData<FileEntry[]>(keys.files(121), [
      fileEntry({ path: 'a.go', viewed: true, collapsed: false }),
      fileEntry({ path: 'gen.go', viewed: false, generated: true, collapsed: false }),
    ]);
    let release!: (v: unknown) => void;
    vi.mocked(apiPut).mockImplementationOnce(() => new Promise((r) => (release = r)) as never);
    resetFoldsForLayoutSwitch(qc, 121);
    await flush(); // a.go's PUT in flight
    qc.setQueryData<FileEntry[]>(keys.files(121), (files) => files?.map((f) => ({ ...f, collapsed: false })));
    release(response({ path: 'a.go' }));
    await flush();
    expect(vi.mocked(apiPut).mock.calls.map((c) => [c[0], c[1]])).toContainEqual(['/api/sessions/121/state/gen.go', { collapsed: true }]);
    expect(qc.getQueryData<FileEntry[]>(keys.files(121))?.find((f) => f.path === 'gen.go')?.collapsed).toBe(true);
  });
});

describe('withSessionLastOpened', () => {
  const row = (id: number, at: string) => ({ id, last_opened_at: at }) as SessionRecord;

  it('replaces only the matching row', () => {
    const list = [row(1, 'a'), row(2, 'b')];
    const next = withSessionLastOpened(list, 2, 'c');
    expect(next.map((s) => s.last_opened_at)).toEqual(['a', 'c']);
    expect(next[0]).toBe(list[0]);
  });

  it('returns the same array when the value is unchanged or the row is missing', () => {
    const list = [row(1, 'a')];
    expect(withSessionLastOpened(list, 1, 'a')).toBe(list);
    expect(withSessionLastOpened(list, 9, 'z')).toBe(list);
  });
});

describe('mirrorLastOpenedIntoList (Issue #486)', () => {
  const row = (id: number, at: string) => ({ id, last_opened_at: at }) as SessionRecord;

  it('does not touch the list cache (so not its dataUpdatedAt) when nothing changes', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const qc = new QueryClient();
      const list = [row(1, 'a')];
      qc.setQueryData(keys.sessions(), list);
      const at = qc.getQueryState(keys.sessions())!.dataUpdatedAt;
      vi.setSystemTime(Date.now() + 1000);
      mirrorLastOpenedIntoList(qc, 9, 'z'); // not in the list
      mirrorLastOpenedIntoList(qc, 1, 'a'); // same value
      expect(qc.getQueryState(keys.sessions())!.dataUpdatedAt).toBe(at);
      expect(qc.getQueryData(keys.sessions())).toBe(list);
      mirrorLastOpenedIntoList(qc, 1, 'b');
      expect(qc.getQueryState(keys.sessions())!.dataUpdatedAt).toBeGreaterThan(at);
      expect(qc.getQueryData<SessionRecord[]>(keys.sessions())![0].last_opened_at).toBe('b');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing without a cached list', () => {
    const qc = new QueryClient();
    mirrorLastOpenedIntoList(qc, 1, 'a');
    expect(qc.getQueryData(keys.sessions())).toBeUndefined();
  });
});

// Issue #402: the server re-reads `origin` on a re-registration (409) and on
// session creation, so both refresh `repos` (the headings show owner/name).
describe('relocateRepoMutationOptions (Issue #356)', () => {
  const cloneMissing = () => new ApiError(409, 'local clone not found', undefined, undefined, undefined, undefined, 'clone_missing');

  async function failed(qc: QueryClient, queryKey: readonly unknown[], err: Error) {
    await qc.fetchQuery({ queryKey, queryFn: () => Promise.reject(err), retry: false }).catch(() => {});
  }

  it('refetches only that repo\'s session info, lsp status and clone_missing failures', async () => {
    vi.mocked(apiPost).mockReset();
    vi.mocked(apiPost).mockResolvedValue({ id: 1 });
    const qc = new QueryClient();
    qc.setQueryData(keys.repos(), []);
    qc.setQueryData(keys.sessions(), [
      { id: 1, repo_id: 1 },
      { id: 2, repo_id: 2 },
    ]);
    // Repo 1's session 1.
    qc.setQueryData(keys.session(1), {});
    qc.setQueryData(keys.lspStatus(1), {});
    await failed(qc, keys.files(1), cloneMissing());
    await failed(qc, keys.commits(1), cloneMissing());
    await failed(qc, keys.fileDiff(1, 'a.rs'), new ApiError(500, 'boom'));
    qc.setQueryData(keys.threads(1), []);
    qc.setQueryData(keys.checks(1), {});
    // Repo 2's session 2.
    qc.setQueryData(keys.session(2), {});
    await failed(qc, keys.files(2), cloneMissing());

    // A failed fetch leaves a query invalidated; start every one clean.
    for (const q of qc.getQueryCache().getAll()) q.setState({ isInvalidated: false });
    const observer = new MutationObserver(qc, relocateRepoMutationOptions(qc));
    const unsubscribe = observer.subscribe(() => {});
    await observer.mutate({ repoId: 1, path: '/new' });
    unsubscribe();

    expect(vi.mocked(apiPost)).toHaveBeenCalledWith('/api/repos/1/relocate', { path: '/new' });
    const invalidated = (k: readonly unknown[]) => qc.getQueryState(k)?.isInvalidated;
    expect(invalidated(keys.repos())).toBe(true);
    expect(invalidated(keys.sessions())).toBe(true);
    expect(invalidated(keys.session(1))).toBe(true);
    expect(invalidated(keys.lspStatus(1))).toBe(true);
    expect(invalidated(keys.files(1))).toBe(true);
    expect(invalidated(keys.commits(1))).toBe(true);
    // Not a clone_missing failure, GitHub-backed, or another repo's session.
    expect(invalidated(keys.fileDiff(1, 'a.rs'))).toBe(false);
    expect(invalidated(keys.threads(1))).toBe(false);
    expect(invalidated(keys.checks(1))).toBe(false);
    expect(invalidated(keys.session(2))).toBe(false);
    expect(invalidated(keys.files(2))).toBe(false);
  });
});

describe('registerRepoMutationOptions', () => {
  beforeEach(() => {
    vi.mocked(apiPost).mockReset();
  });

  async function run(qc: QueryClient) {
    const observer = new MutationObserver(qc, registerRepoMutationOptions(qc));
    const unsubscribe = observer.subscribe(() => {});
    await observer.mutate({ path: '/p' }).catch(() => {});
    unsubscribe();
  }

  it('invalidates repos on success', async () => {
    vi.mocked(apiPost).mockResolvedValue({ id: 1 });
    const qc = new QueryClient();
    qc.setQueryData(keys.repos(), []);
    await run(qc);
    expect(qc.getQueryState(keys.repos())?.isInvalidated).toBe(true);
  });

  it('invalidates the review requests on success and on a 409 (Issue #497)', async () => {
    vi.mocked(apiPost).mockResolvedValue({ id: 1 });
    const qc = new QueryClient();
    qc.setQueryData(keys.reviewRequests(), { items: [], total: 0 });
    await run(qc);
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
    vi.mocked(apiPost).mockRejectedValue(new ApiError(409, 'already registered'));
    const qc2 = new QueryClient();
    qc2.setQueryData(keys.reviewRequests(), { items: [], total: 0 });
    await run(qc2);
    expect(qc2.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });

  it('invalidates repos on a 409 (already registered)', async () => {
    vi.mocked(apiPost).mockRejectedValue(new ApiError(409, 'already registered'));
    const qc = new QueryClient();
    qc.setQueryData(keys.repos(), []);
    await run(qc);
    expect(qc.getQueryState(keys.repos())?.isInvalidated).toBe(true);
  });

  it('waits for the repos refetch after a 409 before settling', async () => {
    vi.mocked(apiPost).mockRejectedValue(new ApiError(409, 'already registered'));
    const qc = new QueryClient();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const repos = new QueryObserver(qc, {
      queryKey: keys.repos(),
      queryFn: async () => {
        calls += 1;
        if (calls > 1) await gate;
        return [];
      },
    });
    const unsubscribeRepos = repos.subscribe(() => {});
    await vi.waitFor(() => expect(calls).toBe(1));
    await vi.waitFor(() => expect(qc.getQueryState(keys.repos())?.status).toBe('success'));

    const observer = new MutationObserver(qc, registerRepoMutationOptions(qc));
    const unsubscribe = observer.subscribe(() => {});
    let settled = false;
    const done = observer
      .mutate({ path: '/p' })
      .catch(() => {})
      .then(() => {
        settled = true;
      });
    await vi.waitFor(() => expect(calls).toBe(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    release();
    await done;
    expect(settled).toBe(true);
    unsubscribe();
    unsubscribeRepos();
  });

  it('leaves repos alone on other errors', async () => {
    vi.mocked(apiPost).mockRejectedValue(new ApiError(400, 'not a github remote'));
    const qc = new QueryClient();
    qc.setQueryData(keys.repos(), []);
    await run(qc);
    expect(qc.getQueryState(keys.repos())?.isInvalidated).toBe(false);
  });
});

describe('createSessionMutationOptions', () => {
  beforeEach(() => {
    vi.mocked(apiPost).mockReset();
  });

  async function run(qc: QueryClient) {
    const observer = new MutationObserver(qc, createSessionMutationOptions(qc, ['sessionCreate', 'test']));
    const unsubscribe = observer.subscribe(() => {});
    await observer
      .mutate({ repo_id: 5, kind: { type: 'local_branch', name: 'b' } } as never)
      .catch(() => {});
    unsubscribe();
  }

  function seed() {
    const qc = new QueryClient();
    qc.setQueryData(keys.sessions(), []);
    qc.setQueryData(keys.repos(), []);
    qc.setQueryData(keys.pullRequestPicker(5), []);
    qc.setQueryData(keys.reviewRequests(), { items: [], total: 0 });
    return qc;
  }

  it('invalidates sessions, repos and the PR pickers on success', async () => {
    vi.mocked(apiPost).mockResolvedValue({ id: 1 });
    const qc = seed();
    await run(qc);
    expect(qc.getQueryState(keys.sessions())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.repos())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.pullRequestPicker(5))?.isInvalidated).toBe(true);
    // Issue #497: the review-request rows carry a `session_id` too.
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });

  it('adds the created record to the sessions cache at once, once per id (Issue #191)', async () => {
    const record = { id: 7, repo_id: 5 };
    vi.mocked(apiPost).mockResolvedValue(record);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const qc = seed();
      qc.setQueryData(keys.sessions(), [{ id: 1 }]);
      await run(qc);
      expect(qc.getQueryData<{ id: number }[]>(keys.sessions())?.map((s) => s.id)).toEqual([1, 7]);
      // Already there (a refetch landed first): not duplicated, and the cache
      // is not written again (that would advance `dataUpdatedAt`, Issue #486).
      const at = qc.getQueryState(keys.sessions())!.dataUpdatedAt;
      vi.setSystemTime(Date.now() + 1000);
      await run(qc);
      expect(qc.getQueryData<{ id: number }[]>(keys.sessions())?.map((s) => s.id)).toEqual([1, 7]);
      expect(qc.getQueryState(keys.sessions())!.dataUpdatedAt).toBe(at);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates only repos on failure (the server keeps a rename)', async () => {
    vi.mocked(apiPost).mockRejectedValue(new ApiError(500, 'boom'));
    const qc = seed();
    await run(qc);
    expect(qc.getQueryState(keys.repos())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.sessions())?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.pullRequestPicker(5))?.isInvalidated).toBe(false);
  });
});

describe('review request writes (Issue #532)', () => {
  const WHEN = '2026-10-05T00:00:00Z';
  function row(number: number, flags: { new?: boolean; dismissed?: boolean } = {}): ReviewRequestEntry {
    return {
      repo_id: 1,
      owner: 'noi',
      name: 'r',
      number,
      title: `PR ${number}`,
      draft: false,
      updated_at: WHEN,
      author: null,
      session_id: null,
      requested_at: WHEN,
      new: flags.new ?? false,
      dismissed: flags.dismissed ?? false,
    };
  }
  const body = (number: number, dismissed: boolean) => ({ owner: 'noi', name: 'r', number, requested_at: WHEN, dismissed });
  function seed(items: ReviewRequestEntry[]) {
    const qc = new QueryClient();
    qc.setQueryData<ReviewRequestsResponse>(keys.reviewRequests(), { items, total: items.length });
    return qc;
  }
  const flags = (qc: QueryClient) =>
    qc.getQueryData<ReviewRequestsResponse>(keys.reviewRequests())!.items.map((i) => [i.number, i.dismissed, i.new]);

  beforeEach(() => {
    vi.mocked(putReviewRequestDismissed).mockReset();
    vi.mocked(postReviewRequestsSeen).mockReset();
  });

  it('Dismiss rewrites the cached row before the PUT settles, then invalidates', async () => {
    let resolve!: () => void;
    vi.mocked(putReviewRequestDismissed).mockReturnValue(new Promise<void>((r) => (resolve = r)));
    const qc = seed([row(1, { new: true }), row(2)]);
    const observer = new MutationObserver(qc, dismissReviewRequestMutationOptions(qc));
    const done = observer.mutate(body(1, true));
    await new Promise((r) => setTimeout(r, 0));
    expect(putReviewRequestDismissed).toHaveBeenCalledWith(body(1, true));
    expect(flags(qc)).toEqual([[1, true, false], [2, false, false]]);
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(false);
    resolve();
    await done;
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });

  it('a failed Dismiss puts that row back (including its new flag) and invalidates', async () => {
    vi.mocked(putReviewRequestDismissed).mockRejectedValue(new ApiError(500, 'boom'));
    const qc = seed([row(1, { new: true }), row(2)]);
    const observer = new MutationObserver(qc, dismissReviewRequestMutationOptions(qc));
    await observer.mutate(body(1, true)).catch(() => {});
    expect(flags(qc)).toEqual([[1, false, true], [2, false, false]]);
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });

  it('a failed Restore puts the row back as dismissed', async () => {
    vi.mocked(putReviewRequestDismissed).mockRejectedValue(new ApiError(500, 'boom'));
    const qc = seed([row(1, { dismissed: true })]);
    const observer = new MutationObserver(qc, dismissReviewRequestMutationOptions(qc));
    await observer.mutate(body(1, false)).catch(() => {});
    expect(flags(qc)).toEqual([[1, true, false]]);
  });

  it('cancels an in-flight refetch before rewriting, so a stale response cannot overwrite it', async () => {
    vi.mocked(putReviewRequestDismissed).mockResolvedValue();
    const qc = seed([row(1)]);
    const cancel = vi.spyOn(qc, 'cancelQueries');
    const observer = new MutationObserver(qc, dismissReviewRequestMutationOptions(qc));
    await observer.mutate(body(1, true));
    expect(cancel).toHaveBeenCalledWith({ queryKey: keys.reviewRequests() });
  });

  it('with two writes in flight, refetches only after the last one settles', async () => {
    let resolveFirst!: () => void;
    vi.mocked(putReviewRequestDismissed).mockReturnValueOnce(new Promise<void>((r) => (resolveFirst = r)));
    vi.mocked(putReviewRequestDismissed).mockResolvedValueOnce();
    const qc = seed([row(1), row(2)]);
    const options = dismissReviewRequestMutationOptions(qc);
    const first = new MutationObserver(qc, options).mutate(body(1, true));
    await new Promise((r) => setTimeout(r, 0));
    await new MutationObserver(qc, options).mutate(body(2, true));
    // The second settled while the first was still running: no refetch yet.
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(false);
    expect(flags(qc)).toEqual([[1, true, false], [2, true, false]]);
    resolveFirst();
    await first;
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });

  it('seen clears the new flag of the listed rows at once, POSTs, then invalidates', async () => {
    vi.mocked(postReviewRequestsSeen).mockResolvedValue();
    const qc = seed([row(1, { new: true }), row(2, { new: true })]);
    const observer = new MutationObserver(qc, markReviewRequestsSeenMutationOptions(qc));
    const items = [{ owner: 'noi', name: 'r', number: 1, requested_at: WHEN }];
    await observer.mutate(items);
    expect(postReviewRequestsSeen).toHaveBeenCalledWith(items);
    expect(flags(qc)).toEqual([[1, false, false], [2, false, true]]);
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });

  it('a failed seen only invalidates (the dots come back with the refetch)', async () => {
    vi.mocked(postReviewRequestsSeen).mockRejectedValue(new ApiError(500, 'boom'));
    const qc = seed([row(1, { new: true })]);
    const observer = new MutationObserver(qc, markReviewRequestsSeenMutationOptions(qc));
    await observer.mutate([{ owner: 'noi', name: 'r', number: 1, requested_at: WHEN }]).catch(() => {});
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });
});

// Issue #580: the optimistic file mark counts only changed declarations, like
// the server's `propagate_file_from_decls`.
describe('useSetFileState optimistic changed_since_viewed (Issue #580)', () => {
  it('ignores an unchanged declaration with changed_since_viewed when a modified one is toggled', async () => {
    const qc = new QueryClient();
    const foo = { key: 'func:Foo', kind: 'func', name: 'Foo', status: 'modified', viewed: true, collapsed: false, changed_since_viewed: false, since_viewed: false } as const;
    const bar = { ...foo, key: 'func:Bar', name: 'Bar', status: 'unchanged', viewed: false, changed_since_viewed: true } as const;
    qc.setQueryData<FileEntry[]>(keys.files(580), [
      fileEntry({ path: 'a.go', viewed: true, changed_since_viewed: false, decls: [foo, bar] }),
    ]);
    let release!: (v: unknown) => void;
    vi.mocked(apiPut).mockImplementationOnce(() => new Promise((r) => (release = r)) as never);
    const observer = new MutationObserver(qc, setFileStateMutationOptions(qc, 580));
    const pending = observer.mutate({ path: 'a.go', patch: { decl: 'func:Foo', viewed: false } }).catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    const f = qc.getQueryData<FileEntry[]>(keys.files(580))![0];
    expect(f.decls?.find((d) => d.key === 'func:Foo')?.viewed).toBe(false);
    expect(f.changed_since_viewed).toBe(false);
    release(response({ path: 'a.go' }));
    await pending;
  });
});

describe('refreshBranchPrMutationOptions (Issue #1152)', () => {
  const pr = { number: 7, title: 'T', state: 'open' as const, head_sha: 'a'.repeat(40) };
  const row = { id: 1, branch_pr: pr } as unknown as SessionRecord;

  it('reloads the session list even when the PR did not change (the server also read its Checks)', async () => {
    vi.mocked(apiPost).mockResolvedValue({ branch_pr: pr });
    const qc = new QueryClient();
    qc.setQueryData(keys.sessions(), [row]);
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const observer = new MutationObserver(qc, refreshBranchPrMutationOptions(qc));
    await observer.mutate({ sessionId: 1 });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.sessions() });
  });

  it('writes a changed PR into the row and reloads the list', async () => {
    const next = { ...pr, state: 'merged' as const };
    vi.mocked(apiPost).mockResolvedValue({ branch_pr: next });
    const qc = new QueryClient();
    qc.setQueryData(keys.sessions(), [row]);
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const observer = new MutationObserver(qc, refreshBranchPrMutationOptions(qc));
    await observer.mutate({ sessionId: 1 });
    expect(qc.getQueryData<SessionRecord[]>(keys.sessions())![0]!.branch_pr).toEqual(next);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.sessions() });
  });
});

describe('lspStatusSignature', () => {
  const status = (warning?: { kind: 'import_failed' | 'unity_editor_missing' }): LspStatusResponse => ({
    enabled: true,
    languages: {
      java: { enabled: true, state: 'ready', reason: null, extensions: ['java'], ...(warning ? { warning: { ...warning, reason: null, java_version: null } } : {}) },
    },
  });
  it('changes when a language warning comes up or goes, so the call marks are read again', () => {
    const none = lspStatusSignature(status());
    const failed = lspStatusSignature(status({ kind: 'import_failed' }));
    expect(failed).not.toBe(none);
    expect(lspStatusSignature(status({ kind: 'unity_editor_missing' }))).not.toBe(failed);
    expect(lspStatusSignature(status())).toBe(none);
  });
});
