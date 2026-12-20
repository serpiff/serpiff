// The `Managed worktrees` field of the repository settings (docs/design.md §42「上限と設定」).
// Its hint and error are `repoSettings.maxHint` / `repoSettings.maxInvalid` in the dictionary.

export const MAX_WORKTREES_LIMIT = 99;

/** The field's text as the value to save: `null` (empty: the config default), a number 1..=99, or
 * `'invalid'` (nothing is sent then). */
export function parseMaxManagedWorktrees(text: string): number | null | 'invalid' {
  const t = text.trim();
  if (t === '') return null;
  if (!/^\d+$/.test(t)) return 'invalid';
  const n = Number(t);
  return n >= 1 && n <= MAX_WORKTREES_LIMIT ? n : 'invalid';
}
