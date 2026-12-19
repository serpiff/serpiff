import type { RepoRecord } from '../api/types';
import type { T } from '../i18n';

/**
 * The `confirm()` text for deleting a repository (Issue #401, docs/design.md
 * §1 "リポジトリの削除"). `sessionCount` is how many sessions the list shows
 * under the repo and `hasDevelop` whether any of them is a Develop session; the "Its … will be removed" line is left out at 0.
 */
export function deleteRepoConfirmMessage(
  repo: Pick<RepoRecord, 'owner' | 'name' | 'path'>,
  sessionCount: number,
  t: T,
  hasDevelop = false,
): string {
  const lines = [t('sessions.confirm.deleteRepo', { name: `${repo.owner}/${repo.name}` }), ''];
  if (sessionCount > 0) {
    lines.push(t('sessions.confirm.deleteRepoSessions', { n: sessionCount }));
  }
  // Develop worktrees stay on disk, but their chats and terminals end (docs/design.md §1 「リポジトリの削除」).
  if (hasDevelop) {
    lines.push(t('sessions.confirm.deleteRepoDevelopKept'), t('sessions.confirm.deleteRepoDevelopStopped'));
  }
  lines.push(t('sessions.confirm.cloneUntouched', { path: repo.path }));
  return lines.join('\n');
}
