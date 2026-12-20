import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import {
  type AssistantBlock,
  type ChatAction,
  type ChatItem,
  type ChatState,
  chatReducer,
  type ClaudeSessionSummary,
  initialChatState,
  type RewindDialogState,
  type ServerEvent,
} from '../../lib/claudeChat';
import type { AttachmentView, ChatAttachment } from '../../lib/chatAttachments';
import { type GithubEventFixture, githubEventsText } from '../../lib/githubEventsFixture';
import { type WorkerFixture, workerReportText } from '../../lib/workerReportFixture';
import { AttachmentChips } from './AttachmentChips';
import { ChatBubble } from './ChatBubble';
import { RewindDialog } from './RewindDialog';
import { ChatComposer } from './ChatComposer';
import { ClaudeChatNotice } from './ClaudeChatNotice';
import { ClaudeChatView, type ClaudeChatViewProps } from './ClaudeChatView';
import { PermissionCard } from './PermissionCard';
import { ToolRow } from './ToolRow';
import { useAppStore } from '../../store';

// docs/design.md §47 "画面": the Claude chat's parts and the whole, without a WebSocket. The
// chat sits in the right panel (320 to 960px wide), so the frame is 420px.

const meta = {
  title: 'ClaudeChat/ClaudeChat',
  decorators: [
    (Story) => (
      <div
        style={{
          width: 420,
          height: 560,
          margin: 16,
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--bg)',
          color: 'var(--text)',
          border: '1px solid var(--border)',
          borderRadius: 6,
        }}
      >
        <Story />
      </div>
    ),
  ],
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const toolItem = (over: Partial<Extract<ChatItem, { kind: 'tool' }>> = {}): Extract<ChatItem, { kind: 'tool' }> => ({
  kind: 'tool',
  id: 1,
  toolUseId: 't1',
  name: 'Read',
  input: { file_path: '/work/serpiff/src/a.rs' },
  result: { content: 'fn main() {\n    println!("hi");\n}', truncated: false, isError: false },
  fromHistory: false,
  ...over,
});

const permissionItem = (
  over: Partial<Extract<ChatItem, { kind: 'permission' }>> = {},
): Extract<ChatItem, { kind: 'permission' }> => ({
  kind: 'permission',
  id: 2,
  requestId: 'r1',
  toolName: 'Bash',
  description: 'Run the tests',
  input: { command: 'cargo test --workspace' },
  alwaysMode: 'acceptEdits',
  status: 'pending',
  ...over,
});

export const UserBubble: Story = {
  render: () => (
    <div style={{ padding: 12 }}>
      <ChatBubble side="user" copyText="Fix the failing test in `a.rs`">
        <div style={{ whiteSpace: 'pre-wrap' }}>Fix the failing test in `a.rs`</div>
      </ChatBubble>
    </div>
  ),
};

const swatch = (color: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="${color}"/></svg>`)}`;

const attached: AttachmentView[] = [
  { name: 'before.png', kind: 'image', size: 182_400, thumbnail: swatch('#8ab4f8') },
  { name: 'after.png', kind: 'image', size: 190_100, thumbnail: swatch('#81c995') },
  { name: 'spec.pdf', kind: 'pdf', size: 1_258_291, thumbnail: null },
  { name: 'notes.txt', kind: 'text', size: 3_072, thumbnail: null },
  { name: null, kind: 'image', size: null, thumbnail: null },
];

/** Files above the text, in the same shape as the box's row (no remove button); the last is an image from the history. */
export const UserBubbleWithAttachments: Story = {
  render: () => (
    <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <ChatBubble side="user" copyText="Compare these two screens">
        <AttachmentChips items={attached} />
        <div style={{ whiteSpace: 'pre-wrap' }}>Compare these two screens</div>
      </ChatBubble>
      <ChatBubble side="user" queued>
        <AttachmentChips items={attached.slice(2, 4)} />
      </ChatBubble>
    </div>
  ),
};

const picked: ChatAttachment[] = [
  { name: 'before.png', kind: 'image', size: 182_400, thumbnail: swatch('#8ab4f8'), media_type: 'image/png', data: '' },
  { name: 'spec.pdf', kind: 'pdf', size: 1_258_291, thumbnail: null, media_type: 'application/pdf', data: '' },
  { name: 'notes.txt', kind: 'text', size: 3_072, thumbnail: null, media_type: 'text/plain', data: '' },
];

const composerBase = { ready: true, chat: initialChatState(), model: 'opus', effort: 'medium', mode: 'auto', onModel: fn(), onEffort: fn(), onMode: fn(), onSend: fn(() => true), onInterrupt: fn() } as const;

/** The box at rest: one frame with the foot (clip, model, effort, mode, send key, Send greyed while empty). */
export const ComposerEmpty: Story = {
  render: () => <ChatComposer busy={false} {...composerBase} />,
};

/** A turn is running: the ring around Stop turns (still, with `prefers-reduced-motion`); the title says it is working. */
export const ComposerBusy: Story = {
  render: () => <ChatComposer busy {...composerBase} chat={{ ...initialChatState(), running: true, mode: 'auto', model: 'claude-opus-4-8' }} />,
};

/** What the server told about the models (§47 "エフォート"): Opus takes all five, Sonnet has no `xhigh`, Haiku takes none. */
const models = [
  { value: 'opus', resolved_model: 'claude-opus-4-8', effort_levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'sonnet', resolved_model: 'claude-sonnet-5-5', effort_levels: ['low', 'medium', 'high', 'max'] },
  { value: 'haiku', resolved_model: 'claude-haiku-4-5', effort_levels: [] },
];

/** A model with efforts: the effort sits right of the model. */
export const ComposerEffort: Story = {
  render: () => <ChatComposer busy={false} {...composerBase} chat={{ ...initialChatState(), models }} />,
};

/** Sonnet has no xHigh: the saved xHigh is shown as High, and xHigh is not among the options. */
export const ComposerEffortRounded: Story = {
  render: () => <ChatComposer busy={false} {...composerBase} model="sonnet" effort="xhigh" chat={{ ...initialChatState(), models }} />,
};

/** A model without effort (Haiku 4.5): no effort select. */
export const ComposerEffortUnsupported: Story = {
  render: () => <ChatComposer busy={false} {...composerBase} model="haiku" chat={{ ...initialChatState(), models }} />,
};

/** The right panel at its narrowest (320px) with the effort too: the foot stays on one line; the model, then the send key, then the effort, shrink first. */
export const ComposerEffortNarrow: Story = {
  decorators: [(Story) => <div style={{ width: 320 }}><Story /></div>],
  render: () => <ChatComposer busy={false} {...composerBase} effort="xhigh" chat={{ ...initialChatState(), models }} />,
};

/** The right panel at its narrowest (320px): the foot stays on one line; the model, then the send key, then the effort, shrink first. */
export const ComposerNarrow: Story = {
  decorators: [(Story) => <div style={{ width: 320 }}><Story /></div>],
  render: () => <ChatComposer busy={false} {...composerBase} initialAttachments={picked.slice(0, 2)} initialRefusal={{ code: 'unsupported', name: 'archive.zip' }} />,
};

/** The box with files in its row (the box takes them back as it does a queue). */
export const ComposerWithAttachments: Story = {
  render: () => (
    <ChatComposer busy={false} {...composerBase} initialAttachments={picked} />
  ),
};

/** A file that cannot be attached (it has a NUL byte) is turned away with one line under the row. */
export const ComposerWithRefusal: Story = {
  render: () => (
    <ChatComposer
      busy={false}
      {...composerBase}
      initialAttachments={picked.slice(0, 1)}
      initialRefusal={{ code: 'unsupported', name: 'archive.zip' }}
    />
  ),
};

/** Voice input (§82) while recording: the microphone button is pressed, with the meter, the clock and "Esc to cancel" after it. */
export const ComposerRecording: Story = {
  render: () => <ChatComposer busy={false} {...composerBase} initialText="Please look at " initialVoice={{ phase: 'recording', level: 0.6, elapsed: 12 }} />,
};

/** While the audio is turned into text (it can take tens of seconds when the machine is busy): the wait and a Cancel. */
export const ComposerTranscribing: Story = {
  render: () => <ChatComposer busy={false} {...composerBase} initialVoice={{ phase: 'transcribing' }} />,
};

/** The fetch of the model: progress and a Cancel. */
export const ComposerFetchingVoiceModel: Story = {
  render: () => <ChatComposer busy={false} {...composerBase} initialVoice={{ phase: 'downloading', model: { state: 'downloading', received: 324_000_000, total: 875_073_173, model: 'Whisper large-v3-turbo Q8_0' } }} />,
};

/** The microphone is refused: the line above the box says where to allow it (it can be closed). */
export const ComposerMicrophoneDenied: Story = {
  render: () => <ChatComposer busy={false} {...composerBase} initialVoice={{ notice: { kind: 'denied' } }} />,
};

/** The foot at 320px while recording: the strip shrinks (with an ellipsis) before the send key does. */
export const ComposerRecordingNarrow: Story = {
  decorators: [(Story) => <div style={{ width: 320 }}><Story /></div>],
  render: () => <ChatComposer busy={false} {...composerBase} initialVoice={{ phase: 'recording', level: 0.3, elapsed: 75 }} />,
};

/** The question before the model is fetched (the first press of the microphone). */
export const ComposerVoiceModelQuestion: Story = {
  render: () => <ChatComposer busy={false} {...composerBase} initialVoice={{ phase: 'consent', model: { state: 'absent', total: 875_073_173, model: 'Whisper large-v3-turbo Q8_0' } }} />,
};

/** The completion opens only for a box the reader is in: the story puts the focus there. */
const focusBox = ({ canvasElement }: { canvasElement: HTMLElement }) => canvasElement.querySelector('textarea')?.focus();

const skills = [
  { name: 'code-review', description: 'Review the current diff for correctness bugs (user)', argument_hint: '[level]', aliases: ['review'] },
  { name: 'review-pr', description: 'Review a pull request, reading the diff, the discussion and the checks one by one before it says anything about the change at all (project)', argument_hint: '<number>', aliases: [] },
  { name: 'rewind', description: 'Restore the conversation or the code to a previous point', argument_hint: '', aliases: [] },
  { name: 'anthropic-skills:docx', description: 'Create, read and edit Word documents (plugin)', argument_hint: '', aliases: [] },
  { name: 'resume', description: 'Resume a conversation', argument_hint: '', aliases: ['continue'] },
];

/** `/re` in the box: the list opens upwards; `code-review` matched by its alias (shown after the name), a long description is cut with an ellipsis and the `(user)` / `(project)` marks stay. */
export const ComposerSkillCompletion: Story = {
  play: focusBox,
  decorators: [(Story) => <div style={{ paddingTop: 220 }}><Story /></div>],
  render: () => <ChatComposer busy={false} {...composerBase} initialText="/re" chat={{ ...initialChatState(), commands: { status: 'ready', list: skills } }} />,
};

/** `/` alone lists everything by name; more than 8 rows scroll. */
export const ComposerSkillCompletionAll: Story = {
  play: focusBox,
  decorators: [(Story) => <div style={{ paddingTop: 260 }}><Story /></div>],
  render: () => (
    <ChatComposer
      busy={false}
      {...composerBase}
      initialText="/"
      chat={{ ...initialChatState(), commands: { status: 'ready', list: [...skills, ...Array.from({ length: 8 }, (_, i) => ({ name: `skill-${i + 1}`, description: `Skill number ${i + 1} (user)`, argument_hint: '', aliases: [] }))] } }}
    />
  ),
};

/** The list is on its way: one line. */
export const ComposerSkillCompletionLoading: Story = {
  play: focusBox,
  decorators: [(Story) => <div style={{ paddingTop: 60 }}><Story /></div>],
  render: () => <ChatComposer busy={false} {...composerBase} initialText="/" chat={{ ...initialChatState(), commands: { status: 'loading' } }} />,
};

/** A file being dragged over the chat: the overlay shows. */
export const DropOverlay: Story = {
  render: () => view({ items: conversation.slice(0, 2), running: true }, { initialDragging: true }),
};

export const ClaudeBubble: Story = {
  render: () => (
    <div style={{ padding: 12 }}>
      <ChatBubble
        side="claude"
        copyText="The test **fails** because of an off-by-one."
        html="<p>The test <strong>fails</strong> because of an off-by-one:</p><pre><code>for i in 0..=n {}\n</code></pre>"
      />
    </div>
  ),
};

export const ToolLine: Story = {
  render: () => (
    <div style={{ padding: 12 }}>
      <ToolRow item={toolItem()} cwd="/work/serpiff" />
    </div>
  ),
};

export const ToolLineFailedAndCut: Story = {
  render: () => (
    <div style={{ padding: 12 }}>
      <ToolRow
        item={toolItem({
          name: 'Bash',
          input: { command: 'cargo test --workspace -- --nocapture' },
          result: { content: 'error[E0425]: cannot find value `x`', truncated: true, isError: true },
        })}
        cwd={null}
      />
    </div>
  ),
};

export const Permission: Story = {
  render: () => (
    <div style={{ padding: 12 }}>
      <PermissionCard item={permissionItem()} cwd={null} onAnswer={fn()} />
    </div>
  ),
};

export const PermissionWithoutAlways: Story = {
  render: () => (
    <div style={{ padding: 12 }}>
      <PermissionCard item={permissionItem({ alwaysMode: null })} cwd={null} onAnswer={fn()} />
    </div>
  ),
};

export const PermissionAnswered: Story = {
  render: () => (
    <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
      {(['allowed', 'always', 'denied', 'cancelled'] as const).map((status) => (
        <PermissionCard key={status} item={permissionItem({ status })} cwd={null} onAnswer={fn()} />
      ))}
    </div>
  ),
};

export const NoToken: Story = { render: () => <ClaudeChatNotice state={{ kind: 'no-token' }} /> };
export const WorktreeMissing: Story = {
  render: () => <ClaudeChatNotice state={{ kind: 'worktree-missing', path: '/Users/mika/.local/share/serpiff/worktrees/demo/7' }} />,
};
export const Connecting: Story = { render: () => <ClaudeChatNotice state={{ kind: 'connecting' }} /> };
export const Reconnecting: Story = {
  render: () => <ClaudeChatNotice state={{ kind: 'reconnecting', attempt: 2, delayMs: 2000 }} />,
};
/** Another tab or window took the chat over (close code 4001). */
export const OpenedElsewhere: Story = {
  render: () => <ClaudeChatNotice state={{ kind: 'disconnected', disconnect: { kind: 'replaced' } }} onAction={fn()} />,
};
export const Disconnected: Story = {
  render: () => <ClaudeChatNotice state={{ kind: 'disconnected', disconnect: { kind: 'lost' } }} onAction={fn()} />,
};
export const Failed: Story = {
  render: () => (
    <ClaudeChatNotice
      state={{ kind: 'disconnected', disconnect: { kind: 'failed', reason: 'The worktree was given to another session' } }}
      onAction={fn()}
    />
  ),
};

const sessions: ClaudeSessionSummary[] = [
  { session_id: 'a1', first_prompt: 'Fix the failing test in a.rs', updated_at: '2026-10-26T10:00:00Z', running: false, chat_id: null },
  { session_id: 'b2', first_prompt: 'Refactor the parser', updated_at: '2026-10-27T01:00:00Z', running: true, chat_id: null },
];

function view(state: Partial<ChatState>, props: Partial<ClaudeChatViewProps> = {}) {
  return (
    <ClaudeChatView
      state={{ ...initialChatState(), ready: true, ...state }}
      notice={null}
      model="opus"
      effort="medium"
      mode="manual"
      sessions={sessions}
      onSend={fn(() => true)}
      onAnswer={fn()}
      onInterrupt={fn()}
      onEnd={fn()}
      onSelectConversation={fn()}
      onModel={fn()}
      onEffort={fn()}
      onMode={fn()}
      onDismissError={fn()}
      onReconnect={fn()}
      {...props}
    />
  );
}

const conversation: ChatItem[] = [
  { kind: 'user', id: 1, text: 'Why does the test in a.rs fail?', attachments: [] },
  toolItem({ id: 2 }),
  {
    kind: 'assistant',
    id: 3,
    markdown: 'The loop runs one step too far.',
    html: '<p>The loop runs one step too far.</p>',
  },
  { kind: 'user', id: 4, text: 'Fix it, then run the tests.', attachments: [] },
  toolItem({ id: 5, toolUseId: 't2', name: 'Edit', input: { file_path: '/work/serpiff/src/a.rs' }, result: null }),
];

/** An empty chat with no conversation yet. */
export const Empty: Story = { render: () => view({}) };

/** A conversation another chat of the worktree holds is listed as "Open in another session", to be continued as a branch only (docs/design.md §59). */
export const ConversationInAnotherSession: Story = {
  render: () =>
    view(
      {},
      {
        chatId: 7,
        sessions: [
          { session_id: 'a1', first_prompt: 'Fix the failing test in a.rs', updated_at: '2026-10-26T10:00:00Z', running: false, chat_id: 7 },
          { session_id: 'b2', first_prompt: 'Refactor the parser', updated_at: '2026-10-27T01:00:00Z', running: false, chat_id: 8 },
        ],
      },
    ),
};

export const Conversation: Story = {
  render: () =>
    view({
      items: conversation,
      running: true,
      sessionId: 'c3',
      model: 'claude-opus-4-8',
      mode: 'default',
      cwd: '/work/serpiff',
      lastResult: { isError: false, subtype: 'success', durationMs: 4200, costUsd: 0.0831, message: null },
    }),
};

const storyNow = new Date();
const atDaysAgo = (days: number, h: number, m: number) => new Date(storyNow.getFullYear(), storyNow.getMonth(), storyNow.getDate() - days, h, m, 12).toISOString();
const timedMessage = (id: number, text: string, at: string): ChatItem => ({ kind: 'user', id, text, attachments: [], at });
const timedReply = (id: number, markdown: string, at: string): ChatItem => ({ kind: 'assistant', id, markdown, html: `<p>${markdown}</p>`, at });

/** The time under a message (docs/design.md §47 "発言の時刻"): a user message always; Claude's only under the last text of an ended turn. Another day has the date, another year the year too. */
export const MessageTimes: Story = {
  render: () =>
    view({
      items: [
        timedMessage(1, 'A year ago: why does the test fail?', '2025-03-14T00:41:12Z'),
        timedReply(2, 'The loop runs one step too far.', '2025-03-14T00:42:30Z'),
        timedMessage(3, 'Ten days ago: fix it.', atDaysAgo(10, 9, 41)),
        timedReply(4, 'First I will read the file.', atDaysAgo(10, 9, 42)),
        toolItem({ id: 5 }),
        timedReply(6, 'Fixed. The tests pass.', atDaysAgo(10, 9, 43)),
        timedMessage(7, 'Today: thanks.', atDaysAgo(0, 9, 50)),
        timedReply(8, 'You are welcome.', atDaysAgo(0, 9, 51)),
      ],
      running: true,
    }),
};

/** The same in Japanese: the year before the date for another year. */
export const MessageTimesJapanese: Story = {
  render: MessageTimes.render!,
  beforeEach: () => {
    useAppStore.setState({ language: 'ja' });
    return () => useAppStore.setState({ language: 'en' });
  },
};

/** A turn in progress: the user's message has its time, Claude's text does not until the result. */
export const MessageTimesInProgress: Story = {
  render: () =>
    view({
      items: [timedMessage(1, 'Fix it, then run the tests.', atDaysAgo(0, 9, 41)), timedReply(2, 'Reading the file first.', atDaysAgo(0, 9, 41)), toolItem({ id: 3, result: null })],
      running: true,
      busy: true,
    }),
};

/** A scheduled run's turn has no time under its bubbles: the divider says when. */
export const MessageTimesInScheduledRun: Story = {
  render: () =>
    view({
      items: [
        { kind: 'user', id: 1, text: runMarker(`${storyNow.getFullYear()}-${String(storyNow.getMonth() + 1).padStart(2, '0')}-${String(storyNow.getDate()).padStart(2, '0')} 09:00`, 'Check the PRs'), attachments: [], at: atDaysAgo(0, 9, 0) },
        timedReply(2, 'Two PRs wait for review.', atDaysAgo(0, 9, 1)),
      ],
      running: true,
    }),
};

/** In a wide pane (the Develop screen, docs/design.md §59): the bands run edge to edge, their contents stay 860px wide. */
export const ReadableWidth: Story = {
  render: () => (
    <div style={{ height: 480, display: 'flex' }}>
      {view(
        {
          items: conversation,
          running: true,
          sessionId: 'c3',
          lastResult: { isError: false, subtype: 'success', durationMs: 4200, costUsd: 0.0831, message: null },
        },
        { readableWidth: true },
      )}
    </div>
  ),
  parameters: { layout: 'fullscreen' },
};

/** Scrolled up in a long conversation: the round button at the bottom right, beside the text, goes back to the end (docs/design.md §47 "一番下へ移るボタン"). */
export const ScrollToBottomButton: Story = {
  render: () => (
    <div style={{ height: 420, display: 'flex' }}>
      {view({ items: Array.from({ length: 4 }, (_, i) => conversation.map((c, j) => ({ ...c, id: i * 10 + j + 1 }) as ChatItem)).flat(), running: true, sessionId: 'c3' })}
    </div>
  ),
  parameters: { layout: 'fullscreen' },
  play: async ({ canvasElement }) => {
    const log = canvasElement.querySelector<HTMLElement>('[data-chat-timeline]');
    if (log === null) return;
    log.scrollTop = 0;
    log.dispatchEvent(new Event('scroll', { bubbles: true }));
  },
};

/** A sent user message drawn from the server's HTML (Issue #1433): headings, emphasis, code, list, quote, table and links on the user's tinted bubble. */
export const UserMarkdown: Story = {
  render: () =>
    view({
      items: [
        {
          kind: 'user',
          id: 1,
          text: '## Plan',
          html:
            '<h2>Plan</h2><p>Make <strong>a.rs</strong> pass, see <code>cargo test</code> and <a href="https://example.com/a">https://example.com/a</a>.<br>Second line.</p>' +
            '<ul><li>one</li><li>two</li></ul><blockquote><p>quoted text</p></blockquote>' +
            '<pre><code>let x = 1;\n</code></pre>' +
            '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table><p><del>old</del> <span class="suggestion-link">foo.rs</span></p>',
          attachments: [],
        },
      ],
    }),
};

/** Links in the messages (docs/design.md §47 "発言の中のリンク"): the user's URLs (sent and queued) and the server's `<a href>`, with a `title` when the text differs, and a link that stays text. */
export const Links: Story = {
  render: () =>
    view({
      items: [
        { kind: 'user', id: 1, text: 'https://example.com/a を見て。', attachments: [] },
        {
          kind: 'assistant',
          id: 2,
          markdown: '見て https://example.com/a。',
          html: '<p>見て <a href="https://example.com/a" rel="noopener noreferrer">https://example.com/a</a>。</p><p>詳しくは <a href="https://example.com" title="https://example.com" rel="noopener noreferrer">docs</a> と <span class="suggestion-link">foo.rs (crates/a/foo.rs:12)</span> を。</p>',
        },
      ],
      queued: [{ text: 'こちらも https://example.com/b を。', attachments: [] }],
      running: true,
      busy: true,
      sessionId: 'c3',
    }),
};

/** The answer is being written (plain text), and a turn runs: Stop replaces Send. */
export const Answering: Story = {
  render: () =>
    view({
      items: conversation.slice(0, 2),
      partial: 'The loop runs one step too far, because the range is inclusive',
      running: true,
      busy: true,
      sessionId: 'c3',
      model: 'claude-sonnet-5-5',
      mode: 'plan',
      cwd: '/work/serpiff',
    }),
};

const fruitQuestion = {
  question: 'Which fruit do you want?',
  header: 'Fruit',
  multiSelect: false,
  options: [
    { label: 'Apple', description: 'Crisp and a little sour' },
    { label: 'Banana', description: 'Soft and sweet' },
    { label: 'Cherry', description: 'Small, with a stone' },
  ],
};
const colorQuestion = {
  question: 'Which colors should the label use?',
  header: 'Color',
  multiSelect: true,
  options: [
    { label: 'Red', description: '' },
    { label: 'Green', description: 'Also fine on a dark background' },
    { label: 'Blue', description: '' },
  ],
};
const questionItem = (over: Partial<Extract<ChatItem, { kind: 'question' }>> = {}): Extract<ChatItem, { kind: 'question' }> => ({
  kind: 'question',
  id: 9,
  requestId: 'q1',
  questions: [fruitQuestion],
  status: 'pending',
  answers: null,
  sending: false,
  refused: null,
  ...over,
});
const asking = (item: Extract<ChatItem, { kind: 'question' }>) =>
  view({ items: [...conversation.slice(0, 1), item], running: true, busy: true, sessionId: 'c3', model: 'claude-opus-4-8', mode: 'default' }, { onAnswerQuestion: fn(() => true) });

/** AskUserQuestion with one question: it takes the message box's place (docs/design.md §87). */
export const QuestionOne: Story = { render: () => asking(questionItem()) };

/** Several questions, answered one at a time: the strip on top, `1 / 2`, Back / Next. */
export const QuestionSeveral: Story = { render: () => asking(questionItem({ questions: [fruitQuestion, colorQuestion] })) };

/** A multiple choice question: checkboxes, and an Other with a text. */
export const QuestionMultiSelect: Story = { render: () => asking(questionItem({ questions: [colorQuestion] })) };

/** After the answers: a small line where the question was. */
export const QuestionAnswered: Story = {
  render: () =>
    view({
      items: [
        ...conversation.slice(0, 1),
        questionItem({ questions: [fruitQuestion, colorQuestion], status: 'allowed', answers: { [fruitQuestion.question]: 'Banana', [colorQuestion.question]: 'Red, Blue' } }),
      ],
      running: true,
      sessionId: 'c3',
    }),
};

/** Declined with `Don't answer`, and cancelled. */
export const QuestionNotAnswered: Story = {
  render: () =>
    view({
      items: [
        ...conversation.slice(0, 1),
        questionItem({ id: 9, status: 'denied' }),
        questionItem({ id: 10, requestId: 'q2', status: 'cancelled' }),
      ],
      running: true,
      sessionId: 'c3',
    }),
};

/** A request waits; a message typed meanwhile is held until it is answered. */
export const WaitingForPermission: Story = {
  render: () =>
    view({
      items: [...conversation.slice(0, 1), permissionItem({ id: 9 })],
      queued: [{ text: 'Also update the changelog.', attachments: [] }],
      running: true,
      busy: true,
      sessionId: 'c3',
      model: 'claude-opus-4-8',
      mode: 'default',
    }),
};

export const HistoryAndOmitted: Story = {
  render: () =>
    view({
      items: conversation.slice(0, 3),
      omitted: true,
      historyUnavailable: true,
      running: true,
      sessionId: 'a1',
      model: 'claude-haiku-4-5',
      mode: 'acceptEdits',
    }),
};

export const ClaudeMissing: Story = {
  render: () =>
    view({
      exited: { code: null, reason: 'failed to start `claude`: No such file or directory (os error 2)' },
      error: null,
    }),
};

export const ErrorAndFailedTurn: Story = {
  render: () =>
    view({
      items: conversation.slice(0, 1),
      running: true,
      error: { status: 409, code: 'session_running', message: 'Another Claude Code process is running this session' },
      lastResult: { isError: true, subtype: 'error_during_execution', durationMs: 900, costUsd: null, message: null },
    }),
};

const notLoggedIn: ChatItem = {
  kind: 'api_error',
  id: 2,
  error: 'authentication_failed',
  message: 'Not logged in · Please run /login',
};

/** Sent while not logged in: the error line, no second line from the result, then the stop and how to go on (docs/design.md §47). */
export const NotLoggedIn: Story = {
  render: () =>
    view({
      items: [{ kind: 'user', id: 1, text: 'Why does the test in a.rs fail?', attachments: [] }, notLoggedIn],
      running: false,
      sessionId: 'c3',
      lastResult: { isError: true, subtype: 'success', durationMs: 300, costUsd: null, message: null },
      exited: { code: null, reason: 'account_error' },
    }, { login: { onClick: fn(), disabledReason: null } }),
};

/** An error that does not stop the process (rate limit): the line stays and the next message goes to the same process. */
export const RateLimited: Story = {
  render: () =>
    view({
      items: [
        { kind: 'user', id: 1, text: 'Why does the test in a.rs fail?', attachments: [] },
        { kind: 'api_error', id: 2, error: 'rate_limit', message: "You've hit your limit · resets 3pm" },
      ],
      running: true,
      sessionId: 'c3',
      lastResult: { isError: true, subtype: 'success', durationMs: 300, costUsd: null, message: null },
    }),
};

export const ReconnectingOverConversation: Story = {
  render: () =>
    view(
      { items: conversation.slice(0, 3), running: true },
      { notice: { kind: 'reconnecting', attempt: 1, delayMs: 1000 } },
    ),
};

// docs/design.md §61: the rewind button of a message, and the dialog.

export const RewindButton: Story = {
  render: () => (
    <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <ChatBubble side="user" copyText="Change a.txt to two" onRewind={fn()}>
        <div style={{ whiteSpace: 'pre-wrap' }}>Change a.txt to two</div>
      </ChatBubble>
      <ChatBubble
        side="user"
        copyText="Fix it, then run the tests."
        onRewind={fn()}
        rewindDisabledReason="Can't rewind while Claude is working or a request is waiting"
      >
        <div style={{ whiteSpace: 'pre-wrap' }}>Fix it, then run the tests. (disabled: hover for the reason)</div>
      </ChatBubble>
    </div>
  ),
};

/** The chat with the button on every message that has an id; a turn running turns them all off. */
export const RewindInConversation: Story = {
  render: () =>
    view(
      {
        items: conversation.map((i) => (i.kind === 'user' ? { ...i, uuid: `u${i.id}` } : i)),
        running: true,
        sessionId: 'c3',
      },
      { onRewindOpen: fn(), onRewindCancel: fn(), onRewind: fn() },
    ),
};

const rewindState = (over: Partial<RewindDialogState> = {}): RewindDialogState => ({
  messageId: 'u1',
  text: 'Change a.txt to two, and make b.txt too',
  preview: { can_rewind: true, changed: ['a.txt', 'src/b.txt'], insertions: 1, deletions: 2 },
  busy: false,
  sent: null,
  error: null,
  previewError: null,
  ...over,
});

function rewindDialog(rewind: RewindDialogState, boxFilled = false) {
  return <RewindDialog rewind={rewind} boxFilled={boxFilled} onCancel={fn()} onConfirm={fn()} />;
}

export const RewindDialogLoading: Story = { render: () => rewindDialog(rewindState({ preview: null })) };
export const RewindDialogWithFiles: Story = { render: () => rewindDialog(rewindState()) };
export const RewindDialogNoFiles: Story = {
  render: () => rewindDialog(rewindState({ preview: { can_rewind: true, changed: [], insertions: 0, deletions: 0 } })),
};
export const RewindDialogNotRecorded: Story = {
  render: () =>
    rewindDialog(
      rewindState({
        preview: { can_rewind: false, error: 'No file checkpoint found for this message.', changed: [], insertions: 0, deletions: 0 },
      }),
    ),
};
export const RewindDialogReplacesBox: Story = { render: () => rewindDialog(rewindState(), true) };
export const RewindDialogBusy: Story = { render: () => rewindDialog(rewindState({ busy: true })) };
export const RewindDialogError: Story = {
  render: () =>
    rewindDialog(
      rewindState({ error: { status: 409, code: 'cannot_rewind_files', message: 'No file checkpoint found for this message.' } }),
    ),
};

export const RewindDialogPreviewFailed: Story = {
  render: () =>
    rewindDialog(
      rewindState({
        preview: { can_rewind: false, error: 'claude did not answer the rewind in time.', changed: [], insertions: 0, deletions: 0 },
        previewError: { status: 500, code: 'rewind_timeout', message: 'claude did not answer the rewind in time.' },
      }),
    ),
};
/** The wait for `Rewind` ran out: the files may still be restored later (docs/design.md §61). */
export const RewindDialogTimedOutAfterRewind: Story = {
  render: () =>
    rewindDialog(
      rewindState({ sent: 'both', error: { status: 500, code: 'rewind_timeout', message: 'claude did not answer the rewind in time.' } }),
    ),
};
export const RewindDialogManyFiles: Story = {
  render: () =>
    rewindDialog(
      rewindState({
        preview: {
          can_rewind: true,
          changed: Array.from({ length: 24 }, (_, i) => `crates/server/src/module_${i}/some_long_file_name_${i}.rs`),
          insertions: 310,
          deletions: 87,
        },
      }),
    ),
};
/** "Code only" was chosen and sent: the choices are off and the button is busy. */
export const RewindDialogBusyCodeOnly: Story = {
  render: () => <RewindDialog rewind={rewindState({ busy: true, sent: 'code' })} boxFilled onCancel={fn()} onConfirm={fn()} initialChoice="code" />,
};

/** Claude could not be started for a conversation rewind: the dialog says so and cannot be pressed again. */
export const RewindDialogStartFailed: Story = {
  render: () =>
    rewindDialog(rewindState({ sent: 'conversation', error: { status: 500, code: 'rewind_start_failed', message: 'failed to start `claude`' } })),
};

// docs/design.md §71: sub-agents. The parent shows one status line on each `Agent` row; pressing it shows
// the sub-agent's conversation in place of the box.

const AGENT_ACTIONS: ReadonlySet<string> = new Set(['openAgent', 'viewAgents']);
/** The state the events and presses lead to, built by the reducer as the real chat does (`at`: when they came). */
function agentChat(steps: (ServerEvent | ChatAction)[], at = Date.now()): Partial<ChatState> {
  const first: ChatState = { ...initialChatState(), ready: true, running: true, sessionId: 'c3', cwd: '/work/serpiff' };
  return steps.reduce<ChatState>(
    (st, e) => chatReducer(st, AGENT_ACTIONS.has(e.type) ? (e as ChatAction) : { type: 'server', event: e as ServerEvent, at }),
    first,
  );
}
type TaskEvent = Extract<ServerEvent, { type: 'task' }>;
const task = (over: Partial<TaskEvent> & { agent_id: string }): ServerEvent => ({ type: 'task', status: 'completed', subagent_type: 'general-purpose', depth: 1, ...over });
const callOf = (id: string, description: string): AssistantBlock => ({ type: 'tool_use', id, name: 'Agent', input: { description, prompt: `Read ${description} and report` } });
const childHistory = (agentId: string, events: ServerEvent[], toolUseId: string): ServerEvent => ({ type: 'agent_history', agent_id: agentId, tool_use_id: toolUseId, events });
const prompt = (agentId: string, text: string): ServerEvent => ({ type: 'agent_prompt', agent_id: agentId, uuid: `${agentId}-p`, text });
const childSays = (agentId: string, uuid: string, blocks: AssistantBlock[]): ServerEvent => ({ type: 'assistant', message_id: uuid, content: blocks, agent_id: agentId, uuid });
const childResult = (agentId: string, uuid: string, toolUseId: string, content: string): ServerEvent => ({ type: 'tool_result', tool_use_id: toolUseId, content, truncated: false, is_error: false, agent_id: agentId, uuid });
const readB: AssistantBlock = { type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/work/serpiff/b.txt' } };
const reportB: AssistantBlock = { type: 'text', markdown: 'The content of b.txt is **beta**.', html: '<p>The content of b.txt is <strong>beta</strong>.</p>' };
const bConversation = (agentId: string): ServerEvent[] => [
  prompt(agentId, 'Read b.txt with the Read tool, then reply with its content.'),
  childSays(agentId, `${agentId}-1`, [readB]),
  childResult(agentId, `${agentId}-2`, 'c1', 'beta'),
  childSays(agentId, `${agentId}-3`, [reportB]),
];
const parentCalls: ServerEvent[] = [
  { type: 'user', text: 'Check a, b, c, d and e in parallel' },
  {
    type: 'assistant',
    message_id: 'p1',
    content: ['a', 'b', 'c', 'd', 'e'].map((x, i) => callOf(`tu${i + 1}`, `read ${x}`)),
  },
];
const agentHandlers = { onOpenAgent: fn(), onViewAgents: fn(), onAgentInlineShown: fn() };

/** One status line on each `Agent` row: running (the clock moves), done, failed, stopped, and none (known from a transcript only). */
export const AgentRowsInParent: Story = {
  render: () =>
    view(
      agentChat([
        ...parentCalls,
        task({ agent_id: 'a1', tool_use_id: 'tu1', description: 'read a', status: 'running', tool_uses: 3, tokens: 18_500, duration_ms: 4000, activity: 'Reading a.txt' }),
        task({ agent_id: 'a2', tool_use_id: 'tu2', description: 'read b', tool_uses: 3, duration_ms: 4200 }),
        task({ agent_id: 'a3', tool_use_id: 'tu3', description: 'read c', status: 'failed', tool_uses: 1, duration_ms: 1300 }),
        task({ agent_id: 'a4', tool_use_id: 'tu4', description: 'read d', status: 'killed', tool_uses: 5, duration_ms: 65_000 }),
        childHistory('a5', [], 'tu5'),
      ]),
      agentHandlers,
    ),
};

/** Sub-agents running in the background: the strip above the box, one row each (the pulsing dot of the Develop list, the name, what it does). */
export const BackgroundStrip: Story = {
  render: () =>
    view(
      agentChat([
        ...parentCalls,
        task({ agent_id: 'a1', tool_use_id: 'tu1', description: 'read a', status: 'running', background: true, tool_uses: 1, duration_ms: 2000, activity: 'Reading a.txt' }),
        task({ agent_id: 'a2', tool_use_id: 'tu2', description: 'read b', status: 'running', background: true, tool_uses: 2, duration_ms: 9000, activity: 'Grep foo' }),
      ]),
      agentHandlers,
    ),
};

/** A sub-agent's view: the instruction in a bubble, a tool, the report; the header has the way back; no box. */
export const AgentViewConversation: Story = {
  render: () =>
    view(
      agentChat([
        ...parentCalls,
        task({ agent_id: 'a1', tool_use_id: 'tu1', description: 'read b', tool_uses: 1, duration_ms: 4200 }),
        { type: 'openAgent', toolUseId: 'tu1' },
        childHistory('a1', bConversation('a1'), 'tu1'),
      ]),
      agentHandlers,
    ),
};

/** A sub-agent inside another: the path in the header (`read a › inner`), the one before it can be pressed; the way back to the parent is its item in the strip. */
export const AgentViewNested: Story = {
  render: () =>
    view(
      agentChat([
        ...parentCalls,
        task({ agent_id: 'a1', tool_use_id: 'tu1', description: 'read a', status: 'running', tool_uses: 2, duration_ms: 8000 }),
        task({ agent_id: 'a2', tool_use_id: 'tu9', description: 'inner', subagent_type: 'Explore', depth: 2, status: 'running', tool_uses: 1, duration_ms: 2000, activity: 'Reading b.txt' }),
        { type: 'openAgent', toolUseId: 'tu1' },
        childHistory('a1', [prompt('a1', 'Read a.txt, and have a helper read b.txt'), childSays('a1', 'a1-1', [callOf('tu9', 'inner')])], 'tu1'),
        { type: 'openAgent', toolUseId: 'tu9', nested: true },
        childHistory('a2', bConversation('a2'), 'tu9'),
      ]),
      agentHandlers,
    ),
};

/** Opened right after it started: no transcript yet, so it fills in from what comes. */
export const AgentViewWaitingForRecord: Story = {
  render: () =>
    view(
      agentChat([
        ...parentCalls,
        task({ agent_id: 'a1', tool_use_id: 'tu1', description: 'read a', status: 'running', duration_ms: 500 }),
        { type: 'openAgent', toolUseId: 'tu1' },
        { type: 'agent_history_unavailable', agent_id: 'a1', tool_use_id: 'tu1' },
      ]),
      agentHandlers,
    ),
};

/** The conversation is being read. */
export const AgentViewLoading: Story = {
  render: () =>
    view(
      agentChat([...parentCalls, task({ agent_id: 'a1', tool_use_id: 'tu1', description: 'read a', status: 'running', duration_ms: 500 }), { type: 'openAgent', toolUseId: 'tu1' }]),
      agentHandlers,
    ),
};

/** A permission request of the parent while a sub-agent is shown: the parent's item in the strip has the warning dot and says so; a press goes back. */
export const AgentViewPermissionBand: Story = {
  render: () =>
    view(
      agentChat([
        ...parentCalls,
        task({ agent_id: 'a1', tool_use_id: 'tu1', description: 'read b', status: 'running', tool_uses: 1, duration_ms: 3000 }),
        { type: 'openAgent', toolUseId: 'tu1' },
        childHistory('a1', bConversation('a1').slice(0, 3), 'tu1'),
        { type: 'permission_request', request_id: 'r1', tool_name: 'Bash', tool_use_id: 'x1', description: 'Run the tests', input: { command: 'cargo test --workspace' }, always_mode: 'acceptEdits' },
      ]),
      agentHandlers,
    ),
};

/** A sub-agent is shown while the parent answers and another sub-agent runs in the background: the list has the parent's row (pulsing dot, `親  応答中`) first, then the other one (not the one shown). */
export const AgentViewWithBackground: Story = {
  render: () =>
    view(
      agentChat([
        ...parentCalls,
        task({ agent_id: 'a1', tool_use_id: 'tu1', description: 'read b', status: 'running', background: true, tool_uses: 1, duration_ms: 3000 }),
        task({ agent_id: 'a2', tool_use_id: 'tu2', description: 'read c', status: 'running', background: true, tool_uses: 2, duration_ms: 9000, activity: 'Grep foo' }),
        { type: 'openAgent', toolUseId: 'tu1' },
        childHistory('a1', bConversation('a1').slice(0, 3), 'tu1'),
      ]),
      agentHandlers,
    ),
};

// docs/design.md §76: a bot's chat is this chat with its own empty note, and no login button (it has no terminal).
/** A bot with no conversation yet. */
export const BotEmpty: Story = {
  render: () => view({}, { emptyNote: "Send this bot what you'd like it to do." }),
};

/** The bot's folder is gone: the start is refused (409 `bot_folder_missing`) and the history above still shows. */
export const BotFolderMissing: Story = {
  render: () =>
    view(
      {
        items: conversation.slice(0, 3),
        error: { status: 409, code: 'bot_folder_missing', message: "The bot's folder is missing: /Users/me/serpiff/bots/pr-watch. Restore it, or delete the bot." },
      },
      { emptyNote: "Send this bot what you'd like it to do." },
    ),
};

/** Not logged in, in a bot's chat: no `Log in in terminal` button; the note says to run the command in a terminal. */
export const BotNotLoggedIn: Story = {
  render: () =>
    view({
      items: [{ kind: 'user', id: 1, text: 'Check the open PRs', attachments: [] }, notLoggedIn],
      running: false,
      sessionId: 'c3',
      lastResult: { isError: true, subtype: 'success', durationMs: 300, costUsd: null, message: null },
      exited: { code: null, reason: 'account_error' },
    }),
};

// docs/design.md §77: a bot's scheduled runs. The marker message is a divider; a quiet run folds into one line.
const runDue = '2026-11-28 09:00';
const runMarker = (due: string, prompt: string) => `[serpiff scheduled run · ${due}]\n${prompt}\n\n---\nserpiff sent this on a schedule; your owner is not watching this run.`;
const runItems = (due: string, prompt: string, reply: string): ChatItem[] => [
  { kind: 'user', id: 1, text: runMarker(due, prompt), attachments: [] },
  toolItem({ id: 2, toolUseId: 'rt1', name: 'Bash', input: { command: 'gh pr list --state open' }, result: { content: '#12 Fix login\n#15 Add retries', truncated: false, isError: false } }),
  { kind: 'assistant', id: 3, markdown: reply, html: `<p>${reply}</p>` },
];
const runEnd = (over: Partial<Extract<ChatItem, { kind: 'scheduled_end' }>> = {}): ChatItem => ({
  kind: 'scheduled_end',
  id: 9,
  trigger: 'schedule',
  scheduleId: 1,
  due: runDue,
  manual: false,
  outcome: 'ok',
  reason: null,
  denials: [],
  disabled: false,
  ...over,
});

/** A run that reported: the divider (it opens the prompt), what it did, and its reply. */
export const ScheduledRunReported: Story = {
  render: () => view({ items: [...runItems(runDue, 'Check the open PRs that wait for review.', 'Two PRs wait for review: #12 and #15.'), runEnd()], running: false, sessionId: 'b1' }),
};

/** A run with nothing to report: the whole turn is one line (it opens to show what it did). */
export const ScheduledRunQuiet: Story = {
  render: () => view({ items: [...runItems(runDue, 'Check the open PRs that wait for review.', 'NO_REPLY'), runEnd({ outcome: 'no_reply' })], running: false, sessionId: 'b1' }),
};

/** A quiet run with a long prompt: its first line is cut on the folded line. */
export const ScheduledRunQuietLongPrompt: Story = {
  render: () => view({ items: [...runItems(runDue, 'Look at every open pull request of the repositories I follow and tell me which ones are stuck.', 'NO_REPLY'), runEnd({ outcome: 'no_reply' })], running: false, sessionId: 'b1' }),
};

/** A run that failed, and was the fifth in a row. */
export const ScheduledRunFailed: Story = {
  render: () => view({ items: [...runItems(runDue, 'Check CI.', 'Starting…').slice(0, 1), runEnd({ outcome: 'failed', reason: 'timeout', disabled: true })], running: false, sessionId: 'b1' }),
};

/** A run that was refused something: the card after the turn. */
export const ScheduledRunDenied: Story = {
  render: () =>
    view({
      items: [...runItems(runDue, 'Tidy up SOUL.md.', 'I could not change SOUL.md or run the cleanup.'), runEnd({ outcome: 'denied', denials: [{ tool: 'Edit', target: 'SOUL.md' }, { tool: 'Bash', target: 'touch t.txt' }] })],
      running: false,
      sessionId: 'b1',
    }),
};

/** A run is going: the composer holds what is sent, the selects are off. */
export const ScheduledRunGoing: Story = {
  render: () =>
    view({
      items: runItems(runDue, 'Check the open PRs that wait for review.', 'Looking at them now.').slice(0, 2),
      running: true,
      busy: true,
      sessionId: 'b1',
      scheduledRun: { trigger: 'schedule', scheduleId: 1, due: runDue, manual: false },
      queued: [{ text: 'Can you also look at the issues?', attachments: [], forRun: true }],
    }),
};

// docs/design.md §80: a bot's run for the workers that stopped. One card per worker; nothing to report folds into one line.
const reportDue = '2026-11-28 14:05';
const reportItems = (workers: WorkerFixture[], reply: string): ChatItem[] => [
  { kind: 'user', id: 1, text: workerReportText(reportDue, workers), attachments: [] },
  { kind: 'assistant', id: 2, markdown: reply, html: `<p>${reply}</p>` },
];
const reportEnd = (over: Partial<Extract<ChatItem, { kind: 'scheduled_end' }>> = {}): ChatItem => runEnd({ trigger: 'worker', scheduleId: null, due: reportDue, ...over });
const callers: WorkerFixture = { name: 'i55-callers', asked: 'Issue #55 stage 2: show the callers of a function', last: 'Opened https://github.com/noi/serpiff/pull/1400.\n\nDone:\n- the callers list\n- tests\n\nLeft: the empty state.' };

/** One worker finished: its card (the last message opens), then the bot's answer. */
export const WorkerReportOne: Story = {
  render: () => view({ items: [...reportItems([callers], 'i55-callers opened PR #1400. The empty state is left.'), reportEnd()], running: false, sessionId: 'b1' }),
};

/** Several workers in one report: the cards are stacked, each with how it ended. */
export const WorkerReportMany: Story = {
  render: () =>
    view({
      items: [
        ...reportItems(
          [callers, { name: 'i56-hover', end: 'exited:claude exited with code 1', asked: 'Issue #56: hover text', last: 'Hit an error while building.' }, { name: 'i57-gone', end: 'removed', asked: 'Issue #57', last: '' }, { name: 'i58-long', asked: 'Issue #58', last: 'A very long report…', truncated: true }],
          'Three of four need a look: i56-hover failed, i57-gone was removed, and i58-long was cut short.',
        ),
        reportEnd(),
      ],
      running: false,
      sessionId: 'b1',
    }),
};

/** Nothing to report: one folded line with the workers' names (it opens the cards). */
export const WorkerReportQuiet: Story = {
  render: () => view({ items: [...reportItems([{ name: 'i55-callers', last: 'Done.' }], 'NO_REPLY'), reportEnd({ outcome: 'no_reply' })], running: false, sessionId: 'b1' }),
};

/** The bot was refused something while handling the report: the card after the answer. */
export const WorkerReportDenied: Story = {
  render: () =>
    view({
      items: [...reportItems([callers], 'I could not update MEMORY.md.'), reportEnd({ outcome: 'denied', denials: [{ tool: 'Edit', target: 'MEMORY.md' }] })],
      running: false,
      sessionId: 'b1',
    }),
};

/** Handling the report failed: the cards, then the failure line. */
export const WorkerReportFailed: Story = {
  render: () => view({ items: [...reportItems([callers], 'Starting…').slice(0, 1), reportEnd({ outcome: 'failed', reason: 'timeout' })], running: false, sessionId: 'b1' }),
};

/** A report is being handled: the composer holds what is sent. */
export const WorkerReportGoing: Story = {
  render: () =>
    view({
      items: reportItems([callers], 'Reading it now.').slice(0, 1),
      running: true,
      busy: true,
      sessionId: 'b1',
      scheduledRun: { trigger: 'worker', scheduleId: null, due: reportDue, manual: false },
      queued: [{ text: 'Merge it when CI is green.', attachments: [], forRun: true }],
    }),
};

/** The owner stopped the bot while it handled the report: a plain line, not a failure. */
export const WorkerReportStopped: Story = {
  render: () => view({ items: [...reportItems([callers], 'Reading it now.').slice(0, 1), reportEnd({ outcome: 'failed', reason: 'stopped' })], running: false, sessionId: 'b1' }),
};

// docs/design.md §81: a bot's run for events on GitHub. One card per event; the text of a comment opens folded and is drawn as plain text.
const githubDue = '2026-11-28 14:05';
const githubItems = (events: GithubEventFixture[], reply: string): ChatItem[] => [
  { kind: 'user', id: 1, text: githubEventsText(githubDue, events), attachments: [] },
  { kind: 'assistant', id: 2, markdown: reply, html: `<p>${reply}</p>` },
];
const githubEnd = (over: Partial<Extract<ChatItem, { kind: 'scheduled_end' }>> = {}): ChatItem => runEnd({ trigger: 'github', scheduleId: null, due: githubDue, ...over });
const githubEvents: GithubEventFixture[] = [
  { kind: 'ci_failed', number: 1390, head: 'a'.repeat(40), state: 'FAILURE' },
  { kind: 'comment', number: 1390, author: 'alice', body: 'Could you split this?\n\nSee https://github.com/noi/serpiff/pull/1390#discussion_r1\n**not bold**' },
  { kind: 'review_comment', number: 1390, author: 'copilot', bot: true, path: 'crates/server/src/poller.rs', body: 'This clones on every tick.' },
  { kind: 'review', number: 1391, author: 'bob', state: 'APPROVED' },
  { kind: 'review_requested', number: 1392, title: 'Add the callers list' },
];

/** Several events in one run: a card each, the text of a comment folded. */
export const GithubEventsMany: Story = {
  render: () => view({ items: [...githubItems(githubEvents, 'CI failed on #1390 and alice asks to split it.'), githubEnd()], running: false, sessionId: 'b1' }),
};

/** A comment the server cut short says so under the text. */
export const GithubEventsCut: Story = {
  render: () => view({ items: [...githubItems([{ kind: 'comment', number: 8, author: 'carol', body: 'A very long comment…', truncated: true }], 'Nothing needs you.'), githubEnd()], running: false, sessionId: 'b1' }),
};

/** Nothing to report: one folded line with what the events were (it opens the cards). */
export const GithubEventsQuiet: Story = {
  render: () => view({ items: [...githubItems(githubEvents.slice(0, 2), 'NO_REPLY'), githubEnd({ outcome: 'no_reply' })], running: false, sessionId: 'b1' }),
};

/** The bot was refused something while handling the events: the card after the answer. */
export const GithubEventsDenied: Story = {
  render: () => view({ items: [...githubItems(githubEvents.slice(0, 1), 'I would have re-run the job.'), githubEnd({ outcome: 'denied', denials: [{ tool: 'Bash', target: 'gh run rerun' }] })], running: false, sessionId: 'b1' }),
};

/** Handling the events failed: the cards, then the failure line. */
export const GithubEventsFailed: Story = {
  render: () => view({ items: [...githubItems(githubEvents.slice(0, 1), 'Starting…').slice(0, 1), githubEnd({ outcome: 'failed', reason: 'timeout' })], running: false, sessionId: 'b1' }),
};

/** Events are being handled: the composer holds what is sent. */
export const GithubEventsGoing: Story = {
  render: () =>
    view({
      items: githubItems(githubEvents.slice(0, 2), 'Reading them now.').slice(0, 1),
      running: true,
      busy: true,
      sessionId: 'b1',
      scheduledRun: { trigger: 'github', scheduleId: null, due: githubDue, manual: false },
      queued: [{ text: 'Reply to alice for me.', attachments: [], forRun: true }],
    }),
};

/** The owner stopped the bot while it handled the events: a plain line, not a failure. */
export const GithubEventsStopped: Story = {
  render: () => view({ items: [...githubItems(githubEvents.slice(0, 1), 'Reading…').slice(0, 1), githubEnd({ outcome: 'failed', reason: 'stopped' })], running: false, sessionId: 'b1' }),
};

// docs/design.md §84: a bot's look around. The divider, the answer without its fence, and the suggestions as cards (here without a bot's buttons: the cards are
// drawn by `SuggestionCards`' own stories).
const lookDue = '2026-11-28 13:00';
const lookText = () => `[serpiff look around · ${lookDue}]\n\nYour owner asked you to look at this:\nReviews asked of me.\n\n---\nserpiff sent this on a look around; your owner is not watching this run.`;
const fence = '```serpiff-suggestions\n[{"title":"Fix the CI of #1390","why":"A type error, not a flaky test","ask":"Have a worker fix the CI of #1390."},{"title":"Answer alice on #1388","ask":"Draft a reply."}]\n```';
const lookItems = (reply: string): ChatItem[] => [
  { kind: 'user', id: 1, text: lookText(), attachments: [] },
  { kind: 'assistant', id: 2, markdown: reply, html: `<p>${reply.split('\n')[0]}</p><pre><code class="language-serpiff-suggestions">${fence.split('\n')[1].replace(/"/g, '&quot;')}\n</code></pre>` },
];

/** A look around that ends with suggestions: the divider, the text, and a card each. */
export const LookAroundSuggestions: Story = {
  render: () => view({ items: [...lookItems(`Two things need you.\n\n${fence}`), runEnd({ trigger: 'look_around', scheduleId: null, due: lookDue })], running: false, sessionId: 'b1' }),
};

/** A look around that had nothing to report: one folded line. */
export const LookAroundQuiet: Story = {
  render: () => view({ items: [...lookItems('NO_REPLY'), runEnd({ trigger: 'look_around', scheduleId: null, due: lookDue, outcome: 'no_reply' })], running: false, sessionId: 'b1' }),
};
