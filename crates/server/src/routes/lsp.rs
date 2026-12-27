//! `/api/sessions/:id/{lsp/*,source/*}` handlers (see docs/design.md §8,
//! "LSP").
//!
//! Every LSP call here is genuinely async
//! ([`serpiff_core::lsp::LspManager::get`] plus the
//! [`serpiff_lsp::LspServer`] method itself), so — unlike every other
//! route in this crate — it is awaited directly, *not* wrapped in
//! [`crate::blocking`]. Only the sync work around it (turning a request's
//! `line`/`character` into an LSP [`serpiff_lsp::Position`] before the
//! call, and resolving an LSP response's [`serpiff_lsp::Location`]s into
//! [`serpiff_core::refs::DeclRef`]s after it — both of which read the
//! worktree and, for the latter, the diff/store) goes through
//! [`crate::blocking_core`], same as every other route's core access.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use serpiff_core::commit_worktree::{Acquired, CommitWorktreeGuard, WaitError};
use serpiff_core::lsp::{
    CharRange, LspLanguage, LspProgress, LspScope, LspState, LspWarning, WorktreeTexts,
    char_range_from_text, failure_code,
};
use serpiff_core::markdown::Rendered;
use serpiff_core::refs::{CallRef, DeclRef, RefScope, Resolver, SourceFile};
use serpiff_core::session::CheckedCommit;
use serpiff_core::store::{SessionId, SessionKind, SessionRecord, WorktreeMode};

use super::hover_doc::hover_doc;
use crate::call_marks::QueueStatus;
use crate::error::{ApiError, AppPath, AppQuery};
use crate::state::{AppState, TrustCacheEntry};
use crate::{blocking, blocking_core};

/// Issue #164 review "b2": how long a FAILED (or timed-out)
/// `pull_request_author_is_viewer` call is remembered before the next
/// request retries it — see [`TrustCacheEntry::RecentFailure`]'s own doc.
const TRUST_NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(60);

/// Issue #164 review "b2": caps how long [`pull_request_author_is_viewer`]
/// waits on GitHub before giving up — without this, a slow/unreachable
/// GitHub would leave `lsp/status` (polled every 30s by the web) hanging
/// for however long the underlying HTTP client's own timeout is, rather
/// than answering quickly with `untrusted`.
const TRUST_CHECK_TIMEOUT: Duration = Duration::from_secs(5);

/// Query parameters shared by the three `lsp/{hover,definition,calls}`
/// routes: a worktree-relative file and a position in it, in the API's own
/// coordinates (see docs/design.md §8, "座標") — `line` 1-based (matching
/// `DiffRow`'s numbering), `character` 0-based and counted in `char`s, never
/// UTF-16.
#[derive(Debug, Deserialize)]
pub(crate) struct PositionQuery {
    pub path: String,
    pub line: u32,
    pub character: usize,
    /// `commit=<sha>` (docs/design.md §28 "LSP"): read the commit's own
    /// worktree instead of the session's.
    #[serde(default)]
    pub commit: Option<String>,
    /// `snapshot_base=<sha>&snapshot_tree=<sha>` (docs/design.md §69 "作業
    /// ツリーの写し"): a Head request (the session's worktree and language
    /// servers, as ever) whose `in_diff` / `status` are joined against the
    /// snapshot's diff instead of the session's. Both or neither; not with
    /// `commit`.
    #[serde(default)]
    pub snapshot_base: Option<String>,
    #[serde(default)]
    pub snapshot_tree: Option<String>,
}

/// The optional `commit=<sha>` of `lsp/status` and `source`.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct CommitQuery {
    #[serde(default)]
    pub commit: Option<String>,
}

/// `GET /api/sessions/:id/lsp/status` response.
///
/// `enabled` at the top level is the global `[lsp].enabled` switch (docs/design.md
/// §8's "設定") — independent of any one language. The per-language `state`/
/// `reason`/`enabled` backward-compat mirror of `languages["go"]` that used to
/// sit alongside it was removed in Issue #40 stage 2, once the web started
/// reading `languages` itself instead of only ever querying Go.
/// `languages` is the general per-language shape: every language in
/// [`LspLanguage::ALL`] gets an entry, keyed by [`LspLanguage::id`],
/// regardless of whether it's enabled or has ever been used by this session.
#[derive(Debug, Serialize)]
pub(crate) struct StatusResponse {
    enabled: bool,
    languages: HashMap<&'static str, LanguageStatus>,
    /// The PR author's GitHub login (Issue #164 stage 2, docs/design.md §8
    /// "web: 信頼のチップとポップオーバー") — for the trust popover's own
    /// `Author` row. Present ONLY when at least one language in
    /// `languages` is actually `untrusted` this response AND that
    /// session's auto-trust check has actually succeeded (`TrustCacheEntry::
    /// Known` — [`cached_trust_author`]'s own doc): omitted (not merely
    /// `null`, via `skip_serializing_if`) for every other session, and
    /// for an untrusted one whose check failed/timed out or never ran
    /// (auto-trusted sessions never call GitHub at all). Reuses the SAME
    /// cached `pull_request_review_state` call [`session_lsp_trusted`]
    /// already made to decide `untrusted` itself — no extra GitHub round
    /// trip for this field.
    #[serde(skip_serializing_if = "Option::is_none")]
    pr_author: Option<String>,
    /// With `commit=<sha>` (docs/design.md §28 "LSP"): whether the session's
    /// commit worktree is being prepared for that sha right now. Without it
    /// (§42): `true` while a worktree is being assigned, else omitted.
    #[serde(skip_serializing_if = "Option::is_none")]
    preparing: Option<bool>,
    /// `true` for a Head request while the session has no worktree and none is
    /// being assigned (docs/design.md §42); omitted otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    worktree_unassigned: Option<bool>,
}

/// One entry of [`StatusResponse::languages`].
#[derive(Debug, Serialize)]
pub(crate) struct LanguageStatus {
    enabled: bool,
    state: &'static str,
    reason: Option<String>,
    /// [`LspLanguage::extensions`], for the web to show/match against —
    /// see that method's own doc for why it's informational only.
    extensions: &'static [&'static str],
    /// Only while `state` is `ready` and the server is known to answer
    /// incompletely (docs/design.md §8 "Java" → "取り込みの失敗の知らせ",
    /// Issue #316; today only Java). Omitted otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<LspWarning>,
    /// Only while `state` is `failed` and `reason` is one the web branches on
    /// (docs/design.md §3 / §44 "server の `code`", Issue #883): the stable
    /// identifier for it (`cpp_no_compile_commands` / `swift_xcode_required` /
    /// `kotlin_lsp_expired`).
    /// Omitted otherwise; `reason` stays the human-readable English text.
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<&'static str>,
    /// The server's own work (docs/design.md §8 "言語サーバーの進捗", Issue
    /// #1691); [`serpiff_core::lsp::LspManager::progress`] says when there is
    /// one. Omitted otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<LspProgress>,
    /// The files the call marks are resolving or holding back (docs/design.md
    /// §72 "ファイル単位の順番待ち"). Head only; omitted when there are none.
    #[serde(skip_serializing_if = "Option::is_none")]
    call_marks: Option<QueueStatus>,
}

/// `code` of [`LanguageStatus`]: [`failure_code`] of the reason, but only while
/// the server is `Failed` (a reason on any other state isn't a failure).
fn failed_code(state: &LspState, reason: Option<&str>) -> Option<&'static str> {
    (*state == LspState::Failed)
        .then(|| reason.and_then(failure_code))
        .flatten()
}

/// `warning` of [`LanguageStatus`]: the server's, but only while it is `Ready`
/// (a `Starting` / `Off` / `Failed` entry has no answers to be incomplete).
fn ready_warning(
    state: &LspState,
    warning: impl FnOnce() -> Option<LspWarning>,
) -> Option<LspWarning> {
    (*state == LspState::Ready).then(warning).flatten()
}

/// What kind of declaration a [`ThisDecl`] names — the two that carry a
/// polymorphic `this` type. Serialized as `"class"` / `"interface"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ThisDeclKind {
    Class,
    Interface,
}

/// [`HoverResponse::this_decl`]'s value: the declaration a `this` belongs to
/// (docs/design.md §8 "hover の応答"'s `this_decl`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct ThisDecl {
    kind: ThisDeclKind,
    name: String,
}

/// `GET /api/sessions/:id/lsp/hover` response.
#[derive(Debug, Serialize)]
pub(crate) struct HoverResponse {
    /// The FIRST fence in the language server's raw hover Markdown, tagged
    /// with that request's own language ([`super::hover_doc`]'s
    /// `language_fence_tag`), raw (no other processing) —
    /// `HoverTooltip.tsx` highlights this with Shiki itself, same as it
    /// always has. `None` when the hover has no such fence (a language
    /// server always tags a real signature this way in practice, so in
    /// practice this is `None` only alongside an entirely empty hover).
    /// See `super::hover_doc::hover_doc`.
    signature: Option<String>,
    /// Everything else in the hover, cleaned up (generic cleanup — a
    /// secondary fence for Go only, a `---` rule for every language — and,
    /// for Go only, a trailing pkg.go.dev link, all dropped; see
    /// `super::hover_doc::hover_doc`'s own doc) and rendered through
    /// `serpiff_core::markdown::render`. `None` when nothing is left to
    /// show.
    doc: Option<Rendered>,
    range: Option<serpiff_core::lsp::CharRange>,
    /// Where the hovered identifier is *defined* — the language server's
    /// own `textDocument/definition` at the same position, asked for
    /// alongside `hover` (`tokio::join!`, so this route's round trip to the
    /// language server doesn't double) and resolved through the same
    /// [`serpiff_core::refs::resolve`] every `definition`/`calls` target
    /// goes through. `None` when the language server has no definition at
    /// all for this position (a keyword, a literal, plain whitespace, ...) — not merely
    /// when `signature`/`doc` are also empty; the two are independent — and also
    /// when the hovered identifier is its own declaration AND a short
    /// variable declaration's name (`s := ...`, unsuppressed — see
    /// [`HoverSuppressed::DefinitionSite`]/[`is_short_var_decl`]): `resolve`
    /// of that definition location lands on the enclosing function's own
    /// start, which would point the reader right back at the line they're
    /// already reading, so `hover` skips resolving it at all rather than
    /// send a target that just opens the current function.
    target: Option<DeclRef>,
    /// Every place the hovered identifier is defined, resolved like `GET /lsp/definition`'s
    /// `targets` (same order) — only when the language server's `definition` returned two or
    /// more locations (Issue #58, docs/design.md §8 "hover の応答"'s `targets`). Omitted when
    /// there is one or none, for a Go short variable declaration's own name (no `target`
    /// either), and when the hover is `suppressed` (the web shows no tooltip then). `target` is chosen separately, as before; the web only counts these for
    /// `· N definitions` in the tooltip.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    targets: Vec<DeclRef>,
    /// Why the frontend should show NO tooltip for this position, when it
    /// shouldn't — `None` means "show it". See [`HoverSuppressed`] and
    /// [`hover_suppression`] for the two cases and how they're detected.
    suppressed: Option<HoverSuppressed>,
    /// The declaration (class or interface) a hovered polymorphic `this`
    /// belongs to — TypeScript only (Issue #168, #193, docs/design.md §8
    /// "hover の応答"'s `this_decl`). `this: this` / `this` alone doesn't say
    /// WHICH declaration's `this`, so [`hover_this_decl`] fills that in from
    /// the SAME `definition` call `hover` already made (no extra
    /// language-server round trip) — see that function's own doc for the
    /// exact conditions. Omitted (not merely `null`, via
    /// `skip_serializing_if`) whenever any of them don't hold — which is most
    /// hovers, including every non-`this` one and every non-TypeScript one.
    #[serde(skip_serializing_if = "Option::is_none")]
    this_decl: Option<ThisDecl>,
    /// The requested position's own language ([`LspLanguage::id`]:
    /// `"go"`/`"typescript"`), docs/design.md §8. Added in Issue #40 stage 1;
    /// `HoverTooltip.tsx` uses it (stage 2) to pick which Shiki grammar
    /// highlights `signature`.
    language: &'static str,
}

/// Why [`HoverResponse::suppressed`] is set — see [`hover_suppression`],
/// which computes this from the language server's own `definition` answer
/// rather than [`serpiff_core::refs::DeclRef::is_definition_site`]'s
/// `lang`-based declaration-name-span test: that test only exists for a
/// *declaration* (`lang::outline`'s own unit), so it has nothing to say
/// about a function parameter, a struct field, or (Go) a local variable at
/// its own `:=` — none of which `lang` models as a declaration in its own
/// right, but all of which a language server's own `textDocument/definition`
/// correctly resolves right back to themselves. Serialized as the
/// snake_case string (`"definition_site"` / `"builtin"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum HoverSuppressed {
    /// The request position is inside the first `definition` location's
    /// range, in the same file, AND that range is actually a NAME (see
    /// [`is_own_declaration`]'s own doc): the hovered identifier is its own
    /// declaration (a declaration's name, a parameter, a field, a local) —
    /// *except* a short variable declaration's own name (`s := ...`), which
    /// stays unsuppressed: `is_short_var_decl`'s tooltip (`var s
    /// *store.Memory`) is the only way to learn that name's inferred type
    /// without leaving the diff, and the user's 2026-09-19 decision was to
    /// show every `:=` uniformly rather than judge which types are
    /// "obvious" enough to hide. See [`is_short_var_decl`] and
    /// [`hover_suppression`]'s `short_var_decl` parameter.
    DefinitionSite,
    /// The first `definition` location is GOROOT's `builtin/builtin.go` AND
    /// the hover's own rendered signature is NOT a `func` — i.e. it
    /// documents a builtin type (`type int int`, `type error interface
    /// {...}`, ...) or a predeclared value (`var nil Type`,
    /// `const true untyped bool = ...`, `const iota untyped int = ...`).
    /// See [`signature_is_builtin_func`]. A builtin *function* (`len`,
    /// `append`, `make`, `panic`, ...) still resolves to this same file but
    /// keeps its tooltip: only a builtin type or value (never a function)
    /// is noise for a Go reviewer, per the user's 2026-09-19 decision.
    Builtin,
}

/// `GET /api/sessions/:id/lsp/definition` response; `lsp/implementation`
/// answers the same shape.
#[derive(Debug, Serialize)]
pub(crate) struct DefinitionResponse {
    targets: Vec<DeclRef>,
}

/// `GET /api/sessions/:id/lsp/calls` response.
#[derive(Debug, Serialize)]
pub(crate) struct CallsResponse {
    from: DeclRef,
    to: Vec<CallRef>,
}

/// `GET /api/sessions/:id/lsp/callers` response.
#[derive(Debug, Serialize)]
pub(crate) struct CallersResponse {
    target: DeclRef,
    callers: Vec<CallRef>,
}

/// `GET /api/sessions/:id/lsp/usages` response.
#[derive(Debug, Serialize)]
pub(crate) struct UsagesResponse {
    target: DeclRef,
    usages: Vec<CallRef>,
}

/// `GET /api/sessions/:id/lsp/status`: never errors over any language
/// server's own state (that's the whole point of this route) — 404 only if
/// the session itself doesn't exist.
pub(crate) async fn status(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<CommitQuery>,
) -> Result<Json<StatusResponse>, ApiError> {
    let id = SessionId(id);
    let session = session_record(&state, id).await?;
    // `commit=<sha>` (docs/design.md §28 "LSP"): only the sha is checked
    // (404) and the Commit scope's servers are reported. No worktree is
    // created or switched here — the web asks every 30 seconds; a request
    // that reads code (hover, ...) is what prepares it.
    let commit = match q.commit.as_deref() {
        Some(sha) => Some(check_commit(&state, id, sha).await?),
        None => None,
    };
    let scope = if commit.is_some() {
        LspScope::Commit
    } else {
        LspScope::Head
    };

    let mut languages = HashMap::with_capacity(LspLanguage::ALL.len());
    // Issue #164 stage 2: whether ANY language ended up `untrusted` this
    // response — gates `pr_author` below (`StatusResponse::pr_author`'s own
    // doc). Tracked here rather than re-deriving it from `languages` after
    // the loop, since `LanguageStatus::state` is already a bare `&'static
    // str` by the time it's inserted, not worth pattern-matching back.
    let mut any_untrusted = false;
    for language in LspLanguage::ALL {
        let enabled = state.lsp.is_language_enabled(language);
        // `state`/`failure` are meaningless (and not attempted) when
        // disabled — no (session, language) `LspManager` entry is ever
        // created while it's disabled (see `LspManager::get`'s doc), so
        // there is nothing to report beyond `Off`. An untrusted session
        // (Rust and Kotlin — `LspLanguage::requires_trust`, docs/design.md
        // §8 "信頼") never gets that far either: no process has ever been
        // spawned for it, so its state is reported as `untrusted` rather
        // than whatever `Off` would otherwise say.
        let (state_str, reason, warning, code): (
            &'static str,
            Option<String>,
            Option<LspWarning>,
            Option<&'static str>,
        ) = if !enabled {
            (lsp_state_str(LspState::Off), None, None, None)
        } else if language.requires_trust() && !session_lsp_trusted(&state, &session).await {
            any_untrusted = true;
            ("untrusted", None, None, None)
        } else {
            // The Commit scope's servers belong to the sha the worktree was
            // last checked out at: for any other commit they say nothing
            // (docs/design.md §28 "LSP"), so `off` — which is also what the
            // next request's start-up reports.
            let belongs = commit.as_ref().is_none_or(|checked| {
                state.commit_worktrees.checked_out(id).as_ref() == Some(&checked.commit)
            });
            if belongs {
                let server_state = state.lsp.state(id, scope, language);
                let reason = state.lsp.failure(id, scope, language);
                let code = failed_code(&server_state, reason.as_deref());
                (
                    lsp_state_str(server_state.clone()),
                    reason,
                    ready_warning(&server_state, || state.lsp.warning(id, scope, language)),
                    code,
                )
            } else {
                (lsp_state_str(LspState::Off), None, None, None)
            }
        };
        // Only for a state read from a server of this scope above.
        let progress = matches!(state_str, "starting" | "ready")
            .then(|| state.lsp.progress(id, scope, language))
            .flatten();
        let call_marks = commit
            .is_none()
            .then(|| state.call_marks.queue_status(id, language, Instant::now()))
            .flatten();
        languages.insert(
            language.id(),
            LanguageStatus {
                enabled,
                state: state_str,
                reason,
                extensions: language.extensions(),
                warning,
                code,
                progress,
                call_marks,
            },
        );
    }

    // `session_lsp_trusted`'s own call above (inside the loop, for
    // whichever language `requires_trust()`) is what populated
    // `lsp_trust_cache` for this session, if anything did — reading it back
    // here costs nothing further (see `cached_trust_author`'s own doc).
    let pr_author = if any_untrusted {
        cached_trust_author(&state.lsp_trust_cache, id)
    } else {
        None
    };

    // Read once for both fields below.
    let no_worktree = session.worktree_path.as_os_str().is_empty();
    let assigning = state.service.is_assigning(id);
    Ok(Json(StatusResponse {
        enabled: state.lsp.is_enabled(),
        languages,
        pr_author,
        preparing: match &commit {
            Some(checked) => Some(state.commit_worktrees.is_preparing(id, &checked.commit)),
            // Head (§42): only while a worktree is being assigned.
            None => (no_worktree && assigning).then_some(true),
        },
        // Head (§42): no worktree and no assignment under way.
        worktree_unassigned: (commit.is_none() && no_worktree && !assigning).then_some(true),
    }))
}

/// `POST /api/lsp/{lang}/retry` (Issue #130 stage 1, docs/design.md §8's
/// "Language Server が無いときの提案"): resets every session's
/// [`LspState::Failed`] entry for `lang` back to `Off`
/// ([`serpiff_core::lsp::LspManager::reset_failed`]) — for a reader who
/// just installed/upgraded that language's server from the header bar's
/// own missing-language prompt (`components/DiffView/LspSetupNotice.tsx`).
/// Doesn't itself start anything;
/// the next hover/peek/Calls request for that (session, language) pair
/// lazily spawns, same as any other `Off` entry.
///
/// Deliberately NOT under `/api/sessions/:id/...` like every other `lsp/*`
/// route in this module: the missing binary this fixes was never a
/// per-session problem (see `LspManager::reset_failed`'s own doc), so there
/// is no session id to name here at all.
///
/// 404 for a `lang` not in [`LspLanguage::ALL`] — there is no `FromStr` for
/// it elsewhere in this codebase, so this route does its own lookup by
/// [`LspLanguage::id`] rather than adding one just for this.
///
/// The notice row's own Retry (Issue #291) uses [`retry_start`] instead,
/// which does this same reset and then starts the language in place.
pub(crate) async fn retry(
    State(state): State<AppState>,
    AppPath(lang): AppPath<String>,
) -> Result<StatusCode, ApiError> {
    let language = language_by_id(&lang)?;
    state.lsp.reset_failed(language);
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/sessions/{id}/lsp/{lang}/retry[?commit=<sha>]` response
/// (Issue #291): `state` is [`lsp_state_str`], the same words `lsp/status`
/// uses; `reason` is the failure text of a `failed` one.
#[derive(Debug, Serialize)]
pub(crate) struct RetryStartResponse {
    state: &'static str,
    reason: Option<String>,
}

impl RetryStartResponse {
    fn new(state: &'static str, reason: Option<String>) -> Json<Self> {
        Json(Self { state, reason })
    }
}

/// `POST /api/sessions/{id}/lsp/{lang}/retry[?commit=<sha>]` (Issue #291,
/// docs/design.md §8 "その場で起動する Retry"): [`retry`]'s reset of every
/// session's `Failed` entry for `lang` ([`serpiff_core::lsp::LspManager::reset_failed`]),
/// and then the start of `id`'s own server for `lang` in place, so the notice
/// row's Retry can report the result without waiting for the reader to hover
/// something. The old [`retry`] stays as it was.
///
/// 404 for an unknown `lang`, session or `commit` (checked like `lsp/status`
/// does, [`check_commit`]). With `commit`, a worktree still being prepared is
/// waited for (`acquire_wait`, like `source`; a hover answers 503 there, but
/// this POST is asked for the result of the press); a failed preparation is
/// the same 503 `failed` a hover gives, and a removed session a 404. Without
/// `commit`, the repository's setup script running in the session's worktree
/// is a 503 `starting` with `preparing: "setup"` (docs/design.md §39), before
/// anything is started.
/// Everything below answers 200 with [`RetryStartResponse`]:
/// - `off`, nothing started: the language is disabled, or it
///   [`LspLanguage::requires_trust`] and the session is not trusted (the
///   reset above still happened);
/// - `starting`, nothing started by this POST: another request already
///   started the server (its state is returned as it is, so this POST does not
///   sit through that request's index);
/// - `failed` with `reason`: the start failed;
/// - otherwise the server was `off`: [`start_until_settled`] is spawned (the
///   same watcher the trust kick-off uses, dropped on shutdown the same way,
///   Issue #601) and this POST waits for the first of "the process started"
///   (`ensure_started` returned `Ok`: usually `starting` or `ready`), "the
///   watcher saw someone else's start under way (`starting`)" and "the
///   watcher ended" (`ready`, `failed` after its consecutive attempts, or
///   settled some other way), then reports the state. The watcher goes on
///   after the response, to `ready` / `failed`, and `lsp/status` polling picks
///   that up.
///
/// A commit worktree's guard is held only until this returns, like a hover's
/// (the watcher does not hold it: that would keep the worktree from being
/// switched for the whole index, and a server in the Commit scope already
/// outlives the request that started it).
pub(crate) async fn retry_start(
    State(state): State<AppState>,
    AppPath((id, lang)): AppPath<(i64, String)>,
    AppQuery(q): AppQuery<CommitQuery>,
) -> Result<Json<RetryStartResponse>, ApiError> {
    let language = language_by_id(&lang)?;
    let id = SessionId(id);
    let session = session_record(&state, id).await?;
    let checked = match q.commit.as_deref() {
        Some(sha) => Some(check_commit(&state, id, sha).await?),
        None => None,
    };
    state.lsp.reset_failed(language);

    if !state.lsp.is_language_enabled(language)
        || (language.requires_trust() && !session_lsp_trusted(&state, &session).await)
    {
        return Ok(RetryStartResponse::new(lsp_state_str(LspState::Off), None));
    }

    let scope = match checked {
        None => {
            require_head_worktree(&state, &session)?;
            require_setup_finished(&state, id)?;
            Scope::head(&session)
        }
        Some(checked) => {
            let target = {
                let session = session.clone();
                let sha = checked.commit.clone();
                blocking(&state.service, move |service| {
                    service.commit_worktree_target(&session, sha)
                })
                .await?
            };
            let guard = state
                .commit_worktrees
                .acquire_wait(&state.lsp, &target)
                .await
                .map_err(|e| match e {
                    WaitError::Failed(reason) => ApiError::lsp_unavailable("failed", Some(reason)),
                    WaitError::Removed => removed_session(id),
                })?;
            Scope {
                lsp: LspScope::Commit,
                commit: Some(checked),
                worktree: guard.path().to_path_buf(),
                _guard: Some(guard),
            }
        }
    };

    let scope_kind = scope.lsp;
    let server = lsp_server(&state, id, &session, language, &scope).await?;
    let current = server.state();
    if current != LspState::Off {
        return Ok(RetryStartResponse::new(
            lsp_state_str(current),
            server.failure(),
        ));
    }

    // Read before the task first runs, so a `stop()` in between is not missed.
    let generation = server.generation();
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let watcher_state = state.clone();
    let watcher_server = std::sync::Arc::clone(&server);
    tokio::spawn(async move {
        tokio::select! {
            biased;
            _ = watcher_state.shutdown.cancelled() => {}
            _ = start_until_settled(
                watcher_state.clone(),
                id,
                scope_kind,
                language,
                watcher_server,
                generation,
                Some(started_tx),
            ) => {}
        }
    });
    // `Ok` (started) and `Err` (the watcher ended and dropped the sender) both
    // mean the wait is over.
    let _ = started_rx.await;

    Ok(RetryStartResponse::new(
        lsp_state_str(server.state()),
        server.failure(),
    ))
}

/// Looks up `lang` (a `{lang}` path segment) against [`LspLanguage::ALL`] by
/// [`LspLanguage::id`], 404ing for anything else — there is no `FromStr` for
/// [`LspLanguage`] elsewhere in this codebase, so every top-level
/// `/api/lsp/{lang}/...` route (this module's own [`retry`], and
/// `routes::lsp_install`'s `install_plan`/`install`, Issue #130 stage 2)
/// does this same lookup rather than each adding its own.
pub(crate) fn language_by_id(lang: &str) -> Result<LspLanguage, ApiError> {
    LspLanguage::ALL
        .into_iter()
        .find(|l| l.id() == lang)
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::NOT_FOUND,
                format!("unknown LSP language: {lang}"),
            )
        })
}

/// `X-Serpiff-Trust` header name/value [`trust`] requires — same
/// reasoning as `routes::lsp_install`'s own `X-Serpiff-Install`
/// (docs/design.md §8 "信頼"/"段階 2"「なぜヘッダーが要るか」): a plain
/// cross-site `<form>`/no-cors `fetch` `POST` can't set a custom header,
/// so requiring this one rules out another site silently trusting a
/// session's Rust integration on the reader's behalf.
const TRUST_HEADER_NAME: &str = "x-serpiff-trust";
const TRUST_HEADER_VALUE: &str = "1";

/// `POST /api/sessions/:id/lsp/trust` (docs/design.md §8 "信頼", Issue
/// #164): marks `id` trusted for a language whose
/// [`LspLanguage::requires_trust`] is `true` (Rust) — see
/// [`serpiff_core::store::Store::set_lsp_trusted`]. Once that's recorded,
/// kicks off (fire-and-forget, [`spawn_trust_requiring_languages`]) that
/// same session's trust-requiring, enabled language(s) starting up in the
/// background — review "a1": without this, `lsp/status` would sit at
/// `Off` (not `Starting`) until some UNRELATED request happened to touch
/// this session's Rust files, which the trust popover has no way to
/// guarantee ever happens on its own, so "Starting rust-analyzer" would
/// spin forever. This route itself still returns as soon as the trust
/// flag is written — it does not wait for that startup (rust-analyzer's
/// own handshake can take many seconds, docs/design.md §8's own measured
/// numbers) — the reader's already-polling `lsp/status` (2s while
/// `starting`) picks the transition up.
///
/// 403 without the exact `X-Serpiff-Trust: 1` header
/// ([`require_trust_header`]), checked BEFORE anything else — mirrors
/// `routes::lsp_install::install`'s own `X-Serpiff-Install` check, and for
/// the same reason. 404 for an unknown session, same as every other
/// session route ([`serpiff_core::store::Store::set_lsp_trusted`] itself
/// reports that). There is no untrust API — see that method's own doc.
pub(crate) async fn trust(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    headers: axum::http::HeaderMap,
) -> Result<StatusCode, ApiError> {
    require_trust_header(&headers)?;
    let id = SessionId(id);
    blocking(&state.service, move |service| {
        service.store().set_lsp_trusted(id)
    })
    .await?;
    spawn_trust_requiring_languages(state, id);
    Ok(StatusCode::NO_CONTENT)
}

/// [`trust`]'s own background kickoff (Issue #164 review "a1") — detached
/// via `tokio::spawn` (never awaited by [`trust`] itself, so its 204
/// response isn't held up by however long a real rust-analyzer startup
/// takes) for every language that ALL of the following hold:
/// [`LspLanguage::requires_trust`], currently enabled
/// ([`serpiff_core::lsp::LspManager::is_language_enabled`]), and — review
/// fix m2, 2026-09-29 — [`session_has_language_file`]: the session's own
/// diff actually touches at least one file of that language. Without that
/// last check, trusting a Rust-only PR (or a Storybook trust, which reuses
/// this same [`session_lsp_trusted`] check) would ALSO start kotlin-lsp
/// and sourcekit-lsp for it (Issue #246: and trusting a Swift PR would
/// start rust-analyzer) — and with `max_servers: 1` for Rust, Kotlin and
/// Swift (docs/design.md §8), that spurious start would immediately LRU-evict
/// some OTHER session's already-warm server of that language for no
/// reason. When the diff itself can't be read, the third check can't be
/// answered, so it falls to the starting side (Issue #263; see the comment
/// at that branch). A language that gets past these checks is started by
/// [`start_until_settled`] (one task per language), which calls
/// [`serpiff_lsp::LspServer::ensure_started`] (see its own doc) while the
/// state is `off`, and watches it until the language is `ready` or `failed`
/// (Issue #602, #632). Failures are only logged:
/// the original POST can't be reported back to any more, and the `lsp/status`
/// poll surfaces the actual outcome.
///
/// Re-reads the session record itself, rather than reusing one [`trust`]
/// already has, since this task can genuinely outlive that handler — a
/// `worktree_path`/`repo_id` captured before the session was (hypothetically)
/// deleted out from under this task would be the wrong thing to spawn
/// against; re-reading means a vanished session is simply logged and
/// skipped instead.
fn spawn_trust_requiring_languages(state: AppState, id: SessionId) {
    tokio::spawn(async move {
        // Gives up as soon as shutdown is signalled (docs/design.md §21,
        // Issue #601): shutdown cancels `state.shutdown` BEFORE
        // `LspManager::stop_all` drains the servers, so a startup that got
        // past this point could register and start a server AFTER the drain,
        // and nothing would stop it. `biased` so a cancel that has already
        // happened wins over a body that is ready.
        tokio::select! {
            biased;
            _ = state.shutdown.cancelled() => {
                tracing::debug!(
                    session_id = id.0,
                    "trust: shutting down; skipping the background startup"
                );
            }
            _ = trust_startup_body(&state, id) => {}
        }
    });
}

async fn trust_startup_body(state: &AppState, id: SessionId) {
    // The setup script is running (docs/design.md §39): nothing starts now,
    // and the next request after it starts the servers it needs.
    if state.setup.is_running(id) {
        return;
    }
    let session = match session_record(state, id).await {
        Ok(session) => session,
        Err(e) => {
            // `ApiError` has no `Display` impl (only `Debug`) — `?e`,
            // not `%e`.
            tracing::warn!(
                error = ?e,
                session_id = id.0,
                "trust: session vanished before its background startup could run"
            );
            return;
        }
    };
    for language in LspLanguage::ALL {
        if !language.requires_trust() || !state.lsp.is_language_enabled(language) {
            continue;
        }
        match session_has_language_file(state, &session, language).await {
            Ok(true) => {}
            Ok(false) => continue,
            Err(e) => {
                // Issue #263: the diff can't be read right now, so
                // whether it touches this language can't be checked.
                // Trust was pressed (from the LSP chip or the Storybook
                // panel, both only offered while the reader is looking
                // at the diff), and not starting would leave the
                // language `off` and the web's `Starting …` stuck — so
                // start it. If it comes up it becomes `ready` and
                // `Starting …` goes away; if not, `start_until_settled`
                // retries the failure as it does for a readable diff
                // (`off` in between, `failed` after consecutive failures).
                // Accepted cost: only while the diff is unreadable, a
                // language the diff doesn't touch may be started too,
                // including heavy jdtls / Roslyn, or C++, which goes
                // `failed` at once without a `compile_commands.json`.
                // Each language starts in its own task, so those
                // starts run in parallel.
                tracing::warn!(
                    error = ?e,
                    session_id = id.0,
                    language = language.id(),
                    "trust: could not check whether the diff touches this language; \
                     starting it anyway"
                );
            }
        }
        // The setup script began since the check above: nothing starts.
        let Ok(server) = lsp_server(state, id, &session, language, &Scope::head(&session)).await
        else {
            continue;
        };
        // One task per language: a language that keeps failing waits
        // out its retry intervals without holding up the next one.
        // The generation is read here, before the task first runs, so a
        // `stop()` (an eviction, say) in between is not missed.
        let generation = server.generation();
        // Each task gives up on shutdown for the same reason as
        // [`spawn_trust_requiring_languages`] (Issue #601): its retries
        // could otherwise start a server after `stop_all` drained them.
        let state = state.clone();
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = state.shutdown.cancelled() => {}
                _ = start_until_settled(state.clone(), id, LspScope::Head, language, server, generation, None) => {}
            }
        });
    }
}

/// How long [`start_until_settled`] waits between two looks at the state
/// (Issue #602, #291).
const START_RETRY_INTERVAL: Duration = Duration::from_secs(1);

/// The start of one language, for [`spawn_trust_requiring_languages`] (Issue
/// #602, #632, docs/design.md §8 "信頼") and for [`retry_start`] (Issue #291,
/// §8 "その場で起動する Retry"): watches it until the language is `ready`
/// or `failed`, looking every [`START_RETRY_INTERVAL`]. The web keeps
/// showing `Starting …` for any state but `ready` / `failed`, so it must not
/// stop at `off`, which a start leaves behind in two ways: a failed
/// `initialize` (only the last of those consecutive failures makes it
/// `failed`), and a process that answered `initialize` and then died before
/// `ready` ([`serpiff_lsp::LspServer::state`] reaps it back to `off`).
///
/// [`serpiff_lsp::LspServer::ensure_started`] is called only while the state
/// is `off`; `starting` is only watched. Each failed `ensure_started` and each
/// `off` seen after an `Ok` one (the process died) counts as one failure; the
/// look that sees such a death starts nothing, the next one does.
/// This count lives in this task alone and ends with it. At
/// [`serpiff_lsp::MAX_CONSECUTIVE_START_FAILURES`] it gives up by
/// [`serpiff_lsp::LspServer::fail_if_off`] (a no-op if `serpiff-lsp` already
/// made the state `failed` with its own reason, which then stays).
///
/// Swift (a readiness request) is counted twice, here and by `serpiff-lsp`
/// (it counts a death before the request is answered). Whichever reaches the
/// limit first, the language ends `failed`; at worst `serpiff-lsp` overwrites
/// the reason afterwards. The two counts need not agree: a start a reader's
/// request began is counted by `serpiff-lsp` only, and when a retry here has
/// moved the spawn attempt on before the readiness failure is handled,
/// `serpiff-lsp` does not count it.
///
/// At the limit this task does not just return when `fail_if_off` misses: it
/// keeps watching, starting nothing, and tries again at each `off`.
///
/// Stops early when waiting would be pointless or unwanted: the state became
/// `ready` / `failed` some other way (the reader's own request), the session
/// was deleted, the language was disabled, or the server was restarted /
/// stopped (its [`serpiff_lsp::LspServer::generation`] changed since the
/// caller read it, before spawning this task — that reset is not ours to
/// undo). The caller also drops it on shutdown (Issue #601). Failures are only
/// logged; the trust kick-off's `POST` and [`retry_start`]'s response (once it
/// has been released, below) have long been answered.
///
/// `started_signal` (Issue #291): [`retry_start`] waits on it so that its
/// response can say "the process is up" without waiting out the index. It is
/// sent once, the first time [`serpiff_lsp::LspServer::ensure_started`]
/// returns `Ok` OR the state is seen `starting`: someone else's start (a
/// hover, the trust watcher) got in between the caller's look at `off` and
/// this task's first one, and this task only starts at `off`, so without the
/// second case the waiter would sit through that start's whole index. As at
/// the top of [`retry_start`], a start already under way is left to the
/// header's `Starting …`. A sender dropped without sending (this task ended
/// first: settled, given up, or dropped on shutdown) is the other way the
/// waiter is released. The trust side passes `None`.
///
/// This task does not hold a commit worktree's guard (Issue #291): that would
/// keep the worktree from being switched for the whole index. A switch
/// restarts the scope (`restart_scope` changes the generation), which ends
/// this task. Two watchers for one server (two Retry presses) are serialized
/// by the server's `start_lock`, but each counts the failures it sees, so
/// they can reach `failed` earlier than one would, and the second `POST`'s
/// `reset_failed` can undo a `Failed` the first one set. Both are accepted.
async fn start_until_settled(
    state: AppState,
    id: SessionId,
    scope: LspScope,
    language: LspLanguage,
    server: std::sync::Arc<serpiff_lsp::LspServer>,
    generation: u64,
    mut started_signal: Option<tokio::sync::oneshot::Sender<()>>,
) {
    let max = serpiff_lsp::MAX_CONSECUTIVE_START_FAILURES;
    let mut failures: u32 = 0;
    // Whether any of them was a failed `ensure_started` (not a death), and
    // the latest one's text, for the reason given up with.
    let mut start_failed = false;
    let mut last = String::new();
    // The previous `ensure_started` returned `Ok`: `off` now means the
    // process died on the way to `ready`.
    let mut started = false;
    // Set at the limit: the reason to give up with. Giving up can miss (a
    // reader's request began a start, so the state is `starting`, not `off`),
    // and that start may die too with nobody left to count it. So the task
    // keeps watching, no longer starting anything, and tries again at the
    // next `off` until `fail_if_off` takes or it is settled.
    let mut gave_up: Option<String> = None;
    loop {
        if start_is_settled(&state, id, scope, language, &server, generation).await {
            return;
        }
        if server.state() == LspState::Starting
            && let Some(signal) = started_signal.take()
        {
            let _ = signal.send(());
        }
        if server.state() == LspState::Off {
            if let Some(reason) = &gave_up {
                if server.fail_if_off(generation, reason.clone()) {
                    return;
                }
            } else {
                if started {
                    started = false;
                    failures += 1;
                    last = "exited before it was ready".to_string();
                    tracing::warn!(
                        session_id = id.0,
                        language = language.id(),
                        attempt = failures,
                        "lsp start: the language server exited before it was ready"
                    );
                } else {
                    match server.ensure_started().await {
                        Ok(()) => {
                            started = true;
                            // The first success only: a later one (the
                            // process died, was started again) has nobody
                            // left waiting.
                            if let Some(signal) = started_signal.take() {
                                let _ = signal.send(());
                            }
                        }
                        Err(e) => {
                            failures += 1;
                            start_failed = true;
                            last = e.to_string();
                            tracing::warn!(
                                error = %e,
                                session_id = id.0,
                                language = language.id(),
                                attempt = failures,
                                "lsp start: background startup attempt did not succeed"
                            );
                        }
                    }
                }
                if failures >= max {
                    let reason = if start_failed {
                        format!(
                            "the language server failed to start or exited before it was \
                             ready ({failures} times); last: {last}"
                        )
                    } else {
                        format!("the language server exited before it was ready ({failures} times)")
                    };
                    if server.fail_if_off(generation, reason.clone()) {
                        return;
                    }
                    gave_up = Some(reason);
                }
            }
        }
        // Settled by the attempt just made (`serpiff-lsp` failed it on its own,
        // say): no point in sleeping a whole interval first.
        if start_is_settled(&state, id, scope, language, &server, generation).await {
            return;
        }
        tokio::time::sleep(START_RETRY_INTERVAL).await;
    }
}

/// Whether [`start_until_settled`] should stop trying — see its doc for the
/// reasons.
async fn start_is_settled(
    state: &AppState,
    id: SessionId,
    scope: LspScope,
    language: LspLanguage,
    server: &serpiff_lsp::LspServer,
    generation: u64,
) -> bool {
    // The setup script runs in the Head scope's worktree (docs/design.md §39):
    // nothing starts until it is over; the next request starts the server.
    (scope == LspScope::Head && state.setup.is_running(id))
        || server.generation() != generation
        || matches!(server.state(), LspState::Ready | LspState::Failed)
        || !state.lsp.is_language_enabled(language)
        || session_record(state, id).await.is_err()
}

/// Whether `session`'s own diff (`merge_base_sha`..`head_sha`) touches at
/// least one file [`LspLanguage::matches`] — [`spawn_trust_requiring_languages`]'s
/// own gate (review fix m2). Computed from
/// [`serpiff_core::git::Repo::diff_name_status`] directly — the same
/// primitive `SessionService::list_files` itself is built on — rather than
/// `list_files` (blob reads, declaration parsing, DB joins for every
/// file's Viewed state): this only ever needs path STRINGS, so the much
/// cheaper, single-git-invocation call is enough.
async fn session_has_language_file(
    state: &AppState,
    session: &SessionRecord,
    language: LspLanguage,
) -> Result<bool, ApiError> {
    let repo_id = session.repo_id;
    let merge_base_sha = session.merge_base_sha.clone();
    let head_sha = session.head_sha.clone();
    blocking(&state.service, move |service| {
        let repo = service
            .store()
            .get_repo(repo_id)?
            .ok_or(serpiff_core::Error::NotFound("repo", repo_id.0))?;
        let git_repo = serpiff_core::session::open_registered_clone(&repo.path)?;
        let changes = git_repo.diff_name_status(&merge_base_sha, &head_sha)?;
        Ok(changes.iter().any(|change| language.matches(&change.path)))
    })
    .await
}

/// [`trust`]'s own header check — see [`TRUST_HEADER_NAME`]'s doc.
fn require_trust_header(headers: &axum::http::HeaderMap) -> Result<(), ApiError> {
    let has_header = headers
        .get(TRUST_HEADER_NAME)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == TRUST_HEADER_VALUE);
    if has_header {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("missing or invalid {TRUST_HEADER_NAME} header"),
        ))
    }
}

/// `GET /api/sessions/:id/lsp/hover?path=&line=&character=`.
///
/// Reads `path` exactly once (via [`serpiff_core::lsp::resolve_request_position`]):
/// the same text is reused for `range` (via
/// [`serpiff_core::lsp::char_range_from_text`]) instead of reading the file
/// again.
///
/// `hover` and `definition` are asked of the language server concurrently
/// (`tokio::join!`) rather than one after the other — this route needs both
/// (the signature/doc, and where the hovered identifier is actually
/// defined), and the server answers each independently of the other, so
/// there's nothing to be gained from serializing the two round trips.
pub(crate) async fn hover(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<PositionQuery>,
) -> Result<Json<HoverResponse>, ApiError> {
    let id = SessionId(id);
    let session = session_record(&state, id).await?;
    require_enabled(&state)?;

    let (scope, pos, text, language) = begin_request(&state, &session, &q).await?;
    let worktree = scope.worktree.clone();
    let commit = scope.commit.clone();
    let server = lsp_server(&state, id, &session, language, &scope).await?;
    let foreground = server.foreground();
    let (hover, definition) = tokio::join!(
        server.hover(Path::new(&q.path), pos),
        server.definition(Path::new(&q.path), pos),
    );
    drop(foreground);
    let hover = hover.map_err(|e| map_lsp_error(&server, e))?;
    // docs/design.md §8 "Java" → "hover の応答": jdtls answers `contents: ""`
    // (or an empty array) instead of `null` when it can't resolve — no hover,
    // same as `null`.
    let hover = drop_blank_java_hover(hover, language);
    // docs/design.md §8 "Perl" → "hover の応答": a built-in function's hover
    // that is only a `*from perlfunc.pod (…)*` line is no hover, same as `null`.
    let hover = drop_perl_builtin_hover(hover, language);
    // The language server has no definition at all for a lot of positions
    // (a keyword, a literal, whitespace, ...); that's not an error, just an
    // empty list —
    // `target` ends up `None` for those, same as this crate's other
    // `Location`-shaped LSP responses.
    let locations = definition.map_err(|e| map_lsp_error(&server, e))?;

    // Whether the first `definition` location is the request position's own
    // declaring occurrence, and — only when it is, AND the language is Go
    // (review fix r6: `:=` is a Go-only shape, so this is skipped entirely
    // for any other language rather than relying on `is_short_var_decl`'s
    // text match to simply never fire on non-Go syntax) — whether that
    // occurrence is a short variable declaration's name (the one case a
    // same-position "own declaration" still shows its tooltip; see
    // `HoverSuppressed::DefinitionSite`'s doc and `is_short_var_decl`).
    // Computed once here, outside `blocking_core`, and reused for both
    // `suppressed` and (below) whether `target` should resolve at all.
    let own_declaration = locations
        .first()
        .is_some_and(|loc| is_own_declaration(&q.path, pos, loc, &text));
    let short_var_decl = language == LspLanguage::Go
        && own_declaration
        && locations
            .first()
            .is_some_and(|loc| is_short_var_decl_at(&text, loc));

    let contents_for_suppression = hover.as_ref().map(|h| h.contents.as_str()).unwrap_or("");
    let suppressed = hover_suppression(
        &q.path,
        pos,
        locations.first(),
        contents_for_suppression,
        short_var_decl,
        language,
        &text,
    );
    let range = hover
        .as_ref()
        .and_then(|h| h.range)
        .map(|r| serpiff_core::lsp::char_range_from_text(&text, r));
    let contents = hover.map(|h| h.contents).unwrap_or_default();
    let (signature, doc) = hover_doc(&contents, language);
    // Issue #168/#193, docs/design.md §8 "hover の応答"'s `this_decl`: reuses
    // the SAME `definition` answer (`locations`) and the just-extracted
    // `signature` — no extra language-server round trip. The location it is
    // read from (see [`pick_this_location`]) is also where `target` resolves,
    // so the band and the location line never disagree.
    let this_loc = pick_this_location(&locations, &q.path, pos);
    let this_decl = hover_this_decl(language, signature.as_deref(), this_loc, &q.path, &text);
    let target_ref = hover_target_location(this_decl.as_ref(), this_loc, &locations);
    // `target_ref` is one of `locations`: its index picks `target` out of the batch below.
    let target_idx = target_ref.and_then(|t| locations.iter().position(|l| std::ptr::eq(l, t)));
    let target_loc = target_ref.cloned();
    // `targets` is only for two or more locations, and not where the web shows no tooltip at all
    // (`suppressed`) or `target` is skipped (a `:=` name).
    let want_targets = locations.len() >= 2 && suppressed.is_none() && !short_var_decl;
    let response = blocking_core(&state.service, move |service| {
        // A short variable declaration's own name skips `target` entirely
        // (see `HoverResponse::target`'s doc) rather than resolving to the
        // enclosing function's own start.
        let (target, targets) = if want_targets {
            // Resolved once, as the `definition` route does; `target` is its element for
            // `target_idx`.
            let all = serpiff_core::refs::resolve_many(
                service,
                id,
                ref_scope(&commit),
                &worktree,
                &locations,
            )?;
            (target_idx.map(|i| all[i].clone()), all)
        } else if short_var_decl {
            (None, Vec::new())
        } else {
            // One location at most: the same `resolve` (a thin wrapper over the batch
            // `resolve_many`) every other Location-shaped result in this crate goes through.
            let target = target_loc
                .as_ref()
                .map(|loc| {
                    serpiff_core::refs::resolve(service, id, ref_scope(&commit), &worktree, loc)
                })
                .transpose()?;
            (target, Vec::new())
        };
        Ok(HoverResponse {
            signature,
            doc,
            range,
            target,
            targets,
            suppressed,
            this_decl,
            language: language.id(),
        })
    })
    .await
    .map_err(ApiError::from)?;

    Ok(Json(response))
}

/// Whether the frontend should show NO tooltip for a hover at `pos` in
/// `request_path` — see [`HoverSuppressed`] — decided from `first`
/// (`locations.first()` of the paired `definition` call, already resolved
/// before entering [`blocking_core`], so this can run as a plain, testable
/// function rather than inside the closure) and `contents` (the paired
/// `hover` call's own Markdown, or `""` if the language server returned
/// none).
///
/// - [`HoverSuppressed::DefinitionSite`] when `first` [`is_own_declaration`]
///   of the request position, UNLESS `language` is [`LspLanguage::Go`] AND
///   `short_var_decl` says that occurrence is a short variable
///   declaration's own name — that one case stays unsuppressed (see
///   [`HoverSuppressed::DefinitionSite`]'s doc and [`is_short_var_decl`]);
///   Go's `:=` exception doesn't apply to any other language
///   (docs/design.md §8). `short_var_decl` is meaningless (and ignored)
///   when `first` isn't actually the own declaration, or `language` isn't
///   Go; the caller ([`hover`]) only bothers computing it for Go's own
///   `:=` shape.
/// - [`HoverSuppressed::Builtin`] — Go only — when `first`'s location is
///   GOROOT's `builtin/builtin.go` — an *absolute* path (see
///   [`serpiff_lsp::Location`]'s doc — relative only when under the
///   worktree root) whose last two components are `builtin/builtin.go`
///   ([`Path::ends_with`], component-wise; the absolute check matters,
///   since a repo's own relative `builtin/builtin.go` must never be
///   mistaken for GOROOT's) — AND `contents`' own signature is not a
///   `func` (see [`signature_is_builtin_func`]): a builtin type or value,
///   never a builtin function. TypeScript has no equivalent notion yet
///   (docs/design.md §8: judged once TypeScript hovers are seen in
///   practice), so this never fires for any other language.
/// - `None` when `first` is `None` (empty `locations`), or neither case
///   holds.
///
/// `DefinitionSite` takes precedence when both somehow hold at once (they
/// can't in practice: GOROOT's `builtin.go` is never `request_path`).
///
/// `text` is the request file's own text (already read by
/// [`resolve_request_position`], same as `hover`'s own `text`) — passed
/// through to [`is_own_declaration`], which needs it for the Issue #168
/// "not a name" check below.
fn hover_suppression(
    request_path: &str,
    pos: serpiff_lsp::Position,
    first: Option<&serpiff_lsp::Location>,
    contents: &str,
    short_var_decl: bool,
    language: LspLanguage,
    text: &str,
) -> Option<HoverSuppressed> {
    let loc = first?;
    if is_own_declaration(request_path, pos, loc, text) {
        return if language == LspLanguage::Go && short_var_decl {
            None
        } else {
            Some(HoverSuppressed::DefinitionSite)
        };
    }
    if language == LspLanguage::Go
        && loc.path.is_absolute()
        && loc.path.ends_with("builtin/builtin.go")
        && !signature_is_builtin_func(contents)
    {
        return Some(HoverSuppressed::Builtin);
    }
    None
}

/// Whether `loc` — the first `definition` location for a hover request — is
/// the request position's own declaring occurrence: the same file as the
/// request (`loc.path == request_path` — both worktree-relative, per
/// [`serpiff_lsp::Location`]'s doc: a language server returns a relative
/// path for anything under its root) AND the request position falls inside
/// that location's range AND that range is actually a NAME (Issue #168,
/// docs/design.md §8 "hover の応答"'s "名前でない範囲は宣言箇所にしない" —
/// see [`range_is_name`]). `pos` is the exact position the request sent
/// (not the server's possibly-wider hover `range`), which is the right
/// thing to test against a *declaring* identifier's definition range —
/// that range is just the identifier itself. An empty range (`start ==
/// end`) counts as containing `pos` when `pos == start`.
///
/// This is true for a top-level declaration's name, a parameter, a struct
/// field, or (Go) a local at its own `:=` — none of which `lang` models as
/// a declaration in its own right, but all of which a language server's
/// own `textDocument/definition` correctly resolves right back to
/// themselves. It's FALSE, despite the request position landing inside
/// `loc.range`, when tsc hands back a whole node instead of a name — an
/// object literal method's or an anonymous `export default class`'s `this`
/// (docs/design.md §8, Issue #168, realistic examples): `loc.range` there
/// is the entire `{ ... }`, which always contains the request position
/// (the hovered `this` is inside it) but is never itself a name.
///
/// `text` is the request file's own text — needed to look at what
/// `loc.range` actually spans (see [`range_is_name`]); only ever read when
/// `loc.path == request_path`, i.e. exactly when it's the SAME file `text`
/// was read from.
///
/// Shared by [`hover_suppression`] (whether to suppress the tooltip at all)
/// and [`hover`] (whether `target` should still resolve) so the two can
/// never disagree about what counts as "own declaration".
fn is_own_declaration(
    request_path: &str,
    pos: serpiff_lsp::Position,
    loc: &serpiff_lsp::Location,
    text: &str,
) -> bool {
    loc.path == Path::new(request_path)
        && range_contains(loc.range, pos)
        && range_is_name(text, loc.range)
}

/// The Issue #168 "not a name" check (docs/design.md §8 "hover の応答",
/// under `suppressed`): `range`'s own text, extracted from `text` (see
/// [`range_text`]), is a name — it contains NO whitespace character
/// (`char::is_whitespace`, which includes `\n`: a range spanning a line
/// break always has at least one) and no `{` ANYWHERE in it, not merely
/// "isn't entirely" one or the other — a single embedded space or brace is
/// already enough to disqualify it. A name (an identifier, a TypeScript
/// `#private` field, a Rust raw identifier `r#type`) never contains either
/// in any of this app's three languages, so this loose check is enough to
/// tell "a name" apart from "a whole node" without needing a per-language
/// identifier grammar here — unlike [`hover_this_decl`]'s own,
/// deliberately stricter, identifier check. The empty string (an empty
/// range's own text) contains neither, so it counts as a name too — on
/// purpose: that's what keeps an empty range's `pos == start` handling in
/// [`range_contains`] behaving exactly as it did before Issue #168 (a
/// declaration whose own name-range is reported as zero-width still
/// suppresses).
fn range_is_name(text: &str, range: serpiff_lsp::Range) -> bool {
    let extracted = range_text(text, range);
    !extracted.chars().any(|c| c.is_whitespace() || c == '{')
}

/// The text `range` spans within `text`, converting both endpoints through
/// [`serpiff_lsp::char_index_from_position`] against their own (possibly
/// different) line — same approach as
/// `serpiff_core::lsp::char_range_from_text`, except this returns the
/// actual text instead of `char` offsets. Handles a multi-line range by
/// joining the start line's tail, every full line in between, and the end
/// line's head with `\n` — needed because tsc's `this`-in-an-object-literal/
/// anonymous-class ranges (Issue #168) can span more than one line.
///
/// A line number past the end of `text` (`str::lines`'s `nth` finding
/// nothing) is treated as an empty line rather than panicking — a language
/// server is never expected to send one, but this stays a harmless empty
/// contribution rather than a crash if it ever did. Neither is a REVERSED
/// range (`range.end` before `range.start`, on the same line or across
/// lines) validated against — it's simply never produced by a real
/// language server response — but it isn't a crash either: same-line, the
/// `char` slice's own length (`end.saturating_sub(start)`) floors at `0`;
/// across lines, every line number fails both the "is this the start line"
/// and "is this the end line" checks below (there's nothing between a
/// bigger start and a smaller end), so the whole loop contributes nothing.
/// Either way the result is simply `""`.
fn range_text(text: &str, range: serpiff_lsp::Range) -> String {
    let start_line_no = range.start.line as usize;
    let end_line_no = range.end.line as usize;
    if start_line_no == end_line_no {
        let line = text.lines().nth(start_line_no).unwrap_or("");
        let start = serpiff_lsp::char_index_from_position(range.start, line);
        let end = serpiff_lsp::char_index_from_position(range.end, line);
        return line
            .chars()
            .skip(start)
            .take(end.saturating_sub(start))
            .collect();
    }
    let mut result = String::new();
    for (i, line) in text.lines().enumerate() {
        if i < start_line_no || i > end_line_no {
            continue;
        }
        if i == start_line_no {
            let start = serpiff_lsp::char_index_from_position(range.start, line);
            result.extend(line.chars().skip(start));
        } else if i == end_line_no {
            let end = serpiff_lsp::char_index_from_position(range.end, line);
            result.extend(line.chars().take(end));
        } else {
            result.push_str(line);
        }
        if i != end_line_no {
            result.push('\n');
        }
    }
    result
}

/// Whether `range` contains `pos`, comparing `(line, character)` tuples in
/// the same (0-based line, UTF-16 `character`) space both are already in.
/// `[start, end)`, except an empty range (`start == end`) is treated as
/// containing exactly `pos == start` — see [`is_own_declaration`].
fn range_contains(range: serpiff_lsp::Range, pos: serpiff_lsp::Position) -> bool {
    let start = (range.start.line, range.start.character);
    let end = (range.end.line, range.end.character);
    let p = (pos.line, pos.character);
    if start == end {
        p == start
    } else {
        start <= p && p < end
    }
}

/// The `definition` location `this_decl` (and `target`, when `this_decl` is
/// present) is read from: the one in the request's own file (`request_path`;
/// a `target_range` is in its own file's coordinates) whose `target_range`
/// contains `pos`, or the first when none does (or none carries a
/// `target_range`). tsc answers a merged declaration (`interface Merged` +
/// `class Merged`) with both, interface first, regardless of which one the
/// `this` is inside, so the first alone would be wrong half the time
/// (docs/design.md §8 "hover の応答"'s `this_decl`).
fn pick_this_location<'a>(
    locations: &'a [serpiff_lsp::Location],
    request_path: &str,
    pos: serpiff_lsp::Position,
) -> Option<&'a serpiff_lsp::Location> {
    locations
        .iter()
        .find(|loc| {
            loc.path == Path::new(request_path)
                && loc.target_range.is_some_and(|r| range_contains(r, pos))
        })
        .or_else(|| locations.first())
}

/// The location `target` resolves from: `this_loc` when `this_decl` was
/// produced (so the band and the location line agree), else the first
/// `definition` location as before.
fn hover_target_location<'a>(
    this_decl: Option<&ThisDecl>,
    this_loc: Option<&'a serpiff_lsp::Location>,
    locations: &'a [serpiff_lsp::Location],
) -> Option<&'a serpiff_lsp::Location> {
    if this_decl.is_some() {
        this_loc
    } else {
        locations.first()
    }
}

/// [`HoverResponse::this_decl`]'s own value (Issue #168, #193,
/// docs/design.md §8 "hover の応答"'s `this_decl`) — the class or interface
/// a hovered polymorphic `this` belongs to, or `None` when any of the
/// following don't all hold:
///
/// - `language` is [`LspLanguage::TypeScript`] (Go/Rust never reach here).
/// - `signature` (the SAME `signature` [`hover`] is about to put in
///   [`HoverResponse::signature`]) is present and, trimmed, is EXACTLY
///   `this` (a TYPE position, `m(): this`) or `this: this` (a value
///   position) — tsc's rendering of a polymorphic `this` (not a static
///   member's `this: typeof Foo` or a `this`-parameter's / object literal's
///   concrete type; see docs/design.md §8's own "対象外" list).
/// - `chosen` (from [`pick_this_location`]) is present and its location is
///   the SAME file as `request_path` — tsc resolves `this`'s definition to
///   the enclosing declaration, so a different file here would mean
///   something unexpected is going on.
/// - that location's range spans exactly one line (`text`, same as
///   [`is_own_declaration`]'s, is used to read it) whose text is a plain
///   identifier ([`is_identifier`] — stricter than [`range_is_name`]: a
///   `#private`/`r#type` name would never legally be a declaration name
///   here, and this is the one spot that actually renders the text into the
///   tooltip rather than merely gating on "is it a name at all").
///
/// `name` is that range's own text. `kind` is [`ThisDeclKind::Interface`]
/// when the whole word right before the name (same line, whitespace skipped)
/// is `interface`, else [`ThisDeclKind::Class`] — see [`word_before`]. An
/// anonymous `export default class`'s `this` fails the last check — tsc's
/// `targetSelectionRange` there is the WHOLE class, multi-line and full of
/// non-identifier characters, never a name — so it correctly yields `None`
/// rather than some nonsense name (docs/design.md §8, realistic tsc output).
fn hover_this_decl(
    language: LspLanguage,
    signature: Option<&str>,
    chosen: Option<&serpiff_lsp::Location>,
    request_path: &str,
    text: &str,
) -> Option<ThisDecl> {
    if language != LspLanguage::TypeScript {
        return None;
    }
    if !matches!(signature?.trim(), "this" | "this: this") {
        return None;
    }
    let loc = chosen?;
    if loc.path != Path::new(request_path) || loc.range.start.line != loc.range.end.line {
        return None;
    }
    let name = range_text(text, loc.range);
    if !is_identifier(&name) {
        return None;
    }
    let kind = if word_before(text, loc.range.start) == "interface" {
        ThisDeclKind::Interface
    } else {
        ThisDeclKind::Class
    };
    Some(ThisDecl { kind, name })
}

/// The whole identifier-character (`[A-Za-z0-9_$]`) word that ends right
/// before `pos` on its own line, skipping whitespace in between — `""` when
/// there is none (including `pos` at the start of the line). `pos.character`
/// is UTF-16, converted through [`serpiff_lsp::char_index_from_position`]
/// like [`range_text`]. The word is read backwards in full, so `myinterface`
/// yields `myinterface`, never `interface`. Only ASCII identifier characters
/// count, and only whitespace is skipped on the same line: a comment or a
/// line break in between (`interface /*c*/ Foo`, `interface\nFoo`) hides the
/// keyword, so the kind falls back to class (docs/design.md §8).
fn word_before(text: &str, pos: serpiff_lsp::Position) -> String {
    let line = text.lines().nth(pos.line as usize).unwrap_or("");
    let end = serpiff_lsp::char_index_from_position(pos, line);
    let before: Vec<char> = line.chars().take(end).collect();
    let mut i = before.len();
    while i > 0 && before[i - 1].is_whitespace() {
        i -= 1;
    }
    let word_end = i;
    while i > 0 && (before[i - 1].is_ascii_alphanumeric() || matches!(before[i - 1], '_' | '$')) {
        i -= 1;
    }
    before[i..word_end].iter().collect()
}

/// A plain identifier — `[A-Za-z_$][A-Za-z0-9_$]*`, ASCII only, same rule as
/// `web/src/lib/identifier.ts` and docs/design.md §9's own "識別子は…" —
/// used only by [`hover_this_decl`], which (unlike [`range_is_name`]) needs
/// to know the range is SPECIFICALLY a name it can safely render into the
/// tooltip, not merely "not a whole node".
fn is_identifier(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

/// [`is_short_var_decl`], applied to `loc`'s own declaring occurrence in
/// `text` (the request file's already-read content — see
/// [`resolve_request_position`]) — used only by [`hover`], only when `loc`
/// is already known to be [`is_own_declaration`] of the request position.
///
/// `loc.range.end` is the identifier's own end position, in the same
/// (0-based line, UTF-16 `character`) LSP coordinates `pos`/`range` use
/// throughout this module; `text`'s line at `loc.range.end.line` (`str`'s
/// own `lines()`, 0-based like LSP — `serpiff_core::refs::line_text` would
/// be the usual way to grab a single line from `text`, but it's
/// `pub(crate)` to `serpiff_core`, not visible here) is converted through
/// [`serpiff_lsp::char_index_from_position`] to a `char` index, and
/// everything from there to the end of the line is `rest_of_line`.
fn is_short_var_decl_at(text: &str, loc: &serpiff_lsp::Location) -> bool {
    let line = text.lines().nth(loc.range.end.line as usize).unwrap_or("");
    let char_idx = serpiff_lsp::char_index_from_position(loc.range.end, line);
    let rest_of_line: String = line.chars().skip(char_idx).collect();
    is_short_var_decl(&rest_of_line)
}

/// Whether `rest_of_line` — the text right after a hovered identifier, on
/// its own declaring line — shows that identifier is one of a short
/// variable declaration's names: `s := ...`, either name of `a, b := ...`
/// hovered on `a` or on `b`, or `for i, v := range xs` hovered on `i` or on
/// `v`. Used only through [`is_short_var_decl_at`] to give
/// [`HoverSuppressed::DefinitionSite`] its one exception — see that
/// variant's doc for why: the tooltip is the only way to learn a `:=`'s
/// inferred type without leaving the diff, and the user's 2026-09-19
/// decision was to show every `:=` uniformly rather than judge which types
/// are "obvious" enough to still hide.
///
/// Trims leading whitespace, then loops: `:=` right there is a match; a `,`
/// is one more name on the same short declaration's left side — skip it,
/// whitespace, one Go identifier (via [`skip_go_ident`]: any Unicode
/// letter/`_`, not just ASCII — cheap to be right about a non-English
/// name), whitespace, and keep looking; anything else (including running
/// out of input) is not a short variable declaration. So `x = 1` (plain
/// assignment), `x, y = 1, 2` (multi-assignment), `x == nil` (a comparison)
/// and `f(x); y := 1` hovered on `x` (`rest_of_line` is `); y := 1`, which
/// starts with neither `:=` nor `,`) are all `false`; `x:=1`, with no
/// spaces at all, is still `true`. No regex crate — the grammar this needs
/// is small enough that one would be more indirection, not less.
fn is_short_var_decl(rest_of_line: &str) -> bool {
    let mut rest = rest_of_line.trim_start();
    loop {
        if rest.starts_with(":=") {
            return true;
        }
        let Some(after_comma) = rest.strip_prefix(',') else {
            return false;
        };
        let Some(after_ident) = skip_go_ident(after_comma.trim_start()) else {
            return false;
        };
        rest = after_ident.trim_start();
    }
}

/// Consumes one Go identifier (`_` or any Unicode letter, then any number of
/// `_`/Unicode letters/digits) from the start of `s`, returning what's left
/// after it — or `None` if `s` doesn't start with an identifier at all.
/// Used only by [`is_short_var_decl`], to skip the name between a `,` and
/// the next `,`/`:=` in a multi-name short variable declaration's left
/// side.
fn skip_go_ident(s: &str) -> Option<&str> {
    let mut chars = s.char_indices();
    let (_, first) = chars.next()?;
    if first != '_' && !first.is_alphabetic() {
        return None;
    }
    let end = chars
        .find(|&(_, c)| c != '_' && !c.is_alphanumeric())
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    Some(&s[end..])
}

/// Whether `contents` (a hover response's Markdown) documents a builtin
/// *function* — used only by [`hover_suppression`] to tell a builtin
/// function apart from a builtin type or predeclared value, once the
/// `definition` location has already narrowed things down to GOROOT's
/// `builtin/builtin.go`.
///
/// gopls renders every builtin's hover as a fenced ```go block whose first
/// line is its own declaration: `type int int`, `type error interface
/// {...}` for a type, `var nil Type` for a value, `const true untyped bool
/// = 0 == 0`/`const iota untyped int = 0` for a predeclared constant, and
/// `func len(v Type) int` for an actual function — so the leading keyword
/// right after the opening fence is exactly the distinction: `true` only
/// for `func `. `false` for empty `contents` or content with no fence at
/// all (treated as "not a function", i.e. suppressible, same as a type or
/// value — [`hover_suppression`] never actually calls this without a
/// `builtin.go` location to go with it, but on the rare miss the safer
/// default is to suppress a stray GOROOT hover rather than show one).
fn signature_is_builtin_func(contents: &str) -> bool {
    contents
        .lines()
        .skip_while(|line| !line.trim_start().starts_with("```"))
        .nth(1)
        .is_some_and(|line| line.trim_start().starts_with("func "))
}

/// `GET /api/sessions/:id/lsp/definition?path=&line=&character=`.
pub(crate) async fn definition(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<PositionQuery>,
) -> Result<Json<DefinitionResponse>, ApiError> {
    let id = SessionId(id);
    let session = session_record(&state, id).await?;
    require_enabled(&state)?;

    let (scope, pos, _text, language) = begin_request(&state, &session, &q).await?;
    let worktree = scope.worktree.clone();
    let commit = scope.commit.clone();
    let server = lsp_server(&state, id, &session, language, &scope).await?;
    let foreground = server.foreground();
    let locations = server
        .definition(Path::new(&q.path), pos)
        .await
        .map_err(|e| map_lsp_error(&server, e));
    drop(foreground);
    let locations = locations?;

    // One batched resolution (see `serpiff_core::refs::resolve_many`'s
    // doc): a rename/interface-implementation `definition` response can
    // have several targets, and most land outside the diff entirely.
    let targets = blocking_core(&state.service, move |service| {
        serpiff_core::refs::resolve_many(service, id, ref_scope(&commit), &worktree, &locations)
    })
    .await
    .map_err(ApiError::from)?;

    Ok(Json(DefinitionResponse { targets }))
}

/// `GET /api/sessions/:id/lsp/implementation?path=&line=&character=`
/// (docs/design.md §10 "実装へのピークとジャンプ", Issue #714): the same
/// request and `{ targets }` response as [`definition`], for
/// `textDocument/implementation`. Two differences: the targets are sorted by
/// path, then line, then column (clangd, Roslyn and kotlin-lsp answer in no
/// stable order), and for Go a JSON-RPC error from gopls (`not a dynamic
/// function call` on a plain function) means "no implementation" and answers
/// 200 with `targets: []` — every other language's `Rejected` stays a 422.
pub(crate) async fn implementation(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<PositionQuery>,
) -> Result<Json<DefinitionResponse>, ApiError> {
    let id = SessionId(id);
    let session = session_record(&state, id).await?;
    require_enabled(&state)?;

    let (scope, pos, _text, language) = begin_request(&state, &session, &q).await?;
    let worktree = scope.worktree.clone();
    let commit = scope.commit.clone();
    let server = lsp_server(&state, id, &session, language, &scope).await?;
    let foreground = server.foreground();
    // TypeScript: like `callers`, the answer would miss projects tsc has not
    // loaded yet (docs/design.md §12 "TypeScript のプロジェクトを温める").
    if !server
        .ensure_warmed()
        .await
        .map_err(|e| map_lsp_error(&server, e))?
    {
        return Err(ApiError::lsp_unavailable("starting", None));
    }
    let implementation = server.implementation(Path::new(&q.path), pos).await;
    drop(foreground);
    let locations = match implementation {
        Ok(locations) => locations,
        Err(serpiff_lsp::Error::Rejected(message)) if language == LspLanguage::Go => {
            tracing::debug!(%message, "lsp: gopls has no implementation here, answering no targets");
            return Ok(Json(DefinitionResponse {
                targets: Vec::new(),
            }));
        }
        Err(e) => return Err(map_lsp_error(&server, e)),
    };

    let mut targets = blocking_core(&state.service, move |service| {
        serpiff_core::refs::resolve_many(service, id, ref_scope(&commit), &worktree, &locations)
    })
    .await
    .map_err(ApiError::from)?;
    // The language server's own position (`resolved_*`, the location's
    // start — in `char`s, so it compares the same for every target) rather
    // than the covering declaration's lines: two implementations nested in
    // one declaration unit (methods of one class) still order by where the
    // server put them. Stable, so equal keys keep the server's order.
    targets.sort_by(|a, b| {
        (&a.path, a.resolved_line, a.resolved_char).cmp(&(
            &b.path,
            b.resolved_line,
            b.resolved_char,
        ))
    });

    Ok(Json(DefinitionResponse { targets }))
}

/// `GET /api/sessions/:id/lsp/calls?path=&line=&character=`: outgoing calls
/// from the declaration at the request position.
///
/// Reads `path` (the request's own file) exactly once, same as [`hover`];
/// `to`'s targets (each in whatever file they actually live in) are
/// resolved together in one batch via
/// [`serpiff_core::refs::resolve_many`] — from each callee's OWN name
/// (`CallTarget::selection`), not its full declaration range
/// (`CallTarget::location`): docs/design.md §12 (Issue #40 stage 3, "入れ子
/// になった呼び出し先"). The two usually cover the same line (a
/// declaration's name sits inside its own full range), but for a callee
/// `serpiff_lang` doesn't split into its own declaration unit — a `.d.ts`
/// `namespace`'s members, say, all folded into one `namespace:React` unit —
/// resolving from `location`'s start used to hand back that unit's own name
/// (`React`) for every one of them, indistinguishable in the Calls tree.
/// Resolving from `selection` instead means [`serpiff_core::refs::DeclRef::is_definition_site`]
/// tells the two cases apart (`true`: the callee has its own declaration
/// unit; `false`: it's nested inside a bigger one), and
/// [`serpiff_core::refs::DeclRef::resolved_line`]/`resolved_char` always
/// carry the callee's own exact position regardless — `CallsTree.tsx` reads
/// both. `call.location.range` is ALSO threaded through as each built
/// [`serpiff_lsp::Location`]'s own `target_range` (review fix r1,
/// 2026-09-27) — `resolve_many`/`core::refs` is what actually decides
/// whether/how much to narrow a nested callee's displayed
/// `start_line`/`end_line`/`name` from it (see
/// [`serpiff_core::refs::DeclRef::narrowed`]'s own doc); this route no
/// longer does any of that itself.
pub(crate) async fn calls(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<PositionQuery>,
) -> Result<Json<CallsResponse>, ApiError> {
    let id = SessionId(id);
    let session = session_record(&state, id).await?;
    require_enabled(&state)?;

    let (scope, pos, text, language) = begin_request(&state, &session, &q).await?;
    let worktree = scope.worktree.clone();
    let commit = scope.commit.clone();
    let server = lsp_server(&state, id, &session, language, &scope).await?;
    let foreground = server.foreground();
    let outgoing = server
        .outgoing_calls(Path::new(&q.path), pos)
        .await
        .map_err(|e| map_lsp_error(&server, e));
    drop(foreground);
    let outgoing = outgoing?;
    // Issue #164 stage 3 (docs/design.md §8 "Rust" → "Calls（§12）への影響",
    // §12 "Rust"): drop constructor-like callees here, before anything
    // downstream (`resolve_many`, `CallRef`) ever sees them (value references
    // — property / field / variable / constant — too, except a C# property)
    // — `to` in the
    // response built below never contains them.
    let outgoing = exclude_non_call_targets(outgoing, language);
    // docs/design.md §8 "Java" → "Calls（§12）": jdtls names a callee with its
    // signature (`greet(String) : String`), Roslyn with its parameter types
    // (`Greeter.Greet(string)`, §8 "C#"); cut before the merge below so the
    // merge sees the final names.
    let outgoing = if strips_call_signatures(language) {
        strip_call_signatures(outgoing)
    } else {
        outgoing
    };
    // docs/design.md §8 "Python" → "Calls（§12）": ty reports each `@overload`
    // of a callee as its own element.
    let outgoing = if language == LspLanguage::Python {
        merge_python_overloads(outgoing)
    } else {
        outgoing
    };
    // docs/design.md §8 "Swift" → "応答の掃除" (Issue #246): sourcekit-lsp
    // reports every call SITE as its own element; one element per callee,
    // for every language (a no-op for gopls/tsc/rust-analyzer, which
    // already group them).
    let outgoing = merge_same_callee(outgoing);

    let max_bytes = state.service.config().max_diff_bytes;
    let path = q.path.clone();
    let request_line = q.line;
    let request_character = q.character;
    let response = blocking_core(&state.service, move |service| {
        // One resolver for the request position and the callees: the changed
        // file list is made once.
        let mut resolver = Resolver::new(service, id, ref_scope(&commit));
        let from =
            resolver.resolve_at_line(&path, text.as_bytes(), request_line, request_character)?;
        // `call.location.path` (the callee's file) paired with
        // `call.selection` (the callee's own NAME range, not its full
        // declaration range) — see this function's own doc for why.
        // `target_range: Some(call.location.range)` is always set (never
        // `None`, unlike a plain gopls `definition` response) — a `calls`
        // callee's `CallTarget::location` is always populated, by both
        // gopls and tsc; `core::refs` always narrows the name, and narrows
        // the range when it differs from `call.selection` (tsc) or, when
        // it is equal (gopls, sourcekit-lsp), when `serpiff_lang::member_span`
        // finds the member's lines (Issue #319).
        let locations: Vec<serpiff_lsp::Location> = outgoing
            .iter()
            .map(|call| serpiff_lsp::Location {
                path: call.location.path.clone(),
                range: call.selection,
                target_range: Some(call.location.range),
            })
            .collect();
        let resolved = resolver.resolve_many(&worktree, &locations)?;
        let pairs: Vec<(serpiff_lsp::CallTarget, DeclRef)> =
            outgoing.into_iter().zip(resolved).collect();
        // Issue #246, #325: Swift property references (`Point.getter:length`)
        // — see `keep_swift_callee`. Merged afterwards (a computed
        // property's getter and setter both become `Point.length`), and
        // only then are the units restored, once per merged row.
        let pairs = if language == LspLanguage::Swift {
            let mut texts = WorktreeTexts::new(&worktree, max_bytes);
            let mut seeded = false;
            restore_swift_units(
                merge_renamed_swift_callees(
                    pairs
                        .into_iter()
                        .filter_map(|(call, decl)| keep_swift_callee(call, decl))
                        .collect(),
                ),
                |d| {
                    // The request file is already in memory: hand it over
                    // (once) instead of reading it again.
                    if !seeded && d.path == path {
                        texts.seed(&path, text.clone());
                        seeded = true;
                    }
                    restore_swift_unit(&mut resolver, &mut texts, d)
                },
            )
        } else {
            pairs
        };
        let to = pairs
            .into_iter()
            .map(|(call, decl)| CallRef {
                decl,
                name: call.name,
                // `call.from_ranges` are positions in THIS request's own
                // file (the caller — `q.path`/`text`, already read above
                // for `resolve_at_line`), not `call.location`'s file (the
                // callee) — so this converts against `text` directly
                // (`char_range_from_text`) rather than re-reading anything
                // via `char_range`.
                from_ranges: call
                    .from_ranges
                    .iter()
                    .map(|r| char_range_from_text(&text, *r))
                    .collect(),
            })
            .collect();
        Ok(CallsResponse { from, to })
    })
    .await
    .map_err(ApiError::from)?;

    Ok(Json(response))
}

/// `GET /api/sessions/:id/lsp/callers?path=&line=&character=`: incoming calls
/// to the declaration at the request position (docs/design.md §12 "呼び出し元
/// （incoming、Issue #55）"). The checks before the language server call are
/// [`calls`]'s; `exclude_non_call_targets` is not used (it is a rule about
/// callees).
///
/// - TypeScript: [`serpiff_lsp::LspServer::ensure_warmed`] first — until
///   every project is loaded the answer is 503 `starting` (the web retries),
///   so a partial list is never returned and cached.
/// - Elements naming the same caller are merged ([`merge_same_callee`]),
///   except for Java (below).
/// - A caller reported as a whole file is replaced by the declaration units
///   around its call sites ([`split_file_callers`]).
/// - Java: jdtls's `selectionRange` is the call position, not the caller's
///   name, so EVERY element is split by call site into §4 units and the
///   elements of one unit are merged ([`split_java_callers`], §12 "Java の
///   呼び出し元"); a call site no unit takes keeps its element, with the
///   name cut at the first `(` and no `target_range`, and its resolved
///   [`DeclRef`] loses the declaration so the row can't be expanded
///   ([`drop_unplaced_decl`]).
/// - Otherwise each caller is resolved from its own name with `target_range`
///   set, like an outgoing callee; its `from_ranges` are converted to `char`s
///   with the CALLER's file (`decl.path`), read once per file.
/// - Swift (Issue #325): an accessor caller (`Box.getter:explicit`) loses its
///   prefix, the accessors of one property / subscript unit are merged
///   ([`merge_renamed_swift_callees`]), and each merged row that is the unit
///   itself is turned back into that unit ([`restore_swift_units`]); an
///   accessor that is not its unit is a real call and stays.
pub(crate) async fn callers(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<PositionQuery>,
) -> Result<Json<CallersResponse>, ApiError> {
    let id = SessionId(id);
    let session = session_record(&state, id).await?;
    require_enabled(&state)?;

    let (scope, pos, text, language) = begin_request(&state, &session, &q).await?;
    let worktree = scope.worktree.clone();
    let commit = scope.commit.clone();
    let server = lsp_server(&state, id, &session, language, &scope).await?;
    let foreground = server.foreground();
    if !server
        .ensure_warmed()
        .await
        .map_err(|e| map_lsp_error(&server, e))?
    {
        return Err(ApiError::lsp_unavailable("starting", None));
    }
    let incoming = server
        .incoming_calls(Path::new(&q.path), pos)
        .await
        .map_err(|e| map_lsp_error(&server, e));
    drop(foreground);
    let incoming = incoming?;
    // sourcekit-lsp reports one element per call SITE (docs/design.md §8
    // "Swift" → "応答の掃除"); a no-op for the others. A C# caller's name is
    // cut like an outgoing callee's (§8 "C#"), before the merge for the same
    // reason.
    let incoming = if language == LspLanguage::CSharp {
        strip_call_signatures(incoming)
    } else {
        incoming
    };
    // Java's elements are grouped by call-site unit instead, after the split
    // (§12 "Java の呼び出し元"); the others are merged by caller name here.
    let is_java = language == LspLanguage::Java;
    let incoming = if is_java {
        incoming
    } else {
        merge_same_callee(incoming)
    };

    let max_bytes = state.service.config().max_diff_bytes;
    let path = q.path.clone();
    let request_line = q.line;
    let request_character = q.character;
    let response = blocking_core(&state.service, move |service| {
        let mut resolver = Resolver::new(service, id, ref_scope(&commit));
        let target =
            resolver.resolve_at_line(&path, text.as_bytes(), request_line, request_character)?;
        let mut texts = WorktreeTexts::new(&worktree, max_bytes);
        texts.seed(&path, text);
        // `unplaced[i]`: element `i` is a Java caller no unit took.
        let (incoming, unplaced): (Vec<_>, Vec<_>) = if is_java {
            split_java_callers(incoming, &mut texts)
                .into_iter()
                .map(|(call, placed)| ((call, true), !placed))
                .unzip()
        } else {
            let split = split_file_callers(incoming, &mut texts);
            let unplaced = vec![false; split.len()];
            (split, unplaced)
        };
        // Same as `calls`: the caller's own NAME range, plus its full range
        // as `target_range`. An element made by the split is a declaration
        // unit already, so it gets none: a named unit resolves with
        // `is_definition_site` true, and a header (no name) has a
        // zero-width selection, so `identifier_text` is `None` and
        // `core::refs` doesn't narrow it. A Java element no unit could take
        // (flag `true` too) has a zero-width selection at its first call
        // site ([`split_java_callers`]), so it isn't narrowed either and is
        // resolved by the unit of that line.
        let locations: Vec<serpiff_lsp::Location> = incoming
            .iter()
            .map(|(call, no_target_range)| serpiff_lsp::Location {
                path: call.location.path.clone(),
                range: call.selection,
                // A file caller that couldn't be split keeps its whole-file range
                // out of narrowing too.
                target_range: (!no_target_range && !call.kind.is_file_like())
                    .then_some(call.location.range),
            })
            .collect();
        // Every row is "what holds the call sites" (a unit made by the split,
        // or an element as the language server gave it: tsc reports a class
        // itself as the caller of a field initializer, kind Class, range the
        // whole class), shown at its own range: the marks sit at the call
        // sites, and a whole-type body would overlap the members' own rows.
        // So no row is extended to the whole type (docs/design.md §10,
        // "型の宣言へのピーク"); only the request position (the root) is.
        let extend_type = vec![false; locations.len()];
        let resolved: Vec<DeclRef> = resolver
            .resolve_many_with(&worktree, &locations, &extend_type)?
            .into_iter()
            .zip(unplaced)
            .map(|(decl, unplaced)| {
                if unplaced {
                    drop_unplaced_decl(decl)
                } else {
                    decl
                }
            })
            .collect();
        let pairs_in: Vec<(serpiff_lsp::CallTarget, DeclRef)> = incoming
            .into_iter()
            .zip(resolved)
            .map(|((call, _), decl)| (call, decl))
            .collect();
        // Issue #325: an accessor caller (`Box.getter:explicit`) becomes its
        // property / subscript unit, and the accessors of one unit merge.
        let pairs = if language == LspLanguage::Swift {
            restore_swift_units(
                merge_renamed_swift_callees(
                    pairs_in
                        .into_iter()
                        .filter_map(|(call, decl)| rename_swift_caller(call, decl))
                        .collect(),
                ),
                |d| restore_swift_unit(&mut resolver, &mut texts, d),
            )
        } else {
            pairs_in
        };
        let callers = pairs
            .into_iter()
            .map(|(call, decl)| {
                let from_ranges = call
                    .from_ranges
                    .iter()
                    .map(|r| caller_char_range(texts.get(&decl.path), *r))
                    .collect();
                CallRef {
                    decl,
                    name: call.name,
                    from_ranges,
                }
            })
            .collect();
        Ok(CallersResponse { target, callers })
    })
    .await
    .map_err(ApiError::from)?;

    Ok(Json(response))
}

/// `GET /api/sessions/:id/lsp/usages?path=&line=&character=`: where the
/// symbol at the request position is used (docs/design.md §12 "使用箇所
/// （Usages、Issue #917）"), from `textDocument/references` without the
/// declaration itself. The checks before the language server call are
/// [`callers`]'s, TypeScript's warm-up included.
///
/// Each location is placed in the §4 unit around it ([`split_usages`], the
/// split [`callers`] does for a tsc file caller and for Java); the locations
/// of one unit become one [`CallRef`] whose `from_ranges` are those locations
/// in source order without duplicates. A unit that is a `header` or a `use`
/// (an import line: Rust, Java and Kotlin return it even without the
/// declaration) is left out. A location no unit takes keeps a row of its own,
/// unexpandable ([`drop_unplaced_decl`]). Rows are ordered by path, then by
/// the first line of the unit (the language servers' orders differ); there
/// is no limit on the count.
pub(crate) async fn usages(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<PositionQuery>,
) -> Result<Json<UsagesResponse>, ApiError> {
    let id = SessionId(id);
    let session = session_record(&state, id).await?;
    require_enabled(&state)?;

    let (scope, pos, text, language) = begin_request(&state, &session, &q).await?;
    let worktree = scope.worktree.clone();
    let commit = scope.commit.clone();
    let server = lsp_server(&state, id, &session, language, &scope).await?;
    let foreground = server.foreground();
    if !server
        .ensure_warmed()
        .await
        .map_err(|e| map_lsp_error(&server, e))?
    {
        return Err(ApiError::lsp_unavailable("starting", None));
    }
    let references = server
        .references(Path::new(&q.path), pos)
        .await
        .map_err(|e| map_lsp_error(&server, e));
    drop(foreground);
    let references = references?;

    let max_bytes = state.service.config().max_diff_bytes;
    let path = q.path.clone();
    let request_line = q.line;
    let request_character = q.character;
    let response = blocking_core(&state.service, move |service| {
        let mut resolver = Resolver::new(service, id, ref_scope(&commit));
        let target =
            resolver.resolve_at_line(&path, text.as_bytes(), request_line, request_character)?;
        let mut texts = WorktreeTexts::new(&worktree, max_bytes);
        texts.seed(&path, text);
        let split = split_usages(&references, &mut texts);
        // A unit element is resolved at its name (a header: its first line),
        // without `target_range`; an unplaced position by its own line.
        let locations: Vec<serpiff_lsp::Location> = split
            .iter()
            .map(|(call, _)| serpiff_lsp::Location {
                path: call.location.path.clone(),
                range: call.selection,
                target_range: None,
            })
            .collect();
        // Every row is a unit holding uses (or an unplaced position): shown
        // at its own range, never extended to a whole type (docs/design.md
        // §10, "型の宣言へのピーク").
        let resolved =
            resolver.resolve_many_with(&worktree, &locations, &vec![false; locations.len()])?;
        let rows = split
            .into_iter()
            .zip(resolved)
            .map(|((call, placed), decl)| (call, decl, placed))
            .collect();
        let usages = finish_usages(rows, &mut texts);
        Ok(UsagesResponse { target, usages })
    })
    .await
    .map_err(ApiError::from)?;

    Ok(Json(response))
}

/// Splits the `references` locations into one element per §4 unit holding
/// them (flag `true`; named after the unit, at its name, `from_ranges` the
/// locations inside it in source order without duplicates) and one element
/// per location no unit takes (flag `false`; empty name — so the web shows the
/// file name, as for a tsc "file" caller — and an empty
/// `selection` at the location, so it is resolved by the line and not
/// narrowed) — a path outside the worktree, a file `serpiff_lang` can't
/// outline, one over `max_diff_bytes` or unreadable. Reuses
/// [`split_callers`], one element per file.
fn split_usages(
    locations: &[serpiff_lsp::Location],
    texts: &mut WorktreeTexts,
) -> Vec<(serpiff_lsp::CallTarget, bool)> {
    // The locations of each file, in the order the files first appear.
    let mut files: Vec<(PathBuf, Vec<serpiff_lsp::Range>)> = Vec::new();
    for location in locations {
        match files.iter_mut().find(|(path, _)| *path == location.path) {
            Some((_, ranges)) => ranges.push(location.range),
            None => files.push((location.path.clone(), vec![location.range])),
        }
    }
    let key =
        |r: &serpiff_lsp::Range| (r.start.line, r.start.character, r.end.line, r.end.character);
    let calls: Vec<serpiff_lsp::CallTarget> = files
        .into_iter()
        .map(|(path, mut ranges)| {
            ranges.sort_by_key(key);
            ranges.dedup_by_key(|r| key(r));
            serpiff_lsp::CallTarget {
                name: path.to_string_lossy().into_owned(),
                location: serpiff_lsp::Location {
                    path,
                    range: ranges[0],
                    target_range: None,
                },
                selection: ranges[0],
                from_ranges: ranges,
                kind: serpiff_lsp::SymbolKind::Other,
            }
        })
        .collect();
    let mut out = Vec::new();
    for (call, unit) in split_callers(calls, texts, |_| true) {
        if unit.is_some() {
            out.push((call, true));
            continue;
        }
        for site in call.from_ranges {
            let at = serpiff_lsp::Range {
                start: site.start,
                end: site.start,
            };
            out.push((
                serpiff_lsp::CallTarget {
                    name: String::new(),
                    location: serpiff_lsp::Location {
                        path: call.location.path.clone(),
                        range: at,
                        target_range: None,
                    },
                    selection: at,
                    from_ranges: vec![site],
                    kind: serpiff_lsp::SymbolKind::Other,
                },
                false,
            ));
        }
    }
    out
}

/// Turns the resolved elements of [`split_usages`] into the response rows:
/// drops a unit of kind `header` or `use`, makes an unplaced position
/// unexpandable ([`drop_unplaced_decl`]), and orders by path, then by the
/// first line of the unit (an unplaced position: its own line), keeping the
/// split's order for ties. `from_ranges` are converted with the file's text.
fn finish_usages(
    rows: Vec<(serpiff_lsp::CallTarget, DeclRef, bool)>,
    texts: &mut WorktreeTexts,
) -> Vec<CallRef> {
    use serpiff_core::decls::DeclKind;
    let mut usages: Vec<CallRef> = rows
        .into_iter()
        .filter_map(|(call, decl, placed)| {
            if placed && matches!(decl.kind, Some(DeclKind::Header | DeclKind::Use)) {
                return None;
            }
            let decl = if placed {
                decl
            } else {
                drop_unplaced_decl(decl)
            };
            let from_ranges = call
                .from_ranges
                .iter()
                .map(|r| caller_char_range(texts.get(&decl.path), *r))
                .collect();
            Some(CallRef {
                decl,
                name: call.name,
                from_ranges,
            })
        })
        .collect();
    usages
        .sort_by(|a, b| (&a.decl.path, a.decl.start_line).cmp(&(&b.decl.path, b.decl.start_line)));
    usages
}

/// The `DeclRef` of a Java caller no unit took ([`split_java_callers`]) with
/// its declaration dropped, in the shape of a position outside any
/// declaration (docs/design.md §12 "Java の呼び出し元", "置けない要素は展開
/// できない"): no `key`, `name`, `kind`, `name_span`, `status`, `viewed` or
/// `changed_since_viewed`, the call site's line as `start_line` / `end_line`,
/// and `is_definition_site` / `narrowed` false. The resolver doesn't stop at
/// `max_diff_bytes` as the split does, so it may have resolved the call site
/// to a method; the web would then ask about that call site, which fails
/// with 413 for a file over `max_diff_bytes` (the request's own position
/// lookup stops there) and would otherwise be answered for the CALLED
/// declaration. The web expands only a row with a `key`.
fn drop_unplaced_decl(decl: DeclRef) -> DeclRef {
    DeclRef {
        key: None,
        name: None,
        kind: None,
        start_line: decl.resolved_line,
        end_line: decl.resolved_line,
        status: None,
        viewed: None,
        changed_since_viewed: None,
        is_definition_site: false,
        name_span: None,
        receiver: None,
        narrowed: false,
        head_end_line: None,
        ..decl
    }
}

/// [`char_range_from_text`] against the caller's file, or — when that file
/// couldn't be read (outside the worktree, too large) — the language server's
/// own numbers, which are the same for anything but non-BMP text.
fn caller_char_range(text: Option<&str>, range: serpiff_lsp::Range) -> CharRange {
    match text {
        Some(text) => char_range_from_text(text, range),
        None => CharRange {
            start_line: range.start.line + 1,
            start_character: range.start.character as usize,
            end_line: range.end.line + 1,
            end_character: range.end.character as usize,
        },
    }
}

/// Replaces each caller that is a whole file ([`serpiff_lsp::SymbolKind::is_file_like`],
/// tsc's top-level and anonymous-callback callers) by the declaration units
/// containing its call sites: one element per unit, named after it, holding
/// only the call sites inside it, at the unit's name (or line 1 of the unit
/// when it has none, e.g. the header) — docs/design.md §12 "呼び出し元が
/// 「ファイル」のとき". Resolving the file's own name position instead lands on
/// its first line's unit. The flag is `true` for such a made element (a unit
/// already: no `target_range` is given, and it is not narrowed because a
/// named unit is a definition site and a header's selection is zero-width).
/// A file that is outside the worktree or can't be read, or a call site no unit covers (a
/// language `serpiff_lang` doesn't outline), keeps the original element
/// (flag `false`) so nothing is lost — its name (tsc: the absolute path)
/// becomes the worktree-relative path. (That an unreadable file is kept here
/// is only about this split: [`callers`] still resolves the element, which
/// fails with not-found for a file that isn't there, as for every language.)
/// Order: the element's place is kept, units in source order. A file is
/// outlined once however many elements it holds.
fn split_file_callers(
    calls: Vec<serpiff_lsp::CallTarget>,
    texts: &mut WorktreeTexts,
) -> Vec<(serpiff_lsp::CallTarget, bool)> {
    split_callers(calls, texts, |call| call.kind.is_file_like())
        .into_iter()
        .map(|(call, unit)| (call, unit.is_some()))
        .collect()
}

/// Java's version of [`split_file_callers`] (docs/design.md §12 "Java の
/// 呼び出し元"): jdtls's `selectionRange` is the call position whatever the
/// element's kind, so EVERY element is split by its call sites into §4 units
/// (a lambda, an anonymous class, an initializer block, a field initializer
/// and an enum constant's argument are inside the unit that holds them). Then
/// the elements of one unit (same path and unit key) are merged into one, its
/// call sites sorted into source order without duplicates, at the place where
/// the language server first listed the unit.
///
/// Whatever no unit takes (a syntax error, a file `serpiff_lang` can't
/// outline, a path outside the worktree, a file too large or unreadable here)
/// keeps its element — with the name cut at the first `(` like an outgoing
/// callee's, and the `selection` made an empty range at the start of its first
/// remaining call site. An empty selection has no identifier under it, so
/// `core::refs` narrows it in no branch (a field initializer, an enum
/// constant's argument or an interface constant would otherwise be narrowed
/// to the callee's name when the resolver can outline a file this split
/// couldn't), and it also stops pointing at a site that a unit took (the same
/// declaration would show twice). Such elements are merged only when file,
/// position and name are the same. No element gets a `target_range`: the
/// caller is resolved by the unit of that line. The flag is `true` for an
/// element made for a unit and `false` for one kept as it was, which
/// [`callers`] makes unexpandable ([`drop_unplaced_decl`]). A file that is not
/// there at all still fails in the resolver (not-found), as it does for every
/// language.
fn split_java_callers(
    calls: Vec<serpiff_lsp::CallTarget>,
    texts: &mut WorktreeTexts,
) -> Vec<(serpiff_lsp::CallTarget, bool)> {
    /// What [`merge_callee_pairs_by`] groups Java callers by.
    #[derive(Hash, PartialEq, Eq)]
    enum Identity {
        Unit(PathBuf, String),
        Other(CalleeKey),
    }
    let pairs: Vec<(serpiff_lsp::CallTarget, Option<String>)> =
        split_callers(calls, texts, |_| true)
            .into_iter()
            .map(|(mut call, unit)| {
                if unit.is_none() {
                    strip_call_signature(&mut call);
                    let at = call
                        .from_ranges
                        .first()
                        .map_or(call.selection.start, |first| first.start);
                    call.selection = serpiff_lsp::Range { start: at, end: at };
                }
                (call, unit)
            })
            .collect();
    merge_callee_pairs_by(pairs, |call, unit| match unit {
        Some(key) => Identity::Unit(call.location.path.clone(), key.clone()),
        None => Identity::Other(callee_key(call)),
    })
    .into_iter()
    .map(|(call, unit)| (call, unit.is_some()))
    .collect()
}

/// The common part of [`split_file_callers`] and [`split_java_callers`]: splits
/// each element that `splits` accepts. Each result carries the key of the
/// unit it was made for, or `None` for an element kept as it was.
fn split_callers(
    calls: Vec<serpiff_lsp::CallTarget>,
    texts: &mut WorktreeTexts,
    splits: impl Fn(&serpiff_lsp::CallTarget) -> bool,
) -> Vec<(serpiff_lsp::CallTarget, Option<String>)> {
    let mut out = Vec::with_capacity(calls.len());
    // Each file's outline (`None`: it can't be outlined), made once.
    let mut outlines: HashMap<String, Option<Vec<serpiff_core::decls::Decl>>> = HashMap::new();
    for mut call in calls {
        if !splits(&call) || call.location.path.is_absolute() {
            out.push((call, None));
            continue;
        }
        let path = call.location.path.to_string_lossy().into_owned();
        // tsc names a file caller by its absolute path.
        if names_absolute_path_of(&call.name, &path) {
            call.name = path.clone();
        }
        let Some(text) = texts.get(&path) else {
            out.push((call, None));
            continue;
        };
        let decls = outlines
            .entry(path.clone())
            .or_insert_with(|| serpiff_core::refs::decl_units(&path, text.as_bytes()));
        let Some(decls) = decls.as_deref() else {
            out.push((call, None));
            continue;
        };
        let mut sites = call.from_ranges.clone();
        sites.sort_by_key(|r| (r.start.line, r.start.character));
        // (unit key, the split element), in first-seen order.
        let mut units: Vec<(String, serpiff_lsp::CallTarget)> = Vec::new();
        let mut unplaced = Vec::new();
        for site in sites {
            let Some(unit) = serpiff_core::refs::decl_unit_in(decls, site.start.line + 1) else {
                unplaced.push(site);
                continue;
            };
            match units.iter_mut().find(|(key, _)| *key == unit.key) {
                Some((_, element)) => element.from_ranges.push(site),
                None => {
                    let name_range = unit_name_range(text, unit);
                    units.push((
                        unit.key.clone(),
                        serpiff_lsp::CallTarget {
                            name: unit.name.clone(),
                            location: serpiff_lsp::Location {
                                path: call.location.path.clone(),
                                range: name_range,
                                target_range: None,
                            },
                            selection: name_range,
                            from_ranges: vec![site],
                            kind: serpiff_lsp::SymbolKind::Other,
                        },
                    ));
                }
            }
        }
        out.extend(units.into_iter().map(|(key, element)| (element, Some(key))));
        if !unplaced.is_empty() {
            call.from_ranges = unplaced;
            out.push((call, None));
        }
    }
    out
}

/// Whether `name` is an absolute path ending in the worktree-relative `path`
/// (`/w/packages/b/x.ts` for `packages/b/x.ts`): compared with `\` read as
/// `/`, and the match must start right after a separator.
fn names_absolute_path_of(name: &str, path: &str) -> bool {
    let name = name.replace('\\', "/");
    let path = path.replace('\\', "/");
    name.len() > path.len()
        && name.ends_with(&path)
        && name.as_bytes()[name.len() - path.len() - 1] == b'/'
}

/// The LSP range of `unit`'s name, or an empty range at the start of its
/// first line when it has none.
fn unit_name_range(text: &str, unit: &serpiff_core::decls::Decl) -> serpiff_lsp::Range {
    let line_of = |line: u32| {
        text.split('\n')
            .nth(line.saturating_sub(1) as usize)
            .unwrap_or("")
            .trim_end_matches('\r')
    };
    match unit.name_span {
        Some(span) => {
            let line_text = line_of(span.line);
            serpiff_lsp::Range {
                start: serpiff_lsp::position_from_char(span.line, span.start_char, line_text),
                end: serpiff_lsp::position_from_char(span.line, span.end_char, line_text),
            }
        }
        None => {
            let start = serpiff_lsp::position_from_char(unit.start_line, 0, "");
            serpiff_lsp::Range { start, end: start }
        }
    }
}

/// `GET /api/sessions/:id/source/{*path}`: a worktree file's full text plus
/// its declaration outline, for a peek target outside the session's diff.
/// 400 for a `path` that escapes the worktree (absolute, `..`, a symlink
/// planted inside it that points elsewhere — see
/// [`serpiff_core::refs::resolve_worktree_path`]); 404 if it doesn't
/// exist there.
///
/// Deliberately served even when `[lsp].enabled = false` (unlike every
/// `lsp/*` route — see [`require_enabled`]): this route never touches any
/// language server at all, so there is nothing for that setting to turn
/// off here.
pub(crate) async fn source(
    State(state): State<AppState>,
    AppPath((id, path)): AppPath<(i64, String)>,
    AppQuery(q): AppQuery<CommitQuery>,
) -> Result<Json<SourceFile>, ApiError> {
    Ok(Json(
        load_source(&state, SessionId(id), path, q.commit).await?,
    ))
}

/// What `source` reads: the file at `path` (head, or the commit's own
/// worktree for `commit=<sha>`) as a [`SourceFile`].
async fn load_source(
    state: &AppState,
    id: SessionId,
    path: String,
    commit: Option<String>,
) -> Result<SourceFile, ApiError> {
    let session = session_record(state, id).await?;
    // A plain field read, not I/O — same as `state.service.config()`'s
    // other direct (non-`blocking`) uses elsewhere in this crate.
    let max_bytes = state.service.config().max_diff_bytes;

    // `commit=<sha>` (docs/design.md §28 "LSP"): the commit's own worktree,
    // WAITED for rather than answered 503 — a peek's body is not retried by
    // the web. The guard is held while the file is read.
    // A session without a worktree (docs/design.md §42) has nothing to show
    // but its head's files: they are read from git, which is exactly what its
    // worktree will hold (it has no uncommitted edits without a slot), and
    // need no assignment.
    if commit.is_none() && session.worktree_path.as_os_str().is_empty() {
        let source = blocking(&state.service, move |service| {
            service.read_head_source(id, &path, max_bytes)
        })
        .await?;
        return Ok(source);
    }
    let (worktree, _guard) = match commit.as_deref() {
        None => (session.worktree_path.clone(), None),
        Some(sha) => {
            let sha = check_commit(state, id, sha).await?.commit;
            let target = {
                let session = session.clone();
                blocking(&state.service, move |service| {
                    service.commit_worktree_target(&session, sha)
                })
                .await?
            };
            let guard = state
                .commit_worktrees
                .acquire_wait(&state.lsp, &target)
                .await
                .map_err(|e| match e {
                    WaitError::Failed(reason) => ApiError::lsp_unavailable("failed", Some(reason)),
                    WaitError::Removed => removed_session(id),
                })?;
            (guard.path().to_path_buf(), Some(guard))
        }
    };

    let head = commit.is_none();
    let source = blocking_core(&state.service, move |service| {
        let source = serpiff_core::refs::read_source(&worktree, &path, max_bytes);
        // The worktree may have gone to another session while it was read
        // (docs/design.md §42): what was read is then not this session's, so
        // its head is read from git instead.
        let moved = service
            .store()
            .get_session(id)?
            .is_some_and(|s| s.worktree_path != worktree);
        if head && moved {
            return service.read_head_source(id, &path, max_bytes);
        }
        source
    })
    .await
    .map_err(ApiError::from)?;

    Ok(source)
}

/// `GET /api/sessions/:id/token-kind?path=&line=&character=[&commit=]`: what
/// the word at the position is, by tree-sitter alone (docs/design.md §10
/// "クリックの対象と待っている間の印", Issue #1028). Like `source` it is served
/// when `[lsp].enabled = false` and without the trust check: no language
/// server is involved. Unlike `source` it never makes a commit worktree: the
/// file of `commit=<sha>` is read from git (the sha is still checked against
/// the session's commit list, 404), so the answer does not wait for any
/// preparation. Without `commit` the file is read from the session's worktree
/// (its uncommitted edits included), or from its head in git for a session
/// without a worktree (§42). `character` counts `char`s, as in
/// `lsp/definition`. A file that can't be read as text (binary, too large),
/// a failed parse or a position outside the file is `identifier`.
pub(crate) async fn token_kind(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<PositionQuery>,
) -> Result<Json<TokenKindResponse>, ApiError> {
    let id = SessionId(id);
    let session = session_record(&state, id).await?;
    let max_bytes = state.service.config().max_diff_bytes;
    let path = q.path.clone();
    let source = match q.commit.as_deref() {
        Some(sha) => {
            let sha = check_commit(&state, id, sha).await?.commit;
            blocking(&state.service, move |service| {
                service.read_commit_source_text(id, &sha, &path, max_bytes)
            })
            .await?
        }
        None if session.worktree_path.as_os_str().is_empty() => {
            blocking(&state.service, move |service| {
                service.read_head_source_text(id, &path, max_bytes)
            })
            .await?
        }
        None => {
            let worktree = session.worktree_path.clone();
            blocking_core(&state.service, move |service| {
                let source = serpiff_core::refs::read_source_text(&worktree, &path, max_bytes);
                // The worktree may have gone to another session while it was
                // read (§42): its head is then read from git instead.
                let moved = service
                    .store()
                    .get_session(id)?
                    .is_some_and(|s| s.worktree_path != worktree);
                if moved {
                    return service.read_head_source_text(id, &path, max_bytes);
                }
                source
            })
            .await
            .map_err(ApiError::from)?
        }
    };
    let kind = tokio::task::spawn_blocking(move || {
        serpiff_lang::token_kind(&q.path, source.text.as_bytes(), q.line, q.character)
    })
    .await
    .unwrap_or(serpiff_lang::TokenKind::Identifier);
    Ok(Json(TokenKindResponse { kind }))
}

/// `token-kind` response.
#[derive(Debug, Serialize)]
pub(crate) struct TokenKindResponse {
    kind: serpiff_lang::TokenKind,
}

/// What an `lsp/*` request reads: the session's own worktree (`Head`) or a
/// commit worktree (`Commit`, docs/design.md §28 "LSP"). For a commit, the
/// guard keeps the worktree from being switched until the request is done.
pub(super) struct Scope {
    lsp: LspScope,
    /// `commit=<sha>` after it was checked against the session's commit list;
    /// or, with the Head scope, the worktree snapshot of `snapshot_base` /
    /// `snapshot_tree` (`commit` being its tree) that `in_diff` / `status`
    /// are joined against (docs/design.md §69).
    commit: Option<CheckedCommit>,
    pub(super) worktree: PathBuf,
    _guard: Option<CommitWorktreeGuard>,
}

impl Scope {
    pub(super) fn head(session: &SessionRecord) -> Scope {
        Scope {
            lsp: LspScope::Head,
            commit: None,
            worktree: session.worktree_path.clone(),
            _guard: None,
        }
    }
}

/// `refs`' scope for a request's `commit`.
fn ref_scope(commit: &Option<CheckedCommit>) -> RefScope<'_> {
    match commit {
        Some(checked) => RefScope::Commit {
            commit: &checked.commit,
            base: &checked.base,
        },
        None => RefScope::Head,
    }
}

/// The checks every position-based `lsp/*` route makes before it talks to a
/// language server, and the worktree it reads.
///
/// Without `commit`: the session's worktree, then the language and trust
/// checks (the order these routes always had).
///
/// With `commit=<sha>` (docs/design.md §28 "LSP"): the sha is checked
/// against the session's commit list (404), the language comes from the path
/// alone, and the language and trust checks come BEFORE the commit worktree
/// is asked for — an untrusted session never gets a worktree made for a
/// language it may not start. A worktree still being prepared is a 503
/// `starting` with `preparing: "worktree"`; a failed preparation is a 503
/// `failed`.
async fn begin_request(
    state: &AppState,
    session: &SessionRecord,
    q: &PositionQuery,
) -> Result<(Scope, serpiff_lsp::Position, String, LspLanguage), ApiError> {
    let snapshot = match (q.snapshot_base.as_deref(), q.snapshot_tree.as_deref()) {
        (None, None) => None,
        (Some(base), Some(tree)) if q.commit.is_none() => {
            // 404 `snapshot_unknown` for a pair the server does not remember.
            let (base, tree) = (base.to_string(), tree.to_string());
            let id = session.id;
            Some(
                blocking(&state.service, move |service| {
                    service.check_snapshot(id, &base, &tree)
                })
                .await?,
            )
        }
        _ => {
            return Err(ApiError::new(
                axum::http::StatusCode::BAD_REQUEST,
                "snapshot_base and snapshot_tree go together and not with commit",
            ));
        }
    };
    let Some(sha) = q.commit.as_deref() else {
        require_head_worktree(state, session)?;
        let mut scope = Scope::head(session);
        scope.commit = snapshot;
        let (pos, text, language) = resolve_request_position(state, &scope.worktree, q).await?;
        require_language_enabled(state, language)?;
        require_lsp_trusted(state, session, language).await?;
        require_setup_finished(state, session.id)?;
        return Ok((scope, pos, text, language));
    };

    let checked = check_commit(state, session.id, sha).await?;
    serpiff_core::refs::validate_relative_path(&q.path)?;
    let language = serpiff_core::lsp::language_for_path(&q.path)
        .ok_or_else(|| serpiff_core::Error::UnsupportedLspPath(q.path.clone()))?;
    require_language_enabled(state, language)?;
    require_lsp_trusted(state, session, language).await?;

    let target = {
        let session = session.clone();
        let sha = checked.commit.clone();
        blocking(&state.service, move |service| {
            service.commit_worktree_target(&session, sha)
        })
        .await?
    };
    let guard = match state.commit_worktrees.acquire(&state.lsp, &target) {
        Acquired::Ready(guard) => guard,
        Acquired::Preparing(_) => return Err(ApiError::lsp_preparing_worktree()),
        Acquired::Failed(reason) => {
            return Err(ApiError::lsp_unavailable("failed", Some(reason)));
        }
        Acquired::Removed => return Err(removed_session(session.id)),
    };
    let worktree = guard.path().to_path_buf();
    let (pos, text, _language) = resolve_request_position(state, &worktree, q).await?;
    let scope = Scope {
        lsp: LspScope::Commit,
        commit: Some(checked),
        worktree,
        _guard: Some(guard),
    };
    Ok((scope, pos, text, language))
}

/// A Head scope request needs the session's worktree (docs/design.md §42): a
/// managed session without one is a 503 `starting` with `preparing: "worktree"`
/// and never reads or starts anything in an empty directory. It never starts
/// the assignment itself, whether one is under way (`Preparing`) or not
/// (`Unassigned`, the reason says so): only opening the session or a plain
/// terminal connection does, because automatic retries of these requests
/// would otherwise make open windows take slots from each other (§42).
fn require_head_worktree(state: &AppState, session: &SessionRecord) -> Result<(), ApiError> {
    if !session.worktree_path.as_os_str().is_empty() {
        return Ok(());
    }
    Err(ApiError::lsp_no_head_worktree(
        state.service.is_assigning(session.id),
    ))
}

/// A Head scope request must not start a language server while the
/// repository's setup script runs in the session's worktree (docs/design.md §39
/// "言語サーバーとの順序"): a 503 `starting` with `preparing: "setup"`, the same
/// shape as the commit worktree's (§28). Once the run is over — however it
/// ended — the next request starts the server.
fn require_setup_finished(state: &AppState, id: SessionId) -> Result<(), ApiError> {
    if state.setup.is_running(id) {
        return Err(ApiError::lsp_preparing_setup());
    }
    Ok(())
}

/// The session was deleted while the request was on its way: the same 404 as
/// any request for a session that is not there.
fn removed_session(id: SessionId) -> ApiError {
    ApiError::from(serpiff_core::Error::NotFound("session", id.0))
}

/// Checks `sha` (`commit=<sha>`) against the session's commit list: only a
/// full lowercase sha that is in the list passes, else 404
/// ([`serpiff_core::Error::CommitNotFound`], docs/design.md §28).
async fn check_commit(
    state: &AppState,
    id: SessionId,
    sha: &str,
) -> Result<CheckedCommit, ApiError> {
    let sha = sha.to_string();
    blocking(&state.service, move |service| {
        service.check_commit(id, &sha)
    })
    .await
}

/// Whether `lsp_server` must look up the original repository's path before
/// creating `language`'s server for a session in `mode`: only a language that
/// wants it (Python: ty is pointed at the repository's `.venv`, docs/design.md
/// §8 "Python" → "起動の設定"; C++: clangd falls back to the repository's
/// `compile_commands.json`, §8 "C++" → "起動の設定", rule cc-b; Perl: the
/// repository's `local/lib/perl5` goes on `PERL5LIB`, §8 "Perl" → "起動の
/// 設定") and only a
/// MANAGED session has one to pass (an external worktree is the user's own
/// checkout) — or a request in the Commit scope, whose worktree is serpiff's
/// own for managed and external sessions alike (docs/design.md §28 "LSP").
fn should_look_up_origin(
    language: LspLanguage,
    scope: LspScope,
    mode: serpiff_core::store::WorktreeMode,
) -> bool {
    matches!(
        language,
        LspLanguage::Python | LspLanguage::Cpp | LspLanguage::Perl
    ) && (scope == LspScope::Commit || mode == serpiff_core::store::WorktreeMode::Managed)
}

/// [`serpiff_core::lsp::LspManager::get`] for `session`'s `language`, the way
/// every caller must create a server: a language that needs the original
/// repository (Python, C++, Perl) gets it via
/// [`serpiff_core::lsp::LspManager::get_with_origin_repo`]. The repository is
/// looked up on EVERY call, not only when no server exists yet: checking for
/// an existing entry first would race with another session's `get` evicting
/// this one (LRU), and the server then built without the path would run
/// without the venv for as long as it lives. A failed lookup just means none
/// is passed. Fails with the 503 `preparing: "setup"` for a Head scope server
/// while the setup script runs.
pub(super) async fn lsp_server(
    state: &AppState,
    id: SessionId,
    session: &SessionRecord,
    language: LspLanguage,
    scope: &Scope,
) -> Result<std::sync::Arc<serpiff_lsp::LspServer>, ApiError> {
    Ok(lsp_server_with(state, id, session, language, scope, true)
        .await?
        .expect("a get that may evict always yields a server"))
}

/// [`lsp_server`], and with `evict` false it never evicts another session's
/// server (the call marks' background work, docs/design.md §72): `None` when
/// that would be needed.
pub(super) async fn lsp_server_with(
    state: &AppState,
    id: SessionId,
    session: &SessionRecord,
    language: LspLanguage,
    scope: &Scope,
    evict: bool,
) -> Result<Option<std::sync::Arc<serpiff_lsp::LspServer>>, ApiError> {
    // Never a server rooted at an empty path (it would be the server's cwd).
    if scope.worktree.as_os_str().is_empty() {
        return Err(ApiError::lsp_no_head_worktree(
            state.service.is_assigning(id),
        ));
    }
    let origin = if should_look_up_origin(language, scope.lsp, session.worktree_mode) {
        let repo_id = session.repo_id;
        blocking(&state.service, move |service| {
            service
                .store()
                .get_repo(repo_id)?
                .ok_or(serpiff_core::Error::NotFound("repo", repo_id.0))
        })
        .await
        .ok()
        .map(|repo| repo.path)
    } else {
        None
    };
    let server = if evict {
        Some(
            state
                .lsp
                .get_with_origin_repo(
                    id,
                    scope.lsp,
                    &scope.worktree,
                    language,
                    session.repo_id,
                    origin.as_deref(),
                )
                .await,
        )
    } else {
        state
            .lsp
            .try_get_with_origin_repo(
                id,
                scope.lsp,
                &scope.worktree,
                language,
                session.repo_id,
                origin.as_deref(),
            )
            .await
    };
    let Some(server) = server else {
        return Ok(None);
    };
    // Looked at again now that the server is registered (docs/design.md §39):
    // a run that began before this is seen here, and one that begins after
    // stops the server in its task (`restart`). The order is closed except for
    // a very narrow window: a run that starts, restarts and ends between this
    // check and the caller's `ensure_started` reading the generation lets that
    // start go ahead, on a worktree the script has finished with.
    if scope.lsp == LspScope::Head {
        require_setup_finished(state, id)?;
        // The worktree may have gone to another session while the server was
        // being asked for (§42): the server is then built or kept for a root
        // that is no longer the session's, and the request must not use it.
        let now = session_record(state, id).await?;
        if now.worktree_path != scope.worktree {
            return Err(ApiError::lsp_no_head_worktree(
                state.service.is_assigning(id),
            ));
        }
    }
    Ok(Some(server))
}

/// Fetches a session's full record, 404ing (via
/// [`serpiff_core::Error::NotFound`]) if the session doesn't exist. The
/// shared first step of every handler in this module — an LSP/`source`
/// request against an unknown session should look exactly like any other
/// unknown-session request, not like a language-server-specific error.
///
/// `hover`/`definition`/`calls`/`status` need the whole record (`repo_id`
/// for [`serpiff_core::lsp::LspManager::get`]'s shared Rust
/// `CARGO_TARGET_DIR`, and everything [`session_lsp_trusted`] reads —
/// docs/design.md §8 "信頼", Issue #164); `source` only ever needed
/// `worktree_path`, so it still goes through this and just projects that
/// one field out.
pub(super) async fn session_record(
    state: &AppState,
    id: SessionId,
) -> Result<SessionRecord, ApiError> {
    blocking(&state.service, move |service| {
        service
            .store()
            .get_session(id)?
            .ok_or(serpiff_core::Error::NotFound("session", id.0))
    })
    .await
}

/// Whether `session`'s worktree is trusted enough to start a language whose
/// [`LspLanguage::requires_trust`] is `true` (Rust since stage 1, Issue
/// #164; Kotlin since Issue #245) — docs/design.md §8 "信頼". Only ever
/// called for such a language (every other language ignores trust
/// entirely); a caller must check `language.requires_trust()` itself
/// before awaiting this, so an untrusted session never pays for a GitHub
/// round trip on behalf of a language it doesn't apply to.
///
/// `pub(crate)`, not private: `routes::storybook` (docs/design.md §21
/// "信頼", Issue #161) reuses this exact same trust determination for
/// deciding whether to run a session's `install`/`storybook build` at
/// all — Storybook has no `requires_trust()`-style opt-out the way Go/tsc
/// have for LSP, so it always calls this directly rather than going through
/// [`require_lsp_trusted`] (which would also apply a per-language check
/// that doesn't make sense here, and reports 503 `{state}` rather than the
/// 403 `{code: "untrusted"}` docs/design.md §21's API table specifies).
///
/// `true` (no GitHub call at all) for:
/// - an external worktree ([`WorktreeMode::External`]) or a Develop one
///   ([`WorktreeMode::Develop`], docs/design.md §59) — the user checked
///   it out (or made it) themselves, and presumably already has it open in their normal
///   editor;
/// - a [`SessionKind::LocalBranch`] session — the user's own repository;
/// - a session the reader has already explicitly trusted (`POST
///   /api/sessions/{id}/lsp/trust`, `SessionRecord::lsp_trusted`).
///
/// Otherwise (a `pull_request` session, `lsp_trusted` still `false`):
/// `true` iff its author is the viewer, per
/// [`serpiff_core::github::pull_request_review_state`] — the same query
/// `routes::review`'s own `own_pull_request` uses. A successful GitHub call
/// is cached ([`TrustCacheEntry::Known`], now also keeping that same call's
/// own author login — Issue #164 stage 2, [`StatusResponse::pr_author`]'s
/// own doc) for the rest of this process's lifetime (keyed by session id);
/// a FAILED one (network, rate limit, no token, a timeout past
/// [`TRUST_CHECK_TIMEOUT`], ...) reports `false` — "GitHub に届かないときは
/// 信頼しない側に倒す" — and is remembered for only
/// [`TRUST_NEGATIVE_CACHE_TTL`] ([`TrustCacheEntry::RecentFailure`], Issue
/// #164 review "b2"), so a later request retries rather than being stuck
/// untrusted forever over one transient failure, while a poll every 30s
/// doesn't hammer a GitHub that's actually down.
pub(crate) async fn session_lsp_trusted(state: &AppState, session: &SessionRecord) -> bool {
    if matches!(
        session.worktree_mode,
        WorktreeMode::External | WorktreeMode::Develop
    ) || session.lsp_trusted
    {
        return true;
    }
    let number = match &session.kind {
        SessionKind::LocalBranch { .. } => return true,
        SessionKind::PullRequest { number } => *number,
    };
    if let Some(trusted) = cached_trust(&state.lsp_trust_cache, session.id) {
        return trusted;
    }
    match pull_request_author_is_viewer(state, session, number).await {
        Some((trusted, author)) => {
            state
                .lsp_trust_cache
                .lock()
                .unwrap()
                .insert(session.id, TrustCacheEntry::Known { trusted, author });
            trusted
        }
        // GitHub unreachable (or no token, or the repo row itself
        // vanished, or the call simply timed out) — never permanently
        // cached, but remembered for `TRUST_NEGATIVE_CACHE_TTL` (Issue
        // #164 review "b2") so the next `lsp/status` poll doesn't retry
        // the same doomed call every 30s. No author to keep either — the
        // call never told us who it is.
        None => {
            state
                .lsp_trust_cache
                .lock()
                .unwrap()
                .insert(session.id, TrustCacheEntry::RecentFailure(Instant::now()));
            false
        }
    }
}

/// Reads `cache` (an [`AppState::lsp_trust_cache`]) for `id` — `Some(_)`
/// is a cache HIT (no GitHub call needed at all); `None` is a miss,
/// either because there's no entry yet or because a
/// [`TrustCacheEntry::RecentFailure`] entry has aged past
/// [`TRUST_NEGATIVE_CACHE_TTL`] (Issue #164 review "b2") — in which case
/// the next request retries GitHub fresh, per docs/design.md §8's own
/// "GitHub に届かないときは信頼しない側に倒す" (a throttle, not a
/// permanent "give up"). Takes the cache directly rather than `&AppState`
/// so unit tests can exercise the TTL boundary without building a whole
/// `AppState` (or waiting out a real 60s).
fn cached_trust(
    cache: &std::sync::Mutex<HashMap<SessionId, TrustCacheEntry>>,
    id: SessionId,
) -> Option<bool> {
    match cache.lock().unwrap().get(&id)? {
        TrustCacheEntry::Known { trusted, .. } => Some(*trusted),
        TrustCacheEntry::RecentFailure(at) => {
            (at.elapsed() < TRUST_NEGATIVE_CACHE_TTL).then_some(false)
        }
    }
}

/// Reads `cache` for `id`'s cached PR author (Issue #164 stage 2,
/// docs/design.md §8 "web: 信頼のチップとポップオーバー") — `Some` only for a
/// [`TrustCacheEntry::Known`] entry (a `pull_request_review_state` call for
/// this session actually succeeded, regardless of its own `trusted`
/// verdict); `None` for a cache miss OR a [`TrustCacheEntry::RecentFailure`]
/// — unlike [`cached_trust`], there is no "throttled" reading to fall back
/// to here: a failed/timed-out check never learned who the author even is,
/// so there is nothing to serve regardless of how recently it failed.
/// [`status`] only calls this once at least one language came back
/// `untrusted`, so in practice it never runs for an auto-trusted session
/// that skipped the GitHub call entirely (no cache entry either way) — but
/// nothing here assumes that.
fn cached_trust_author(
    cache: &std::sync::Mutex<HashMap<SessionId, TrustCacheEntry>>,
    id: SessionId,
) -> Option<String> {
    match cache.lock().unwrap().get(&id)? {
        TrustCacheEntry::Known { author, .. } => Some(author.clone()),
        TrustCacheEntry::RecentFailure(_) => None,
    }
}

/// The actual GitHub call [`session_lsp_trusted`] makes for a
/// `pull_request` session, bounded by [`TRUST_CHECK_TIMEOUT`] (Issue #164
/// review "b2"): the repo row (for `owner`/`name`), a fresh token, then
/// [`serpiff_core::github::pull_request_review_state`] — same pattern as
/// `routes::review::review_state`, not shared with it directly since that
/// one also needs the review/pending-comment fields this caller has no
/// use for. `None` for anything that fails along the way (store, token,
/// the GitHub call itself, OR the timeout) — collapsed to one case since
/// [`session_lsp_trusted`] treats every failure identically (untrusted,
/// negatively cached). `Some((trusted, author))` (Issue #164 stage 2) also
/// hands back that same call's own `review.author` — [`session_lsp_trusted`]
/// caches it alongside `trusted` ([`TrustCacheEntry::Known`]) so
/// [`StatusResponse::pr_author`] can serve it without a second GitHub call.
async fn pull_request_author_is_viewer(
    state: &AppState,
    session: &SessionRecord,
    number: u64,
) -> Option<(bool, String)> {
    tokio::time::timeout(
        TRUST_CHECK_TIMEOUT,
        pull_request_author_is_viewer_uncapped(state, session, number),
    )
    .await
    .ok()
    .flatten()
}

/// [`pull_request_author_is_viewer`]'s own logic, without the timeout —
/// split out so the timeout wraps the whole thing (store lookup included)
/// rather than just the GitHub call, and so a test can exercise this
/// directly without waiting out [`TRUST_CHECK_TIMEOUT`].
async fn pull_request_author_is_viewer_uncapped(
    state: &AppState,
    session: &SessionRecord,
    number: u64,
) -> Option<(bool, String)> {
    let repo_id = session.repo_id;
    let repo = blocking(&state.service, move |service| {
        service
            .store()
            .get_repo(repo_id)?
            .ok_or(serpiff_core::Error::NotFound("repo", repo_id.0))
    })
    .await
    .ok()?;
    let token = serpiff_core::github::token(state.service.config().github_token)
        .await
        .ok()?;
    let review =
        serpiff_core::github::pull_request_review_state(&token, &repo.owner, &repo.name, number)
            .await
            .ok()?;
    let trusted = !review.author.is_empty() && review.author == review.viewer;
    Some((trusted, review.author))
}

/// The 503 docs/design.md §8 "エラー" specifies when LSP integration is
/// turned off globally in `config.toml` (`[lsp].enabled = false`) —
/// checked by every `lsp/*` route (not `source`, which doesn't touch a
/// language server at all) before calling
/// [`serpiff_core::lsp::LspManager::get`], per that method's own doc
/// ("does not check `is_language_enabled`... itself"). Runs BEFORE the
/// request's path is even resolved to a language ([`resolve_request_position`]):
/// the global switch always wins regardless of what language the path
/// would turn out to be. [`require_language_enabled`] is the analogous
/// per-language check, run once the language is known.
fn require_enabled(state: &AppState) -> Result<(), ApiError> {
    if state.lsp.is_enabled() {
        return Ok(());
    }
    Err(ApiError::lsp_unavailable(
        lsp_state_str(LspState::Off),
        Some("LSP integration is disabled (config.toml's [lsp].enabled = false)".to_string()),
    ))
}

/// The per-language counterpart of [`require_enabled`]: 503 if `language`'s
/// own `[lsp.servers.<id>].enabled` is `false` (docs/design.md §8). Run
/// after [`resolve_request_position`] determines `language`, and after
/// [`require_enabled`]'s own global check already passed — so by the time
/// this fails, the caller knows specifically THIS language (not LSP as a
/// whole) is turned off.
pub(crate) fn require_language_enabled(
    state: &AppState,
    language: LspLanguage,
) -> Result<(), ApiError> {
    if state.lsp.is_language_enabled(language) {
        return Ok(());
    }
    Err(ApiError::lsp_unavailable(
        lsp_state_str(LspState::Off),
        Some(format!(
            "{} language server is disabled (config.toml's [lsp.servers.{}].enabled = false)",
            language.id(),
            language.id()
        )),
    ))
}

/// The trust counterpart of [`require_language_enabled`] (docs/design.md
/// §8 "信頼", Issue #164): 503 `{state: "untrusted"}` — no `reason`, the
/// web side's own chip/popover (stage 2) is the explanation, not this
/// route — if `language.requires_trust()` and `session` isn't trusted (see
/// [`session_lsp_trusted`]). A no-op for a language that doesn't require
/// trust at all (every language but Rust and Kotlin — [`LspLanguage::requires_trust`],
/// Issue #245): `session_lsp_trusted` — a potential GitHub round trip — is
/// never even awaited for those.
async fn require_lsp_trusted(
    state: &AppState,
    session: &SessionRecord,
    language: LspLanguage,
) -> Result<(), ApiError> {
    if language.requires_trust() && !session_lsp_trusted(state, session).await {
        return Err(ApiError::lsp_unavailable("untrusted", None));
    }
    Ok(())
}

/// Turns a `PositionQuery`'s human `line`/`character` into an LSP
/// [`serpiff_lsp::Position`] *and* returns the file's text and its
/// [`LspLanguage`] alongside it, via
/// [`serpiff_core::lsp::resolve_request_position`] (capped at the
/// session's `max_diff_bytes`, inside [`crate::blocking_core`] — it reads
/// the worktree file). Shared by every `lsp/*` route ahead of its actual
/// [`serpiff_lsp::LspServer`] call; a route that also needs `path`'s
/// declaration at this position (`hover`'s `decl`, `calls`'s `from`) or a
/// response range converted back (`hover`'s `range`) reuses the returned
/// text for that instead of reading the file again. The returned
/// `language` is what the caller passes to
/// [`serpiff_core::lsp::LspManager::get`]/[`require_language_enabled`] —
/// this function does NOT itself check whether that language is enabled
/// (see [`serpiff_core::lsp::resolve_request_position`]'s own doc).
async fn resolve_request_position(
    state: &AppState,
    worktree: &Path,
    q: &PositionQuery,
) -> Result<(serpiff_lsp::Position, String, LspLanguage), ApiError> {
    let worktree = worktree.to_path_buf();
    let path = q.path.clone();
    let (line, character) = (q.line, q.character);
    let max_bytes = state.service.config().max_diff_bytes;
    blocking_core(&state.service, move |_service| {
        serpiff_core::lsp::resolve_request_position(&worktree, &path, line, character, max_bytes)
    })
    .await
    .map_err(ApiError::from)
}

/// Maps a live [`serpiff_lsp::Error`] (from an actual `hover`/`definition`/
/// `outgoing_calls` / `incoming_calls` call, as opposed to [`require_enabled`]'s check before
/// even attempting one) to this API's contract:
///
/// - [`serpiff_lsp::Error::Unavailable`] (the language server failed to
///   start, or already gave up — see [`serpiff_lsp::LspServer`]'s docs) to
///   503 with `server`'s current state/reason.
/// - [`serpiff_lsp::Error::FileLoading`] to 503 `starting` (Roslyn still
///   loading this file, Issue #567), whatever `server`'s own state is.
/// - [`serpiff_lsp::Error::Timeout`] to 504.
/// - [`serpiff_lsp::Error::Rejected`] to 422 `{ error }`, and
///   [`serpiff_lsp::Error::NotServed`] to 422 `{ error, code: "not_served",
///   reason }` (a SwiftPM package the language server did not open;
///   docs/design.md §8 "出ない理由を見せる"). Neither has a `state`.
/// - [`serpiff_lsp::Error::Protocol`]/[`serpiff_lsp::Error::Io`] to
///   **503**, not 500: both mean the connection this specific request was
///   using just died — most commonly because [`serpiff_core::lsp::LspManager::get`]
///   evicted this session's server (LRU pressure) or
///   [`serpiff_core::lsp::LspManager::restart`] tore it down (a
///   push-follow head move) while this request was still in flight, in
///   which case the transport fails every pending request with exactly
///   one of these two variants. By the time that happens, `server`'s own
///   state has already settled back to `Off` (the eviction/restart that
///   caused this already set it), so reporting *that* current state
///   (not a hardcoded one) tells the client this is retryable — the
///   language server will simply respawn on the next request — rather than
///   a genuine server bug. A live protocol violation from a *running,
///   otherwise healthy* language server is possible in principle but
///   indistinguishable from this case from here, and "treat it as
///   retryable" is the safer default for either.
fn map_lsp_error(server: &serpiff_lsp::LspServer, err: serpiff_lsp::Error) -> ApiError {
    match err {
        serpiff_lsp::Error::Unavailable(reason) => {
            ApiError::lsp_unavailable(lsp_state_str(server.state()), Some(reason))
        }
        // docs/design.md §8 "C#" → "準備中" (Issue #567): the language server
        // as a whole is `ready`, but this file is still being loaded, so the
        // answer is `starting` (the web retries) whatever `server.state()` says.
        serpiff_lsp::Error::FileLoading => ApiError::lsp_unavailable(
            "starting",
            Some("the language server is still loading this file".to_string()),
        ),
        serpiff_lsp::Error::Timeout => ApiError::new(
            StatusCode::GATEWAY_TIMEOUT,
            "language server request timed out",
        ),
        serpiff_lsp::Error::Protocol(msg) => {
            ApiError::lsp_unavailable(lsp_state_str(server.state()), Some(msg))
        }
        // Per docs/design.md §8 "エラー": the language server is fine — it
        // just said no to THIS request (e.g. `prepareCallHierarchy` on a
        // non-function declaration) — so this is 422, not a 503
        // `lsp_unavailable` (no `state`/`reason` fields at all: there's
        // nothing wrong with the language server's own availability to
        // report). `msg` is the language server's own JSON-RPC error
        // message, shown to the reader as-is (the web
        // side's `Failed to load calls` tooltip, or hover's/definition's
        // own equivalent).
        serpiff_lsp::Error::Rejected(msg) => ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, msg),
        // docs/design.md §8 "出ない理由を見せる" (Issue #281): a file the
        // language server wasn't opened for (a SwiftPM package other than the
        // adopted one). Not "nothing here" (200 empty) and not a server
        // problem (503): 422 `not_served`, `reason` being the adopted package.
        serpiff_lsp::Error::NotServed { reason } => ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "not in the Swift package the language server opened",
        )
        .with_code("not_served")
        .with_reason(reason),
        serpiff_lsp::Error::Io(e) => {
            ApiError::lsp_unavailable(lsp_state_str(server.state()), Some(e.to_string()))
        }
    }
}

/// Drops `callHierarchy/outgoingCalls` callees that aren't really calls,
/// per `to.kind`: rust-analyzer's enum-variant construction
/// (`Error::InvalidPath(..)`, `SymbolKind::EnumMember`) and tuple-struct
/// constructor call (`SymbolKind::Struct`) — [`serpiff_lsp::SymbolKind::is_constructor_like`],
/// docs/design.md §8 "Rust" → "Calls（§12）への影響" and §12 "Rust" — and, for
/// Issue #245, kotlin-lsp's own property/field/variable/constant references
/// mixed into `to` (`SymbolKind::is_value_like`, wire kinds 7/8/13/14;
/// docs/design.md §8 "Kotlin" → "Calls（§12、全言語の変更）"). Both checks are
/// language-agnostic (each keys only on `kind`; the one exception is a C#
/// property, below): gopls/tsc have never been
/// observed to report any of these four kinds here, so this is a no-op for
/// them. [`calls`] is the only caller — pulled out as its own function so
/// the rule can be unit tested against a [`serpiff_lsp::CallTarget`]
/// fixture, without a running language server.
///
/// The one exception to the value-like rule is C# (Issue #335, docs/design.md
/// §8 "C#" → "Calls（§12）"): a property (7) stays, since its getter / setter
/// body can hold calls (§4 `property:C.P`); a field, variable or constant
/// reference is still dropped.
fn exclude_non_call_targets(
    targets: Vec<serpiff_lsp::CallTarget>,
    language: LspLanguage,
) -> Vec<serpiff_lsp::CallTarget> {
    targets
        .into_iter()
        .filter(|call| {
            !call.kind.is_constructor_like()
                && !(call.kind.is_value_like()
                    && !(language == LspLanguage::CSharp
                        && call.kind == serpiff_lsp::SymbolKind::Property))
        })
        .collect()
}

/// docs/design.md §8 "Java" → "hover の応答": jdtls answers `contents: ""` (or
/// an empty / whitespace-only array) instead of `null` when it can't resolve
/// (e.g. a project whose import failed) — for Java that's "no hover", exactly
/// like `null`. Other languages' hovers pass through unchanged.
fn drop_blank_java_hover(
    hover: Option<serpiff_lsp::Hover>,
    language: LspLanguage,
) -> Option<serpiff_lsp::Hover> {
    hover.filter(|h| !(language == LspLanguage::Java && h.contents.trim().is_empty()))
}

/// perl-lsp answers a built-in function (`print`, `caller`) with nothing but a
/// `*from perlfunc.pod (…)*` line when it has no `perlfunc.pod` to read — for
/// Perl that is "no hover", exactly like `null`. Other languages' hovers pass
/// through unchanged.
fn drop_perl_builtin_hover(
    hover: Option<serpiff_lsp::Hover>,
    language: LspLanguage,
) -> Option<serpiff_lsp::Hover> {
    hover.filter(|h| {
        !(language == LspLanguage::Perl && super::hover_doc::is_perl_builtin_stub(&h.contents))
    })
}

/// Whether [`calls`] cuts a callee's name at its first `(`: Java and C#.
/// Swift's own names (`Point.scaled(by:)`) keep their argument labels, and
/// [`merge_same_callee`]'s name key relies on them.
fn strips_call_signatures(language: LspLanguage) -> bool {
    matches!(language, LspLanguage::Java | LspLanguage::CSharp)
}

/// jdtls's `to.name` carries the callee's signature — `greet(String) :
/// String` — and Roslyn's its parameter types — `Greeter.Greet(string)`,
/// `Mediator.Send<TResponse>(IRequest<TResponse>, CancellationToken)`: cut
/// at the first `(` (docs/design.md §8 "Java" / "C#" → "Calls（§12）"). The
/// type-name prefix and generic arguments stay.
fn strip_call_signatures(
    mut targets: Vec<serpiff_lsp::CallTarget>,
) -> Vec<serpiff_lsp::CallTarget> {
    targets.iter_mut().for_each(strip_call_signature);
    targets
}

/// [`strip_call_signatures`] for one element.
fn strip_call_signature(call: &mut serpiff_lsp::CallTarget) {
    {
        // The first `(` outside `<…>` (a generic argument list may hold one
        // in principle), and `paren > 0`: never leave an empty name behind.
        // A `<` opens a generic argument list only right after an identifier
        // character or `>` — not the `<` of `operator <` / `operator <<` /
        // `operator <=` (docs/design.md §8 "C#").
        let mut depth = 0usize;
        let mut previous = ' ';
        let paren = call.name.char_indices().find_map(|(i, c)| {
            let found = match c {
                '<' if previous.is_alphanumeric() || previous == '_' || previous == '>' => {
                    depth += 1;
                    None
                }
                '>' => {
                    depth = depth.saturating_sub(1);
                    None
                }
                '(' if depth == 0 => Some(i),
                _ => None,
            };
            previous = c;
            found
        });
        if let Some(paren) = paren.filter(|&paren| paren > 0) {
            call.name.truncate(paren);
        }
    }
}

/// The identity [`merge_same_callee`] groups by: the callee's file, its own
/// name range, and its name. The name is part of it (not just "uri +
/// selection", docs/design.md §8 "Swift") only because sourcekit-lsp points
/// EVERY standard-library callee at line 0, column 0 of the SDK's
/// `.swiftinterface` — without it, `Array.getter:count` and
/// `Array.init(arrayLiteral:)` would fold into one. Two in-repository
/// elements with the same file and range always carry the same name anyway.
type CalleeKey = (PathBuf, (u32, u32, u32, u32), String);

fn callee_key(call: &serpiff_lsp::CallTarget) -> CalleeKey {
    let r = call.selection;
    (
        call.location.path.clone(),
        (r.start.line, r.start.character, r.end.line, r.end.character),
        call.name.clone(),
    )
}

/// Folds `callHierarchy/outgoingCalls` elements naming the SAME callee
/// ([`callee_key`]) into one, concatenating their `from_ranges` — Issue #246,
/// docs/design.md §8 "Swift" → "応答の掃除": sourcekit-lsp returns one element
/// per call SITE, where gopls/tsc/rust-analyzer return one per callee (for
/// which this is a no-op). The first element's position in the list is
/// kept; the merged `from_ranges` are sorted into source order (and exact
/// duplicates dropped), keeping [`serpiff_lsp::CallTarget::from_ranges`]'s
/// "`[0]` is the first call site" contract, which sourcekit-lsp's own
/// element order doesn't follow.
fn merge_same_callee(targets: Vec<serpiff_lsp::CallTarget>) -> Vec<serpiff_lsp::CallTarget> {
    merge_callee_pairs_by(
        targets.into_iter().map(|call| (call, ())).collect(),
        |call, ()| callee_key(call),
    )
    .into_iter()
    .map(|(call, ())| call)
    .collect()
}

/// Folds the `@overload` elements of one Python callee into one (docs/design.md
/// §8 "Python" → "Calls（§12）"): ty answers `callHierarchy/outgoingCalls` with
/// one element per overload (`os.path.join` is 6, a user's `@overload`ed
/// `conv` is 3), each pointing at its own `def` and all carrying the same
/// `from_ranges`, so [`merge_same_callee`] (keyed on the name range) keeps them
/// apart. Elements with the same name and the same call sites are
/// one callee; the first element (the first overload) stays. Inside the
/// worktree the callee's file is part of the key (a method `get` of one class
/// and a function `get` elsewhere are not folded); a path outside it (an
/// absolute path — typeshed, a dependency) is not, because ty lists a stub's
/// platform variants (`ntpath.pyi` and `posixpath.pyi` for `os.path.join`) as
/// separate overloads too. A union receiver whose members all define the
/// method is folded as well (a limit).
fn merge_python_overloads(targets: Vec<serpiff_lsp::CallTarget>) -> Vec<serpiff_lsp::CallTarget> {
    merge_callee_pairs_by(
        targets.into_iter().map(|call| (call, ())).collect(),
        |call, ()| {
            let file = (!call.location.path.is_absolute()).then(|| call.location.path.clone());
            let mut sites: Vec<(u32, u32, u32, u32)> = call
                .from_ranges
                .iter()
                .map(|r| (r.start.line, r.start.character, r.end.line, r.end.character))
                .collect();
            sites.sort_unstable();
            (file, call.name.clone(), sites)
        },
    )
    .into_iter()
    .map(|(call, ())| call)
    .collect()
}

/// Merges again after [`keep_swift_callee`] / [`rename_swift_caller`]
/// renamed accessors (outgoing and incoming alike): a computed property's
/// getter and setter both become `Box.area`, but point at DIFFERENT
/// positions when written as explicit `get {}`/`set {}` (each accessor's
/// own keyword — Issue #246 review "a1"). Only an accessor that is its
/// unit itself (the `bool`) is grouped by the unit's key (plus file and
/// name) — they resolve to one `DeclRef` that differs only in position,
/// and [`restore_swift_units`] later gives them all the unit's. Every
/// other element — an ordinary callee/caller or an accessor that is not
/// its unit — is grouped by [`callee_key`] as before, so two different
/// callers that merely share a unit key (same-named methods of a local
/// type) are never folded.
fn merge_renamed_swift_callees(pairs: Vec<SwiftPair>) -> Vec<SwiftPair> {
    merge_callee_pairs_by(
        pairs
            .into_iter()
            .map(|(call, decl, is_unit)| (call, (decl, is_unit)))
            .collect(),
        |call, (decl, is_unit)| match (&decl.key, is_unit) {
            (Some(key), true) => (
                call.location.path.clone(),
                Some(key.clone()),
                call.name.clone(),
                None,
            ),
            _ => {
                let (path, range, name) = callee_key(call);
                (path, None, name, Some(range))
            }
        },
    )
    .into_iter()
    .map(|(call, (decl, is_unit))| (call, decl, is_unit))
    .collect()
}

/// Runs `restore` ([`restore_swift_unit`]) on each merged row that is an
/// accessor's unit and drops the flag. The key is the same before and after
/// a restore, so doing it after the merge resolves once per row instead of
/// once per call site. A `DeclRef` that is already a definition site is
/// left alone: narrowing only happens when `!is_definition_site`, so such
/// a decl is the unit itself already.
fn restore_swift_units(
    pairs: Vec<SwiftPair>,
    mut restore: impl FnMut(&DeclRef) -> Option<DeclRef>,
) -> Vec<(serpiff_lsp::CallTarget, DeclRef)> {
    pairs
        .into_iter()
        .map(|(call, decl, is_unit)| {
            let decl = if is_unit && !decl.is_definition_site {
                restore(&decl).unwrap_or(decl)
            } else {
                decl
            };
            (call, decl)
        })
        .collect()
}

/// [`merge_same_callee`] over `(CallTarget, T)` pairs, grouped by `key`
/// and keeping the first element's `T`.
fn merge_callee_pairs_by<T, K: std::hash::Hash + Eq>(
    pairs: Vec<(serpiff_lsp::CallTarget, T)>,
    key: impl Fn(&serpiff_lsp::CallTarget, &T) -> K,
) -> Vec<(serpiff_lsp::CallTarget, T)> {
    let mut index: HashMap<K, usize> = HashMap::new();
    let mut out: Vec<(serpiff_lsp::CallTarget, T)> = Vec::with_capacity(pairs.len());
    for (call, extra) in pairs {
        let k = key(&call, &extra);
        match index.get(&k) {
            Some(&i) => out[i].0.from_ranges.extend(call.from_ranges),
            None => {
                index.insert(k, out.len());
                out.push((call, extra));
            }
        }
    }
    for (call, _) in &mut out {
        call.from_ranges
            .sort_by_key(|r| (r.start.line, r.start.character, r.end.line, r.end.character));
        call.from_ranges.dedup();
    }
    out
}

/// The accessor kinds sourcekit-lsp spells into a property reference's
/// callee name (`Point.getter:length`, `setter:counter`, ...) — Issue #246.
const SWIFT_ACCESSOR_PREFIXES: &[&str] = &[
    "getter:",
    "setter:",
    "modify:",
    "_modify:",
    "read:",
    "_read:",
    "willSet:",
    "didSet:",
    "init:",
    "unsafeAddress:",
    "unsafeMutableAddress:",
];

/// `name` with its accessor prefix removed (`Point.getter:length` →
/// `Point.length`), or `None` if `name` isn't an accessor at all — the
/// prefix must start the name or directly follow a `.`, so an ordinary
/// method like `Stream.read(_:)` never matches `read:`.
fn strip_swift_accessor(name: &str) -> Option<String> {
    let mut start = 0;
    loop {
        let segment = &name[start..];
        if let Some(prefix) = SWIFT_ACCESSOR_PREFIXES
            .iter()
            .find(|prefix| segment.starts_with(**prefix))
        {
            return Some(format!("{}{}", &name[..start], &segment[prefix.len()..]));
        }
        start += segment.find('.')? + 1;
    }
}

/// An outgoing callee or incoming caller after [`rename_swift_accessor`]:
/// the `bool` is true for an accessor that is its property's / subscript's
/// unit itself (it still has to go through [`restore_swift_units`]).
type SwiftPair = (serpiff_lsp::CallTarget, DeclRef, bool);

/// docs/design.md §8 "Swift" → "応答の掃除" (Issue #246, #325): sourcekit-lsp
/// reports property REFERENCES as outgoing calls too (`Point.getter:x`).
/// Keeps an accessor callee only when it resolved to its computed
/// property's own `var` unit (or a subscript's own unit), with the accessor
/// dropped from its name (`Point.length`). A stored property resolves to
/// its type's head (or whatever unit it happens to sit in — never its own
/// `var` unit, which §4 doesn't create for one) and is dropped: otherwise
/// Calls fills up with property reads. Every non-accessor callee passes
/// through untouched.
fn keep_swift_callee(call: serpiff_lsp::CallTarget, decl: DeclRef) -> Option<SwiftPair> {
    rename_swift_accessor(call, decl, false)
}

/// The incoming counterpart of [`keep_swift_callee`] (Issue #325): an
/// accessor that is not its unit itself is a real call, so it stays (only
/// the prefix is cut from its name).
fn rename_swift_caller(call: serpiff_lsp::CallTarget, decl: DeclRef) -> Option<SwiftPair> {
    rename_swift_accessor(call, decl, true)
}

/// Shared by outgoing and incoming. A non-accessor passes through. An
/// accessor's name loses its prefix; whether it resolved to its property's
/// `var` unit or its subscript's `method` unit is the returned flag, and
/// an element that is not its unit is dropped unless `keep_other`.
///
/// "Its own unit" is judged from `decl.key`, not `decl.name` (narrowing
/// changes the latter; an explicit `get {}`'s `selectionRange` is its
/// keyword, which §12's narrowing names `get`) — see [`swift_unit_matches`].
fn rename_swift_accessor(
    mut call: serpiff_lsp::CallTarget,
    decl: DeclRef,
    keep_other: bool,
) -> Option<SwiftPair> {
    let Some(property) = strip_swift_accessor(&call.name) else {
        return Some((call, decl, false));
    };
    let is_unit = is_swift_accessor_unit(&decl, &property);
    if !is_unit && !keep_other {
        return None;
    }
    call.name = property;
    // A kept accessor that is not its unit (a local computed var's explicit
    // `get {}`, say) was narrowed to its keyword (`get`): name it like the
    // call.
    let mut decl = decl;
    if !is_unit && decl.narrowed {
        decl.name = Some(call.name.clone());
    }
    Some((call, decl, is_unit))
}

/// Turns a (possibly narrowed) accessor `decl` back into its unit: re-resolves
/// it at its own name position (`name_span`), which
/// narrowing leaves intact. That gives the unit's name and full range with
/// `is_definition_site: true` and no narrowing. `None` (keep `decl`) when
/// the unit has no name span, the file can't be read, or the unit found is
/// not the same one.
fn restore_swift_unit(
    resolver: &mut Resolver,
    texts: &mut WorktreeTexts,
    decl: &DeclRef,
) -> Option<DeclRef> {
    restore_swift_unit_with(decl, texts, |path, bytes, line, character| {
        resolver.resolve_at_line(path, bytes, line, character).ok()
    })
}

/// [`restore_swift_unit`] with the resolver behind `resolve(path, bytes,
/// line, character)`; `texts` supplies the file.
fn restore_swift_unit_with(
    decl: &DeclRef,
    texts: &mut WorktreeTexts,
    resolve: impl FnOnce(&str, &[u8], u32, usize) -> Option<DeclRef>,
) -> Option<DeclRef> {
    let span = decl.name_span?;
    let text = texts.get(&decl.path)?;
    let unit = resolve(&decl.path, text.as_bytes(), span.line, span.start_char)?;
    (unit.key == decl.key).then_some(unit)
}

/// Whether `decl` is the unit `property` (an accessor's name with the prefix
/// cut) names: a computed property's `var`, or a subscript's `method:…subscript`
/// (`Box.subscript(_:)`, the argument labels are dropped before comparing).
fn is_swift_accessor_unit(decl: &DeclRef, property: &str) -> bool {
    let Some(key) = decl.key.as_deref() else {
        return false;
    };
    match decl.kind {
        Some(serpiff_core::decls::DeclKind::Var) => swift_unit_matches(key, "var:", property),
        Some(serpiff_core::decls::DeclKind::Method) => {
            let base = property.split('(').next().unwrap_or(property);
            base.rsplit('.').next() == Some("subscript") && swift_unit_matches(key, "method:", base)
        }
        _ => false,
    }
}

/// Whether the unit `key` (`var:Box.area`, `var:Box.area#2`,
/// ``var:Box.`default` ``, `method:Box.subscript`,
/// `method:Box.subscript(i:)#2`) of kind `kind_prefix` is the one `name`
/// names (`Box.area`, `Box.default`, `Box.subscript` — sourcekit-lsp never
/// writes backticks or, here, argument labels) — the key's own name, with
/// the kind, a `#N` duplicate suffix and an overload's trailing `(labels)`
/// (§4 "Swift" overloads: serpiff writes `(i:)`, sourcekit-lsp `(_:)`, so
/// labels are not compared) dropped and backticks removed on both sides,
/// equals `name` or ends with `.` + it (an extension's or a nested type's
/// differently-qualified name).
fn swift_unit_matches(key: &str, kind_prefix: &str, name: &str) -> bool {
    let Some(unit) = key.strip_prefix(kind_prefix) else {
        return false;
    };
    let unit = match unit.rsplit_once('#') {
        Some((head, n)) if !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()) => head,
        _ => unit,
    };
    let unit = match unit.strip_suffix(')').and_then(|u| u.rsplit_once('(')) {
        Some((head, _)) => head,
        None => unit,
    };
    let unit = unit.replace('`', "");
    let name = name.replace('`', "");
    unit == name || unit.ends_with(&format!(".{name}"))
}

/// [`LspState`]'s own snake_case wire name, for [`ApiError::lsp_unavailable`]
/// (which takes a pre-rendered string rather than depending on
/// `serpiff-lsp` itself — see its doc comment).
fn lsp_state_str(state: LspState) -> &'static str {
    match state {
        LspState::Off => "off",
        LspState::Starting => "starting",
        LspState::Ready => "ready",
        LspState::Failed => "failed",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::response::IntoResponse;
    use std::path::PathBuf as StdPathBuf;

    /// A server that has never started its process — `state()` is `Off`,
    /// which is exactly what a server whose connection just died mid-request
    /// (the case [`map_lsp_error`]'s `Protocol`/`Io` arms exist for) also
    /// reports once its own `restart`/eviction has already reset it.
    fn fresh_server() -> serpiff_lsp::LspServer {
        serpiff_lsp::LspServer::new(serpiff_lsp::LspConfig::new(StdPathBuf::from("/tmp")))
    }

    fn import_failed() -> LspWarning {
        LspWarning {
            kind: serpiff_lsp::LspWarningKind::ImportFailed,
            reason: Some("Can't use Java 27 and Gradle 8.5.".to_string()),
            java_version: Some("21".to_string()),
        }
    }

    #[test]
    fn ready_warning_is_only_for_a_ready_server() {
        for state in [LspState::Off, LspState::Starting, LspState::Failed] {
            assert_eq!(ready_warning(&state, || Some(import_failed())), None);
        }
        assert_eq!(
            ready_warning(&LspState::Ready, || Some(import_failed())),
            Some(import_failed())
        );
        assert_eq!(ready_warning(&LspState::Ready, || None), None);
    }

    fn language_status(warning: Option<LspWarning>) -> serde_json::Value {
        serde_json::to_value(LanguageStatus {
            enabled: true,
            state: "ready",
            reason: None,
            extensions: &["java"],
            warning,
            code: None,
            progress: None,
            call_marks: None,
        })
        .expect("serialize")
    }

    fn failure_status(state: LspState, state_str: &'static str, reason: &str) -> serde_json::Value {
        serde_json::to_value(LanguageStatus {
            enabled: true,
            state: state_str,
            reason: Some(reason.to_string()),
            extensions: &["cpp"],
            warning: None,
            code: failed_code(&state, Some(reason)),
            progress: None,
            call_marks: None,
        })
        .expect("serialize")
    }

    #[test]
    fn language_status_carries_the_failure_code_only_for_a_known_failed_reason() {
        use serpiff_core::lsp::{
            CPP_NO_COMPILE_COMMANDS_REASON, KOTLIN_LSP_EXPIRED_REASON, SWIFT_XCODE_REQUIRED_REASON,
        };
        let cpp = failure_status(LspState::Failed, "failed", CPP_NO_COMPILE_COMMANDS_REASON);
        assert_eq!(cpp["code"], "cpp_no_compile_commands");
        assert_eq!(cpp["reason"], CPP_NO_COMPILE_COMMANDS_REASON);
        let swift = failure_status(LspState::Failed, "failed", SWIFT_XCODE_REQUIRED_REASON);
        assert_eq!(swift["code"], "swift_xcode_required");
        let kotlin = failure_status(LspState::Failed, "failed", KOTLIN_LSP_EXPIRED_REASON);
        assert_eq!(kotlin["code"], "kotlin_lsp_expired");
        let other = failure_status(LspState::Failed, "failed", "could not read it");
        assert!(other.get("code").is_none());
        for (state, state_str) in [
            (LspState::Ready, "ready"),
            (LspState::Starting, "starting"),
            (LspState::Off, "off"),
        ] {
            let status = failure_status(state, state_str, CPP_NO_COMPILE_COMMANDS_REASON);
            assert!(status.get("code").is_none(), "{state_str}");
        }
    }

    #[test]
    fn language_status_serializes_the_warning_and_omits_the_key_without_one() {
        let with = language_status(Some(import_failed()));
        assert_eq!(
            with["warning"],
            serde_json::json!({
                "kind": "import_failed",
                "reason": "Can't use Java 27 and Gradle 8.5.",
                "java_version": "21",
            })
        );
        let bare = LspWarning {
            reason: None,
            java_version: None,
            ..import_failed()
        };
        assert_eq!(
            language_status(Some(bare))["warning"],
            serde_json::json!({"kind": "import_failed", "reason": null, "java_version": null})
        );
        assert!(language_status(None).get("warning").is_none());
    }

    #[test]
    fn language_status_serializes_the_unity_editor_missing_warning() {
        let warning = LspWarning {
            kind: serpiff_lsp::LspWarningKind::UnityEditorMissing,
            reason: Some("Unity 6000.0.9f1 isn't installed".to_string()),
            java_version: None,
        };
        assert_eq!(
            language_status(Some(warning.clone()))["warning"],
            serde_json::json!({
                "kind": "unity_editor_missing",
                "reason": "Unity 6000.0.9f1 isn't installed",
                "java_version": null,
            })
        );
        assert_eq!(
            ready_warning(&LspState::Starting, || Some(warning.clone())),
            None
        );
        assert_eq!(
            ready_warning(&LspState::Ready, || Some(warning.clone())),
            Some(warning)
        );
    }

    async fn body_json(response: axum::response::Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("read body");
        serde_json::from_slice(&bytes).expect("parse json")
    }

    #[tokio::test]
    async fn map_lsp_error_maps_protocol_to_503_with_current_state() {
        let server = fresh_server();
        let response = map_lsp_error(&server, serpiff_lsp::Error::Protocol("boom".to_string()))
            .into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = body_json(response).await;
        assert_eq!(body["state"], "off");
        assert!(body["reason"].as_str().is_some_and(|r| r.contains("boom")));
    }

    #[tokio::test]
    async fn map_lsp_error_maps_io_to_503_with_current_state() {
        let server = fresh_server();
        let io_err = std::io::Error::new(std::io::ErrorKind::BrokenPipe, "pipe closed");
        let response = map_lsp_error(&server, serpiff_lsp::Error::Io(io_err)).into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = body_json(response).await;
        assert_eq!(body["state"], "off");
    }

    #[tokio::test]
    async fn map_lsp_error_maps_unavailable_to_503_with_reason() {
        let server = fresh_server();
        let response = map_lsp_error(
            &server,
            serpiff_lsp::Error::Unavailable("no gopls".to_string()),
        )
        .into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = body_json(response).await;
        assert_eq!(body["reason"], "no gopls");
    }

    #[tokio::test]
    async fn map_lsp_error_maps_file_loading_to_503_starting_whatever_the_state() {
        // Issue #567: the language server is `ready` (here `off`, a fresh
        // server), the file is not.
        let server = fresh_server();
        let response = map_lsp_error(&server, serpiff_lsp::Error::FileLoading).into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = body_json(response).await;
        assert_eq!(body["state"], "starting");
    }

    #[tokio::test]
    async fn map_lsp_error_maps_timeout_to_504() {
        let server = fresh_server();
        let response = map_lsp_error(&server, serpiff_lsp::Error::Timeout).into_response();
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
    }

    #[tokio::test]
    async fn map_lsp_error_maps_rejected_to_422_with_no_state() {
        // Per docs/design.md §8 "エラー": unlike every other arm here, `Rejected`
        // must NOT look like an `lsp_unavailable` response — no `state`/
        // `reason` fields at all, since the language server itself is
        // fine.
        let server = fresh_server();
        let response = map_lsp_error(
            &server,
            serpiff_lsp::Error::Rejected("Wide is not a function".to_string()),
        )
        .into_response();
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = body_json(response).await;
        assert_eq!(body["error"], "Wide is not a function");
        assert!(body.get("state").is_none(), "{body:?}");
        assert!(body.get("reason").is_none(), "{body:?}");
    }

    #[tokio::test]
    async fn map_lsp_error_maps_not_served_to_422_not_served_with_reason() {
        let server = fresh_server();
        let response = map_lsp_error(
            &server,
            serpiff_lsp::Error::NotServed {
                reason: "apps/pkgA".to_string(),
            },
        )
        .into_response();
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = body_json(response).await;
        assert_eq!(body["code"], "not_served");
        assert_eq!(body["reason"], "apps/pkgA");
        assert!(body["error"].as_str().is_some_and(|e| !e.is_empty()));
        assert!(body.get("state").is_none(), "{body:?}");
    }

    fn pos(line: u32, character: u32) -> serpiff_lsp::Position {
        serpiff_lsp::Position { line, character }
    }

    /// Prefixes `path` with a drive letter on Windows, where a bare
    /// `/usr/...`-style path isn't absolute (no drive, no `\\?\`) the way
    /// it is on Unix — the GOROOT fixture paths below need
    /// `loc.path.is_absolute()` to actually hold for
    /// [`hover_suppression`]'s `Builtin` branch to be reachable at all. A
    /// no-op on Unix.
    #[cfg(windows)]
    fn abs(path: &str) -> String {
        format!("C:{path}")
    }
    #[cfg(not(windows))]
    fn abs(path: &str) -> String {
        path.to_string()
    }

    fn loc(
        path: &str,
        start: serpiff_lsp::Position,
        end: serpiff_lsp::Position,
    ) -> serpiff_lsp::Location {
        serpiff_lsp::Location {
            path: StdPathBuf::from(path),
            range: serpiff_lsp::Range { start, end },
            target_range: None,
        }
    }

    /// A minimal `CallTarget` fixture, only `name`/`kind` set meaningfully
    /// — enough for [`exclude_non_call_targets`], which only reads `kind`.
    fn call_target(name: &str, kind: serpiff_lsp::SymbolKind) -> serpiff_lsp::CallTarget {
        serpiff_lsp::CallTarget {
            name: name.to_string(),
            location: loc("f.rs", pos(0, 0), pos(0, 1)),
            selection: serpiff_lsp::Range {
                start: pos(0, 0),
                end: pos(0, 1),
            },
            from_ranges: vec![serpiff_lsp::Range {
                start: pos(1, 0),
                end: pos(1, 1),
            }],
            kind,
        }
    }

    #[test]
    fn exclude_non_call_targets_drops_enum_member_and_struct_only() {
        // Issue #164 stage 3: a fixture covering all three `SymbolKind`
        // values (`EnumMember`, `Struct`, and `Other` — twice, standing in
        // for ordinary `Function`/`Method` callees) rust-analyzer's
        // `callHierarchy/outgoingCalls` can report for a callee in this
        // codebase's fixture crate (docs/design.md §8 "Rust" → "Calls
        // （§12）への影響") — only the Function/Method-like (`Other`) ones
        // should remain, which also pins that nothing besides
        // `EnumMember`/`Struct` gets dropped.
        let targets = vec![
            call_target("InvalidPath", serpiff_lsp::SymbolKind::EnumMember),
            call_target("PathError", serpiff_lsp::SymbolKind::Struct),
            call_target("shout", serpiff_lsp::SymbolKind::Other),
            call_target("greet", serpiff_lsp::SymbolKind::Other),
        ];
        let filtered = exclude_non_call_targets(targets, LspLanguage::Kotlin);
        let kept: Vec<&str> = filtered.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(kept, vec!["shout", "greet"]);
    }

    #[test]
    fn exclude_non_call_targets_also_drops_property_field_variable_and_constant() {
        // Issue #245, docs/design.md §8 "Kotlin" → "Calls（§12、全言語の変更）":
        // kotlin-lsp mixes property/field/variable/constant references into
        // `outgoingCalls`'s own `to` — a fixture covering all four (plus
        // `Other`, standing in for an ordinary call) pins that exactly those
        // four are dropped, alongside the existing enum-member/struct rule.
        let targets = vec![
            call_target("area", serpiff_lsp::SymbolKind::Other),
            call_target("aProperty", serpiff_lsp::SymbolKind::Property),
            call_target("aField", serpiff_lsp::SymbolKind::Field),
            call_target("aVariable", serpiff_lsp::SymbolKind::Variable),
            call_target("A_CONSTANT", serpiff_lsp::SymbolKind::Constant),
            call_target("InvalidPath", serpiff_lsp::SymbolKind::EnumMember),
        ];
        let filtered = exclude_non_call_targets(targets, LspLanguage::Kotlin);
        let kept: Vec<&str> = filtered.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(kept, vec!["area"]);
    }

    // -- Java (Issue #269) --------------------------------------------------

    fn hover_of(contents: &str) -> Option<serpiff_lsp::Hover> {
        Some(serpiff_lsp::Hover {
            contents: contents.to_string(),
            range: None,
        })
    }

    #[test]
    fn a_blank_java_hover_is_no_hover() {
        for contents in ["", "\n\n", "  "] {
            assert!(
                drop_blank_java_hover(hover_of(contents), LspLanguage::Java).is_none(),
                "{contents:?}"
            );
        }
        assert!(drop_blank_java_hover(None, LspLanguage::Java).is_none());
    }

    #[test]
    fn a_non_blank_java_hover_and_other_languages_pass_through() {
        assert!(
            drop_blank_java_hover(hover_of("```java\nint x\n```"), LspLanguage::Java).is_some()
        );
        assert!(drop_blank_java_hover(hover_of(""), LspLanguage::Kotlin).is_some());
    }

    #[test]
    fn a_perl_builtin_stub_hover_is_no_hover() {
        let stub = "*from perlfunc.pod (perl 5.34.1 (runtime))*\n";
        assert!(drop_perl_builtin_hover(hover_of(stub), LspLanguage::Perl).is_none());
        assert!(drop_perl_builtin_hover(None, LspLanguage::Perl).is_none());
        // Anything else, and other languages, pass through.
        assert!(
            drop_perl_builtin_hover(hover_of("```perl\nsub f {\n```"), LspLanguage::Perl).is_some()
        );
        assert!(
            drop_perl_builtin_hover(
                hover_of("*from perlfunc.pod (x)*\n\nmore"),
                LspLanguage::Perl
            )
            .is_some()
        );
        assert!(drop_perl_builtin_hover(hover_of(stub), LspLanguage::Python).is_some());
    }

    #[test]
    fn strip_call_signatures_cuts_at_the_first_parenthesis() {
        let stripped = strip_call_signatures(vec![
            swift_call("greet(String) : String", "A.java", 12, 30),
            swift_call("Greeter(String)", "A.java", 7, 20),
            swift_call("Plain", "P.java", 3, 21),
            swift_call("(anonymous)", "A.java", 40, 41),
        ]);
        let names: Vec<&str> = stripped.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["greet", "Greeter", "Plain", "(anonymous)"]);
    }

    // -- C# (Issue #335) -------------------------------------------------

    #[test]
    fn strip_call_signatures_keeps_the_type_prefix_and_generic_arguments_for_csharp() {
        let stripped = strip_call_signatures(vec![
            swift_call("Greeter.Greet(string)", "A.cs", 12, 30),
            swift_call(
                "Mediator.Send<TResponse>(IRequest<TResponse>, CancellationToken)",
                "M.cs",
                3,
                9,
            ),
            swift_call("Greeter.Greeter(string)", "A.cs", 7, 20),
            swift_call("Program.Prop", "P.cs", 3, 21),
        ]);
        let names: Vec<&str> = stripped.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "Greeter.Greet",
                "Mediator.Send<TResponse>",
                "Greeter.Greeter",
                "Program.Prop"
            ]
        );
    }

    #[test]
    fn strip_call_signatures_cuts_at_the_first_parenthesis_outside_angle_brackets() {
        let stripped = strip_call_signatures(vec![
            swift_call("Foo<Func<int>>.Bar(x)", "A.cs", 1, 2),
            swift_call("Weird<(int, int)>.Baz(y)", "A.cs", 3, 4),
            swift_call("<T>(x)", "A.cs", 5, 6),
            swift_call("Vector.operator <(Vector, Vector)", "A.cs", 7, 8),
            swift_call("Vector.operator <<(Vector, int)", "A.cs", 9, 10),
            swift_call("Vector.operator <=(Vector, Vector)", "A.cs", 11, 12),
            swift_call("Vector.operator >(Vector, Vector)", "A.cs", 13, 14),
            swift_call("Box<int>.operator <(Box<int>, Box<int>)", "A.cs", 15, 16),
            // Real Roslyn names (2026-09-30).
            swift_call("Vec.operator <(Demo.Vec, Demo.Vec)", "A.cs", 17, 18),
            swift_call("Vec.implicit operator int(Demo.Vec)", "A.cs", 19, 20),
        ]);
        let names: Vec<&str> = stripped.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "Foo<Func<int>>.Bar",
                "Weird<(int, int)>.Baz",
                "<T>",
                "Vector.operator <",
                "Vector.operator <<",
                "Vector.operator <=",
                "Vector.operator >",
                "Box<int>.operator <",
                "Vec.operator <",
                "Vec.implicit operator int"
            ]
        );
    }

    #[test]
    fn only_java_and_csharp_strip_call_signatures() {
        assert!(strips_call_signatures(LspLanguage::Java));
        assert!(strips_call_signatures(LspLanguage::CSharp));
        assert!(!strips_call_signatures(LspLanguage::Cpp));
        assert!(!strips_call_signatures(LspLanguage::Perl));
        for language in [
            LspLanguage::Go,
            LspLanguage::TypeScript,
            LspLanguage::Rust,
            LspLanguage::Kotlin,
            LspLanguage::Swift,
        ] {
            assert!(!strips_call_signatures(language), "{language:?}");
        }
    }

    #[test]
    fn only_a_managed_python_cpp_or_perl_session_gets_the_original_repository() {
        use serpiff_core::store::WorktreeMode::{External, Managed};
        for language in LspLanguage::ALL {
            for mode in [Managed, External] {
                assert_eq!(
                    should_look_up_origin(language, LspScope::Head, mode),
                    matches!(
                        language,
                        LspLanguage::Python | LspLanguage::Cpp | LspLanguage::Perl
                    ) && mode == Managed,
                    "{language:?} {mode:?}"
                );
            }
        }
    }

    #[test]
    fn csharp_overloads_at_different_positions_stay_apart_after_stripping() {
        // `Greet(string)` and `Greet(string, int)` both become `Greeter.Greet`
        // but point at different names, so the merge keeps two elements; two
        // call sites of one overload merge into one.
        let one = swift_call("Greeter.Greet(string)", "G.cs", 20, 5);
        let two = swift_call("Greeter.Greet(string, int)", "G.cs", 25, 6);
        let again = swift_call("Greeter.Greet(string)", "G.cs", 20, 9);
        let merged = merge_same_callee(strip_call_signatures(vec![one, two, again]));
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].from_ranges.len(), 2);
    }

    #[test]
    fn exclude_non_call_targets_for_csharp_keeps_only_the_property_of_the_value_kinds() {
        // docs/design.md §8 "C#" → "Calls（§12）": measured kinds of an
        // outgoing list — Method (`Other`), Property, Constant, Field,
        // EnumMember. A property stays (its accessors can hold calls).
        let targets = vec![
            call_target("Greeter.Greet", serpiff_lsp::SymbolKind::Other),
            call_target("Greeter.Name", serpiff_lsp::SymbolKind::Property),
            call_target("Greeter.Max", serpiff_lsp::SymbolKind::Constant),
            call_target("Pt.X", serpiff_lsp::SymbolKind::Field),
            call_target("local", serpiff_lsp::SymbolKind::Variable),
            call_target("Color.Red", serpiff_lsp::SymbolKind::EnumMember),
        ];
        let filtered = exclude_non_call_targets(targets, LspLanguage::CSharp);
        let kept: Vec<&str> = filtered.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(kept, vec!["Greeter.Greet", "Greeter.Name"]);
    }

    #[test]
    fn exclude_non_call_targets_still_drops_properties_for_the_other_languages() {
        let targets = vec![call_target("aProperty", serpiff_lsp::SymbolKind::Property)];
        assert!(exclude_non_call_targets(targets, LspLanguage::Kotlin).is_empty());
    }

    #[test]
    fn java_calls_to_the_same_method_from_several_sites_merge_into_one() {
        // jdtls returns one element per call site, each already carrying
        // every from-range of the callee (measured: two elements with the
        // same two ranges).
        let mut first = swift_call("greet(String) : String", "Greeter.java", 12, 5);
        first.from_ranges = vec![range(5, 20, 25), range(6, 20, 25)];
        let mut second = first.clone();
        second.from_ranges = vec![range(6, 20, 25), range(5, 20, 25)];
        let merged = merge_same_callee(strip_call_signatures(vec![first, second]));
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].name, "greet");
        assert_eq!(
            merged[0].from_ranges,
            vec![range(5, 20, 25), range(6, 20, 25)]
        );
    }

    // Constructor callees (jdtls kinds 9 / 5) are kept because their kinds
    // map to `SymbolKind::Other`: see `convert`'s
    // `symbol_kind_class_and_constructor_are_ordinary_calls`.

    // -- Calls: merging and Swift accessors (Issue #246) ------------------

    fn range(line: u32, start: u32, end: u32) -> serpiff_lsp::Range {
        serpiff_lsp::Range {
            start: pos(line, start),
            end: pos(line, end),
        }
    }

    fn swift_call(
        name: &str,
        path: &str,
        selection_line: u32,
        from_line: u32,
    ) -> serpiff_lsp::CallTarget {
        serpiff_lsp::CallTarget {
            name: name.to_string(),
            location: loc(path, pos(selection_line, 4), pos(selection_line, 9)),
            selection: range(selection_line, 4, 9),
            from_ranges: vec![range(from_line, 2, 2)],
            kind: serpiff_lsp::SymbolKind::Other,
        }
    }

    /// [`super::keep_swift_callee`] without a restore step.
    fn keep_swift_callee(
        call: serpiff_lsp::CallTarget,
        decl: DeclRef,
    ) -> Option<(serpiff_lsp::CallTarget, DeclRef)> {
        super::keep_swift_callee(call, decl).map(|(call, decl, _)| (call, decl))
    }

    /// A resolved `DeclRef` fixture: `key` is the unit's key, `name` what
    /// the name ended up as (possibly narrowed — review "a1").
    fn decl_ref(
        kind: Option<serpiff_core::decls::DeclKind>,
        key: Option<&str>,
        name: Option<&str>,
    ) -> DeclRef {
        DeclRef {
            path: "Sources/Core/Shapes.swift".to_string(),
            key: key.map(str::to_string),
            name: name.map(str::to_string),
            kind,
            start_line: 1,
            end_line: 1,
            in_repo: true,
            in_diff: false,
            status: None,
            viewed: None,
            changed_since_viewed: None,
            is_definition_site: false,
            name_span: None,
            receiver: None,
            resolved_line: 1,
            resolved_char: 0,
            narrowed: false,
            head_end_line: None,
        }
    }

    // -- Python (Issue #333, docs/design.md §8 "Python" → "Calls（§12）") ----

    /// ty's outgoing element for one `@overload` of a callee: its own `def`
    /// line, the caller's call sites on `from_lines`.
    fn python_call(
        name: &str,
        path: &str,
        selection_line: u32,
        from_lines: &[u32],
    ) -> serpiff_lsp::CallTarget {
        serpiff_lsp::CallTarget {
            name: name.to_string(),
            location: loc(path, pos(selection_line, 4), pos(selection_line + 1, 0)),
            selection: range(selection_line, 4, 8),
            from_ranges: from_lines.iter().map(|l| range(*l, 4, 8)).collect(),
            kind: serpiff_lsp::SymbolKind::Other,
        }
    }

    #[test]
    fn python_overloads_of_one_callee_fold_into_the_first() {
        // `conv` with two `@overload`s and the implementation, all called at
        // the same two sites (a real ty answer).
        let merged = merge_python_overloads(vec![
            python_call("greet", "pkg/core.py", 12, &[7]),
            python_call("conv", "pkg/core.py", 27, &[5, 6]),
            python_call("conv", "pkg/core.py", 29, &[5, 6]),
            python_call("conv", "pkg/core.py", 30, &[5, 6]),
        ]);
        let names: Vec<&str> = merged.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["greet", "conv"]);
        assert_eq!(
            merged[1].selection,
            range(27, 4, 8),
            "the first overload stays"
        );
        assert_eq!(merged[1].from_ranges, vec![range(5, 4, 8), range(6, 4, 8)]);
    }

    #[test]
    fn python_overloads_in_a_stub_outside_the_worktree_fold_across_the_platform_variants() {
        // `os.path.join` is 3 elements in ntpath.pyi and 3 in posixpath.pyi.
        let calls: Vec<_> = [
            ("/cache/stdlib/ntpath.pyi", 116),
            ("/cache/stdlib/ntpath.pyi", 118),
            ("/cache/stdlib/posixpath.pyi", 178),
            ("/cache/stdlib/posixpath.pyi", 185),
        ]
        .into_iter()
        .map(|(path, line)| python_call("join", &abs(path), line, &[23]))
        .collect();
        let merged = merge_python_overloads(calls);
        assert_eq!(merged.len(), 1);
        assert_eq!(
            merged[0].location.path,
            StdPathBuf::from(abs("/cache/stdlib/ntpath.pyi"))
        );
    }

    #[test]
    fn the_origin_repo_is_looked_up_only_for_a_managed_python_cpp_or_perl_session() {
        use serpiff_core::store::WorktreeMode::{External, Managed};
        assert!(should_look_up_origin(
            LspLanguage::Python,
            LspScope::Head,
            Managed
        ));
        assert!(!should_look_up_origin(
            LspLanguage::Python,
            LspScope::Head,
            External
        ));
        assert!(should_look_up_origin(
            LspLanguage::Python,
            LspScope::Commit,
            External
        ));
        assert!(should_look_up_origin(
            LspLanguage::Cpp,
            LspScope::Head,
            Managed
        ));
        assert!(!should_look_up_origin(
            LspLanguage::Cpp,
            LspScope::Head,
            External
        ));
        assert!(should_look_up_origin(
            LspLanguage::Cpp,
            LspScope::Commit,
            External
        ));
        assert!(should_look_up_origin(
            LspLanguage::Perl,
            LspScope::Head,
            Managed
        ));
        assert!(!should_look_up_origin(
            LspLanguage::Perl,
            LspScope::Head,
            External
        ));
        assert!(should_look_up_origin(
            LspLanguage::Perl,
            LspScope::Commit,
            External
        ));
        assert!(!should_look_up_origin(
            LspLanguage::Go,
            LspScope::Head,
            Managed
        ));
        assert!(!should_look_up_origin(
            LspLanguage::Rust,
            LspScope::Head,
            Managed
        ));
    }

    #[test]
    fn python_overloads_fold_even_when_their_call_sites_come_in_another_order() {
        let merged = merge_python_overloads(vec![
            python_call("conv", "pkg/core.py", 27, &[5, 6]),
            python_call("conv", "pkg/core.py", 29, &[6, 5]),
        ]);
        assert_eq!(merged.len(), 1);
    }

    #[test]
    fn python_same_name_in_different_worktree_files_or_at_different_sites_stays_apart() {
        let merged = merge_python_overloads(vec![
            python_call("get", "pkg/a.py", 3, &[10]),
            python_call("get", "pkg/b.py", 3, &[10]),
            python_call("get", "pkg/a.py", 20, &[11]),
        ]);
        assert_eq!(merged.len(), 3);
    }

    #[test]
    fn merge_same_callee_folds_call_sites_into_one_element_in_source_order() {
        // sourcekit-lsp: one element per call SITE, not in source order.
        let merged = merge_same_callee(vec![
            swift_call("localHelper()", "a.swift", 81, 90),
            swift_call("Point.origin()", "a.swift", 23, 84),
            swift_call("localHelper()", "a.swift", 81, 87),
            swift_call("localHelper()", "a.swift", 81, 90),
        ]);
        let names: Vec<&str> = merged.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["localHelper()", "Point.origin()"]);
        assert_eq!(
            merged[0].from_ranges,
            vec![range(87, 2, 2), range(90, 2, 2)],
            "concatenated, sorted, exact duplicates dropped"
        );
        assert_eq!(merged[1].from_ranges, vec![range(84, 2, 2)]);
    }

    /// A tsc-shaped file-level caller: `kind: Module`, named after the path,
    /// covering the whole file, `selectionRange` 1:0.
    fn file_caller(path: &str, sites: &[(u32, u32, u32)]) -> serpiff_lsp::CallTarget {
        serpiff_lsp::CallTarget {
            name: format!("/abs/{path}"),
            location: loc(path, pos(0, 0), pos(99, 0)),
            selection: range(1, 0, 0),
            from_ranges: sites.iter().map(|&(l, s, e)| range(l, s, e)).collect(),
            kind: serpiff_lsp::SymbolKind::Module,
        }
    }

    const CALLER_TS: &str = "import { f } from \"./a\";\n\
        \n\
        export function run() {\n\
        \x20 f();\n\
        }\n\
        \n\
        describe(\"suite\", () => {\n\
        \x20 it(\"does\", () => {\n\
        \x20   f();\n\
        \x20 });\n\
        \x20 it(\"more\", () => {\n\
        \x20   f();\n\
        \x20   f();\n\
        \x20 });\n\
        });\n";

    #[test]
    fn split_file_callers_makes_one_element_per_enclosing_unit() {
        let dir = tempfile::TempDir::new().unwrap();
        std::fs::write(dir.path().join("caller.test.ts"), CALLER_TS).unwrap();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        // Call sites (0-based lines): 3 in `run`, 8 in the first `it`, 11 and
        // 12 in the second — given out of order.
        let split = split_file_callers(
            vec![
                file_caller(
                    "caller.test.ts",
                    &[(12, 4, 5), (3, 2, 3), (8, 4, 5), (11, 4, 5)],
                ),
                call_target("other", serpiff_lsp::SymbolKind::Other),
            ],
            &mut texts,
        );
        let summary: Vec<(String, Vec<u32>)> = split
            .iter()
            .map(|(c, _)| {
                (
                    c.name.clone(),
                    c.from_ranges.iter().map(|r| r.start.line).collect(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                ("run".to_string(), vec![3]),
                ("it \"does\"".to_string(), vec![8]),
                ("it \"more\"".to_string(), vec![11, 12]),
                ("other".to_string(), vec![1]),
            ],
            "{split:#?}"
        );
        // The element sits at its unit's own name, not at the file's line 1,
        // and no longer claims to be a file.
        assert_eq!(split[0].0.selection.start.line, 2, "`run` is on line 3");
        assert_eq!(split[0].0.location.range, split[0].0.selection);
        assert_eq!(split[0].0.location.target_range, None);
        assert!(split.iter().all(|(c, _)| !c.kind.is_file_like()));
        // Made elements are flagged (no `target_range` is added for them);
        // the ordinary caller is not.
        let flags: Vec<bool> = split.iter().map(|(_, is_unit)| *is_unit).collect();
        assert_eq!(flags, vec![true, true, true, false]);
    }

    const USAGES_GO: &str = "package main\n\
        \n\
        import \"fmt\"\n\
        \n\
        const Limit = 3\n\
        \n\
        func a() {\n\
        \tfmt.Println(Limit)\n\
        \tfmt.Println(Limit + 1)\n\
        }\n\
        \n\
        func b() int {\n\
        \treturn Limit\n\
        }\n";

    fn usage_location(path: &str, line: u32, start: u32, end: u32) -> serpiff_lsp::Location {
        loc(path, pos(line, start), pos(line, end))
    }

    /// Shorthand for what [`split_usages`] returned: (name, first line of
    /// the sites, number of sites, placed).
    fn usage_summary(split: &[(serpiff_lsp::CallTarget, bool)]) -> Vec<(String, Vec<u32>, bool)> {
        split
            .iter()
            .map(|(call, placed)| {
                (
                    call.name.clone(),
                    call.from_ranges.iter().map(|r| r.start.line).collect(),
                    *placed,
                )
            })
            .collect()
    }

    #[test]
    fn split_usages_groups_locations_by_unit_in_source_order_without_duplicates() {
        let dir = tempfile::TempDir::new().unwrap();
        std::fs::write(dir.path().join("u.go"), USAGES_GO).unwrap();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        // Out of order, with `Limit` on line 9 (0-based 8) given twice and
        // an import line (0-based 2) among them.
        let split = split_usages(
            &[
                usage_location("u.go", 12, 8, 13),
                usage_location("u.go", 8, 14, 19),
                usage_location("u.go", 7, 14, 19),
                usage_location("u.go", 2, 7, 12),
                usage_location("u.go", 8, 14, 19),
            ],
            &mut texts,
        );
        assert_eq!(
            usage_summary(&split),
            vec![
                ("package main".to_string(), vec![2], true),
                ("a".to_string(), vec![7, 8], true),
                ("b".to_string(), vec![12], true),
            ],
            "{split:#?}"
        );
        // Each element sits at its unit's own name and is not narrowed.
        assert_eq!(split[1].0.selection.start.line, 6, "`a` is on line 7");
        assert_eq!(split[1].0.location.target_range, None);
    }

    #[test]
    fn split_usages_keeps_each_location_no_unit_takes_as_its_own_unplaced_element() {
        let dir = tempfile::TempDir::new().unwrap();
        std::fs::write(dir.path().join("u.go"), USAGES_GO).unwrap();
        std::fs::write(dir.path().join("broken.go"), "func (\n").unwrap();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        let outside = if cfg!(windows) {
            "C:/x/y.go"
        } else {
            "/x/y.go"
        };
        let split = split_usages(
            &[
                usage_location(outside, 4, 1, 3),
                usage_location(outside, 1, 0, 2),
                usage_location("gone.go", 0, 0, 1),
                usage_location("u.go", 7, 14, 19),
                usage_location("broken.go", 0, 5, 6),
                usage_location("broken.go", 1, 0, 1),
            ],
            &mut texts,
        );
        let summary = usage_summary(&split);
        // The order of the elements is not asserted: the placed unit is
        // there, and every other location is its own unplaced element.
        assert!(
            summary.contains(&("a".to_string(), vec![7], true)),
            "{summary:?}"
        );
        let unplaced: Vec<_> = split.iter().filter(|(_, placed)| !placed).collect();
        // Five unplaced locations (two outside the worktree, one in a file
        // that is not there, two in a file with a syntax error), one element
        // each, with an empty name (the web then shows the file's name), empty
        // selection at the location's start.
        assert_eq!(unplaced.len(), 5, "{split:#?}");
        for (call, _) in &unplaced {
            assert_eq!(call.name, "");
            assert_eq!(call.selection.start, call.selection.end);
            assert_eq!(call.selection.start, call.from_ranges[0].start);
            assert_eq!(call.from_ranges.len(), 1);
        }
        // Sites of a path are in source order (line 1 before line 4).
        let lines: Vec<u32> = unplaced
            .iter()
            .filter(|(c, _)| c.location.path.as_path() == Path::new(outside))
            .map(|(c, _)| c.from_ranges[0].start.line)
            .collect();
        assert_eq!(lines, vec![1, 4]);
    }

    fn usage_row(
        path: &str,
        key: Option<&str>,
        kind: Option<serpiff_core::decls::DeclKind>,
        start_line: u32,
        placed: bool,
        site_line: u32,
    ) -> (serpiff_lsp::CallTarget, DeclRef, bool) {
        let at = range(site_line, 1, 4);
        let decl = DeclRef {
            path: path.to_string(),
            key: key.map(str::to_string),
            name: key.map(str::to_string),
            kind,
            start_line,
            end_line: start_line + 2,
            in_repo: true,
            in_diff: false,
            status: None,
            viewed: None,
            changed_since_viewed: None,
            is_definition_site: key.is_some(),
            name_span: None,
            receiver: None,
            narrowed: false,
            head_end_line: None,
            resolved_line: site_line + 1,
            resolved_char: 1,
        };
        let call = serpiff_lsp::CallTarget {
            name: key.unwrap_or("").to_string(),
            location: loc(path, at.start, at.end),
            selection: at,
            from_ranges: vec![at],
            kind: serpiff_lsp::SymbolKind::Other,
        };
        (call, decl, placed)
    }

    #[test]
    fn finish_usages_drops_header_and_use_orders_by_path_then_unit_line() {
        use serpiff_core::decls::DeclKind;
        let dir = tempfile::TempDir::new().unwrap();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        let rows = vec![
            usage_row("b.rs", Some("fn:z"), Some(DeclKind::Func), 30, true, 31),
            usage_row("a.rs", Some("header"), Some(DeclKind::Header), 1, true, 0),
            usage_row("a.rs", Some("fn:y"), Some(DeclKind::Func), 20, true, 21),
            usage_row("a.rs", Some("use:x"), Some(DeclKind::Use), 3, true, 3),
            // A position no unit took, between the two units by its line.
            usage_row("a.rs", None, None, 9, false, 8),
            usage_row("a.rs", Some("const:c"), Some(DeclKind::Const), 10, true, 12),
        ];
        let usages = finish_usages(rows, &mut texts);
        let got: Vec<(&str, u32, Option<&str>)> = usages
            .iter()
            .map(|u| {
                (
                    u.decl.path.as_str(),
                    u.decl.start_line,
                    u.decl.key.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                // The unplaced row: declaration dropped, its own line.
                ("a.rs", 9, None),
                ("a.rs", 10, Some("const:c")),
                ("a.rs", 20, Some("fn:y")),
                ("b.rs", 30, Some("fn:z")),
            ],
            "{usages:#?}"
        );
        // 1-based char ranges, converted without the file (not readable).
        assert_eq!(usages[0].from_ranges[0].start_line, 9);
    }

    #[test]
    fn names_absolute_path_of_needs_a_separator_before_the_match() {
        assert!(names_absolute_path_of(
            "/w/packages/b/x.ts",
            "packages/b/x.ts"
        ));
        assert!(names_absolute_path_of(
            "C:\\w\\packages\\b\\x.ts",
            "packages/b/x.ts"
        ));
        assert!(!names_absolute_path_of(
            "/w/notpackages/b/x.ts",
            "packages/b/x.ts"
        ));
        assert!(!names_absolute_path_of(
            "packages/b/x.ts",
            "packages/b/x.ts"
        ));
        assert!(!names_absolute_path_of("greet", "packages/b/x.ts"));
    }

    #[test]
    fn split_file_callers_mixes_units_with_what_no_unit_covers() {
        let dir = tempfile::TempDir::new().unwrap();
        std::fs::write(dir.path().join("caller.test.ts"), CALLER_TS).unwrap();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        // One site in `run` (line 3), one far past the end of the file.
        let split = split_file_callers(
            vec![file_caller("caller.test.ts", &[(3, 2, 3), (999, 0, 1)])],
            &mut texts,
        );
        let summary: Vec<(&str, Vec<u32>, bool)> = split
            .iter()
            .map(|(c, unit)| {
                (
                    c.name.as_str(),
                    c.from_ranges.iter().map(|r| r.start.line).collect(),
                    *unit,
                )
            })
            .collect();
        // The original element keeps only the site no unit covers, under its
        // worktree-relative name.
        assert_eq!(
            summary,
            vec![("run", vec![3], true), ("caller.test.ts", vec![999], false)]
        );
        assert!(split[1].0.kind.is_file_like());
    }

    #[test]
    fn split_file_callers_keeps_what_it_cannot_place() {
        let dir = tempfile::TempDir::new().unwrap();
        std::fs::write(dir.path().join("notes.txt"), "a\nb\n").unwrap();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        let original = vec![
            // A language `serpiff_lang` doesn't outline.
            file_caller("notes.txt", &[(1, 0, 1)]),
            // A file that doesn't exist.
            file_caller("gone.ts", &[(0, 0, 1)]),
            // Outside the worktree.
            serpiff_lsp::CallTarget {
                location: loc("/elsewhere/x.ts", pos(0, 0), pos(9, 0)),
                ..file_caller("x.ts", &[(0, 0, 1)])
            },
        ];
        let split = split_file_callers(original.clone(), &mut texts);
        assert!(split.iter().all(|(_, is_unit)| !is_unit));
        let kept: Vec<serpiff_lsp::CallTarget> = split.into_iter().map(|(c, _)| c).collect();
        // Only the tsc-style absolute name of a relative file is shortened.
        let mut expected = original;
        expected[0].name = "notes.txt".to_string();
        expected[1].name = "gone.ts".to_string();
        assert_eq!(kept, expected);
    }

    #[test]
    fn merge_same_callee_folds_incoming_call_sites_of_one_caller() {
        // sourcekit-lsp's incoming calls: one element per call site of the
        // same caller (§12 "同じ呼び出し元はまとめる").
        let merged = merge_same_callee(vec![
            swift_call("greet(_:)", "a.swift", 4, 12),
            swift_call("other()", "a.swift", 20, 22),
            swift_call("greet(_:)", "a.swift", 4, 8),
        ]);
        let names: Vec<&str> = merged.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["greet(_:)", "other()"], "server order is kept");
        assert_eq!(merged[0].from_ranges, vec![range(8, 2, 2), range(12, 2, 2)]);
    }

    #[test]
    fn caller_char_range_converts_with_the_callers_text_or_passes_through() {
        // 'é' is 1 UTF-16 unit, '😀' is 2: `f` is at column 3 for the
        // language server and at char 2.
        let r = range(0, 3, 4);
        assert_eq!(
            caller_char_range(Some("é😀f(x)"), r),
            CharRange {
                start_line: 1,
                start_character: 2,
                end_line: 1,
                end_character: 3
            }
        );
        assert_eq!(
            caller_char_range(None, r),
            CharRange {
                start_line: 1,
                start_character: 3,
                end_line: 1,
                end_character: 4
            }
        );
    }

    #[test]
    fn merge_same_callee_keeps_different_names_at_the_same_position_apart() {
        // Every SDK callee points at line 0, column 0 of the same
        // `.swiftinterface`.
        let mut count = swift_call("Array.getter:count", "/sdk/Swift.swiftinterface", 0, 13);
        count.selection = range(0, 0, 0);
        let mut init = swift_call(
            "Array.init(arrayLiteral:)",
            "/sdk/Swift.swiftinterface",
            0,
            6,
        );
        init.selection = range(0, 0, 0);
        assert_eq!(merge_same_callee(vec![count, init]).len(), 2);
    }

    #[test]
    fn strip_swift_accessor_removes_the_accessor_prefix_only() {
        assert_eq!(
            strip_swift_accessor("Point.getter:length").as_deref(),
            Some("Point.length")
        );
        assert_eq!(
            strip_swift_accessor("setter:counter").as_deref(),
            Some("counter")
        );
        assert_eq!(
            strip_swift_accessor("Outer.Inner._modify:value").as_deref(),
            Some("Outer.Inner.value")
        );
        assert_eq!(strip_swift_accessor("Point.scaled(by:)"), None);
        assert_eq!(strip_swift_accessor("Stream.read(_:)"), None);
        assert_eq!(strip_swift_accessor("Point.init(x:y:)"), None);
        assert_eq!(strip_swift_accessor("localHelper()"), None);
    }

    #[test]
    fn keep_swift_callee_keeps_a_computed_property_under_its_own_name() {
        use serpiff_core::decls::DeclKind;
        let call = swift_call("Point.getter:length", "a.swift", 18, 86);
        let (call, _decl) = keep_swift_callee(
            call,
            decl_ref(
                Some(DeclKind::Var),
                Some("var:Point.length"),
                Some("Point.length"),
            ),
        )
        .expect("a computed property's own var unit is kept");
        assert_eq!(call.name, "Point.length");
    }

    #[test]
    fn keep_swift_callee_keeps_explicit_get_and_set_despite_a_narrowed_name() {
        // Review "a1": `Box.getter:area`'s selection is its `get` keyword,
        // so narrowing leaves `decl.name == "get"`.
        use serpiff_core::decls::DeclKind;
        for accessor in ["Box.getter:area", "Box.setter:area"] {
            let call = swift_call(accessor, "a.swift", 3, 16);
            let (call, _) = keep_swift_callee(
                call,
                decl_ref(Some(DeclKind::Var), Some("var:Box.area"), Some("get")),
            )
            .expect("kept");
            assert_eq!(call.name, "Box.area");
        }
    }

    #[test]
    fn keep_swift_callee_matches_backticked_and_duplicate_keys() {
        use serpiff_core::decls::DeclKind;
        let call = swift_call("Box.getter:default", "a.swift", 9, 18);
        let (call, _) = keep_swift_callee(
            call,
            decl_ref(
                Some(DeclKind::Var),
                Some("var:Box.`default`"),
                Some("Box.`default`"),
            ),
        )
        .expect("backticks are ignored on both sides");
        assert_eq!(call.name, "Box.default");
        let call = swift_call("Box.getter:area", "a.swift", 3, 16);
        assert!(
            keep_swift_callee(
                call,
                decl_ref(Some(DeclKind::Var), Some("var:Box.area#2"), None)
            )
            .is_some(),
            "a #N duplicate suffix is ignored"
        );
        // An extension/nested type's differently-qualified name.
        let call = swift_call("Inner.getter:area", "a.swift", 3, 16);
        assert!(
            keep_swift_callee(
                call,
                decl_ref(Some(DeclKind::Var), Some("var:Outer.Inner.area"), None)
            )
            .is_some()
        );
    }

    #[test]
    fn keep_swift_callee_drops_a_stored_property() {
        use serpiff_core::decls::DeclKind;
        // A stored property resolves to its type's head...
        let call = swift_call("Point.getter:x", "a.swift", 8, 51);
        assert!(
            keep_swift_callee(
                call,
                decl_ref(Some(DeclKind::Struct), Some("struct:Point"), Some("Point"))
            )
            .is_none()
        );
        // ...or to whatever unit it sits in, even another computed property.
        let call = swift_call("Point.getter:z", "a.swift", 30, 51);
        assert!(
            keep_swift_callee(
                call,
                decl_ref(
                    Some(DeclKind::Var),
                    Some("var:Point.length"),
                    Some("Point.length")
                )
            )
            .is_none()
        );
        // ...or to nothing at all.
        let call = swift_call("Point.getter:x", "a.swift", 8, 51);
        assert!(keep_swift_callee(call, decl_ref(None, None, None)).is_none());
    }

    #[test]
    fn keep_swift_callee_passes_ordinary_callees_through() {
        use serpiff_core::decls::DeclKind;
        let call = swift_call("Point.scaled(by:)", "a.swift", 50, 85);
        let (call, _) = keep_swift_callee(
            call,
            decl_ref(
                Some(DeclKind::Method),
                Some("method:Point.scaled"),
                Some("Point.scaled"),
            ),
        )
        .expect("kept");
        assert_eq!(call.name, "Point.scaled(by:)");
    }

    /// The unit `restore_swift_unit` would give back for `decl`.
    fn restored_unit(decl: &DeclRef, name: &str) -> DeclRef {
        DeclRef {
            name: Some(name.to_string()),
            start_line: 2,
            end_line: 8,
            is_definition_site: true,
            narrowed: false,
            head_end_line: None,
            resolved_line: 2,
            resolved_char: 8,
            ..decl.clone()
        }
    }

    /// Rename, merge and restore like `calls` / `callers`, with `unit` as
    /// what the resolver gives back; returns how many times it was asked.
    fn run_swift(
        pairs: Vec<(serpiff_lsp::CallTarget, DeclRef)>,
        incoming: bool,
        unit: Option<&DeclRef>,
    ) -> (Vec<(serpiff_lsp::CallTarget, DeclRef)>, usize) {
        let mut asked = 0;
        let renamed = pairs
            .into_iter()
            .filter_map(|(call, decl)| {
                if incoming {
                    rename_swift_caller(call, decl)
                } else {
                    super::keep_swift_callee(call, decl)
                }
            })
            .collect();
        let out = restore_swift_units(merge_renamed_swift_callees(renamed), |_| {
            asked += 1;
            unit.cloned()
        });
        (out, asked)
    }

    #[test]
    fn swift_accessor_unit_is_restored_in_both_directions() {
        use serpiff_core::decls::DeclKind;
        let mut narrowed = decl_ref(Some(DeclKind::Var), Some("var:Box.explicit"), Some("get"));
        narrowed.narrowed = true;
        let unit = restored_unit(&narrowed, "Box.explicit");
        for incoming in [true, false] {
            let call = swift_call("Box.getter:explicit", "a.swift", 3, 16);
            let (out, _) = run_swift(vec![(call, narrowed.clone())], incoming, Some(&unit));
            assert_eq!(out[0].0.name, "Box.explicit");
            assert_eq!(out[0].1, unit);
        }
    }

    #[test]
    fn swift_will_set_and_did_set_merge_and_restore_once() {
        use serpiff_core::decls::DeclKind;
        let will = swift_call("Box.willSet:observed", "a.swift", 3, 16);
        let did = swift_call("Box.didSet:observed", "a.swift", 5, 20);
        let mut observed = decl_ref(
            Some(DeclKind::Var),
            Some("var:Box.observed"),
            Some("willSet"),
        );
        observed.narrowed = true;
        let unit = restored_unit(&observed, "Box.observed");
        let (out, asked) = run_swift(
            vec![(did, observed.clone()), (will, observed)],
            true,
            Some(&unit),
        );
        assert_eq!(asked, 1, "restored per merged row, not per call site");
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0.name, "Box.observed");
        assert_eq!(out[0].1.name.as_deref(), Some("Box.observed"));
        assert_eq!(out[0].0.from_ranges, vec![range(16, 2, 2), range(20, 2, 2)]);
    }

    #[test]
    fn swift_subscript_accessors_match_the_method_unit() {
        use serpiff_core::decls::DeclKind;
        for (accessor, key) in [
            ("Box.getter:subscript(_:)", "method:Box.subscript"),
            // Overloaded subscripts carry their labels (§4 overloads).
            ("Box.getter:subscript(_:)", "method:Box.subscript(i:)"),
            ("Box.setter:subscript(_:)", "method:Box.subscript(i:)#2"),
            ("Box.setter:subscript(_:)", "method:Box.subscript#2"),
            (
                "Inner.getter:subscript(index:)",
                "method:Outer.Inner.subscript(key:)",
            ),
        ] {
            let call = swift_call(accessor, "a.swift", 3, 16);
            let decl = decl_ref(Some(DeclKind::Method), Some(key), Some("get"));
            let (call, _) = keep_swift_callee(call, decl).unwrap_or_else(|| panic!("{key}"));
            assert!(call.name.contains("subscript("), "{}", call.name);
        }
        // Not a subscript unit.
        for key in [
            "method:Box.other",
            "method:Box.subscriptFoo",
            "method:Box.subscriptFoo(i:)",
            "method:Other.subscript",
            "var:Box.subscript",
        ] {
            let call = swift_call("Box.getter:subscript(_:)", "a.swift", 3, 16);
            let decl = decl_ref(Some(DeclKind::Method), Some(key), None);
            assert!(keep_swift_callee(call, decl).is_none(), "{key}");
        }
    }

    #[test]
    fn swift_caller_that_is_not_its_unit_is_kept_with_the_prefix_cut() {
        use serpiff_core::decls::DeclKind;
        // A stored property's getter resolved to the unit it sits in:
        // dropped going out, kept coming in.
        let decl = decl_ref(Some(DeclKind::Struct), Some("struct:Box"), Some("Box"));
        let call = swift_call("Box.getter:shared", "a.swift", 3, 16);
        assert!(keep_swift_callee(call.clone(), decl.clone()).is_none());
        let (out, asked) = run_swift(vec![(call, decl.clone())], true, None);
        assert_eq!(asked, 0);
        assert_eq!(out[0].0.name, "Box.shared");
        assert_eq!(out[0].1, decl);
        // A narrowed one (a local computed var's explicit `get {}`) is
        // named like the call, not after the keyword.
        let mut local = decl_ref(Some(DeclKind::Func), Some("func:outer"), Some("get"));
        local.narrowed = true;
        let call = swift_call("Local.getter:value", "a.swift", 4, 9);
        let (out, asked) = run_swift(vec![(call, local)], true, None);
        assert_eq!(asked, 0);
        assert_eq!(out[0].1.name.as_deref(), Some("Local.value"));
        // Top level: `getter:topLevel`.
        let call = swift_call("getter:topLevel", "a.swift", 3, 16);
        let (call, _, _) = rename_swift_caller(call, decl).expect("kept");
        assert_eq!(call.name, "topLevel");
    }

    #[test]
    fn swift_definition_site_unit_is_not_restored_again() {
        use serpiff_core::decls::DeclKind;
        let mut decl = decl_ref(
            Some(DeclKind::Var),
            Some("var:Box.computed"),
            Some("Box.computed"),
        );
        decl.is_definition_site = true;
        let call = swift_call("Box.getter:computed", "a.swift", 3, 16);
        let (out, asked) = run_swift(vec![(call, decl.clone())], true, None);
        assert_eq!(asked, 0);
        assert_eq!(out[0].1, decl);
    }

    #[test]
    fn explicit_get_and_set_merge_after_renaming_despite_different_positions() {
        use serpiff_core::decls::DeclKind;
        // Review "a1": `get` (line 3) and `set` (line 4) are different
        // selections of the same unit.
        let getter = swift_call("Box.getter:area", "a.swift", 3, 16);
        let setter = swift_call("Box.setter:area", "a.swift", 4, 15);
        let decl = decl_ref(Some(DeclKind::Var), Some("var:Box.area"), Some("get"));
        let (out, _) = run_swift(vec![(getter, decl.clone()), (setter, decl)], false, None);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0.name, "Box.area");
        assert_eq!(out[0].0.from_ranges, vec![range(15, 2, 2), range(16, 2, 2)]);
    }

    #[test]
    fn swift_merge_does_not_fold_callers_that_merely_share_a_unit_key() {
        use serpiff_core::decls::DeclKind;
        // Two ordinary callers resolved to the same enclosing unit (local
        // types' same-named methods) at different places stay apart.
        let key = Some("func:outer");
        let a = swift_call("run()", "a.swift", 5, 10);
        let b = swift_call("run()", "a.swift", 8, 20);
        let decl = decl_ref(Some(DeclKind::Func), key, Some("outer"));
        let (out, _) = run_swift(vec![(a, decl.clone()), (b, decl.clone())], true, None);
        assert_eq!(out.len(), 2);
        // A different name with the same key, and a caller without a key.
        let c = swift_call("Box.getter:other", "a.swift", 5, 10);
        let d = swift_call("Box.getter:other", "a.swift", 6, 10);
        let (out, _) = run_swift(
            vec![(c, decl.clone()), (d, decl_ref(None, None, None))],
            true,
            None,
        );
        assert_eq!(out.len(), 2);
        // An accessor that is its unit does not absorb a prefix-less caller
        // that shares the key (a stored property's accessor resolved to the
        // same `var` unit, say, or an ordinary element).
        let unit_decl = decl_ref(Some(DeclKind::Var), Some("var:Box.area"), Some("get"));
        let acc = swift_call("Box.getter:area", "a.swift", 3, 16);
        let plain = swift_call("Box.area", "a.swift", 4, 17);
        let (out, _) = run_swift(
            vec![(acc, unit_decl.clone()), (plain, unit_decl)],
            true,
            None,
        );
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn restore_swift_unit_keeps_the_decl_unless_the_same_unit_comes_back() {
        use serpiff_core::decls::DeclKind;
        let mut texts = WorktreeTexts::new(Path::new("/nonexistent"), 1024);
        texts.seed("Sources/Core/Shapes.swift", "struct Box {}\n".to_string());
        let mut decl = decl_ref(Some(DeclKind::Var), Some("var:Box.area"), Some("get"));
        decl.narrowed = true;
        // No name span: the resolver is never asked.
        assert_eq!(
            restore_swift_unit_with(&decl, &mut texts, |_, _, _, _| panic!("asked")),
            None
        );
        // (`serpiff_lang` is not a dependency of this crate.)
        decl.name_span = Some(
            serde_json::from_value(
                serde_json::json!({ "line": 2, "start_char": 8, "end_char": 12 }),
            )
            .expect("NameSpan fixture"),
        );
        // A different unit comes back: rejected.
        let other = decl_ref(
            Some(DeclKind::Var),
            Some("var:Box.other"),
            Some("Box.other"),
        );
        assert_eq!(
            restore_swift_unit_with(&decl, &mut texts, |_, _, _, _| Some(other.clone())),
            None
        );
        // The file can't be read: the resolver is never asked.
        let mut unreadable = decl.clone();
        unreadable.path = "Missing.swift".to_string();
        assert_eq!(
            restore_swift_unit_with(&unreadable, &mut texts, |_, _, _, _| panic!("asked")),
            None
        );
        // The same unit: accepted, asked at the unit's name position.
        let unit = restored_unit(&decl, "Box.area");
        let got = restore_swift_unit_with(&decl, &mut texts, |path, _, line, ch| {
            assert_eq!((path, line, ch), ("Sources/Core/Shapes.swift", 2, 8));
            Some(unit.clone())
        });
        assert_eq!(got, Some(unit));
    }

    /// A hover `contents` fixture wrapping `signature` in a ```go fence, the
    /// same shape gopls actually renders (a signature line, then a blank
    /// line and doc prose after the closing fence) — enough for
    /// [`signature_is_builtin_func`]/[`hover_suppression`]'s own `contents`
    /// checks, which only ever look at the line right after the opening
    /// fence.
    fn go_hover(signature: &str) -> String {
        format!("```go\n{signature}\n```\n\n---\n\nsome doc prose\n")
    }

    /// `func LongReport(n int) {` as line 1 (0-based) of a small fixture
    /// file — `n`'s own declaring occurrence is the one-character range
    /// `(1, 16)..(1, 17)` several of the [`hover_suppression`]/
    /// [`is_own_declaration`] tests below use; its text (`"n"`) is a real
    /// name (Issue #168's [`range_is_name`] check), unlike the fixtures
    /// further down that deliberately aren't.
    const FUNC_LONG_REPORT_TEXT: &str = "package p\nfunc LongReport(n int) {\n}\n";

    #[test]
    fn hover_suppression_marks_a_parameter_at_its_own_declaration() {
        // `func LongReport(n int)`: `n`'s definition is itself, same file,
        // a one-character range covering exactly the request position.
        let target = loc("f_long.go", pos(1, 16), pos(1, 17));
        let result = hover_suppression(
            "f_long.go",
            pos(1, 16),
            Some(&target),
            "var n int",
            false,
            LspLanguage::Go,
            FUNC_LONG_REPORT_TEXT,
        );
        assert_eq!(result, Some(HoverSuppressed::DefinitionSite));
    }

    #[test]
    fn hover_suppression_shows_a_short_var_decl_at_its_own_declaration() {
        // Same shape as the parameter case above, but `short_var_decl` is
        // now `true` (as `hover` would compute it for `s := ...`'s own
        // `s`) — the one exception where an own-declaration hover still
        // shows.
        let target = loc("f_long.go", pos(1, 16), pos(1, 17));
        let result = hover_suppression(
            "f_long.go",
            pos(1, 16),
            Some(&target),
            "var s *T",
            true,
            LspLanguage::Go,
            FUNC_LONG_REPORT_TEXT,
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_suppression_leaves_a_call_site_unsuppressed() {
        // Definition is elsewhere on the same line/file, but the request
        // position (a call to that declaration) sits outside its range —
        // `text` is never read (the range check fails first), so an empty
        // fixture is fine.
        let target = loc("main.go", pos(2, 5), pos(2, 10));
        let result = hover_suppression(
            "main.go",
            pos(5, 8),
            Some(&target),
            "func Foo()",
            false,
            LspLanguage::Go,
            "",
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_suppression_leaves_a_definition_in_another_file_unsuppressed() {
        let target = loc("helper.go", pos(4, 5), pos(4, 10));
        let result = hover_suppression(
            "main.go",
            pos(4, 5),
            Some(&target),
            "func Shout()",
            false,
            LspLanguage::Go,
            "",
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_suppression_marks_goroot_builtin_type() {
        let target = loc(
            &abs("/usr/local/go/src/builtin/builtin.go"),
            pos(100, 5),
            pos(100, 8),
        );
        let contents = go_hover("type int int");
        let result = hover_suppression(
            "main.go",
            pos(4, 16),
            Some(&target),
            &contents,
            false,
            LspLanguage::Go,
            "",
        );
        assert_eq!(result, Some(HoverSuppressed::Builtin));
    }

    #[test]
    fn hover_suppression_marks_goroot_builtin_value() {
        let target = loc(
            &abs("/usr/local/go/src/builtin/builtin.go"),
            pos(100, 5),
            pos(100, 8),
        );
        let contents = go_hover("var nil Type");
        let result = hover_suppression(
            "main.go",
            pos(4, 16),
            Some(&target),
            &contents,
            false,
            LspLanguage::Go,
            "",
        );
        assert_eq!(result, Some(HoverSuppressed::Builtin));
    }

    #[test]
    fn hover_suppression_marks_goroot_builtin_constant() {
        let target = loc(
            &abs("/usr/local/go/src/builtin/builtin.go"),
            pos(100, 5),
            pos(100, 8),
        );
        let contents = go_hover("const true untyped bool = 0 == 0");
        let result = hover_suppression(
            "main.go",
            pos(4, 16),
            Some(&target),
            &contents,
            false,
            LspLanguage::Go,
            "",
        );
        assert_eq!(result, Some(HoverSuppressed::Builtin));
    }

    #[test]
    fn hover_suppression_leaves_a_goroot_builtin_function_unsuppressed() {
        let target = loc(
            &abs("/usr/local/go/src/builtin/builtin.go"),
            pos(100, 5),
            pos(100, 8),
        );
        let contents = go_hover("func len(v Type) int");
        let result = hover_suppression(
            "main.go",
            pos(4, 3),
            Some(&target),
            &contents,
            false,
            LspLanguage::Go,
            "",
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_suppression_ignores_a_relative_builtin_builtin_go() {
        // A repo's own `builtin/builtin.go` (relative — inside the
        // worktree) must never be mistaken for GOROOT's.
        let target = loc("builtin/builtin.go", pos(100, 5), pos(100, 8));
        let contents = go_hover("type int int");
        let result = hover_suppression(
            "main.go",
            pos(4, 16),
            Some(&target),
            &contents,
            false,
            LspLanguage::Go,
            "",
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_suppression_is_none_for_no_definition() {
        let result = hover_suppression("main.go", pos(4, 16), None, "", false, LspLanguage::Go, "");
        assert_eq!(result, None);
    }

    #[test]
    fn hover_suppression_marks_an_empty_range_at_the_request_position() {
        let target = loc("main.go", pos(4, 16), pos(4, 16));
        let result = hover_suppression(
            "main.go",
            pos(4, 16),
            Some(&target),
            "var n int",
            false,
            LspLanguage::Go,
            "",
        );
        assert_eq!(result, Some(HoverSuppressed::DefinitionSite));
    }

    #[test]
    fn hover_suppression_treats_the_range_end_as_exclusive() {
        // One past `n`'s single character: the character right after the
        // identifier is not the identifier — the range check fails before
        // `text` is ever read.
        let target = loc("f_long.go", pos(1, 16), pos(1, 17));
        let result = hover_suppression(
            "f_long.go",
            pos(1, 17),
            Some(&target),
            "var n int",
            false,
            LspLanguage::Go,
            "",
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_suppression_ignores_short_var_decl_when_not_the_own_declaration() {
        // `short_var_decl` is only ever meaningful alongside an actual own
        // declaration — passing `true` when the position ISN'T one (a call
        // site here) must not suppress-bypass anything, since there's
        // nothing to bypass.
        let target = loc("main.go", pos(2, 5), pos(2, 10));
        let result = hover_suppression(
            "main.go",
            pos(5, 8),
            Some(&target),
            "func Foo()",
            true,
            LspLanguage::Go,
            "",
        );
        assert_eq!(result, None);
    }

    // -- TypeScript (docs/design.md §8, Issue #40 stage 1): `builtin` and
    // -- the `:=` short-var-decl exception are Go only -------------------

    #[test]
    fn hover_suppression_marks_a_typescript_own_declaration_even_with_short_var_decl_true() {
        // Go's `:=` exception must not leak to TypeScript: even if
        // `short_var_decl` were (incorrectly) computed `true` for a
        // TypeScript position, an own-declaration hover still suppresses.
        // `"                x: number;"` (16 spaces, then the field name):
        // char 16 is `x`, a real name.
        let text = "class Foo {\n                x: number;\n}\n";
        let target = loc("a.ts", pos(1, 16), pos(1, 17));
        let result = hover_suppression(
            "a.ts",
            pos(1, 16),
            Some(&target),
            "const x: number",
            true,
            LspLanguage::TypeScript,
            text,
        );
        assert_eq!(result, Some(HoverSuppressed::DefinitionSite));
    }

    #[test]
    fn hover_suppression_ignores_a_builtin_go_looking_location_for_typescript() {
        // The `builtin/builtin.go` GOROOT check is Go-specific — even a
        // location that happens to match its shape must not suppress a
        // TypeScript hover.
        let target = loc(
            &abs("/usr/local/go/src/builtin/builtin.go"),
            pos(100, 5),
            pos(100, 8),
        );
        let contents = go_hover("type int int");
        let result = hover_suppression(
            "main.ts",
            pos(4, 16),
            Some(&target),
            &contents,
            false,
            LspLanguage::TypeScript,
            "",
        );
        assert_eq!(result, None);
    }

    // -- Issue #168 ("名前でない範囲は宣言箇所にしない", docs/design.md §8)
    // -- these exercise `is_own_declaration`/`range_is_name` through
    // -- `hover_suppression`, using the concrete tsc shapes the issue
    // -- describes (an object literal method's `this`, single line; an
    // -- anonymous `export default class`'s `this`, multi-line) plus the
    // -- general whitespace-only case the same rule covers. ------------

    #[test]
    fn hover_suppression_ignores_an_object_literal_methods_whole_node_range() {
        // `const o = { o() { return this; } };` — tsc's `definition` for
        // that `this` returns the WHOLE `{ o() { return this; } }` object
        // literal as `targetSelectionRange`, not a name, so this must NOT
        // suppress despite the request position sitting inside it.
        let text = "const o = { o() { return this; } };\n";
        // `{ o() { return this; } }` spans chars 10..34 on line 0.
        let target = loc("a.ts", pos(0, 10), pos(0, 34));
        let result = hover_suppression(
            "a.ts",
            pos(0, 27), // inside `this`, itself inside the object literal
            Some(&target),
            "this: { o(): void; }",
            false,
            LspLanguage::TypeScript,
            text,
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_suppression_ignores_an_anonymous_classs_whole_node_range_across_lines() {
        // `export default class { b() { return this; } }`, reformatted
        // across lines — tsc's `definition` for `this` inside `b` returns
        // the WHOLE (multi-line) class as `targetSelectionRange` (there's
        // no name to point to at all: the class is anonymous), which must
        // not suppress either: multi-line ranges are handled the same as
        // single-line ones.
        let text = "export default class {\n  b() {\n    return this;\n  }\n}\n";
        // The whole class, start to end: line 0 char 0 through the closing
        // `}` (line 4, char 1).
        let target = loc("a.ts", pos(0, 0), pos(4, 1));
        let result = hover_suppression(
            "a.ts",
            pos(2, 12), // inside `this` on the `return this;` line
            Some(&target),
            "this: this",
            false,
            LspLanguage::TypeScript,
            text,
        );
        assert_eq!(result, None);
    }

    #[test]
    fn is_own_declaration_false_for_a_single_line_whitespace_only_range() {
        // A range that happens to land on nothing but spaces is not a name
        // even though it's on one line and contains no `{`.
        let text = "a   b\n";
        let target = loc("a.go", pos(0, 1), pos(0, 4)); // the 3 spaces between `a` and `b`
        assert!(!is_own_declaration("a.go", pos(0, 2), &target, text));
    }

    #[test]
    fn is_own_declaration_false_for_a_multiline_whitespace_only_range() {
        // Same, but the range spans a line break — "空白（改行を含む）"
        // (docs/design.md §8) explicitly covers this.
        let text = "a\n\n\nb\n";
        let target = loc("a.go", pos(1, 0), pos(2, 0)); // spans the line break between the two blank lines; range_text is just "\n"
        assert!(!is_own_declaration("a.go", pos(1, 0), &target, text));
    }

    #[test]
    fn is_own_declaration_false_for_a_single_line_range_with_embedded_whitespace() {
        // "foo bar" is mostly non-whitespace, unlike the two tests above —
        // but ONE embedded space is already enough to disqualify it: the
        // check is "contains no whitespace at all", not "isn't entirely
        // whitespace".
        let text = "foo bar\n";
        let target = loc("a.go", pos(0, 0), pos(0, 7)); // "foo bar", the whole line
        assert!(!is_own_declaration("a.go", pos(0, 1), &target, text));
    }

    #[test]
    fn is_own_declaration_false_for_a_multiline_range_without_a_brace() {
        // Neither line contains a `{` — the range is disqualified purely by
        // spanning a line break at all (the embedded `\n` is itself
        // whitespace), same rule as the multi-line whitespace-only case
        // above, but with real (non-whitespace) content on both lines.
        let text = "foo\nbar\n";
        let target = loc("a.go", pos(0, 0), pos(1, 3)); // "foo\nbar"
        assert!(!is_own_declaration("a.go", pos(0, 1), &target, text));
    }

    #[test]
    fn signature_is_builtin_func_true_for_a_func_signature() {
        assert!(signature_is_builtin_func(&go_hover("func len(v Type) int")));
    }

    #[test]
    fn signature_is_builtin_func_false_for_a_type_signature() {
        assert!(!signature_is_builtin_func(&go_hover("type int int")));
    }

    #[test]
    fn signature_is_builtin_func_false_for_a_var_signature() {
        assert!(!signature_is_builtin_func(&go_hover("var nil Type")));
    }

    #[test]
    fn signature_is_builtin_func_false_with_no_fence() {
        assert!(!signature_is_builtin_func("just plain text, no fence"));
    }

    #[test]
    fn signature_is_builtin_func_false_for_empty_contents() {
        assert!(!signature_is_builtin_func(""));
    }

    #[test]
    fn is_short_var_decl_true_for_a_single_name() {
        assert!(is_short_var_decl(" := store.NewMemory()"));
    }

    #[test]
    fn is_short_var_decl_true_with_no_spaces_at_all() {
        assert!(is_short_var_decl(":=1"));
    }

    #[test]
    fn is_short_var_decl_true_for_the_first_name_of_two() {
        // `a, b := f()` hovered on `a`.
        assert!(is_short_var_decl(", b := f()"));
    }

    #[test]
    fn is_short_var_decl_true_for_the_second_name_of_two() {
        // `a, b := f()` hovered on `b`.
        assert!(is_short_var_decl(" := f()"));
    }

    #[test]
    fn is_short_var_decl_true_for_a_range_loops_index() {
        // `for i, v := range xs` hovered on `i`.
        assert!(is_short_var_decl(", v := range xs"));
    }

    #[test]
    fn is_short_var_decl_true_for_a_range_loops_value() {
        // `for i, v := range xs` hovered on `v`.
        assert!(is_short_var_decl(" := range xs"));
    }

    #[test]
    fn is_short_var_decl_true_for_a_non_ascii_name_before_the_walrus() {
        // `a, 名前 := f()` hovered on `a`: the skipped identifier between
        // the comma and `:=` is a non-ASCII Go identifier.
        assert!(is_short_var_decl(", 名前 := f()"));
    }

    #[test]
    fn is_short_var_decl_false_for_plain_assignment() {
        assert!(!is_short_var_decl(" = 1"));
    }

    #[test]
    fn is_short_var_decl_false_for_multi_assignment() {
        // `x, y = 1, 2` hovered on `x`.
        assert!(!is_short_var_decl(", y = 1, 2"));
    }

    #[test]
    fn is_short_var_decl_false_for_a_comparison() {
        assert!(!is_short_var_decl(" == nil"));
    }

    #[test]
    fn is_short_var_decl_false_mid_statement() {
        // `f(x); y := 1` hovered on `x` — the rest of the line starts with
        // neither `:=` nor `,`, so the trailing `:=` elsewhere on the line
        // must not be mistaken for `x`'s own declaration.
        assert!(!is_short_var_decl("); y := 1"));
    }

    #[test]
    fn is_short_var_decl_false_for_empty_rest_of_line() {
        assert!(!is_short_var_decl(""));
    }

    #[test]
    fn is_own_declaration_true_when_same_file_and_pos_inside_range() {
        let target = loc("f_long.go", pos(1, 16), pos(1, 17));
        assert!(is_own_declaration(
            "f_long.go",
            pos(1, 16),
            &target,
            FUNC_LONG_REPORT_TEXT
        ));
    }

    #[test]
    fn is_own_declaration_false_for_a_different_file() {
        // A different file than the request never even looks at `text`.
        let target = loc("helper.go", pos(4, 5), pos(4, 10));
        assert!(!is_own_declaration("main.go", pos(4, 5), &target, ""));
    }

    #[test]
    fn is_own_declaration_false_outside_the_range() {
        // The position sits outside the range, so `text` is never read
        // either.
        let target = loc("main.go", pos(2, 5), pos(2, 10));
        assert!(!is_own_declaration("main.go", pos(5, 8), &target, ""));
    }

    #[test]
    fn is_short_var_decl_at_reads_past_the_definitions_own_end() {
        // `s := store.NewMemory()`: the definition location covers just
        // `s` (chars 0..1), so `is_short_var_decl_at` must look at the text
        // starting right after it, not at the whole line.
        let text = "package p\n\nfunc f() {\n\ts := store.NewMemory()\n}\n";
        let target = loc("a.go", pos(3, 1), pos(3, 2));
        assert!(is_short_var_decl_at(text, &target));
    }

    #[test]
    fn is_short_var_decl_at_false_for_a_parameter() {
        let text = "package p\n\nfunc f(n int) {\n}\n";
        // `n`'s definition: line 2 (0-based), the single character at 7..8
        // (`"func f("` is 7 characters).
        let target = loc("a.go", pos(2, 7), pos(2, 8));
        assert!(!is_short_var_decl_at(text, &target));
    }

    // -- range_text (Issue #168) ---------------------------------------

    #[test]
    fn range_text_extracts_a_single_line_span() {
        let text = "const o = { o() { return this; } };\n";
        let range = serpiff_lsp::Range {
            start: pos(0, 25),
            end: pos(0, 29),
        };
        assert_eq!(range_text(text, range), "this");
    }

    #[test]
    fn range_text_joins_a_multiline_span_with_newlines() {
        let text = "class Foo {\n  b() {\n    return this;\n  }\n}\n";
        let range = serpiff_lsp::Range {
            start: pos(0, 10),
            end: pos(4, 1),
        };
        assert_eq!(
            range_text(text, range),
            "{\n  b() {\n    return this;\n  }\n}"
        );
    }

    // -- is_identifier (Issue #168, hover_this_decl's stricter check) -----

    #[test]
    fn is_identifier_true_for_a_plain_name() {
        assert!(is_identifier("Foo"));
    }

    #[test]
    fn is_identifier_true_for_a_dollar_and_underscore_name() {
        assert!(is_identifier("$state"));
        assert!(is_identifier("_Foo"));
    }

    #[test]
    fn is_identifier_false_for_empty_text() {
        assert!(!is_identifier(""));
    }

    #[test]
    fn is_identifier_false_starting_with_a_digit() {
        assert!(!is_identifier("1Foo"));
    }

    #[test]
    fn is_identifier_false_with_embedded_punctuation() {
        assert!(!is_identifier("Foo.Bar"));
    }

    // -- hover_this_decl (Issue #168, #193, docs/design.md §8 "hover の応答"'s
    // -- `this_decl`) ---------------------------------------------------

    fn decl(kind: ThisDeclKind, name: &str) -> ThisDecl {
        ThisDecl {
            kind,
            name: name.to_string(),
        }
    }

    /// `hover_this_decl` for a TypeScript `this: this` hover whose definition
    /// is `name` at (`line`, `start`..`start + name.len()`) in `text`.
    fn this_decl_at(text: &str, line: u32, start: u32, name: &str) -> Option<ThisDecl> {
        let target = loc(
            "a.ts",
            pos(line, start),
            pos(line, start + name.len() as u32),
        );
        hover_this_decl(
            LspLanguage::TypeScript,
            Some("this: this"),
            Some(&target),
            "a.ts",
            text,
        )
    }

    #[test]
    fn hover_this_decl_returns_the_class_name_for_a_this_this_hover() {
        let text = "class Foo {\n}\n";
        let target = loc("a.ts", pos(0, 6), pos(0, 9)); // `Foo`
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("this: this"),
            Some(&target),
            "a.ts",
            text,
        );
        assert_eq!(result, Some(decl(ThisDeclKind::Class, "Foo")));
    }

    #[test]
    fn hover_this_decl_trims_the_signature_before_comparing() {
        let text = "class Foo {\n}\n";
        let target = loc("a.ts", pos(0, 6), pos(0, 9));
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("\nthis: this\n"),
            Some(&target),
            "a.ts",
            text,
        );
        assert_eq!(result, Some(decl(ThisDeclKind::Class, "Foo")));
    }

    #[test]
    fn hover_this_decl_none_for_a_different_signature() {
        // A static member's `this` (`this: typeof Foo`) — docs/design.md
        // §8's own "対象外" list.
        let text = "class Foo {\n}\n";
        let target = loc("a.ts", pos(0, 6), pos(0, 9));
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("this: typeof Foo"),
            Some(&target),
            "a.ts",
            text,
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_this_decl_none_for_no_signature() {
        let text = "class Foo {\n}\n";
        let target = loc("a.ts", pos(0, 6), pos(0, 9));
        let result = hover_this_decl(LspLanguage::TypeScript, None, Some(&target), "a.ts", text);
        assert_eq!(result, None);
    }

    #[test]
    fn hover_this_decl_none_for_no_definition() {
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("this: this"),
            None,
            "a.ts",
            "",
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_this_decl_none_for_a_definition_in_another_file() {
        let text = "class Foo {\n}\n";
        let target = loc("other.ts", pos(0, 6), pos(0, 9));
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("this: this"),
            Some(&target),
            "a.ts",
            text,
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_this_decl_none_for_a_non_identifier_range() {
        // A zero-length range's own text is always `""`, never an
        // identifier.
        let text = "class Foo {\n}\n";
        let target = loc("a.ts", pos(0, 6), pos(0, 6));
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("this: this"),
            Some(&target),
            "a.ts",
            text,
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_this_decl_none_for_an_anonymous_classs_whole_node_range() {
        // `export default class { b() { return this; } }`: tsc's
        // `definition` for `this` returns the WHOLE (here, multi-line)
        // class as `targetSelectionRange` — not a name (there's no name to
        // point to at all: the class is anonymous), and not even a single
        // line, so `hover_this_decl` must not render it as a class name.
        let text = "export default class {\n  b() {\n    return this;\n  }\n}\n";
        let target = loc("a.ts", pos(0, 0), pos(4, 1));
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("this: this"),
            Some(&target),
            "a.ts",
            text,
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_this_decl_none_for_go() {
        let text = "class Foo {\n}\n";
        let target = loc("a.go", pos(0, 6), pos(0, 9));
        let result = hover_this_decl(
            LspLanguage::Go,
            Some("this: this"),
            Some(&target),
            "a.go",
            text,
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_this_decl_none_for_rust() {
        let text = "class Foo {\n}\n";
        let target = loc("a.rs", pos(0, 6), pos(0, 9));
        let result = hover_this_decl(
            LspLanguage::Rust,
            Some("this: this"),
            Some(&target),
            "a.rs",
            text,
        );
        assert_eq!(result, None);
    }

    #[test]
    fn hover_this_decl_handles_a_utf16_wide_character_earlier_on_the_line() {
        // `😀Foo`: a non-BMP emoji (a UTF-16 surrogate pair — `char::len_utf16()
        // == 2` for it) sits right before the class name on the same line, so a
        // naive byte- or UTF-16-unit slice would land on the wrong
        // characters — `range_text` must go through
        // `serpiff_lsp::char_index_from_position` (the same conversion
        // `is_short_var_decl_at` already relies on) to land on `Foo`
        // exactly.
        let line = "😀Foo";
        let text = format!("{line}\n");
        let start = serpiff_lsp::position_from_char(1, 1, line);
        let end = serpiff_lsp::position_from_char(1, 4, line);
        let target = loc("a.ts", start, end);
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("this: this"),
            Some(&target),
            "a.ts",
            &text,
        );
        assert_eq!(result, Some(decl(ThisDeclKind::Class, "Foo")));
    }

    #[test]
    fn hover_this_decl_accepts_a_bare_this_signature_of_a_type_position() {
        let text = "class Foo {\n}\n";
        let target = loc("a.ts", pos(0, 6), pos(0, 9));
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("this"),
            Some(&target),
            "a.ts",
            text,
        );
        assert_eq!(result, Some(decl(ThisDeclKind::Class, "Foo")));
    }

    #[test]
    fn hover_this_decl_interface_when_the_word_before_the_name_is_interface() {
        let text = "interface Chain { then(): this }\n";
        assert_eq!(
            this_decl_at(text, 0, 10, "Chain"),
            Some(decl(ThisDeclKind::Interface, "Chain"))
        );
    }

    #[test]
    fn hover_this_decl_kinds_with_modifiers() {
        assert_eq!(
            this_decl_at("export interface Foo {}\n", 0, 17, "Foo"),
            Some(decl(ThisDeclKind::Interface, "Foo"))
        );
        assert_eq!(
            this_decl_at("declare class Foo {}\n", 0, 14, "Foo"),
            Some(decl(ThisDeclKind::Class, "Foo"))
        );
        assert_eq!(
            this_decl_at("export abstract class Foo {}\n", 0, 22, "Foo"),
            Some(decl(ThisDeclKind::Class, "Foo"))
        );
        assert_eq!(
            this_decl_at("export default class Foo {}\n", 0, 21, "Foo"),
            Some(decl(ThisDeclKind::Class, "Foo"))
        );
    }

    #[test]
    fn hover_this_decl_class_for_a_decorated_class_and_an_anonymous_class_expression() {
        // The decorator sits on the line above; the word right before the
        // name is still `class`.
        let text = "@dec\nclass Foo {}\n";
        assert_eq!(
            this_decl_at(text, 1, 6, "Foo"),
            Some(decl(ThisDeclKind::Class, "Foo"))
        );
        let text = "const Anon = class { m(): this { return this; } };\n";
        assert_eq!(
            this_decl_at(text, 0, 6, "Anon"),
            Some(decl(ThisDeclKind::Class, "Anon"))
        );
    }

    #[test]
    fn hover_this_decl_class_when_the_word_before_only_ends_in_interface() {
        assert_eq!(
            this_decl_at("myinterface Foo {}\n", 0, 12, "Foo"),
            Some(decl(ThisDeclKind::Class, "Foo"))
        );
        assert_eq!(
            this_decl_at("interfaceX Foo {}\n", 0, 11, "Foo"),
            Some(decl(ThisDeclKind::Class, "Foo"))
        );
    }

    #[test]
    fn hover_this_decl_class_when_the_name_starts_the_line() {
        assert_eq!(
            this_decl_at("Foo {}\n", 0, 0, "Foo"),
            Some(decl(ThisDeclKind::Class, "Foo"))
        );
    }

    #[test]
    fn hover_this_decl_kind_with_a_wide_character_before_the_keyword() {
        let line = "/*😀*/ interface Foo {}";
        let text = format!("{line}\n");
        let start = serpiff_lsp::position_from_char(1, 16, line);
        let end = serpiff_lsp::position_from_char(1, 19, line);
        let target = loc("a.ts", start, end);
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("this"),
            Some(&target),
            "a.ts",
            &text,
        );
        assert_eq!(result, Some(decl(ThisDeclKind::Interface, "Foo")));
    }

    #[test]
    fn hover_this_decl_none_for_any_signature() {
        let text = "class Foo {\n}\n";
        let target = loc("a.ts", pos(0, 6), pos(0, 9));
        let result = hover_this_decl(
            LspLanguage::TypeScript,
            Some("any"),
            Some(&target),
            "a.ts",
            text,
        );
        assert_eq!(result, None);
    }

    // -- pick_this_location (Issue #193, docs/design.md §8) ------------------------------------

    fn loc_with_target(name: (u32, u32, u32), target: (u32, u32)) -> serpiff_lsp::Location {
        let mut l = loc("a.ts", pos(name.0, name.1), pos(name.0, name.2));
        l.target_range = Some(serpiff_lsp::Range {
            start: pos(target.0, 0),
            end: pos(target.1, 99),
        });
        l
    }

    #[test]
    fn pick_this_location_prefers_the_target_range_containing_the_position() {
        // `interface Merged {p(): this}` (line 0) + `class Merged {q(): this}`
        // (line 1); tsc returns the interface first.
        let text = "interface Merged {p(): this}\nclass Merged {q(): this}\n";
        let locations = vec![
            loc_with_target((0, 10, 16), (0, 0)),
            loc_with_target((1, 6, 12), (1, 1)),
        ];
        let in_class = pick_this_location(&locations, "a.ts", pos(1, 20)).unwrap();
        assert_eq!(in_class, &locations[1]);
        let in_iface = pick_this_location(&locations, "a.ts", pos(0, 20)).unwrap();
        assert_eq!(in_iface, &locations[0]);
        // And the kind follows the chosen location.
        let decl_of =
            |l| hover_this_decl(LspLanguage::TypeScript, Some("this"), Some(l), "a.ts", text);
        assert_eq!(decl_of(in_class), Some(decl(ThisDeclKind::Class, "Merged")));
        assert_eq!(
            decl_of(in_iface),
            Some(decl(ThisDeclKind::Interface, "Merged"))
        );
    }

    #[test]
    fn pick_this_location_falls_back_to_the_first() {
        let locations = vec![
            loc_with_target((0, 10, 16), (0, 0)),
            loc_with_target((1, 6, 12), (1, 1)),
        ];
        assert_eq!(
            pick_this_location(&locations, "a.ts", pos(5, 0)),
            Some(&locations[0])
        );
        // No `target_range` at all.
        let plain = vec![
            loc("a.ts", pos(0, 0), pos(0, 3)),
            loc("a.ts", pos(1, 0), pos(1, 3)),
        ];
        assert_eq!(
            pick_this_location(&plain, "a.ts", pos(1, 1)),
            Some(&plain[0])
        );
        assert_eq!(pick_this_location(&[], "a.ts", pos(0, 0)), None);
    }

    #[test]
    fn pick_this_location_ignores_a_location_in_another_file() {
        let mut other = loc_with_target((0, 10, 16), (0, 0));
        other.path = StdPathBuf::from("other.ts");
        let same = loc_with_target((1, 6, 12), (1, 1));
        let locations = vec![other, same];
        // No same-file range contains (0, 20): fall back to the first.
        assert_eq!(
            pick_this_location(&locations, "a.ts", pos(0, 20)),
            Some(&locations[0])
        );
        assert_eq!(
            pick_this_location(&locations, "a.ts", pos(1, 20)),
            Some(&locations[1])
        );
        // Both ranges numerically contain the position: the same-file one wins.
        let mut other = loc_with_target((0, 10, 16), (0, 1));
        other.path = StdPathBuf::from("other.ts");
        let locations = vec![other, loc_with_target((0, 6, 12), (0, 1))];
        assert_eq!(
            pick_this_location(&locations, "a.ts", pos(0, 20)),
            Some(&locations[1])
        );
    }

    #[test]
    fn hover_target_location_follows_this_decl() {
        let locations = vec![
            loc("a.ts", pos(0, 0), pos(0, 3)),
            loc("a.ts", pos(1, 0), pos(1, 3)),
        ];
        let d = decl(ThisDeclKind::Class, "Foo");
        assert_eq!(
            hover_target_location(Some(&d), Some(&locations[1]), &locations),
            Some(&locations[1])
        );
        assert_eq!(
            hover_target_location(None, Some(&locations[1]), &locations),
            Some(&locations[0])
        );
        assert_eq!(hover_target_location(None, None, &[]), None);
    }

    #[test]
    fn this_decl_serializes_as_a_lowercase_kind_and_is_omitted_when_none() {
        let with = |d: Option<ThisDecl>| {
            serde_json::to_value(HoverResponse {
                signature: None,
                doc: None,
                range: None,
                target: None,
                targets: Vec::new(),
                suppressed: None,
                this_decl: d,
                language: "typescript",
            })
            .unwrap()
        };
        let v = with(Some(decl(ThisDeclKind::Class, "Foo")));
        assert_eq!(
            v["this_decl"],
            serde_json::json!({"kind": "class", "name": "Foo"})
        );
        let v = with(Some(decl(ThisDeclKind::Interface, "Foo")));
        assert_eq!(
            v["this_decl"],
            serde_json::json!({"kind": "interface", "name": "Foo"})
        );
        assert!(with(None).get("this_decl").is_none());
    }

    #[test]
    fn hover_this_decl_class_when_a_comment_sits_between_keyword_and_name() {
        assert_eq!(
            this_decl_at("interface /*c*/ Foo {}\n", 0, 16, "Foo"),
            Some(decl(ThisDeclKind::Class, "Foo"))
        );
    }

    // -- cached_trust (Issue #164 review "a4"/"b2") -------------------------

    fn empty_trust_cache() -> std::sync::Mutex<HashMap<SessionId, TrustCacheEntry>> {
        std::sync::Mutex::new(HashMap::new())
    }

    #[test]
    fn cached_trust_is_none_for_an_unknown_session() {
        let cache = empty_trust_cache();
        assert_eq!(cached_trust(&cache, SessionId(1)), None);
    }

    #[test]
    fn cached_trust_known_is_returned_regardless_of_age() {
        let cache = empty_trust_cache();
        cache.lock().unwrap().insert(
            SessionId(1),
            TrustCacheEntry::Known {
                trusted: true,
                author: "alice".to_string(),
            },
        );
        assert_eq!(cached_trust(&cache, SessionId(1)), Some(true));
        cache.lock().unwrap().insert(
            SessionId(2),
            TrustCacheEntry::Known {
                trusted: false,
                author: "bob".to_string(),
            },
        );
        assert_eq!(cached_trust(&cache, SessionId(2)), Some(false));
    }

    #[test]
    fn cached_trust_recent_failure_is_honored_within_the_ttl() {
        let cache = empty_trust_cache();
        cache
            .lock()
            .unwrap()
            .insert(SessionId(1), TrustCacheEntry::RecentFailure(Instant::now()));
        assert_eq!(cached_trust(&cache, SessionId(1)), Some(false));
    }

    #[test]
    fn cached_trust_recent_failure_expires_after_the_ttl_and_reports_a_miss() {
        let cache = empty_trust_cache();
        let long_ago = Instant::now() - TRUST_NEGATIVE_CACHE_TTL - Duration::from_secs(1);
        cache
            .lock()
            .unwrap()
            .insert(SessionId(1), TrustCacheEntry::RecentFailure(long_ago));
        assert_eq!(
            cached_trust(&cache, SessionId(1)),
            None,
            "an expired negative-cache entry must be a miss, not a permanent `false`"
        );
    }

    // -- cached_trust_author (Issue #164 stage 2) ----------------------------

    #[test]
    fn cached_trust_author_is_none_for_an_unknown_session() {
        let cache = empty_trust_cache();
        assert_eq!(cached_trust_author(&cache, SessionId(1)), None);
    }

    #[test]
    fn cached_trust_author_is_present_for_a_known_entry_regardless_of_trusted() {
        let cache = empty_trust_cache();
        cache.lock().unwrap().insert(
            SessionId(1),
            TrustCacheEntry::Known {
                trusted: false,
                author: "octocat".to_string(),
            },
        );
        assert_eq!(
            cached_trust_author(&cache, SessionId(1)),
            Some("octocat".to_string())
        );
        // Same for an auto-trusted (own-PR) entry — `pr_author` is never
        // actually asked for one of these in practice (`status` only calls
        // this once some language came back `untrusted`), but the helper
        // itself makes no such assumption.
        cache.lock().unwrap().insert(
            SessionId(2),
            TrustCacheEntry::Known {
                trusted: true,
                author: "viewer-login".to_string(),
            },
        );
        assert_eq!(
            cached_trust_author(&cache, SessionId(2)),
            Some("viewer-login".to_string())
        );
    }

    #[test]
    fn cached_trust_author_is_none_for_a_recent_failure_regardless_of_age() {
        let cache = empty_trust_cache();
        cache
            .lock()
            .unwrap()
            .insert(SessionId(1), TrustCacheEntry::RecentFailure(Instant::now()));
        assert_eq!(cached_trust_author(&cache, SessionId(1)), None);
        let long_ago = Instant::now() - TRUST_NEGATIVE_CACHE_TTL - Duration::from_secs(1);
        cache
            .lock()
            .unwrap()
            .insert(SessionId(2), TrustCacheEntry::RecentFailure(long_ago));
        assert_eq!(
            cached_trust_author(&cache, SessionId(2)),
            None,
            "unlike cached_trust, there is no throttled reading to fall back to for an author"
        );
    }

    const APP_JAVA: &str = r#"package demo;

import java.util.List;
import java.util.function.Function;

public class App {
    static final int N = Util.twice(1);

    static {
        System.out.println(Util.twice(2));
    }

    private final String field = new Greeter("f").greet("x");

    {
        System.out.println(Util.twice(3));
    }

    public App() {
        new Greeter("c").greet("ctor");
    }

    public static void main(String[] args) {
        Greeter g = new Greeter("Hi, ");
        g.greet("main");
        g.greet("main", 2);
        Runnable r = () -> g.greet("lambda");
        r.run();
        List.of("a").forEach(s -> g.greet(s));
        Function<String, String> ref = g::greet;
        new Runnable() {
            @Override
            public void run() {
                g.greet("anon");
            }
        }.run();
        Greeter.id(Util.twice(4));
    }

    static class Inner {
        void call() {
            new Greeter("i").greet("inner");
        }
    }
}
"#;

    const KIND_JAVA: &str = r#"package demo;

public enum Kind {
    A(Util.twice(5)),
    B(0) {
        @Override
        String label() {
            return new Greeter("e").greet("B");
        }
    };

    private final int n;

    Kind(int n) {
        this.n = n;
    }

    String label() {
        return "k";
    }
}
"#;

    const SHAPE_JAVA: &str = r#"package demo.sub;

import demo.Greeter;
import demo.Util;

public interface Shape {
    default String describe() {
        return new Greeter("s").greet("shape");
    }

    record Box(int w) implements Shape {
        public Box {
            Util.twice(w);
        }
    }
}
"#;

    const APP_TEST_JAVA: &str = r#"package demo;

class AppTest {
    void greets() {
        new Greeter("t").greet("test");
    }
}
"#;

    const GREETER_JAVA: &str = r#"package demo;

public class Greeter {
    private final String prefix;

    public Greeter(String prefix) {
        this.prefix = prefix;
    }

    public String greet(String name) {
        return prefix + name;
    }

    public String greet(String name, int times) {
        return greet(name).repeat(times);
    }

    public static <T> T id(T value) {
        return value;
    }
}
"#;

    const JAVA_APP: &str = "src/main/java/demo/App.java";
    const JAVA_KIND: &str = "src/main/java/demo/Kind.java";
    const JAVA_SHAPE: &str = "src/main/java/demo/sub/Shape.java";
    const JAVA_GREETER: &str = "src/main/java/demo/Greeter.java";
    const JAVA_APP_TEST: &str = "src/test/java/demo/AppTest.java";

    /// jdtls's incoming element (docs/design.md §12 "Java の呼び出し元"):
    /// `range` is the caller's, `selection` the call position — the first
    /// of `sites` — and `sites` are `(line, column, width)` with 1-based
    /// lines, as in the recorded response.
    fn jdtls_caller(
        name: &str,
        kind: serpiff_lsp::SymbolKind,
        path: &str,
        lines: (u32, u32),
        sites: &[(u32, u32, u32)],
        selection: (u32, u32, u32),
    ) -> serpiff_lsp::CallTarget {
        let r = |(line, start, width): (u32, u32, u32)| range(line - 1, start, start + width);
        serpiff_lsp::CallTarget {
            name: name.to_string(),
            location: loc(path, pos(lines.0 - 1, 4), pos(lines.1 - 1, 5)),
            selection: r(selection),
            from_ranges: sites.iter().map(|&s| r(s)).collect(),
            kind,
        }
    }

    fn java_worktree() -> tempfile::TempDir {
        let dir = tempfile::TempDir::new().unwrap();
        for (path, text) in [
            (JAVA_APP, APP_JAVA),
            (JAVA_KIND, KIND_JAVA),
            (JAVA_SHAPE, SHAPE_JAVA),
            (JAVA_GREETER, GREETER_JAVA),
            (JAVA_APP_TEST, APP_TEST_JAVA),
        ] {
            let file = dir.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        dir
    }

    use serpiff_lsp::SymbolKind as K;

    /// The `greet(String)` response of `incoming_calls_against_real_jdtls_on_a_maven_project`
    /// (jdtls 1.61.0), in the order jdtls gave it.
    fn jdtls_greet_callers() -> Vec<serpiff_lsp::CallTarget> {
        let m = "main(String[]) : void";
        vec![
            jdtls_caller(
                "greets() : void",
                K::Other,
                JAVA_APP_TEST,
                (4, 6),
                &[(5, 25, 13)],
                (5, 25, 13),
            ),
            jdtls_caller(
                "field",
                K::Field,
                JAVA_APP,
                (13, 13),
                &[(13, 50, 10)],
                (13, 50, 10),
            ),
            jdtls_caller(
                "call() : void",
                K::Other,
                JAVA_APP,
                (41, 43),
                &[(42, 29, 14)],
                (42, 29, 14),
            ),
            jdtls_caller(
                "accept(String) : void",
                K::Other,
                JAVA_APP,
                (29, 29),
                &[(29, 36, 8)],
                (29, 36, 8),
            ),
            jdtls_caller(
                "run() : void",
                K::Other,
                JAVA_APP,
                (27, 27),
                &[(27, 29, 15)],
                (27, 29, 15),
            ),
            jdtls_caller(
                m,
                K::Other,
                JAVA_APP,
                (23, 38),
                &[(25, 10, 13), (30, 42, 5)],
                (25, 10, 13),
            ),
            jdtls_caller(
                m,
                K::Other,
                JAVA_APP,
                (23, 38),
                &[(25, 10, 13), (30, 42, 5)],
                (30, 42, 5),
            ),
            jdtls_caller(
                "App()",
                K::Other,
                JAVA_APP,
                (19, 21),
                &[(20, 25, 13)],
                (20, 25, 13),
            ),
            jdtls_caller(
                "greet(String, int) : String",
                K::Other,
                JAVA_GREETER,
                (14, 16),
                &[(15, 15, 11)],
                (15, 15, 11),
            ),
            jdtls_caller(
                "describe() : String",
                K::Other,
                JAVA_SHAPE,
                (7, 9),
                &[(8, 32, 14)],
                (8, 32, 14),
            ),
            jdtls_caller(
                "run() : void",
                K::Other,
                JAVA_APP,
                (32, 35),
                &[(34, 18, 13)],
                (34, 18, 13),
            ),
            jdtls_caller(
                "label() : String",
                K::Other,
                JAVA_KIND,
                (6, 9),
                &[(8, 36, 10)],
                (8, 36, 10),
            ),
        ]
    }

    /// The unit key of the declaration covering `line` (1-based) of `text`.
    fn java_unit_key(path: &str, text: &str, line: u32) -> String {
        let decls = serpiff_core::refs::decl_units(path, text.as_bytes()).unwrap();
        serpiff_core::refs::decl_unit_in(&decls, line)
            .unwrap()
            .key
            .clone()
    }

    /// `(path, unit key, name, call-site lines)` per split element.
    fn java_units(
        split: &[(serpiff_lsp::CallTarget, bool)],
    ) -> Vec<(String, String, String, Vec<u32>)> {
        let texts = [
            (JAVA_APP, APP_JAVA),
            (JAVA_KIND, KIND_JAVA),
            (JAVA_SHAPE, SHAPE_JAVA),
            (JAVA_GREETER, GREETER_JAVA),
            (JAVA_APP_TEST, APP_TEST_JAVA),
        ];
        split
            .iter()
            .map(|(c, _)| {
                let path = c.location.path.to_string_lossy().into_owned();
                let text = texts.iter().find(|(p, _)| *p == path).unwrap().1;
                let lines: Vec<u32> = c.from_ranges.iter().map(|r| r.start.line + 1).collect();
                (
                    path.clone(),
                    java_unit_key(&path, text, lines[0]),
                    c.name.clone(),
                    lines,
                )
            })
            .collect()
    }

    fn unit(
        path: &str,
        key: &str,
        name: &str,
        lines: &[u32],
    ) -> (String, String, String, Vec<u32>) {
        (
            path.to_string(),
            key.to_string(),
            name.to_string(),
            lines.to_vec(),
        )
    }

    #[test]
    fn split_java_callers_groups_by_unit_in_the_order_jdtls_first_listed_them() {
        let dir = java_worktree();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        let split = split_java_callers(jdtls_greet_callers(), &mut texts);
        assert_eq!(
            java_units(&split),
            vec![
                unit(
                    JAVA_APP_TEST,
                    "method:AppTest.greets",
                    "AppTest.greets",
                    &[5]
                ),
                // The field initializer (line 13) is in the class's head.
                unit(JAVA_APP, "class:App", "App", &[13]),
                unit(JAVA_APP, "method:App.Inner.call", "App.Inner.call", &[42]),
                // The lambdas (27, 29), the anonymous class (34) and the
                // duplicated `main` elements (25, 30) are one unit, in
                // source order, each site once.
                unit(
                    JAVA_APP,
                    "method:App.main",
                    "App.main",
                    &[25, 27, 29, 30, 34]
                ),
                unit(JAVA_APP, "method:App.App", "App.App", &[20]),
                unit(
                    JAVA_GREETER,
                    "method:Greeter.greet(String,int)",
                    "Greeter.greet",
                    &[15]
                ),
                unit(JAVA_SHAPE, "interface:Shape", "Shape", &[8]),
                // Inside the body of the enum constant `B`.
                unit(JAVA_KIND, "class:Kind", "Kind", &[8]),
            ]
        );
        assert!(
            split
                .iter()
                .all(|(c, no_narrowing)| *no_narrowing && !c.kind.is_file_like())
        );
        let main = &split[3].0;
        assert_eq!(main.from_ranges.len(), 5, "no duplicated site: {main:#?}");
        assert_eq!(main.selection.start.line, 22, "`main` is on line 23");
        assert_eq!(main.location.target_range, None);
    }

    #[test]
    fn split_java_callers_puts_initializers_and_enum_constants_into_the_head() {
        let dir = java_worktree();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        let twice = vec![
            jdtls_caller(
                "Box(int)",
                K::Other,
                JAVA_SHAPE,
                (12, 14),
                &[(13, 17, 8)],
                (13, 17, 8),
            ),
            jdtls_caller(
                "A",
                K::EnumMember,
                JAVA_KIND,
                (4, 4),
                &[(4, 11, 8)],
                (4, 11, 8),
            ),
            jdtls_caller(
                "N",
                K::Constant,
                JAVA_APP,
                (7, 7),
                &[(7, 30, 8)],
                (7, 30, 8),
            ),
            jdtls_caller(
                "main(String[]) : void",
                K::Other,
                JAVA_APP,
                (23, 38),
                &[(37, 24, 8)],
                (37, 24, 8),
            ),
            jdtls_caller(
                "{...}",
                K::Other,
                JAVA_APP,
                (15, 17),
                &[(16, 32, 8)],
                (16, 32, 8),
            ),
            jdtls_caller(
                "{...}",
                K::Other,
                JAVA_APP,
                (9, 11),
                &[(10, 32, 8)],
                (10, 32, 8),
            ),
        ];
        let split = split_java_callers(twice, &mut texts);
        assert_eq!(
            java_units(&split),
            vec![
                // The compact constructor of a record in an interface.
                unit(JAVA_SHAPE, "interface:Shape", "Shape", &[13]),
                // The argument of the enum constant `A`.
                unit(JAVA_KIND, "class:Kind", "Kind", &[4]),
                // `N`, the instance initializer and the static one.
                unit(JAVA_APP, "class:App", "App", &[7, 10, 16]),
                unit(JAVA_APP, "method:App.main", "App.main", &[37]),
            ]
        );
    }

    #[test]
    fn split_java_callers_keys_an_overload_by_its_parameter_types() {
        let dir = java_worktree();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        // A call in the body of `greet(String)` (line 11) and one in the body
        // of `greet(String, int)` (line 15): two units with their own keys.
        let split = split_java_callers(
            vec![jdtls_caller(
                "greet(String) : String",
                K::Other,
                JAVA_GREETER,
                (10, 12),
                &[(11, 15, 4), (15, 15, 11)],
                (11, 15, 4),
            )],
            &mut texts,
        );
        assert_eq!(
            java_units(&split),
            vec![
                unit(
                    JAVA_GREETER,
                    "method:Greeter.greet(String)",
                    "Greeter.greet",
                    &[11]
                ),
                unit(
                    JAVA_GREETER,
                    "method:Greeter.greet(String,int)",
                    "Greeter.greet",
                    &[15]
                ),
            ]
        );
    }

    #[test]
    fn split_java_callers_cuts_the_name_of_what_no_unit_takes_and_does_not_narrow_it() {
        let dir = java_worktree();
        // A syntax error: `serpiff_lang` can't outline the file.
        let broken = dir.path().join("src/main/java/demo/Broken.java");
        std::fs::write(&broken, "class Broken { void a( { ] \n  greet(\"x\");\n").unwrap();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        let name = "greet(String, int) : String";
        let broken_path = "src/main/java/demo/Broken.java";
        let outside = serpiff_lsp::CallTarget {
            location: loc("/elsewhere/Out.java", pos(3, 4), pos(5, 5)),
            ..jdtls_caller(name, K::Other, "", (4, 6), &[(5, 8, 4)], (5, 8, 4))
        };
        let gone = jdtls_caller(
            name,
            K::Other,
            "src/main/java/demo/Gone.java",
            (4, 6),
            &[(5, 8, 4)],
            (5, 8, 4),
        );
        let split = split_java_callers(
            vec![
                jdtls_caller(name, K::Other, broken_path, (1, 3), &[(2, 2, 4)], (2, 2, 4)),
                outside,
                gone,
            ],
            &mut texts,
        );
        let names: Vec<(&str, bool)> = split
            .iter()
            .map(|(c, flag)| (c.name.as_str(), *flag))
            .collect();
        // The name stops at the first `(`; none is placed in a unit.
        assert_eq!(
            names,
            vec![("greet", false), ("greet", false), ("greet", false)]
        );
        // The element is otherwise as the language server gave it.
        assert_eq!(
            split[1].0.location.path,
            StdPathBuf::from("/elsewhere/Out.java")
        );
        // The selection is empty, at the first call site: nothing to narrow.
        assert_eq!(split[0].0.selection, range(1, 2, 2));
        assert_eq!(split[0].0.from_ranges, vec![range(1, 2, 6)]);
    }

    #[test]
    fn split_java_callers_keeps_a_file_over_the_size_limit_unplaced_and_unnarrowed() {
        let dir = java_worktree();
        // `App.java` is longer than the limit, so the split can't read it.
        let mut texts = WorktreeTexts::new(dir.path(), 10);
        let split = split_java_callers(
            vec![jdtls_caller(
                "field",
                K::Field,
                JAVA_APP,
                (13, 13),
                &[(13, 50, 10)],
                (13, 50, 10),
            )],
            &mut texts,
        );
        assert_eq!(split.len(), 1);
        let (call, placed) = &split[0];
        // No unit took it, so `callers` makes it unexpandable.
        assert!(!placed);
        assert_eq!(call.name, "field");
        // Empty, so the resolver finds no identifier to narrow to.
        assert_eq!(call.selection, range(12, 50, 50));
        assert_eq!(call.from_ranges, vec![range(12, 50, 60)]);
    }

    #[test]
    fn drop_unplaced_decl_leaves_the_shape_of_a_position_outside_any_declaration() {
        let method = DeclRef {
            path: JAVA_APP.to_string(),
            key: Some("method:App.main".to_string()),
            name: Some("App.main".to_string()),
            kind: Some(serpiff_core::decls::DeclKind::Method),
            start_line: 23,
            end_line: 38,
            in_repo: true,
            in_diff: true,
            status: Some(serpiff_core::decls::DeclStatus::Modified),
            viewed: Some(true),
            changed_since_viewed: Some(true),
            is_definition_site: false,
            name_span: Some(
                serde_json::from_value(
                    serde_json::json!({"line": 23, "start_char": 11, "end_char": 15}),
                )
                .unwrap(),
            ),
            receiver: None,
            resolved_line: 25,
            resolved_char: 10,
            narrowed: true,
            head_end_line: None,
        };
        let got = drop_unplaced_decl(method);
        assert_eq!(
            got,
            DeclRef {
                path: JAVA_APP.to_string(),
                key: None,
                name: None,
                kind: None,
                start_line: 25,
                end_line: 25,
                in_repo: true,
                in_diff: true,
                status: None,
                viewed: None,
                changed_since_viewed: None,
                is_definition_site: false,
                name_span: None,
                receiver: None,
                resolved_line: 25,
                resolved_char: 10,
                narrowed: false,
                head_end_line: None,
            }
        );
    }

    #[test]
    fn split_java_callers_keeps_the_sites_no_unit_takes_next_to_the_placed_ones() {
        let dir = java_worktree();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        // Line 25 is in `main`; line 999 is past the end of the file.
        let split = split_java_callers(
            vec![jdtls_caller(
                "main(String[]) : void",
                K::Other,
                JAVA_APP,
                (23, 38),
                &[(25, 10, 13), (999, 0, 3)],
                (25, 10, 13),
            )],
            &mut texts,
        );
        let got: Vec<(&str, Vec<u32>, bool)> = split
            .iter()
            .map(|(c, f)| {
                (
                    c.name.as_str(),
                    c.from_ranges.iter().map(|r| r.start.line + 1).collect(),
                    *f,
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![("App.main", vec![25], true), ("main", vec![999], false)]
        );
        // The kept element no longer points at the site `App.main` took.
        assert_eq!(split[1].0.selection, range(998, 0, 0));
    }

    #[test]
    fn split_file_callers_leaves_the_elements_of_jdtls_alone() {
        // The other languages' split is unchanged: only file-like callers.
        let dir = java_worktree();
        let mut texts = WorktreeTexts::new(dir.path(), 1 << 20);
        let calls = jdtls_greet_callers();
        let split = split_file_callers(calls.clone(), &mut texts);
        assert!(split.iter().all(|(_, flag)| !flag));
        assert_eq!(split.into_iter().map(|(c, _)| c).collect::<Vec<_>>(), calls);
    }
}
