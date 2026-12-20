// @vitest-environment happy-dom
//
// The SSE `polled` event (docs/design.md §38): the time goes to the store only (the session query is
// left alone), never backwards, and is dropped when the stream (re)connects.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SESSION_INFO } from '../../.storybook/fixtures';
import { useAppStore } from '../store';
import { sessionEventsStatus, useSessionEvents } from './events';
import { keys } from './queries';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CLOSED = 2;
  readyState = 0;
  listeners = new Map<string, (e: unknown) => void>();
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, fn);
  }
  close() {}
}

const ID = SESSION_INFO.id;
function Harness() {
  useSessionEvents(ID);
  return null;
}

let qc: QueryClient;
let root: Root;
let container: HTMLDivElement;
let source: FakeEventSource;
const polled = (at: string) =>
  act(async () => source.listeners.get('polled')!({ data: JSON.stringify({ type: 'polled', session_id: ID, at }) }));

beforeEach(async () => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({ polledAt: {} });
  qc = new QueryClient();
  qc.setQueryData(keys.session(ID), SESSION_INFO);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
  source = FakeEventSource.instances[0]!;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('the polled event', () => {
  it('goes to the store and leaves the session query untouched', async () => {
    const before = qc.getQueryState(keys.session(ID));
    await polled('2026-10-13T00:01:00Z');
    expect(useAppStore.getState().polledAt[ID]).toBe('2026-10-13T00:01:00Z');
    const after = qc.getQueryState(keys.session(ID));
    expect(after?.dataUpdatedAt).toBe(before?.dataUpdatedAt);
    expect(after?.isInvalidated).toBe(false);
    expect(qc.getQueryData(keys.session(ID))).toBe(SESSION_INFO);
  });

  it('never moves the time backwards', async () => {
    await polled('2026-10-13T00:02:00Z');
    await polled('2026-10-13T00:01:00Z');
    expect(useAppStore.getState().polledAt[ID]).toBe('2026-10-13T00:02:00Z');
  });

  it('is dropped when the stream (re)connects, since the server may have restarted', async () => {
    await polled('2026-10-13T00:02:00Z');
    await act(async () => source.listeners.get('open')!({}));
    expect(useAppStore.getState().polledAt[ID]).toBeUndefined();
  });
});

describe('sessionEventsStatus (read outside React, §107)', () => {
  it('follows connecting -> open -> error -> closed, and is idle once the subscription ends', async () => {
    expect(sessionEventsStatus()).toBe('connecting');
    await act(async () => source.listeners.get('open')!({}));
    expect(sessionEventsStatus()).toBe('open');
    await act(async () => source.listeners.get('error')!({}));
    expect(sessionEventsStatus()).toBe('error');
    source.readyState = 2;
    await act(async () => source.listeners.get('error')!({}));
    expect(sessionEventsStatus()).toBe('closed');
    act(() => root.unmount());
    expect(sessionEventsStatus()).toBe('idle');
    root = createRoot(container);
  });
});
