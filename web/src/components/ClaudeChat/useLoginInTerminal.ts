import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';

import { keys, useSession } from '../../api/queries';
import type { TerminalsInfo } from '../../api/types';
import { useT } from '../../i18n';
import { runTerminalCommand } from '../../lib/terminalCommands';
import { addTabBlock } from '../../lib/terminalLayout';
import { useAppStore } from '../../store';
import { useTerminalScope } from '../Terminal/useTerminalScope';
import type { TerminalScope } from '../Terminal/useTerminalScope';

/** What the new tab's shell is typed: the command itself, as the reader would type it (docs/design.md §47). */
export const LOGIN_INPUT = 'claude auth login\r';

export interface LoginInTerminal {
  /** Whether it did something (`false`: it is off). */
  onClick: () => boolean;
  /** Counts the requests the terminal dropped with a toast: the button may be pressed again after one. */
  drops: number;
  /** Why the button is off (shown as its `title`), or `null`. */
  disabledReason: string | null;
}

/**
 * The account_error note's button (docs/design.md §47): opens the session's terminal (the Review
 * mode's bottom panel or the Develop mode's, by `scope`) with a new tab, and types
 * `claude auth login` into its shell once it is connected. An open panel makes the tab through
 * the command bus (`Ctrl+Shift+\``'s own code); a closed one gets a pending new tab, which it
 * serves when it has read its layout.
 */
export function useLoginInTerminal(sessionId: number, scope: TerminalScope): LoginInTerminal {
  const t = useT();
  const { open, setOpen } = useTerminalScope(scope);
  const missing = useSession(sessionId).data?.worktree_status === 'missing';
  // The open panel's layout, read from the cache without an observer: an observer (`useQuery`)
  // would keep the query alive after the panel closes (`gcTime: 0` is the panel's own), so the next
  // opening would start from a stale layout and shells, and would overwrite the panel's `queryFn`.
  const qc = useQueryClient();
  const subscribe = useCallback((notify: () => void) => qc.getQueryCache().subscribe(notify), [qc]);
  const drops = useAppStore((s) => s.terminalFirstInputDrops);
  const layout = useSyncExternalStore(
    subscribe,
    () => qc.getQueryData<TerminalsInfo>(keys.terminals(sessionId)),
  )?.layout;
  const block = layout === undefined ? null : addTabBlock(layout);
  const disabledReason = missing ? t('terminal.worktreeMissing') : block === null ? null : t(`terminal.${block}`);

  const onClick = () => {
    if (disabledReason !== null) return false;
    if (open && runTerminalCommand('new-tab', { input: LOGIN_INPUT, sessionId })) return true;
    useAppStore.getState().setTerminalNewTabPending(sessionId, LOGIN_INPUT);
    setOpen(true);
    return true;
  };
  return { onClick, disabledReason, drops };
}
