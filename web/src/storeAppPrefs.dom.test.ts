// @vitest-environment happy-dom
//
// The display preferences against a store that really persists to localStorage (docs/design.md §102, §89): a rehydrate for the
// other window's write must not touch the nine keys, and the app does not write them to `serpiff-ui-state`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

async function loadStore() {
  vi.resetModules();
  return import('./store');
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const stored = (state: Record<string, unknown>) => JSON.stringify({ state, version: 16 });

describe('the display preferences with the app holding them', () => {
  it('starts from the embedded object, not from serpiff-ui-state', async () => {
    localStorage.setItem('serpiff-ui-state', stored({ diffPalette: 'pd', sidebarWidth: 321 }));
    vi.stubGlobal('__SERPIFF_APP_PREFS__', { diffPalette: 'tritan' });
    const { useAppStore } = await loadStore();
    expect(useAppStore.getState().diffPalette).toBe('tritan');
    expect(useAppStore.getState().sidebarWidth).toBe(321);
  });

  it('starts from serpiff-ui-state when there is no row (null)', async () => {
    localStorage.setItem('serpiff-ui-state', stored({ diffPalette: 'pd' }));
    vi.stubGlobal('__SERPIFF_APP_PREFS__', null);
    const { useAppStore } = await loadStore();
    expect(useAppStore.getState().diffPalette).toBe('pd');
  });

  it('does not write the nine keys to serpiff-ui-state', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', {});
    const { useAppStore } = await loadStore();
    useAppStore.getState().setDiffPalette('pd');
    useAppStore.setState({ sidebarWidth: 333 });
    const written = JSON.parse(localStorage.getItem('serpiff-ui-state') ?? '{}') as { state?: Record<string, unknown> };
    expect(written.state?.sidebarWidth).toBe(333);
    expect(written.state).not.toHaveProperty('diffPalette');
    expect(written.state).not.toHaveProperty('hideViewed');
  });

  it('a window with no row (null) still writes them to serpiff-ui-state', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', null);
    const { useAppStore } = await loadStore();
    useAppStore.getState().setDiffPalette('pd');
    const written = JSON.parse(localStorage.getItem('serpiff-ui-state') ?? '{}') as { state?: Record<string, unknown> };
    expect(written.state?.diffPalette).toBe('pd');
  });

  it('uses localStorage for the keys an embedded object lacks', async () => {
    localStorage.setItem('serpiff-ui-state', stored({ diffPalette: 'pd', hideViewed: true }));
    vi.stubGlobal('__SERPIFF_APP_PREFS__', { diffPalette: 'tritan' });
    const { useAppStore } = await loadStore();
    expect(useAppStore.getState().diffPalette).toBe('tritan');
    expect(useAppStore.getState().hideViewed).toBe(true);
  });

  it('a rehydrate for the other window does not overwrite them', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', { diffPalette: 'tritan', hideViewed: true });
    const { useAppStore, rehydrateFromOtherWindow } = await loadStore();
    // The other window (an older build, or the stored backup) left other values in the shared key.
    localStorage.setItem('serpiff-ui-state', stored({ diffPalette: 'pd', hideViewed: false, showWhitespace: true, sidebarWidth: 345 }));
    rehydrateFromOtherWindow();
    expect(useAppStore.getState().sidebarWidth).toBe(345); // other keys still follow
    expect(useAppStore.getState().diffPalette).toBe('tritan');
    expect(useAppStore.getState().hideViewed).toBe(true);
    expect(useAppStore.getState().showWhitespace).toBe(false);
  });

  it('in a browser (nothing embedded) a rehydrate takes them in as before', async () => {
    const { useAppStore, rehydrateFromOtherWindow } = await loadStore();
    localStorage.setItem('serpiff-ui-state', stored({ diffPalette: 'pd' }));
    rehydrateFromOtherWindow();
    expect(useAppStore.getState().diffPalette).toBe('pd');
  });
});

describe('the hand-over of display preferences the row lacks (§102 「引き継ぎ」)', () => {
  const flush = () => new Promise<void>((r) => setTimeout(r, 0));
  let save: ReturnType<typeof vi.fn<(patch: string) => Promise<unknown>>>;
  const listen = () => Promise.resolve(() => {});

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    save = vi.fn(() => Promise.resolve('{}'));
  });

  it('a null window hands all nine keys over only when load still says no row, after the answer', async () => {
    localStorage.setItem('serpiff-ui-state', stored({ diffPalette: 'pd', rendered: false }));
    vi.stubGlobal('__SERPIFF_APP_PREFS__', null);
    const { startAppPrefsSync } = await loadStore();
    let answer: (text: string | null) => void = () => {};
    const stop = startAppPrefsSync({ save, load: () => new Promise((resolve) => (answer = resolve)), listen });
    await flush();
    expect(save).not.toHaveBeenCalled();
    answer(null);
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(save.mock.calls[0][0]) as Record<string, unknown>;
    expect(Object.keys(sent)).toHaveLength(9);
    expect(sent.diffPalette).toBe('pd');
    stop();
  });

  it('a null window takes a row in and hands nothing over (a reload after the hand-over)', async () => {
    localStorage.setItem('serpiff-ui-state', stored({ diffPalette: 'pd' }));
    vi.stubGlobal('__SERPIFF_APP_PREFS__', null);
    const { startAppPrefsSync, useAppStore } = await loadStore();
    const stop = startAppPrefsSync({ save, load: () => Promise.resolve('{"diffPalette":"tritan","hideViewed":true}'), listen });
    await flush();
    // The keys the row lacks are handed over; the ones it has are taken in.
    expect(useAppStore.getState().diffPalette).toBe('tritan');
    const sent = save.mock.calls.map((c) => JSON.parse(c[0]) as Record<string, unknown>);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('diffPalette');
    expect(sent[0]).not.toHaveProperty('hideViewed');
    stop();
  });

  it('a null window with a failing load never saves', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', null);
    const { startAppPrefsSync, useAppStore } = await loadStore();
    const stop = startAppPrefsSync({ save, load: () => Promise.reject(new Error('x')), listen });
    await flush();
    useAppStore.getState().setHideViewed(true);
    await flush();
    expect(save).not.toHaveBeenCalled();
    stop();
  });

  it('an object window with a failing load hands nothing over but keeps saving changes', async () => {
    localStorage.setItem('serpiff-ui-state', stored({ hideViewed: true }));
    vi.stubGlobal('__SERPIFF_APP_PREFS__', { diffPalette: 'pd' });
    const { startAppPrefsSync, useAppStore } = await loadStore();
    const stop = startAppPrefsSync({ save, load: () => Promise.reject(new Error('x')), listen });
    await flush();
    expect(save).not.toHaveBeenCalled();
    useAppStore.getState().setShowWhitespace(true);
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith('{"showWhitespace":true}');
    stop();
  });

  it('K missing from the row: handed over once, changed, then a reload with the old embedded value does not save it again', async () => {
    const embeddedObject = { diffPalette: 'pd' };
    // 1. First launch of this window: K (hideViewed) is only in localStorage.
    localStorage.setItem('serpiff-ui-state', stored({ hideViewed: true }));
    vi.stubGlobal('__SERPIFF_APP_PREFS__', embeddedObject);
    let mod = await loadStore();
    let stop = startAppPrefsSync2(mod, () => Promise.resolve('{"diffPalette":"pd"}'));
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith('{"hideViewed":true}');
    stop();
    // 2. The user changes K; the app's row now has the changed value.
    // 3. Reload (⌘R): the embedded value is still the old one, localStorage still holds the old K.
    save.mockClear();
    mod = await loadStore();
    stop = startAppPrefsSync2(mod, () => Promise.resolve('{"diffPalette":"pd","hideViewed":false}'));
    await flush();
    expect(save).not.toHaveBeenCalled();
    expect(mod.useAppStore.getState().hideViewed).toBe(false);
    stop();
  });

  function startAppPrefsSync2(mod: Awaited<ReturnType<typeof loadStore>>, load: () => Promise<string | null>) {
    return mod.startAppPrefsSync({ save, load, listen });
  }

  it('saves nothing for a lacking key that localStorage does not have either', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', { diffPalette: 'pd' });
    const { startAppPrefsSync } = await loadStore();
    const stop = startAppPrefsSync({ save, load: () => Promise.resolve('{"diffPalette":"pd"}'), listen });
    await flush();
    // Nothing in localStorage: every lacking key is the default and is not handed over.
    expect(save).not.toHaveBeenCalled();
    stop();
  });

  it('two null windows: a localStorage write by one does not change the other\'s display preferences', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', null);
    localStorage.setItem('serpiff-ui-state', stored({ diffPalette: 'pd' }));
    const { useAppStore, rehydrateFromOtherWindow } = await loadStore();
    expect(useAppStore.getState().diffPalette).toBe('pd');
    // The other window writes its own display preference into the shared key.
    localStorage.setItem('serpiff-ui-state', stored({ diffPalette: 'tritan', hideViewed: true, sidebarWidth: 350 }));
    rehydrateFromOtherWindow();
    expect(useAppStore.getState().sidebarWidth).toBe(350);
    expect(useAppStore.getState().diffPalette).toBe('pd');
    expect(useAppStore.getState().hideViewed).toBe(false);
  });
});
