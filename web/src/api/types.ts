// Hand-written TS types matching the server's serde JSON exactly.
//
// Sources of truth (see docs/design.md §1 "共通ルール（web）", extended by
// §6 "Viewed の保存と伝播" and §8 "LSP"):
//   crates/core/src/{model.rs,store.rs,session.rs,diff.rs,git.rs,decls.rs,
//                    lsp.rs,refs.rs}
//   crates/lang/src/lib.rs
//   crates/lsp/src/lib.rs (only `LspState`; everything else there is
//     internal to `serpiff-lsp`/`serpiff-core` and never reaches the wire)
//   crates/server/src/routes/{repos.rs,sessions.rs,lsp.rs}
//   crates/server/src/state.rs
//
// The `lsp`/`source` routes are types only here (段階 2): no UI, no
// TanStack Query hooks yet — those come with the web stages (段階 3〜4).

// -- ids ---------------------------------------------------------------

/** `RepoId(i64)`, serialized as a plain JSON number. */
export type RepoId = number;
/** `SessionId(i64)`, serialized as a plain JSON number. */
export type SessionId = number;

// -- git.rs --------------------------------------------------------------

/** A full 40-hex-char git object id, serialized as a string. */
export type Sha = string;

/**
 * `ChangeKind`, internally tagged (`#[serde(tag = "type")]`):
 * `{"type": "added"}` | `{"type": "modified"}` | `{"type": "deleted"}` |
 * `{"type": "renamed", "from": "...", "similarity": 0-100}`.
 */
export type ChangeKind =
  | { type: 'added' }
  | { type: 'modified' }
  | { type: 'deleted' }
  | { type: 'renamed'; from: string; similarity: number };

// -- model.rs ------------------------------------------------------------

/**
 * `SessionKind`, internally tagged:
 * `{"type": "pull_request", "number": N}` | `{"type": "local_branch", "name": "..."}`.
 */
export type SessionKind =
  | { type: 'pull_request'; number: number }
  | { type: 'local_branch'; name: string };

/** `WorktreeMode`, a plain snake_case string enum. */
export type WorktreeMode = 'managed' | 'external' | 'develop';

// -- github.rs -------------------------------------------------------------

/**
 * `github::PullRequest`, as returned by
 * `GET /api/repos/{id}/pulls/{number}` (a preview, for the new-session
 * form — nothing is created).
 *
 * `base_ref` is GitHub's own branch name (e.g. `"main"`), NOT prefixed with
 * a remote name — the UI displays it as `origin/<base_ref>` to match
 * serpiff's own `base_ref` convention (see `SessionRecord.base_ref`).
 */
export interface PullRequestPreview {
  number: number;
  title: string;
  head_sha: Sha;
  base_ref: string;
  head_ref: string;
  /** The head lives in another repository (a fork's PR); a deleted fork
   * counts too. */
  cross_repository: boolean;
}

/** `GET /api/repos/{id}/worktrees` — an existing worktree to suggest
 * (docs/design.md §1 「既存 worktree の提案」). */
export interface WorktreeSuggestion {
  path: string;
  /** `path` with the home directory shown as `~` (done by the server). */
  display_path: string;
  /** `null` when detached. */
  branch: string | null;
  head_sha: Sha;
}

/** `GET /api/repos/{id}/branch-pull` — the open PR of a branch (docs/design.md §1
 * 「PR のあるブランチの提案」). */
export interface BranchPullEntry {
  number: number;
  title: string;
  /** The session already watching this PR in the same repo, if any. */
  session_id: number | null;
}

/** `GET /api/repos/{id}/branch-pull`: `null` when the branch has no open PR. */
export interface BranchPullResponse {
  pull_request: BranchPullEntry | null;
}

/**
 * `github::PullRequestListAuthor` — one `PullRequestPickerEntry`'s author.
 * `null` for a deleted GitHub account (unlike `ThreadAuthor`'s "ghost"
 * login/empty-avatar convention: there's no comment body next to it here,
 * so the row just omits the avatar).
 */
export interface PullRequestListAuthor {
  login: string;
  avatar_url: string;
}

/**
 * One row of `GET /api/repos/{id}/pulls` (Issue #81, new-session form's PR
 * picker, docs/design.md §1 "新規セッションフォーム").
 *
 * `session_id`: an existing session in this repo already tracking this PR
 * number, or `null` — resolved server-side from the store, not GitHub. When
 * set, clicking the row opens that session instead of creating a new one.
 */
export interface PullRequestPickerEntry {
  number: number;
  title: string;
  draft: boolean;
  /** ISO 8601, exactly as GitHub reports it — relativized client-side via
   * `lib/relativeTime.ts`, same convention as `ThreadComment.created_at`. */
  updated_at: string;
  author: PullRequestListAuthor | null;
  session_id: SessionId | null;
  /** Issue #432: the search results show closed / merged PRs too. */
  state: PrState;
  /** At most the first 10 labels; `labels_total` is the real count. */
  labels: PullRequestLabel[];
  labels_total: number;
  /** GitHub's `reviewDecision`; `null` when the repository requires no review. */
  review_decision: PullRequestReviewDecision | null;
}

/** `github::PullRequestListLabel` — a label chip on a picker row. `color` is 6 hex digits without `#`. */
export interface PullRequestLabel {
  name: string;
  color: string;
}

export type PullRequestReviewDecision = 'approved' | 'changes_requested' | 'review_required';

/**
 * Response of `GET /api/repos/{id}/pulls/search` (Issue #432, docs/design.md §1
 * 「PR の検索」): one page of 25. `total` is GitHub's `issueCount` (it serves at
 * most the first 1000); `end_cursor` is `null` on the last page; `ignored` holds
 * the tokens the server dropped because it fixes the scope, in their spelling.
 */
export interface PullRequestSearchResponse {
  items: PullRequestPickerEntry[];
  total: number;
  end_cursor: string | null;
  ignored: string[];
}

/** One label candidate of `GET /api/repos/{id}/labels`. */
export interface RepoLabelCandidate {
  name: string;
  color: string;
  description: string | null;
}

/** One user candidate of `GET /api/repos/{id}/users` (Author / Assignee). */
export interface RepoUserCandidate {
  login: string;
  name: string | null;
  avatar_url: string;
}

/**
 * Response of `GET /api/repos/{id}/pulls`: the three groups the form shows as
 * separate sections — PRs with a review requested from the viewer, PRs
 * authored by them (drafts included, never sorted down), and PRs assigned to
 * them. A PR appearing in more than one group is left in each, not
 * deduplicated.
 *
 * `*_total`: GitHub's own total match count for that group
 * (`search.issueCount`), independent of how many rows actually came back
 * (the server's own `first: 20` cap) — greater than the matching array's
 * `.length` exactly when the list was truncated, which the picker's section
 * label reads off this to say so (e.g. `Yours (20 of 87)`) rather than
 * silently showing a partial list.
 */
export interface PullRequestPickerResponse {
  review_requested: PullRequestPickerEntry[];
  review_requested_total: number;
  yours: PullRequestPickerEntry[];
  yours_total: number;
  /** Assigned to the viewer; may overlap the two groups above. */
  assigned: PullRequestPickerEntry[];
  assigned_total: number;
}

/**
 * One row of `GET /api/review-requests` (Issue #497, docs/design.md §34): an
 * open PR with a review requested from the viewer, in a registered repo.
 * `session_id` is the same join as `PullRequestPickerEntry.session_id`.
 */
export interface ReviewRequestEntry {
  repo_id: RepoId;
  owner: string;
  name: string;
  number: number;
  title: string;
  draft: boolean;
  /** ISO 8601, as `PullRequestPickerEntry.updated_at`. */
  updated_at: string;
  author: PullRequestListAuthor | null;
  session_id: SessionId | null;
  /** When the viewer was (last) asked to review, RFC 3339 (Issue #532,
   * docs/design.md §34 「Dismiss と新規」). The write endpoints echo it back. */
  requested_at: string;
  /** Not dismissed and not seen yet: the red dot. */
  new: boolean;
  /** Dismissed as of `requested_at` or later (a re-request undoes it). */
  dismissed: boolean;
}

/** One item of `POST /api/review-requests/seen`. */
export interface ReviewRequestSeenItem {
  owner: string;
  name: string;
  number: number;
  requested_at: string;
}

/** Body of `PUT /api/review-requests/dismissed`. */
export interface ReviewRequestDismissBody extends ReviewRequestSeenItem {
  dismissed: boolean;
}

/**
 * Response of `GET /api/review-requests`: `items` newest `updated_at` first.
 * `total` is the sum of every search's `issueCount` — more than
 * `items.length` when a search was cut at `first: 50`, and also when rows for
 * unregistered repos were dropped (`routes/repos.rs`'s `ReviewRequestsResponse`).
 */
export interface ReviewRequestsResponse {
  items: ReviewRequestEntry[];
  total: number;
}

// -- /api/repos/{id}/branches (#49) -----------------------------------------

/** `GET /api/repos/{id}/branches` (docs/design.md §1 「ブランチピッカー」). */
export interface BranchPickerEntry {
  name: string;
  head_sha: Sha;
  /** The HEAD commit's committer date, ISO 8601. */
  committed_at: string;
  subject: string;
  /** The worktree checked out on this branch, if any. */
  worktree: { path: string; display_path: string } | null;
  /** This repo's `local_branch` session of the same name, if any. */
  session_id: number | null;
}

export interface BranchPickerResponse {
  /** Newest HEAD commit first, cut at 20. */
  branches: BranchPickerEntry[];
  /** All local branches, so the dialog can say `(20 of N)`. */
  total: number;
}

// -- /api/git-toplevel (#76) ------------------------------------------------

/** `GET /api/git-toplevel?path=…` response (docs/design.md §17 「IPC」). */
export interface GitToplevel {
  /** `null` when the path is not in a git work tree (or does not exist). */
  toplevel: string | null;
  /** Whether the path itself is the work tree's top level. */
  is_toplevel: boolean;
}

// -- /api/emojis (Issue #785, docs/design.md §19 「絵文字ショートコード」) -----------

/** One emoji of the completion dictionary. */
export interface EmojiEntry {
  emoji: string;
  /** The names it is known by, e.g. `["smile"]`, `["+1", "thumbsup"]`; never empty. */
  shortcodes: string[];
}

/** `GET /api/emojis` response: `emojis` crate order (Unicode order). */
export interface EmojisResponse {
  emojis: EmojiEntry[];
}

// -- store.rs --------------------------------------------------------------

export interface RepoRecord {
  id: RepoId;
  /** The repository card's place in the Develop list (docs/design.md §59 「カードと並べ替え」); `null`: not reordered yet. */
  develop_position: number | null;
  /** Canonical path to the local clone. */
  path: string;
  owner: string;
  name: string;
  /** Per-repo override of the configured worktree root, or `null`. */
  worktree_root: string | null;
  /** ISO-8601 UTC timestamp. */
  created_at: string;
  /**
   * Where a *managed* worktree for this repo actually lands:
   * `worktree_root` if set, else the server's configured default. Not
   * stored — computed per request by
   * `routes::repos::{list,create}` (`RepoResponse`) from
   * `SessionService::effective_worktree_root`. A session's own worktree
   * ends up at `<effective_worktree_root>/<name>/slot-<n>` (a pooled slot, docs/design.md §42).
   */
  effective_worktree_root: string;
  /** Where this repo's Develop worktrees go (`<develop_worktree_root>/<name>`, docs/design.md §59), and the
   * same with the home directory as `~`. */
  develop_worktree_dir: string;
  develop_worktree_dir_display: string;
  /** The branch the clone has checked out now; `null` when detached or unreadable (docs/design.md §59 「既定ブランチの行」). */
  clone_branch: string | null;
  /** The session of the clone's path in the Develop list (`null`: none), matched by the server (symlinks included). */
  clone_session_id: number | null;
  /**
   * `<path>/.git` does not exist: the clone was moved or deleted (docs/design.md
   * §1「clone の付け替え」). Checked by the server on every listing.
   */
  clone_missing: boolean;
  /** `path` with the home directory as `~`, for display (same as a 409 `clone_missing` body's). */
  display_path: string;
  /**
   * The base a `local_branch` session gets when its `base_ref` is omitted
   * (docs/design.md §1「ブランチのセッションの base の既定」): what
   * `origin/HEAD` points at (e.g. `origin/develop`), else `origin/main`.
   */
  default_base_ref: string;
  /** `origin_head`: `default_base_ref` came from `origin/HEAD`; `fallback`: `origin/HEAD` is not set or is stale (points at a missing branch), or the clone is missing. */
  default_base_ref_source: 'origin_head' | 'fallback';
  /** The shell script run each time a managed worktree of this repository is
   * given to a session (docs/design.md §39), or `null` for none. */
  setup_script: string | null;
}

/** `SessionRecord.branch_pr` (Issue #1130). */
export interface BranchPr {
  number: number;
  title: string;
  state: BranchPrState;
  /** The PR's head commit, which the Develop list's Checks mark is read for (Issue #1152); `null` before the first detection after the upgrade. */
  head_sha: string | null;
}

export type BranchPrState = 'open' | 'draft' | 'closed' | 'merged';

/** `POST /api/sessions/{id}/branch-pr`: looks the branch's PR up now (Issue #1130). */
export interface BranchPrResponse {
  branch_pr: BranchPr | null;
  /** The branch the returned `branch_pr` was looked up for (`null`: the session's own branch). When the clone's git directory is missing
   * and `branch_pr` was not written, the previous value (Issue #1512). */
  branch_pr_branch: string | null;
}

/** The CI result the session list marks (Issue #1152, docs/design.md §29 "セッション一覧の印"). The
 * same four states as the Checks panel header's (`lib/checks.ts` `ChecksHeaderState` is an alias). */
export type ChecksState = 'failing' | 'pending' | 'success' | 'neutral';

/** Whether a PR conflicts with its base (Issue #1202, docs/design.md §59 "コンフリクトの印"). */
export type ConflictState = 'conflicting' | 'mergeable';

export interface SessionRecord {
  /** The worktree card's place among its repository's (docs/design.md §59 「カードと並べ替え」); `null`: not reordered yet. */
  develop_position: number | null;
  /** The setup script's last run, `null` if it never ran for this session (docs/design.md §39).
   * Changes arrive as `SessionUpdated`. */
  setup: SetupScriptRun | null;
  id: SessionId;
  repo_id: RepoId;
  kind: SessionKind;
  /** The PR's title (`pull_request` sessions only), or `null` for a
   * `local_branch` session, or a `pull_request` session whose title hasn't
   * been fetched from GitHub yet. */
  title: string | null;
  base_ref: string;
  head_sha: Sha;
  /** The branch has no commits yet (docs/design.md §79): `head_sha` is then the empty tree's SHA, not a commit. Read this, never compare SHAs. */
  head_unborn: boolean;
  merge_base_sha: Sha;
  worktree_path: string;
  worktree_mode: WorktreeMode;
  /** In the Develop mode's worktree list (docs/design.md §59). */
  develop: boolean;
  /** The PR of a `local_branch` session's branch, for the Develop badge (Issue #1130, docs/design.md §59
   * 「ブランチの PR の印」). The open one with the highest number, else the closed / merged one with the
   * highest number. `null` when there is none, for a `pull_request` session and for the repository's
   * default branch. Changes arrive as `SessionUpdated`. */
  branch_pr: BranchPr | null;
  /** The branch the saved `branch_pr` was looked up for (Issue #1512): a Develop clone's session is looked up on the branch the clone has
   * checked out. `null` is the session's own branch (a row from before). A lookup that did not write `branch_pr` (the clone's git directory
   * is missing) leaves the previous value. */
  branch_pr_branch: string | null;
  /** Deleting the Develop worktree also deletes its branch when pushed (serpiff made it); `false` for a worktree on an existing branch, which stays (docs/design.md §59 「削除」). */
  develop_owns_branch: boolean;
  created_at: string;
  updated_at: string;
  last_opened_at: string;
  /** The GitHub head the poller is holding `head_sha` back from following,
   * because a pending line comment exists (docs/design.md §16 "行コメント") —
   * `null` means "following normally". Always `null` for a `local_branch`
   * session. See `lib/headerNotices.ts`'s `newCommits` notice. */
  remote_head: Sha | null;
  /** The viewer's own review-state badge for this pull request (Issue #80)
   * — only ever `'approved'` / `'changes_requested'` / `'commented'`, or
   * `null` when the viewer has never reviewed it (or this is a
   * `local_branch` session, or it hasn't been fetched yet). See
   * `lib/reviewBadge.ts`. */
  review_state: ReviewDecision | null;
  /** The pull request's state on GitHub (Issue #433, docs/design.md §16
   * 「マージと close」): written by the merge routes and the poller. `null`
   * for a `local_branch` session or one not read yet — the header shows
   * `Merge` for it. */
  pr_state: PrState | null;
  /** Whether the pull request is a draft (Issue #1167, docs/design.md §16 「状態の保存」): written with `pr_state`.
   * `null` for a `local_branch` session (its draft is `branch_pr.state`) or one not read yet. */
  pr_draft: boolean | null;
  /** The Checks result of the commit `checks_sha` (Issue #1152, docs/design.md §29 "セッション一覧の印"):
   * `null` for a `local_branch` session or one not read yet. Mark it only while `checks_sha === head_sha`. */
  checks_state: ChecksState | null;
  /** The commit `checks_state` was read for; `null` when not read yet. */
  checks_sha: Sha | null;
  /** Whether the PR conflicts with its base, as read for the commit `conflict_sha` (Issue #1202, docs/design.md §59
   * "コンフリクトの印"): `null` until first read; kept as is after the PR closes or the session leaves Develop — `developConflictMark` decides whether it shows. */
  conflict_state: ConflictState | null;
  /** The PR head `conflict_state` was read for; `null` when not read yet. */
  conflict_sha: Sha | null;
  /** The pull request's head as the footer names it (Issue #743, docs/design.md §38): the branch
   * name, or GitHub's `owner:branch` for a fork's PR. Written when the session is created from
   * GitHub's PR, and by the poller / a manual refresh / a promotion when it changes. `null` for a `local_branch` session (its branch name is in `kind`) and for a PR session
   * not read from GitHub yet. */
  head_label: string | null;
  /** Only `GET /api/sessions` fills this (Issue #380, docs/design.md §24
   * 「ほかのセッションの実行の状態」): the session's latest Suggestions run,
   * `null` if it never ran. Absent from a single-session response. */
  suggestion_run?: SessionSuggestionRun | null;
}

/** `GET /api/sessions`'s `suggestion_run` (Issue #380). A `running` status
 * means a live run (the server reports a row without a live task as
 * `failed`); `comments` counts the run's suggestions whatever their state. */
export interface SessionSuggestionRun {
  id: number;
  status: SuggestionRunStatus;
  comments: number;
}

export interface FileState {
  path: string;
  viewed: boolean;
  collapsed: boolean;
  /**
   * Hash recorded when `viewed` was last set true, or `null`: `d1:` + a hash of the
   * PR's diff for the file, or the unprefixed whole-file hash of the head blob when
   * no diff is taken (docs/design.md §6). Opaque to the web; never compare it with a
   * content hash.
   */
  viewed_hash: string | null;
  changed_since_viewed: boolean;
}

// -- lang.rs / decls.rs ------------------------------------------------

/** `serpiff_lang::DeclKind`, a plain snake_case string enum. `'header'` /
 * `'func'` / `'method'` / `'type'` / `'const'` / `'var'` are Go's;
 * `'section'` is Markdown's heading-section unit (M4 "Markdown" k2);
 * `'class'` / `'interface'` / `'enum'` / `'namespace'` / `'stmt'` are
 * TypeScript/TSX/JavaScript's own (a `'stmt'` is a top-level call or, in
 * CommonJS, a member assignment like `exports.f = ...`; #38 stage e2,
 * docs/design.md §4's TypeScript subsection) — `'header'`/`'func'`/`'method'`/`'type'`/`'const'`/`'var'`
 * are ALSO reused by TypeScript, for its own header/function-or-arrow-
 * function/method/type-alias/`const`/`let`-or-`var` units, per the same
 * table; `'struct'` / `'trait'` / `'impl'` / `'macro'` / `'mod'` / `'use'`
 * are Rust's own (#39), which ALSO reuses `'header'`/`'func'`/`'method'`/
 * `'enum'`/`'type'`/`'const'`/`'var'` (a `static`) and `'stmt'` (a top-
 * level macro invocation, e.g. `thread_local! { ... }`) — see
 * `serpiff_lang`'s own `DeclKind` doc and `crates/lang/src/rust.rs`'s
 * module doc for the full per-kind name shapes; `'protocol'` /
 * `'extension'` / `'actor'` are Swift's own (#246), which ALSO reuses
 * `'header'`/`'func'`/`'method'`/`'class'`/`'struct'`/`'enum'`/`'type'` (a
 * `typealias`)/`'const'` (a top-level `let`)/`'var'` (a top-level `var` or
 * a computed property)/`'macro'` and `'stmt'` (a top-level call or
 * `#Preview { }`) — see `crates/lang/src/swift.rs`'s module doc;
 * `'module'` is Java's own (#269: the `module` declaration of
 * `module-info.java`), which ALSO reuses `'header'` / `'class'` (a class,
 * enum or record head) / `'interface'` (also `@interface`) / `'method'`
 * (also constructors) — see `crates/lang/src/java.rs`'s module doc;
 * `'delegate'` / `'property'` are C#'s own (#335: a `delegate` declaration; a
 * property or `event` with a body), which ALSO reuses `'header'` / `'class'`
 * (a class or record head) / `'struct'` (also `record struct`) /
 * `'interface'` / `'enum'` / `'method'` (also constructors, operators and
 * indexers) / `'stmt'` (the top-level statements as one unit) — see
 * `crates/lang/src/csharp.rs`'s module doc; `'assign'` is Python's own
 * (#333: a top-level assignment to an attribute or a subscript, `Foo.bar =
 * ...`), which ALSO reuses `'header'` / `'func'` / `'class'` (a class head) /
 * `'method'` / `'var'` / `'type'` (a `type X = ...` statement) / `'stmt'` —
 * see `crates/lang/src/python.rs`'s module doc; `'union'` / `'define'` are
 * C++'s own (#334: a `union` head; a `#define` after the first unit), which
 * ALSO reuses `'header'` / `'func'` (a definition or a prototype) /
 * `'method'` / `'class'` / `'struct'` (heads) / `'enum'` / `'type'` (`using X =`,
 * `typedef`, `concept`) / `'var'` / `'macro'` (a function-shaped macro such as
 * gtest's `TEST(A, B) { }`, or doctest's `TEST_CASE("x") { }`) / `'stmt'` (a
 * top-level macro call, `static_assert`) — see `crates/lang/src/cpp.rs`'s
 * module doc; Perl (#423) reuses `'header'` / `'func'` (a `sub` or `method`) / `'class'` (a
 * `package` or `class` head) / `'var'` / `'assign'` / `'stmt'` — see `crates/lang/src/perl.rs`'s module doc. */
export type DeclKind =
  | 'header'
  | 'func'
  | 'method'
  | 'type'
  | 'const'
  | 'var'
  | 'section'
  | 'class'
  | 'interface'
  | 'enum'
  | 'namespace'
  | 'stmt'
  | 'struct'
  | 'trait'
  | 'impl'
  | 'macro'
  | 'mod'
  | 'use'
  | 'protocol'
  | 'extension'
  | 'actor'
  | 'module'
  | 'delegate'
  | 'property'
  | 'assign'
  | 'union'
  | 'define';

/** `core::decls::DeclStatus`, a plain snake_case string enum. */
export type DeclStatus = 'added' | 'deleted' | 'modified' | 'unchanged';

/**
 * `core::decls::DeclsUnavailable`, a plain snake_case string enum: why
 * `decls`/`decls_unavailable` is `null` even though the file would
 * otherwise show declarations (never set for a `binary`/`too_large` file,
 * which is never parsed in the first place).
 */
export type DeclsUnavailable = 'unsupported' | 'parse_error';

/**
 * `core::decls::Range`: a half-open range of `FileDiff.rows` indices.
 * Named `RowRange` here (not `Range`, its Rust name) to avoid shadowing
 * the DOM's own global `Range` type.
 */
export interface RowRange {
  start: number;
  end: number;
}

/**
 * `serpiff_lang::NameSpan` (re-exported as `core::decls::NameSpan` via
 * `DeclEntry`/`DeclRef`): the exact span of a declaration's own *name* —
 * one line, a half-open range of char indices within it. M3 段階 4: needed
 * to ask a language server's `callHierarchy` about a specific declaration,
 * since `prepareCallHierarchy` only answers over a declaration's own name,
 * never its body.
 */
export interface NameSpan {
  /** 1-based, matching `DeclEntry.segments`/`DeclRef.start_line`. */
  line: number;
  /** 0-based, inclusive. */
  start_char: number;
  /** 0-based, exclusive. */
  end_char: number;
}

/**
 * `core::decls::DeclEntry`: one declaration's place in a file's diff, as
 * shown in the diff view.
 */
export interface DeclEntry {
  key: string;
  kind: DeclKind;
  name: string;
  status: DeclStatus;
  segments: RowRange[];
  viewed: boolean;
  collapsed: boolean;
  changed_since_viewed: boolean;
  /** Whether `GET /api/sessions/{id}/since-viewed/{*path}` has something to
   * show for this unit (docs/design.md §6 "前回 Viewed 時点との差分", Issue
   * #113): `changed_since_viewed` with a saved `viewed_text`, and the unit
   * is still present on HEAD (`added`/`modified` — `deleted` is never
   * `since_viewed`). The web treats this as "worth trying the toggle for",
   * not a guarantee the fetched response actually contains this key (see
   * `api/queries.ts`'s `useSinceViewedDiff`) — a failed fetch, or a UTF-8/
   * range guard on the server side, falls back to the base diff with no
   * toggle regardless of this flag. */
  since_viewed: boolean;
  /** The HEAD-side declaration's own name span — `null` for a `deleted`
   * unit (no head-side decl to take one from) or the header/an empty
   * grouped declaration. The Calls tab queries the language server at
   * `(path, name_span.line, name_span.start_char)`. */
  name_span: NameSpan | null;
  /** A Go `method`'s receiver type as written (`*Server`, `Server`,
   * `*Stack[T]`, `Map[K, V]`; docs/design.md §4, Issue #1036); a `deleted`
   * unit carries the base side's. Absent for every other kind and language.
   * `declLabel` reads it to show `func (*Server).Handle`; `name`/`key` stay
   * `Server.Handle`. */
  receiver?: string;
}

/**
 * `core::session::DeclSummary`: one declaration's summary, as shown in the
 * file list/tree (no `segments` — there's no diff view to scroll to there).
 */
export interface DeclSummary {
  key: string;
  kind: DeclKind;
  name: string;
  status: DeclStatus;
  viewed: boolean;
  changed_since_viewed: boolean;
  /** See `DeclEntry.since_viewed`'s own doc — same rule, this shape's
   * counterpart (Issue #113). */
  since_viewed: boolean;
  /** See `DeclEntry.receiver`'s own doc. */
  receiver?: string;
}

/**
 * `core::store::DeclState`: one declaration's persisted review state.
 * `viewed_text` is never sent to the client (`#[serde(skip)]` on the Rust
 * side), so it has no field here at all.
 */
export interface DeclState {
  path: string;
  key: string;
  viewed: boolean;
  collapsed: boolean;
  viewed_hash: string | null;
  changed_since_viewed: boolean;
}

/**
 * `core::session::DeclStateResponse`: `DeclState` flattened
 * (`#[serde(flatten)]` on the Rust side) together with `since_viewed`
 * (Issue #113) — what `PUT /api/sessions/:id/state/*path` actually sends
 * for each declaration (`FileStateResponse.decls`), not a bare `DeclState[]`
 * — see `DeclEntry.since_viewed`'s own doc for the shared rule.
 */
export type DeclStateResponse = DeclState & { since_viewed: boolean };

// -- session.rs / diff.rs (#108, "差分で画像ファイルを画像として表示する") --------
//
// `ImageInfo` mirrors the server's own type of the same name: non-null on
// `FileEntry.image`/`FileDiff.image` iff the path has a recognized image
// extension (png/jpg/jpeg/gif/webp/svg/avif/ico/bmp), `null` for every
// other file — the one signal that gates `ImageDiff` rendering client-side
// (a raster image is also always `FileDiff.binary: true`, but SVG is
// ordinary text and only `image` tells the two apart).

/**
 * Per-side byte sizes for an image file. A `null` `*_bytes` field (not the
 * whole `ImageInfo`) means the path doesn't exist on that side: an added
 * file has `base_bytes: null`, a deleted one has `head_bytes: null`.
 */
export interface ImageInfo {
  base_bytes: number | null;
  head_bytes: number | null;
  /**
   * True if either present side's blob exceeds the server's own image size
   * cap — `GET /blob/{side}/{*path}` (see `blobUrl` in `api/client.ts`)
   * answers `413` for that side, and the diff pane shows a status line
   * instead of `ImageDiff` (`FileDiffSection.tsx`).
   *
   * A SEPARATE cap from `FileEntry.too_large`/`FileDiff.too_large` (the
   * line/byte diff cap, checked before the binary check — see that field's
   * own doc): a raster image is always `binary`, so its line diff is
   * already empty regardless of this flag; an SVG can be small enough to
   * diff as text (this `false`) while comfortably under the ordinary cap,
   * or vice versa (`too_large` here while `FileDiff.too_large` is `false`
   * — its raw SVG markup diffs fine as text even though the file itself is
   * too big to hand to the browser as an image).
   */
  too_large: boolean;
  /**
   * True when either present side's blob is a Git LFS pointer rather than
   * the real image content (docs/design.md §2 "画像" LFS section) —
   * `base_bytes`/`head_bytes`/`too_large` above already reflect the
   * pointer's own `size` field (the real object's byte length), not the
   * tiny pointer text. `GET /blob/{side}/{*path}` resolves the real bytes
   * server-side when it can (a local Git LFS store, serpiff's own cache,
   * or — for a `pull_request` session — GitHub's LFS batch API) and
   * otherwise answers `404` with `code: "lfs_object_unavailable"`
   * (`ApiError`'s JSON body) — that `code` is informational for a direct
   * API client only; the web itself never reads it (review m2). `<img>`'s
   * own `onerror` carries no HTTP status/body, so `ImageDiff`/
   * `FileDiffSection.tsx` fall back to the pointer blobs' own text diff
   * (`FileDiff.rows`, a real diff here, unlike a non-LFS raster image's
   * always-empty ones) on ANY load failure of a side this flag is set
   * for — a transient network hiccup looks identical to a real 404 from
   * there, so the fallback's own note offers a Retry rather than treating
   * itself as final.
   */
  lfs: boolean;
}

/** Which side of a diff `blobUrl` (`api/client.ts`) fetches raw image bytes
 * for — the server's own `{side}` path segment on `GET
 * /api/sessions/{id}/blob/{side}/{*path}`. NOT `DiffSide`'s `left`/`right`
 * (a review comment's side, unrelated to this route) — kept as its own
 * type so the two can never be confused at a call site. */
export type BlobSide = 'base' | 'head';

export interface FileEntry {
  path: string;
  kind: ChangeKind;
  /** A `Modified` diff row counts as both added and removed. */
  added: number;
  removed: number;
  /** Number of `whitespace` diff rows — see `FileDiff.whitespace`'s own
   * doc (docs/design.md §2 "インデントだけの変更", Issue #162). Declared
   * optional, same reason as `decls`/`image` below. */
  whitespace?: number;
  viewed: boolean;
  collapsed: boolean;
  changed_since_viewed: boolean;
  /** Issue #1510 (docs/design.md §6 "宣言単位を持たないファイルの前回 Viewed 時点との差分"):
   * a file without declaration units (`decls` is null) that has a "since last viewed" diff:
   * `changed_since_viewed`, its Viewed-time text recorded, and not deleted / binary / too large /
   * an image / auto-viewed. Always false in a commit's file list. */
  since_viewed: boolean;
  /** Issues #305 / #320 (docs/design.md §23): a generated file. The
   * `linguist-generated` attribute in `.gitattributes` decides when it is
   * specified (set, or any value but `false`, is generated; unset or
   * `false` is not), for any kind of file; otherwise Linguist's other
   * rules decide (lock files, minified files, generated-code headers and
   * so on, docs/design.md §23). Drives the
   * `generated` mark and the default fold. */
  generated: boolean;
  /** Issue #821 (docs/design.md §40): the path matches one of the
   * repository's saved Viewed patterns. Drives the Suggestions run
   * dialog's "up to N files" only. A commit's file list
   * (`/commits/{sha}/files`) carries it too but is cached by SHA and is
   * not refetched when the patterns are saved. */
  viewed_pattern: boolean;
  /** Issue #305: `viewed` is only so because the "Mark generated files as
   * viewed" setting is on and the reader never touched this file's Viewed
   * (docs/design.md §23). The server already reports `viewed = true`,
   * every declaration viewed and `changed_since_viewed = false` then; this
   * flag only drives the `auto` mark. */
  auto_viewed: boolean;
  /** True if the diff was skipped server-side for exceeding the configured
   * size caps (`max_diff_lines`/`max_diff_bytes`). `added`/`removed` are
   * both 0 in that case. */
  too_large: boolean;
  /**
   * Per-declaration summary, for a file whose language has declaration
   * units (docs/design.md §4: Go, Markdown, TypeScript/TSX) and parsed
   * cleanly; `null` for a language without declaration support, a parse
   * error, or a `binary`/`too_large` file.
   *
   * Declared optional (`?`), not just nullable, so that existing code
   * building a `FileEntry` object (e.g. test fixtures) without this M2
   * field still type-checks — the real API always sends it.
   */
  decls?: DeclSummary[] | null;
  /**
   * #108: `ImageInfo` when `path` has a recognized image extension, `null`
   * otherwise — drives `FileHeader`/`FileTree`'s byte-size counts (in
   * place of `added`/`removed`, meaningless for an image) without waiting
   * on this file's full diff to be fetched.
   *
   * Declared optional (`?`), same reason as `decls` above: existing code
   * building a `FileEntry` object (test fixtures in particular) without
   * this field still type-checks — the real API always sends it.
   */
  image?: ImageInfo | null;
  /**
   * Issue #161 stage 3 (docs/design.md §21 "コンポーネントとペアの story"): the
   * Storybook story file this entry's `Stories` toggle should open — this
   * file's OWN path if it's itself a story file, or its paired story's path
   * if it's a component with one. A paired story found on the base side
   * that this diff renames to another story file is named by its NEW path
   * (docs/design.md §21, Issue #599). Absent (not `null`) for anything else,
   * i.e. most files — `FileHeader`'s toggle only shows when this is set.
   */
  stories_path?: string;
}

/** `RefreshOutcome`, internally tagged. `updated` also comes with `old_head === new_head` when only the
 * merge-base changed (the base branch moved, docs/design.md §1 "base の tip の追従"). */
export type RefreshOutcome =
  | { type: 'unchanged' }
  | { type: 'updated'; old_head: Sha; new_head: Sha };

/** `preparing`: a slot is being assigned (§42; `worktree_path` is empty). `unassigned`: no slot and
 * no assignment running (`worktree_path` is empty). Neither is `missing`. */
export type WorktreeStatus = 'ok' | 'stale' | 'missing' | 'preparing' | 'unassigned';

/** `SessionInfo.setup.status` (docs/design.md §39「状態とログ」). */
export type SetupScriptStatus = 'running' | 'succeeded' | 'failed' | 'canceled';

/** Why a `failed` setup run failed when there is no exit code to say it: `timeout` (10 minutes),
 * `interrupted` (the server stopped or restarted while it ran), `spawn` (the shell could not be
 * started or waited for), `signal` (killed by a signal; `exit_code` is `null`). */
export type SetupScriptFailReason = 'timeout' | 'interrupted' | 'spawn' | 'signal';

/** `SessionInfo.setup`: the state of the last (or the running) setup script run of a session
 * (docs/design.md §39), part of `SessionInfo`, `GET .../setup/log`, `POST .../setup/run` and
 * `.../setup/cancel`. */
export interface SetupScriptRun {
  status: SetupScriptStatus;
  /** The exit code of a finished run; `null` while running, when canceled, or when it died to a signal. */
  exit_code: number | null;
  /** Only for a `failed` run. */
  reason: SetupScriptFailReason | null;
  /** RFC 3339; `null` while running. */
  finished_at: string | null;
}

/** `GET /api/sessions/{id}/setup/log`: the last 256 KiB of the log and the state. */
export interface SetupScriptLog {
  setup: SetupScriptRun | null;
  log: string;
  /** The log is longer than what `log` holds (its beginning was cut). */
  truncated: boolean;
}

/** `POST .../setup/run` (202) and `.../setup/cancel` (200). */
export interface SetupScriptResponse {
  setup: SetupScriptRun | null;
}

/** `core::model::WorktreeUpdateSkipped`: why a refresh left a managed
 * worktree where it was (docs/design.md §27). */
export type WorktreeUpdateSkipped = 'dirty' | 'head_moved';

/** `core::session::WorktreeHeadRelation` (docs/design.md §1, Issue #1192): where a stale worktree's
 * HEAD is relative to `head_sha`. */
export type WorktreeHeadRelation = 'ahead' | 'behind' | 'diverged';

/** `core::session::WorktreeHead`: the stale worktree's HEAD and its relation to `head_sha`. */
export interface WorktreeHead {
  sha: Sha;
  relation: WorktreeHeadRelation;
}

/** `core::model::GithubSyncState`, a plain snake_case string enum — see
 * docs/design.md §16 "GitHub 連携". */
export type GithubSyncState = 'import' | 'pending' | 'clean';

/**
 * `core::session::GithubSync`: a session's GitHub Viewed-sync status, part
 * of `SessionInfo`. `enabled` is `false` for a `local_branch` session, or
 * when `github_viewed_sync` is off in config — in which case `state`/
 * `error` are always `'clean'`/`null` regardless of what's actually stored.
 */
export interface GithubSync {
  enabled: boolean;
  state: GithubSyncState;
  /** The last sync run's failure message, or `null` if it succeeded, none
   * has run yet, or `enabled` is `false`. */
  error: string | null;
}

/**
 * `core::session::PrCandidate`: an open PR found for a `local_branch`
 * session's branch (docs/design.md §1 "ブランチセッションの PR への昇格").
 * `existing_session_id` is a `pull_request` session of the same repository
 * already tracking that PR, if any — switching is then refused (409).
 */
export interface PrCandidate {
  number: number;
  title: string;
  existing_session_id: SessionId | null;
}

/**
 * `SessionInfo`: `SessionRecord` flattened together with `worktree_status`
 * (`#[serde(flatten)]` on the Rust side means the wire JSON is one flat
 * object, not `{ record: {...}, worktree_status: ... }`), plus
 * `github_sync` and `pr_candidate` (`null` for a `pull_request` session, when
 * no PR was found, or when "Keep as branch" was chosen for that PR number).
 */
export type SessionInfo = SessionRecord & {
  worktree_status: WorktreeStatus;
  /** Why the last refresh did not move this managed worktree to `head_sha`;
   * `null` when it follows (always for an external worktree). */
  worktree_update_skipped: WorktreeUpdateSkipped | null;
  /** The worktree's HEAD and its relation to `head_sha` (Issue #1192); non-`null` only while
   * `worktree_status` is `stale`. Absent from an older server's response. */
  worktree_head?: WorktreeHead | null;
  /** The last failed worktree assignment (docs/design.md §42); absent when there is none. */
  worktree_error?: string;
  /** Why the poller or a manual Refresh could not follow the PR's head
   * (docs/design.md §1 "巡回の失敗の通知"); `null` when the last attempt
   * succeeded. A `SessionRecord` field on the server (the list carries it
   * too), but the web reads it only from `SessionInfo`. */
  poll_error: string | null;
  github_sync: GithubSync;
  pr_candidate: PrCandidate | null;
  /** Whether the poller keeps this session up to date: false when the server
   * does not poll (`poll_interval_secs = 0`) or the PR is merged
   * (docs/design.md §38). */
  auto_update: boolean;
  /** RFC 3339 time of the last poll or manual refresh that finished without a
   * failure; `null` until the first one after the server started. This is the value at the
   * time of the GET: the SSE `polled` event does not rewrite it but goes to the app store's
   * `polledAt`, and the footer shows the newer of the two. */
  polled_at: string | null;
  /** The session was created with its repo's `viewed_patterns_auto` on and has not run the
   * patterns yet (docs/design.md §40 「作成時の自動実行」); the web runs them when it opens the
   * session, then `pending/clear`s. */
  viewed_patterns_pending: boolean;
};

/** `GET /api/sessions/{id}/worktree-dirty` (docs/design.md §27): a managed
 * worktree that exists has uncommitted changes (untracked files included);
 * `false` for an external worktree. For the delete confirmation. */
export interface WorktreeDirty {
  dirty: boolean;
}

// -- github.rs / server/routes/review.rs (M4 段階 2, docs/design.md §16
// "レビュー送信") --------------------------------------------------------

/** `github::ReviewDecision`, a plain snake_case string enum — a review's
 * state, either the reviewer's own latest review (`ReviewInfo.latest.state`)
 * or a just-submitted one (`SubmittedReview.state`). */
export type ReviewDecision = 'approved' | 'changes_requested' | 'commented' | 'pending' | 'dismissed';

/** `github::ReviewEvent`, a plain snake_case string enum — what kind of
 * review `POST /api/sessions/{id}/review` submits. */
export type ReviewEvent = 'approve' | 'request_changes' | 'comment';

/** What Party Snake can play: a review's kind, or `merge` (Issue #433: the
 * `approve-confetti` picture with the caption `Merged`). Not a review event,
 * so it never goes to the server. */
export type PartySnakeEvent = ReviewEvent | 'merge';

/** The reviewer's own latest review on the pull request, part of
 * `ReviewInfo`. */
export interface LatestReviewInfo {
  state: ReviewDecision;
  /** `null` if GitHub didn't report the commit it was made against (a
   * force-pushed-away commit, in GitHub's own experience). */
  commit_sha: Sha | null;
}

/** The reviewer's own pending review on the pull request, if any — GitHub
 * allows at most one per user per PR; its own node id never reaches the
 * wire (server-side only). */
export interface PendingReviewInfo {
  comment_count: number;
}

/**
 * Response of `GET /api/sessions/{id}/review` (`server::routes::review::ReviewInfo`)
 * — read fresh from GitHub every time (never cached server-side).
 */
export interface ReviewInfo {
  /** GitHub's current head for the pull request — not necessarily the
   * session's own tracked `head_sha` (see `head_matches`). */
  head_sha: Sha;
  /** Whether GitHub's `head_sha` above matches the session's own tracked
   * head. `false` means the PR has moved since this session last
   * refreshed: Submit is disabled, and `POST` refuses with 409 regardless. */
  head_matches: boolean;
  /** The pull request author's GitHub login. */
  author: string;
  /** The token's own GitHub login. */
  viewer: string;
  /** `author === viewer` — GitHub refuses to let a PR's own author approve
   * or request changes on it; Approve/Request changes are disabled and
   * Comment is the default kind when this is true. */
  own_pull_request: boolean;
  latest: LatestReviewInfo | null;
  pending: PendingReviewInfo | null;
}

/** Body of `POST /api/sessions/{id}/review`. */
export interface SubmitReviewBody {
  event: ReviewEvent;
  body: string;
}

/** Response of `POST /api/sessions/{id}/review`. */
export interface SubmittedReview {
  state: ReviewDecision;
  url: string;
}

// -- server/routes/merge.rs (Issue #433, docs/design.md §16 「マージと close」) --

/** `github::PrState`. */
export type PrState = 'open' | 'closed' | 'merged';

/** `github::MergeMethod`. */
export type MergeMethod = 'merge' | 'squash' | 'rebase';

/** A merge commit's default title and body (`viewerMergeHeadlineText` /
 * `viewerMergeBodyText`). */
export interface MergeMessage {
  title: string;
  body: string;
}

/** One open pull request below this one in its stack (`MergeInfo.stack.below`). */
export interface MergeStackBelow {
  number: number;
  title: string;
  is_draft: boolean;
  head_sha: Sha;
}

/** The stack a pull request is in (Issue #877, docs/design.md §16 「stack の PR と非同期のマージ」).
 * `number` is the stack's own number, not a pull request's. `below` is the open
 * pull requests under this one, the one right below first. */
export interface MergeStack {
  number: number;
  position: number;
  size: number;
  below: MergeStackBelow[];
}

/** Response of `GET /api/sessions/{id}/merge` and of the four writes
 * (`server::routes::merge::MergeInfo`): the merge box as GitHub reports it. */
export interface MergeInfo {
  state: PrState;
  is_draft: boolean;
  /** `MERGEABLE` / `CONFLICTING` / `UNKNOWN`. */
  mergeable: string | null;
  /** `CLEAN` / `DIRTY` / `BEHIND` / `BLOCKED` / `UNSTABLE` / `HAS_HOOKS` / `UNKNOWN`. */
  merge_state_status: string | null;
  review_decision: string | null;
  /** `SUCCESS` / `FAILURE` / `PENDING` / `ERROR` / `EXPECTED`. */
  checks_state: string | null;
  /** The pull request's head as the session knows it (`branch_pr.head_sha` for a branch session) —
   * what a merge pins as `sha` of the asynchronous merge. */
  head_sha: Sha;
  /** Whether GitHub's current head equals `head_sha`. */
  head_matches: boolean;
  /** A branch session whose own head (the worktree branch's tip) differs from the PR's head
   * (docs/design.md §68); always `false` for a `pull_request` session. */
  local_head_differs: boolean;
  /** The PR's base branch name (`baseRefName`). */
  base_ref_name: string;
  /** `viewerCanUpdate`: whether the draft ⇄ ready switch is offered. */
  can_update: boolean;
  methods: MergeMethod[];
  default_method: MergeMethod | null;
  messages: { merge: MergeMessage; squash: MergeMessage };
  delete_branch_on_merge: boolean;
  can_merge: boolean;
  can_close: boolean;
  can_reopen: boolean;
  can_delete_branch: boolean;
  head_branch: string | null;
  merge_queue: boolean;
  merge_commit_sha: string | null;
  /** `null` when the pull request is not in a stack. */
  stack: MergeStack | null;
}

/** Body of `POST /api/sessions/{id}/merge` (a rebase sends no title/body). */
export interface MergeBody {
  method: MergeMethod;
  /** The head the dialog showed (`MergeInfo.head_sha`); a moved head is 409 `head_moved`. */
  head_sha: Sha;
  title?: string;
  body?: string;
}

// -- github.rs / server/routes/comments.rs (M4 段階 3a, docs/design.md §16
// "行コメント") ------------------------------------------------------------

/** `github::DiffSide` — which side of a diff a line comment (or the line
 * it's anchored to) belongs to. `right` covers added/context/modified
 * lines; `left` covers removed/modified lines (never a context line — see
 * `lib/comments.ts`, stage 3b). */
export type DiffSide = 'left' | 'right';

/**
 * `github::PendingComment` — one line comment in the reviewer's own
 * pending review, as served by `GET`/`POST`/`PATCH /api/sessions/{id}/comments`.
 *
 * `id` is GitHub's own GraphQL node id (`PRRC_…`) — the one deliberate
 * exception to "no node ids on the wire" the rest of this API follows: a
 * client has to name a specific comment to edit or delete it. Treated as an
 * opaque string; never parsed or constructed here.
 */
export interface LinePendingComment {
  id: string;
  path: string;
  /** `'line'` — a comment on a diff line (docs/design.md §16 "ファイル単位のコメント"). */
  subject: 'line';
  side: DiffSide;
  /** The line this comment is anchored to in the CURRENT head, as GitHub
   * has repositioned it while the PR moved. `null` exactly when `outdated`
   * and `side === 'right'` (a RIGHT-side line no longer in the current
   * diff at all — a LEFT-side line keeps its `line` even once outdated,
   * since the base side never moves). */
  line: number | null;
  /** The first line of a multi-line comment's range, or `null` for a
   * single-line one. */
  start_line: number | null;
  /** The line this comment was originally anchored to when created — stays
   * put even once `line` goes stale/`null` (an outdated comment's UI can
   * still say "was L7"). */
  original_line: number;
  /** Whether a later push moved the commented range out of the diff
   * entirely. */
  outdated: boolean;
  /** Whether this is a reply to an existing thread (started by someone
   * else, or by a prior comment of the reviewer's own) rather than a
   * thread this pending review itself opened — shown the same as any
   * other comment, inline at its `line`. */
  reply: boolean;
  body: string;
}

/** A pending comment on the file as a whole (GitHub's `subjectType: FILE`,
 * "Comment on this file", Issue #801): no position at all — `side` / `line`
 * / `start_line` / `original_line` are all `null`. Everything that places a
 * comment on a row takes {@link LinePendingComment} only. */
export interface FilePendingComment {
  id: string;
  path: string;
  subject: 'file';
  side: null;
  line: null;
  start_line: null;
  original_line: null;
  outdated: boolean;
  reply: boolean;
  body: string;
}

/** `github::PendingComment`, told apart by `subject`. */
export type PendingComment = LinePendingComment | FilePendingComment;

/** `github::PendingComment`'s wire shape for `POST`/`PATCH /comments` —
 * `PendingComment` plus `body_rendered` (`body` via `markdown::render_comment`, M4
 * "Markdown" k1, docs/design.md §19), added 2026-09-22 (review fix c1) so
 * `useUpdateComment` (`api/queries.ts`) can patch a cached `ThreadComment`'s
 * `body_rendered` alongside `body` when the viewer edits their own comment —
 * without this, `ThreadCard` kept showing the comment's OLD rendered body
 * until the next `GET /threads` refetch. `GET /comments`'s own
 * `CommentsInfo.comments` is UNCHANGED (still plain `PendingComment[]`, no
 * `body_rendered`) — that route is unused by the web since stage 4b (see
 * `getComments`'s own doc in `api/client.ts`), so it wasn't worth widening. */
export type PendingCommentResponse = PendingComment & {
  body_rendered: RenderedMarkdown;
};

/** Response of `GET /api/sessions/{id}/comments` — read fresh from GitHub
 * every time (never cached server-side). */
export interface CommentsInfo {
  /** GitHub's current head for the pull request — not necessarily the
   * session's own tracked `head_sha` (see `head_matches`). */
  head_sha: Sha;
  /** Whether GitHub's `head_sha` above matches the session's own tracked
   * head. `false` means every comment is shown outside the diff rather
   * than inline (stage 3b). */
  head_matches: boolean;
  comments: PendingComment[];
}

/** Body of `POST /api/sessions/{id}/comments` for a line comment
 * (`subject` omitted = `'line'`, the server's default). */
export interface AddLineCommentBody {
  path: string;
  subject?: 'line';
  side: DiffSide;
  line: number;
  /** The first line of a multi-line comment's range, on the SAME `side` as
   * `line` — omit/`undefined` for a single-line comment. Must be `< line`
   * (a 400 otherwise); GitHub decides whether the whole range is
   * acceptable (a 422 otherwise) — see `github::Thread`'s own doc
   * (M4 段階 4, docs/design.md §16 "スレッド"). */
  start_line?: number;
  body: string;
}

/** Body of `POST /api/sessions/{id}/comments` for a file comment
 * ("Comment on this file", Issue #801): it must NOT carry `side` / `line` /
 * `start_line` (a 400). */
export interface AddFileCommentBody {
  path: string;
  subject: 'file';
  body: string;
}

export type AddCommentBody = AddLineCommentBody | AddFileCommentBody;

/** Body of `PATCH /api/sessions/{id}/comments/{comment_id}`. */
export interface UpdateCommentBody {
  body: string;
}

// -- core::markdown / server/routes/{comments.rs,hover_doc.rs} (M4
// "Markdown" k1, docs/design.md §19 "Markdown") --------------------------

/**
 * `serpiff_core::markdown::Segment`, internally tagged
 * (`#[serde(tag = "type")]`): `{"type": "html", "html": "..."}` (sanitized
 * — see `Markdown.tsx`'s own doc on the trust boundary) or
 * `{"type": "code", "lang": "go" | null, "text": "...", "start_line": N,
 * "end_line": N}` (raw/unescaped — `Markdown.tsx` tokenizes it with Shiki,
 * same as every other code view). `start_line`/`end_line` (1-based,
 * inclusive, comrak's own `sourcepos`) are for k3 — nothing in k1 reads
 * them yet.
 */
export type MarkdownSegment =
  | { type: 'html'; html: string }
  | { type: 'code'; lang: string | null; text: string; start_line: number; end_line: number };

/** `serpiff_core::markdown::Rendered`: a Markdown document, pre-split into
 * `MarkdownSegment`s by the server — `components/Markdown/Markdown.tsx`'s
 * own prop. */
export interface RenderedMarkdown {
  segments: MarkdownSegment[];
}

// -- core::rendered_diff / server/routes/sessions.rs (M4 "Markdown" k3, #37,
// docs/design.md §19 "レンダー差分") -----------------------------------------

/**
 * `core::markdown::Unit` (k3 stage b, #37, docs/design.md §19 "レンダー差分"):
 * one comment-attachable range within a `RenderedBlock`, 1-based inclusive,
 * same line space as the owning block's own `start_line`/`end_line`. A
 * paragraph/heading/blockquote/etc. block has exactly one (the whole
 * block); a list has one per item at any depth (a parent's range contains
 * its children's — `lib/renderedComments.ts`'s `findRenderedUnit` picks the
 * innermost one a line falls into); a table has one per row (header
 * included, the delimiter row excluded); a code block has one per content
 * line, in `text.split('\n')` order starting at `first_line`.
 */
export interface RenderedUnit {
  start_line: number;
  end_line: number;
}

/**
 * `core::markdown::Block`, internally tagged (`#[serde(tag = "type")]`) —
 * one top-level Markdown node, same shape as `MarkdownSegment` above
 * (`html`/`code`) PLUS its own 1-based inclusive `start_line`/`end_line`
 * (comrak's `sourcepos`), which `RenderedRow` needs to pair a base block
 * against a head one. Unlike `MarkdownSegment`, never merges two nodes
 * into one — `render_blocks` (k3's entry point) keeps every top-level node
 * as its own `Block`. `units` (k3 stage b, #37) is the block's own
 * comment-attachable ranges — see `RenderedUnit`'s own doc. `Code` also
 * carries `first_line` (the file line of `text`'s first content line —
 * `start_line + 1` for a fenced block, `start_line` for an indented one,
 * since a fenced block's `start_line` is the opening fence's own line).
 */
export type RenderedBlock =
  | { type: 'html'; html: string; start_line: number; end_line: number; units: RenderedUnit[] }
  | {
      type: 'code';
      lang: string | null;
      text: string;
      start_line: number;
      end_line: number;
      first_line: number;
      units: RenderedUnit[];
    };

/** `core::rendered_diff::RenderedRowStatus`, a plain snake_case string
 * enum. `added`/`removed` on `RenderedRow` carry the actual line counts —
 * this only says which of the four buckets the row falls in. */
export type RenderedRowStatus = 'unchanged' | 'added' | 'removed' | 'modified';

/**
 * `core::rendered_diff::RenderedRow`: one row of the rendered split diff —
 * a base-side block, a head-side block, or both (never neither).
 * `added`/`removed` are LINE counts within that row's own block range(s),
 * not booleans, so the UI can show an A badge and a D badge on the SAME
 * row (Issue #37's design comment: "A と D が両方あるブロックは両方の
 * アイコンを出す（M にまとめない）") instead of collapsing them into one
 * `modified` glyph the way `DeclStatusBadge` does for `DeclStatus`.
 */
export interface RenderedRow {
  base: RenderedBlock | null;
  head: RenderedBlock | null;
  status: RenderedRowStatus;
  added: number;
  removed: number;
}

/** Response of `GET /api/sessions/{id}/rendered/{*path}`
 * (`core::session::RenderedDiffResponse`). */
export interface RenderedDiffResponse {
  rows: RenderedRow[];
}

// -- github.rs / server/routes/comments.rs (M4 段階 4, docs/design.md §16
// "スレッド") ---------------------------------------------------------------

/** `github::ThreadAuthor` — one `ThreadComment`'s author. A deleted GitHub
 * account becomes the login `"ghost"` with an empty `avatar_url` — the
 * same word GitHub's own web UI shows for a deleted account's comments
 * (not the same handling `ReviewInfo.author`/`viewer` use for a PR's own
 * deleted author, which is an empty string there instead). */
export interface ThreadAuthor {
  login: string;
  avatar_url: string;
  bot: boolean;
}

/**
 * `github::ThreadComment` — one comment within a `Thread`, either its
 * opening comment or a reply, in the order GitHub returns them
 * (chronological).
 *
 * `id` is GitHub's own GraphQL node id (`PRRC_…`) — same "no node ids on
 * the wire" exception `PendingComment.id` already is.
 */
export interface ThreadComment {
  id: string;
  author: ThreadAuthor;
  /** ISO 8601, exactly as GitHub reports it — never reformatted
   * server-side. */
  created_at: string;
  body: string;
  /** `body`, rendered server-side (`serpiff_core::markdown::render_comment`, M4
   * "Markdown" k1, docs/design.md §19) — what `ThreadCard.tsx`'s
   * `CommentBody` actually displays via `<Markdown>`. `body` itself stays
   * raw/unrendered alongside it: it's what `CommentEditor` loads into its
   * textarea to edit the viewer's OWN comment. */
  body_rendered: RenderedMarkdown;
  /** Whether this comment lives in the CURRENT user's own pending review —
   * editable/deletable by them (via the stage 3 `PATCH`/`DELETE /comments/{id}`
   * routes, which still work against a thread's pending comments), and
   * included in what a submitted review would publish. */
  pending: boolean;
  /** When the review holding this comment was submitted (ISO 8601, GitHub's
   * `publishedAt`); `null` for a pending comment. `created_at` is when the
   * draft was written, so the New mark compares this one (§16 "Threads 区画と
   * New の印"). */
  published_at: string | null;
  /** Node id (`PRR_…`) of the review this comment belongs to — the same value
   * as a Conversation review item's `id`, which is how threads are matched to
   * reviews (§16 "行コメントとスレッド"). null when GitHub reports no review. */
  review_id: string | null;
  /** The comment's own GitHub URL (`PullRequestReviewComment.url`); the Develop screen's Conversations links
   * to it where Review has "go to the diff" (§68). */
  url: string;
  /** `viewerDidAuthor` — whether the token's own user wrote this comment. */
  mine: boolean;
}

/**
 * `github::Thread` — one review thread on a pull request's Files changed:
 * published or pending, the reviewer's own or someone else's, resolved or
 * not. Replaces `PendingComment` as the primary shape `GET /api/sessions/{id}/threads`
 * serves; `GET /api/sessions/{id}/comments` (still used by stage 3b's web)
 * is unchanged.
 *
 * `id` is GitHub's own GraphQL node id (`PRRT_…`) — needed to reply to or
 * resolve/unresolve this thread.
 */
export interface LineThread {
  id: string;
  path: string;
  /** `'line'` — a thread on a diff line (docs/design.md §16 "ファイル単位のコメント"). */
  subject: 'line';
  side: DiffSide;
  /** The line this thread is anchored to in the CURRENT head, as GitHub has
   * repositioned it while the PR moved. `null` exactly when `outdated` and
   * `side === 'right'` — same rule as `PendingComment.line`. */
  line: number | null;
  /** The first line of a multi-line thread's range, or `null` for a
   * single-line one, OR for a mixed-side range (start and end on opposite
   * sides of the diff — a GitHub-Web-created shape serpiff never creates
   * itself). Read off the OPENING comment's own field server-side, not the
   * thread's — the thread's own `startLine` equals `line` even for a
   * single-line thread, which would make every thread look like a range. */
  start_line: number | null;
  /** The line this thread was originally anchored to when created — stays
   * put even once `line` goes stale/`null`. */
  original_line: number;
  /** Whether a later push moved the commented range out of the diff
   * entirely. The server sends every outdated thread, published ones
   * included; the web puts a purely published one (no pending comment of
   * the viewer's own) in the file's collapsed "Outdated" block
   * (`placeThreads`). */
  outdated: boolean;
  resolved: boolean;
  /** The login that resolved this thread, if `resolved`. */
  resolved_by: string | null;
  /** Whether the viewer can toggle this thread's resolved state at all
   * (`viewerCanResolve || viewerCanUnresolve`) — show a resolve/unresolve
   * button only when this is `true`. */
  can_resolve: boolean;
  /** Every comment in the thread, in chronological order (opening comment
   * first, then every reply). */
  comments: ThreadComment[];
}

/** A thread on the file as a whole (`subjectType: FILE`, Issue #801): no
 * position — `side` / `line` / `start_line` / `original_line` are all
 * `null`. `outdated` is true only when the file left the PR's diff. Shown in
 * the file's "File comments" section, never on a row. */
export interface FileThread extends Omit<LineThread, 'subject' | 'side' | 'line' | 'start_line' | 'original_line'> {
  subject: 'file';
  side: null;
  line: null;
  start_line: null;
  original_line: null;
}

/** `github::Thread`, told apart by `subject`. Everything that puts a thread
 * on a row, labels its line, or builds a suggestion takes {@link LineThread}. */
export type Thread = LineThread | FileThread;

/** Response of `GET /api/sessions/{id}/threads` — read fresh from GitHub
 * every time (never cached server-side). Unlike `CommentsInfo`, there is no
 * `head_matches` field: a thread's own `line`/`outdated` already say
 * everything the client needs to know about placing it against the CURRENT
 * diff — compare `head_sha` against `SessionInfo.head_sha` directly, the
 * same way stage 3b already does for `CommentsInfo.head_sha`. */
export interface ThreadsInfo {
  head_sha: Sha;
  /** When the viewer last SUBMITTED a review (ISO 8601, `viewerLatestReview.submittedAt`);
   * `null` if none yet. The border of the New mark (§16 "Threads 区画と New の印"). */
  last_review_at: string | null;
  threads: Thread[];
  /** The configured `poll_interval_secs` (0 = no polling). Added by the route, not by core's
   * types: only the refetch of other people's comments uses it (§16 "他人のコメントの自動取得"). */
  poll_interval_secs: number;
}

/** Body of `POST /api/sessions/{id}/threads/{thread_id}/replies`. */
export interface ReplyBody {
  body: string;
}

/** Body of `PUT /api/sessions/{id}/threads/{thread_id}/resolved`. */
export interface SetResolvedBody {
  resolved: boolean;
}

/** Response of `PUT /api/sessions/{id}/threads/{thread_id}/resolved`. */
export interface ThreadResolution {
  resolved: boolean;
  resolved_by: string | null;
}

// -- github.rs / server/routes/comments.rs (M4 段階 5, #41, docs/design.md
// §16 "Conversation") -------------------------------------------------------

/** `github::ConversationReviewState` — restricted to the four states
 * `assemble_conversation` ever KEEPS; `PENDING` is dropped server-side
 * before this could ever be seen. */
export type ConversationReviewState = 'approved' | 'changes_requested' | 'commented' | 'dismissed';

/**
 * `github::ConversationItem`, tagged by `type` — either a submitted review
 * or a Conversation-tab (issue) comment, in the time order
 * `assemble_conversation` sorted them into (a review by `submitted_at`, a
 * comment by `created_at`, ties broken by id).
 *
 * `id` is GitHub's own GraphQL node id (`PRR_…`/`IC_…`) — same "no node ids
 * on the wire" exception `ThreadComment.id` already is.
 */
export type ConversationItem =
  | {
      type: 'review';
      id: string;
      state: ConversationReviewState;
      author: ThreadAuthor;
      /** ISO 8601, exactly as GitHub reports it (`submittedAt`) — never
       * reformatted server-side. */
      submitted_at: string;
      body: string;
      /** `body`, rendered server-side (`serpiff_core::markdown::render_comment`) —
       * same convention as `ThreadComment.body_rendered`. */
      body_rendered: RenderedMarkdown;
      /** `viewerDidAuthor` — whether the token's own user wrote this review. */
      mine: boolean;
    }
  | {
      type: 'comment';
      id: string;
      author: ThreadAuthor;
      created_at: string;
      body: string;
      body_rendered: RenderedMarkdown;
      mine: boolean;
    };

/** The `'comment'` branch of `ConversationItem` — what
 * `POST /api/sessions/{id}/conversation/comments` always returns (it never
 * creates a review), narrowed so callers don't have to match on `type`
 * themselves just to read the new comment back. */
export type ConversationCommentItem = Extract<ConversationItem, { type: 'comment' }>;

/** The PR's own description, as returned by `GET /api/sessions/{id}/conversation`. */
export interface ConversationDescription {
  author: ThreadAuthor;
  created_at: string;
  body: string;
  body_rendered: RenderedMarkdown;
}

/** Response of `GET /api/sessions/{id}/conversation` — read fresh from
 * GitHub every time (never cached server-side), same as `ThreadsInfo`. */
export interface ConversationInfo {
  description: ConversationDescription;
  items: ConversationItem[];
  /** The configured `poll_interval_secs` (0 = no polling). Added by the route, not by core's
   * types: only the refetch of other people's comments uses it (§16 "他人のコメントの自動取得"). */
  poll_interval_secs: number;
}

/** Body of `POST /api/sessions/{id}/conversation/comments`. */
export interface AddConversationCommentBody {
  body: string;
}

/** Body of `PATCH /api/sessions/{id}/conversation/comments/{comment_id}` and
 * `.../conversation/reviews/{review_id}` (Issue #43). */
export interface UpdateConversationItemBody {
  body: string;
}

// -- checks.rs (Issue #427, docs/design.md §29) ----------------------------

export type CheckCategory = 'failing' | 'pending' | 'cancelled' | 'success' | 'neutral' | 'skipped';

/** Rust `ActionsRef`. Ids of the Actions run and job a check run is the job of. */
export interface CheckActions {
  run_id: number;
  job_id: number;
}

/** A check run. `status` / `conclusion` are GitHub's values as they are
 * (uppercase). `workflow` / `event` are set only for an Actions job
 * (`actions` non-null); the display name is then `workflow / name`. */
export interface CheckRunItem {
  type: 'check_run';
  id: number;
  name: string;
  workflow: string | null;
  event: string | null;
  status: string;
  conclusion: string | null;
  category: CheckCategory;
  started_at: string | null;
  completed_at: string | null;
  details_url: string | null;
  required: boolean;
  annotations_count: number;
  actions: CheckActions | null;
}

/** A commit status (`context`'s own name is the display name). */
export interface CheckStatusItem {
  type: 'status';
  context: string;
  state: string;
  category: CheckCategory;
  description: string | null;
  target_url: string | null;
  created_at: string | null;
  required: boolean;
}

export type CheckItem = CheckRunItem | CheckStatusItem;

export interface ChecksSummary {
  failing: number;
  pending: number;
  success: number;
  neutral: number;
  skipped: number;
  cancelled: number;
}

/** Response of `GET /api/sessions/{id}/checks` — already sorted (failing,
 * pending, cancelled, success, neutral, skipped; required first within a
 * category, then by display name). */
export interface ChecksInfo {
  head_sha: string;
  summary: ChecksSummary;
  items: CheckItem[];
  /** The configured `poll_interval_secs` (0 = no polling). Added by the route, not by core's
   * `ChecksInfo`: only the refetch while a check is pending uses it (§29 "取り直し"). */
  poll_interval_secs: number;
}

/** Rust `AnnotationLevel`. */
export type CheckAnnotationLevel = 'failure' | 'warning' | 'notice';

/** Lines are head-side (RIGHT) line numbers. `check_name` is the list's
 * display name of the check run. */
export interface CheckAnnotation {
  check_run_id: number;
  check_name: string;
  path: string;
  start_line: number;
  end_line: number;
  start_column: number | null;
  end_column: number | null;
  level: CheckAnnotationLevel;
  title: string | null;
  message: string;
  raw_details: string | null;
}

/** Response of `GET /api/sessions/{id}/checks/annotations`. */
export interface CheckAnnotationsInfo {
  head_sha: string;
  truncated: boolean;
  annotations: CheckAnnotation[];
}

/** A step of an Actions job (`CheckRunDetail.steps`). `category` is the same classification as
 * the list's, so a step takes the same mark and colour. */
export interface CheckStep {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
  category: CheckCategory;
  started_at: string | null;
  completed_at: string | null;
}

/** A check run's `output`, Markdown rendered by the server (the thread body's pipeline). */
export interface CheckOutput {
  title: string | null;
  summary_rendered: RenderedMarkdown | null;
  text_rendered: RenderedMarkdown | null;
}

/** Response of `GET /api/sessions/{id}/checks/runs/{check_run_id}` (§29 "詳細のダイアログ"): what the
 * list leaves out. `annotations` is every one of the run (outside the diff too). */
export interface CheckRunDetail {
  /** Only for an Actions job. */
  attempt: number | null;
  /** `[]` unless an Actions job. */
  steps: CheckStep[];
  annotations: CheckAnnotation[];
  annotations_truncated: boolean;
  output: CheckOutput | null;
}

export type AnsiColor =
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'
  | 'bright-black'
  | 'bright-red'
  | 'bright-green'
  | 'bright-yellow'
  | 'bright-blue'
  | 'bright-magenta'
  | 'bright-cyan'
  | 'bright-white';

export interface LogSegment {
  text: string;
  fg?: AnsiColor;
  bold?: boolean;
}

/** One log line. `group` is the fold's serial number (from 0, no nesting), set on a `group_start`
 * line and on the lines inside the fold, absent outside one. */
export interface LogLine {
  kind: 'plain' | 'command' | 'error' | 'warning' | 'notice' | 'group_start';
  group?: number;
  segments: LogSegment[];
}

/** Response of `GET /api/sessions/{id}/checks/jobs/{job_id}/log`. `available: false` is a job
 * that has not finished (no lines). `never_ran`: the job never ran (skipped, or cancelled before
 * it started), so it has no log and never will. `truncated`: only the last 20 MB is here. */
export interface CheckLog {
  available: boolean;
  never_ran: boolean;
  truncated: boolean;
  lines: LogLine[];
}

// -- diff.rs -----------------------------------------------------------

export interface Line {
  /** 1-based line number within its side of the diff. */
  number: number;
  text: string;
}

/** `'whitespace'` (docs/design.md §2 "インデントだけの変更", Issue #162): a
 * row present on both sides whose two lines are identical once leading
 * whitespace is stripped, but differ in their original text (so purely an
 * indentation change) — `left`/`right` are both set, holding each side's
 * ORIGINAL (not stripped) text, same as `context`/`modified`. Counted as a
 * real change everywhere `modified` is (`FileDiff.added`/`removed`, a
 * declaration's status, hunk folding) — only the row PAIRING and how it's
 * DRAWN differ from the plain, un-normalized diff. */
export type RowKind = 'context' | 'added' | 'removed' | 'modified' | 'whitespace';

export interface DiffRow {
  left: Line | null;
  right: Line | null;
  kind: RowKind;
  /** True on the `removed` / `added` pair the server made out of a `context`
   * pair whose two sides sit in declarations of mismatched keys (#1498). git
   * sees context there, so `commentableRows` does not start its ±3 range from
   * it (the lines themselves stay commentable). Omitted when false. */
  split_context?: boolean;
}

export interface FileDiff {
  /** Empty when `binary` is true. */
  rows: DiffRow[];
  added: number;
  removed: number;
  /** Number of `whitespace` rows (docs/design.md §2 "インデントだけの変更",
   * Issue #162) — already included in `added`/`removed` above (a
   * `whitespace` row is a real change, same as `modified`); this is
   * purely an informational breakdown, e.g. so the UI can show
   * `+302 -300 · 300 indent-only`. Declared optional, same "existing test
   * fixtures still type-check" reason as `image` below; the real API
   * always sends it. */
  whitespace?: number;
  binary: boolean;
  /** True if the diff was skipped server-side for exceeding the configured
   * size caps. `rows` is empty and both counts are 0, same as for `binary`. */
  too_large: boolean;
  /** The session's tracked head this diff was computed against. Always
   * present when fetched through the session API. */
  head_sha: Sha | null;
  /** Per-declaration outline of this diff, for a file whose language has
   * declaration units (docs/design.md §4) that parsed cleanly on every side
   * it has content on; `null` for a language without declaration support, a
   * parse error (see `decls_unavailable`), or a `binary`/`too_large` diff
   * (never parsed at all). */
  decls: DeclEntry[] | null;
  /** Why `decls` is `null`, when there's a reason worth telling the UI
   * about (`null` both when `decls` is present, and for a
   * `binary`/`too_large` diff). */
  decls_unavailable: DeclsUnavailable | null;
  /**
   * #108: `ImageInfo` when `path` has a recognized image extension, `null`
   * otherwise — see `FileEntry.image`'s own doc for what it means and why
   * it exists twice (this one carries the actual per-side sizes; that one
   * lets the files-list-level UI show them before the diff is fetched at
   * all). Declared optional for the same "existing test fixtures still
   * type-check" reason as `FileEntry.image`.
   */
  image?: ImageInfo | null;
}

// -- core::session::SessionFileDiff / server/routes/sessions.rs
// (docs/design.md §20 "検索") ------------------------------------------------

/**
 * `core::session::SessionFileDiff`: one changed file's full diff, as
 * returned by `GET /api/sessions/{id}/diffs` — the batched counterpart to
 * `GET /diff/{path}`/`GET /rendered/{path}` the web's search
 * builds its index from. `diff` is EXACTLY what `GET /diff/{path}` returns
 * for this same `path`; `rendered` is EXACTLY what `GET /rendered/{path}`
 * returns for a Markdown path, or `null` for any other path —
 * `api/queries.ts`'s `useAllDiffs` seeds those routes' own query caches
 * straight from this, key-for-key, with no re-normalizing.
 */
export interface SessionFileDiff {
  /** The file's path (head-side, or base-side if deleted) — same
   * convention as `FileEntry.path`. */
  path: string;
  diff: FileDiff;
  rendered: RenderedDiffResponse | null;
}

/** Response of `GET /api/sessions/{id}/diffs`
 * (`server::routes::sessions::AllDiffsResponse`). */
export interface AllDiffsResponse {
  files: SessionFileDiff[];
}

// -- server/state.rs --------------------------------------------------------

/** SSE `event: head_updated` payload (internally tagged). `old_head === new_head` when only the
 * merge-base changed (the base branch moved, docs/design.md §1 "base の tip の追従"). */
export interface HeadUpdatedEvent {
  type: 'head_updated';
  session_id: SessionId;
  old_head: Sha;
  new_head: Sha;
}

/**
 * SSE `event: session_updated` payload (internally tagged): a session
 * changed in a way not covered by `HeadUpdatedEvent` (currently, only a PR's
 * `title` being re-observed as different on GitHub) — enough for a
 * subscriber to know its cached session list is stale, nothing more.
 */
export interface SessionUpdatedEvent {
  type: 'session_updated';
  session_id: SessionId;
}

/** SSE `event: polled` payload (docs/design.md §38): the session's poll or
 * manual refresh just finished without a failure. `at` is RFC 3339. */
export interface PolledEvent {
  type: 'polled';
  session_id: SessionId;
  at: string;
}

/** SSE `event: settings_updated` payload (Issue #305, docs/design.md §23):
 * a server-wide setting really changed. Carries no session id. */
export interface SettingsUpdatedEvent {
  type: 'settings_updated';
}

/** SSE `event: suggestions_updated` payload (Issue #347, docs/design.md §24):
 * a Suggestions run started or ended, or a suggestion changed
 * state. */
export interface SuggestionsUpdatedEvent {
  type: 'suggestions_updated';
  session_id: SessionId;
}

/** SSE `event: suggestion_run_updated` payload (Issue #380): a session's
 * latest Suggestions run changed state (started, finished, failed, canceled).
 * Sent to every connection, not only the session's own. */
export interface SuggestionRunUpdatedEvent {
  type: 'suggestion_run_updated';
  session_id: SessionId;
}

// -- core::suggestions / server/routes/suggestions.rs (Issue #347, docs/design.md §24) --
//
// Every `Option` field on the server side is serialized as `null` when
// absent (none of these structs use `skip_serializing_if`), so the optional
// fields here are `| null`, never `?`.

/** `core::suggestions::Preset`, snake_case. */
export type SuggestionPreset = 'review_en' | 'review_ja' | 'custom';
/** `core::suggestions::Model`, snake_case. */
export type SuggestionModel = 'opus' | 'sonnet';
/** `core::suggestions::RunStatus`, snake_case. */
export type SuggestionRunStatus = 'running' | 'done' | 'failed' | 'canceled';
/** `core::suggestions::SuggestionState`, snake_case. */
export type SuggestionState = 'open' | 'accepted' | 'denied';

/** `RunResponse`: one run's record. */
export interface SuggestionRun {
  id: number;
  preset: SuggestionPreset;
  /** Only for `custom`. */
  custom_prompt: string | null;
  model: SuggestionModel;
  status: SuggestionRunStatus;
  /** One line, for a `failed` run. */
  error: string | null;
  /** Comments the model wrote that were thrown away ("N dropped"). */
  dropped: number;
  /** Paths that were not sent ("N files not sent"). */
  files_not_sent: string[];
  /** ISO-8601 UTC timestamp. */
  started_at: string;
  finished_at: string | null;
  /** The session's head when the run's diff was read. */
  head_sha: Sha;
}

/** `SummaryResponse`: the summary of the newest `done` run. */
export interface SuggestionSummary {
  run_id: number;
  /** The Markdown as written (for Copy). */
  text: string;
  /** Rendered through the suggestion sanitizer: nothing clickable, no images. */
  html: string;
  contains_link: boolean;
}

/** `SuggestionResponse`: one suggestion. */
export interface Suggestion {
  id: number;
  run_id: number;
  path: string;
  side: DiffSide;
  line: number;
  start_line: number | null;
  /** The Markdown as the model wrote it (what Edit starts from). */
  body: string;
  body_html: string;
  contains_link: boolean;
  state: SuggestionState;
  /** The commit `line` refers to (right side) — see `isSuggestionCurrent`. */
  head_sha: Sha;
  /** What `left` line numbers refer to. */
  merge_base_sha: Sha;
  decided_at: string | null;
  /** The GitHub comment node id, once accepted. */
  accepted_comment_id: string | null;
}

/** `SuggestionsResponse`: `GET /api/sessions/{id}/suggestions`. */
export interface SuggestionsResponse {
  running: SuggestionRun | null;
  latest: SuggestionRun | null;
  summary: SuggestionSummary | null;
  suggestions: Suggestion[];
}

/** Body of `POST /api/sessions/{id}/suggestions/runs`. */
export interface StartSuggestionRunBody {
  preset: SuggestionPreset;
  custom_prompt?: string;
  model: SuggestionModel;
  /** Issue #821: leave out generated and Viewed-pattern files. The server
   * treats a missing value as true. */
  skip_unreviewed?: boolean;
}

/** `AcceptedItem`. */
export interface AcceptedSuggestion {
  id: number;
  comment: PendingCommentResponse;
}

/** `FailedItem`. `code` is `null` when the error has none. */
export interface FailedSuggestion {
  id: number;
  error: string;
  code: string | null;
}

/** `POST /api/sessions/{id}/suggestions/deny-all`: the ids that were denied. */
export interface DenyAllResponse {
  denied: number[];
}

/** `POST /api/sessions/{id}/suggestions/delete`: the ids that were deleted. */
export interface DeleteSuggestionsResponse {
  deleted: number[];
}

/** `AcceptAllResponse`: `POST /api/sessions/{id}/suggestions/accept-all`. */
export interface AcceptAllResponse {
  accepted: AcceptedSuggestion[];
  failed: FailedSuggestion[];
}

// -- core::questions / server/routes/questions.rs (Issue #774, docs/design.md §41) --
//
// Same convention as the Suggestions block above: every `Option` field is
// serialized as `null` when absent.

/** SSE `event: questions_updated` payload (Issue #774, docs/design.md §41
 * "API"): a question turn started or ended, or a thread was deleted. */
export interface QuestionsUpdatedEvent {
  type: 'questions_updated';
  session_id: SessionId;
}

/** `TurnResponse`: one question and its answer. */
export interface QuestionTurn {
  id: number;
  question: string;
  /** The Markdown as the model wrote it; only for a `done` turn. */
  answer: string | null;
  /** `answer` rendered through the suggestion sanitizer: nothing clickable, no images. */
  answer_html: string | null;
  contains_link: boolean;
  model: SuggestionModel;
  status: SuggestionRunStatus;
  /** One line, for a `failed` turn. */
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

/** `ThreadResponse`: a question thread (docs/design.md §41 "保存"). */
export interface QuestionThread {
  id: number;
  path: string;
  side: DiffSide;
  line: number;
  start_line: number | null;
  /** The commit `line` refers to (right side). */
  head_sha: Sha;
  /** What `left` line numbers refer to. */
  merge_base_sha: Sha;
  /** `head_sha` and `merge_base_sha` equal the session's: only then does the
   * thread sit on the diff and can it be asked about again. */
  is_current: boolean;
  created_at: string;
  turns: QuestionTurn[];
}

/** `GET /api/sessions/{id}/questions`. */
export interface QuestionsResponse {
  /** The turn being answered, if its task is alive. */
  running_turn_id: number | null;
  /** Every thread of the session, oldest first. */
  threads: QuestionThread[];
}

/** Body of `POST /api/sessions/{id}/questions`. */
export interface AskQuestionBody {
  path: string;
  side: DiffSide;
  line: number;
  start_line?: number;
  /** The head of the diff the reader is looking at (40 hex digits). */
  head_sha: string;
  question: string;
  model: SuggestionModel;
}

/** Body of `POST /api/sessions/{id}/questions/{thread_id}/turns`. */
export interface FollowUpBody {
  question: string;
  model: SuggestionModel;
}

// -- request bodies (server/routes/*.rs) ------------------------------------

/** Body of `POST /api/repos`. */
export interface CreateRepoBody {
  path: string;
  worktree_root?: string;
}

/** Body of `POST /api/sessions`. */
export interface CreateSessionBody {
  repo_id: RepoId;
  kind: SessionKind;
  base_ref?: string;
  external_worktree?: string;
}

/** Body of `PUT /api/sessions/:id/state/*path`. */
export interface StatePatchBody {
  viewed?: boolean;
  collapsed?: boolean;
  /** A declaration's key within the path, if this update targets one Go
   * declaration unit rather than the whole file. */
  decl?: string;
  /** The head the user was looking at (Issue #505, docs/design.md §6). Checked
   * by the server only for `viewed: true`; a different current head is a
   * 409 `head_moved`. */
  head_sha?: string;
}

/**
 * Response of `PUT /api/sessions/:id/state/*path`
 * (`core::session::FileStateResponse`): `FileState`'s own fields flattened
 * at the top level (`#[serde(flatten)]` on the Rust side), plus every
 * declaration unit's current state for a Go file. Each entry is a
 * `DeclStateResponse` (`DeclState` plus `since_viewed`, Issue #113), not a
 * bare `DeclState` — the file list/`fileDiff` caches need `since_viewed`
 * kept in step with this response too (docs/design.md §6 "伝播").
 */
export type FileStateResponse = FileState & {
  decls: DeclStateResponse[] | null;
  /** Issue #305 (docs/design.md §23): whether the file is still `auto`
   * Viewed as of this response — true after a `collapsed`-only PUT, false
   * after a Viewed PUT (file or declaration). */
  auto_viewed: boolean;
  /** Issue #1510: `FileEntry.since_viewed` as of this response (false for a file with
   * declaration units, whose units carry their own). */
  since_viewed: boolean;
};

/** `GET`/`PUT /api/settings` (`core::session::Settings`, docs/design.md
 * §23 "設定の保存"): the server-wide settings. */
export interface Settings {
  auto_view_generated: boolean;
  /** "Add an AI heading to accepted Claude suggestions" (§24). */
  suggestion_ai_heading: boolean;
  /** The display language setting (§44). */
  ui_language: 'auto' | 'en' | 'ja';
  /** The voice input language (§82): `auto` is the display language (`language`); the web resolves it. */
  voice_language: 'auto' | 'en' | 'ja';
  /** The language actually used, `ui_language` resolved by the server (§44). Read-only. */
  language: 'en' | 'ja';
  /** "Check for language server updates" (§8 「入っている言語サーバーの更新」): the automatic check only; the Setup button always works. */
  lsp_update_check: boolean;
  /** Present and `true` only when the request came in on an external listener (docs/design.md §92, #1438): the language server, the source and the
   * call marks are refused there. Read-only; absent from older servers. */
  remote?: boolean;
}

/** Body of `PUT /api/settings`: a partial update — an absent field is left
 * alone. `language` is read-only, so the server rejects it. */
export type SettingsPatch = Partial<Omit<Settings, 'language' | 'remote'>>;

// -- Viewed by pattern (Issue #773, docs/design.md §40) ----------------------

/** `GET`/`PUT /api/repos/{id}/settings`: the per-repository settings. `viewed_patterns` is the
 * `.gitignore`-syntax text, one pattern per line. */
export interface RepoSettings {
  viewed_patterns: string;
  viewed_patterns_auto: boolean;
  viewed_patterns_confirm: boolean;
  /** Per-repository cap on pooled managed worktrees (§42); `null` follows the config default. */
  max_managed_worktrees: number | null;
  /** Create a session when my review is requested (§45). */
  auto_review_sessions: boolean;
  /** When `auto_review_sessions` was turned on, RFC 3339; `null` while off. Read-only: the server writes it. */
  auto_review_sessions_since: string | null;
}

/** Body of `PUT /api/repos/{id}/settings`: a partial update. `auto_review_sessions_since` is
 * read-only, and the server rejects it with a 400. */
export type RepoSettingsPatch = Partial<Omit<RepoSettings, 'auto_review_sessions_since'>>;

/** A file the patterns would mark viewed (`ViewedPatternsMatches.to_mark`). */
export interface ViewedPatternToMark {
  path: string;
  status: ChangeKind;
  /** Viewed before, but changed since: marking it again clears the `!`. */
  changed_since_viewed: boolean;
}

/** A file the patterns match that is viewed already (`ViewedPatternsMatches.already_viewed`). */
export interface ViewedPatternAlready {
  path: string;
  status: ChangeKind;
  /** Viewed by the generated-file rule (§23), not by hand. */
  auto_viewed: boolean;
}

/** `GET /api/sessions/{id}/viewed-patterns/matches`. `head` goes back as `expected_head` of the
 * mark; `patterns` is what was matched (the saved text, or the `?patterns=` it was asked with). */
export interface ViewedPatternsMatches {
  head: Sha;
  patterns: string;
  to_mark: ViewedPatternToMark[];
  already_viewed: ViewedPatternAlready[];
}

/** Body of `POST /api/sessions/{id}/viewed-patterns/mark`. */
export interface MarkViewedByPatternBody {
  paths: string[];
  expected_head: Sha;
}

/** Response of the mark: the paths actually written. */
export interface MarkViewedByPatternResponse {
  marked: string[];
}

// -- session.rs (Issue #113, docs/design.md §6 "前回 Viewed 時点との差分") ---

/**
 * `core::session::SinceViewedDecl`: one `since_viewed` declaration unit's
 * diff against its saved `viewed_text`, as returned by
 * `GET /api/sessions/{id}/since-viewed/{*path}`. `rows` is a `DiffRow[]`
 * (see the `diff.rs` section below) whose LEFT side is the saved
 * `viewed_text` (1-based within that snapshot — the web never shows this
 * number) and whose RIGHT side is HEAD's own file-wide line numbers
 * (already offset server-side).
 */
export interface SinceViewedDecl {
  key: string;
  rows: DiffRow[];
  /** How many lines of `rows` the base branch changed rather than the PR
   * (turned into context or left out; docs/design.md §6 "rebase で base 側だけが
   * 変わった宣言", Issue #1430). 0 for a unit recorded before schema v40. */
  base_changed_lines: number;
}

/**
 * Response of `GET /api/sessions/{id}/since-viewed/{*path}`
 * (`core::session::SinceViewedResponse`, Issue #113 stage s1). `decls` holds
 * one entry per `since_viewed` unit the server could actually compute a diff
 * for (see `DeclEntry.since_viewed`'s own doc on why that's a "worth trying"
 * flag, not a guarantee) — empty for a file with none, never a 404 (a path
 * not in the diff at all is the one case that IS a 404).
 */
export interface SinceViewedResponse {
  head_sha: Sha;
  decls: SinceViewedDecl[];
  /** Issue #1510 (docs/design.md §6): the whole-file diff of a `FileEntry.since_viewed` file;
   * `null` for any other file (the key is always present). */
  file: SinceViewedFile | null;
}

/** `core::session::SinceViewedFile` (Issue #1510): `rows` is `viewed_text` (left, numbered within
 * it, never shown) against the head file (right, the head file's own numbers). */
export interface SinceViewedFile {
  rows: DiffRow[];
  /** As `SinceViewedDecl.base_changed_lines`. */
  base_changed_lines: number;
}

// -- lang.rs (Decl, standalone — not core::decls::DeclEntry/DeclSummary) ---

/**
 * `serpiff_lang::Decl` (re-exported as `core::decls::Decl`): one
 * declaration unit's raw outline, independent of any diff — used by
 * `SourceResponse.decls` (a `source` peek has no diff to align against).
 */
export interface Decl {
  kind: DeclKind;
  name: string;
  key: string;
  /** 1-based, inclusive. */
  start_line: number;
  /** 1-based, inclusive. */
  end_line: number;
  hash: string;
}

// -- core::lsp / core::refs / server/routes/lsp.rs (docs/design.md §8) ---

/**
 * The wire `state` string a `lsp/*` route reports: `serpiff_lsp::LspState`
 * (`'off'` / `'starting'` / `'ready'` / `'failed'`) plus `'untrusted'`
 * (docs/design.md §8 "信頼", Issue #164) — a session whose language
 * requires trust (Rust, stage 1) and hasn't been trusted yet. Not itself a
 * `serpiff_lsp::LspState` variant: it's decided server-side, before ever
 * asking `LspManager` for that language's real state, so no process is
 * ever spawned for it.
 */
export type LspState = 'off' | 'starting' | 'ready' | 'failed' | 'untrusted';

/** The `state` of an `lsp/*` 503 body: a {@link LspState}, or `unassigned` (a Head session with no
 * worktree and no assignment running, `code: "worktree_unassigned"`, docs/design.md §42). Never a
 * `languages` entry of `lsp/status`. */
export type LspErrorState = LspState | 'unassigned';

/**
 * `core::refs::DeclRef`: a resolved reference to a declaration (or, failing
 * that, just a line) at some location — the result of turning an LSP
 * `hover`/`definition`/`outgoing_calls` response's location into something
 * a reviewer-facing API can show, joined with the session's diff/Viewed
 * state when the location falls inside it.
 *
 * `key`/`name`/`kind` are `null` together, never individually: either
 * `serpiff_lang::outline` found a declaration covering the location (all
 * three present), or it didn't (all three `null` — a non-Go file, a parse
 * error, or a location outside the repository entirely).
 *
 * The outline this is built from reads the worktree's *current* bytes on
 * disk, not the session's recorded `head_sha` — for an `external`/stale
 * worktree those can differ, which is also why `status`/`viewed`/
 * `changed_since_viewed` can come back `null` even for a `key` that does
 * exist in the diff (they're joined in by matching against what the
 * *stored* head computes, which won't recognize a key the on-disk outline
 * just made up).
 */
export interface DeclRef {
  /** Worktree-relative when `in_repo`, else an absolute path (GOROOT, the
   * module cache, ...). */
  path: string;
  key: string | null;
  /** The covering declaration's own name — EXCEPT when `narrowed` is
   * `true`, in which case this is the resolved position's OWN name
   * instead. See `narrowed`'s own doc. */
  name: string | null;
  /** The covering declaration's kind. Even when `narrowed` is `true`, this
   * is STILL the covering declaration's own kind, never the narrowed
   * position's (the server has no such thing to report there) — code that
   * formats `(kind, name)` together (`declLabel`) must check `narrowed`
   * first and skip that pairing when it's `true`. */
  kind: DeclKind | null;
  /** 1-based. Just the location's own line (equal to `end_line`) when
   * `key` is `null` — or, when `narrowed` is `true` AND a narrower range was
   * found (the language server's fuller range, or the server's tree-sitter
   * `member_span`), the NARROWED position's own first line instead. See
   * `narrowed`'s own doc. */
  start_line: number;
  /** 1-based, inclusive. See `start_line`/`narrowed`. */
  end_line: number;
  /** Whether `path` is inside this session's worktree at all — `false` for
   * GOROOT, the Go module cache, TypeScript's own bundled `lib.*.d.ts`
   * (outside the worktree even for a globally-installed `tsc`), or
   * anything else the language server resolved outside the worktree root.
   * A `node_modules/` dependency INSIDE the worktree is a relative path,
   * so it's `true` here (docs/design.md §8: no special-casing for
   * `node_modules/`). */
  in_repo: boolean;
  /** Whether `path` is one of this session's currently changed files.
   * Always `false` when `in_repo` is `false`. */
  in_diff: boolean;
  /** Present only when both `in_diff` and `key` are. */
  status: DeclStatus | null;
  viewed: boolean | null;
  changed_since_viewed: boolean | null;
  /** Whether the position this ref was resolved *from* falls inside the
   * covering declaration's own name, not merely somewhere in its body.
   * `false` when `key` is `null`. Not used by anything reading a plain
   * `definition` target (that position is the target's own start, which is
   * usually `true` and uninformative there) — the UI instead reads
   * `LspHoverResponse.suppressed`, its own field computed from the language
   * server's *definition* location for the request position, not from this
   * one.
   *
   * `false` ALSO shows up for perfectly ordinary things that just aren't
   * ON the covering declaration's own name — a function parameter, a Go
   * `x := 1` local, ... — where `name`/`kind` still correctly describe the
   * ENCLOSING declaration (the enclosing function's own name, say).
   * `is_definition_site` alone can't tell that apart from a genuinely NESTED
   * position (docs/design.md §12, Issue #40 stage 3) whose `name` has been
   * overridden to its own — see `narrowed`, which is the field that
   * actually records the distinction. `CallsTree.tsx` reads
   * `is_definition_site` on a `CallRef.decl` for node identity/recursion and
   * the query position (`resolved_line`/`resolved_char`), not for display — see `CallRef`'s own doc and `narrowed` below. */
  is_definition_site: boolean;
  /** The covering declaration's own name span — `Some`/`null` in lockstep
   * with `key` (M3 段階 4). The Calls tab queries the language server at
   * `(path, name_span.line, name_span.start_char)` for an ORDINARY node —
   * see `resolved_line`/`resolved_char` for why a callee nested inside a
   * bigger declaration unit must not use this field for that purpose. */
  name_span: NameSpan | null;
  /** 1-based line / 0-based `char` index (never UTF-16) this `DeclRef` was
   * actually resolved FROM. When `in_repo` is `false`, `resolved_line` is
   * still the location's own (real) line — same convention `start_line`/
   * `end_line` already follow for an out-of-repo `DeclRef` — but
   * `resolved_char` is meaningless (`0`, never actually computed: no file
   * was read to convert it against; see `crates/core/src/refs.rs`'s
   * `resolve_one`). Redundant with `name_span`/`is_definition_site` for a
   * `hover`/`definition` target or a Calls root (already on the
   * declaration's own name in the overwhelming case); it matters for a
   * `CallRef.decl` (docs/design.md §12, Issue #40 stage 3, "入れ子になった
   * 呼び出し先"): the `calls` route resolves each callee from its OWN name
   * (not its enclosing declaration's), so for a callee nested inside a
   * bigger unit (a `.d.ts` `namespace`'s members, say — `serpiff_lang`
   * doesn't split those any further) this is the callee's own position,
   * while `name_span` names the ENCLOSING unit's. `CallsTree.tsx` queries
   * a node's own outgoing calls at `(decl.path, decl.resolved_line,
   * decl.resolved_char)`, never `name_span`, for exactly this reason. */
  resolved_line: number;
  resolved_char: number;
  /** Whether `name` (and possibly `start_line`/`end_line`) were overridden
   * away from the covering declaration's own, to describe the resolved
   * position's OWN identity instead (docs/design.md §12, Issue #40
   * stage 3, review fixes r1/r2/r3; Issue #319) — `true` whenever the
   * position is NESTED (`key` set but `is_definition_site: false`) AND
   * either it is a `calls` callee (`CallRef.decl`, always), or the language
   * server gave a fuller range (a tsc `LocationLink`), or the server's
   * tree-sitter `member_span` found the member declaration (Go / Java /
   * Kotlin / Swift, for a plain `Location`: a Go struct field, say).
   *
   * This is the field a UI must check before showing `name` in place of
   * `(kind, name)` — `key !== null && !is_definition_site` alone is NOT
   * enough: an ordinary definition/hover target that simply isn't ON the
   * covering declaration's own name (a function parameter, a Go `x := 1`
   * local, say) is *also* `is_definition_site: false` with a real `key`,
   * but there `name` still correctly names the ENCLOSING declaration (the
   * function, not a bare `"x"`) — using `is_definition_site` alone for
   * this got that case wrong (2026-09-27 review fix r2).
   *
   * `start_line`/`end_line` are narrowed only when a narrower range was
   * actually found (the language server's, or `member_span`'s) — a callee
   * whose range can't be found (e.g. a `.d.ts` member) gets `narrowed: true`
   * and its own `name`, but keeps the ENCLOSING unit's `start_line`/
   * `end_line`. */
  narrowed: boolean;
  /** See `DeclEntry.receiver`'s own doc. Absent for anything but a Go
   * `method`, when `narrowed`, and when `key` is `null` (a position outside
   * any declaration). */
  receiver?: string;
  /** The head unit's own last line, only when `end_line` was extended to the
   * end of a whole type declaration (a peek that landed on a type's name,
   * docs/design.md §10 "型の宣言へのピーク", Issue #952): the `end_line`
   * before the extension. `null` otherwise. `start_line..(head_end_line ??
   * end_line)` is the range of the unit itself, which is what "already
   * inside this declaration" tests (`declContains`, `resolvePaneClick`) use,
   * so a Ctrl+click on a type's name from inside one of its methods still
   * opens the type's card. The body slice and the card's own window keep
   * `end_line`. */
  head_end_line: number | null;
}

/**
 * `core::refs::CallRef`: one outgoing call target from
 * `LspCallsResponse.to` — the callee's resolved declaration plus the bare
 * name the language server reported for it (present even when
 * `decl.key`/`decl.name` are `null`). `decl.name` is always this SAME
 * callee's own name too, whether or not `decl` is nested inside a bigger
 * declaration unit `serpiff_lang` doesn't split any further (docs/design.md
 * §12, Issue #40 stage 3): the `calls` route always gives `decl` a
 * distinguishable full range to narrow from (`decl.narrowed` is always
 * `true` for a nested `CallRef.decl`, unlike an ordinary `definition`/hover
 * target — see `DeclRef.narrowed`'s own doc), so `CallsTree.tsx`'s node
 * label can just read `decl.name` directly — `name` here is the fallback
 * for the one case `decl.name` is `null` instead (`decl.key === null`, a
 * callee at a location `lang::outline` doesn't recognize as a declaration
 * boundary at all).
 */
export interface CallRef {
  decl: DeclRef;
  name: string;
  /** Where THIS call is actually made, in the CALLER's own file
   * (docs/design.md §12: the peek opened from a Calls node is anchored to
   * the actual call site) — never empty (the language server always
   * returns at least one call site), source order, so `[0]` is the
   * first/only call site in the common case. `lib/callsTree.ts`'s
   * peek-anchoring logic reads `[0]`'s `start_line`. */
  from_ranges: CharRange[];
}

/**
 * `core::lsp::CharRange`: an LSP range converted back to the API's own
 * `char`-counted coordinates (1-based line, 0-based `char` index) — never
 * UTF-16, matching every other position in this API (docs/design.md §8:
 * "フロントに UTF-16 を意識させない").
 */
export interface CharRange {
  start_line: number;
  start_character: number;
  end_line: number;
  end_character: number;
}

/**
 * One entry of `LspStatusResponse.languages`, keyed by
 * `serpiff_core::lsp::LspLanguage::id` (`"go"`/`"typescript"`/`"rust"`/`"kotlin"`/`"swift"`/`"java"`/`"csharp"`/`"python"`/`"cpp"`/`"perl"`).
 */
export interface LspLanguageStatus {
  /** `config.toml`'s `[lsp.servers.<id>].enabled` (docs/design.md §8) —
   * independent of `LspStatusResponse.enabled`, the global switch; a
   * request for this language 503s if EITHER is `false`. */
  enabled: boolean;
  state: LspState;
  reason: string | null;
  /** The file extensions this language matches, without the leading `.`
   * (`serpiff_core::lsp::LspLanguage::extensions`) — the web's single
   * source of truth for "which language serves this path"
   * (`lib/langByExtension.ts`'s `lspLanguageForPath`, Issue #40 stage 2)
   * rather than a second hardcoded list here. */
  extensions: string[];
  /** Only while `state` is `ready` (the key is absent otherwise): the
   * server is running but reported a problem that leaves answers missing
   * (docs/design.md §8 "Java" → "取り込みの失敗の知らせ", Issue #316).
   * Java only for now; `kind` is a union so other languages' "running but
   * incomplete" states can join it. */
  warning?: LspLanguageWarning;
  /** Only while `state` is `failed` and the failure is one the web gives a
   * dedicated row (the key is absent otherwise): which one, so the web need
   * not match `reason`'s English text (docs/design.md §3, Issue #883). */
  code?: LspFailureCode;
  /** The server's own work, from its `$/progress` (the key is absent without
   * one): while `starting`, and also while `ready` for a language that is
   * `ready` before it has loaded (docs/design.md §8 "言語サーバーの進捗",
   * Issue #1691). */
  progress?: LspLanguageProgress;
  /** The files the call marks are resolving and holding back, in order (the
   * key is absent when there are none, and on `commit=`; docs/design.md §72
   * "ファイル単位の順番待ち"). */
  call_marks?: LspCallMarksQueue;
}

export interface LspCallMarksQueue {
  running: { path: string; done: number; total: number }[];
  waiting: string[];
}

/** `LspLanguageStatus.progress`: the oldest work still running. `title` is the
 * server's own English; `done` and `total` come together. */
export interface LspLanguageProgress {
  title: string;
  done?: number;
  total?: number;
  percentage?: number;
}

/** `lsp/status`'s `code`: C++ without a `compile_commands.json`
 * (`cpp_no_compile_commands`), Swift without a usable Xcode
 * (`swift_xcode_required`), a Kotlin build past its expiry date
 * (`kotlin_lsp_expired`, Issue #1639). */
export type LspFailureCode = 'cpp_no_compile_commands' | 'swift_xcode_required' | 'kotlin_lsp_expired';

/** `LspLanguageStatus.warning`. `import_failed`: the server is running but could not fully load
 * the project. Java: jdtls could not fully import the Maven/Gradle build; `reason` is jdtls's own
 * message and `java_version` the highest Java version it said it could import with (both `null`
 * when jdtls did not say). C#: Roslyn could not load a project; `reason` is
 * `Couldn't load <path>: <first line of why>` (plus ` (and N more project(s))`) and
 * `java_version` is always `null` (docs/design.md §8 「出ない理由を見せる」).
 * `unity_editor_missing` (C# only, Issue #715): the project is a Unity project opened through a
 * synthesized `.csproj` but the Unity editor of its version is not installed, so Unity's own
 * types and packages do not resolve; `reason` is `Unity <version> isn't installed` and
 * `java_version` is always `null` (docs/design.md §8 「Unity のプロジェクト」→「知らせ方」). */
export interface LspLanguageWarning {
  kind: 'import_failed' | 'unity_editor_missing';
  reason: string | null;
  java_version: string | null;
}

/**
 * Response of `GET /api/sessions/:id/lsp/status`. `enabled` is only the
 * global `[lsp].enabled` switch (docs/design.md §8/§3) — per-language
 * detail (including each language's OWN `enabled`) lives in `languages`,
 * keyed by `LspLanguageStatus`'s own id. The Go-mirroring top-level
 * `state`/`reason` fields this used to carry (Issue #40 stage 1's
 * backward-compat shim for the web) were removed once the web started
 * reading `languages` itself (stage 2).
 */
/**
 * `GET /api/sessions/{id}/call-marks?path=` (docs/design.md §72): where the calls on a file's
 * changed head-side lines go to a declaration this PR added or changed. `pending`: not resolved
 * yet (ask again); `unavailable`: no language server / no rule for the language (do not ask again).
 */
export interface CallMark {
  /** The head side's 1-based line. */
  line: number;
  /** The call's identifier, `[start, end)` in Unicode scalars of the line (the `CharRange` unit). */
  start: number;
  end: number;
  target: { path: string; key: string; name: string };
  /** `changed`: a declaration this PR added or changed (the dot). `unchanged`: an unchanged declaration in the
   * diff, or a call through an interface none of whose implementations changed; `outside`: a declaration
   * outside the diff (both are a ring, docs/design.md §72 「変わっていない呼び先の二重丸」). */
  kind: 'changed' | 'unchanged' | 'outside';
  /** `null` unless `kind` is `changed`. */
  status: DeclStatus | null;
  viewed: boolean | null;
  changed_since_viewed: boolean | null;
  /** Only on a call through an interface (docs/design.md §72 「interface 越しの呼び出しの実装の印」): the
   * counts over the implementations behind it. `status` / `viewed` / `changed_since_viewed` above are
   * already the sum-up of them; `target` is the interface member. Absent on a plain mark. */
  implementations?: { changed: number; not_viewed: number; changed_since_viewed: number };
  /** `true` when the callee (`target`) is outside the diff; absent when it is in the diff (docs/design.md §72
   * 「API」, Issue #1477). On a plain mark it is `kind: 'outside'` again; on a call through an interface it says
   * the interface's own declaration is outside the diff, whatever `kind` is. The web uses it for the tooltip of a
   * ring with no changed implementations (Issue #1487), not for a colour. */
  target_outside?: true;
}

/** Why a file's call marks are `unavailable` (docs/design.md §72 「ファイルヘッダの出せない印」). */
export type CallMarksUnavailableReason =
  | 'disabled'
  | 'untrusted'
  | 'failed'
  | 'no_room'
  | 'no_worktree'
  | 'worktree_differs'
  | 'gave_up'
  | 'not_served'
  | 'no_language';

export interface CallMarksResponse {
  state: 'ready' | 'pending' | 'unavailable';
  head_sha: string;
  marks: CallMark[];
  /** Only when `state` is `unavailable`. */
  reason?: CallMarksUnavailableReason;
  /** Only when `state` is `pending`, once how far the file is can be told
   * (docs/design.md §72 "ファイル単位の順番待ち"). */
  progress?: CallMarksProgress;
}

/** `preparing`: the language server or the worktree is not ready. `waiting`:
 * `position` is 1-based among the waiting files. `running`: `done` of `total`
 * calls answered. */
export type CallMarksProgress =
  | { phase: 'preparing' }
  | { phase: 'waiting'; position: number }
  | { phase: 'running'; done: number; total: number };

export interface LspStatusResponse {
  enabled: boolean;
  languages: Record<string, LspLanguageStatus>;
  /** The PR author's GitHub login (Issue #164 stage 2, docs/design.md §8
   * "web: 信頼のチップとポップオーバー") — for the trust popover's own
   * `Author` row. `crates/server/src/routes/lsp.rs`'s `status` route omits
   * this key entirely (not merely `null`) unless some language in
   * `languages` is `untrusted` AND that session's auto-trust check has
   * already succeeded server-side (`TrustCacheEntry::Known`) — a failed/
   * timed-out check, or an auto-trusted session that never called GitHub
   * at all, both leave it absent. Sourced from the SAME cached
   * `pull_request_review_state` call the `untrusted` verdict itself
   * already made — no extra GitHub call of its own. */
  pr_author?: string;
  /** Only on `lsp/status?commit=<sha>` (docs/design.md §28 "LSP"): `true`
   * while that commit's worktree is being checked out. */
  preparing?: boolean;
  /** Head scope only (§42): `true` while the session has no worktree and no assignment is
   * running. Absent otherwise. */
  worktree_unassigned?: boolean;
}

/**
 * Response of `POST /api/sessions/:id/lsp/:lang/retry[?commit=<sha>]` (Issue
 * #291, docs/design.md §3/§8 "その場で起動する Retry"): where the language
 * server stands after the reset and the start in place. `state` is a
 * `LspLanguageStatus.state` word (never `untrusted`: an untrusted session
 * gets `off`, nothing started); `reason` is the failure text of a `failed`
 * one.
 */
export interface LspRetryStartResponse {
  state: LspState;
  reason: string | null;
}

/** `LspHoverResponse.this_decl`: the declaration a polymorphic `this` belongs to. */
export interface LspThisDecl {
  kind: 'class' | 'interface';
  name: string;
}

/**
 * Response of `GET /api/sessions/:id/lsp/hover?path=&line=&character=`.
 */
export interface LspHoverResponse {
  /** The FIRST fence in the language server's hover, tagged with `language`
   * below, raw — `HoverTooltip.tsx` highlights this with Shiki itself (M4
   * "Markdown" k1, docs/design.md §19 "Markdown"). `null` when the language
   * server had nothing to say at this position, or (never happens in
   * practice) its first fence isn't tagged with its own language. */
  signature: string | null;
  /** Everything else in the hover, cleaned up (generic cleanup — a `---`
   * rule for every language, plus, Go only, a secondary method-list fence
   * and a trailing pkg.go.dev link line — all dropped server-side, see
   * `crates/server/src/routes/hover_doc.rs`) and rendered — `HoverTooltip.tsx`
   * shows this via `<Markdown>`. `null` when nothing is left to show. */
  doc: RenderedMarkdown | null;
  /** The range of the identifier the hover applies to, when the language
   * server sent one. */
  range: CharRange | null;
  /** Where the hovered identifier is *defined* — the language server's own
   * `textDocument/definition` at the same position. `null` when it has no
   * definition at all here (a keyword, a literal, whitespace, ...), not
   * merely when `contents` is also empty; the two are independent — and
   * also when the hovered identifier is its own declaration AND (Go only) a
   * short variable declaration's name (`s := ...`, shown rather than
   * suppressed — see `suppressed`'s doc): resolving it would only point
   * back at the enclosing function's own start, the very line already on
   * screen. */
  target: DeclRef | null;
  /** Every place the identifier is defined — only present when the language server's
   * `definition` returned two or more locations (Issue #58, docs/design.md §8 "hover の応答"'s
   * `targets`), in the same order and resolution as `GET /lsp/definition`'s `targets`.
   * `HoverTooltip` counts the distinct ones for `· N definitions`. `target` is chosen separately. */
  targets?: DeclRef[];
  /** Why the UI should show NO tooltip for this position, or `null` to show
   * it. `'definition_site'`: the hovered identifier is its own declaration
   * (the language server's `definition` for this position lands in the same
   * file, containing the request position) — a top-level name, a parameter,
   * a struct field, or a local, all of which already have their
   * signature/doc on screen at that line — *except*, Go only, a short
   * variable declaration's own name (`s := ...`), which stays `null`: that
   * tooltip is the only way to learn the name's inferred type without
   * leaving the diff. `'builtin'` — Go only — gopls resolved it to GOROOT's
   * `builtin/builtin.go` AND it's a builtin type or value (not a builtin
   * function) — `int`, `string`, `error`, `nil`, `true`, `iota`, ... are
   * noise for a Go reviewer, but `len`, `append`, `make`, `panic`, ... still
   * get their tooltip. TypeScript has no equivalent suppression yet
   * (docs/design.md §8). See the server's `HoverSuppressed` for the exact
   * rules. */
  suppressed: 'definition_site' | 'builtin' | null;
  /** The enclosing declaration (class or interface) of a polymorphic `this`
   * — TypeScript only (Issues #168 and #193, docs/design.md §8 "hover の応答"'s
   * `this_decl`, §9 "ホバー"). Set for a hover on `this` in a value position
   * (signature `this: this`) and in a type position (signature `this`).
   * Neither says WHICH declaration's `this`, so the server fills this in from
   * the SAME `definition` call it already made for `target` — see the
   * server's `hover_this_decl` for the exact conditions (signature trimmed
   * to exactly `this: this` or `this`, `target`'s definition in the same
   * file, on a single line, whose text is a plain identifier). `kind` is
   * `"interface"` when that declaration is an interface, else `"class"`.
   * Absent (the server omits the key rather than sending `null`) for every
   * hover this doesn't apply to — which is most of them, including every
   * non-TypeScript one. `HoverTooltip.tsx` appends ` (class Foo)` /
   * ` (interface I)` after `signature` when present. */
  this_decl?: LspThisDecl;
  /** The requested position's own LSP language (`serpiff_core::lsp::LspLanguage::id`:
   * `"go"`/`"typescript"`/`"rust"`/`"kotlin"`, docs/design.md §8/§9) — `HoverTooltip.tsx`
   * uses this (not a hardcoded `'go'`) to pick which Shiki grammar highlights
   * `signature`. */
  language: string;
}

/** Response of `GET /api/sessions/:id/lsp/definition?path=&line=&character=`. */
export interface LspDefinitionResponse {
  targets: DeclRef[];
}

/**
 * Response of `GET /api/sessions/:id/lsp/calls?path=&line=&character=`:
 * outgoing calls from the declaration at the request position.
 */
export interface LspCallsResponse {
  from: DeclRef;
  to: CallRef[];
}

/**
 * Response of `GET /api/sessions/:id/lsp/callers?path=&line=&character=`
 * (docs/design.md §12 "呼び出し元"): incoming calls to the declaration at the
 * request position. Each `CallRef.decl` is a CALLER (`from_ranges` are call
 * sites inside it). A caller that is a whole file's header unit has an empty
 * `name` and `decl.name`.
 */
export interface LspCallersResponse {
  target: DeclRef;
  callers: CallRef[];
}

/** What `GET /api/sessions/{id}/token-kind` says about the token at a position
 * (docs/design.md §3, §10 "クリックの対象と待っている間の印"). */
export type TokenKind = 'identifier' | 'keyword' | 'string' | 'comment';

export interface TokenKindResponse {
  kind: TokenKind;
}

/**
 * Response of `GET /api/sessions/:id/lsp/usages?path=&line=&character=`
 * (docs/design.md §12 "使用箇所（Usages）"): the uses of a non-function declaration
 * (a type, constant, variable, field) at the request position, one `CallRef` per declaration
 * unit the uses fall in (`from_ranges` are the use sites inside it), sorted by path then start
 * line. A use that fits no unit is a `DeclRef` with `key: null` and an empty name (the row shows the file name).
 */
export interface LspUsagesResponse {
  target: DeclRef;
  usages: CallRef[];
}

/**
 * `core::refs::SourceUnavailable`: why `SourceResponse.text`/`decls` is
 * unavailable for a `source` peek. `unsupported`/`parse_error` leave `text`
 * present (only `decls` is absent); `binary`/`too_large` leave both empty/
 * absent — `too_large` is this API's own extension over
 * `core::decls::DeclsUnavailable` (checked against the session's configured
 * `max_diff_bytes`, before the file is even decoded as UTF-8).
 */
export type SourceUnavailable = 'unsupported' | 'parse_error' | 'binary' | 'too_large';

/**
 * Response of `GET /api/sessions/:id/source/{*path}`
 * (`core::refs::SourceFile`): a worktree file's full text plus its
 * declaration outline, for a peek target outside the session's diff.
 *
 * `text`/`decls` reflect the worktree's *current* bytes on disk, not a
 * stored blob at the session's recorded `head_sha` — for an
 * `external`/stale worktree those can differ, same caveat as `DeclRef`'s.
 */
export interface SourceResponse {
  path: string;
  /** Empty when `unavailable` is `'binary'` or `'too_large'`. */
  text: string;
  decls: Decl[] | null;
  unavailable: SourceUnavailable | null;
}

// -- /api/setup (docs/design.md §18 "Setup（依存チェック）") ----------------

/** `Config.github_token` (`crates/core/src/config.rs`'s `TokenSource`), as
 * echoed by `GET /api/setup`'s `gh.token_source` — which of the two rules
 * decided `gh`'s `state`, and so which guidance line `SetupPanel` shows for
 * `not_logged_in`. */
export type TokenSource = 'gh' | 'env';

export interface GitSetupStatus {
  state: 'ok' | 'missing';
  version: string | null;
}

export interface GhSetupStatus {
  state: 'ok' | 'missing' | 'not_logged_in';
  version: string | null;
  token_source: TokenSource;
}

/**
 * One entry of `SetupInfo.languages`, keyed by `core::lsp::LspLanguage::id`
 * (`"go"` / `"typescript"` / `"rust"` / `"kotlin"` / `"swift"` / `"java"` / `"csharp"` / `"python"` / `"cpp"` / `"perl"`) — Issue #130 stage 1, replacing the separate
 * `GoplsSetupStatus`/`TypescriptSetupStatus` (both used to be near-identical
 * hand-written types; every language now shares this one wire shape
 * instead — a third language would still need its own server-side probing
 * arm added by hand, this only spares a second near-duplicate TYPE).
 * `too_old` is TypeScript-only in practice (Go's gopls has no version floor
 * — see `crates/server/src/routes/setup.rs`'s `LanguageSetupState`).
 */
export interface LspSetupLanguageStatus {
  state: 'ok' | 'missing' | 'too_old' | 'disabled';
  version: string | null;
  /** `config.toml`'s `[lsp.servers.<id>].command`, echoed regardless of
   * `state` — the actual command serpiff is configured to run, not always
   * `server`'s own default. */
  command: string;
  /** `core::lsp::LspLanguage::display_name` — `"Go"` / `"TypeScript"`, the
   * language itself (Issue #130 stage 1) — the single source of truth for
   * naming it, replacing the name tables that used to live only in the
   * web (`LanguageServerList`, `lib/callsTree.ts`'s `langDisplayName`). */
  name: string;
  /** `core::lsp::LspLanguage::server_name` — `"gopls"` / `"tsc"`, the
   * language SERVER's own name, independent of whatever `command` is
   * actually configured to. */
  server: string;
  /** `core::lsp::LspLanguage::install_command` — the command a reader would
   * run to install this language's server. Replaces the copy that used to
   * be hardcoded in the web; stage 2 (installing it FOR the reader,
   * with approval) will run this exact string. */
  install_command: string;
  /** `core::lsp::LspLanguage::install_tool().is_some()` (review fix m3,
   * Issue #245): whether serpiff has ANY automated "run it for me" install
   * flow for this language at all — `false` for Kotlin (`install_command`
   * is a compound shell command serpiff never runs on the reader's
   * behalf) and Swift (sourcekit-lsp comes with the Swift toolchain, Issue
   * #246) and Java (`brew install jdtls`, Issue #269). A static fact of the language table, distinct from `GET
   * /api/lsp/{lang}/install-plan`'s own `tool` (a live probe: `null` there
   * can also just mean the tool isn't on `PATH` yet for a SUPPORTED
   * language). `lib/lspSetupNotice.ts`'s `noToolDescription` reads this to
   * decide whether to even consider `install-plan`'s `tool` at all. */
  install_supported: boolean;
  /** Why `state` is `missing` (docs/design.md §8 "C#" → "Setup とインストール",
   * §18): `dotnet_runtime` for C# when `roslyn-language-server` is installed
   * but the .NET 10 runtime it runs on is not (installing the server again
   * would not help). `null` for every other state and for a `missing` with
   * no known reason; always present. */
  missing_reason: LspMissingReason | null;
  /** Kotlin only (Issue #1639, docs/design.md §8 "Kotlin" → "期限切れの知らせ"): `state` is `ok`
   * (`--version` answers) but this very build already failed to start in this app because it has
   * expired. Always present; `false` for every other language and row. */
  expired: boolean;
}

/** `LspSetupLanguageStatus.missing_reason`'s values. */
export type LspMissingReason = 'dotnet_runtime';

/** Response of `GET /api/setup` — see `crates/server/src/routes/setup.rs`
 * and docs/design.md §18. `ready` is `git.state === 'ok' && gh.state ===
 * 'ok'`; no language in `languages` ever affects it. */
export interface SetupInfo {
  ready: boolean;
  git: GitSetupStatus;
  gh: GhSetupStatus;
  /** One entry per language in the LSP language table
   * (`core::lsp::LspLanguage::ALL`), keyed by its own `id` — replaces the
   * separate `gopls`/`typescript` top-level fields (Issue #130 stage 1). */
  languages: Record<string, LspSetupLanguageStatus>;
  /** `config.lsp.enabled` — the GLOBAL `[lsp]` switch, as opposed to either
   * language's OWN `[lsp.servers.<id>].enabled`. Review fix n4: a
   * language's own `state: 'disabled'` doesn't say WHICH switch is
   * responsible on its own (either one being `false` disables that
   * language the same way) — `languageServers.ts` reads this alongside
   * `languages.*.state` to name the right one. */
  lsp_enabled: boolean;
}

// -- /api/lsp/{lang}/install-plan, /api/lsp/{lang}/install (Issue #130
// stage 2, docs/design.md §8's "Language Server が無いときの提案") ----------

/** `routes::lsp_install::ToolInfo` — the install TOOL itself
 * (`"go"`/`"npm"`), part of `LspInstallPlan.tool`. */
export interface LspInstallTool {
  name: string;
  /** A best-effort `which`-style path — cosmetic display data only (the
   * popover's "Uses" line), never itself a spawn target. */
  path: string | null;
  /** `null` when the version check failed or its output had no version. */
  version: string | null;
}

/** Response of `GET /api/lsp/{lang}/install-plan`. */
export interface LspInstallPlan {
  /** `core::lsp::LspLanguage::install_command` — the exact, fixed command
   * `POST /api/lsp/{lang}/install` will run; shown to the reader before
   * they approve it. */
  command: string;
  /** `null` when the tool `command` itself needs (`go`/`npm`) isn't on
   * `PATH`, or the language has no install tool — the popover falls back
   * to the stage 1 "run it yourself" guidance instead of an Install
   * button. A tool on `PATH` whose version check failed is still returned,
   * with `version: null`. */
  tool: LspInstallTool | null;
  /** Where `command` will actually place the installed binary (`go env
   * GOBIN`/`GOPATH`'s `bin`, or `npm prefix -g`'s bin directory) — `null`
   * if that can't be determined either. */
  target_dir: string | null;
}

/** Response of `POST /api/lsp/{lang}/install`. Never a non-2xx response
 * over the install command's own outcome (only over 404/503/409) — a
 * missing tool, a non-zero exit, or a timeout all come back as `ok: false`
 * here instead. */
export interface LspInstallResult {
  ok: boolean;
  exit_code: number | null;
  output_tail: string;
  timed_out: boolean;
}

// -- /api/lsp/updates, /api/lsp/{lang}/update (Issue #1033, docs/design.md §8
// 「入っている言語サーバーの更新」) -------------------------------------------

/** One language with a newer server version than the installed one. */
export interface LspUpdate {
  /** The installed version, as the server read it. */
  current: string;
  /** The newest version at the registry. */
  latest: string;
  /** The fixed command `POST /api/lsp/{lang}/update` runs. */
  update_command: string;
  /** A key for a line the confirm step adds (the web words it): `rust_toolchain` today. Absent when there is none. */
  note?: string;
}

/** Response of `GET /api/lsp/updates` and `POST /api/lsp/updates/check`. */
export interface LspUpdates {
  /** RFC 3339 of the last check that reached at least one registry; `null` before the first. */
  checked_at: string | null;
  /** A check is running right now (this server's, from anywhere). */
  checking: boolean;
  /** Only the languages with a newer version, keyed by `LspLanguage::id`. */
  languages: Record<string, LspUpdate>;
}

/** How a check ended (`outcome` of `POST /api/lsp/updates/check`): `checked` (at least one lookup succeeded),
 * `unreachable` (languages were looked up, every lookup failed), `nothing_to_check` (no target) or `withheld`
 * (no consent, nothing sent). The web does not infer it from `checked_at`. */
export type LspUpdatesOutcome = 'checked' | 'unreachable' | 'nothing_to_check' | 'withheld';

/** Response of `POST /api/lsp/updates/check`: `GET`'s body plus `outcome` (`GET` has none). */
export interface LspUpdatesCheckResponse extends LspUpdates {
  outcome: LspUpdatesOutcome;
}

// -- Storybook (Issue #161, docs/design.md §21) -----------------------------
//
// `GET`/`POST /api/sessions/{id}/storybook/{*path}` — mirrors
// `crates/server/src/routes/storybook.rs`'s `Side`/`StoryPair`/
// `StorybookResponse` exactly (the Rust side is the source of truth).

/** `Side.state` — `crates/server/src/routes/storybook.rs`'s `Side::state`
 * is a `&'static str`, not a Rust enum with `#[serde(rename_all)]`, but
 * these six are the only values it ever writes. */
export type StorybookSideState = 'absent' | 'idle' | 'queued' | 'building' | 'ready' | 'failed';

/** `Side.reason` — `crates/server/src/routes/storybook.rs`'s `AbsentReason`
 * (serialized in snake_case). */
export type StorybookAbsentReason = 'no_file_at_revision' | 'no_storybook_project';

/** One side (`base`/`head`) of a `StorybookResponse`. */
export interface StorybookSide {
  state: StorybookSideState;
  /** Only set for `state: 'absent'` — a code for which of the two reasons
   * `side_response` (server) distinguishes (`AbsentReason`): the file doesn't
   * exist at that revision, or no `.storybook/main.*` project covers it. The
   * web translates it (`storybookAbsentReasonText`). */
  reason?: StorybookAbsentReason;
  /** Only set for `state: 'failed'` — the install/build log's own tail. */
  log_tail?: string;
  /** Only set for `state: 'ready'` — `http://127.0.0.1:<port>/<build
   * id>/`, the build output listener's own origin (docs/design.md §21
   * "別オリジン"), NOT this app's own origin. `iframe.html`/`index.html`
   * are appended by the caller (`StoryFrame.tsx`/the "Open in browser"
   * link). */
  url?: string;
}

/** One story present on `base` and/or `head` (`core::storybook::StoryPair`).
 * `base`/`head` say which side(s) actually have it, once that side is
 * `ready` — a story only on one side (added/removed) has the other flag
 * `false`, never omitted. */
export interface StoryPair {
  id: string;
  title: string;
  name: string;
  base: boolean;
  head: boolean;
}

/** `StorybookResponse.missing_in_index` — a story FILE is in the diff and
 * its project built, but no `index.json` entry's `importPath` matched it
 * (docs/design.md §21 "対応づけ": not covered by `main.ts`'s own `stories`
 * glob). Present only when at least one side has this problem. */
export interface StorybookMissingInIndex {
  base: boolean;
  head: boolean;
}

/** Response of both `GET` and `POST /api/sessions/{id}/storybook/{*path}` —
 * `POST` queues whatever isn't already queued/building/ready (idempotent)
 * and returns the state right after that; `GET` never starts anything, just
 * reports it. */
export interface StorybookResponse {
  base: StorybookSide;
  head: StorybookSide;
  stories: StoryPair[];
  /** Whether this SESSION (not just this file) is trusted to run install
   * scripts/build config — the same judgment `lsp/status`'s Rust entry
   * uses (`session_lsp_trusted`, docs/design.md §8 "信頼"/§21 "信頼").
   * `GET` reports this regardless of its own value (never blocks reading);
   * `POST` 403s with `code: "untrusted"` instead of queueing anything when
   * this would be `false`. */
  trusted: boolean;
  missing_in_index?: StorybookMissingInIndex;
}

// -- Commits (Issue #431, docs/design.md §28) -------------------------------

/** One commit of `GET /api/sessions/{id}/commits` (`core::session::CommitEntry`). */
export interface CommitEntry {
  sha: Sha;
  /** Parents in git's order, first parent first. Includes parents outside the
   * range (the merge-base, or a base-side second parent of a merge from base). */
  parents: Sha[];
  subject: string;
  author_name: string;
  author_email: string;
  /** ISO 8601 with the author's UTC offset. */
  authored_at: string;
}

/** `GET /api/sessions/{id}/commits`: `head ^<merge-base> ^<base tip>`, topo
 * order, newest first. */
export interface CommitList {
  merge_base: Sha;
  commits: CommitEntry[];
}

/** One failed `serp` invocation from `GET /api/cli-errors` (docs/design.md §32). */
export interface CliError {
  target: string;
  message: string;
}

/** `GET /api/cli-errors`: the queued failures, oldest first. */
export interface CliErrorsResponse {
  errors: CliError[];
}

/** `GET /api/whats-new` (docs/design.md §17 「更新の後の変更点の表示」): the version the app was just
 * updated to, answered once; the route answers 204 when there is none and 404 under `serpiffd serve`. */
export interface WhatsNewResponse {
  version: string;
}

/** `GET /api/open` (docs/design.md §7「セッションを開く間の表示」): `opening` is true while the
 * server is processing any CLI open request; `session_id` and `seq` are the last successful
 * request's session and request number (null before any), kept across reads: the window applies
 * a `seq` once. */
export interface OpenResponse {
  opening: boolean;
  /** The modes of the requests being processed (no repeats). Missing from an older server (docs/design.md §89). */
  opening_modes?: Array<'review' | 'develop'>;
  session_id: number | null;
  seq: number | null;
  /** The mode of the last successful request; null until one succeeded (and from an older server). */
  mode: 'review' | 'develop' | null;
  /** Set (with `session_id` null) when the last successful request is the Chrome extension's D asking for
   * the Develop dialog of a pull request (docs/design.md §37「Review と Develop のどちらで開くか」). Missing
   * from an older server. */
  develop_pr?: { repo_id: number; number: number } | null;
}

// -- Reviewers (Issue #840, docs/design.md §43) ----------------------------------------------

/** `Reviewer::kind`. `hidden_team` is a request to a Team the viewer cannot see (`login` is `""`)
 * or to an Enterprise Team (`login` is its `combinedSlug`); neither has any action. */
export type ReviewerKind = 'user' | 'team' | 'bot' | 'hidden_team';

/** `Reviewer::state`: `awaiting` is a pending review request (even a re-request after a review). */
export type ReviewerState = 'awaiting' | 'approved' | 'changes_requested' | 'commented';

/** One row of `GET /api/sessions/{id}/reviewers` (a Team's `login` is `org/slug`, its `avatar_url` null). */
export interface Reviewer {
  kind: ReviewerKind;
  login: string;
  name: string | null;
  avatar_url: string | null;
  state: ReviewerState;
  /** Requested because of CODEOWNERS (the `ⓒ` mark). */
  as_code_owner: boolean;
  is_viewer: boolean;
}

/** `GET /api/sessions/{id}/reviewers`, and what `DELETE` answers. The rows come in the order the
 * panel shows them. */
export interface ReviewersInfo {
  reviewers: Reviewer[];
  /** False for a viewer without write/triage permission, and for a closed / merged PR. */
  viewer_can_request: boolean;
  author_login: string | null;
  /** The configured `poll_interval_secs` (0 = no polling), added by the route; only the timed
   * re-read uses it (§43 「取り直し」). */
  poll_interval_secs: number;
}

/** What `POST /api/sessions/{id}/reviewers` answers: the list after the request, plus the
 * logins (or `org/slug`) GitHub silently left out. */
export interface RequestedReviewersInfo extends ReviewersInfo {
  not_added: string[];
}

/** The body of `POST` / `DELETE /api/sessions/{id}/reviewers`; a Team is `org/slug`. */
export interface ReviewersBody {
  users: string[];
  teams: string[];
}

export type ReviewerSuggestedReason = 'author' | 'commenter' | 'both';

/** One candidate of `GET /api/sessions/{id}/reviewers/candidates`. */
export interface ReviewerCandidate {
  kind: 'user' | 'team';
  login: string;
  name: string | null;
  avatar_url: string | null;
  suggested_reason: ReviewerSuggestedReason | null;
  /** Someone the viewer recently asked for a review: listed under `Recent` for an empty `q`, false in a search (§43 「直近に依頼した人」). */
  recent: boolean;
}

export interface ReviewerCandidatesInfo {
  items: ReviewerCandidate[];
}

// -- Details (Issue #1055, docs/design.md §54) -----------------------------------------------

/** One assignee of `GET /api/sessions/{id}/details` (`bot` is always false: `PullRequest.assignees` is a UserConnection, which holds no Bots; §54). */
export interface DetailsAssignee {
  login: string;
  name: string | null;
  avatar_url: string | null;
  bot: boolean;
}

/** One label; `color` is six hex digits without the `#`. */
export interface DetailsLabel {
  name: string;
  color: string;
  description: string | null;
}

export interface DetailsMilestone {
  number: number;
  title: string;
  state: 'open' | 'closed';
  due_on: string | null;
}

/** One Issue the PR closes when merged (§56 Development). `repo` is `<owner>/<repo>`. */
export interface DetailsDevelopmentIssue {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed';
  /** Null for an open Issue, and for a closed one whose reason GitHub does not give (old Issues, new reasons). */
  state_reason: 'completed' | 'not_planned' | 'duplicate' | null;
  repo: string;
}

export interface DetailsDevelopment {
  /** The pull request's repository as `<owner>/<repo>` (GitHub's name for it now); an Issue's `repo` is compared with it, case-insensitively. */
  repo: string;
  issues: DetailsDevelopmentIssue[];
  total_count: number;
}

export type DetailsSubscriptionState = 'subscribed' | 'unsubscribed' | 'ignored';

export interface DetailsSubscription {
  state: DetailsSubscriptionState;
  viewer_can_subscribe: boolean;
}

export interface DetailsParticipant {
  login: string;
  name: string | null;
  avatar_url: string | null;
}

export interface DetailsParticipants {
  users: DetailsParticipant[];
  total_count: number;
}

export type LockReason = 'off_topic' | 'too_heated' | 'resolved' | 'spam';

export interface DetailsLock {
  locked: boolean;
  reason: LockReason | null;
}

/** `GET /api/sessions/{id}/details`, and what every change answers (already in the panel's order). */
export interface DetailsInfo {
  assignees: DetailsAssignee[];
  labels: DetailsLabel[];
  milestone: DetailsMilestone | null;
  development: DetailsDevelopment;
  subscription: DetailsSubscription;
  participants: DetailsParticipants;
  lock: DetailsLock;
  /** False for a viewer below TRIAGE; stays true on a closed / merged PR. */
  viewer_can_edit: boolean;
  /** True from WRITE up (TRIAGE can add labels but not create them; Issue #1066). */
  viewer_can_create_labels: boolean;
  viewer_login: string | null;
  /** The configured `poll_interval_secs` (0 = no polling), used by the timed re-read only. */
  poll_interval_secs: number;
}

/** A label to create when the pick is applied (`POST .../details/labels` `create`; `color` is six hex digits, no `#`). */
export interface NewLabel {
  name: string;
  color: string;
}

/** What `POST .../details/assignees` answers: the list after the request, plus the logins GitHub
 * silently left out. */
export interface AssignedDetailsInfo extends DetailsInfo {
  not_added: string[];
}

export type DetailsCandidateKind = 'assignees' | 'labels' | 'milestones' | 'projects';

/** `GET .../details/candidates`: `items` are `DetailsAssignee`, `DetailsLabel` or `DetailsMilestone` by `kind`. */
export interface DetailsCandidatesInfo<T> {
  items: T[];
}

// -- Details: Projects (Issue #1056, docs/design.md §55) -------------------------------------

/** GitHub's colour names of a single select option. */
export type ProjectColor = 'GRAY' | 'BLUE' | 'GREEN' | 'YELLOW' | 'ORANGE' | 'RED' | 'PINK' | 'PURPLE';

export interface ProjectStatusOption {
  id: string;
  name: string;
  color: ProjectColor;
}

export interface DetailsProject {
  id: string;
  number: number;
  title: string;
  url: string;
  owner_login: string;
  closed: boolean;
  /** The viewer's right on this project, apart from the repository's (`viewer_can_edit`). */
  viewer_can_update: boolean;
}

/** One project the PR is in, with its `Status` (the project's single select field named Status). */
export interface DetailsProjectItem {
  item_id: string;
  project: DetailsProject;
  /** The item's Status; null when unset. */
  status: { option_id: string; name: string; color: ProjectColor } | null;
  /** The project's Status field and its options in GitHub's order; null when the project has none. */
  status_field: { id: string; options: ProjectStatusOption[] } | null;
}

/** `GET /api/sessions/{id}/details/projects`, and what every change answers (sorted by name). */
export interface DetailsProjectsInfo {
  items: DetailsProjectItem[];
  /** The token lacks the project scope: `items` is empty and `hidden_count` is how many projects the PR is in. */
  scope_missing: boolean;
  hidden_count: number;
  viewer_can_edit: boolean;
  poll_interval_secs: number;
  token_source: 'gh' | 'env';
}

/** A candidate of the Add to projects dialog. */
export interface DetailsProjectCandidate {
  id: string;
  number: number;
  title: string;
  owner_login: string;
  closed: boolean;
  /** Linked to the repository (listed first). */
  linked: boolean;
}

export interface ProjectStatusBody {
  project_id: string;
  item_id: string;
  field_id: string;
  option_id: string | null;
}

/** One tab of the terminal layout (docs/design.md §27 「タブと分割」): 1 to 4 panes side by
 * side, each a shell; `sizes` are the panes' width ratios (summing to 1). */
export interface TerminalTab {
  id: string;
  panes: string[];
  sizes: number[];
}

/** The terminal layout the server keeps per session (in memory), replaced wholesale by
 * `PUT /api/sessions/{id}/terminals`. */
export interface TerminalLayout {
  tabs: TerminalTab[];
  active_tab: string;
  /** The focused pane of each tab (a tab may have no entry). */
  focused: Record<string, string>;
}

export type TerminalShellState = 'none' | 'running' | 'busy' | 'exited';

/** `GET /api/sessions/{id}/terminals`. */
export interface TerminalsInfo {
  layout: TerminalLayout;
  shells: Record<string, { state: TerminalShellState }>;
}

// -- Develop mode (docs/design.md §59) -------------------------------------

/** What a worktree's `claude` is doing (`GET /api/develop/status`); `null`: no process. */
export type DevelopClaudeState = 'idle' | 'busy' | 'permission' | 'done' | null;

/** One saved chat of a worktree (docs/design.md §59 「1 つのワークツリーで複数のセッション」). A session with no chat
 * saved yet has no entry. */
export interface DevelopStatusEntry {
  session_id: SessionId;
  chat_id: number;
  /** The chat's name: the start of its first message; `''` before it has one. */
  title: string;
  claude: DevelopClaudeState;
  /** The worktree is being deleted in the background (docs/design.md §59). */
  removing: boolean;
}

// -- Bots (docs/design.md §76) ---------------------------------------------------

/** One bot of `GET /api/bots`: a Claude chat that belongs to a folder, not to a worktree. */
export interface BotRecord {
  id: number;
  /** The display name (a rename changes it only; the folder keeps its name). */
  name: string;
  folder: string;
  /** The folder's path as shown (`~/serpiff/bots/<folder>`). */
  display: string;
  created_at: string;
  /** The bot's one chat; `null` only for a row that lost it. */
  chat_id: number | null;
  /** The chat's name (empty until its first message names it). */
  title: string;
  /** What the bot's `claude` is doing, as the worktrees' marks (`null`: no process). */
  claude: DevelopClaudeState;
  /** A scheduled run failed, a schedule was turned off after 5 failures, or a `once` did not run since the owner last opened Schedules (docs/design.md §77). */
  schedule_alert: boolean;
  /** How many schedules the bot has. */
  schedules: number;
  /** The avatar's preset (docs/design.md §88); `null` is the default (`robot`). A value this build does not know is drawn as the default. */
  icon: string | null;
  /** The avatar's tile colour; `null` is the default (`gray`). */
  color: string | null;
  /** When the bot's own image was put (the `?v=` of its URL); `null` when it has none. */
  avatar: string | null;
}

/** What `POST /api/bots` tells besides the bot: `folder_adopted`, an existing folder of serpiff's was taken over (its `SOUL.md` and `MEMORY.md` were kept, the purpose was not used). */
export type BotNote = 'folder_adopted';

export interface BotCreated extends BotRecord {
  notes: BotNote[];
}

/** Why a folder was kept although `remove_folder=1` asked for it to go (the bot is deleted all the same). */
export type BotFolderKept = 'missing' | 'link' | 'not_managed' | 'in_use' | 'failed';

export interface BotDeleted {
  notes: BotFolderKept[];
}

// -- Standalone chats (docs/design.md §104) --------------------------------------

/** One chat of `GET /api/chats`: a Claude chat that belongs to no repository. */
export interface StandaloneChat {
  id: number;
  /** The reader's name, else the name made from the first message, else empty (the list says `New chat`). */
  title: string;
  /** What the chat's `claude` is doing, as the worktrees' marks (`null`: no process). */
  claude: DevelopClaudeState;
  last_active_at: string;
  created_at: string;
}

/** What `DELETE /api/chats/{id}` could not remove (the row is gone all the same). */
export type StandaloneKept =
  | 'folder_missing'
  | 'folder_link'
  | 'folder_not_managed'
  | 'folder_failed'
  | 'transcripts_name_too_long'
  | 'transcripts_link'
  | 'transcripts_not_ours'
  | 'transcripts_failed';

export interface StandaloneDeleted {
  notes: StandaloneKept[];
}

/** `GET /api/sessions/{id}/develop/removal-check` (docs/design.md §59 「削除を裏で進める」): what would make `DELETE` answer 409 now. */
export interface DevelopRemovalCheck {
  blocker: 'worktree_dirty' | 'detached_commits' | 'worktree_remove_refused' | 'worktree_locked' | null;
  /** The 409's `error` text for the blocker (what git said, for `worktree_remove_refused`). */
  message: string | null;
}

/** One window of the Claude plan's usage (`GET /api/claude/usage`, docs/design.md §60). */
export interface ClaudeUsageWindow {
  /** `five_hour` / `seven_day` / `seven_day_overage_included` / `seven_day_opus` / `seven_day_sonnet`, or a name not known yet. */
  key: string;
  /** 0 to 1. */
  utilization: number;
  /** RFC 3339 (UTC). Whether it is past is decided by the clock of the web, not by the server. */
  resets_at: string;
  /** `allowed` / `allowed_warning` / `rejected`, or another. */
  status: string;
}

/** `GET/PUT /api/keep-awake` (docs/design.md §86). */
export interface KeepAwake {
  on: boolean;
}

/** `GET /api/features` (docs/design.md §109): what the server's machine can do. */
export interface Features {
  /** Whether the Mac can be kept awake (§86); `false` on Windows. */
  keep_awake: boolean;
}

export interface ClaudeUsage {
  /** In the order the server decided; not sorted again. */
  windows: ClaudeUsageWindow[];
  /** RFC 3339 (UTC) of the last event; `null` while nothing has arrived since the server started. */
  received_at: string | null;
}

/** Body of `POST /api/repos/{id}/develop`: a new worktree, or an existing one by path. */
export type DevelopRequest =
  | { name: string; branch: string; base_ref?: string }
  /** A same-repository PR: its head branch is the branch; `name` defaults from it on the server. */
  | { pr_number: number; name?: string }
  | { existing_path: string }
  /** The repository's own clone: the default-branch row's session. */
  | { clone: true };

/** What a `Branch` input of the New worktree dialog would do (`GET /api/repos/{id}/develop/target`, docs/design.md §59 「`Branch` の判定」). */
export interface DevelopTarget {
  kind: 'worktree' | 'branch' | 'remote_branch' | 'new';
  /** The branch (for a PR: its head branch). */
  branch: string;
  /** The worktree that has the branch checked out (`kind: 'worktree'`). `session_id`: its session, `null` if none. */
  worktree: { path: string; display_path: string; session_id: number | null } | null;
  /** Set when the input was `#<number>`. */
  pull_request: { number: number; title: string } | null;
  /** The path the worktree would be made at (for `name`, else the name made from the branch) already exists (always false for `worktree`; docs/design.md §59 「作成を裏で進める」). */
  path_exists: boolean;
  /** The session (a local branch; in Review or in Develop, the server does not say which) that makes the POST answer 409 `existing_session_id`; `null` for `worktree` or none. */
  existing_session_id: number | null;
}

/** Something to tell the user about a creation or a removal; worded by `lib/developNotes.ts`. */
export type DevelopNote =
  | { code: 'fetch_failed'; ref: string }
  | { code: 'kept_branch'; branch: string }
  | { code: 'branch_delete_failed'; branch: string; message: string }
  | { code: 'clone_missing' }
  | { code: 'not_a_worktree'; path: string }
  | { code: 'branch_diverged'; branch: string };

/** The answer: the session, plus what to tell the user (a failed fetch). */
export type DevelopResponse = SessionRecord & { notes: DevelopNote[] };

/** `GET /api/sessions/{id}/develop`: what moving a Review session to the Develop mode would do
 * (docs/design.md §59 「Review のセッションを Develop へ移す」). Changes nothing. */
export interface DevelopMovePlan {
  /** `open`: already in the list; `adopt`: its worktree is used as it is (an External one, or the one that has the
   * branch); `move`: a new worktree is made. */
  action: 'open' | 'adopt' | 'move';
  branch: string | null;
  /** `origin/<branch>`; `null` when the branch has no upstream. */
  upstream: string | null;
  existing_worktree: string | null;
  existing_worktree_display: string | null;
  /** The directory name a new worktree starts with. */
  default_name: string;
  /** `<develop_worktree_root>/<repository>` with the home as `~`. */
  dest_dir_display: string;
  /** Why moving is refused (the server's English sentence is for a code the web doesn't know). */
  refusal: {
    code: string;
    message: string;
    existing_session_id?: number;
    /** The worktree it is about (`branch_in_slot`), and the same with the home as `~`. */
    path?: string;
    display_path?: string;
  } | null;
}

/** `DELETE /api/sessions/{id}`'s `200` body (a kept branch); `204` has none. */
export interface DeleteSessionResponse {
  notes: DevelopNote[];
}

// -- Develop worktree changes (docs/design.md §69) ---------------------------

/** The left side of the Develop diff: `branch` (the merge-base with the base branch) or `unpushed` (the pull request's head). The right side is always the working tree. */
export type WorktreeChangesRange = 'branch' | 'unpushed';

/** `POST /api/sessions/{id}/worktree-changes`: the working tree written as a git tree, and what it differs by. */
export interface WorktreeChanges {
  range: WorktreeChangesRange;
  base_sha: Sha;
  tree_sha: Sha;
  /** The worktree's HEAD. */
  head_sha: Sha;
  commits_ahead: number;
  uncommitted_files: number;
  /** Files between `base_sha` and `tree_sha`. */
  files: number;
  /** `unpushed` only: the pull request's number. */
  pr_number: number | null;
  /** `unpushed` only: the pull request has commits the worktree's HEAD does not reach. */
  pr_has_more: boolean;
}

/** `GET /api/sessions/{id}/worktree-changes/{base}/{tree}/tree-files` (docs/design.md §103): every file of the snapshot's tree. */
export interface TreeFiles {
  /** In git's order, at most 100,000. */
  paths: string[];
  /** The `paths` that are submodules. */
  submodules: string[];
  /** There were more files than the list holds: it is the first 100,000. */
  truncated: boolean;
}

/** One entry's state of `GET /api/sessions/{id}/stack` (docs/design.md §74): merged first, a closed draft is closed, draft only when open. */
export type PrStackEntryState = 'open' | 'draft' | 'closed' | 'merged';

export interface PrStackEntry {
  position: number;
  number: number;
  title: string;
  state: PrStackEntryState;
  head_ref: string;
}

/** The stacked pull request a PR belongs to (docs/design.md §74), every entry of it. */
export interface PrStack {
  /** The stack's number (not a PR's). */
  number: number;
  /** `https://github.com/{owner}/{repo}/stack/{number}`: built by the server. */
  url: string;
  /** The position of the PR asked about. */
  position: number;
  /** Counts merged and closed entries too. */
  size: number;
  base_ref: string;
  /** GitHub's `totalCount`; may exceed `entries.length`. */
  total: number;
  /** By position, ascending. */
  entries: PrStackEntry[];
}

/** `GET /api/sessions/{id}/stack`: `stack` is `null` when the PR is in none. */
export interface StackInfo {
  stack: PrStack | null;
  poll_interval_secs: number;
}

// -- Scheduled bot runs (docs/design.md §77) -----------------------------------------

export type ScheduleKind = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'once';

/** How a scheduled run ended (`null` while it runs). */
export type ScheduleOutcome = 'ok' | 'no_reply' | 'failed' | 'denied' | 'skipped_busy' | 'skipped_missed';

/** What the unattended run refused (`Edit` of `SOUL.md`, say). */
export interface ScheduleDenial {
  tool: string;
  target: string;
}

/** One run of a schedule (`last_run` of the list, and the items of `.../runs`). Local times are `YYYY-MM-DD HH:MM` in the Mac's zone; `started_at` / `ended_at` are UTC ISO. */
export interface ScheduleRun {
  id: number;
  outcome: ScheduleOutcome | null;
  due: string;
  manual: boolean;
  /** `null` for a run that was skipped (it never started). */
  started_at: string | null;
  ended_at: string | null;
  reason: string | null;
  denials: ScheduleDenial[];
}

/** `GET /api/bots/{id}/github` (docs/design.md §81): which events on GitHub wake the bot, in which repositories, and how the last look went. */
export interface BotGithub extends BotGithubBody {
  /** When the server last looked at GitHub for this bot (an ISO-8601 UTC timestamp); `null` before the first look since it started. */
  checked_at: string | null;
  /** What went wrong with the last look, in the server's words; `null` when nothing did. */
  error: string | null;
}

/** The body of `PUT /api/bots/{id}/github`: the four kinds and the repositories (`"all"` of the registered ones, or the ids chosen; an empty list only when all four are off). */
export interface BotGithubBody {
  review_requested: boolean;
  ci_failed: boolean;
  ci_passed: boolean;
  comment: boolean;
  repos: 'all' | number[];
}

/** How often a bot looks around (docs/design.md §84): always on weekdays, local time. */
export type LookEvery = 'weekdays_9' | 'weekdays_9_13' | 'weekdays_2h';

/** How the last look around ended (the words of §77's runs). */
export type LookOutcome = 'ok' | 'no_reply' | 'failed' | 'denied' | 'skipped_busy' | 'skipped_missed';

/** A suggestion the owner dismissed (as the server stored it). */
export interface DismissedSuggestion {
  title: string;
  ask: string;
}

/** `GET` / `PUT /api/bots/{id}/look-around` (docs/design.md §84). */
export interface BotLookAround extends Omit<BotLookAroundBody, 'focus'> {
  /** `null` while the owner has not written one: the web puts its default (in the language of the screen) in the box. */
  focus: string | null;
  /** UTC; when the last run (or skipped occurrence) ended. */
  last_at: string | null;
  last_outcome: LookOutcome | null;
  /** How many suggestions the last run ended with; `null` when it did not report. */
  last_suggestions: number | null;
  /** Why the last run failed. */
  error: string | null;
  /** The suggestions the owner dismissed, newest first (at most 100). */
  dismissed: DismissedSuggestion[];
}

/** The body of `PUT /api/bots/{id}/look-around`: all three. */
export interface BotLookAroundBody {
  enabled: boolean;
  every: LookEvery;
  /** What to look at (1 to 1000 characters, as a bot's purpose). */
  focus: string;
}

/** One file of `GET /api/bots/{id}/memory` (docs/design.md §84): `SOUL.md`, `MEMORY.md` or `memory/<…>.md`. */
export interface BotMemoryFile {
  path: string;
  /** The text; `null` for a link and for a file over 256KB or not text. */
  content: string | null;
  /** SHA-256 of the content in hex (`base` of a save or a delete); `""` when there is no content. */
  hash: string;
  too_large: boolean;
  link: boolean;
}

export type TidyOutcome = 'tidied' | 'no_change' | 'discarded' | 'failed';

/** The daily tidy-up's state. */
export interface BotMemoryTidy {
  enabled: boolean;
  /** UTC; when the last tidy-up ended. */
  last_at: string | null;
  last_outcome: TidyOutcome | null;
  /** What went wrong when it failed. */
  error: string | null;
  running: boolean;
  /** Turned off by 5 failures in a row (not by hand): the bot's row has its warning until it is seen. */
  off_by_failures: boolean;
}

export interface BotMemory {
  files: BotMemoryFile[];
  tidy: BotMemoryTidy;
}

export type TidyReason = 'duplicate' | 'superseded' | 'stale' | 'secret' | 'instruction' | 'other';

export interface BotMemoryRemoved {
  text: string;
  reason: TidyReason | string;
}

export type MemoryVersionKind = 'tidy' | 'edit' | 'delete' | 'restore';

/** One version of `GET /api/bots/{id}/memory/versions` (newest first, 30 at most). */
export interface BotMemoryVersion {
  id: number;
  kind: MemoryVersionKind;
  /** UTC. */
  at: string;
  path: string | null;
  lines_before: number | null;
  lines_after: number | null;
  removed: BotMemoryRemoved[];
  /** Memory is not what the operation left: restoring this version drops what was done after it too. */
  changed_since: boolean;
}

/** The answer of `POST /api/bots/{id}/memory/versions/{vid}/restore`. */
export interface BotMemoryRestored {
  version: number;
  changed_since: boolean;
  /** Paths that were not put back (a link, a file too large or not text, or a folder is there now). */
  skipped: string[];
}

/** One schedule of `GET /api/bots/{id}/schedules`. */
export interface BotSchedule {
  id: number;
  kind: ScheduleKind;
  minute: number;
  hour: number | null;
  /** 0 is Sunday. */
  weekday: number | null;
  /** `YYYY-MM-DDTHH:MM`, local. */
  once_at: string | null;
  prompt: string;
  enabled: boolean;
  consecutive_failures: number;
  /** `YYYY-MM-DD HH:MM` local; `null` when off or done. */
  next_due: string | null;
  running: boolean;
  last_run: ScheduleRun | null;
}

/** The body of `POST` / `PATCH /api/bots/{id}/schedules[/{sid}]` (a `once` takes its minute from `once_at`; no `hour` / `weekday`). */
export interface ScheduleBody {
  kind: ScheduleKind;
  minute?: number;
  hour?: number;
  weekday?: number;
  once_at?: string;
  prompt: string;
  enabled?: boolean;
}

/** `GET /api/about` (docs/design.md §13, Issue #1476): the version numbers the feedback button puts in a
 * bug report. `os_version` is the OS version (macOS or Windows) and is null when it could not be read. */
export interface About {
  version: string;
  os_version: string | null;
}
