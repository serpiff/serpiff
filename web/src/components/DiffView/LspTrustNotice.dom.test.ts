// @vitest-environment happy-dom
//
// `LspTrustPopover`'s focus hand-offs and live region (Issue #278): Trust
// moves focus to × (the pressed button is about to disable and vanish), an
// error hands it back to Trust unless the reader moved it, and the status
// lines sit in `aria-live` regions that stay mounted across state changes.
// Same raw `createRoot` setup as `NoticesOverflowChip.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LspTrustNoticeLanguage } from '../../lib/lspTrustNotice';
import { useAppStore } from '../../store';
import { LspTrustNoticeRow } from './LspTrustNotice';

// The real `runLspTrust` POSTs; here it only records `posting`, and each test
// drives the later transitions through the store itself.
const trustCalls: string[][] = [];
vi.mock('../../lib/lspTrust', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/lspTrust')>()),
  runLspTrust: vi.fn(async (_qc: unknown, sessionId: number, languageIds: readonly string[]) => {
    trustCalls.push([...languageIds]);
    useAppStore.getState().setLspTrustState(sessionId, { status: 'posting', languageIds });
  }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = 7;
const RUST: LspTrustNoticeLanguage = { id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'untrusted' };
const KOTLIN: LspTrustNoticeLanguage = { id: 'kotlin', name: 'Kotlin', server: 'kotlin-lsp', state: 'untrusted' };

let container: HTMLDivElement | null = null;
let root: Root | null = null;
const extras: HTMLElement[] = [];

beforeEach(() => {
  trustCalls.length = 0;
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  for (const el of extras.splice(0)) el.remove();
  act(() => useAppStore.getState().setLspTrustState(SESSION, undefined));
});

function row(languages: LspTrustNoticeLanguage[]) {
  return createElement(
    QueryClientProvider,
    { client: new QueryClient() },
    createElement(LspTrustNoticeRow, {
      languages,
      sessionId: SESSION,
      headSha: 'abcdef0123',
      author: 'mika-dev',
      onKeepOff: () => {},
      tone: 'warn',
      listCloseRef: createRef<HTMLButtonElement>(),
    }),
  );
}

function open(languages: LspTrustNoticeLanguage[]) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(row(languages)));
  act(() => (container!.querySelector('button[aria-label="Turn on…"]') as HTMLButtonElement).click());
}

const dialog = () => container!.querySelector('[role="dialog"]') as HTMLElement;
const closeButton = () => dialog().querySelector('button[aria-label="Close"]') as HTMLButtonElement;
const trustButton = () =>
  [...dialog().querySelectorAll('button')].find((b) => b.textContent === 'Trust this PR') as HTMLButtonElement;
const liveRegions = () => [...dialog().querySelectorAll('[aria-live="polite"]')] as HTMLElement[];

function expectSame(now: HTMLElement[], before: HTMLElement[]) {
  expect(now).toHaveLength(before.length);
  now.forEach((el, i) => expect(el).toBe(before[i]));
}

function setTrust(state: Parameters<ReturnType<typeof useAppStore.getState>['setLspTrustState']>[1]) {
  act(() => useAppStore.getState().setLspTrustState(SESSION, state));
}

describe('LspTrustPopover focus', () => {
  for (const [label, languages] of [
    ['one language', [RUST]],
    ['two languages', [RUST, KOTLIN]],
  ] as const) {
    it(`moves focus to × when Trust this PR is pressed (${label})`, () => {
      open([...languages]);
      trustButton().focus();
      act(() => trustButton().click());
      expect(trustCalls).toEqual([languages.map((l) => l.id)]);
      expect(document.activeElement).toBe(closeButton());
    });

    it(`hands focus back to Trust on error (${label})`, () => {
      open([...languages]);
      act(() => trustButton().click());
      expect(trustButton().disabled).toBe(true);
      setTrust({ status: 'error', languageIds: languages.map((l) => l.id), message: 'nope' });
      expect(trustButton().disabled).toBe(false);
      expect(document.activeElement).toBe(trustButton());
    });
  }

  it('leaves focus alone on error when the reader moved it off ×', () => {
    open([RUST]);
    act(() => trustButton().click());
    const other = document.createElement('button');
    document.body.appendChild(other);
    extras.push(other);
    other.focus();
    setTrust({ status: 'error', languageIds: ['rust'], message: 'nope' });
    expect(document.activeElement).toBe(other);
  });

  it('leaves focus on × for an error when Trust was not pressed here (opened while posting)', () => {
    setTrust({ status: 'posting', languageIds: ['rust'] });
    open([RUST]);
    closeButton().focus();
    setTrust({ status: 'error', languageIds: ['rust'], message: 'nope' });
    expect(document.activeElement).toBe(closeButton());
  });

  it('hands focus back to Trust when error arrives without a posting render in between', () => {
    open([RUST]);
    // Trust and the error land in one batch: no `posting` render in between.
    act(() => {
      trustButton().click();
      useAppStore.getState().setLspTrustState(SESSION, { status: 'error', languageIds: ['rust'], message: 'nope' });
    });
    expect(document.activeElement).toBe(trustButton());
  });

  it('does not move focus when a started trust returns to idle because every language failed', () => {
    open([RUST]);
    act(() => trustButton().click());
    setTrust({ status: 'started', languageIds: ['rust'] });
    act(() => root!.render(row([{ ...RUST, state: 'failed' }])));
    expect(document.activeElement).toBe(closeButton());
  });
});

describe('LspTrustPopover live regions', () => {
  for (const [label, languages] of [
    ['one language', [RUST]],
    ['two languages', [RUST, KOTLIN]],
  ] as const) {
    it(`keeps the same live elements while the status changes (${label})`, () => {
      open([...languages]);
      const ids = languages.map((l) => l.id);
      const before = liveRegions();
      expect(before).toHaveLength(2);
      const [headingLive, bodyLive] = before;
      expect(bodyLive.textContent).toBe('');

      setTrust({ status: 'posting', languageIds: ids });
      setTrust({ status: 'error', languageIds: ids, message: 'Server said no' });
      expectSame(liveRegions(), before);
      expect(bodyLive.textContent).toContain('Server said no');

      setTrust({ status: 'started', languageIds: ids });
      act(() => root!.render(row(languages.map((l) => ({ ...l, state: 'starting' as const })))));
      expectSame(liveRegions(), before);
      expect(headingLive.textContent).toContain('Starting');
      expect(bodyLive.textContent).toContain('Hover and Calls will appear');
      expect(bodyLive.textContent).not.toContain('Server said no');

      act(() => root!.render(row(languages.map((l) => ({ ...l, state: 'ready' as const })))));
      expectSame(liveRegions(), before);
      expect(headingLive.textContent).toContain('ready');
      expect(bodyLive.textContent).toContain('features are ready.');
    });
  }
});

describe('LspTrustPopover in Japanese', () => {
  beforeEach(() => useAppStore.setState({ language: 'ja' }));
  afterEach(() => useAppStore.setState({ language: 'en' }));

  it('words the heading, the labels and the buttons', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(row([RUST])));
    act(() => (container!.querySelector('button[aria-label="オンにする…"]') as HTMLButtonElement).click());
    expect(dialog().getAttribute('aria-label')).toBe('Rustの信頼');
    expect(dialog().textContent).toContain('Rustの機能はこのPRでオフです');
    expect(dialog().querySelector('button[aria-label="閉じる"]')).not.toBeNull();
    expect(dialog().textContent).toContain('作成者mika-dev');
    expect([...dialog().querySelectorAll('button')].map((b) => b.textContent)).toContain('このPRを信頼');
  });
});
