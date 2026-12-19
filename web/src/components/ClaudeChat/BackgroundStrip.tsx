import { useT } from '../../i18n';
import type { AgentState } from '../../lib/claudeChat';
import { agentLabel, backgroundDetail } from '../../lib/claudeChatAgents';
import { ClaudeDot } from '../ClaudeDot/ClaudeDot';
import styles from './ClaudeChat.module.css';
import { useNow } from './useNow';

/** The parent's item, shown while a sub-agent is (docs/design.md §71): its state, and a press goes back to it. */
export interface ParentItem {
  busy: boolean;
  permission: boolean;
  onBack: () => void;
}

/** The list above the box (docs/design.md §71), a row for each: a state dot, the name, and what it is doing in a quiet
 * colour. Each row is a button. While a sub-agent is shown the first is the parent (which a press goes back to);
 * then come the sub-agents running in the background (not the one shown), which a press opens. About 4 rows show before it scrolls (`.backgroundStrip` in the CSS). It holds the clock
 * itself, so only the list is drawn again every second. */
export function BackgroundStrip({ agents, parent, onOpen }: { agents: readonly AgentState[]; parent?: ParentItem; onOpen: (agentId: string) => void }) {
  const t = useT();
  const now = useNow(agents.length > 0);
  const parentMark = parent === undefined ? 'none' : parent.permission ? 'permission' : parent.busy ? 'busy' : 'none';
  const parentState = parent === undefined ? '' : t(parent.permission ? 'claudeChat.agent.parentPermission' : parent.busy ? 'claudeChat.agent.parentBusy' : 'claudeChat.agent.parentIdle');
  return (
    <div className={styles.backgroundStrip} data-agent-background>
      {parent !== undefined && (
        // The words say the state, so the dot is only decoration.
        <button type="button" className={styles.backgroundItem} title={t('claudeChat.agent.backTitle')} data-agent-parent onClick={parent.onBack}>
          <ClaudeDot mark={parentMark} />
          <span className={styles.backgroundName}>{t('claudeChat.agent.parent')}</span>
          <span className={styles.backgroundDetail}>{parentState}</span>
        </button>
      )}
      {agents.map((a) => (
        <button key={a.agentId} type="button" className={styles.backgroundItem} title={a.description ?? undefined} data-agent-background-item={a.agentId} onClick={() => onOpen(a.agentId)}>
          <ClaudeDot mark="busy" label={t('develop.mark.busy')} />
          <span className={styles.backgroundName}>{agentLabel(a)}</span>
          <span className={styles.backgroundDetail}>{backgroundDetail(a, now)}</span>
        </button>
      ))}
      {/* Always there, so that a permission request is read out when it comes. */}
      {parent !== undefined && (
        <span className={styles.visuallyHidden} aria-live="polite">
          {parent.permission ? t('claudeChat.agent.parentPermission') : ''}
        </span>
      )}
    </div>
  );
}
