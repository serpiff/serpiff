import { describe, expect, it } from 'vitest';

import type { SessionRecord, SessionSuggestionRun } from '../api/types';
import { chipRows, detectFinishedRuns, finishedRunLabel, finishedRunToast, runSnapshot } from './suggestionRunWatch';
import { translator } from '../i18n';

const t = translator('en');

function session(id: number, run: SessionSuggestionRun | null | undefined): SessionRecord {
  return { id, suggestion_run: run } as SessionRecord;
}
const run = (id: number, status: SessionSuggestionRun['status'], comments = 0): SessionSuggestionRun => ({
  id,
  status,
  comments,
});

describe('detectFinishedRuns', () => {
  it('only takes the first list as a baseline', () => {
    expect(detectFinishedRuns(null, [session(1, run(5, 'done', 2)), session(2, run(6, 'failed'))])).toEqual([]);
  });

  it('reports running -> done', () => {
    const prev = runSnapshot([session(1, run(5, 'running'))]);
    expect(detectFinishedRuns(prev, [session(1, run(5, 'done', 3))])).toEqual([
      { sessionId: 1, runId: 5, status: 'done', comments: 3 },
    ]);
  });

  it('reports running -> failed', () => {
    const prev = runSnapshot([session(1, run(5, 'running'))]);
    expect(detectFinishedRuns(prev, [session(1, run(5, 'failed'))])).toEqual([
      { sessionId: 1, runId: 5, status: 'failed', comments: 0 },
    ]);
  });

  it('does not report running -> canceled', () => {
    const prev = runSnapshot([session(1, run(5, 'running'))]);
    expect(detectFinishedRuns(prev, [session(1, run(5, 'canceled'))])).toEqual([]);
  });

  it('reports a run with a new id that is already done (started and ended between reads)', () => {
    const prev = runSnapshot([session(1, run(5, 'done', 1))]);
    expect(detectFinishedRuns(prev, [session(1, run(7, 'done', 4))])).toEqual([
      { sessionId: 1, runId: 7, status: 'done', comments: 4 },
    ]);
  });

  it('reports a first run for a session that had none', () => {
    const prev = runSnapshot([session(1, null)]);
    expect(detectFinishedRuns(prev, [session(1, run(2, 'failed'))])).toHaveLength(1);
  });

  it('reports a session that newly appeared with a finished run', () => {
    const prev = runSnapshot([session(1, null)]);
    expect(detectFinishedRuns(prev, [session(1, null), session(2, run(3, 'done', 1))])).toEqual([
      { sessionId: 2, runId: 3, status: 'done', comments: 1 },
    ]);
  });

  it('reports nothing when nothing changed', () => {
    const sessions = [session(1, run(5, 'done', 2)), session(2, run(6, 'running')), session(3, null), session(4, undefined)];
    expect(detectFinishedRuns(runSnapshot(sessions), sessions)).toEqual([]);
  });

  it('reports a done run with no suggestions', () => {
    const prev = runSnapshot([session(1, run(5, 'running'))]);
    expect(detectFinishedRuns(prev, [session(1, run(5, 'done', 0))])[0].comments).toBe(0);
  });

  it('does not report a running run, or a deleted session', () => {
    const prev = runSnapshot([session(1, null), session(2, run(4, 'running'))]);
    expect(detectFinishedRuns(prev, [session(1, run(5, 'running'))])).toEqual([]);
  });
});

describe('labels', () => {
  it('words the row and the toast', () => {
    expect(finishedRunLabel({ status: 'done', comments: 3 }, t)).toBe('3 suggestions');
    expect(finishedRunLabel({ status: 'done', comments: 0 }, t)).toBe('No suggestions');
    expect(finishedRunLabel({ status: 'failed', comments: 0 }, t)).toBe('Failed');
    expect(finishedRunToast({ status: 'done', comments: 3 }, t)).toEqual({
      text: 'Suggestions finished: 3 suggestions',
      tone: 'info',
    });
    expect(finishedRunToast({ status: 'done', comments: 0 }, t).text).toBe('Suggestions finished: no suggestions');
    expect(finishedRunToast({ status: 'failed', comments: 0 }, t)).toEqual({ text: 'Suggestions failed', tone: 'danger' });
  });
});

describe('chipRows', () => {
  const sessions = [
    session(1, run(10, 'running')),
    session(2, run(11, 'done', 1)),
    session(3, run(12, 'running')),
    session(4, run(13, 'failed')),
    session(5, null),
  ];
  const unseen = {
    2: { runId: 11, status: 'done', comments: 1 },
    4: { runId: 13, status: 'failed', comments: 0 },
  } as const;
  const ids = (rows: ReturnType<typeof chipRows>) => rows.map((r) => [r.session.id, r.kind]);

  it('adds running and unseen sessions, running first', () => {
    expect(ids(chipRows(sessions, 5, unseen, {}))).toEqual([
      [1, 'running'],
      [3, 'running'],
      [2, 'finished'],
      [4, 'finished'],
    ]);
  });

  it('does not count the viewed session', () => {
    expect(ids(chipRows(sessions, 1, unseen, {}))).toEqual([
      [3, 'running'],
      [2, 'finished'],
      [4, 'finished'],
    ]);
    expect(ids(chipRows(sessions, 2, unseen, {}))).not.toContainEqual([2, 'finished']);
  });

  it('does not count a running run that was seen, but counts a newer one', () => {
    expect(ids(chipRows(sessions, 5, {}, { 1: 10, 3: 99 }))).toEqual([[3, 'running']]);
  });

  it('counts a seen run once it finished and is unseen', () => {
    const after = [session(1, run(10, 'done', 2))];
    expect(ids(chipRows(after, null, { 1: { runId: 10, status: 'done', comments: 2 } }, { 1: 10 }))).toEqual([[1, 'finished']]);
  });
});
