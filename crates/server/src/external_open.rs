//! Opens that come from outside the CLI: the app receives a
//! `serpiff://open?url=<PR URL>` link (docs/design.md §37, from the Chrome
//! extension) and hands the raw string here. A link that names a GitHub pull
//! request goes down the same path as `POST /api/open-requests` (what
//! `serp session add <PR URL> --open` sends); anything else is queued as a
//! §32 failure so the app shows the dialog.

use serpiff_core::git::valid_segment;
use tokio::sync::mpsc::UnboundedReceiver;
use tokio_util::sync::CancellationToken;

use crate::open_requests::{
    DevelopPrRequest, OpenRequestBody, OpenSpec, WorktreeSpec, accept, accept_develop_pr,
};
use crate::state::{AppState, CliError, MAX_FIELD_BYTES, OpenMode, truncate_utf8};

/// What an open link asks for: a pull request of GitHub.com.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PrRef {
    pub(crate) owner: String,
    pub(crate) name: String,
    pub(crate) number: u64,
}

const MAX_PR_NUMBER: u64 = (1 << 53) - 1;

const MESSAGE: &str = "serpiff can only open GitHub pull request URLs";

/// The failure of a `mode` that is not `review` or `develop`, or is given
/// twice (docs/design.md §37 "Review と Develop のどちらで開くか").
const MODE_MESSAGE: &str = "serpiff://open accepts mode=review or mode=develop";

/// A valid open link.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Link {
    pr: PrRef,
    /// The decoded `url` value (what becomes `target`).
    target: String,
    mode: OpenMode,
}

/// [`parse_link`] without the rest, for tests.
#[cfg(test)]
fn parse_open_url(raw: &str) -> Option<PrRef> {
    parse_link(raw).ok().map(|link| link.pr)
}

/// Reads `serpiff://open?url=<percent-encoded PR URL>`. The scheme must be
/// `serpiff`, the host `open`, the query must have exactly one `url` (other
/// keys are ignored) and its value must be
/// `https://github.com/<owner>/<name>/pull/<n>` (a trailing `/`, a path below
/// the number such as `/files`, a query and a fragment are ignored). Gives the
/// [`Link`]: the PR, the decoded `url` value (what becomes `target`) and the
/// mode, the query `mode` (`review` when omitted, or `develop`; docs/design.md
/// §37). `Err` is the message of the §32 failure: [`MESSAGE`] for a link that
/// is not a PR URL (checked first), [`MODE_MESSAGE`] for a bad `mode`.
fn parse_link(raw: &str) -> Result<Link, &'static str> {
    let parsed = (|| {
        let rest = strip_prefix_ci(raw.trim(), "serpiff://")?;
        let rest = rest.split('#').next()?;
        let (head, query) = rest.split_once('?')?;
        // Chrome may normalize `serpiff://open?...` to `serpiff://open/?...`.
        if !head.eq_ignore_ascii_case("open") && !head.eq_ignore_ascii_case("open/") {
            return None;
        }
        let mut values = form_urlencoded::parse(query.as_bytes())
            .filter(|(key, _)| key == "url")
            .map(|(_, value)| value);
        let value = values.next()?;
        if values.next().is_some() {
            return None;
        }
        let pr = parse_pr_url(&value)?;
        Some((pr, value.into_owned(), query))
    })();
    let (pr, target, query) = parsed.ok_or(MESSAGE)?;
    let mut modes = form_urlencoded::parse(query.as_bytes())
        .filter(|(key, _)| key == "mode")
        .map(|(_, value)| value);
    let mode = match (modes.next().as_deref(), modes.next()) {
        (None, _) => OpenMode::Review,
        (Some("review"), None) => OpenMode::Review,
        (Some("develop"), None) => OpenMode::Develop,
        _ => return Err(MODE_MESSAGE),
    };
    Ok(Link { pr, target, mode })
}

fn strip_prefix_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let head = text.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix)
        .then(|| &text[prefix.len()..])
}

fn parse_pr_url(url: &str) -> Option<PrRef> {
    let rest = strip_prefix_ci(url, "https://github.com/")?;
    let rest = rest.split(['#', '?']).next()?;
    let mut parts = rest.split('/');
    let owner = parts.next()?;
    let name = parts.next()?;
    if parts.next()? != "pull" {
        return None;
    }
    let number = parts.next()?;
    if !valid_segment(owner) || !valid_segment(name) {
        return None;
    }
    if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    // Up to 2^53-1, like the extension (a JavaScript safe integer).
    let number: u64 = number
        .parse()
        .ok()
        .filter(|n| (1..=MAX_PR_NUMBER).contains(n))?;
    Some(PrRef {
        owner: owner.to_string(),
        name: name.to_string(),
        number,
    })
}

/// What `serp session add <PR URL> --open` sends for `pr`, typed as `target`.
fn request_body(pr: &PrRef, target: &str) -> OpenRequestBody {
    OpenRequestBody {
        target: truncate_utf8(target, MAX_FIELD_BYTES).to_string(),
        spec: OpenSpec::Pr {
            repo: Some(format!("{}/{}", pr.owner, pr.name)),
            number: pr.number,
        },
        create: true,
        worktree: WorktreeSpec::Default,
        cwd: None,
        mode: OpenMode::Review,
    }
}

/// What a Develop link asks for (a PR, opened in Develop; docs/design.md §37).
fn develop_request(pr: &PrRef, target: &str) -> DevelopPrRequest {
    DevelopPrRequest {
        target: truncate_utf8(target, MAX_FIELD_BYTES).to_string(),
        repo: format!("{}/{}", pr.owner, pr.name),
        number: pr.number,
    }
}

/// Runs one link: starts the open request, or queues the failure dialog.
/// A no-op for a state without the app's hooks (`serpiffd serve` never gets
/// here).
fn handle(state: &AppState, raw: &str) {
    let Some(requests) = state.open_session.clone() else {
        tracing::warn!(
            "an open link arrived but this is not running in the app: there is no window to open"
        );
        return;
    };
    match parse_link(raw) {
        // `target` is the link's `url` value as received.
        Ok(Link {
            pr,
            target,
            mode: OpenMode::Review,
        }) => {
            accept(state.clone(), &requests, request_body(&pr, &target));
        }
        Ok(Link {
            pr,
            target,
            mode: OpenMode::Develop,
        }) => {
            accept_develop_pr(state.clone(), &requests, develop_request(&pr, &target));
        }
        Err(message) => {
            tracing::info!("rejected an open link: {message}");
            if let Some(errors) = &state.cli_errors {
                errors.push(CliError {
                    target: truncate_utf8(raw, MAX_FIELD_BYTES).to_string(),
                    message: message.to_string(),
                });
            }
        }
    }
}

/// Reads `opens` until the server shuts down or the sender is dropped,
/// handing each link to [`handle`]. Called once the server listens, so links
/// that came earlier (held by the channel) are handled in order then.
pub(crate) fn spawn_consumer(
    state: AppState,
    mut opens: UnboundedReceiver<String>,
    shutdown: CancellationToken,
) {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown.cancelled() => return,
                next = opens.recv() => match next {
                    Some(raw) => handle(&state, &raw),
                    None => return,
                },
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(url: &str) -> String {
        let encoded: String = form_urlencoded::byte_serialize(url.as_bytes()).collect();
        format!("serpiff://open?url={encoded}")
    }

    fn pr(owner: &str, name: &str, number: u64) -> Option<PrRef> {
        Some(PrRef {
            owner: owner.to_string(),
            name: name.to_string(),
            number,
        })
    }

    #[test]
    fn accepts_a_pull_request_url() {
        for url in [
            "https://github.com/o/r/pull/12",
            "https://github.com/o/r/pull/12/",
            "https://github.com/o/r/pull/12/files",
            "https://github.com/o/r/pull/12/commits/abc123",
            "https://github.com/o/r/pull/12?diff=split",
            "https://github.com/o/r/pull/12#discussion_r1",
            "https://github.com/o/r/pull/12/files?w=1#diff-abc",
            "HTTPS://GitHub.com/o/r/pull/12",
        ] {
            assert_eq!(parse_open_url(&link(url)), pr("o", "r", 12), "{url}");
        }
    }

    #[test]
    fn accepts_names_with_dots_dashes_and_underscores() {
        assert_eq!(
            parse_open_url(&link("https://github.com/a-b/c_d.e/pull/1")),
            pr("a-b", "c_d.e", 1)
        );
    }

    #[test]
    fn accepts_the_forms_a_browser_may_hand_over() {
        let encoded = "https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F3";
        for raw in [
            format!("serpiff://open?url={encoded}"),
            format!("serpiff://open/?url={encoded}"),
            format!("SERPIFF://OPEN?url={encoded}"),
            format!("serpiff://open?url={encoded}#frag"),
            format!("serpiff://open?x=1&url={encoded}&y=2"),
            format!(" serpiff://open?url={encoded}\n"),
        ] {
            assert_eq!(parse_open_url(&raw), pr("o", "r", 3), "{raw}");
        }
    }

    #[test]
    fn rejects_other_schemes_and_hosts_of_the_link() {
        let encoded = "https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F3";
        for raw in [
            format!("http://open?url={encoded}"),
            format!("serpiff2://open?url={encoded}"),
            format!("serpiff://close?url={encoded}"),
            format!("serpiff://open/x?url={encoded}"),
            format!("serpiff://?url={encoded}"),
            format!("serpiff:open?url={encoded}"),
            "serpiff://open".to_string(),
            "serpiff://open?".to_string(),
            String::new(),
        ] {
            assert_eq!(parse_open_url(&raw), None, "{raw}");
        }
    }

    #[test]
    fn needs_exactly_one_url_key() {
        let a = "https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F3";
        let b = "https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F4";
        assert_eq!(parse_open_url("serpiff://open?other=1"), None);
        assert_eq!(
            parse_open_url(&format!("serpiff://open?url={a}&url={b}")),
            None
        );
        assert_eq!(
            parse_open_url(&format!("serpiff://open?url={a}&url={a}")),
            None
        );
    }

    #[test]
    fn rejects_urls_that_are_not_github_pull_requests() {
        for url in [
            "http://github.com/o/r/pull/12",
            "https://www.github.com/o/r/pull/12",
            "https://github.example.com/o/r/pull/12",
            "https://github.com.evil.test/o/r/pull/12",
            "https://evil.test/https://github.com/o/r/pull/12",
            "https://github.com@evil.test/o/r/pull/12",
            "https://github.com:8443/o/r/pull/12",
            "ftp://github.com/o/r/pull/12",
            "https://github.com/o/r/issues/12",
            "https://github.com/o/r/pulls",
            "https://github.com/o/r/pull/",
            "https://github.com/o/r/pull/0",
            "https://github.com/o/r/pull/-1",
            "https://github.com/o/r/pull/+1",
            "https://github.com/o/r/pull/1a",
            "https://github.com/o/r/pull/99999999999999999999999",
            "https://github.com//r/pull/12",
            "https://github.com/o//pull/12",
            "https://github.com/o/pull/12",
            "https://github.com/o/r/Pull/12",
            "https://github.com/o r/r/pull/12",
            "https://github.com/./r/pull/12",
            "https://github.com/o/../pull/12",
            "https://github.com/o/./pull/12",
            "https://github.com/o/r/pull/9007199254740992",
            "https://github.com/o/r/pull/000",
            "https://github.com/o/r%2Fx/pull/12",
            "https://github.com/",
            "github.com/o/r/pull/12",
            "",
        ] {
            assert_eq!(parse_open_url(&link(url)), None, "{url}");
        }
    }

    #[test]
    fn number_bounds_and_leading_zeros() {
        assert_eq!(
            parse_open_url(&link("https://github.com/o/r/pull/007")),
            pr("o", "r", 7)
        );
        assert_eq!(
            parse_open_url(&link("https://github.com/o/r/pull/9007199254740991")),
            pr("o", "r", (1 << 53) - 1)
        );
        assert_eq!(
            parse_open_url(&link("https://github.com/o/r/pull/9007199254740992")),
            None
        );
        assert_eq!(
            parse_open_url(&link("https://github.com/o/r/pull/000")),
            None
        );
    }

    #[test]
    fn a_plus_in_the_query_is_a_space() {
        assert_eq!(
            parse_open_url("serpiff://open?url=https://github.com/o/r/pull/3+x"),
            None
        );
        assert_eq!(
            parse_open_url("serpiff://open?url=https://github.com/o+p/r/pull/3"),
            None
        );
    }

    #[test]
    fn an_encoded_key_still_counts_as_url() {
        let a = "https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F3";
        assert_eq!(
            parse_open_url(&format!("serpiff://open?%75rl={a}")),
            pr("o", "r", 3)
        );
        assert_eq!(
            parse_open_url(&format!("serpiff://open?%75rl={a}&url={a}")),
            None
        );
    }

    #[test]
    fn a_url_that_is_not_encoded_still_reads_when_unambiguous() {
        assert_eq!(
            parse_open_url("serpiff://open?url=https://github.com/o/r/pull/5"),
            pr("o", "r", 5)
        );
    }

    fn mode_of(extra: &str) -> Result<OpenMode, &'static str> {
        let url = "https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F3";
        parse_link(&format!("serpiff://open?url={url}{extra}")).map(|link| link.mode)
    }

    #[test]
    fn mode_is_review_when_omitted_and_reads_review_and_develop() {
        assert_eq!(mode_of(""), Ok(OpenMode::Review));
        assert_eq!(mode_of("&mode=review"), Ok(OpenMode::Review));
        assert_eq!(mode_of("&mode=develop"), Ok(OpenMode::Develop));
        assert_eq!(mode_of("&x=1&mode=develop&y=2"), Ok(OpenMode::Develop));
        let raw = "serpiff://open?mode=develop&url=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F3";
        assert_eq!(parse_link(raw).unwrap().mode, OpenMode::Develop);
        // What the extension's D sends, after Chrome adds the `/` (§37).
        let raw = "serpiff://open/?url=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F3&mode=develop";
        let link = parse_link(raw).unwrap();
        assert_eq!(link.mode, OpenMode::Develop);
        assert_eq!(link.pr, pr("o", "r", 3).unwrap());
    }

    #[test]
    fn a_repeated_or_unknown_mode_is_the_mode_message() {
        for extra in [
            "&mode=review&mode=review",
            "&mode=develop&mode=develop",
            "&mode=review&mode=develop",
            "&mode=",
            "&mode=Develop",
            "&mode=other",
            "&mode=develop%20",
        ] {
            assert_eq!(mode_of(extra), Err(MODE_MESSAGE), "{extra}");
        }
    }

    #[test]
    fn a_bad_url_keeps_its_message_whatever_the_mode() {
        for raw in [
            "serpiff://open?url=https%3A%2F%2Fexample.com%2Fo%2Fr%2Fpull%2F3&mode=develop",
            "serpiff://open?url=https%3A%2F%2Fexample.com%2Fo%2Fr%2Fpull%2F3&mode=bad",
            "serpiff://open?mode=bad",
            "serpiff://open?mode=develop",
        ] {
            assert_eq!(parse_link(raw), Err(MESSAGE), "{raw}");
        }
    }

    #[test]
    fn the_develop_request_names_the_repo_and_number() {
        let request = develop_request(&pr("o", "r", 7).unwrap(), "https://github.com/o/r/pull/7");
        assert_eq!(request.repo, "o/r");
        assert_eq!(request.number, 7);
        assert_eq!(request.target, "https://github.com/o/r/pull/7");
    }

    #[test]
    fn the_request_is_what_session_add_open_sends() {
        let body = request_body(
            &pr("o", "r", 7).unwrap(),
            "https://github.com/o/r/pull/7/files",
        );
        assert_eq!(body.target, "https://github.com/o/r/pull/7/files");
        assert!(body.create);
        assert!(body.cwd.is_none());
        assert!(matches!(body.worktree, WorktreeSpec::Default));
        match body.spec {
            OpenSpec::Pr { repo, number } => {
                assert_eq!(repo.as_deref(), Some("o/r"));
                assert_eq!(number, 7);
            }
            other => panic!("not a PR spec: {other:?}"),
        }
    }
}
