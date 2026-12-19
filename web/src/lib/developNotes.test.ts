import { describe, expect, it } from 'vitest';

import type { DevelopNote } from '../api/types';
import { ja } from '../i18n/ja';
import { en } from '../i18n/en';
import { developNoteText } from './developNotes';

const tIn = (dict: Record<string, string>) => (key: string, params?: Record<string, string | number>) =>
  Object.entries(params ?? {}).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), dict[key]!);

const NOTES: DevelopNote[] = [
  { code: 'fetch_failed', ref: 'origin/main' },
  { code: 'kept_branch', branch: 'noi/x' },
  { code: 'branch_delete_failed', branch: 'noi/x', message: 'boom' },
  { code: 'clone_missing' },
  { code: 'not_a_worktree', path: '/w/x' },
];

describe('developNoteText', () => {
  it('words every note in English and Japanese, with its values', () => {
    for (const dict of [en, ja]) {
      const t = tIn(dict) as never;
      const texts = NOTES.map((n) => developNoteText(t, n));
      expect(texts.every((s) => s.length > 0 && !s.includes('{'))).toBe(true);
      expect(texts[1]).toContain('noi/x');
      expect(texts[4]).toContain('/w/x');
    }
  });

  it('the Japanese has no space around the English words and numbers', () => {
    const t = tIn(ja) as never;
    expect(developNoteText(t, NOTES[1]!)).toBe('ブランチnoi/xは、pushしていないコミットがあるため残しました。');
  });
});
