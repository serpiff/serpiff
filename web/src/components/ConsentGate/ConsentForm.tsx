import { marked } from 'marked';
import { useMemo, useState } from 'react';

import type { ConsentStatus } from '../../api/consent';
import { changedLines } from '../../lib/consentText';
import { useT } from '../../i18n';
import { useAppStore } from '../../store';
import { followBundledLinkClick, linksOnlyForWeb } from '../../lib/bundledMarkdown';
import { LEGAL_DOCS, LEGAL_TEXTS, LEGAL_TITLES, type LegalDoc, legalVersion } from '../../lib/legal';
import markdownStyles from '../Markdown/Markdown.module.css';
import { Button } from '../Button/Button';
import { Checkbox } from '../Field/Checkbox';
import { Tabs } from '../Tabs/Tabs';
import styles from './ConsentForm.module.css';
import type { AgreementBoxes } from './useAgreementBoxes';

const PANEL_ID = 'consent-panel';
const tabId = (doc: LegalDoc) => `consent-tab-${doc}`;

interface Props {
  status: ConsentStatus;
  boxes: AgreementBoxes;
  /** The last `POST` was refused as stale, so the screen was drawn again. */
  stale: boolean;
  /** The text of a failed `POST` (other than a stale version). */
  error: string | null;
  /** `同意しない` was pressed in a browser (the app quits instead). */
  declined: boolean;
  /** The server's versions differ from the bundled texts': the texts on screen are not what it
   * would record, so the only way on is to load the page again. */
  outdated: boolean;
  onReload: () => void;
}

/**
 * The middle of the consent screen, shared by the stand-alone screen (`ConsentScreen`, a version
 * bump) and the first-run guide's ② (docs/design.md §22 「初回起動の案内」): the changed-document
 * notice, the two tabs and the text in one frame (「同意画面の見た目」), the two boxes and the
 * messages under them. The heading, the buttons and the layout around it belong to the caller.
 * The texts are the bundled `legal/*.md`, drawn with `marked` like `legal.html`'s page rather than
 * `<Markdown>`, which takes the server's rendered segments and needs a session to render for.
 */
export function ConsentForm({ status, boxes, stale, error, declined, outdated, onReload }: Props) {
  const t = useT();
  // The two documents are Japanese only (docs/design.md §22 「同意画面」): English says so under the heading.
  // Their parts (the changed lines, the tabs, the text) carry `lang="ja"` even in an English screen, where
  // `<html lang>` is `en`; the Japanese names inside the English note do not.
  const english = useAppStore((s) => s.language) !== 'ja';
  const [tab, setTab] = useState<LegalDoc>('eula');
  const html = useMemo(() => linksOnlyForWeb(marked.parse(LEGAL_TEXTS[tab], { async: false })), [tab]);
  const changed = outdated ? [] : changedLines(status);

  return (
    <div className={styles.form}>
      {changed.length > 0 && (
        <ul className={styles.changed} lang="ja">
          {changed.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {english && <p className={styles.note}>{t('consent.note.japaneseOnly')}</p>}
      <div className={styles.frame}>
        <Tabs
          size="md"
          className={styles.tabs}
          items={LEGAL_DOCS.map((doc) => ({
            id: doc,
            tabId: tabId(doc),
            controls: PANEL_ID,
            lang: 'ja',
            label: `${LEGAL_TITLES[doc]}（第${legalVersion(doc)}版）`,
          }))}
          value={tab}
          onChange={setTab}
        />
        <div
          className={`${styles.body} ${markdownStyles.markdown} ${markdownStyles.html}`}
          id={PANEL_ID}
          role="tabpanel"
          lang="ja"
          aria-labelledby={tabId(tab)}
          tabIndex={0}
          onClick={followBundledLinkClick}
          onAuxClick={followBundledLinkClick}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </div>
      <Checkbox
        checked={boxes.read}
        onChange={(e) => boxes.setRead(e.target.checked)}
        label={t('consent.agree.read')}
      />
      <Checkbox
        checked={boxes.transfer}
        onChange={(e) => boxes.setTransfer(e.target.checked)}
        label={t('consent.agree.transfer')}
      />
      {outdated && (
        <p className={styles.error} role="alert">
          {t('consent.outdated')}{' '}
          <Button size="sm" onClick={onReload}>
            {t('consent.reload')}
          </Button>
        </p>
      )}
      {stale && !outdated && <p className={styles.error}>{t('consent.stale')}</p>}
      {error !== null && <p className={styles.error}>{error}</p>}
      {declined && <p className={styles.error}>{t('consent.browserDeclined')}</p>}
    </div>
  );
}
