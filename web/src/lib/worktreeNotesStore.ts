// The notes that are not sent yet, kept per worktree session (docs/design.md §103 「メモ」「保存」). Kept like the chat's unsent text
// (§66, `chatDrafts.ts`): in memory, written to localStorage after a pause and at `pagehide`, taken in again when another window
// writes (§89). The oldest session's notes go first when what is stored is over its limits, so a deleted worktree's notes would go
// too, but they are also removed when it is deleted (`removeSessionNotes`).

import { useSyncExternalStore } from 'react';

import { NOTE_BODY_MAX_BYTES, newNoteId } from './worktreeNotes';
import type { Note, NoteRange, NoteSide } from './worktreeNotes';
import { subscribeStorageKeys } from './storageSync';

export const DEVELOP_NOTES_KEY = 'serpiff-develop-notes';
export const MAX_STORED_NOTE_SESSIONS = 50;
/** UTF-8 bytes of the JSON, the unit of the synced settings' limit (§64); the chat drafts keep to the same. */
export const MAX_STORED_NOTE_BYTES = 256 * 1024;
export const NOTES_PERSIST_DELAY_MS = 500;

interface SessionNotes {
  notes: Note[];
  /** When this session's notes last changed (ms); the oldest go first when the stored part is over its limits. */
  at: number;
}

const EMPTY: readonly Note[] = [];

let sessions = new Map<number, SessionNotes>();
/** The sessions this window changed since it last wrote (§89): only these are put over what is stored then. */
const changed = new Set<number>();
/** The sessions that were in what is stored when it was last read or written. */
let lastStoredKeys = new Set<number>();
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function emit() {
  for (const listener of listeners) listener();
}

const SIDES: readonly string[] = ['left', 'right', 'file'];

function parseNote(value: unknown): Note | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const { id, path, side, line, startLine, body, quote, at, range } = v;
  if (typeof id !== 'string' || id === '' || typeof path !== 'string' || path === '') return null;
  if (typeof side !== 'string' || !SIDES.includes(side)) return null;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) return null;
  if (startLine !== null && (typeof startLine !== 'number' || !Number.isInteger(startLine) || startLine < 1 || startLine >= line)) return null;
  if (typeof body !== 'string' || body.trim() === '') return null;
  if (!Array.isArray(quote) || quote.some((q) => typeof q !== 'string')) return null;
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  // A stored note with no range (written before it was kept) is `branch`; a note on a full file has none.
  const noteRange: NoteRange | null = side === 'file' ? null : range === 'unpushed' ? 'unpushed' : 'branch';
  return { id, path, side: side as NoteSide, line, startLine: startLine as number | null, range: noteRange, body, quote: quote as string[], at };
}

function loadStored(): Map<number, SessionNotes> {
  const map = new Map<number, SessionNotes>();
  try {
    const raw = storage()?.getItem(DEVELOP_NOTES_KEY);
    if (raw === null || raw === undefined) return map;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return map;
    for (const [key, value] of Object.entries(parsed)) {
      const id = Number(key);
      if (!Number.isInteger(id) || id < 1 || typeof value !== 'object' || value === null) continue;
      const { n, at } = value as { n?: unknown; at?: unknown };
      if (!Array.isArray(n) || typeof at !== 'number' || !Number.isFinite(at)) continue;
      // A note that is not whole is dropped alone, the rest stay.
      const notes = n.map(parseNote).filter((x): x is Note => x !== null);
      if (notes.length > 0) map.set(id, { notes, at });
    }
  } catch {
    // A broken value is dropped.
  }
  return map;
}

const encoder = new TextEncoder();
const bytes = (s: string) => encoder.encode(s).length;

type Stored = Record<string, { n: Note[]; at: number }>;

/**
 * The part that goes to localStorage, newest session first. A session over the size alone stays in memory (`continue`); once the
 * total (or the count) is over, it and every older session are left out (`break`), so what is dropped is always the oldest.
 */
function limited(source: Map<number, SessionNotes>): Stored {
  const entries = [...source].filter(([, s]) => s.notes.length > 0).sort((a, b) => b[1].at - a[1].at);
  const out: Stored = {};
  let total = 2;
  let count = 0;
  for (const [id, s] of entries) {
    const item = { n: s.notes, at: s.at };
    const alone = bytes(JSON.stringify(String(id))) + bytes(JSON.stringify(item)) + 1;
    if (alone + 2 > MAX_STORED_NOTE_BYTES) continue;
    const size = alone + (count > 0 ? 1 : 0);
    if (count >= MAX_STORED_NOTE_SESSIONS || total + size > MAX_STORED_NOTE_BYTES) break;
    out[String(id)] = item;
    total += size;
    count++;
  }
  return out;
}

/** What is stored now with this window's changed sessions put over it (§89). */
function stored(): Stored {
  const base = loadStored();
  // What is only in memory (cut by the limits before) competes again, newest first, with what is stored.
  for (const [id, s] of sessions) if (!base.has(id) && !changed.has(id) && !lastStoredKeys.has(id) && s.notes.length > 0) base.set(id, s);
  for (const id of changed) {
    const s = sessions.get(id);
    if (s === undefined || s.notes.length === 0) base.delete(id);
    else base.set(id, s);
  }
  return limited(base);
}

/** Writes localStorage now (the pause's end, `pagehide`). */
export function flushNotes() {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  try {
    const s = storage();
    if (s === null) return;
    const out = stored();
    if (Object.keys(out).length === 0) s.removeItem(DEVELOP_NOTES_KEY);
    else s.setItem(DEVELOP_NOTES_KEY, JSON.stringify(out));
    changed.clear();
    lastStoredKeys = new Set(Object.keys(out).map(Number));
  } catch {
    // Memory only.
  }
}

function schedule() {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(flushNotes, NOTES_PERSIST_DELAY_MS);
}

function put(sessionId: number, notes: Note[]) {
  if (notes.length === 0) sessions.delete(sessionId);
  else sessions.set(sessionId, { notes, at: Date.now() });
  changed.add(sessionId);
  schedule();
  emit();
}

/** The session's notes, oldest first (the order they were written in). The same array until they change. */
export function getNotes(sessionId: number): readonly Note[] {
  return sessions.get(sessionId)?.notes ?? EMPTY;
}

/** What a new note is made of: the rest is filled in. */
export type NewNote = Pick<Note, 'path' | 'side' | 'line' | 'startLine' | 'range' | 'body' | 'quote'>;

/** Adds a note at the end. A body over {@link NOTE_BODY_MAX_BYTES} or blank is not added (`null`). */
export function addNote(sessionId: number, fields: NewNote): Note | null {
  if (fields.body.trim() === '' || bytes(fields.body) > NOTE_BODY_MAX_BYTES) return null;
  const note: Note = { ...fields, id: newNoteId(), at: Date.now() };
  put(sessionId, [...getNotes(sessionId), note]);
  return note;
}

/** Changes a note's body, in place in the order (the time it was written stays). `false`: no such note, or a body that is blank or too long. */
export function updateNoteBody(sessionId: number, id: string, body: string): boolean {
  if (body.trim() === '' || bytes(body) > NOTE_BODY_MAX_BYTES) return false;
  const notes = getNotes(sessionId);
  if (!notes.some((n) => n.id === id)) return false;
  put(sessionId, notes.map((n) => (n.id === id ? { ...n, body } : n)));
  return true;
}

/** Removes the notes of `ids` (the ones that were sent, or one deleted). */
export function removeNotes(sessionId: number, ids: readonly string[]) {
  const notes = getNotes(sessionId);
  const kept = notes.filter((n) => !ids.includes(n.id));
  if (kept.length !== notes.length) put(sessionId, kept);
}

/** Removes every note of a session (the worktree was deleted, §103 「保存」). */
export function removeSessionNotes(sessionId: number) {
  if (sessions.has(sessionId)) put(sessionId, []);
}

export function subscribeNotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The session's notes (`getNotes`), kept up to date. */
export function useNotes(sessionId: number | null): readonly Note[] {
  return useSyncExternalStore(subscribeNotes, () => (sessionId === null ? EMPTY : getNotes(sessionId)));
}

/** Drops the memory and reads localStorage again (the start; tests). */
export function resetNotes() {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  changed.clear();
  sessions = loadStored();
  lastStoredKeys = new Set(sessions.keys());
  emit();
}

/**
 * Another window wrote the notes (§89): what is stored is taken in, except the sessions this window changed and has not written
 * yet (they win, and are written over what is stored at the next flush). A session that was stored and is not any more was
 * removed by the other window; one that never was (cut by the limits) stays.
 */
export function reloadNotes() {
  const fresh = loadStored();
  const next = new Map<number, SessionNotes>();
  for (const [id, s] of fresh) {
    const mine = sessions.get(id);
    if (changed.has(id)) {
      if (mine !== undefined) next.set(id, mine);
    } else next.set(id, s);
  }
  for (const [id, mine] of sessions) {
    if (next.has(id)) continue;
    if (changed.has(id) || !lastStoredKeys.has(id)) next.set(id, mine);
  }
  sessions = next;
  lastStoredKeys = new Set(fresh.keys());
  emit();
}

resetNotes();
subscribeStorageKeys([DEVELOP_NOTES_KEY], reloadNotes);
// Registered before §64's `onPageHide` (see `chatDrafts.ts`), so the sync sends the fresh value.
if (typeof window !== 'undefined') window.addEventListener('pagehide', flushNotes);
