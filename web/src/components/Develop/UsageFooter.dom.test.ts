// @vitest-environment happy-dom
//
// The Develop footer's usage windows (Issue #1095, docs/design.md §60 「画面」).

import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ClaudeUsage } from '../../api/types';
import { useAppStore } from '../../store';
import { ReviewRequestsChip } from '../ReviewRequests/ReviewRequestsChip';
import { UsageFooter } from './UsageFooter';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date('2026-11-14T10:00:00Z').getTime();
const inMs = (ms: number) => new Date(NOW + ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let container: HTMLDivElement;
let root: Root;
let usage: ClaudeUsage;
let keepAwakeOn = false;
let keepAwakeSupported: boolean | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  useAppStore.setState({ language: 'en' });
  keepAwakeOn = false;
  keepAwakeSupported = undefined;
  apiGet.mockReset();
  apiPut.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/claude/usage') return usage;
    if (path === '/api/features') return { keep_awake: keepAwakeSupported ?? true };
    if (path === '/api/keep-awake') return { on: keepAwakeOn };
    throw new Error(`unexpected GET ${path}`);
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function mount(props: { terminal?: boolean; reviewChip?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(
        QueryClientProvider,
        { client },
        createElement(UsageFooter, {
          terminal: props.terminal,
          reviewChip: props.reviewChip ? createElement(ReviewRequestsChip, { count: 3, newCount: 1, open: false, onClick: () => {} }) : undefined,
        }),
      ),
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

const rightButtons = () => [...container.querySelectorAll('[data-footer] > div:last-child button')];
const keepAwake = () => container.querySelector<HTMLButtonElement>('button[aria-label="Keep awake"], button[aria-label="スリープさせない"]');
const meters = () => [...container.querySelectorAll('[role="meter"]')];
const text = () => container.querySelector('[data-footer]')!.textContent;

describe('UsageFooter', () => {
  it('shows only `Used —` while nothing has arrived, with the reason in the title', async () => {
    usage = { windows: [], received_at: null };
    await mount();
    expect(text()).toBe('Used —');
    expect(container.querySelector('[title="Appears once Claude responds"]')).not.toBeNull();
    expect(meters()).toHaveLength(0);
  });

  it('draws a meter, the percent and the time left for each window', async () => {
    usage = {
      windows: [
        { key: 'five_hour', utilization: 0.12, resets_at: inMs(2 * HOUR + 10 * MIN + 5000), status: 'allowed' },
        { key: 'seven_day', utilization: 0.02, resets_at: inMs(5 * DAY + 3 * HOUR), status: 'allowed' },
        { key: 'seven_day_overage_included', utilization: 0, resets_at: inMs(30_000), status: 'allowed' },
      ],
      received_at: inMs(-5 * MIN),
    };
    await mount();
    expect(text()).toBe('Used5h12%2h 10m·1w2%5d 3h·Fable0%<1m');
    const m = meters();
    expect(m.map((e) => e.getAttribute('aria-label'))).toEqual(['5h usage', '1w usage', 'Fable usage']);
    expect(m[0]!.getAttribute('aria-valuenow')).toBe('12');
    expect(m[0]!.getAttribute('aria-valuemin')).toBe('0');
    expect(m[0]!.getAttribute('aria-valuemax')).toBe('100');
    // The title: when it resets, and when the value came.
    const title = container.querySelector('span[title]')!.getAttribute('title')!;
    expect(title).toContain('5m ago');
    expect(title).toContain(new Date(usage.windows[0]!.resets_at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' }));
  });

  it('colors the number warn from 80% or allowed_warning, danger when rejected', async () => {
    usage = {
      windows: [
        { key: 'five_hour', utilization: 0.8, resets_at: inMs(HOUR), status: 'allowed' },
        { key: 'seven_day', utilization: 0.1, resets_at: inMs(HOUR), status: 'allowed_warning' },
        { key: 'seven_day_opus', utilization: 1, resets_at: inMs(HOUR), status: 'rejected' },
        { key: 'seven_day_sonnet', utilization: 0.1, resets_at: inMs(HOUR), status: 'allowed' },
      ],
      received_at: inMs(0),
    };
    await mount();
    const numbers = [...container.querySelectorAll('span[title] > span:nth-child(3)')].map((e) => e.className);
    expect(numbers[0]).toMatch(/warn/);
    expect(numbers[1]).toMatch(/warn/);
    expect(numbers[2]).toMatch(/danger/);
    expect(numbers[3]).toBe('');
    const fills = [...container.querySelectorAll('[role="meter"] > span')].map((e) => e.className);
    expect(fills[0]).toMatch(/warn/);
    expect(fills[1]).toMatch(/warn/);
    expect(fills[2]).toMatch(/danger/);
    expect(fills[3]).not.toMatch(/warn|danger/);
  });

  it('empties a window that has reset: `—`, no time left, an explaining title', async () => {
    usage = { windows: [{ key: 'five_hour', utilization: 0.9, resets_at: inMs(-MIN), status: 'allowed' }], received_at: inMs(-HOUR) };
    await mount();
    expect(text()).toBe('Used5h—');
    expect(meters()[0]!.getAttribute('aria-valuenow')).toBe('0');
    expect(meters()[0]!.getAttribute('aria-valuetext')).toBe('Reset');
    expect(container.querySelector('[title^="Reset."]')).not.toBeNull();
  });

  it('keeps a name it does not know as it came', async () => {
    usage = { windows: [{ key: 'weekly_x', utilization: 0.5, resets_at: inMs(HOUR), status: 'allowed' }], received_at: inMs(0) };
    await mount();
    expect(meters()[0]!.getAttribute('aria-label')).toBe('weekly_x usage');
  });

  it('is in Japanese with no spaces around the English or the numbers', async () => {
    useAppStore.setState({ language: 'ja' });
    usage = {
      windows: [
        { key: 'five_hour', utilization: 0.12, resets_at: inMs(HOUR), status: 'allowed' },
        { key: 'seven_day', utilization: 0.02, resets_at: inMs(DAY), status: 'allowed' },
        { key: 'seven_day_overage_included', utilization: 0, resets_at: inMs(DAY), status: 'allowed' },
      ],
      received_at: inMs(-MIN),
    };
    await mount();
    expect(text()).toBe('使用済み5h12%1h 0m·1w2%1d 0h·Fable0%1d 0h');
    expect(container.querySelector('span[title]')!.getAttribute('title')).toContain('1分前');
    expect(meters().map((e) => e.getAttribute('aria-label'))).toEqual(['5hの使用量', '1wの使用量', 'Fableの使用量']);
  });

  it('counts the time left down as the clock goes on (redrawn every 30 seconds)', async () => {
    usage = { windows: [{ key: 'five_hour', utilization: 0.1, resets_at: inMs(10 * MIN + 5000), status: 'allowed' }], received_at: inMs(0) };
    await mount();
    expect(text()).toBe('Used5h10%10m');
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(text()).toBe('Used5h10%9m');
  });

  it('keeps `Used —` when the read failed and nothing is held, with the reason in the title', async () => {
    apiGet.mockImplementation(async () => {
      throw new Error('offline');
    });
    await mount();
    expect(text()).toBe('Used —');
    expect(container.querySelector('[title="Couldn\'t read the usage"]')).not.toBeNull();
  });

  it('leaves out a window whose reset time cannot be read', async () => {
    usage = {
      windows: [
        { key: 'five_hour', utilization: 0.1, resets_at: 'soon', status: 'allowed' },
        { key: 'seven_day', utilization: 0.1, resets_at: inMs(HOUR), status: 'allowed' },
      ],
      received_at: inMs(0),
    };
    await mount();
    expect(meters().map((e) => e.getAttribute('aria-label'))).toEqual(['1w usage']);
  });

  describe('review-request chip (Issue #1138)', () => {
    const chip = () => container.querySelector('button[aria-label^="3 review requests"]');
    beforeEach(() => {
      usage = { windows: [], received_at: null };
    });

    it('is left of the terminal button', async () => {
      await mount({ terminal: true, reviewChip: true });
      const buttons = rightButtons();
      expect(buttons).toHaveLength(3);
      expect(buttons[0]).toBe(chip());
      expect(buttons[1]).toBe(keepAwake());
      expect(buttons[2]!.getAttribute('title')).toMatch(/terminal/i);
    });

    it('is left of the keep-awake button without the terminal button', async () => {
      await mount({ reviewChip: true });
      expect(rightButtons()).toEqual([chip(), keepAwake()]);
    });

    it('is not drawn when not passed', async () => {
      await mount({ terminal: true });
      expect(chip()).toBeNull();
      expect(rightButtons()).toHaveLength(2);
      expect(rightButtons()[0]).toBe(keepAwake());
    });
  });

  // docs/design.md §86 「画面」.
  describe('keep-awake button (Issue #1398)', () => {
    const tooltip = () => keepAwake()!.getAttribute('title');
    beforeEach(() => {
      usage = { windows: [], received_at: null };
    });
    const click = async () => {
      await act(async () => {
        keepAwake()!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
    };

    it('is drawn off, with its name and tooltip, with neither the terminal button nor the chip', async () => {
      await mount();
      expect(rightButtons()).toEqual([keepAwake()]);
      expect(keepAwake()!.getAttribute('aria-label')).toBe('Keep awake');
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('false');
      expect(tooltip()).toBe('Keep the Mac awake');
      expect(keepAwake()!.querySelector('[data-steam]')).toBeNull();
    });

    it('is not drawn where the server says it cannot (Windows, docs/design.md §109)', async () => {
      keepAwakeSupported = false;
      await mount();
      expect(keepAwake()).toBeNull();
      // Not even asked: the server has no state to tell.
      expect(apiGet.mock.calls.some(([p]) => p === '/api/keep-awake')).toBe(false);
    });

    it('is pressed with its own tooltip and the steam when the server already holds the Mac awake', async () => {
      keepAwakeOn = true;
      await mount();
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('true');
      expect(tooltip()).toBe('Keeping the Mac awake (click to allow sleep)');
      expect(keepAwake()!.querySelector('[data-steam]')).not.toBeNull();
    });

    it('sends on:true, then on:false, and shows what came back', async () => {
      apiPut.mockImplementation(async (_path, body) => body);
      await mount();
      await click();
      expect(apiPut).toHaveBeenLastCalledWith('/api/keep-awake', { on: true });
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('true');
      await click();
      expect(apiPut).toHaveBeenLastCalledWith('/api/keep-awake', { on: false });
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('false');
    });

    it('is not changed before the server answers, and ignores a second press meanwhile', async () => {
      let answer: (v: unknown) => void = () => {};
      apiPut.mockImplementation(() => new Promise((r) => (answer = r)));
      await mount();
      await click();
      await click();
      expect(apiPut).toHaveBeenCalledTimes(1);
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('false');
      await act(async () => {
        answer({ on: true });
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('true');
    });

    it('says so in the tooltip, stays off and reads the server again when the PUT fails', async () => {
      apiPut.mockRejectedValue(new Error('500'));
      await mount();
      const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/keep-awake').length;
      expect(reads()).toBe(1);
      await click();
      expect(reads()).toBe(2);
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('false');
      expect(tooltip()).toBe("Couldn't keep the Mac awake");
    });

    it('takes the server value after a failed PUT, and drops the error text once a read says on', async () => {
      apiPut.mockRejectedValue(new Error('500'));
      keepAwakeOn = true; // the PUT (off) was lost on the way: the server is still on
      await mount();
      await click();
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('true');
      expect(tooltip()).toBe('Keeping the Mac awake (click to allow sleep)');
    });

    it('shows no error text when a failed PUT (off) reads back as off', async () => {
      keepAwakeOn = true;
      await mount();
      keepAwakeOn = false; // the server did turn off, but the answer was lost
      apiPut.mockRejectedValue(new Error('offline'));
      await click();
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('false');
      expect(tooltip()).toBe('Keep the Mac awake');
    });

    it('drops the error text when a read after the window comes back says on', async () => {
      apiPut.mockRejectedValue(new Error('500'));
      await mount();
      await click();
      expect(tooltip()).toBe("Couldn't keep the Mac awake");
      keepAwakeOn = true;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('true');
      expect(tooltip()).toBe('Keeping the Mac awake (click to allow sleep)');
    });

    it('reads the state again when the window comes back to the front', async () => {
      await mount();
      const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/keep-awake').length;
      expect(reads()).toBe(1);
      keepAwakeOn = true;
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(reads()).toBe(2);
      expect(keepAwake()!.getAttribute('aria-pressed')).toBe('true');
    });

    it('is not drawn on the narrow screen or from outside (§94, §98)', async () => {
      const width = useAppStore.getState().windowWidth;
      try {
        useAppStore.setState({ windowWidth: 1920 });
        await mount();
        expect(keepAwake()).not.toBeNull();
        act(() => root.unmount());
        root = createRoot(container);
        useAppStore.setState({ windowWidth: 400 });
        await mount();
        expect(keepAwake()).toBeNull();
        act(() => root.unmount());
        root = createRoot(container);
        useAppStore.setState({ windowWidth: 1920 });
        vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
        await mount();
        expect(keepAwake()).toBeNull();
      } finally {
        vi.unstubAllGlobals();
        useAppStore.setState({ windowWidth: width });
      }
    });

    it('is in Japanese with no spaces around the English', async () => {
      useAppStore.setState({ language: 'ja' });
      apiPut.mockRejectedValue(new Error('500'));
      await mount();
      expect(keepAwake()!.getAttribute('aria-label')).toBe('スリープさせない');
      expect(tooltip()).toBe('Macをスリープさせない');
      await click();
      expect(tooltip()).toBe('スリープを止められませんでした');
    });
  });
});
