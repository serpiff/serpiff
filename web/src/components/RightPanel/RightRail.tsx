import { createPortal } from 'react-dom';

import { useT } from '../../i18n';
import { useReadOnly } from '../../lib/diffSource';
import { isRightTabHidden, RIGHT_PANEL_TABS, rightPanelBodyId, type RightPanelTab } from '../../lib/rightPanel';
import { useAppStore } from '../../store';
import { ClaudeIcon } from '../Icons/ClaudeIcon';
import { QuestionsIcon } from '../Icons/QuestionsIcon';
import { SuggestionsIcon } from '../Icons/SuggestionsIcon';
import { SidebarRail, type RailItem } from '../Sidebar/SidebarRail';
import headingStyles from '../Sidebar/PanelHeading.module.css';
import { useRightPanelInfo, useShownRightTab } from './useRightPanelInfo';

/**
 * The right rail's icons (docs/design.md §13「レールと 1 区画ずつの表示」, Issue #988), drawn into the
 * 40px column `App` places at the window's right edge (`railHost`), like the left rail: Claude,
 * Suggestions, Questions, those the session shows. The look and the clicks are `SidebarRail`'s
 * (the open icon's line is on the left, the inner edge); a click opens, switches to, or closes the
 * tab by `toggleRightPanelTab(id, shown)` — `shown` the tab actually drawn, so a saved tab this
 * session hides does not change what a press means. The hover text is the name and the heading's
 * right-end info (`Suggestions 3`); Suggestions has a dot while any is unprocessed (open and
 * current). Mounted whenever a session is on screen, open or not.
 */
export function RightRail({ sessionId, railHost }: { sessionId: number; railHost: HTMLElement | null }) {
  const t = useT();
  const readOnly = useReadOnly();
  const shown = useShownRightTab();
  const toggle = useAppStore((s) => s.toggleRightPanelTab);
  const info = useRightPanelInfo(sessionId);
  if (railHost === null) return null;

  function count(tab: RightPanelTab): string | null {
    if (tab === 'suggestions' && info.suggestionsLoaded) return String(info.suggestionsCount);
    if (tab === 'questions' && info.questionsLoaded) return String(info.questionsCount);
    return null;
  }
  const items: RailItem<RightPanelTab>[] = RIGHT_PANEL_TABS.filter((tab) => !isRightTabHidden(tab, readOnly)).map((tab) => {
    const name = t(`rightPanel.tab.${tab}`);
    const n = count(tab);
    return {
      id: tab,
      tooltip: n === null ? name : t('sidebar.rail.tooltip', { name, info: n }),
      icon:
        tab === 'claude' ? (
          <ClaudeIcon size={16} className={headingStyles.aiIcon} />
        ) : tab === 'questions' ? (
          <QuestionsIcon size={16} className={headingStyles.aiIcon} />
        ) : (
          <SuggestionsIcon size={16} className={headingStyles.aiIcon} />
        ),
      // The chat is in the DOM only while it is the shown tab (the others stay mounted, hidden).
      controls: tab === 'claude' && shown !== 'claude' ? undefined : rightPanelBodyId(tab),
      mark: tab === 'suggestions' && info.suggestionsCount > 0 ? 'ai' : null,
    };
  });
  return createPortal(
    <SidebarRail items={items} active={shown} onSelect={(id) => toggle(id, shown)} side="right" label={t('rightPanel.rail')} />,
    railHost,
  );
}
