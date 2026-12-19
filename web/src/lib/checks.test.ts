import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import { translator } from '../i18n';
import { en } from '../i18n/en';
import type { CheckAnnotation, CheckItem, CheckRunItem, CheckStatusItem, ChecksInfo, DiffRow } from '../api/types';
import {
  annotationLocation,
  checkLogErrorText,
  checkStepTime,
  annotationBreakdown,
  annotationKeys,
  annotationRowIndex,
  annotationSourceText,
  annotationsSignature,
  countAnnotationLevels,
  heaviestAnnotationLevel,
  outsideCountsByRun,
  placeAnnotations,
  checkDisplayName,
  checkLinkUrl,
  checkRunTime,
  checksErrorText,
  checksHeaderCounts,
  checksHeaderState,
  checksStateReplays,
  checksRefetchInterval,
  checksRerunErrorText,
  followCheckRun,
  runHasFailing,
  formatCheckDuration,
  isCheckRunning,
} from './checks';
import { apiErrorWithCode } from '../api/apiErrorWithCode';

function run(overrides: Partial<CheckRunItem> = {}): CheckRunItem {
  return {
    type: 'check_run',
    id: 1,
    name: 'build',
    workflow: null,
    event: null,
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    category: 'success',
    started_at: '2026-10-03T10:00:00Z',
    completed_at: '2026-10-03T10:01:23Z',
    details_url: 'https://github.com/o/r/runs/1',
    required: false,
    annotations_count: 0,
    actions: null,
    ...overrides,
  };
}

function status(overrides: Partial<CheckStatusItem> = {}): CheckStatusItem {
  return {
    type: 'status',
    context: 'ci/deploy',
    state: 'SUCCESS',
    category: 'success',
    description: null,
    target_url: 'https://ci.example/1',
    created_at: null,
    required: false,
    ...overrides,
  };
}

const ZERO = { failing: 0, pending: 0, success: 0, neutral: 0, skipped: 0, cancelled: 0 };

describe('checksHeaderState', () => {
  it('prefers failing, then pending, then success', () => {
    expect(checksHeaderState({ ...ZERO, failing: 1, pending: 2, success: 3 })).toBe('failing');
    expect(checksHeaderState({ ...ZERO, pending: 1, success: 3 })).toBe('pending');
    expect(checksHeaderState({ ...ZERO, success: 3, neutral: 1 })).toBe('success');
  });
  it('is neutral without data, with no items, or with only cancelled / neutral / skipped', () => {
    expect(checksHeaderState(undefined)).toBe('neutral');
    expect(checksHeaderState(ZERO)).toBe('neutral');
    expect(checksHeaderState({ ...ZERO, cancelled: 1, neutral: 2, skipped: 3 })).toBe('neutral');
  });
});

describe('checksStateReplays', () => {
  const STATES = ['failing', 'pending', 'success', 'neutral'] as const;
  it('replays only for pending -> failing / success', () => {
    for (const prev of STATES) {
      for (const next of STATES) {
        const expected = prev === 'pending' && (next === 'failing' || next === 'success');
        expect(checksStateReplays(prev, next), `${prev} -> ${next}`).toBe(expected);
      }
    }
  });
});

describe('checksHeaderCounts', () => {
  it('lists failing, pending, success in that order and leaves out zeros', () => {
    expect(checksHeaderCounts({ ...ZERO, failing: 2, success: 5 })).toEqual([
      { category: 'failing', mark: '✕', count: 2 },
      { category: 'success', mark: '✓', count: 5 },
    ]);
    expect(checksHeaderCounts({ ...ZERO, pending: 1 })).toEqual([{ category: 'pending', mark: '●', count: 1 }]);
  });

  it('is empty when nothing is failing, pending or succeeded (cancelled / neutral / skipped are not counted)', () => {
    expect(checksHeaderCounts(ZERO)).toEqual([]);
    expect(checksHeaderCounts({ ...ZERO, neutral: 3, skipped: 1, cancelled: 2 })).toEqual([]);
  });
});

describe('checkDisplayName', () => {
  it('splits an Actions job into workflow and name', () => {
    expect(checkDisplayName(run({ name: 'test', workflow: 'CI', actions: { run_id: 1, job_id: 2 } }))).toEqual({
      workflow: 'CI',
      name: 'test',
    });
  });

  it('uses just the name for a check run that is not an Actions job, even with a workflow name', () => {
    expect(checkDisplayName(run({ name: 'lint', workflow: 'CI', actions: null }))).toEqual({ workflow: null, name: 'lint' });
  });

  it('uses the context for a status', () => {
    expect(checkDisplayName(status({ context: 'ci/deploy' }))).toEqual({ workflow: null, name: 'ci/deploy' });
  });
});

describe('checkLinkUrl', () => {
  it('is the details_url of a check run and the target_url of a status', () => {
    expect(checkLinkUrl(run())).toBe('https://github.com/o/r/runs/1');
    expect(checkLinkUrl(status())).toBe('https://ci.example/1');
  });

  it('is null when there is no URL or it is not http(s)', () => {
    expect(checkLinkUrl(run({ details_url: null }))).toBeNull();
    expect(checkLinkUrl(status({ target_url: null }))).toBeNull();
    expect(checkLinkUrl(status({ target_url: 'javascript:alert(1)' }))).toBeNull();
  });
});

const tEn = translator('en');
const CHECKS_FORBIDDEN_HINT = en['sidebar.checks.forbiddenHint'];
const CHECKS_RERUN_FORBIDDEN_HINT = en['sidebar.checks.rerunForbiddenHint'];
const CHECK_LOG_FORBIDDEN_HINT = en['sidebar.checks.logForbiddenHint'];

describe('formatCheckDuration', () => {
  it('formats seconds, minutes and hours', () => {
    expect(formatCheckDuration(0, tEn)).toBe('0s');
    expect(formatCheckDuration(59, tEn)).toBe('59s');
    expect(formatCheckDuration(60, tEn)).toBe('1m 0s');
    expect(formatCheckDuration(83, tEn)).toBe('1m 23s');
    expect(formatCheckDuration(3599, tEn)).toBe('59m 59s');
    expect(formatCheckDuration(3600, tEn)).toBe('1h 0m');
    expect(formatCheckDuration(7500, tEn)).toBe('2h 5m');
  });

  it('clamps a negative value and floors fractions', () => {
    expect(formatCheckDuration(-5, tEn)).toBe('0s');
    expect(formatCheckDuration(1.9, tEn)).toBe('1s');
  });
});

describe('checkRunTime', () => {
  const now = Date.parse('2026-10-03T10:02:00Z');

  it('is the duration of a finished run', () => {
    expect(checkRunTime(run(), now, tEn)).toBe('1m 23s');
  });

  it('is the elapsed time and an ellipsis for a running one', () => {
    const running = run({ category: 'pending', status: 'IN_PROGRESS', conclusion: null, completed_at: null });
    expect(checkRunTime(running, now, tEn)).toBe('2m 0s…');
    expect(isCheckRunning(running)).toBe(true);
  });

  it('is null for a queued run, a status and unparsable times', () => {
    const queued = run({ category: 'pending', status: 'QUEUED', conclusion: null, started_at: null, completed_at: null });
    expect(checkRunTime(queued, now, tEn)).toBeNull();
    expect(isCheckRunning(queued)).toBe(false);
    expect(checkRunTime(status(), now, tEn)).toBeNull();
    expect(checkRunTime(run({ started_at: 'nope' }), now, tEn)).toBeNull();
    expect(checkRunTime(run({ completed_at: 'nope' }), now, tEn)).toBeNull();
  });

  it('is null for an unfinished run that is not pending (no end to measure)', () => {
    expect(checkRunTime(run({ category: 'cancelled', completed_at: null }), now, tEn)).toBeNull();
  });
});

describe('checksRefetchInterval', () => {
  function info(items: CheckItem[], poll: number): ChecksInfo {
    return { head_sha: 'a'.repeat(40), summary: ZERO, items, poll_interval_secs: poll };
  }

  it('polls at poll_interval_secs while an item is pending or there are no items', () => {
    expect(checksRefetchInterval(info([run(), status({ category: 'pending', state: 'PENDING' })], 30))).toBe(30_000);
    expect(checksRefetchInterval(info([run(), status()], 30))).toBe(false);
    expect(checksRefetchInterval(info([], 30))).toBe(30_000);
  });

  it('caps the interval at the timer limit', () => {
    expect(checksRefetchInterval(info([], 10_000_000_000))).toBe(2_147_483_647);
  });

  it('does not poll with a zero interval or without data', () => {
    expect(checksRefetchInterval(info([run({ category: 'pending' })], 0))).toBe(false);
    expect(checksRefetchInterval(undefined)).toBe(false);
  });
});

describe('checksRefetchInterval with the last error', () => {
  const pending: ChecksInfo = { head_sha: 'a'.repeat(40), summary: ZERO, items: [run({ category: 'pending' })], poll_interval_secs: 30 };
  it.each([
    ['a 401', new ApiError(401, 'x'), false],
    ['a 403', new ApiError(403, 'x'), false],
    ['a rate-limit 403', apiErrorWithCode(403, 'API rate limit exceeded for user ID 1.', 'rate_limited'), 30_000],
    ['a 403 with a code the web does not know', apiErrorWithCode(403, 'x', 'other'), false],
    ['a 500', new ApiError(500, 'x'), 30_000],
    ['a network error', new Error('network'), 30_000],
    ['null', null, 30_000],
    ['undefined', undefined, 30_000],
  ] as const)('with %s', (_label, error, expected) => {
    expect(checksRefetchInterval(pending, error)).toBe(expected);
  });
});

describe('checksRefetchInterval after a re-run', () => {
  const settled: ChecksInfo = { head_sha: 'a'.repeat(40), summary: ZERO, items: [run()], poll_interval_secs: 30 };
  const pending: ChecksInfo = { ...settled, items: [run({ category: 'pending' })] };
  const at = 1_000_000;

  it('polls every 3 s for 60 s after a re-run even with nothing pending', () => {
    expect(checksRefetchInterval(settled, null, at, at + 1)).toBe(3_000);
    expect(checksRefetchInterval(settled, null, at, at + 59_999)).toBe(3_000);
    expect(checksRefetchInterval(settled, null, at, at + 60_000)).toBe(false);
    expect(checksRefetchInterval({ ...settled, items: [] }, null, at, at + 1)).toBe(30_000);
  });

  it('goes back to the normal interval once something is pending, and without a re-run stays settled', () => {
    expect(checksRefetchInterval(pending, null, at, at + 1)).toBe(30_000);
    expect(checksRefetchInterval(settled, null, null, at + 1)).toBe(false);
  });

  it('still stops on a 401 / 403 and for a zero interval', () => {
    expect(checksRefetchInterval(settled, new ApiError(403, 'x'), at, at + 1)).toBe(false);
    expect(checksRefetchInterval(settled, new ApiError(401, 'x'), at, at + 1)).toBe(false);
    expect(checksRefetchInterval({ ...settled, poll_interval_secs: 0 }, null, at, at + 1)).toBe(false);
  });
});

describe('checksRerunErrorText', () => {
  it('adds the Actions: write hint to a 403, except for "already running"', () => {
    expect(checksRerunErrorText('Resource not accessible', 403, undefined, tEn)).toEqual({
      message: 'Resource not accessible',
      hint: CHECKS_RERUN_FORBIDDEN_HINT,
    });
    expect(checksRerunErrorText('This workflow is already running', 403, 'already_running', tEn).hint).toBeNull();
    expect(checksRerunErrorText('The workflow run containing this job is already running', 403, 'already_running', tEn).hint).toBeNull();
    expect(checksRerunErrorText('You have exceeded a secondary rate limit.', 403, 'rate_limited', tEn).hint).toBeNull();
    expect(checksRerunErrorText('Not found', 404, undefined, tEn).hint).toBeNull();
    expect(checksRerunErrorText('network down', undefined, undefined, tEn).hint).toBeNull();
  });
});

describe('a rate-limit 403', () => {
  it('gets no permission hint (it is not a permission problem)', () => {
    expect(checksErrorText('Resource not accessible by personal access token', 403, undefined, tEn).hint).not.toBeNull();
    expect(checksErrorText('API rate limit exceeded for user ID 1.', 403, 'rate_limited', tEn).hint).toBeNull();
    expect(checkLogErrorText('Resource not accessible by personal access token', 403, undefined, tEn).hint).not.toBeNull();
    expect(checkLogErrorText('You have exceeded a secondary rate limit.', 403, 'rate_limited', tEn).hint).toBeNull();
  });
});

describe('runHasFailing', () => {
  const j = (id: number, run_id: number, category: CheckRunItem['category']) =>
    run({ id, category, actions: { run_id, job_id: id } });
  it('is true only for a failing check run of that workflow run', () => {
    const items = [j(1, 9, 'success'), j(2, 10, 'failing'), status({ category: 'failing' })];
    expect(runHasFailing(items, 9)).toBe(false);
    expect(runHasFailing(items, 10)).toBe(true);
    expect(runHasFailing([...items, j(3, 9, 'failing')], 9)).toBe(true);
    expect(runHasFailing([run({ category: 'failing', actions: null })], 9)).toBe(false);
  });
});

describe('followCheckRun', () => {
  const job = (id: number, name: string, workflow: string | null = 'CI') =>
    run({ id, name, workflow, actions: workflow ? { run_id: 9, job_id: id } : null });

  it('returns the run itself while the list has it', () => {
    const items = [job(1, 'test'), job(2, 'lint')];
    expect(followCheckRun(items, 2, job(2, 'lint'))).toBe(items[1]);
  });

  it('follows a vanished id to the first run of the same workflow / name, in list order', () => {
    const items = [job(20, 'lint'), job(21, 'test'), job(22, 'test')];
    expect(followCheckRun(items, 1, job(1, 'test'))).toBe(items[1]);
  });

  it('does not match the same name in another workflow, nor a status of that name', () => {
    expect(followCheckRun([job(5, 'test', 'Other')], 1, job(1, 'test'))).toBeUndefined();
    expect(followCheckRun([status({ context: 'test' })], 1, job(1, 'test'))).toBeUndefined();
  });

  it('matches a non-Actions run by name, and gives up without a last item or an id', () => {
    const items = [job(7, 'codecov', null)];
    expect(followCheckRun(items, 1, job(1, 'codecov', null))).toBe(items[0]);
    expect(followCheckRun(items, 1, null)).toBeUndefined();
    expect(followCheckRun(items, null, job(1, 'codecov', null))).toBeUndefined();
  });
});

describe('checksErrorText', () => {
  it('passes the message through and adds the permission hint only for a 403', () => {
    expect(checksErrorText('Resource not accessible', 403, undefined, tEn)).toEqual({ message: 'Resource not accessible', hint: CHECKS_FORBIDDEN_HINT });
    expect(checksErrorText('Bad credentials', 401, undefined, tEn)).toEqual({ message: 'Bad credentials', hint: null });
    expect(checksErrorText('network down', undefined, undefined, tEn)).toEqual({ message: 'network down', hint: null });
  });
});

// -- annotations on the diff (Issue #427 stage 3) ---------------------------------------------

function ann(over: Partial<CheckAnnotation> = {}): CheckAnnotation {
  return {
    check_run_id: 1,
    check_name: 'lint',
    path: 'a.go',
    start_line: 2,
    end_line: 2,
    start_column: null,
    end_column: null,
    level: 'warning',
    title: null,
    message: 'm',
    raw_details: null,
    ...over,
  };
}

/** Rows holding head lines 1..n (a whole-file diff), the first few removed-then-added to be realistic. */
function fileRows(n: number): DiffRow[] {
  return Array.from({ length: n }, (_, i) => ({
    left: { number: i + 1, text: 'x' },
    right: { number: i + 1, text: 'x' },
    kind: 'context' as const,
  }));
}

describe('placeAnnotations', () => {
  it('puts an annotation on the row of its end_line, a multi-line one too', () => {
    const placed = placeAnnotations([ann({ start_line: 3, end_line: 4 })], fileRows(10));
    expect([...placed.keys()]).toEqual([3]);
    expect(annotationRowIndex({ end_line: 4 }, fileRows(10))).toBe(3);
  });

  it('orders one row heaviest first, keeping the given order among equals', () => {
    const list = [
      ann({ level: 'notice', message: 'n' }),
      ann({ level: 'warning', message: 'w1' }),
      ann({ level: 'failure', message: 'f' }),
      ann({ level: 'warning', message: 'w2' }),
    ];
    const placed = placeAnnotations(list, fileRows(5));
    expect(placed.get(1)!.map((a) => a.message)).toEqual(['f', 'w1', 'w2', 'n']);
  });

  it('leaves out an annotation whose line is not in the rows (and all of them for no rows)', () => {
    expect(placeAnnotations([ann({ end_line: 99 })], fileRows(5)).size).toBe(0);
    expect(placeAnnotations([ann()], []).size).toBe(0);
  });

  it('reads the RIGHT side only: a removed row has no head line', () => {
    const rows: DiffRow[] = [
      { left: { number: 1, text: 'a' }, right: null, kind: 'removed' },
      { left: null, right: { number: 1, text: 'b' }, kind: 'added' },
    ];
    expect([...placeAnnotations([ann({ end_line: 1 })], rows).keys()]).toEqual([1]);
  });
});

describe('outsideCountsByRun', () => {
  const files = new Set(['a.go', 'b.go']);
  const rowsByPath = new Map([['a.go', fileRows(5)]]);

  it('counts a path that is not a changed file and a line the file lacks, per check run', () => {
    const counts = outsideCountsByRun(
      [
        ann({ check_run_id: 1, path: 'README.md' }),
        ann({ check_run_id: 1, path: '.github' }),
        ann({ check_run_id: 2, path: 'a.go', end_line: 50 }),
        ann({ check_run_id: 2, path: 'a.go', end_line: 2 }),
      ],
      files,
      rowsByPath,
    );
    expect(counts).toEqual(new Map([[1, 2], [2, 1]]));
  });

  it('does not count a changed file whose rows have not arrived, nor anything inside', () => {
    expect(outsideCountsByRun([ann({ path: 'b.go', end_line: 1 }), ann({ path: 'a.go', end_line: 1 })], files, rowsByPath).size).toBe(0);
  });

  it('counts a deleted file (no rows) as outside once its rows are known to be empty', () => {
    expect(outsideCountsByRun([ann({ path: 'a.go' })], files, new Map([['a.go', []]]))).toEqual(new Map([[1, 1]]));
  });
});

describe('annotationsSignature', () => {
  it('lists id:count of the runs with annotations, by id', () => {
    const info = {
      head_sha: 'h',
      summary: { failing: 0, pending: 0, success: 0, neutral: 0, skipped: 0, cancelled: 0 },
      poll_interval_secs: 0,
      items: [run({ id: 30, annotations_count: 2 }), run({ id: 4, annotations_count: 0 }), status(), run({ id: 12, annotations_count: 1 })],
    } satisfies ChecksInfo;
    expect(annotationsSignature(info)).toBe('12:1,30:2');
  });

  it('is empty without a list or without annotations, and changes with a count or an id', () => {
    expect(annotationsSignature(undefined)).toBe('');
    const base = { head_sha: 'h', summary: { failing: 0, pending: 0, success: 0, neutral: 0, skipped: 0, cancelled: 0 }, poll_interval_secs: 0 };
    expect(annotationsSignature({ ...base, items: [run({ annotations_count: 0 })] })).toBe('');
    expect(annotationsSignature({ ...base, items: [run({ id: 1, annotations_count: 1 })] })).not.toBe(
      annotationsSignature({ ...base, items: [run({ id: 1, annotations_count: 2 })] }),
    );
    expect(annotationsSignature({ ...base, items: [run({ id: 1, annotations_count: 1 })] })).not.toBe(
      annotationsSignature({ ...base, items: [run({ id: 2, annotations_count: 1 })] }),
    );
  });
});

describe('annotation marks', () => {
  it('counts levels, picks the heaviest and spells the breakdown (a 0 level is left out)', () => {
    const counts = countAnnotationLevels([ann({ level: 'failure' }), ann({ level: 'warning' }), ann({ level: 'warning' })]);
    expect(counts).toEqual({ failure: 1, warning: 2, notice: 0 });
    expect(heaviestAnnotationLevel(counts)).toBe('failure');
    expect(annotationBreakdown(counts, translator('en'))).toBe('1 failures, 2 warnings');
    expect(annotationBreakdown({ failure: 0, warning: 0, notice: 1 }, translator('en'))).toBe('1 notices');
    expect(annotationBreakdown({ failure: 2, warning: 0, notice: 3 }, translator('en'))).toBe('2 failures, 3 notices');
    expect(heaviestAnnotationLevel({ failure: 0, warning: 0, notice: 0 })).toBeNull();
  });

  it('reads the band source: the check name, lines for a range, col when given', () => {
    expect(annotationSourceText(ann(), tEn)).toBe('lint');
    expect(annotationSourceText(ann({ start_line: 3, end_line: 4 }), tEn)).toBe('lint · lines 3–4');
    expect(annotationSourceText(ann({ start_column: 2 }), tEn)).toBe('lint · col 2');
    expect(annotationSourceText(ann({ start_line: 3, end_line: 4, start_column: 2 }), tEn)).toBe('lint · lines 3–4 · col 2');
  });
});

describe('annotationKeys', () => {
  it('keys by content and suffixes only exact duplicates', () => {
    const keys = annotationKeys([ann({ message: 'a' }), ann({ message: 'b' }), ann({ message: 'a' })]);
    expect(new Set(keys).size).toBe(3);
    expect(keys[0]).not.toContain('#');
    expect(keys[2]).toBe(`${keys[0]}#1`);
    expect(annotationKeys([ann({ message: 'b' })])[0]).toBe(keys[1]);
  });

  it('keeps a message that looks like a suffix apart from a suffixed duplicate', () => {
    const keys = annotationKeys([ann({ message: 'x' }), ann({ message: 'x' })]);
    const forged = annotationKeys([ann({ message: 'x' }), ann({ message: 'x' }), ann({ message: `x"]#1` }), ann({ message: 'x#1' })]);
    expect(new Set(forged).size).toBe(4);
    expect(forged.slice(0, 2)).toEqual(keys);
  });
});

describe('detail dialog helpers', () => {
  it('checkStepTime is the duration of a finished step, null otherwise', () => {
    expect(checkStepTime({ started_at: '2026-10-03T10:00:00Z', completed_at: '2026-10-03T10:01:05Z' }, tEn)).toBe('1m 5s');
    expect(checkStepTime({ started_at: '2026-10-03T10:00:00Z', completed_at: null }, tEn)).toBeNull();
    expect(checkStepTime({ started_at: null, completed_at: null }, tEn)).toBeNull();
    expect(checkStepTime({ started_at: 'nope', completed_at: 'nope' }, tEn)).toBeNull();
  });

  it('annotationLocation is path:line or path:start–end', () => {
    expect(annotationLocation({ path: 'a.go', start_line: 3, end_line: 3 })).toBe('a.go:3');
    expect(annotationLocation({ path: 'a.go', start_line: 3, end_line: 5 })).toBe('a.go:3–5');
  });

  it('checkLogErrorText adds the Actions: read hint for a 403 only', () => {
    expect(checkLogErrorText('denied', 403, undefined, tEn)).toEqual({ message: 'denied', hint: CHECK_LOG_FORBIDDEN_HINT });
    expect(checkLogErrorText('bad gateway', 502, undefined, tEn).hint).toBeNull();
    expect(CHECK_LOG_FORBIDDEN_HINT).toContain('Actions: read');
  });
});
