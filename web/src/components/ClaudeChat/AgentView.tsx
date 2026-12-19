import { useT } from '../../i18n';
import { type AgentState, agentTimelineState, type ChatState } from '../../lib/claudeChat';
import { agentLabel } from '../../lib/claudeChatAgents';
import { AgentLine } from './AgentLine';
import { ChatTimeline } from './ChatTimeline';
import styles from './ClaudeChat.module.css';

interface Props {
  state: ChatState;
  agent: AgentState;
  onViewAgents: (path: string[]) => void;
  onOpenAgent: (toolUseId: string, nested: boolean) => void;
  onAgentInlineShown?: (toolUseId: string) => void;
}

/** A sub-agent's conversation (docs/design.md §71): the header (back, the path, what it is, its status) and
 * the same timeline as the parent's, with no rewind buttons and no box. */
export function AgentView({ state, agent, onViewAgents, onOpenAgent, onAgentInlineShown }: Props) {
  const t = useT();
  const timeline = agentTimelineState(state, agent);
  const note =
    agent.history === 'unavailable' && agent.status === 'running'
      ? t('claudeChat.agent.unavailable')
      : agent.history === 'loading'
        ? t('claudeChat.agent.loading')
        : t('claudeChat.agent.empty');
  return (
    <>
      <div className={styles.agentHeader} data-agent-header>
        <nav className={styles.agentCrumb} aria-label={t('claudeChat.agent.path')}>
          {state.view.map((id, i) => {
            const a = state.agents[id];
            const name = a === undefined ? id : agentLabel(a);
            const last = i === state.view.length - 1;
            return (
              <span key={id} className={styles.agentCrumb}>
                {i > 0 && <span aria-hidden="true">›</span>}
                {last ? (
                  <span className={styles.agentCrumbCurrent} aria-current="page">{name}</span>
                ) : (
                  <button type="button" className={styles.agentCrumbButton} onClick={() => onViewAgents(state.view.slice(0, i + 1))}>
                    {name}
                  </button>
                )}
              </span>
            );
          })}
        </nav>
        {agent.subagentType !== null && <span className={styles.agentMeta}>{t('claudeChat.agent.typeOf', { type: agent.subagentType })}</span>}
        <AgentLine agent={agent} className={styles.agentMetaStatus} />
      </div>
      <ChatTimeline key={agent.agentId} state={timeline} onAgentInlineShown={onAgentInlineShown} onAnswer={noAnswer} onOpenAgent={(toolUseId) => onOpenAgent(toolUseId, true)} emptyNote={note} />
    </>
  );
}

function noAnswer() {
  // A sub-agent's view has no permission cards: the requests are the parent's.
}
