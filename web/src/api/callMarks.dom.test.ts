// @vitest-environment happy-dom
//
// docs/design.md §72: `useCallMarks` asks again 1.5s after a `pending`, never after `ready` /
// `unavailable`, reads again when the file's language's `lsp/status` state changes, makes no request
// when it is off (outside the viewport) or for a commit / Develop Changes; a Viewed change drops it.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiffSourceProvider } from '../components/DiffSourceProvider/DiffSourceProvider';
import { callMarksRefetchInterval, invalidateCallMarks, useCallMarks, useCallMarksLspWatch, useCardCallMarksReader } from './queries';
import type { CallMarksResponse, LspStatusResponse } from './types';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const res = (state: CallMarksResponse['state']): CallMarksResponse => ({ state, head_sha: 'h', marks: [] });
const lsp = (state: 'off' | 'starting' | 'ready'): LspStatusResponse => ({
  enabled: true,
  languages: { go: { enabled: true, state, reason: null, extensions: ['go'] } },
});
const callMarkCalls = () => apiGet.mock.calls.filter(([p]) => p.includes('/call-marks')).length;

function Probe({ enabled, path = 'a.go', status }: { enabled: boolean; path?: string; status?: LspStatusResponse }) {
  useCallMarks(7, path, enabled);
  useCallMarksLspWatch(7, status);
  return null;
}

// Two readers of one file, as a diff body and its peek card: `card` is the card's (`retryOnMount: false`).
function Readers({ body, card, path }: { body: boolean; card: boolean; path: string }) {
  return createElement(
    'div',
    null,
    body ? createElement(Reader, { path, card: false }) : null,
    card ? createElement(Reader, { path, card: true }) : null,
  );
}
function Reader({ path, card }: { path: string; card: boolean }) {
  return createElement(card ? CardReader : BodyReader, { path });
}
function BodyReader({ path }: { path: string }) {
  useCallMarks(7, path, true);
  return null;
}
function CardReader({ path }: { path: string }) {
  useCardCallMarksReader(7, path);
  return null;
}
async function mountReaders(body: boolean, card: boolean, path = 'r.go') {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DiffSourceProvider, { readOnly: false, commit: null } as ComponentProps<typeof DiffSourceProvider>, createElement(Readers, { body, card, path }))));
  });
}

async function mount(enabled: boolean, commit: string | null = null, path = 'a.go', status?: LspStatusResponse) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly: commit !== null, commit } as ComponentProps<typeof DiffSourceProvider>,
          createElement(Probe, { enabled, path, status }),
        ),
      ),
    );
  });
}
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  apiGet.mockReset();
  apiGet.mockImplementation(async (p) => (p.includes('lsp/status') ? lsp('ready') : res('pending')));
  qc = new QueryClient();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('callMarksRefetchInterval', () => {
  it('is 1.5s for pending only', () => {
    expect(callMarksRefetchInterval(res('pending'))).toBe(1500);
    expect(callMarksRefetchInterval(res('ready'))).toBe(false);
    expect(callMarksRefetchInterval(res('unavailable'))).toBe(false);
    expect(callMarksRefetchInterval(undefined)).toBe(false);
    expect(callMarksRefetchInterval(res('pending'), 1)).toBe(5000);
    expect(callMarksRefetchInterval(undefined, 3)).toBe(20_000);
    expect(callMarksRefetchInterval(undefined, 10)).toBe(60_000);
  });
});

describe('useCallMarks', () => {
  it('asks again every 1.5s while pending, and stops after ready', async () => {
    await mount(true);
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    await tick(1500);
    expect(callMarkCalls()).toBe(2);
    apiGet.mockImplementation(async (p) => (p.includes('lsp/status') ? lsp('ready') : res('ready')));
    await tick(1500);
    expect(callMarkCalls()).toBe(3);
    await tick(10_000);
    expect(callMarkCalls()).toBe(3);
  });

  it('does not ask again after unavailable', async () => {
    apiGet.mockImplementation(async (p) => (p.includes('lsp/status') ? lsp('ready') : res('unavailable')));
    await mount(true);
    await tick(10_000);
    expect(callMarkCalls()).toBe(1);
  });

  it('makes no request when disabled (far from the viewport) or for a commit', async () => {
    await mount(false);
    await tick(3000);
    expect(callMarkCalls()).toBe(0);
    await mount(true, 'c'.repeat(40));
    await tick(3000);
    expect(callMarkCalls()).toBe(0);
  });

  it('reads again, even for a file that was away, when a language server state changes', async () => {
    apiGet.mockImplementation(async () => res('unavailable'));
    await mount(true, null, 'a.go', lsp('starting'));
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    // The file goes away (disabled): the status changes meanwhile.
    await mount(false, null, 'a.go', lsp('starting'));
    await mount(false, null, 'a.go', lsp('ready'));
    await tick(3000);
    expect(callMarkCalls()).toBe(1); // no request for the file that is away
    await mount(true, null, 'a.go', lsp('ready'));
    await tick(0);
    expect(callMarkCalls()).toBe(2); // asked again when it comes back
  });

  it('does not treat the first status as a change', async () => {
    apiGet.mockImplementation(async () => res('unavailable'));
    await mount(true, null, 'a.go', undefined);
    await tick(0);
    await mount(true, null, 'a.go', lsp('ready'));
    await tick(0);
    expect(callMarkCalls()).toBe(1);
  });

  it('makes no request for a file the server reads no calls of', async () => {
    await mount(true, null, 'README.md');
    await mount(true, null, 'a.json');
    await tick(3000);
    expect(callMarkCalls()).toBe(0);
    for (const p of ['a.go', 'a.ts', 'a.tsx', 'a.mts', 'a.cts', 'a.js', 'a.jsx', 'a.mjs', 'a.cjs', 'a.rs']) {
      apiGet.mockClear();
      await mount(true, null, p);
      await tick(0);
      expect(callMarkCalls(), p).toBe(1);
    }
  });

  it('asks again after a failure, later each time, and keeps the old data', async () => {
    apiGet.mockImplementation(async () => {
      throw new Error('500');
    });
    await mount(true);
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    await tick(4900);
    expect(callMarkCalls()).toBe(1);
    await tick(200);
    expect(callMarkCalls()).toBe(2);
    await tick(9_000);
    expect(callMarkCalls()).toBe(2); // the second failure waits 10s
    await tick(1_100);
    expect(callMarkCalls()).toBe(3);
    apiGet.mockImplementation(async () => res('ready'));
    await tick(20_000);
    expect(callMarkCalls()).toBe(4);
    await tick(60_000);
    expect(callMarkCalls()).toBe(4);
  });

  it('counts failures in a row itself: a success resets the backoff (5 -> 10 -> 20 -> 40 -> 60s)', async () => {
    const fail = async () => {
      throw new Error('500');
    };
    apiGet.mockImplementation(fail);
    await mount(true, null, 'f.go');
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    let since = 0; // ms since the last read
    for (const [wait, total] of [[5000, 2], [10_000, 3], [20_000, 4], [40_000, 5], [60_000, 6]] as const) {
      await tick(wait - since - 100);
      expect(callMarkCalls()).toBe(total - 1);
      await tick(200);
      expect(callMarkCalls()).toBe(total);
      since = 100;
    }
    // failure -> success -> failure: back to 5s
    apiGet.mockImplementationOnce(async () => res('ready'));
    await tick(60_000);
    expect(callMarkCalls()).toBe(7);
    apiGet.mockImplementation(fail);
    await act(async () => void (await invalidateCallMarks(qc, 7)));
    expect(callMarkCalls()).toBe(8); // failed again
    await tick(4_900);
    expect(callMarkCalls()).toBe(8);
    await tick(200);
    expect(callMarkCalls()).toBe(9); // after 5s, not the 120s a lasting count would give
  });

  it('forgets the failure count when the file goes away', async () => {
    apiGet.mockImplementation(async () => {
      throw new Error('500');
    });
    await mount(true, null, 'h.go');
    await tick(0);
    await tick(5_100); // second failure: the next wait is 10s
    expect(callMarkCalls()).toBe(2);
    await mount(true, null, 'i.go'); // h.go's hook is gone
    await tick(0);
    apiGet.mockClear();
    await mount(true, null, 'h.go');
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    await tick(5_100);
    expect(callMarkCalls()).toBe(2); // 5s again, not 20s
  });

  it('a change of enabled, the worktree or preparing counts as a status change', async () => {
    apiGet.mockImplementation(async () => res('unavailable'));
    await mount(true, null, 'g.go', lsp('ready'));
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    await mount(true, null, 'g.go', { ...lsp('ready'), worktree_unassigned: true });
    await tick(0);
    expect(callMarkCalls()).toBe(2);
    const off = lsp('ready');
    off.languages.go.enabled = false;
    await mount(true, null, 'g.go', off);
    await tick(0);
    expect(callMarkCalls()).toBe(3);
  });

  it('a Viewed change leaves a file answered unavailable alone', async () => {
    apiGet.mockImplementation(async () => res('unavailable'));
    await mount(true);
    await tick(0);
    await act(async () => void (await invalidateCallMarks(qc, 7)));
    expect(callMarkCalls()).toBe(1);
    await act(async () => void (await invalidateCallMarks(qc, 7, true)));
    expect(callMarkCalls()).toBe(2);
  });

  it('is read again by a Viewed change (invalidateCallMarks), for every file', async () => {
    apiGet.mockImplementation(async (p) => (p.includes('lsp/status') ? lsp('ready') : res('ready')));
    await mount(true);
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    await act(async () => void (await invalidateCallMarks(qc, 7)));
    expect(callMarkCalls()).toBe(2);
  });
});

// docs/design.md §10 「カードの中の呼び出しの印」: a body and its peek cards read one query.
describe('useCallMarks with several readers', () => {
  const fail = async () => {
    throw new Error('500');
  };

  it('a reader that comes to a failed query asks at once, unless it is a card (retryOnMount: false)', async () => {
    apiGet.mockImplementation(fail);
    await mountReaders(true, false);
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    await mountReaders(true, true); // a card opens while the file is in error
    await tick(0);
    expect(callMarkCalls()).toBe(1); // the card did not ask
    await tick(5_100);
    expect(callMarkCalls()).toBe(2); // the body's own timer still does
  });

  it('a body that comes back to a failed query still asks at once (its default is unchanged)', async () => {
    apiGet.mockImplementation(fail);
    await mountReaders(false, true);
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    await mountReaders(true, true);
    await tick(0);
    expect(callMarkCalls()).toBe(2);
  });

  it.each([
    ['pending', 'pending'],
    ['ready', 'ready'],
  ] as const)('a card that mounts on a %s answer that then failed does not ask at once (the data is invalidated)', async (_n, first) => {
    apiGet.mockImplementation(async () => res(first));
    await mountReaders(true, false);
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    apiGet.mockImplementation(fail);
    // pending asks again by itself; ready is invalidated by a Viewed change. Both end in an error with data, invalidated.
    if (first === 'ready') await act(async () => void (await invalidateCallMarks(qc, 7)));
    else await tick(1_600);
    expect(callMarkCalls()).toBe(2);
    expect(qc.getQueryState(['session', 7, 'callMarks', 'r.go'])).toMatchObject({ status: 'error' });
    await mountReaders(true, true);
    await tick(0);
    expect(callMarkCalls()).toBe(2);
  });

  it('an invalidated query that is not in error is read when a card mounts', async () => {
    apiGet.mockImplementation(async () => res('ready'));
    await mountReaders(false, false);
    await mountReaders(true, false);
    await tick(0);
    await mountReaders(false, false);
    await act(async () => void (await invalidateCallMarks(qc, 7))); // nobody observes: only marked stale
    await mountReaders(false, true);
    await tick(0);
    expect(callMarkCalls()).toBe(2);
  });

  it('keeps the failure count while a reader is left, forgets it when the last one goes', async () => {
    apiGet.mockImplementation(fail);
    await mountReaders(true, true);
    await tick(0);
    await tick(5_100); // second failure: the next wait is 10s
    expect(callMarkCalls()).toBe(2);
    await mountReaders(true, false); // the card goes away: the count stays
    await tick(9_000);
    expect(callMarkCalls()).toBe(2);
    await tick(1_100);
    expect(callMarkCalls()).toBe(3); // 10s after the second, as counted
    await mountReaders(true, true); // a card opens again (it asks nothing)
    await tick(0);
    expect(callMarkCalls()).toBe(3);
    await mountReaders(false, true); // the body goes away first, the card remains: the count stays
    await tick(0);
    expect(callMarkCalls()).toBe(3);
    await tick(5_100);
    expect(callMarkCalls()).toBe(3); // the wait did not fall back to 5s (the third failure waits 20s)
    await mountReaders(false, false); // the last one goes
    await tick(0);
    apiGet.mockClear();
    await mountReaders(true, false);
    await tick(0);
    expect(callMarkCalls()).toBe(1);
    await tick(5_100);
    expect(callMarkCalls()).toBe(2); // 5s again, not 40s
  });
});

