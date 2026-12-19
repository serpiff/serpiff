import { marked } from 'marked';

import markdownStyles from '../components/Markdown/Markdown.module.css';
import { useT } from '../i18n';
import { LEGAL_TEXTS, type LegalDoc } from '../lib/legal';
import styles from './legal.module.css';

/**
 * One bundled document (`legal/*.md`) as a page; `null` for an unknown `?doc=`.
 *
 * Not drawn with `<Markdown>`: its click handler cancels a link and calls `window.open`, which
 * this window cannot do (the app's window has no `on_new_window`, so wry refuses it). The links
 * here are plain `<a href>`: in the app `on_navigation` sends them to the system browser
 * (`licenses_window.rs`); in a browser the tab itself navigates, which is fine for a page that
 * is opened in its own tab. The text is the bundled file, so it is not sanitized.
 */
export function LegalPage({ doc }: { doc: LegalDoc | null }) {
  const t = useT();
  if (doc === null) return <p className={styles.page}>{t('legal.unknownDocument')}</p>;
  const html = marked.parse(LEGAL_TEXTS[doc], { async: false });
  return (
    <main className={styles.page}>
      <div className={`${markdownStyles.markdown} ${markdownStyles.html}`} dangerouslySetInnerHTML={{ __html: html }} />
    </main>
  );
}
