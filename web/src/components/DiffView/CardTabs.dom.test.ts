// @vitest-environment happy-dom
//
// `CardTabs` (Issue #774, docs/design.md §41 "行の下のタブ"): the tab row shows
// only where a place has both comment and question threads.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow } from '../../api/types';
import { resetPendingRefocusForTest } from '../../lib/editorRefocus';
import { commentHiddenByQuestionTab } from '../../lib/useSearch';
import { useAppStore } from '../../store';
import { CardTabs } from './CardTabs';
import { CommentEditor } from './CommentEditor';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // The editor's emoji completion fetches /api/emojis; keep it off the network (it never answers).
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({ cardTabs: {}, commentDraft: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  resetPendingRefocusForTest();
  container.remove();
});

const ANCHOR = { side: 'right' as const, line: 12, startLine: 10 };
const OPEN = { path: 'a.go', anchor: ANCHOR, commentTab: true, modes: { comment: true, question: true, held: false } };

async function mount(commentCount: number, questionCount: number, newDraft?: Parameters<typeof CardTabs>[0]['newDraft'], withEditor = false) {
  await act(async () => {
    root.render(
      createElement(CardTabs, {
        tabKey: 'k',
        commentCount,
        questionCount,
        newDraft,
        // The draft's own line key, which the store writes when a draft opens (a Rendered popover follows it).
        followKeys: withEditor ? ['a.go\0right\x0012'] : undefined,
        editor: withEditor ? createElement('div', { 'data-testid': 'editor' }, 'the editor') : undefined,
        comments: createElement('div', { 'data-testid': 'comments' }, 'the comments'),
        questions: createElement('div', { 'data-testid': 'questions' }, 'the questions'),
      }),
    );
  });
}
const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')];
const has = (id: string) => container.querySelector(`[data-testid="${id}"]`) !== null;

describe('CardTabs', () => {
  it('draws both kinds without tabs when only one kind is there, or none', async () => {
    await mount(2, 0);
    expect(tabs()).toHaveLength(0);
    expect(has('comments')).toBe(true);
    await mount(0, 1);
    expect(tabs()).toHaveLength(0);
    expect(has('questions')).toBe(true);
    await mount(0, 0);
    expect(container.querySelector('[role="tablist"]')).toBeNull();
  });

  it('puts the tab row inside one card frame, with the chosen threads under it', async () => {
    await mount(2, 1);
    const frame = container.querySelector('[class*="cardTabsCard"]');
    expect(frame).not.toBeNull();
    expect(frame?.contains(container.querySelector('[role="tablist"]'))).toBe(true);
    expect(frame?.querySelector('[class*="cardTabsBody"] [data-testid="comments"]')).not.toBeNull();
    expect(frame?.className).not.toContain('questionChosen');
    await act(async () => tabs()[1].click());
    expect(container.querySelector('[class*="cardTabsCard"]')?.className).toContain('questionChosen');
  });

  it('adds no frame of its own when only one kind is there', async () => {
    await mount(2, 0);
    expect(container.querySelector('[class*="cardTabsCard"]')).toBeNull();
    await mount(0, 1);
    expect(container.querySelector('[class*="cardTabsCard"]')).toBeNull();
  });

  it('shows the counts and starts on Comments when both are there', async () => {
    await mount(2, 1);
    expect(tabs().map((t) => t.textContent)).toEqual(['Comments2', '✦ Questions1']);
    expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
    expect(has('comments')).toBe(true);
    expect(has('questions')).toBe(false);
  });

  it('switches what is drawn, and remembers the choice in the store', async () => {
    await mount(2, 1);
    await act(async () => tabs()[1].click());
    expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
    expect(has('questions')).toBe(true);
    expect(has('comments')).toBe(false);
    expect(useAppStore.getState().cardTabs.k?.tab).toBe('question');
    await act(async () => tabs()[0].click());
    expect(has('comments')).toBe(true);
  });

  it('follows the store (a sent question switches it)', async () => {
    await mount(1, 1);
    await act(async () => useAppStore.getState().setCardTab('k', 'question'));
    expect(has('questions')).toBe(true);
    expect(has('comments')).toBe(false);
  });

  it('moves with the arrow keys, selecting and focusing, with only the selected tab in the Tab order', async () => {
    await mount(2, 1);
    expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1]);
    tabs()[0].focus();
    await act(async () => {
      tabs()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs()[1]);
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0]);
    expect(useAppStore.getState().cardTabs.k?.tab).toBe('question');
    await act(async () => {
      tabs()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    });
    expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
  });

  describe('with a place to start a draft from (Issue #1007)', () => {
    const panel = () => container.querySelector('[class*="cardTabsBody"]');

    it('tabs a place that has only one kind, defaulting to the side that has threads', async () => {
      await mount(0, 2, OPEN);
      expect(tabs().map((t) => t.textContent)).toEqual(['Comments0', '✦ Questions2']);
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
      expect(has('questions')).toBe(true);
      await mount(2, 0, OPEN);
      expect(tabs().map((t) => t.textContent)).toEqual(['Comments2', '✦ Questions0']);
      expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
      await mount(0, 0, OPEN);
      expect(tabs()).toHaveLength(0);
    });

    it('does not draw an empty side that no draft is open in, even if the store chose it', async () => {
      useAppStore.getState().setCardTab('k', 'comment');
      await mount(0, 2, OPEN);
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
      expect(has('questions')).toBe(true);
      expect(useAppStore.getState().commentDraft).toBeNull();
    });

    it("opens a comment draft at the threads' position when the empty Comments tab is chosen, and draws it there", async () => {
      await mount(0, 1, OPEN);
      expect(useAppStore.getState().commentDraft).toBeNull();
      await act(async () => tabs()[0].click());
      expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'a.go', side: 'right', line: 12, startLine: 10, mode: 'comment' });
      // The caller now passes the editor.
      await mount(0, 1, OPEN, true);
      expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
      expect(container.querySelector('[class*="cardTabsBody"] [data-testid="editor"]')).not.toBeNull();
      expect(container.querySelector('[class*="cardTabsBody"] button')).toBeNull();
    });

    it('goes back to the side with threads once the draft is closed', async () => {
      await mount(0, 1, OPEN);
      await act(async () => tabs()[0].click());
      await mount(0, 1, OPEN, true);
      expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
      useAppStore.getState().closeCommentDraft();
      await mount(0, 1, OPEN);
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
      expect(has('questions')).toBe(true);
    });

    it('opens a question draft when the empty Questions tab is chosen', async () => {
      await mount(1, 0, OPEN);
      await act(async () => tabs()[1].click());
      expect(useAppStore.getState().commentDraft).toMatchObject({ line: 12, mode: 'question' });
    });

    it('replaces an empty draft elsewhere', async () => {
      useAppStore.getState().openCommentDraft('b.go', 'right', 3, { mode: 'comment' });
      await mount(1, 0, OPEN);
      await act(async () => tabs()[1].click());
      expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'a.go', line: 12, mode: 'question' });
    });

    it('keeps a draft with text elsewhere, opens nothing, tells by a toast and leaves the tab as it was', async () => {
      useAppStore.getState().openCommentDraft('b.go', 'right', 3, { text: 'unsent' });
      useAppStore.setState({ toasts: [] });
      await mount(1, 0, OPEN);
      await act(async () => tabs()[1].click());
      expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'b.go', text: 'unsent' });
      expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
      expect(useAppStore.getState().toasts.map((x) => x.text)).toEqual(['Finish or close the draft you are writing first']);
    });

    it('keeps the focus and the selection on the tab when an arrow key is refused by a draft with text elsewhere (#1024)', async () => {
      useAppStore.getState().openCommentDraft('b.go', 'right', 3, { text: 'unsent' });
      useAppStore.setState({ toasts: [] });
      await mount(1, 0, OPEN);
      tabs()[0].focus();
      for (const k of ['ArrowRight', 'End']) {
        await act(async () => {
          tabs()[0].dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
        });
        expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
        expect(document.activeElement).toBe(tabs()[0]);
        expect(tabs().map((t) => t.tabIndex)).toEqual([0, -1]);
      }
      expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'b.go', text: 'unsent' });
      expect(useAppStore.getState().toasts.map((x) => x.text)).toEqual([
        'Finish or close the draft you are writing first',
        'Finish or close the draft you are writing first',
      ]);
    });

    it('with the real editor in the tabs, an arrow key to the empty side opens the draft and the textarea takes the focus (#1024)', async () => {
      const qc = new QueryClient();
      qc.setQueryData(keys.session(1), { head_sha: 'a'.repeat(40) });
      const rows: DiffRow[] = [10, 11, 12].map((n) => ({ left: { number: n, text: 'c' }, right: { number: n, text: 'c' }, kind: 'context' }));
      // As SplitDiff passes it: the editor only while a draft is open here.
      function Host() {
        const draft = useAppStore((s) => s.commentDraft);
        return createElement(CardTabs, {
          tabKey: 'k',
          commentCount: 1,
          questionCount: 0,
          newDraft: OPEN,
          followKeys: ['a.go\0right\x0012'],
          editor: draft
            ? createElement(CommentEditor, { sessionId: 1, position: 'L12', side: 'right', placement: 'inline', rows, modes: OPEN.modes, bare: true })
            : undefined,
          comments: createElement('div', null, 'the comments'),
          questions: createElement('div', null, 'the questions'),
        });
      }
      await act(async () => root.render(createElement(QueryClientProvider, { client: qc }, createElement(Host))));
      tabs()[0].focus();
      await act(async () => {
        tabs()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      });
      expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'a.go', line: 12, mode: 'question' });
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(container.querySelector('textarea'));
    });

    it('disables the empty Comments tab while comments are held, with the reason, and does nothing on a click', async () => {
      await mount(0, 1, { ...OPEN, modes: { comment: false, question: true, held: false } });
      expect(tabs()[0].getAttribute('aria-disabled')).toBe('true');
      expect(tabs()[0].title).toBe('Comments are unavailable right now.');
      await act(async () => tabs()[0].click());
      expect(useAppStore.getState().commentDraft).toBeNull();
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
    });

    it('words a held head apart from unreadable threads', async () => {
      await mount(0, 1, { ...OPEN, modes: { comment: false, question: true, held: true } });
      expect(tabs()[0].title).toBe('The pull request has new commits. Refresh to comment.');
    });

    it('still lets Comments with threads be looked at while held', async () => {
      await mount(1, 1, { ...OPEN, modes: { comment: false, question: true, held: true } });
      expect(tabs()[0].getAttribute('aria-disabled')).toBeNull();
      await act(async () => tabs()[1].click());
      await act(async () => tabs()[0].click());
      expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
      expect(useAppStore.getState().commentDraft).toBeNull();
    });

    it('switches a draft already open here to the chosen tab\'s mode, keeping its text', async () => {
      useAppStore.getState().openCommentDraft('a.go', 'right', 12, { startLine: 10, mode: 'comment' });
      useAppStore.getState().setCommentDraftText('half written');
      await mount(1, 0, OPEN, true);
      await act(async () => tabs()[1].click());
      expect(useAppStore.getState().commentDraft).toMatchObject({ mode: 'question', text: 'half written' });
    });

    it('marks the body as a tabpanel', async () => {
      await mount(1, 1, OPEN);
      expect(panel()?.getAttribute('role')).toBe('tabpanel');
    });

    it('does not tab a place without a Comments tab (a local branch) or where nothing can be asked', async () => {
      await mount(0, 1, { ...OPEN, commentTab: false, modes: { comment: false, question: true, held: false } });
      expect(tabs()).toHaveLength(0);
      await mount(1, 0, { ...OPEN, modes: { comment: true, question: false, held: false } });
      expect(tabs()).toHaveLength(0);
    });
  });

  describe('the draft editor inside the tabs (Issue #1007)', () => {
    const panel = () => container.querySelector('[class*="cardTabsBody"]');
    const inPanel = (id: string) => panel()?.querySelector(`[data-testid="${id}"]`) != null;
    const open = (mode: 'comment' | 'question') => useAppStore.getState().openCommentDraft('a.go', 'right', 12, { startLine: 10, mode });

    it('puts the editor under the threads of the draft\'s mode, and opening selects that tab', async () => {
      open('question');
      await mount(2, 1, OPEN, true);
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
      expect(inPanel('questions')).toBe(true);
      expect(inPanel('editor')).toBe(true);
      expect(inPanel('comments')).toBe(false);
      expect(container.querySelectorAll('[data-testid="editor"]')).toHaveLength(1);
      expect(useAppStore.getState().cardTabs['a.go\0right\x0012']?.tab).toBe('question');
    });

    it('takes the place of the button on a side with no threads', async () => {
      open('comment');
      await mount(0, 2, OPEN, true);
      expect(inPanel('editor')).toBe(true);
      expect(panel()?.querySelector('button')).toBeNull();
    });

    it('switches the draft\'s mode with the outer tab, keeping its text', async () => {
      open('comment');
      useAppStore.getState().setCommentDraftText('half');
      await mount(1, 1, OPEN, true);
      await act(async () => tabs()[1].click());
      expect(useAppStore.getState().commentDraft).toMatchObject({ mode: 'question', text: 'half' });
      expect(inPanel('editor')).toBe(true);
      expect(inPanel('questions')).toBe(true);
      await act(async () => tabs()[0].click());
      expect(useAppStore.getState().commentDraft?.mode).toBe('comment');
      expect(inPanel('comments')).toBe(true);
    });

    it('keeps the mode when held: Comments (with threads) is only looked at, the editor stays in Questions', async () => {
      open('question');
      await mount(1, 1, { ...OPEN, modes: { comment: false, question: true, held: true } }, true);
      await act(async () => tabs()[0].click());
      expect(useAppStore.getState().commentDraft?.mode).toBe('question');
      expect(useAppStore.getState().cardTabs.k?.tab).toBe('comment');
      expect(inPanel('editor')).toBe(false);
      expect(inPanel('comments')).toBe(true);
      await act(async () => tabs()[1].click());
      expect(inPanel('editor')).toBe(true);
    });

    it('keeps a draft\'s side shown when its threads are deleted, and falls back to the other side without one', async () => {
      useAppStore.getState().setCardTab('k', 'question');
      open('question');
      await mount(1, 1, OPEN, true);
      await mount(1, 0, OPEN, true);
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
      expect(inPanel('editor')).toBe(true);
      useAppStore.getState().closeCommentDraft();
      await mount(1, 0, OPEN);
      expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
      expect(inPanel('comments')).toBe(true);
    });

    it('shows the tab the store says, with no editor on the other side (a jump from the Questions section)', async () => {
      open('comment');
      await mount(1, 1, OPEN, true);
      expect(inPanel('editor')).toBe(true);
      await act(async () => useAppStore.getState().setCardTab('k', 'question'));
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
      expect(inPanel('questions')).toBe(true);
      expect(inPanel('editor')).toBe(false);
      expect(useAppStore.getState().commentDraft?.mode).toBe('comment');
    });

    it('keeps the draft\'s tab when another place (the card\'s copy of the line) chose one; a choice of its own place is followed', async () => {
      open('comment');
      await mount(1, 1, OPEN, true);
      expect(inPanel('editor')).toBe(true);
      await act(async () => useAppStore.getState().setCardTab('k', 'question', 'a card'));
      expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
      expect(inPanel('editor')).toBe(true);
      // A landing or a send is the diff's own choice, which this place follows, as before.
      await act(async () => useAppStore.getState().setCardTab('k', 'question'));
      expect(inPanel('editor')).toBe(false);
    });

    it('a place with no editor follows the latest choice wherever it was made, and writes its own place on a click', async () => {
      await mount(1, 1, OPEN);
      await act(async () => useAppStore.getState().setCardTab('k', 'question', 'a card'));
      expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
      await act(async () => tabs()[0].click());
      expect(useAppStore.getState().cardTabs.k).toMatchObject({ tab: 'comment' });
      expect(useAppStore.getState().cardTabs.k?.place).toBeUndefined();
    });

    it('a Rendered popover (its tabKey is its own, the line keys are followKeys) finds a reply written in it', async () => {
      useAppStore.getState().openReplyDraft('T1', 'a.go', 'right', 12, 'diff');
      await act(async () => {
        root.render(
          createElement(CardTabs, {
            tabKey: 'rendered\0a.go\0u',
            followKeys: ['a.go\0right\x0012'],
            commentCount: 1,
            questionCount: 1,
            comments: createElement('div', { 'data-testid': 'comments' }, 'the comments'),
            questions: createElement('div', { 'data-testid': 'questions' }, 'the questions'),
          }),
        );
      });
      await act(async () => useAppStore.getState().setCardTab('a.go\0right\x0012', 'question', 'a card'));
      expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
    });

    describe('inside a peek card', () => {
      const CARD = { hostPath: 'h.ts', originRow: 0, depth: 0, cardId: 'c' };
      const mountIn = async (peekCard: typeof CARD | undefined, withEditor: boolean) => {
        await act(async () => {
          root.render(
            createElement(CardTabs, {
              tabKey: 'a.go\0right\x0012',
              commentCount: 1,
              questionCount: 1,
              newDraft: { ...OPEN, card: peekCard },
              peekCard,
              editor: withEditor ? createElement('div', { 'data-testid': 'editor' }, 'the editor') : undefined,
              comments: createElement('div', { 'data-testid': 'comments' }, 'the comments'),
              questions: createElement('div', { 'data-testid': 'questions' }, 'the questions'),
            }),
          );
        });
      };

      it('a new draft\'s card keeps its editor\'s tab when the diff chose Questions (a landing, a sent follow-up)', async () => {
        useAppStore.getState().openCommentDraft('a.go', 'right', 12, { startLine: 10, mode: 'comment', card: CARD });
        await mountIn(CARD, true);
        expect(inPanel('editor')).toBe(true);
        await act(async () => useAppStore.getState().setCardTab('a.go\0right\x0012', 'question'));
        expect(inPanel('editor')).toBe(true);
        expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
        // Its own choice is followed.
        await act(async () => useAppStore.getState().setCardTab('a.go\0right\x0012', 'question', 'h.ts\0' + '0\0' + '0\0c'));
        expect(inPanel('editor')).toBe(false);
      });

      it('a reply written in the card keeps Comments (its editor is in the thread\'s card) against the diff\'s choice', async () => {
        useAppStore.getState().openReplyDraft('T1', 'a.go', 'right', 12, 'diff', CARD);
        await mountIn(CARD, false);
        await act(async () => useAppStore.getState().setCardTab('a.go\0right\x0012', 'question'));
        expect(tabs()[0].getAttribute('aria-selected')).toBe('true');
        expect(inPanel('comments')).toBe(true);
      });

      it('the same card without a draft of its own follows the diff', async () => {
        await mountIn(CARD, false);
        await act(async () => useAppStore.getState().setCardTab('a.go\0right\x0012', 'question'));
        expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
      });
    });

    it('the 0-count tab pressed where the same target\'s draft is in the other copy: it moves here, takes the tab, no toast', async () => {
      open('comment');
      useAppStore.getState().setCommentDraftText('typed');
      useAppStore.setState({ toasts: [] });
      await mount(1, 0, OPEN);
      await act(async () => tabs()[1].click());
      expect(useAppStore.getState().commentDraft).toMatchObject({ mode: 'question', text: 'typed' });
      expect(useAppStore.getState().toasts).toHaveLength(0);
    });

    it('the search\'s reach reads the same rule: a choice made in a card does not hide the diff\'s editor tab', () => {
      const m = { path: 'a.go', mode: 'raw' as const, location: 'inline' as const };
      const key = 'a.go\0right\x0012';
      const qs = [{ side: 'right' as const, line: 12 }];
      expect(commentHiddenByQuestionTab(m, { side: 'right', line: 12 }, qs, { [key]: { tab: 'question', seq: 1, place: 'a card' } }, false, 'comment')).toBe(false);
      expect(commentHiddenByQuestionTab(m, { side: 'right', line: 12 }, qs, { [key]: { tab: 'question', seq: 1 } }, false, 'comment')).toBe(true);
      expect(commentHiddenByQuestionTab(m, { side: 'right', line: 12 }, qs, { [key]: { tab: 'question', seq: 1, place: 'a card' } }, false, null)).toBe(true);
    });

    it('chooses Comments in the store when held, so a search sees the same tab', async () => {
      open('question');
      await mount(1, 1, { ...OPEN, modes: { comment: false, question: true, held: true } }, true);
      await act(async () => tabs()[0].click());
      expect(useAppStore.getState().cardTabs.k?.tab).toBe('comment');
      expect(commentHiddenByQuestionTab({ path: 'a.go', mode: 'raw', location: 'inline' }, { side: 'right', line: 12 }, [{ side: 'right', line: 12 }], { ...useAppStore.getState().cardTabs, ['a.go\0right\x0012']: useAppStore.getState().cardTabs.k })).toBe(false);
    });

    it('draws no editor of its own where there are no tabs', async () => {
      open('comment');
      await mount(0, 0, OPEN, true);
      expect(container.querySelector('[data-testid="editor"]')).toBeNull();
    });
  });
});
