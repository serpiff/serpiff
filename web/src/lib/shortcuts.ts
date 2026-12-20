// Single source of truth for the app's keyboard shortcuts — both the
// actual key handling (`App.tsx`'s `KeyboardNav`, `SessionList`, and
// `SidebarResizer` each implement their own scope) and the `HelpOverlay`
// that documents them read from this one list, so the two can't drift.

import type { Key } from '../i18n/en';
import { isMac } from './platform';
import { VOICE_SHORTCUT_LABEL } from './voiceShortcut';
import { isApp } from './tauri';

/** Where a shortcut applies: `'global'` works anywhere a session is open;
 * the other two only apply while their own control has focus/is open. */
export type ShortcutScope =
  | 'global'
  | 'session switcher'
  | 'sidebar resizer'
  | 'image diff swipe'
  | 'search bar'
  | 'full-file pane'
  | 'develop changes'
  | 'develop list'
  | 'chat input';

export interface Shortcut {
  /** The key(s) that perform this action, in display order (e.g. `['j',
   * 'k']` for "next/previous", not one shortcut per key). */
  keys: string[];
  /** A dictionary key (`help.shortcut.*`), worded when the help is drawn. */
  description: Key;
  scope: ShortcutScope;
  /** Only listed in the macOS app, where the menu bar owns the key
   * (docs/design.md §17 「メニュー」); it is not handled by a keydown here. */
  macAppOnly?: boolean;
}

export const SHORTCUTS: Shortcut[] = [
  { keys: ['j', 'k'], description: 'help.shortcut.nextPrevFile', scope: 'global' },
  { keys: ['n', 'p'], description: 'help.shortcut.nextPrevDeclaration', scope: 'global' },
  { keys: ['t', 'Shift+T'], description: 'help.shortcut.nextPrevThread', scope: 'global' },
  { keys: ['g'], description: 'help.shortcut.changesCommits', scope: 'global' },
  { keys: ['Shift+J', 'Shift+K'], description: 'help.shortcut.olderNewerCommit', scope: 'global' },
  { keys: ['v'], description: 'help.shortcut.toggleViewed', scope: 'global' },
  { keys: ['h'], description: 'help.shortcut.hideViewed', scope: 'global' },
  {
    keys: ['s'],
    description: 'help.shortcut.toggleSinceViewed',
    scope: 'global',
  },
  { keys: ['c'], description: 'help.shortcut.hideLineComments', scope: 'global' },
  { keys: ['u'], description: 'help.shortcut.splitUnified', scope: 'global' },
  { keys: [','], description: 'help.shortcut.settings', scope: 'global' },
  {
    keys: [isMac ? '⌘+Click' : 'Ctrl+Click'],
    description: 'help.shortcut.peek',
    scope: 'global',
  },
  {
    keys: [isMac ? '⌘⇧+Click' : 'Ctrl+Shift+Click'],
    description: 'help.shortcut.jump',
    scope: 'global',
  },
  { keys: ['[', ']'], description: 'help.shortcut.jumpHistory', scope: 'global' },
  { keys: ['?'], description: 'help.shortcut.showHelp', scope: 'global' },
  { keys: ['Esc'], description: 'help.shortcut.closeHelp', scope: 'global' },
  { keys: ['⌘W'], description: 'common.closeSession', scope: 'global', macAppOnly: true },
  { keys: ['b'], description: 'help.shortcut.toggleSidebar', scope: 'global' },
  { keys: ['/'], description: 'help.shortcut.filterFiles', scope: 'global' },
  { keys: ['r'], description: 'help.shortcut.openReview', scope: 'global' },
  { keys: [isMac ? '⌘+F' : 'Ctrl+F'], description: 'help.shortcut.searchDiff', scope: 'global' },
  {
    keys: ['Ctrl+`'],
    description: 'help.shortcut.toggleTerminal',
    scope: 'global',
  },
  { keys: ['Ctrl+Shift+`'], description: 'help.shortcut.terminalNewTab', scope: 'global' },
  { keys: ['⌘\\'], description: 'help.shortcut.terminalSplit', scope: 'global' },
  { keys: ['⌘⌥←', '⌘⌥→'], description: 'help.shortcut.terminalFocus', scope: 'global' },
  { keys: ['⌘⇧[', '⌘⇧]'], description: 'help.shortcut.terminalTabs', scope: 'global' },
  {
    keys: ['↑', '↓', 'Enter'],
    description: 'help.shortcut.switcherNavigate',
    scope: 'session switcher',
  },
  {
    keys: ['←', '→'],
    description: 'help.shortcut.resizeSidebar',
    scope: 'sidebar resizer',
  },
  {
    keys: ['←', '→'],
    description: 'help.shortcut.swipeStep',
    scope: 'image diff swipe',
  },
  {
    keys: ['Home', 'End'],
    description: 'help.shortcut.swipeEnds',
    scope: 'image diff swipe',
  },
  {
    keys: ['Enter', 'Shift+Enter'],
    description: 'help.shortcut.searchNextPrev',
    scope: 'search bar',
  },
  { keys: ['Alt+C'], description: 'search.matchCase', scope: 'search bar' },
  { keys: ['Alt+R'], description: 'search.regex', scope: 'search bar' },
  { keys: ['Esc'], description: 'search.close', scope: 'search bar' },
  { keys: [isMac ? '⌘+Click' : 'Ctrl+Click'], description: 'help.shortcut.paneDefinition', scope: 'full-file pane' },
  {
    keys: [isMac ? '⌘⇧+Click' : 'Ctrl+Shift+Click'],
    description: 'help.shortcut.paneJump',
    scope: 'full-file pane',
  },
  { keys: ['‹', '›'], description: 'help.shortcut.paneHistory', scope: 'full-file pane' },
  { keys: ['←', '→'], description: 'help.shortcut.paneResize', scope: 'full-file pane' },
  { keys: ['Esc'], description: 'help.shortcut.paneClose', scope: 'full-file pane' },
  // docs/design.md §69 「キー」: what works while the Develop screen shows the worktree's changes (the review keys stay off).
  { keys: ['j', 'k'], description: 'help.shortcut.nextPrevFile', scope: 'develop changes' },
  { keys: ['n', 'p'], description: 'help.shortcut.nextPrevDeclaration', scope: 'develop changes' },
  { keys: ['[', ']'], description: 'help.shortcut.jumpHistory', scope: 'develop changes' },
  { keys: [isMac ? '⌘+Click' : 'Ctrl+Click'], description: 'help.shortcut.peek', scope: 'develop changes' },
  { keys: [isMac ? '⌘⇧+Click' : 'Ctrl+Shift+Click'], description: 'help.shortcut.jump', scope: 'develop changes' },
  { keys: [isMac ? '⌘+F' : 'Ctrl+F'], description: 'help.shortcut.searchDiff', scope: 'develop changes' },
  { keys: ['u'], description: 'help.shortcut.splitUnified', scope: 'develop changes' },
  { keys: ['b'], description: 'help.shortcut.toggleDevelopPanel', scope: 'develop changes' },
  { keys: ['/'], description: 'help.shortcut.filterFiles', scope: 'develop changes' },
  // docs/design.md §59 「カードと並べ替え」: handled by `useDevelopReorder` (on a row's button or a heading's toggle; not from outside or on the narrow screen).
  { keys: isMac ? ['⌥↑', '⌥↓'] : ['Alt+↑', 'Alt+↓'], description: 'help.shortcut.moveDevelopCard', scope: 'develop list' },
  // docs/design.md §82 「入力欄での操作」: handled by `ChatComposer` (the box with the focus; else the one on screen).
  { keys: [VOICE_SHORTCUT_LABEL], description: 'help.shortcut.voiceInput', scope: 'chat input' },
  // docs/design.md §110: handled by `ChatComposer` (only while the caret is at the start of the box, or at the end while going back).
  { keys: ['↑', '↓'], description: 'help.shortcut.chatHistory', scope: 'chat input' },
];

/** `SHORTCUTS` as shown in the help: without the entries that only exist in
 * the macOS app, unless this is that app. */
export function visibleShortcuts(): Shortcut[] {
  const macApp = isMac && isApp();
  return SHORTCUTS.filter((s) => !s.macAppOnly || macApp);
}
