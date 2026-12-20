// The dependency check (docs/design.md §18 "Setup（依存チェック）") — shown two ways: automatically,
// in `App.tsx`'s main pane, when `GET /api/setup` reports `!ready`; and manually, inside
// `SetupDialog`, via the header "…" menu's `Setup…` row. Both mounts pass the same `useSetup()` query
// data through as props. Two sections, "Required" (`git`, `gh`) and "Language servers", drawn by the
// same two lists the first-run guide's ③ and ④ use (`RequiredCommandList`, `LanguageServerList`;
// §22 「初回起動の案内」), in the UI language (§44). The language list fetches each row's
// `GET /api/lsp/{lang}/install-plan` itself.

import type { SetupInfo } from '../../api/types';
import { useT } from '../../i18n';
import { CHECKING_MIN_MS, useMinDuration } from '../../lib/useMinDuration';
import { LanguageServerList } from './LanguageServerList';
import { LspUpdateCheck } from './LspUpdateCheck';
import { RequiredCommandList } from './RequiredCommandList';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import styles from './SetupPanel.module.css';

export interface SetupPanelProps {
  info: SetupInfo | undefined;
  /** Whether a probe is in flight right now (`useSetup()`'s own
   * `isFetching`) — shows "Checking…" next to the title and disables
   * "Re-check" for the duration. Previously-loaded `info` (if any) stays on
   * screen underneath while this is true; only a first load with nothing
   * cached yet shows no rows at all (see the render below). */
  checking: boolean;
  onRecheck: () => void;
  /** `true` inside `SetupDialog`: the dialog already draws the card (its
   * own border/background) and the "Setup" title, so this renders just the
   * sections and the Re-check footer — otherwise the panel showed up as a card
   * nested in a card, with the title twice (2026-09-22, from the real
   * app). The dialog shows "Checking…" in its own header then. */
  bare?: boolean;
}

export function SetupPanel({ info, checking: checkingNow, onRecheck, bare = false }: SetupPanelProps) {
  const t = useT();
  const checking = useMinDuration(checkingNow, CHECKING_MIN_MS);
  return (
    <div className={bare ? styles.bare : styles.panel}>
      {!bare && (
        <div className={styles.header}>
          <span className={styles.headerTitle}>{t('setup.title')}</span>
          {/* No "checked just now" — the header is otherwise silent between
              checks (2026-09-22 design decision). */}
          {checking && <span className={styles.headerStatus}>{t('setup.checking')}</span>}
        </div>
      )}
      <div className={styles.sections}>
        {info ? (
          <>
            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>{t('setup.required')}</h3>
              <RequiredCommandList info={info} />
            </section>
            <section className={styles.section}>
              <div className={styles.sectionHeading}>
                <h3 className={styles.sectionTitle}>{t('setup.languageServers')}</h3>
                <LspUpdateCheck />
              </div>
              <LanguageServerList info={info} />
            </section>
          </>
        ) : (
          !checking && <div className={styles.errorLine}>{t('setup.couldNotCheck')}</div>
        )}
      </div>
      <ButtonRow className={styles.footer}>
        <Button
          variant="primary"
          size="sm"
          onClick={() => {
            if (!checking) onRecheck();
          }}
          aria-disabled={checking}
        >
          {t('setup.recheck')}
        </Button>
      </ButtonRow>
    </div>
  );
}
