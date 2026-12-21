// Which operations and sections are offered where (docs/design.md §94, §92, §96): one table, by capability. A part asks
// `useCan('<capability>')` (`lib/useCan.ts`; outside React `can('<capability>', state)`) and never combines `selectIsNarrow` with `isRemoteMode()` itself.
//
// - `hideNarrow`: not offered on the narrow screen (§92, `selectIsNarrow`).
// - `hideRemote: true`: not offered when the page is reached from outside (§91, `isRemoteMode()`), whatever the width: the outward listener
//   does not serve the API it calls. `api` lists representative requests of the capability; every such capability has at least one,
//   and `capabilities.test.ts` checks that `isRemoteBlockedPath()` (a copy of the server's allowlist) blocks all of them, so the two stay in step.
//   Every `api` matches a real route of the server's `router()` (`remoteAllowlist.server.test.ts` checks it). A capability that is withdrawn
//   by policy although its request is carried by something the table cannot name (a message of the chat's WebSocket, which the server refuses
//   from outside) or is served (Open in Review) has `api: []`; the test lists those by name.
//
// - `hideReviewOnly: true`: not offered on the Review-only page (docs/design.md §107, `isReviewOnly()`: a tab opened with `?only=review`, which is for
//   reading a PR's diff next to the work, not for going on to Develop). It is the entrance that is hidden, not the API (`api` is not looked at for it): nothing
//   is withdrawn from the server, which is why the test of `api` above does not cover it. Also for what only the app's window may consume (the CLI's open
//   requests, the queue of `--open` failures, the what's-new that answers once): a Review-only tab on the app's server must not take them from the app.
//
// The table only says what is *hidden* (narrow, remote, Review-only). The phone's own "Notifications…" (§97: the "…" menus' row and the narrow home's third row)
// is the opposite, offered *only* from outside, and is tied to no capability of this table: its callers ask `isRemoteMode()` directly. That does not
// part from the rule above: this table decides which operations of the desktop UI are withdrawn; a part that exists only for the phone is not a withdrawn
// operation. (Its routes, `/api/remote/push*`, are in `REMOTE_ALLOWED`.)
//
// Only "is it offered" goes here. How the narrow screen draws what is offered (Unified, one line-number column, full-screen sheets) stays
// with `selectIsNarrow` (§94). The `+` and the line-number selection on a session that is not a PR (§94) are tied to no API of their own
// (they need the comment/question routes the PR case uses), so they are not a capability.

import { isRemoteMode } from './remoteAccess';
import { isNarrowScreen } from './isNarrowScreen';
import { isReviewOnly } from './reviewOnly';

export interface Capability {
  hideNarrow: boolean;
  hideRemote: boolean;
  api: readonly { method: string; path: string }[];
  hideReviewOnly: boolean;
}

const get = (path: string) => ({ method: 'GET', path });
const post = (path: string) => ({ method: 'POST', path });
const put = (path: string) => ({ method: 'PUT', path });
const del = (path: string) => ({ method: 'DELETE', path });

function cap(hideNarrow: boolean, hideRemote: Capability['hideRemote'], api: Capability['api'] = [], hideReviewOnly = false): Capability {
  return { hideNarrow, hideRemote, api, hideReviewOnly };
}

export const CAPABILITIES = {
  // -- Home and session list (§94, §92) --
  /** "+ New session" row (and Enter on it) and its form (`NewSessionForm`: branches, external worktrees, the PR picker). Where it is not offered,
   * the two entry rows of §93 stand in (a PR session only, which the outward listener serves: `POST /api/sessions`, the PR preview and the PR search of §93); the review
   * requests dialog's "create a session" and the stack popover's rows with no session make a PR session too, so they are not gated by this. */
  newSession: cap(true, true, [get('/api/repos/1/branches'), get('/api/repos/1/worktrees')]),
  /** The repository's ✕ in the session list (remove a repository). Adding one happens in the New session form, and the heading's "+" starts
   * that form: both are `newSession`. `POST /api/repos` is listed as the management API this key stands for. */
  repoManage: cap(true, true, [post('/api/repos'), del('/api/repos/1')]),
  /** The repository's gear (repository settings), and the settings popover's per-repository part. */
  repoSettings: cap(true, true, [get('/api/repos/1/settings'), put('/api/repos/1/settings')]),
  /** The mark for a repository whose clone is missing, and the clone it offers. */
  cloneMissing: cap(true, true, [post('/api/repos/clone'), post('/api/repos/1/relocate')]),
  /** The session row's ✕. */
  deleteSession: cap(true, true, [del('/api/sessions/1')]),

  // -- Review requests dialog (§94) --
  /** The review requests chip on the home screen (the entry of the dialog). Not on the narrow screen; kept from outside, since the list is read-only there. */
  reviewRequestsEntry: cap(true, false, [get('/api/review-requests')]),
  /** Hide / restore a review request, the auto-create settings (`AutoSessionRepos`), the "seen" send on closing. */
  reviewRequestManage: cap(false, true, [post('/api/review-requests/seen'), put('/api/review-requests/dismissed')]),

  // -- Left rail (§13) --
  /** The feedback button (Issue #1476): its menu opens GitHub's issue forms in the browser, prefilled from `GET /api/about`. A Mac-side entrance, so not on the narrow screen or from outside. */
  feedback: cap(true, true, [get('/api/about')]),

  // -- Header (§94) --
  /** Merge. */
  merge: cap(true, true, [post('/api/sessions/1/merge')]),
  /** Viewed patterns. */
  viewedPatterns: cap(true, true, [get('/api/sessions/1/viewed-patterns/matches'), post('/api/sessions/1/viewed-patterns/mark')]),
  /** "…" menu's Setup… and Setup script…. */
  setup: cap(true, true, [post('/api/sessions/1/setup/run'), get('/api/setup')]),
  /** Open in Develop. */
  openInDevelop: cap(true, true, [post('/api/sessions/1/develop')], true),
  /** The Review / Develop mode toggle (and the "opening" indicator in its place), `enterMode()` and the store's ways into Develop (§98). Offered from outside (a paired
   * phone has Develop) and on the narrow screen, which has its own Develop (`NarrowDevelop`, §98). */
  developMode: cap(false, false, [get('/api/develop/status'), get('/api/sessions/1/claude/sessions')], true),
  /** The Review footer's Develop bell chip (`DevelopBellChip`, §59) and its reads (it polls `developStatusRead`, `botsRead` and `standaloneChatsRead` only while it is drawn). Offered wherever
   * the footer is, narrow and from outside included, as before; only the Review-only page withdraws it (§107), since its rows open Develop. */
  developBell: cap(false, false, [], true),
  /** "Connect from phone…" in the app menu and the settings popover, and the phone button on the Review left rail and in the band under Develop's worktree list (Issue #1548). */
  remoteAccessSettings: cap(true, true, [get('/api/remote/settings'), get('/api/remote/pairing-code'), post('/api/remote/pairing-code'), del('/api/remote/pairing-code'), get('/api/remote/tailscale'), post('/api/remote/tailscale/serve'), del('/api/remote/tailscale/serve')]),

  // -- Settings popover (§94) --
  /** The gear itself: what stays (theme, diff colours, signs, whitespace) is this device's own and is kept from outside. */
  // The `,` key (App.tsx) and the table's test (no API blocked for a capability that stays from outside) use it.
  settingsPopover: cap(true, false),
  /** Server-side settings: auto Viewed, AI headings, LSP update check, UI language, voice language and model. */
  serverSettings: cap(true, true, [put('/api/settings')]),

  // -- Left sidebar (§94, §92) --
  /** The Commits view (graph column and the view switch). */
  // The `g` key (App.tsx) and the table's test (no API blocked for a capability that stays from outside) use it.
  commitsView: cap(true, false, [get('/api/sessions/1/commits')]),
  /** The Calls section (and its rail button). */
  callsPanel: cap(true, false, [get('/api/sessions/1/lsp/calls'), get('/api/sessions/1/lsp/callers')]),
  /** The Usages section (and its rail button). */
  usagesPanel: cap(true, false, [get('/api/sessions/1/lsp/usages')]),
  /** Details: adding / removing / changing Reviewers, Assignees, Labels, Milestone, Notifications, Lock (and re-request). */
  detailsEdit: cap(true, true, [post('/api/sessions/1/reviewers'), del('/api/sessions/1/reviewers'), post('/api/sessions/1/details/labels'), del('/api/sessions/1/details/labels'), put('/api/sessions/1/details/milestone'), get('/api/sessions/1/details/candidates'), get('/api/sessions/1/reviewers/candidates')]),
  /** Details' Projects section (not even read). */
  detailsProjects: cap(true, true, [get('/api/sessions/1/details/projects')]),
  /** The pull request actions in Details (close / reopen / draft / ready); their permissions are read by `GET merge`. */
  prActions: cap(true, true, [get('/api/sessions/1/merge')]),
  /** Checks' Rerun. */
  checksRerun: cap(true, true, [post('/api/sessions/1/checks/rerun')]),
  /** Deleting one's own comment (Conversations, thread cards, inline comments). */
  deleteComment: cap(false, true, [del('/api/sessions/1/comments/1'), del('/api/sessions/1/threads/1/comments/1'), del('/api/sessions/1/conversation/comments/1')]),

  // -- Right panel and footer (§94) --
  /** The right panel (Claude / Suggestions / Questions), rail included. */
  rightPanel: cap(true, true, [get('/api/sessions/1/suggestions'), get('/api/sessions/1/questions'), post('/api/sessions/1/claude/chats')]),
  /** The footer's terminal button and the terminal keys (Ctrl+` etc.). */
  terminal: cap(true, true, [get('/api/sessions/1/terminals'), put('/api/sessions/1/terminals')]),
  /** The footer's language-server status. */
  lspStatus: cap(true, false, [get('/api/sessions/1/lsp/status')]),

  // -- Diff (§94) --
  /** Hover, the peek of a definition (Cmd+click, a tap on the narrow screen), the token kind: all go through the language server. Served over
   * remote access too (§96), so nothing hides it from outside: the key stays for the callers' single check. That the hover is not offered on the
   * narrow screen is a drawing decision and stays with `selectIsNarrow`. */
  codeNavigation: cap(false, false, [get('/api/sessions/1/lsp/hover'), get('/api/sessions/1/token-kind'), get('/api/sessions/1/lsp/definition')]),
  /** The comment editor's Ask tab (✦ Question). */
  ask: cap(true, true, [post('/api/sessions/1/questions')]),
  /** The Stories toggle. */
  stories: cap(false, true, [get('/api/sessions/1/storybook/a.stories.tsx')]),
  /** Call marks in code (not even asked). */
  callMarks: cap(false, false, [get('/api/sessions/1/call-marks')]),
  /** The full-file pane (§36). */
  fullFile: cap(true, false, [get('/api/sessions/1/source/a.ts')]),

  // -- Background reads of the Mac's own (§94): not asked from outside, narrow or not --
  /** The Develop chats' status (`useDevelopStatus`), read for the Develop list and the bell chip. Served from outside (§98). */
  developStatusRead: cap(false, false, [get('/api/develop/status')]),
  /** The bots (`useBots`), read for the Develop list's Bots section and the bell chip. Not served from outside (§98: bots are not offered there). */
  botsRead: cap(false, true, [get('/api/bots')]),
  /** The standalone chats (`useStandaloneChats`), read for the Develop list's Chats section and the bell chip (docs/design.md §104). Not served from outside, like `botsRead`. */
  standaloneChatsRead: cap(false, true, [get('/api/chats')]),
  /** The first-run guide's status (`api/onboarding.ts`). */
  onboarding: cap(false, true, [get('/api/onboarding')]),
  /** The Setup screen's dependency check (`useSetup`). */
  setupCheck: cap(false, true, [get('/api/setup')]),
  /** The what's-new read at startup. */
  whatsNew: cap(false, true, [get('/api/whats-new')], true),
  /** The queue of `serp --open` failures, read at startup. */
  cliErrors: cap(false, true, [get('/api/cli-errors')], true),
  /** The CLI's open requests (`OpenBridge`'s read and its poll). */
  openBridge: cap(false, true, [get('/api/open')], true),
  /** The language servers' update check (§96: the install and the update stay on the Mac, so the outward listener does not serve this). */
  lspUpdates: cap(false, true, [get('/api/lsp/updates')]),
  /** What Suggestions and Questions hold (the reads behind the right panel, the Ask cards and search). Not narrow: only the reads. */
  suggestionsQuestions: cap(false, true, [get('/api/sessions/1/suggestions'), get('/api/sessions/1/questions')]),

  // -- Notices and automatic work (§94) --
  /** Promote to PR (notice and the narrow "⋯" menu). */
  prPromote: cap(false, true, [post('/api/sessions/1/promote')]),
  /** The setup script's log: the failed-setup notice's button, and the footer's "Running setup script" row that opens it. */
  setupLog: cap(false, true, [get('/api/sessions/1/setup/log')]),
  /** The "no worktree" notice and its `Prepare worktree` button (a session with no slot, `unassigned`, §42). The button is `GET /api/sessions/{id}?open=1`,
   * which the outward listener serves too (§96), so a slot lost while the session is open can be taken again from outside. */
  worktreePrepare: cap(false, false, [get('/api/sessions/1')]),
  /** The automatic run of Viewed patterns (`ViewedPatternsAutoRun`). */
  viewedPatternsAutoRun: cap(false, true, [post('/api/sessions/1/viewed-patterns/mark')]),
  /** "Also delete the session" after Approve. */
  approveDeleteSession: cap(false, true, [del('/api/sessions/1')]),
  /** "Locate clone" on the unavailable-session screen. Hidden on the narrow screen too, to match the list's "Clone missing" mark (`cloneMissing`,
   * `cap(true, true, …)`): §92 does not offer repository management. Wherever it is hidden (the narrow screen and remote access), the screen's hint says to do it on the Mac. */
  locateClone: cap(true, true, [post('/api/repos/1/relocate')]),

  // -- Develop (§98): what the Develop screen withdraws from outside and from the narrow screen --
  /** The terminal's button, panel and keys in the Develop mode, and the chat's "Log in in terminal" button (the shell is not opened from outside). */
  developTerminal: cap(true, true, [get('/api/sessions/1/terminals'), put('/api/sessions/1/terminals')]),
  /** New worktree (the list's `+`, a heading's `+`, the empty screen's button) and bringing in a pull request. */
  developCreate: cap(true, true, [post('/api/repos/1/develop'), get('/api/repos/1/develop/target')]),
  /** A default-branch row that has no session yet (§59): choosing it makes the session, which needs `POST /api/repos/{id}/develop`. Hidden from outside only: the narrow
   * screen of the Mac's own browser has it. */
  developSessionlessRow: cap(false, true, [post('/api/repos/1/develop')]),
  /** Deleting a worktree (the row's "…", `MergeDialog`'s `Delete worktree…`) and the heading's ✕ (the repository). */
  developDelete: cap(true, true, [del('/api/sessions/1'), get('/api/sessions/1/develop/removal-check')]),
  /** Reordering the Develop list's cards (§59 「カードと並べ替え」): drag and ⌥↑ / ⌥↓. The order itself is read from the DB, so it shows everywhere. */
  developReorder: cap(true, true, [put('/api/develop/order')]),
  /** Adding a chat to a worktree (`New session in`) and `Close session`. */
  developChats: cap(true, true, [post('/api/sessions/1/claude/chats'), del('/api/sessions/1/claude/chats/1')]),
  /** The list's Bots section, the bot's chat and every dialog of a bot. Their reads are `botsRead`. */
  bots: cap(true, true, [get('/api/bots'), post('/api/bots')]),
  /** The list's Chats section, the standalone chat and its row's menu (docs/design.md §104). Hidden from outside, but used on the narrow screen (§98); the read is `standaloneChatsRead`. */
  standaloneChats: cap(false, true, [get('/api/chats'), post('/api/chats')]),
  /** The chat's attachments (the clip, a drop, a pasted file). The server refuses a `send` with attachments from outside (a message of the WebSocket). */
  chatAttach: cap(true, true),
  /** The chat's voice input (the microphone button and its shortcut). */
  voiceInput: cap(true, true, [post('/api/voice/transcribe'), get('/api/voice/model')]),
  /** Rewinding a message (§61). The server refuses `rewind_preview` / `rewind` from outside (messages of the WebSocket). */
  chatRewind: cap(true, true),
  /** The Develop screen's pull request panels (Details, Conversation, Checks), their pop-outs and the stacked PR chip beside the PR badge (§68): a pull request's operations
   * are Review's. The rail itself stays while the changes show, with Files, Calls and Usages, which are served from outside. Policy only: the panels read what the outward
   * listener serves (the Review mode's reads) but are not offered. */
  developRail: cap(true, true),
  /** Looking a branch's pull request up when a row is chosen (the badge keeps what the list read). */
  developBranchPr: cap(false, true, [post('/api/sessions/1/branch-pr')]),
  /** `Open in Review` in the Develop header: from outside the way to Review is the mode toggle (§98). Policy only: the request it would send is served. */
  developOpenInReview: cap(true, true),
  /** The Develop footer's Claude plan usage (§60). */
  usageFooter: cap(true, true, [get('/api/claude/usage')]),
  /** The keep-awake button (§86) in the Develop footer and in Review's footers (`DiffFooter`, `SessionUnavailable`): the Mac's own, so not on the narrow screen and not from outside. */
  keepAwake: cap(true, true, [get('/api/keep-awake'), put('/api/keep-awake')]),
  /** The Develop header's gear (§83). */
  developSettings: cap(true, true, [put('/api/settings')]),
} as const satisfies Record<string, Capability>;

export type CapabilityKey = keyof typeof CAPABILITIES;

export function offered(c: Capability, narrow: boolean): boolean {
  return !((isRemoteMode() && c.hideRemote) || (c.hideNarrow && narrow) || (c.hideReviewOnly && isReviewOnly()));
}

/** Whether the capability is offered, from the store's state (the width) and the page's host. For code outside React; a component uses `useCan`
 * (`lib/useCan.ts`). */
export function can(key: CapabilityKey, state: { windowWidth: number }): boolean {
  return offered(CAPABILITIES[key], isNarrowScreen(state.windowWidth));
}
