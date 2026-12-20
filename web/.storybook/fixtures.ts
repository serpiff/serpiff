// Sample API responses for the stories that depend on react-query (docs/design.md
// §26). Typed against `api/types.ts` so a wire-shape change breaks the build
// here instead of silently drawing a stale story. The data is plausible, not
// real.
import { keys } from '../src/api/queries';
import { annotationsSignature } from '../src/lib/checks';
import { DETAILS_QUIET } from '../src/testing/detailsQuiet';
import type { GithubSyncNotice } from '../src/lib/headerNotices';
import type { SearchCurrentNav, SearchResults } from '../src/lib/useSearch';
import type {
  DetailsAssignee,
  DetailsDevelopmentIssue,
  DetailsInfo,
  DetailsParticipant,
  DetailsProjectCandidate,
  DetailsProjectItem,
  DetailsProjectsInfo,
  DetailsLabel,
  DetailsMilestone,
  EmojiEntry,
  CommitEntry,
  CommitList,
  DiffRow,
  FileThread,
  LineThread,
  ThreadComment,
  ThreadsInfo,
  PullRequestPickerEntry,
  PullRequestSearchResponse,
  PullRequestPickerResponse,
  DeclRef,
  LspState,
  LspStatusResponse,
  LspUpdates,
  SetupScriptLog,
  SetupScriptRun,
  CheckAnnotation,
  CheckAnnotationsInfo,
  CheckItem,
  CheckLog,
  CheckRunDetail,
  CheckRunItem,
  CheckStep,
  CheckStatusItem,
  ChecksInfo,
  Reviewer,
  ReviewerCandidate,
  ReviewersInfo,
  LogLine,
  LogSegment,
  ConversationInfo,
  ConversationItem,
  FileDiff,
  FileEntry,
  LspSetupLanguageStatus,
  RenderedMarkdown,
  QuestionThread,
  QuestionTurn,
  QuestionsResponse,
  RepoRecord,
  SessionInfo,
  SessionRecord,
  SetupInfo,
  Settings,
  Suggestion,
  SuggestionRun,
  SuggestionSummary,
  SuggestionsResponse,
  ThreadAuthor,
} from '../src/api/types';

export const SETTINGS: Settings = {
  auto_view_generated: true,
  suggestion_ai_heading: false,
  lsp_update_check: true,
  ui_language: 'en',
  voice_language: 'auto',
  language: 'en',
};

/** A body the server would have rendered: one HTML segment. */
export function md(html: string): RenderedMarkdown {
  return { segments: [{ type: 'html', html }] };
}

export const ME: ThreadAuthor = { login: 'noi', avatar_url: '', bot: false };
export const REVIEWER: ThreadAuthor = { login: 'mika-dev', avatar_url: '', bot: false };
export const BOT: ThreadAuthor = { login: 'github-actions', avatar_url: '', bot: true };

export const REPO: RepoRecord = {
  id: 1,
  develop_position: null,
  path: '/Users/me/dev/repo/serpiff',
  owner: 'noi',
  name: 'serpiff',
  worktree_root: null,
  created_at: '2026-09-01T09:00:00Z',
  effective_worktree_root: '/Users/me/.serpiff/worktrees/serpiff',
  develop_worktree_dir: '/home/u/serpiff/workspaces/r',
  develop_worktree_dir_display: '~/serpiff/workspaces/r',
  clone_branch: 'main',
  clone_session_id: null,
  clone_missing: false,
  display_path: '~/dev/repo/serpiff',
  default_base_ref: 'origin/main',
  default_base_ref_source: 'origin_head',
  setup_script: null,
};

export const OTHER_REPO: RepoRecord = {
  id: 2,
  develop_position: null,
  path: '/Users/me/dev/repo/orca',
  owner: 'stablyai',
  name: 'orca',
  worktree_root: '/Users/me/worktrees/orca',
  created_at: '2026-09-03T09:00:00Z',
  effective_worktree_root: '/Users/me/worktrees/orca',
  develop_worktree_dir: '/home/u/serpiff/workspaces/r',
  develop_worktree_dir_display: '~/serpiff/workspaces/r',
  clone_branch: 'main',
  clone_session_id: null,
  clone_missing: false,
  display_path: '~/dev/repo/orca',
  default_base_ref: 'origin/main',
  default_base_ref_source: 'origin_head',
  setup_script: null,
};

export const SESSION_PR: SessionRecord = {
  id: 11,
  develop_position: null,
  repo_id: 1,
  kind: { type: 'pull_request', number: 412 },
  title: 'Add a Storybook for the web components',
  base_ref: 'main',
  head_sha: '3f9a1c2d5e7b8a90c1d2e3f40516273849a0b1c2',
  head_unborn: false,
  merge_base_sha: '9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a49382716f5',
  worktree_path: '/Users/me/.serpiff/worktrees/serpiff/pr-412',
  worktree_mode: 'managed',
  develop: false,
  branch_pr: null,
  branch_pr_branch: null,
  develop_owns_branch: false,
  created_at: '2026-10-01T08:00:00Z',
  updated_at: '2026-10-02T06:30:00Z',
  last_opened_at: '2026-10-02T06:30:00Z',
  remote_head: null,
  review_state: null,
  pr_state: null,
  pr_draft: null,
  checks_state: null,
  checks_sha: null,
  conflict_state: null,
  conflict_sha: null,
  head_label: 'mika-dev/storybook',
  setup: null,
};

export const SESSION_BRANCH: SessionRecord = {
  ...SESSION_PR,
  id: 12,
  kind: { type: 'local_branch', name: 'noi/i394-storybook' },
  title: null,
  worktree_path: '/Users/me/orca/workspaces/serpiff/i394-storybook',
  worktree_mode: 'external',
  develop: false,
  develop_owns_branch: false,
  review_state: null,
  pr_state: null,
  checks_state: null,
  checks_sha: null,
  head_label: null,
};

export const SESSION_INFO: SessionInfo = {
  ...SESSION_PR,
  worktree_status: 'ok',
  worktree_update_skipped: null,
  github_sync: { enabled: true, state: 'clean', error: null },
  pr_candidate: null,
  auto_update: true,
  polled_at: null,
  poll_error: null,
  setup: null,
  viewed_patterns_pending: false,
};

/** The local-branch session as `GET /api/sessions/{id}` returns it. */
export const BRANCH_INFO: SessionInfo = {
  ...SESSION_BRANCH,
  worktree_status: 'ok',
  worktree_update_skipped: null,
  github_sync: { enabled: false, state: 'clean', error: null },
  pr_candidate: null,
  auto_update: true,
  polled_at: null,
  poll_error: null,
  setup: null,
  viewed_patterns_pending: false,
};

/** The setup script's runs (docs/design.md §39), as `SessionInfo.setup` carries them. */
export const SETUP_RUNNING: SetupScriptRun = { status: 'running', exit_code: null, reason: null, finished_at: null };
export const SETUP_SUCCEEDED: SetupScriptRun = { status: 'succeeded', exit_code: 0, reason: null, finished_at: '2026-10-14T01:02:03Z' };
export const SETUP_FAILED: SetupScriptRun = { status: 'failed', exit_code: 2, reason: null, finished_at: '2026-10-14T01:02:03Z' };
export const SETUP_TIMED_OUT: SetupScriptRun = { status: 'failed', exit_code: null, reason: 'timeout', finished_at: '2026-10-14T01:12:03Z' };
export const SETUP_CANCELED: SetupScriptRun = { status: 'canceled', exit_code: null, reason: null, finished_at: '2026-10-14T01:02:03Z' };

/** The script an example repository has set (for the repository settings and the `…` menu). */
export const SETUP_SCRIPT = 'cp "$SERPIFF_REPO_PATH/.env" .env\nnpm ci\nmake generate';

const SETUP_LOG_LINES = [
  '+ cp /Users/me/dev/repo/serpiff/.env .env',
  '+ npm ci',
  'added 386 packages in 2s',
  '+ make generate',
  'generating web/src/api/types.gen.ts',
];

/** `GET .../setup/log` for each state. */
export const SETUP_LOG_RUNNING: SetupScriptLog = { setup: SETUP_RUNNING, log: SETUP_LOG_LINES.slice(0, 3).join('\n') + '\n', truncated: false };
export const SETUP_LOG_SUCCEEDED: SetupScriptLog = { setup: SETUP_SUCCEEDED, log: SETUP_LOG_LINES.join('\n') + '\n', truncated: false };
export const SETUP_LOG_FAILED: SetupScriptLog = {
  setup: SETUP_FAILED,
  log: SETUP_LOG_LINES.join('\n') + '\nmake: *** [generate] Error 2\n[serpiff] the script exited with status 2\n',
  truncated: false,
};
export const SETUP_LOG_TRUNCATED: SetupScriptLog = {
  setup: SETUP_SUCCEEDED,
  log: Array.from({ length: 60 }, (_, n) => `[${n + 4000}] compiling crate ${n}`).join('\n') + '\n',
  truncated: true,
};

function file(path: string, added: number, removed: number, over: Partial<FileEntry> = {}): FileEntry {
  return {
    path,
    kind: { type: 'modified' },
    added,
    removed,
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    generated: false,
    viewed_pattern: false,
    auto_viewed: false,
    too_large: false,
    ...over,
  };
}

export const FILES: FileEntry[] = [
  file('docs/design.md', 96, 4, { viewed: true }),
  file('web/.storybook/main.ts', 12, 0, { kind: { type: 'added' } }),
  file('web/.storybook/preview.tsx', 38, 0, { kind: { type: 'added' } }),
  file('web/package.json', 4, 1, { viewed: true }),
  file('web/src/components/Toast/ToastStack.stories.tsx', 64, 0, { kind: { type: 'added' } }),
  file('web/src/components/Toast/ToastStack.tsx', 6, 2, { changed_since_viewed: true, viewed: true }),
  file('web/src/components/HelpOverlay/HelpOverlay.tsx', 3, 3),
  file('web/src/components/Sidebar/oldPanel.tsx', 0, 120, { kind: { type: 'deleted' } }),
  file('web/src/api/generated.ts', 400, 380, { generated: true, auto_viewed: true, viewed: true }),
];

function language(
  name: string,
  server: string,
  state: LspSetupLanguageStatus['state'],
  version: string | null,
  installCommand: string,
  installSupported = true,
): LspSetupLanguageStatus {
  return { state, version, command: server, name, server, install_command: installCommand, install_supported: installSupported, missing_reason: null, expired: false };
}

/** Everything installed: `git`, `gh` and every language server found. */
export const SETUP_OK: SetupInfo = {
  ready: true,
  git: { state: 'ok', version: '2.47.0' },
  gh: { state: 'ok', version: '2.62.0', token_source: 'gh' },
  lsp_enabled: true,
  languages: {
    go: language('Go', 'gopls', 'ok', 'v0.18.1', 'go install golang.org/x/tools/gopls@latest'),
    typescript: language('TypeScript', 'tsc', 'ok', '5.6.3', 'npm install -g typescript'),
    rust: language('Rust', 'rust-analyzer', 'ok', '1.84.0', 'rustup component add rust-analyzer'),
    kotlin: language('Kotlin', 'kotlin-lsp', 'ok', '0.253', 'brew install JetBrains/utils/kotlin-lsp', false),
    swift: language('Swift', 'sourcekit-lsp', 'ok', '6.0.2', 'xcode-select --install', false),
    java: language('Java', 'jdtls', 'ok', '1.43.0', 'brew install jdtls', false),
    csharp: language('C#', 'roslyn-language-server', 'ok', '5.0.0', 'dotnet tool install --global roslyn-language-server'),
    python: language('Python', 'ty', 'ok', '0.0.1', 'uv tool install ty'),
  },
};

/** `GET /api/lsp/updates` (Issue #1033): newer servers for Go, TypeScript, Python and Rust (the Rust one adds the toolchain note); `SETUP_OK` has the installed versions. */
export const LSP_UPDATES: LspUpdates = {
  // Two minutes before the story is built, so the screen reads `Checked 2m ago` on any day.
  checked_at: new Date(Date.now() - 2 * 60_000).toISOString(),
  checking: false,
  languages: {
    go: { current: 'v0.18.1', latest: 'v0.24.0', update_command: 'go install golang.org/x/tools/gopls@latest' },
    typescript: { current: '5.6.3', latest: '7.0.2', update_command: 'npm i -g typescript' },
    python: { current: '0.0.1', latest: '0.0.99', update_command: 'uv tool upgrade ty' },
    rust: { current: '1.84.0', latest: '1.98.1', update_command: 'rustup update stable-aarch64-apple-darwin', note: 'rust_toolchain' },
  },
};

export function withLanguage(info: SetupInfo, id: string, state: LspSetupLanguageStatus['state'], version: string | null = null): SetupInfo {
  return { ...info, languages: { ...info.languages, [id]: { ...info.languages[id], state, version, missing_reason: null } } };
}

/** Kotlin `ok` but its build has expired (Issue #1639): `Expired (version)` with the update command (macOS) or a link to the releases. */
export function withKotlinExpired(info: SetupInfo): SetupInfo {
  const kotlin = { ...info.languages.kotlin, state: 'ok' as const, version: '271.2085.0-EAP', expired: true };
  return { ...info, languages: { ...info.languages, kotlin } };
}

/** C# `missing` because the .NET 10 runtime is absent (docs/design.md §8 "C#"): the server is installed, Install… would not help. */
export function withDotnetRuntimeMissing(info: SetupInfo): SetupInfo {
  const csharp = { ...info.languages.csharp, state: 'missing' as const, version: null, missing_reason: 'dotnet_runtime' as const };
  return { ...info, languages: { ...info.languages, csharp } };
}

export const CONVERSATION_ITEMS: ConversationItem[] = [
  {
    type: 'review',
    id: 'r1',
    state: 'changes_requested',
    author: REVIEWER,
    submitted_at: '2026-10-01T12:00:00Z',
    body: 'The overflow menu hangs off the wrong box.',
    body_rendered: md('<p>The overflow menu hangs off the wrong box.</p>'),
    mine: false,
  },
  {
    type: 'comment',
    id: 'c1',
    author: ME,
    created_at: '2026-10-01T13:30:00Z',
    body: 'Fixed in 3f9a1c2.',
    body_rendered: md('<p>Fixed in <code>3f9a1c2</code>.</p>'),
    mine: true,
  },
  {
    type: 'review',
    id: 'r2',
    state: 'approved',
    author: REVIEWER,
    submitted_at: '2026-10-02T05:00:00Z',
    body: '',
    body_rendered: md(''),
    mine: false,
  },
];

// -- Suggestions (docs/design.md §24) --------------------------------------

export const SUGGESTION_RUN: SuggestionRun = {
  id: 7,
  preset: 'review_en',
  custom_prompt: null,
  model: 'opus',
  status: 'done',
  error: null,
  dropped: 0,
  files_not_sent: [],
  started_at: '2026-10-02T06:00:00Z',
  finished_at: '2026-10-02T06:03:00Z',
  head_sha: SESSION_PR.head_sha,
};

/** A run in flight (`SuggestionsResponse.running`), started after the `latest` one ended. */
export const SUGGESTION_RUN_RUNNING: SuggestionRun = {
  ...SUGGESTION_RUN,
  id: 8,
  status: 'running',
  finished_at: null,
  started_at: '2026-10-02T06:10:00Z',
};

export const SUGGESTION_SUMMARY: SuggestionSummary = {
  run_id: SUGGESTION_RUN.id,
  text: 'The Storybook setup is small and self-contained. Two things to check: the `QueryClient` is rebuilt per story, and the theme is applied in `beforeEach`.',
  html: '<p>The Storybook setup is small and self-contained. Two things to check: the <code>QueryClient</code> is rebuilt per story, and the theme is applied in <code>beforeEach</code>.</p>',
  contains_link: false,
};

export function suggestion(id: number, over: Partial<Suggestion> = {}): Suggestion {
  return {
    id,
    run_id: SUGGESTION_RUN.id,
    path: 'web/.storybook/preview.tsx',
    side: 'right',
    line: 20,
    start_line: null,
    body: 'This runs on every args change, so keep it free of side effects.',
    body_html: '<p>This runs on every args change, so keep it free of side effects.</p>',
    contains_link: false,
    state: 'open',
    head_sha: SESSION_PR.head_sha,
    merge_base_sha: SESSION_PR.merge_base_sha,
    decided_at: null,
    accepted_comment_id: null,
    ...over,
  };
}

export const SUGGESTIONS_IDLE: SuggestionsResponse = { running: null, latest: null, summary: null, suggestions: [] };

export const SUGGESTIONS_DONE: SuggestionsResponse = {
  running: null,
  latest: SUGGESTION_RUN,
  summary: SUGGESTION_SUMMARY,
  suggestions: [
    suggestion(1),
    suggestion(2, { line: 31, body: 'Consider a `Meta` generic here.', body_html: '<p>Consider a <code>Meta</code> generic here.</p>' }),
    suggestion(3, {
      path: 'web/src/components/Toast/ToastStack.tsx',
      line: 12,
      start_line: 9,
      body: 'This patch to `setTimeout` leaks if the story unmounts twice.',
      body_html: '<p>This patch to <code>setTimeout</code> leaks if the story unmounts twice.</p>',
    }),
  ],
};

// Question (Issue #774, docs/design.md §41). `questionTurn` is a `done` answer
// unless overridden; `question` is a current thread of the suggestion fixtures'
// file at line 20 (head and merge base of `SESSION_PR`).

export function questionTurn(id: number, over: Partial<QuestionTurn> = {}): QuestionTurn {
  return {
    id,
    question: 'Why is this guarded by `patched`?',
    answer:
      'It stops the timer from being patched twice.\n\n- A second call would wrap the wrapper, so the original is lost.',
    answer_html:
      '<p>It stops the timer from being patched twice.</p><ul><li>A second call would wrap the wrapper, so the original is lost.</li></ul>',
    contains_link: false,
    model: 'opus',
    status: 'done',
    error: null,
    started_at: '2026-10-14T06:10:00Z',
    finished_at: '2026-10-14T06:10:06Z',
    ...over,
  };
}

export function question(id: number, over: Partial<QuestionThread> = {}): QuestionThread {
  return {
    id,
    path: 'web/.storybook/preview.tsx',
    side: 'right',
    line: 20,
    start_line: null,
    head_sha: SESSION_PR.head_sha,
    merge_base_sha: SESSION_PR.merge_base_sha,
    is_current: true,
    created_at: '2026-10-14T06:10:00Z',
    turns: [questionTurn(id * 10)],
    ...over,
  };
}

export const QUESTIONS_IDLE: QuestionsResponse = { running_turn_id: null, threads: [] };

export const QUESTIONS_DONE: QuestionsResponse = {
  running_turn_id: 22,
  threads: [
    question(1),
    question(2, {
      path: 'web/src/components/Toast/ToastStack.tsx',
      line: 12,
      start_line: 9,
      turns: [
        questionTurn(21, { question: 'What does this block do?', answer: 'It clears the queue.', answer_html: '<p>It clears the queue.</p>' }),
        questionTurn(22, { question: 'Is it safe to call twice?', status: 'running', answer: null, answer_html: null, finished_at: null }),
      ],
    }),
  ],
};

export const CONVERSATION: ConversationInfo = {
  description: {
    author: ME,
    created_at: '2026-10-01T08:00:00Z',
    body: 'Adds Storybook so every web component can be seen on its own.',
    body_rendered: md('<p>Adds Storybook so every web component can be seen on its own.</p><ul><li>colour tokens</li><li>leaf components</li><li>components that read the API</li></ul>'),
  },
  items: CONVERSATION_ITEMS,
  poll_interval_secs: 0,
};

export function sessionRecord(id: number, over: Partial<SessionRecord> = {}): SessionRecord {
  return { ...SESSION_PR, id, ...over };
}

/** Sessions across two repositories, covering the review states and run marks the list draws. */
export const SESSIONS: SessionRecord[] = [
  SESSION_PR,
  sessionRecord(13, {
    kind: { type: 'pull_request', number: 409 },
    title: 'Fix the overflow menu position',
    review_state: 'approved',
    suggestion_run: { id: 5, status: 'running', comments: 0 },
  }),
  sessionRecord(14, {
    kind: { type: 'pull_request', number: 398 },
    title: 'Show search matches in the file tree',
    review_state: 'changes_requested',
  }),
  sessionRecord(15, { kind: { type: 'pull_request', number: 380 }, title: 'Mark generated files as viewed', review_state: 'commented' }),
  SESSION_BRANCH,
  sessionRecord(16, {
    repo_id: 2,
    kind: { type: 'pull_request', number: 77 },
    title: 'Terminal tab restore',
    review_state: 'pending',
  }),
  sessionRecord(17, { kind: { type: 'pull_request', number: 371 }, title: 'Fold generated files by default', pr_state: 'merged' }),
  sessionRecord(18, { kind: { type: 'pull_request', number: 366 }, title: 'Try a denser file tree', pr_state: 'closed' }),
];

/** A closed, empty set of search results, for the components that call `useSearchContext()` (it throws outside a provider). */
export const EMPTY_SEARCH: SearchResults = {
  open: false,
  loading: false,
  error: null,
  total: 0,
  truncated: false,
  fileMatchCount: () => 0,
  matchesForRow: () => [],
  fileNameMatches: () => [],
  commentMatchesFor: () => [],
  peekLineMatches: () => [],
  countInRowRange: () => 0,
};

// -- Calls / LSP -----------------------------------------------------------

export const LSP_STATUS: LspStatusResponse = {
  enabled: true,
  languages: {
    typescript: { enabled: true, state: 'ready', reason: null, extensions: ['ts', 'tsx'] },
    go: { enabled: true, state: 'ready', reason: null, extensions: ['go'] },
  },
};

export function lspStatusWith(state: LspState, reason: string | null = null, enabled = true): LspStatusResponse {
  return { ...LSP_STATUS, languages: { ...LSP_STATUS.languages, typescript: { ...LSP_STATUS.languages.typescript, state, reason, enabled } } };
}

export function declRef(path: string, name: string, line: number, over: Partial<DeclRef> = {}): DeclRef {
  return {
    path,
    key: `func:${name}`,
    name,
    kind: 'func',
    start_line: line,
    end_line: line + 10,
    in_repo: true,
    in_diff: true,
    status: 'modified',
    viewed: false,
    changed_since_viewed: false,
    is_definition_site: true,
    name_span: { line, start_char: 16, end_char: 16 + name.length },
    resolved_line: line,
    resolved_char: 16,
    narrowed: false,
    head_end_line: null,
    ...over,
  };
}

// -- Pull request picker -----------------------------------------------------

export const PICKER: PullRequestPickerResponse = {
  review_requested: [
    {
      number: 418,
      title: 'Restore terminal tabs after a restart',
      draft: false,
      updated_at: '2026-10-02T05:30:00Z',
      author: { login: 'mika-dev', avatar_url: '' },
      session_id: null,
      state: 'open',
      labels: [
        { name: 'bug', color: 'd73a4a' },
        { name: 'terminal', color: 'fbca04' },
      ],
      labels_total: 2,
      review_decision: 'review_required',
    },
    {
      number: 412,
      title: 'Add a Storybook for the web components',
      draft: false,
      updated_at: '2026-10-02T04:00:00Z',
      author: { login: 'noi', avatar_url: '' },
      session_id: 11,
      state: 'open',
      labels: [],
      labels_total: 0,
      review_decision: 'approved',
    },
  ],
  review_requested_total: 2,
  yours: [
    {
      number: 420,
      title: 'Draft: split the header bar',
      draft: true,
      updated_at: '2026-10-01T18:00:00Z',
      author: { login: 'noi', avatar_url: '' },
      session_id: null,
      state: 'open',
      labels: [
        { name: 'ui', color: '1d76db' },
        { name: 'refactor', color: '0e8a16' },
        { name: 'good first issue', color: '7057ff' },
        { name: 'wip', color: 'ededed' },
        { name: 'docs', color: '0075ca' },
      ],
      labels_total: 5,
      review_decision: null,
    },
  ],
  yours_total: 5,
  assigned: [
    {
      number: 405,
      title: 'Bump the Rust toolchain to 1.91',
      draft: false,
      updated_at: '2026-09-30T09:00:00Z',
      author: { login: 'mika-dev', avatar_url: '' },
      session_id: null,
      state: 'open',
      labels: [{ name: 'dependencies', color: '0366d6' }],
      labels_total: 1,
      review_decision: 'changes_requested',
    },
    // Also in Yours above: the groups may overlap.
    {
      number: 420,
      title: 'Draft: split the header bar',
      draft: true,
      updated_at: '2026-10-01T18:00:00Z',
      author: { login: 'noi', avatar_url: '' },
      session_id: null,
      state: 'open',
      labels: [],
      labels_total: 0,
      review_decision: null,
    },
  ],
  assigned_total: 2,
};

export function pickerEntries(first: number, count: number, titlePrefix: string, author: string): PullRequestPickerEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    number: first - i,
    title: `${titlePrefix} ${i + 1}`,
    draft: i % 4 === 3,
    updated_at: '2026-10-01T00:00:00Z',
    author: { login: author, avatar_url: '' },
    session_id: null,
    state: 'open',
    labels: [],
    labels_total: 0,
    review_decision: null,
  }));
}

/** Every section holds more than 5 rows, so each one scrolls inside its own capped list. */
export const PICKER_MANY: PullRequestPickerResponse = {
  review_requested: pickerEntries(600, 8, 'Review request', 'mika-dev'),
  review_requested_total: 8,
  yours: pickerEntries(500, 20, 'My change', 'noi'),
  yours_total: 87,
  assigned: pickerEntries(400, 7, 'Assigned change', 'mika-dev'),
  assigned_total: 7,
};

/** Rows of a search: open with labels and each review decision, a draft, merged, closed, a long title, a tracked one. */
export const SEARCH_ITEMS: PullRequestPickerEntry[] = [
  {
    number: 871,
    title: 'Show the PR picker search results in one list',
    draft: false,
    updated_at: '2026-10-21T01:00:00Z',
    author: { login: 'noi', avatar_url: '' },
    session_id: null,
    state: 'open',
    labels: [
      { name: 'enhancement', color: 'a2eeef' },
      { name: 'web', color: '1d76db' },
    ],
    labels_total: 2,
    review_decision: 'review_required',
  },
  {
    number: 860,
    title: 'Fix the scroll position of the diff when the window is resized and the sidebar is collapsed at the same time',
    draft: false,
    updated_at: '2026-10-20T10:00:00Z',
    author: { login: 'mika-dev', avatar_url: '' },
    session_id: 12,
    state: 'open',
    labels: [
      { name: 'bug', color: 'd73a4a' },
      { name: 'diff', color: 'fbca04' },
      { name: 'regression', color: 'b60205' },
      { name: 'macos', color: 'ededed' },
      { name: 'p1', color: '000000' },
    ],
    labels_total: 12,
    review_decision: 'changes_requested',
  },
  {
    number: 853,
    title: 'Draft: rework the header bar',
    draft: true,
    updated_at: '2026-10-19T08:00:00Z',
    author: { login: 'noi', avatar_url: '' },
    session_id: null,
    state: 'open',
    labels: [],
    labels_total: 0,
    review_decision: null,
  },
  {
    number: 840,
    title: 'List the reviewers of a pull request',
    draft: false,
    updated_at: '2026-10-18T12:00:00Z',
    author: { login: 'noi', avatar_url: '' },
    session_id: null,
    state: 'merged',
    labels: [{ name: 'enhancement', color: 'a2eeef' }],
    labels_total: 1,
    review_decision: 'approved',
  },
  {
    number: 833,
    title: 'Try a different approach to folding',
    draft: false,
    updated_at: '2026-10-10T12:00:00Z',
    author: { login: 'mika-dev', avatar_url: '' },
    session_id: null,
    state: 'closed',
    labels: [{ name: 'wontfix', color: 'ffffff' }],
    labels_total: 1,
    review_decision: null,
  },
];

/** One page of `GET /pulls/search`. */
export function searchPage(items: PullRequestPickerEntry[], total: number, endCursor: string | null, ignored: string[] = []): PullRequestSearchResponse {
  return { items, total, end_cursor: endCursor, ignored };
}

/** What `useInfiniteQuery` caches for the pages loaded so far. */
export function searchPages(...pages: PullRequestSearchResponse[]) {
  return { pages, pageParams: pages.map((_, i) => (i === 0 ? null : (pages[i - 1]?.end_cursor ?? null))) };
}

/** `n` more rows after `SEARCH_ITEMS` (numbers counting down from 800). */
export const SEARCH_MORE: PullRequestPickerEntry[] = pickerEntries(800, 20, 'Another change', 'mika-dev');

// -- Diff rows and threads -------------------------------------------------

/** A few diff rows: head lines 18-22 of a file, line 20 added. */
export const DIFF_ROWS: DiffRow[] = [
  { left: { number: 18, text: 'function keepInfoToastsUp() {' }, right: { number: 18, text: 'function keepInfoToastsUp() {' }, kind: 'context' },
  { left: { number: 19, text: '  if (patched) return;' }, right: { number: 19, text: '  if (patched) return () => {};' }, kind: 'modified' },
  { left: null, right: { number: 20, text: '  patched = true;' }, kind: 'added' },
  { left: { number: 20, text: '  const original = window.setTimeout;' }, right: { number: 21, text: '  const original = window.setTimeout;' }, kind: 'context' },
  { left: { number: 21, text: '}' }, right: { number: 22, text: '}' }, kind: 'context' },
];

/** `body` is the Markdown the author wrote; `html` is what the server renders it to. */
export function threadComment(id: string, author: ThreadAuthor, body: string, html: string, over: Partial<ThreadComment> = {}): ThreadComment {
  return {
    id,
    author,
    created_at: '2026-10-01T15:00:00Z',
    body,
    body_rendered: md(html),
    pending: false,
    published_at: null,
    review_id: null,
    url: 'https://github.com/o/r/pull/1#discussion_r1',
    mine: author.login === ME.login,
    ...over,
  };
}

export const THREAD: LineThread = {
  id: 'T1',
  path: 'web/src/components/Toast/ToastStack.stories.tsx',
  subject: 'line',
  side: 'right',
  line: 20,
  start_line: null,
  original_line: 20,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [
    threadComment('C1', REVIEWER, 'Should `patched` be reset when the story unmounts?', '<p>Should <code>patched</code> be reset when the story unmounts?</p>'),
    threadComment('C2', ME, 'Yes, the cleanup function does that.', '<p>Yes, the cleanup function does that.</p>', { created_at: '2026-10-01T16:30:00Z' }),
  ],
};

// -- Threads panel (Issue #807, docs/design.md §16 "Threads 区画と New の印") ----------------

/** When the viewer last submitted a review: comments published after it are New. */
export const REVIEWED_AT = '2026-10-10T12:00:00Z';
const BEFORE_REVIEW = '2026-10-10T09:00:00Z';
const AFTER_REVIEW = '2026-10-10T15:30:00Z';

/** A review thread of the Threads panel; `comments` are `[author, body, published_at | 'pending']`. */
function reviewThread(
  id: string,
  path: string,
  line: number,
  comments: [ThreadAuthor, string, string | 'pending'][],
  over: Partial<LineThread> = {},
): LineThread {
  return {
    ...THREAD,
    id,
    path,
    line,
    start_line: null,
    original_line: line,
    outdated: false,
    resolved: false,
    resolved_by: null,
    comments: comments.map(([author, body, at], i) =>
      threadComment(`${id}-${i}`, author, body, `<p>${body}</p>`, {
        created_at: at === 'pending' ? AFTER_REVIEW : at,
        published_at: at === 'pending' ? null : at,
        pending: at === 'pending',
      }),
    ),
    ...over,
  };
}

/** A file-level thread (Issue #801) of the Threads panel; `comments` as for {@link reviewThread}. */
function reviewFileThread(id: string, path: string, comments: [ThreadAuthor, string, string][]): FileThread {
  return {
    id,
    path,
    subject: 'file',
    side: null,
    line: null,
    start_line: null,
    original_line: null,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: comments.map(([author, body, at], i) =>
      threadComment(`${id}-${i}`, author, body, `<p>${body}</p>`, { created_at: at, published_at: at }),
    ),
  };
}

/** After a submitted review: two threads with New replies (one resolved), a file-level one with a New reply, a quiet one, an outdated one and a pending one. */
export const THREADS_REVIEWED: ThreadsInfo = {
  head_sha: SESSION_INFO.head_sha,
  last_review_at: REVIEWED_AT,
  poll_interval_secs: 0,
  threads: [
    reviewFileThread('r6', 'web/src/components/Toast/ToastStack.tsx', [
      [ME, 'Should this file move next to Toast.tsx?', BEFORE_REVIEW],
      [REVIEWER, 'Moved it.', AFTER_REVIEW],
    ]),
    reviewThread('r1', 'web/src/components/Toast/ToastStack.tsx', 20, [
      [ME, 'Should this be reset on unmount?', BEFORE_REVIEW],
      [REVIEWER, 'Yes, fixed in the next commit.', AFTER_REVIEW],
      [REVIEWER, 'Also renamed the flag.', AFTER_REVIEW],
    ]),
    reviewThread(
      'r2',
      'web/src/components/Toast/ToastStack.tsx',
      31,
      [
        [ME, 'Why a second timer here?', BEFORE_REVIEW],
        [REVIEWER, 'Removed.', AFTER_REVIEW],
      ],
      { resolved: true, resolved_by: 'mika-dev' },
    ),
    reviewThread('r3', 'web/package.json', 7, [
      [ME, 'Pin this version.', BEFORE_REVIEW],
      [REVIEWER, 'Pinned.', BEFORE_REVIEW],
    ]),
    reviewThread(
      'r4',
      'docs/design.md',
      0,
      [
        [REVIEWER, 'This paragraph repeats section 4.', BEFORE_REVIEW],
        [REVIEWER, 'Dropped it.', AFTER_REVIEW],
      ],
      { line: null, original_line: 142, outdated: true },
    ),
    reviewThread('r5', 'web/src/components/HelpOverlay/HelpOverlay.tsx', 12, [
      [ME, 'Nit: sort these.', 'pending'],
    ]),
  ],
};

/** No review submitted yet: nothing is New, the filter starts on Unresolved. */
export const THREADS_UNREVIEWED: ThreadsInfo = {
  ...THREADS_REVIEWED,
  last_review_at: null,
};

/** `THREADS_REVIEWED` plus two threads on paths the diff does not have (a deleted file and a file
 * that was renamed away), with a New reply: the Threads panel opens their cards in place. */
export const THREADS_OFF_DIFF: ThreadsInfo = {
  ...THREADS_REVIEWED,
  threads: [
    ...THREADS_REVIEWED.threads,
    reviewThread(
      'r7',
      'web/src/components/Sidebar/oldPanel.legacy.tsx',
      0,
      [
        [ME, 'Keep the early return here.', BEFORE_REVIEW],
        [REVIEWER, 'The file is gone in this PR.', AFTER_REVIEW],
      ],
      { line: null, original_line: 18, outdated: true },
    ),
    reviewFileThread('r8', 'web/src/components/Sidebar/OldName.tsx', [
      [REVIEWER, 'Was the rename meant to keep this export?', AFTER_REVIEW],
    ]),
  ],
};

export const EMPTY_SEARCH_NAV: SearchCurrentNav = { currentNumber: null, next: () => null, prev: () => null };

/** The sessions with no Claude run going, so the header's "other sessions" chip stays out of the way. */
export const SESSIONS_QUIET: SessionRecord[] = SESSIONS.map((s) => ({ ...s, suggestion_run: null }));

export const REMOTE_HEAD = '8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a29181716';

/** A synced pull request: nothing for the header to say about GitHub. */
export const SYNC_CLEAN: GithubSyncNotice = { state: 'clean', error: null, enabled: true, longPending: false };

// -- Commits (docs/design.md §28) -----------------------------------------

/** The clock the Commits stories pin, so relative dates read the same every run. */
export const COMMITS_NOW = new Date('2026-10-03T12:00:00+09:00');

/** A 40-digit sha derived from `n` (looks like a real one, unique per `n`). */
export function commitSha(n: number): string {
  let out = '';
  for (let i = 1; out.length < 40; i++) out += Math.imul(n + 1, 0x9e3779b1 + i * 0x85ebca6b).toString(16).replace('-', 'f').padStart(8, '0');
  return out.slice(0, 40);
}

function commit(n: number, parents: number[], subject: string, author: string, hoursAgo: number): CommitEntry {
  return {
    sha: commitSha(n),
    parents: parents.map(commitSha),
    subject,
    author_name: author,
    author_email: `${author.toLowerCase().replace(/\s+/g, '.')}@example.com`,
    authored_at: new Date(COMMITS_NOW.getTime() - hoursAgo * 3_600_000).toISOString().replace('Z', '+00:00'),
  };
}

export const COMMITS_MERGE_BASE = commitSha(1);

/** A straight line of four commits on the merge-base. */
export const COMMITS_STRAIGHT: CommitList = {
  merge_base: COMMITS_MERGE_BASE,
  commits: [
    commit(0x14, [0x13], 'Draw the graph from the layout', 'Noi', 1),
    commit(0x13, [0x12], 'Lay the lanes out as a pure function', 'Noi', 3),
    commit(0x12, [0x11], 'List the session commits', 'Noi', 26),
    commit(0x11, [1], 'Add GET /commits', 'Mika Dev', 80),
  ],
};

/** A side branch merged back into the trunk (a merge commit, hollow), and a second branch still joining. */
export const COMMITS_BRANCHES: CommitList = {
  merge_base: COMMITS_MERGE_BASE,
  commits: [
    commit(0x27, [0x26, 0x25], 'Merge branch fix-keys into the commits work', 'Noi', 2),
    commit(0x26, [0x23], 'Select the newest commit on entering Commits', 'Noi', 4),
    commit(0x25, [0x24], 'Fix Shift+J stepping past the merge-base', 'Mika Dev', 5),
    commit(0x24, [0x22], 'Add Shift+J / Shift+K', 'Mika Dev', 7),
    commit(0x23, [0x22], 'Keep the commit selection per session', 'Noi', 9),
    commit(0x22, [0x21, 0x20], 'Merge branch graph-width', 'Noi', 12),
    commit(0x21, [1], 'Add the Commits switch to the header', 'Noi', 30),
    commit(0x20, [1], 'Save the graph column width', 'Mika Dev', 33),
  ],
};

/** A merge from base: its second parent is outside the range, so a dashed stub and the base's name on the row. */
export const COMMITS_OUT_OF_RANGE: CommitList = {
  merge_base: COMMITS_MERGE_BASE,
  commits: [
    commit(0x33, [0x32], 'Resolve the conflict in sessions.rs', 'Noi', 1),
    commit(0x32, [0x31, 0xfff], 'Merge origin/main into the commits branch', 'Noi', 6),
    commit(0x31, [1], 'Add the commit worktrees', 'Noi', 50),
  ],
};

/** A long history: forty commits with a side branch merged every few commits. */
export const COMMITS_LONG: CommitList = (() => {
  const commits: CommitEntry[] = [];
  const total = 40;
  let next = 0x1000 + total;
  for (let i = 0; i < total; i++) {
    const n = 0x1000 + total - i;
    const parent = i === total - 1 ? 1 : n - 1;
    if (i % 7 === 3 && i + 3 < total) {
      // A merge of a two-commit side branch that started three commits down.
      const side = ++next;
      commits.push(commit(n, [parent, side], `Merge branch topic-${i} (#${100 + i})`, 'Noi', i * 5 + 1));
      commits.push(commit(side, [side + 1000], `Topic ${i}: finish the follow-up`, 'Mika Dev', i * 5 + 2));
      commits.push(commit(side + 1000, [n - 3 > 0 ? n - 3 : 1], `Topic ${i}: first step`, 'Mika Dev', i * 5 + 3));
    } else {
      commits.push(commit(n, [parent], `Commit number ${total - i}: a subject long enough to need an ellipsis in a narrow column`, i % 2 ? 'Noi' : 'Mika Dev', i * 5 + 1));
    }
  }
  return { merge_base: COMMITS_MERGE_BASE, commits };
})();

// Checks (Issue #427, docs/design.md §29). Items come from the server already sorted (failing,
// pending, cancelled, success, neutral, skipped; required first within a category).

const RUN_URL = 'https://github.com/noi/serpiff/actions/runs/9001/job/';
const T0 = '2026-10-03T10:00:00Z';

export function checkRun(id: number, over: Partial<CheckRunItem> = {}): CheckRunItem {
  return {
    type: 'check_run',
    id,
    name: 'build',
    workflow: null,
    event: null,
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    category: 'success',
    started_at: T0,
    completed_at: '2026-10-03T10:01:23Z',
    details_url: `${RUN_URL}${id}`,
    required: false,
    annotations_count: 0,
    actions: null,
    ...over,
  };
}

/** An Actions job: `workflow / name` in the list. */
export function actionsJob(id: number, name: string, over: Partial<CheckRunItem> = {}): CheckRunItem {
  return checkRun(id, { name, workflow: 'CI', event: 'pull_request', actions: { run_id: 9001, job_id: id }, ...over });
}

export function checkStatus(context: string, over: Partial<CheckStatusItem> = {}): CheckStatusItem {
  return {
    type: 'status',
    context,
    state: 'SUCCESS',
    category: 'success',
    description: null,
    target_url: 'https://ci.example.com/builds/1',
    created_at: T0,
    required: false,
    ...over,
  };
}

/** A running job, started 95 s before the module loads (so the row reads about `1m 35s…`). */
export const CHECK_RUNNING: CheckRunItem = actionsJob(104, 'e2e', {
  status: 'IN_PROGRESS',
  conclusion: null,
  category: 'pending',
  started_at: new Date(Date.now() - 95_000).toISOString(),
  completed_at: null,
});

/** One of every category, a required one, an Actions job, a status with a description and one without a link. */
export const CHECK_ITEMS: CheckItem[] = [
  actionsJob(101, 'test (web)', { conclusion: 'FAILURE', category: 'failing', required: true, annotations_count: 3 }),
  checkStatus('ci/deploy-preview', { state: 'FAILURE', category: 'failing', description: 'Deploy failed: build timed out' }),
  CHECK_RUNNING,
  checkRun(105, { name: 'codecov', status: 'QUEUED', conclusion: null, category: 'pending', started_at: null, completed_at: null }),
  actionsJob(102, 'build', { conclusion: 'CANCELLED', category: 'cancelled' }),
  actionsJob(103, 'test (rust)', { required: true }),
  actionsJob(106, 'lint'),
  checkStatus('license/cla', { description: 'All contributors have signed the CLA', target_url: null }),
  checkRun(107, { name: 'size-limit', conclusion: 'NEUTRAL', category: 'neutral' }),
  actionsJob(108, 'docs', { conclusion: 'SKIPPED', category: 'skipped', started_at: null, completed_at: null }),
];

function checksInfo(items: CheckItem[]): ChecksInfo {
  const count = (c: CheckItem['category']) => items.filter((i) => i.category === c).length;
  return {
    head_sha: SESSION_PR.head_sha,
    summary: {
      failing: count('failing'),
      pending: count('pending'),
      success: count('success'),
      neutral: count('neutral'),
      skipped: count('skipped'),
      cancelled: count('cancelled'),
    },
    items,
    poll_interval_secs: 60,
  };
}

/** Failing, pending, cancelled, success, neutral and skipped all present. */
export const CHECKS_MIXED: ChecksInfo = checksInfo(CHECK_ITEMS);
export const CHECKS_PASSING: ChecksInfo = checksInfo([
  actionsJob(103, 'test (rust)', { required: true }),
  actionsJob(106, 'lint'),
  checkStatus('license/cla'),
]);
/** Two failures and nothing else. */
export const CHECKS_FAILING: ChecksInfo = checksInfo([
  actionsJob(101, 'test (web)', { conclusion: 'FAILURE', category: 'failing', required: true }),
  checkStatus('ci/deploy-preview', { state: 'FAILURE', category: 'failing', description: 'Deploy failed: build timed out' }),
]);
/** The commit has no CI at all. */
export const CHECKS_NONE: ChecksInfo = checksInfo([]);

// Annotations (Issue #427 stage 3, docs/design.md §29 "差分の上の annotation"), close to what the
// investigation PR returned: two check runs that wrote annotations through the API (`probe`,
// `probe/custom-check`) and a runner's "Process completed with exit code 3." on `.github`.

export function checkAnnotation(over: Partial<CheckAnnotation> = {}): CheckAnnotation {
  return {
    check_run_id: 301,
    check_name: 'probe',
    path: 'internal/probe/probe.go',
    start_line: 3,
    end_line: 3,
    start_column: null,
    end_column: null,
    level: 'warning',
    title: null,
    message: 'Probe message',
    raw_details: null,
    ...over,
  };
}

export const ANNOTATION_WARNING: CheckAnnotation = checkAnnotation({
  start_line: 3,
  end_line: 4,
  title: 'Probe warning',
  message: 'Unused variable `ctx` and its assignment.',
});
export const ANNOTATION_FAILURE: CheckAnnotation = checkAnnotation({
  start_line: 6,
  end_line: 6,
  start_column: 2,
  end_column: 9,
  level: 'failure',
  message: 'undefined: probeTimeout',
  raw_details: './probe.go:6:2: undefined: probeTimeout\n./probe.go:6:2: too many errors',
});
export const ANNOTATION_CUSTOM: CheckAnnotation = checkAnnotation({
  check_run_id: 302,
  check_name: 'probe/custom-check',
  start_line: 5,
  end_line: 5,
  title: 'Custom',
  message: 'A warning from a custom check run.',
});
export const ANNOTATION_NOTICE: CheckAnnotation = checkAnnotation({
  check_run_id: 302,
  check_name: 'probe/custom-check',
  path: 'main.go',
  start_line: 1,
  end_line: 1,
  level: 'notice',
  message: 'This file is covered by the probe.',
});
/** Not a changed file: counted in "N outside the diff". */
export const ANNOTATION_README: CheckAnnotation = checkAnnotation({
  start_line: 1,
  end_line: 1,
  path: 'README.md',
  level: 'failure',
  title: 'Broken link',
  message: 'The link to docs/probe.md does not resolve.',
});
/** A runner's annotation: its `path` is `.github`, which is never a changed file. */
export const ANNOTATION_RUNNER: CheckAnnotation = checkAnnotation({
  check_run_id: 303,
  check_name: 'test',
  path: '.github',
  start_line: 1,
  end_line: 1,
  level: 'failure',
  message: 'Process completed with exit code 3.',
});

export const CHECK_ANNOTATIONS: CheckAnnotation[] = [
  ANNOTATION_WARNING,
  ANNOTATION_FAILURE,
  ANNOTATION_README,
  ANNOTATION_CUSTOM,
  ANNOTATION_NOTICE,
  ANNOTATION_RUNNER,
];

export const CHECK_ANNOTATIONS_INFO: CheckAnnotationsInfo = {
  head_sha: SESSION_PR.head_sha,
  truncated: false,
  annotations: CHECK_ANNOTATIONS,
};

/** The list the annotations above belong to: `annotations_count` per check run (what
 * `annotationsSignature` keys the annotations' cache entry by). */
export const CHECKS_ANNOTATED: ChecksInfo = checksInfo([
  checkRun(301, { name: 'probe', conclusion: 'FAILURE', category: 'failing', annotations_count: 3 }),
  actionsJob(303, 'test', { conclusion: 'FAILURE', category: 'failing', annotations_count: 1 }),
  checkRun(302, { name: 'probe/custom-check', annotations_count: 2 }),
]);

/** The changed files the annotations touch (the rest of them are outside the diff). */
export const PROBE_FILES: FileEntry[] = [
  file('internal/probe/probe.go', 10, 2),
  file('main.go', 3, 1),
];

/** A whole-file diff of `lines` lines, head lines 1..lines all present (as the server sends it). */
export function wholeFileDiff(lines: number): FileDiff {
  return {
    rows: Array.from({ length: lines }, (_, i) => ({
      left: { number: i + 1, text: `line ${i + 1}` },
      right: { number: i + 1, text: `line ${i + 1}` },
      kind: 'context' as const,
    })),
    added: 0,
    removed: 0,
    binary: false,
    too_large: false,
    head_sha: SESSION_PR.head_sha,
    decls: null,
    decls_unavailable: null,
  };
}

/** `parameters.queryData` pairs that make `CHECKS_ANNOTATED`'s annotations resolve: the list, the
 * annotations under their signature key, the changed files and their whole-file diffs (an
 * annotation binds when its line is in the rows). `README.md` and `.github` are not changed files. */
export const ANNOTATION_SEEDS = [
  [keys.session(SESSION_INFO.id), SESSION_INFO],
  [keys.checks(SESSION_INFO.id), CHECKS_ANNOTATED],
  [keys.checkAnnotations(SESSION_INFO.id, annotationsSignature(CHECKS_ANNOTATED)), CHECK_ANNOTATIONS_INFO],
  [keys.fileDiff(SESSION_INFO.id, 'internal/probe/probe.go'), wholeFileDiff(12)],
  [keys.fileDiff(SESSION_INFO.id, 'main.go'), wholeFileDiff(8)],
] as const;

// The check run detail dialog (Issue #427 stage 4, docs/design.md §29 "詳細のダイアログ"). The
// failing Actions job is `CHECK_ITEMS`' `test (web)` (id 101); the neutral one without Actions is
// `size-limit` (107); the running one is `CHECK_RUNNING` (104).

const T = (s: number) => new Date(Date.parse(T0) + s * 1000).toISOString();

export function checkStep(number: number, name: string, over: Partial<CheckStep> = {}): CheckStep {
  return {
    number,
    name,
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    category: 'success',
    started_at: T(number * 10),
    completed_at: T(number * 10 + 7),
    ...over,
  };
}

/** A failing job's steps: the third failed, the rest after it were skipped. */
export const CHECK_STEPS: CheckStep[] = [
  checkStep(1, 'Set up job'),
  checkStep(2, 'Run actions/checkout@v4'),
  checkStep(3, 'Run npm test', { conclusion: 'FAILURE', category: 'failing', completed_at: T(52) }),
  checkStep(4, 'Post Run actions/checkout@v4', { conclusion: 'SKIPPED', category: 'skipped', started_at: null, completed_at: null }),
];

/** What the detail of the failing job answers: steps, annotations (two bind to the probe diff, the
 * runner's and the README one are outside it) and no output. */
export const CHECK_DETAIL_FAILED: CheckRunDetail = {
  attempt: 2,
  steps: CHECK_STEPS,
  annotations: [
    { ...ANNOTATION_WARNING, check_run_id: 101, check_name: 'test (web)' },
    { ...ANNOTATION_FAILURE, check_run_id: 101, check_name: 'test (web)' },
    { ...ANNOTATION_README, check_run_id: 101, check_name: 'test (web)' },
    { ...ANNOTATION_RUNNER, check_run_id: 101, check_name: 'test (web)' },
  ],
  annotations_truncated: false,
  output: null,
};

/** A check run made through the REST API: output only (no steps, no Actions log). */
export const CHECK_DETAIL_OUTPUT: CheckRunDetail = {
  attempt: null,
  steps: [],
  annotations: [{ ...ANNOTATION_NOTICE, check_run_id: 107, check_name: 'size-limit' }],
  annotations_truncated: false,
  output: {
    title: 'Bundle size report',
    summary_rendered: md(
      '<p>The bundle grew by <strong>1.2 kB</strong> (<a href="https://github.com/noi/serpiff/pull/1">details</a>).</p><table><thead><tr><th>Entry</th><th>Size</th></tr></thead><tbody><tr><td>main</td><td>84.1 kB</td></tr><tr><td>vendor</td><td>212.0 kB</td></tr></tbody></table>',
    ),
    text_rendered: md('<h3>Per entry</h3><ul><li><code>main</code>: +1.2 kB</li><li><code>vendor</code>: unchanged</li></ul>'),
  },
};

/** A job with no steps or annotations yet. */
export const CHECK_DETAIL_RUNNING: CheckRunDetail = {
  attempt: 1,
  steps: [checkStep(1, 'Set up job'), checkStep(2, 'Run npm test', { status: 'IN_PROGRESS', conclusion: null, category: 'pending', completed_at: null })],
  annotations: [],
  annotations_truncated: false,
  output: null,
};

function seg(text: string, fg?: LogSegment['fg'], bold?: boolean): LogSegment {
  return { text, ...(fg ? { fg } : {}), ...(bold ? { bold } : {}) };
}
function logLine(kind: LogLine['kind'], segments: LogSegment[], group?: number): LogLine {
  return { kind, ...(group !== undefined ? { group } : {}), segments };
}

/** A failed job's log: a fold per step, ANSI colours and bold, a command, a warning and an error
 * inside the last fold (the one that opens, scrolled to). */
export const CHECK_LOG_FAILED: CheckLog = {
  available: true,
  never_ran: false,
  truncated: false,
  lines: [
    logLine('plain', [seg('Current runner version: '), seg("'2.321.0'", 'cyan')]),
    logLine('group_start', [seg('Run actions/checkout@v4')], 0),
    logLine('command', [seg('[command]/usr/bin/git init /home/runner/work/serpiff')], 0),
    logLine('plain', [seg('Initialized empty Git repository in /home/runner/work/serpiff/.git/')], 0),
    logLine('group_start', [seg('Run npm ci')], 1),
    logLine('plain', [seg('added 612 packages in 9s')], 1),
    logLine('notice', [seg('Cache saved with key: npm-linux-abc123')], 1),
    logLine('group_start', [seg('Run npm test')], 2),
    logLine('command', [seg('[command]npm test')], 2),
    logLine('plain', [seg('> serpiff-web@0.0.0 test', 'bright-black')], 2),
    logLine('plain', [seg(' RUN ', 'black', true), seg(' v5.0.0 ', 'cyan'), seg('/home/runner/work/serpiff/web')], 2),
    logLine('plain', [seg(' ✓ ', 'green'), seg('src/lib/checks.test.ts '), seg('(41 tests) 6ms', 'bright-black')], 2),
    logLine('warning', [seg('Deprecated: the "foo" option is ignored')], 2),
    logLine('plain', [seg(' ❯ ', 'red', true), seg('src/lib/checkLog.test.ts '), seg('(8 tests | 1 failed)', 'red')], 2),
    logLine('error', [seg('AssertionError: expected 3 to be 4', undefined, true)], 2),
    logLine('plain', [seg('   at /home/runner/work/serpiff/web/src/lib/checkLog.test.ts:41:19', 'bright-black')], 2),
    logLine('plain', [seg(' Test Files ', 'white'), seg(' 1 failed', 'red', true), seg(' | 118 passed (119)', 'green')], 2),
    logLine('error', [seg('Process completed with exit code 1.')]),
    logLine('plain', [seg('Cleaning up orphan processes')]),
  ],
};

/** The 16 ANSI colours and bold, one per line. */
export const CHECK_LOG_COLOURS: CheckLog = {
  available: true,
  never_ran: false,
  truncated: false,
  lines: (
    [
      'black',
      'red',
      'green',
      'yellow',
      'blue',
      'magenta',
      'cyan',
      'white',
      'bright-black',
      'bright-red',
      'bright-green',
      'bright-yellow',
      'bright-blue',
      'bright-magenta',
      'bright-cyan',
      'bright-white',
    ] as const
  ).map((c) => logLine('plain', [seg(`${c.padEnd(15)} `, c), seg('bold', c, true), seg(' and plain text after it')])),
};

/** Thousands of lines (a fold per 100) with an error near the end: the virtual list draws only
 * what is in view. */
export const CHECK_LOG_BIG: CheckLog = {
  available: true,
  never_ran: false,
  truncated: true,
  lines: Array.from({ length: 6000 }, (_, i): LogLine => {
    const group = Math.floor(i / 100);
    if (i % 100 === 0) return logLine('group_start', [seg(`Step ${group + 1}`)], group);
    if (i === 5432) return logLine('error', [seg('FAIL: TestLong (0.01s)')], group);
    return logLine('plain', [seg(`line ${i + 1}: the quick brown fox jumps over the lazy dog`.padEnd(60 + (i % 7) * 20, '.'))], group);
  }),
};

/** The job has not finished: nothing to show yet. */
export const CHECK_LOG_UNAVAILABLE: CheckLog = { available: false, never_ran: false, truncated: false, lines: [] };
export const CHECK_LOG_NEVER_RAN: CheckLog = { available: false, never_ran: true, truncated: false, lines: [] };

/** A slice of the emoji completion dictionary (`GET /api/emojis`, docs/design.md §19), enough for the
 * candidate list's stories. `preview.tsx` primes it for every story, so none asks the server. */
export const EMOJI_DICTIONARY: EmojiEntry[] = [
  { emoji: '😄', shortcodes: ['smile'] },
  { emoji: '😸', shortcodes: ['smile_cat'] },
  { emoji: '😃', shortcodes: ['smiley'] },
  { emoji: '😊', shortcodes: ['blush'] },
  { emoji: '🙂', shortcodes: ['slightly_smiling_face'] },
  { emoji: '😏', shortcodes: ['smirk'] },
  { emoji: '😼', shortcodes: ['smirk_cat'] },
  { emoji: '😈', shortcodes: ['smiling_imp'] },
  { emoji: '😁', shortcodes: ['grin'] },
  { emoji: '🎉', shortcodes: ['tada'] },
  { emoji: '👍', shortcodes: ['+1', 'thumbsup'] },
  { emoji: '👎', shortcodes: ['-1', 'thumbsdown'] },
  { emoji: '🚀', shortcodes: ['rocket'] },
  { emoji: '🐛', shortcodes: ['bug'] },
  { emoji: '✨', shortcodes: ['sparkles'] },
];

// Reviewers (Issue #840, docs/design.md §43): the rows as the server orders them (awaiting →
// changes requested → approved → commented), and the dialog's candidates.

function reviewer(login: string, state: Reviewer['state'], over: Partial<Reviewer> = {}): Reviewer {
  return { kind: 'user', login, name: null, avatar_url: null, state, as_code_owner: false, is_viewer: false, ...over };
}

/** Every kind of row once: a person awaited, a Team (CODEOWNERS), a Team the viewer cannot see, an
 * Enterprise Team, Copilot (a Bot: no actions), Changes requested, someone else's Approve, the
 * viewer's own Approve (no ↻), and a Commented. */
export const REVIEWERS_MIXED: ReviewersInfo = {
  reviewers: [
    reviewer('mika-dev', 'awaiting', { name: 'Mika Dev' }),
    reviewer('acme/core', 'awaiting', { kind: 'team', name: 'Core', as_code_owner: true }),
    reviewer('', 'awaiting', { kind: 'hidden_team' }),
    reviewer('acme-ent/platform', 'awaiting', { kind: 'hidden_team' }),
    reviewer('copilot-pull-request-reviewer', 'awaiting', { kind: 'bot' }),
    reviewer('ken-r', 'changes_requested', { name: 'Ken R' }),
    reviewer('sato', 'approved'),
    reviewer('noi', 'approved', { is_viewer: true }),
    reviewer('lena', 'commented'),
  ],
  viewer_can_request: true,
  author_login: 'author',
  poll_interval_secs: 60,
};

/** No reviewers yet. */
export const REVIEWERS_NONE: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 60 };

/** A viewer with read access only (or a merged PR): the same rows, no `+`, `×` or `↻`. */
export const REVIEWERS_READ_ONLY: ReviewersInfo = { ...REVIEWERS_MIXED, viewer_can_request: false };

export const REVIEWER_SUGGESTIONS: ReviewerCandidate[] = [
  { kind: 'user', login: 'mika-dev', name: 'Mika Dev', avatar_url: null, suggested_reason: 'both', recent: false },
  { kind: 'user', login: 'ken-r', name: 'Ken R', avatar_url: null, suggested_reason: 'commenter', recent: false },
  { kind: 'user', login: 'sato', name: null, avatar_url: null, suggested_reason: 'author', recent: false },
  { kind: 'user', login: 'lena', name: 'Lena', avatar_url: null, suggested_reason: 'author', recent: false },
];

/** An empty input with people asked recently: Recent (a person and a Team) ahead of Suggestions (§43 「直近に依頼した人」). */
export const REVIEWER_RECENT_AND_SUGGESTIONS: ReviewerCandidate[] = [
  { kind: 'team', login: 'acme/compilers', name: 'Compilers', avatar_url: null, suggested_reason: null, recent: true },
  { kind: 'user', login: 'lena', name: 'Lena', avatar_url: null, suggested_reason: null, recent: true },
  { kind: 'user', login: 'ken-r', name: 'Ken R', avatar_url: null, suggested_reason: 'commenter', recent: false },
  { kind: 'user', login: 'sato', name: null, avatar_url: null, suggested_reason: 'author', recent: false },
];

export const REVIEWER_SEARCH_CO: ReviewerCandidate[] = [
  { kind: 'user', login: 'cody', name: 'Cody Lin', avatar_url: null, suggested_reason: null, recent: false },
  { kind: 'team', login: 'acme/core', name: 'Core', avatar_url: null, suggested_reason: null, recent: false },
  { kind: 'team', login: 'acme/compilers', name: 'Compilers', avatar_url: null, suggested_reason: null, recent: false },
  { kind: 'user', login: 'cora', name: null, avatar_url: null, suggested_reason: null, recent: false },
];

// -- Details (Issue #1055, docs/design.md §54) --

export const DETAILS_ASSIGNEES: DetailsAssignee[] = [
  { login: 'mika-dev', name: 'Mika Dev', avatar_url: null, bot: false },
  { login: 'noi', name: null, avatar_url: null, bot: false },
];
export const DETAILS_LABELS: DetailsLabel[] = [
  { name: 'bug', color: 'd73a4a', description: "Something isn't working" },
  { name: 'good first issue', color: '7057ff', description: 'Good for newcomers' },
  { name: 'wontfix', color: 'ffffff', description: null },
];
export const DETAILS_MILESTONE: DetailsMilestone = { number: 3, title: 'v1.2', state: 'open', due_on: '2026-12-01T00:00:00Z' };

/** Development (Issue #1057, §56): an open Issue of the PR's own repository (`REPO`), then closed ones of another repository in each reason, and one with no reason. */
export const DETAILS_DEVELOPMENT_ISSUES: DetailsDevelopmentIssue[] = [
  { number: 1057, title: 'Add Development, Notifications, Participants and Lock to Details', url: 'https://github.com/noi/serpiff/issues/1057', state: 'open', state_reason: null, repo: 'noi/serpiff' },
  { number: 88, title: 'Return the Issue state reason from the API', url: 'https://github.com/acme/api/issues/88', state: 'closed', state_reason: 'completed', repo: 'acme/api' },
  { number: 41, title: 'Support the old export format', url: 'https://github.com/acme/api/issues/41', state: 'closed', state_reason: 'not_planned', repo: 'acme/api' },
  { number: 7, title: 'Same as #6', url: 'https://github.com/noi/serpiff/issues/7', state: 'closed', state_reason: 'duplicate', repo: 'noi/serpiff' },
  { number: 3, title: 'An old Issue closed before reasons existed', url: 'https://github.com/noi/serpiff/issues/3', state: 'closed', state_reason: null, repo: 'noi/serpiff' },
];
export const DETAILS_PARTICIPANTS: DetailsParticipant[] = [
  { login: 'noi', name: 'Nobuki Fujii', avatar_url: null },
  { login: 'mika', name: 'Mika Dev', avatar_url: null },
  { login: 'ken-r', name: null, avatar_url: null },
  { login: 'lena', name: 'Lena', avatar_url: null },
];

/** Two assignees, three labels (the last one white), an open milestone with a due date, and the four sections of §56 filled. */
export const DETAILS_FULL: DetailsInfo = {
  assignees: DETAILS_ASSIGNEES,
  labels: DETAILS_LABELS,
  milestone: DETAILS_MILESTONE,
  ...DETAILS_QUIET,
  development: { repo: 'noi/serpiff', issues: DETAILS_DEVELOPMENT_ISSUES, total_count: DETAILS_DEVELOPMENT_ISSUES.length },
  subscription: { state: 'subscribed', viewer_can_subscribe: true },
  participants: { users: DETAILS_PARTICIPANTS, total_count: DETAILS_PARTICIPANTS.length },
  viewer_can_edit: true,
  viewer_can_create_labels: true,
  viewer_login: 'noi',
  poll_interval_secs: 60,
};
/** Nothing set: `No one — assign yourself`, `None yet`, `No milestone`. */
export const DETAILS_EMPTY: DetailsInfo = { ...DETAILS_FULL, assignees: [], labels: [], milestone: null, ...DETAILS_QUIET };
/** A viewer who cannot edit: the same values, no `+`, `×` or `assign yourself`. */
export const DETAILS_READ_ONLY: DetailsInfo = { ...DETAILS_FULL, viewer_can_edit: false, viewer_can_create_labels: false };

/** Candidates of the dialogs (an empty input; `noi`, the viewer, comes first). */
export const DETAILS_ASSIGNEE_CANDIDATES: DetailsAssignee[] = [
  { login: 'ken-r', name: 'Ken R', avatar_url: null, bot: false },
  { login: 'lena', name: 'Lena', avatar_url: null, bot: false },
  { login: 'sato', name: null, avatar_url: null, bot: false },
];
export const DETAILS_LABEL_CANDIDATES: DetailsLabel[] = [
  { name: 'documentation', color: '0075ca', description: 'Improvements or additions to documentation' },
  { name: 'enhancement', color: 'a2eeef', description: 'New feature or request' },
  { name: 'question', color: 'd876e3', description: null },
];
export const DETAILS_MILESTONE_CANDIDATES: DetailsMilestone[] = [
  { number: 4, title: 'v1.3', state: 'open', due_on: '2027-01-15T00:00:00Z' },
  { number: 5, title: 'v2.0', state: 'open', due_on: null },
];
/** A search over open and closed milestones: the closed one carries `Closed`. */
export const DETAILS_MILESTONE_SEARCH_V: DetailsMilestone[] = [
  ...DETAILS_MILESTONE_CANDIDATES,
  { number: 1, title: 'v1.0', state: 'closed', due_on: '2026-06-01T00:00:00Z' },
];

// -- Details: Projects (Issue #1056, docs/design.md §55) --

const PROJECT_STATUS_OPTIONS = [
  { id: 'opt-todo', name: 'Todo', color: 'GREEN' as const },
  { id: 'opt-progress', name: 'In progress', color: 'YELLOW' as const },
  { id: 'opt-review', name: 'In review', color: 'ORANGE' as const },
  { id: 'opt-blocked', name: 'Blocked', color: 'RED' as const },
  { id: 'opt-later', name: 'Later', color: 'PINK' as const },
  { id: 'opt-done', name: 'Done', color: 'PURPLE' as const },
  { id: 'opt-info', name: 'Planned', color: 'BLUE' as const },
  { id: 'opt-none', name: 'Icebox', color: 'GRAY' as const },
];

/** A project item: the Status field and `statusId` (null = unset) in it. */
export function detailsProjectItem(
  n: number,
  title: string,
  statusId: string | null,
  over: Partial<DetailsProjectItem['project']> = {},
): DetailsProjectItem {
  const status = PROJECT_STATUS_OPTIONS.find((o) => o.id === statusId);
  return {
    item_id: `item-${n}`,
    project: { id: `P${n}`, number: n, title, url: `https://github.com/orgs/acme/projects/${n}`, owner_login: 'acme', closed: false, viewer_can_update: true, ...over },
    status: status ? { option_id: status.id, name: status.name, color: status.color } : null,
    status_field: { id: `F${n}`, options: PROJECT_STATUS_OPTIONS },
  };
}

/** Three projects: set Status (In progress, yellow), unset Status, and a project with no Status field. */
export const DETAILS_PROJECTS_FULL: DetailsProjectsInfo = {
  items: [
    detailsProjectItem(2, 'Q4 Roadmap', 'opt-progress'),
    detailsProjectItem(5, 'Triage', null),
    { ...detailsProjectItem(7, 'Release board', null), status_field: null },
  ],
  scope_missing: false,
  hidden_count: 0,
  viewer_can_edit: true,
  poll_interval_secs: 60,
  token_source: 'gh',
};
export const DETAILS_PROJECTS_EMPTY: DetailsProjectsInfo = { ...DETAILS_PROJECTS_FULL, items: [] };
/** Every colour name once (the dots of the Set status dialog too). */
export const DETAILS_PROJECTS_COLORS: DetailsProjectsInfo = {
  ...DETAILS_PROJECTS_FULL,
  items: PROJECT_STATUS_OPTIONS.map((o, i) => detailsProjectItem(10 + i, `Board ${o.color}`, o.id)),
};
export const DETAILS_PROJECTS_CLOSED: DetailsProjectsInfo = {
  ...DETAILS_PROJECTS_FULL,
  items: [detailsProjectItem(1, '2025 Roadmap', 'opt-done', { closed: true })],
};
/** The viewer may edit the pull request but not update the second project. */
export const DETAILS_PROJECTS_PARTLY_READ_ONLY: DetailsProjectsInfo = {
  ...DETAILS_PROJECTS_FULL,
  items: [detailsProjectItem(2, 'Q4 Roadmap', 'opt-progress'), detailsProjectItem(3, 'Org-wide goals', 'opt-todo', { viewer_can_update: false })],
};
/** A Status name too long for the sidebar, on a row the viewer can change and one they cannot, and a short one to compare (Issue #1223). */
const LONG_STATUS = 'Waiting for the platform team to review and approve the rollout plan';
function withLongStatus(item: DetailsProjectItem): DetailsProjectItem {
  const option = { id: 'opt-long', name: LONG_STATUS, color: 'ORANGE' as const };
  return {
    ...item,
    status: { option_id: option.id, name: option.name, color: option.color },
    status_field: { id: item.status_field!.id, options: [...PROJECT_STATUS_OPTIONS, option] },
  };
}
export const DETAILS_PROJECTS_LONG_STATUS: DetailsProjectsInfo = {
  ...DETAILS_PROJECTS_FULL,
  items: [
    withLongStatus(detailsProjectItem(2, 'Q4 Roadmap', null)),
    withLongStatus(detailsProjectItem(3, 'Org-wide goals', null, { viewer_can_update: false })),
    detailsProjectItem(4, 'Short one', 'opt-todo'),
  ],
};
export const DETAILS_PROJECTS_READ_ONLY: DetailsProjectsInfo = { ...DETAILS_PROJECTS_FULL, viewer_can_edit: false };
/** The token lacks the project scope; `hidden_count` is how many projects the PR is in. */
export const DETAILS_PROJECTS_SCOPE_MISSING: DetailsProjectsInfo = { ...DETAILS_PROJECTS_EMPTY, scope_missing: true, hidden_count: 2 };

/** Candidates of Add to projects (linked first). */
export const DETAILS_PROJECT_CANDIDATES: DetailsProjectCandidate[] = [
  { id: 'P20', number: 20, title: 'Serpiff board', owner_login: 'acme', closed: false, linked: true },
  { id: 'P21', number: 21, title: 'Engineering backlog', owner_login: 'acme', closed: false, linked: false },
  { id: 'P22', number: 3, title: 'Personal todo', owner_login: 'noi', closed: false, linked: false },
];
