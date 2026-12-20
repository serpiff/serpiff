// @vitest-environment happy-dom
//
// The position a Review-only tab saves when it is hidden, and takes back once in the next tab (docs/design.md §107 「位置の保存」).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { captureTokenFromUrl } from '../api/token';
import { clearDiffPositions, recallDiffPosition } from './diffPosition';
import { resetReviewOnlyForTest } from './reviewOnly';
import { captureSessionFromUrl } from './sessionParam';
import { MAX_SAVED_AGE_MS, MAX_SAVED_POSITIONS, REVIEW_POSITIONS_KEY, saveReviewPosition, takeSavedReviewPosition } from './reviewPositions';

const POSITION = { path: 'src/a.ts', key: 'uline:50:left', offset: -15, print: '51:old|51:new' };
const SECRET = 'f00dfacecafe1234deadbeef';

/** A new tab: its own `sessionStorage` and address, the shared `localStorage` stays. */
function openTab(search: string) {
  sessionStorage.clear();
  history.replaceState(null, '', `/${search}`);
  resetReviewOnlyForTest();
  clearDiffPositions();
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetReviewOnlyForTest(true);
  clearDiffPositions();
});
afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  resetReviewOnlyForTest();
});

describe('saving and taking back', () => {
  it('keeps the position under a hash of the token, never the token', () => {
    openTab(`?only=review&token=${SECRET}`);
    captureTokenFromUrl();
    expect(saveReviewPosition(7, POSITION)).toBe(true);
    const raw = localStorage.getItem(REVIEW_POSITIONS_KEY)!;
    expect(raw).not.toContain(SECRET);
    expect(takeSavedReviewPosition(7)).toEqual(POSITION);
  });

  it('is used once: taking it removes it', () => {
    openTab(`?only=review&token=${SECRET}`);
    captureTokenFromUrl();
    saveReviewPosition(7, POSITION);
    expect(takeSavedReviewPosition(7)).toEqual(POSITION);
    expect(takeSavedReviewPosition(7)).toBeNull();
    expect(localStorage.getItem(REVIEW_POSITIONS_KEY)).toBeNull();
  });

  it('is not used under another launch token (a restarted serpiff), and is dropped at the next save', () => {
    openTab(`?only=review&token=${SECRET}`);
    captureTokenFromUrl();
    saveReviewPosition(7, POSITION);
    openTab('?only=review&token=another');
    captureTokenFromUrl();
    expect(takeSavedReviewPosition(7)).toBeNull();
    saveReviewPosition(8, POSITION);
    openTab(`?only=review&token=${SECRET}`);
    captureTokenFromUrl();
    expect(takeSavedReviewPosition(7)).toBeNull();
  });

  it('keeps only the newest positions, and drops old ones', () => {
    openTab(`?only=review&token=${SECRET}`);
    captureTokenFromUrl();
    for (let id = 1; id <= MAX_SAVED_POSITIONS + 5; id++) saveReviewPosition(id, POSITION, 1000 + id);
    expect(takeSavedReviewPosition(1, 2000)).toBeNull();
    expect(takeSavedReviewPosition(5, 2000)).toBeNull();
    expect(takeSavedReviewPosition(6, 2000)).toEqual(POSITION);
    saveReviewPosition(100, POSITION, 5000);
    expect(takeSavedReviewPosition(7, 5000 + MAX_SAVED_AGE_MS)).toBeNull();
  });

  it('does nothing outside a Review-only tab, and ignores damaged storage', () => {
    resetReviewOnlyForTest(false);
    expect(saveReviewPosition(7, POSITION)).toBe(false);
    expect(localStorage.getItem(REVIEW_POSITIONS_KEY)).toBeNull();
    resetReviewOnlyForTest(true);
    localStorage.setItem(REVIEW_POSITIONS_KEY, '{not json');
    expect(takeSavedReviewPosition(7)).toBeNull();
    localStorage.setItem(REVIEW_POSITIONS_KEY, JSON.stringify({ launch: 'x', entries: 3 }));
    expect(takeSavedReviewPosition(7)).toBeNull();
  });
});

describe('a new tab opened with ?session= (the order of the token and the session does not matter)', () => {
  it('puts the saved position back once, for the session in the address only', () => {
    openTab(`?only=review&token=${SECRET}`);
    captureTokenFromUrl();
    saveReviewPosition(7, POSITION);
    saveReviewPosition(8, { ...POSITION, offset: -3 });

    // The new tab, as `main.tsx` starts it: the token is captured first, then `?session=`; the diff is asked for later.
    openTab(`?only=review&session=7&token=${SECRET}`);
    captureTokenFromUrl();
    expect(captureSessionFromUrl()).toMatchObject({ id: 7, mode: 'review' });
    expect(recallDiffPosition(7)).toEqual(POSITION);
    expect(recallDiffPosition(7)).toEqual(POSITION); // Now in memory: the same answer to a second look
    expect(localStorage.getItem(REVIEW_POSITIONS_KEY)).not.toContain('"id":7');
    // Session 8's belongs to whoever opens 8 next.
    expect(recallDiffPosition(8)).toMatchObject({ offset: -3 });
  });

  it('a tab that reads the position before the token was captured does not take it for the wrong launch', () => {
    openTab(`?only=review&token=${SECRET}`);
    captureTokenFromUrl();
    saveReviewPosition(7, POSITION);
    openTab(`?only=review&session=7&token=${SECRET}`);
    // The token is still in the address (`launchToken` reads it from there): the same launch.
    expect(recallDiffPosition(7)).toEqual(POSITION);
  });
});
