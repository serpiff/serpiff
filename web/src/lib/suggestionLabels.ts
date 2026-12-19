// The label counts on the Suggestions summary's heading row (docs/design.md
// §24 "サマリーのレポート"): how many of the summary's run's suggestions open
// with `[must]` / `[imo]` / `[nits]`. Pure, so the rules are unit-testable.

import type { Suggestion } from '../api/types';
import type { T } from '../i18n';

export type SuggestionLabel = 'must' | 'imo' | 'nits' | 'other';

export interface LabelCounts {
  must: number;
  imo: number;
  nits: number;
  other: number;
}

const KNOWN = new Set(['must', 'imo', 'nits']);

/** The label of one suggestion body: its first non-blank line, trimmed, must be
 * exactly `[must]` / `[imo]` / `[nits]` (case-insensitive); anything else
 * (text on the same line, the label on a later line, no label) is `other`. */
export function suggestionLabel(body: string): SuggestionLabel {
  const first = body.split('\n').find((line) => line.trim().length > 0);
  const m = first === undefined ? null : /^\[([^\]]*)\]$/.exec(first.trim());
  const name = m?.[1]?.toLowerCase();
  return name !== undefined && KNOWN.has(name) ? (name as SuggestionLabel) : 'other';
}

/** Counts the suggestions of `runId`, whatever their state (open, accepted,
 * denied). */
export function labelCounts(runId: number, suggestions: readonly Suggestion[]): LabelCounts {
  const counts: LabelCounts = { must: 0, imo: 0, nits: 0, other: 0 };
  for (const s of suggestions) {
    if (s.run_id === runId) counts[suggestionLabel(s.body)] += 1;
  }
  return counts;
}

/** `must N · imo N · nits N` (all three, even at 0) plus ` · other N` when
 * `other` is not 0; `null` when no suggestion carries a label (including no
 * suggestions at all, or only `other`). */
export function labelCountsText(runId: number, suggestions: readonly Suggestion[], t: T): string | null {
  const c = labelCounts(runId, suggestions);
  if (c.must + c.imo + c.nits === 0) return null;
  const dot = t('common.dotSeparator');
  const base = `must ${c.must}${dot}imo ${c.imo}${dot}nits ${c.nits}`;
  return c.other > 0 ? `${base}${dot}other ${c.other}` : base;
}
