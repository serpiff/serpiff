// The manual path to the Setup screen (docs/design.md §18 "Setup（依存チェッ
// ク）"): the header "…" menu's `Setup…` row opens this, with `SetupPanel` (its two
// sections, Required and Language servers) as the body.

import { useEffect } from 'react';

import { useQueryClient } from '@tanstack/react-query';

import { keys, useRecheckLanguageServers, useSetup } from '../../api/queries';
import { useT } from '../../i18n';
import { CHECKING_MIN_MS, useMinDuration } from '../../lib/useMinDuration';
import { useAppStore } from '../../store';
import styles from './SetupDialog.module.css';
import { Dialog } from '../Dialog/Dialog';
import { SetupPanel } from './SetupPanel';

/**
 * Reads/writes `setupOpen` directly from `useAppStore`, same convention as
 * `HelpOverlay`'s `helpOpen` — `App.tsx` renders `<SetupDialog />`
 * unconditionally; this renders `null` while closed.
 * The shell, Escape / Tab and the focus are `Dialog`'s (docs/design.md §48).
 */
export function SetupDialog() {
  const t = useT();
  const open = useAppStore((s) => s.setupOpen);
  const setOpen = useAppStore((s) => s.setSetupOpen);
  const setupQuery = useSetup();
  const recheckLanguageServers = useRecheckLanguageServers();
  // The header's own "Checking…" gets the same minimum time as the panel's Re-check (Issue #274).
  const checkingShown = useMinDuration(setupQuery.isFetching, CHECKING_MIN_MS);
  // Destructured out, not read via `setupQuery.refetch` inside the effect
  // below: TanStack Query v5 keeps `refetch` referentially stable across
  // renders (unlike `setupQuery` itself, a fresh result object every
  // render), so this can be a normal, complete effect dependency.
  const { refetch } = setupQuery;
  const queryClient = useQueryClient();

  useEffect(() => {
    // Every open re-probes (docs/design.md §18, "手動": "開くたびに再プローブ
    // する") — `useSetup`'s own cache (`staleTime: Infinity`) would otherwise
    // show whatever was true the last time this session checked, arbitrarily
    // stale by the time the reader opens this dialog again.
    if (open) {
      void refetch();
      // The newer-version answer too (Issue #1033): with no session selected there is no SSE to tell a change.
      void queryClient.invalidateQueries({ queryKey: keys.lspUpdates() });
    }
  }, [open, refetch, queryClient]);

  if (!open) return null;

  return (
    <Dialog
      title={t('setup.title')}
      size="lg"
      onClose={() => setOpen(false)}
      headerExtra={checkingShown ? <span className={styles.headerNote}>{t('setup.checking')}</span> : undefined}
    >
      {/* `.group`: a rule under the title. */}
      <div className={styles.group}>
        <SetupPanel
          info={setupQuery.data}
          checking={setupQuery.isFetching}
          // Issue #130 stage 1: Re-check also retries any language that's
          // now `ok` — `useRecheckLanguageServers` refetches `setup`
          // itself (so `checking` above still follows it); see its doc
          // for why a plain `refetch()` alone isn't enough.
          onRecheck={() => void recheckLanguageServers()}
          bare
        />
      </div>
    </Dialog>
  );
}
