// @vitest-environment happy-dom
//
// The `Files` range's tree follows the file that is open (docs/design.md §103): one opened from outside (a note's jump) has its parents opened.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { DevelopFilesTree } from './DevelopFilesTree';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 300 });

const BASE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
let container: HTMLDivElement;
let root: Root;
const wait = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

beforeEach(async () => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => (url.endsWith('/tree-files') ? { paths: ['README.md', 'web/src/a.ts', 'web/src/b.ts', 'docs/x.md'], submodules: [], truncated: false } : []));
  useAppStore.setState({ developFiles: {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(DiffSourceProvider, { readOnly: true, commit: null, snapshot: { base: BASE, tree: TREE } } as never, createElement(DevelopFilesTree, { sessionId: 1 })),
      ),
    );
  });
  await wait();
  await wait();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const fileRow = (name: string) => [...container.querySelectorAll<HTMLElement>('button[aria-current], button[title]')].find((b) => b.title.endsWith(name));

describe('the Files tree', () => {
  it('opens the parents of a file opened from outside, and marks it as the current one', async () => {
    expect(fileRow('web/src/a.ts')).toBeUndefined();
    await act(async () => useAppStore.getState().setDevelopFilesPath(1, 'web/src/a.ts', 3, 3));
    await wait();
    expect(fileRow('web/src/a.ts')?.getAttribute('aria-current')).toBe('true');
    expect(fileRow('web/src/b.ts')).toBeDefined();
    // Another file elsewhere opens its own parents too, and the first stay open.
    await act(async () => useAppStore.getState().setDevelopFilesPath(1, 'docs/x.md', 1, 1));
    await wait();
    expect(fileRow('docs/x.md')?.getAttribute('aria-current')).toBe('true');
    expect(fileRow('web/src/b.ts')).toBeDefined();
  });
});
