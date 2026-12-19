import { describe, expect, it } from 'vitest';

import type { LineCommentDraft } from '../store';
import { noteDraftPlace, noteDraftRange, noteDraftReach } from './worktreeNoteDraft';
import type { NoteDraftScreen } from './worktreeNoteDraft';

const draft = (over: Partial<LineCommentDraft> = {}): LineCommentDraft => ({
  origin: 'diff',
  subject: 'line',
  sessionId: null,
  path: 'a.ts',
  side: 'right',
  line: 7,
  text: 'a note',
  commentId: null,
  editThreadId: null,
  startLine: null,
  replyToThreadId: null,
  refreshedSinceOpened: false,
  mode: 'comment',
  openedNonce: 1,
  noteSurface: 'diff',
  noteRange: 'branch',
  ...over,
});
const screen = (over: Partial<NoteDraftScreen> = {}): NoteDraftScreen => ({
  shown: 'branch',
  hasPrTarget: true,
  diffPaths: new Set(['a.ts']),
  tree: null,
  filesOpen: null,
  filesText: null,
  pane: { path: null, text: null },
  ...over,
});
const tree = (paths: string[], truncated = false) => ({ paths, submodules: [], truncated });

describe('a diff draft', () => {
  it('is shown when its file is in the shown range\'s diff', () => {
    expect(noteDraftReach(draft(), screen())).toEqual({ status: 'shown' });
    expect(noteDraftReach(draft({ side: 'left' }), screen())).toEqual({ status: 'shown' });
  });

  it('waits while the shown range\'s files are not read', () => {
    expect(noteDraftReach(draft(), screen({ diffPaths: null }))).toEqual({ status: 'pending' });
  });

  it('is hidden with nowhere to show when the file is gone from the range it was written in (right or left)', () => {
    expect(noteDraftReach(draft(), screen({ diffPaths: new Set() }))).toEqual({ status: 'hidden', show: null });
    expect(noteDraftReach(draft({ side: 'left' }), screen({ diffPaths: new Set() }))).toEqual({ status: 'hidden', show: null });
  });

  it('offers the range it was written in for a right draft whose file is not in the range shown', () => {
    expect(noteDraftReach(draft({ noteRange: 'unpushed' }), screen({ diffPaths: new Set() }))).toEqual({ status: 'hidden', show: { kind: 'range', range: 'unpushed' } });
    // The pull request is gone: Unpushed cannot be chosen, and Branch is what is shown.
    expect(noteDraftReach(draft({ noteRange: 'unpushed' }), screen({ diffPaths: new Set(), hasPrTarget: false }))).toEqual({ status: 'hidden', show: null });
  });

  it('is shown in Branch, held, when a left draft of Unpushed has lost its pull request and the file is in Branch', () => {
    const left = draft({ side: 'left', noteRange: 'unpushed' });
    expect(noteDraftReach(left, screen({ hasPrTarget: false }))).toEqual({ status: 'shown' });
    // The file is not in Branch's diff (e1): nowhere.
    expect(noteDraftReach(left, screen({ hasPrTarget: false, diffPaths: new Set() }))).toEqual({ status: 'hidden', show: null });
  });

  it('is hidden for a left draft of the other range, with that range to show, whatever the files are', () => {
    expect(noteDraftReach(draft({ side: 'left', noteRange: 'unpushed' }), screen({ shown: 'branch' }))).toEqual({ status: 'hidden', show: { kind: 'range', range: 'unpushed' } });
    expect(noteDraftReach(draft({ side: 'left', noteRange: 'branch' }), screen({ shown: 'unpushed', diffPaths: null }))).toEqual({ status: 'hidden', show: { kind: 'range', range: 'branch' } });
  });

  it('is hidden on Files, with the range it was written in (Branch when its pull request is gone)', () => {
    expect(noteDraftReach(draft(), screen({ shown: 'files', diffPaths: null }))).toEqual({ status: 'hidden', show: { kind: 'range', range: 'branch' } });
    expect(noteDraftReach(draft({ noteRange: 'unpushed' }), screen({ shown: 'files' }))).toEqual({ status: 'hidden', show: { kind: 'range', range: 'unpushed' } });
    expect(noteDraftReach(draft({ noteRange: 'unpushed' }), screen({ shown: 'files', hasPrTarget: false }))).toEqual({ status: 'hidden', show: { kind: 'range', range: 'branch' } });
  });
});

describe('a Files draft', () => {
  const files = (over: Partial<LineCommentDraft> = {}) => draft({ noteSurface: 'files', noteRange: undefined, ...over });

  it('is hidden in a diff range, with Files to show', () => {
    expect(noteDraftReach(files(), screen())).toEqual({ status: 'hidden', show: { kind: 'files' } });
  });

  it('waits for the list, is shown with its file open, and offers the file when another is open', () => {
    expect(noteDraftReach(files(), screen({ shown: 'files' }))).toEqual({ status: 'pending' });
    expect(noteDraftReach(files(), screen({ shown: 'files', tree: tree(['a.ts']), filesOpen: 'a.ts' }))).toEqual({ status: 'pending' });
    expect(noteDraftReach(files(), screen({ shown: 'files', tree: tree(['a.ts']), filesOpen: 'a.ts', filesText: { lines: 7 } }))).toEqual({ status: 'shown' });
    expect(noteDraftReach(files(), screen({ shown: 'files', tree: tree(['a.ts', 'b.ts']), filesOpen: 'b.ts' }))).toEqual({ status: 'hidden', show: { kind: 'files' } });
  });

  it('is hidden with nowhere to show when its line is past the end (the file shrank), the file is empty or it can\'t be read', () => {
    const on = { shown: 'files' as const, tree: tree(['a.ts']), filesOpen: 'a.ts' };
    expect(noteDraftReach(files(), screen({ ...on, filesText: { lines: 6 } }))).toEqual({ status: 'hidden', show: null });
    expect(noteDraftReach(files(), screen({ ...on, filesText: { lines: 0 } }))).toEqual({ status: 'hidden', show: null });
    expect(noteDraftReach(files(), screen({ ...on, filesText: 'unreadable' }))).toEqual({ status: 'hidden', show: null });
  });

  it('is hidden with nowhere to show when its file is not in the list (a cut list may hold it)', () => {
    expect(noteDraftReach(files(), screen({ shown: 'files', tree: tree(['b.ts']), filesOpen: 'b.ts' }))).toEqual({ status: 'hidden', show: null });
    expect(noteDraftReach(files(), screen({ shown: 'files', tree: tree(['b.ts'], true), filesOpen: 'a.ts', filesText: { lines: 9 } }))).toEqual({ status: 'shown' });
    expect(noteDraftReach(files(), screen({ shown: 'files', tree: { paths: ['a.ts'], submodules: ['a.ts'], truncated: false }, filesOpen: 'a.ts', filesText: { lines: 9 } }))).toEqual({ status: 'hidden', show: null });
  });
});

describe('a full-file pane draft', () => {
  const pane = (over: Partial<LineCommentDraft> = {}) => draft({ noteSurface: 'pane', noteRange: undefined, ...over });

  it('offers the pane while it is closed or shows another file', () => {
    expect(noteDraftReach(pane(), screen())).toEqual({ status: 'hidden', show: { kind: 'pane' } });
    expect(noteDraftReach(pane(), screen({ pane: { path: 'b.ts', text: { lines: 9 } } }))).toEqual({ status: 'hidden', show: { kind: 'pane' } });
  });

  it('is shown when its file is open and read, waits while it is read, and has nowhere to go when it cannot be read', () => {
    expect(noteDraftReach(pane(), screen({ pane: { path: 'a.ts', text: { lines: 7 } } }))).toEqual({ status: 'shown' });
    expect(noteDraftReach(pane(), screen({ pane: { path: 'a.ts', text: { lines: 6 } } }))).toEqual({ status: 'hidden', show: null });
    expect(noteDraftReach(pane(), screen({ pane: { path: 'a.ts', text: null } }))).toEqual({ status: 'pending' });
    expect(noteDraftReach(pane(), screen({ pane: { path: 'a.ts', text: 'unreadable' } }))).toEqual({ status: 'hidden', show: null });
  });
});

describe('the draft\'s range and place', () => {
  it('is Unpushed only while it can be chosen', () => {
    expect(noteDraftRange({ noteRange: 'unpushed' }, true)).toBe('unpushed');
    expect(noteDraftRange({ noteRange: 'unpushed' }, false)).toBe('branch');
    expect(noteDraftRange({ noteRange: 'branch' }, true)).toBe('branch');
  });

  it('says the place as the notes\' list does', () => {
    expect(noteDraftPlace(draft({ line: 7, side: 'left' }))).toBe('a.ts:L7');
    expect(noteDraftPlace(draft({ line: 14, startLine: 12 }))).toBe('a.ts:R12-R14');
    expect(noteDraftPlace(draft({ noteSurface: 'files', line: 14, startLine: 12 }))).toBe('a.ts:12-14');
    expect(noteDraftPlace(draft({ noteSurface: 'pane', line: 3 }))).toBe('a.ts:3');
  });
});
