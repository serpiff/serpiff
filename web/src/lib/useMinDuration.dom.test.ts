// @vitest-environment happy-dom
//
// `useMinDuration` (Issue #274): a flag that fell early stays true until `ms` after it rose.

import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useMinDuration } from './useMinDuration';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const out = { seen: false };

function Probe({ flag }: { flag: boolean }) {
  const value = useMinDuration(flag, 500);
  useEffect(() => {
    out.seen = value;
  });
  return null;
}
const render = (flag: boolean) => act(() => root.render(createElement(Probe, { flag })));

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe('useMinDuration', () => {
  it('is false while the flag never rose', () => {
    render(false);
    expect(out.seen).toBe(false);
  });

  it('stays true after a short flag until 500ms have passed', () => {
    render(false);
    render(true);
    expect(out.seen).toBe(true);
    act(() => void vi.advanceTimersByTime(100));
    render(false);
    expect(out.seen).toBe(true);
    act(() => void vi.advanceTimersByTime(399));
    expect(out.seen).toBe(true);
    act(() => void vi.advanceTimersByTime(1));
    expect(out.seen).toBe(false);
  });

  it('is false again once the flag falls after more than 500ms', () => {
    render(true);
    act(() => void vi.advanceTimersByTime(800));
    expect(out.seen).toBe(true);
    render(false);
    act(() => void vi.advanceTimersByTime(0));
    expect(out.seen).toBe(false);
  });

  it('restarts the clock on a second rise', () => {
    render(true);
    act(() => void vi.advanceTimersByTime(100));
    render(false);
    act(() => void vi.advanceTimersByTime(300));
    render(true);
    render(false);
    act(() => void vi.advanceTimersByTime(499));
    expect(out.seen).toBe(true);
    act(() => void vi.advanceTimersByTime(1));
    expect(out.seen).toBe(false);
  });
});
