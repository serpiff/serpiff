// Sub-agents in the chat (docs/design.md §71): the reducer's side (what goes to a sub-agent and not
// the parent, `task` laid over, the history and the live events laid over each other, a kill with
// the process) and the words of the status line.

import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import {
  type AgentState,
  agentTimelineState,
  backgroundAgents,
  type ChatAction,
  type ChatState,
  chatReducer,
  initialChatState,
  LIVE_MAX,
  openAgentRequest,
  type ServerEvent,
  viewedAgent,
} from './claudeChat';
import { agentStatusLine, backgroundDetail, formatTokens } from './claudeChatAgents';

const en = translator('en');
const ja = translator('ja');

function run(events: (ServerEvent | ChatAction)[], from: ChatState = { ...initialChatState(), ready: true, running: true }, at = 1000): ChatState {
  return events.reduce<ChatState>(
    (s, e) => chatReducer(s, 'type' in e && ACTIONS.has(e.type) ? (e as ChatAction) : { type: 'server', event: e as ServerEvent, at }),
    from,
  );
}
const ACTIONS: ReadonlySet<string> = new Set(['openAgent', 'viewAgents', 'agentRetry', 'agentInlineShown', 'select', 'newConversation', 'open']);

const task = (over: Partial<Extract<ServerEvent, { type: 'task' }>> = {}): ServerEvent => ({ type: 'task', agent_id: 'a1', status: 'running', ...over });
const say = (uuid: string, text: string, agent = 'a1'): ServerEvent => ({
  type: 'assistant',
  message_id: `m-${uuid}`,
  content: [{ type: 'text', markdown: text, html: `<p>${text}</p>` }],
  agent_id: agent,
  uuid,
});
const toolUse = (uuid: string, id: string, name = 'Read', input: unknown = { file_path: '/w/a.txt' }, agent = 'a1'): ServerEvent => ({
  type: 'assistant',
  message_id: `m-${uuid}`,
  content: [{ type: 'tool_use', id, name, input }],
  agent_id: agent,
  uuid,
});
const started = task({ tool_use_id: 'tu1', description: 'read a', subagent_type: 'general-purpose', background: false, depth: 1 });
const open1: ChatAction = { type: 'openAgent', toolUseId: 'tu1' };
const agent = (s: ChatState, id = 'a1'): AgentState => s.agents[id];
const texts = (a: AgentState) => a.items.map((i) => (i.kind === 'assistant' ? i.markdown : i.kind === 'user' ? `> ${i.text}` : i.kind === 'tool' ? `tool:${i.toolUseId}` : i.kind));

describe('a sub-agent is not the parent', () => {
  it('keeps its messages out of the parent items and does not make the parent busy', () => {
    const s = run([
      started,
      say('u1', 'child says'),
      { type: 'agent_prompt', agent_id: 'a1', uuid: 'u0', text: 'do it' },
      toolUse('u2', 'c1'),
      { type: 'tool_result', tool_use_id: 'c1', content: 'ok', truncated: false, is_error: false, agent_id: 'a1', uuid: 'u3' },
      open1,
    ]);
    expect(s.items).toEqual([]);
    expect(s.busy).toBe(false);
    expect(texts(agent(s))).toEqual(['child says', '> do it', 'tool:c1']);
    // The prompt is the parent's own text, not rendered by the server: no `html` (Issue #1433).
    const prompt = agent(s).items[1];
    expect(prompt.kind === 'user' && 'html' in prompt).toBe(false);
    const tool = agent(s).items[2];
    expect(tool.kind === 'tool' && tool.result?.content).toBe('ok');
  });

  it('keeps a result with the parent tool of the same id apart from the child tool', () => {
    const s = run([
      { type: 'assistant', message_id: 'p', content: [{ type: 'tool_use', id: 'p1', name: 'Bash', input: {} }] },
      started,
      toolUse('u2', 'c1'),
      { type: 'tool_result', tool_use_id: 'c1', content: 'x', truncated: false, is_error: false, agent_id: 'a1', uuid: 'u3' },
    ]);
    const parentTool = s.items[0];
    expect(parentTool.kind === 'tool' && parentTool.result).toBeNull();
  });

  it('drops messages of a sub-agent that no task announced', () => {
    const s = run([say('u1', 'who')]);
    expect(s.items).toEqual([]);
    expect(s.agents).toEqual({});
  });

  it('shows the last report of a child as its assistant text', () => {
    const s = run([started, say('u9', 'final report'), open1]);
    expect(texts(agent(s))).toEqual(['final report']);
  });
});

describe('task', () => {
  it('lays the values that come over the earlier ones', () => {
    const s = run([
      started,
      task({ activity: 'Reading a.txt', tool_uses: 1, tokens: 1200, duration_ms: 1500 }),
      task({ tool_uses: 2 }),
    ]);
    expect(agent(s)).toMatchObject({
      toolUseId: 'tu1',
      description: 'read a',
      subagentType: 'general-purpose',
      depth: 1,
      status: 'running',
      activity: 'Reading a.txt',
      toolUses: 2,
      tokens: 1200,
      durationMs: 1500,
    });
  });

  it('keeps one state for each agent_id', () => {
    const s = run([started, task({ agent_id: 'a2', tool_use_id: 'tu2', description: 'read b' })]);
    expect(Object.keys(s.agents)).toEqual(['a1', 'a2']);
  });

  it('forgets the activity when it ends, and stops the clock where it is when no duration came', () => {
    const s = run([task({ activity: 'Reading', duration_ms: 1000 })], undefined, 5000);
    const done = run([task({ status: 'completed' })], s, 7500);
    expect(agent(done)).toMatchObject({ status: 'completed', activity: null, durationMs: 3500 });
  });

  it('takes the status of a failure and a stop', () => {
    expect(agent(run([started, task({ status: 'failed' })])).status).toBe('failed');
    expect(agent(run([started, task({ status: 'killed' })])).status).toBe('killed');
  });

  it('marks a sub-agent still running as killed when the process exits, and leaves finished ones', () => {
    const s = run([started, task({ agent_id: 'a2', status: 'completed' }), { type: 'exited', code: 0, reason: '' }]);
    expect(agent(s).status).toBe('killed');
    expect(agent(s, 'a2').status).toBe('completed');
    expect(backgroundAgents(s)).toEqual([]);
  });
});

describe('opening a sub-agent', () => {
  it('shows a known sub-agent at once and asks for its history by agent_id', () => {
    const before = run([started]);
    expect(openAgentRequest(before, { toolUseId: 'tu1' })).toEqual({ type: 'agent_history', agent_id: 'a1' });
    const s = run([{ type: 'openAgent', toolUseId: 'tu1' }], before);
    expect(s.view).toEqual(['a1']);
    expect(viewedAgent(s)?.agentId).toBe('a1');
    expect(agent(s).history).toBe('loading');
    expect(openAgentRequest(s, { toolUseId: 'tu1' })).toBeNull();
  });

  it('asks by tool_use_id for one not known, and shows it when the history comes', () => {
    const before = run([{ type: 'assistant', message_id: 'p', content: [{ type: 'tool_use', id: 'tu9', name: 'Agent', input: {} }] }]);
    expect(openAgentRequest(before, { toolUseId: 'tu9' })).toEqual({ type: 'agent_history', tool_use_id: 'tu9' });
    const waiting = run([{ type: 'openAgent', toolUseId: 'tu9' }], before);
    expect(waiting.view).toEqual([]);
    expect(waiting.agentOpening).toEqual({ toolUseId: 'tu9', nested: false });
    const s = run(
      [{ type: 'agent_history', agent_id: 'a9', tool_use_id: 'tu9', description: 'old', subagent_type: 'Explore', events: [{ type: 'agent_prompt', agent_id: 'a9', uuid: 'p0', text: 'look' }, say('u1', 'found', 'a9')] }],
      waiting,
    );
    expect(s.view).toEqual(['a9']);
    expect(s.agentOpening).toBeNull();
    expect(agent(s, 'a9')).toMatchObject({ toolUseId: 'tu9', description: 'old', subagentType: 'Explore', history: 'loaded', status: 'unknown' });
    expect(texts(agent(s, 'a9'))).toEqual(['> look', 'found']);
  });

  it('opens a nested sub-agent after its parent, and the strip starts from the top', () => {
    const s = run([
      started,
      task({ agent_id: 'a2', tool_use_id: 'tu2', description: 'inner' }),
      { type: 'openAgent', toolUseId: 'tu1' },
      { type: 'openAgent', toolUseId: 'tu2', nested: true },
    ]);
    expect(s.view).toEqual(['a1', 'a2']);
    expect(run([{ type: 'viewAgents', path: ['a1'] }], s).view).toEqual(['a1']);
    expect(run([{ type: 'viewAgents', path: [] }], s).view).toEqual([]);
    expect(run([{ type: 'openAgent', agentId: 'a2' }], s).view).toEqual(['a2']);
  });

  it('opens the old name Task like Agent (the tool name is only the row, the link is the tool_use_id)', () => {
    const s = run([{ type: 'assistant', message_id: 'p', content: [{ type: 'tool_use', id: 'tu1', name: 'Task', input: {} }] }, started]);
    expect(run([{ type: 'openAgent', toolUseId: 'tu1' }], s).view).toEqual(['a1']);
  });
});

describe('history and live events', () => {
  it('lays the live events over the history by uuid, without drawing one twice', () => {
    const open = run([started, say('u1', 'one'), say('u2', 'two'), { type: 'openAgent', toolUseId: 'tu1' }]);
    expect(texts(agent(open))).toEqual(['one', 'two']);
    const s = run(
      [
        { type: 'agent_history', agent_id: 'a1', tool_use_id: 'tu1', events: [{ type: 'agent_prompt', agent_id: 'a1', uuid: 'u0', text: 'go' }, say('u1', 'one')] },
        say('u3', 'three'),
        say('u3', 'three'),
      ],
      open,
    );
    expect(texts(agent(s))).toEqual(['> go', 'one', 'two', 'three']);
    expect(agent(s).live).toEqual([]);
  });

  it('does not keep the live events once the history is in', () => {
    const s = run([started, { type: 'agent_history', agent_id: 'a1', events: [] }, say('u1', 'x')]);
    expect(agent(s).live).toEqual([]);
    expect(texts(agent(s))).toEqual(['x']);
  });

  it('leaves a finished child call with no result as one that will get none', () => {
    const s = run([task({ status: 'completed' }), { type: 'agent_history', agent_id: 'a1', events: [toolUse('u1', 'c1')] }]);
    const tool = agent(s).items[0];
    expect(tool.kind === 'tool' && tool.fromHistory).toBe(true);
  });

  it('builds the state ChatTimeline draws from the child items', () => {
    const s = run([started, say('u1', 'one'), open1]);
    const t = agentTimelineState(s, agent(s));
    expect(t.items).toHaveLength(1);
    expect(t.busy).toBe(true);
    expect(t.agents).toBe(s.agents);
  });
});

describe('unavailable', () => {
  it('keeps a sub-agent that a task announced, and counts the tries', () => {
    const open = run([started, { type: 'openAgent', toolUseId: 'tu1' }]);
    const s = run([{ type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' }, say('u1', 'live')], open);
    expect(s.view).toEqual(['a1']);
    expect(agent(s)).toMatchObject({ history: 'unavailable', tries: 1 });
    expect(texts(agent(s))).toEqual(['live']);
    expect(agent(run([{ type: 'agentRetry', agentId: 'a1' }], s)).history).toBe('loading');
    // Asked again by pressing the row once more.
    expect(openAgentRequest(s, { toolUseId: 'tu1' })).toEqual({ type: 'agent_history', agent_id: 'a1' });
  });

  it('opens the row in place when no task came either', () => {
    const open = run([{ type: 'openAgent', toolUseId: 'tu9' }]);
    const s = run([{ type: 'agent_history_unavailable', tool_use_id: 'tu9' }], open);
    expect(s.view).toEqual([]);
    expect(s.agentOpening).toBeNull();
    expect(s.agentUnavailable).toEqual(['tu9']);
    expect(openAgentRequest(s, { toolUseId: 'tu9' })).toBeNull();
  });
});

describe('leaving the conversation', () => {
  const full = () => run([started, open1]);
  it('throws the sub-agents away and goes back to the parent on a new conversation, a pick and a start that replaces it', () => {
    for (const action of [{ type: 'newConversation' }, { type: 'select', target: null }] as ChatAction[]) {
      const s = chatReducer(full(), action);
      expect(s.agents).toEqual({});
      expect(s.view).toEqual([]);
    }
    const s = run([{ type: 'started', resume: null }], full());
    expect(s.agents).toEqual({});
    expect(s.view).toEqual([]);
  });

  it('keeps the view over a reconnect: the replay lays over it, and the watched one is asked for again', () => {
    const watched = run([started, task({ agent_id: 'a2', tool_use_id: 'tu2' }), say('u1', 'x'), open1, { type: 'agent_history', agent_id: 'a1', events: [say('u1', 'x')] }]);
    const open = chatReducer(watched, { type: 'open' });
    expect(open.view).toEqual(['a1']);
    expect(open.ready).toBe(false);
    expect(agent(open)).toMatchObject({ history: 'loading', description: 'read a' });
    expect(texts(agent(open))).toEqual(['x']);
    expect(agent(open, 'a2')).toMatchObject({ history: 'none', items: [] });
    const replayed = run(
      [{ type: 'started', resume: null }, task({ tool_use_id: 'tu1', status: 'completed', duration_ms: 900 })],
      open,
    );
    expect(replayed.view).toEqual(['a1']);
    expect(agent(replayed)).toMatchObject({ status: 'completed', durationMs: 900, description: 'read a' });
    expect(viewedAgent(replayed)?.agentId).toBe('a1');
  });
});

describe('after a replay', () => {
  const replayed = (session: string | null = null): ServerEvent => ({ type: 'replayed', running: true, busy: false, session_id: session, model: null, permission_mode: null, effort: null });
  const connectedAgain = (events: (ServerEvent | ChatAction)[], from: ChatState) => run([{ type: 'open' }, { type: 'started', resume: null }, ...events], from);

  it('drops what the replay did not bring back (the server forgot it), keeps what it announced, and shortens the view', () => {
    const before = run([
      started,
      task({ agent_id: 'a2', tool_use_id: 'tu2', description: 'inner', background: true }),
      open1,
      { type: 'openAgent', toolUseId: 'tu2', nested: true },
    ]);
    expect(before.view).toEqual(['a1', 'a2']);
    // Only a1 is announced again: a2 (still running in the background strip) is gone.
    const s = connectedAgain([task({ tool_use_id: 'tu1', status: 'completed' }), replayed()], before);
    expect(Object.keys(s.agents)).toEqual(['a1']);
    expect(s.view).toEqual(['a1']);
    expect(backgroundAgents(s)).toEqual([]);
    // Nothing announced at all (restarted server): nothing is left.
    const none = connectedAgain([replayed()], before);
    expect(none.agents).toEqual({});
    expect(none.view).toEqual([]);
  });

  it('keeps a sub-agent known from a transcript only while its call is in the conversation, and the rows given up on', () => {
    const call = (id: string): ServerEvent => ({ type: 'assistant', message_id: id, content: [{ type: 'tool_use', id, name: 'Agent', input: {} }] });
    let before = run([call('tu9'), call('tu8'), { type: 'agent_history', agent_id: 'a9', tool_use_id: 'tu9', events: [] }, { type: 'agent_history', agent_id: 'a8', tool_use_id: 'tu8', events: [] }]);
    before = run([{ type: 'agent_history_unavailable', tool_use_id: 'tuX' }, { type: 'agent_history_unavailable', tool_use_id: 'tu9' }], before);
    expect(before.agentUnavailable).toEqual(['tuX', 'tu9']);
    const s = connectedAgain([call('tu9'), replayed()], before);
    expect(Object.keys(s.agents)).toEqual(['a9']);
    expect(s.agentUnavailable).toEqual(['tu9']);
  });

  it('keeps a sub-agent inside a watched one known from its transcript only, with the rows given up on there', () => {
    const call = (id: string): ServerEvent => ({ type: 'assistant', message_id: id, content: [{ type: 'tool_use', id, name: 'Agent', input: {} }] });
    const before = run([
      call('tu1'),
      { type: 'agent_history', agent_id: 'a1', tool_use_id: 'tu1', events: [{ ...call('tu2'), agent_id: 'a1', uuid: 'n1' } as ServerEvent, { ...call('tu3'), agent_id: 'a1', uuid: 'n2' } as ServerEvent] },
      { type: 'agent_history', agent_id: 'a2', tool_use_id: 'tu2', events: [] },
      { type: 'agent_history_unavailable', tool_use_id: 'tu3' },
      { type: 'openAgent', agentId: 'a1' },
      { type: 'openAgent', agentId: 'a2', nested: true },
    ]);
    expect(before.view).toEqual(['a1', 'a2']);
    // a1 is announced again (its transcript is the only thing that says it has an a2 inside); a2 is not.
    const s = connectedAgain([call('tu1'), task({ tool_use_id: 'tu1', status: 'completed' }), replayed()], before);
    expect(Object.keys(s.agents).sort()).toEqual(['a1', 'a2']);
    expect(s.view).toEqual(['a1', 'a2']);
    expect(s.agentUnavailable).toEqual(['tu3']);
  });

  it('throws everything away when the replay is of another conversation', () => {
    const before = run([{ type: 'init', session_id: 's1', model: 'm', permission_mode: 'default', cwd: '/w' }, started, open1, { type: 'agent_history_unavailable', tool_use_id: 'tuX' }]);
    const same = connectedAgain([task({ tool_use_id: 'tu1' }), replayed('s1')], before);
    expect(same.view).toEqual(['a1']);
    const other = connectedAgain([task({ tool_use_id: 'tu1' }), replayed('s2')], before);
    expect(other.agents).toEqual({});
    expect(other.view).toEqual([]);
    expect(other.agentUnavailable).toEqual([]);
    // Not known which one it is: nothing is thrown away for it.
    expect(connectedAgain([task({ tool_use_id: 'tu1' }), replayed(null)], before).view).toEqual(['a1']);
  });
});

describe('details', () => {
  it('puts the events that came before a cut history after its last known one, not at its end', () => {
    // The server cut the first rows of a long conversation (the instruction stays): u0, then u398..u799.
    const live = Array.from({ length: 800 }, (_, i) => say(`u${i}`, `t${i}`));
    const history: ServerEvent[] = [{ type: 'agent_prompt', agent_id: 'a1', uuid: 'p', text: 'go' }, ...live.slice(398, 700)];
    let s = run([started, ...live.slice(0, 750)]);
    s = run([open1, { type: 'agent_history', agent_id: 'a1', events: history }, ...live.slice(750)], s);
    const order = agent(s).items.map((i) => (i.kind === 'assistant' ? Number(i.markdown.slice(1)) : -1));
    // Ordered, with nothing from before the cut after it.
    expect(order[0]).toBe(-1);
    expect(order.slice(1)).toEqual(Array.from({ length: 800 - 398 }, (_, i) => i + 398));
  });

  it('puts all the earlier events after a history that has none of them', () => {
    const s = run([started, say('u1', 'a'), open1, { type: 'agent_history', agent_id: 'a1', events: [say('u0', 'old')] }]);
    expect(texts(agent(s))).toEqual(['old', 'a']);
  });

  it('does not wind the clock back with the number a replay kept', () => {
    const before = run([task({ duration_ms: 1000 })], undefined, 10_000);
    const open = chatReducer(before, { type: 'open' });
    const s = run([{ type: 'started', resume: null }, task({ duration_ms: 3000 })], open, 15_000);
    // 1 s at 10 s, and 5 s have passed here: more than the 3 s the server kept.
    expect(agent(s).durationMs).toBe(6000);
    const later = run([{ type: 'started', resume: null }, task({ duration_ms: 9000 })], open, 15_000);
    expect(agent(later).durationMs).toBe(9000);
    // Live (ready) numbers are taken as they are.
    expect(agent(run([task({ duration_ms: 500 })], before, 15_000)).durationMs).toBe(500);
  });

  it('opens a finished sub-agent without a record in place only for the one who was in its view', () => {
    const done = task({ tool_use_id: 'tu1', status: 'completed', duration_ms: 1000 });
    const late = run([done, { type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' }]);
    expect(late.agentUnavailable).toEqual(['tu1']);
    expect(late.agentInlineOpen).toEqual([]);
    const viewed = run([done, open1, { type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' }]);
    expect(viewed.agentInlineOpen).toEqual(['tu1']);
  });

  it('opens a late unavailable row in place only for the press that is waited for', () => {
    let s = run([{ type: 'openAgent', toolUseId: 'tuA' }, { type: 'openAgent', toolUseId: 'tuB' }]);
    s = run([{ type: 'agent_history_unavailable', tool_use_id: 'tuA' }], s);
    expect(s.agentUnavailable).toEqual(['tuA']);
    expect(s.agentInlineOpen).toEqual([]);
    expect(s.agentOpening?.toolUseId).toBe('tuB');
    s = run([{ type: 'agent_history_unavailable', tool_use_id: 'tuB' }], s);
    expect(s.agentInlineOpen).toEqual(['tuB']);
  });

  it('opens a row given up on once: until it says it has', () => {
    const s = run([task({ tool_use_id: 'tu1', status: 'completed' }), open1, { type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' }]);
    expect(s.agentInlineOpen).toEqual(['tu1']);
    const shown = run([{ type: 'agentInlineShown', toolUseId: 'tu1' }], s);
    expect(shown.agentInlineOpen).toEqual([]);
    expect(shown.agentUnavailable).toEqual(['tu1']);
  });


  it('draws the several results of one user line (the same uuid) all', () => {
    const result = (id: string): ServerEvent => ({ type: 'tool_result', tool_use_id: id, content: id, truncated: false, is_error: false, agent_id: 'a1', uuid: 'same' });
    const s = run([started, toolUse('u1', 'c1'), toolUse('u2', 'c2'), open1, result('c1'), result('c2'), result('c2')]);
    const results = agent(s).items.map((i) => (i.kind === 'tool' ? i.result?.content : null));
    expect(results).toEqual(['c1', 'c2']);
    // And in the history, laid over by the same keys.
    const h = run([{ type: 'agent_history', agent_id: 'a1', events: [toolUse('u1', 'c1'), toolUse('u2', 'c2'), result('c1'), result('c2')] }, result('c1'), result('c2')], s);
    expect(h.agents.a1.items.map((i) => (i.kind === 'tool' ? i.result?.content : null))).toEqual(['c1', 'c2']);
  });

  it('keeps only the events of a sub-agent that was never opened, up to LIVE_MAX', () => {
    const events = Array.from({ length: LIVE_MAX + 5 }, (_, i) => say(`u${i}`, `t${i}`));
    const s = run([started, ...events]);
    expect(agent(s).items).toEqual([]);
    expect(agent(s).live).toHaveLength(LIVE_MAX);
    // Opened: they become its items.
    expect(agent(run([open1], s)).items).toHaveLength(LIVE_MAX);
  });

  it('goes on with the press of the last row when one was pressed before the answer to another', () => {
    const calls = (id: string) => ({ type: 'assistant', message_id: id, content: [{ type: 'tool_use', id, name: 'Agent', input: {} }] }) as ServerEvent;
    let s = run([calls('tuA'), calls('tuB'), { type: 'openAgent', toolUseId: 'tuA' }]);
    expect(openAgentRequest(s, { toolUseId: 'tuA' })).toBeNull();
    expect(openAgentRequest(s, { toolUseId: 'tuB' })).toEqual({ type: 'agent_history', tool_use_id: 'tuB' });
    s = run([{ type: 'openAgent', toolUseId: 'tuB' }], s);
    expect(s.agentOpening?.toolUseId).toBe('tuB');
    // The answer for A does not open it (B was pressed last), B's does.
    s = run([{ type: 'agent_history', agent_id: 'aA', tool_use_id: 'tuA', events: [] }], s);
    expect(s.view).toEqual([]);
    expect(s.agentOpening?.toolUseId).toBe('tuB');
    s = run([{ type: 'agent_history', agent_id: 'aB', tool_use_id: 'tuB', events: [] }], s);
    expect(s.view).toEqual(['aB']);
    expect(s.agentOpening).toBeNull();
  });

  it('opens the sub-agent a task announced while the press waited, when the answer is unavailable', () => {
    const s = run([
      { type: 'openAgent', toolUseId: 'tu1' },
      started,
      { type: 'agent_history_unavailable', tool_use_id: 'tu1' },
    ]);
    expect(s.view).toEqual(['a1']);
    expect(s.agentOpening).toBeNull();
    expect(agent(s).history).toBe('unavailable');
  });

  it('does not change the view for the history of a sub-agent not being opened', () => {
    const s = run([started, { type: 'agent_history', agent_id: 'a1', events: [say('u1', 'x')] }]);
    expect(s.view).toEqual([]);
    expect(agent(s).history).toBe('loaded');
  });

  it('keeps the sub-agents when the parent history comes', () => {
    const s = run([started, { type: 'history', events: [{ type: 'user', text: 'hi' }] }]);
    expect(s.items).toHaveLength(1);
    expect(Object.keys(s.agents)).toEqual(['a1']);
  });

  it('leaves a finished sub-agent that has no record: back above it, and the row opens in place', () => {
    let s = run([started, task({ agent_id: 'a2', tool_use_id: 'tu2', status: 'completed' }), open1, { type: 'openAgent', toolUseId: 'tu2', nested: true }]);
    expect(s.view).toEqual(['a1', 'a2']);
    s = run([{ type: 'agent_history_unavailable', agent_id: 'a2', tool_use_id: 'tu2' }], s);
    expect(s.view).toEqual(['a1']);
    expect(s.agentUnavailable).toEqual(['tu2']);
    // A running one stays, with what comes.
    const running = run([started, open1, { type: 'agent_history_unavailable', agent_id: 'a1' }]);
    expect(running.view).toEqual(['a1']);
    expect(running.agentUnavailable).toEqual([]);
  });

  it('opens one finished from a press whose answer says unavailable, back to the parent', () => {
    const s = run([task({ tool_use_id: 'tu1', status: 'failed' }), open1, { type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' }]);
    expect(s.view).toEqual([]);
    expect(s.agentUnavailable).toEqual(['tu1']);
    expect(s.agentOpening).toBeNull();
  });

  it('says nothing of the status of a sub-agent known only from a transcript', () => {
    const s = run([{ type: 'agent_history', agent_id: 'a9', events: [] }]);
    expect(agentStatusLine(s.agents.a9, 0, en)).toBe('');
  });

  it('says one tool call in the singular in English', () => {
    const s = run([task({ tool_uses: 1 })]);
    expect(agentStatusLine(s.agents.a1, 0, en)).toBe('Running · 1 tool call · 0:00');
  });
});

describe('words', () => {
  const base: AgentState = {
    agentId: 'a1', toolUseId: 'tu1', description: 'read a', subagentType: null, background: false, depth: 1, status: 'running',
    activity: 'Reading a.txt', toolUses: 3, tokens: 18500, durationMs: 4000, durationAt: 10_000, items: [], nextId: 1, seen: {}, live: [], history: 'none', tries: 0, endRetried: false,
  };

  it('says the running line with the clock moving', () => {
    expect(agentStatusLine(base, 10_000, ja)).toBe('実行中 · ツール3回 · 18.5k tokens · 0:04 · Reading a.txt');
    expect(agentStatusLine(base, 12_400, ja)).toBe('実行中 · ツール3回 · 18.5k tokens · 0:06 · Reading a.txt');
    expect(agentStatusLine({ ...base, toolUses: null, tokens: null, activity: null }, 10_000, en)).toBe('Running · 0:04');
  });

  it('says the finished lines; the clock stops', () => {
    const done = { ...base, status: 'completed' as const, durationMs: 4200, activity: null };
    expect(agentStatusLine(done, 99_999, ja)).toBe('完了 · ツール3回 · 4.2秒');
    expect(agentStatusLine({ ...done, status: 'failed' }, 0, ja)).toBe('失敗 · ツール3回 · 4.2秒');
    expect(agentStatusLine({ ...done, status: 'killed', durationMs: 65_000 }, 0, ja)).toBe('中止 · ツール3回 · 1分5秒');
    expect(agentStatusLine({ ...done, toolUses: null, durationMs: 0 }, 0, ja)).toBe('完了');
  });

  it('formats tokens and the background strip', () => {
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(18_500)).toBe('18.5k');
    expect(formatTokens(2_000)).toBe('2k');
    expect(backgroundDetail({ ...base, durationMs: 2000, activity: 'Reading b.txt' }, 10_000)).toBe('0:02 · Reading b.txt');
    expect(backgroundDetail({ ...base, durationMs: 2000, activity: null }, 12_000)).toBe('0:04');
    expect(formatTokens(999_949)).toBe('999.9k');
    expect(formatTokens(999_950)).toBe('1M');
    expect(formatTokens(1_250_000)).toBe('1.3M');
  });
});
