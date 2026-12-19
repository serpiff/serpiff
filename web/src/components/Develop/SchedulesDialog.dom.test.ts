// @vitest-environment happy-dom
//
// The Schedules dialog (docs/design.md §77): the list in words, the switch, the add / edit form and its checks, Delete's confirmation, Run now
// and its refusals, the history, the 10-schedule limit, and the `seen` call.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { BotRecord, BotSchedule, ScheduleRun } from '../../api/types';
import { SchedulesDialog } from './SchedulesDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiPatch = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  apiPatch: (path: string, body?: unknown) => apiPatch(path, body),
  apiDelete: (path: string) => apiDelete(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOT: BotRecord = {
  id: 5,
  name: 'pr-watch',
  folder: 'pr-watch',
  display: '~/serpiff/bots/pr-watch',
  created_at: '2026-11-25T09:00:00Z',
  chat_id: 50,
  title: '',
  claude: null,
  schedule_alert: false,
  schedules: 0,
  icon: null,
  color: null,
  avatar: null,
};

function schedule(id: number, patch: Partial<BotSchedule> = {}): BotSchedule {
  return {
    id,
    kind: 'daily',
    minute: 0,
    hour: 9,
    weekday: null,
    once_at: null,
    prompt: 'Review the open PRs that wait for review',
    enabled: true,
    consecutive_failures: 0,
    next_due: '2099-01-01 09:00',
    running: false,
    last_run: null,
    ...patch,
  };
}

const run = (id: number, patch: Partial<ScheduleRun> = {}): ScheduleRun => ({
  id,
  outcome: 'ok',
  due: '2099-01-01 09:00',
  manual: false,
  started_at: '2099-01-01T00:00:00Z',
  ended_at: '2099-01-01T00:01:00Z',
  reason: null,
  denials: [],
  ...patch,
});

const coded = (status: number, message: string, code: string) => new ApiError(status, message, undefined, undefined, undefined, undefined, code);

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let schedules: BotSchedule[];
let runs: ScheduleRun[];
const onClose = vi.fn();

beforeEach(() => {
  schedules = [];
  runs = [];
  onClose.mockReset();
  apiGet.mockReset();
  apiPost.mockReset();
  apiPatch.mockReset();
  apiDelete.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/bots/5/schedules') return schedules;
    if (/^\/api\/bots\/5\/schedules\/\d+\/runs$/.test(path)) return runs;
    throw new Error(`unexpected GET ${path}`);
  });
  apiPost.mockResolvedValue(undefined);
  apiPatch.mockResolvedValue(schedule(1));
  apiDelete.mockResolvedValue(undefined);
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(SchedulesDialog, { bot: BOT, onClose })));
  });
  await settle();
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
}

async function setValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

const dialog = () => document.querySelector('[role="dialog"]')!;
const byText = (scope: ParentNode, text: string, selector = 'button') => [...scope.querySelectorAll(selector)].find((b) => b.textContent === text)!;
const rows = () => [...document.querySelectorAll('[data-schedule-id]')];
const field = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function submit() {
  await act(async () => {
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await settle();
}

async function openMenu(id: number, item: string) {
  await click(document.querySelector(`[data-schedule-menu="${id}"]`)!);
  await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === item)!);
}

describe('opening', () => {
  it('tells the server the owner has seen the schedules, and again when it is closed', async () => {
    await mount();
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/schedules/seen', undefined);
    expect(apiPost).toHaveBeenCalledTimes(1);
    await click(byText(dialog(), 'Close'));
    expect(apiPost).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalled();
  });

  it('says there is nothing yet, with the add button', async () => {
    await mount();
    expect(dialog().textContent).toContain('No schedules yet');
    expect(byText(dialog(), 'Add schedule')).toBeDefined();
  });
});

describe('the list', () => {
  it('words each schedule: timing, the first line of the prompt, next, last, off and running', async () => {
    schedules = [
      schedule(1, { kind: 'weekdays', prompt: 'First line\nsecond line', last_run: run(1, { outcome: 'no_reply', due: '2099-01-01 09:00' }) }),
      schedule(2, { kind: 'hourly', minute: 15, hour: null, enabled: false, next_due: null, last_run: run(2, { outcome: 'failed', reason: 'timeout' }) }),
      schedule(3, { kind: 'weekly', weekday: 1, running: true, last_run: run(3, { outcome: null, ended_at: null }) }),
    ];
    await mount();
    const [a, b, c] = rows();
    expect(a.textContent).toContain('Weekdays 9:00');
    expect(a.textContent).toContain('First line');
    expect(a.textContent).not.toContain('second line');
    expect(a.textContent).toContain('Next: Jan 1, 2099 9:00');
    expect(a.textContent).toContain('Last: Jan 1, 2099 9:00, Nothing to report');
    expect(b.textContent).toContain('Hourly at :15');
    expect(b.textContent).toContain('Off');
    expect(b.textContent).not.toContain('Next:');
    expect(b.textContent).toContain('Failed (timed out)');
    expect(c.textContent).toContain('Every Monday 9:00');
    expect(c.textContent).toContain('Running now');
  });

  it('has a real switch per row, named by its timing, and Patches `enabled`', async () => {
    schedules = [schedule(1), schedule(2, { enabled: false })];
    await mount();
    const toggle = (n: number) => rows()[n].querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(toggle(0).getAttribute('aria-label')).toBe('Enabled: Daily 9:00');
    expect(toggle(0).checked).toBe(true);
    expect(toggle(1).checked).toBe(false);
    await click(toggle(1));
    expect(apiPatch).toHaveBeenCalledWith('/api/bots/5/schedules/2', { enabled: true });
  });

  it('shows the server\'s refusal of a switch', async () => {
    schedules = [schedule(1, { kind: 'once', once_at: '2020-01-01T09:00', hour: null, enabled: false })];
    apiPatch.mockRejectedValue(coded(400, 'the time has passed', 'invalid_schedule'));
    await mount();
    await click(rows()[0].querySelector('input[type="checkbox"]')!);
    expect(dialog().querySelector('[data-schedules-note]')!.textContent).toContain('the time has passed');
  });

  it('Delete asks inline first, and only the second press deletes', async () => {
    schedules = [schedule(1)];
    await mount();
    await openMenu(1, 'Delete');
    expect(apiDelete).not.toHaveBeenCalled();
    expect(rows()[0].textContent).toContain('Delete this schedule?');
    await click(byText(rows()[0], 'Cancel'));
    expect(rows()[0].textContent).not.toContain('Delete this schedule?');
    await openMenu(1, 'Delete');
    await click(byText(rows()[0], 'Delete'));
    expect(apiDelete).toHaveBeenCalledWith('/api/bots/5/schedules/1');
  });

  it('Run now posts, and tells a busy bot and a run going in words', async () => {
    schedules = [schedule(1)];
    apiPost.mockImplementation(async (path) => {
      if (path.endsWith('/run')) return { started: true, due: '2099-01-01 09:00' };
      return undefined;
    });
    await mount();
    await openMenu(1, 'Run now');
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/schedules/1/run', undefined);
    expect(dialog().querySelector('[data-schedules-note]')!.textContent).toBe('Started the run.');
    apiPost.mockRejectedValueOnce(coded(409, 'busy', 'bot_busy'));
    await openMenu(1, 'Run now');
    expect(dialog().querySelector('[data-schedules-note]')!.textContent).toContain('The bot is busy');
    apiPost.mockRejectedValueOnce(coded(409, 'running', 'schedule_running'));
    await openMenu(1, 'Run now');
    expect(dialog().querySelector('[data-schedules-note]')!.textContent).toContain('A run of this bot is going already');
  });

  it('reads the list again every 5 seconds while open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      schedules = [schedule(1)];
      await mount();
      const reads = apiGet.mock.calls.filter(([p]) => p === '/api/bots/5/schedules').length;
      schedules = [schedule(1, { running: true })];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5100);
      });
      expect(apiGet.mock.calls.filter(([p]) => p === '/api/bots/5/schedules').length).toBeGreaterThan(reads);
      expect(rows()[0].textContent).toContain('Running now');
    } finally {
      vi.useRealTimers();
    }
  });

  it('disables Add at 10 schedules, with a hint', async () => {
    schedules = Array.from({ length: 10 }, (_, i) => schedule(i + 1));
    await mount();
    expect((byText(dialog(), 'Add schedule') as HTMLButtonElement).disabled).toBe(true);
    expect(dialog().textContent).toContain('A bot can have up to 10 schedules.');
  });
});

describe('the form', () => {
  const openForm = async () => {
    await mount();
    await click(byText(dialog(), 'Add schedule'));
  };

  it('says what to send is missing, and sends nothing', async () => {
    await openForm();
    await submit();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toBe('Enter what to send.');
    expect(apiPost).not.toHaveBeenCalledWith('/api/bots/5/schedules', expect.anything());
  });

  it('counts from 800 characters and is invalid over 1000', async () => {
    await openForm();
    const prompt = field<HTMLTextAreaElement>('schedule-prompt');
    expect(document.getElementById('schedule-prompt-count')!.textContent).toBe('');
    await setValue(prompt, 'a'.repeat(800));
    expect(document.getElementById('schedule-prompt-count')!.textContent).toBe('');
    await setValue(prompt, 'a'.repeat(801));
    expect(document.getElementById('schedule-prompt-count')!.textContent).toBe('801/1000');
    expect(prompt.getAttribute('aria-invalid')).toBeNull();
    await setValue(prompt, 'a'.repeat(1001));
    expect(prompt.getAttribute('aria-invalid')).toBe('true');
    expect(dialog().querySelector('[role="status"]')!.textContent).toBe('Over the limit of 1000 characters.');
    await submit();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toBe('What to send can be up to 1000 characters (now 1001).');
    expect(apiPost).not.toHaveBeenCalledWith('/api/bots/5/schedules', expect.anything());
  });

  it('adds a daily schedule', async () => {
    await openForm();
    await setValue(field<HTMLSelectElement>('schedule-time-hour'), '7');
    await setValue(field<HTMLSelectElement>('schedule-time-minute'), '30');
    await setValue(field<HTMLTextAreaElement>('schedule-prompt'), '  Check CI  ');
    await submit();
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/schedules', { kind: 'daily', hour: 7, minute: 30, prompt: 'Check CI' });
    // Back to the list.
    expect(dialog().querySelector('form')).toBeNull();
  });

  it('adds hourly, weekly and once with the fields of each kind only', async () => {
    await openForm();
    await setValue(field<HTMLTextAreaElement>('schedule-prompt'), 'x');
    await setValue(field<HTMLSelectElement>('schedule-kind'), 'hourly');
    await setValue(field<HTMLSelectElement>('schedule-minute'), '15');
    await submit();
    expect(apiPost).toHaveBeenLastCalledWith('/api/bots/5/schedules', { kind: 'hourly', minute: 15, prompt: 'x' });

    await click(byText(dialog(), 'Add schedule'));
    await setValue(field<HTMLTextAreaElement>('schedule-prompt'), 'y');
    await setValue(field<HTMLSelectElement>('schedule-kind'), 'weekly');
    await setValue(field<HTMLSelectElement>('schedule-weekday'), '3');
    await setValue(field<HTMLSelectElement>('schedule-time-hour'), '18');
    await setValue(field<HTMLSelectElement>('schedule-time-minute'), '5');
    await submit();
    expect(apiPost).toHaveBeenLastCalledWith('/api/bots/5/schedules', { kind: 'weekly', hour: 18, minute: 5, weekday: 3, prompt: 'y' });

    await click(byText(dialog(), 'Add schedule'));
    await setValue(field<HTMLTextAreaElement>('schedule-prompt'), 'z');
    await setValue(field<HTMLSelectElement>('schedule-kind'), 'once');
    // A new once starts at the next whole hour, with today as the first date and a year on as the last.
    const date = field<HTMLInputElement>('schedule-once-date');
    const p2 = (n: number) => String(n).padStart(2, '0');
    const day = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    const today = new Date();
    expect(date.min).toBe(day(today));
    expect(date.max).toBe(day(new Date(today.getFullYear() + 1, today.getMonth(), today.getDate())));
    const nextHour = new Date(today.getFullYear(), today.getMonth(), today.getDate(), today.getHours() + 1, 0);
    expect(date.value).toBe(day(nextHour));
    expect(field<HTMLSelectElement>('schedule-once-hour').value).toBe(String(nextHour.getHours()));
    expect(field<HTMLSelectElement>('schedule-once-minute').value).toBe('0');
    await setValue(date, '');
    await submit();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toBe('Enter a date and time.');
    await setValue(date, '2020-01-01');
    await submit();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toBe('Pick a time in the future.');
    expect(date.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(date);
    const next = new Date();
    next.setDate(next.getDate() + 3);
    await setValue(date, day(next));
    await setValue(field<HTMLSelectElement>('schedule-once-hour'), '18');
    await setValue(field<HTMLSelectElement>('schedule-once-minute'), '45');
    await submit();
    expect(apiPost).toHaveBeenLastCalledWith('/api/bots/5/schedules', { kind: 'once', once_at: `${day(next)}T18:45`, prompt: 'z' });
  });

  it('saves with Cmd+Enter, but not while an IME conversion is being confirmed', async () => {
    await openForm();
    const prompt = field<HTMLTextAreaElement>('schedule-prompt');
    await setValue(prompt, 'Check CI');
    await act(async () => {
      prompt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true, isComposing: true }));
    });
    await settle();
    expect(apiPost).not.toHaveBeenCalledWith('/api/bots/5/schedules', expect.anything());
    await act(async () => {
      prompt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
    });
    await settle();
    expect(apiPost).toHaveBeenCalledWith('/api/bots/5/schedules', { kind: 'daily', hour: 9, minute: 0, prompt: 'Check CI' });
  });

  it('shows the server\'s 400 message and stays', async () => {
    await openForm();
    await setValue(field<HTMLTextAreaElement>('schedule-prompt'), 'Check CI');
    apiPost.mockRejectedValueOnce(coded(400, 'once_at is in the past', 'invalid_schedule'));
    await submit();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toBe("Can't save this schedule: once_at is in the past");
    expect(dialog().querySelector('form')).not.toBeNull();
  });

  it('edits: the form starts from the schedule, and Patches the fields of its kind', async () => {
    schedules = [schedule(7, { kind: 'weekly', weekday: 2, hour: 18, minute: 5, prompt: 'Old prompt' })];
    await mount();
    await openMenu(7, 'Edit');
    expect(field<HTMLSelectElement>('schedule-kind').value).toBe('weekly');
    expect(field<HTMLSelectElement>('schedule-weekday').value).toBe('2');
    expect(field<HTMLSelectElement>('schedule-time-hour').value).toBe('18');
    expect(field<HTMLSelectElement>('schedule-time-minute').value).toBe('5');
    expect(field<HTMLSelectElement>('schedule-time-hour').getAttribute('aria-label')).toBe('Hour');
    expect(field<HTMLSelectElement>('schedule-time-minute').getAttribute('aria-label')).toBe('Minute');
    expect(field<HTMLTextAreaElement>('schedule-prompt').value).toBe('Old prompt');
    await setValue(field<HTMLTextAreaElement>('schedule-prompt'), 'New prompt');
    await submit();
    expect(apiPatch).toHaveBeenCalledWith('/api/bots/5/schedules/7', { kind: 'weekly', hour: 18, minute: 5, weekday: 2, prompt: 'New prompt' });
  });
});

describe('the form (review fixes)', () => {
  it('binds a field\'s error to the field and focuses it', async () => {
    await mount();
    await click(byText(dialog(), 'Add schedule'));
    await setValue(field<HTMLSelectElement>('schedule-kind'), 'once');
    await setValue(field<HTMLInputElement>('schedule-once-date'), '2020-01-01');
    await setValue(field<HTMLTextAreaElement>('schedule-prompt'), 'x');
    await submit();
    const date = field<HTMLInputElement>('schedule-once-date');
    expect(date.getAttribute('aria-invalid')).toBe('true');
    expect(date.getAttribute('aria-describedby')).toBe('schedule-error-timing');
    expect(document.getElementById('schedule-error-timing')!.textContent).toBe('Pick a time in the future.');
    expect(document.activeElement).toBe(date);
    await setValue(date, '');
    await setValue(date, new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10));
    await setValue(field<HTMLTextAreaElement>('schedule-prompt'), '');
    await submit();
    const prompt = field<HTMLTextAreaElement>('schedule-prompt');
    expect(prompt.getAttribute('aria-describedby')).toContain('schedule-error-prompt');
    expect(document.activeElement).toBe(prompt);
  });

  it('goes back to the list with a note when the schedule being edited was deleted', async () => {
    schedules = [schedule(7)];
    await mount();
    await openMenu(7, 'Edit');
    schedules = [];
    apiPatch.mockRejectedValueOnce(coded(404, 'gone', 'no_such_schedule'));
    await submit();
    expect(dialog().querySelector('form')).toBeNull();
    expect(dialog().querySelector('[data-schedules-note]')!.textContent).toBe('This schedule is gone.');
  });

  it('focuses the confirming Delete button', async () => {
    schedules = [schedule(1)];
    await mount();
    await openMenu(1, 'Delete');
    expect(document.activeElement).toBe(byText(rows()[0], 'Delete'));
  });
});

describe('the history', () => {
  it('lists the runs: when, by hand, how it ended, what was refused', async () => {
    schedules = [schedule(1)];
    runs = [
      run(3, { outcome: 'denied', manual: true, denials: [{ tool: 'Edit', target: 'SOUL.md' }, { tool: 'Bash', target: 'touch t.txt' }] }),
      run(2, { outcome: 'failed', reason: 'exited: code 1', due: '2099-01-02 09:00' }),
      run(1, { outcome: 'skipped_missed' }),
      run(0, { outcome: 'failed', reason: 'stopped' }),
    ];
    await mount();
    await openMenu(1, 'History');
    expect(apiGet).toHaveBeenCalledWith('/api/bots/5/schedules/1/runs');
    const items = [...dialog().querySelectorAll('[data-run-id]')];
    expect(items).toHaveLength(4);
    expect(items[0].textContent).toContain('Manual');
    expect(dialog().textContent).toContain('History of Daily 9:00');
    expect(items[0].textContent).toContain('Some actions denied');
    expect(items[0].textContent).toContain('Denied: Edit SOUL.md, Bash touch t.txt');
    expect(items[1].textContent).toContain('Failed (the process exited (code 1))');
    expect(items[2].textContent).toContain('Skipped (past its time)');
    expect(items[3].textContent).toContain('Stopped');
    expect(items[3].textContent).not.toContain('Failed');
    await click(byText(dialog(), 'Back'));
    expect(rows()).toHaveLength(1);
  });
});
