// @vitest-environment happy-dom
//
// A Cmd+click / Option+click over a remote connection (docs/design.md §96): the language server is served there too, so it asks `token-kind` and goes on as locally.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { beginIdentifierClick, type IdentifierClick } from './identifierClick';
import { useAppStore } from '../store';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

const click = (): IdentifierClick => ({
  surface: 'diff',
  sessionId: 1,
  path: 'a.ts',
  line: 3,
  side: 'right',
  ident: { start: 0, end: 3, charStart: 0, charEnd: 3, text: 'foo' } as IdentifierClick['ident'],
  commit: null,
  point: { x: 1, y: 1 },
  cellEl: document.createElement('div'),
});

afterEach(() => {
  vi.unstubAllGlobals();
  apiGet.mockReset();
  useAppStore.setState({ pendingMark: null });
});

describe('beginIdentifierClick', () => {
  it('asks token-kind and goes on locally', async () => {
    apiGet.mockResolvedValue({ kind: 'identifier' });
    const proceed = vi.fn();
    beginIdentifierClick(click(), () => true, proceed);
    await vi.waitFor(() => expect(proceed).toHaveBeenCalled());
    expect(apiGet.mock.calls[0][0]).toContain('/token-kind');
  });

  it('asks token-kind and goes on on a .ts.net host too', async () => {
    apiGet.mockResolvedValue({ kind: 'identifier' });
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    const proceed = vi.fn();
    beginIdentifierClick(click(), () => true, proceed);
    await vi.waitFor(() => expect(proceed).toHaveBeenCalled());
    expect(apiGet.mock.calls[0][0]).toContain('/token-kind');
  });
});
