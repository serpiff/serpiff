// @vitest-environment happy-dom
//
// The Details dialogs (Issue #1055, docs/design.md §54 「ダイアログ」): Add assignees (several picks in one
// `Assign`, those already assigned left out), Add labels (several picks in one `Apply`, a colour dot), Set milestone
// (one choice sends at once; Closed marked), the debounced search, an empty result, and the keys. Sending closes
// the dialog at once and goes on in the background (Issue #1247, §54 「送ったら閉じる」): the row being sent is laid
// over the section and left out of the candidates, and a failure with no section on screen is a danger toast (the
// sections' own lines are in `DetailsPanel.background.dom.test.ts`). In Japanese at the end.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type {
  AssignedDetailsInfo,
  DetailsAssignee,
  DetailsCandidateKind,
  DetailsInfo,
  DetailsLabel,
  DetailsMilestone,
  NewLabel,
} from '../../api/types';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';
import { resetDetailsWrites, useDetailsWrites } from '../../lib/detailsWrites';
import { useAppStore } from '../../store';
import { AddAssigneesDialog, AddLabelsDialog, SetMilestoneDialog } from './DetailsDialogs';

const getDetailsCandidates = vi.fn<(id: number, kind: DetailsCandidateKind, q: string, signal?: AbortSignal) => Promise<{ items: unknown[] }>>();
const addAssignees = vi.fn<(id: number, logins: string[]) => Promise<AssignedDetailsInfo>>();
const addLabels = vi.fn<(id: number, names: string[], create?: NewLabel[]) => Promise<DetailsInfo>>();
const setMilestone = vi.fn<(id: number, number: number | null) => Promise<DetailsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getDetailsCandidates: (id: number, kind: DetailsCandidateKind, q: string, signal?: AbortSignal) => getDetailsCandidates(id, kind, q, signal),
  addAssignees: (id: number, logins: string[]) => addAssignees(id, logins),
  addLabels: (id: number, names: string[], create: NewLabel[] = []) => (create.length > 0 ? addLabels(id, names, create) : addLabels(id, names)),
  setMilestone: (id: number, number: number | null) => setMilestone(id, number),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const person = (login: string, name: string | null = null): DetailsAssignee => ({ login, name, avatar_url: null, bot: false });
const label = (name: string, description: string | null = null): DetailsLabel => ({ name, color: 'a2eeef', description });
const milestone = (number: number, title: string, over: Partial<DetailsMilestone> = {}): DetailsMilestone => ({
  number,
  title,
  state: 'open',
  due_on: null,
  ...over,
});
function details(over: Partial<DetailsInfo> = {}): DetailsInfo {
  return { assignees: [], labels: [], milestone: null, ...DETAILS_QUIET, viewer_can_edit: true, viewer_can_create_labels: true, viewer_login: 'noi', poll_interval_secs: 0, ...over };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const onClose = vi.fn();

async function wait(ms: number) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}
async function settle() {
  for (let i = 0; i < 3; i++) await wait(0);
}
async function mount(component: typeof AddAssigneesDialog, current: DetailsInfo = details()) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.details(7), current);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(component, { sessionId: 7, onClose })));
  });
  await settle();
}
const input = () => container.querySelector<HTMLInputElement>('input')!;
const options = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
const optionTexts = () => options().map((o) => o.textContent?.replace(/^✓/, ''));
const toasts = () => useAppStore.getState().toasts.map((t) => `${t.tone}: ${t.text}`);
const submitBtn = (name: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === name)!;

async function type(value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function key(el: Element, k: string) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
}
// The Enter that confirms an IME conversion: `isComposing`, or `keyCode` 229 alone (checked like the other inputs).
const IME_ENTERS: [string, KeyboardEventInit][] = [
  ['isComposing', { isComposing: true }],
  ['keyCode 229', { keyCode: 229 }],
];
async function imeEnter(el: Element, init: KeyboardEventInit) {
  const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
  await act(async () => void el.dispatchEvent(e));
  return e;
}
async function click(el: HTMLElement) {
  await act(async () => el.click());
  await settle();
}

beforeEach(() => {
  resetDetailsWrites();
  useAppStore.setState({ toasts: [] });
  getDetailsCandidates.mockReset();
  addAssignees.mockReset();
  addLabels.mockReset();
  setMilestone.mockReset();
  onClose.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  useAppStore.setState({ language: 'en' });
  act(() => root.unmount());
  container.remove();
});

describe('AddAssigneesDialog', () => {
  it('lists the candidates (login, then name), asks for the empty query first, and leaves out who is already assigned', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [person('noi', 'Noi'), person('mika'), person('Ken')] });
    await mount(AddAssigneesDialog, details({ assignees: [person('ken')] }));
    expect(getDetailsCandidates).toHaveBeenCalledWith(7, 'assignees', '', expect.anything());
    expect(container.textContent).toContain('Add assignees');
    expect(optionTexts()).toEqual(['noiNoi', 'mika']);
    expect(input().placeholder).toBe('Search people');
  });

  it('searches 250 ms after the last keystroke', async () => {
    getDetailsCandidates.mockImplementation(async (_id, _kind, q) => ({ items: q === '' ? [person('noi')] : [person('mika')] }));
    await mount(AddAssigneesDialog);
    await type('mi');
    await type('mik');
    await wait(100);
    expect(getDetailsCandidates).toHaveBeenCalledTimes(1);
    await wait(250);
    await settle();
    expect(getDetailsCandidates).toHaveBeenLastCalledWith(7, 'assignees', 'mik', expect.anything());
    expect(optionTexts()).toEqual(['mika']);
  });

  it('drops the request of the previous query when the input moves on', async () => {
    const signals: Record<string, AbortSignal | undefined> = {};
    getDetailsCandidates.mockImplementation((_id, _kind, q, signal) => {
      signals[q] = signal;
      return q === 'a' ? new Promise(() => {}) : Promise.resolve({ items: [] });
    });
    await mount(AddAssigneesDialog);
    await type('a');
    await wait(300);
    expect(signals['a']).toBeDefined();
    expect(signals['a']!.aborted).toBe(false);
    await type('ab');
    await wait(300);
    await settle();
    expect(signals['ab']).toBeDefined();
    expect(signals['a']!.aborted).toBe(true);
  });

  it('sends several picks in one Assign and closes', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [person('noi'), person('mika'), person('ken')] });
    addAssignees.mockResolvedValue({ ...details(), assignees: [person('noi'), person('ken')], not_added: [] });
    await mount(AddAssigneesDialog);
    await click(options()[0]);
    await click(options()[2]);
    expect(container.textContent).toContain('2 selected');
    expect(options()[0].getAttribute('aria-selected')).toBe('true');
    await click(submitBtn('Assign'));
    expect(addAssignees).toHaveBeenCalledWith(7, ['noi', 'ken']);
    expect(onClose).toHaveBeenCalled();
    expect((qc.getQueryData(keys.details(7)) as DetailsInfo).assignees.map((a) => a.login)).toEqual(['noi', 'ken']);
  });

  it('closes at once while the request is still going, and leaves the ones on their way out of the next opening (Issue #1247)', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [person('noi'), person('mika'), person('ken')] });
    let done!: (d: AssignedDetailsInfo) => void;
    addAssignees.mockImplementation(() => new Promise((res) => (done = res)));
    await mount(AddAssigneesDialog);
    await click(options()[0]);
    await click(submitBtn('Assign'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useDetailsWrites.getState().pending[7]?.map((p) => p.change)).toEqual([{ kind: 'assignees', add: [person('noi')] }]);
    act(() => root.unmount());
    root = createRoot(container);
    await mount(AddAssigneesDialog); // opened again
    expect(optionTexts()).toEqual(['mika', 'ken']);
    await act(async () => done({ ...details(), assignees: [person('noi')], not_added: [] }));
    await settle();
    expect(useDetailsWrites.getState().pending[7]).toBeUndefined();
    expect(toasts()).toEqual([]);
  });

  it('keeps what GitHub left out for the section line (no toast while it is on screen)', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [person('noi'), person('mika')] });
    addAssignees.mockResolvedValue({ ...details(), assignees: [person('noi')], not_added: ['Mika'] });
    await mount(AddAssigneesDialog);
    await click(options()[0]);
    await click(options()[1]);
    await click(submitBtn('Assign'));
    expect(onClose).toHaveBeenCalled();
    expect(useDetailsWrites.getState().failures['7:assignees']).toEqual({ kind: 'notAdded', logins: ['Mika'] });
    // Nothing shows the section here, so the same words come as a toast.
    expect(toasts()).toEqual(["danger: GitHub didn't add: Mika. They may not have access to this repository."]);
  });

  it('keeps a refusal for the section line, with Retry that sends the same picks again', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [person('noi')] });
    addAssignees.mockRejectedValueOnce(new ApiError(422, 'Could not resolve'));
    await mount(AddAssigneesDialog);
    await click(options()[0]);
    await click(submitBtn('Assign'));
    expect(onClose).toHaveBeenCalled();
    expect(toasts()).toEqual(['danger: GitHub refused the change: Could not resolve']);
    const failure = useDetailsWrites.getState().failures['7:assignees'];
    expect(failure?.kind === 'error' && failure.retry).toBeTruthy();
    addAssignees.mockResolvedValueOnce({ ...details(), assignees: [person('noi')], not_added: [] });
    await act(async () => void (failure?.kind === 'error' && failure.retry?.()));
    await settle();
    expect(addAssignees).toHaveBeenCalledTimes(2);
    expect(addAssignees).toHaveBeenLastCalledWith(7, ['noi']);
    expect(useDetailsWrites.getState().failures['7:assignees']).toBeUndefined();
  });

  it('says so when nobody matches', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [] });
    await mount(AddAssigneesDialog);
    expect(container.textContent).toContain('No matching people');
  });

  it('keys: ArrowDown into the list, Space ticks, Enter in the input sends, Escape closes', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [person('noi'), person('mika')] });
    addAssignees.mockResolvedValue({ ...details(), assignees: [person('mika')], not_added: [] });
    await mount(AddAssigneesDialog);
    await key(input(), 'ArrowDown');
    expect(document.activeElement).toBe(options()[0]);
    await key(options()[0], 'ArrowDown');
    expect(document.activeElement).toBe(options()[1]);
    await key(options()[1], ' ');
    expect(options()[1].getAttribute('aria-selected')).toBe('true');
    await key(options()[1], 'ArrowUp');
    await key(options()[0], 'ArrowUp');
    expect(document.activeElement).toBe(input());
    await key(input(), 'Enter');
    await settle();
    expect(addAssignees).toHaveBeenCalledWith(7, ['mika']);
  });

  describe('closing applies the ticks (§54 「複数選択のダイアログを閉じたら反映する」, Issue #1527)', () => {
    const backdrop = () =>
      act(async () => {
        const el = container.querySelector<HTMLElement>('[data-modal-layer]')!;
        el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        el.click();
      });
    const closers: [string, () => Promise<void>][] = [
      ['Escape', () => key(document.body, 'Escape')],
      ['the ✕', () => act(async () => container.querySelector<HTMLElement>('[aria-label="Close"], button[class*="close" i]')!.click())],
      ['the backdrop', backdrop],
    ];
    beforeEach(() => {
      getDetailsCandidates.mockResolvedValue({ items: [person('noi'), person('mika')] });
      addAssignees.mockResolvedValue({ ...details(), assignees: [person('mika')], not_added: [] });
    });

    it.each(closers)('%s sends the ticks once', async (_how, close) => {
      await mount(AddAssigneesDialog);
      await click(options()[1]);
      await close();
      await settle();
      expect(addAssignees).toHaveBeenCalledTimes(1);
      expect(addAssignees).toHaveBeenCalledWith(7, ['mika']);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it.each(closers)('%s with nothing ticked sends nothing', async (_how, close) => {
      await mount(AddAssigneesDialog);
      await close();
      await settle();
      expect(addAssignees).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('the button sends once; with nothing ticked it does nothing and stays open', async () => {
      await mount(AddAssigneesDialog);
      await click(submitBtn('Assign'));
      expect(addAssignees).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      await click(options()[1]);
      await click(submitBtn('Assign'));
      expect(addAssignees).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('Space ticks without closing', async () => {
      await mount(AddAssigneesDialog);
      await key(options()[0], ' ');
      expect(options()[0].getAttribute('aria-selected')).toBe('true');
      expect(onClose).not.toHaveBeenCalled();
      expect(addAssignees).not.toHaveBeenCalled();
    });

    it('Enter on an option ticks it and sends the ticks with it', async () => {
      await mount(AddAssigneesDialog);
      await key(options()[0], ' ');
      await key(options()[1], 'Enter');
      await settle();
      expect(addAssignees).toHaveBeenCalledTimes(1);
      expect(addAssignees).toHaveBeenCalledWith(7, ['noi', 'mika']);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('Enter on a ticked option does not untick it: the ticks are sent as they are', async () => {
      await mount(AddAssigneesDialog);
      await key(options()[0], ' ');
      await key(options()[0], 'Enter');
      await settle();
      expect(addAssignees).toHaveBeenCalledTimes(1);
      expect(addAssignees).toHaveBeenCalledWith(7, ['noi']);
    });

    it('Enter in the input with nothing ticked sends the first candidate; with the search settling it does nothing', async () => {
      getDetailsCandidates.mockImplementation(async (_id, _kind, q) => ({ items: q === '' ? [person('noi'), person('mika')] : [person('zed')] }));
      await mount(AddAssigneesDialog);
      await type('ze');
      await key(input(), 'Enter'); // debouncing
      expect(addAssignees).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      await wait(300);
      await settle();
      await key(input(), 'Enter');
      await settle();
      expect(addAssignees).toHaveBeenCalledTimes(1);
      expect(addAssignees).toHaveBeenCalledWith(7, ['zed']);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('Enter in the input with nothing ticked does nothing while the search is being fetched', async () => {
      getDetailsCandidates.mockImplementation((_id, _kind, q) =>
        q === '' ? Promise.resolve({ items: [person('noi')] }) : new Promise(() => {}),
      );
      await mount(AddAssigneesDialog);
      await type('ze');
      await wait(300); // the debounce is over; the request is out
      await key(input(), 'Enter');
      await settle();
      expect(addAssignees).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    it('unmounting without a close sends nothing', async () => {
      await mount(AddAssigneesDialog);
      await click(options()[1]);
      act(() => root.unmount());
      root = createRoot(container);
      await settle();
      expect(addAssignees).not.toHaveBeenCalled();
    });
  });

  it.each(IME_ENTERS)('the Enter confirming an IME conversion (%s) neither ticks the first one nor sends', async (_name, init) => {
    getDetailsCandidates.mockResolvedValue({ items: [person('noi'), person('mika')] });
    await mount(AddAssigneesDialog);
    const e = await imeEnter(input(), init);
    expect(e.defaultPrevented).toBe(false);
    expect(options()[0].getAttribute('aria-selected')).not.toBe('true');
    await click(options()[1]);
    await imeEnter(input(), init);
    await settle();
    expect(addAssignees).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(options().map((o) => o.getAttribute('aria-selected'))).toEqual(['false', 'true']);
    addAssignees.mockResolvedValue({ ...details(), assignees: [person('mika')], not_added: [] });
    await key(input(), 'Enter');
    await settle();
    expect(addAssignees).toHaveBeenCalledWith(7, ['mika']);
  });
});

describe('AddLabelsDialog', () => {
  it('lists the labels with their colour dot and description, leaves out the ones on the PR, and sends them with Apply', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [label('bug', 'Something is broken'), label('docs'), label('Wontfix')] });
    addLabels.mockResolvedValue(details({ labels: [label('bug'), label('docs')] }));
    await mount(AddLabelsDialog, details({ labels: [label('wontfix')] }));
    expect(getDetailsCandidates).toHaveBeenCalledWith(7, 'labels', '', expect.anything());
    expect(optionTexts()).toEqual(['bugSomething is broken', 'docs']);
    expect(options()[0].querySelector<HTMLElement>('span[aria-hidden]:not(:first-child)')).not.toBeNull();
    await click(options()[0]);
    await click(options()[1]);
    await click(submitBtn('Apply'));
    expect(addLabels).toHaveBeenCalledWith(7, ['bug', 'docs']);
    expect(onClose).toHaveBeenCalled();
  });

  it('says so when no label matches', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [] });
    await mount(AddLabelsDialog);
    expect(container.textContent).toContain('No matching labels');
  });
});

// Creating a label from the dialog (Issue #1066, docs/design.md §54 「ラベルを作る」).
describe('AddLabelsDialog: creating a label', () => {
  const FIRST = 'b60205'; // Math.random() = 0
  const SECOND = 'd93f0b'; // the next draw, with the first left out
  const dotColor = (o: HTMLElement) => o.querySelector<HTMLElement>('span[aria-hidden]:not(:first-child)')!.style.backgroundColor;
  const isColor = (css: string, hex: string) => {
    const n = parseInt(hex, 16);
    return css.toLowerCase() === `#${hex}` || css === `rgb(${n >> 16}, ${(n >> 8) & 255}, ${n & 255})`;
  };
  const answer = (q: string, items: DetailsLabel[]) => ({ items: q === '' ? [label('docs')] : items });

  async function typeSettled(value: string) {
    await type(value);
    await wait(300);
    await settle();
  }

  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    getDetailsCandidates.mockImplementation(async (_id, _kind, q) => answer(q, []));
  });
  afterEach(() => vi.restoreAllMocks());

  it('adds a Create label row at the end once the search has settled, with the colour dot', async () => {
    getDetailsCandidates.mockImplementation(async (_id, _kind, q) => answer(q, [label('release-notes')]));
    await mount(AddLabelsDialog);
    expect(optionTexts()).toEqual(['docs']); // an empty input never offers one
    await typeSettled('rel');
    expect(optionTexts()).toEqual(['release-notes', '+Create label "rel"']);
    const create = options()[1];
    expect(create.getAttribute('aria-label')).toBe('Create label "rel"');
    expect(create.getAttribute('aria-selected')).toBe('false');
    expect(isColor(dotColor(create), FIRST)).toBe(true);
  });

  it('offers it alone when nothing matches (not the empty-result line), and trims the name', async () => {
    await mount(AddLabelsDialog);
    await typeSettled('  needs design ');
    expect(optionTexts()).toEqual(['+Create label "needs design"']);
    expect(container.textContent).not.toContain('No matching labels');
  });

  it.each([
    ['a label already on the PR, any case', 'BUG', details({ labels: [label('bug')] }), [], 'No matching labels'],
    ['a candidate in another case', 'BUG', details(), [label('bug')], 'bug'],
    ['only spaces', '   ', details(), [], 'docs'],
    ['a viewer who cannot create labels', 'new', details({ viewer_can_create_labels: false }), [label('newer')], 'newer'],
  ])('offers nothing for %s, once the search is in', async (_what, typed, current, found, shown) => {
    getDetailsCandidates.mockImplementation(async (_id, _kind, q) => answer(q, found));
    await mount(AddLabelsDialog, current);
    await typeSettled(typed);
    expect(getDetailsCandidates).toHaveBeenLastCalledWith(7, 'labels', typed.trim(), expect.anything());
    expect(container.textContent).toContain(shown); // the fetch is done: its rows (or the empty line) are on screen
    expect(options().some((o) => o.getAttribute('aria-label')?.startsWith('Create label'))).toBe(false);
  });

  it('does not offer a name already picked as a new label, in another case', async () => {
    await mount(AddLabelsDialog);
    await typeSettled('fresh');
    await click(options()[0]);
    await typeSettled('FRESH');
    expect(getDetailsCandidates).toHaveBeenLastCalledWith(7, 'labels', 'FRESH', expect.anything());
    expect(optionTexts()).toEqual(['freshNew']);
  });

  it('keeps one row when the label created before a failure comes back as a candidate', async () => {
    addLabels.mockRejectedValue(new ApiError(422, 'boom'));
    await mount(AddLabelsDialog);
    await typeSettled('fresh');
    await click(options()[0]);
    getDetailsCandidates.mockImplementation(async (_id, _kind, q) => answer(q, [label('fresh')]));
    await click(submitBtn('Apply'));
    await typeSettled('fresh ');
    expect(optionTexts()).toEqual(['freshNew']); // not also `fresh`
    expect(container.textContent).toContain('1 selected');
  });

  it('keeps a candidate that differs only in case visible: GitHub treats it as another label', async () => {
    await mount(AddLabelsDialog);
    await typeSettled('fresh');
    await click(options()[0]);
    getDetailsCandidates.mockImplementation(async (_id, _kind, q) => answer(q, [label('Fresh')]));
    await typeSettled('fres');
    expect(optionTexts()).toEqual(['freshNew', 'Fresh', '+Create label "fres"']);
  });

  it('does not show it while typing (debounce) or while the candidates are being fetched', async () => {
    let release!: () => void;
    getDetailsCandidates.mockImplementation(
      (_id, _kind, q) =>
        q === ''
          ? Promise.resolve({ items: [label('docs')] })
          : new Promise((resolve) => {
              release = () => resolve({ items: [] });
            }),
    );
    await mount(AddLabelsDialog);
    await type('new');
    expect(container.textContent).not.toContain('Create label'); // debouncing: the list of the empty query is stale
    await wait(300); // fetching
    expect(container.textContent).not.toContain('Create label');
    await act(async () => release());
    await settle();
    expect(optionTexts()).toEqual(['+Create label "new"']);
  });

  it.each([
    ['Space', (o: HTMLElement) => key(o, ' ')],
    ['a click', (o: HTMLElement) => click(o)],
  ])('%s picks it: it becomes a New row at the top, and picking that again removes it', async (_how, pick) => {
    await mount(AddLabelsDialog);
    await typeSettled('fresh');
    await pick(options()[0]);
    expect(optionTexts()).toEqual(['freshNew']);
    const row = options()[0];
    expect(row.getAttribute('aria-selected')).toBe('true');
    expect(row.getAttribute('aria-label')).toBe('fresh, New');
    expect(row.textContent).toMatch(/^✓/);
    expect(container.textContent).toContain('1 selected');
    // Still there when the search moves on, and the same name is not offered twice.
    await typeSettled('fresh2');
    expect(optionTexts()?.[0]).toBe('freshNew');
    await typeSettled('fresh');
    expect(options().some((o) => o.getAttribute('aria-label')?.startsWith('Create label'))).toBe(false);
    await pick(options()[0]);
    expect(options().some((o) => o.textContent?.includes('New'))).toBe(false);
    expect(container.textContent).not.toContain('1 selected');
  });

  it('Enter on it picks it, draws the next colour, and sends it to be created with its colour, then closes', async () => {
    addLabels.mockResolvedValue(details({ labels: [label('fresh')] }));
    await mount(AddLabelsDialog);
    await typeSettled('fresh');
    const random = vi.mocked(Math.random);
    const before = random.mock.calls.length; // the draw on opening
    await key(options()[0], 'Enter');
    await settle();
    expect(random.mock.calls.length).toBe(before + 1); // `onToggle` drew again
    expect(addLabels).toHaveBeenCalledTimes(1);
    expect(addLabels).toHaveBeenCalledWith(7, [], [{ name: 'fresh', color: FIRST }]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Enter in the input with only the create row shown (nothing ticked) creates and applies it, once, and closes', async () => {
    addLabels.mockResolvedValue(details({ labels: [label('fresh')] }));
    await mount(AddLabelsDialog);
    await typeSettled('fresh');
    expect(optionTexts()).toEqual(['+Create label "fresh"']);
    await key(input(), 'Enter');
    await settle();
    expect(addLabels).toHaveBeenCalledTimes(1);
    expect(addLabels).toHaveBeenCalledWith(7, [], [{ name: 'fresh', color: FIRST }]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Escape with it picked still creates and applies it, once', async () => {
    addLabels.mockResolvedValue(details({ labels: [label('fresh')] }));
    await mount(AddLabelsDialog);
    await typeSettled('fresh');
    await click(options()[0]);
    await key(document.body, 'Escape');
    await settle();
    expect(addLabels).toHaveBeenCalledTimes(1);
    expect(addLabels).toHaveBeenCalledWith(7, [], [{ name: 'fresh', color: FIRST }]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('draws the colour once on opening, keeps it while typing, and draws again (not the same) after a new label is picked', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.99);
    await mount(AddLabelsDialog);
    expect(random).toHaveBeenCalledTimes(1);
    await typeSettled('a');
    await typeSettled('ab');
    expect(random).toHaveBeenCalledTimes(1);
    const last = 'd4c5f9';
    expect(isColor(dotColor(options()[0]), last)).toBe(true);
    await click(options()[0]);
    expect(random).toHaveBeenCalledTimes(2);
    expect(isColor(dotColor(options()[0]), last)).toBe(true); // the picked one keeps its own
    await typeSettled('abc');
    const next = dotColor(options().find((o) => o.getAttribute('aria-label')?.startsWith('Create label'))!);
    expect(isColor(next, last)).toBe(false);
  });

  it('draws again only for a new label, not for an existing one', async () => {
    getDetailsCandidates.mockImplementation(async (_id, _kind, q) => answer(q, [label('release-notes')]));
    const random = vi.spyOn(Math, 'random');
    await mount(AddLabelsDialog);
    await click(options()[0]);
    expect(random).toHaveBeenCalledTimes(1);
  });

  it('sends the existing picks as names and the new ones as create with their colour, then closes', async () => {
    addLabels.mockResolvedValue(details({ labels: [label('docs'), label('fresh')] }));
    await mount(AddLabelsDialog);
    await click(options()[0]); // docs
    await typeSettled('fresh');
    await click(options()[0]); // Create label "fresh" (colour FIRST)
    await typeSettled('other');
    await click(options()[options().length - 1]);
    await click(submitBtn('Apply'));
    expect(addLabels).toHaveBeenCalledWith(7, ['docs'], [
      { name: 'fresh', color: FIRST },
      { name: 'other', color: SECOND },
    ]);
    expect(onClose).toHaveBeenCalled();
  });

  it('closes on a refusal, keeps why for the section line, and reads the list and candidates again', async () => {
    addLabels.mockRejectedValue(new ApiError(422, 'Name is too long (maximum is 50 characters)'));
    await mount(AddLabelsDialog);
    await typeSettled('fresh');
    await click(options()[0]);
    const callsBefore = getDetailsCandidates.mock.calls.length;
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    await click(submitBtn('Apply'));
    await settle();
    expect(toasts()).toEqual(['danger: GitHub refused the change: Name is too long (maximum is 50 characters)']);
    expect(onClose).toHaveBeenCalled();
    const keysInvalidated = invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(keysInvalidated).toContain(JSON.stringify(keys.details(7)));
    expect(keysInvalidated).toContain(JSON.stringify(keys.detailsCandidatesAll(7)));
    expect(getDetailsCandidates.mock.calls.length).toBeGreaterThan(callsBefore);
  });
});

describe('SetMilestoneDialog', () => {
  it('closing with Escape or the ✕ sends nothing (single choice: only choosing sends)', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [milestone(3, 'v1.2')] });
    await mount(SetMilestoneDialog);
    await key(document.body, 'Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => container.querySelector<HTMLElement>('[aria-label="Close"], button[class*="close" i]')!.click());
    expect(onClose).toHaveBeenCalledTimes(2);
    await settle();
    expect(setMilestone).not.toHaveBeenCalled();
  });

  it('sets the chosen milestone at once on a click and closes', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [milestone(3, 'v1.2', { due_on: '2026-12-01T00:00:00Z' }), milestone(4, 'v2')] });
    setMilestone.mockResolvedValue(details({ milestone: milestone(3, 'v1.2') }));
    await mount(SetMilestoneDialog, details({ milestone: milestone(9, 'old') }));
    expect(getDetailsCandidates).toHaveBeenCalledWith(7, 'milestones', '', expect.anything());
    expect(optionTexts()).toEqual(['v1.22026-12-01', 'v2']);
    expect(container.querySelector('[role="listbox"][aria-multiselectable]')).toBeNull(); // single choice, no tick boxes
    expect(options()[0].textContent).not.toMatch(/^✓/);
    await click(options()[0]);
    expect(setMilestone).toHaveBeenCalledWith(7, 3);
    expect(onClose).toHaveBeenCalled();
  });

  it('closes at once while sending; the chosen one is the one shown and left out, and the next is sent after it (Issue #1247)', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [milestone(3, 'v1.2'), milestone(4, 'v2')] });
    const done: Array<(d: DetailsInfo) => void> = [];
    setMilestone.mockImplementation(() => new Promise((res) => done.push(res)));
    await mount(SetMilestoneDialog);
    await click(options()[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(setMilestone).toHaveBeenCalledWith(7, 3);
    // Opened again while it goes out: the one on its way is left out; choosing another waits for the first.
    act(() => root.unmount());
    root = createRoot(container);
    await mount(SetMilestoneDialog);
    expect(optionTexts()).toEqual(['v2']);
    await click(options()[0]);
    expect(setMilestone).toHaveBeenCalledTimes(1);
    expect(useDetailsWrites.getState().pending[7]?.map((p) => p.change)).toEqual([
      { kind: 'milestone', value: milestone(3, 'v1.2') },
      { kind: 'milestone', value: milestone(4, 'v2') },
    ]);
    await act(async () => done[0](details({ milestone: milestone(3, 'v1.2') })));
    await settle();
    expect(setMilestone).toHaveBeenCalledTimes(2);
    expect(setMilestone).toHaveBeenLastCalledWith(7, 4);
    await act(async () => done[1](details({ milestone: milestone(4, 'v2') })));
    await settle();
    expect(useDetailsWrites.getState().pending[7]).toBeUndefined();
  });

  it('marks a closed milestone and leaves out the current one', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [milestone(3, 'v1.0', { state: 'closed' }), milestone(9, 'current')] });
    await mount(SetMilestoneDialog, details({ milestone: milestone(9, 'current') }));
    expect(optionTexts()).toEqual(['v1.0Closed']);
  });

  it('Enter in the input chooses the first one; a refusal comes as a toast with nothing on screen to show it', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [milestone(3, 'v1.2')] });
    setMilestone.mockRejectedValue(new ApiError(502, 'GitHub request failed'));
    await mount(SetMilestoneDialog);
    await key(input(), 'Enter');
    await settle();
    expect(setMilestone).toHaveBeenCalledWith(7, 3);
    expect(toasts()).toEqual(['danger: Failed to update the pull request: GitHub request failed']);
    expect(onClose).toHaveBeenCalled();
  });

  it.each(IME_ENTERS)('the Enter confirming an IME conversion (%s) does not choose the first one', async (_name, init) => {
    getDetailsCandidates.mockResolvedValue({ items: [milestone(3, 'v1.2')] });
    await mount(SetMilestoneDialog);
    const e = await imeEnter(input(), init);
    await settle();
    expect(e.defaultPrevented).toBe(false);
    expect(setMilestone).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    setMilestone.mockResolvedValue(details({ milestone: milestone(3, 'v1.2') }));
    await key(input(), 'Enter');
    await settle();
    expect(setMilestone).toHaveBeenCalledWith(7, 3);
  });

  it('says so when no milestone matches', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [] });
    await mount(SetMilestoneDialog);
    expect(container.textContent).toContain('No matching milestones');
  });
});

describe('the Details dialogs in Japanese', () => {
  beforeEach(() => useAppStore.setState({ language: 'ja' }));

  it('words the title, the search, the buttons and the empty result', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [] });
    await mount(AddAssigneesDialog);
    expect(container.textContent).toContain('担当者を追加');
    expect(input().placeholder).toBe('人を検索');
    expect(container.textContent).toContain('一致する人はいません');
    expect(submitBtn('追加する')).toBeDefined();
    act(() => root.unmount());
    root = createRoot(container);
    await mount(AddLabelsDialog);
    expect(container.textContent).toContain('ラベルを追加');
    expect(container.textContent).toContain('一致するラベルはありません');
    expect(submitBtn('付ける')).toBeDefined();
    act(() => root.unmount());
    root = createRoot(container);
    await mount(SetMilestoneDialog);
    expect(container.textContent).toContain('マイルストーンを設定');
    expect(container.textContent).toContain('一致するマイルストーンはありません');
  });

  it('words what GitHub left out and a refusal', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [person('mika')] });
    addAssignees.mockResolvedValueOnce({ ...details(), not_added: ['mika'] });
    await mount(AddAssigneesDialog);
    await click(options()[0]);
    await click(submitBtn('追加する'));
    expect(toasts()).toEqual(['danger: mikaは追加されませんでした。このリポジトリにアクセスできない可能性があります']);
    getDetailsCandidates.mockResolvedValue({ items: [person('ken')] });
    addAssignees.mockRejectedValueOnce(new ApiError(422, 'x'));
    act(() => root.unmount());
    root = createRoot(container);
    await mount(AddAssigneesDialog);
    await click(options()[0]);
    await click(submitBtn('追加する'));
    expect(toasts()[1]).toBe('danger: GitHubが変更を拒否しました（x）');
  });
});
