import { describe, expect, it } from 'vitest';

import { lspScopeOf } from '../api/queries';

import {
  clampFullFileRatio,
  currentFullFile,
  DEFAULT_FULL_FILE_RATIO,
  fullFileOpenOf,
  fullFilePaneWidth,
  fullFileRatioFor,
  MAX_FULL_FILE_RATIO,
  MIN_FULL_FILE_DIFF_PX,
  MIN_FULL_FILE_PANE_PX,
  MIN_FULL_FILE_RATIO,
  pushFullFile,
  resolveJumpClick,
  splitLines,
  sourceDrawsText,
  sourceTextLines,
  highlightLang,
  landingTopLine,
  longestLineColumns,
  stepFullFile,
  canStepFullFile,
  isFullFileStale,
  resolvePaneClick,
} from './fullFile';

describe('clampFullFileRatio', () => {
  it('keeps a ratio in range and clamps the rest', () => {
    expect(clampFullFileRatio(0.5)).toBe(0.5);
    expect(clampFullFileRatio(0)).toBe(MIN_FULL_FILE_RATIO);
    expect(clampFullFileRatio(5)).toBe(MAX_FULL_FILE_RATIO);
  });
  it('falls back to the default for a non-number', () => {
    expect(clampFullFileRatio(Number.NaN)).toBe(DEFAULT_FULL_FILE_RATIO);
    expect(clampFullFileRatio(undefined as unknown as number)).toBe(DEFAULT_FULL_FILE_RATIO);
  });
});

describe('fullFilePaneWidth', () => {
  it('is the share of the area when both columns fit', () => {
    expect(fullFilePaneWidth(0.45, 2000)).toBe(900);
  });
  it('cuts the pane so the diff keeps its minimum', () => {
    expect(fullFilePaneWidth(0.85, 1000)).toBe(1000 - MIN_FULL_FILE_DIFF_PX);
  });
  it('never goes under the pane minimum', () => {
    expect(fullFilePaneWidth(0.15, 1000)).toBe(MIN_FULL_FILE_PANE_PX);
  });
  it('gives the pane its minimum in an area too narrow for both', () => {
    expect(fullFilePaneWidth(0.45, 500)).toBe(MIN_FULL_FILE_PANE_PX);
  });
});

describe('fullFileRatioFor', () => {
  it('inverts fullFilePaneWidth within range', () => {
    expect(fullFileRatioFor(900, 2000)).toBeCloseTo(0.45);
  });
  it('clamps a drag past either minimum', () => {
    expect(fullFileRatioFor(10, 1000)).toBeCloseTo(MIN_FULL_FILE_PANE_PX / 1000);
    expect(fullFileRatioFor(5000, 1000)).toBeCloseTo((1000 - MIN_FULL_FILE_DIFF_PX) / 1000);
  });
  it('keeps the default until the area is measured', () => {
    expect(fullFileRatioFor(300, 0)).toBe(DEFAULT_FULL_FILE_RATIO);
  });
});

describe('fullFileOpenOf', () => {
  it('lands the name line and lights the declaration range', () => {
    expect(fullFileOpenOf({ path: 'a.go', resolved_line: 12, start_line: 10, end_line: 20 }, null)).toEqual({
      path: 'a.go',
      line: 12,
      start: 10,
      end: 20,
      scope: null,
    });
  });
  it('falls back to start_line when there is no resolved line', () => {
    expect(fullFileOpenOf({ path: 'a.go', resolved_line: 0, start_line: 10, end_line: 20 }, 'abc').line).toBe(10);
  });
  it('lights one line for a target without a declaration', () => {
    expect(fullFileOpenOf({ path: 'a.go', resolved_line: 7, start_line: 7, end_line: 7 }, null)).toMatchObject({ start: 7, end: 7 });
  });
});

describe('resolveJumpClick', () => {
  it('jumps to a declaration in the diff', () => {
    expect(resolveJumpClick({ in_repo: true, in_diff: true, key: 'k' })).toBe('jump');
  });
  it('opens the pane for a file in the repo outside the diff', () => {
    expect(resolveJumpClick({ in_repo: true, in_diff: false, key: null })).toBe('full-file');
  });
  it('opens the pane for a file in the diff without a declaration', () => {
    expect(resolveJumpClick({ in_repo: true, in_diff: true, key: null })).toBe('full-file');
  });
  it('says outside for a target outside the repository', () => {
    expect(resolveJumpClick({ in_repo: false, in_diff: false, key: null })).toBe('outside');
  });
});

describe('full-file history', () => {
  const a = { path: 'a', line: 1, start: 1, end: 2, scope: null };
  const b = { path: 'b', line: 3, start: 3, end: 4, scope: null };
  it('is closed (null) at first', () => {
    expect(currentFullFile(null)).toBeNull();
  });
  it('pushes places and shows the newest', () => {
    const h = pushFullFile(pushFullFile(null, a, 1), b, 2);
    expect(h.entries.map((e) => e.path)).toEqual(['a', 'b']);
    expect(currentFullFile(h)?.path).toBe('b');
  });
  it('reopening the place showing only renews its nonce', () => {
    const h = pushFullFile(pushFullFile(null, a, 1), b, 2);
    const again = pushFullFile(h, { ...b, end: 9 }, 3);
    expect(again.entries.map((e) => [e.path, e.nonce])).toEqual([['a', 1], ['b', 3]]);
    expect(again.index).toBe(1);
  });
  it('pushes the same path and line in another scope', () => {
    const h = pushFullFile(pushFullFile(null, a, 1), { ...a, scope: 'sha1' }, 2);
    expect(h.entries).toHaveLength(2);
  });
  it('drops forward entries when pushing from an earlier place', () => {
    const h = pushFullFile(pushFullFile(null, a, 1), b, 2);
    const back = { ...h, index: 0 };
    const next = pushFullFile(back, b, 3);
    expect(next.entries.map((e) => e.nonce)).toEqual([1, 3]);
  });
});

describe('splitLines', () => {
  it('drops the empty line after a final newline', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b']);
  });
  it('keeps a missing final newline and interior blank lines', () => {
    expect(splitLines('a\n\nb')).toEqual(['a', '', 'b']);
  });
  it('strips CR of CRLF', () => {
    expect(splitLines('a\r\nb\r\n')).toEqual(['a', 'b']);
  });
  it('is empty for an empty file', () => {
    expect(splitLines('')).toEqual([]);
  });
});

describe('highlightLang', () => {
  it('colours by extension', () => {
    expect(highlightLang('a.ts')).toBe('typescript');
    expect(highlightLang('src/deep/b.rs')).toBe('rust');
  });
  it('is plain text for an unknown extension or none', () => {
    expect(highlightLang('a.unknownext')).toBeNull();
    expect(highlightLang('LICENSE')).toBeNull();
  });
});

describe('longestLineColumns', () => {
  it('counts characters and tab stops', () => {
    expect(longestLineColumns(['ab', 'abcdef', ''])).toBe(6);
    expect(longestLineColumns(['\tx'])).toBe(5);
    expect(longestLineColumns(['ab\tx'])).toBe(5);
    expect(longestLineColumns([])).toBe(0);
  });
});

describe('landingTopLine', () => {
  it('leaves context above the line', () => {
    expect(landingTopLine({ line: 20, start: 1 }, 3)).toBe(17);
  });
  it('does not rise above the range start', () => {
    expect(landingTopLine({ line: 20, start: 19 }, 3)).toBe(19);
  });
  it('stays on line 1 at the top of the file', () => {
    expect(landingTopLine({ line: 2, start: 1 }, 3)).toBe(1);
  });
});

describe('stepFullFile', () => {
  const at = (path: string, nonce: number) => ({ path, line: 1, start: 1, end: 1, scope: null, nonce });
  const h = { entries: [at('a', 1), at('b', 2), at('c', 3)], index: 1 };
  it('moves back and forward with a fresh nonce for the place arrived at', () => {
    const back = stepFullFile(h, -1, 9)!;
    expect(back.index).toBe(0);
    expect(back.entries[0].nonce).toBe(9);
    const fwd = stepFullFile(back, 1, 10)!;
    expect(fwd.index).toBe(1);
    expect(fwd.entries[1].nonce).toBe(10);
  });
  it('stays put at either end and while closed', () => {
    const first = { ...h, index: 0 };
    const last = { ...h, index: 2 };
    expect(stepFullFile(first, -1, 9)).toBe(first);
    expect(stepFullFile(last, 1, 9)).toBe(last);
    expect(stepFullFile(null, -1, 9)).toBeNull();
    expect(canStepFullFile(first, -1)).toBe(false);
    expect(canStepFullFile(first, 1)).toBe(true);
    expect(canStepFullFile(last, 1)).toBe(false);
    expect(canStepFullFile(null, 1)).toBe(false);
  });
  it('a push after stepping back drops the forward places', () => {
    const back = stepFullFile(h, -1, 9)!;
    const next = pushFullFile(back, { path: 'z', line: 5, start: 5, end: 5, scope: null }, 11);
    expect(next.entries.map((e) => e.path)).toEqual(['a', 'z']);
    expect(canStepFullFile(next, 1)).toBe(false);
  });
});

describe('isFullFileStale', () => {
  it('is never stale while closed', () => {
    expect(isFullFileStale(null, { available: true, commit: null })).toBe(false);
  });
  it('Changes: a worktree pane is fresh', () => {
    expect(isFullFileStale({ scope: null }, { available: true, commit: null })).toBe(false);
  });
  it('Commits with the same commit: fresh; another commit: stale', () => {
    expect(isFullFileStale({ scope: 'aaa' }, { available: true, commit: 'aaa' })).toBe(false);
    expect(isFullFileStale({ scope: 'aaa' }, { available: true, commit: 'bbb' })).toBe(true);
  });
  it('Commits with no commit chosen is stale even for a worktree pane', () => {
    expect(isFullFileStale({ scope: null }, { available: false, commit: null })).toBe(true);
  });
  it('a Develop snapshot reads the worktree, so a worktree pane is fresh there (§69)', () => {
    expect(isFullFileStale({ scope: null }, lspScopeOf({ readOnly: true, commit: null, snapshot: { base: 'b', tree: 't' } }))).toBe(false);
    // And one with no snapshot made yet (nothing available) is stale, as Commits with no commit.
    expect(isFullFileStale({ scope: null }, lspScopeOf({ readOnly: true, commit: null, snapshot: null }))).toBe(true);
  });
  it('switching a commit pane back to Changes is stale', () => {
    expect(isFullFileStale({ scope: 'aaa' }, { available: true, commit: null })).toBe(true);
  });
});

describe('resolvePaneClick', () => {
  // The pane shows a.go; F is declared at a.go 10..20, G at 30..50.
  const click = (line: number) => ({ path: 'a.go', line });
  const ref = (
    o: Partial<{ path: string; start_line: number; end_line: number; head_end_line: number | null; in_repo: boolean; in_diff: boolean; key: string | null }> = {},
  ) => ({ path: 'b.go', start_line: 3, end_line: 8, head_end_line: null, in_repo: true, in_diff: false, key: null, ...o });
  const F = { path: 'a.go', start_line: 10, end_line: 20 };
  it('does nothing when the clicked line is inside the target declaration (a recursive call, a local)', () => {
    expect(resolvePaneClick(ref(F), 'peek', click(15))).toBe('none');
    expect(resolvePaneClick(ref({ ...F, in_diff: true, key: 'k' }), 'jump', click(10))).toBe('none');
  });
  it('uses the unit\'s own end, not the extended end of a whole type, for "inside" (#952)', () => {
    // A peek on a type's name: the head unit is 10..12, extended to the whole type 10..30.
    const type = ref({ path: 'a.go', start_line: 10, end_line: 30, head_end_line: 12, key: 'class:T' });
    // From a method of the type (line 20) the click on the type's name still moves the pane.
    expect(resolvePaneClick(type, 'peek', click(20))).toBe('push');
    expect(resolvePaneClick({ ...type, in_diff: true }, 'jump', click(20))).toBe('jump');
    // From the head itself it is inside.
    expect(resolvePaneClick(type, 'peek', click(11))).toBe('none');
  });
  it('moves from a call of F far from F, in the same file', () => {
    expect(resolvePaneClick(ref(F), 'peek', click(40))).toBe('push');
  });
  it('moves for a target without declaration bounds (key null, one line) whose use is elsewhere', () => {
    const local = ref({ path: 'a.go', start_line: 35, end_line: 35 });
    expect(resolvePaneClick(local, 'peek', click(45))).toBe('push');
    // Only the target's own line counts as inside it.
    expect(resolvePaneClick(local, 'peek', click(35))).toBe('none');
  });
  it('does nothing when clicking inside G on a local whose target carries G\'s range', () => {
    // A local variable resolved to its enclosing declaration G (key = G, lines 30..50).
    const inG = ref({ path: 'a.go', start_line: 30, end_line: 50, key: 'G' });
    expect(resolvePaneClick(inG, 'peek', click(45))).toBe('none');
    expect(resolvePaneClick(inG, 'peek', click(60))).toBe('push');
  });
  it('moves to another file with Ctrl+click, even to a declaration in the diff', () => {
    expect(resolvePaneClick(ref(), 'peek', click(15))).toBe('push');
    expect(resolvePaneClick(ref({ in_diff: true, key: 'k' }), 'peek', click(15))).toBe('push');
  });
  it('Ctrl+click outside the repository says so', () => {
    expect(resolvePaneClick(ref({ in_repo: false }), 'peek', click(15))).toBe('outside');
  });
  it('Ctrl+Shift+click jumps to a declaration in the diff, else moves the pane or says outside', () => {
    expect(resolvePaneClick(ref({ in_diff: true, key: 'k' }), 'jump', click(15))).toBe('jump');
    expect(resolvePaneClick(ref(), 'jump', click(15))).toBe('push');
    expect(resolvePaneClick(ref({ in_repo: false }), 'jump', click(15))).toBe('outside');
  });
});

describe('sourceTextLines', () => {
  it('gives the lines unless the source has no text to draw (binary, too large); a file that only lacks declarations still has it', () => {
    expect(sourceTextLines({ text: 'a\nb\n', unavailable: null })).toEqual(['a', 'b']);
    expect(sourceTextLines({ text: 'a\nb', unavailable: 'unsupported' })).toEqual(['a', 'b']);
    expect(sourceTextLines({ text: 'a', unavailable: 'parse_error' })).toEqual(['a']);
    expect(sourceTextLines({ text: '', unavailable: 'binary' })).toBeNull();
    expect(sourceTextLines({ text: '', unavailable: 'too_large' })).toBeNull();
  });
});

describe('sourceDrawsText', () => {
  it('is false only for binary and too_large', () => {
    expect(([null, 'unsupported', 'parse_error'] as const).map((u) => sourceDrawsText(u))).toEqual([true, true, true]);
    expect([sourceDrawsText('binary'), sourceDrawsText('too_large')]).toEqual([false, false]);
  });
});
