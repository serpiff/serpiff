// Re-reads what a module keeps in memory when another window writes the same localStorage key
// (docs/design.md §89 "localStorage の共有"). The app opens a second window on the same origin, so a write in one
// reaches the other as a `storage` event (never to the window that wrote). `serpiff-ui-state`, the chat drafts and the
// small sets and choices kept in module variables use this; what is read from localStorage on every use does not need it.

/**
 * Calls `onChange` when another window changed one of `keys`, or cleared localStorage (`key === null`: every key may have
 * changed, so it is called for any `keys`). Only localStorage's events count (not sessionStorage's). Returns a function
 * that stops it; it does nothing where there is no `window` (the tests under `node`).
 */
export function subscribeStorageKeys(keys: readonly string[], onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (e: StorageEvent) => {
    if (e.storageArea !== null && e.storageArea !== safeLocalStorage()) return;
    if (e.key === null || keys.includes(e.key)) onChange();
  };
  window.addEventListener('storage', listener);
  return () => window.removeEventListener('storage', listener);
}

function safeLocalStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}
