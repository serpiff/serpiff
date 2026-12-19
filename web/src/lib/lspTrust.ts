// Pure state + the actual trust action behind "Trust this PR" (Issue #164
// stage 2, Issue #245 stage 3, docs/design.md §8's "web: 信頼のチップとポップ
// オーバー") — split out from `components/DiffView/LspTrustNotice.tsx`, same
// convention `lib/lspInstall.ts` already uses for "Install…".
//
// Unlike an install (global across every session using that language),
// trust is per SESSION — `runLspTrust` below still writes into a
// module-level `useAppStore` map, not component state, for the same
// reason `lib/lspInstall.ts`'s own doc gives: the POST must survive the
// popover that started it being closed, and the chip itself (not just the
// popover) needs to keep reading "Starting rust-analyzer" regardless of
// which component is mounted when it settles.
//
// Issue #245 stage 3: a single `POST .../lsp/trust` trusts every
// `requires_trust` language at once (it has no per-language body — see
// docs/design.md §8 "信頼"), so a session with BOTH Rust and Kotlin
// untrusted grants both with the one click on the combined chip/popover
// (`lspTrustNotice.ts`'s `untrustedLspLanguages`/`lspTrustHeading`). Every
// `LspTrustUiState` variant below now carries `languageIds` (plural) — the
// full snapshot of languages the chip was offering to trust at click
// time — not a single `languageId`, so the "Starting …"/"ready" chip and
// popover keep tracking ALL of them through to done, not just the first.

import type { QueryClient } from '@tanstack/react-query';

import { ApiError, TRUST_HEADER, apiPost } from '../api/client';
import { invalidateSessionLspStatus, invalidateStorybookQueries } from '../api/queries';
import type { LspState } from '../api/types';
import { translate } from '../i18n';
import { useAppStore } from '../store';
import { formatList } from './list';
import { LSP_INSTALL_SUCCESS_FADE_MS } from './lspInstall';

/** Whether a language's `lsp/status` state counts as "done trying" —
 * `'ready'` (succeeded) or `'failed'` (gave up) — as opposed to still IN
 * PROGRESS (`'off'`/`'starting'`/`undefined`, not yet even reported).
 * {@link lspTrustClearDelay} builds its own "every language is done" check
 * from this, and {@link lspTrustStatusOverride} its own "nothing left to
 * wait on" check — Issue #245 stage 3 review "m2": the two used to each
 * derive this independently (`states.every(s => s === 'ready')` /
 * `states.every(s => s === 'failed')`, strictly, with no case for a MIX of
 * the two), which is how a combined Rust+Kotlin trust where one finished
 * `'ready'` and the other `'failed'` could get stuck forever — neither
 * "every ready" nor "every failed" was ever true, so `lspTrustClearDelay`
 * kept returning `null` and the chip never faded. Sharing this one
 * predicate keeps the two in sync going forward. */
function isSettled(state: LspState | undefined): boolean {
  return state === 'ready' || state === 'failed';
}

/**
 * One session's own "Trust this PR" state (`store.ts`'s `lspTrust` map,
 * keyed by session id) — absent (no entry) means "idle": the reader hasn't
 * pressed Trust yet (or a previous attempt's error was superseded by a
 * fresh one). `languageIds` is carried on every variant so a caller who only
 * has the session id (not which languages this trust was for) can still
 * look up the right `LspTrustNoticeLanguage`s — usually just `['rust']` or
 * `['kotlin']`, but both at once when the chip offered to trust both
 * (Issue #245 stage 3).
 */
export type LspTrustUiState =
  /** `POST /api/sessions/{id}/lsp/trust` is in flight. */
  | { status: 'posting'; languageIds: readonly string[] }
  /** It finished with 204: the session is trusted server-side now. Kept
   * around (not cleared back to idle) until every one of `languageIds`'
   * own `lsp/status` state reaches `'ready'` (then fades out,
   * `LSP_INSTALL_SUCCESS_FADE_MS` — reused from `lib/lspInstall.ts`, same
   * duration/reasoning) — see {@link effectiveLspTrustState} for the
   * `'failed'` case, which is NOT handled by clearing this store entry at
   * all (review "c2"). */
  | { status: 'started'; languageIds: readonly string[] }
  /** It failed — a non-2xx response, or the request itself couldn't tell
   * us either way (`ApiError.status === 0`). The session is NOT trusted;
   * pressing "Trust this PR" again just retries. */
  | { status: 'error'; languageIds: readonly string[]; message: string; lostConnection?: boolean };

/**
 * Runs `POST /api/sessions/{id}/lsp/trust` for `sessionId` (session-wide —
 * the request has no per-language body), writing every state transition
 * into `useAppStore`'s `lspTrust` map (see this module's own doc for why).
 * `languageIds` is purely for DISPLAY (which languages' chip/popover keep
 * tracking this trust through to `'ready'`) — usually the one language the
 * reader pressed "Trust this PR" for, or both when the popover was already
 * showing both (Issue #245 stage 3). On success, invalidates that session's
 * `lsp/status` (its `require_trust`'s `state` stops reporting `'untrusted'`
 * the moment the store record lands — `routes::lsp::trust` doesn't itself
 * start anything, so this just lets the next hover/definition/Calls
 * request — or the next `lsp/status` poll picking up whatever THAT already
 * started — through) AND (review "m1", #161) every `storybook` query of
 * this session, since it's the identical trust flag `StorybookPanel` reads.
 * Never throws.
 */
export async function runLspTrust(qc: QueryClient, sessionId: number, languageIds: readonly string[]): Promise<void> {
  useAppStore.getState().setLspTrustState(sessionId, { status: 'posting', languageIds });
  try {
    await apiPost<void>(`/api/sessions/${sessionId}/lsp/trust`, undefined, TRUST_HEADER);
  } catch (e) {
    const networkFailure = e instanceof ApiError && e.status === 0;
    useAppStore.getState().setLspTrustState(sessionId, {
      status: 'error',
      languageIds,
      message: networkFailure ? '' : e instanceof Error ? e.message : String(e),
      // A mark, not the sentence: it is worded when drawn, in the language of that moment.
      ...(networkFailure ? { lostConnection: true } : {}),
    });
    return;
  }
  useAppStore.getState().setLspTrustState(sessionId, { status: 'started', languageIds });
  void invalidateSessionLspStatus(qc, sessionId);
  // Review "m1" (#161): this is the SAME `POST /lsp/trust` a `StorybookPanel`
  // might be waiting on (its own `Trust this session` button, or just
  // sitting there `untrusted` while the reader trusts the PR from the
  // header instead) — invalidate its queries too so it picks up `trusted:
  // true` without the reader having to toggle `Stories` off and back on.
  invalidateStorybookQueries(qc, sessionId);
}

/**
 * Whether a `'started'` trust should still read as active, given every one
 * of its `languageIds`' own CURRENT `lsp/status` state (Issue #164 review
 * "c2"; generalized to 2+ languages in Issue #245 stage 3) — `undefined`
 * (idle, as if trust had never been granted in the UI's own sense) once
 * EVERY covered language reports `'failed'`; `state` unchanged otherwise
 * (including while some are still `'off'`/`'starting'`, or have reached
 * `'ready'` — see {@link lspTrustStatusOverride} for how `'ready'` itself is
 * displayed differently). Every OTHER `state` (`undefined`, `'posting'`,
 * `'error'`) passes through unchanged regardless of `languageState` — this
 * only ever reinterprets `'started'`. "every" (not "any") failed: a
 * combined Rust+Kotlin trust where only one has failed so far should keep
 * showing progress for the other — the header's own per-language `!`
 * indicator (unrelated to this popover) already flags the one that gave up.
 *
 * Derived at RENDER TIME (a pure function of already-available state), not
 * written back into `store.ts`'s `lspTrust` map via a timer — unlike the
 * `'ready'` fade (`LSP_INSTALL_SUCCESS_FADE_MS`), which genuinely needs a
 * wall-clock delay before disappearing, there is nothing to wait out for
 * `'failed'`: the moment every language server has given up, treating it as
 * idle is already correct. Every caller that reads `store.ts`'s raw
 * `lspTrust[sessionId]` for DISPLAY purposes should pass it through this
 * first — `components/DiffView/LspTrustNotice.tsx`'s chip/popover and
 * `DiffView.tsx`'s own `activeTrustLanguageIds` both do.
 *
 * `languageState` is a lookup function, not a single value or a
 * `Record`/`Map` — `DiffView.tsx` looks up `lsp/status`'s own `languages`
 * table by id; `LspTrustNotice.tsx`'s chip/popover look up the `languages`
 * PROP they were already given (`LspTrustNoticeLanguage.state`) instead,
 * since that already carries each language's real current state once
 * `keepActive` is keeping it visible — neither has to build an intermediate
 * map just to satisfy this signature.
 */
export function effectiveLspTrustState(
  state: LspTrustUiState | undefined,
  languageState: (id: string) => LspState | undefined,
): LspTrustUiState | undefined {
  if (state?.status !== 'started' || state.languageIds.length === 0) return state;
  // Deliberately narrower than {@link isSettled}/{@link lspTrustClearDelay}'s
  // own "every language is done" gate (review "m2"): "every FAILED", not
  // "every settled" — a total SUCCESS (every language `'ready'`) must stay
  // `'started'` here so the chip/popover still shows its success body
  // through `lspTrustClearDelay`'s own fade, rather than vanishing the
  // instant the last language reaches `'ready'`.
  const allFailed = state.languageIds.every((id) => languageState(id) === 'failed');
  return allFailed ? undefined : state;
}

/**
 * The chip/heading text override for an active `LspTrustUiState` — both
 * `LspTrustNotice.tsx`'s chip and its popover heading use this SAME
 * override, same convention as `lib/lspInstall.ts`'s
 * `lspInstallStatusOverride`. Callers pass {@link effectiveLspTrustState}'s
 * result as `state`, not the raw store value — see that function's own doc.
 * `languages` is the SAME `languages` array the caller already has (Issue
 * #245 stage 3: `untrustedLspLanguages`'s result, restricted by
 * `keepActive` to exactly `state.languageIds`) — this reads each one's own
 * CURRENT `.state` off it directly rather than taking a second lookup.
 *
 * `null` (fall back to the base `lspTrustChipText`/`lspTrustHeading`) for
 * `undefined`/`'posting'`/`'error'`/no languages — `'posting'` keeps the
 * ordinary heading/chip up (the popover itself disables its buttons while
 * posting; there's nothing more useful to say for what's normally a
 * near-instant SQLite write), and `'error'` shows its message as a separate
 * line under the (still ordinary) heading rather than replacing it — the
 * session is still untrusted, so "Rust features are off for this PR" is
 * still the accurate heading.
 *
 * `'started'` itself has two readings (Issue #164 review "c1", regrouped in
 * Issue #245 stage 3 review "m3" around `isSettled` rather than a single
 * "every ready" check):
 * - Any language still IN PROGRESS (`'off'`/`'starting'`, i.e. NOT
 *   {@link isSettled}) → `Starting ${servers}`, naming ONLY those still
 *   in-progress servers — a language that's already `'ready'` (or has
 *   already `'failed'`, own row/tooltip elsewhere) doesn't belong in a
 *   "Starting" list anymore, even while a SIBLING language is still
 *   catching up.
 * - Otherwise (every language settled — ready or failed) and at least one
 *   is `'ready'` → `${servers} ready`, naming only the READY ones (mirroring
 *   `lib/lspInstall.ts`'s `${server} installed` for a successful install) —
 *   the ORIGINAL "Starting …" wording used to linger here through the whole
 *   `LSP_INSTALL_SUCCESS_FADE_MS` fade regardless of a sibling's real state,
 *   which read as stuck the moment the reader could already see Hover/Calls
 *   working for the one that succeeded.
 * - Otherwise (every language `'failed'`) → `null`: nothing left to say in
 *   the heading itself (each row already shows its own `✕ <server> couldn't
 *   start.`) — in practice {@link effectiveLspTrustState} already goes idle
 *   before a caller reaches this branch at all (review "m2"), so this is
 *   purely defensive.
 *
 * `${servers}` is the relevant subset's own `server` names, joined in `lang`
 * (`lib/list.ts`'s shared `formatList`, review "b3" — same
 * formula `lspTrustNotice.ts`'s chip/heading text uses for display names),
 * so a single language reads exactly as it always did (`Starting
 * rust-analyzer`) and two read as `Starting rust-analyzer and kotlin-lsp`.
 */
export function lspTrustStatusOverride(
  languages: readonly { server: string; state: LspState }[],
  state: LspTrustUiState | undefined,
  lang: string,
): string | null {
  if (state?.status !== 'started' || languages.length === 0) return null;
  const inProgress = languages.filter((l) => !isSettled(l.state));
  if (inProgress.length > 0) {
    return translate(lang, 'lsp.trust.starting', { servers: formatList(inProgress.map((l) => l.server), lang) });
  }
  const ready = languages.filter((l) => l.state === 'ready');
  if (ready.length === 0) return null; // Every language failed — see this function's own doc.
  return translate(lang, 'lsp.trust.ready', { servers: formatList(ready.map((l) => l.server), lang) });
}

/**
 * How long `DiffView.tsx`'s own effect should wait before clearing a
 * `'started'` trust entry out of `store.ts`'s `lspTrust` map, given every
 * one of `languageIds`' own CURRENT `lsp/status` state — `null` means
 * "leave it alone for now": at least one language hasn't {@link isSettled}
 * (ready or failed) yet, so there's still something to wait on.
 *
 * **Issue #164 review "m1" (regression from "c2")**: {@link effectiveLspTrustState}
 * alone hides the chip the INSTANT every covered language reports
 * `'failed'`, but it's a pure, render-time derivation — it never touches
 * the STORE. Before this function existed, nothing else did either, so a
 * `'started'` entry just sat there forever once its language(s) failed.
 * That was harmless while they STAYED `'failed'` (still hidden every
 * render), but a later retry/restart moving one back to `'off'` (not
 * `'failed'` anymore, and not yet a fresh `'started'` from a NEW trust
 * either) made `effectiveLspTrustState` pass the STALE `'started'` entry
 * through unchanged again — reviving "Starting rust-analyzer" over a
 * language nothing is currently trying to start (nothing spawns while
 * merely `'off'`; that only happens lazily, on the next real request).
 * Clearing the store once every covered language has failed — not just
 * hiding the chip at render time — closes that gap: once cleared, a later
 * `'off'` has nothing stale left to resurrect.
 *
 * **Issue #245 stage 3 review "m2" (a second regression, from generalizing
 * "m1" to 2+ languages)**: the ORIGINAL two-language version of this
 * function required `states.every(s => s === 'ready')` for the fade delay
 * and `states.every(s => s === 'failed')` for the immediate one, STRICTLY —
 * so a combined Rust+Kotlin trust where Rust reached `'ready'` while Kotlin
 * `'failed'` satisfied NEITHER check and returned `null` forever, leaving
 * "Starting rust-analyzer and kotlin-lsp" stuck on screen even though
 * nothing was still starting. The fix: gate on {@link isSettled} for EVERY
 * language first (ready OR failed, mixed or not) — only once every language
 * is done trying does this return non-`null` at all — then pick the delay
 * from whether ANY of them actually succeeded: `LSP_INSTALL_SUCCESS_FADE_MS`
 * if at least one is `'ready'` (there's a success to show/fade, even if a
 * sibling failed alongside it), `0` if every one of them is `'failed'` (see
 * {@link lspTrustStatusOverride}'s own doc on why nothing failed-specific
 * needs to render once this fires).
 *
 * `0` (still a macrotask via `setTimeout`, not a direct `set-state-in-effect`
 * call, so the actual store write happens outside the effect body itself,
 * dodging that lint the same way the `'ready'` fade already does — there is
 * nothing to actually WAIT for here, unlike `'ready'`'s
 * `LSP_INSTALL_SUCCESS_FADE_MS`, which really is a deliberate delay). The
 * caller (`DiffView.tsx`) re-checks, via `useAppStore.getState()` right
 * before writing, that the entry is STILL `'started'` — this function only
 * decides how long to wait, not whether anything has changed out from under
 * that wait by the time it fires.
 *
 * **Issue #246 stage 3 review "n1"**: `shown` is the set of language ids the
 * chip is currently offering (`untrustedLspLanguages`'s result), or `null`
 * while that isn't known yet (`setup`/`lsp/status`/the file list still
 * loading — e.g. right after a session switch). A trusted language that is
 * no longer in `shown` — typically because a head update removed its last
 * file from the diff, so its server never starts and it sits at `'off'`
 * forever — no longer holds the fade back; if none of `languageIds` is
 * shown any more, the entry is cleared at once (`0`).
 */
export function lspTrustClearDelay(
  languageIds: readonly string[],
  languageState: (id: string) => LspState | undefined,
  shown: ReadonlySet<string> | null = null,
): number | null {
  if (languageIds.length === 0) return null;
  const active = shown === null ? languageIds : languageIds.filter((id) => shown.has(id));
  if (active.length === 0) return 0;
  const states = active.map(languageState);
  if (!states.every(isSettled)) return null;
  return states.some((s) => s === 'ready') ? LSP_INSTALL_SUCCESS_FADE_MS : 0;
}
