import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { keys, useLanguage } from '../api/queries';
import { LAST_LANGUAGE_KEY } from '../lib/pwa';
import { isApp } from '../lib/tauri';
import { useAppStore } from '../store';

/** The window event the app dispatches when the UI language changes (crates/app, docs/design.md
 * §44 「言語の決め方」): for the screens with no SSE connection (before the agreement, no session open). */
export const LANGUAGE_UPDATED_EVENT = 'serpiff:language-updated';

/** Copies the server's `language` (`GET /api/language`) into the store, where `useT` reads it
 * (docs/design.md §44). Mounted once, above `ConsentGate`: the endpoint answers before the
 * agreement too, and the gate keeps its query when it drops the others. Reads it again on
 * {@link LANGUAGE_UPDATED_EVENT} (the SSE `settings_updated` and `open`, and the window focus, do it
 * elsewhere). While there is no answer, and when a read fails, the language stays as it was (`en` at
 * first). Also puts the store's language in `<html lang>` (`index.html` says `en`) whenever it
 * changes, so the page's language follows what is shown, and keeps it in `localStorage` for the offline page. Renders nothing. */
export function LanguageBridge() {
  const qc = useQueryClient();
  const language = useLanguage().data?.language;
  const setLanguage = useAppStore((s) => s.setLanguage);
  useEffect(() => {
    if (language !== undefined) setLanguage(language);
  }, [language, setLanguage]);
  const shown = useAppStore((s) => s.language);
  useEffect(() => {
    document.documentElement.lang = shown;
  }, [shown]);
  // For `offline.html`, which cannot ask the server (docs/design.md §90). Only what the server said: not the `en` the
  // store starts with, which would make the offline page English until the first answer.
  useEffect(() => {
    // Not in the app: it has no offline page, and its `serpiff-` keys are what docs/design.md §64 carries over.
    if (language === undefined || isApp()) return;
    try {
      localStorage.setItem(LAST_LANGUAGE_KEY, language);
    } catch {
      // Storage may be blocked; the offline page falls back to the browser's language.
    }
  }, [language]);
  useEffect(() => {
    const onEvent = () => void qc.invalidateQueries({ queryKey: keys.language() });
    window.addEventListener(LANGUAGE_UPDATED_EVENT, onEvent);
    return () => window.removeEventListener(LANGUAGE_UPDATED_EVENT, onEvent);
  }, [qc]);
  return null;
}
