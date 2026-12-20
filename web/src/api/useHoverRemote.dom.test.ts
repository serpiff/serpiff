// @vitest-environment happy-dom
//
// `useHover` over a remote connection (docs/design.md §96): the outward listener serves the language server, so a hover asks like it does locally.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useHover } from './queries';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function Probe() {
  useHover(1, 'a.ts', 3, 2, true);
  return null;
}

async function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe)));
  });
  await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
}

beforeEach(() => {
  apiGet.mockReset().mockResolvedValue({ contents: '' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe('useHover', () => {
  it('asks lsp/hover on a local page', async () => {
    await mount();
    expect(apiGet.mock.calls.map((c) => c[0]).some((p) => p.includes('/lsp/hover'))).toBe(true);
  });

  it('asks lsp/hover on a .ts.net host too', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    await mount();
    expect(apiGet.mock.calls.map((c) => c[0]).some((p) => p.includes('/lsp/hover'))).toBe(true);
  });
});
