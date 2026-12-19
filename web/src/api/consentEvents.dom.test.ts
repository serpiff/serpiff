// @vitest-environment happy-dom
//
// An SSE stream the server refused (403 `consent_required`; `EventSource` cannot read the status)
// ends for good: the page reads the consent state again (docs/design.md §22 「止め方」).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { consentKey } from './consent';
import { useSessionEvents } from './events';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static CLOSED = 2;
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

function Harness() {
  useSessionEvents(1);
  return null;
}

async function setup() {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  const qc = new QueryClient();
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
  return { invalidate, root, container, source: FakeEventSource.instances[0]! };
}

const consentInvalidations = (invalidate: { mock: { calls: unknown[][] } }) =>
  invalidate.mock.calls.filter(([f]) => JSON.stringify((f as { queryKey?: unknown }).queryKey) === JSON.stringify(consentKey)).length;

afterEach(() => vi.unstubAllGlobals());

describe('the session event stream and consent', () => {
  it('reads the consent state again when the browser gave up on the stream', async () => {
    const { invalidate, root, container, source } = await setup();
    source.readyState = FakeEventSource.CLOSED;
    await act(async () => source.listeners.get('error')!({}));
    expect(consentInvalidations(invalidate)).toBe(1);
    act(() => root.unmount());
    container.remove();
  });

  it('leaves a drop it is still retrying alone', async () => {
    const { invalidate, root, container, source } = await setup();
    source.readyState = 0;
    await act(async () => source.listeners.get('error')!({}));
    expect(consentInvalidations(invalidate)).toBe(0);
    act(() => root.unmount());
    container.remove();
  });
});
