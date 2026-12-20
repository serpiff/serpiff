// Which sessions the reader has said "Keep off" to on the header bar's
// trust chip/popover (Rust, Kotlin and Swift — Issue #164 stage 2, Issue #245 / #246 stage 3, docs/design.md §8's "web:
// 信頼のチップとポップオーバー": "このセッションではもう聞かずチップを消す
// （`localStorage`、キーはセッション id）"). Deliberately keyed by SESSION id,
// not language id — unlike `lspDismissed.ts`'s "Don't show for <Lang>"
// (a global, per-language, per-browser preference: install prompts are the
// same everywhere), trust is inherently per-PR, so "keep off" only ever
// means "not for THIS session". Otherwise the exact same shape/contract as
// `lspDismissed.ts` (never throws; best-effort `localStorage`; builds the
// next set from the caller's own `prev`, not a fresh read, for the same
// "don't lose an earlier keep-off to a failed write" reason that module's
// own doc gives) — see that file for the fuller reasoning, not repeated
// here.
//
// There is no React-hook wrapper here (nor in `lspDismissed.ts` anymore,
// since Issue #245 stage 3 review "d1"): this set is read/written from TWO
// independent parts of the tree — `components/DiffView/DiffView.tsx`'s
// header chip and `components/CallsTree/CallsTree.tsx`'s empty-state
// `Turn on…` link (Issue #164 review "b1", Issue #293) are siblings, not
// parent/child, so a component-local `useState` would let the two drift out
// of sync — un-keeping-off from `CallsTree` wouldn't make `DiffView`'s own
// chip reappear until something else happened to re-render it. Kept live
// instead in `store.ts`'s `lspTrustKeptOff` (a zustand slice both
// components already subscribe to for other trust state), seeded once
// from `loadKeptOffTrustSessions` at store creation — this module only
// owns the plain `localStorage` read/write/reducers `store.ts`'s own
// `keepOffLspTrust`/`clearLspTrustKeptOff` actions call.

export const KEPT_OFF_TRUST_SESSIONS_KEY = 'serpiff-lsp-trust-kept-off-sessions';
const STORAGE_KEY = KEPT_OFF_TRUST_SESSIONS_KEY;

/**
 * The set of session ids the reader has told to keep trust off (every
 * trust-requiring language — Rust, Kotlin and Swift). Never
 * throws: a missing key, a value that isn't a JSON array of numbers, or
 * `localStorage` being unavailable at all all read as "nothing kept off".
 */
export function loadKeptOffTrustSessions(): Set<number> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is number => typeof v === 'number'));
  } catch {
    return new Set();
  }
}

/** Best-effort write-through of `next` to `localStorage` — see
 * `lspDismissed.ts`'s `persistDismissedLspLanguages` for why this never
 * throws. */
export function persistKeptOffTrustSessions(next: ReadonlySet<number>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
  } catch {
    // Best-effort persistence only — see this function's own doc.
  }
}

/** Pure reducer — `prev` with `id` added, persisted as a side effect. Takes
 * `prev` as an argument rather than re-reading storage itself, same reason
 * `lspDismissed.ts`'s `addDismissedLspLanguage` does. `store.ts`'s
 * `keepOffLspTrust` action is the only caller. */
export function addKeptOffTrustSession(prev: ReadonlySet<number>, id: number): Set<number> {
  const next = new Set(prev);
  next.add(id);
  persistKeptOffTrustSessions(next);
  return next;
}

/** The inverse of {@link addKeptOffTrustSession} — `prev` with `id`
 * removed (a no-op, still persisted, if it wasn't there), persisted the
 * same way. Callers (Issue #164 review "b1"/"c7"): `store.ts`'s
 * `requestLspTrustPopover` (Issue #293: `CallsTree`'s `Turn on…`, un-hiding
 * the trust row again without a page reload), its `clearLspTrustKeptOff`
 * action, and `api/queries.ts`'s `useDeleteSession`/repo deletion (a deleted session's own keep-off
 * would otherwise linger in `localStorage` forever, keyed by an id GitHub/
 * this app will never reuse — harmless but pointless clutter, cleaned up
 * the same way a fresh `Turn on…` would). */
export function removeKeptOffTrustSession(prev: ReadonlySet<number>, id: number): Set<number> {
  const next = new Set(prev);
  next.delete(id);
  persistKeptOffTrustSessions(next);
  return next;
}
