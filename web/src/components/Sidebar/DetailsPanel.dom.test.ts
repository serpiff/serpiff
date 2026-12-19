// @vitest-environment happy-dom
//
// The Details panel (Issue #1055, docs/design.md §54): the sections in order with their `+`, the Assignees /
// Labels / Milestone rows and empty states, `×` and `assign yourself` only with `viewer_can_edit`, the answer
// of a change replacing the cache, a failure as one line above the rows, `not_added`, and the dialogs opening
// from the `+` and closing with the permission. The panel reads caches `SidebarPanels` fills, so the tests
// seed them. The dialogs' own behaviour is in `DetailsDialogs.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { AssignedDetailsInfo, DetailsInfo, ReviewersInfo } from '../../api/types';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';
import { DetailsPanel } from './DetailsPanel';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));
vi.mock('./RequestReviewersDialog', () => ({ RequestReviewersDialog: () => createElement('div', { role: 'dialog' }, 'request dialog') }));
vi.mock('./DetailsDialogs', () => ({
  AddAssigneesDialog: () => createElement('div', { role: 'dialog' }, 'assignees dialog'),
  AddLabelsDialog: () => createElement('div', { role: 'dialog' }, 'labels dialog'),
  SetMilestoneDialog: () => createElement('div', { role: 'dialog' }, 'milestone dialog'),
}));

const addAssignees = vi.fn<(id: number, logins: string[]) => Promise<AssignedDetailsInfo>>();
const removeAssignees = vi.fn<(id: number, logins: string[]) => Promise<DetailsInfo>>();
const removeLabels = vi.fn<(id: number, names: string[]) => Promise<DetailsInfo>>();
const setMilestone = vi.fn<(id: number, number: number | null) => Promise<DetailsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  addAssignees: (id: number, logins: string[]) => addAssignees(id, logins),
  removeAssignees: (id: number, logins: string[]) => removeAssignees(id, logins),
  removeLabels: (id: number, names: string[]) => removeLabels(id, names),
  setMilestone: (id: number, number: number | null) => setMilestone(id, number),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REVIEWERS: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
function details(over: Partial<DetailsInfo> = {}): DetailsInfo {
  return {
    assignees: [{ login: 'mika', name: 'Mika Dev', avatar_url: null, bot: false }],
    labels: [{ name: 'bug', color: 'd73a4a', description: 'Something is broken' }],
    milestone: { number: 3, title: 'v1.2', state: 'open', due_on: '2026-12-01T00:00:00Z' },
    ...DETAILS_QUIET,
    viewer_can_edit: true,
    viewer_can_create_labels: true,
    viewer_login: 'noi',
    poll_interval_secs: 0,
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
async function mount(data: DetailsInfo | null, reviewers: ReviewersInfo | null = REVIEWERS) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (data) qc.setQueryData(keys.details(7), data);
  if (reviewers) qc.setQueryData(keys.reviewers(7), reviewers);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DetailsPanel, { sessionId: 7, shown: true })));
  });
  await settle();
}
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const section = (id: string) => container.querySelector<HTMLElement>(`[data-details-section="${id}"]`)!;
const click = async (el: HTMLElement) => {
  await act(async () => el.click());
  await settle();
};

beforeEach(() => {
  addAssignees.mockReset();
  removeAssignees.mockReset();
  removeLabels.mockReset();
  setMilestone.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('DetailsPanel — sections', () => {
  it('stacks Reviewers, Assignees, Labels, Projects, Milestone, Development, Notifications, Participants and Lock, each with its own +', async () => {
    await mount(details());
    const sections = [...container.querySelectorAll('section')];
    expect(sections.map((s) => s.querySelector('h3')?.textContent)).toEqual([
      'Reviewers',
      'Assignees',
      'Labels',
      'Projects',
      'Milestone',
      'Development',
      'Notifications',
      'Participants 0', // the count is faint, after the name
      undefined, // Lock conversation has no heading
    ]);
    expect(sections.map((s) => s.querySelector('button[aria-haspopup="dialog"]')?.getAttribute('aria-label'))).toEqual([
      'Request reviewers',
      'Add assignees',
      'Add labels',
      undefined, // Projects: no + until its own read says the viewer can edit and the scope is there
      'Set milestone',
      undefined, // Development, Notifications, Participants: no +
      undefined,
      undefined,
      null, // the Lock conversation button opens a dialog but is not a +
    ]);
  });

  it('shows an assignee by login with the name as title, a label with its colour dot and description, a milestone with its due date', async () => {
    await mount(details());
    const a = section('assignees').querySelector('li')!;
    expect(a.textContent).toBe('mika');
    expect(a.title).toBe('Mika Dev');
    const l = section('labels').querySelector('li')!;
    expect(l.textContent).toBe('bug');
    expect(l.title).toBe('Something is broken');
    expect(l.querySelector<HTMLElement>('span[aria-hidden]')!.style.backgroundColor).toBe('#d73a4a');
    const m = section('milestone').querySelector('li')!;
    expect(m.textContent).toBe('v1.2');
    expect(m.title).toBe('Due 2026-12-01');
  });

  it('adds Closed after a closed milestone', async () => {
    await mount(details({ milestone: { number: 3, title: 'v1.0', state: 'closed', due_on: null } }));
    const m = section('milestone').querySelector('li')!;
    expect(m.textContent).toBe('v1.0 Closed');
    expect(m.title).toBe('');
  });

  it('words the empty states, with assign yourself for someone who can edit', async () => {
    await mount(details({ assignees: [], labels: [], milestone: null }));
    expect(section('assignees').textContent).toContain('No one');
    expect(section('assignees').querySelector('button:not([aria-haspopup])')?.textContent).toBe('assign yourself');
    expect(section('labels').textContent).toContain('None yet');
    expect(section('milestone').textContent).toContain('No milestone');
  });

  it('shows no +, ×, or assign yourself without viewer_can_edit (Reviewers keeps its own rule)', async () => {
    await mount(details({ viewer_can_edit: false }));
    expect(button('Add assignees')).toBeNull();
    expect(button('Add labels')).toBeNull();
    expect(button('Set milestone')).toBeNull();
    expect(button('Remove assignee mika')).toBeNull();
    expect(button('Remove label bug')).toBeNull();
    expect(button('Remove milestone v1.2')).toBeNull();
    expect(button('Request reviewers')).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await mount(details({ viewer_can_edit: false, assignees: [] }));
    expect(section('assignees').querySelector('button')).toBeNull();
  });

  it('shows a loading line, then a failed read, in place of the three sections', async () => {
    await mount(null);
    // Reviewers and Projects (a request of its own) stay; the other three are the one loading line.
    expect(container.querySelectorAll('section')).toHaveLength(2);
    expect(container.textContent).toContain('Loading details…');
    await act(async () => {
      await qc.fetchQuery({ queryKey: keys.details(7), queryFn: () => Promise.reject(new ApiError(502, 'boom')) }).catch(() => undefined);
    });
    await settle();
    expect(container.textContent).toContain('Failed to load details: boom');
  });
});

describe('DetailsPanel — changes', () => {
  it('× on an assignee removes it and the answer replaces the cached details', async () => {
    removeAssignees.mockResolvedValue(details({ assignees: [] }));
    await mount(details());
    await click(button('Remove assignee mika')!);
    expect(removeAssignees).toHaveBeenCalledWith(7, ['mika']);
    expect(section('assignees').textContent).toContain('No one');
    expect((qc.getQueryData(keys.details(7)) as DetailsInfo).assignees).toEqual([]);
  });

  it('× on a label and on the milestone', async () => {
    removeLabels.mockResolvedValue(details({ labels: [] }));
    setMilestone.mockResolvedValue(details({ labels: [], milestone: null }));
    await mount(details());
    await click(button('Remove label bug')!);
    expect(removeLabels).toHaveBeenCalledWith(7, ['bug']);
    await click(button('Remove milestone v1.2')!);
    expect(setMilestone).toHaveBeenCalledWith(7, null);
    expect(section('labels').textContent).toContain('None yet');
    expect(section('milestone').textContent).toContain('No milestone');
  });

  it('assign yourself sends the viewer', async () => {
    addAssignees.mockResolvedValue({ ...details(), assignees: [{ login: 'noi', name: null, avatar_url: null, bot: false }], not_added: [] });
    await mount(details({ assignees: [] }));
    await click(section('assignees').querySelector<HTMLButtonElement>('button:not([aria-haspopup])')!);
    expect(addAssignees).toHaveBeenCalledWith(7, ['noi']);
    expect(section('assignees').querySelector('li')?.textContent).toBe('noi');
  });

  it('says what GitHub left out when assign yourself is silently ignored', async () => {
    addAssignees.mockResolvedValue({ ...details({ assignees: [] }), not_added: ['noi'] });
    await mount(details({ assignees: [] }));
    await click(section('assignees').querySelector<HTMLButtonElement>('button:not([aria-haspopup])')!);
    expect(section('assignees').textContent).toContain("GitHub didn't add: noi. They may not have access to this repository.");
  });

  it('puts a failure on one line above the rows: 422 is a refusal, the rest a plain failure', async () => {
    removeLabels.mockRejectedValueOnce(new ApiError(422, 'Could not resolve')).mockRejectedValueOnce(new ApiError(502, 'GitHub request failed'));
    await mount(details());
    await click(button('Remove label bug')!);
    expect(section('labels').querySelector('[role="alert"]')?.textContent).toBe('GitHub refused the change: Could not resolve');
    expect(section('labels').querySelector('li')).not.toBeNull();
    await click(button('Remove label bug')!);
    expect(section('labels').querySelector('[role="alert"]')?.textContent).toBe('Failed to update the pull request: GitHub request failed');
  });

  it('keeps the button focusable but ignores a second press while the row runs', async () => {
    let resolve!: (d: DetailsInfo) => void;
    removeLabels.mockReturnValue(new Promise((r) => (resolve = r)));
    await mount(details());
    const b = button('Remove label bug')!;
    await click(b);
    await click(b);
    expect(removeLabels).toHaveBeenCalledTimes(1);
    expect(b.getAttribute('aria-disabled')).toBe('true');
    await act(async () => resolve(details({ labels: [] })));
    await settle();
  });

  it('puts the focus back on the section when the removed row took it along', async () => {
    removeLabels.mockResolvedValue(details({ labels: [] }));
    await mount(details());
    const b = button('Remove label bug')!;
    act(() => b.focus());
    await click(b);
    expect(document.activeElement).toBe(section('labels').querySelector('[tabindex="-1"]'));
  });
});

describe('DetailsPanel — dialogs', () => {
  it('opens the dialog of the section whose + is pressed', async () => {
    await mount(details());
    await click(button('Add assignees')!);
    expect(container.querySelector('[role="dialog"]')?.textContent).toBe('assignees dialog');
  });

  it.each([
    ['Request reviewers', 'request dialog'],
    ['Add labels', 'labels dialog'],
    ['Set milestone', 'milestone dialog'],
  ])('%s opens its dialog', async (label, text) => {
    await mount(details());
    await click(button(label)!);
    expect(container.querySelector('[role="dialog"]')?.textContent).toBe(text);
  });

  it('closes a Details dialog when viewer_can_edit goes, and the reviewers one when viewer_can_request goes', async () => {
    await mount(details());
    await click(button('Add labels')!);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => qc.setQueryData(keys.details(7), details({ viewer_can_edit: false })));
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await click(button('Request reviewers')!);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => qc.setQueryData(keys.reviewers(7), { ...REVIEWERS, viewer_can_request: false }));
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});

// docs/design.md §94: from outside Details is read-only, and has no Projects section.
describe('DetailsPanel — over a remote connection', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('has the +, × and the Projects section locally, and none of them through a .ts.net host', async () => {
    await mount(details());
    expect(button('Add assignees')).not.toBeNull();
    expect(button('Remove assignee mika')).not.toBeNull();
    expect(container.querySelector('[data-details-section="projects"]')).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    await mount(details());
    for (const label of ['Request reviewers', 'Add assignees', 'Add labels', 'Set milestone', 'Remove assignee mika', 'Remove label bug', 'Remove milestone v1.2']) {
      expect(button(label), label).toBeNull();
    }
    expect(container.querySelector('[data-details-section="projects"]')).toBeNull();
    expect(container.textContent).toContain('mika');
  });
});
