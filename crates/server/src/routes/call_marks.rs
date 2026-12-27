//! `GET /api/sessions/{id}/call-marks?path=` (docs/design.md §72): where the
//! calls of a file's changed lines go to a declaration this PR added or
//! changed, for the dots the diff body shows after a call's name.
//!
//! The first request for a file starts the work in the background and
//! answers `pending`; the web asks again. Two files of one language server
//! are resolved at a time, and the others wait their turn
//! ([`crate::call_marks`]); a `pending` answer says which (`progress`). The work is: the identifiers of
//! the calls on the head side's `Added` / `Modified` rows (`serpiff_lang`),
//! the language server's `definition` at each, and `core::refs` turning
//! each answer into a declaration. What is kept (see [`crate::call_marks`])
//! is only where each call goes, and the statuses of the declarations those
//! point at in the diff (they depend on the head and the merge-base only);
//! Viewed is joined in again on every request. Every mark has a `kind`: a
//! declaration added / modified is `changed` (the dot: `status`, `viewed`,
//! `changed_since_viewed`); an unchanged one, or no changed implementation
//! behind an interface, is `unchanged`; one outside the diff is `outside`
//! (its status is never read); the last two are the ring, and have `null`
//! for those three (§72 "印を付けない呼び出しと読み込みの状態", #1367). Where
//! `definition` answers in the diff, only those are looked at; the ones
//! outside it only when none is in the diff ([`choose_target`]).
//!
//! A call through an interface (the chosen callee is a member inside a type,
//! `DeclRef::narrowed`) also asks `implementation` at the call (once per
//! distinct callee), and its mark sums up the state of the implementations in
//! the diff only, not the callee's (`implementations` in the JSON; §72
//! "interface 越しの呼び出しの実装の印"); none of them in the diff is the
//! `unchanged` mark (`implementations` all zero).
//! Without an implementation in the repository the mark is the plain one.
//! When the `definition` answer itself lists the member and the
//! implementations (Swift's `any Shape`: one `narrowed` member, the rest not,
//! the member not inside another's range; [`Site::listed_implementations`]),
//! the rest is the implementation answer and `implementation` is not asked.
//!
//! Order of a request: the session (404), the file being in the diff (404
//! `file_not_in_diff`, from the diff's paths kept per head), then the language
//! server being usable at all (a disabled, untrusted or failed one, or jdtls
//! running with a failed build import (Java only) -> `unavailable`; none of
//! this starts a server and none of it is cached), then
//! what the cache already knows (`Ready` marks, or `Unavailable`, answered
//! whatever the worktree or the room for a server is now), then what matters
//! only to starting new work: a worktree that will never come, or no room for
//! a server without evicting another session's (the work never evicts; a hover
//! makes the server, and the web asks again when `lsp/status` changes) ->
//! `unavailable`; a worktree still being assigned, or the setup script
//! running -> `pending`, nothing started. A language with no rule for calls is
//! `unavailable` (cached).
//! Every `unavailable` answer has a `reason` (the gates above, the cached
//! worktree mismatch / give-up / `NotServed`, and the language with no rule
//! for calls; §72 "ファイルヘッダの出せない印"); no other answer has one.
//!
//! C / C++ only: when clangd's `definition` points at a header (its index has
//! no definition for the declaration), the diff's source files that added or
//! changed a declaration of the called name are opened and settled, and the
//! position is asked again (design.md §72 "ヘッダーを指す答えの聞き直し",
//! Issue #1302).
//!
//! The background work holds a language server the manager may stop (an
//! eviction, the session's deletion, the shutdown): a stopped server would
//! start again by itself, outside the manager, so before every request the
//! work checks that its cache is still current, that the manager still holds
//! its server, and that the app is not shutting down, and ends if not.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::State;
use serde::{Deserialize, Serialize};

use serpiff_core::decls::DeclStatus;
use serpiff_core::git::Sha;
use serpiff_core::lsp::{LspLanguage, LspScope, LspState};
use serpiff_core::refs::{RefScope, Resolver, decl_unit_in, decl_units};
use serpiff_core::store::{SessionId, SessionRecord};

use super::lsp::{Scope, lsp_server_with, session_lsp_trusted, session_record};
use crate::call_marks::{
    CallProgress, Epoch, FileMarks, Lookup, MarksKey, PendingGuard, ResolvedMark, UnavailableReason,
};
use crate::error::{ApiError, AppPath, AppQuery};
use crate::state::AppState;
use crate::{blocking, blocking_core};

/// How long the background work waits for a language server that is still
/// starting (an index being built, a file loading) before it gives up for
/// now: `interval` between tries, at most `max_tries` tries in a row. Giving
/// up takes the file out of the cache (it is not `unavailable`), so the web's
/// next request starts the work again; the third give-up in a row for a file
/// makes it `unavailable` for the head ([`crate::call_marks::CallMarkCache::give_up`]).
const WAIT_INTERVAL: Duration = Duration::from_secs(1);
const WAIT_MAX_TRIES: u32 = 120;
/// The third timeout (`request_timeout`) at one position gives the file up
/// (design.md §72); `definition` and `implementation` at a position each count
/// up to three. A position that timed out is
/// asked again at once (the language server goes on analysing after the
/// timeout, so the next request is answered when it is done), counted apart
/// from the wait for a starting server. A position's count is not reset by a
/// wait in between: it is the total until the position is answered.
const TIMEOUTS_PER_SITE: u32 = 3;

/// How many files one job opens to ask a header-pointing answer again
/// (design.md §72 "ヘッダーを指す答えの聞き直し"). They are never closed, so they
/// stay open until the language server stops; the limit is per job, and bounds
/// what one file with many calls can cost.
const MAX_REQUERY_OPENS: usize = 8;

#[derive(Debug, Deserialize)]
pub(crate) struct CallMarksQuery {
    path: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct CallMarksResponse {
    state: &'static str,
    head_sha: String,
    marks: Vec<CallMarkJson>,
    /// Only on `unavailable` (design.md §72 "ファイルヘッダの出せない印").
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<UnavailableReason>,
    /// Only on `pending`, once how far the file is can be told (§72
    /// "ファイル単位の順番待ち").
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<CallProgress>,
}

impl CallMarksResponse {
    fn pending(head_sha: String, progress: Option<CallProgress>) -> Json<Self> {
        Json(CallMarksResponse {
            state: "pending",
            head_sha,
            marks: Vec::new(),
            reason: None,
            progress,
        })
    }

    fn ready(head_sha: String, marks: Vec<CallMarkJson>) -> Json<Self> {
        Json(CallMarksResponse {
            state: "ready",
            head_sha,
            marks,
            reason: None,
            progress: None,
        })
    }

    fn unavailable(head_sha: String, reason: UnavailableReason) -> Json<Self> {
        Json(CallMarksResponse {
            state: "unavailable",
            head_sha,
            marks: Vec::new(),
            reason: Some(reason),
            progress: None,
        })
    }
}

/// What the call is to, for the ring or the dot (design.md §72 "API"):
/// `changed` is a declaration added / modified in the diff; `unchanged` an
/// unchanged declaration in the diff, or a call through an interface none of
/// whose implementations in the diff changed; `outside` a declaration outside
/// the diff.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum MarkKind {
    Changed,
    Unchanged,
    Outside,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
struct CallMarkJson {
    line: u32,
    start: usize,
    end: usize,
    target: TargetJson,
    kind: MarkKind,
    /// `null` unless `kind` is `changed`.
    status: Option<DeclStatus>,
    viewed: Option<bool>,
    changed_since_viewed: Option<bool>,
    /// Only on a call through an interface: how many of the implementations in
    /// the diff (not the callee) are added / modified, and how many of
    /// those are not Viewed / changed since Viewed. `status`, `viewed` and
    /// `changed_since_viewed` above sum these up (all zero: `unchanged`).
    #[serde(skip_serializing_if = "Option::is_none")]
    implementations: Option<ImplementationsJson>,
    /// `true` when the callee (`target`) is outside the diff: a plain mark of
    /// `kind: outside`, or a call through an interface whose own declaration is
    /// outside (whatever its `kind`). Omitted when it is in the diff (§72, #1477).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    target_outside: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
struct ImplementationsJson {
    changed: u32,
    not_viewed: u32,
    changed_since_viewed: u32,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
struct TargetJson {
    path: String,
    key: String,
    name: String,
}

/// What a request finds before it looks at the cache.
#[derive(Debug, PartialEq, Eq)]
enum Gate {
    Go,
    Pending,
    Unavailable(UnavailableReason),
}

pub(crate) async fn call_marks(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<CallMarksQuery>,
) -> Result<Json<CallMarksResponse>, ApiError> {
    let id = SessionId(id);
    let session = session_record(&state, id).await?;
    let head_sha = session.head_sha.to_string();
    let key = MarksKey {
        head_sha: head_sha.clone(),
        merge_base_sha: session.merge_base_sha.to_string(),
    };

    // The cache of this head and base (a request is the only thing that makes
    // one); the diff's paths in it are for the 404 before anything else, made
    // once per head.
    state.call_marks.open(id, &key);
    let paths = match state.call_marks.paths(id, &key) {
        Some(paths) => paths,
        None => {
            let (base, head) = key_shas(&key)?;
            let paths = Arc::new(
                blocking(&state.service, move |service| {
                    serpiff_core::refs::session_diff_paths(service, id, &base, &head)
                })
                .await?,
            );
            state.call_marks.set_paths(id, &key, Arc::clone(&paths));
            paths
        }
    };
    if !paths.contains(&q.path) {
        return Err(ApiError::from(serpiff_core::Error::FileNotInDiff(q.path)));
    }

    let language = serpiff_core::lsp::language_for_path(&q.path)
        .filter(|_| serpiff_lang::reads_calls(&q.path));
    if let Some(language) = language {
        // What makes the language server unusable at all.
        if let Err(reason) = usable(&state, &session, language).await {
            return Ok(CallMarksResponse::unavailable(head_sha, reason));
        }
        // What is already known is answered whatever the worktree or the room
        // for a server is now: they matter only to starting new work.
        match state.call_marks.peek(id, &key, &q.path) {
            Some(Lookup::Ready(marks)) => {
                let marks = join_current(&state, id, &key, &marks).await?;
                return Ok(CallMarksResponse::ready(head_sha, marks));
            }
            Some(Lookup::Unavailable(reason)) => {
                return Ok(CallMarksResponse::unavailable(head_sha, reason));
            }
            Some(_) | None => {}
        }
        match gate_to_start(&state, &session, language) {
            Gate::Go => {}
            // Being assigned a worktree, or in its setup script.
            Gate::Pending => {
                return Ok(CallMarksResponse::pending(
                    head_sha,
                    Some(CallProgress::Preparing),
                ));
            }
            Gate::Unavailable(reason) => {
                return Ok(CallMarksResponse::unavailable(head_sha, reason));
            }
        }
    }

    match state.call_marks.begin(id, &key, &q.path) {
        Lookup::Ready(marks) => {
            let marks = join_current(&state, id, &key, &marks).await?;
            Ok(CallMarksResponse::ready(head_sha, marks))
        }
        Lookup::Pending => {
            let progress =
                language.and_then(|language| pending_progress(&state, id, language, &q.path));
            Ok(CallMarksResponse::pending(head_sha, progress))
        }
        Lookup::Unavailable(reason) => Ok(CallMarksResponse::unavailable(head_sha, reason)),
        Lookup::Started(epoch) => {
            // Takes the `Pending` entry back out on every way out but the
            // ones that finish it.
            let guard = PendingGuard {
                cache: Arc::clone(&state.call_marks),
                session: id,
                epoch,
                path: q.path.clone(),
            };
            let Some(language) = language else {
                state.call_marks.finish(
                    id,
                    epoch,
                    &q.path,
                    FileMarks::Unavailable(UnavailableReason::NoLanguage),
                );
                return Ok(CallMarksResponse::unavailable(
                    head_sha,
                    UnavailableReason::NoLanguage,
                ));
            };
            // The rows the work starts from.
            let path = q.path.clone();
            let diff = blocking(&state.service, move |service| {
                service.file_diff(id, &path, false)
            })
            .await?;
            let now = session_record(&state, id).await?;
            if diff
                .head_sha
                .as_ref()
                .is_none_or(|sha| sha.to_string() != head_sha)
                || now.head_sha.to_string() != key.head_sha
                || now.merge_base_sha.to_string() != key.merge_base_sha
            {
                // The head or the base moved between the reads; the next
                // request starts over on the new ones.
                return Ok(CallMarksResponse::pending(head_sha, None));
            }
            let path = q.path.clone();
            let job = Job {
                state: state.clone(),
                // As read after the diff: its worktree path is the one the
                // work's checks and requests use.
                session: now,
                language,
                key,
                diff_paths: paths,
                path: q.path,
                lines: changed_head_lines(&diff),
                epoch,
            };
            tokio::spawn(async move {
                match job.run(WAIT_INTERVAL, WAIT_MAX_TRIES).await {
                    Outcome::Done(marks) => {
                        job.state.call_marks.finish(id, epoch, &job.path, marks);
                    }
                    Outcome::GiveUp => job.state.call_marks.give_up(id, epoch, &job.path),
                    Outcome::Stop => {}
                }
                drop(guard);
            });
            let progress = pending_progress(&state, id, language, &path);
            Ok(CallMarksResponse::pending(head_sha, progress))
        }
    }
}

/// The `progress` of a `pending` file: `preparing` while its language server
/// is not `Ready` (whatever its place in the queue), else its place; `None`
/// before it is in the queue.
fn pending_progress(
    state: &AppState,
    id: SessionId,
    language: LspLanguage,
    path: &str,
) -> Option<CallProgress> {
    if state.lsp.state(id, LspScope::Head, language) != LspState::Ready
        || state.setup.is_running(id)
    {
        return Some(CallProgress::Preparing);
    }
    state
        .call_marks
        .queue_progress(id, language, path, Instant::now())
}

/// The cache key's merge-base and head, as shas.
fn key_shas(key: &MarksKey) -> Result<(Sha, Sha), serpiff_core::Error> {
    Ok((key.merge_base_sha.parse()?, key.head_sha.parse()?))
}

/// Whether the language server may be used for this session at all: the
/// language and LSP enabled, the session trusted where that matters, the
/// server not failed, and (Java only) jdtls not running with a failed build
/// import (a warning left over from a stopped server does not count, see
/// [`import_failed`]). Not about starting work (see [`gate_to_start`]). `Err`
/// is the reason it is not (a failed build import counts as `failed`).
async fn usable(
    state: &AppState,
    session: &SessionRecord,
    language: LspLanguage,
) -> Result<(), UnavailableReason> {
    if !state.lsp.is_language_enabled(language) {
        return Err(UnavailableReason::Disabled);
    }
    if language.requires_trust() && !session_lsp_trusted(state, session).await {
        return Err(UnavailableReason::Untrusted);
    }
    let server_state = state.lsp.state(session.id, LspScope::Head, language);
    if server_state == LspState::Failed
        || import_failed(&server_state, language, || {
            state.lsp.warning(session.id, LspScope::Head, language)
        })
    {
        return Err(UnavailableReason::Failed);
    }
    Ok(())
}

/// Whether the Java language server is running with a failed build import
/// (`lsp/status`'s `warning`): it then answers definitions from an incomplete
/// project, so a "no mark" from it would be wrong to cache (docs/design.md
/// §72, Java). Only Java: C#'s Roslyn shares the warning kind but is not
/// handled here. Counted only while the server is `Starting` or `Ready`: a
/// restart leaves the state `Off` but keeps the old warning until the next
/// start, and the entrance never starts a server, so a stale warning would
/// answer `unavailable` until a hover started it again.
fn import_failed(
    server_state: &LspState,
    language: LspLanguage,
    warning: impl FnOnce() -> Option<serpiff_lsp::LspWarning>,
) -> bool {
    language == LspLanguage::Java
        && matches!(server_state, LspState::Starting | LspState::Ready)
        && is_import_failure(warning().as_ref())
}

fn is_import_failure(warning: Option<&serpiff_lsp::LspWarning>) -> bool {
    warning.is_some_and(|w| w.kind == serpiff_lsp::LspWarningKind::ImportFailed)
}

/// The checks for starting new work (an answer already cached does not need
/// them): is there a worktree, is the setup script done, and is there a place
/// for this session's server without evicting another session's.
fn gate_to_start(state: &AppState, session: &SessionRecord, language: LspLanguage) -> Gate {
    if session.worktree_path.as_os_str().is_empty() {
        // Being assigned: ask again. Not being assigned: nothing will come
        // until the session is opened again.
        return if state.service.is_assigning(session.id) {
            Gate::Pending
        } else {
            Gate::Unavailable(UnavailableReason::NoWorktree)
        };
    }
    if state.setup.is_running(session.id) {
        return Gate::Pending;
    }
    // The work never evicts another session's server (the open windows would
    // evict each other for ever): without this session's own server or a free
    // place, it is not done. Not cached: a hover makes the server.
    if !state
        .lsp
        .has_room_or_entry(session.id, LspScope::Head, language)
    {
        return Gate::Unavailable(UnavailableReason::NoRoom);
    }
    Gate::Go
}

/// The head-side line numbers of the rows that are a change (`Whitespace`
/// rows are not).
fn changed_head_lines(diff: &serpiff_core::diff::FileDiff) -> BTreeSet<u32> {
    use serpiff_core::diff::RowKind;
    diff.rows
        .iter()
        .filter(|row| matches!(row.kind, RowKind::Added | RowKind::Modified))
        .filter_map(|row| row.right.as_ref().map(|line| line.number))
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DeclFacts {
    status: DeclStatus,
    viewed: bool,
    changed_since_viewed: bool,
}

type FactsByPath = HashMap<String, HashMap<String, (String, DeclFacts)>>;

/// Joins `marks` with the current status / Viewed of their targets. The
/// statuses are kept per path ([`crate::call_marks::CallMarkCache`]; they
/// depend on the head and the merge-base only); Viewed and
/// changed-since-viewed are read now, one store query per distinct target
/// path.
async fn join_current(
    state: &AppState,
    id: SessionId,
    key: &MarksKey,
    marks: &[ResolvedMark],
) -> Result<Vec<CallMarkJson>, ApiError> {
    if marks.is_empty() {
        return Ok(Vec::new());
    }
    let paths = paths_to_read(marks);
    let known = state.call_marks.statuses(id, key, &paths);
    let (base, head) = key_shas(key)?;
    let joined = blocking_core(&state.service, move |service| {
        let mut fresh = HashMap::new();
        let mut facts = FactsByPath::new();
        for path in paths {
            let statuses = match known.get(&path) {
                Some(statuses) => Arc::clone(statuses),
                None => match service.decl_statuses(id, &path, &base, &head) {
                    Ok(statuses) => {
                        let statuses = Arc::new(statuses);
                        fresh.insert(path.clone(), Arc::clone(&statuses));
                        statuses
                    }
                    // A file that is no longer in the diff has no marks to show;
                    // any other failure is one (500).
                    Err(serpiff_core::Error::FileNotInDiff(_)) => continue,
                    Err(e) => return Err(e),
                },
            };
            let flags = service.decl_live_flags(id, &path, statuses.generated)?;
            let by_key = statuses
                .decls
                .iter()
                .map(|(decl_key, (name, status))| {
                    let (viewed, changed_since_viewed) = flags.of(decl_key);
                    (
                        decl_key.clone(),
                        (
                            name.clone(),
                            DeclFacts {
                                status: *status,
                                viewed,
                                changed_since_viewed,
                            },
                        ),
                    )
                })
                .collect();
            facts.insert(path, by_key);
        }
        Ok((fresh, facts))
    })
    .await;
    // A failure of the read itself is an error (500), not a `ready` without
    // marks: the web asks again, and a ready answer it would keep.
    let (fresh, facts) = joined.map_err(ApiError::from)?;
    if !fresh.is_empty() {
        state.call_marks.set_statuses(id, key, fresh);
    }
    Ok(join_marks(marks, &facts))
}

/// The paths whose declarations' state the marks need: the callee's for a
/// plain mark, the set's for a call through an interface (the callee is not
/// in the set, and an empty set reads nothing).
fn paths_to_read(marks: &[ResolvedMark]) -> Vec<String> {
    marks
        .iter()
        .flat_map(|mark| match &mark.implementations {
            // A callee outside the diff has no state to read.
            None if mark.outside => Vec::new(),
            None => vec![&mark.path],
            Some(set) => set.iter().map(|(path, _)| path).collect(),
        })
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// The marks with the state of their callee now (design.md §72 "API"). An
/// added / modified declaration is `changed`; an unchanged one (also one
/// that was reverted) is `unchanged`; one outside the diff is `outside`
/// without its status being read; a declaration that is gone (not in the
/// diff's declarations, or deleted) takes its marks with it. A call through
/// an interface sums up the declarations of its set ([`sum_up`]): none of them
/// changed (or an empty set) is `unchanged`.
fn join_marks(marks: &[ResolvedMark], facts: &FactsByPath) -> Vec<CallMarkJson> {
    let facts_of = |path: &str, key: &str| facts.get(path)?.get(key).map(|(_, facts)| *facts);
    marks
        .iter()
        .filter_map(|mark| {
            let (kind, changed, implementations) = match &mark.implementations {
                None if mark.outside => (MarkKind::Outside, None, None),
                None => {
                    let facts = facts_of(&mark.path, &mark.key)?;
                    match facts.status {
                        DeclStatus::Added | DeclStatus::Modified => (
                            MarkKind::Changed,
                            Some((facts.status, facts.viewed, facts.changed_since_viewed)),
                            None,
                        ),
                        DeclStatus::Unchanged => (MarkKind::Unchanged, None, None),
                        // Not in the head any more.
                        DeclStatus::Deleted => return None,
                    }
                }
                Some(set) => {
                    let members: Vec<DeclFacts> = set
                        .iter()
                        .filter_map(|(path, key)| facts_of(path, key))
                        .collect();
                    // Implementations that are all gone leave nothing to show;
                    // an empty set is the call whose implementations are not
                    // in the diff.
                    if members.is_empty() && !set.is_empty() {
                        return None;
                    }
                    match sum_up(&members) {
                        Some((status, viewed, changed_since_viewed, counts)) => (
                            MarkKind::Changed,
                            Some((status, viewed, changed_since_viewed)),
                            Some(counts),
                        ),
                        None => (
                            MarkKind::Unchanged,
                            None,
                            Some(ImplementationsJson {
                                changed: 0,
                                not_viewed: 0,
                                changed_since_viewed: 0,
                            }),
                        ),
                    }
                }
            };
            Some(CallMarkJson {
                target_outside: mark.outside,
                line: mark.line,
                start: mark.start,
                end: mark.end,
                target: TargetJson {
                    path: mark.path.clone(),
                    key: mark.key.clone(),
                    name: mark.name.clone(),
                },
                kind,
                status: changed.map(|(status, _, _)| status),
                viewed: changed.map(|(_, viewed, _)| viewed),
                changed_since_viewed: changed.map(|(_, _, since)| since),
                implementations,
            })
        })
        .collect()
}

/// The state of a call through an interface from the declarations it sums up
/// (design.md §72): only the added / modified ones count. `None` when none
/// does (the `unchanged` mark). Otherwise `status` is `added` if every counted one is,
/// else `modified`; the mark is not Viewed while any counted one is neither
/// Viewed nor changed since Viewed; and it is changed since Viewed when all
/// are Viewed or so and at least one changed.
fn sum_up(members: &[DeclFacts]) -> Option<(DeclStatus, bool, bool, ImplementationsJson)> {
    let counted: Vec<&DeclFacts> = members
        .iter()
        .filter(|facts| matches!(facts.status, DeclStatus::Added | DeclStatus::Modified))
        .collect();
    if counted.is_empty() {
        return None;
    }
    let count =
        |keep: fn(&DeclFacts) -> bool| counted.iter().filter(|facts| keep(facts)).count() as u32;
    let not_viewed = count(|facts| !facts.viewed && !facts.changed_since_viewed);
    let changed_since_viewed = count(|facts| facts.changed_since_viewed);
    let status = if counted
        .iter()
        .all(|facts| facts.status == DeclStatus::Added)
    {
        DeclStatus::Added
    } else {
        DeclStatus::Modified
    };
    Some((
        status,
        not_viewed == 0,
        not_viewed == 0 && changed_since_viewed > 0,
        ImplementationsJson {
            changed: counted.len() as u32,
            not_viewed,
            changed_since_viewed,
        },
    ))
}

enum Outcome {
    /// Resolved, or known never to resolve for this head.
    Done(FileMarks),
    /// Not now, and it counts: the cache entry is taken out and the next
    /// request tries again (the third in a row makes the file `unavailable`).
    GiveUp,
    /// Not now, and it is nobody's failure (the cache was dropped, the
    /// server was stopped, the app is shutting down, the language server
    /// failed, jdtls showed a failed-import warning while the work ran): the
    /// entry is taken out, nothing is counted.
    Stop,
}

/// One file's background work.
struct Job {
    state: AppState,
    session: SessionRecord,
    language: LspLanguage,
    /// The cache key the job was started for, and the diff's paths kept per
    /// head ([`CallMarkCache::paths`](crate::call_marks::CallMarkCache::paths)):
    /// where the header-pointing answers look for a source to open.
    key: MarksKey,
    diff_paths: Arc<HashSet<String>>,
    path: String,
    lines: BTreeSet<u32>,
    epoch: Epoch,
}

/// What `Job::open_candidate` came to.
enum Opened {
    Yes,
    /// Not opened (a failure of this file only).
    No,
    End(Outcome),
}

/// The names of the added / modified declarations of one source file in the
/// diff, each as the last part of the name (after `::`).
struct SourceDecls {
    path: String,
    names: Vec<String>,
}

/// What a job has found and done for the header-pointing answers.
#[derive(Default)]
struct Requery {
    /// Read once, at the first need.
    sources: Option<Vec<SourceDecls>>,
    /// The files tried (opened) so far, in this job.
    opened: HashSet<String>,
}

/// A declaration's name as the last part that can be called: the text after
/// the last `::` outside `<…>`, without a trailing template argument list
/// (`Widget::render` -> `render`, `ns::Foo<a::b>::bar` -> `bar`,
/// `max_of<int>` -> `max_of`, `hash<Foo>` -> `hash`).
fn last_name_part(name: &str) -> &str {
    let bytes = name.as_bytes();
    let mut depth = 0usize;
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'<' => depth += 1,
            b'>' => depth = depth.saturating_sub(1),
            b':' if depth == 0 && bytes.get(i + 1) == Some(&b':') => {
                start = i + 2;
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }
    let part = &name[start..];
    match part.find('<') {
        Some(at) if at > 0 => &part[..at],
        _ => part,
    }
}

/// Whether one of the language server's answers is a C / C++ file that is not
/// a source (a header), the case that asks again (design.md §72).
fn points_at_header(locations: &[serpiff_lsp::Location]) -> bool {
    locations.iter().any(|location| {
        let path = location.path.to_string_lossy();
        (serpiff_lang::is_cpp_path(&path) || serpiff_lang::is_c_path(&path))
            && !serpiff_lang::is_c_or_cpp_source_path(&path)
    })
}

/// The sources to open for a call of `ident`: those with a declaration of that
/// name (last part) and not opened yet, in the order given, at most `room`.
fn opening_candidates(
    ident: &str,
    sources: &[SourceDecls],
    opened: &HashSet<String>,
    room: usize,
) -> Vec<String> {
    sources
        .iter()
        .filter(|source| !opened.contains(&source.path))
        .filter(|source| source.names.iter().any(|name| name == ident))
        .take(room)
        .map(|source| source.path.clone())
        .collect()
}

/// A call's identifier and every place the language server says it is
/// defined.
type Answered = (serpiff_lang::CallSite, Vec<serpiff_lsp::Location>);

impl Job {
    /// Whether the work may go on at all: the cache it was started for is
    /// still the session's, and the app is not shutting down.
    fn may_go_on(&self) -> bool {
        !self.state.shutdown.is_cancelled()
            && self
                .state
                .call_marks
                .is_current(self.session.id, self.epoch)
    }

    /// Whether the job's own `server` (not the manager's entry, which may be a
    /// replacement) runs with a failed import warning (Java only): what it
    /// answers is then from an incomplete project, so nothing is cached.
    fn server_warns(&self, server: &serpiff_lsp::LspServer) -> bool {
        self.language == LspLanguage::Java && is_import_failure(server.warning().as_ref())
    }

    /// [`Job::may_go_on`], and the manager still holds `server`: a server it
    /// stopped (an eviction, the session's deletion, `stop_all`) would start
    /// again by itself at the next request, with nobody to stop it.
    fn may_ask(&self, server: &Arc<serpiff_lsp::LspServer>) -> bool {
        // The setup script runs in the worktree, and stops the servers first:
        // a request now would start one again under it.
        self.may_go_on()
            && !self.state.setup.is_running(self.session.id)
            && self
                .state
                .lsp
                .holds(self.session.id, LspScope::Head, self.language, server)
    }

    async fn run(&self, wait_interval: Duration, max_tries: u32) -> Outcome {
        let id = self.session.id;
        // No call can be on a line that is not there.
        if self.lines.is_empty() {
            return Outcome::Done(FileMarks::Ready(Default::default()));
        }
        let bytes = match self.head_bytes().await {
            HeadBytes::Same(bytes) => bytes,
            HeadBytes::Differs => {
                return Outcome::Done(FileMarks::Unavailable(UnavailableReason::WorktreeDiffers));
            }
            HeadBytes::Unreadable => return Outcome::GiveUp,
        };
        let sites = serpiff_lang::call_sites(&self.path, &bytes, &self.lines);
        if sites.is_empty() {
            return Outcome::Done(FileMarks::Ready(Default::default()));
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            // Not UTF-8: no marks (`ready`). `call_sites` finds no call in
            // such a file, so the empty check above normally returns first.
            return Outcome::Done(FileMarks::Ready(Default::default()));
        };
        let scope = Scope::head(&self.session);
        // Only a file with calls to ask takes a turn. `place` leaves the queue
        // on every way out of here.
        let Some(mut place) = self.state.call_marks.join_queue(
            id,
            self.epoch,
            self.language,
            &self.path,
            sites.len(),
            Instant::now(),
        ) else {
            return Outcome::Stop;
        };
        let waited = !place.has_turn();
        let turn = tokio::select! {
            turn = place.turn() => turn,
            () = self.state.shutdown.cancelled() => false,
        };
        if !turn || !self.may_go_on() {
            return Outcome::Stop;
        }
        if waited {
            // What may have changed while the file waited: the server may
            // have become unusable (stop at once then), and the worktree's
            // file may no longer be the head's.
            if usable(&self.state, &self.session, self.language)
                .await
                .is_err()
            {
                return Outcome::Stop;
            }
            match self.head_bytes().await {
                HeadBytes::Same(_) => {}
                HeadBytes::Differs => {
                    return Outcome::Done(FileMarks::Unavailable(
                        UnavailableReason::WorktreeDiffers,
                    ));
                }
                HeadBytes::Unreadable => return Outcome::GiveUp,
            }
            // The cache may have been dropped during those reads: a server
            // got now could be one nobody stops.
            if !self.may_go_on() {
                return Outcome::Stop;
            }
        }
        // One `get` for the file (the request came from the session, so it is
        // open); not one per call, which would move the LRU every time. It
        // never evicts another session's server.
        let server =
            match lsp_server_with(&self.state, id, &self.session, self.language, &scope, false)
                .await
            {
                Ok(Some(server)) => server,
                // No room without an eviction, the setup script running, the
                // worktree gone elsewhere: not now.
                Ok(None) | Err(_) => return Outcome::Stop,
            };
        let lines: Vec<&str> = text.split('\n').collect();
        let line_of = |site: &serpiff_lang::CallSite| {
            lines
                .get(site.line as usize - 1)
                .copied()
                .unwrap_or_default()
        };
        let position = |site: &serpiff_lang::CallSite| {
            let line_text = line_of(site);
            serpiff_lsp::position_from_char(site.line, site.query_char(line_text), line_text)
        };
        let mut answered: Vec<Answered> = Vec::with_capacity(sites.len());
        let mut tries = 0;
        let mut requery = Requery::default();
        let total = sites.len();
        for (done, site) in sites.into_iter().enumerate() {
            place.advance(done);
            let pos = position(&site);
            // Counted over the first ask and the re-ask together: the total
            // while the job is at this position (design.md §72).
            let mut timeouts = 0;
            let first = match self
                .ask(
                    &server,
                    Question::Definition,
                    pos,
                    wait_interval,
                    max_tries,
                    &mut tries,
                    &mut timeouts,
                )
                .await
            {
                Ok(Some(locations)) => locations,
                // This position only.
                Ok(None) => continue,
                Err(outcome) => return outcome,
            };
            let locations = if self.language == LspLanguage::Cpp && points_at_header(&first) {
                let ident: String = line_of(&site)
                    .chars()
                    .skip(site.start)
                    .take(site.end.saturating_sub(site.start))
                    .collect();
                match self
                    .requery(
                        &server,
                        &mut requery,
                        &ident,
                        pos,
                        wait_interval,
                        max_tries,
                        &mut tries,
                        &mut timeouts,
                    )
                    .await
                {
                    Ok(Some(locations)) => locations,
                    Ok(None) => first,
                    Err(outcome) => return outcome,
                }
            } else {
                first
            };
            answered.push((site, locations));
        }
        // The `implementation` requests below are not counted.
        place.advance(total);
        // The warning may have come up during the last request (the loop
        // checks before each one, so an earlier one has already stopped us).
        if !self.may_go_on() || self.server_warns(&server) {
            return Outcome::Stop;
        }

        // The calls' callees, in the repository or not in the diff alike (a
        // call through an interface is found by the callee being a member of
        // a type, whether or not the interface's file changed).
        let path = self.path.clone();
        let worktree = scope.worktree.clone();
        let decls_bytes = bytes.clone();
        let head = self.session.head_sha.clone();
        let resolved_sites = blocking_core(&self.state.service, move |service| {
            let mut resolver = Resolver::new(service, id, RefScope::Head);
            let tree = HeadTree {
                service,
                id,
                head: &head,
            };
            let decls = decl_units(&path, &decls_bytes).unwrap_or_default();
            Ok(resolve_sites(
                &mut resolver,
                &tree,
                &worktree,
                &decls,
                answered,
            ))
        })
        .await;
        let Ok((sites, mut locations)) = resolved_sites else {
            return Outcome::GiveUp;
        };

        // `implementation`, once per distinct callee that is a member of a
        // type, asked at its first call.
        let mut implementations: HashMap<CalleeKey, Vec<serpiff_lsp::Location>> = HashMap::new();
        for site in &sites {
            // A call whose `definition` already lists the implementations
            // does not ask (and its answer is never shared through the cache).
            if site.listed_implementations(&self.path).is_some() {
                continue;
            }
            let Some(callee) = site.interface_callee(&self.path) else {
                continue;
            };
            let callee_key = callee.callee_key();
            if implementations.contains_key(&callee_key) {
                continue;
            }
            let pos = position(&site.site);
            match self
                .ask(
                    &server,
                    Question::Implementation,
                    pos,
                    wait_interval,
                    max_tries,
                    &mut tries,
                    &mut 0,
                )
                .await
            {
                Ok(found) => {
                    implementations.insert(callee_key, found.unwrap_or_default());
                }
                Err(outcome) => return outcome,
            }
        }
        // As after the definitions: a warning that came up during the last request.
        if !self.may_go_on() || self.server_warns(&server) {
            return Outcome::Stop;
        }

        let path = self.path.clone();
        let worktree = scope.worktree.clone();
        let head = self.session.head_sha.clone();
        let marks = blocking_core(&self.state.service, move |service| {
            let mut resolver = Resolver::new(service, id, RefScope::Head);
            let tree = HeadTree {
                service,
                id,
                head: &head,
            };
            let implementations: HashMap<CalleeKey, Vec<Target>> = implementations
                .into_iter()
                .map(|(callee, found)| {
                    let targets = found
                        .iter()
                        .filter_map(|location| {
                            resolve_location(
                                &mut resolver,
                                &mut locations,
                                &tree,
                                &worktree,
                                location,
                            )
                        })
                        .collect();
                    (callee, targets)
                })
                .collect();
            Ok(build_marks(&sites, &implementations, &path))
        })
        .await;
        match marks {
            Ok(marks) => Outcome::Done(FileMarks::Ready(Arc::new(marks))),
            Err(_) => Outcome::GiveUp,
        }
    }

    /// One request to the language server at `pos`, through the background
    /// slot, waiting while the server is still starting (`tries` is the total
    /// of the waits since the last answer, at most `max_tries`) and asking
    /// again at once after a timeout (the third at one position gives the
    /// file up; `timeouts` is that count, kept by the caller so that a re-ask
    /// of the same position goes on from it). `Ok(None)` is an answer the
    /// language server refuses for this position only (an error answer);
    /// `Err` ends the work (a file the
    /// language server does not serve, a SwiftPM package not adopted, ends it
    /// as `Unavailable`).
    #[allow(clippy::too_many_arguments)]
    async fn ask(
        &self,
        server: &Arc<serpiff_lsp::LspServer>,
        question: Question,
        pos: serpiff_lsp::Position,
        wait_interval: Duration,
        max_tries: u32,
        tries: &mut u32,
        timeouts: &mut u32,
    ) -> Result<Option<Vec<serpiff_lsp::Location>>, Outcome> {
        loop {
            let slot = server.background_slot().await;
            // After the wait: this is when a stopped server must not be asked.
            if !self.may_ask(server) || self.server_warns(server) {
                return Err(Outcome::Stop);
            }
            let path = Path::new(&self.path);
            let result = match question {
                Question::Definition => server.definition(path, pos).await,
                // Not warmed (`ensure_warmed`) here: that would keep tsc busy
                // outside the background slot (§72), so tsc answers from the
                // projects it has loaded.
                Question::Implementation => server.implementation(path, pos).await,
            };
            drop(slot);
            match result {
                Ok(locations) => {
                    *tries = 0;
                    return Ok(Some(locations));
                }
                Err(e) if is_still_starting(server, &e) => {
                    *tries += 1;
                    if *tries > max_tries {
                        return Err(Outcome::GiveUp);
                    }
                    tokio::time::sleep(wait_interval).await;
                }
                // Not answered in time: ask the same position again without
                // a pause. The third timeout gives the file up; a
                // position skipped would leave the mark out of a `Ready`.
                Err(serpiff_lsp::Error::Timeout) => {
                    *timeouts += 1;
                    if *timeouts >= TIMEOUTS_PER_SITE {
                        return Err(Outcome::GiveUp);
                    }
                }
                // The file belongs to a SwiftPM package other than the one
                // adopted at startup: decided by the path, the worktree's
                // `Package.swift` files and that package, before the
                // language server is reached, so the same for every
                // position in this file and unchanged while the head and
                // the worktree are. Ask no more positions.
                Err(serpiff_lsp::Error::NotServed { .. }) => {
                    return Err(Outcome::Done(FileMarks::Unavailable(
                        UnavailableReason::NotServed,
                    )));
                }
                // This position only.
                Err(serpiff_lsp::Error::Rejected(_)) => {
                    return Ok(None);
                }
                // Failed: the gate sees it from now on, and answers
                // `unavailable` without a cache entry (a retry that works
                // is then seen at once).
                Err(serpiff_lsp::Error::Unavailable(_)) if server.state() == LspState::Failed => {
                    return Err(Outcome::Stop);
                }
                // Stopped while the request was out (evicted, restarted by a
                // head update, a setup run): nobody's failure.
                Err(_) if !self.may_ask(server) => return Err(Outcome::Stop),
                // The server died: the next request starts over (counted).
                Err(_) => return Err(Outcome::GiveUp),
            }
        }
    }

    /// A header-pointing answer (design.md §72 "ヘッダーを指す答えの聞き直し"):
    /// opens the diff's sources that added or changed a declaration named
    /// `ident` (not yet opened, [`MAX_REQUERY_OPENS`] in all) and, if any was
    /// newly opened, asks `pos` again. Without a newly opened file the first
    /// answer stands (it already reflects the files opened for earlier
    /// positions); a position the language server rejects the second time keeps
    /// its first answer too.
    #[allow(clippy::too_many_arguments)]
    async fn requery(
        &self,
        server: &Arc<serpiff_lsp::LspServer>,
        state: &mut Requery,
        ident: &str,
        pos: serpiff_lsp::Position,
        wait_interval: Duration,
        max_tries: u32,
        tries: &mut u32,
        timeouts: &mut u32,
    ) -> Result<Option<Vec<serpiff_lsp::Location>>, Outcome> {
        if state.sources.is_none() {
            match self.source_decls().await {
                Some(sources) => state.sources = Some(sources),
                None => return Err(Outcome::GiveUp),
            }
        }
        let room = MAX_REQUERY_OPENS.saturating_sub(state.opened.len());
        let candidates = opening_candidates(
            ident,
            state.sources.as_deref().unwrap_or_default(),
            &state.opened,
            room,
        );
        let mut any = false;
        for candidate in candidates {
            match self
                .open_candidate(server, &candidate, wait_interval, max_tries, tries)
                .await
            {
                Opened::Yes => {
                    state.opened.insert(candidate);
                    any = true;
                }
                // Never going to open (not served): not tried again either.
                Opened::No => {
                    state.opened.insert(candidate);
                }
                Opened::End(outcome) => return Err(outcome),
            }
        }
        if !any {
            return Ok(None);
        }
        // A position the language server rejects the second time keeps the
        // first answer too (`Ok(None)`).
        self.ask(
            server,
            Question::Definition,
            pos,
            wait_interval,
            max_tries,
            tries,
            timeouts,
        )
        .await
    }

    /// Opens `path` (relative to the worktree, like the job's own file) and
    /// waits for the language server to have read it. It ends like
    /// [`Job::ask`] does: a server still starting is waited for and
    /// the same file tried again; only a file that is not served is skipped
    /// (the same for every try); a server that died or timed out gives the
    /// file up, so that no `Ready` is kept with the header's answers while the
    /// restarted server has the file closed.
    async fn open_candidate(
        &self,
        server: &Arc<serpiff_lsp::LspServer>,
        path: &str,
        wait_interval: Duration,
        max_tries: u32,
        tries: &mut u32,
    ) -> Opened {
        loop {
            let slot = server.background_slot().await;
            if !self.may_ask(server) || self.server_warns(server) {
                return Opened::End(Outcome::Stop);
            }
            let result = server.open_and_settle(Path::new(path)).await;
            drop(slot);
            match result {
                Ok(()) => {
                    *tries = 0;
                    return Opened::Yes;
                }
                Err(e) if is_still_starting(server, &e) => {
                    *tries += 1;
                    if *tries > max_tries {
                        return Opened::End(Outcome::GiveUp);
                    }
                    tokio::time::sleep(wait_interval).await;
                }
                Err(serpiff_lsp::Error::NotServed { .. }) => return Opened::No,
                Err(serpiff_lsp::Error::Unavailable(_)) if server.state() == LspState::Failed => {
                    return Opened::End(Outcome::Stop);
                }
                Err(_) if !self.may_ask(server) => return Opened::End(Outcome::Stop),
                // A timeout (not expected: the settle's own is `Ok`) or a
                // server that died: the next request starts over (counted).
                Err(_) => return Opened::End(Outcome::GiveUp),
            }
        }
    }

    /// The diff's source files with their added / modified declarations' names
    /// (last parts), in path order. The statuses are the cache's
    /// ([`crate::call_marks::CallMarkCache::statuses`]), read and kept as
    /// [`join_current`] does. A file whose statuses cannot be read is left out;
    /// `None` only when the read as a whole cannot be done now.
    async fn source_decls(&self) -> Option<Vec<SourceDecls>> {
        let id = self.session.id;
        let mut paths: Vec<String> = self
            .diff_paths
            .iter()
            .filter(|path| serpiff_lang::is_c_or_cpp_source_path(path))
            .cloned()
            .collect();
        paths.sort();
        let known = self.state.call_marks.statuses(id, &self.key, &paths);
        let (base, head) = key_shas(&self.key).ok()?;
        let read = blocking_core(&self.state.service, move |service| {
            let mut fresh = HashMap::new();
            let mut sources = Vec::new();
            for path in paths {
                let statuses = match known.get(&path) {
                    Some(statuses) => Arc::clone(statuses),
                    None => match service.decl_statuses(id, &path, &base, &head) {
                        Ok(statuses) => {
                            let statuses = Arc::new(statuses);
                            fresh.insert(path.clone(), Arc::clone(&statuses));
                            statuses
                        }
                        Err(serpiff_core::Error::FileNotInDiff(_)) => continue,
                        // This file is not a candidate; the others are.
                        Err(e) => {
                            tracing::warn!(path = %path, error = %e, "call marks: could not read a source's declaration statuses");
                            continue;
                        }
                    },
                };
                let names = statuses
                    .decls
                    .values()
                    .filter(|(_, status)| {
                        matches!(status, DeclStatus::Added | DeclStatus::Modified)
                    })
                    .map(|(name, _)| last_name_part(name).to_string())
                    .collect();
                sources.push(SourceDecls { path, names });
            }
            Ok::<_, serpiff_core::Error>((fresh, sources))
        })
        .await;
        let (fresh, sources) = read.ok()?;
        if !fresh.is_empty() {
            self.state.call_marks.set_statuses(id, &self.key, fresh);
        }
        Some(sources)
    }

    /// The head's file, when the worktree holds exactly it (the language
    /// server reads the worktree, so its positions only fit then). A worktree
    /// that moves clears the cache (`call_marks.clear` where the language
    /// servers are restarted), so a difference is looked at again then; a
    /// failure to read is not a difference.
    async fn head_bytes(&self) -> HeadBytes {
        let id = self.session.id;
        let rev = self.session.head_sha.clone();
        let path = self.path.clone();
        let blob = match blocking_core(&self.state.service, move |service| {
            service.blob_bytes_at(id, &rev, &path)
        })
        .await
        {
            Ok(Some(blob)) => blob,
            Ok(None) => return HeadBytes::Differs,
            Err(_) => return HeadBytes::Unreadable,
        };
        if serpiff_core::refs::validate_relative_path(&self.path).is_err() {
            return HeadBytes::Differs;
        }
        match tokio::fs::read(self.session.worktree_path.join(&self.path)).await {
            Ok(on_disk) if on_disk == blob => HeadBytes::Same(blob),
            Ok(_) => HeadBytes::Differs,
            // Not in the worktree (deleted, or another branch is out): not the
            // head's file.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => HeadBytes::Differs,
            Err(_) => HeadBytes::Unreadable,
        }
    }
}

enum HeadBytes {
    Same(Vec<u8>),
    /// The worktree's file is not the head's.
    Differs,
    /// Could not be read now.
    Unreadable,
}

/// An error that means "ask again in a moment": the language server is
/// still starting (an index being built), or still loading this file.
fn is_still_starting(server: &serpiff_lsp::LspServer, error: &serpiff_lsp::Error) -> bool {
    match error {
        serpiff_lsp::Error::FileLoading => true,
        serpiff_lsp::Error::Unavailable(_) => server.state() == LspState::Starting,
        _ => false,
    }
}

type LocationKey = (std::path::PathBuf, u32, u32, u32, u32);

fn location_key(location: &serpiff_lsp::Location) -> LocationKey {
    let range = location.range;
    (
        location.path.clone(),
        range.start.line,
        range.start.character,
        range.end.line,
        range.end.character,
    )
}

/// What the work asks the language server at a call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Question {
    Definition,
    Implementation,
}

/// One call, with the declarations in the repository its `definition` answers
/// resolved to (in the diff or not).
struct Site {
    site: serpiff_lang::CallSite,
    /// The key of the declaration that holds the call.
    caller: Option<String>,
    targets: Vec<Target>,
}

/// A callee, as one `implementation` answer is shared by the calls to it:
/// `(path, key, start_line, end_line)`. The range is part of it because the
/// members of one interface share the type's `(path, key)`.
type CalleeKey = (String, String, u32, u32);

impl Site {
    /// The callee when the call goes through an interface: the declaration
    /// chosen from every answer in the repository (design.md §72 steps 1 and
    /// 2; the diff is not looked at) is a member inside a type, and not a
    /// recursion.
    fn interface_callee(&self, file: &str) -> Option<Target> {
        let callee = innermost(self.targets.clone())?;
        (callee.narrowed && !is_own(&callee, file, self.caller.as_deref())).then_some(callee)
    }

    /// The callee and the implementations when the `definition` answer lists
    /// both (sourcekit-lsp on a Swift `any Shape` call answers with the
    /// protocol's requirement and every implementation; design.md §72
    /// "ほかの言語の interface 越しの呼び出し"): two or more answers without
    /// duplicates by `(path, key)`, exactly one a member inside a type
    /// (`narrowed`) that does not start inside the range of any other (the
    /// nested shape of [`innermost`]: a type and its init), the rest not
    /// narrowed, and the member not a recursion. The rest is what
    /// `implementation` would have answered, so it is not asked.
    fn listed_implementations(&self, file: &str) -> Option<(Target, Vec<Target>)> {
        let mut seen = HashSet::new();
        let distinct: Vec<&Target> = self
            .targets
            .iter()
            .filter(|t| seen.insert((t.path.as_str(), t.key.as_str())))
            .collect();
        if distinct.len() < 2 {
            return None;
        }
        let mut narrowed = distinct.iter().filter(|t| t.narrowed);
        let member = *narrowed.next()?;
        if narrowed.next().is_some() || is_own(member, file, self.caller.as_deref()) {
            return None;
        }
        let rest: Vec<&Target> = distinct.iter().copied().filter(|t| !t.narrowed).collect();
        let inside_another = rest.iter().any(|other| {
            other.path == member.path
                && other.start_line < member.start_line
                && member.start_line <= other.end_line
        });
        if inside_another {
            return None;
        }
        Some((member.clone(), rest.into_iter().cloned().collect()))
    }
}

/// What the resolution has found so far in one job: each distinct location's
/// declaration, and whether each declaration file outside the diff is in the
/// head's tree (asked once per path).
#[derive(Default)]
struct LocationCache {
    located: HashMap<LocationKey, Option<Target>>,
    in_head_tree: HashMap<String, bool>,
}

/// Where tracked files are looked up: the head of the session.
struct HeadTree<'a> {
    service: &'a serpiff_core::session::SessionService,
    id: SessionId,
    head: &'a Sha,
}

/// The declaration in the repository `location` is in, resolved once per
/// distinct location (many calls go to the same place); a location outside
/// the repository, without a declaration (`key`), or that cannot be resolved
/// is `None`. A declaration in a file outside the diff is kept too (it has a
/// `key` as well; `in_diff` is `false`), but only when the file is in the
/// head's tree: `in_repo` only says it is under the worktree, which a
/// dependency the worktree holds (`.venv`, `node_modules`,
/// `.build/checkouts`) is too, and that is left alone like a location outside
/// the repository.
fn resolve_location(
    resolver: &mut Resolver<'_>,
    cache: &mut LocationCache,
    tree: &HeadTree<'_>,
    worktree: &Path,
    location: &serpiff_lsp::Location,
) -> Option<Target> {
    let LocationCache {
        located,
        in_head_tree,
    } = cache;
    located
        .entry(location_key(location))
        .or_insert_with(|| {
            let decl = resolver
                .resolve_many(worktree, std::slice::from_ref(location))
                .ok()?
                .pop()?;
            if !decl.in_repo {
                return None;
            }
            if !decl.in_diff {
                let tracked = *in_head_tree.entry(decl.path.clone()).or_insert_with(|| {
                    tree.service
                        .path_in_tree_at(tree.id, tree.head, &decl.path)
                        .unwrap_or(false)
                });
                if !tracked {
                    return None;
                }
            }
            Some(Target {
                path: decl.path,
                key: decl.key?,
                name: decl.name.unwrap_or_default(),
                start_line: decl.start_line,
                end_line: decl.end_line,
                in_diff: decl.in_diff,
                narrowed: decl.narrowed,
            })
        })
        .clone()
}

/// Resolves the language server's `definition` answers; also hands back the
/// cache of resolved locations for the `implementation` answers.
fn resolve_sites(
    resolver: &mut Resolver<'_>,
    tree: &HeadTree<'_>,
    worktree: &Path,
    decls: &[serpiff_lang::Decl],
    answered: Vec<Answered>,
) -> (Vec<Site>, LocationCache) {
    let mut cache = LocationCache::default();
    let sites = answered
        .into_iter()
        .map(|(site, locations)| Site {
            caller: decl_unit_in(decls, site.line).map(|decl| decl.key.clone()),
            targets: locations
                .iter()
                .filter_map(|location| {
                    resolve_location(resolver, &mut cache, tree, worktree, location)
                })
                .collect(),
            site,
        })
        .collect();
    (sites, cache)
}

/// The marks to keep. A call whose `definition` lists the implementations
/// ([`Site::listed_implementations`]) sums up that list the same way. A call
/// through an interface (see
/// [`Site::interface_callee`]) whose `implementation` answer holds an
/// implementation in the repository is one mark to the interface's member,
/// summing up the implementations in the diff ([`through_interface`]; an
/// empty set still makes it a call through an interface: the `unchanged`
/// mark, and no fallback to the plain mark); any other call is the plain mark
/// to the one declaration it goes to ([`choose_target`]: in the diff, or
/// outside it when no answer is in the diff).
fn build_marks(
    sites: &[Site],
    implementations: &HashMap<CalleeKey, Vec<Target>>,
    file: &str,
) -> Vec<ResolvedMark> {
    sites
        .iter()
        .filter_map(|site| {
            let through = match site.listed_implementations(file) {
                // The answer is the implementations; nothing remaining falls
                // to the plain mark.
                Some((callee, found)) => {
                    through_interface(&callee, &found, file, site.caller.as_deref())
                        .map(|set| (callee, set))
                }
                None => site.interface_callee(file).and_then(|callee| {
                    let found = implementations.get(&callee.callee_key())?;
                    let set = through_interface(&callee, found, file, site.caller.as_deref())?;
                    Some((callee, set))
                }),
            };
            let (target, set) = match through {
                Some((callee, set)) => (callee, Some(Arc::new(set))),
                None => (
                    choose_target(site.targets.clone(), file, site.caller.as_deref())?,
                    None,
                ),
            };
            // Whether the callee itself is outside the diff. A call through an
            // interface is still decided by its set (`join_marks` and
            // `paths_to_read` look at `outside` for a plain mark only); this
            // tells the web the interface's declaration is outside (#1477).
            let outside = !target.in_diff;
            Some(ResolvedMark {
                line: site.site.line,
                start: site.site.start,
                end: site.site.end,
                path: target.path,
                key: target.key,
                name: target.name,
                implementations: set,
                outside,
            })
        })
        .collect()
}

/// The `(path, key)` set a call through an interface sums up, or `None` when
/// the call is not through one: no implementation in the repository remains
/// after leaving out the callee itself (TypeScript, C# and Java answer a
/// concrete call with itself; Python's ABC includes its base) and the
/// declaration that holds the call (a recursion, as in [`choose_target`]).
/// The set is the remaining implementations in the diff, without duplicates
/// by `(path, key)`; the callee (the interface's member) is never in it, and
/// the set is empty when none of them is in the diff.
fn through_interface(
    callee: &Target,
    found: &[Target],
    file: &str,
    caller: Option<&str>,
) -> Option<Vec<(String, String)>> {
    let remaining: Vec<&Target> = found
        .iter()
        .filter(|t| !(t.path == callee.path && t.key == callee.key))
        // A member inside a type is another interface's declaration (gopls
        // answers with the methods of the interfaces that include the
        // method), not an implementation.
        .filter(|t| !t.narrowed)
        .filter(|t| !is_own(t, file, caller))
        .collect();
    if remaining.is_empty() {
        return None;
    }
    // The interface's own declaration is never in the set, even when it is
    // added / modified: the mark tells of the implementations behind the call
    // that are in the diff. An empty set is still a call through an interface
    // (the `unchanged` mark, and no path to read), not the plain mark.
    let mut set = Vec::new();
    for target in remaining.into_iter().filter(|t| t.in_diff) {
        let member = (target.path.clone(), target.key.clone());
        if !set.contains(&member) {
            set.push(member);
        }
    }
    Some(set)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Target {
    path: String,
    key: String,
    name: String,
    /// The declaration's range (`DeclRef::start_line..=end_line`, with
    /// `end_line` already extended to a whole type when the answer was a
    /// type's name). Only used to pick the innermost of nested answers.
    start_line: u32,
    end_line: u32,
    /// Whether its file is in the diff.
    in_diff: bool,
    /// A member inside a type (`DeclRef::narrowed`).
    narrowed: bool,
}

impl Target {
    fn callee_key(&self) -> CalleeKey {
        (
            self.path.clone(),
            self.key.clone(),
            self.start_line,
            self.end_line,
        )
    }
}

/// The one declaration a call goes to out of `targets` (design.md §72):
/// without duplicates by `(path, key)` (an overload set, a re-export). If
/// several different ones remain, the innermost is chosen when it is the only
/// one with the largest `start_line` and starts inside every other one's
/// range, all in the same file. Declaration units do not overlap; an overlap
/// only comes from a range extended to a whole type, so the inner one is a
/// member of the type (tsc answers `new Foo()` with the class and its
/// explicit constructor). The constructor's unit may run past the class's
/// last line, so only where it starts is compared. Any other set has no
/// answer, since which one is called cannot be told.
fn innermost(targets: Vec<Target>) -> Option<Target> {
    let mut seen = HashSet::new();
    let distinct: Vec<Target> = targets
        .into_iter()
        .filter(|target| seen.insert((target.path.clone(), target.key.clone())))
        .collect();
    let innermost = distinct.iter().max_by_key(|target| target.start_line)?;
    let nested = distinct.iter().all(|other| {
        std::ptr::eq(other, innermost)
            || (other.path == innermost.path
                && other.start_line < innermost.start_line
                && innermost.start_line <= other.end_line)
    });
    nested.then(|| innermost.clone())
}

/// Whether `target` is the declaration that holds the call (a recursion) or
/// the `header` unit of the file the call is in (an unresolved import answers
/// with the import line).
fn is_own(target: &Target, file: &str, caller_key: Option<&str>) -> bool {
    target.path == file && (caller_key == Some(target.key.as_str()) || target.key == "header")
}

/// The one declaration a plain call goes to (design.md §72 "呼び先の選び方"):
/// [`innermost`] of the answers in the diff if there is any (none chosen: no
/// mark, the outside answers are not looked at); only when no answer is in the
/// diff, [`innermost`] of the answers in the repository outside it (its
/// `in_diff` is `false`: the `outside` mark). Dropped if [`is_own`] either way.
fn choose_target(targets: Vec<Target>, file: &str, caller_key: Option<&str>) -> Option<Target> {
    let (in_diff, outside): (Vec<Target>, Vec<Target>) =
        targets.into_iter().partition(|target| target.in_diff);
    let pool = if in_diff.is_empty() { outside } else { in_diff };
    innermost(pool).filter(|target| !is_own(target, file, caller_key))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(path: &str, key: &str) -> Target {
        target_in(path, key, 1, 1)
    }

    fn target_in(path: &str, key: &str, start_line: u32, end_line: u32) -> Target {
        Target {
            path: path.into(),
            key: key.into(),
            name: key.into(),
            start_line,
            end_line,
            in_diff: true,
            narrowed: false,
        }
    }

    fn location_at(path: &str) -> serpiff_lsp::Location {
        serpiff_lsp::Location {
            path: std::path::PathBuf::from(path),
            range: serpiff_lsp::Range {
                start: serpiff_lsp::Position {
                    line: 0,
                    character: 0,
                },
                end: serpiff_lsp::Position {
                    line: 0,
                    character: 0,
                },
            },
            target_range: None,
        }
    }

    fn source(path: &str, names: &[&str]) -> SourceDecls {
        SourceDecls {
            path: path.to_string(),
            names: names
                .iter()
                .map(|name| last_name_part(name).to_string())
                .collect(),
        }
    }

    #[test]
    fn only_an_answer_in_a_header_asks_again() {
        assert!(points_at_header(&[location_at("/w/lib.hpp")]));
        assert!(points_at_header(&[location_at("lib.h")]));
        assert!(points_at_header(&[
            location_at("/w/lib.cpp"),
            location_at("/w/lib.inl")
        ]));
        assert!(!points_at_header(&[location_at("/w/lib.cpp")]));
        assert!(!points_at_header(&[location_at("/w/lib.c")]));
        // Not C / C++ at all, and nothing at all.
        assert!(!points_at_header(&[location_at("/w/lib.rs")]));
        assert!(!points_at_header(&[]));
    }

    #[test]
    fn the_last_part_of_a_name_is_what_matches() {
        assert_eq!(last_name_part("ns::Widget::render"), "render");
        assert_eq!(last_name_part("render"), "render");
        assert_eq!(last_name_part("hash<Foo>"), "hash");
        assert_eq!(last_name_part("f<int>"), "f");
        assert_eq!(last_name_part("foo<ns::T>"), "foo");
        assert_eq!(last_name_part("ns::Foo<a::b>::bar"), "bar");
        assert_eq!(last_name_part("ns::Foo<a::b>"), "Foo");
        let sources = [
            source("a.cpp", &["ns::Widget::render"]),
            source("b.cpp", &["render"]),
            source("c.cpp", &["rendering", "other"]),
        ];
        let none = HashSet::new();
        assert_eq!(
            opening_candidates("render", &sources, &none, 8),
            vec!["a.cpp", "b.cpp"]
        );
        assert!(opening_candidates("missing", &sources, &none, 8).is_empty());
    }

    #[test]
    fn opened_files_are_left_out_and_the_room_is_the_limit() {
        let sources: Vec<SourceDecls> = (0..12)
            .map(|i| source(&format!("f{i:02}.cpp"), &["f"]))
            .collect();
        let none = HashSet::new();
        let first = opening_candidates("f", &sources, &none, MAX_REQUERY_OPENS);
        assert_eq!(first.len(), MAX_REQUERY_OPENS);
        assert_eq!(first[0], "f00.cpp");
        let opened: HashSet<String> = first.into_iter().collect();
        // The room left after those: the next ones, none of the opened.
        let more = opening_candidates("f", &sources, &opened, MAX_REQUERY_OPENS - opened.len());
        assert!(more.is_empty());
        let some = opening_candidates("f", &sources, &opened, 2);
        assert_eq!(some, vec!["f08.cpp", "f09.cpp"]);
    }

    #[test]
    fn a_stale_warning_of_a_stopped_server_is_not_counted() {
        use serpiff_lsp::{LspWarning, LspWarningKind};
        let failed = || {
            Some(LspWarning {
                kind: LspWarningKind::ImportFailed,
                reason: None,
                java_version: None,
            })
        };
        let java = LspLanguage::Java;
        assert!(!import_failed(&LspState::Off, java, failed));
        assert!(import_failed(&LspState::Starting, java, failed));
        assert!(import_failed(&LspState::Ready, java, failed));
        assert!(!import_failed(&LspState::Ready, java, || None));
        assert!(!import_failed(
            &LspState::Ready,
            LspLanguage::CSharp,
            failed
        ));
    }

    #[test]
    fn only_an_import_failure_warning_counts() {
        use serpiff_lsp::{LspWarning, LspWarningKind};
        let warning = |kind| LspWarning {
            kind,
            reason: None,
            java_version: None,
        };
        assert!(!is_import_failure(None));
        assert!(is_import_failure(Some(&warning(
            LspWarningKind::ImportFailed
        ))));
        assert!(!is_import_failure(Some(&warning(
            LspWarningKind::UnityEditorMissing
        ))));
    }

    #[test]
    fn one_target_is_chosen() {
        let chosen = choose_target(vec![target("a.go", "func:F")], "b.go", Some("func:G"));
        assert_eq!(chosen, Some(target("a.go", "func:F")));
    }

    #[test]
    fn the_same_declaration_twice_counts_once() {
        let chosen = choose_target(
            vec![target("a.go", "func:F"), target("a.go", "func:F")],
            "b.go",
            None,
        );
        assert_eq!(chosen, Some(target("a.go", "func:F")));
    }

    #[test]
    fn unrelated_declarations_choose_nothing() {
        // Different files.
        let chosen = choose_target(
            vec![
                target_in("a.go", "func:F", 1, 5),
                target_in("b.go", "func:F", 1, 5),
            ],
            "c.go",
            None,
        );
        assert_eq!(chosen, None);
        // Different files, even when the ranges nest.
        let chosen = choose_target(
            vec![
                target_in("a.go", "func:F", 1, 9),
                target_in("b.go", "func:G", 2, 3),
            ],
            "c.go",
            None,
        );
        assert_eq!(chosen, None);
        // Same file, not nested.
        let chosen = choose_target(
            vec![
                target_in("a.go", "func:F", 1, 5),
                target_in("a.go", "func:G", 6, 9),
            ],
            "c.go",
            None,
        );
        assert_eq!(chosen, None);
        // Same file, same range: not nesting.
        let chosen = choose_target(
            vec![
                target_in("a.go", "func:F", 1, 5),
                target_in("a.go", "func:G", 1, 5),
            ],
            "c.go",
            None,
        );
        assert_eq!(chosen, None);
        assert_eq!(choose_target(Vec::new(), "c.go", None), None);
    }

    #[test]
    fn nested_declarations_choose_the_innermost() {
        let class = target_in("a.ts", "class:Foo", 1, 10);
        let ctor = target_in("a.ts", "method:Foo.constructor", 3, 5);
        let chosen = choose_target(vec![class.clone(), ctor.clone()], "b.ts", None);
        assert_eq!(chosen, Some(ctor.clone()));
        let chosen = choose_target(vec![ctor.clone(), class.clone()], "b.ts", None);
        assert_eq!(chosen, Some(ctor.clone()));
        // A chain of three. The ranges are made up: tsc's `namespace:N` would not be
        // extended like this, so this shape does not really come.
        let namespace = target_in("a.ts", "namespace:N", 1, 20);
        let chosen = choose_target(vec![class, namespace, ctor.clone()], "b.ts", None);
        assert_eq!(chosen, Some(ctor));
        // Two inner ones side by side under an outer one are still ambiguous.
        let chosen = choose_target(
            vec![
                target_in("a.ts", "class:Foo", 1, 10),
                target_in("a.ts", "method:Foo.a", 2, 3),
                target_in("a.ts", "method:Foo.b", 5, 6),
            ],
            "b.ts",
            None,
        );
        assert_eq!(chosen, None);
    }

    #[test]
    fn a_constructor_running_past_the_class_end_is_inside_it() {
        // Measured with tsc: the last member's unit runs to the line after
        // the class's closing brace.
        let class = target_in("a.ts", "class:WithCtor", 1, 8);
        let ctor = target_in("a.ts", "method:WithCtor.constructor", 5, 9);
        let chosen = choose_target(vec![class, ctor.clone()], "b.ts", None);
        assert_eq!(chosen, Some(ctor));
    }

    #[test]
    fn ties_and_duplicates_in_a_nesting() {
        let class = target_in("a.ts", "class:Foo", 1, 10);
        // Two different declarations share the narrowest range: ambiguous.
        let chosen = choose_target(
            vec![
                class.clone(),
                target_in("a.ts", "method:a", 3, 5),
                target_in("a.ts", "method:b", 3, 5),
            ],
            "b.ts",
            None,
        );
        assert_eq!(chosen, None);
        // Two outer ones share a range (made up, like a merged declaration) and
        // the one inner declaration is inside both: the inner one.
        let ctor = target_in("a.ts", "ctor", 3, 5);
        let chosen = choose_target(
            vec![
                class.clone(),
                target_in("a.ts", "other", 1, 10),
                ctor.clone(),
            ],
            "b.ts",
            None,
        );
        assert_eq!(chosen, Some(ctor));
        // The same (path, key) with two ranges: the first one stays, so the
        // method starts inside the class (1..=10). Had 3..=4 stayed, the two
        // would start on the same line and nothing would be chosen.
        let method = target_in("a.ts", "method:Foo.x", 3, 5);
        let chosen = choose_target(
            vec![class, target_in("a.ts", "class:Foo", 3, 4), method.clone()],
            "b.ts",
            None,
        );
        assert_eq!(chosen, Some(method));
    }

    #[test]
    fn the_own_header_next_to_another_files_declaration_is_ambiguous() {
        let chosen = choose_target(
            vec![
                target_in("a.ts", "header", 1, 3),
                target_in("b.ts", "func:F", 1, 5),
            ],
            "a.ts",
            None,
        );
        assert_eq!(chosen, None);
    }

    #[test]
    fn a_recursion_is_left_without_a_mark() {
        let own = choose_target(vec![target("a.go", "func:F")], "a.go", Some("func:F"));
        assert_eq!(own, None);
        // Same key in another file is another declaration.
        let other = choose_target(vec![target("b.go", "func:F")], "a.go", Some("func:F"));
        assert_eq!(other, Some(target("b.go", "func:F")));
        // A call that also reaches another declaration is ambiguous, recursion or not.
        let two = choose_target(
            vec![
                target_in("a.go", "func:F", 1, 3),
                target_in("a.go", "func:G", 5, 7),
            ],
            "a.go",
            Some("func:F"),
        );
        assert_eq!(two, None);
    }

    #[test]
    fn the_recursion_is_judged_on_the_chosen_declaration() {
        let class = target_in("a.ts", "class:Foo", 1, 10);
        let ctor = target_in("a.ts", "method:Foo.constructor", 3, 5);
        // The outer one holds the call, the inner one does not: marked.
        let chosen = choose_target(vec![class.clone(), ctor.clone()], "a.ts", Some("class:Foo"));
        assert_eq!(chosen, Some(ctor.clone()));
        // The inner one holds the call: a recursion.
        let chosen = choose_target(vec![class, ctor], "a.ts", Some("method:Foo.constructor"));
        assert_eq!(chosen, None);
    }

    #[test]
    fn the_header_of_the_calls_own_file_is_not_a_target() {
        assert_eq!(
            choose_target(vec![target("a.ts", "header")], "a.ts", None),
            None
        );
        assert_eq!(
            choose_target(vec![target("b.ts", "header")], "a.ts", None),
            Some(target("b.ts", "header"))
        );
    }

    fn resolved(path: &str, key: &str) -> ResolvedMark {
        ResolvedMark {
            line: 3,
            start: 1,
            end: 4,
            path: path.into(),
            key: key.into(),
            name: key.into(),
            implementations: None,
            outside: false,
        }
    }

    fn outside_target(path: &str, key: &str, start_line: u32, end_line: u32) -> Target {
        Target {
            in_diff: false,
            ..target_in(path, key, start_line, end_line)
        }
    }

    fn facts(entries: &[(&str, &str, DeclStatus, bool, bool)]) -> FactsByPath {
        let mut by_path = FactsByPath::new();
        for (path, key, status, viewed, changed_since_viewed) in entries {
            by_path.entry((*path).to_string()).or_default().insert(
                (*key).to_string(),
                (
                    (*key).to_string(),
                    DeclFacts {
                        status: *status,
                        viewed: *viewed,
                        changed_since_viewed: *changed_since_viewed,
                    },
                ),
            );
        }
        by_path
    }

    #[test]
    fn the_status_is_the_current_one_and_a_gone_declaration_takes_its_mark() {
        let marks = vec![
            resolved("a.go", "func:Added"),
            resolved("a.go", "func:Modified"),
            resolved("a.go", "func:Unchanged"),
            resolved("a.go", "func:Deleted"),
            resolved("a.go", "func:Gone"),
            resolved("z.go", "func:NoFile"),
        ];
        let facts = facts(&[
            ("a.go", "func:Added", DeclStatus::Added, false, false),
            ("a.go", "func:Modified", DeclStatus::Modified, true, false),
            (
                "a.go",
                "func:Unchanged",
                DeclStatus::Unchanged,
                false,
                false,
            ),
            ("a.go", "func:Deleted", DeclStatus::Deleted, false, false),
        ]);
        let joined = join_marks(&marks, &facts);
        let keys: Vec<(&str, MarkKind, Option<DeclStatus>, Option<bool>)> = joined
            .iter()
            .map(|m| (m.target.key.as_str(), m.kind, m.status, m.viewed))
            .collect();
        // A reverted declaration stays as `unchanged`; deleted, missing and
        // a file no longer in the diff are dropped.
        assert_eq!(
            keys,
            vec![
                (
                    "func:Added",
                    MarkKind::Changed,
                    Some(DeclStatus::Added),
                    Some(false)
                ),
                (
                    "func:Modified",
                    MarkKind::Changed,
                    Some(DeclStatus::Modified),
                    Some(true)
                ),
                ("func:Unchanged", MarkKind::Unchanged, None, None),
            ]
        );
    }

    #[test]
    fn an_unchanged_declaration_is_unchanged_without_its_flags() {
        let marks = vec![resolved("a.go", "func:F")];
        let facts = facts(&[("a.go", "func:F", DeclStatus::Unchanged, true, true)]);
        let value = serde_json::to_value(join_marks(&marks, &facts)).unwrap();
        assert_eq!(
            value,
            serde_json::json!([{
                "line": 3,
                "start": 1,
                "end": 4,
                "target": { "path": "a.go", "key": "func:F", "name": "func:F" },
                "kind": "unchanged",
                "status": null,
                "viewed": null,
                "changed_since_viewed": null,
            }])
        );
    }

    #[test]
    fn a_declaration_outside_the_diff_is_outside_and_reads_nothing() {
        let mut mark = resolved("lib.go", "func:Helper");
        mark.outside = true;
        assert!(paths_to_read(std::slice::from_ref(&mark)).is_empty());
        // Whatever the facts say (none here), it is shown.
        let value =
            serde_json::to_value(join_marks(std::slice::from_ref(&mark), &FactsByPath::new()))
                .unwrap();
        assert_eq!(
            value,
            serde_json::json!([{
                "line": 3,
                "start": 1,
                "end": 4,
                "target": { "path": "lib.go", "key": "func:Helper", "name": "func:Helper" },
                "kind": "outside",
                "status": null,
                "viewed": null,
                "changed_since_viewed": null,
                "target_outside": true,
            }])
        );
    }

    #[test]
    fn target_outside_is_omitted_for_a_callee_in_the_diff() {
        let mark = resolved("a.go", "func:F");
        let facts = facts(&[("a.go", "func:F", DeclStatus::Unchanged, true, true)]);
        let value = serde_json::to_value(join_marks(&[mark], &facts)).unwrap();
        assert!(value[0].get("target_outside").is_none());
    }

    #[test]
    fn target_outside_marks_an_interface_outside_the_diff_whatever_the_kind() {
        let mut mark = resolved("shape.go", "type:Shape");
        mark.outside = true;
        mark.implementations = Some(Arc::new(set(&[("circle.go", "method:Circle.Area")])));
        let facts = facts(&[(
            "circle.go",
            "method:Circle.Area",
            DeclStatus::Modified,
            false,
            false,
        )]);
        let value = serde_json::to_value(join_marks(&[mark], &facts)).unwrap();
        assert_eq!(value[0]["kind"], "changed");
        assert_eq!(value[0]["target_outside"], true);
        // The set is still what is read.
        let mut empty = resolved("shape.go", "type:Shape");
        empty.outside = true;
        empty.implementations = Some(Arc::new(Vec::new()));
        assert!(paths_to_read(std::slice::from_ref(&empty)).is_empty());
        let value = serde_json::to_value(join_marks(&[empty], &FactsByPath::new())).unwrap();
        assert_eq!(value[0]["kind"], "unchanged");
        assert_eq!(value[0]["target_outside"], true);
    }

    #[test]
    fn an_answer_in_the_diff_beats_the_ones_outside_it() {
        // Any answer in the diff: only those are looked at.
        let chosen = choose_target(
            vec![
                outside_target("lib.go", "func:F", 1, 5),
                target("a.go", "func:F"),
            ],
            "main.go",
            None,
        );
        assert_eq!(chosen, Some(target("a.go", "func:F")));
        // The answers in the diff that cannot be chosen from leave no mark,
        // however clear the one outside is.
        let chosen = choose_target(
            vec![
                target_in("a.go", "func:F", 1, 5),
                target_in("b.go", "func:F", 1, 5),
                outside_target("lib.go", "func:F", 1, 5),
            ],
            "main.go",
            None,
        );
        assert_eq!(chosen, None);
        // A recursion in the diff is not replaced by the one outside either.
        let chosen = choose_target(
            vec![
                target("main.go", "func:G"),
                outside_target("lib.go", "func:F", 1, 5),
            ],
            "main.go",
            Some("func:G"),
        );
        assert_eq!(chosen, None);
    }

    #[test]
    fn without_an_answer_in_the_diff_the_innermost_outside_is_chosen() {
        let chosen = choose_target(
            vec![outside_target("lib.go", "func:F", 1, 5)],
            "main.go",
            None,
        );
        assert_eq!(chosen, Some(outside_target("lib.go", "func:F", 1, 5)));
        // The same nesting rule as in the diff.
        let chosen = choose_target(
            vec![
                outside_target("lib.ts", "class:Foo", 1, 10),
                outside_target("lib.ts", "method:Foo.constructor", 4, 6),
            ],
            "main.ts",
            None,
        );
        assert_eq!(
            chosen,
            Some(outside_target("lib.ts", "method:Foo.constructor", 4, 6))
        );
        // Not nested: none.
        let chosen = choose_target(
            vec![
                outside_target("lib.go", "func:F", 1, 5),
                outside_target("lib.go", "func:G", 7, 9),
            ],
            "main.go",
            None,
        );
        assert_eq!(chosen, None);
        // The call's own file's header is not a target outside the diff
        // either (a file in the diff always has its own answers in the diff,
        // so this is a recursion into the caller).
        let chosen = choose_target(
            vec![outside_target("main.go", "header", 1, 3)],
            "main.go",
            None,
        );
        assert_eq!(chosen, None);
        assert_eq!(choose_target(Vec::new(), "main.go", None), None);
    }

    #[test]
    fn a_plain_call_outside_the_diff_is_an_outside_mark() {
        let site = |targets: Vec<Target>| Site {
            site: serpiff_lang::CallSite {
                line: 3,
                start: 1,
                end: 4,
            },
            caller: Some("func:Run".into()),
            targets,
        };
        let marks = build_marks(
            &[
                site(vec![outside_target("lib.go", "func:F", 1, 5)]),
                site(vec![target("a.go", "func:F")]),
            ],
            &HashMap::new(),
            "main.go",
        );
        assert_eq!(marks.len(), 2);
        assert!(marks[0].outside);
        assert!(!marks[1].outside);
    }

    #[test]
    fn changed_since_viewed_is_carried_over() {
        let marks = vec![resolved("a.go", "func:F")];
        let facts = facts(&[("a.go", "func:F", DeclStatus::Modified, true, true)]);
        let joined = join_marks(&marks, &facts);
        assert_eq!(joined.len(), 1);
        assert_eq!(joined[0].viewed, Some(true));
        assert_eq!(joined[0].changed_since_viewed, Some(true));
        assert_eq!((joined[0].line, joined[0].start, joined[0].end), (3, 1, 4));
    }

    #[test]
    fn the_json_has_the_documented_shape() {
        let marks = vec![resolved("a.go", "func:F")];
        let facts = facts(&[("a.go", "func:F", DeclStatus::Added, false, false)]);
        let value = serde_json::to_value(join_marks(&marks, &facts)).unwrap();
        assert_eq!(
            value,
            serde_json::json!([{
                "line": 3,
                "start": 1,
                "end": 4,
                "target": { "path": "a.go", "key": "func:F", "name": "func:F" },
                "kind": "changed",
                "status": "added",
                "viewed": false,
                "changed_since_viewed": false,
            }])
        );
    }

    fn member(path: &str, key: &str, start_line: u32, in_diff: bool) -> Target {
        Target {
            narrowed: true,
            in_diff,
            ..target_in(path, key, start_line, start_line + 1)
        }
    }

    fn set(entries: &[(&str, &str)]) -> Vec<(String, String)> {
        entries
            .iter()
            .map(|(p, k)| ((*p).to_string(), (*k).to_string()))
            .collect()
    }

    fn state(status: DeclStatus, viewed: bool, changed_since_viewed: bool) -> DeclFacts {
        DeclFacts {
            status,
            viewed,
            changed_since_viewed,
        }
    }

    #[test]
    fn only_the_implementations_in_the_diff_are_the_set() {
        let callee = member("shape.go", "type:Shape", 3, true);
        let found = vec![
            target_in("circle.go", "method:Circle.Area", 5, 7),
            Target {
                in_diff: false,
                ..target_in("square.go", "func:Square.Area", 5, 7)
            },
            // The same declaration twice (an overload set) counts once.
            target_in("circle.go", "method:Circle.Area", 5, 7),
        ];
        assert_eq!(
            through_interface(&callee, &found, "main.go", Some("func:Run")),
            // The callee (in the diff) is not in the set.
            Some(set(&[("circle.go", "method:Circle.Area")]))
        );
    }

    #[test]
    fn a_callee_outside_the_diff_and_other_interfaces_members_are_not_in_the_set() {
        let callee = member("shape.go", "type:Shape", 3, false);
        let found = vec![
            target_in("circle.go", "method:Circle.Area", 5, 7),
            // gopls also answers with the method of another interface that
            // includes this method: not an implementation.
            member("areaer.go", "type:Areaer", 3, true),
        ];
        assert_eq!(
            through_interface(&callee, &found, "main.go", None),
            Some(set(&[("circle.go", "method:Circle.Area")]))
        );
        // Only another interface's member answered: not through an interface.
        assert_eq!(
            through_interface(&callee, &found[1..], "main.go", None),
            None
        );
        // Implementations found, none in the diff: through an interface with
        // an empty set (`unchanged`), not the plain mark.
        let outside = vec![Target {
            in_diff: false,
            ..target_in("b.go", "method:B.Area", 1, 3)
        }];
        assert_eq!(
            through_interface(&callee, &outside, "main.go", None),
            Some(Vec::new())
        );
    }

    #[test]
    fn the_callee_and_the_caller_are_not_implementations() {
        let callee = member("shape.go", "type:Shape", 3, true);
        // A concrete call answered with itself (TypeScript, C#, Java; Python's
        // base): not through an interface.
        let itself = vec![callee.clone()];
        assert_eq!(through_interface(&callee, &itself, "main.go", None), None);
        // The declaration that holds the call (a decorator's own method).
        let own = vec![target_in("main.go", "func:Decorator.Area", 9, 12)];
        assert_eq!(
            through_interface(&callee, &own, "main.go", Some("func:Decorator.Area")),
            None
        );
        // Same key in another file is another declaration.
        assert!(
            through_interface(&callee, &own, "other.go", Some("func:Decorator.Area")).is_some()
        );
        // Nothing found.
        assert_eq!(through_interface(&callee, &[], "main.go", None), None);
        // An implementation outside the diff still makes it through an
        // interface (the set is empty then).
        let outside = vec![Target {
            in_diff: false,
            ..target_in("b.go", "func:B.Area", 1, 3)
        }];
        assert_eq!(
            through_interface(&callee, &outside, "main.go", None),
            Some(Vec::new())
        );
    }

    #[test]
    fn only_a_member_of_a_type_is_asked_about() {
        let site = |targets: Vec<Target>, caller: Option<&str>| Site {
            site: serpiff_lang::CallSite {
                line: 3,
                start: 1,
                end: 4,
            },
            caller: caller.map(str::to_string),
            targets,
        };
        let iface = member("shape.go", "type:Shape", 3, false);
        // An interface outside the diff is a candidate (the diff is not looked at).
        assert_eq!(
            site(vec![iface.clone()], None).interface_callee("main.go"),
            Some(iface.clone())
        );
        // A concrete method has its own unit: not narrowed.
        assert_eq!(
            site(vec![target("a.go", "func:S.Area")], None).interface_callee("main.go"),
            None
        );
        // Two unrelated answers are ambiguous, as for a plain mark.
        assert_eq!(
            site(
                vec![iface.clone(), member("b.go", "type:B", 3, false)],
                None
            )
            .interface_callee("main.go"),
            None
        );
        // A member of the type that holds the call is a recursion.
        let own = member("main.go", "type:Shape", 3, true);
        assert_eq!(
            site(vec![own], Some("type:Shape")).interface_callee("main.go"),
            None
        );
    }

    #[test]
    fn a_call_through_an_interface_is_one_mark_to_the_callee_with_the_set() {
        let site = Site {
            site: serpiff_lang::CallSite {
                line: 3,
                start: 1,
                end: 4,
            },
            caller: Some("func:Run".into()),
            // The interface's file is not in the diff.
            targets: vec![member("shape.go", "type:Shape", 3, false)],
        };
        let callee = site.interface_callee("main.go").unwrap();
        let found = vec![target_in("circle.go", "method:Circle.Area", 5, 7)];
        let with = HashMap::from([(callee.callee_key(), found)]);
        let marks = build_marks(std::slice::from_ref(&site), &with, "main.go");
        assert_eq!(marks.len(), 1);
        assert_eq!(
            (marks[0].path.as_str(), marks[0].key.as_str()),
            ("shape.go", "type:Shape")
        );
        assert_eq!(
            marks[0].implementations.as_deref(),
            // The interface itself is never in the set.
            Some(&set(&[("circle.go", "method:Circle.Area")]))
        );
        // No implementation: the plain mark, which for the interface's file
        // outside the diff is the `outside` one.
        let without = HashMap::from([(callee.callee_key(), Vec::new())]);
        let marks = build_marks(std::slice::from_ref(&site), &without, "main.go");
        assert_eq!(marks.len(), 1);
        assert!(marks[0].outside && marks[0].implementations.is_none());
        assert_eq!(
            build_marks(std::slice::from_ref(&site), &HashMap::new(), "main.go"),
            marks
        );
        // ... and with the interface in the diff, the interface's own state.
        let in_diff = Site {
            targets: vec![member("shape.go", "type:Shape", 3, true)],
            ..site
        };
        let marks = build_marks(std::slice::from_ref(&in_diff), &without, "main.go");
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].implementations, None);
        // Implementations found but none in the diff: an empty set, which
        // joins to `unchanged` even though the interface is in the diff.
        let unchanged = HashMap::from([(
            callee.callee_key(),
            vec![Target {
                in_diff: false,
                ..target_in("circle.go", "method:Circle.Area", 5, 7)
            }],
        )]);
        let marks = build_marks(&[in_diff], &unchanged, "main.go");
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].implementations.as_deref(), Some(&Vec::new()));
        assert!(!marks[0].outside);
        let facts = facts(&[("shape.go", "type:Shape", DeclStatus::Modified, false, false)]);
        let joined = join_marks(&marks, &facts);
        assert_eq!(joined.len(), 1);
        assert_eq!(joined[0].kind, MarkKind::Unchanged);
        assert_eq!(joined[0].status, None);
        assert_eq!(
            serde_json::to_value(&joined[0].implementations).unwrap(),
            serde_json::json!({ "changed": 0, "not_viewed": 0, "changed_since_viewed": 0 })
        );
        assert!(paths_to_read(&marks).is_empty());
    }

    fn listing_site(targets: Vec<Target>, caller: Option<&str>) -> Site {
        Site {
            site: serpiff_lang::CallSite {
                line: 3,
                start: 1,
                end: 4,
            },
            caller: caller.map(str::to_string),
            targets,
        }
    }

    fn requirement() -> Target {
        member("shape.swift", "protocol:Shape", 3, false)
    }

    fn square() -> Target {
        target_in("square.swift", "method:Square.area", 2, 4)
    }

    fn tri() -> Target {
        target_in("tri.swift", "method:Tri.area", 2, 4)
    }

    fn circle() -> Target {
        Target {
            in_diff: false,
            ..target_in("circle.swift", "method:Circle.area", 2, 4)
        }
    }

    fn marks_of(site: &Site) -> Vec<ResolvedMark> {
        build_marks(std::slice::from_ref(site), &HashMap::new(), "main.swift")
    }

    #[test]
    fn a_definition_listing_the_implementations_is_one_mark_to_the_requirement() {
        let site = listing_site(vec![requirement(), square(), tri(), circle()], None);
        let (callee, rest) = site.listed_implementations("main.swift").unwrap();
        assert_eq!(callee, requirement());
        assert_eq!(rest, vec![square(), tri(), circle()]);
        let marks = marks_of(&site);
        assert_eq!(marks.len(), 1);
        assert_eq!(
            (marks[0].path.as_str(), marks[0].key.as_str()),
            ("shape.swift", "protocol:Shape")
        );
        assert_eq!(
            marks[0].implementations.as_deref(),
            Some(&set(&[
                ("square.swift", "method:Square.area"),
                ("tri.swift", "method:Tri.area")
            ]))
        );
        // The ambiguous answers are not an `interface_callee` either.
        assert_eq!(site.interface_callee("main.swift"), None);
    }

    #[test]
    fn one_implementation_in_the_diff_is_still_the_set() {
        let one = Target {
            in_diff: false,
            ..tri()
        };
        let site = listing_site(vec![requirement(), square(), one, circle()], None);
        let marks = marks_of(&site);
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].key, "protocol:Shape");
        assert_eq!(
            marks[0].implementations.as_deref(),
            Some(&set(&[("square.swift", "method:Square.area")]))
        );
    }

    #[test]
    fn no_implementation_in_the_diff_is_an_empty_set() {
        let site = listing_site(vec![requirement(), circle()], None);
        let marks = marks_of(&site);
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].implementations.as_deref(), Some(&Vec::new()));
        let facts = facts(&[(
            "shape.swift",
            "protocol:Shape",
            DeclStatus::Modified,
            false,
            false,
        )]);
        let joined = join_marks(&marks, &facts);
        assert_eq!(joined.len(), 1);
        assert_eq!(joined[0].kind, MarkKind::Unchanged);
    }

    #[test]
    fn a_base_class_and_its_override_keep_the_plain_choice() {
        let base = Target {
            in_diff: false,
            ..target_in("animal.swift", "method:Animal.speak", 2, 4)
        };
        let dog = target_in("dog.swift", "method:Dog.speak", 2, 4);
        let site = listing_site(vec![base, dog], None);
        assert!(site.listed_implementations("main.swift").is_none());
        // `choose_target` picks the one in the diff, as before.
        let marks = marks_of(&site);
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].key, "method:Dog.speak");
        assert_eq!(marks[0].implementations, None);
    }

    #[test]
    fn a_default_implementation_in_an_extension_is_one_of_the_implementations() {
        // sourcekit-lsp: the extension's method has its own unit (not narrowed).
        let default = target_in("ext.swift", "method:Shape.area", 7, 10);
        let site = listing_site(vec![requirement(), default, square()], None);
        assert!(site.listed_implementations("main.swift").is_some());
        let marks = marks_of(&site);
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].key, "protocol:Shape");
        assert_eq!(
            marks[0].implementations.as_deref(),
            Some(&set(&[
                ("ext.swift", "method:Shape.area"),
                ("square.swift", "method:Square.area")
            ]))
        );
        // Not in the diff: not counted.
        let unchanged = Target {
            in_diff: false,
            ..target_in("ext.swift", "method:Shape.area", 7, 10)
        };
        let site = listing_site(vec![requirement(), unchanged, square()], None);
        assert_eq!(
            marks_of(&site)[0].implementations.as_deref(),
            Some(&set(&[("square.swift", "method:Square.area")]))
        );
    }

    #[test]
    fn two_members_keep_the_plain_choice() {
        let other = member("other.swift", "protocol:Other", 3, true);
        let site = listing_site(vec![requirement(), other, square()], None);
        assert!(site.listed_implementations("main.swift").is_none());
    }

    #[test]
    fn a_requirement_listed_twice_still_matches_after_dropping_duplicates() {
        let site = listing_site(vec![requirement(), requirement(), square()], None);
        let (callee, rest) = site.listed_implementations("main.swift").unwrap();
        assert_eq!(callee, requirement());
        assert_eq!(rest, vec![square()]);
    }

    #[test]
    fn the_nested_shape_of_a_type_and_its_init_is_not_a_listing() {
        let ty = target_in("counter.swift", "type:Counter", 1, 10);
        let init = member("counter.swift", "init:Counter", 3, true);
        let site = listing_site(vec![ty, init.clone()], None);
        assert!(site.listed_implementations("main.swift").is_none());
        let marks = marks_of(&site);
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].key, "init:Counter");
        assert_eq!(marks[0].implementations, None);
    }

    #[test]
    fn nothing_remaining_falls_to_the_plain_mark() {
        // The only other answer holds the call itself.
        let own = Target {
            in_diff: false,
            ..target_in("main.swift", "func:run", 1, 9)
        };
        let site = listing_site(vec![requirement(), own], Some("func:run"));
        assert!(site.listed_implementations("main.swift").is_some());
        // The requirement is outside the diff: no plain mark either.
        assert!(marks_of(&site).is_empty());
        let in_diff = Site {
            targets: vec![
                member("shape.swift", "protocol:Shape", 3, true),
                site.targets[1].clone(),
            ],
            ..site
        };
        let marks = marks_of(&in_diff);
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].key, "protocol:Shape");
        assert_eq!(marks[0].implementations, None);
    }

    #[test]
    fn a_recursive_requirement_is_not_a_listing() {
        let own = member("main.swift", "protocol:Shape", 3, true);
        let site = listing_site(vec![own, square()], Some("protocol:Shape"));
        assert!(site.listed_implementations("main.swift").is_none());
    }

    #[test]
    fn a_listing_site_does_not_ask_and_does_not_borrow_the_cache() {
        let site = listing_site(vec![requirement(), square(), tri()], None);
        // `interface_callee` is None here: the answers are ambiguous.
        assert_eq!(site.interface_callee("main.swift"), None);
        // A generic call to the same requirement answers it alone; it shares
        // the requirement's cache key with the listing but each uses its own.
        let generic = listing_site(vec![requirement()], None);
        assert_eq!(generic.interface_callee("main.swift"), Some(requirement()));
        assert!(generic.listed_implementations("main.swift").is_none());
        let cached = HashMap::from([(requirement().callee_key(), vec![circle()])]);
        let marks = build_marks(&[site, generic], &cached, "main.swift");
        assert_eq!(marks.len(), 2);
        assert_eq!(marks[0].implementations.as_deref().map(Vec::len), Some(2));
        assert_eq!(marks[1].implementations.as_deref(), Some(&Vec::new()));
    }

    #[test]
    fn the_callee_of_a_call_through_an_interface_does_not_contribute_its_path() {
        let plain = resolved("a.go", "func:F");
        let mut through = resolved("shape.go", "type:Shape");
        through.implementations = Some(Arc::new(set(&[("circle.go", "method:Circle.Area")])));
        assert_eq!(paths_to_read(&[plain, through]), vec!["a.go", "circle.go"]);
    }

    #[test]
    fn the_four_states_of_a_call_through_an_interface() {
        use DeclStatus::{Added, Modified, Unchanged};
        let sum = |members: &[DeclFacts]| {
            sum_up(members).map(|(status, viewed, changed_since_viewed, counts)| {
                (
                    status,
                    viewed,
                    changed_since_viewed,
                    (
                        counts.changed,
                        counts.not_viewed,
                        counts.changed_since_viewed,
                    ),
                )
            })
        };
        // Nothing counted: `None` (the `unchanged` mark). Unchanged ones are not counted.
        assert_eq!(sum(&[]), None);
        assert_eq!(sum(&[state(Unchanged, false, false)]), None);
        // One not Viewed: not Viewed.
        assert_eq!(
            sum(&[state(Modified, true, false), state(Modified, false, false)]),
            Some((Modified, false, false, (2, 1, 0)))
        );
        // A changed-since-Viewed one does not make it not Viewed, but a
        // not-Viewed one does even next to it.
        assert_eq!(
            sum(&[state(Modified, true, true), state(Added, false, false)]),
            Some((Modified, false, false, (2, 1, 1)))
        );
        // All Viewed or changed since Viewed, one of them changed.
        assert_eq!(
            sum(&[state(Modified, true, true), state(Modified, true, false)]),
            Some((Modified, true, true, (2, 0, 1)))
        );
        // All Viewed.
        assert_eq!(
            sum(&[
                state(Added, true, false),
                state(Added, true, false),
                state(Unchanged, false, false)
            ]),
            Some((Added, true, false, (2, 0, 0)))
        );
    }

    #[test]
    fn the_interface_is_not_counted_and_a_set_member_gone_is_skipped() {
        let mut mark = resolved("shape.go", "type:Shape");
        mark.implementations = Some(Arc::new(set(&[
            ("circle.go", "method:Circle.Area"),
            ("gone.go", "func:Gone"),
        ])));
        // The interface is added but no implementation changed: `unchanged`.
        let only_interface = facts(&[
            ("shape.go", "type:Shape", DeclStatus::Added, false, false),
            (
                "circle.go",
                "method:Circle.Area",
                DeclStatus::Unchanged,
                false,
                false,
            ),
        ]);
        let joined = join_marks(std::slice::from_ref(&mark), &only_interface);
        assert_eq!(joined.len(), 1);
        assert_eq!(joined[0].kind, MarkKind::Unchanged);
        assert_eq!(joined[0].status, None);
        // Only an implementation changed.
        let only_impl = facts(&[(
            "circle.go",
            "method:Circle.Area",
            DeclStatus::Modified,
            true,
            true,
        )]);
        let joined = join_marks(std::slice::from_ref(&mark), &only_impl);
        assert_eq!(joined.len(), 1);
        assert_eq!(joined[0].kind, MarkKind::Changed);
        assert_eq!(
            (joined[0].viewed, joined[0].changed_since_viewed),
            (Some(true), Some(true))
        );
        assert_eq!(joined[0].implementations.as_ref().unwrap().changed, 1);
    }

    #[test]
    fn a_set_whose_members_are_all_gone_drops_the_mark() {
        let mut mark = resolved("shape.go", "type:Shape");
        mark.implementations = Some(Arc::new(set(&[("gone.go", "func:Gone")])));
        assert!(join_marks(&[mark], &FactsByPath::new()).is_empty());
    }

    #[test]
    fn an_interface_outside_the_diff_with_no_changed_implementation_is_unchanged() {
        let site = Site {
            site: serpiff_lang::CallSite {
                line: 3,
                start: 1,
                end: 4,
            },
            caller: Some("func:Run".into()),
            targets: vec![member("shape.go", "type:Shape", 3, false)],
        };
        let callee = site.interface_callee("main.go").unwrap();
        let found = vec![outside_target("circle.go", "method:Circle.Area", 5, 7)];
        let with = HashMap::from([(callee.callee_key(), found)]);
        let marks = build_marks(&[site], &with, "main.go");
        assert_eq!(marks.len(), 1);
        // The interface's own declaration is outside the diff (#1477), but the
        // set still decides: nothing is read for the callee.
        assert!(marks[0].outside);
        assert_eq!(marks[0].implementations.as_deref(), Some(&Vec::new()));
        let joined = join_marks(&marks, &FactsByPath::new());
        assert_eq!(joined.len(), 1);
        assert_eq!(joined[0].kind, MarkKind::Unchanged);
        assert!(joined[0].target_outside);
        assert_eq!(
            serde_json::to_value(&joined[0].implementations).unwrap(),
            serde_json::json!({ "changed": 0, "not_viewed": 0, "changed_since_viewed": 0 })
        );
    }

    #[test]
    fn the_json_of_a_call_through_an_interface_has_implementations() {
        let mut mark = resolved("shape.go", "type:Shape");
        mark.implementations = Some(Arc::new(set(&[
            ("square.go", "method:Square.Area"),
            ("circle.go", "method:Circle.Area"),
        ])));
        let facts = facts(&[
            (
                "square.go",
                "method:Square.Area",
                DeclStatus::Added,
                true,
                false,
            ),
            (
                "circle.go",
                "method:Circle.Area",
                DeclStatus::Modified,
                false,
                false,
            ),
        ]);
        let value = serde_json::to_value(join_marks(&[mark], &facts)).unwrap();
        assert_eq!(
            value,
            serde_json::json!([{
                "line": 3,
                "start": 1,
                "end": 4,
                "target": { "path": "shape.go", "key": "type:Shape", "name": "type:Shape" },
                "kind": "changed",
                "status": "modified",
                "viewed": false,
                "changed_since_viewed": false,
                "implementations": { "changed": 2, "not_viewed": 1, "changed_since_viewed": 0 },
            }])
        );
    }

    #[test]
    fn the_reasons_of_an_unavailable_answer_are_snake_case_and_only_there() {
        use UnavailableReason::*;
        let reasons = [
            (Disabled, "disabled"),
            (Untrusted, "untrusted"),
            (Failed, "failed"),
            (NoRoom, "no_room"),
            (NoWorktree, "no_worktree"),
            (WorktreeDiffers, "worktree_differs"),
            (GaveUp, "gave_up"),
            (NotServed, "not_served"),
            (NoLanguage, "no_language"),
        ];
        for (reason, name) in reasons {
            let Json(response) = CallMarksResponse::unavailable("h".into(), reason);
            assert_eq!(
                serde_json::to_value(&response).unwrap(),
                serde_json::json!({
                    "state": "unavailable",
                    "head_sha": "h",
                    "marks": [],
                    "reason": name,
                })
            );
        }
        for state in ["pending", "ready"] {
            let Json(response) = if state == "ready" {
                CallMarksResponse::ready("h".into(), Vec::new())
            } else {
                CallMarksResponse::pending("h".into(), None)
            };
            let value = serde_json::to_value(&response).unwrap();
            assert!(value.get("reason").is_none());
            assert!(value.get("progress").is_none());
            assert_eq!(value["state"], state);
        }
        for (progress, json) in [
            (
                CallProgress::Preparing,
                serde_json::json!({"phase": "preparing"}),
            ),
            (
                CallProgress::Waiting { position: 3 },
                serde_json::json!({"phase": "waiting", "position": 3}),
            ),
            (
                CallProgress::Running { done: 8, total: 23 },
                serde_json::json!({"phase": "running", "done": 8, "total": 23}),
            ),
        ] {
            let Json(response) = CallMarksResponse::pending("h".into(), Some(progress));
            assert_eq!(serde_json::to_value(&response).unwrap()["progress"], json);
        }
    }
}
