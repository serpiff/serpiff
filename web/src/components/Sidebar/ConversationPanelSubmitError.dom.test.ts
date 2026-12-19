// @vitest-environment happy-dom
//
// A failed Conversation post / edit / delete is kept in the store by the mutation hook's own `onError` (Issue #1594,
// docs/design.md §16 "ポップアウト" "送信の失敗"), so the panel unmounting mid-request (the pop-out, Commits, a session switch,
// a rebuilt panel) does not lose the message; the rebuilt composer / editor / card words it when drawn. Sends are held on
// promises the test settles by hand.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { SessionInfo } from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { ConversationDialog } from './ConversationDialog';
import { ConversationPanel } from './ConversationPanel';
import { SidebarPanels } from './SidebarPanels';

vi.mock('../Avatar/Avatar', () => ({ Avatar: () => null }));
vi.mock('../Search/searchContextValue', () => ({
  useSearchContext: () => ({ open: false, commentMatchesFor: () => [] }),
}));
vi.mock('../CallsTree/CallsTree', () => ({ CallsTree: () => null }));
vi.mock('../FileTree/FileTree', () => ({ FileTree: () => createElement('div', null, 'files') }));
vi.mock('./ChecksPanel', () => ({ ChecksPanel: () => null }));
vi.mock('./ThreadsPanel', () => ({ ThreadsPanel: () => null }));
vi.mock('./DetailsPanel', () => ({ DetailsPanel: () => null }));
vi.mock('../../lib/useJumpToThread', () => ({ useJumpToThread: () => () => Promise.resolve() }));
// `confirmAction` answers at once, or (`heldConfirms` set) waits for the test to answer.
let heldConfirms: Array<(ok: boolean) => void> | null = null;
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  confirmAction: () => (heldConfirms ? new Promise<boolean>((r) => heldConfirms!.push(r)) : Promise.resolve(true)),
}));

interface Call {
  kind: 'post' | 'edit' | 'delete';
  sessionId: number;
  resolve: (v?: unknown) => void;
  reject: (e: unknown) => void;
}
const calls: Call[] = [];
function hold(kind: Call['kind'], sessionId: number): Promise<unknown> {
  return new Promise((resolve, reject) => calls.push({ kind, sessionId, resolve, reject }));
}
const lastCall = () => calls[calls.length - 1]!;
const count = (kind: Call['kind']) => calls.filter((c) => c.kind === kind).length;

const md = (html: string) => ({ segments: [{ type: 'html', html }] });
const author = { login: 'a', avatar_url: '' };
const base = { created_at: '2026-01-02T00:00:00Z', submitted_at: '2026-01-02T00:00:00Z' };
const items = [
  { ...base, type: 'comment', id: 'IC_mine', author, body: 'my comment', body_rendered: md('<p>my comment</p>'), mine: true },
  { ...base, type: 'comment', id: 'IC_mine2', author, body: 'my second', body_rendered: md('<p>my second</p>'), mine: true },
];
const conversation = {
  description: { author, created_at: '2026-01-01T00:00:00Z', body: 'desc', body_rendered: md('<p>desc</p>') },
  items,
};

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getConversation: () => Promise.resolve(conversation),
  getThreads: () => Promise.reject(new Error('stub')),
  getChecks: () => Promise.reject(new Error('stub')),
  getSuggestions: () => Promise.reject(new Error('stub')),
  getReviewers: () => Promise.reject(new Error('stub')),
  getDetails: () => Promise.reject(new Error('stub')),
  apiGet: (path: string) => {
    const m = /^\/api\/sessions\/(\d+)(.*)$/.exec(path.split('?')[0]!);
    if (!m) return Promise.reject(new Error(`unexpected ${path}`));
    return Promise.resolve(m[2] ? [] : pr(Number(m[1])));
  },
  postConversationComment: (id: number) => hold('post', id),
  updateConversationComment: (id: number) => hold('edit', id),
  updateConversationReview: (id: number) => hold('edit', id),
  deleteConversationComment: (id: number) => hold('delete', id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pr = (id: number) => ({ id, kind: { type: 'pull_request', number: 3 }, head_sha: 'a'.repeat(40), merge_base_sha: 'b'.repeat(40) }) as unknown as SessionInfo;

let container: HTMLDivElement;
let railHost: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
/** Renders `ui` in a provider; the same call again re-renders (keeps what stays mounted). */
async function render(ui: ReactNode) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, ui));
  });
  await settle();
}
const panel = (sessionId = 7) => createElement(ConversationPanel, { key: sessionId, sessionId });
const nothing = () => createElement('div');

beforeEach(() => {
  // A refetch must not reach the network.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  calls.length = 0;
  heldConfirms = null;
  vi.stubGlobal('confirm', () => true);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(7), pr(7));
  qc.setQueryData(keys.session(8), pr(8));
  useAppStore.setState({
    conversationDrafts: {},
    conversationEdits: {},
    conversationPostErrors: {},
    conversationDeleteErrors: {},
    conversationDialogOpen: false,
    sidebarPanel: 'conversation',
    sidebarLastPanel: 'conversation',
    commentDraft: null,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  railHost = document.createElement('div');
  document.body.appendChild(railHost);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  railHost.remove();
  useAppStore.setState({ conversationDialogOpen: false });
});

const buttons = (label: string) => [...container.querySelectorAll('button')].filter((b) => b.textContent === label) as HTMLButtonElement[];
const byLabel = (label: string) => [...container.querySelectorAll(`button[aria-label="${label}"]`)] as HTMLButtonElement[];
/** A click, then a tick: `onMutate` runs inside the click, but the observers (and so the render) are told through the notify
 * manager's `setTimeout`. */
const click = async (b: HTMLElement | undefined) => {
  await act(async () => b!.click());
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};
const has = (text: string) => container.textContent!.includes(text);
/** The observers are told in a later tick (the notify manager), so settle before looking. */
const reject = async (c: Call, e: unknown) => {
  await act(async () => c.reject(e));
  await settle();
};

/** The post button, with a draft already typed. */
async function post(text = 'hello', sessionId = 7) {
  await act(async () => useAppStore.getState().setConversationDraft(sessionId, text));
  await click(buttons('Comment')[0]);
}
/** Opens the edit box of the first own comment and submits it. */
async function edit(text = 'edited') {
  await click(byLabel('Edit')[0]);
  await act(async () => useAppStore.getState().setConversationEditText(7, text));
  await click(buttons('Submit')[0]);
}
async function del(index = 0) {
  await click(byLabel('Delete')[index]);
  await settle();
}

describe('a Conversation send failing after the panel was rebuilt', () => {
  it('shows a post error in the new composer', async () => {
    await render(panel());
    await post();
    await render(nothing());
    await render(panel());
    expect(has('Failed to post')).toBe(false);
    await reject(lastCall(), new Error('boom'));
    expect(has('Failed to post the comment: boom')).toBe(true);
  });

  it('shows an edit error in the new editor', async () => {
    await render(panel());
    await edit();
    await render(nothing());
    await render(panel());
    await reject(lastCall(), new Error('bang'));
    expect(has('Failed to update the comment: bang')).toBe(true);
    expect(container.querySelector('textarea')!.value).toBe('edited');
  });

  it('shows a delete error on the new card, and only on that item', async () => {
    await render(panel());
    await del(0);
    await render(nothing());
    await render(panel());
    await reject(lastCall(), new Error('nope'));
    const cards = [...container.querySelectorAll('[class*="item_"]')].filter((e) => e.querySelector('button[aria-label="Delete"]'));
    expect(has('Failed to delete the comment: nope')).toBe(true);
    expect(cards.filter((c) => c.textContent!.includes('Failed to delete')).length).toBe(1);
    expect(cards[0]!.textContent).toContain('Failed to delete');
    expect(cards[1]!.textContent).not.toContain('Failed to delete');
  });
});

describe('the pop-out', () => {
  const both = (extra: ReactNode = null) =>
    createElement(
      'div',
      null,
      createElement(SidebarPanels, { sessionId: 7, railHost }),
      createElement(ConversationDialog, { sessionId: 7 }),
      extra,
    );

  it('shows an error of a post sent in the sidebar, in the dialog', async () => {
    await render(both());
    await post();
    await act(async () => useAppStore.getState().setConversationDialogOpen(true));
    await settle();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await reject(lastCall(), new ApiError(422, 'Body is bad'));
    expect(container.querySelector('[role="dialog"]')!.textContent).toContain('GitHub refused the comment: Body is bad');
  });

  it('shows an error of a post sent in the dialog, in the sidebar once it is closed', async () => {
    await render(both());
    await act(async () => useAppStore.getState().setConversationDialogOpen(true));
    await settle();
    await post();
    await act(async () => useAppStore.getState().setConversationDialogOpen(false));
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await reject(lastCall(), new Error('late'));
    expect(has('Failed to post the comment: late')).toBe(true);
  });
});

describe('leaving the Conversation section', () => {
  it('keeps an error when the section is hidden by Commits (read-only) and comes back', async () => {
    const commits = { readOnly: true, commit: 'c'.repeat(40), snapshot: null };
    const sidebar = (value: typeof commits | null) =>
      value === null
        ? createElement(SidebarPanels, { sessionId: 7, railHost })
        : createElement(DiffSourceContext.Provider, { value }, createElement(SidebarPanels, { sessionId: 7, railHost }));
    await render(sidebar(null));
    await post();
    await render(sidebar(commits));
    expect(container.querySelector('textarea')).toBeNull();
    await reject(lastCall(), new Error('away'));
    await render(sidebar(null));
    expect(has('Failed to post the comment: away')).toBe(true);
  });

  it('keeps an error across another panel being opened', async () => {
    await render(createElement(SidebarPanels, { sessionId: 7, railHost }));
    await post();
    await reject(lastCall(), new Error('hidden'));
    await act(async () => useAppStore.setState({ sidebarPanel: 'files', sidebarLastPanel: 'files' }));
    await settle();
    await act(async () => useAppStore.setState({ sidebarPanel: 'conversation', sidebarLastPanel: 'conversation' }));
    await settle();
    expect(has('Failed to post the comment: hidden')).toBe(true);
  });
});

describe('switching sessions', () => {
  it('keeps session A\'s error off B and shows it again on A', async () => {
    await render(panel(7));
    await post('a text', 7);
    await render(panel(8));
    await reject(lastCall(), new Error('for A'));
    expect(has('for A')).toBe(false);
    await render(panel(7));
    expect(has('Failed to post the comment: for A')).toBe(true);
  });
});

describe('an edit that moved on', () => {
  it('does not put the error on a different item\'s box opened after Cancel', async () => {
    await render(panel());
    await edit();
    const sent = lastCall();
    await click(buttons('Cancel')[0]);
    await click(byLabel('Edit')[1]);
    expect(useAppStore.getState().conversationEdits[7]?.itemId).toBe('IC_mine2');
    await reject(sent, new Error('old'));
    expect(has('Failed to update')).toBe(false);
    expect(useAppStore.getState().conversationEdits[7]?.submitError).toBeUndefined();
  });
});

describe('when the error goes away', () => {
  it('goes with the next post, and with a success', async () => {
    await render(panel());
    await post();
    await reject(lastCall(), new Error('one'));
    expect(has('Failed to post the comment: one')).toBe(true);
    await click(buttons('Comment')[0]);
    expect(has('Failed to post')).toBe(false);
    await reject(lastCall(), new Error('two'));
    expect(has('Failed to post the comment: two')).toBe(true);
    await click(buttons('Comment')[0]);
    await act(async () => lastCall().resolve({ id: 'c1' }));
    await settle();
    expect(has('Failed to post')).toBe(false);
    expect(useAppStore.getState().conversationPostErrors[7]).toBeUndefined();
  });

  it('stays when the draft is changed during the send', async () => {
    await render(panel());
    await post();
    await act(async () => useAppStore.getState().setConversationDraft(7, 'hello, more'));
    await reject(lastCall(), new Error('kept'));
    await act(async () => useAppStore.getState().setConversationDraft(7, 'hello, even more'));
    expect(has('Failed to post the comment: kept')).toBe(true);
  });

  it('goes with an edit being cancelled, and stays through typing', async () => {
    await render(panel());
    await edit();
    await reject(lastCall(), new Error('e'));
    expect(has('Failed to update the comment: e')).toBe(true);
    await act(async () => useAppStore.getState().setConversationEditText(7, 'edited again'));
    expect(has('Failed to update the comment: e')).toBe(true);
    await click(buttons('Cancel')[0]);
    await click(byLabel('Edit')[0]);
    expect(has('Failed to update')).toBe(false);
  });

  it('goes with the next send of an edit, and with the next delete of that item', async () => {
    await render(panel());
    await edit();
    await reject(lastCall(), new Error('e1'));
    await click(buttons('Submit')[0]);
    expect(has('Failed to update')).toBe(false);
    await act(async () => lastCall().resolve({ body: 'edited', body_rendered: md('<p>edited</p>') }));
    await settle();
    expect(useAppStore.getState().conversationEdits[7]).toBeUndefined();

    await del(1);
    await reject(lastCall(), new Error('d1'));
    expect(has('Failed to delete the comment: d1')).toBe(true);
    await del(1);
    expect(has('Failed to delete')).toBe(false);
    await act(async () => lastCall().resolve(undefined));
    await settle();
    expect(Object.keys(useAppStore.getState().conversationDeleteErrors)).toEqual([]);
  });
});

describe('a second send of a rebuilt box', () => {
  it('keeps the rebuilt Comment button disabled while its post is in flight (so a click never reaches submit())', async () => {
    await render(panel());
    await post();
    await render(nothing());
    await render(panel());
    expect(buttons('Comment')[0]!.disabled).toBe(true);
    await act(async () => {
      buttons('Comment')[0]!.click();
      buttons('Comment')[0]!.click();
    });
    expect(count('post')).toBe(1);
  });

  it('is stopped in the same act for a fresh composer (the isMutating check)', async () => {
    await render(panel());
    await act(async () => useAppStore.getState().setConversationDraft(7, 'twice'));
    await act(async () => {
      buttons('Comment')[0]!.click();
      buttons('Comment')[0]!.click();
    });
    expect(count('post')).toBe(1);
  });

  it('keeps the rebuilt edit Submit disabled while its send is in flight (so a click never reaches submit())', async () => {
    await render(panel());
    await edit();
    await render(nothing());
    await render(panel());
    expect(buttons('Submit')[0]!.disabled).toBe(true);
    await act(async () => {
      buttons('Submit')[0]!.click();
      buttons('Submit')[0]!.click();
    });
    expect(count('edit')).toBe(1);
  });

  it('is stopped in the same act for a fresh edit box (the isMutating check)', async () => {
    await render(panel());
    await click(byLabel('Edit')[0]);
    await act(async () => useAppStore.getState().setConversationEditText(7, 'twice'));
    await act(async () => {
      buttons('Submit')[0]!.click();
      buttons('Submit')[0]!.click();
    });
    expect(count('edit')).toBe(1);
  });
});

describe('a delete asked while another one is confirming', () => {
  it('is not sent once the first one has started', async () => {
    await render(panel());
    heldConfirms = [];
    await click(byLabel('Delete')[0]);
    await click(byLabel('Delete')[1]);
    expect(heldConfirms).toHaveLength(2);
    await act(async () => heldConfirms![0]!(true));
    await settle();
    expect(count('delete')).toBe(1);
    await act(async () => heldConfirms![1]!(true));
    await settle();
    expect(count('delete')).toBe(1);
  });
});

describe('the wording', () => {
  it('says "GitHub refused" for a 422 and "Failed to" for anything else', async () => {
    await render(panel());
    await post();
    await reject(lastCall(), new ApiError(422, 'too long'));
    expect(has('GitHub refused the comment: too long')).toBe(true);
    await click(buttons('Comment')[0]);
    await reject(lastCall(), new ApiError(500, 'server'));
    expect(has('Failed to post the comment: server')).toBe(true);
    expect(has('GitHub refused')).toBe(false);

    await edit();
    await reject(lastCall(), new ApiError(422, 'blank'));
    expect(has('GitHub refused the edit: blank')).toBe(true);

    await del(1);
    await reject(lastCall(), new ApiError(422, 'cannot'));
    expect(has('GitHub refused the delete: cannot')).toBe(true);
  });
});
