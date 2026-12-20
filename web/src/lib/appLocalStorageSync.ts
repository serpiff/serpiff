// Hands the app's `serpiff-` localStorage keys to the app so they survive a restart
// (docs/design.md §64 "保存"). The app's origin changes with its port on every launch, so WebKit's
// localStorage starts empty; the app keeps a copy in the DB and writes it back before the page runs.

/** Prefix of every localStorage key the app owns (the app checks the same prefix). */
export const KEY_PREFIX = 'serpiff-';
/** Largest JSON (in bytes) handed over; the app refuses more (`MAX_JSON_LEN` in the core crate). */
export const MAX_JSON_BYTES = 1024 * 1024;
/** How often the keys are compared with what was last handed over. */
export const SYNC_INTERVAL_MS = 1000;

interface ReadableStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
}

interface PageHideTarget {
  addEventListener(type: 'pagehide', listener: () => void): void;
  removeEventListener(type: 'pagehide', listener: () => void): void;
}

export interface AppLocalStorageSyncDeps {
  storage: ReadableStorage;
  /** Hands the JSON to the app (`saveLocalStorage`); rejects when the app refuses or the call fails. */
  send: (entries: string) => Promise<void>;
  target: PageHideTarget;
}

/** Replaces each unpaired surrogate with U+FFFD (what `String.prototype.toWellFormed` does). */
export function toWellFormed(value: string): string {
  const native = (value as { toWellFormed?: () => string }).toWellFormed;
  return typeof native === 'function' ? native.call(value) : replaceUnpairedSurrogates(value);
}

/** The fallback of `toWellFormed` for engines without the native method (exported for its test). */
export function replaceUnpairedSurrogates(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i++;
      } else out += '�';
    } else if (c >= 0xdc00 && c <= 0xdfff) out += '�';
    else out += value[i];
  }
  return out;
}

/**
 * The `serpiff-` entries as a JSON object, keys in order (so the same content is the same string).
 * Unpaired surrogates are replaced in the copy only (the app's JSON parser rejects them, which would
 * lose every key). `null` when the storage cannot be read.
 */
export function collectEntries(storage: ReadableStorage): string | null {
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key !== null && key.startsWith(KEY_PREFIX)) keys.push(key);
    }
    keys.sort();
    const entries: Record<string, string> = {};
    for (const key of keys) {
      const value = storage.getItem(key);
      if (value !== null) entries[toWellFormed(key)] = toWellFormed(value);
    }
    return JSON.stringify(entries);
  } catch {
    return null;
  }
}

/**
 * Starts the sync: every second and on `pagehide`, sends the entries when they differ from the last
 * successful send. One send at a time; changes during a send are sent afterwards (only the latest).
 * `pagehide` does not wait for a send in flight: it sends the latest at once (the app handles the
 * commands in the order they arrive, and the last one wins), and `send` must start the call
 * synchronously then (see `saveLocalStorage`). Returns a function that stops it.
 */
export function startAppLocalStorageSync(deps: AppLocalStorageSyncDeps): () => void {
  const { storage, send, target } = deps;

  let stopped = false;
  let lastSent: string | null = null;
  let inFlight = false;
  let pending: string | null = null;
  let oversizedJson: string | null = null;
  let oversizeWarned = false;
  let failed: string | null = null;
  let seq = 0;

  /** Whether `json` may be sent; logs once from going over the limit until coming back under. */
  function withinLimit(json: string): boolean {
    if (json === oversizedJson) return false;
    if (new TextEncoder().encode(json).length > MAX_JSON_BYTES) {
      oversizedJson = json;
      if (!oversizeWarned) {
        oversizeWarned = true;
        console.warn('the app state in localStorage is over 1 MiB; it is not kept across restarts');
      }
      return false;
    }
    oversizedJson = null;
    oversizeWarned = false;
    return true;
  }

  function start(json: string): Promise<void> {
    const mine = ++seq;
    let call: Promise<void>;
    try {
      call = send(json);
    } catch (err) {
      call = Promise.reject(err);
    }
    return call.then(
      () => {
        // An older send finishing after a newer one must not move `lastSent` back.
        if (mine === seq) {
          lastSent = json;
          failed = null;
        }
      },
      (err: unknown) => {
        if (failed !== json) {
          failed = json;
          console.warn('keeping the app state across restarts failed', err);
        }
      },
    );
  }

  function submit(json: string): void {
    if (stopped || json === lastSent) return;
    if (inFlight) {
      pending = json;
      return;
    }
    if (!withinLimit(json)) return;
    inFlight = true;
    void start(json).finally(() => {
      inFlight = false;
      const next = pending;
      pending = null;
      // A failed send is tried again by the next tick, not at once; a different content is sent now.
      if (next !== null && next !== failed) submit(next);
    });
  }

  function tick(): void {
    if (stopped) return;
    const json = collectEntries(storage);
    if (json !== null) submit(json);
  }

  function onPageHide(): void {
    if (stopped) return;
    const json = collectEntries(storage);
    if (json === null || json === lastSent || !withinLimit(json)) return;
    // Whatever waits for the end of a send in flight is older than this.
    pending = null;
    void start(json);
  }

  const timer = setInterval(tick, SYNC_INTERVAL_MS);
  target.addEventListener('pagehide', onPageHide);
  return () => {
    stopped = true;
    clearInterval(timer);
    target.removeEventListener('pagehide', onPageHide);
  };
}
