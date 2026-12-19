// @vitest-environment happy-dom
//
// The Projects dialogs (Issue #1056, docs/design.md §55 「ダイアログ」): Add to projects (several picks sent
// by `Add`, an empty result, a scope-less candidate read shown inside the dialog) and Set status (the project's
// options in GitHub's order, the current value left out, `Clear status` first when a value is set, one choice
// sends at once, a search that is a part of the name, nothing fetched). Sending closes the dialog and goes on in
// the background (Issue #1247, §54 「送ったら閉じる」); a failure with no section on screen is a danger toast
// (the Projects section's own line and scope row are in `DetailsPanel.background.dom.test.ts`).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import { apiErrorWithCode } from '../../api/apiErrorWithCode';
import type { DetailsCandidateKind, DetailsProjectCandidate, DetailsProjectItem, DetailsProjectsInfo, ProjectStatusBody } from '../../api/types';
import { resetDetailsWrites, useDetailsWrites } from '../../lib/detailsWrites';
import { useAppStore } from '../../store';
import { AddToProjectsDialog, SetProjectStatusDialog } from './DetailsDialogs';

const getDetailsCandidates = vi.fn<(id: number, kind: DetailsCandidateKind, q: string) => Promise<{ items: unknown[] }>>();
const addToProjects = vi.fn<(id: number, ids: string[]) => Promise<DetailsProjectsInfo>>();
const setProjectStatus = vi.fn<(id: number, body: ProjectStatusBody) => Promise<DetailsProjectsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getDetailsCandidates: (id: number, kind: DetailsCandidateKind, q: string) => getDetailsCandidates(id, kind, q),
  addToProjects: (id: number, ids: string[]) => addToProjects(id, ids),
  setProjectStatus: (id: number, body: ProjectStatusBody) => setProjectStatus(id, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const candidate = (n: number, title: string, linked = false): DetailsProjectCandidate => ({
  id: `P${n}`,
  number: n,
  title,
  owner_login: 'acme',
  closed: false,
  linked,
});
const ANSWER: DetailsProjectsInfo = { items: [], scope_missing: false, hidden_count: 0, viewer_can_edit: true, poll_interval_secs: 0, token_source: 'gh' };
function item(status: DetailsProjectItem['status']): DetailsProjectItem {
  return {
    item_id: 'item-1',
    project: { id: 'P1', number: 1, title: 'Roadmap', url: 'https://x', owner_login: 'acme', closed: false, viewer_can_update: true },
    status,
    status_field: {
      id: 'F',
      options: [
        { id: 'o1', name: 'Todo', color: 'GREEN' },
        { id: 'o2', name: 'In progress', color: 'YELLOW' },
        { id: 'o3', name: 'Done', color: 'PURPLE' },
      ],
    },
  };
}

let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();

async function wait(ms: number) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}
async function settle() {
  for (let i = 0; i < 3; i++) await wait(0);
}
async function mount(element: (qc: QueryClient) => ReturnType<typeof createElement>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, element(qc)));
  });
  await settle();
}
const mountAdd = () => mount(() => createElement(AddToProjectsDialog, { sessionId: 7, onClose }));
const mountStatus = (current: DetailsProjectItem['status']) =>
  mount(() => createElement(SetProjectStatusDialog, { sessionId: 7, item: item(current), onClose }));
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
async function click(el: HTMLElement) {
  await act(async () => el.click());
  await settle();
}

beforeEach(() => {
  resetDetailsWrites();
  useAppStore.setState({ toasts: [] });
  getDetailsCandidates.mockReset();
  addToProjects.mockReset();
  setProjectStatus.mockReset();
  onClose.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('AddToProjectsDialog', () => {
  it('lists the candidates as the server ordered them and sends the picks with Add', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [candidate(1, 'Roadmap', true), candidate(2, 'Backlog')] });
    addToProjects.mockResolvedValue(ANSWER);
    await mountAdd();
    expect(getDetailsCandidates).toHaveBeenCalledWith(7, 'projects', '');
    expect(container.textContent).toContain('Add to projects');
    expect(input().placeholder).toBe('Search projects');
    expect(optionTexts()).toEqual(['Roadmapacme/1', 'Backlogacme/2']);
    await click(options()[0]);
    await click(options()[1]);
    await click(submitBtn('Add'));
    expect(addToProjects).toHaveBeenCalledWith(7, ['P1', 'P2']);
    expect(onClose).toHaveBeenCalled();
  });

  it('drops a pick that went in with a failed request (the list re-read) from the count and the next send', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [candidate(1, 'Roadmap'), candidate(2, 'Backlog')] });
    addToProjects.mockRejectedValue(new ApiError(422, 'Could not add'));
    let qcRef!: QueryClient;
    await mount((qc) => {
      qcRef = qc;
      return createElement(AddToProjectsDialog, { sessionId: 7, onClose });
    });
    await click(options()[0]);
    await click(options()[1]);
    await click(submitBtn('Add'));
    await act(async () => qcRef.setQueryData(keys.detailsProjects(7), { ...ANSWER, items: [item(null)] })); // P1 is in now
    await settle();
    expect(container.textContent).toContain('1 selected');
    addToProjects.mockResolvedValue(ANSWER);
    await click(submitBtn('Add'));
    expect(addToProjects).toHaveBeenLastCalledWith(7, ['P2']);
  });

  it('Escape sends the ticked projects once; with none ticked it sends nothing (§54 「複数選択のダイアログを閉じたら反映する」)', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [candidate(1, 'Roadmap'), candidate(2, 'Backlog')] });
    addToProjects.mockResolvedValue(ANSWER);
    await mountAdd();
    const escape = () => act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await escape();
    expect(addToProjects).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    await click(options()[1]);
    await escape();
    await settle();
    expect(addToProjects).toHaveBeenCalledTimes(1);
    expect(addToProjects).toHaveBeenCalledWith(7, ['P2']);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('says so when no project matches', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [] });
    await mountAdd();
    expect(container.textContent).toContain('No matching projects');
  });

  it('closes on a refusal and keeps it for the section line (a toast when none is on screen), with Retry', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [candidate(1, 'Roadmap')] });
    addToProjects.mockRejectedValue(new ApiError(422, 'Could not add'));
    await mountAdd();
    await click(options()[0]);
    await click(submitBtn('Add'));
    expect(onClose).toHaveBeenCalled();
    expect(toasts()).toEqual(['danger: GitHub refused the change: Could not add']);
    const failure = useDetailsWrites.getState().failures['7:projects'];
    expect(failure?.kind === 'error' && failure.retry).toBeTruthy();
  });

  it('closes on a 403 project_scope too; the failure has no Retry (sending again gives the same answer)', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [candidate(1, 'Roadmap')] });
    addToProjects.mockRejectedValue(apiErrorWithCode(403, 'the GitHub token lacks the project scope', 'project_scope', 'gh'));
    await mountAdd();
    await click(options()[0]);
    await click(submitBtn('Add'));
    expect(onClose).toHaveBeenCalled();
    const failure = useDetailsWrites.getState().failures['7:projects'];
    expect(failure?.kind === 'error' && failure.retry).toBeNull();
    expect(toasts()).toEqual(['danger: Needs the project scope to change projects.']);
  });

  it('shows the same line, or the GITHUB_TOKEN one, when the candidates themselves are refused', async () => {
    getDetailsCandidates.mockRejectedValue(apiErrorWithCode(403, 'the GitHub token lacks the project scope', 'project_scope', 'env'));
    await mountAdd();
    expect(container.textContent).toContain('Needs the project scope to change projects.');
    expect(container.textContent).toContain('Add the project scope to GITHUB_TOKEN.');
    expect(container.querySelector('code')).toBeNull();
  });
});

describe('AddToProjectsDialog while sending', () => {
  it('closes at once; the project on its way is laid over the section and left out of the next opening (Issue #1247)', async () => {
    getDetailsCandidates.mockResolvedValue({ items: [candidate(1, 'Roadmap'), candidate(2, 'Backlog')] });
    let done!: (d: DetailsProjectsInfo) => void;
    addToProjects.mockImplementation(() => new Promise((res) => (done = res)));
    await mountAdd();
    await click(options()[0]);
    await click(submitBtn('Add'));
    expect(addToProjects).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useDetailsWrites.getState().pending[7]?.map((p) => p.change)).toEqual([{ kind: 'projects', add: [candidate(1, 'Roadmap')] }]);
    act(() => root.unmount());
    root = createRoot(container);
    await mountAdd();
    expect(optionTexts()).toEqual(['Backlogacme/2']);
    await act(async () => done(ANSWER));
    await settle();
    expect(useDetailsWrites.getState().pending[7]).toBeUndefined();
  });
});

describe('SetProjectStatusDialog', () => {
  it('lists the options in GitHub’s order without the current value, Clear status first, and fetches nothing', async () => {
    await mountStatus({ option_id: 'o2', name: 'In progress', color: 'YELLOW' });
    expect(container.textContent).toContain('Set status in Roadmap');
    expect(optionTexts()).toEqual(['Clear status', 'Todo', 'Done']);
    expect(getDetailsCandidates).not.toHaveBeenCalled();
  });

  it('has no Clear status when no value is set', async () => {
    await mountStatus(null);
    expect(optionTexts()).toEqual(['Todo', 'In progress', 'Done']);
  });

  it('sets the chosen option at once and closes', async () => {
    setProjectStatus.mockResolvedValue(ANSWER);
    await mountStatus(null);
    await click(options()[2]);
    expect(setProjectStatus).toHaveBeenCalledWith(7, { project_id: 'P1', item_id: 'item-1', field_id: 'F', option_id: 'o3' });
    expect(onClose).toHaveBeenCalled();
  });

  it('clears with option_id null', async () => {
    setProjectStatus.mockResolvedValue(ANSWER);
    await mountStatus({ option_id: 'o1', name: 'Todo', color: 'GREEN' });
    await click(options()[0]);
    expect(setProjectStatus).toHaveBeenCalledWith(7, { project_id: 'P1', item_id: 'item-1', field_id: 'F', option_id: null });
  });

  it('searches by a part of the name in the web, and says so when nothing matches', async () => {
    await mountStatus(null);
    await type('PRO');
    expect(optionTexts()).toEqual(['In progress']);
    await type('zzz');
    expect(container.textContent).toContain('No matching statuses');
    expect(getDetailsCandidates).not.toHaveBeenCalled();
  });

  it('closes at once while sending; the choice is laid over the row, and the next one is sent after it (Issue #1247)', async () => {
    const done: Array<(d: DetailsProjectsInfo) => void> = [];
    setProjectStatus.mockImplementation(() => new Promise((res) => done.push(res)));
    await mountStatus(null);
    await click(options()[1]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useDetailsWrites.getState().pending[7]?.map((p) => p.change)).toEqual([
      { kind: 'status', itemId: 'item-1', value: { option_id: 'o2', name: 'In progress', color: 'YELLOW' } },
    ]);
    await click(options()[0]); // another one while the first is going out
    expect(setProjectStatus).toHaveBeenCalledTimes(1);
    await act(async () => done[0](ANSWER));
    await settle();
    expect(setProjectStatus).toHaveBeenCalledTimes(2);
    expect(setProjectStatus).toHaveBeenLastCalledWith(7, { project_id: 'P1', item_id: 'item-1', field_id: 'F', option_id: 'o1' });
    await act(async () => done[1](ANSWER));
    await settle();
    expect(useDetailsWrites.getState().pending[7]).toBeUndefined();
  });

  it('closes on a failure and keeps it for the section line; a 403 project_scope has no Retry', async () => {
    setProjectStatus.mockRejectedValue(apiErrorWithCode(403, 'the GitHub token lacks the project scope', 'project_scope', 'gh'));
    await mountStatus(null);
    await click(options()[0]);
    expect(onClose).toHaveBeenCalled();
    const failure = useDetailsWrites.getState().failures['7:projects'];
    expect(failure?.kind === 'error' && failure.retry).toBeNull();
    expect(toasts()).toEqual(['danger: Needs the project scope to change projects.']);
  });
});
