import { describe, expect, it } from 'vitest';

import type { Suggestion } from '../api/types';
import { translator } from '../i18n';
import { labelCounts, labelCountsText, suggestionLabel } from './suggestionLabels';

function sug(body: string, run_id = 1, state: Suggestion['state'] = 'open'): Suggestion {
  return { id: 1, run_id, body, state } as Suggestion;
}

describe('suggestionLabel', () => {
  it('reads the three labels', () => {
    expect(suggestionLabel('[must]\nFix it')).toBe('must');
    expect(suggestionLabel('[imo]\nx')).toBe('imo');
    expect(suggestionLabel('[nits]\nx')).toBe('nits');
  });
  it('ignores case, surrounding spaces, tabs and CRLF', () => {
    expect(suggestionLabel('[MUST]\nx')).toBe('must');
    expect(suggestionLabel('  \t[Imo] \t\nx')).toBe('imo');
    expect(suggestionLabel('[nits]\r\nbody')).toBe('nits');
    expect(suggestionLabel('[must]\r')).toBe('must');
  });
  it('trims full-width spaces around the label', () => {
    expect(suggestionLabel('\u3000[must]\u3000\nx')).toBe('must');
  });
  it('is other for a body of only whitespace', () => {
    expect(suggestionLabel(' \n\t\n\u3000')).toBe('other');
  });
  it('skips leading blank lines', () => {
    expect(suggestionLabel('\n  \n\r\n[nits]\nx')).toBe('nits');
  });
  it('is other when the line continues, the label is later, or absent', () => {
    expect(suggestionLabel('[must] body')).toBe('other');
    expect(suggestionLabel('text\n[nits]')).toBe('other');
    expect(suggestionLabel('[must]\n[nits]')).toBe('must');
    expect(suggestionLabel('[foo]\nx')).toBe('other');
    expect(suggestionLabel('')).toBe('other');
    expect(suggestionLabel('plain')).toBe('other');
  });
});

const tEn = translator('en');

describe('labelCounts / labelCountsText', () => {
  it('counts only the run, in any state', () => {
    const list = [
      sug('[must]\na', 1, 'open'),
      sug('[must]\nb', 1, 'accepted'),
      sug('[imo]\nc', 1, 'denied'),
      sug('[nits]\nd', 2),
      sug('plain', 1),
    ];
    expect(labelCounts(1, list)).toEqual({ must: 2, imo: 1, nits: 0, other: 1 });
    expect(labelCountsText(1, list, tEn)).toBe('must 2 · imo 1 · nits 0 · other 1');
  });
  it('omits other when 0', () => {
    expect(labelCountsText(1, [sug('[nits]\na')], tEn)).toBe('must 0 · imo 0 · nits 1');
  });
  it('is null with no labeled suggestion', () => {
    expect(labelCountsText(1, [], tEn)).toBeNull();
    expect(labelCountsText(1, [sug('plain'), sug('[must] x')], tEn)).toBeNull();
    expect(labelCountsText(1, [sug('[must]\nx', 2)], tEn)).toBeNull();
  });
});
