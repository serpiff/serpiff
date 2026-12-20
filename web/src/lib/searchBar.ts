// Pure logic for the search bar itself (docs/design.md §20
// "検索"): the match-count label's text/tone, whether a text selection is
// usable as a seed query, and classifying a keyboard event into the bar's
// own shortcuts. Kept here, framework-free, so all of it is unit-testable
// without mounting `components/Search/SearchBar.tsx` — this app's vitest
// suite has no component test environment at all (see this repo's own
// `docs/design.md` §1 "共通ルール（web）").

import type { T } from '../i18n';
import { MAX_MATCHES } from './search';

/** What `formatMatchCount` needs to know to build the count label —
 * everything `useSearch`'s own `UseSearchResult` already exposes, so a
 * caller (`SearchBar.tsx`) can pass that straight through. `queryEmpty`
 * and `loading` aren't part of `UseSearchResult` itself (the hook has no
 * notion of "still fetching" separate from "zero results so far") — the
 * caller derives both from its own store/query reads (see `SearchBar.tsx`). */
export interface MatchCountState {
  /** The query text is empty — no search has run at all (not even zero
   * results): the count area shows nothing. */
  queryEmpty: boolean;
  /** The query is non-empty and `error` is `null`, but the whole-session
   * diff hasn't finished loading yet (still fetching for the first time,
   * or REfetching because a push made the previously
   * fetched diff stale) — shows `…` rather than a misleading `0`/
   * `No results`. */
  loading: boolean;
  /** The whole-session diff fetch (`GET /diffs`) itself
   * failed — shows `Search failed` (danger), checked ahead of `error`
   * (there's no query result to even judge the regex against once the
   * fetch itself is broken). */
  fetchFailed: boolean;
  /** `'Invalid regex'` (regex mode, unparsable pattern) — takes priority
   * over everything else once the query itself is non-empty (except
   * `fetchFailed`, above). */
  error: string | null;
  total: number;
  truncated: boolean;
  currentNumber: number | null;
}

/**
 * Docs/design.md §20 "検索"'s count text: empty for an empty query,
 * `Search failed` if the diff fetch itself errored,
 * `Invalid regex` for a bad pattern, `…` while still loading, `No results`
 * for zero matches, `N matches` / `3 / N` once there's a "current" match —
 * `N` becomes `10000+` once `truncated` (mirroring `MAX_MATCHES`).
 */
export function formatMatchCount(s: MatchCountState, t: T): string {
  if (s.queryEmpty) return '';
  if (s.fetchFailed) return t('search.failed');
  // The only error `useSearch` reports is the regex not parsing (`search.error`, a mark).
  if (s.error) return t('search.invalidRegex');
  if (s.loading) return '…';
  if (s.total === 0) return t('search.noResults');
  const totalText = s.truncated ? `${MAX_MATCHES}+` : `${s.total}`;
  if (s.currentNumber === null) return t('common.matches', { n: totalText });
  return `${s.currentNumber} / ${totalText}`;
}

/** Whether the count label should render in `--danger` (an error, a failed
 * fetch, or a genuinely empty result set) rather than the ordinary
 * `--text-muted`. */
export function isMatchCountDanger(s: MatchCountState): boolean {
  if (s.queryEmpty || s.loading) return false;
  return s.fetchFailed || s.error !== null || s.total === 0;
}

/** A text selection is only usable as a seed query (docs/design.md §20
 * "検索" "動き": "開いたとき: 選択テキストがあれば入力欄に入れる") when it's
 * non-empty and doesn't itself span a newline — a multi-line selection
 * can't be a single search term the way this app's matches never cross one
 * either (`lib/search.ts`'s `matchesInText`). `null`/empty selections and
 * ones that are pure whitespace are both treated as "nothing to seed".
 * Returns the TRIMMED text — a double-click/drag
 * selection commonly picks up a leading/trailing space (or the browser's
 * own selection snapping does), and searching for `"needle "` verbatim
 * would silently miss `"needle"` followed by anything other than a space. */
export function seedQueryFromSelection(selectionText: string | null | undefined): string | null {
  if (!selectionText) return null;
  if (selectionText.includes('\n')) return null;
  const trimmed = selectionText.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Minimal shape of a `KeyboardEvent` this module's classifiers need —
 * lets tests pass a plain object instead of constructing a real DOM event.
 * `code` is the PHYSICAL key (`KeyboardEvent.code`, layout-
 * independent — "the key in the QWERTY F/C/R position", not "whatever
 * character it currently produces"), used instead of `key` for every
 * letter shortcut below: macOS's Option modifier remaps `key` to an
 * entirely different character (Option+C → `'ç'`, Option+R → `'®'`,
 * Option+F → `'ƒ'` on a US layout — and other layouts remap plenty of
 * letters even without a modifier), which silently broke Alt+C/Alt+R and
 * would have broken ⌘+F too. `keyCode` (IME) is the
 * deprecated numeric code a composing IME keystroke reports (229) —
 * `KeyboardEvent.keyCode` itself (not `code`), still populated by every
 * browser standards or not, purely for that one check. */
export interface KeyLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  /** `KeyboardEvent.isComposing` (via `nativeEvent` in a React handler) —
   * `undefined` is treated as `false` (not composing) so a
   * caller that genuinely has no IME state to report — `isSwallowedFindKey`'s
   * F3, which the OS's own IME candidate window doesn't intercept anyway —
   * doesn't need to fabricate one. */
  isComposing?: boolean;
  /** `KeyboardEvent.keyCode` — some IMEs (notably older
   * Safari/some mobile browsers) report `keyCode === 229` for the
   * committing Enter WITHOUT `isComposing` also being `true` by the time
   * the `keydown` handler runs, so both are checked. */
  keyCode?: number;
}

/** An Enter that's really an IME composing/commit keystroke
 * (a candidate-window Enter picking a conversion, not the reader asking to
 * search) — `isEnterFromIme(e) || e.key !== 'Enter'` is NOT what callers
 * do; this is checked ONLY alongside `key === 'Enter'` (see
 * `searchInputAction`), since `keyCode === 229` is an IME-only signal for
 * Enter specifically, not a general "ignore this keystroke" rule. */
function isImeEnter(e: KeyLike): boolean {
  return e.isComposing === true || e.keyCode === 229;
}

/**
 * Ctrl+F (⌘+F on macOS) — docs/design.md §20 "検索" "キー": "常に奪う
 * （コメント入力中も）". `isMacPlatform` is injected
 * (`lib/platform.ts`'s `isMac` in real use) purely so this stays testable
 * for both platforms without touching `navigator`. The OTHER modifier key
 * (Ctrl on mac, Cmd elsewhere) must be up — a stray Ctrl+Cmd+F chord (rare,
 * but e.g. some window managers) isn't this shortcut. `e.code === 'KeyF'`
 * (not `e.key`) — see `KeyLike.code`'s own doc.
 */
export function isOpenSearchShortcut(e: KeyLike, isMacPlatform: boolean): boolean {
  if (e.code !== 'KeyF' || e.shiftKey || e.altKey) return false;
  return isMacPlatform ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/**
 * F3 / Shift+F3 — docs/design.md §20 "検索" "キー": these have no key
 * assignment at all anymore (user decision 2026-09-25, #131: Enter /
 * Shift+Enter in the search bar already cover next/previous) —
 * `SearchBar.tsx`'s own always-on keydown listener still calls this to
 * decide whether to `e.preventDefault()` a plain F3/Shift+F3, purely so a
 * WebView/the browser's own find UI never opens; recognizing the key is ALL
 * this does now, nothing else happens. `false` for anything else (including
 * F3 with any other modifier held, which this doesn't claim). `key`, not
 * `code`, is correct here (unlike the letter shortcuts) — a function key has
 * no Option-remapped alternate character to worry about.
 */
export function isSwallowedFindKey(e: KeyLike): boolean {
  return e.key === 'F3' && !e.ctrlKey && !e.metaKey && !e.altKey;
}

export type SearchInputAction = 'next' | 'prev' | 'close' | 'toggleCase' | 'toggleRegex';

/**
 * The bar's own input — Enter/Shift+Enter (next/previous), Esc (close),
 * Alt+C/Alt+R (the `Aa`/`.*` toggles) — docs/design.md §20 "検索" "キー".
 * `null` for a plain keystroke the input should handle itself (typing,
 * arrow keys while editing, ...) — including an Enter that's actually an
 * IME composition commit (`isImeEnter`): that Enter is the
 * IME's own business (finishing a conversion), not a request to jump to
 * the next match, and letting it fall through here would otherwise step
 * the search on every single kanji/hangul conversion.
 */
export function searchInputAction(e: KeyLike): SearchInputAction | null {
  if (e.key === 'Escape') return 'close';
  if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !isImeEnter(e)) return e.shiftKey ? 'prev' : 'next';
  // `code`, not `key` — see `KeyLike.code`'s own doc:
  // macOS Option+C/Option+R report `key: 'ç'`/`'®'` on a US layout.
  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    if (e.code === 'KeyC') return 'toggleCase';
    if (e.code === 'KeyR') return 'toggleRegex';
  }
  return null;
}

/**
 * Whether a truly modal dialog (`aria-modal="true"`) is in the DOM — the
 * always-on Ctrl+F/F3 listener (`SearchBar.tsx`) stands down while one is.
 * Read from the DOM at the moment of the keypress rather than from per-dialog
 * store flags: some dialogs (the PR/branch pickers, `NewRepositoryDialog`)
 * keep their open state in local `useState`, and a flag list silently misses
 * every dialog added later (Issue #147). Every modal dialog here is mounted
 * only while open (`return null` / conditional render), so presence in the DOM
 * means shown. The non-modal dialogs that only cover the diff
 * (`ConversationDialog`, `CheckRunDialog`: no `aria-modal` on purpose) are not
 * matched — the caller checks `diffCovered` for those separately. Those two
 * pop-outs also call this to yield their Escape (docs/design.md §48).
 */
export function isModalDialogOpen(root: ParentNode = document): boolean {
  return root.querySelector('[aria-modal="true"]') !== null;
}

/**
 * Whether `self` is the front-most modal: the last `aria-modal="true"` element in the DOM (the
 * dialogs share one `z-index`, so the later one is drawn on top — docs/design.md §7「重なった
 * ダイアログのキーとフォーカス」). `null` (not rendered) is never front. Read at keypress, so a
 * dialog the store does not know about still counts.
 */
export function isFrontModal(self: Element | null, root: ParentNode = document): boolean {
  if (self === null) return false;
  const all = root.querySelectorAll('[aria-modal="true"]');
  return all.length > 0 && all[all.length - 1] === self;
}

/**
 * Whether a press landed on a dialog layer (a `Dialog` backdrop or anything inside it, marked
 * `data-modal-layer`) that does not contain `self`. The outside-click receivers (popovers, menus, the
 * header's session list) skip closing then: the backdrop covers the screen, so every press while a
 * dialog sits above them lands on it, and only the front layer takes presses (docs/design.md §48
 * 「上に重なったダイアログへの押下」). A layer that contains `self` (the Merge ▾ menu inside Merge) is not
 * "above", so a press in it stays an ordinary outside click. `self` is the receiver's own frame.
 * A layer drawn inside `self` (a picker in a panel) also counts as above, but receivers return early on
 * `contains` anyway, so the result is the same as for a press inside.
 */
export function isPressOnLayerAbove(target: EventTarget | null, self: Element | null): boolean {
  if (!(target instanceof Node)) return false;
  const el = target instanceof Element ? target : target.parentElement;
  const layer = el?.closest('[data-modal-layer]') ?? null;
  return layer !== null && !(self !== null && layer.contains(self));
}

/** Attachment element -> the element that owns it (see `registerPressAttachment`). */
const pressAttachments = new WeakMap<Element, Element>();

/**
 * Registers `attachment`, drawn apart from `owner` (portaled to `document.body`, like the emoji candidates
 * under a text box), as part of `owner` for outside-click receivers: `pressOrigin` maps a press inside it
 * to `owner` (docs/design.md §48 「付属物への押下」). Returns the function that unregisters it.
 */
export function registerPressAttachment(attachment: Element, owner: Element): () => void {
  pressAttachments.set(attachment, owner);
  return () => {
    if (pressAttachments.get(attachment) === owner) pressAttachments.delete(attachment);
  };
}

/**
 * Where a press came from for an outside-click receiver: the owner when `target` is inside a registered
 * attachment (or is one), otherwise `target` itself. Receivers use it in place of `e.target` for both
 * `contains` and `isPressOnLayerAbove`, so a press on the owner's attachment counts as a press on the owner.
 */
export function pressOrigin(target: EventTarget | null): EventTarget | null {
  if (!(target instanceof Node)) return target;
  for (let el: Element | null = target instanceof Element ? target : target.parentElement; el; el = el.parentElement) {
    const owner = pressAttachments.get(el);
    if (owner) return owner;
  }
  return target;
}
