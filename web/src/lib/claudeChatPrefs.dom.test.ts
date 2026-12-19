// @vitest-environment happy-dom
//
// The model and mode the Claude chat starts with (docs/design.md §47 "画面"): Opus and Manual by
// default, the last choices kept in `localStorage`, an invalid value or an unusable
// `localStorage` reading as the default.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BOT_CHAT_EFFORT_KEY,
  BOT_CHAT_MODE_KEY,
  BOT_CHAT_MODEL_KEY,
  STANDALONE_CHAT_EFFORT_KEY,
  STANDALONE_CHAT_MODE_KEY,
  STANDALONE_CHAT_MODEL_KEY,
  CHAT_EFFORT_KEY,
  CHAT_MODE_KEY,
  CHAT_MODEL_KEY,
  forgetChatPrefs,
  loadChatEffort,
  loadChatMode,
  loadChatModel,
  saveChatEffort,
  saveChatMode,
  saveChatModel,
  setChatEffort,
  setChatMode,
  setChatModel,
} from './claudeChatPrefs';

beforeEach(() => {
  localStorage.clear();
  forgetChatPrefs();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('Claude chat preferences', () => {
  it('defaults to Opus and Auto', () => {
    expect(loadChatModel()).toBe('opus');
    expect(loadChatMode()).toBe('auto');
  });

  it('defaults the effort to Medium, keeps the one chosen and reads an invalid value as Medium', () => {
    expect(loadChatEffort()).toBe('medium');
    saveChatEffort('xhigh');
    expect(localStorage.getItem(CHAT_EFFORT_KEY)).toBe('xhigh');
    expect(loadChatEffort()).toBe('xhigh');
    localStorage.setItem(CHAT_EFFORT_KEY, 'ultra');
    expect(loadChatEffort()).toBe('medium');
    expect(() => setChatEffort('max')).not.toThrow();
    expect(localStorage.getItem(CHAT_EFFORT_KEY)).toBe('max');
  });

  it('reads back what was saved', () => {
    saveChatModel('haiku');
    saveChatMode('acceptEdits');
    expect(localStorage.getItem(CHAT_MODEL_KEY)).toBe('haiku');
    expect(localStorage.getItem(CHAT_MODE_KEY)).toBe('acceptEdits');
    expect(loadChatModel()).toBe('haiku');
    expect(loadChatMode()).toBe('acceptEdits');
  });

  it('reads an invalid value (also claude\'s own mode names) as the default', () => {
    localStorage.setItem(CHAT_MODEL_KEY, 'gpt');
    localStorage.setItem(CHAT_MODE_KEY, 'bypassPermissions');
    expect(loadChatModel()).toBe('opus');
    expect(loadChatMode()).toBe('auto');
  });

  it('survives a localStorage that throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(loadChatModel()).toBe('opus');
    expect(() => setChatModel('sonnet')).not.toThrow();
    expect(() => setChatMode('plan')).not.toThrow();
  });
});

describe('a bot\'s own choices (docs/design.md §76)', () => {
  it('start from Opus, Medium and Default, whatever the Develop chats chose', () => {
    setChatModel('haiku');
    setChatMode('bypass');
    setChatEffort('max');
    expect(loadChatModel('bot')).toBe('opus');
    expect(loadChatMode('bot')).toBe('manual');
    expect(loadChatEffort('bot')).toBe('medium');
  });

  it('are kept apart: what a bot chooses does not reach the sessions\' chats', () => {
    setChatModel('sonnet', 'bot');
    setChatMode('plan', 'bot');
    setChatEffort('low', 'bot');
    expect(localStorage.getItem(BOT_CHAT_MODEL_KEY)).toBe('sonnet');
    expect(localStorage.getItem(BOT_CHAT_MODE_KEY)).toBe('plan');
    expect(localStorage.getItem(BOT_CHAT_EFFORT_KEY)).toBe('low');
    expect(localStorage.getItem(CHAT_MODEL_KEY)).toBeNull();
    expect(localStorage.getItem(CHAT_MODE_KEY)).toBeNull();
    expect(localStorage.getItem(CHAT_EFFORT_KEY)).toBeNull();
    expect(loadChatModel()).toBe('opus');
    expect(loadChatMode()).toBe('auto');
    expect(loadChatEffort()).toBe('medium');
    forgetChatPrefs();
    expect(loadChatModel('bot')).toBe('sonnet');
    expect(loadChatEffort('bot')).toBe('low');
  });
});

describe('a standalone chat\'s own choices (docs/design.md §104)', () => {
  it('start from Opus, Medium and Default (manual), whatever the Develop chats or a bot chose', () => {
    setChatModel('haiku');
    setChatMode('bypass');
    setChatEffort('max');
    setChatModel('sonnet', 'bot');
    setChatMode('plan', 'bot');
    expect(loadChatModel('standalone')).toBe('opus');
    expect(loadChatMode('standalone')).toBe('manual');
    expect(loadChatEffort('standalone')).toBe('medium');
  });

  it('are kept apart, in their own keys: what a chat chooses reaches neither the sessions nor the bots', () => {
    setChatModel('sonnet', 'standalone');
    setChatMode('acceptEdits', 'standalone');
    setChatEffort('high', 'standalone');
    expect(localStorage.getItem(STANDALONE_CHAT_MODEL_KEY)).toBe('sonnet');
    expect(localStorage.getItem(STANDALONE_CHAT_MODE_KEY)).toBe('acceptEdits');
    expect(localStorage.getItem(STANDALONE_CHAT_EFFORT_KEY)).toBe('high');
    expect(localStorage.getItem(CHAT_MODEL_KEY)).toBeNull();
    expect(localStorage.getItem(BOT_CHAT_MODEL_KEY)).toBeNull();
    expect(loadChatModel('bot')).toBe('opus');
    expect(loadChatMode()).toBe('auto');
    forgetChatPrefs();
    expect(loadChatModel('standalone')).toBe('sonnet');
    expect(loadChatEffort('standalone')).toBe('high');
  });
});
