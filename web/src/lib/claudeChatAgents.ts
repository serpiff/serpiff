// The words of the sub-agent status (docs/design.md §71): the one line of an `Agent` row, the clock
// of a running one, and the labels of the view's header. Pure, like `claudeChat.ts`.

import type { T } from '../i18n';
import { type AgentState, agentElapsedMs, type AgentStatus } from './claudeChat';

const STATUS_KEYS = {
  running: 'claudeChat.agent.status.running',
  completed: 'claudeChat.agent.status.completed',
  failed: 'claudeChat.agent.status.failed',
  killed: 'claudeChat.agent.status.killed',
} as const satisfies Record<AgentStatus, string>;

export function agentStatusLabel(status: AgentStatus, t: T): string {
  return t(STATUS_KEYS[status]);
}

/** The name a sub-agent goes by: what it was asked to do in a few words, else its kind, else its id. */
export function agentLabel(agent: AgentState): string {
  return agent.description ?? agent.subagentType ?? agent.agentId;
}

/** `18.5k`, `1.2M`; plain below a thousand. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  // 999,950 and up round to 1000k: that is 1M.
  if (Math.round(n / 100) / 10 < 1000) return `${(Math.round(n / 100) / 10).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/** The clock of a running one, `0:04`, `12:05`. */
export function formatClock(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** How long a finished one took: `4.2秒`, `1分5秒`. */
export function formatTook(ms: number, t: T): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return t('claudeChat.agent.seconds', { s: s.toFixed(1) });
  const whole = Math.round(s);
  return t('claudeChat.agent.minutes', { m: Math.floor(whole / 60), s: whole % 60 });
}

/** The line of an `Agent` row: `実行中 · ツール3回 · 18.5k tokens · 0:04 · Reading a.txt` while it runs,
 * `完了 · ツール3回 · 4.2秒` once it ended (a failure or a stop says so in the first word). `now`: the clock (ms). */
export function agentStatusLine(agent: AgentState, now: number, t: T): string {
  // Known from a transcript only: nothing is said about how it is doing.
  if (agent.status === 'unknown') return '';
  const running = agent.status === 'running';
  const parts = [agentStatusLabel(agent.status, t)];
  if (agent.toolUses !== null) parts.push(t(agent.toolUses === 1 ? 'claudeChat.agent.toolOne' : 'claudeChat.agent.tools', { n: agent.toolUses }));
  if (running && agent.tokens !== null) parts.push(t('claudeChat.agent.tokens', { n: formatTokens(agent.tokens) }));
  const ms = agentElapsedMs(agent, now);
  if (running) parts.push(formatClock(ms));
  else if (agent.durationMs > 0) parts.push(formatTook(ms, t));
  if (running && agent.activity !== null && agent.activity !== '') parts.push(agent.activity);
  return parts.join(' · ');
}

/** What a sub-agent's row of the strip says after its name: `0:02 · Reading b.txt`. */
export function backgroundDetail(agent: AgentState, now: number): string {
  return [formatClock(agentElapsedMs(agent, now)), ...(agent.activity !== null && agent.activity !== '' ? [agent.activity] : [])].join(' · ');
}
