// @vitest-environment happy-dom
//
// `/` (Issue #1557, docs/design.md §13「ファイル名の絞り込み」): shows the Files panel (opening the sidebar, replacing another open panel;
// the Develop screen's right panel in Develop) and puts the cursor in its filter box with the text selected. It stands down like
// the other single keys: typing in a field, a modifier, a dialog, the narrow screen (§92).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KeyboardNav } from './App';
import { keys } from './api/queries';
import type { FileEntry } from './api/types';
import { FileTree } from './components/FileTree/FileTree';
import { SearchProvider } from './components/Search/SearchContext';
import { useAppStore } from './store';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (path: string): FileEntry => ({
  path,
  kind: { type: 'modified' },
  added: 1,
  removed: 0,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
});
const FILES = [entry('a.go'), entry('b.go')];

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  apiGet.mockReset().mockImplementation(async (path) => (path === '/api/sessions/1/files' ? FILES : new Promise(() => {})));
  useAppStore.setState({
    appMode: 'review',
    selectedSessionId: 1,
    windowWidth: 1600,
    sidebarPanel: 'files',
    sidebarLastPanel: 'files',
    developPanel: null,
    filesFilter: '',
    filesFilterFocus: null,
    reviewRequestsOpen: false,
    selection: useAppStore.getInitialState().selection,
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.files(1), FILES);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(KeyboardNav, { sessionId: 1 }),
        createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileTree, { sessionId: 1 })),
      ),
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const input = () => container.querySelector<HTMLInputElement>('input')!;
function press(init: KeyboardEventInit, target: EventTarget = window) {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
}
function type(value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    set.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('/ shows the filter box', () => {
  it('focuses the box and selects what is in it, with the Files panel already open', () => {
    type('main');
    expect(document.activeElement).not.toBe(input());
    const e = press({ key: '/' });
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe(0);
    expect(input().selectionEnd).toBe(4);
    expect(useAppStore.getState().sidebarPanel).toBe('files');
    expect(useAppStore.getState().filesFilterFocus).toBeNull();
  });

  it('switches another open panel to Files', () => {
    useAppStore.setState({ sidebarPanel: 'calls', sidebarLastPanel: 'calls' });
    press({ key: '/' });
    expect(useAppStore.getState().sidebarPanel).toBe('files');
    expect(useAppStore.getState().sidebarLastPanel).toBe('files');
    expect(document.activeElement).toBe(input());
  });

  it('opens the sidebar `b` closed, on Files', () => {
    useAppStore.setState({ sidebarPanel: null, sidebarLastPanel: 'calls' });
    press({ key: '/' });
    expect(useAppStore.getState().sidebarPanel).toBe('files');
    expect(document.activeElement).toBe(input());
  });

  it('in Develop, shows the right panel\'s Files', () => {
    useAppStore.setState({ appMode: 'develop', developPanel: 'reviewers' });
    press({ key: '/' });
    expect(useAppStore.getState().developPanel).toBe('files');
    expect(useAppStore.getState().sidebarPanel).toBe('files');
    expect(document.activeElement).toBe(input());
    useAppStore.setState({ appMode: 'review' });
  });

  it('is not typed into the box', () => {
    press({ key: '/' });
    expect(press({ key: '/' }, input()).defaultPrevented).toBe(false);
  });
});

describe('/ stands down', () => {
  const unchanged = () => {
    expect(useAppStore.getState().sidebarPanel).toBe('calls');
    expect(useAppStore.getState().filesFilterFocus).toBeNull();
    expect(document.activeElement).not.toBe(input());
  };
  beforeEach(() => useAppStore.setState({ sidebarPanel: 'calls', sidebarLastPanel: 'calls' }));

  it('while typing in a field', () => {
    const other = document.createElement('input');
    document.body.appendChild(other);
    press({ key: '/' }, other);
    other.remove();
    unchanged();
  });

  it('with a modifier', () => {
    press({ key: '/', metaKey: true });
    press({ key: '/', ctrlKey: true });
    press({ key: '/', altKey: true });
    unchanged();
  });

  it('while a dialog is open', () => {
    act(() => useAppStore.getState().setReviewRequestsOpen(true));
    press({ key: '/' });
    unchanged();
  });

  it('on the narrow screen, which has no sidebar to open', () => {
    useAppStore.setState({ windowWidth: 500 });
    const e = press({ key: '/' });
    expect(e.defaultPrevented).toBe(false);
    unchanged();
  });
});
