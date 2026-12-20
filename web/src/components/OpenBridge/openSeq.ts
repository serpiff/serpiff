// Which `GET /api/open` request number this window last applied (docs/design.md §7「セッション
// を開く間の表示」). The server keeps the last request's `session_id` and hands it out on every
// read, so the window must remember the number itself to apply each request once.

import { getToken } from '../../api/token';

const STORAGE_KEY = 'serpiff-open-seq';

/** The number is only meaningful for one server launch (`seq` restarts at 1 with the server), so
 * it is kept together with the launch token (docs/design.md §17 「起動トークン」). */
interface Applied {
  token: string | null;
  seq: number;
}

/** What this page itself applied last. It is read first: `sessionStorage` can fail on write alone
 * (quota) and then still returns an older number, which must not win. It also covers storage that
 * throws altogether, for the rest of this page's lifetime (a reload may then apply the last
 * request once more). `null` until this page applies something. */
let inMemory: Applied | null = null;

/** Forgets what this page applied (tests only: the module outlives a test). */
export function resetOpenSeqForTest(): void {
  inMemory = null;
}

function read(): Applied | null {
  if (inMemory !== null) return inMemory;
  // Right after a reload: whatever the previous page of this window left.
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw !== null) {
      const v = JSON.parse(raw) as Partial<Applied> | null;
      if (v && typeof v.seq === 'number' && (v.token === null || typeof v.token === 'string')) {
        return { token: v.token, seq: v.seq };
      }
    }
  } catch {
    // Unreadable: nothing is known.
  }
  return null;
}

/** Whether this request number was already applied by this window in this server launch. Equality
 * only: the server's "last" is the last to finish, so a number can also be smaller than before. */
export function isApplied(seq: number): boolean {
  const a = read();
  return a !== null && a.token === getToken() && a.seq === seq;
}

/** Remembers `seq` as applied (replacing any earlier number). */
export function markApplied(seq: number): void {
  const a: Applied = { token: getToken(), seq };
  inMemory = a;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(a));
  } catch {
    // `inMemory` above already covers the rest of this page's lifetime.
  }
}
