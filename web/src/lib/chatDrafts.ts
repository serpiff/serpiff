// Unsent text in the Claude chat's message box, kept per chat frame (docs/design.md §66).

import type { ChatAttachment } from './chatAttachments';
import { subscribeStorageKeys } from './storageSync';

export const CHAT_DRAFTS_KEY = 'serpiff-claude-chat-drafts';
export const MAX_STORED_DRAFTS = 50;
/** UTF-8 bytes of the JSON, the unit of the synced settings' limit (§64). */
export const MAX_STORED_BYTES = 256 * 1024;
export const PERSIST_DELAY_MS = 500;

interface Draft {
  text: string;
  /** Memory only: a base64 attachment alone can reach the limit of the synced settings (§64). */
  attachments: ChatAttachment[];
  /** When it last changed (ms); the oldest go first when the stored part is over its limits. */
  at: number;
}

/**
 * The key of a bot's box (docs/design.md §76): one chat per bot, so no chat id. A session's keys are `<session>:<chat>`
 * (digits first), so a bot's number cannot meet a session's.
 */
export function botDraftKey(botId: number): string {
  return `bot:${botId}`;
}

/** The key of a standalone chat's draft (docs/design.md §104): `chat:<id>`, apart from a session's `<session>:<chat>` and a bot's `bot:<id>`. */
export function standaloneDraftKey(chatId: number): string {
  return `chat:${chatId}`;
}

let drafts = new Map<string, Draft>();
/**
 * The keys this window changed since it last wrote (§89): only these are put into what is stored, on top of what is
 * stored then, so a box the other window changed is not written back with an old value. A key that was cleared is in
 * here too (it is removed from what is stored).
 */
const changed = new Set<string>();
/** The keys that were in what is stored when it was last read or written: a key that was there and is gone was removed by another window. */
let lastStoredKeys = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function loadStored(): Map<string, Draft> {
  const map = new Map<string, Draft>();
  try {
    const raw = storage()?.getItem(CHAT_DRAFTS_KEY);
    if (raw === null || raw === undefined) return map;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return map;
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'object' || value === null) continue;
      const { t, at } = value as { t?: unknown; at?: unknown };
      if (typeof t !== 'string' || t === '' || typeof at !== 'number' || !Number.isFinite(at)) continue;
      map.set(key, { text: t, attachments: [], at });
    }
  } catch {
    // A broken value is dropped.
  }
  return map;
}

const encoder = new TextEncoder();
const bytes = (s: string) => encoder.encode(s).length;

type Stored = Record<string, { t: string; at: number }>;

/**
 * The part that goes to localStorage: texts only, newest first. One that is over the size alone stays in
 * memory (`continue`); once the total (or the count) is over, it and everything older are left out (`break`),
 * so what is dropped is always the oldest by the time of the last write.
 */
function limited(source: Map<string, { text: string; at: number }>): Stored {
  const entries = [...source].filter(([, d]) => d.text !== '').sort((a, b) => b[1].at - a[1].at);
  const out: Stored = {};
  // `{}` plus, per entry, `"key":{"t":...,"at":...}` and a comma: counted by the pieces, not by stringifying again.
  let total = 2;
  let count = 0;
  for (const [key, d] of entries) {
    const item = { t: d.text, at: d.at };
    // The entry alone (`"key":{...}`), in `{}`: over the size by itself, it stays in memory.
    const alone = bytes(JSON.stringify(key)) + bytes(JSON.stringify(item)) + 1;
    if (alone + 2 > MAX_STORED_BYTES) continue;
    const size = alone + (count > 0 ? 1 : 0);
    if (count >= MAX_STORED_DRAFTS || total + size > MAX_STORED_BYTES) break;
    out[key] = item;
    total += size;
    count++;
  }
  return out;
}

/**
 * What is stored now with this window's changed keys put over it (§89): the other window's boxes stay, and a key this
 * window cleared (or emptied) is removed from it.
 */
function stored(): Stored {
  const base = loadStored();
  // What is only in memory (cut by the limits before, or too big then; not a box another window just removed) competes again, newest first, with what is stored.
  for (const [key, d] of drafts) if (!base.has(key) && !changed.has(key) && !lastStoredKeys.has(key) && d.text !== '') base.set(key, d);
  for (const key of changed) {
    const d = drafts.get(key);
    if (d === undefined || d.text === '') base.delete(key);
    else base.set(key, d);
  }
  return limited(base);
}

/** Writes localStorage now (the debounce's end, `pagehide`). */
export function flushDrafts() {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  try {
    const s = storage();
    if (s === null) return;
    const out = stored();
    if (Object.keys(out).length === 0) s.removeItem(CHAT_DRAFTS_KEY);
    else s.setItem(CHAT_DRAFTS_KEY, JSON.stringify(out));
    changed.clear();
    lastStoredKeys = new Set(Object.keys(out));
  } catch {
    // Memory only.
  }
}

function schedule() {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(flushDrafts, PERSIST_DELAY_MS);
}

export interface KeptDraft {
  text: string;
  attachments: ChatAttachment[];
  at: number;
}

export function readDraft(key: string): KeptDraft | undefined {
  const d = drafts.get(key);
  return d === undefined ? undefined : { text: d.text, attachments: d.attachments, at: d.at };
}

/**
 * Puts two drafts of one box together: the older one (by `at`) first, its text and the other's joined by a blank
 * line (a blank one is left out, like a restored queue, §47) and the attachments in the same order. One alone is itself.
 */
export function mergeDrafts(a: KeptDraft | undefined, b: KeptDraft | undefined): KeptDraft | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  const [first, second] = a.at <= b.at ? [a, b] : [b, a];
  const text = first.text.trim() === '' ? second.text : second.text.trim() === '' ? first.text : `${first.text}\n\n${second.text}`;
  return { text, attachments: [...first.attachments, ...second.attachments], at: Math.max(a.at, b.at) };
}

/** Whether a box holds attachments: they are memory only (a base64 attachment alone can reach the limit of the synced settings), so the page closing loses them. */
export function hasUnsavedAttachments(): boolean {
  for (const d of drafts.values()) if (d.attachments.length > 0) return true;
  return false;
}

export function writeDraft(key: string, text: string, attachments: ChatAttachment[]) {
  if (text === '' && attachments.length === 0) {
    clearDraft(key);
    return;
  }
  const old = drafts.get(key);
  // The same value written again (a box made anew) is not a change: `at` stays.
  if (old !== undefined && old.text === text && old.attachments.length === attachments.length && old.attachments.every((a, i) => a === attachments[i])) return;
  drafts.set(key, { text, attachments, at: Date.now() });
  changed.add(key);
  schedule();
}

export function clearDraft(key: string) {
  if (drafts.delete(key)) {
    changed.add(key);
    schedule();
  }
}

/** Drops the memory and reads localStorage again (the start; tests). */
export function resetDrafts() {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  changed.clear();
  drafts = loadStored();
  lastStoredKeys = new Set(drafts.keys());
}

/**
 * Another window wrote the drafts (§89): what is stored is taken in, except the keys this window changed and has not
 * written yet (they win, and are written over what is stored at the next flush). A box whose text is the same keeps its
 * attachments (memory only); one that was stored and is not any more is dropped (the other window removed it); one that never was (attachments alone,
 * a text cut by the limits) stays. Nothing here tells the boxes that are open: a box reads the drafts when it is made and when its
 * key changes (`ChatComposer`), and what is typed in it is never replaced.
 */
export function reloadDrafts() {
  const fresh = loadStored();
  const next = new Map<string, Draft>();
  for (const [key, d] of fresh) {
    const mine = drafts.get(key);
    if (changed.has(key)) {
      if (mine !== undefined) next.set(key, mine);
    } else next.set(key, mine !== undefined && mine.text === d.text ? mine : d);
  }
  for (const [key, mine] of drafts) {
    if (next.has(key)) continue;
    // Only a box that was stored and is not any more was removed by the other window; the rest is memory only.
    if (changed.has(key) || !lastStoredKeys.has(key)) next.set(key, mine);
  }
  drafts = next;
  lastStoredKeys = new Set(fresh.keys());
}

resetDrafts();
subscribeStorageKeys([CHAT_DRAFTS_KEY], reloadDrafts);
// This has to be registered before §64's `onPageHide` (`appLocalStorageSync.ts`): a static import is evaluated
// before `startAppLocalStorageSync` in `main.tsx`, so the flush runs first and the sync sends the fresh value.
// Loaded lazily, the input just before the app closes would not reach the DB.
if (typeof window !== 'undefined') window.addEventListener('pagehide', flushDrafts);
