import { useT } from '../../i18n';
import type { Key } from '../../i18n/en';
import { isReviewOnly } from '../../lib/reviewOnly';
import { visibleShortcuts, type ShortcutScope } from '../../lib/shortcuts';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import styles from './HelpOverlay.module.css';

const SCOPE_LABEL: Record<ShortcutScope, Key> = {
  global: 'help.scope.global',
  'search bar': 'help.scope.search',
  'full-file pane': 'help.scope.pane',
  'session switcher': 'help.scope.switcher',
  'sidebar resizer': 'help.scope.resizer',
  'image diff swipe': 'help.scope.swipe',
  'develop changes': 'help.scope.developChanges',
  'develop list': 'help.scope.developList',
  'chat input': 'help.scope.chat',
};

/** Scopes in the order they're grouped/headed in the overlay — not
 * `SHORTCUTS`' own declaration order (which just happens to match here,
 * but this is the thing that actually controls display order). */
const SCOPE_ORDER: ShortcutScope[] = [
  'global',
  'develop changes',
  'develop list',
  'chat input',
  'search bar',
  'full-file pane',
  'session switcher',
  'sidebar resizer',
  'image diff swipe',
];

function groupByScope(): Array<{ scope: ShortcutScope; shortcuts: ReturnType<typeof visibleShortcuts> }> {
  const all = visibleShortcuts();
  // The Review-only page (§107) has no Develop screen: its two groups would describe keys that do nothing there.
  const reviewOnly = isReviewOnly();
  return SCOPE_ORDER.filter((scope) => !(reviewOnly && (scope === 'develop changes' || scope === 'develop list'))).map((scope) => ({
    scope,
    shortcuts: all.filter((s) => s.scope === scope),
  })).filter((group) => group.shortcuts.length > 0);
}

/**
 * The `?`-triggered keyboard-shortcuts help modal. Reads/writes
 * `helpOpen` directly from `useAppStore` (like `SidebarResizer` reads its
 * own slice) rather than taking it as a prop, so `App.tsx` can just render
 * `<HelpOverlay />` unconditionally — this renders `null` itself while
 * closed. The shell, Escape / Tab and the focus are `Dialog`'s (docs/design.md §48).
 */
export function HelpOverlay() {
  const t = useT();
  const open = useAppStore((s) => s.helpOpen);
  const setOpen = useAppStore((s) => s.setHelpOpen);

  if (!open) return null;

  const groups = groupByScope();

  return (
    <Dialog title={t('help.title')} size="sm" onClose={() => setOpen(false)} frameData={{ 'help-overlay': '' }}>
      {groups.map((group) => (
        <div key={group.scope} className={styles.group}>
          <div className={styles.scopeHeading}>{t(SCOPE_LABEL[group.scope])}</div>
          {group.shortcuts.map((shortcut) => (
            <div key={shortcut.description} className={styles.row}>
              <span className={styles.keys}>
                {shortcut.keys.map((key, i) => (
                  <span key={key} className={styles.keyWrap}>
                    {i > 0 && <span className={styles.keySeparator}>/</span>}
                    <kbd className={styles.kbd}>{key}</kbd>
                  </span>
                ))}
              </span>
              <span className={styles.description}>{t(shortcut.description)}</span>
            </div>
          ))}
        </div>
      ))}
    </Dialog>
  );
}
