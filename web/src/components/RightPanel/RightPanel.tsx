import { useState } from 'react';

import { useT } from '../../i18n';
import { closeRightPanelFromButton } from '../../lib/rightPanelFocus';
import { rightPanelBodyId, type RightPanelTab } from '../../lib/rightPanel';
import { useAppStore } from '../../store';
import { ClaudeChat } from '../ClaudeChat/ClaudeChat';
import { ClaudeIcon } from '../Icons/ClaudeIcon';
import { CloseButton } from '../IconButton/CloseButton';
import { QuestionsIcon } from '../Icons/QuestionsIcon';
import { SuggestionsIcon } from '../Icons/SuggestionsIcon';
import { QuestionsPanel } from '../Sidebar/QuestionsPanel';
import { SuggestionsPanel } from '../Sidebar/SuggestionsPanel';
import { SuggestionsRunButton } from '../Sidebar/SuggestionsRunButton';
import headingStyles from '../Sidebar/PanelHeading.module.css';
import { useRightPanelInfo, useShownRightTab } from './useRightPanelInfo';
import styles from './RightPanel.module.css';

/**
 * The right panel's column (docs/design.md §47, §13「レールと 1 区画ずつの表示」): a one-row heading
 * (icon, name, the right-end info and buttons, and the close button — the left panel's heading),
 * then the shown tab's content: the Claude chat, Suggestions (§24) or Questions (§41). The rail
 * at the window's edge is the tab strip.
 *
 * Suggestions and Questions stay mounted, hidden (`display: none`, like the left sidebar's
 * panels that are not open), while another tab is shown and also while the panel is closed
 * (`hidden`: no width, not in the Tab order), so what they remember (the Denied list, the opened
 * older threads, per-row errors, the scroll) survives. Only the Claude chat is mounted when it is
 * the shown tab and the panel is open, so its connection lives only then (it closes, the process
 * stays, when the panel closes or another tab is shown, §47 server). `sessionId` null (no
 * session) draws the heading only.
 */
export function RightPanel({ width, sessionId = null, hidden = false }: { width: number; sessionId?: number | null; hidden?: boolean }) {
  const t = useT();
  const shown = useShownRightTab() ?? 'claude';
  // The heading icon's entrance (§14: drawn once when the panel is opened): one replay counter per
  // tab, bumped only when the SAVED tab changes to a tab (the rail, whatever opened or switched to
  // it), compared during render like the left side's. Not on first mount and not when only what is
  // drawn changes (the Commits fallback). Claude's icon is static, so only the sparkle icons use it.
  const saved = useAppStore((s) => s.rightPanelTab);
  const [plays, setPlays] = useState<Record<RightPanelTab, number>>({ claude: 0, suggestions: 0, questions: 0 });
  const [lastSaved, setLastSaved] = useState(saved);
  if (lastSaved !== saved) {
    setLastSaved(saved);
    if (saved !== null) setPlays((p) => ({ ...p, [saved]: p[saved] + 1 }));
  }
  const tab = (id: RightPanelTab) => (id === shown ? styles.tab : `${styles.tab} ${styles.tabHidden}`);
  return (
    <aside
      className={hidden ? `${styles.panel} ${styles.panelHidden}` : styles.panel}
      style={{ width }}
      aria-label={t('rightPanel.panel')}
      data-right-panel
      {...(hidden ? { 'data-closed': '' } : {})}
    >
      <Heading tab={shown} sessionId={sessionId} plays={plays[shown]} />
      <div className={styles.body}>
        {sessionId !== null && (
          <>
            {shown === 'claude' && !hidden && (
              <div className={tab('claude')} id={rightPanelBodyId('claude')} data-right-panel-body="claude">
                <ClaudeChat sessionId={sessionId} />
              </div>
            )}
            {/* `key={sessionId}`: nothing of the previous session carries over. */}
            <div className={tab('suggestions')} id={rightPanelBodyId('suggestions')} data-right-panel-body="suggestions">
              <SuggestionsPanel key={sessionId} sessionId={sessionId} />
            </div>
            <div className={tab('questions')} id={rightPanelBodyId('questions')} data-right-panel-body="questions">
              <QuestionsPanel key={sessionId} sessionId={sessionId} />
            </div>
          </>
        )}
      </div>
    </aside>
  );
}

function Heading({ tab, sessionId, plays }: { tab: RightPanelTab; sessionId: number | null; plays: number }) {
  const t = useT();
  const name = t(`rightPanel.tab.${tab}`);
  return (
    <div className={headingStyles.pheadRow} data-right-panel-heading>
      <div className={headingStyles.pheadMain}>
        {tab === 'claude' ? (
          <ClaudeIcon size={14} className={headingStyles.aiIcon} />
        ) : tab === 'questions' ? (
          <QuestionsIcon key={`${tab}-${plays}`} size={14} play={plays > 0} className={headingStyles.aiIcon} />
        ) : (
          <SuggestionsIcon key={`${tab}-${plays}`} size={14} play={plays > 0} className={headingStyles.aiIcon} />
        )}
        <span className={headingStyles.plabel}>{name}</span>
        {sessionId !== null && tab !== 'claude' && <Info tab={tab} sessionId={sessionId} />}
      </div>
      {sessionId !== null && tab === 'suggestions' && <RunButton sessionId={sessionId} />}
      <CloseButton className={headingStyles.sidebarClose} focusRing="inside" onClick={(e) => closeRightPanelFromButton(e.currentTarget)} label={t('rightPanel.close')} />
    </div>
  );
}

/** The right-end count: Suggestions' unprocessed (open and current), Questions' current threads. */
function Info({ tab, sessionId }: { tab: 'suggestions' | 'questions'; sessionId: number }) {
  const info = useRightPanelInfo(sessionId);
  const loaded = tab === 'suggestions' ? info.suggestionsLoaded : info.questionsLoaded;
  if (!loaded) return null;
  return (
    <span className={`${headingStyles.pcount} ${headingStyles.pcountAi}`}>
      {tab === 'suggestions' ? info.suggestionsCount : info.questionsCount}
    </span>
  );
}

function RunButton({ sessionId }: { sessionId: number }) {
  const setSuggestionRunDialogOpen = useAppStore((s) => s.setSuggestionRunDialogOpen);
  const { suggestionsRunning } = useRightPanelInfo(sessionId);
  return <SuggestionsRunButton running={suggestionsRunning} onOpenDialog={() => setSuggestionRunDialogOpen(true)} />;
}
