// @vitest-environment happy-dom
//
// `useFocusAfterRemoval`: the focus goes back to the list's root once the data has changed and nothing runs any
// more, whichever of the two arrives first, and only when the pressed element is gone and the focus is on <body>.

import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useFocusAfterRemoval } from './useFocusAfterRemoval';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let api: ReturnType<typeof useFocusAfterRemoval>;
const NONE: ReadonlySet<string> = new Set();
const RUNNING: ReadonlySet<string> = new Set(['a']);

const rootRef: { current: HTMLDivElement | null } = { current: null };
const setRoot = (n: HTMLDivElement | null) => {
  rootRef.current = n;
};

function Harness({ data, running, withButton }: { data: unknown; running: ReadonlySet<string>; withButton: boolean }) {
  const hook = useFocusAfterRemoval(rootRef, data, running);
  useEffect(() => {
    api = hook;
  });
  return createElement('div', { ref: setRoot, tabIndex: -1, id: 'root' }, withButton ? createElement('button', { id: 'b' }, 'x') : null);
}

let container: HTMLDivElement;
let root: Root;
async function render(data: unknown, running: ReadonlySet<string>, withButton: boolean) {
  await act(async () => {
    root.render(createElement(Harness, { data, running, withButton }));
  });
}
const btn = () => container.querySelector<HTMLButtonElement>('#b')!;
const list = () => container.querySelector<HTMLElement>('#root')!;

beforeEach(async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await render(1, NONE, true);
  act(() => btn().focus());
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useFocusAfterRemoval', () => {
  it('data first, then the end of the run', async () => {
    act(() => api.arm());
    await render(1, RUNNING, true);
    await render(2, RUNNING, false);
    expect(document.activeElement).toBe(document.body);
    await render(2, NONE, false);
    expect(document.activeElement).toBe(list());
  });

  it('the end of the run first, then the data', async () => {
    act(() => api.arm());
    await render(1, RUNNING, true);
    await render(1, NONE, true);
    await render(2, NONE, false);
    expect(document.activeElement).toBe(list());
  });

  it('leaves the focus alone when the element is still there, or after a failure', async () => {
    act(() => api.arm());
    await render(2, NONE, true);
    expect(document.activeElement).toBe(btn());
    act(() => api.arm());
    act(() => api.disarm());
    await render(3, NONE, false);
    expect(document.activeElement).toBe(document.body);
  });

  it('leaves a focus the reader moved elsewhere', async () => {
    const other = document.createElement('input');
    document.body.appendChild(other);
    act(() => api.arm());
    await render(1, RUNNING, true);
    other.focus();
    await render(2, NONE, false);
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('forgets a press whose answer changed nothing, so a later change by somebody else does not move the focus', async () => {
    act(() => api.arm());
    await render(1, RUNNING, true);
    act(() => api.settle(1)); // the cache still holds the data `arm` saw
    await render(1, NONE, true);
    await render(2, NONE, false); // a poll brings somebody else's change; the button goes
    expect(document.activeElement).toBe(document.body);
  });

  it('keeps a press whose answer already changed the data', async () => {
    act(() => api.arm());
    await render(1, RUNNING, true);
    act(() => api.settle(2));
    await render(2, RUNNING, false);
    await render(2, NONE, false);
    expect(document.activeElement).toBe(list());
  });

  it('does nothing when the focus was not inside the list', async () => {
    act(() => (document.activeElement as HTMLElement).blur());
    act(() => api.arm());
    await render(2, NONE, false);
    expect(document.activeElement).toBe(document.body);
  });
});
