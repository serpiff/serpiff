// @vitest-environment happy-dom
//
// `StorybookPanel`'s focus hand-offs and live region (Issue #604): Trust moves
// focus to the dock's close button (the pressed button vanishes with the
// notice), a failed trust hands it back unless the reader moved it, and the
// Base / Head states sit in one `aria-live` row that stays mounted across the
// notice -> sides swap. Same raw `createRoot` setup as `LspTrustNotice.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { StorybookResponse } from '../../api/types';
import { useAppStore } from '../../store';
import { StorybookPanel } from './StorybookPanel';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = 7;
const PATH = 'web/src/Button.stories.tsx';

function response(over: Partial<StorybookResponse> = {}): StorybookResponse {
  return { base: { state: 'idle' }, head: { state: 'idle' }, stories: [], trusted: false, ...over };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let qc: QueryClient;
let server: StorybookResponse;
let trustResult: { resolve: (r: Response) => void } | null;
let trustMode: 'pending' | 'fail';
let holdGet: ((release: () => void) => void) | null;
const extras: HTMLElement[] = [];

beforeEach(() => {
  server = response();
  trustResult = null;
  trustMode = 'pending';
  holdGet = null;
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/lsp/trust')) {
        if (trustMode === 'fail') {
          return Promise.resolve(new Response('', { status: 500, statusText: 'Trust blew up' }));
        }
        return new Promise<Response>((resolve) => {
          trustResult = { resolve };
        });
      }
      const res = new Response(JSON.stringify(server), { status: 200 });
      if (holdGet) return new Promise<Response>((resolve) => holdGet!(() => resolve(res)));
      return Promise.resolve(res);
    }),
  );
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  qc?.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const el of extras.splice(0)) el.remove();
});

function extraButton(label: string) {
  const b = document.createElement('button');
  b.textContent = label;
  document.body.appendChild(b);
  extras.push(b);
  return b;
}

function open() {
  const closeButton = extraButton('Close');
  const closeButtonRef = createRef<HTMLButtonElement>();
  closeButtonRef.current = closeButton;
  qc = new QueryClient();
  qc.setQueryData(keys.storybook(SESSION, PATH), server);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(StorybookPanel, { sessionId: SESSION, path: PATH, baseSha: 'a', headSha: 'b', closeButtonRef }),
      ),
    ),
  );
  return closeButton;
}

const trustButton = () =>
  [...container!.querySelectorAll('button')].find((b) => b.textContent === 'Trust this session') as HTMLButtonElement;
const live = () => container!.querySelector('[aria-live="polite"]') as HTMLElement;

async function flush() {
  // Lets the stubbed fetch, the mutation and the refetch settle.
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(30);
    else await new Promise((r) => setTimeout(r, 30));
  });
}

async function press() {
  await act(async () => trustButton().click());
  await flush();
}

async function failTrust() {
  await act(async () => trustResult!.resolve(new Response('', { status: 500, statusText: 'Trust blew up' })));
  await flush();
}

describe('StorybookPanel trust focus (Issue #604)', () => {
  it('moves focus to the close button when Trust is pressed', async () => {
    const closeButton = open();
    trustButton().focus();
    await press();
    expect(document.activeElement).toBe(closeButton);
  });

  it('returns focus to Trust when the trust POST fails', async () => {
    const closeButton = open();
    await press();
    expect(document.activeElement).toBe(closeButton);
    await failTrust();
    expect(document.activeElement).toBe(trustButton());
  });

  it('returns focus to Trust after each of two instantly failing attempts', async () => {
    const closeButton = open();
    trustMode = 'fail';
    await press();
    expect(document.activeElement).toBe(trustButton());
    const first = live().firstElementChild;
    expect(live().textContent).toContain('Trust blew up');
    closeButton.focus();
    await press();
    expect(document.activeElement).toBe(trustButton());
    expect(live().firstElementChild).not.toBe(first);
    expect(live().textContent).toBe(first!.textContent);
  });

  it('keeps focus on the close button after a successful trust, before and after the refetch', async () => {
    const closeButton = open();
    let release: (() => void) | null = null;
    holdGet = (r) => {
      release = r;
    };
    server = response({ trusted: true, base: { state: 'ready' }, head: { state: 'ready' } });
    await press();
    await act(async () => trustResult!.resolve(new Response(null, { status: 204 })));
    await flush();
    expect(trustButton()).toBeTruthy();
    expect(trustButton().disabled).toBe(false);
    expect(document.activeElement).toBe(closeButton);
    await act(async () => release!());
    await flush();
    expect(trustButton()).toBeUndefined();
    expect(document.activeElement).toBe(closeButton);
  });

  it('leaves focus alone when the reader moved it before the failure', async () => {
    open();
    await press();
    const elsewhere = extraButton('Elsewhere');
    elsewhere.focus();
    await failTrust();
    expect(trustButton()).toBeTruthy();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('puts the error text in the live region on failure', async () => {
    open();
    expect(live().textContent).toBe('');
    await press();
    await failTrust();
    expect(live().textContent).toContain('Trust blew up');
  });
});

describe('StorybookPanel live region (Issue #604)', () => {
  it('stays the same element across the notice -> sides swap and ignores elapsed seconds', async () => {
    // Fake from the start so the status query's poll timer is fake too.
    vi.useFakeTimers();
    open();
    const before = live();
    expect(before.textContent).toBe('');

    server = response({ trusted: true, base: { state: 'queued' }, head: { state: 'queued' } });
    await press();
    await act(async () => trustResult!.resolve(new Response(null, { status: 204 })));
    await flush();
    expect(trustButton()).toBeUndefined();
    expect(live()).toBe(before);
    expect(live().textContent).toBe('Base: Queued, Head: Queued');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(live().textContent).toBe('Base: Queued, Head: Queued');
    expect(live().textContent).not.toMatch(/\d+s/);

    // The next poll (every second while a side is in progress) picks it up.
    server = response({ trusted: true, base: { state: 'building' }, head: { state: 'queued' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(live()).toBe(before);
    expect(live().textContent).toBe('Base: Building…, Head: Queued');
  });
});

describe('StorybookPanel in Japanese', () => {
  beforeEach(() => useAppStore.setState({ language: 'ja' }));
  afterEach(() => useAppStore.setState({ language: 'en' }));

  it('words the trust notice', () => {
    open();
    expect(container!.textContent).toContain('PRのコードをビルドして実行します（インストールとStorybookのビルド）');
    expect([...container!.querySelectorAll('button')].map((b) => b.textContent)).toContain('このセッションを信頼');
  });

  it('words the sides, their states and the empty message', () => {
    server = response({ trusted: true, base: { state: 'absent', reason: 'no_storybook_project' }, head: { state: 'ready' } });
    open();
    expect(container!.textContent).toContain('Base');
    expect(container!.textContent).toContain('ここにStorybookはありません');
    expect(container!.textContent).toContain('準備完了');
    expect(container!.textContent).toContain('このファイルを対象とするStorybookのプロジェクト（.storybook/main.*）がありません');
    expect(container!.textContent).toContain('このファイルのストーリーは見つかりませんでした');
    expect(live().textContent).toBe('Base：ここにStorybookはありません、Head：準備完了');
  });
});
