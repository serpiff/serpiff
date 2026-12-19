import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TRUST_HEADER } from '../api/client';
import { keys } from '../api/queries';
import type { LspState } from '../api/types';
import { useAppStore } from '../store';
import { effectiveLspTrustState, lspTrustClearDelay, lspTrustStatusOverride, runLspTrust } from './lspTrust';
import type { LspTrustUiState } from './lspTrust';
import { LSP_INSTALL_SUCCESS_FADE_MS } from './lspInstall';
function resetLspTrust() {
  useAppStore.setState({ lspTrust: {} });
}

/** Builds an `effectiveLspTrustState`/`lspTrustClearDelay` lookup function
 * from a plain `{ id: state }` map — both take a lookup, not a `Record`,
 * so every caller (real ones included) can hand over whatever shape of
 * state it already has (see `lib/lspTrust.ts`'s own doc on why). */
function lookup(states: Record<string, LspState | undefined>): (id: string) => LspState | undefined {
  return (id) => states[id];
}

describe('effectiveLspTrustState', () => {
  it('passes undefined through unchanged', () => {
    expect(effectiveLspTrustState(undefined, lookup({}))).toBeUndefined();
  });

  it('passes posting/error through unchanged regardless of languageState', () => {
    const posting: LspTrustUiState = { status: 'posting', languageIds: ['rust'] };
    const error: LspTrustUiState = { status: 'error', languageIds: ['rust'], message: 'boom' };
    expect(effectiveLspTrustState(posting, lookup({ rust: 'failed' }))).toEqual(posting);
    expect(effectiveLspTrustState(error, lookup({ rust: 'failed' }))).toEqual(error);
  });

  it('passes started through unchanged while languageState is off/starting/ready', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust'] };
    expect(effectiveLspTrustState(started, lookup({ rust: 'off' }))).toEqual(started);
    expect(effectiveLspTrustState(started, lookup({ rust: 'starting' }))).toEqual(started);
    expect(effectiveLspTrustState(started, lookup({ rust: 'ready' }))).toEqual(started);
    expect(effectiveLspTrustState(started, lookup({}))).toEqual(started);
  });

  it('treats started + failed as idle (undefined) for a single language', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust'] };
    expect(effectiveLspTrustState(started, lookup({ rust: 'failed' }))).toBeUndefined();
  });

  // -- Issue #245 stage 3: 2+ languageIds ------------------------------

  it('stays active while only SOME of several languages have failed', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust', 'kotlin'] };
    expect(effectiveLspTrustState(started, lookup({ rust: 'failed', kotlin: 'starting' }))).toEqual(started);
  });

  it('goes idle only once EVERY covered language has failed', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust', 'kotlin'] };
    expect(effectiveLspTrustState(started, lookup({ rust: 'failed', kotlin: 'failed' }))).toBeUndefined();
  });

  // -- Issue #245 stage 3 review "b1"/"m2": mixed ready/failed -------------

  it('stays active while one language is ready and the other has failed', () => {
    // Not "every failed" (only one has), so this must NOT go idle — the
    // reader still needs to see the ready language's own success row, and
    // `lspTrustClearDelay` (below) is what eventually fades the whole
    // notice out, not this function.
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust', 'kotlin'] };
    expect(effectiveLspTrustState(started, lookup({ rust: 'ready', kotlin: 'failed' }))).toEqual(started);
  });

  it('stays active while one language has failed and the other is still starting', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust', 'kotlin'] };
    expect(effectiveLspTrustState(started, lookup({ rust: 'failed', kotlin: 'starting' }))).toEqual(started);
  });
});

describe('lspTrustClearDelay', () => {
  it('is null for no languageIds', () => {
    expect(lspTrustClearDelay([], lookup({}))).toBeNull();
  });

  // Issue #246 stage 3 review "n1": a trusted language that has left the
  // diff (a head update) — no longer in the chip's `shown` set — stops
  // holding the fade back.
  it('ignores a trusted language the chip no longer shows', () => {
    const states = lookup({ rust: 'ready', swift: 'off' });
    expect(lspTrustClearDelay(['rust', 'swift'], states)).toBeNull();
    expect(lspTrustClearDelay(['rust', 'swift'], states, new Set(['rust']))).toBe(LSP_INSTALL_SUCCESS_FADE_MS);
  });

  it('clears at once when none of the trusted languages is shown any more', () => {
    expect(lspTrustClearDelay(['swift'], lookup({ swift: 'off' }), new Set())).toBe(0);
  });

  it('treats a null shown (still loading) as every language shown', () => {
    expect(lspTrustClearDelay(['rust', 'swift'], lookup({ rust: 'ready', swift: 'off' }), null)).toBeNull();
  });

  it('is null while off/starting/undefined — nothing to react to yet', () => {
    expect(lspTrustClearDelay(['rust'], lookup({ rust: 'off' }))).toBeNull();
    expect(lspTrustClearDelay(['rust'], lookup({ rust: 'starting' }))).toBeNull();
    expect(lspTrustClearDelay(['rust'], lookup({}))).toBeNull();
    // `untrusted` never actually reaches this (a `'started'` trust implies
    // the session is no longer untrusted), but the function itself makes
    // no such assumption — still null.
    expect(lspTrustClearDelay(['rust'], lookup({ rust: 'untrusted' }))).toBeNull();
  });

  it('is LSP_INSTALL_SUCCESS_FADE_MS once every language is ready', () => {
    expect(lspTrustClearDelay(['rust'], lookup({ rust: 'ready' }))).toBe(LSP_INSTALL_SUCCESS_FADE_MS);
  });

  it('is 0 (immediate, but still a macrotask) once every language has failed', () => {
    expect(lspTrustClearDelay(['rust'], lookup({ rust: 'failed' }))).toBe(0);
  });

  // -- Issue #245 stage 3: 2+ languageIds ------------------------------

  it('is null while languages disagree (one ready, one still starting)', () => {
    expect(lspTrustClearDelay(['rust', 'kotlin'], lookup({ rust: 'ready', kotlin: 'starting' }))).toBeNull();
  });

  it('is the ready delay only once every language is ready', () => {
    expect(lspTrustClearDelay(['rust', 'kotlin'], lookup({ rust: 'ready', kotlin: 'ready' }))).toBe(
      LSP_INSTALL_SUCCESS_FADE_MS,
    );
  });

  it('is 0 only once every language has failed', () => {
    expect(lspTrustClearDelay(['rust', 'kotlin'], lookup({ rust: 'failed', kotlin: 'starting' }))).toBeNull();
    expect(lspTrustClearDelay(['rust', 'kotlin'], lookup({ rust: 'failed', kotlin: 'failed' }))).toBe(0);
  });

  // Issue #245 stage 3 review "m2": the exact regression this review found
  // — one language `'ready'`, the other `'failed'` used to satisfy NEITHER
  // the old strict "every ready" nor "every failed" check, so this stayed
  // `null` forever and the chip never faded. Both are now SETTLED (ready or
  // failed), and at least one succeeded, so this must return the ready
  // fade delay, not get stuck.
  it('is the ready delay (not null forever) when one language is ready and the other has failed', () => {
    expect(lspTrustClearDelay(['rust', 'kotlin'], lookup({ rust: 'ready', kotlin: 'failed' }))).toBe(
      LSP_INSTALL_SUCCESS_FADE_MS,
    );
  });
});

// Issue #164 review "m1" (a regression from "c2"): documents, in pure
// terms, the exact bug and its fix — `effectiveLspTrustState` alone only
// hides the chip at RENDER time; without `lspTrustClearDelay` actually
// telling `DiffView.tsx`'s effect to clear the store on `'failed'`, a
// stale `'started'` entry would survive into a LATER `'off'` (e.g. after a
// retry/restart) and resurrect "Starting rust-analyzer" over a language
// nothing is currently trying to start.
describe('regression: failed then off must not resurrect "Starting" (review "m1")', () => {
  const started: LspTrustUiState = { status: 'started', languageIds: ['rust'] };

  it('failed hides the chip immediately AND schedules the store to be cleared (delay 0)', () => {
    expect(effectiveLspTrustState(started, lookup({ rust: 'failed' }))).toBeUndefined();
    expect(lspTrustClearDelay(['rust'], lookup({ rust: 'failed' }))).toBe(0);
  });

  it('once actually cleared, a later off does not resurrect the chip', () => {
    // Simulates the store post-clear (`DiffView.tsx`'s effect having
    // already written `undefined` back, per the delay above).
    const cleared = undefined;
    expect(effectiveLspTrustState(cleared, lookup({ rust: 'off' }))).toBeUndefined();
  });

  it('WITHOUT clearing, a stale started entry would incorrectly survive an off after failed', () => {
    // The bug this fix closes: if nothing ever cleared the store, the raw
    // 'started' entry stays exactly as it was — `effectiveLspTrustState`
    // only special-cases "every covered language failed", not whatever
    // state comes after it, so a later 'off' would pass a stale 'started'
    // entry through unchanged, reviving "Starting rust-analyzer".
    const stale = started;
    expect(effectiveLspTrustState(stale, lookup({ rust: 'off' }))).toEqual(started);
  });
});

describe('lspTrustStatusOverride', () => {
  it('is null for undefined/posting/error, regardless of languageState', () => {
    expect(lspTrustStatusOverride([{ server: 'rust-analyzer', state: 'ready' }], undefined, 'en')).toBeNull();
    expect(
      lspTrustStatusOverride([{ server: 'rust-analyzer', state: 'off' }], { status: 'posting', languageIds: ['rust'] }, 'en'),
    ).toBeNull();
    expect(
      lspTrustStatusOverride(
        [{ server: 'rust-analyzer', state: 'untrusted' }],
        { status: 'error', languageIds: ['rust'], message: 'boom' },
        'en',
      ),
    ).toBeNull();
  });

  it('is null for no languages', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: [] };
    expect(lspTrustStatusOverride([], started, 'en')).toBeNull();
  });

  it('names the server as "Starting" while off/starting (or languageState unknown)', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust'] };
    expect(lspTrustStatusOverride([{ server: 'rust-analyzer', state: 'off' }], started, 'en')).toBe('Starting rust-analyzer');
    expect(lspTrustStatusOverride([{ server: 'rust-analyzer', state: 'starting' }], started, 'en')).toBe(
      'Starting rust-analyzer',
    );
  });

  it('names the server as "ready" once languageState is ready (review "c1")', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust'] };
    expect(lspTrustStatusOverride([{ server: 'rust-analyzer', state: 'ready' }], started, 'en')).toBe('rust-analyzer ready');
  });

  // -- Issue #245 stage 3: 2+ languages --------------------------------

  it('names both servers, joined, while both are still starting', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust', 'kotlin'] };
    expect(
      lspTrustStatusOverride(
        [
          { server: 'rust-analyzer', state: 'off' },
          { server: 'kotlin-lsp', state: 'starting' },
        ],
        started,
        'en',
      ),
    ).toBe('Starting rust-analyzer and kotlin-lsp');
  });

  it('names both servers as ready only once both are', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust', 'kotlin'] };
    expect(
      lspTrustStatusOverride(
        [
          { server: 'rust-analyzer', state: 'ready' },
          { server: 'kotlin-lsp', state: 'ready' },
        ],
        started,
        'en',
      ),
    ).toBe('rust-analyzer and kotlin-lsp ready');
  });

  // -- Issue #245 stage 3 review "m3": mixed ready/starting/failed --------

  it('names ONLY the still-starting server once a sibling is already ready', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust', 'kotlin'] };
    expect(
      lspTrustStatusOverride(
        [
          { server: 'rust-analyzer', state: 'ready' },
          { server: 'kotlin-lsp', state: 'starting' },
        ],
        started,
        'en',
      ),
    ).toBe('Starting kotlin-lsp');
  });

  it('names ONLY the ready server once a sibling has failed, not "Starting" for the failed one', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust', 'kotlin'] };
    expect(
      lspTrustStatusOverride(
        [
          { server: 'rust-analyzer', state: 'ready' },
          { server: 'kotlin-lsp', state: 'failed' },
        ],
        started,
        'en',
      ),
    ).toBe('rust-analyzer ready');
  });

  it('names ONLY the still-starting server when a sibling has already failed', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust', 'kotlin'] };
    expect(
      lspTrustStatusOverride(
        [
          { server: 'rust-analyzer', state: 'failed' },
          { server: 'kotlin-lsp', state: 'starting' },
        ],
        started,
        'en',
      ),
    ).toBe('Starting kotlin-lsp');
  });

  it('is null once every language has failed (nothing left to name in the heading)', () => {
    const started: LspTrustUiState = { status: 'started', languageIds: ['rust', 'kotlin'] };
    expect(
      lspTrustStatusOverride(
        [
          { server: 'rust-analyzer', state: 'failed' },
          { server: 'kotlin-lsp', state: 'failed' },
        ],
        started,
        'en',
      ),
    ).toBeNull();
  });
});

describe('runLspTrust', () => {
  beforeEach(resetLspTrust);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the X-Serpiff-Trust header, transitions posting -> started, and invalidates lsp/status on 204', async () => {
    let capturedInit: RequestInit | undefined;
    vi.stubGlobal('fetch', async (_path: string, init?: RequestInit) => {
      capturedInit = init;
      return new Response(null, { status: 204 });
    });
    const qc = new QueryClient();
    const SHA = 'a'.repeat(40);
    qc.setQueryData(keys.lspStatus(7), { enabled: true, languages: {} });
    qc.setQueryData(keys.commitLspStatus(7, SHA), { enabled: true, languages: {} });
    qc.setQueryData(keys.commitLspStatus(8, SHA), { enabled: true, languages: {} });
    qc.setQueryData(keys.lspStatus(8), { enabled: true, languages: {} });

    const running = runLspTrust(qc, 7, ['rust']);
    // Synchronously set before the fetch's own microtask resolves.
    expect(useAppStore.getState().lspTrust[7]).toEqual({ status: 'posting', languageIds: ['rust'] });

    await running;

    expect(useAppStore.getState().lspTrust[7]).toEqual({ status: 'started', languageIds: ['rust'] });
    // Trusting the session changes head's status and every commit's of that session, not another session's.
    expect(qc.getQueryState(keys.lspStatus(7))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.commitLspStatus(7, SHA))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.lspStatus(8))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.commitLspStatus(8, SHA))?.isInvalidated).toBe(false);
    expect(capturedInit?.headers).toMatchObject(TRUST_HEADER);
  });

  it('carries every languageId it was given through posting -> started (Issue #245 stage 3)', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 204 }));
    const qc = new QueryClient();

    await runLspTrust(qc, 7, ['rust', 'kotlin']);

    expect(useAppStore.getState().lspTrust[7]).toEqual({ status: 'started', languageIds: ['rust', 'kotlin'] });
  });

  it('transitions to error with the server message on an HTTP error', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response(JSON.stringify({ error: 'session not found' }), { status: 404 }),
    );
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    await runLspTrust(qc, 7, ['rust']);

    expect(useAppStore.getState().lspTrust[7]).toEqual({
      status: 'error',
      languageIds: ['rust'],
      message: 'session not found',
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('transitions to a distinct error when the request itself fails (network error, ApiError.status === 0)', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('network down');
    });
    const qc = new QueryClient();

    await runLspTrust(qc, 7, ['rust']);

    const state = useAppStore.getState().lspTrust[7];
    expect(state).toEqual({
      status: 'error',
      languageIds: ['rust'],
      message: '',
      lostConnection: true,
    });
    // The raw network error text must not leak through as if it were a
    // server-reported reason — same "don't blame the wrong layer" concern
    // `lib/lspInstall.ts`'s own equivalent test covers.
    expect(state?.status === 'error' && state.message).not.toContain('network down');
  });

  it('only touches the session it was called for', async () => {
    useAppStore.getState().setLspTrustState(1, { status: 'posting', languageIds: ['rust'] });
    vi.stubGlobal('fetch', async () => new Response(null, { status: 204 }));
    const qc = new QueryClient();

    await runLspTrust(qc, 2, ['rust']);

    expect(useAppStore.getState().lspTrust[2]).toEqual({ status: 'started', languageIds: ['rust'] });
    expect(useAppStore.getState().lspTrust[1]).toEqual({ status: 'posting', languageIds: ['rust'] });
  });
});
