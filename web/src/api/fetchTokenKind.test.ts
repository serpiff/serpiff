import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
}));

import { fetchTokenKind } from './queries';

beforeEach(() => {
  apiGet.mockReset();
});

describe('fetchTokenKind', () => {
  it('asks the route with the position and the commit', async () => {
    apiGet.mockResolvedValue({ kind: 'string' });
    expect(await fetchTokenKind(7, 'src/a b.ts', 3, 4, 'abc')).toBe('string');
    expect(apiGet).toHaveBeenCalledWith('/api/sessions/7/token-kind?path=src%2Fa+b.ts&line=3&character=4&commit=abc');
    apiGet.mockResolvedValue({ kind: 'keyword' });
    expect(await fetchTokenKind(7, 'a.ts', 1, 0, null)).toBe('keyword');
    expect(apiGet).toHaveBeenLastCalledWith('/api/sessions/7/token-kind?path=a.ts&line=1&character=0');
  });

  const failures: [string, () => Promise<unknown>][] = [
    ['a network failure', () => Promise.reject(new TypeError('fetch failed'))],
    ['a 404', () => Promise.reject(new ApiError(404, 'gone'))],
    ['a 500', () => Promise.reject(new ApiError(500, 'oops'))],
    ['an unknown kind', () => Promise.resolve({ kind: 'number' })],
    ['a missing kind', () => Promise.resolve({})],
    ['null', () => Promise.resolve(null)],
  ];
  for (const [name, answer] of failures) {
    it(`falls back to identifier on ${name}`, async () => {
      apiGet.mockImplementation(answer);
      expect(await fetchTokenKind(1, 'a.ts', 1, 0, null)).toBe('identifier');
    });
  }
});
