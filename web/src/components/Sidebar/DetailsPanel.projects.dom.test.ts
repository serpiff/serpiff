// @vitest-environment happy-dom
//
// The Projects section of the Details panel (Issue #1056, docs/design.md §55): the rows (`Closed`, the
// `<owner>/<number>` title, the Status line and its button), the empty state, `×` and Status only for a viewer
// who may edit AND may update that project, the missing token scope (a read hides the rows, a refused write
// is a line in the section), a read's failure staying inside the section, and the list being re-read after a
// failed write (a 422 included). The panel reads the caches `SidebarPanels` fills, so the tests seed them.

import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { apiErrorWithCode } from '../../api/apiErrorWithCode';
import { keys } from '../../api/queries';
import type { DetailsInfo, DetailsProjectItem, DetailsProjectsInfo, ReviewersInfo } from '../../api/types';
import { DetailsPanel } from './DetailsPanel';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));
vi.mock('./RequestReviewersDialog', () => ({ RequestReviewersDialog: () => createElement('div', { role: 'dialog' }, 'request dialog') }));
vi.mock('./DetailsDialogs', () => ({
  AddAssigneesDialog: () => null,
  AddLabelsDialog: () => null,
  SetMilestoneDialog: () => null,
  AddToProjectsDialog: () => createElement('div', { role: 'dialog' }, 'projects dialog'),
  SetProjectStatusDialog: ({ item, onClose }: { item: DetailsProjectItem; onClose: () => void }) =>
    createElement('div', { role: 'dialog' }, `status dialog ${item.item_id}`, createElement('button', { 'data-pick': '', onClick: onClose }, 'pick')),
}));

const getDetailsProjects = vi.fn<() => Promise<DetailsProjectsInfo>>();
const removeFromProjects = vi.fn<(id: number, items: Array<{ project_id: string; item_id: string }>) => Promise<DetailsProjectsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getDetailsProjects: () => getDetailsProjects(),
  removeFromProjects: (id: number, items: Array<{ project_id: string; item_id: string }>) => removeFromProjects(id, items),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REVIEWERS: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
const DETAILS: DetailsInfo = {
  assignees: [],
  labels: [],
  milestone: null,
  ...DETAILS_QUIET,
  viewer_can_edit: true,
  viewer_can_create_labels: true,
  viewer_login: 'noi',
  poll_interval_secs: 0,
};
const OPTIONS = [
  { id: 'o1', name: 'Todo', color: 'GREEN' as const },
  { id: 'o2', name: 'Done', color: 'PURPLE' as const },
];
function item(id: string, title: string, over: Partial<DetailsProjectItem> = {}, project: Partial<DetailsProjectItem['project']> = {}): DetailsProjectItem {
  return {
    item_id: `item-${id}`,
    project: { id: `P${id}`, number: Number(id), title, url: 'https://x', owner_login: 'acme', closed: false, viewer_can_update: true, ...project },
    status: { option_id: 'o1', name: 'Todo', color: 'GREEN' },
    status_field: { id: 'F', options: OPTIONS },
    ...over,
  };
}
function projects(items: DetailsProjectItem[] = [item('1', 'Roadmap')], over: Partial<DetailsProjectsInfo> = {}): DetailsProjectsInfo {
  return { items, scope_missing: false, hidden_count: 0, viewer_can_edit: true, poll_interval_secs: 0, token_source: 'gh', ...over };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let unsubscribe: (() => void) | undefined;

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
async function mount(data: DetailsProjectsInfo | null) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.details(7), DETAILS);
  qc.setQueryData(keys.reviewers(7), REVIEWERS);
  if (data) qc.setQueryData(keys.detailsProjects(7), data);
  // `SidebarPanels` is the enabled observer in the app; an invalidate only refetches active queries.
  unsubscribe = new QueryObserver(qc, { queryKey: keys.detailsProjects(7), queryFn: () => getDetailsProjects(), staleTime: Infinity }).subscribe(
    () => undefined,
  );
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DetailsPanel, { sessionId: 7, shown: true })));
  });
  await settle();
}
const section = () => container.querySelector<HTMLElement>('[data-details-section="projects"]')!;
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const click = async (el: HTMLElement) => {
  await act(async () => el.click());
  await settle();
};

beforeEach(() => {
  getDetailsProjects.mockReset().mockResolvedValue(projects());
  removeFromProjects.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
  act(() => root.unmount());
  container.remove();
});

describe('Projects section — rows', () => {
  it('sits between Labels and Milestone with its own +', async () => {
    await mount(projects());
    expect([...container.querySelectorAll('section h3')].map((h) => h.textContent)).toEqual([
      'Reviewers',
      'Assignees',
      'Labels',
      'Projects',
      'Milestone',
      'Development',
      'Notifications',
      'Participants 0',
    ]);
    expect(section().querySelector('button[aria-haspopup="dialog"]')?.getAttribute('title')).toBe('Add to projects');
    await click(button('Add to projects')!);
    expect(container.querySelector('[role="dialog"]')?.textContent).toBe('projects dialog');
  });

  it('shows the name, owner/number as title, and a Status line with its button', async () => {
    await mount(projects([item('1', 'Roadmap')]));
    const li = section().querySelector('li')!;
    expect(li.title).toBe('acme/1');
    expect(li.textContent).toBe('RoadmapStatus: Todo');
    const status = button('Set status in Roadmap')!;
    expect(status.title).toBe('Set status in Roadmap');
    expect(status.dataset.size).toBe('xs');
    expect(status.querySelector<HTMLElement>('span[aria-hidden]')!.style.backgroundColor).toBe('var(--ok)');
    await click(status);
    expect(container.querySelector('[role="dialog"]')?.textContent).toBe('status dialog item-1pick');
  });

  it('wraps the dot and the name in one value span, for the button and for a read-only row (Issue #1207)', async () => {
    await mount(projects([item('1', 'Mine'), item('2', 'Theirs', {}, { viewer_can_update: false })]));
    const mine = button('Set status in Mine')!.querySelector<HTMLElement>('[class*="statusValue"]')!;
    expect(mine.textContent).toBe('Todo');
    expect(mine.querySelector('span[aria-hidden]')).not.toBeNull();
    const theirs = [...section().querySelectorAll('li')][1].querySelector<HTMLElement>('[class*="statusLine"] > [class*="statusValue"]')!;
    expect(theirs.textContent).toBe('Todo');
    expect(theirs.querySelector('span[aria-hidden]')).not.toBeNull();
  });

  it('puts the name in its own span, and gives the read-only row the whole name as its title (Issue #1223)', async () => {
    await mount(projects([item('1', 'Mine'), item('2', 'Theirs', {}, { viewer_can_update: false }), item('3', 'Unset', { status: null }, { viewer_can_update: false })]));
    const name = button('Set status in Mine')!.querySelector<HTMLElement>('[class*="statusName"]')!;
    expect(name.textContent).toBe('Todo');
    expect(name.title).toBe('');
    const rows = [...section().querySelectorAll('li')];
    const theirs = rows[1].querySelector<HTMLElement>('[class*="projectBody"] > [class*="status"]')!;
    expect(theirs.title).toBe('Todo');
    expect(theirs.querySelector('[class*="statusName"]')!.textContent).toBe('Todo');
    expect(rows[2].querySelector<HTMLElement>('[class*="projectBody"] > [class*="status"]')!.title).toBe('None');
  });

  it('closes the status dialog when its Status button’s item goes, and does not open it again when the item returns', async () => {
    await mount(projects());
    await click(button('Set status in Roadmap')!);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => qc.setQueryData(keys.detailsProjects(7), projects([])));
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => qc.setQueryData(keys.detailsProjects(7), projects()));
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each([
    ['its Status field goes', { status_field: null }, {}],
    ['the viewer can no longer update the project', {}, { viewer_can_update: false }],
  ])('closes the status dialog when %s', async (_name, over, projectOver) => {
    await mount(projects());
    await click(button('Set status in Roadmap')!);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => qc.setQueryData(keys.detailsProjects(7), projects([item('1', 'Roadmap', over, projectOver)])));
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('closes the status dialog when the choice is made', async () => {
    await mount(projects());
    await click(button('Set status in Roadmap')!);
    await click(container.querySelector<HTMLButtonElement>('[data-pick]')!);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('closes the Add to projects dialog when the scope turns out to be missing', async () => {
    await mount(projects());
    await click(button('Add to projects')!);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => qc.setQueryData(keys.detailsProjects(7), projects([], { scope_missing: true })));
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('says Status: None when it is unset, and adds Closed after a closed project', async () => {
    await mount(projects([item('1', 'Old', { status: null }, { closed: true })]));
    const li = section().querySelector('li')!;
    expect(li.textContent).toBe('Old ClosedStatus: None');
    expect(li.querySelector('span[aria-hidden]')).toBeNull();
  });

  it('draws no Status line for a project without a Status field', async () => {
    await mount(projects([item('1', 'Plain', { status: null, status_field: null })]));
    expect(section().querySelector('li')!.textContent).toBe('Plain');
    expect(button('Set status in Plain')).toBeNull();
  });

  it('says None yet when the PR is in no project', async () => {
    await mount(projects([]));
    expect(section().textContent).toContain('None yet');
    expect(button('Add to projects')).not.toBeNull();
  });

  it('shows × and the Status button only when the viewer can edit and can update that project', async () => {
    await mount(projects([item('1', 'Mine'), item('2', 'Theirs', {}, { viewer_can_update: false })]));
    expect(button('Remove from project Mine')).not.toBeNull();
    expect(button('Set status in Mine')).not.toBeNull();
    expect(button('Remove from project Theirs')).toBeNull();
    expect(button('Set status in Theirs')).toBeNull();
    expect(section().textContent).toContain('Theirs');
    expect(section().textContent).toContain('Todo'); // still read-only text
    act(() => root.unmount());
    root = createRoot(container);
    unsubscribe?.();
    await mount(projects([item('1', 'Mine')], { viewer_can_edit: false }));
    expect(button('Add to projects')).toBeNull();
    expect(button('Remove from project Mine')).toBeNull();
    expect(button('Set status in Mine')).toBeNull();
  });
});

describe('Projects section — token scope', () => {
  it('hides the rows and the + and says how many projects, with the command to copy', async () => {
    await mount(projects([], { scope_missing: true, hidden_count: 2 }));
    expect(section().querySelector('h3')).not.toBeNull();
    expect(button('Add to projects')).toBeNull();
    expect(section().textContent).toContain('This pull request is in 2 project(s). Needs the project scope to show them.');
    expect(section().querySelector('code')?.textContent).toBe('gh auth refresh -s project,notifications');
  });

  it('says the short line when there is no count, and the GITHUB_TOKEN line for env', async () => {
    await mount(projects([], { scope_missing: true }));
    expect(section().textContent).toContain('Needs the project scope to show projects.');
    act(() => root.unmount());
    root = createRoot(container);
    unsubscribe?.();
    await mount(projects([], { scope_missing: true, hidden_count: 1, token_source: 'env' }));
    expect(section().textContent).toContain('Add the project scope to GITHUB_TOKEN.');
    expect(section().querySelector('code')).toBeNull();
  });

  it('a read’s scope problem leaves the other sections as they were', async () => {
    await mount(projects([], { scope_missing: true }));
    expect(container.querySelector('[data-details-section="assignees"]')!.textContent).toContain('No one');
    expect(container.querySelector('[data-details-section="milestone"]')!.textContent).toContain('No milestone');
  });

  it('a × refused with 403 project_scope puts the change line in the section, not an alert', async () => {
    removeFromProjects.mockRejectedValue(apiErrorWithCode(403, 'the GitHub token lacks the project scope', 'project_scope', 'gh'));
    await mount(projects());
    await click(button('Remove from project Roadmap')!);
    expect(section().textContent).toContain('Needs the project scope to change projects.');
    expect(section().querySelector('code')?.textContent).toBe('gh auth refresh -s project,notifications');
    expect(section().querySelector('[role="alert"]')).toBeNull();
  });

  it('says the GITHUB_TOKEN line for an env token', async () => {
    removeFromProjects.mockRejectedValue(apiErrorWithCode(403, 'the GitHub token lacks the project scope', 'project_scope', 'env'));
    await mount(projects());
    await click(button('Remove from project Roadmap')!);
    expect(section().textContent).toContain('Add the project scope to GITHUB_TOKEN.');
    expect(section().querySelector('code')).toBeNull();
  });
});

describe('Projects section — loading and failure', () => {
  it('loads and fails inside the section only', async () => {
    let fail!: (e: unknown) => void;
    getDetailsProjects.mockReturnValue(new Promise((_, reject) => (fail = reject))); // the first read is on its way
    await mount(null);
    expect(section().textContent).toContain('Loading projects…');
    expect(container.querySelector('[data-details-section="assignees"]')).not.toBeNull();
    await act(async () => fail(new ApiError(502, 'boom')));
    await settle();
    expect(section().textContent).toContain('Failed to load projects: boom');
    expect(container.textContent).not.toContain('Failed to load details');
    expect(container.querySelector('[data-details-section="milestone"]')).not.toBeNull();
  });

  it('keeps the rows and adds a line when a re-read fails', async () => {
    await mount(projects());
    getDetailsProjects.mockRejectedValue(new ApiError(502, 'boom'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.detailsProjects(7) });
    });
    await settle();
    expect(section().textContent).toContain('Failed to refresh projects: boom');
    expect(section().querySelector('li')).not.toBeNull();
  });
});

describe('Projects section — changes', () => {
  it('× sends the project and item ids and the answer replaces the list', async () => {
    removeFromProjects.mockResolvedValue(projects([]));
    await mount(projects());
    await click(button('Remove from project Roadmap')!);
    expect(removeFromProjects).toHaveBeenCalledWith(7, [{ project_id: 'P1', item_id: 'item-1' }]);
    expect(section().textContent).toContain('None yet');
  });

  it('puts the focus back on the section when the last project is removed', async () => {
    removeFromProjects.mockResolvedValue(projects([]));
    await mount(projects());
    const b = button('Remove from project Roadmap')!;
    act(() => b.focus());
    await click(b);
    expect(document.activeElement).toBe(section().querySelector('[tabindex="-1"]'));
  });

  it('shows the scope line once when a refused × meets a read that found the scope missing', async () => {
    let fail!: (e: unknown) => void;
    removeFromProjects.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    getDetailsProjects.mockResolvedValue(projects([], { scope_missing: true })); // the re-read after the failure
    await mount(projects());
    await click(button('Remove from project Roadmap')!);
    await act(async () => qc.setQueryData(keys.detailsProjects(7), projects([], { scope_missing: true })));
    await act(async () => fail(apiErrorWithCode(403, 'the GitHub token lacks the project scope', 'project_scope', 'gh')));
    await settle();
    expect(section().querySelectorAll('code')).toHaveLength(1);
    expect(section().textContent).not.toContain('Needs the project scope to change projects.');
  });

  it('re-reads the list after a 422 (some of the change may be on GitHub) and words the refusal', async () => {
    removeFromProjects.mockRejectedValue(new ApiError(422, 'Could not remove'));
    getDetailsProjects.mockResolvedValue(projects([item('1', 'Roadmap'), item('2', 'Extra')]));
    await mount(projects());
    await click(button('Remove from project Roadmap')!);
    expect(getDetailsProjects).toHaveBeenCalledTimes(1);
    expect(section().querySelector('[role="alert"]')?.textContent).toBe('GitHub refused the change: Could not remove');
    expect(section().querySelectorAll('li')).toHaveLength(2);
  });
});
