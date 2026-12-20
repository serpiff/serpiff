// The model, effort and mode the Claude chat starts with (Issue #960, docs/design.md §47 "画面"), kept in
// `localStorage` — the same best-effort shape as `lib/questionPrefs.ts`: a missing key, an invalid
// value or an unavailable `localStorage` all read as the default, and a write failure is
// swallowed. The saved mode is the screen's key (`manual`, `acceptEdits`, `plan`, `auto`,
// `bypass`), not `claude`'s value (`chatModeValue` converts), so the default reads `auto`.

import { useCallback, useSyncExternalStore } from 'react';

import {
  type ChatEffort,
  type ChatMode,
  type ChatModel,
  DEFAULT_CHAT_EFFORT,
  DEFAULT_CHAT_MODE,
  DEFAULT_CHAT_MODEL,
  isChatEffort,
  isChatMode,
  isChatModel,
} from './claudeChat';
import { subscribeStorageKeys } from './storageSync';

export const CHAT_MODEL_KEY = 'serpiff-claude-chat-model';
export const CHAT_EFFORT_KEY = 'serpiff-claude-chat-effort';
export const CHAT_MODE_KEY = 'serpiff-claude-chat-mode';
/** A bot's own choices (docs/design.md §76): it does not take what the Develop chats chose, and what is chosen in it does not reach them. */
export const BOT_CHAT_MODEL_KEY = 'serpiff-claude-bot-model';
export const BOT_CHAT_MODE_KEY = 'serpiff-claude-bot-mode';
export const BOT_CHAT_EFFORT_KEY = 'serpiff-claude-bot-effort';

/** Whose choices: the sessions' chats' (Review and Develop share them), or the bots'. */
export type PrefsScope = 'session' | 'bot' | 'standalone';

/** A standalone chat's own choices (docs/design.md §104): one set for all chats; the Develop chats' and the bots' are not taken. */
export const STANDALONE_CHAT_MODEL_KEY = 'serpiff-claude-standalone-model';
export const STANDALONE_CHAT_MODE_KEY = 'serpiff-claude-standalone-mode';
export const STANDALONE_CHAT_EFFORT_KEY = 'serpiff-claude-standalone-effort';

/** A bot starts in `default` (every tool asks), on `opus` (§76). */
export const BOT_DEFAULT_CHAT_MODE: ChatMode = 'manual';

/** A standalone chat starts in `default` too: it runs outside any repository, so a write or a command is asked first (§104). */
export const STANDALONE_DEFAULT_CHAT_MODE: ChatMode = 'manual';

const KEYS: Record<PrefsScope, { model: string; effort: string; mode: string }> = {
  session: { model: CHAT_MODEL_KEY, effort: CHAT_EFFORT_KEY, mode: CHAT_MODE_KEY },
  bot: { model: BOT_CHAT_MODEL_KEY, effort: BOT_CHAT_EFFORT_KEY, mode: BOT_CHAT_MODE_KEY },
  standalone: { model: STANDALONE_CHAT_MODEL_KEY, effort: STANDALONE_CHAT_EFFORT_KEY, mode: STANDALONE_CHAT_MODE_KEY },
};
const DEFAULT_MODE: Record<PrefsScope, ChatMode> = { session: DEFAULT_CHAT_MODE, bot: BOT_DEFAULT_CHAT_MODE, standalone: STANDALONE_DEFAULT_CHAT_MODE };

function load<V extends string>(key: string, valid: (v: unknown) => v is V, fallback: V): V {
  try {
    const raw = localStorage.getItem(key);
    return valid(raw) ? raw : fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Best-effort persistence only.
  }
}

/** The saved choice itself: never overwritten by the value rounded for a model that lacks it (§47 "エフォート"). */
export function loadChatEffort(scope: PrefsScope = 'session'): ChatEffort {
  return load(KEYS[scope].effort, isChatEffort, DEFAULT_CHAT_EFFORT);
}
export function saveChatEffort(effort: ChatEffort, scope: PrefsScope = 'session'): void {
  save(KEYS[scope].effort, effort);
}
export function loadChatModel(scope: PrefsScope = 'session'): ChatModel {
  return load(KEYS[scope].model, isChatModel, DEFAULT_CHAT_MODEL);
}
export function saveChatModel(model: ChatModel, scope: PrefsScope = 'session'): void {
  save(KEYS[scope].model, model);
}
export function loadChatMode(scope: PrefsScope = 'session'): ChatMode {
  return load(KEYS[scope].mode, isChatMode, DEFAULT_MODE[scope]);
}
export function saveChatMode(mode: ChatMode, scope: PrefsScope = 'session'): void {
  save(KEYS[scope].mode, mode);
}

const currentModel: Record<PrefsScope, ChatModel | null> = { session: null, bot: null, standalone: null };
const currentEffort: Record<PrefsScope, ChatEffort | null> = { session: null, bot: null, standalone: null };
const currentMode: Record<PrefsScope, ChatMode | null> = { session: null, bot: null, standalone: null };
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function emit() {
  for (const listener of listeners) listener();
}

function getModel(scope: PrefsScope): ChatModel {
  currentModel[scope] ??= loadChatModel(scope);
  return currentModel[scope];
}
function getEffort(scope: PrefsScope): ChatEffort {
  currentEffort[scope] ??= loadChatEffort(scope);
  return currentEffort[scope];
}
function getMode(scope: PrefsScope): ChatMode {
  currentMode[scope] ??= loadChatMode(scope);
  return currentMode[scope];
}

export function setChatEffort(effort: ChatEffort, scope: PrefsScope = 'session'): void {
  currentEffort[scope] = effort;
  saveChatEffort(effort, scope);
  emit();
}
export function setChatModel(model: ChatModel, scope: PrefsScope = 'session'): void {
  currentModel[scope] = model;
  saveChatModel(model, scope);
  emit();
}
export function setChatMode(mode: ChatMode, scope: PrefsScope = 'session'): void {
  currentMode[scope] = mode;
  saveChatMode(mode, scope);
  emit();
}

/** Forgets the in-memory choices so the next read goes to `localStorage` again (another window's write, §89; tests). */
export function forgetChatPrefs(): void {
  currentModel.session = null;
  currentModel.bot = null;
  currentEffort.session = null;
  currentEffort.bot = null;
  currentMode.session = null;
  currentMode.bot = null;
  currentModel.standalone = null;
  currentEffort.standalone = null;
  currentMode.standalone = null;
  emit();
}

// Another window's choice (§89): forgotten here, so the next read takes it from localStorage.
subscribeStorageKeys(
  [CHAT_MODEL_KEY, CHAT_EFFORT_KEY, CHAT_MODE_KEY, BOT_CHAT_MODEL_KEY, BOT_CHAT_EFFORT_KEY, BOT_CHAT_MODE_KEY, STANDALONE_CHAT_MODEL_KEY, STANDALONE_CHAT_EFFORT_KEY, STANDALONE_CHAT_MODE_KEY],
  forgetChatPrefs,
);

export function useChatModel(scope: PrefsScope = 'session'): [ChatModel, (model: ChatModel) => void] {
  const set = useCallback((model: ChatModel) => setChatModel(model, scope), [scope]);
  return [useSyncExternalStore(subscribe, () => getModel(scope), () => DEFAULT_CHAT_MODEL), set];
}
export function useChatMode(scope: PrefsScope = 'session'): [ChatMode, (mode: ChatMode) => void] {
  const set = useCallback((mode: ChatMode) => setChatMode(mode, scope), [scope]);
  return [useSyncExternalStore(subscribe, () => getMode(scope), () => DEFAULT_MODE[scope]), set];
}
export function useChatEffort(scope: PrefsScope = 'session'): [ChatEffort, (effort: ChatEffort) => void] {
  const set = useCallback((effort: ChatEffort) => setChatEffort(effort, scope), [scope]);
  return [useSyncExternalStore(subscribe, () => getEffort(scope), () => DEFAULT_CHAT_EFFORT), set];
}
