// Where the reader was in a Review session's diff, kept across the Review-only tab being closed (docs/design.md §107 「位置の保存」). `diffPosition.ts`
// remembers positions in memory only; hiding the Review closes the tab, so `prepareHide` saves the current session's position here, and the next
// Review-only tab that opens that session takes it back once (`recallDiffPosition`) and puts it back the §70 way.
//
// Saved with a hash of the launch token (never the token itself): a server at the same port that was restarted has another database, so a session id
// means another session. Not in the settings that follow the app (§64) or another window (`storageSync`): it only means something to the tab that
// reads it, and a Review-only page is never the app's window.

import type { DiffPosition } from './diffPosition';
import { isReviewOnly, launchToken } from './reviewOnly';

export const REVIEW_POSITIONS_KEY = 'serpiff-review-only-positions';
/** How many sessions' positions are kept; the oldest go first. */
export const MAX_SAVED_POSITIONS = 20;
/** A position older than this is dropped when anything is saved or taken. */
export const MAX_SAVED_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface SavedEntry {
  id: number;
  at: number;
  position: DiffPosition;
}
interface Saved {
  launch: string;
  entries: SavedEntry[];
}

/** A short non-cryptographic hash (cyrb53), enough to tell one launch's token from another's without keeping the token. */
function launchHash(token: string | null): string {
  const text = `serpiff-review-position:${token ?? ''}`;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

function parsePosition(raw: unknown): DiffPosition | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { path, key, offset, print } = raw as Record<string, unknown>;
  if (typeof path !== 'string' || typeof offset !== 'number' || !Number.isFinite(offset)) return null;
  if (key !== null && typeof key !== 'string' && typeof key !== 'number') return null;
  if (print !== undefined && print !== null && typeof print !== 'string') return null;
  return { path, key, offset, ...(print === undefined ? {} : { print }) };
}

/** What is stored for this launch (anything else, or unreadable, is empty). */
function readSaved(now: number): Saved {
  const launch = launchHash(launchToken());
  const empty: Saved = { launch, entries: [] };
  try {
    const raw = localStorage.getItem(REVIEW_POSITIONS_KEY);
    if (raw === null) return empty;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return empty;
    const { launch: storedLaunch, entries } = parsed as { launch?: unknown; entries?: unknown };
    if (storedLaunch !== launch || !Array.isArray(entries)) return empty;
    const kept: SavedEntry[] = [];
    for (const entry of entries as unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { id, at, position } = entry as Record<string, unknown>;
      const parsedPosition = parsePosition(position);
      if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || typeof at !== 'number' || parsedPosition === null) continue;
      if (now - at > MAX_SAVED_AGE_MS) continue;
      kept.push({ id, at, position: parsedPosition });
    }
    return { launch, entries: kept };
  } catch {
    return empty;
  }
}

function write(saved: Saved): void {
  try {
    if (saved.entries.length === 0) localStorage.removeItem(REVIEW_POSITIONS_KEY);
    else localStorage.setItem(REVIEW_POSITIONS_KEY, JSON.stringify(saved));
  } catch {
    // Not saved: the next tab starts at the top, as it did.
  }
}

/** What the last save wrote, by session: a later scroll that moves the position makes that save old (`forgetSavedReviewPositionIfMoved`). */
const lastSaved = new Map<number, DiffPosition>();

/** When the last save was made, and how long after it a move does not count: the tab closes a moment after the save (`orca tab close` is a process
 * of its own), and a scroll still gliding, or the pane resizing as it goes, is not reading on. */
let lastSavedAt = 0;
const CLOSING_MS = 3_000;

const samePlace = (a: DiffPosition, b: DiffPosition) => a.path === b.path && a.key === b.key && a.offset === b.offset;

/**
 * Saves positions of Review sessions (the least recently read first, so a later one wins the limit), replacing each session's earlier one; sessions
 * not in `items` keep theirs. Returns whether anything is stored. Only a Review-only tab saves.
 */
export function saveReviewPositions(items: readonly { id: number; position: DiffPosition }[], now: number = Date.now()): boolean {
  if (!isReviewOnly() || items.length === 0) return false;
  const saved = readSaved(now);
  const ids = new Set(items.map((i) => i.id));
  const entries = saved.entries.filter((e) => !ids.has(e.id));
  // One ms apart keeps the order of `items` in `at`.
  items.forEach((item, i) => entries.push({ id: item.id, at: now - (items.length - 1 - i), position: item.position }));
  entries.sort((a, b) => a.at - b.at);
  const kept = entries.slice(-MAX_SAVED_POSITIONS);
  write({ launch: saved.launch, entries: kept });
  lastSaved.clear();
  lastSavedAt = now;
  for (const e of kept) if (ids.has(e.id)) lastSaved.set(e.id, e.position);
  try {
    return localStorage.getItem(REVIEW_POSITIONS_KEY) !== null;
  } catch {
    return false;
  }
}

export function saveReviewPosition(id: number, position: DiffPosition, now: number = Date.now()): boolean {
  return saveReviewPositions([{ id, position }], now);
}

/**
 * The reader moved on after a save the tab did not close for: drops that save, so it is not used by a later tab (a next `prepareHide` writes the
 * place again). A scroll that lands on the saved place, or within `CLOSING_MS`, changes nothing. Only the first later move touches the storage.
 */
export function forgetSavedReviewPositionIfMoved(id: number, position: DiffPosition, now: number = Date.now()): void {
  const saved = lastSaved.get(id);
  if (saved === undefined || now - lastSavedAt < CLOSING_MS || samePlace(saved, position)) return;
  lastSaved.delete(id);
  takeSavedReviewPosition(id);
}

/** Takes session `id`'s saved position out of the storage (used once), or `null` (none, another launch, not a Review-only tab). */
export function takeSavedReviewPosition(id: number, now: number = Date.now()): DiffPosition | null {
  if (!isReviewOnly()) return null;
  const saved = readSaved(now);
  const found = saved.entries.find((e) => e.id === id);
  if (found === undefined) return null;
  write({ launch: saved.launch, entries: saved.entries.filter((e) => e.id !== id) });
  return found.position;
}
