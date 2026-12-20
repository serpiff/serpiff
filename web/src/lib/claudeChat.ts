// The Claude chat of the right panel (docs/design.md §47, Issue #960): the pure side of the web.
// What the server sends (`crates/core/src/claude_chat/events.rs`), the state the screen is
// drawn from and the reducer that builds it, what the web sends (`ClientMessage`), and the small
// wordings (a tool row's target, a card's input summary). Framework-free, like
// `terminalConnection.ts`; the WebSocket wiring lives in `components/ClaudeChat/useClaudeChat.ts`.

import type { ScheduleDenial } from '../api/types';
import type { T } from '../i18n';
import { type AttachmentView, type ChatAttachment, type WireAttachment } from './chatAttachments';
import { isConversationSubmitKeydown } from './conversation';
import { parseRunHead, type RunTrigger } from './scheduleMarker';

// ---- What the server sends ---------------------------------------------------------------

/** One skill or command of the `commands` event (docs/design.md §73); the server fills `aliases` and the two strings, a stray frame may not. */
export interface SlashCommand {
  name: string;
  description: string;
  argument_hint: string;
  aliases: string[];
}

/** The list of skills for the box's completion, per connection (§73): `none` until asked on this connection, `loading`
 * while its answer is out, `failed` when the answer was `null` (it is asked again the next time a `/` is typed). */
export type ChatCommands = { status: 'none' } | { status: 'loading' } | { status: 'ready'; list: SlashCommand[] } | { status: 'failed' };

export type AssistantBlock =
  | { type: 'text'; markdown: string; html: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown };

/** One JSON text frame of the server (`type` in snake case). */
export type ServerEvent =
  /** `resume`: what the start continued. */
  | { type: 'started'; resume: ResumeTarget | null; ends?: StartedEnd[] }
  /** What `claude` reported or the settled value; also right after `started` (the start's own). */
  | { type: 'mode'; mode: string }
  /** What the server settled on; also right after `started` (what the start was given: the alias for a
   * start of the web or the API; a rewind's restart gives the chosen model likewise). */
  | { type: 'model'; model: string }
  /** What the server settled on (`set_effort`'s result, and right after `started`); not kept by the server apart from `replayed`. */
  | { type: 'effort'; effort: string }
  /** Which models support which efforts (docs/design.md §47 "エフォート"): about the connection, not the conversation. */
  | { type: 'models'; models: ModelEffort[] }
  | { type: 'init'; session_id: string; model: string; permission_mode: string; cwd: string }
  /** `uuid`: the id a rewind names (docs/design.md §61); absent for a message that cannot be rewound to.
   * `attachments`: absent without any. A history's image has no name, size or thumbnail. */
  | { type: 'user'; text: string; /** What the server rendered of `text` (`render_chat`, docs/design.md §47). Absent only on a sub-agent's prompt built here. */ html?: string; uuid?: string; attachments?: AttachmentView[]; /** When it was said (UTC, ISO 8601; docs/design.md §47). Absent when unknown. */ at?: string }
  /** `agent_id` / `uuid`: a sub-agent's message (docs/design.md §71): it goes to that sub-agent's view, never the parent's. */
  | { type: 'assistant'; message_id: string; content: AssistantBlock[]; agent_id?: string; uuid?: string; /** When it was said (UTC, ISO 8601; docs/design.md §47). Absent when unknown. */ at?: string }
  | { type: 'tool_result'; tool_use_id: string; content: string; truncated: boolean; is_error: boolean; agent_id?: string; uuid?: string }
  /** What a sub-agent was told to do (docs/design.md §71). */
  | { type: 'agent_prompt'; agent_id: string; uuid?: string; text: string }
  /** The state of a sub-agent: only the values that came (the web lays them over the earlier ones of the `agent_id`). */
  | {
      type: 'task';
      agent_id: string;
      tool_use_id?: string;
      description?: string;
      subagent_type?: string;
      background?: boolean;
      depth?: number;
      status: AgentStatus;
      activity?: string;
      tool_uses?: number;
      tokens?: number;
      duration_ms?: number;
    }
  /** The answer to `agent_history`: the sub-agent's conversation from its transcript (every event has `agent_id` and `uuid`). */
  | { type: 'agent_history'; agent_id: string; tool_use_id?: string; events: ServerEvent[]; description?: string; subagent_type?: string }
  | { type: 'agent_history_unavailable'; tool_use_id?: string; agent_id?: string }
  /** The skills and commands the chat's `claude` offers (docs/design.md §73); `null`: they could not be had. Not part of a replay. */
  | { type: 'commands'; commands: SlashCommand[] | null }
  | { type: 'partial'; text: string }
  /** A failed API call (docs/design.md §47, Issue #1148): `error` is claude's value, `message` its text. */
  | { type: 'api_error'; error: string; message: string }
  | {
      type: 'permission_request';
      request_id: string;
      tool_name: string;
      tool_use_id: string;
      description: string;
      input: unknown;
      always_mode: string | null;
    }
  | { type: 'permission_cancelled'; request_id: string }
  /** The answer the web gave (kept by the server, so a replay draws the card answered). */
  | { type: 'permission_answered'; request_id: string; answer: 'allowed' | 'always' | 'denied'; answers?: Record<string, string> }
  | {
      type: 'result';
      subtype: string;
      is_error: boolean;
      duration_ms: number | null;
      cost_usd: number | null;
      message: string | null;
    }
  | { type: 'exited'; code: number | null; reason: string }
  /** A `stop` is done (one per `stop`): what follows belongs to the new conversation (Issue #1174). */
  | { type: 'stopped' }
  /** A stop sent on an earlier connection forgot the conversation this one was replayed. */
  | { type: 'forgotten' }
  | { type: 'history'; events: ServerEvent[] }
  | { type: 'history_unavailable' }
  | { type: 'omitted' }
  | {
      type: 'replayed';
      running: boolean;
      busy: boolean;
      session_id: string | null;
      model: string | null;
      permission_mode: string | null;
      /** `null`: no conversation was started (or one only restored after a restart): the saved choice stays. */
      effort: string | null;
    }
  /** The answer to `rewind_preview`: what restoring the code would do. */
  | { type: 'rewind_preview'; user_message_id: string; files: RewindFiles }
  /** A rewind is done (`text`: the message to put back in the box, when the conversation was rewound).
   * `late`: the code was restored by an answer that came after the wait ended (docs/design.md §61). */
  | { type: 'rewound'; user_message_id: string; text?: string; files_changed: number; late?: boolean }
  | { type: 'error'; status: number; code: string; message: string }
  /** A scheduled run of the bot (docs/design.md §77), kept so a replay has it. The run's own `user` (with the marker line), `assistant`,
   * tool and `result` events come between `started` and `ended`. An `ended` may come without a `started` before it (after a stop cleared the events). */
  | ScheduledRunEvent;

/** An end of a run of the same conversation from before a `started` (docs/design.md §77), oldest first: the fields of the `scheduled_run` `ended` event, and `after`, the uuid of the user message the line goes after (the run's marker message; for a run that failed before its prompt was sent, the last user message before it), or null for none. */
export interface StartedEnd {
  /** What woke the bot (docs/design.md §80, §81), as in `scheduled_run`: a schedule (the default), workers that stopped or GitHub events. */
  trigger?: RunTrigger;
  /** The schedule's id; none for a worker's run. */
  schedule_id?: number;
  due: string;
  manual: boolean;
  outcome?: 'ok' | 'no_reply' | 'failed' | 'denied';
  reason?: string;
  denials?: ScheduleDenial[];
  disabled?: boolean;
  /** The workers a worker's run reported on (named only, as in `scheduled_run`). */
  workers?: { name: string; end: string; reason?: string }[];
  /** The events a GitHub run reported (named only, as in `scheduled_run`). */
  events?: { kind: string; repo: string; number: number }[];
  after: string | null;
}

/** `scheduled_run`: `phase` tells which. `outcome`, `reason` (a failure's), `denials` and `disabled` (the schedule was turned off after 5 failures) come with `ended`. */
export interface ScheduledRunEvent {
  type: 'scheduled_run';
  phase: 'started' | 'ended';
  /** What woke the bot (docs/design.md §80, §81): a schedule (the default, for an older server), workers that stopped, or events on GitHub. */
  trigger?: RunTrigger;
  /** The schedule's id; none for a worker's or a GitHub run. */
  schedule_id?: number;
  /** `YYYY-MM-DD HH:MM`, local. */
  due: string;
  manual: boolean;
  outcome?: 'ok' | 'no_reply' | 'failed' | 'denied';
  reason?: string;
  denials?: ScheduleDenial[];
  disabled?: boolean;
  /** The workers a worker's run reports on (the cards are drawn from the message's own text, so this only names them). */
  workers?: { name: string; end: string; reason?: string }[];
  /** The events a GitHub run is about (the cards are drawn from the message's own text, so this only names them). */
  events?: { kind: string; repo: string; number: number }[];
}

/** What restoring the code to before a message would do (`changed` relative to the worktree). */
export interface RewindFiles {
  can_rewind: boolean;
  error?: string;
  changed: string[];
  insertions: number;
  deletions: number;
}

const SERVER_EVENT_TYPES: ReadonlySet<string> = new Set([
  'started',
  'mode',
  'model',
  'effort',
  'models',
  'init',
  'user',
  'assistant',
  'tool_result',
  'agent_prompt',
  'task',
  'agent_history',
  'agent_history_unavailable',
  'commands',
  'partial',
  'api_error',
  'permission_request',
  'permission_cancelled',
  'permission_answered',
  'result',
  'exited',
  'stopped',
  'forgotten',
  'history',
  'history_unavailable',
  'omitted',
  'replayed',
  'rewind_preview',
  'rewound',
  'error',
  'scheduled_run',
]);

/** A text frame as an event, or `null` for anything that is not one (not JSON, an unknown
 * `type`). The fields are trusted to be what the server wrote; a missing array or string is
 * defaulted where the reducer would otherwise throw. */
export function parseServerEvent(text: string): ServerEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const type = (parsed as { type?: unknown }).type;
  if (typeof type !== 'string' || !SERVER_EVENT_TYPES.has(type)) return null;
  return parsed as ServerEvent;
}

// ---- What the web sends ------------------------------------------------------------------

export interface ResumeTarget {
  session_id: string;
  fork: boolean;
}

export type ClientMessage =
  | { type: 'start'; model: string; mode: string; effort: string; resume?: ResumeTarget }
  | { type: 'send'; text: string; attachments?: WireAttachment[] }
  | { type: 'permission'; request_id: string; allow: boolean; always?: boolean; answers?: Record<string, string> }
  | { type: 'set_model'; model: string }
  | { type: 'set_mode'; mode: string }
  | { type: 'set_effort'; effort: string }
  | { type: 'interrupt' }
  | { type: 'stop' }
  /** The conversation of a sub-agent (docs/design.md §71); `agent_id` is preferred. */
  | { type: 'agent_history'; agent_id?: string; tool_use_id?: string }
  | { type: 'rewind_preview'; user_message_id: string }
  | { type: 'rewind'; user_message_id: string; conversation: boolean; files: boolean }
  /** The skills and commands for the box's completion (docs/design.md §73); answered by `commands`, to this connection only. */
  | { type: 'list_commands' };

export function clientMessage(message: ClientMessage): string {
  return JSON.stringify(message);
}

// ---- Models and modes --------------------------------------------------------------------

/** The models the chat offers (`--model` takes the alias). */
export const CHAT_MODELS = ['fable', 'opus', 'sonnet', 'haiku'] as const;
export type ChatModel = (typeof CHAT_MODELS)[number];
export const DEFAULT_CHAT_MODEL: ChatModel = 'opus';

export function isChatModel(v: unknown): v is ChatModel {
  return typeof v === 'string' && (CHAT_MODELS as readonly string[]).includes(v);
}

export const CHAT_MODEL_LABEL: Record<ChatModel, string> = {
  fable: 'Fable',
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
};

/** The screen's modes (docs/design.md §47 "画面"). The saved preference is one of these keys;
 * `chatModeValue` is what `claude --permission-mode` takes (`dontAsk` is not offered). */
export const CHAT_MODES = ['manual', 'acceptEdits', 'plan', 'auto', 'bypass'] as const;
export type ChatMode = (typeof CHAT_MODES)[number];
export const DEFAULT_CHAT_MODE: ChatMode = 'auto';

export function isChatMode(v: unknown): v is ChatMode {
  return typeof v === 'string' && (CHAT_MODES as readonly string[]).includes(v);
}

const MODE_VALUE: Record<ChatMode, string> = {
  manual: 'default',
  acceptEdits: 'acceptEdits',
  plan: 'plan',
  auto: 'auto',
  bypass: 'bypassPermissions',
};

/** The `claude` permission mode of a screen mode. */
export function chatModeValue(mode: ChatMode): string {
  return MODE_VALUE[mode];
}

/** The screen mode of a `claude` permission mode, `null` for one the screen does not offer. */
export function chatModeOf(value: string | null): ChatMode | null {
  return CHAT_MODES.find((m) => MODE_VALUE[m] === value) ?? null;
}

/** The alias (`opus`, ...) of a model name `claude` reported (`claude-opus-4-8`, `opus[1m]`),
 * `null` when it is none of the four. */
export function chatModelOf(name: string | null): ChatModel | null {
  if (name === null) return null;
  const lower = name.toLowerCase();
  return CHAT_MODELS.find((m) => lower.includes(m)) ?? null;
}

// ---- Efforts ------------------------------------------------------------------------------

/** The efforts `claude --effort` takes, lowest first (docs/design.md §47 "エフォート"). */
export const CHAT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ChatEffort = (typeof CHAT_EFFORTS)[number];
export const DEFAULT_CHAT_EFFORT: ChatEffort = 'medium';

export function isChatEffort(v: unknown): v is ChatEffort {
  return typeof v === 'string' && (CHAT_EFFORTS as readonly string[]).includes(v);
}

/** Shown as is in both languages (like the model names). */
export const CHAT_EFFORT_LABEL: Record<ChatEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'xHigh',
  max: 'Max',
};

/** One entry of the `models` event: what a model supports. `effort_levels` is empty for a model without effort. */
export interface ModelEffort {
  value: string;
  resolved_model: string;
  effort_levels: string[];
}

/** A name without its trailing `[...]` (`opus[1m]` is `opus`, `claude-opus-4-8[1m]` is `claude-opus-4-8`). */
function withoutBrackets(name: string): string {
  return name.replace(/\[[^\]]*\]$/, '');
}

/** The efforts the model can take, lowest first; `[]` when it takes none. `reported`: the model of the running
 * conversation (`state.model`, only while it runs), looked up as a `value` and then as a `resolved_model`; else, and when
 * that finds nothing, the `alias` the reader picked is looked up as a `value`. Without a list, or for a model not in it,
 * all five (the web cannot tell). Choosing another model mid-way makes `reported` the alias, so it finds the new one. */
export function effortLevelsOf(models: ModelEffort[] | null, reported: string | null, alias: string | null): ChatEffort[] {
  if (models === null) return [...CHAT_EFFORTS];
  // An exact name first (`opus[1m]` is its own entry, whatever its place in the list), then the one without its `[...]`.
  const find = (name: string | null): ModelEffort | undefined => {
    if (name === null || name === '') return undefined;
    const key = withoutBrackets(name);
    return (
      models.find((m) => m.value === name) ??
      models.find((m) => m.resolved_model !== '' && m.resolved_model === name) ??
      models.find((m) => withoutBrackets(m.value) === key) ??
      models.find((m) => m.resolved_model !== '' && withoutBrackets(m.resolved_model) === key)
    );
  };
  const found = find(reported) ?? find(alias);
  if (found === undefined) return [...CHAT_EFFORTS];
  return CHAT_EFFORTS.filter((e) => found.effort_levels.includes(e));
}

/** The effort to show and send when `levels` is what the model takes: itself if offered, else the highest offered one below
 * it, else the lowest offered one. With no levels (not supported) it is left alone. */
export function roundEffort(effort: ChatEffort, levels: readonly ChatEffort[]): ChatEffort {
  if (levels.length === 0 || levels.includes(effort)) return effort;
  const rank = CHAT_EFFORTS.indexOf(effort);
  const below = levels.filter((l) => CHAT_EFFORTS.indexOf(l) < rank);
  return below.length > 0 ? below[below.length - 1] : levels[0];
}

// ---- The screen's state ------------------------------------------------------------------

export type PermissionStatus = 'pending' | 'allowed' | 'always' | 'denied' | 'cancelled';

/** A message typed while a permission request waited: kept whole (the files are in memory until it goes). */
export interface QueuedMessage {
  text: string;
  attachments: ChatAttachment[];
  /** Held for a scheduled run (docs/design.md §77): no process runs, so it goes through `start` (resuming) once the run has ended. */
  forRun?: true;
}

/** The run of the bot that is going (`scheduled_run` `started` without its `ended`). */
export interface ScheduledRunState {
  trigger: RunTrigger;
  /** `null` for a worker's or a GitHub run. */
  scheduleId: number | null;
  due: string;
  manual: boolean;
}

export type ChatItem =
  | { kind: 'user'; id: number; text: string; /** The server's HTML of `text`; without it the bubble draws `text` as typed. */ html?: string; uuid?: string; attachments: AttachmentView[]; /** When it was said (the server's `at`, docs/design.md §47); without it no time is shown. */ at?: string }
  | { kind: 'assistant'; id: number; markdown: string; html: string; /** As `user`'s: the time of the message it came in. */ at?: string; /** The last of its turn: a `result` came after it (docs/design.md §47 "発言の時刻"). Not in a history, which has no `result`. */ turnEnd?: boolean }
  | {
      kind: 'tool';
      id: number;
      toolUseId: string;
      name: string;
      input: unknown;
      result: { content: string; truncated: boolean; isError: boolean } | null;
      /** Read from the transcript, which holds no results: there is none to wait for. */
      fromHistory: boolean;
    }
  /** A failed API call: a warning line, not a bubble (docs/design.md §47). */
  | { kind: 'api_error'; id: number; error: string; message: string }
  /** The end of a scheduled run (docs/design.md §77): what it ended as, and what it was refused (a card) or why it failed (a line). */
  | {
      kind: 'scheduled_end';
      id: number;
      trigger: RunTrigger;
      scheduleId: number | null;
      due: string;
      manual: boolean;
      outcome: 'ok' | 'no_reply' | 'failed' | 'denied';
      reason: string | null;
      denials: ScheduleDenial[];
      disabled: boolean;
    }
  | {
      kind: 'permission';
      id: number;
      requestId: string;
      toolName: string;
      description: string;
      input: unknown;
      alwaysMode: string | null;
      status: PermissionStatus;
    }
  /** An AskUserQuestion request whose questions could be read (docs/design.md §87): answered in the box's place, not in a card. */
  | {
      kind: 'question';
      id: number;
      requestId: string;
      questions: ChatQuestion[];
      status: PermissionStatus;
      /** What was answered (`allowed` with answers): question text to answer; `null` while waiting, when declined or cancelled. */
      answers: Record<string, string> | null;
      /** The answers were sent and the server's `permission_answered` is awaited: the panel's buttons stay stopped. */
      sending: boolean;
      /** The server refused the answers (`invalid_request`): its message, shown in the panel; the request is still waiting. */
      refused: string | null;
    };

export interface ChatQuestionOption {
  label: string;
  description: string;
}

export interface ChatQuestion {
  question: string;
  header: string;
  options: ChatQuestionOption[];
  multiSelect: boolean;
}

/**
 * The questions of an AskUserQuestion input (docs/design.md §87), or `null` when the input is not
 * readable (then the request stays an Allow / Deny card). A question needs its text and a list of
 * options with labels; a missing `header` is empty, a missing description is empty and a
 * `multiSelect` that is not a boolean is single choice. Two questions with the same text are not
 * readable: the answers are keyed by it.
 */
export function parseQuestions(input: unknown): ChatQuestion[] | null {
  if (typeof input !== 'object' || input === null) return null;
  const list = (input as { questions?: unknown }).questions;
  if (!Array.isArray(list) || list.length === 0) return null;
  const questions: ChatQuestion[] = [];
  for (const raw of list as unknown[]) {
    if (typeof raw !== 'object' || raw === null) return null;
    const q = raw as { question?: unknown; header?: unknown; options?: unknown; multiSelect?: unknown };
    if (typeof q.question !== 'string' || q.question === '' || !Array.isArray(q.options)) return null;
    const options: ChatQuestionOption[] = [];
    for (const o of q.options as unknown[]) {
      if (typeof o !== 'object' || o === null) return null;
      const { label, description } = o as { label?: unknown; description?: unknown };
      if (typeof label !== 'string' || label === '') return null;
      options.push({ label, description: typeof description === 'string' ? description : '' });
    }
    if (questions.some((x) => x.question === q.question)) return null;
    questions.push({ question: q.question, header: typeof q.header === 'string' ? q.header : '', options, multiSelect: q.multiSelect === true });
  }
  return questions;
}

/** The most the server takes (docs/design.md §87): one answer in UTF-8 bytes, and all of them together. */
export const ANSWER_MAX_BYTES = 4096;
export const ANSWERS_MAX_BYTES = 16384;

/** Whether the answers fit what the server takes; the web's own `maxLength` counts characters, the server bytes. */
export function answersFit(answers: Record<string, string>): boolean {
  const sizes = Object.values(answers).map((a) => new TextEncoder().encode(a).length);
  return sizes.every((n) => n <= ANSWER_MAX_BYTES) && sizes.reduce((a, b) => a + b, 0) <= ANSWERS_MAX_BYTES;
}

/** What a question's answer is made of: the options chosen (by index), and whether `Other` is chosen with its text. */
export interface QuestionDraft {
  picked: number[];
  other: boolean;
  otherText: string;
}

export const EMPTY_DRAFT: QuestionDraft = { picked: [], other: false, otherText: '' };

/** Whether the draft answers the question (docs/design.md §87): one choice, or for multi-select at least one; `Other` counts only with a text. */
export function isQuestionAnswered(q: ChatQuestion, d: QuestionDraft): boolean {
  const other = d.other && d.otherText.trim() !== '';
  if (q.multiSelect) return d.picked.length > 0 || other;
  return other || (!d.other && d.picked.length > 0);
}

/**
 * The string sent as the answer (docs/design.md §87): single choice, the label or the `Other` text
 * (trimmed); multi-select, the labels chosen in the options' order joined with `, `, the `Other` text after them.
 */
export function questionAnswer(q: ChatQuestion, d: QuestionDraft): string {
  const other = d.other ? d.otherText.trim() : '';
  if (!q.multiSelect) return d.other ? other : (q.options[d.picked[0] ?? -1]?.label ?? '');
  const labels = q.options.filter((_, i) => d.picked.includes(i)).map((o) => o.label);
  if (other !== '') labels.push(other);
  return labels.join(', ');
}

export type ScheduledEndItem = Extract<ChatItem, { kind: 'scheduled_end' }>;


export interface ChatResult {
  isError: boolean;
  subtype: string;
  durationMs: number | null;
  costUsd: number | null;
  message: string | null;
}

export interface ChatError {
  status: number;
  code: string;
  message: string;
  /** For `scheduled_running`: what kind of run went when it was refused (`null` when this screen did not know of it), kept so the wording does not change when the run ends. */
  run?: RunTrigger | null;
}

/** The rewind dialog (docs/design.md §61): the message it is about, what the code restore would
 * do (`null` until the server answers), and the state of the request. */
export interface RewindDialogState {
  messageId: string;
  text: string;
  preview: RewindFiles | null;
  /** `rewind` was sent and `rewound` has not come. */
  busy: boolean;
  /** What `rewind` asked for, once sent. */
  sent: RewindChoice | null;
  /** Why the rewind cannot be done at all (or just failed): shown in the dialog. */
  error: ChatError | null;
  /** The preview failed in a way that leaves the conversation rewindable: the code cannot be restored, and why. */
  previewError: ChatError | null;
}

// ---- Sub-agents (docs/design.md §71) -----------------------------------------------------

export type AgentStatus = 'running' | 'completed' | 'failed' | 'killed';

/** `none`: not asked yet; `loading`: `agent_history` is out; `loaded`; `unavailable`: no transcript (yet). */
export type AgentHistoryState = 'none' | 'loading' | 'loaded' | 'unavailable';

/** One sub-agent: what `task` said (laid over, event by event), and its own conversation. */
export interface AgentState {
  agentId: string;
  /** The `Agent` tool call of the parent (or of the sub-agent that started it) this one answers. */
  toolUseId: string | null;
  description: string | null;
  subagentType: string | null;
  background: boolean;
  depth: number | null;
  /** `unknown`: known only from a transcript (no `task` came): nothing is said about how it is doing. */
  status: AgentStatus | 'unknown';
  activity: string | null;
  toolUses: number | null;
  tokens: number | null;
  /** The run time at `durationAt` (the time the web received it); the clock adds the rest while it runs. */
  durationMs: number;
  durationAt: number;
  items: ChatItem[];
  nextId: number;
  /** The keys (`uuid`; a tool result's also has its `tool_use_id`, as one `user` line holds several) of the events in `items`, so an event that comes twice (live, and in the history) is drawn once. */
  seen: Record<string, true>;
  /** Events that came before the history: laid over it when it arrives. */
  live: ServerEvent[];
  history: AgentHistoryState;
  /** Times `agent_history` came back `unavailable` for a sub-agent that is known. */
  tries: number;
  /** `agent_history` was asked once more after the sub-agent ended (a transcript may only be there then). */
  endRetried: boolean;
}

/** A press on an `Agent` row whose sub-agent is not known yet: waiting for `agent_history`'s answer. */
export interface AgentOpening {
  toolUseId: string;
  nested: boolean;
}

export const LIVE_MAX = 1000;
/** `agent_history` is asked 4 times in all (the first included) for a running sub-agent that has no transcript yet. */
export const AGENT_RETRIES = 4;

export interface ChatState {
  items: ChatItem[];
  /** Sub-agents by `agent_id` (§71). */
  agents: Record<string, AgentState>;
  /** The sub-agent being shown, outermost first (`[]`: the parent's conversation). */
  view: string[];
  agentOpening: AgentOpening | null;
  /** `Agent` rows that have no sub-agent to show (no transcript, and no `task` came): they open in place. */
  agentUnavailable: string[];
  /** Rows of `agentUnavailable` to open once, now (the ones just given up on); the row says so when it has opened (`agentInlineShown`). */
  agentInlineOpen: string[];
  /** The sub-agents a `task` announced since the connection opened (docs/design.md §71): what a replay says is alive. */
  announced: string[];
  /** The session before the connection was opened again, to tell a replay of another conversation. */
  prevSessionId: string | null;
  /** The text being written (plain), replaced by the `assistant` event that follows. */
  partial: string;
  /** The server's `replayed` has arrived on this connection: the state below is the server's. */
  ready: boolean;
  /** The skills for the box's completion (§73). Per connection: a new connection starts from `none`. */
  commands: ChatCommands;
  /** A `claude` process is running for the session. */
  running: boolean;
  busy: boolean;
  /** The Claude Code session id (`init`), kept after the process ended so the next message can
   * continue it. */
  sessionId: string | null;
  /** The conversation's model: what the start asks for (`select` / `starting`), then the `model`
   * right after `started` (what the start was given: the alias for a start of the web or the API,
   * and for a rewind's restart the model the user chose), then `init`'s full name (once the process
   * says `init`, after the next message).
   * After a change, what the server settled on (`model`; the alias stays if `set_model` went
   * through). While no process runs the composer shows the saved choice. */
  model: string | null;
  mode: string | null;
  /** The effort the server settled on for the conversation (`effort`, `replayed`); `null` until it says (the saved choice shows). */
  effort: string | null;
  /** Which models support which efforts (`models`), `null` until the server sends the list. It belongs to the connection
   * (the server's, not the conversation's): no new conversation, stop or `started` clears it. */
  models: ModelEffort[] | null;
  cwd: string | null;
  lastResult: ChatResult | null;
  /** How the process ended; `null` while it runs or was never started. */
  exited: { code: number | null; reason: string } | null;
  error: ChatError | null;
  /** The server dropped older events from its memory. */
  omitted: boolean;
  historyUnavailable: boolean;
  /** Messages typed while a permission request waited (or a scheduled run went); sent when none does. */
  queued: QueuedMessage[];
  /** A scheduled run is going (§77): the server refuses everything but `interrupt` and `stop`, and no message is sent until it ends. */
  scheduledRun: ScheduledRunState | null;
  /** The server refused something with `scheduled_running` before this screen knew of the run: messages wait for the next `scheduled_run`. */
  runRefused: boolean;
  /** Messages sent (`send`) whose echo (`user`) has not come: one the server refuses with `scheduled_running` goes back into `queued`. */
  inFlight: QueuedMessage[];
  /** The ends of the runs of the same conversation from before the last `started` (the server's list, §77), until `history` puts them after the user messages they name. The transcript has none of them. */
  endsKept: StartedEnd[];
  /** The conversation the reader picked (a Claude Code session to continue or branch), until
   * `init` names the session: the picker shows it, and a message after an exit goes to it (a
   * branch stays a branch). `claude` prints `init` only once the first message arrives. */
  selection: ResumeTarget | null;
  /** `start`s sent and not yet answered by `started` (or refused). While one is out, the events
   * of the conversation it replaces are dropped. */
  starts: number;
  /** `stop`s sent and not yet answered by `stopped`. The screen shows the new conversation as soon
   * as one is sent, so until its answer everything the server says is about the conversation being
   * ended (its `exited`, a `started` of a `start` sent before the stop, ...) and is dropped. */
  stops: number;
  /** Sends that were written right after a `start`: if the start fails, their `not_running`
   * refusals are not worth showing. */
  pairedSends: number;
  /** The message written right after the last `start`: if the start is refused it goes back to the box. */
  startText: string | null;
  startAttachments: ChatAttachment[];
  /** The selection before the last pick, to go back to if the start is refused. */
  selectionBefore: ResumeTarget | null;
  /** A refused `start` left the screen unsure of the server: reconnect to be told the real state. */
  resync: boolean;
  /** Text to put back into the message box (queued messages of a conversation that ended). */
  restored: { seq: number; text: string; attachments: ChatAttachment[] } | null;
  /** The open rewind dialog. */
  rewind: RewindDialogState | null;
  /** The message of a rewound conversation, to replace the box's text with. */
  prefill: { seq: number; text: string } | null;
  nextId: number;
}

export function initialChatState(): ChatState {
  return {
    items: [],
    agents: {},
    view: [],
    agentOpening: null,
    agentUnavailable: [],
    agentInlineOpen: [],
    announced: [],
    prevSessionId: null,
    partial: '',
    ready: false,
    running: false,
    busy: false,
    sessionId: null,
    model: null,
    mode: null,
    effort: null,
    models: null,
    cwd: null,
    lastResult: null,
    exited: null,
    error: null,
    omitted: false,
    historyUnavailable: false,
    queued: [],
    scheduledRun: null,
    runRefused: false,
    inFlight: [],
    endsKept: [],
    selection: null,
    starts: 0,
    stops: 0,
    pairedSends: 0,
    startText: null,
    startAttachments: [],
    selectionBefore: null,
    resync: false,
    restored: null,
    rewind: null,
    prefill: null,
    commands: { status: 'none' },
    nextId: 1,
  };
}

export type ChatAction =
  /** `at`: the time it was received (ms), which a running sub-agent's clock counts from. */
  | { type: 'server'; event: ServerEvent; at?: number }
  /** A connection opened: the server replays what it kept, so start from nothing. */
  | { type: 'open' }
  /** The connection closed: nothing is known about the server until the next `replayed`. */
  | { type: 'closed' }
  /** `list_commands` was sent (§73). */
  | { type: 'commandsRequested' }
  /** "New conversation" while nothing runs (`stop` was sent: the server forgets the last one). */
  | { type: 'newConversation' }
  /** A conversation was picked and `start` sent (`null`: a new one): forget this one; the server
   * resets its own when `started` comes. */
  | { type: 'select'; target: ResumeTarget | null; model?: string; effort?: string }
  /** `start` was sent for the next message (`paired`: the message follows at once). */
  | { type: 'starting'; paired: boolean; resume: ResumeTarget | null; text?: string; attachments?: ChatAttachment[]; model?: string; effort?: string }
  | { type: 'resynced' }
  | { type: 'queue'; text: string; attachments?: ChatAttachment[]; forRun?: boolean }
  /** A `send` was written: kept until its `user` echo comes, in case the server refuses it because a run began (§77). */
  | { type: 'sent'; text: string; attachments?: ChatAttachment[] }
  | { type: 'unqueue' }
  /** The box took the files of `restored` into its row: they need not stay here too. */
  | { type: 'restoredTaken' }
  | { type: 'answered'; requestId: string; allow: boolean; always: boolean }
  /** The answers of a question were written to the socket (docs/design.md §87): its panel waits for the server. */
  | { type: 'questionSent'; requestId: string }
  | { type: 'setModel'; model: string }
  | { type: 'setMode'; mode: string }
  | { type: 'setEffort'; effort: string }
  | { type: 'clearError' }
  | { type: 'rewindOpen'; messageId: string; text: string }
  | { type: 'rewindSubmit'; choice: RewindChoice }
  | { type: 'rewindClose' }
  /** An `Agent` row (`toolUseId`) or the background strip (`agentId`) was pressed; `nested`: from inside a sub-agent's view. */
  | { type: 'openAgent'; toolUseId?: string; agentId?: string; nested?: boolean }
  /** The view is the first `path.length` ids of the path (`[]`: back to the parent). */
  | { type: 'viewAgents'; path: string[] }
  /** `agent_history` is asked again for a sub-agent that had no transcript yet. */
  | { type: 'agentRetry'; agentId: string; ended?: boolean }
  /** The `Agent` row has opened in place: it will not again. */
  | { type: 'agentInlineShown'; toolUseId: string };

/** Whether the screen is an empty new conversation: nothing runs, nothing was said, nothing is
 * picked or remembered to continue, and no error is shown (the end button has nothing to end; with
 * an error strip it clears it). */
export function isEmptyConversation(state: ChatState): boolean {
  return (
    !state.running &&
    state.items.length === 0 &&
    state.sessionId === null &&
    state.selection === null &&
    state.exited === null &&
    state.error === null &&
    state.starts === 0 &&
    state.queued.length === 0
  );
}

/** The `answers` of a `permission_answered` when it is a map of strings. */
function readAnswers(raw: unknown): Record<string, string> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  // `fromEntries` defines the keys: a question called `__proto__` stays an ordinary key.
  const entries = Object.entries(raw);
  if (entries.some(([, v]) => typeof v !== 'string')) return null;
  return Object.fromEntries(entries as [string, string][]);
}

/** Marks every request still waiting as `cancelled`. */
function cancelPending(items: ChatItem[]): ChatItem[] {
  const waiting = (i: ChatItem) => (i.kind === 'permission' || i.kind === 'question') && i.status === 'pending';
  if (!items.some(waiting)) return items;
  return items.map((i) => (waiting(i) ? { ...i, status: 'cancelled' as const, ...(i.kind === 'question' ? { sending: false, refused: null } : {}) } : i));
}

/** Events dropped while a `start` is out (`starts > 0`): the conversation it replaces, and the
 * previous process's `init` and its `model` / `mode` / `effort`, which would put the previous
 * conversation's values back on the one picked. The new conversation's own come after its `started`
 * (§47). The permission ones all go together: an answer or a cancellation belongs to a request of
 * that conversation just as the request does. */
const DROPPED_WHILE_STARTING: ReadonlySet<ServerEvent['type']> = new Set([
  'user',
  'partial',
  'assistant',
  'api_error',
  'tool_result',
  'permission_request',
  'permission_answered',
  'permission_cancelled',
  'result',
  'history',
  'history_unavailable',
  'agent_prompt',
  'task',
  'agent_history',
  'agent_history_unavailable',
  'init',
  'model',
  'mode',
  'effort',
]);

/** The line of a run's end, from the fields of `scheduled_run` `ended` or of a `started`'s `ends` entry. */
function scheduledEndItem(id: number, e: Omit<StartedEnd, 'after'>): ScheduledEndItem {
  return {
    kind: 'scheduled_end',
    id,
    trigger: e.trigger ?? 'schedule',
    scheduleId: e.schedule_id ?? null,
    due: e.due,
    manual: e.manual,
    outcome: e.outcome ?? 'ok',
    reason: e.reason ?? null,
    denials: Array.isArray(e.denials) ? e.denials : [],
    disabled: e.disabled === true,
  };
}

/** Puts the ends the server named back into a history rebuilt from the transcript (§77), in order: after the turn of the user message with the uuid `after` (past everything that is not a user message: replies, tools, errors and lines already placed); `after` null right after the line before it in the list (first when there is none, or it was dropped). One whose message is not in the history (trimmed, or rewound away) is dropped. */
function restoreEnds(state: ChatState, ends: readonly StartedEnd[]): ChatState {
  if (ends.length === 0) return state;
  let items = state.items;
  let nextId = state.nextId;
  // The id of the line placed for the end before this one in the list, null when that one was dropped (or there is none).
  let previous: number | null = null;
  for (const end of ends) {
    let to: number;
    // `== null`: an `after` that is missing is as none, not a match for a user message without a uuid.
    if (end.after == null) {
      to = previous === null ? 0 : items.findIndex((i) => i.id === previous && i.kind === 'scheduled_end') + 1;
    } else {
      const at = items.findIndex((i) => i.kind === 'user' && i.uuid === end.after);
      if (at < 0) {
        previous = null;
        continue;
      }
      to = at + 1;
      while (to < items.length && items[to].kind !== 'user') to++;
    }
    previous = nextId;
    items = [...items.slice(0, to), scheduledEndItem(nextId++, end), ...items.slice(to)];
  }
  return { ...state, items, nextId };
}

/** The ends with no history to place them in (§77): all of them in the list's order, after what the screen has. */
function appendEnds(state: ChatState, ends: readonly StartedEnd[]): ChatState {
  let nextId = state.nextId;
  const added = ends.map((e) => scheduledEndItem(nextId++, e));
  return { ...state, items: [...state.items, ...added], nextId };
}

function applyEvent(state: ChatState, event: ServerEvent, at = 0): ChatState {
  // Not about the conversation (§73): never held back by a start or a stop in flight, or the list would stay `loading`.
  if (event.type === 'commands') {
    if (event.commands === null || !Array.isArray(event.commands)) {
      // A failure that crosses a `commands_changed` list on its way must not throw away the list the box has.
      return state.commands.status === 'ready' ? state : { ...state, commands: { status: 'failed' } };
    }
    const list = event.commands.filter((c) => typeof (c as SlashCommand | null)?.name === 'string').map((c) => ({ name: c.name, description: c.description ?? '', argument_hint: c.argument_hint ?? '', aliases: c.aliases ?? [] }));
    return { ...state, commands: { status: 'ready', list } };
  }
  // The list of models is about the server, not the conversation: kept whatever start or stop is in flight.
  if (event.type === 'models') return { ...state, models: Array.isArray(event.models) ? event.models : state.models };
  // The server answers messages in order: nothing said before the answer to a stop is about the
  // conversation the screen shows.
  if (state.stops > 0) return event.type === 'stopped' ? { ...state, stops: state.stops - 1 } : state;
  if (state.starts > 0 && DROPPED_WHILE_STARTING.has(event.type)) return state;
  switch (event.type) {
    case 'started': {
      // The answer to a `start` of ours (`starts > 0`) clears what the last attempt left. The one
      // that opens a replay (`starts === 0`) is the server's record of a start long gone: it
      // must not wipe an error the reader has not seen (a refused start reconnects, and the
      // reason has to survive that). Either way the pick is what the start continued: a
      // reconnect before `init` (which comes with the first message) keeps it that way.
      const ours = state.starts > 0;
      // One begun elsewhere (the API, docs/design.md §65) on a screen that is open and ready
      // replaces the conversation the dialog and the error strip were about. Not during a rewind
      // (§61), which restarts the conversation itself and whose `rewound` follows; not in a replay.
      const elsewhere = !ours && state.ready && state.rewind?.busy !== true;
      // The one that opens a replay keeps the sub-agent being watched (docs/design.md §71): the replay's `task`s
      // lay over it, and the view asks for its conversation again once `replayed` comes.
      const replay = !ours && !state.ready;
      return {
        ...state,
        ...(elsewhere ? { rewind: null } : {}),
        starts: Math.max(0, state.starts - 1),
        startText: null,
        startAttachments: [],
        items: [],
        inFlight: [],
        endsKept: event.ends ?? [],
        agents: replay ? state.agents : {},
        view: replay ? state.view : [],
        agentOpening: null,
        agentUnavailable: replay ? state.agentUnavailable : [],
        agentInlineOpen: [],
        partial: '',
        running: true,
        busy: false,
        sessionId: null,
        lastResult: null,
        exited: null,
        error: ours || elsewhere ? null : state.error,
        selection: event.resume ?? null,
        omitted: false,
        historyUnavailable: false,
      };
    }
    case 'mode':
      // What `claude` reported (Always allow, say), the value settled once the `set_mode` answers are in,
      // or the start's own, which comes right after `started`.
      return { ...state, mode: event.mode };
    case 'model':
      // What the server settled on once the change was answered; also after a refusal, which puts
      // an optimistic pick back; and the start's own (the alias), right after `started`, before `init` names it in full.
      return { ...state, model: event.model === '' ? state.model : event.model };
    case 'effort':
      // The value settled on (a `set_effort` answered, or the conversation's once it started).
      return { ...state, effort: event.effort === '' ? state.effort : event.effort };
    case 'init':
      return {
        ...state,
        sessionId: event.session_id,
        model: event.model === '' ? state.model : event.model,
        mode: event.permission_mode === '' ? state.mode : event.permission_mode,
        cwd: event.cwd === '' ? state.cwd : event.cwd,
        running: true,
        exited: null,
      };
    case 'user':
      return {
        ...state,
        pairedSends: 0,
        inFlight: state.inFlight.slice(1),
        items: [
          ...state.items,
          {
            kind: 'user',
            id: state.nextId,
            text: event.text,
            ...(event.html !== undefined ? { html: event.html } : {}),
            ...(event.uuid !== undefined ? { uuid: event.uuid } : {}),
            attachments: event.attachments ?? [],
            ...(event.at !== undefined ? { at: event.at } : {}),
          },
        ],
        // The server counts a sent message as a turn in progress until its `result`.
        busy: true,
        nextId: state.nextId + 1,
      };
    case 'assistant': {
      if (event.agent_id !== undefined) return applyAgentEvent(state, event.agent_id, event);
      let id = state.nextId;
      const added: ChatItem[] = [];
      for (const block of event.content) {
        if (block.type === 'text') {
          added.push({ kind: 'assistant', id: id++, markdown: block.markdown, html: block.html, ...(event.at !== undefined ? { at: event.at } : {}) });
        } else {
          added.push({ kind: 'tool', id: id++, toolUseId: block.id, name: block.name, input: block.input, result: null, fromHistory: false });
        }
      }
      // A turn the parent began by itself (a background subagent finished, docs/design.md §65) shows
      // up as an `assistant` after the last `result`: it is a turn in progress too, until its own `result`.
      return { ...state, items: [...state.items, ...added], partial: '', busy: true, nextId: id };
    }
    case 'api_error':
      // Replaces the answer being written, as `assistant` does; the turn's `result` follows.
      return {
        ...state,
        items: [...state.items, { kind: 'api_error', id: state.nextId, error: event.error, message: event.message }],
        partial: '',
        nextId: state.nextId + 1,
      };
    case 'tool_result':
      if (event.agent_id !== undefined) return applyAgentEvent(state, event.agent_id, event);
      return {
        ...state,
        items: state.items.map((i) =>
          i.kind === 'tool' && i.toolUseId === event.tool_use_id
            ? { ...i, result: { content: event.content, truncated: event.truncated, isError: event.is_error } }
            : i,
        ),
      };
    case 'partial':
      return { ...state, partial: state.partial + event.text, busy: true };
    case 'permission_request': {
      // A replay of a request already drawn (never both on one connection, but cheap to keep safe).
      if (state.items.some((i) => (i.kind === 'permission' || i.kind === 'question') && i.requestId === event.request_id)) return state;
      const questions = event.tool_name === 'AskUserQuestion' ? parseQuestions(event.input) : null;
      if (questions !== null) {
        return {
          ...state,
          busy: true,
          items: [...state.items, { kind: 'question', id: state.nextId, requestId: event.request_id, questions, status: 'pending', answers: null, sending: false, refused: null }],
          nextId: state.nextId + 1,
        };
      }
      return {
        ...state,
        busy: true,
        items: [
          ...state.items,
          {
            kind: 'permission',
            id: state.nextId,
            requestId: event.request_id,
            toolName: event.tool_name,
            description: event.description,
            input: event.input,
            alwaysMode: event.always_mode,
            status: 'pending',
          },
        ],
        nextId: state.nextId + 1,
      };
    }
    case 'permission_cancelled':
      return {
        ...state,
        items: state.items.map((i) =>
          (i.kind === 'permission' || i.kind === 'question') && i.requestId === event.request_id && i.status === 'pending'
            ? { ...i, status: 'cancelled', ...(i.kind === 'question' ? { sending: false, refused: null } : {}) }
            : i,
        ),
      };
    case 'permission_answered': {
      // Only a card still waiting: one answered on this screen already shows its answer, and an
      // unknown id is a request the server's cap dropped. A value of no known kind is ignored.
      const answer = event.answer;
      if (answer !== 'allowed' && answer !== 'always' && answer !== 'denied') return state;
      return {
        ...state,
        items: state.items.map((i) =>
          i.kind === 'question' && i.requestId === event.request_id && i.status === 'pending'
            ? { ...i, status: answer, answers: answer === 'denied' ? null : (readAnswers(event.answers) ?? null), sending: false, refused: null }
            : i.kind === 'permission' && i.requestId === event.request_id && i.status === 'pending'
              ? { ...i, status: answer }
              : i,
        ),
      };
    }
    case 'result': {
      const lastItem = state.items[state.items.length - 1];
      return {
        ...state,
        busy: false,
        partial: '',
        items: markTurnEnd(cancelPending(state.items)),
        lastResult: {
          isError: event.is_error,
          subtype: event.subtype,
          durationMs: event.duration_ms,
          costUsd: event.cost_usd,
          // The same text as the error line just above is not shown a second time under it.
          message:
            lastItem?.kind === 'api_error' && event.message !== null && lastItem.message.trim() === event.message.trim()
              ? null
              : event.message,
        },
      };
    }
    case 'exited':
      return {
        ...state,
        inFlight: [],
        running: false,
        busy: false,
        partial: '',
        items: cancelPending(state.items),
        // A sub-agent still running died with the process.
        agents: killRunning(state.agents, at),
        agentOpening: null,
        // The conversation of a rewind that was waiting could not be started: no `rewound` may
        // follow (a conversation-only rewind), so the dialog says it.
        rewind:
          state.rewind?.busy === true && state.rewind.sent !== 'code'
            ? { ...state.rewind, busy: false, error: { status: 500, code: 'rewind_start_failed', message: event.reason } }
            : state.rewind,
        exited: { code: event.code, reason: event.reason },
        queued: [],
        restored:
          state.queued.length === 0
            ? state.restored
            : restoredFromQueue(state),
      };
    case 'history': {
      // The transcript is the start of the conversation: it replaces what was drawn.
      let next: ChatState = { ...state, items: [], partial: '', historyUnavailable: false, lastResult: null };
      for (const inner of event.events) next = applyEvent(next, inner, at);
      // Past turns are over, whatever the last of them was; and a `user` in it is not the echo of
      // a send of ours.
      const rebuilt = restoreEnds(next, state.endsKept);
      return {
        ...rebuilt,
        busy: state.busy,
        partial: '',
        pairedSends: state.pairedSends,
        inFlight: state.inFlight,
        endsKept: [],
        items: rebuilt.items.map((i) => (i.kind === 'tool' && i.result === null ? { ...i, fromHistory: true } : i)),
      };
    }
    case 'history_unavailable':
      return { ...appendEnds(state, state.endsKept), historyUnavailable: true, endsKept: [] };
    case 'omitted':
      return { ...state, omitted: true };
    case 'replayed': {
      // What the replay did not bring back is gone (the server was restarted, or the conversation changed while the
      // connection was down): the sub-agents it announced stay, and the ones known only from a transcript whose call is
      // still in the conversation.
      const other = state.prevSessionId !== null && event.session_id !== null && state.prevSessionId !== event.session_id;
      // The calls of the sub-agents being watched count too: a sub-agent inside one is known from its transcript only.
      const tools = new Set(state.items.flatMap((i) => (i.kind === 'tool' ? [i.toolUseId] : [])));
      const agents: Record<string, AgentState> = {};
      const keep = (id: string, a: AgentState) => {
        if (state.announced.includes(id) || (a.status === 'unknown' && a.toolUseId !== null && tools.has(a.toolUseId))) {
          agents[id] = a;
          return true;
        }
        return false;
      };
      if (!other) {
        // In the order of the view, so a nested one finds the call in the one before it.
        for (const id of state.view) {
          const a = state.agents[id];
          if (a !== undefined && keep(id, a)) for (const i of a.items) if (i.kind === 'tool') tools.add(i.toolUseId);
        }
        for (const [id, a] of Object.entries(state.agents)) if (!(id in agents)) keep(id, a);
      }
      let kept = 0;
      while (kept < state.view.length && state.view[kept] in agents) kept++;
      return {
        ...state,
        agents,
        view: state.view.slice(0, kept),
        agentUnavailable: other ? [] : state.agentUnavailable.filter((t) => tools.has(t)),
        announced: [],
        prevSessionId: null,
        ready: true,
        running: event.running,
        busy: event.running && event.busy,
        sessionId: event.session_id ?? state.sessionId,
        model: event.model ?? state.model,
        mode: event.permission_mode ?? state.mode,
        effort: event.effort ?? state.effort,
        // A kept `exited` of an earlier process is shown only when no process runs now.
        exited: event.running ? null : state.exited,
      };
    }
    case 'scheduled_run': {
      const trigger = event.trigger ?? 'schedule';
      const scheduleId = event.schedule_id ?? null;
      if (event.phase === 'started') {
        return { ...state, scheduledRun: { trigger, scheduleId, due: event.due, manual: event.manual }, runRefused: false, busy: true, exited: null };
      }
      // The end of another run (a late one of an earlier run) is not this run's.
      if (state.scheduledRun !== null && (state.scheduledRun.trigger !== trigger || state.scheduledRun.scheduleId !== scheduleId || state.scheduledRun.due !== event.due)) return state;
      // No process runs after the run: the next message of the owner starts one, resuming (§77).
      const outcome = event.outcome ?? 'ok';
      // A stop that cleared the conversation: the server does not keep this `ended`, and the screen has no run to end.
      const unseen = state.scheduledRun === null && outcome === 'failed' && event.reason === 'stopped';
      if (unseen) return state;
      // An end for a run the screen saw start is always a new line (two runs in one minute: a worker's, or a schedule's by hand and by the clock).
      // Only an end with no seen start can be the same end again (a replay brings back what the screen kept): replaced, not drawn twice, if it is after
      // the last turn of this kind and time.
      let again: ChatItem | undefined;
      if (state.scheduledRun === null) {
        let lastTurn = -1;
        state.items.forEach((i, at) => {
          const head = i.kind === 'user' ? parseRunHead(i.text) : null;
          if (head !== null && head.trigger === trigger && head.due === event.due) lastTurn = at;
        });
        again = state.items.find((i, at) => at > lastTurn && i.kind === 'scheduled_end' && i.trigger === trigger && i.scheduleId === scheduleId && i.due === event.due);
      }
      const endId = again?.id ?? state.nextId;
      const others = cancelPending(state.items).filter((i) => i !== again);
      return {
        ...state,
        scheduledRun: null,
        runRefused: false,
        running: false,
        busy: false,
        partial: '',
        items: [
          ...others,
          scheduledEndItem(endId, event),
        ],
        nextId: again === undefined ? state.nextId + 1 : state.nextId,
      };
    }
    case 'rewind_preview':
      // Only the answer for the message the dialog is open for (an earlier one may come late).
      if (state.rewind === null || state.rewind.messageId !== event.user_message_id) return state;
      return { ...state, rewind: { ...state.rewind, preview: event.files, error: null, previewError: null } };
    case 'rewound':
      if (event.late === true) {
        // The restore came after the wait ended (docs/design.md §61): only the toast tells it.
        // The dialog closes only when it is this message's and already shows a failure; the strip
        // and the box stay as they are.
        const open = state.rewind;
        // A failed preview counts too (a dialog opened again after a timeout waits behind the old request).
        const failed = open !== null && (open.error !== null || (open.previewError !== null && !open.busy));
        if (open === null || open.messageId !== event.user_message_id || !failed) return state;
        // A failed start of the conversation (an answer to a later attempt) stays: its reason moves
        // to the strip only when that attempt's own `rewound` closes the dialog.
        if (open.error?.code === 'rewind_start_failed') return state;
        return { ...state, rewind: null };
      }
      // The screen was rebuilt by `started` / `history` before this; the text goes in last. A
      // rewind that restored the code but could not start the conversation says why outside
      // the dialog, which closes.
      return {
        ...state,
        rewind: null,
        error: event.text === undefined && state.rewind?.error ? state.rewind.error : state.error,
        prefill:
          event.text === undefined ? state.prefill : { seq: (state.prefill?.seq ?? 0) + 1, text: event.text },
      };
    case 'error':
      return applyError(state, { status: event.status, code: event.code, message: event.message });
    case 'agent_prompt':
      return applyAgentEvent(state, event.agent_id, event);
    case 'task':
      return applyTask(state, event, at);
    case 'agent_history':
      return applyAgentHistory(state, event, at);
    case 'agent_history_unavailable': {
      const tool = event.tool_use_id;
      const id = event.agent_id ?? (tool === undefined ? undefined : agentIdOfTool(state, tool));
      const known = id === undefined ? undefined : state.agents[id];
      const opening = state.agentOpening;
      if (known !== undefined) {
        const matches = opening !== null && (opening.toolUseId === tool || opening.toolUseId === known.toolUseId);
        let view = matches ? (opening.nested ? [...state.view, known.agentId] : [known.agentId]) : state.view;
        let agentUnavailable = state.agentUnavailable;
        let agentInlineOpen = state.agentInlineOpen;
        // A sub-agent that is over and has no record has nothing to show (a running one fills in from what comes):
        // back above it, and its row opens in place, as before §71.
        const rowTool = known.toolUseId ?? tool;
        if (known.status !== 'running' && known.items.length === 0) {
          const at = view.indexOf(known.agentId);
          if (at >= 0) view = view.slice(0, at);
          if (rowTool !== undefined && !agentUnavailable.includes(rowTool)) {
            agentUnavailable = [...agentUnavailable, rowTool];
            // Opened in place now only for the reader who was in that view (or pressed its row): a late answer
            // for one nobody is waiting on opens nothing.
            if (at >= 0) agentInlineOpen = [...agentInlineOpen, rowTool];
          }
        }
        return {
          ...state,
          agents: { ...state.agents, [known.agentId]: { ...known, history: 'unavailable', tries: known.tries + 1 } },
          view,
          agentUnavailable,
          agentInlineOpen,
          agentOpening: matches ? null : opening,
        };
      }
      // No sub-agent to show (no `task` came either): the row opens in place, as before §71.
      if (tool === undefined || state.agentUnavailable.includes(tool)) return state;
      return {
        ...state,
        agentUnavailable: [...state.agentUnavailable, tool],
        // Opened in place now only when it is the press that is waited for; a late answer to an earlier press opens nothing.
        agentInlineOpen: opening?.toolUseId === tool ? [...state.agentInlineOpen, tool] : state.agentInlineOpen,
        agentOpening: opening?.toolUseId === tool ? null : opening,
      };
    }
    case 'stopped':
      // The answer to a stop sent on an earlier connection: nothing to drop.
      return state;
    case 'forgotten':
      // A `start` of ours replaces the conversation anyway (its `started` follows).
      if (state.starts > 0) return state;
      return { ...newConversationOf(state), stops: state.stops };
  }
}

// ---- Sub-agents: the reducer's side ------------------------------------------------------

/** The `agent_id` of the sub-agent that `Agent` tool call `toolUseId` started, if a `task` or a history said so. */
export function agentIdOfTool(state: Pick<ChatState, 'agents'>, toolUseId: string): string | undefined {
  return Object.values(state.agents).find((a) => a.toolUseId === toolUseId)?.agentId;
}

/** The tools that start a sub-agent (`Task` is the old name of `Agent`). */
export function isAgentTool(name: string): boolean {
  return name === 'Agent' || name === 'Task';
}

function newAgent(agentId: string, status: AgentStatus | 'unknown', at: number): AgentState {
  return {
    agentId,
    toolUseId: null,
    description: null,
    subagentType: null,
    background: false,
    depth: null,
    status,
    activity: null,
    toolUses: null,
    tokens: null,
    durationMs: 0,
    durationAt: at,
    items: [],
    nextId: 1,
    seen: {},
    live: [],
    history: 'none',
    tries: 0,
    endRetried: false,
  };
}

/** The run time of `agent` at `now` (ms): it keeps counting from when the number came while it runs. */
export function agentElapsedMs(agent: Pick<AgentState, 'status' | 'durationMs' | 'durationAt'>, now: number): number {
  return agent.status === 'running' ? agent.durationMs + Math.max(0, now - agent.durationAt) : agent.durationMs;
}

function killRunning(agents: Record<string, AgentState>, at: number): Record<string, AgentState> {
  if (!Object.values(agents).some((a) => a.status === 'running')) return agents;
  const out: Record<string, AgentState> = {};
  for (const [id, a] of Object.entries(agents)) {
    out[id] = a.status === 'running' ? { ...a, status: 'killed', durationMs: agentElapsedMs(a, at), durationAt: at, activity: null } : a;
  }
  return out;
}

function applyTask(state: ChatState, e: Extract<ServerEvent, { type: 'task' }>, at: number): ChatState {
  const prev = state.agents[e.agent_id] ?? newAgent(e.agent_id, e.status, at);
  let durationMs = prev.durationMs;
  let durationAt = prev.durationAt;
  if (e.duration_ms !== undefined) {
    durationMs = e.duration_ms;
    durationAt = at;
  } else if (e.status !== 'running' && prev.status === 'running') {
    // It ended without saying how long it took: stop the clock where it is.
    durationMs = agentElapsedMs(prev, at);
    durationAt = at;
  } else if (e.status === 'running' && prev.status !== 'running') {
    durationAt = at;
  }
  if (e.duration_ms !== undefined && !state.ready && e.status === 'running' && prev.status === 'running') {
    // A replay's number is the one the server kept, older than what the clock has counted: it does not wind it back.
    durationMs = Math.max(agentElapsedMs(prev, at), e.duration_ms);
    durationAt = at;
  }
  const next: AgentState = {
    ...prev,
    toolUseId: e.tool_use_id ?? prev.toolUseId,
    description: e.description ?? prev.description,
    subagentType: e.subagent_type ?? prev.subagentType,
    background: e.background ?? prev.background,
    depth: e.depth ?? prev.depth,
    status: e.status,
    activity: e.status === 'running' ? (e.activity ?? prev.activity) : null,
    toolUses: e.tool_uses ?? prev.toolUses,
    tokens: e.tokens ?? prev.tokens,
    durationMs,
    durationAt,
  };
  return { ...state, agents: { ...state.agents, [e.agent_id]: next }, announced: state.ready || state.announced.includes(e.agent_id) ? state.announced : [...state.announced, e.agent_id] };
}

/** `items` with the last assistant item marked as the end of its turn (a `result` came). */
function markTurnEnd(items: ChatItem[]): ChatItem[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === 'assistant') return item.turnEnd === true ? items : [...items.slice(0, i), { ...item, turnEnd: true }, ...items.slice(i + 1)];
    // The user's message before it: the turn has no text of Claude's.
    if (item.kind === 'user') return items;
  }
  return items;
}

/** `event` of a sub-agent as the parent-shaped event its items are built with (`agent_id` taken off). */
function plainAgentEvent(event: ServerEvent): ServerEvent | null {
  switch (event.type) {
    case 'agent_prompt':
      return { type: 'user', text: event.text, ...(event.uuid !== undefined ? { uuid: event.uuid } : {}) };
    case 'assistant':
      // No `at`: the time is not shown in a sub-agent's view (docs/design.md §47).
      return { type: 'assistant', message_id: event.message_id, content: event.content };
    case 'tool_result':
      return { type: 'tool_result', tool_use_id: event.tool_use_id, content: event.content, truncated: event.truncated, is_error: event.is_error };
    default:
      return null;
  }
}

/** What makes an event of a sub-agent the same one when it comes twice (live, and in the history). */
function eventKey(event: ServerEvent): string | undefined {
  switch (event.type) {
    case 'assistant':
    case 'agent_prompt':
      return event.uuid;
    // One `user` line holds several results, all with its uuid.
    case 'tool_result':
      return event.uuid === undefined ? undefined : `r:${event.uuid}:${event.tool_use_id}`;
    default:
      return undefined;
  }
}

/** Lays one message of a sub-agent over its items, unless it is there already. */
function addToAgent(agent: AgentState, event: ServerEvent): AgentState {
  const key = eventKey(event);
  if (key !== undefined && agent.seen[key] === true) return agent;
  const plain = plainAgentEvent(event);
  if (plain === null) return agent;
  const scratch = applyEvent({ ...initialChatState(), items: agent.items, nextId: agent.nextId }, plain);
  return { ...agent, items: scratch.items, nextId: scratch.nextId, seen: key === undefined ? agent.seen : { ...agent.seen, [key]: true } };
}

/** `agent`'s items made again from `events`. */
function buildItems(agent: AgentState, events: readonly ServerEvent[]): AgentState {
  let next: AgentState = { ...agent, items: [], nextId: 1, seen: {} };
  for (const e of events) next = addToAgent(next, e);
  return next;
}

function applyAgentEvent(state: ChatState, agentId: string, event: ServerEvent): ChatState {
  // Nothing is known about a sub-agent whose `task` did not come: its messages are not the parent's, and are dropped.
  const agent = state.agents[agentId];
  if (agent === undefined) return state;
  // One that was never opened keeps only the events (made into items when it is).
  let next: AgentState = agent.history === 'none' ? agent : addToAgent(agent, event);
  if (next === agent && agent.history !== 'none') return state;
  if (next.history !== 'loaded') next = { ...next, live: [...next.live, event].slice(-LIVE_MAX) };
  return { ...state, agents: { ...state.agents, [agentId]: next } };
}

function applyAgentHistory(state: ChatState, e: Extract<ServerEvent, { type: 'agent_history' }>, at: number): ChatState {
  const prev = state.agents[e.agent_id] ?? newAgent(e.agent_id, 'unknown', at);
  // The events that came before the history: the ones after the last that the history has (a long history is cut
  // at its start, so an older one must not be put after it); all of them when it has none.
  const known = new Set(e.events.map(eventKey).filter((k) => k !== undefined));
  // (An event without a `uuid` is not matched with anything: one that came before the history is dropped.)
  let lastKnown = -1;
  prev.live.forEach((l, i) => {
    const k = eventKey(l);
    if (k !== undefined && known.has(k)) lastKnown = i;
  });
  let agent = buildItems(prev, [...e.events, ...prev.live.slice(lastKnown + 1)]);
  agent = {
    ...agent,
    live: [],
    history: 'loaded',
    toolUseId: prev.toolUseId ?? e.tool_use_id ?? null,
    description: prev.description ?? e.description ?? null,
    subagentType: prev.subagentType ?? e.subagent_type ?? null,
    // A finished sub-agent's call that has no result will not get one.
    items:
      agent.status === 'running'
        ? agent.items
        : agent.items.map((i) => (i.kind === 'tool' && i.result === null ? { ...i, fromHistory: true } : i)),
  };
  const opening = state.agentOpening;
  const opened = opening !== null && (opening.toolUseId === e.tool_use_id || opening.toolUseId === agent.toolUseId);
  return {
    ...state,
    agents: { ...state.agents, [e.agent_id]: agent },
    view: opened ? (opening.nested ? [...state.view, e.agent_id] : [e.agent_id]) : state.view,
    agentOpening: opened ? null : opening,
  };
}

/** The `agent_history` to send for a press on an `Agent` row (or the strip's `agentId`), `null` when nothing needs asking. */
export function openAgentRequest(state: ChatState, target: { toolUseId?: string; agentId?: string }): ClientMessage | null {
  const id = target.agentId ?? (target.toolUseId === undefined ? undefined : agentIdOfTool(state, target.toolUseId));
  const agent = id === undefined ? undefined : state.agents[id];
  if (agent !== undefined) {
    return agent.history === 'loaded' || agent.history === 'loading' ? null : { type: 'agent_history', agent_id: agent.agentId };
  }
  if (target.toolUseId === undefined || state.agentOpening?.toolUseId === target.toolUseId || state.agentUnavailable.includes(target.toolUseId)) return null;
  return { type: 'agent_history', tool_use_id: target.toolUseId };
}

/** The sub-agent shown (the last of the view), `null` for the parent. */
export function viewedAgent(state: ChatState): AgentState | null {
  const id = state.view[state.view.length - 1];
  return id === undefined ? null : (state.agents[id] ?? null);
}

/** The state `ChatTimeline` draws for `agent`: its items, with the sub-agents' states of the whole conversation. */
export function agentTimelineState(state: ChatState, agent: AgentState): ChatState {
  return {
    ...initialChatState(),
    ready: true,
    running: state.running,
    busy: agent.status === 'running' && state.running,
    cwd: state.cwd,
    items: agent.items,
    agents: state.agents,
    agentOpening: state.agentOpening,
    agentUnavailable: state.agentUnavailable,
    agentInlineOpen: state.agentInlineOpen,
  };
}

/** Sub-agents that run in the background now. */
export function backgroundAgents(state: ChatState): AgentState[] {
  return Object.values(state.agents).filter((a) => a.background && a.status === 'running');
}

// A bot's start is refused with `bot_folder_missing` / `bot_folder_failed` (§76); and with `session_gone` when the
// bot itself is gone. None starts a process, so none is followed by `started`.
const START_REFUSALS: ReadonlySet<string> = new Set([
  'session_running',
  'conversation_in_other_chat',
  'invalid_request',
  'worktree_unreadable',
  'bot_folder_missing',
  'bot_folder_failed',
  // A standalone chat's folder is gone (docs/design.md §104).
  'chat_folder_missing',
  'chat_folder_failed',
  'session_gone',
  'scheduled_running',
]);

/** Refusals of a `send` (the echo of it will not come). */
const SEND_REFUSALS: ReadonlySet<string> = new Set(['not_running', 'attachment_invalid', 'remote_forbidden']);

/** Failures that leave nothing to rewind (not even the conversation). */
const REWIND_FATAL: ReadonlySet<string> = new Set(['session_running', 'not_running', 'spawn_failed', 'invalid_request', 'bot_folder_missing', 'bot_folder_failed', 'chat_folder_missing', 'chat_folder_failed', 'scheduled_running']);

/** The queue of a conversation that ended, as the box takes it back (text joined, attachments in order). */
/** An empty new conversation in place of `state`'s. `restored` carries over: its count must keep
 * rising or the message box would take a later one for the one it already put back. Messages held
 * back for a permission answer go back to the message box, as when a conversation ends. */
function newConversationOf(state: ChatState): ChatState {
  return {
    ...initialChatState(),
    ready: state.ready,
    // The list belongs to the connection (the worktree), not to the conversation (§73).
    commands: state.commands,
    models: state.models,
    restored: state.queued.length === 0 ? state.restored : restoredFromQueue(state),
    prefill: state.prefill,
  };
}

function restoredFromQueue(state: ChatState): { seq: number; text: string; attachments: ChatAttachment[] } {
  return {
    seq: (state.restored?.seq ?? 0) + 1,
    text: state.queued.map((q) => q.text).filter((t) => t.trim() !== '').join('\n\n'),
    attachments: state.queued.flatMap((q) => q.attachments),
  };
}

function applyError(state: ChatState, raw: ChatError): ChatState {
  // The answers of a question were refused (docs/design.md §87): the panel says so, the chat's error strip does not.
  if (raw.code === 'invalid_request' && state.items.some((i) => i.kind === 'question' && i.status === 'pending' && i.sending)) {
    return {
      ...state,
      items: state.items.map((i) => (i.kind === 'question' && i.status === 'pending' && i.sending ? { ...i, sending: false, refused: raw.message } : i)),
    };
  }
  // The kind of run is taken when the refusal comes: the line stays as it was worded when the run ends.
  const error: ChatError = raw.code === 'scheduled_running' ? { ...raw, run: state.scheduledRun?.trigger ?? null } : raw;
  // A run began (§77) before this screen knew: what was sent is held until it ends, not shown as an error. What is not a message
  // (`set_*`, `permission`, `rewind`) is refused for the same reason and says nothing.
  // A refused send leaves no echo to come: it is not in flight any more.
  // `not_running` also answers a rewind, so it counts only when no rewind waits; `attachment_invalid` is only ever a send's.
  if (SEND_REFUSALS.has(error.code) && state.pairedSends === 0 && state.rewind === null && state.inFlight.length > 0) state = { ...state, inFlight: state.inFlight.slice(1) };
  const rewinding = state.rewind !== null && (state.rewind.busy || state.rewind.preview === null);
  if (error.code === 'scheduled_running' && !rewinding) {
    if (state.starts > 0 && state.startText !== null) {
      // The refused `start` of a message: no process came of it, and its paired `send` is refused too (ignored below).
      return {
        ...state,
        starts: state.starts - 1,
        running: false,
        busy: false,
        selection: state.selectionBefore,
        runRefused: true,
        queued: [...state.queued, { text: state.startText, attachments: state.startAttachments, forRun: true }],
        startText: null,
        startAttachments: [],
      };
    }
    if (state.starts === 0) {
      if (state.pairedSends > 0) return { ...state, pairedSends: state.pairedSends - 1 };
      const [first, ...rest] = state.inFlight;
      if (first !== undefined) return { ...state, runRefused: true, inFlight: rest, queued: [...state.queued, { ...first, forRun: true }] };
      return state;
    }
  }
  // A refused `start`: no process came of it, and `started` will not come.
  if (state.starts > 0 && START_REFUSALS.has(error.code)) {
    return {
      ...state,
      starts: state.starts - 1,
      running: false,
      busy: false,
      selection: state.selectionBefore,
      resync: true,
      error,
      startText: null,
      startAttachments: [],
      // The message that went with it was refused too: it goes back to the box.
      restored:
        state.startText === null
          ? state.restored
          : { seq: (state.restored?.seq ?? 0) + 1, text: state.startText, attachments: state.startAttachments },
    };
  }
  // The `send` that went with a start that failed has nothing to say.
  if (error.code === 'not_running' && state.pairedSends > 0) {
    return { ...state, pairedSends: state.pairedSends - 1 };
  }
  // The `send` that went with a start was refused: no `user` will come for it.
  if (error.code === 'attachment_invalid' && state.pairedSends > 0) {
    return { ...state, pairedSends: state.pairedSends - 1, error };
  }
  // A failure of the rewind the dialog is waiting on (the preview or the rewind itself) is
  // shown in the dialog, not in the strip.
  if (state.rewind !== null && (state.rewind.busy || state.rewind.preview === null)) {
    if (state.rewind.busy || REWIND_FATAL.has(error.code)) {
      return { ...state, rewind: { ...state.rewind, busy: false, error } };
    }
    // The preview failed but the conversation can still be rewound: like a preview that says the
    // code cannot be restored.
    const preview: RewindFiles = { can_rewind: false, error: error.message, changed: [], insertions: 0, deletions: 0 };
    return { ...state, rewind: { ...state.rewind, preview, previewError: error } };
  }
  return { ...state, error };
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'server':
      return applyEvent(state, action.event, action.at ?? 0);
    case 'open':
      // The pick belongs to the web (the server never says what a start resumed); an error stays
      // for the reader to see (a refused start reconnects to be told the truth).
      // The sub-agent being watched stays (docs/design.md §71): it is asked for again after the replay; the rest are forgotten
      // down to their state, which the replayed `task`s lay over.
      return {
        ...initialChatState(),
        models: state.models,
        selection: state.selection,
        error: state.error,
        restored: state.restored,
        prefill: state.prefill,
        view: state.view,
        agentUnavailable: state.agentUnavailable,
        prevSessionId: state.sessionId ?? state.prevSessionId,
        agents: Object.fromEntries(
          Object.entries(state.agents).map(([id, a]) => [
            id,
            state.view.includes(id)
              ? { ...a, history: 'loading' as const, tries: 0, live: [] }
              : { ...a, history: 'none' as const, tries: 0, live: [], items: [], nextId: 1, seen: {} },
          ]),
        ),
      };
    case 'commandsRequested':
      return state.commands.status === 'none' || state.commands.status === 'failed' ? { ...state, commands: { status: 'loading' } } : state;
    case 'closed':
      // What was held back for a permission answer goes back to the message box.
      return {
        ...state,
        ready: false,
        // An answer that will not come (§73): asked again on the next connection.
        commands: state.commands.status === 'loading' ? { status: 'none' } : state.commands,
        starts: 0,
        stops: 0,
        pairedSends: 0,
        rewind: null,
        scheduledRun: null,
        runRefused: false,
        inFlight: [],
        queued: [],
        restored:
          state.queued.length === 0
            ? state.restored
            : restoredFromQueue(state),
      };
    case 'newConversation':
      // A `stop` was sent: until its `stopped`, what the server says is dropped.
      return { ...newConversationOf(state), stops: state.stops + 1 };
    case 'select':
      return {
        ...initialChatState(),
        ready: state.ready,
        commands: state.commands,
        models: state.models,
        restored: state.restored,
        prefill: state.prefill,
        running: true,
        starts: state.starts + 1,
        stops: state.stops,
        selection: action.target,
        selectionBefore: state.selection ?? (state.sessionId ? { session_id: state.sessionId, fork: false } : null),
        // What the start asked for, not the old conversation's, until the `model` / `mode` / `effort`
        // right after `started` replace it (`init` then names the model in full).
        model: action.model ?? state.model,
        mode: state.mode,
        effort: action.effort ?? null,
        cwd: state.cwd,
      };
    case 'starting':
      return {
        ...state,
        running: true,
        exited: null,
        error: null,
        model: action.model ?? state.model,
        effort: action.effort ?? null,
        starts: state.starts + 1,
        pairedSends: action.paired ? state.pairedSends + 1 : state.pairedSends,
        startText: action.text ?? null,
        startAttachments: action.attachments ?? [],
        selectionBefore: state.selection ?? (state.sessionId ? { session_id: state.sessionId, fork: false } : null),
        selection: action.resume,
      };
    case 'resynced':
      return { ...state, resync: false };
    case 'queue':
      return { ...state, queued: [...state.queued, { text: action.text, attachments: action.attachments ?? [], ...(action.forRun === true ? { forRun: true as const } : {}) }] };
    case 'sent':
      return { ...state, inFlight: [...state.inFlight, { text: action.text, attachments: action.attachments ?? [] }] };
    case 'restoredTaken':
      return state.restored === null || state.restored.attachments.length === 0 ? state : { ...state, restored: { ...state.restored, attachments: [] } };
    case 'unqueue':
      return { ...state, queued: state.queued.slice(1) };
    case 'answered':
      return {
        ...state,
        items: state.items.map((i) =>
          i.kind === 'permission' && i.requestId === action.requestId && i.status === 'pending'
            ? { ...i, status: !action.allow ? 'denied' : action.always ? 'always' : 'allowed' }
            : i,
        ),
      };
    case 'questionSent':
      return {
        ...state,
        items: state.items.map((i) => (i.kind === 'question' && i.requestId === action.requestId && i.status === 'pending' ? { ...i, sending: true, refused: null } : i)),
      };
    case 'setModel':
      return { ...state, model: action.model };
    case 'setMode':
      return { ...state, mode: action.mode };
    case 'setEffort':
      return { ...state, effort: action.effort };
    case 'clearError':
      return { ...state, error: null };
    case 'rewindOpen':
      return { ...state, rewind: { messageId: action.messageId, text: action.text, preview: null, busy: false, sent: null, error: null, previewError: null } };
    case 'rewindSubmit':
      return state.rewind === null ? state : { ...state, rewind: { ...state.rewind, busy: true, sent: action.choice, error: null } };
    case 'rewindClose':
      return { ...state, rewind: null };
    case 'openAgent': {
      const id = action.agentId ?? (action.toolUseId === undefined ? undefined : agentIdOfTool(state, action.toolUseId));
      const agent = id === undefined ? undefined : state.agents[id];
      if (id !== undefined && agent !== undefined) {
        const asking = agent.history !== 'loaded' && agent.history !== 'loading';
        const view = action.nested === true && state.view.length > 0 ? [...state.view, id] : [id];
        // A sub-agent not opened before has only its events: they become its items now.
        const opened = agent.history === 'none' ? buildItems(agent, agent.live) : agent;
        return {
          ...state,
          view,
          agents: asking ? { ...state.agents, [id]: { ...opened, history: 'loading', tries: 0 } } : state.agents,
        };
      }
      if (action.toolUseId === undefined || state.agentUnavailable.includes(action.toolUseId)) return state;
      return { ...state, agentOpening: { toolUseId: action.toolUseId, nested: action.nested === true } };
    }
    case 'viewAgents':
      return { ...state, view: action.path.filter((id) => id in state.agents) };
    case 'agentInlineShown':
      return state.agentInlineOpen.includes(action.toolUseId) ? { ...state, agentInlineOpen: state.agentInlineOpen.filter((t) => t !== action.toolUseId) } : state;
    case 'agentRetry': {
      const agent = state.agents[action.agentId];
      if (agent === undefined || agent.history !== 'unavailable') return state;
      return { ...state, agents: { ...state.agents, [action.agentId]: { ...agent, history: 'loading', ...(action.ended === true ? { endRetried: true } : {}) } } };
    }
  }
}

/** Whether a permission request (or a question, §87) waits for an answer. */
export function hasPendingPermission(state: ChatState): boolean {
  return state.items.some((i) => (i.kind === 'permission' || i.kind === 'question') && i.status === 'pending');
}

/** The first question waiting for an answer (docs/design.md §87): the box's place shows it. */
export function pendingQuestion(state: ChatState): Extract<ChatItem, { kind: 'question' }> | null {
  for (const i of state.items) if (i.kind === 'question' && i.status === 'pending') return i;
  return null;
}

/** What pressing send does with `text`. */
export type SendDecision =
  /** Nothing to send, or the state is not known yet. */
  | { action: 'ignore' }
  /** Hold it: a permission request waits (docs/design.md §47 "画面"), or (`forRun`) a scheduled run goes (§77). */
  | { action: 'queue'; forRun?: true }
  /** Write `send` now. */
  | { action: 'send' }
  /** No process runs: `start` one (continuing `resume` when the conversation is known), then `send`. */
  | { action: 'start'; resume: ResumeTarget | null };

/** Whether a scheduled run is going, or the server said so before this screen knew (§77). */
export function runHolds(state: Pick<ChatState, 'scheduledRun' | 'runRefused'>): boolean {
  return state.scheduledRun !== null || state.runRefused;
}

/** The conversation a `start` continues: the session `init` named, else the one picked (a branch stays a branch). */
export function resumeTargetOf(state: Pick<ChatState, 'sessionId' | 'selection'>): ResumeTarget | null {
  return state.sessionId === null ? state.selection : { session_id: state.sessionId, fork: false };
}

export function decideSend(state: ChatState, text: string, hasAttachments = false): SendDecision {
  if ((text.trim() === '' && !hasAttachments) || !state.ready) return { action: 'ignore' };
  // A scheduled run holds the message (§77): the server refuses a `send` and a `start` meanwhile.
  if (runHolds(state)) return { action: 'queue', forRun: true };
  if (!state.running) {
    return { action: 'start', resume: resumeTargetOf(state) };
  }
  return hasPendingPermission(state) ? { action: 'queue' } : { action: 'send' };
}

/** A queued message to send now: the first one, once no request waits and no run goes, and a process runs. One held for a run (`forRun`) needs
 * no process: the conversation is started (resuming) for it (§77). */
export function nextQueued(state: ChatState): QueuedMessage | null {
  if (!state.ready || hasPendingPermission(state) || runHolds(state)) return null;
  const first = state.queued[0];
  if (first === undefined) return null;
  return state.running || first.forRun === true ? first : null;
}

// ---- Tool rows and cards -----------------------------------------------------------------

/** The longest target a tool row shows before it is cut. */
const TARGET_MAX_CHARS = 80;

function cut(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join('')}…`;
}

function field(input: unknown, key: string): string {
  if (typeof input !== 'object' || input === null) return '';
  const v = (input as Record<string, unknown>)[key];
  return typeof v === 'string' ? v : '';
}

/** `path` relative to `cwd` when it lies under it. */
export function relativeToCwd(path: string, cwd: string | null): string {
  if (cwd === null || cwd === '') return path;
  const base = cwd.endsWith('/') ? cwd : `${cwd}/`;
  return path.startsWith(base) ? path.slice(base.length) : path;
}

const PATH_FIELDS = ['file_path', 'notebook_path', 'path'];

/** What a tool call is about, in a few words: a file for `Read` / `Edit` / `Write`, the first
 * line of the command for `Bash`, the pattern for `Grep` / `Glob`, ... Empty when nothing fits. */
export function toolTarget(name: string, input: unknown, cwd: string | null = null): string {
  for (const key of PATH_FIELDS) {
    const v = field(input, key);
    if (v !== '' && name !== 'Grep' && name !== 'Glob') return cut(relativeToCwd(v, cwd), TARGET_MAX_CHARS);
  }
  switch (name) {
    case 'Bash': {
      const command = field(input, 'command');
      return cut(command.split('\n')[0] ?? '', TARGET_MAX_CHARS);
    }
    case 'Grep':
    case 'Glob': {
      const pattern = field(input, 'pattern');
      return cut(pattern, TARGET_MAX_CHARS);
    }
    case 'WebFetch':
      return cut(field(input, 'url'), TARGET_MAX_CHARS);
    case 'WebSearch':
      return cut(field(input, 'query'), TARGET_MAX_CHARS);
    default:
      for (const key of ['command', 'pattern', 'url', 'query', 'description', 'prompt']) {
        const v = field(input, key);
        if (v !== '') return cut(v.split('\n')[0] ?? '', TARGET_MAX_CHARS);
      }
      return '';
  }
}

/** How much of a tool's input the expanded row and the card show. */
const INPUT_MAX_CHARS = 2000;

/** A tool's input as indented JSON, cut. */
export function inputText(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input, null, 2) ?? '';
  } catch {
    text = '';
  }
  return cut(text, INPUT_MAX_CHARS);
}

/** The one line of a permission card that says what would run: the tool's target, or its input
 * compactly when it has no target. */
export function permissionSummary(toolName: string, input: unknown, cwd: string | null = null): string {
  const target = toolTarget(toolName, input, cwd);
  if (target !== '') return target;
  let text: string;
  try {
    text = JSON.stringify(input) ?? '';
  } catch {
    text = '';
  }
  return text === 'null' || text === '{}' ? '' : cut(text, 200);
}

/** The duration of a turn: `850ms`, `3.2s`, `1m 5s`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const whole = Math.round(s);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}

/** The cost of a turn: `$0.0123`; under a cent four digits, else two. */
export function formatCost(usd: number): string {
  return `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

/** The footer's line for the last turn, `3.2s · $0.0123`; empty when the server sent neither. */
export function resultLine(result: ChatResult): string {
  const parts: string[] = [];
  if (result.durationMs !== null) parts.push(formatDuration(result.durationMs));
  if (result.costUsd !== null) parts.push(formatCost(result.costUsd));
  return parts.join(' · ');
}

/** The footer's text for the last turn: `Stopped or failed · 3.2s · $0.05` for a failed one (a
 * separator of its own, not a space: no space goes before a number in Japanese). */
export function resultSummary(result: ChatResult, t: T): string {
  const line = resultLine(result);
  if (!result.isError) return line;
  const label = t('claudeChat.result.error');
  return line === '' ? label : `${label} · ${line}`;
}

/** Whether a keydown sends (docs/design.md §47 "画面"), never inside an IME composition. With `cmdEnterOnly` off
 * (the default) Enter and ⌘/Ctrl+Enter send and Shift+Enter is a new line; on, only ⌘/Ctrl+Enter sends
 * (the key of the comment boxes, `isConversationSubmitKeydown`, §16). The plain-Enter send needs no
 * modifier at all: Alt(Option)+Enter stays a new line (as in Slack), like Shift+Enter. */
export function isSendKey(
  e: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey?: boolean; altKey?: boolean; isComposing: boolean; keyCode?: number },
  cmdEnterOnly: boolean,
): boolean {
  if (isConversationSubmitKeydown(e)) return true;
  if (cmdEnterOnly) return false;
  if (e.isComposing || e.keyCode === 229) return false;
  return e.key === 'Enter' && e.shiftKey !== true && e.altKey !== true;
}

// ---- The conversation picker -------------------------------------------------------------

/** One row of `GET /api/sessions/{id}/claude/sessions`. */
export interface ClaudeSessionSummary {
  session_id: string;
  first_prompt: string;
  /** RFC 3339. */
  updated_at: string;
  /** Another Claude Code process has it open: only a branch can be continued. */
  running: boolean;
  /** The chat that holds it (docs/design.md §59 「1 つのワークツリーで複数のセッション」); `null`: none. */
  chat_id: number | null;
}

/**
 * Another chat of the worktree holds this conversation: only a branch can be continued (a conversation
 * is held by one chat). `chatId` is this chat (`undefined`: the default chat, whose id the web does not
 * know), `currentSessionId` the conversation this chat runs, which it always may select.
 */
export function heldByOtherChat(s: ClaudeSessionSummary, chatId: number | undefined, currentSessionId: string | null): boolean {
  return s.chat_id !== null && s.chat_id !== chatId && s.session_id !== currentSessionId;
}

export const NEW_CONVERSATION = 'new';
/** The conversation this chat runs, when it is not in the list (not written to a transcript yet,
 * or a branch just made). */
export const CURRENT_CONVERSATION = 'current';

/** The `<option>` value of a listed session: a running one can only be branched. */
export function conversationValue(s: ClaudeSessionSummary, otherChat = false): string {
  return `${s.running || otherChat ? 'fork' : 'resume'}:${s.session_id}`;
}

/** What picking `value` starts: `null` for a new conversation, `undefined` for a value that
 * starts nothing (the current conversation, an unknown value). */
export function parseConversationValue(value: string): ResumeTarget | null | undefined {
  if (value === NEW_CONVERSATION) return null;
  const m = /^(resume|fork):(.+)$/.exec(value);
  return m ? { session_id: m[2], fork: m[1] === 'fork' } : undefined;
}

/** The value the picker shows for the chat's conversation `sessionId`. */
export function selectedConversation(
  sessionId: string | null,
  list: readonly ClaudeSessionSummary[],
  selection: ResumeTarget | null = null,
): string {
  // Before `init` (it comes with the first message) the picked conversation is the one shown.
  if (sessionId === null) {
    return selection === null ? NEW_CONVERSATION : `${selection.fork ? 'fork' : 'resume'}:${selection.session_id}`;
  }
  const listed = list.find((s) => s.session_id === sessionId);
  return listed ? conversationValue(listed) : CURRENT_CONVERSATION;
}

// ---- Wordings ----------------------------------------------------------------------------

/** The line for a refusal of the server (`error` event): the dictionary's wording for the codes it
 * knows, else the server's own message. */
export function chatErrorMessage(error: ChatError, t: T): string {
  switch (error.code) {
    case 'session_running':
      return t('claudeChat.error.session_running');
    case 'not_running':
      return t('claudeChat.error.not_running');
    // What the outward connection may not send (rewinding, attachments, §98).
    case 'remote_forbidden':
      return t('claudeChat.error.remote_forbidden');
    case 'conversation_in_other_chat':
      return t('claudeChat.error.conversation_in_other_chat');
    case 'worktree_unreadable':
      return t('claudeChat.error.worktree_unreadable');
    // A bot's folder is gone (docs/design.md §76): the start is refused and the history still shows.
    case 'bot_folder_missing':
      return t('claudeChat.error.bot_folder_missing');
    case 'chat_folder_missing':
      return t('claudeChat.error.chat_folder_missing');
    case 'chat_folder_failed':
      return t('claudeChat.error.chat_folder_failed', { message: error.message });
    case 'bot_folder_failed':
      return t('claudeChat.error.bot_folder_failed', { message: error.message });
    case 'scheduled_running':
      return t(error.run === 'worker' ? 'claudeChat.error.worker_running' : error.run === 'github' ? 'claudeChat.error.github_running' : error.run === 'look_around' ? 'claudeChat.error.look_around_running' : error.run === 'schedule' ? 'claudeChat.error.scheduled_running' : 'claudeChat.error.run_running');
    case 'rewind_start_failed':
      return t('claudeChat.rewind.error.start_failed');
    case 'control_failed':
      return t('claudeChat.error.control_failed', { message: error.message });
    case 'attachment_invalid':
      return t('claudeChat.error.attachment_invalid', { message: error.message });
    default:
      return t('claudeChat.error.other', { message: error.message });
  }
}

/** The note for how the process ended. */
export function exitedMessage(exited: { code: number | null; reason: string }, t: T): string {
  if (exited.reason === 'stopped') return t('claudeChat.exited.stopped');
  if (exited.reason === 'account_error') return t('claudeChat.exited.accountError');
  return exited.reason === '' ? t('claudeChat.exited.plain') : t('claudeChat.exited.reason', { reason: exited.reason });
}

/** The label of a listed session in the picker. */
export function conversationLabel(s: ClaudeSessionSummary, t: T, when: string, otherChat = false): string {
  const prompt = s.first_prompt.trim() === '' ? t('claudeChat.session.noPrompt') : s.first_prompt;
  if (otherChat && !s.running) return t('claudeChat.session.otherChat', { prompt });
  return s.running ? t('claudeChat.session.running', { prompt }) : t('claudeChat.session.resume', { prompt, when });
}

/** The dictionary key of each mode's label. */
export const CHAT_MODE_LABEL_KEYS = {
  manual: 'claudeChat.mode.manual',
  acceptEdits: 'claudeChat.mode.acceptEdits',
  plan: 'claudeChat.mode.plan',
  auto: 'claudeChat.mode.auto',
  bypass: 'claudeChat.mode.bypass',
} as const satisfies Record<ChatMode, string>;

// ---- Rewinding (docs/design.md §61) -------------------------------------------------------

/** What a rewind restores. */
export type RewindChoice = 'both' | 'conversation' | 'code';

/** Whether the dialog offers the code choices for this preview. */
export function canRewindCode(preview: RewindFiles | null): boolean {
  return preview !== null && preview.can_rewind && preview.changed.length > 0;
}

/** The choice shown when the dialog opens, and the one to fall back to when the code cannot be restored. */
export function defaultRewindChoice(preview: RewindFiles | null): RewindChoice {
  return preview === null || canRewindCode(preview) ? 'both' : 'conversation';
}

/** The `rewind` the choice stands for. */
export function rewindRequest(messageId: string, choice: RewindChoice): ClientMessage {
  return { type: 'rewind', user_message_id: messageId, conversation: choice !== 'code', files: choice !== 'conversation' };
}

/** An error as the rewind dialog says it (docs/design.md §61). `afterRewind`: `Rewind` was pressed (not the preview). */
export function rewindErrorMessage(error: ChatError, t: T, afterRewind = false): string {
  switch (error.code) {
    case 'session_running':
      return t('claudeChat.rewind.error.session_running');
    case 'not_running':
      return t('claudeChat.rewind.error.not_running');
    case 'busy':
      return t('claudeChat.rewind.error.busy');
    case 'message_not_found':
      return t('claudeChat.rewind.error.message_not_found');
    case 'rewind_timeout':
      // After `Rewind` the files may still be restored later (docs/design.md §61).
      return t(afterRewind ? 'claudeChat.rewind.error.rewind_timeout_after_rewind' : 'claudeChat.rewind.error.rewind_timeout');
    case 'cannot_rewind_files':
      return t('claudeChat.rewind.error.cannot_rewind_files', { message: error.message });
    case 'spawn_failed':
      return t('claudeChat.rewind.error.spawn_failed');
    case 'rewind_start_failed':
      return t('claudeChat.rewind.error.start_failed');
    default:
      return chatErrorMessage(error, t);
  }
}

/** Why the rewind button of a message is off, `null` when it works. */
export function rewindDisabledReason(state: ChatState, t: T): string | null {
  if (!state.ready) return t('claudeChat.rewind.notReady');
  if (state.starts > 0) return t('claudeChat.rewind.starting');
  if (state.busy || hasPendingPermission(state) || runHolds(state)) return t('claudeChat.rewind.busy');
  return null;
}
