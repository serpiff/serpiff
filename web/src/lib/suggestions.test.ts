import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { AcceptAllResponse, DiffRow, Suggestion } from '../api/types';
import {
  acceptAllToast,
  countSendableFiles,
  customPromptBytes,
  CUSTOM_PROMPT_MAX_BYTES,
  elapsedSeconds,
  formatDuration,
  groupByPath,
  isPlaceableSuggestion,
  isSuggestionCurrent,
  partitionSuggestions,
  placeableSuggestions,
  placeSuggestions,
  runDisabledReason,
  runInfoParts,
  shortSha,
  suggestionCodeMessage,
  suggestionErrorMessage,
  suggestionLineLabel,
  suggestionPreview,
  suggestionsOnSide,
  unprocessedCount,
  visibleSuggestionsByRow,
} from './suggestions';
import { translator } from '../i18n';

const tEn = translator('en');

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OLD = 'c'.repeat(40);
const session = { head_sha: HEAD, merge_base_sha: BASE };

let nextId = 1;
function sg(overrides: Partial<Suggestion> = {}): Suggestion {
  return {
    id: nextId++,
    run_id: 1,
    path: 'a.go',
    side: 'right',
    line: 3,
    start_line: null,
    body: 'Body',
    body_html: '<p>Body</p>',
    contains_link: false,
    state: 'open',
    head_sha: HEAD,
    merge_base_sha: BASE,
    decided_at: null,
    accepted_comment_id: null,
    ...overrides,
  };
}

describe('isSuggestionCurrent', () => {
  it('needs both the head and the merge-base to match', () => {
    expect(isSuggestionCurrent(sg(), session)).toBe(true);
    expect(isSuggestionCurrent(sg({ head_sha: OLD }), session)).toBe(false);
    expect(isSuggestionCurrent(sg({ merge_base_sha: OLD }), session)).toBe(false);
  });
});

describe('isPlaceableSuggestion', () => {
  it('is open and current: the one predicate for the cards and search', () => {
    expect(isPlaceableSuggestion(sg(), session)).toBe(true);
    expect(isPlaceableSuggestion(sg({ state: 'denied' }), session)).toBe(false);
    expect(isPlaceableSuggestion(sg({ state: 'accepted' }), session)).toBe(false);
    expect(isPlaceableSuggestion(sg({ merge_base_sha: OLD }), session)).toBe(false);
    expect(placeableSuggestions([sg(), sg({ head_sha: OLD })], session, 'a.go')).toHaveLength(1);
  });
});

describe('partitionSuggestions / unprocessedCount', () => {
  const list = [
    sg({ id: 1 }),
    sg({ id: 2, head_sha: OLD }),
    sg({ id: 3, state: 'denied' }),
    sg({ id: 4, state: 'denied', head_sha: OLD }),
    sg({ id: 5, state: 'accepted' }),
    sg({ id: 6, merge_base_sha: OLD }),
  ];

  it('splits into current / stale / denied / accepted', () => {
    const p = partitionSuggestions(list, session);
    expect(p.current.map((s) => s.id)).toEqual([1]);
    expect(p.stale.map((s) => s.id)).toEqual([2, 6]);
    expect(p.denied.map((s) => s.id)).toEqual([3, 4]);
    expect(p.accepted.map((s) => s.id)).toEqual([5]);
  });

  it('counts only open and current ones (the header count and Accept all (N))', () => {
    expect(unprocessedCount(list, session)).toBe(1);
    expect(unprocessedCount([], session)).toBe(0);
  });
});

describe('groupByPath', () => {
  it('groups by path in order of first appearance', () => {
    const groups = groupByPath([sg({ id: 1, path: 'b' }), sg({ id: 2, path: 'a' }), sg({ id: 3, path: 'b' })]);
    expect(groups.map((g) => [g.path, g.items.map((s) => s.id)])).toEqual([
      ['b', [1, 3]],
      ['a', [2]],
    ]);
  });
});

describe('labels', () => {
  it('names a line R42 / L17', () => {
    expect(suggestionLineLabel({ side: 'right', line: 42 })).toBe('R42');
    expect(suggestionLineLabel({ side: 'left', line: 17 })).toBe('L17');
  });

  it('previews the first non-empty line as plain text', () => {
    expect(suggestionPreview('\n\n**Bug**: it leaks\nmore')).toBe('Bug: it leaks');
    expect(suggestionPreview('- [ ] fix `x`')).toBe('fix x');
    expect(suggestionPreview('## Heading')).toBe('Heading');
    expect(suggestionPreview('')).toBe('');
  });

  it('shortens a sha to 7 digits', () => {
    expect(shortSha(HEAD)).toBe('aaaaaaa');
  });
});

describe('placement on a diff', () => {
  const rows: DiffRow[] = [
    { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
    { kind: 'modified', left: { number: 2, text: 'b' }, right: { number: 2, text: 'B' } },
    { kind: 'removed', left: { number: 3, text: 'c' }, right: null },
  ];

  it('keeps only open, current suggestions of the file', () => {
    const list = [
      sg({ id: 1 }),
      sg({ id: 2, path: 'other.go' }),
      sg({ id: 3, state: 'denied' }),
      sg({ id: 4, state: 'accepted' }),
      sg({ id: 5, head_sha: OLD }),
    ];
    expect(placeableSuggestions(list, session, 'a.go').map((s) => s.id)).toEqual([1]);
  });

  it('resolves (side, line) to a row like placeThreads does; a missing line is left out', () => {
    const list = [
      sg({ id: 1, side: 'right', line: 2 }),
      sg({ id: 2, side: 'left', line: 3 }),
      sg({ id: 3, side: 'right', line: 2 }),
      sg({ id: 4, side: 'right', line: 99 }),
    ];
    const placed = placeSuggestions(list, rows);
    expect([...placed.keys()]).toEqual([1, 2]);
    expect(placed.get(1)?.map((s) => s.id)).toEqual([1, 3]);
    expect(placed.get(2)?.map((s) => s.id)).toEqual([2]);
  });

  it('splits one row by side', () => {
    const list = [sg({ id: 1, side: 'left' }), sg({ id: 2, side: 'right' })];
    expect(suggestionsOnSide(list, 'left').map((s) => s.id)).toEqual([1]);
  });
});

describe('hideComments (c) and the Split cards', () => {
  it('draws no suggestion card while comments are hidden, the placed ones otherwise', () => {
    const placed = new Map([[1, [sg()]]]);
    const empty = new Map<number, Suggestion[]>();
    expect(visibleSuggestionsByRow(placed, true, empty)).toBe(empty);
    expect(visibleSuggestionsByRow(placed, false, empty)).toBe(placed);
  });
});

describe('suggestionErrorMessage', () => {
  const err = (status: number, message: string, code?: string) =>
    new ApiError(status, message, undefined, undefined, undefined, undefined, code);

  it('says a stale suggestion cannot be accepted', () => {
    expect(suggestionErrorMessage('accept the suggestion', err(409, 'x', 'stale_head'), tEn)).toMatch(/older commit/);
  });

  it('asks for a Refresh when the GitHub head differs', () => {
    expect(suggestionErrorMessage('accept the suggestion', err(409, 'x', 'github_head_mismatch'), tEn)).toBe(
      "New commits on GitHub since this session's head — refresh and run again.",
    );
  });

  it('says an Accept is already going', () => {
    expect(suggestionErrorMessage('accept the suggestion', err(409, 'x', 'accept_in_progress'), tEn)).toMatch(/already being accepted/);
  });

  it('is not an error when already accepted or already finished (re-read only)', () => {
    expect(suggestionErrorMessage('accept the suggestion', err(409, 'x', 'already_accepted'), tEn)).toBeNull();
    expect(suggestionErrorMessage('cancel the run', err(409, 'x', 'already_finished'), tEn)).toBeNull();
  });

  it("shows GitHub's refusal like the comment composer does", () => {
    expect(suggestionErrorMessage('accept the suggestion', err(422, 'line is not part of the diff', 'github_rejected'), tEn)).toBe(
      'GitHub refused the comment: line is not part of the diff',
    );
    expect(suggestionErrorMessage('accept the suggestion', err(422, 'nope'), tEn)).toBe('GitHub refused the comment: nope');
  });

  it('says a Run 409 without a code means a run is going', () => {
    expect(suggestionErrorMessage('start the run', err(409, 'busy'), tEn)).toBe('A run is already in progress.');
  });

  it('falls back to Failed to <action>: <message>', () => {
    expect(suggestionErrorMessage('deny the suggestion', err(500, 'boom'), tEn)).toBe('Failed to deny the suggestion: boom');
    expect(suggestionErrorMessage('deny the suggestion', new Error('offline'), tEn)).toBe('Failed to deny the suggestion: offline');
  });

  it('reads a failed item of Accept all by its code', () => {
    expect(suggestionCodeMessage('not_open', null, 'x', 'accept the suggestions', tEn)).toMatch(/denied or accepted/);
    expect(suggestionCodeMessage('stale_head', null, 'x', 'accept the suggestions', tEn)).toMatch(/older commit/);
  });
});

describe('acceptAllToast', () => {
  const comment = {} as AcceptAllResponse['accepted'][number]['comment'];
  it('reports the count as info when nothing failed', () => {
    expect(acceptAllToast({ accepted: [{ id: 1, comment }, { id: 2, comment }], failed: [] }, tEn)).toEqual({
      text: 'Accepted 2 suggestions',
      tone: 'info',
    });
    expect(acceptAllToast({ accepted: [{ id: 1, comment }], failed: [] }, tEn).text).toBe('Accepted 1 suggestions');
  });

  it('reports both counts and the first failure as danger', () => {
    const toast = acceptAllToast({
      accepted: [{ id: 1, comment }],
      failed: [
        { id: 2, error: 'x', code: 'github_head_mismatch' },
        { id: 3, error: 'y', code: 'not_open' },
      ],
    }, tEn);
    expect(toast.tone).toBe('danger');
    expect(toast.text).toBe("Accepted 1, failed 2. New commits on GitHub since this session's head — refresh and run again.");
  });

  it('falls back to the raw message of a failure with no known code', () => {
    const toast = acceptAllToast({ accepted: [], failed: [{ id: 2, error: 'boom', code: null }] }, tEn);
    expect(toast.text).toBe('Accepted 0, failed 1. Failed to accept the suggestions: boom');
  });
});

describe('run information', () => {
  it('formats a duration and an elapsed time', () => {
    expect(formatDuration('2026-09-30T10:00:00Z', '2026-09-30T10:00:42Z', tEn)).toBe('42s');
    expect(formatDuration('2026-09-30T10:00:00Z', '2026-09-30T10:01:05Z', tEn)).toBe('1m 05s');
    expect(formatDuration('2026-09-30T10:00:00Z', null, tEn)).toBeNull();
    expect(elapsedSeconds('2026-09-30T10:00:00Z', Date.parse('2026-09-30T10:00:07.9Z'))).toBe(7);
    expect(elapsedSeconds('nope', 0)).toBeNull();
  });

  it('lists model, duration and the accepted count', () => {
    const parts = runInfoParts(
      {
        id: 1,
        preset: 'review_en',
        custom_prompt: null,
        model: 'sonnet',
        status: 'done',
        error: null,
        dropped: 0,
        files_not_sent: [],
        started_at: '2026-09-30T10:00:00Z',
        finished_at: '2026-09-30T10:00:05Z',
        head_sha: HEAD,
      },
      2,
      tEn,
    );
    expect(parts).toContain('Sonnet');
    expect(parts).toContain('5s');
    expect(parts).toContain('2 accepted');
  });
});

describe('the run dialog', () => {
  it('counts bytes of the trimmed custom prompt', () => {
    expect(customPromptBytes('  あ  ')).toBe(3);
  });

  it('disables Run for an empty or too long custom prompt only', () => {
    expect(runDisabledReason('review_en', '', tEn)).toBeNull();
    expect(runDisabledReason('custom', '  ', tEn)).toMatch(/Write/);
    expect(runDisabledReason('custom', 'x'.repeat(CUSTOM_PROMPT_MAX_BYTES), tEn)).toBeNull();
    expect(runDisabledReason('custom', 'x'.repeat(CUSTOM_PROMPT_MAX_BYTES + 1), tEn)).toMatch(/over 8 KiB/);
  });

  describe('countSendableFiles', () => {
    const f = (o: object) => ({
      generated: false,
      viewed_pattern: false,
      too_large: false,
      added: 1,
      removed: 0,
      image: null,
      ...o,
    });
    const files = [
      f({}),
      f({ generated: true }),
      f({ viewed_pattern: true }),
      f({ generated: true, viewed_pattern: true }),
      f({ too_large: true }),
      f({ image: { base: null, head: null } }),
      f({ added: 0, removed: 0 }),
      f({ added: 0, removed: 4 }),
    ] as unknown as Parameters<typeof countSendableFiles>[0];

    it('with skipUnreviewed leaves out generated and Viewed-pattern files, too large, image and unchanged ones', () => {
      expect(countSendableFiles(files, true)).toBe(2);
    });

    it('without skipUnreviewed keeps generated and Viewed-pattern files but still drops the rest', () => {
      expect(countSendableFiles(files, false)).toBe(5);
    });

    it('never counts a binary file (0 changed lines), an image or a too-large file, in either mode', () => {
      const never = [
        f({ added: 0, removed: 0, generated: true }),
        f({ image: { base: null, head: null }, viewed_pattern: true }),
        f({ too_large: true, generated: true }),
      ] as unknown as Parameters<typeof countSendableFiles>[0];
      expect(countSendableFiles(never, true)).toBe(0);
      expect(countSendableFiles(never, false)).toBe(0);
    });
  });
});
