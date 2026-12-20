import { useT } from '../../i18n';
import type { AgentState } from '../../lib/claudeChat';
import { agentStatusLine } from '../../lib/claudeChatAgents';
import { useNow } from './useNow';

/** The status of a sub-agent in one line (docs/design.md §71); the clock moves while it runs. */
export function AgentLine({ agent, className, id }: { agent: AgentState; className?: string; id?: string }) {
  const t = useT();
  const now = useNow(agent.status === 'running');
  const line = agentStatusLine(agent, now, t);
  if (line === '') return null;
  return (
    <span id={id} className={className} data-agent-status={agent.status}>
      {line}
    </span>
  );
}
