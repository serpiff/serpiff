import { describe, expect, it } from 'vitest';

import type { LspLanguageStatus, LspStatusResponse } from '../api/types';
import { footerLspLanguages } from './footerLsp';

const lang = (ext: string, state: LspLanguageStatus['state'] = 'off', enabled = true): LspLanguageStatus => ({
  enabled,
  state,
  reason: null,
  extensions: [ext],
});
const status = (languages: Record<string, LspLanguageStatus>, enabled = true): LspStatusResponse => ({ enabled, languages });
const ids = (r: [string, unknown][]) => r.map(([id]) => id);

describe('footerLspLanguages', () => {
  it('orders by LspLanguage whatever order the response came in', () => {
    const s = status({ perl: lang('pl', 'ready'), zig: lang('zig', 'ready'), python: lang('py', 'ready'), go: lang('go', 'ready'), rust: lang('rs', 'ready') });
    expect(ids(footerLspLanguages(s, []))).toEqual(['go', 'rust', 'python', 'perl', 'zig']);
  });

  const all = status({ go: lang('go'), typescript: lang('ts'), rust: lang('rs'), python: lang('py') });

  it('shows the languages of the diff files, in the server order, even when off', () => {
    expect(ids(footerLspLanguages(all, ['a/b.py', 'x.go']))).toEqual(['go', 'python']);
  });

  it('adds a language whose state is not off or untrusted, whichever files the diff has', () => {
    const s = status({ go: lang('go'), typescript: lang('ts', 'starting'), rust: lang('rs', 'ready'), kotlin: lang('kt', 'failed'), python: lang('py') });
    expect(ids(footerLspLanguages(s, ['x.go']))).toEqual(['go', 'typescript', 'rust', 'kotlin']);
  });

  it('leaves out an untrusted language the diff has no files of', () => {
    const s = status({ go: lang('go'), rust: lang('rs', 'untrusted'), kotlin: lang('kt', 'untrusted') });
    expect(ids(footerLspLanguages(s, ['x.go']))).toEqual(['go']);
    expect(footerLspLanguages(s, [])).toEqual([]);
  });

  it('shows an untrusted language when the diff has its files', () => {
    const s = status({ go: lang('go'), rust: lang('rs', 'untrusted'), kotlin: lang('kt', 'untrusted') });
    expect(ids(footerLspLanguages(s, ['src/a.rs']))).toEqual(['rust']);
  });

  it('shows nothing when no file matches and every server is off', () => {
    expect(footerLspLanguages(all, ['README.md'])).toEqual([]);
    expect(footerLspLanguages(all, [])).toEqual([]);
  });

  it('leaves out a language that is not enabled, and everything when the server is off or unknown', () => {
    const s = status({ go: lang('go', 'ready', false), typescript: lang('ts') });
    expect(ids(footerLspLanguages(s, ['x.go', 'y.ts']))).toEqual(['typescript']);
    expect(footerLspLanguages({ ...all, enabled: false }, ['x.go'])).toEqual([]);
    expect(footerLspLanguages(undefined, ['x.go'])).toEqual([]);
  });
});
