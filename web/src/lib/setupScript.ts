// The wording for the setup script's state in the log dialog (Issue #416, docs/design.md §39「画面」).
// The `⚠ N` row's text is `headerNotices.ts`'s `setupFailedNoticeText`.

import type { SessionInfo, SetupScriptRun } from '../api/types';
import type { T } from '../i18n';
import type { Key } from '../i18n/en';

export type SetupStatusTone = 'running' | 'ok' | 'danger' | 'muted';

/** The state at the dialog's top right: `Running…`, `Succeeded`, `Failed (exit 1)`, `Timed out`, ... */
export function setupStatusLabel(setup: SetupScriptRun | null, t: T): { text: string; tone: SetupStatusTone } {
  if (setup === null) return { text: t('setupLog.status.notRun'), tone: 'muted' };
  switch (setup.status) {
    case 'running':
      return { text: t('setupLog.status.running'), tone: 'running' };
    case 'succeeded':
      return { text: t('setupLog.status.succeeded'), tone: 'ok' };
    case 'canceled':
      return { text: t('setupLog.status.canceled'), tone: 'muted' };
    case 'failed':
      switch (setup.reason) {
        case 'timeout':
          return { text: t('setupLog.status.timeout'), tone: 'danger' };
        case 'interrupted':
          return { text: t('setupLog.status.interrupted'), tone: 'danger' };
        case 'spawn':
          return { text: t('setupLog.status.spawn'), tone: 'danger' };
        case 'signal':
          return { text: t('setupLog.status.signal'), tone: 'danger' };
        default:
          return {
            text: setup.exit_code !== null ? t('setupLog.status.failedExit', { code: setup.exit_code }) : t('common.failed'),
            tone: 'danger',
          };
      }
  }
}

/** Whether the header's `…` menu has the `Setup script…` row (docs/design.md §39「画面」, Issue #786):
 * every managed worktree, whether or not its repository has a script set (the dialog is where the
 * script is written); an external one never runs the script, so it has no row. */
export function hasSetupScriptRow(info: Pick<SessionInfo, 'worktree_mode'>): boolean {
  return info.worktree_mode === 'managed';
}

/** The dialog's message for a `Run` the server refused because the session has no slot (409
 * `worktree_preparing` / `worktree_unassigned`, docs/design.md §42); `null` for any other error. */
export function setupRunRefusedKey(code: string | undefined): Key | null {
  if (code === 'worktree_preparing') return 'setupLog.refused.preparing';
  if (code === 'worktree_unassigned') return 'setupLog.refused.unassigned';
  return null;
}
