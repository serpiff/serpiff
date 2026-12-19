// @vitest-environment happy-dom
//
// Details dialogs write in the background (Issue #1247, docs/design.md §54 「送ったら閉じる」): the dialog closes
// when it sends; the section lays what is on its way over its rows (dimmed, a spinner) until the answer is in;
// a failure is the line above the rows with `Retry` (none for `not_added` and a missing project scope, whose
// scope row is in the Projects section); and a failure with the section gone from the screen is a danger toast.
// The real dialogs run over the real panel here; the API is mocked.

import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { apiErrorWithCode } from '../../api/apiErrorWithCode';
import { keys } from '../../api/queries';
import type {
  AssignedDetailsInfo,
  DetailsAssignee,
  DetailsCandidateKind,
  DetailsInfo,
  DetailsLabel,
  DetailsMilestone,
  DetailsProjectCandidate,
  DetailsProjectItem,
  DetailsProjectsInfo,
  NewLabel,
  ProjectStatusBody,
  ReviewersInfo,
} from '../../api/types';
import { forgetDetailsWrites, resetDetailsWrites, useDetailsWrites } from '../../lib/detailsWrites';
import { useAppStore } from '../../store';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';
import { DetailsPanel } from './DetailsPanel';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const getDetails = vi.fn<() => Promise<DetailsInfo>>();
const getDetailsProjects = vi.fn<() => Promise<DetailsProjectsInfo>>();
const candidates = new Map<DetailsCandidateKind, unknown[]>();
const addAssignees = vi.fn<(id: number, logins: string[]) => Promise<AssignedDetailsInfo>>();
const removeAssignees = vi.fn<(id: number, logins: string[]) => Promise<DetailsInfo>>();
const addLabels = vi.fn<(id: number, names: string[], create?: NewLabel[]) => Promise<DetailsInfo>>();
const setMilestone = vi.fn<(id: number, number: number | null) => Promise<DetailsInfo>>();
const addToProjects = vi.fn<(id: number, ids: string[]) => Promise<DetailsProjectsInfo>>();
const setProjectStatus = vi.fn<(id: number, body: ProjectStatusBody) => Promise<DetailsProjectsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getDetails: () => getDetails(),
  getDetailsProjects: () => getDetailsProjects(),
  getDetailsCandidates: (_id: number, kind: DetailsCandidateKind) => Promise.resolve({ items: candidates.get(kind) ?? [] }),
  getReviewerCandidates: () => Promise.resolve({ items: [] }),
  addAssignees: (id: number, logins: string[]) => addAssignees(id, logins),
  removeAssignees: (id: number, logins: string[]) => removeAssignees(id, logins),
  addLabels: (id: number, names: string[], create: NewLabel[] = []) => addLabels(id, names, create),
  setMilestone: (id: number, number: number | null) => setMilestone(id, number),
  addToProjects: (id: number, ids: string[]) => addToProjects(id, ids),
  setProjectStatus: (id: number, body: ProjectStatusBody) => setProjectStatus(id, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REVIEWERS: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
const person = (login: string): DetailsAssignee => ({ login, name: null, avatar_url: null, bot: false });
const label = (name: string): DetailsLabel => ({ name, color: 'a2eeef', description: null });
const milestone = (number: number, title: string): DetailsMilestone => ({ number, title, state: 'open', due_on: null });
function details(over: Partial<DetailsInfo> = {}): DetailsInfo {
  return { assignees: [], labels: [], milestone: null, ...DETAILS_QUIET, viewer_can_edit: true, viewer_can_create_labels: true, viewer_login: 'noi', poll_interval_secs: 0, ...over };
}
const candidate = (n: number, title: string): DetailsProjectCandidate => ({ id: `P${n}`, number: n, title, owner_login: 'acme', closed: false, linked: true });
function projectItem(n: number, title: string, status: DetailsProjectItem['status'] = { option_id: 'o1', name: 'Todo', color: 'GREEN' }): DetailsProjectItem {
  return {
    item_id: `item-${n}`,
    project: { id: `P${n}`, number: n, title, url: 'https://x', owner_login: 'acme', closed: false, viewer_can_update: true },
    status,
    status_field: {
      id: 'F',
      options: [
        { id: 'o1', name: 'Todo', color: 'GREEN' },
        { id: 'o2', name: 'Done', color: 'PURPLE' },
      ],
    },
  };
}
function projects(items: DetailsProjectItem[] = []): DetailsProjectsInfo {
  return { items, scope_missing: false, hidden_count: 0, viewer_can_edit: true, poll_interval_secs: 0, token_source: 'gh' };
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let unsubscribe: (() => void)[] = [];

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
async function mount(data: DetailsInfo, projectsData: DetailsProjectsInfo = projects(), shown = true) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.details(7), data);
  qc.setQueryData(keys.detailsProjects(7), projectsData);
  qc.setQueryData(keys.reviewers(7), REVIEWERS);
  // `SidebarPanels` is the enabled observer in the app; an invalidate only refetches active queries.
  unsubscribe = [
    new QueryObserver(qc, { queryKey: keys.details(7), queryFn: () => getDetails(), staleTime: Infinity }).subscribe(() => undefined),
    new QueryObserver(qc, { queryKey: keys.detailsProjects(7), queryFn: () => getDetailsProjects(), staleTime: Infinity }).subscribe(() => undefined),
  ];
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DetailsPanel, { sessionId: 7, shown })));
  });
  await settle();
}
const section = (id: string) => container.querySelector<HTMLElement>(`[data-details-section="${id}"]`)!;
const rows = (id: string) => [...section(id).querySelectorAll('li')];
const rowTexts = (id: string) => rows(id).map((li) => li.textContent);
const sendingRows = (id: string) => rows(id).filter((li) => li.getAttribute('aria-busy') === 'true').map((li) => li.textContent);
const dialog = () => container.querySelector('[role="dialog"]');
const toasts = () => useAppStore.getState().toasts.map((t) => `${t.tone}: ${t.text}`);
const byText = (scope: ParentNode, name: string) => [...scope.querySelectorAll('button')].find((b) => b.textContent === name)!;
const options = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
async function click(el: HTMLElement) {
  await act(async () => el.click());
  await settle();
}
const open = (label: string) => click(container.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!);

beforeEach(() => {
  resetDetailsWrites();
  useAppStore.setState({ toasts: [] });
  candidates.clear();
  for (const m of [getDetails, getDetailsProjects, addAssignees, removeAssignees, addLabels, setMilestone, addToProjects, setProjectStatus]) m.mockReset();
  getDetails.mockResolvedValue(details());
  getDetailsProjects.mockResolvedValue(projects());
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  for (const u of unsubscribe) u();
  act(() => root.unmount());
  container.remove();
});

describe('Assignees', () => {
  it('closes the dialog at once, shows the person dimmed with a spinner until the answer, then as a plain row', async () => {
    candidates.set('assignees', [person('mika'), person('ken')]);
    const call = deferred<AssignedDetailsInfo>();
    addAssignees.mockReturnValue(call.promise);
    await mount(details());
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    expect(dialog()).toBeNull();
    expect(rowTexts('assignees')).toEqual(['mika']);
    expect(sendingRows('assignees')).toEqual(['mika']);
    expect(section('assignees').querySelector('[class*="spin"]')).not.toBeNull();
    expect(section('assignees').textContent).not.toContain('assign yourself');
    // Opened again: the one on its way is not offered.
    await open('Add assignees');
    expect(options().map((o) => o.textContent)).toEqual(['ken']);
    await click(container.querySelector<HTMLElement>('button[aria-label="Close"]') ?? byText(container, 'Close'));
    await act(async () => call.resolve({ ...details({ assignees: [person('mika')] }), not_added: [] }));
    await settle();
    expect(rowTexts('assignees')).toEqual(['mika']);
    expect(sendingRows('assignees')).toEqual([]);
    expect(toasts()).toEqual([]);
  });

  it('puts a refusal in the line above the rows with Retry, which sends the same picks again', async () => {
    candidates.set('assignees', [person('mika')]);
    addAssignees.mockRejectedValueOnce(new ApiError(422, 'Could not resolve'));
    await mount(details());
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    const alert = section('assignees').querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('GitHub refused the change: Could not resolve');
    expect(sendingRows('assignees')).toEqual([]);
    expect(toasts()).toEqual([]); // the section is on screen
    addAssignees.mockResolvedValueOnce({ ...details({ assignees: [person('mika')] }), not_added: [] });
    await click(byText(alert as HTMLElement, 'Retry'));
    expect(addAssignees).toHaveBeenLastCalledWith(7, ['mika']);
    expect(section('assignees').querySelector('[role="alert"]')).toBeNull();
    expect(rowTexts('assignees')).toEqual(['mika']);
  });

  it('puts what GitHub left out in the same place, without Retry', async () => {
    candidates.set('assignees', [person('mika')]);
    addAssignees.mockResolvedValue({ ...details(), not_added: ['mika'] });
    await mount(details());
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    const line = section('assignees').querySelector('[role="status"]')!;
    expect(line.textContent).toBe("GitHub didn't add: mika. They may not have access to this repository.");
    expect(section('assignees').textContent).not.toContain('Retry');
    expect(rowTexts('assignees')).toEqual([]);
  });

  it('raises the failure as a danger toast too when the section is no longer on screen', async () => {
    candidates.set('assignees', [person('mika')]);
    const call = deferred<AssignedDetailsInfo>();
    addAssignees.mockReturnValue(call.promise);
    await mount(details());
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    act(() => root.unmount()); // another session is shown
    root = createRoot(container);
    await act(async () => call.reject(new ApiError(502, 'GitHub request failed')));
    await settle();
    expect(toasts()).toEqual(['danger: Failed to update the pull request: GitHub request failed']);
    expect(useDetailsWrites.getState().pending[7]).toBeUndefined();
  });
});

describe('Assignees: the end of a write', () => {
  it('never draws the row out between the write leaving the store and the list that holds it (Issue #1247 review)', async () => {
    candidates.set('assignees', [person('mika')]);
    const call = deferred<AssignedDetailsInfo>();
    addAssignees.mockReturnValue(call.promise);
    getDetails.mockResolvedValue(details({ assignees: [person('mika')] }));
    await mount(details());
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    const seen: Array<Array<string | null>> = [];
    const watch = new MutationObserver(() => seen.push(rowTexts('assignees')));
    watch.observe(container, { childList: true, subtree: true, attributes: true, characterData: true });
    await act(async () => call.resolve({ ...details({ assignees: [person('mika')] }), not_added: [] }));
    await settle();
    watch.disconnect();
    expect(seen.length).toBeGreaterThan(0);
    for (const rows of seen) expect(rows).toEqual(['mika']);
    expect(sendingRows('assignees')).toEqual([]);
  });

  it('a failed × and a failed send are one line, the newer one', async () => {
    candidates.set('assignees', [person('mika')]);
    const base = details({ assignees: [person('ken')] });
    getDetails.mockResolvedValue(base);
    await mount(base);
    removeAssignees.mockRejectedValue(new ApiError(502, 'boom'));
    await click(container.querySelector<HTMLElement>('button[aria-label="Remove assignee ken"]')!);
    expect(section('assignees').querySelector('[role="alert"]')?.textContent).toContain('Failed to update the pull request: boom');
    addAssignees.mockRejectedValue(new ApiError(422, 'refused'));
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    const alerts = [...section('assignees').querySelectorAll('[role="alert"]')];
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain('GitHub refused the change: refused');
  });

  it('puts the focus on the section when Retry goes with its line', async () => {
    candidates.set('assignees', [person('mika')]);
    addAssignees.mockRejectedValueOnce(new ApiError(422, 'x'));
    await mount(details());
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    const retry = byText(section('assignees'), 'Retry');
    act(() => retry.focus());
    addAssignees.mockReturnValueOnce(new Promise(() => {}));
    await click(retry);
    expect(section('assignees').querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(section('assignees').contains(document.activeElement)).toBe(true);
  });

  it('reads out the changes on their way in a status line that is not drawn', async () => {
    candidates.set('assignees', [person('mika')]);
    const call = deferred<AssignedDetailsInfo>();
    addAssignees.mockReturnValue(call.promise);
    await mount(details());
    const live = () => section('assignees').querySelector('[class*="srOnly"][role="status"]')!;
    expect(live().textContent).toBe('');
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    expect(live().textContent).toBe('Saving…');
    await act(async () => call.resolve({ ...details({ assignees: [person('mika')] }), not_added: [] }));
    await settle();
    expect(live().textContent).toBe('');
  });

  it('raises the toast when the panel is mounted but not the one the sidebar shows', async () => {
    candidates.set('assignees', [person('mika')]);
    const call = deferred<AssignedDetailsInfo>();
    addAssignees.mockReturnValue(call.promise);
    await mount(details(), projects(), false);
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    await act(async () => call.reject(new ApiError(502, 'GitHub request failed')));
    await settle();
    expect(toasts()).toEqual(['danger: Failed to update the pull request: GitHub request failed']);
  });

  it('drops the answer of a write that was still on its way when the session was forgotten (no failure, no toast)', async () => {
    candidates.set('assignees', [person('mika')]);
    const call = deferred<AssignedDetailsInfo>();
    addAssignees.mockReturnValue(call.promise);
    await mount(details(), projects(), false);
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    forgetDetailsWrites(7);
    await act(async () => call.reject(new ApiError(502, 'GitHub request failed')));
    await settle();
    expect(toasts()).toEqual([]);
    expect(useDetailsWrites.getState().failures['7:assignees']).toBeUndefined();
  });

  it('forgetting a session drops its changes, failures and marks', async () => {
    candidates.set('assignees', [person('mika')]);
    addAssignees.mockRejectedValue(new ApiError(422, 'x'));
    await mount(details());
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    expect(useDetailsWrites.getState().failures['7:assignees']).toBeDefined();
    forgetDetailsWrites(7);
    const st = useDetailsWrites.getState();
    expect([st.pending[7], st.failures['7:assignees'], st.visible['7:assignees']]).toEqual([undefined, undefined, undefined]);
  });
});

describe('Overlapping writes: the last read of the list', () => {
  async function sendTwo() {
    candidates.set('assignees', [person('mika')]);
    candidates.set('labels', [label('docs')]);
    const a = deferred<AssignedDetailsInfo>();
    const l = deferred<DetailsInfo>();
    addAssignees.mockReturnValue(a.promise);
    addLabels.mockReturnValue(l.promise);
    return { a, l };
  }

  it('keeps the rows on their way until the Refresh that replaced the writes\' last read has brought the list (the cancelled read holds `waitWritesIdle` until then)', async () => {
    const { a, l } = await sendTwo();
    const final = details({ assignees: [person('mika')], labels: [label('docs')] });
    const reads: Array<ReturnType<typeof deferred<DetailsInfo>>> = [];
    getDetails.mockImplementation(() => {
      const d = deferred<DetailsInfo>();
      reads.push(d);
      return d.promise;
    });
    await mount(details());
    reads.length = 0;
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    await open('Add labels');
    await click(options()[0]);
    await click(byText(container, 'Apply'));
    await act(async () => a.resolve({ ...final, not_added: [] }));
    await act(async () => l.resolve(final));
    await settle();
    expect(reads).toHaveLength(1); // the last write's read of the list
    // A Refresh (or a head follow) invalidates the prefix: it cancels that read and starts its own.
    await act(async () => void qc.invalidateQueries({ queryKey: keys.details(7) }));
    await settle();
    expect(reads).toHaveLength(2);
    expect(sendingRows('assignees')).toEqual(['mika']);
    expect(sendingRows('labels')).toEqual(['docs']);
    await act(async () => reads[1].resolve(final));
    await settle();
    expect(sendingRows('assignees')).toEqual([]);
    expect(rowTexts('assignees')).toEqual(['mika']);
    expect(rowTexts('labels')).toEqual(['docs']);
  });

  it('reads the list after overlapping writes even when its panel has gone to another session meanwhile', async () => {
    const { a, l } = await sendTwo();
    const final = details({ assignees: [person('mika')], labels: [label('docs')] });
    await mount(details());
    await open('Add assignees');
    await click(options()[0]);
    await click(byText(container, 'Assign'));
    await open('Add labels');
    await click(options()[0]);
    await click(byText(container, 'Apply'));
    for (const u of unsubscribe) u(); // nobody reads the list any more
    unsubscribe = [];
    act(() => root.unmount());
    root = createRoot(container);
    getDetails.mockClear();
    getDetails.mockResolvedValue(final);
    await act(async () => a.resolve({ ...final, not_added: [] }));
    await act(async () => l.resolve(final));
    await settle();
    expect(getDetails).toHaveBeenCalled();
    expect((qc.getQueryData(keys.details(7)) as DetailsInfo).assignees.map((x) => x.login)).toEqual(['mika']);
  });
});

describe('Labels', () => {
  it('shows the labels on their way with their colour, including one being created, and keeps them out of the candidates', async () => {
    candidates.set('labels', [label('docs')]);
    const call = deferred<DetailsInfo>();
    addLabels.mockReturnValue(call.promise);
    await mount(details());
    await open('Add labels');
    await click(options()[0]);
    await click(byText(container, 'Apply'));
    expect(dialog()).toBeNull();
    expect(sendingRows('labels')).toEqual(['docs']);
    await act(async () => call.resolve(details({ labels: [label('docs')] })));
    await settle();
    expect(rowTexts('labels')).toEqual(['docs']);
    expect(sendingRows('labels')).toEqual([]);
  });

  it('puts a refusal in the line with Retry', async () => {
    candidates.set('labels', [label('docs')]);
    addLabels.mockRejectedValueOnce(new ApiError(422, 'Name is too long'));
    await mount(details());
    await open('Add labels');
    await click(options()[0]);
    await click(byText(container, 'Apply'));
    expect(section('labels').querySelector('[role="alert"]')?.textContent).toContain('GitHub refused the change: Name is too long');
    expect(byText(section('labels'), 'Retry')).toBeDefined();
  });
});

describe('Milestone', () => {
  it('shows the new milestone dimmed with a spinner right away, and the last choice while an earlier one is still going out', async () => {
    candidates.set('milestones', [milestone(3, 'v1.2'), milestone(4, 'v2')]);
    const first = deferred<DetailsInfo>();
    setMilestone.mockReturnValueOnce(first.promise);
    await mount(details({ milestone: milestone(9, 'old') }));
    await open('Set milestone');
    await click(options()[0]);
    expect(dialog()).toBeNull();
    expect(rowTexts('milestone')).toEqual(['v1.2']);
    expect(sendingRows('milestone')).toEqual(['v1.2']);
    await open('Set milestone');
    await click(options()[0]); // v2 (v1.2 is left out)
    expect(rowTexts('milestone')).toEqual(['v2']); // the last one chosen, though only the first is sent
    expect(setMilestone).toHaveBeenCalledTimes(1);
    const second = deferred<DetailsInfo>();
    setMilestone.mockReturnValueOnce(second.promise);
    await act(async () => first.resolve(details({ milestone: milestone(3, 'v1.2') })));
    await settle();
    expect(setMilestone).toHaveBeenLastCalledWith(7, 4);
    expect(rowTexts('milestone')).toEqual(['v2']);
    await act(async () => second.resolve(details({ milestone: milestone(4, 'v2') })));
    await settle();
    expect(rowTexts('milestone')).toEqual(['v2']);
    expect(sendingRows('milestone')).toEqual([]);
  });

  it('puts a failure in the line with Retry, and shows the milestone as it was', async () => {
    candidates.set('milestones', [milestone(3, 'v1.2')]);
    setMilestone.mockRejectedValueOnce(new ApiError(422, 'nope'));
    getDetails.mockResolvedValue(details({ milestone: milestone(9, 'old') })); // what the re-read after the failure finds
    await mount(details({ milestone: milestone(9, 'old') }), projects());
    await open('Set milestone');
    await click(options()[0]);
    expect(section('milestone').querySelector('[role="alert"]')?.textContent).toContain('GitHub refused the change: nope');
    expect(rowTexts('milestone')).toEqual(['old']);
    getDetails.mockResolvedValue(details({ milestone: milestone(3, 'v1.2') }));
    setMilestone.mockResolvedValueOnce(details({ milestone: milestone(3, 'v1.2') }));
    await click(byText(section('milestone'), 'Retry'));
    expect(setMilestone).toHaveBeenLastCalledWith(7, 3);
    expect(rowTexts('milestone')).toEqual(['v1.2']);
  });
});

describe('Milestone: values that replace each other', () => {
  async function chooseTwo() {
    candidates.set('milestones', [milestone(3, 'v1.2'), milestone(4, 'v2')]);
    await mount(details({ milestone: milestone(9, 'old') }));
    await open('Set milestone');
    await click(options()[0]); // v1.2
    await open('Set milestone');
    await click(options()[0]); // v2
  }

  it('shows no failure for an earlier choice once a later one is out, and the later success leaves no Retry', async () => {
    const first = deferred<DetailsInfo>();
    const second = deferred<DetailsInfo>();
    setMilestone.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    getDetails.mockResolvedValue(details({ milestone: milestone(4, 'v2') }));
    await chooseTwo();
    await act(async () => first.reject(new ApiError(422, 'nope')));
    await settle();
    expect(section('milestone').querySelector('[role="alert"]')).toBeNull();
    expect(toasts()).toEqual([]);
    await act(async () => second.resolve(details({ milestone: milestone(4, 'v2') })));
    await settle();
    expect(section('milestone').querySelector('[role="alert"]')).toBeNull();
    expect(section('milestone').textContent).not.toContain('Retry');
    expect(rowTexts('milestone')).toEqual(['v2']);
  });

  it('the line of a dialog failure stays until the next write starts, and the next write (a ×) takes it away', async () => {
    candidates.set('milestones', [milestone(3, 'v1.2')]);
    setMilestone.mockRejectedValueOnce(new ApiError(422, 'nope'));
    getDetails.mockResolvedValue(details({ milestone: milestone(9, 'old') }));
    await mount(details({ milestone: milestone(9, 'old') }));
    await open('Set milestone');
    await click(options()[0]);
    expect(section('milestone').querySelector('[role="alert"]')?.textContent).toContain('GitHub refused the change: nope');
    // The line is still there with the milestone as it was; starting the × takes it away, and it does not come back.
    setMilestone.mockResolvedValueOnce(details());
    getDetails.mockResolvedValue(details());
    await click(container.querySelector<HTMLElement>('button[aria-label="Remove milestone old"]')!);
    expect(section('milestone').querySelector('[role="alert"]')).toBeNull();
    expect(useDetailsWrites.getState().failures['7:milestone']).toBeUndefined();
  });

  it('drops the failure of the × once a later choice is out, and a later success clears the line a lone × failure left', async () => {
    const x = deferred<DetailsInfo>();
    const choice = deferred<DetailsInfo>();
    setMilestone.mockReturnValueOnce(x.promise).mockReturnValueOnce(choice.promise);
    candidates.set('milestones', [milestone(3, 'v1.2')]);
    getDetails.mockResolvedValue(details({ milestone: milestone(3, 'v1.2') }));
    await mount(details({ milestone: milestone(9, 'old') }));
    await click(container.querySelector<HTMLElement>('button[aria-label="Remove milestone old"]')!);
    await open('Set milestone');
    await click(options()[0]);
    await act(async () => x.reject(new ApiError(422, 'nope')));
    await settle();
    expect(section('milestone').querySelector('[role="alert"]')).toBeNull(); // the choice made after is the one that counts
    await act(async () => choice.resolve(details({ milestone: milestone(3, 'v1.2') })));
    await settle();
    expect(section('milestone').querySelector('[role="alert"]')).toBeNull();

    // A × that fails alone leaves its line; a later choice that succeeds clears it.
    setMilestone.mockReset();
    setMilestone.mockRejectedValueOnce(new ApiError(422, 'again'));
    getDetails.mockResolvedValue(details({ milestone: milestone(3, 'v1.2') }));
    await click(container.querySelector<HTMLElement>('button[aria-label="Remove milestone v1.2"]')!);
    expect(section('milestone').querySelector('[role="alert"]')?.textContent).toContain('GitHub refused the change: again');
    setMilestone.mockResolvedValueOnce(details({ milestone: milestone(4, 'v2') }));
    getDetails.mockResolvedValue(details({ milestone: milestone(4, 'v2') }));
    candidates.set('milestones', [milestone(4, 'v2')]);
    await open('Set milestone');
    qc.removeQueries({ queryKey: keys.detailsCandidatesAll(7) });
    await click(options()[0]);
    await settle();
    expect(section('milestone').querySelector('[role="alert"]')).toBeNull();
  });

  it('sends a choice made while the × is going after the ×, so the choice stays', async () => {
    const first = deferred<DetailsInfo>();
    setMilestone.mockReturnValueOnce(first.promise);
    candidates.set('milestones', [milestone(3, 'v1.2')]);
    await mount(details({ milestone: milestone(9, 'old') }));
    await click(container.querySelector<HTMLElement>('button[aria-label="Remove milestone old"]')!);
    await open('Set milestone');
    await click(options()[0]);
    expect(setMilestone).toHaveBeenCalledTimes(1); // the choice waits for the ×
    setMilestone.mockResolvedValue(details({ milestone: milestone(3, 'v1.2') }));
    await act(async () => first.resolve(details()));
    await settle();
    expect(setMilestone.mock.calls.map((c) => c[1])).toEqual([null, 3]);
  });
});

describe('Projects', () => {
  it('shows a project being added with no Status, and a Status being set in place of the old one', async () => {
    candidates.set('projects', [candidate(2, 'Backlog')]);
    const add = deferred<DetailsProjectsInfo>();
    addToProjects.mockReturnValue(add.promise);
    const set = deferred<DetailsProjectsInfo>();
    setProjectStatus.mockReturnValue(set.promise);
    getDetailsProjects.mockResolvedValue(projects([projectItem(1, 'Roadmap')]));
    await mount(details(), projects([projectItem(1, 'Roadmap')]));
    await open('Add to projects');
    await click(options()[0]);
    await click(byText(container, 'Add'));
    expect(dialog()).toBeNull();
    expect(rowTexts('projects')).toEqual(['RoadmapStatus: Todo', 'Backlog']);
    expect(sendingRows('projects')).toEqual(['Backlog']);
    await click(container.querySelector<HTMLElement>('button[aria-label="Set status in Roadmap"]')!);
    await click(options().find((o) => o.textContent === 'Done')!);
    expect(dialog()).toBeNull();
    expect(rowTexts('projects')[0]).toBe('RoadmapStatus: Done');
    expect(sendingRows('projects')).toEqual(['RoadmapStatus: Done', 'Backlog']);
    // The writes overlapped, so the last to finish reads the list again (§54 「変更」).
    const final = projects([projectItem(1, 'Roadmap', { option_id: 'o2', name: 'Done', color: 'PURPLE' }), projectItem(2, 'Backlog', null)]);
    getDetailsProjects.mockResolvedValue(final);
    await act(async () => add.resolve(final));
    await act(async () => set.resolve(final));
    await settle();
    expect(rowTexts('projects')).toEqual(['RoadmapStatus: Done', 'BacklogStatus: None']);
    expect(sendingRows('projects')).toEqual([]);
  });

  it('shows the missing project scope in the section after a refused add, with no Retry', async () => {
    candidates.set('projects', [candidate(2, 'Backlog')]);
    addToProjects.mockRejectedValue(apiErrorWithCode(403, 'the GitHub token lacks the project scope', 'project_scope', 'gh'));
    getDetailsProjects.mockResolvedValue(projects([projectItem(1, 'Roadmap')]));
    await mount(details(), projects([projectItem(1, 'Roadmap')]));
    await open('Add to projects');
    await click(options()[0]);
    await click(byText(container, 'Add'));
    expect(dialog()).toBeNull();
    expect(section('projects').textContent).toContain('Needs the project scope to change projects.');
    expect(section('projects').querySelector('code')?.textContent).toBe('gh auth refresh -s project,notifications');
    expect(section('projects').textContent).not.toContain('Retry');
  });

  it('puts another failure of the Status in the line with Retry', async () => {
    setProjectStatus.mockRejectedValueOnce(new ApiError(422, 'bad option'));
    getDetailsProjects.mockResolvedValue(projects([projectItem(1, 'Roadmap')]));
    await mount(details(), projects([projectItem(1, 'Roadmap')]));
    await click(container.querySelector<HTMLElement>('button[aria-label="Set status in Roadmap"]')!);
    await click(options().find((o) => o.textContent === 'Done')!);
    expect(section('projects').querySelector('[role="alert"]')?.textContent).toContain('GitHub refused the change: bad option');
    expect(rowTexts('projects')).toEqual(['RoadmapStatus: Todo']);
    expect(byText(section('projects'), 'Retry')).toBeDefined();
  });
});

describe('in Japanese', () => {
  beforeEach(() => useAppStore.setState({ language: 'ja' }));
  afterEach(() => useAppStore.setState({ language: 'en' }));

  it('words Retry the way the other Retry buttons are worded', async () => {
    candidates.set('assignees', [person('mika')]);
    addAssignees.mockRejectedValueOnce(new ApiError(422, 'x'));
    await mount(details());
    await open('担当者を追加');
    await click(options()[0]);
    await click(byText(container, '追加する'));
    expect(section('assignees').querySelector('[role="alert"]')?.textContent).toBe('GitHubが変更を拒否しました（x）再試行');
  });
});
