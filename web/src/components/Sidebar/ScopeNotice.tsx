// The lines about the token's missing scope (Issue #1056, docs/design.md §55; Issue #1057, §56): what is hidden
// or refused, and the command that fixes it (copyable, `CommandRow`) -- or, for a `GITHUB_TOKEN`, what to do
// instead. Used by the Projects section (a read without `read:project`, a refused write), the dialogs, and the
// Notifications section (`scope="notifications"`, a refused change). The command is the same for both scopes
// (it adds both at once); the wording is the section's.

import { useT } from '../../i18n';
import { DETAILS_SCOPE_COMMAND } from '../../lib/details';
import { CommandRow } from '../DiffView/LspSetupNotice';
import styles from './DetailsSections.module.css';

interface Props {
  /** Which scope the line is about; `notifications` only has `change`. Default `project`. */
  scope?: 'project' | 'notifications';
  /** `show`: a read without the scope; `change`: a refused write. */
  mode: 'show' | 'change';
  /** How many projects the PR is in, when a read knows (`show` only). */
  hiddenCount?: number;
  tokenSource: 'gh' | 'env';
}

export function ScopeNotice({ scope = 'project', mode, hiddenCount = 0, tokenSource }: Props) {
  const t = useT();
  const text =
    scope === 'notifications'
      ? t('sidebar.details.scopeNotifications')
      : mode === 'change'
      ? t('sidebar.details.scopeChange')
      : hiddenCount > 0
        ? t('sidebar.details.scopeHidden', { n: hiddenCount })
        : t('sidebar.details.scopeShow');
  return (
    <div className={styles.scope} role="status">
      <div>{text}</div>
      {tokenSource === 'env' ? (
        <div>{t(scope === 'notifications' ? 'sidebar.details.scopeNotificationsEnv' : 'sidebar.details.scopeEnv')}</div>
      ) : (
        <CommandRow
          command={DETAILS_SCOPE_COMMAND}
          server="gh"
          copyLabel={t(scope === 'notifications' ? 'sidebar.details.copyNotificationsScopeCommand' : 'sidebar.details.copyScopeCommand')}
        />
      )}
    </div>
  );
}
