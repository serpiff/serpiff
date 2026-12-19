// @vitest-environment happy-dom
//
// `useHistoryLayer`: one history entry while a layer is open, closed by the system's back (`popstate`) or taken back by the layer's
// own closing. `history` is replaced by a small asynchronous stack (as a browser's is: `back()` takes a task to arrive).

import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useHistoryLayer } from './useHistoryLayer';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The entries and the current index; `back()` arrives a macrotask later and fires `popstate`. */
function fakeHistory() {
  const entries: unknown[] = [null];
  let index = 0;
  const api = {
    get state() {
      return entries[index];
    },
    get length() {
      return entries.length;
    },
    pushState: vi.fn((state: unknown) => {
      entries.splice(index + 1);
      entries.push(state);
      index++;
    }),
    /** A `back()` that never arrives (`popstate` missing). */
    hold: false,
    back: vi.fn(() => {
      if (api.hold) return;
      setTimeout(() => {
        if (index === 0) return;
        index--;
        window.dispatchEvent(new PopStateEvent('popstate', { state: entries[index] }));
      }, 0);
    }),
    /** The user's back (a swipe): the same, without our call. */
    userBack() {
      setTimeout(() => {
        if (index === 0) return;
        index--;
        window.dispatchEvent(new PopStateEvent('popstate', { state: entries[index] }));
      }, 0);
    },
    /** The user's long swipe: to entry `i` at once. */
    jump(i: number) {
      index = i;
      window.dispatchEvent(new PopStateEvent('popstate', { state: entries[index] }));
    },
    get index() {
      return index;
    },
  };
  return api;
}

let hist: ReturnType<typeof fakeHistory>;
let container: HTMLDivElement;
let root: Root;
const onPop = vi.fn();

const wait = (ms = 30) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

function Probe({ active }: { active: boolean }) {
  useHistoryLayer(active, onPop);
  return null;
}

async function render(active: boolean, strict = false) {
  const el = createElement(Probe, { active });
  await act(async () => {
    root.render(strict ? createElement(StrictMode, null, el) : el);
  });
  await wait();
}

beforeEach(() => {
  hist = fakeHistory();
  vi.stubGlobal('history', hist);
  onPop.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('useHistoryLayer', () => {
  it('pushes one entry while active and takes it back when the layer closes itself', async () => {
    await render(false);
    expect(hist.pushState).not.toHaveBeenCalled();
    await render(true);
    expect(hist.index).toBe(1);
    await render(false);
    expect(hist.back).toHaveBeenCalledTimes(1);
    expect(hist.index).toBe(0);
    expect(onPop).not.toHaveBeenCalled();
  });

  it('calls onPop for the system back, and does not go back again for its own entry', async () => {
    await render(true);
    hist.userBack();
    await wait();
    expect(onPop).toHaveBeenCalledTimes(1);
    expect(hist.index).toBe(0);
    await render(false);
    expect(hist.back).not.toHaveBeenCalled();
    expect(hist.index).toBe(0);
  });

  it('pushes one entry under StrictMode (the effect runs twice)', async () => {
    await render(true, true);
    expect(hist.pushState).toHaveBeenCalledTimes(1);
    expect(hist.index).toBe(1);
    expect(hist.back).not.toHaveBeenCalled();
    await render(false, true);
    expect(hist.index).toBe(0);
  });

  it('takes the entry back when it is unmounted while open', async () => {
    await render(true);
    act(() => root.unmount());
    await wait();
    expect(hist.back).toHaveBeenCalledTimes(1);
    expect(hist.index).toBe(0);
    root = createRoot(container);
  });

  it('waits for an earlier back() before pushing again, so that back() does not pop the new entry', async () => {
    await render(true);
    // Closed and opened again before the first back() has arrived.
    await act(async () => {
      root.render(createElement(Probe, { active: false }));
    });
    await new Promise((r) => setTimeout(r, 0)); // the teardown runs: back() is called, its popstate is still to come
    expect(hist.back).toHaveBeenCalledTimes(1);
    await act(async () => {
      root.render(createElement(Probe, { active: true }));
    });
    await wait(20);
    expect(onPop).not.toHaveBeenCalled();
    expect(hist.index).toBe(1);
    await render(false);
    expect(hist.index).toBe(0);
  });

  it('opens again after a system back', async () => {
    await render(true);
    hist.userBack();
    await wait();
    await render(false);
    await render(true);
    expect(hist.index).toBe(1);
    expect(onPop).toHaveBeenCalledTimes(1);
  });

  it('stops waiting for a popstate that never comes, so the layer can open again', async () => {
    await render(true);
    hist.hold = true;
    await render(false);
    await wait(); // teardown: back() is called, nothing arrives
    expect(hist.back).toHaveBeenCalledTimes(1);
    await render(true);
    expect(hist.pushState).toHaveBeenCalledTimes(1); // still waiting
    await wait(1600);
    expect(hist.pushState).toHaveBeenCalledTimes(2);
    expect(onPop).not.toHaveBeenCalled();
  });

  it('stops waiting when the user went back as well (a popstate that lands elsewhere)', async () => {
    hist.pushState({ __serpiffLayer: 99 }); // another layer's entry under ours
    await render(true);
    expect(hist.index).toBe(2);
    hist.hold = true;
    await render(false);
    await wait();
    expect(hist.back).toHaveBeenCalledTimes(1);
    await render(true);
    expect(hist.pushState).toHaveBeenCalledTimes(2); // waiting
    await act(async () => {
      hist.jump(0); // the user swiped back past both
    });
    await wait();
    expect(hist.pushState).toHaveBeenCalledTimes(3);
    expect(onPop).not.toHaveBeenCalled();
    expect(hist.index).toBe(1);
  });

  it('calls onPop for the back from an entry that an earlier page load left in the history (ids do not repeat)', async () => {
    hist.pushState({ __serpiffLayer: '1' }); // what a reload left: the old load's first layer
    hist.pushState({ __serpiffLayer: 'old-2' });
    await render(true);
    expect(hist.index).toBe(3);
    hist.userBack();
    await wait();
    expect(onPop).toHaveBeenCalledTimes(1);
    await render(false);
    expect(hist.back).not.toHaveBeenCalled();
  });

  it('closes the new layer through onPop when the given-up back() arrives late, and pushes nothing more', async () => {
    await render(true);
    hist.hold = true;
    await render(false);
    await wait();
    await render(true);
    await wait(1600);
    expect(hist.pushState).toHaveBeenCalledTimes(2);
    // The late back() takes the new entry (landing on the first, dead one).
    await act(async () => {
      hist.jump(1);
    });
    await wait();
    expect(onPop).toHaveBeenCalledTimes(1);
    expect(hist.pushState).toHaveBeenCalledTimes(2);
  });
});
