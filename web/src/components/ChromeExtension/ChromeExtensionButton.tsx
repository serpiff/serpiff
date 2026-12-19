import { useT } from '../../i18n';
import { CHROME_WEB_STORE_URL } from '../../lib/chromeWebStore';
import { followExternalLink } from '../../lib/externalLinkClick';
import { isApp } from '../../lib/tauri';
import { PuzzleIcon } from '../Icons/PuzzleIcon';
import railStyles from '../Sidebar/SidebarRail.module.css';

/**
 * The button at the bottom of Review's left rail, and at the right end of the band under Develop's worktree list (§59), that opens the Chrome extension's Chrome Web Store page in the default browser
 * (docs/design.md §13 「レールと 1 区画ずつの表示」, §37 「配布」). Not a panel: no `aria-pressed`, no open mark, and the
 * panel state and `b` are not touched. Drawn only in the app (the Help menu has the same item there).
 */
export function ChromeExtensionButton() {
  const t = useT();
  if (!isApp()) return null;
  return (
    <button
      type="button"
      className={railStyles.railButton}
      aria-label={t('chromeExtension.title')}
      title={t('chromeExtension.title')}
      data-rail-action="chrome-extension"
      onClick={() => followExternalLink(CHROME_WEB_STORE_URL)}
    >
      <PuzzleIcon size={16} />
    </button>
  );
}
