// The app's display preferences, kept straight in the app's DB instead of in the localStorage
// backup of §64 (docs/design.md §102). The app embeds the saved object into each window as
// `window.__SERPIFF_APP_PREFS__` (an object, `null` for "no row yet", or missing when the DB could
// not be read), takes `save_app_prefs` patches, and tells every window about a saved change with
// the `app-prefs-changed` event. This module is the window's side of that, without the store: the
// store (`store.ts`) wires it to its state.

/** The keys of `AppState` that are display preferences (§102 「対象」). Add a key here only. */
export const APP_PREF_KEYS = [
  'themePreference',
  'diffPalette',
  'showDiffSigns',
  'showWhitespace',
  'diffLayout',
  'hideViewed',
  'rendered',
  'svgRendered',
  'chatCmdEnterToSend',
] as const;
export type AppPrefKey = (typeof APP_PREF_KEYS)[number];
export type AppPrefs = Partial<Record<AppPrefKey, unknown>>;

const BOOLEAN_KEYS: ReadonlySet<string> = new Set(['showDiffSigns', 'showWhitespace', 'hideViewed', 'rendered', 'svgRendered', 'chatCmdEnterToSend']);

/**
 * The embedded value: the saved object, `null` (no row yet: read from localStorage and hand over once),
 * or `undefined` (not embedded, or the DB could not be read: localStorage is used and nothing is saved).
 * Anything that is neither an object nor `null` is `undefined`.
 */
export function readEmbeddedPrefs(): Record<string, unknown> | null | undefined {
  const value = (globalThis as { __SERPIFF_APP_PREFS__?: unknown }).__SERPIFF_APP_PREFS__;
  if (value === null) return null;
  if (typeof value === 'object' && value !== undefined && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

/** Whether this window keeps its display preferences in the app's DB and not in `serpiff-ui-state`: the embedded value is an object (§102 「保存」). */
export function usesAppPrefs(): boolean {
  const embedded = readEmbeddedPrefs();
  return embedded !== undefined && embedded !== null;
}

/**
 * The display preferences in `values` that are usable: a known key whose value has the right type.
 * The rest (an unknown key, a wrong type) is left out, so the store's default stands. The finer
 * validation (an unknown palette name) is `mergeAppState`'s.
 */
export function pickPrefs(values: Record<string, unknown>): AppPrefs {
  const out: AppPrefs = {};
  for (const key of APP_PREF_KEYS) {
    if (!Object.hasOwn(values, key)) continue;
    const v = values[key];
    if (BOOLEAN_KEYS.has(key) ? typeof v === 'boolean' : typeof v === 'string') out[key] = v;
  }
  if (out.themePreference !== undefined && !['system', 'light', 'dark'].includes(out.themePreference as string)) delete out.themePreference;
  return out;
}

/** The saved object from the text the app sends (`app-prefs-changed`, `load_app_prefs`), or `null` when it is not one. */
export function parsePrefsText(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface AppPrefsSyncDeps {
  /** `save_app_prefs`: resolves to the saved whole (unused here), rejects when the app refuses or the call fails. */
  save: (patch: string) => Promise<unknown>;
  /** Puts values into the store (without sending them back). */
  apply: (values: AppPrefs) => void;
  warn?: (message: string, error: unknown) => void;
}

export interface AppPrefsSync {
  /** A change this window made: the keys and their values. Sent in order, one `save_app_prefs` at a time (not while held or off). */
  queue(patch: AppPrefs): void;
  /**
   * What the app reports (an event or `load_app_prefs`): the saved whole as the app's JSON text. Keys this window has not saved
   * yet are kept. While a save is in flight the report is held in the order it came (see `createAppPrefsSync`).
   */
  receive(text: string): void;
  /** Starts holding saves (changes still collect); for a window that must not save before it has asked the app (§102 「引き継ぎ」). */
  hold(): void;
  /** Ends `hold`: what collected is sent. */
  release(): void;
  /** Never saves again from this window and forgets what was waiting (the app could not be asked). */
  off(): void;
  /** Whether a key has a change not yet saved (waiting or in flight). */
  hasUnsaved(key: AppPrefKey): boolean;
}

/**
 * The window's saving and taking in (§102 「書き方」「2 つのウィンドウ」).
 *
 * - Saves go one at a time: the next is sent after the previous one returned (commands may not run in
 *   the order they were sent), and carries every key not saved yet. A failure is warned about and the
 *   keys stay unsaved. If a change came while the failed save was in flight, the unsaved keys are sent
 *   once more with it; otherwise it stops, and the next change sends them (no chain of retries). A
 *   failure never stops later saves.
 * - What comes in does not overwrite a key with an unsaved change (waiting or in flight): this window's
 *   value is newer than the app's, and it reaches the app with the save. Reports that arrive while a save
 *   is in flight are held, as text, in the order they arrived. The app sends the report of a save from
 *   inside its serialized write, so the report equal to what the save returned is this window's own, and
 *   the ones after it are later writes: when the save returned, those are applied (to the keys that were
 *   in the save, unless changed again meanwhile). When no held report equals the returned whole, the own
 *   report has not arrived yet; the held ones are older than it and are dropped (it follows, and carries
 *   everything).
 */
export function createAppPrefsSync(deps: AppPrefsSyncDeps): AppPrefsSync {
  const warn = deps.warn ?? ((message, error) => console.warn(message, error));
  let waiting: AppPrefs = {};
  let flying: AppPrefs | null = null;
  /** The reports that arrived while `flying` was set, in order. */
  let held: string[] = [];
  let running = false;
  let holding = false;
  let disabled = false;

  function hasUnsaved(key: AppPrefKey): boolean {
    return Object.hasOwn(waiting, key) || (flying !== null && Object.hasOwn(flying, key));
  }

  /** Applies the reports after this window's own, to the keys of `sending` that are not unsaved again. */
  function applyLaterReports(sending: AppPrefs, returned: unknown, reports: string[]): void {
    const own = typeof returned === 'string' ? reports.lastIndexOf(returned) : -1;
    if (own < 0) return;
    const settled: AppPrefs = {};
    for (const text of reports.slice(own + 1)) {
      const picked = pickPrefs(parsePrefsText(text) ?? {});
      for (const key of APP_PREF_KEYS) if (Object.hasOwn(sending, key) && Object.hasOwn(picked, key)) settled[key] = picked[key];
    }
    for (const key of APP_PREF_KEYS) if (hasUnsaved(key)) delete settled[key];
    if (Object.keys(settled).length > 0) deps.apply(settled);
  }

  async function pump(): Promise<void> {
    if (running || holding || disabled) return;
    running = true;
    try {
      while (!disabled && !holding && Object.keys(waiting).length > 0) {
        const sending = waiting;
        waiting = {};
        flying = sending;
        held = [];
        let returned: unknown;
        let ok = false;
        try {
          returned = await deps.save(JSON.stringify(sending));
          ok = true;
        } catch (err) {
          warn('saving the display preferences failed', err);
        }
        flying = null;
        const reports = held;
        held = [];
        if (ok) {
          applyLaterReports(sending, returned, reports);
        } else {
          // The unsaved keys go back to waiting, under what was changed since; a change made during the
          // failed save is the reason to try once more now, otherwise the next change does.
          const changedMeanwhile = Object.keys(waiting).length > 0;
          waiting = { ...sending, ...waiting };
          if (!changedMeanwhile) return;
        }
      }
    } finally {
      running = false;
    }
  }

  return {
    queue(patch) {
      if (disabled) return;
      waiting = { ...waiting, ...patch };
      void pump();
    },
    receive(text) {
      const incoming = pickPrefs(parsePrefsText(text) ?? {});
      const free: AppPrefs = {};
      for (const key of APP_PREF_KEYS) {
        if (Object.hasOwn(incoming, key) && !hasUnsaved(key)) free[key] = incoming[key];
      }
      if (flying !== null) held.push(text);
      if (Object.keys(free).length > 0) deps.apply(free);
    },
    hold() {
      holding = true;
    },
    release() {
      holding = false;
      void pump();
    },
    off() {
      disabled = true;
      waiting = {};
    },
    hasUnsaved,
  };
}
