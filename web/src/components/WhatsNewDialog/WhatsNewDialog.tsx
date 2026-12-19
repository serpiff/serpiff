import { marked } from 'marked';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { fetchWhatsNew } from '../../api/whatsNew';
import { useCan } from '../../lib/useCan';
import { useLanguage } from '../../api/queries';
import { translator } from '../../i18n';
import type { Lang } from '../../i18n';
import { followBundledLinkClick, linksOnlyForWeb } from '../../lib/bundledMarkdown';
import { changelogUrl, whatsNewSection } from '../../lib/changelog';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { selectDiffCovered, selectFrontDialogOpen, selectMergeLayerOpen, useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import { ButtonRow } from '../Button/ButtonRow';
import markdownStyles from '../Markdown/Markdown.module.css';
import styles from './WhatsNewDialog.module.css';

const BODY_ID = 'whats-new-dialog-body';
const TAB_SELECTOR = 'a[href], button:not([disabled]), [tabindex="0"]';

/** Where Star goes (the same as the site's button, docs/design.md §17 「公開のサイト」). */
export const STAR_URL = 'https://github.com/serpiff/serpiff';

/**
 * The dialog shown once after an update from the updater (docs/design.md §17 「更新の後の変更点の
 * 表示」): the changelog's section of the version just updated to, in the screen's language. Asks
 * the app once at mount (`GET /api/whats-new`, which answers once); no section for that version
 * (or no version, or a failure) shows nothing. Close (button, Esc, backdrop) ends it.
 */
export function WhatsNewDialog() {
  const storeLanguage = useAppStore((s) => s.language);
  // Nothing is drawn until the language is known (`LanguageBridge` copies it into the store a
  // moment after the query answers; the query's own data is read here so that moment is not seen
  // as English). A failed read counts as known: the store keeps `en`.
  const languageQuery = useLanguage();
  const language: Lang = languageQuery.data?.language ?? storeLanguage;
  const [version, setVersion] = useState<string | null>(null);
  const [closed, setClosed] = useState(false);
  const onClose = useCallback(() => setClosed(true), []);

  // Not from outside (§94): the route is not served. Not on the Review-only page either (§107): it answers once, and the app window's is the one to show it.
  const canWhatsNew = useCan('whatsNew');
  useEffect(() => {
    if (!canWhatsNew) return;
    // React's StrictMode runs this twice in development and the app answers only the first ask, so
    // an answer is never taken back: only a version is set, and a later "none" changes nothing.
    // (No "unmounted" flag either, for the same reason: the first run's cleanup would drop it.)
    void fetchWhatsNew().then((v) => {
      if (v !== null) setVersion(v);
    });
  }, [canWhatsNew]);

  // The section is cut from the file of the language at the time of showing.
  const section = useMemo(
    () => (version === null ? null : whatsNewSection(language, version)),
    [language, version],
  );
  if (languageQuery.isPending || version === null || section === null || closed) return null;
  return <WhatsNewView version={version} section={section} language={language} onClose={onClose} />;
}

interface ViewProps {
  version: string;
  /** The Markdown of the version's section (the heading line left out). */
  section: string;
  language: Lang;
  onClose: () => void;
}

/** When this one leaves the keys and the focus alone (`Dialog`'s `yieldWhile`, docs/design.md §17 「更新の後の
 * 変更点の表示」). The dialogs drawn after it in the DOM (it is first among the overlays in `App.tsx`: the
 * front dialogs, the review requests, and Help, Setup, Review, Merge, the Suggestions run and the
 * Viewed-pattern dialogs that the menus open over it) are in front by themselves; the flags are listed
 * as well so it also stands down for them before they mount. What the DOM cannot say is the dialogs drawn
 * before it (those inside the session panels, the sidebar and the diff, such as the Conversation and
 * check-run pop-outs): whichever is opened last is the one in use. */
const selectOtherDialogOpen = (s: ReturnType<typeof useAppStore.getState>): boolean =>
  selectFrontDialogOpen(s) ||
  s.reviewRequestsOpen ||
  s.helpOpen ||
  s.remoteAccessOpen ||
  s.setupOpen ||
  s.reviewOpen ||
  selectMergeLayerOpen(s) ||
  s.suggestionRunDialogOpen ||
  s.viewedPatternsDialog !== null ||
  selectDiffCovered(s);

/** The dialog itself (open whenever it is rendered); the stories draw it directly. */
export function WhatsNewView({ version, section, language, onClose }: ViewProps) {
  // The language comes as a prop (the query's answer), not from the store, which follows it a moment later.
  const t = useMemo(() => translator(language), [language]);
  const html = useMemo(() => linksOnlyForWeb(marked.parse(section, { async: false })), [section]);
  const setWhatsNewOpen = useAppStore((s) => s.setWhatsNewOpen);
  const closeRef = useRef<HTMLButtonElement>(null);

  // The App's shortcuts (`g`, `?`, ...) stand down while this is open.
  useEffect(() => {
    setWhatsNewOpen(true);
    return () => setWhatsNewOpen(false);
  }, [setWhatsNewOpen]);

  return (
    <Dialog
      title={t('whatsNew.title', { version })}
      className={styles.dialog}
      describedBy={BODY_ID}
      initialFocus={closeRef}
      // Star, the ✕, the body (it scrolls, and its links), the changelog link, Close (§7 「ダイアログの Tab の閉じ込め」).
      tabSelector={TAB_SELECTOR}
      yieldWhile={selectOtherDialogOpen}
      onClose={onClose}
      headerExtra={
        <a className={styles.starButton} href={STAR_URL} {...externalLinkClickHandlers(STAR_URL)}>
          {/* Icon: Octicons mark-github (MIT License, Copyright (c) GitHub Inc.), as on the site (site/layout.html) */}
          <svg aria-hidden="true" focusable="false" viewBox="0 0 16 16" width="16" height="16" fill="currentColor">
            <path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656" />
          </svg>
          <span lang="en">{t('whatsNew.star')}</span>
        </a>
      }
    >
      <div
        id={BODY_ID}
        className={`${styles.body} ${markdownStyles.markdown} ${markdownStyles.html}`}
        tabIndex={0}
        onClick={followBundledLinkClick}
        onAuxClick={followBundledLinkClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      <ButtonRow
        className={styles.actions}
        start={
          <a
            className={styles.fullChangelog}
            href={changelogUrl(language)}
            {...externalLinkClickHandlers(changelogUrl(language))}
          >
            {t('whatsNew.fullChangelog')}
            <span aria-hidden="true"> ↗</span>
          </a>
        }
      >
        <Button onClick={() => onClose()} ref={closeRef}>
          {t('common.close')}
        </Button>
      </ButtonRow>
    </Dialog>
  );
}
