// @vitest-environment happy-dom
//
// The peek card's body (`useBodyRows`, docs/design.md §10): a declaration outside the diff is cut from the file's source, which is
// read while the OS says offline too (the app-wide `networkMode: 'always'`, §108); with `'online'` it would stay `paused` on `loading`.

import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OFFLINE_TEST_DEFAULT_OPTIONS } from '../../api/queryDefaults';
import type { DeclRef } from '../../api/types';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { useBodyRows } from './cardData';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DECL = { path: 'src/lib.ts', key: 'f', name: 'f', kind: 'function', start_line: 2, end_line: 3, in_diff: false, in_repo: true } as unknown as DeclRef;

let container: HTMLDivElement;
let root: Root;
const seen: { status?: string; rows?: number } = {};

function Body() {
  const body = useBodyRows(1, DECL);
  useEffect(() => {
    seen.status = body.status;
    seen.rows = body.rows?.length;
  }, [body.status, body.rows]);
  return null;
}

beforeEach(() => {
  apiGet.mockReset();
  seen.status = undefined;
  seen.rows = undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  // Unmount first: going back online with the tree mounted would refetch outside the test.
  // `finally`: a throwing unmount must not leave the next tests offline.
  try {
    act(() => root.unmount());
  } finally {
    onlineManager.setOnline(true);
    container.remove();
  }
});

describe('useBodyRows while the OS says offline', () => {
  it('reads the source of a declaration outside the diff', async () => {
    onlineManager.setOnline(false);
    apiGet.mockImplementation(async (url) => {
      if (url === '/api/sessions/1/source/src/lib.ts') return { path: 'src/lib.ts', text: 'a\nb\nc\nd\n', decls: null, unavailable: null };
      throw new Error(`unexpected ${url}`);
    });
    const qc = new QueryClient({ defaultOptions: OFFLINE_TEST_DEFAULT_OPTIONS });
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: qc }, createElement(DiffSourceProvider, { readOnly: false, commit: null } as ComponentProps<typeof DiffSourceProvider>, createElement(Body))),
      );
    });
    for (let i = 0; i < 3; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(apiGet).toHaveBeenCalledWith('/api/sessions/1/source/src/lib.ts');
    expect(seen.status).toBe('ready');
    expect(seen.rows).toBeGreaterThan(0);
  });
});
