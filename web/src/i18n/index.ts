// `useT()` and `translate` (docs/design.md §44 "辞書"): the language is the
// store's `language`, which `LanguageBridge` copies from the server's
// `language` (`GET /api/language`); `en` until then, and in tests (the store's
// initial state), so the existing tests that compare English texts stay as they are.
import { useMemo } from 'react';

import { useAppStore } from '../store';
import { translator } from './translate';
import type { T } from './translate';

export { translate, translator } from './translate';
export type { Lang, Params, T } from './translate';

export function useT(): T {
  const lang = useAppStore((s) => s.language);
  return useMemo(() => translator(lang), [lang]);
}

/** `translator` for the store's current language, read when called: for an event handler or a
 * callback that is not rendered (a toast raised from a click), where `useT()` cannot be used. */
export function currentT(): T {
  return translator(useAppStore.getState().language);
}
