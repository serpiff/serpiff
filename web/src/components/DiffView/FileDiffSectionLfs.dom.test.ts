// @vitest-environment happy-dom
//
// An LFS image whose `<img>` fails to load falls back to the pointer's text
// diff, and stays that way across an unmount / remount (virtualization) until
// Retry or a head change (docs/design.md §2 "画像" LFS section, Issue #148).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileDiff, FileEntry } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FileDiffSection } from './FileDiffSection';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'assets/logo.png';
const ENTRY: FileEntry = {
  path: PATH,
  kind: { type: 'modified' },
  added: 0,
  removed: 0,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
  image: { base_bytes: 10, head_bytes: 12, too_large: false, lfs: true },
};

function diff(head: string): FileDiff {
  return {
    rows: [],
    added: 0,
    removed: 0,
    binary: true,
    too_large: false,
    head_sha: head,
    decls: null,
    decls_unavailable: null,
    image: ENTRY.image,
  };
}

let head = 'h1';
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  const scrollElRef = createRef<HTMLDivElement>();
  const contentRef = createRef<HTMLDivElement>();
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(
            SearchCurrentNavContext.Provider,
            { value: EMPTY_SEARCH_NAV },
            createElement(
              DiffSourceProvider,
              { readOnly: false, commit: null } as never,
              createElement(FileDiffSection, {
                sessionId: 1,
                entry: ENTRY,
                scrollElRef,
                contentRef,
                isPullRequest: false,
                commentsHeld: false,
                sessionHeadSha: head,
                repo: null,
                baseSha: 'm',
              }),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
}

async function unmount() {
  await act(async () => root.render(createElement('div')));
}

const imgs = () => [...container.querySelectorAll('img')];

async function failImages() {
  await act(async () => {
    for (const img of imgs()) img.dispatchEvent(new Event('error'));
  });
  await settle();
}

beforeEach(() => {
  head = 'h1';
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.includes('/diff/')) return diff(head);
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // `isSelected` makes the section fetch its diff without an IntersectionObserver.
  useAppStore.setState({
    lfsFallback: {},
    lfsRetry: {},
    selection: {
      path: PATH,
      decl: null,
      scroll: false,
      unfold: false,
      anchor: null,
      flash: false,
      nonce: 1,
    },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('FileDiffSection LFS fallback (#148)', () => {
  it('shows the images until one fails, then the note and the text diff', async () => {
    await mount();
    expect(imgs().length).toBeGreaterThan(0);
    await failImages();
    expect(imgs()).toHaveLength(0);
    expect(container.textContent).toContain('LFS object could not be loaded');
    expect(useAppStore.getState().lfsFallback).toEqual({ [PATH]: 'h1' });
  });

  it('stays on the text diff after an unmount / remount', async () => {
    await mount();
    await failImages();
    await unmount();
    await mount();
    expect(imgs()).toHaveLength(0);
    expect(container.textContent).toContain('LFS object could not be loaded');
  });

  it('Retry shows the images again with a fresh `:1` URL', async () => {
    await mount();
    const firstUrl = imgs()[0]?.getAttribute('src');
    await failImages();
    const retry = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Retry');
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    await settle();
    expect(imgs().length).toBeGreaterThan(0);
    expect(imgs()[0]?.getAttribute('src')).toContain('v=h1%3A1');
    expect(imgs()[0]?.getAttribute('src')).not.toBe(firstUrl);
    // A remount keeps the counter (no fall back to the failed URL).
    await unmount();
    await mount();
    expect(imgs()[0]?.getAttribute('src')).toContain('v=h1%3A1');
  });

  it('tries again when head moves (a failure at the old head counts as none)', async () => {
    await mount();
    await failImages();
    expect(imgs()).toHaveLength(0);
    head = 'h2';
    await act(async () => {
      await qc.invalidateQueries();
    });
    await settle();
    expect(imgs().length).toBeGreaterThan(0);
    expect(imgs()[0]?.getAttribute('src')).toContain('v=h2');
  });
});
