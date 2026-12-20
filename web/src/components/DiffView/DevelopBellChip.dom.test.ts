// @vitest-environment happy-dom
//
// `DevelopBellChip` (Issue #1331, docs/design.md §59 「Review のフッターの Develop のベル」): hidden with no Develop chat, counts
// `done` / `permission` chats, lists them (permission first) and a row opens that chat in Develop. Same raw `createRoot`
// setup as `SuggestionsFinishedChip.dom.test.ts`.

import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BotRecord, DevelopClaudeState, DevelopStatusEntry, RepoRecord, SessionRecord, StandaloneChat } from '../../api/types';
import { overrideRemoteModeForStory } from '../../lib/remoteAccess';
import { resetReviewOnlyForTest } from '../../lib/reviewOnly';
import { useAppStore } from '../../store';
import { DevelopBellChip } from './DevelopBellChip';

const repo = { id: 1, owner: 'noi', name: 'serpiff', path: '/r/serpiff', display_path: '~/r/serpiff', clone_branch: 'main', clone_session_id: null, clone_missing: false } as unknown as RepoRecord;
const wt = (id: number, dir: string) =>
  ({ id, repo_id: 1, kind: { type: 'local_branch', name: `b-${dir}` }, develop: true, worktree_path: `/w/${dir}` }) as unknown as SessionRecord;
const entry = (session_id: number, chat_id: number, claude: DevelopStatusEntry['claude'], title = ''): DevelopStatusEntry => ({
  session_id,
  chat_id,
  title,
  claude,
  removing: false,
});

const bot = (id: number, name: string, claude: DevelopClaudeState): BotRecord => ({ id, name, folder: name, display: `~/serpiff/bots/${name}`, created_at: '', chat_id: id * 10, title: '', claude, schedule_alert: false, schedules: 0, icon: null, color: null, avatar: null });

const chat = (id: number, title: string, claude: DevelopClaudeState): StandaloneChat => ({ id, title, claude, last_active_at: '', created_at: '' });

let sessions: SessionRecord[] = [];
let status: DevelopStatusEntry[] = [];
let bots: BotRecord[] = [];
let standalone: StandaloneChat[] = [];
let deletingRepos = new Set<number>();
const polls = vi.hoisted(() => ({ count: 0 }));

vi.mock('../../api/queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/queries')>()),
  useSessions: () => ({ data: sessions }),
  useRepos: () => ({ data: [repo] }),
  useDevelopStatus: () => {
    polls.count++;
    return { data: status };
  },
  useBots: () => {
    polls.count++;
    return { data: bots };
  },
  useStandaloneChats: () => {
    polls.count++;
    return { data: standalone };
  },
  useDeletingDevelopIds: () => new Set<number>(),
  useDeletingRepoIds: () => deletingRepos,
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  resetReviewOnlyForTest();
  polls.count = 0;
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  useAppStore.setState({ appMode: 'review', developSessionId: null, developChatId: null, developBotId: null, developStandaloneId: null, developOpenNonce: 0 });
  sessions = [];
  status = [];
  bots = [];
  standalone = [];
  deletingRepos = new Set();
});

function mount(paneRef = createRef<HTMLElement>()) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(createElement(DevelopBellChip, { diffPaneRef: paneRef })));
}

const chipButton = () => container!.querySelector('button[aria-haspopup="dialog"]') as HTMLButtonElement | null;
const rowButtons = () => [...container!.querySelectorAll('[data-testid="develop-bell-row"]')] as HTMLElement[];

describe('DevelopBellChip', () => {
  it('on the Review-only page (§107) is not drawn and asks for nothing (status, bots, chats), whatever waits', () => {
    resetReviewOnlyForTest(true);
    sessions = [wt(1, 'a')];
    status = [entry(1, 11, 'permission')];
    mount();
    expect(container!.querySelector('button')).toBeNull();
    expect(polls.count).toBe(0);
  });

  it('elsewhere reads all three, as before', () => {
    resetReviewOnlyForTest(false);
    sessions = [wt(1, 'a')];
    status = [entry(1, 11, 'permission')];
    mount();
    expect(chipButton()).not.toBeNull();
    expect(polls.count).toBeGreaterThanOrEqual(3);
  });

  it('is not drawn while there is no Develop chat', () => {
    sessions = [wt(1, 'a')];
    mount();
    expect(container!.querySelector('button')).toBeNull();
  });

  it('is a grey 0 that opens nothing when no chat waits (busy and idle are not counted)', () => {
    sessions = [wt(1, 'a'), wt(2, 'b')];
    status = [entry(1, 11, 'busy'), entry(2, 21, 'idle')];
    mount();
    expect(chipButton()).toBeNull();
    const empty = container!.querySelector('button[aria-disabled="true"]') as HTMLButtonElement;
    expect(empty.textContent).toBe('0');
    expect(empty.getAttribute('aria-label')).toBe('No Develop chats waiting');
    expect(empty.getAttribute('title')).toBe('No Develop chats waiting');
    expect(empty.className).toContain('chipEmpty');
    expect(empty.className).not.toContain('chipJump');
    act(() => empty.click());
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
  });

  it('counts done and permission chats and lists permission first, then the list order', () => {
    sessions = [wt(1, 'alpha'), wt(2, 'beta'), wt(3, 'gamma'), wt(4, 'delta')];
    status = [entry(1, 11, 'done'), entry(2, 21, 'busy'), entry(3, 31, 'permission'), entry(4, 41, 'done')];
    mount();
    expect(chipButton()!.textContent).toBe('3');
    expect(chipButton()!.getAttribute('aria-label')).toBe('3 Develop chats waiting for you');
    expect(chipButton()!.getAttribute('title')).toBe('3 Develop chats waiting for you');
    expect(chipButton()!.className).toContain('chipJump');
    act(() => chipButton()!.click());
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-label')).toBe('Waiting in Develop');
    expect(rowButtons().map((r) => r.textContent)).toEqual(['gammaNeeds permission', 'alphaFinished', 'deltaFinished']);
    // Only the 3 rows and Close: no Dismiss buttons.
    expect(dialog.querySelectorAll('button')).toHaveLength(3 + 1);
  });

  it('closes an open list when the count reaches 0', () => {
    sessions = [wt(1, 'alpha')];
    status = [entry(1, 11, 'done')];
    mount();
    act(() => chipButton()!.click());
    expect(container!.querySelector('[role="dialog"]')).not.toBeNull();
    status = [entry(1, 11, 'idle')];
    act(() => root!.render(createElement(DevelopBellChip, { diffPaneRef: createRef<HTMLElement>() })));
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
    expect(container!.querySelector('button[aria-disabled="true"]')).not.toBeNull();
  });

  it('hands focus to the diff pane when the chip goes away (no Develop chat left)', () => {
    const pane = document.createElement('div');
    pane.tabIndex = -1;
    document.body.appendChild(pane);
    sessions = [wt(1, 'alpha')];
    status = [entry(1, 11, 'done')];
    const paneRef = { current: pane as HTMLElement | null };
    mount(paneRef as never);
    chipButton()!.focus();
    status = [];
    act(() => root!.render(createElement(DevelopBellChip, { diffPaneRef: paneRef })));
    expect(container!.querySelector('button')).toBeNull();
    expect(document.activeElement).toBe(pane);
    pane.remove();
  });

  it('leaves out the chats of a repository being deleted (Issue #1380)', () => {
    sessions = [wt(1, 'alpha')];
    status = [entry(1, 11, 'done')];
    deletingRepos = new Set([1]);
    mount();
    expect(chipButton()).toBeNull();
  });

  it('adds the chat name from 2 chats in a worktree', () => {
    sessions = [wt(1, 'alpha'), wt(2, 'beta')];
    status = [entry(1, 11, 'idle', 'First'), entry(1, 12, 'done', ''), entry(2, 21, 'done', 'Solo')];
    mount();
    act(() => chipButton()!.click());
    expect(rowButtons().map((r) => r.textContent)).toEqual(['alpha · New sessionFinished', 'betaFinished']);
  });

  it('a row opens Develop on that session and chat', () => {
    sessions = [wt(1, 'alpha'), wt(2, 'beta')];
    status = [entry(1, 11, 'done'), entry(2, 21, 'permission'), entry(2, 22, 'idle')];
    useAppStore.setState({ selectedSessionId: 5 });
    mount();
    act(() => chipButton()!.click());
    act(() => rowButtons()[0].click());
    const s = useAppStore.getState();
    expect([s.appMode, s.developSessionId, s.developChatId, s.selectedSessionId]).toEqual(['develop', 2, 21, 5]);
    expect(s.developOpenNonce).toBe(1);
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
  });

  it('hands focus to the diff pane when the count reaches 0', () => {
    const pane = document.createElement('div');
    pane.tabIndex = -1;
    document.body.appendChild(pane);
    sessions = [wt(1, 'alpha')];
    status = [entry(1, 11, 'done')];
    const paneRef = { current: pane as HTMLElement | null };
    mount(paneRef as never);
    chipButton()!.focus();
    status = [entry(1, 11, 'idle')];
    act(() => root!.render(createElement(DevelopBellChip, { diffPaneRef: paneRef })));
    expect(container!.querySelector('button[aria-disabled="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(pane);
    pane.remove();
  });

  // docs/design.md §76: a bot's chat waits in Develop like a worktree's.
  it('is drawn for a bot alone, with no Develop chat', () => {
    bots = [bot(1, 'pr-watch', 'done')];
    mount();
    expect(chipButton()!.textContent).toBe('1');
  });

  it('is a grey 0 when only idle bots exist', () => {
    bots = [bot(1, 'pr-watch', 'idle'), bot(2, 'release', 'busy')];
    mount();
    expect(chipButton()).toBeNull();
    expect(container!.querySelector('button[aria-disabled="true"]')!.textContent).toBe('0');
  });

  it('counts bots with the chats and lists the one that needs permission first', () => {
    sessions = [wt(1, 'alpha')];
    status = [entry(1, 11, 'done')];
    bots = [bot(1, 'pr-watch', 'done'), bot(2, 'release', 'permission'), bot(3, 'quiet', 'idle')];
    mount();
    expect(chipButton()!.textContent).toBe('3');
    act(() => chipButton()!.click());
    expect(rowButtons().map((r) => r.textContent)).toEqual(['releaseNeeds permission', 'alphaFinished', 'pr-watchFinished']);
  });

  it('a bot row opens Develop on that bot, letting go of the worktree', () => {
    sessions = [wt(1, 'alpha')];
    status = [entry(1, 11, 'idle')];
    bots = [bot(7, 'pr-watch', 'done')];
    useAppStore.setState({ selectedSessionId: 5, developSessionId: 1, developChatId: 11 });
    mount();
    act(() => chipButton()!.click());
    act(() => rowButtons()[0].click());
    const s = useAppStore.getState();
    expect([s.appMode, s.developBotId, s.developSessionId, s.developChatId, s.selectedSessionId]).toEqual(['develop', 7, null, null, 5]);
    expect(s.developOpenNonce).toBe(1);
    expect(container!.querySelector('[role="dialog"]')).toBeNull();
  });

  it('draws a bot\'s avatar (16px) left of its name, and none on a worktree\'s chat (docs/design.md §88)', () => {
    sessions = [wt(1, 'alpha')];
    status = [entry(1, 11, 'done')];
    bots = [{ ...bot(7, 'pr-watch', 'done'), icon: 'cat', color: 'pink' }];
    mount();
    act(() => chipButton()!.click());
    const [chat, botRow] = rowButtons();
    expect(chat.querySelector('[data-bot-avatar]')).toBeNull();
    const tile = botRow.querySelector('[data-bot-avatar="tile"]')!;
    expect([tile.getAttribute('width'), tile.getAttribute('data-icon'), tile.getAttribute('data-color')]).toEqual(['16', 'cat', 'pink']);
    expect(botRow.querySelector('[data-bot-avatar] + span')!.textContent).toBe('pr-watch');
  });

  // docs/design.md §104: a standalone chat waits in Develop like a worktree's.
  it('is drawn for a standalone chat alone, and a row without a name says New chat', () => {
    standalone = [chat(3, '', 'done'), chat(4, 'Weather APIs', 'idle')];
    mount();
    expect(chipButton()!.textContent).toBe('1');
    act(() => chipButton()!.click());
    expect(rowButtons().map((r) => r.textContent)).toEqual(['New chatFinished']);
  });

  it('counts standalone chats after the bots, permission first', () => {
    sessions = [wt(1, 'alpha')];
    status = [entry(1, 11, 'done')];
    bots = [bot(1, 'pr-watch', 'done')];
    standalone = [chat(3, 'Weather APIs', 'done'), chat(4, 'Regex question', 'permission')];
    mount();
    expect(chipButton()!.textContent).toBe('4');
    act(() => chipButton()!.click());
    expect(rowButtons().map((r) => r.textContent)).toEqual(['Regex questionNeeds permission', 'alphaFinished', 'pr-watchFinished', 'Weather APIsFinished']);
  });

  it('a standalone row opens Develop on that chat, letting go of the worktree and the bot', () => {
    sessions = [wt(1, 'alpha')];
    status = [entry(1, 11, 'idle')];
    standalone = [chat(9, 'Weather APIs', 'done')];
    useAppStore.setState({ selectedSessionId: 5, developSessionId: 1, developChatId: 11 });
    mount();
    act(() => chipButton()!.click());
    act(() => rowButtons()[0].click());
    const s = useAppStore.getState();
    expect([s.appMode, s.developStandaloneId, s.developBotId, s.developSessionId, s.developChatId, s.selectedSessionId]).toEqual(['develop', 9, null, null, null, 5]);
    expect(s.developOpenNonce).toBe(1);
  });
});

// docs/design.md §98: from outside the chip is drawn from the chats the outward listener serves.
describe('DevelopBellChip from outside', () => {
  it('is drawn', () => {
    const undo = overrideRemoteModeForStory(true);
    try {
      sessions = [wt(1, 'alpha')];
      status = [entry(1, 11, 'done')];
      mount();
      expect(chipButton()).not.toBeNull();
    } finally {
      undo();
    }
  });
});
