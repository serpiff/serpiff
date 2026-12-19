// @vitest-environment happy-dom
//
// `main.tsx` reads `?session=` and `?pr=` one after the other off the same address (docs/design.md §97): each takes only its own off.

import { afterEach, describe, expect, it } from 'vitest';

import { captureSessionFromUrl } from './sessionParam';
import { capturePrFromUrl } from './webPush';

afterEach(() => history.replaceState(null, '', '/'));

describe('?session= and ?pr= together', () => {
  it('are both read and both removed, the rest of the address kept', () => {
    const pr = 'https://github.com/o/n/pull/3';
    history.replaceState(null, '', `/?session=7&pr=${encodeURIComponent(pr)}&keep=1#h`);
    expect(captureSessionFromUrl()).toEqual({ id: 7, mode: 'review', chatId: null });
    expect(capturePrFromUrl(true)).toBe(pr);
    expect(location.search).toBe('?keep=1');
    expect(location.hash).toBe('#h');
  });
});
