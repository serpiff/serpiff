// @vitest-environment happy-dom
// What the store takes in when another window writes localStorage (docs/design.md §89).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeModals } from './lib/closeModals';
import { closeSession, startStoreStorageSync, useAppStore } from './store';

const KEY = 'serpiff-ui-state';

/** Another window's write of the persisted state (`partialize`'s shape, `version` 16). */
function otherWindowWrites(state: Record<string, unknown>) {
  const oldValue = localStorage.getItem(KEY);
  const newValue = JSON.stringify({ state, version: 17 });
  localStorage.setItem(KEY, newValue);
  window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue, oldValue, storageArea: localStorage }));
}
const wait = () => new Promise((resolve) => setTimeout(resolve, 0));

// The page starts it inside the app only (`main.tsx`).
startStoreStorageSync();

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ appMode: 'review', fixedMode: null, lastRepoId: null, developSessionId: null, developChatId: null, developBotId: null, developCreating: null, developDiffOpen: false, developDiffSaved: null, fullFile: null, selectedSessionId: null, reviewViewOwner: null, commentDraft: null, savedChanges: null, view: 'changes' });
});

describe('rehydrating from another window', () => {
  it('takes in the stored state but keeps this window\'s appMode', async () => {
    expect(useAppStore.persist).toBeDefined();
    otherWindowWrites({ appMode: 'develop', lastRepoId: 7, developSessionId: 12, sidebarWidth: 333 });
    await wait();
    const s = useAppStore.getState();
    expect(s.appMode).toBe('review');
    expect(s.lastRepoId).toBe(7);
    expect(s.developSessionId).toBe(12);
    expect(s.sidebarWidth).toBe(333);
  });

  it('keeps this window\'s terminal open flags when another window writes them', async () => {
    useAppStore.setState({ terminalOpen: false, developTerminalOpen: true });
    otherWindowWrites({ terminalOpen: true, developTerminalOpen: false, lastRepoId: 7 });
    await wait();
    const s = useAppStore.getState();
    expect(s.terminalOpen).toBe(false);
    expect(s.developTerminalOpen).toBe(true);
    expect(s.lastRepoId).toBe(7);
    useAppStore.setState({ terminalOpen: false, developTerminalOpen: false });
  });

  it('keeps the stored appMode for a later rehydrate that is not from another window', async () => {
    otherWindowWrites({ appMode: 'develop' });
    await wait();
    await useAppStore.persist.rehydrate();
    expect(useAppStore.getState().appMode).toBe('develop');
  });

  it('does not write the state back (no loop), and the next own write carries the taken-in values', async () => {
    otherWindowWrites({ appMode: 'develop', lastRepoId: 7 });
    await wait();
    const before = localStorage.getItem(KEY);
    await wait();
    expect(localStorage.getItem(KEY)).toBe(before);
    useAppStore.getState().setHideViewed(true);
    const written = JSON.parse(localStorage.getItem(KEY) ?? '{}') as { state?: { lastRepoId?: number } };
    expect(written.state?.lastRepoId).toBe(7);
  });

  const stored = () => (JSON.parse(localStorage.getItem(KEY) ?? 'null') as { state: Record<string, unknown> } | null)?.state;

  it('does not write the appMode it did not take in, when it sets something else afterwards', async () => {
    otherWindowWrites({ appMode: 'develop', lastRepoId: 7 });
    await wait();
    const flipped = !useAppStore.getState().hideViewed;
    useAppStore.getState().setHideViewed(flipped);
    expect(stored()?.appMode).toBe('develop');
    expect(stored()?.hideViewed).toBe(flipped);
    // Its own change of the mode is written.
    useAppStore.getState().setAppMode('develop');
    expect(useAppStore.getState().appMode).toBe('develop');
  });

  it('writes only the keys it changed: a key another window changed (not taken in yet) stays', () => {
    useAppStore.getState().setHideViewed(false);
    localStorage.setItem(KEY, JSON.stringify({ state: { ...stored(), lastRepoId: 99, selectedSessionId: 5 }, version: 17 }));
    useAppStore.getState().setHideViewed(true);
    expect(stored()?.lastRepoId).toBe(99);
    expect(stored()?.selectedSessionId).toBe(5);
    expect(stored()?.hideViewed).toBe(true);
  });

  it('writes nothing when no key changed, and the whole state when the stored value is gone', () => {
    useAppStore.getState().setHideViewed(true);
    const before = localStorage.getItem(KEY);
    useAppStore.setState({ partySnakePlaying: true });
    expect(localStorage.getItem(KEY)).toBe(before);
    localStorage.removeItem(KEY);
    useAppStore.getState().setHideViewed(false);
    expect(stored()).toMatchObject({ hideViewed: false, appMode: 'review' });
    expect(Object.keys(stored() ?? {}).length).toBeGreaterThan(10);
  });

  it('takes in another window closing the selected session through closeSession (view reset, dialog closed)', async () => {
    useAppStore.getState().setSelectedSessionId(5);
    useAppStore.getState().setReviewOpen(true);
    otherWindowWrites({ selectedSessionId: 5 });
    await wait();
    expect(useAppStore.getState().reviewOpen).toBe(true);
    otherWindowWrites({ selectedSessionId: null });
    await wait();
    expect(useAppStore.getState().selectedSessionId).toBeNull();
    expect(useAppStore.getState().reviewOpen).toBe(false);
    // Taken in, not written back as a change.
    expect(stored()?.selectedSessionId).toBeNull();
  });

  it('in a Review window: the Review selection goes through its action, the Develop ones are only set as values', async () => {
    useAppStore.getState().selectDevelopCreating('k', 'name', 1);
    otherWindowWrites({ selectedSessionId: 8, developSessionId: 12, developChatId: 3 });
    await wait();
    const s = useAppStore.getState();
    expect(s.selectedSessionId).toBe(8);
    expect(s.developSessionId).toBe(12);
    expect(s.developChatId).toBe(3);
    // The Develop action (which would clear it) did not run.
    expect(s.developCreating).not.toBeNull();
  });

  it('in a Develop window: the Develop selection goes through its actions, the Review one is only set', async () => {
    useAppStore.setState({ appMode: 'develop' });
    useAppStore.getState().selectDevelopCreating('k', 'name', 1);
    otherWindowWrites({ selectedSessionId: 8, developSessionId: 12, developChatId: 3 });
    await wait();
    let s = useAppStore.getState();
    expect(s.selectedSessionId).toBe(8);
    expect(s.developSessionId).toBe(12);
    expect(s.developChatId).toBe(3);
    expect(s.developCreating).toBeNull();
    otherWindowWrites({ selectedSessionId: 8, developSessionId: null, developBotId: 4 });
    await wait();
    s = useAppStore.getState();
    expect(s.developBotId).toBe(4);
    expect(s.developSessionId).toBeNull();
  });

  it('in a Develop window the changes screen keeps its selection and file when the Review selection changes', async () => {
    useAppStore.setState({ appMode: 'develop', developDiffOpen: true, selectedSessionId: 5, fullFile: { path: 'a.ts' } as never });
    const selection = useAppStore.getState().selection;
    otherWindowWrites({ selectedSessionId: 9 });
    await wait();
    const s = useAppStore.getState();
    expect(s.selectedSessionId).toBe(9);
    expect(s.selection).toBe(selection);
    expect(s.fullFile).not.toBeNull();
    otherWindowWrites({ selectedSessionId: null });
    await wait();
    expect(useAppStore.getState().fullFile).not.toBeNull();
  });

  // Issue #1606 (§89「Develop モードの間の Review の選択」): the Review view is cleaned up when Review is back, not when the selection is taken in.
  const seed = (view: 'changes' | 'commits') => {
    useAppStore.setState({ appMode: 'review', selectedSessionId: 5, selectedSessionAt: 111 });
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'review' });
    useAppStore.setState({
      selection: { path: 'a.go', decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 7 },
      tailFolds: new Map([['a.go', true]]),
      cardTabs: { k: { tab: 'question', seq: 1 } },
      fullFile: { path: 'a.go' } as never,
    });
    if (view === 'commits') useAppStore.getState().setView('commits');
  };
  const expectClean = () => {
    const s = useAppStore.getState();
    expect(s.view).toBe('changes');
    expect(s.savedChanges).toBeNull();
    expect(s.selection.path).toBeNull();
    expect(s.tailFolds.size).toBe(0);
    expect(s.cardTabs).toEqual({});
    expect(s.fullFile).toBeNull();
    expect(s.commentDraft).toBeNull();
    expect(s.developDiffSaved).toBeNull();
    expect(s.reviewViewOwner).toBeNull();
    expect(s.selectedSessionAt).toBe(111);
  };

  const expectKept = (view: 'changes' | 'commits') => {
    const s = useAppStore.getState();
    expect(s.reviewViewOwner).toBeNull();
    expect(s.view).toBe(view);
    expect(s.selection.path).toBe(view === 'changes' ? 'a.go' : null);
    expect(s.fullFile).not.toBeNull();
    expect((view === 'changes' ? s.tailFolds : s.savedChanges?.tailFolds)?.get('a.go')).toBe(true);
    expect(s.cardTabs).toEqual({ k: { tab: 'question', seq: 1 } });
    const draft = view === 'changes' ? s.commentDraft : s.savedChanges?.commentDraft;
    expect(draft).toMatchObject({ text: 'review' });
    expect(s.selectedSessionAt).toBe(111);
  };

  describe.each(['changes', 'commits'] as const)('the Review view in %s', (view) => {
    it('is cleaned up on return when the selection changed while in Develop', async () => {
      seed(view);
      useAppStore.getState().setAppMode('develop');
      otherWindowWrites({ selectedSessionId: 9 });
      await wait();
      expect(useAppStore.getState().selectedSessionId).toBe(9);
      expect(useAppStore.getState().reviewViewOwner).toEqual({ sessionId: 5 });
      useAppStore.getState().setAppMode('review');
      expectClean();
      expect(useAppStore.getState().selectedSessionId).toBe(9);
    });

    it('with the Develop changes open: they are kept while taking in, and Review is cleaned up on return (directly)', async () => {
      seed(view);
      useAppStore.getState().setAppMode('develop');
      useAppStore.getState().setDevelopDiffOpen(true);
      useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'a note', noteSurface: 'files' });
      useAppStore.setState({ selection: { path: 'n.go', decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 50 } });
      const saved = useAppStore.getState().developDiffSaved;
      otherWindowWrites({ selectedSessionId: 9 });
      await wait();
      const s = useAppStore.getState();
      expect(s.selection.path).toBe('n.go');
      expect(s.commentDraft).toMatchObject({ text: 'a note' });
      expect(s.developDiffSaved).toBe(saved);
      useAppStore.getState().setAppMode('review');
      expectClean();
    });

    it('with the Develop changes open: closing them first, then returning, cleans up too', async () => {
      seed(view);
      useAppStore.getState().setAppMode('develop');
      useAppStore.getState().setDevelopDiffOpen(true);
      otherWindowWrites({ selectedSessionId: 9 });
      await wait();
      useAppStore.getState().setDevelopDiffOpen(false);
      expect(useAppStore.getState().reviewViewOwner).toEqual({ sessionId: 5 });
      useAppStore.getState().setAppMode('review');
      expectClean();
    });

    it('with the Develop changes open, A to B, closing them in Develop, B to A: A\'s view is still there on return', async () => {
      seed(view);
      useAppStore.getState().setAppMode('develop');
      useAppStore.getState().setDevelopDiffOpen(true);
      otherWindowWrites({ selectedSessionId: 9 });
      await wait();
      useAppStore.getState().setDevelopDiffOpen(false);
      otherWindowWrites({ selectedSessionId: 5 });
      await wait();
      useAppStore.getState().setAppMode('review');
      expectKept(view);
    });

    it('A to B to A keeps the view', async () => {
      seed(view);
      useAppStore.getState().setAppMode('develop');
      otherWindowWrites({ selectedSessionId: 9 });
      await wait();
      otherWindowWrites({ selectedSessionId: 5 });
      await wait();
      expect(useAppStore.getState().reviewViewOwner).toEqual({ sessionId: 5 });
      useAppStore.getState().setAppMode('review');
      expectKept(view);
    });

    it('with the Develop changes open, A to B to A and a direct return keeps the Review view and drops the note', async () => {
      seed(view);
      useAppStore.getState().setAppMode('develop');
      useAppStore.getState().setDevelopDiffOpen(true);
      useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'a note', noteSurface: 'files' });
      otherWindowWrites({ selectedSessionId: 9 });
      await wait();
      otherWindowWrites({ selectedSessionId: 5 });
      await wait();
      useAppStore.getState().setAppMode('review');
      expectKept(view);
      expect(useAppStore.getState().developDiffOpen).toBe(false);
      expect(JSON.stringify(useAppStore.getState().commentDraft)).not.toContain('a note');
    });

    it.each([
      ['setFixedMode', () => useAppStore.getState().setFixedMode('review')],
      ['openSessionInReview of another (final state only, `setSelectedSessionId` resets it too)', () => useAppStore.getState().openSessionInReview(20)],
    ])('is cleaned up on return through %s', async (_name, enter) => {
      seed(view);
      useAppStore.getState().setAppMode('develop');
      otherWindowWrites({ selectedSessionId: 9 });
      await wait();
      enter();
      expect(useAppStore.getState().appMode).toBe('review');
      expect(useAppStore.getState().reviewViewOwner).toBeNull();
      expect(useAppStore.getState().fullFile).toBeNull();
      expect(useAppStore.getState().commentDraft).toBeNull();
      expect(useAppStore.getState().selection.path).toBeNull();
    });

    // A regression test of the final state only (`openSessionInReview` resets through `setSelectedSessionId` anyway), not of `enterMode`'s clean-up.
    it('openSessionInReview of the owner opens that session on Changes', async () => {
      seed(view);
      useAppStore.getState().setAppMode('develop');
      otherWindowWrites({ selectedSessionId: 9 });
      await wait();
      useAppStore.getState().openSessionInReview(5);
      const s = useAppStore.getState();
      expect(s.selectedSessionId).toBe(5);
      expect(s.reviewViewOwner).toBeNull();
      expect(s.view).toBe('changes');
      expect(s.savedChanges).toBeNull();
    });

    it('A to B to C remembers A and cleans up on return', async () => {
      seed(view);
      useAppStore.getState().setAppMode('develop');
      otherWindowWrites({ selectedSessionId: 9 });
      await wait();
      otherWindowWrites({ selectedSessionId: 11 });
      await wait();
      expect(useAppStore.getState().reviewViewOwner).toEqual({ sessionId: 5 });
      useAppStore.getState().setAppMode('review');
      expectClean();
    });
  });

  // Issue #1614 (§89): another window closing the Review session while in Develop only takes the null in; the Develop-owned dialogs stay.
  describe.each([false, true])('another window closes the Review session while in Develop (changes screen open: %s)', (diffOpen) => {
    const toDevelop = async () => {
      seed('changes');
      useAppStore.setState({ developSessionId: 5, mergeSessionId: 5, prActionRequest: { sessionId: 5, action: 'close' }, viewedPatternsDialog: { kind: 'confirm', sessionId: 5 } });
      useAppStore.getState().setAppMode('develop');
      if (diffOpen) useAppStore.getState().setDevelopDiffOpen(true);
      otherWindowWrites({ selectedSessionId: null });
      await wait();
    };
    afterEach(() => useAppStore.setState({ reviewOpen: false, mergeSessionId: null, mergeRunningFor: null, prActionRequest: null, viewedPatternsDialog: null }));

    it('takes null in and keeps the Develop screen and its merge / PR action dialogs', async () => {
      await toDevelop();
      const s = useAppStore.getState();
      expect(s.selectedSessionId).toBeNull();
      expect(s.reviewViewOwner).toEqual({ sessionId: 5 });
      expect(s.mergeSessionId).toBe(5);
      expect(s.prActionRequest).toEqual({ sessionId: 5, action: 'close' });
      expect(s.developSessionId).toBe(5);
      expect(s.developDiffOpen).toBe(diffOpen);
      expect(s.appMode).toBe('develop');
    });

    it('closes the review dialog at once on null (Issue #1614), keeping the merge / PR action dialogs', async () => {
      seed('changes');
      useAppStore.setState({ reviewOpen: true, mergeSessionId: 5, prActionRequest: { sessionId: 5, action: 'close' } });
      useAppStore.getState().setAppMode('develop');
      if (diffOpen) useAppStore.getState().setDevelopDiffOpen(true);
      otherWindowWrites({ selectedSessionId: null });
      await wait();
      const s = useAppStore.getState();
      expect(s.appMode).toBe('develop');
      expect(s.reviewOpen).toBe(false);
      expect(s.mergeSessionId).toBe(5);
      expect(s.prActionRequest).toEqual({ sessionId: 5, action: 'close' });
    });

    it('keeps the review dialog when another window switches to another session', async () => {
      seed('changes');
      useAppStore.setState({ reviewOpen: true });
      useAppStore.getState().setAppMode('develop');
      if (diffOpen) useAppStore.getState().setDevelopDiffOpen(true);
      otherWindowWrites({ selectedSessionId: 9 });
      await wait();
      expect(useAppStore.getState().selectedSessionId).toBe(9);
      expect(useAppStore.getState().reviewOpen).toBe(true);
    });

    it('cleans the Review view on return, and still leaves the merge / PR action dialogs (viewedPatternsDialog is reset)', async () => {
      await toDevelop();
      useAppStore.getState().setAppMode('review');
      expectClean();
      const s = useAppStore.getState();
      expect(s.selectedSessionId).toBeNull();
      expect(s.viewedPatternsDialog).toBeNull();
      expect(s.mergeSessionId).toBe(5);
      expect(s.prActionRequest).toEqual({ sessionId: 5, action: 'close' });
    });

    it('a running merge survives a CLI open into Review and the PR action confirmation closes (closeModals + openSessionInReview)', async () => {
      await toDevelop();
      useAppStore.setState({ mergeRunningFor: 5 });
      closeModals();
      useAppStore.getState().openSessionInReview(20);
      const s = useAppStore.getState();
      expect(s.appMode).toBe('review');
      expect(s.selectedSessionId).toBe(20);
      expect(s.reviewViewOwner).toBeNull();
      expect(s.mergeSessionId).toBe(5);
      expect(s.prActionRequest).toBeNull();
      expect(s.viewedPatternsDialog).toBeNull();
    });
  });

  it('the Develop changes opened after taking in do not bring the old Review state back', async () => {
    seed('changes');
    useAppStore.getState().setAppMode('develop');
    otherWindowWrites({ selectedSessionId: 9 });
    await wait();
    useAppStore.getState().setDevelopDiffOpen(true);
    expect(useAppStore.getState().developDiffSaved?.sessionId).toBe(5);
    useAppStore.getState().setDevelopDiffOpen(false);
    useAppStore.getState().setAppMode('review');
    expectClean();
  });

  it('A to B, the Develop changes opened, B to A taken in: closing them and returning restores A\'s state', async () => {
    seed('changes');
    useAppStore.getState().setAppMode('develop');
    otherWindowWrites({ selectedSessionId: 9 });
    await wait();
    useAppStore.getState().setDevelopDiffOpen(true);
    otherWindowWrites({ selectedSessionId: 5 });
    await wait();
    useAppStore.getState().setDevelopDiffOpen(false);
    useAppStore.getState().setAppMode('review');
    expectKept('changes');
  });

  it('reviewViewOwner is cleared by setSelectedSessionId in Develop and by closeSession', async () => {
    seed('changes');
    useAppStore.getState().setAppMode('develop');
    otherWindowWrites({ selectedSessionId: 9 });
    await wait();
    expect(useAppStore.getState().reviewViewOwner).not.toBeNull();
    useAppStore.getState().setSelectedSessionId(12);
    expect(useAppStore.getState().reviewViewOwner).toBeNull();
    useAppStore.setState({ reviewViewOwner: { sessionId: 5 } });
    closeSession();
    expect(useAppStore.getState().reviewViewOwner).toBeNull();
  });

  it('in a Review window a changed selection goes through setSelectedSessionId', async () => {
    seed('changes');
    otherWindowWrites({ selectedSessionId: 9 });
    await wait();
    const s = useAppStore.getState();
    expect(s.selectedSessionId).toBe(9);
    expect(s.reviewViewOwner).toBeNull();
    expect(s.commentDraft).toBeNull();
    expect(s.fullFile).toBeNull();
    expect(s.selectedSessionAt).not.toBe(111);
  });

  it('writes a migrated state whole, with the new version', async () => {
    localStorage.setItem(KEY, JSON.stringify({ state: { lastRepoId: 3 }, version: 14 }));
    await useAppStore.persist.rehydrate();
    const written = JSON.parse(localStorage.getItem(KEY) ?? '{}') as { state: Record<string, unknown>; version: number };
    expect(written.version).toBe(17);
    expect(written.state.lastRepoId).toBe(3);
    expect(Object.keys(written.state).length).toBeGreaterThan(10);
  });

  it('keeps the state when another window removes the stored value', async () => {
    useAppStore.setState({ lastRepoId: 7 });
    localStorage.removeItem(KEY);
    window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: null, storageArea: localStorage }));
    await wait();
    expect(useAppStore.getState().lastRepoId).toBe(7);
    expect(useAppStore.getState().appMode).toBe('review');
  });

  it('re-reads the localStorage-backed sets', () => {
    localStorage.setItem('serpiff-collapsed-repos', '[3,4]');
    localStorage.setItem('serpiff-develop-collapsed-repos', '[5,6]');
    localStorage.setItem('serpiff-develop-collapsed-sections', '["bots","worktrees"]');
    localStorage.setItem('serpiff-dismissed-lsp-languages', '["go"]');
    localStorage.setItem('serpiff-lsp-trust-kept-off-sessions', '[9]');
    window.dispatchEvent(new StorageEvent('storage', { key: null, storageArea: localStorage }));
    const s = useAppStore.getState();
    expect([...s.collapsedRepos]).toEqual([3, 4]);
    expect([...s.developCollapsedRepos]).toEqual([5, 6]);
    expect([...s.developCollapsedSections]).toEqual(['bots', 'worktrees']);
    expect([...s.dismissedLspLanguages]).toEqual(['go']);
    expect([...s.lspTrustKeptOff]).toEqual([9]);
  });
});

describe('the Develop list\'s folded repos (Issue #1502)', () => {
  it('adds to what another window stored instead of overwriting it', () => {
    localStorage.setItem('serpiff-develop-collapsed-repos', '[1]');
    useAppStore.setState({ developCollapsedRepos: new Set() });
    useAppStore.getState().setDevelopRepoCollapsed(2, true);
    expect([...useAppStore.getState().developCollapsedRepos]).toEqual([1, 2]);
    expect(JSON.parse(localStorage.getItem('serpiff-develop-collapsed-repos') ?? '[]')).toEqual([1, 2]);
  });
});

describe('leaving a fixed state', () => {
  const storedMode = () => (JSON.parse(localStorage.getItem(KEY) ?? 'null') as { state: { appMode?: string } } | null)?.state.appMode;

  it('writes this window\'s own mode over the other window\'s, so the next start finds the mode the window was left in', async () => {
    useAppStore.getState().setAppMode('review');
    otherWindowWrites({ appMode: 'develop', lastRepoId: 7 });
    await wait();
    useAppStore.getState().setFixedMode('review');
    expect(storedMode()).toBe('develop'); // fixed: not written
    useAppStore.getState().setFixedMode(null);
    expect(useAppStore.getState().appMode).toBe('review');
    expect(storedMode()).toBe('review');
  });
});

describe('the Develop list\'s folded sections (Issue #1549)', () => {
  it('adds to what another window stored instead of overwriting it', () => {
    localStorage.setItem('serpiff-develop-collapsed-sections', '["chats"]');
    useAppStore.setState({ developCollapsedSections: new Set() });
    useAppStore.getState().setDevelopSectionCollapsed('bots', true);
    expect([...useAppStore.getState().developCollapsedSections]).toEqual(['chats', 'bots']);
    expect(JSON.parse(localStorage.getItem('serpiff-develop-collapsed-sections') ?? '[]')).toEqual(['chats', 'bots']);
  });
});
