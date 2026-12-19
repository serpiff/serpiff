import { useEffect, useId, useState } from 'react';

import { useT } from '../../i18n';
import { type AgentState, type ChatItem, inputText, isAgentTool, toolTarget } from '../../lib/claudeChat';
import { Chevron } from '../Chevron/Chevron';
import { AgentLine } from './AgentLine';
import styles from './ClaudeChat.module.css';

type ToolItem = Extract<ChatItem, { kind: 'tool' }>;

function ToolIcon() {
  return (
    <svg viewBox="0 0 16 16" width={13} height={13} className={styles.toolIcon} aria-hidden="true" focusable="false">
      <path
        d="M10.5 2.5a3.5 3.5 0 0 0-3.2 4.9L2.5 12.2a1.1 1.1 0 0 0 1.6 1.6l4.8-4.8a3.5 3.5 0 0 0 4.9-3.2l-2 2-1.9-.5-.5-1.9 2-2a3.5 3.5 0 0 0-1.4-.4Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * A tool call between the bubbles (docs/design.md §47 "画面"): one line, icon + tool name + its
 * target (`Read src/a.rs`). Pressing it opens the input and the result (the first 2 KB, which is
 * all the server sends). `working`: a turn is still going, so a missing result may yet come.
 */
export function ToolRow({
  item,
  cwd,
  working = false,
  agent,
  onOpenAgent,
  agentUnavailable = false,
  opening = false,
  inlineOpen = false,
  onInlineShown,
}: {
  item: ToolItem;
  cwd: string | null;
  working?: boolean;
  /** The sub-agent this `Agent` call started (§71): its status is on the row. */
  agent?: AgentState;
  /** Pressing an `Agent` row switches the chat to the sub-agent (§71); without it, or once `agentUnavailable`, the row opens in place. */
  onOpenAgent?: (toolUseId: string) => void;
  /** There is no sub-agent to show for this call: it opens in place. */
  agentUnavailable?: boolean;
  /** The row was pressed and the sub-agent is being looked for. */
  opening?: boolean;
  /** Open now, once (the sub-agent was given up on): `onInlineShown` says it has, so a later drawing does not open it again. */
  inlineOpen?: boolean;
  onInlineShown?: (toolUseId: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(inlineOpen);
  // `inlineOpen` comes after a press: the row opens at once, then toggles as any row.
  const [seenInline, setSeenInline] = useState(inlineOpen);
  if (inlineOpen !== seenInline) {
    setSeenInline(inlineOpen);
    if (inlineOpen) setOpen(true);
  }
  useEffect(() => {
    if (inlineOpen) onInlineShown?.(item.toolUseId);
  }, [inlineOpen, onInlineShown, item.toolUseId]);
  const statusId = useId();
  const opensAgent = onOpenAgent !== undefined && isAgentTool(item.name) && !agentUnavailable;
  const bodyId = useId();
  const target = toolTarget(item.name, item.input, cwd);
  return (
    <div className={styles.tool} data-chat-tool>
      <button
        type="button"
        className={styles.toolHead}
        {...(opensAgent
          ? { 'data-agent-open': item.toolUseId, 'aria-label': t('claudeChat.agent.openLabel', { name: target === '' ? item.name : target }), 'aria-busy': opening, ...(agent !== undefined && agent.status !== 'unknown' ? { 'aria-describedby': statusId } : {}) }
          : { 'aria-expanded': open, 'aria-controls': bodyId })}
        onClick={() => (opensAgent ? onOpenAgent(item.toolUseId) : setOpen(!open))}
      >
        {opensAgent ? <span aria-hidden="true" className={styles.agentChevron}>›</span> : <Chevron open={open} size={10} />}
        <ToolIcon />
        <span className={styles.toolName}>{item.name}</span>
        {target !== '' && <span className={styles.toolTarget}>{target}</span>}
        {agent !== undefined && <AgentLine agent={agent} id={statusId} className={styles.agentStatus} />}
      </button>
      {open && (
        <div className={styles.toolBody} id={bodyId}>
          <span className={styles.toolLabel}>{t('claudeChat.tool.input')}</span>
          <pre className={styles.pre}>{inputText(item.input)}</pre>
          <span className={item.result?.isError ? `${styles.toolLabel} ${styles.toolError}` : styles.toolLabel}>
            {item.result?.isError ? t('claudeChat.tool.resultError') : t('claudeChat.tool.result')}
          </span>
          {item.result === null ? (
            <span className={styles.toolLabel}>{working && !item.fromHistory ? t('claudeChat.tool.noResult') : t('claudeChat.tool.noResultEver')}</span>
          ) : (
            <pre className={styles.pre}>
              {item.result.content}
              {item.result.truncated && `\n${t('claudeChat.tool.truncated')}`}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
