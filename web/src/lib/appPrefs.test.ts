import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { APP_PREF_KEYS, createAppPrefsSync, parsePrefsText, pickPrefs, readEmbeddedPrefs, usesAppPrefs, type AppPrefs } from './appPrefs';

afterEach(() => vi.unstubAllGlobals());

describe('the embedded value', () => {
  it('tells an object, null and nothing apart', () => {
    expect(readEmbeddedPrefs()).toBeUndefined();
    expect(usesAppPrefs()).toBe(false);
    vi.stubGlobal('__SERPIFF_APP_PREFS__', null);
    expect(readEmbeddedPrefs()).toBeNull();
    expect(usesAppPrefs()).toBe(false);
    vi.stubGlobal('__SERPIFF_APP_PREFS__', { diffPalette: 'pd' });
    expect(readEmbeddedPrefs()).toEqual({ diffPalette: 'pd' });
    expect(usesAppPrefs()).toBe(true);
    vi.stubGlobal('__SERPIFF_APP_PREFS__', 'x');
    expect(readEmbeddedPrefs()).toBeUndefined();
  });

  it('keeps the nine keys of §102', () => {
    expect(APP_PREF_KEYS).toHaveLength(9);
  });

  it('picks only known keys with the right types', () => {
    expect(
      pickPrefs({ diffPalette: 'pd', showDiffSigns: 'yes', hideViewed: true, themePreference: 'neon', other: 1, rendered: false, diffLayout: 3 }),
    ).toEqual({ diffPalette: 'pd', hideViewed: true, rendered: false });
  });

  it('parses the text the app sends', () => {
    expect(parsePrefsText('{"a":1}')).toEqual({ a: 1 });
    for (const bad of ['[]', 'null', '3', 'nope', 42, null]) expect(parsePrefsText(bad)).toBeNull();
  });
});

describe('createAppPrefsSync', () => {
  let resolvers: { patch: string; ok: (whole?: string) => void; fail: (e: Error) => void }[];
  let applied: AppPrefs[];
  let warn: ReturnType<typeof vi.fn<(message: string, error: unknown) => void>>;
  const save = (patch: string) =>
    new Promise<string>((resolve, reject) => {
      resolvers.push({ patch, ok: (whole = '{}') => resolve(whole), fail: reject });
    });
  const make = () => createAppPrefsSync({ save, apply: (v) => applied.push(v), warn });
  const flush = () => new Promise<void>((r) => setTimeout(r, 0));

  beforeEach(() => {
    resolvers = [];
    applied = [];
    warn = vi.fn();
  });

  it('sends one save at a time, carrying the keys changed meanwhile', async () => {
    const sync = make();
    sync.queue({ hideViewed: true });
    sync.queue({ rendered: false });
    sync.queue({ hideViewed: false });
    expect(resolvers.map((r) => r.patch)).toEqual(['{"hideViewed":true}']);
    resolvers[0].ok();
    await flush();
    expect(resolvers.map((r) => r.patch)).toEqual(['{"hideViewed":true}', '{"rendered":false,"hideViewed":false}']);
    resolvers[1].ok();
    await flush();
    expect(sync.hasUnsaved('hideViewed')).toBe(false);
  });

  it('keeps the keys after a failure, warns, stops, and sends them with the next change', async () => {
    const sync = make();
    sync.queue({ diffPalette: 'pd' });
    resolvers[0].fail(new Error('refused'));
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(resolvers).toHaveLength(1); // no automatic retry
    expect(sync.hasUnsaved('diffPalette')).toBe(true);
    sync.queue({ rendered: true });
    expect(resolvers[1].patch).toBe('{"diffPalette":"pd","rendered":true}');
    resolvers[1].ok();
    await flush();
    // The chain is not stuck: a later change goes out.
    sync.queue({ rendered: false });
    expect(resolvers[2].patch).toBe('{"rendered":false}');
  });

  it('sends the unsaved keys once more when a change came during the failed save', async () => {
    const sync = make();
    sync.queue({ hideViewed: true });
    sync.queue({ hideViewed: false });
    sync.queue({ rendered: true });
    resolvers[0].fail(new Error('x'));
    await flush();
    expect(resolvers[1].patch).toBe('{"hideViewed":false,"rendered":true}');
    // That one fails with nothing new meanwhile: it stops.
    resolvers[1].fail(new Error('y'));
    await flush();
    expect(resolvers).toHaveLength(2);
    expect(sync.hasUnsaved('rendered')).toBe(true);
  });

  it('takes in keys without an unsaved change and keeps those with one', () => {
    const sync = make();
    sync.receive('{"diffPalette":"tritan","hideViewed":true}');
    expect(applied).toEqual([{ diffPalette: 'tritan', hideViewed: true }]);
    sync.queue({ hideViewed: false }); // in flight
    sync.queue({ rendered: true }); // waiting
    sync.receive('{"diffPalette":"pd","hideViewed":true,"rendered":false}');
    expect(applied[1]).toEqual({ diffPalette: 'pd' });
  });

  it('applies the reports after its own once the save returned, and not the ones before it', async () => {
    const sync = make();
    sync.queue({ hideViewed: true });
    sync.receive('{"hideViewed":false}'); // older: another window, before our write
    sync.receive('{"hideViewed":true}'); // our own report (equals what the save returns)
    sync.receive('{"hideViewed":false}'); // another window, after ours
    expect(applied).toEqual([]);
    resolvers[0].ok('{"hideViewed":true}');
    await flush();
    expect(applied).toEqual([{ hideViewed: false }]);
  });

  it('takes the last report equal to the returned whole as its own', async () => {
    const sync = make();
    sync.queue({ hideViewed: true });
    sync.receive('{"hideViewed":true}'); // another window's identical whole, before our write
    sync.receive('{"hideViewed":false}'); // another window, before our write
    sync.receive('{"hideViewed":true}'); // our own report
    resolvers[0].ok('{"hideViewed":true}');
    await flush();
    expect(applied).toEqual([]);
  });

  it('drops the held reports when its own has not arrived yet', async () => {
    const sync = make();
    sync.queue({ hideViewed: true });
    sync.receive('{"hideViewed":false}'); // older than our write
    resolvers[0].ok('{"hideViewed":true}');
    await flush();
    expect(applied).toEqual([]);
    // Its own report comes after: applied as the free key it is now.
    sync.receive('{"hideViewed":true}');
    expect(applied).toEqual([{ hideViewed: true }]);
  });

  it('does not apply a later report over a newer change', async () => {
    const sync = make();
    sync.queue({ hideViewed: true });
    sync.receive('{"hideViewed":true}');
    sync.receive('{"hideViewed":false}');
    sync.queue({ hideViewed: true });
    resolvers[0].ok('{"hideViewed":true}');
    await flush();
    expect(applied).toEqual([]);
    expect(resolvers[1].patch).toBe('{"hideViewed":true}');
  });

  it('holds saves until released, sending what collected', async () => {
    const sync = make();
    sync.hold();
    sync.queue({ rendered: true });
    sync.queue({ diffPalette: 'pd' });
    await flush();
    expect(resolvers).toHaveLength(0);
    sync.release();
    expect(resolvers.map((r) => r.patch)).toEqual(['{"rendered":true,"diffPalette":"pd"}']);
  });

  it('never saves after off()', async () => {
    const sync = make();
    sync.hold();
    sync.queue({ rendered: true });
    sync.off();
    sync.release();
    sync.queue({ rendered: false });
    await flush();
    expect(resolvers).toHaveLength(0);
  });
});
