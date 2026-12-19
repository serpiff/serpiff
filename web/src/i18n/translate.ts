// `translate` and `translator` (docs/design.md §44 "辞書"), without React or the store: the
// build-time pages (`licenses/model.ts`, read by `vite-plugin-licenses.ts` in Node) use them
// too, so `index.ts` (the hooks) re-exports from here.
import { en } from './en.ts';
import type { Dict, Key } from './en.ts';
import { ja } from './ja.ts';

export type Lang = 'en' | 'ja';

const DICTS: Record<Lang, Dict> = { en, ja };

export type Params = Record<string, string | number>;

/** Look `key` up in `lang`'s dictionary (an unknown `lang` is `en`) and replace each `{name}`
 * with `params.name`. A placeholder without a param is left as written. */
export function translate(lang: string, key: Key, params?: Params): string {
  const text = (lang === 'ja' ? DICTS.ja : DICTS.en)[key];
  if (params === undefined) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in params ? String(params[name]) : whole));
}

/** What `useT()` returns; a pure function that needs words takes one of these. */
export type T = (key: Key, params?: Params) => string;

/** `translate` with the language fixed. */
export function translator(lang: string): T {
  return (key, params) => translate(lang, key, params);
}
