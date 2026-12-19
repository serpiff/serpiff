import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import { commentPollInterval, isStaleForPoll, shouldWriteThreadsPoll } from './commentPolling';
import type { ThreadsPollWrite } from './commentPolling';
import { apiErrorWithCode } from '../api/apiErrorWithCode';

describe('commentPollInterval', () => {
  it('is the interval in ms', () => {
    expect(commentPollInterval({ poll_interval_secs: 60 })).toBe(60_000);
  });
  it.each([0, -1, NaN, undefined])('does not poll with %s', (secs) => {
    expect(commentPollInterval({ poll_interval_secs: secs })).toBe(false);
  });
  it('does not poll without data', () => {
    expect(commentPollInterval(undefined)).toBe(false);
  });
  it('is capped at the timer limit', () => {
    expect(commentPollInterval({ poll_interval_secs: 1e12 })).toBe(2_147_483_647);
  });
  it.each([401, 403])('stops after a %i', (status) => {
    expect(commentPollInterval({ poll_interval_secs: 60 }, new ApiError(status, 'denied'))).toBe(false);
  });
  it('keeps going after a rate limit, a 5xx and a network error', () => {
    expect(commentPollInterval({ poll_interval_secs: 60 }, apiErrorWithCode(403, 'API rate limit exceeded', 'rate_limited'))).toBe(60_000);
    expect(commentPollInterval({ poll_interval_secs: 60 }, new ApiError(500, 'boom'))).toBe(60_000);
    expect(commentPollInterval({ poll_interval_secs: 60 }, new TypeError('Failed to fetch'))).toBe(60_000);
  });
});

describe('shouldWriteThreadsPoll', () => {
  const ok: ThreadsPollWrite = {
    responseHead: 'a',
    sessionHead: 'a',
    remoteHead: null,
    startedUpdateCount: 5,
    currentUpdateCount: 5,
    fetchStatus: 'idle',
  };
  it('writes when everything lines up', () => {
    expect(shouldWriteThreadsPoll(ok)).toBe(true);
  });
  it('drops a response for another head', () => {
    expect(shouldWriteThreadsPoll({ ...ok, responseHead: 'b' })).toBe(false);
  });
  it('drops while following is held', () => {
    expect(shouldWriteThreadsPoll({ ...ok, remoteHead: 'b' })).toBe(false);
  });
  it('drops when the cache was updated meanwhile', () => {
    expect(shouldWriteThreadsPoll({ ...ok, currentUpdateCount: 6 })).toBe(false);
  });
  it('drops while another fetch is running', () => {
    expect(shouldWriteThreadsPoll({ ...ok, fetchStatus: 'fetching' })).toBe(false);
  });
});

describe('isStaleForPoll', () => {
  it('is stale when older than poll_interval_secs; never for 0, missing, or no data', () => {
    expect(isStaleForPoll(0, { poll_interval_secs: 30 }, 31_000)).toBe(true);
    expect(isStaleForPoll(0, { poll_interval_secs: 30 }, 30_000)).toBe(false);
    expect(isStaleForPoll(0, { poll_interval_secs: 0 }, 1e9)).toBe(false);
    expect(isStaleForPoll(0, {}, 1e9)).toBe(false);
    expect(isStaleForPoll(0, undefined, 1e9)).toBe(false);
  });
});
