// The display preferences kept in the app's DB (docs/design.md §102), against the real store.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { APP_PREF_KEYS } from './lib/appPrefs';
import { partializeAppState, prefKeysToHandOver, startAppPrefsSync, useAppStore, withAppPrefs } from './store';

const initial = useAppStore.getState();
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState(initial, true);
});

describe('partializeAppState and the display preferences', () => {
  it('keeps them in a browser and in a window with no row (null), and leaves them out when the app holds them as an object', () => {
    const state = useAppStore.getState();
    for (const key of APP_PREF_KEYS) expect(partializeAppState(state)).toHaveProperty(key);
    vi.stubGlobal('__SERPIFF_APP_PREFS__', {});
    for (const key of APP_PREF_KEYS) expect(partializeAppState(state)).not.toHaveProperty(key);
    expect(partializeAppState(state)).toHaveProperty('sidebarWidth');
    vi.stubGlobal('__SERPIFF_APP_PREFS__', null);
    expect(partializeAppState(state)).toHaveProperty('diffPalette');
  });
});

describe('withAppPrefs', () => {
  const stored = { diffPalette: 'pd', sidebarWidth: 300, hideViewed: true };

  it('is the stored value in a browser, or when the DB could not be read', () => {
    expect(withAppPrefs(stored, true)).toBe(stored);
    expect(withAppPrefs(stored, false)).toBe(stored);
  });

  it('takes the display preferences from an embedded object, not from localStorage', () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', { diffPalette: 'tritan', showWhitespace: true, themePreference: 'bogus', hideViewed: false });
    expect(withAppPrefs(stored, true)).toEqual({ sidebarWidth: 300, diffPalette: 'tritan', showWhitespace: true, hideViewed: false });
  });

  it('leaves localStorage the source at startup when there is no row (null)', () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', null);
    expect(withAppPrefs(stored, true)).toBe(stored);
    // ... but another window's write does not bring them in.
    expect(withAppPrefs(stored, false)).toEqual({ sidebarWidth: 300 });
  });

  it('reads the keys an embedded object lacks from localStorage, at startup only', () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', { diffPalette: 'tritan' });
    expect(withAppPrefs(stored, true)).toEqual({ sidebarWidth: 300, diffPalette: 'tritan', hideViewed: true });
    expect(withAppPrefs(stored, false)).toEqual({ sidebarWidth: 300 });
    expect(prefKeysToHandOver({ diffPalette: 'tritan' }, { diffPalette: 'pd', hideViewed: true, rendered: 'bad', sidebarWidth: 1 })).toEqual(['hideViewed']);
    expect(prefKeysToHandOver({}, null)).toEqual([]);
  });

  it('a rehydrate for another window leaves the display preferences alone', () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', { diffPalette: 'tritan' });
    expect(withAppPrefs(stored, false)).toEqual({ sidebarWidth: 300 });
  });
});

describe('startAppPrefsSync', () => {
  let save: ReturnType<typeof vi.fn<(patch: string) => Promise<unknown>>>;
  let load: ReturnType<typeof vi.fn<() => Promise<string | null>>>;
  let emit: (payload: unknown) => void;
  const listen = (handler: (payload: unknown) => void) => {
    emit = handler;
    return Promise.resolve(() => {});
  };
  let stop: () => void = () => {};

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    save = vi.fn(() => Promise.resolve('{}'));
    load = vi.fn(() => Promise.resolve(null));
  });
  afterEach(() => stop());

  const start = () => {
    stop = startAppPrefsSync({ save, load, listen });
  };

  it('does nothing when the DB could not be read (no embedded value)', async () => {
    start();
    useAppStore.getState().setDiffPalette('pd');
    await flush();
    expect(save).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it('hands nothing over in a window whose object has every key', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', Object.fromEntries(APP_PREF_KEYS.map((k) => [k, k === 'themePreference' || k === 'diffPalette' || k === 'diffLayout' ? 'system' : false])));
    start();
    await flush();
    expect(save).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('sends only the changed display preference, and nothing for other state', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', {});
    start();
    useAppStore.getState().setShowWhitespace(true);
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith('{"showWhitespace":true}');
    useAppStore.setState({ sidebarWidth: 310 });
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('takes in an event, validated (an unknown string is the default), and does not send it back', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', {});
    start();
    await flush();
    emit('{"diffPalette":"tritan","diffLayout":"unified","hideViewed":true,"unknown":1}');
    expect(useAppStore.getState().diffPalette).toBe('tritan');
    expect(useAppStore.getState().diffLayout).toBe('unified');
    expect(useAppStore.getState().hideViewed).toBe(true);
    emit('{"diffPalette":"nope","diffLayout":"x","themePreference":"x"}');
    expect(useAppStore.getState().diffPalette).toBe('default');
    expect(useAppStore.getState().diffLayout).toBe('split');
    expect(useAppStore.getState().themePreference).toBe('system');
    await flush();
    expect(save).not.toHaveBeenCalled();
  });

  it('takes in what load_app_prefs returns, when it differs', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', {});
    load.mockResolvedValue('{"showDiffSigns":false}');
    start();
    await flush();
    expect(useAppStore.getState().showDiffSigns).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it('drops the load answer when an event came before it', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', {});
    let answer: (text: string | null) => void = () => {};
    load.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    start();
    await flush();
    emit('{"showDiffSigns":true}');
    answer('{"showDiffSigns":false}'); // older than the event
    await flush();
    expect(useAppStore.getState().showDiffSigns).toBe(true);
  });

  it('calls load only after the listener is registered', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', {});
    let registered: () => void = () => {};
    stop = startAppPrefsSync({
      save,
      load,
      listen: () => new Promise((resolve) => (registered = () => resolve(() => {}))),
    });
    await flush();
    expect(load).not.toHaveBeenCalled();
    registered();
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('does not revert an unsaved change with an event before its own report', async () => {
    vi.stubGlobal('__SERPIFF_APP_PREFS__', {});
    let finish: (whole: string) => void = () => {};
    save.mockImplementationOnce(() => new Promise((resolve) => (finish = (whole) => resolve(whole))));
    start();
    await flush();
    useAppStore.getState().setHideViewed(true); // in flight
    emit('{"hideViewed":false}'); // another window's write from before ours
    expect(useAppStore.getState().hideViewed).toBe(true);
    finish('{"hideViewed":true}');
    await flush();
    // Its own report has not arrived: the older one is dropped, and the own one follows.
    expect(useAppStore.getState().hideViewed).toBe(true);
    emit('{"hideViewed":true}');
    expect(useAppStore.getState().hideViewed).toBe(true);
  });
});
