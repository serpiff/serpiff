import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import { ApiError } from './client';
import { keys } from './queries';

import {
  onSessionUpdated,
  parseHeadUpdatedEvent,
  parseLspUpdatesUpdatedEvent,
  parseSessionUpdatedEvent,
  parseSettingsUpdatedEvent,
  parsePolledEvent,
  parseQuestionsUpdatedEvent,
  parseSuggestionRunUpdatedEvent,
  parseSuggestionsUpdatedEvent,
} from './events';
import type { HeadUpdatedEvent, ReviewDecision, SessionUpdatedEvent } from './types';

const event: HeadUpdatedEvent = {
  type: 'head_updated',
  session_id: 1,
  old_head: 'a'.repeat(40),
  new_head: 'b'.repeat(40),
};

const sessionUpdatedEvent: SessionUpdatedEvent = {
  type: 'session_updated',
  session_id: 1,
};

describe('parseHeadUpdatedEvent', () => {
  it('parses a well-formed head_updated payload', () => {
    expect(parseHeadUpdatedEvent(JSON.stringify(event))).toEqual(event);
  });

  it('returns null for malformed JSON', () => {
    expect(parseHeadUpdatedEvent('{not valid json')).toBeNull();
  });

  it('returns null for JSON that is not an object', () => {
    expect(parseHeadUpdatedEvent('42')).toBeNull();
    expect(parseHeadUpdatedEvent('null')).toBeNull();
    expect(parseHeadUpdatedEvent('"a string"')).toBeNull();
  });

  it('returns null when the type tag is missing or wrong', () => {
    expect(parseHeadUpdatedEvent(JSON.stringify({ ...event, type: 'other' }))).toBeNull();
    const { type: _type, ...withoutType } = event;
    expect(parseHeadUpdatedEvent(JSON.stringify(withoutType))).toBeNull();
  });

  it('returns null when a required field has the wrong type', () => {
    expect(
      parseHeadUpdatedEvent(JSON.stringify({ ...event, session_id: 'not-a-number' })),
    ).toBeNull();
    expect(parseHeadUpdatedEvent(JSON.stringify({ ...event, new_head: 123 }))).toBeNull();
  });
});

describe('parseSessionUpdatedEvent', () => {
  it('parses a well-formed session_updated payload', () => {
    expect(parseSessionUpdatedEvent(JSON.stringify(sessionUpdatedEvent))).toEqual(
      sessionUpdatedEvent,
    );
  });

  it('returns null for malformed JSON', () => {
    expect(parseSessionUpdatedEvent('{not valid json')).toBeNull();
  });

  it('returns null for JSON that is not an object', () => {
    expect(parseSessionUpdatedEvent('42')).toBeNull();
    expect(parseSessionUpdatedEvent('null')).toBeNull();
  });

  it('returns null when the type tag is missing or wrong', () => {
    expect(
      parseSessionUpdatedEvent(JSON.stringify({ ...sessionUpdatedEvent, type: 'other' })),
    ).toBeNull();
    const { type: _type, ...withoutType } = sessionUpdatedEvent;
    expect(parseSessionUpdatedEvent(JSON.stringify(withoutType))).toBeNull();
  });

  it('returns null when session_id has the wrong type', () => {
    expect(
      parseSessionUpdatedEvent(
        JSON.stringify({ ...sessionUpdatedEvent, session_id: 'not-a-number' }),
      ),
    ).toBeNull();
  });
});

describe('parseSettingsUpdatedEvent', () => {
  it('parses a settings_updated payload', () => {
    expect(parseSettingsUpdatedEvent('{"type":"settings_updated"}')).toEqual({ type: 'settings_updated' });
  });

  it('returns null for malformed JSON, a non-object or another type', () => {
    expect(parseSettingsUpdatedEvent('{not valid json')).toBeNull();
    expect(parseSettingsUpdatedEvent('null')).toBeNull();
    expect(parseSettingsUpdatedEvent(JSON.stringify(sessionUpdatedEvent))).toBeNull();
  });
});

describe('parseLspUpdatesUpdatedEvent', () => {
  it('is true for an lsp_updates_updated payload (no fields besides the type)', () => {
    expect(parseLspUpdatesUpdatedEvent('{"type":"lsp_updates_updated"}')).toBe(true);
  });

  it('is false for malformed JSON, a non-object or another type', () => {
    expect(parseLspUpdatesUpdatedEvent('{not valid json')).toBe(false);
    expect(parseLspUpdatesUpdatedEvent('null')).toBe(false);
    expect(parseLspUpdatesUpdatedEvent('{"type":"settings_updated"}')).toBe(false);
  });
});

describe('parseSuggestionsUpdatedEvent', () => {
  it('parses a well-formed suggestions_updated payload', () => {
    const event = { type: 'suggestions_updated', session_id: 3 };
    expect(parseSuggestionsUpdatedEvent(JSON.stringify(event))).toEqual(event);
  });

  it('returns null for malformed JSON, a non-object, a wrong tag or a non-numeric session_id', () => {
    expect(parseSuggestionsUpdatedEvent('{nope')).toBeNull();
    expect(parseSuggestionsUpdatedEvent('42')).toBeNull();
    expect(parseSuggestionsUpdatedEvent(JSON.stringify({ type: 'other', session_id: 3 }))).toBeNull();
    expect(parseSuggestionsUpdatedEvent(JSON.stringify({ type: 'suggestions_updated', session_id: '3' }))).toBeNull();
    expect(parseSuggestionsUpdatedEvent(JSON.stringify({ type: 'suggestions_updated' }))).toBeNull();
  });
});

describe('parseQuestionsUpdatedEvent', () => {
  it('parses a well-formed questions_updated payload', () => {
    const event = { type: 'questions_updated', session_id: 3 };
    expect(parseQuestionsUpdatedEvent(JSON.stringify(event))).toEqual(event);
  });

  it('returns null for malformed JSON, a non-object, a wrong tag or a non-numeric session_id', () => {
    expect(parseQuestionsUpdatedEvent('{nope')).toBeNull();
    expect(parseQuestionsUpdatedEvent('42')).toBeNull();
    expect(parseQuestionsUpdatedEvent(JSON.stringify({ type: 'suggestions_updated', session_id: 3 }))).toBeNull();
    expect(parseQuestionsUpdatedEvent(JSON.stringify({ type: 'questions_updated', session_id: '3' }))).toBeNull();
    expect(parseQuestionsUpdatedEvent(JSON.stringify({ type: 'questions_updated' }))).toBeNull();
  });
});

describe('parseSuggestionRunUpdatedEvent', () => {
  it('parses a well-formed suggestion_run_updated payload', () => {
    const event = { type: 'suggestion_run_updated', session_id: 3 };
    expect(parseSuggestionRunUpdatedEvent(JSON.stringify(event))).toEqual(event);
  });

  it('returns null for malformed JSON, a non-object, a wrong tag or a non-numeric session_id', () => {
    expect(parseSuggestionRunUpdatedEvent('{nope')).toBeNull();
    expect(parseSuggestionRunUpdatedEvent('42')).toBeNull();
    expect(parseSuggestionRunUpdatedEvent(JSON.stringify({ type: 'suggestions_updated', session_id: 3 }))).toBeNull();
    expect(parseSuggestionRunUpdatedEvent(JSON.stringify({ type: 'suggestion_run_updated', session_id: '3' }))).toBeNull();
  });
});

describe('onSessionUpdated (Issue #356)', () => {
  const cloneMissing = () => new ApiError(409, 'local clone not found', undefined, undefined, undefined, undefined, 'clone_missing');
  async function failed(qc: QueryClient, key: readonly unknown[]) {
    await qc.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(cloneMissing()), retry: false }).catch(() => {});
  }
  const clean = (qc: QueryClient) => {
    for (const q of qc.getQueryCache().getAll()) q.setState({ isInvalidated: false });
  };
  const invalidated = (qc: QueryClient, key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated;
  const info = (worktree_status: string) => ({ github_sync: { enabled: true, state: 'clean', error: null }, worktree_status });

  it('also reads again the session\'s queries in an error state, but not threads or other sessions', async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.session(1), info('ok'));
    qc.setQueryData(keys.threads(1), []);
    qc.setQueryData(keys.files(1), []);
    await failed(qc, keys.lspStatus(1));
    await failed(qc, keys.files(2));
    clean(qc);
    onSessionUpdated(qc, 1);
    expect(invalidated(qc, keys.session(1))).toBe(true);
    expect(invalidated(qc, keys.lspStatus(1))).toBe(true);
    expect(invalidated(qc, keys.files(1))).toBe(false);
    expect(invalidated(qc, keys.threads(1))).toBe(false);
    expect(invalidated(qc, keys.files(2))).toBe(false);
  });

  it('resets the session\'s remembered definition / implementation answers on the widened scope (GitHub Viewed import)', async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.session(1), info('missing'));
    qc.setQueryData(keys.lspDefinition(1, 'a.go', 1, 1), { targets: [] });
    qc.setQueryData(keys.lspImplementation(1, 'a.go', 1, 1), { targets: [] });
    qc.setQueryData(keys.lspDefinition(2, 'a.go', 1, 1), { targets: [] });
    onSessionUpdated(qc, 1);
    await Promise.resolve();
    expect(qc.getQueryData(keys.lspDefinition(1, 'a.go', 1, 1))).toBeUndefined();
    expect(qc.getQueryData(keys.lspImplementation(1, 'a.go', 1, 1))).toBeUndefined();
    expect(qc.getQueryData(keys.lspDefinition(2, 'a.go', 1, 1))).toBeDefined();
  });

  it('does not reset the remembered definition / implementation answers on the narrow scope', async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.session(1), info('ok'));
    qc.setQueryData(keys.lspDefinition(1, 'a.go', 1, 1), { targets: [] });
    onSessionUpdated(qc, 1);
    await Promise.resolve();
    expect(qc.getQueryData(keys.lspDefinition(1, 'a.go', 1, 1))).toBeDefined();
  });

  it('reads the whole session except threads when its worktree was missing', () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.session(1), info('missing'));
    qc.setQueryData(keys.files(1), []);
    qc.setQueryData(keys.lspStatus(1), {});
    qc.setQueryData(keys.threads(1), []);
    qc.setQueryData(keys.files(2), []);
    onSessionUpdated(qc, 1);
    expect(invalidated(qc, keys.files(1))).toBe(true);
    expect(invalidated(qc, keys.lspStatus(1))).toBe(true);
    expect(invalidated(qc, keys.threads(1))).toBe(false);
    expect(invalidated(qc, keys.files(2))).toBe(false);
  });

  describe('the session list (Issue #433)', () => {
    async function run(from: string | null, to: string | null) {
      const qc = new QueryClient();
      qc.setQueryData(keys.session(1), { ...info('ok'), pr_state: from });
      qc.setQueryData(keys.sessions(), []);
      qc.setQueryDefaults(keys.session(1), { queryFn: async () => ({ ...info('ok'), pr_state: to }) });
      const unsubscribe = new QueryObserver(qc, { queryKey: keys.session(1) }).subscribe(() => {});
      clean(qc);
      onSessionUpdated(qc, 1);
      await new Promise((r) => setTimeout(r, 10));
      unsubscribe();
      return invalidated(qc, keys.sessions());
    }

    it('is read again when the pr_state came back different', async () => {
      expect(await run('open', 'merged')).toBe(true);
      expect(await run(null, 'open')).toBe(true);
    });

    it('is left alone when the pr_state is the same', async () => {
      expect(await run('open', 'open')).toBe(false);
    });

    it('is read again when the review_state came back different from the list row (docs/design.md §50)', async () => {
      // `cached`: the info before the push (undefined: not cached); `row`: the list's row.
      const runBadge = async (
        cached: ReviewDecision | null | undefined,
        row: ReviewDecision | null,
        to: ReviewDecision | null,
      ) => {
        const qc = new QueryClient();
        if (cached !== undefined) qc.setQueryData(keys.session(1), { ...info('ok'), review_state: cached });
        qc.setQueryData(keys.sessions(), [{ id: 1, review_state: row }]);
        qc.setQueryDefaults(keys.session(1), {
          queryFn: async () => ({ ...info('ok'), review_state: to }),
        });
        const unsubscribe = new QueryObserver(qc, { queryKey: keys.session(1) }).subscribe(() => {});
        clean(qc);
        onSessionUpdated(qc, 1);
        await new Promise((r) => setTimeout(r, 10));
        unsubscribe();
        return invalidated(qc, keys.sessions());
      };
      expect(await runBadge(null, null, 'approved')).toBe(true);
      // The info was already read after the badge was written: only the list row is behind.
      expect(await runBadge('approved', null, 'approved')).toBe(true);
      // Nothing cached for the info before the push.
      expect(await runBadge(undefined, null, 'approved')).toBe(true);
      expect(await runBadge('approved', 'approved', 'approved')).toBe(false);
    });

    it('is read again when checks_state, checks_sha or head_sha came back different from the list row (Issue #1152)', async () => {
      const same = { head_sha: 'h1', checks_state: 'failing', checks_sha: 'h1' };
      const run = async (to: Partial<typeof same>) => {
        const qc = new QueryClient();
        qc.setQueryData(keys.sessions(), [{ id: 1, review_state: null, branch_pr: null, ...same }]);
        qc.setQueryDefaults(keys.session(1), {
          queryFn: async () => ({ ...info('ok'), review_state: null, branch_pr: null, ...same, ...to }),
        });
        const unsubscribe = new QueryObserver(qc, { queryKey: keys.session(1) }).subscribe(() => {});
        clean(qc);
        onSessionUpdated(qc, 1);
        await new Promise((r) => setTimeout(r, 10));
        unsubscribe();
        return invalidated(qc, keys.sessions());
      };
      expect(await run({ checks_state: 'success' })).toBe(true);
      expect(await run({ checks_sha: 'h0' })).toBe(true);
      expect(await run({ head_sha: 'h2' })).toBe(true);
      expect(await run({})).toBe(false);
    });
  });
});

describe('parsePolledEvent', () => {
  it('parses a well-formed polled payload', () => {
    const event = { type: 'polled', session_id: 3, at: '2026-10-13T12:34:56Z' };
    expect(parsePolledEvent(JSON.stringify(event))).toEqual(event);
  });

  it('returns null for malformed input', () => {
    expect(parsePolledEvent('{nope')).toBeNull();
    expect(parsePolledEvent(JSON.stringify({ type: 'polled', session_id: 3 }))).toBeNull();
    expect(parsePolledEvent(JSON.stringify({ type: 'other', session_id: 3, at: 'x' }))).toBeNull();
  });
});
