// @vitest-environment happy-dom
// Re-reading what is kept in memory when another window writes localStorage (docs/design.md §89).

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CHAT_DRAFTS_KEY, flushDrafts, MAX_STORED_DRAFTS, readDraft, reloadDrafts, resetDrafts, writeDraft, clearDraft } from './chatDrafts';
import { CHAT_MODE_KEY, forgetChatPrefs, useChatMode } from './claudeChatPrefs';
import { forgetQuestionModel, QUESTION_MODEL_KEY, useQuestionModel } from './questionPrefs';
import { subscribeStorageKeys } from './storageSync';

/** What another window's write looks like here: the value changes and the event reaches this window only. */
function otherWindowSets(key: string, value: string | null) {
  const oldValue = localStorage.getItem(key);
  if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: value, oldValue, storageArea: localStorage }));
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  resetDrafts();
  forgetChatPrefs();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('subscribeStorageKeys', () => {
  it('calls back for its keys, for a clear, and not for other keys, sessionStorage or after stopping', () => {
    const onChange = vi.fn();
    const stop = subscribeStorageKeys(['a', 'b'], onChange);
    otherWindowSets('a', '1');
    expect(onChange).toHaveBeenCalledTimes(1);
    otherWindowSets('c', '1');
    expect(onChange).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent('storage', { key: 'a', storageArea: sessionStorage }));
    expect(onChange).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent('storage', { key: null, storageArea: localStorage }));
    expect(onChange).toHaveBeenCalledTimes(2);
    stop();
    otherWindowSets('b', '1');
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});

describe('chatDrafts across windows', () => {
  const stored = () => JSON.parse(localStorage.getItem(CHAT_DRAFTS_KEY) ?? 'null') as Record<string, { t: string; at: number }> | null;

  it('writes over what is stored now: the other window\'s box stays, and only its own key is removed', () => {
    writeDraft('1:', 'mine', []);
    flushDrafts();
    // The other window writes its box (and keeps mine as it was).
    const now = stored() ?? {};
    localStorage.setItem(CHAT_DRAFTS_KEY, JSON.stringify({ ...now, '2:': { t: 'theirs', at: 5 } }));
    writeDraft('3:', 'again', []);
    flushDrafts();
    expect(Object.keys(stored() ?? {}).sort()).toEqual(['1:', '2:', '3:']);
    clearDraft('1:');
    flushDrafts();
    expect(Object.keys(stored() ?? {}).sort()).toEqual(['2:', '3:']);
  });

  it('does not write back an old value of a box it did not change', () => {
    writeDraft('1:', 'old', []);
    flushDrafts();
    localStorage.setItem(CHAT_DRAFTS_KEY, JSON.stringify({ '1:': { t: 'new', at: 99 } }));
    writeDraft('2:', 'x', []);
    flushDrafts();
    expect(stored()?.['1:']?.t).toBe('new');
  });

  it('takes in the other window\'s boxes on a storage event, keeping the attachments of a box that is the same', () => {
    const file = { name: 'a.txt', kind: 'text', size: 1, thumbnail: null, media_type: 'text/plain', data: 'YQ==' } as const;
    writeDraft('1:', 'same', [file]);
    flushDrafts();
    otherWindowSets(CHAT_DRAFTS_KEY, JSON.stringify({ '1:': { t: 'same', at: 1 }, '2:': { t: 'theirs', at: 2 } }));
    expect(readDraft('2:')?.text).toBe('theirs');
    expect(readDraft('1:')?.attachments).toEqual([file]);
  });

  it('drops a box the other window removed, but not one this window changed and has not written yet', () => {
    writeDraft('1:', 'one', []);
    flushDrafts();
    writeDraft('2:', 'unwritten', []);
    otherWindowSets(CHAT_DRAFTS_KEY, null);
    expect(readDraft('1:')).toBeUndefined();
    expect(readDraft('2:')?.text).toBe('unwritten');
    flushDrafts();
    expect(stored()?.['2:']?.t).toBe('unwritten');
  });

  it('does not bring back a key this window cleared, even if it is still stored', () => {
    writeDraft('1:', 'one', []);
    flushDrafts();
    clearDraft('1:');
    otherWindowSets(CHAT_DRAFTS_KEY, JSON.stringify({ '1:': { t: 'one', at: 1 }, '2:': { t: 'two', at: 2 } }));
    expect(readDraft('1:')).toBeUndefined();
    flushDrafts();
    expect(Object.keys(stored() ?? {})).toEqual(['2:']);
  });

  it('brings back a draft that the limit cut once there is room, and keeps it when another window writes', () => {
    for (let i = 0; i < MAX_STORED_DRAFTS + 1; i++) {
      vi.setSystemTime(1000 + i);
      writeDraft(`${i + 1}:`, `t${i}`, []);
    }
    flushDrafts();
    expect(stored()?.['1:']).toBeUndefined();
    expect(readDraft('1:')?.text).toBe('t0');
    // Another window writes an unrelated box: the cut one is memory only, not removed by it.
    otherWindowSets(CHAT_DRAFTS_KEY, JSON.stringify({ ...stored(), '900:': { t: 'x', at: 1 } }));
    expect(readDraft('1:')?.text).toBe('t0');
    clearDraft('2:');
    flushDrafts();
    expect(stored()?.['1:']?.t).toBe('t0');
  });

  it('keeps a box that only has attachments', () => {
    const file = { name: 'a.txt', kind: 'text', size: 1, thumbnail: null, media_type: 'text/plain', data: 'YQ==' } as const;
    writeDraft('1:', '', [file]);
    flushDrafts();
    reloadDrafts();
    expect(readDraft('1:')?.attachments).toEqual([file]);
  });
});

describe('preferences across windows', () => {
  /** Mounts a hook's value as text, the way a component would hold it (React's external-store subscription). */
  function mount(useValue: () => string) {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    const root = createRoot(host);
    function View() {
      return createElement('span', null, useValue());
    }
    act(() => root.render(createElement(View)));
    return { text: () => host.textContent, unmount: () => act(() => root.unmount()) };
  }

  it('the chat mode a mounted hook shows is read again', () => {
    const view = mount(() => useChatMode()[0]);
    expect(view.text()).toBe('auto');
    act(() => otherWindowSets(CHAT_MODE_KEY, 'plan'));
    expect(view.text()).toBe('plan');
    view.unmount();
  });

  it('the question model a mounted hook shows is read again', () => {
    forgetQuestionModel();
    const view = mount(() => useQuestionModel()[0]);
    expect(view.text()).toBe('opus');
    act(() => otherWindowSets(QUESTION_MODEL_KEY, 'sonnet'));
    expect(view.text()).toBe('sonnet');
    view.unmount();
  });
});
