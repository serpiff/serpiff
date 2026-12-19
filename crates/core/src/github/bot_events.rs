//! What a bot is woken for on GitHub (Issue #1350, docs/design.md §81, docs/github-api.md): the
//! viewer's own open pull requests across the registered repositories (a light search), and one
//! pull request's recent comments, reviews and line comments (a query of its own). The caller
//! decides what is an event; this module only reads.

use serde::Deserialize;

use super::{GraphqlResponse, graphql_at, malformed};
use crate::error::{Error, Result};

/// How many `repo:` terms one search carries (as docs/design.md §34's).
pub const OWN_PR_REPOS_PER_SEARCH: usize = 10;

/// One open pull request of the viewer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnPullRequest {
    /// The repository as it was searched (`owner`, `name`), whatever its case in GitHub's answer.
    pub owner: String,
    pub name: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub updated_at: String,
    pub head_sha: String,
    /// The state of the last commit's checks (`PENDING`, `SUCCESS`, ...); `None`: no checks.
    pub rollup: Option<String>,
}

/// [`own_open_pull_requests`]' result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnPullRequests {
    /// The token's user.
    pub viewer: String,
    pub items: Vec<OwnPullRequest>,
    /// The search matched more than it returned (cut at 50, or a row was unusable): the rows are
    /// not the whole set. Rows left out as `unmatched` are counted as returned.
    pub truncated: bool,
    /// `owner/name` of the rows whose repository is none of the ones searched (GitHub answers
    /// with the repository's current name, so a renamed or transferred repository shows up
    /// here): the rows are left out.
    pub unmatched: Vec<String>,
}

const OWN_PRS_QUERY: &str = "query($q:String!){ viewer{ login } search(query:$q, type: ISSUE, first: 50){ issueCount nodes{ ... on PullRequest { number title url updatedAt headRefOid repository{ name owner{ login } } commits(last:1){ nodes{ commit{ statusCheckRollup{ state } } } } } } } }";

#[derive(Debug, Deserialize)]
struct RawOwnSearch {
    #[serde(rename = "issueCount")]
    issue_count: u64,
    #[serde(default)]
    nodes: Vec<Option<RawOwnPr>>,
}

#[derive(Debug, Deserialize)]
struct RawOwnPr {
    number: Option<u64>,
    title: Option<String>,
    url: Option<String>,
    #[serde(rename = "updatedAt")]
    updated_at: Option<String>,
    #[serde(rename = "headRefOid")]
    head_ref_oid: Option<String>,
    repository: Option<RawRepo>,
    commits: Option<RawCommits>,
}

#[derive(Debug, Deserialize)]
struct RawRepo {
    name: String,
    owner: RawLogin,
}

#[derive(Debug, Deserialize)]
struct RawLogin {
    login: String,
}

#[derive(Debug, Deserialize)]
struct RawCommits {
    #[serde(default)]
    nodes: Vec<Option<RawCommitNode>>,
}

#[derive(Debug, Deserialize)]
struct RawCommitNode {
    commit: Option<RawCommit>,
}

#[derive(Debug, Deserialize)]
struct RawCommit {
    #[serde(rename = "statusCheckRollup")]
    status_check_rollup: Option<RawRollup>,
}

#[derive(Debug, Deserialize)]
struct RawRollup {
    state: Option<String>,
}

/// The search terms for `repos` (at most [`OWN_PR_REPOS_PER_SEARCH`]).
fn own_prs_search_query(repos: &[(String, String)]) -> String {
    let terms: Vec<String> = repos.iter().map(|(o, n)| format!("repo:{o}/{n}")).collect();
    format!(
        "{} is:open is:pr author:@me sort:updated-desc",
        terms.join(" ")
    )
}

fn parse_own_prs(
    response: &GraphqlResponse,
    repos: &[(String, String)],
) -> Result<OwnPullRequests> {
    if response.data.is_null() {
        return Err(Error::Github {
            status: 502,
            message: response
                .errors
                .first()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "malformed GraphQL response".to_string()),
        });
    }
    let viewer = response
        .data
        .pointer("/viewer/login")
        .and_then(|l| l.as_str())
        .filter(|l| !l.is_empty())
        .ok_or_else(|| malformed("no viewer"))?
        .to_string();
    let search: RawOwnSearch = serde_json::from_value(
        response
            .data
            .get("search")
            .cloned()
            .ok_or_else(|| malformed("no search"))?,
    )
    .map_err(|e| malformed(&e.to_string()))?;
    let mut items = Vec::new();
    let mut unmatched: Vec<String> = Vec::new();
    let mut unmatched_rows: u64 = 0;
    for node in search.nodes.into_iter().flatten() {
        let (Some(number), Some(updated_at), Some(head), Some(repository)) = (
            node.number,
            node.updated_at,
            node.head_ref_oid.filter(|s| !s.is_empty()),
            node.repository,
        ) else {
            continue;
        };
        // The repository as it was asked for, so that a case that differs does not make two.
        let Some((owner, name)) = repos.iter().find(|(o, n)| {
            o.eq_ignore_ascii_case(&repository.owner.login)
                && n.eq_ignore_ascii_case(&repository.name)
        }) else {
            unmatched_rows += 1;
            let found = format!("{}/{}", repository.owner.login, repository.name);
            if !unmatched.contains(&found) {
                unmatched.push(found);
            }
            continue;
        };
        let rollup = node
            .commits
            .and_then(|c| c.nodes.into_iter().flatten().next())
            .and_then(|n| n.commit)
            .and_then(|c| c.status_check_rollup)
            .and_then(|r| r.state);
        items.push(OwnPullRequest {
            owner: owner.clone(),
            name: name.clone(),
            number,
            title: node.title.unwrap_or_default(),
            url: node.url.unwrap_or_default(),
            updated_at,
            head_sha: head,
            rollup,
        });
    }
    // A row of a repository that was not searched (renamed) is accounted for: the others are whole.
    let truncated = (items.len() as u64) + unmatched_rows != search.issue_count;
    Ok(OwnPullRequests {
        viewer,
        items,
        truncated,
        unmatched,
    })
}

/// The viewer's open pull requests in `repos` (at most [`OWN_PR_REPOS_PER_SEARCH`] of them,
/// `(owner, name)`), newest updated first: one search, one point (docs/design.md §81).
pub async fn own_open_pull_requests(
    token: &str,
    repos: &[(String, String)],
) -> Result<OwnPullRequests> {
    own_open_pull_requests_at(super::DEFAULT_GRAPHQL_URL, token, repos).await
}

/// Same as [`own_open_pull_requests`], against `url` (a test server).
pub async fn own_open_pull_requests_at(
    url: &str,
    token: &str,
    repos: &[(String, String)],
) -> Result<OwnPullRequests> {
    if repos.is_empty() {
        return Ok(OwnPullRequests {
            viewer: String::new(),
            items: Vec::new(),
            truncated: false,
            unmatched: Vec::new(),
        });
    }
    let variables = serde_json::json!({ "q": own_prs_search_query(repos) });
    let response = graphql_at(url, token, OWN_PRS_QUERY, variables).await?;
    parse_own_prs(&response, repos)
}

/// What a piece of a pull request's activity is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActivityKind {
    /// A comment of the conversation.
    Comment,
    /// A review (its state, and perhaps a text).
    Review,
    /// A comment of a review thread, on a line of a file.
    ReviewComment,
}

/// One comment, review or line comment of a pull request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Activity {
    pub kind: ActivityKind,
    /// The node id: the same thing happening again has the same id.
    pub id: String,
    /// `createdAt`, or a review's `submittedAt`; RFC 3339.
    pub at: String,
    pub url: String,
    pub body: String,
    /// `None` for a deleted account.
    pub author: Option<String>,
    /// The author is a `Bot` (Copilot, CodeRabbit, ...).
    pub author_is_bot: bool,
    /// A review's `state` (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, ...).
    pub state: Option<String>,
    /// A line comment's file.
    pub path: Option<String>,
}

/// [`pull_request_activity`]' result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestActivity {
    pub title: String,
    pub url: String,
    pub items: Vec<Activity>,
}

const ACTIVITY_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ pullRequest(number:$number){ title url comments(last:30){ nodes{ id createdAt url body author{ login __typename } } } reviews(last:30){ nodes{ id submittedAt url body state author{ login __typename } } } reviewThreads(last:30){ nodes{ comments(last:10){ nodes{ id createdAt url body path author{ login __typename } } } } } } } }";

#[derive(Debug, Deserialize)]
struct RawActivityPr {
    title: Option<String>,
    url: Option<String>,
    comments: Option<RawNodes<RawComment>>,
    reviews: Option<RawNodes<RawComment>>,
    #[serde(rename = "reviewThreads")]
    review_threads: Option<RawNodes<RawThread>>,
}

#[derive(Debug, Deserialize)]
struct RawNodes<T> {
    #[serde(default = "Vec::new")]
    nodes: Vec<Option<T>>,
}

#[derive(Debug, Deserialize)]
struct RawThread {
    comments: Option<RawNodes<RawComment>>,
}

#[derive(Debug, Deserialize)]
struct RawComment {
    id: Option<String>,
    #[serde(rename = "createdAt")]
    created_at: Option<String>,
    #[serde(rename = "submittedAt")]
    submitted_at: Option<String>,
    url: Option<String>,
    body: Option<String>,
    state: Option<String>,
    path: Option<String>,
    author: Option<RawAuthor>,
}

#[derive(Debug, Deserialize)]
struct RawAuthor {
    login: Option<String>,
    #[serde(rename = "__typename")]
    typename: Option<String>,
}

fn activity_of(kind: ActivityKind, raw: RawComment) -> Option<Activity> {
    let at = raw.created_at.or(raw.submitted_at)?;
    Some(Activity {
        kind,
        id: raw.id.filter(|id| !id.is_empty())?,
        at,
        url: raw.url.unwrap_or_default(),
        body: raw.body.unwrap_or_default(),
        author_is_bot: raw
            .author
            .as_ref()
            .is_some_and(|a| a.typename.as_deref() == Some("Bot")),
        author: raw.author.and_then(|a| a.login),
        state: raw.state,
        path: raw.path,
    })
}

fn parse_activity(response: &GraphqlResponse) -> Result<PullRequestActivity> {
    if response.data.is_null() {
        return Err(Error::Github {
            status: 502,
            message: response
                .errors
                .first()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "malformed GraphQL response".to_string()),
        });
    }
    let pr = response
        .data
        .pointer("/repository/pullRequest")
        .filter(|v| !v.is_null())
        .ok_or_else(|| Error::Github {
            status: 404,
            message: "the pull request was not found".to_string(),
        })?;
    let raw: RawActivityPr =
        serde_json::from_value(pr.clone()).map_err(|e| malformed(&e.to_string()))?;
    let mut items = Vec::new();
    for c in raw.comments.into_iter().flat_map(|n| n.nodes).flatten() {
        items.extend(activity_of(ActivityKind::Comment, c));
    }
    for r in raw.reviews.into_iter().flat_map(|n| n.nodes).flatten() {
        items.extend(activity_of(ActivityKind::Review, r));
    }
    for t in raw
        .review_threads
        .into_iter()
        .flat_map(|n| n.nodes)
        .flatten()
    {
        for c in t.comments.into_iter().flat_map(|n| n.nodes).flatten() {
            items.extend(activity_of(ActivityKind::ReviewComment, c));
        }
    }
    Ok(PullRequestActivity {
        title: raw.title.unwrap_or_default(),
        url: raw.url.unwrap_or_default(),
        items,
    })
}

/// The last comments, reviews and line comments of a pull request (30 each, and the last 10 of
/// each of its last 30 threads): one query, one point (docs/design.md §81).
pub async fn pull_request_activity(
    token: &str,
    owner: &str,
    name: &str,
    number: u64,
) -> Result<PullRequestActivity> {
    pull_request_activity_at(super::DEFAULT_GRAPHQL_URL, token, owner, name, number).await
}

/// Same as [`pull_request_activity`], against `url` (a test server).
pub async fn pull_request_activity_at(
    url: &str,
    token: &str,
    owner: &str,
    name: &str,
    number: u64,
) -> Result<PullRequestActivity> {
    let variables = serde_json::json!({ "owner": owner, "name": name, "number": number });
    let response = graphql_at(url, token, ACTIVITY_QUERY, variables).await?;
    parse_activity(&response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn response(data: serde_json::Value) -> GraphqlResponse {
        serde_json::from_value(json!({ "data": data })).unwrap()
    }

    fn response_with_other_repo() -> GraphqlResponse {
        response(json!({
            "viewer": { "login": "noi" },
            "search": { "issueCount": 2, "nodes": [
                { "number": 5, "title": "A", "url": "u", "updatedAt": "2026-11-28T00:00:00Z",
                  "headRefOid": "a".repeat(40),
                  "repository": { "name": "serpiff", "owner": { "login": "noi" } } },
                { "number": 9, "title": "B", "url": "u", "updatedAt": "2026-11-28T00:00:00Z",
                  "headRefOid": "b".repeat(40),
                  "repository": { "name": "name", "owner": { "login": "old" } } }
            ] }
        }))
    }

    #[test]
    fn own_prs_are_read_with_their_checks_and_tied_to_the_searched_case() {
        let repos = vec![("Noi".to_string(), "Serpiff".to_string())];
        let r = response(json!({
            "viewer": { "login": "noi" },
            "search": { "issueCount": 3, "nodes": [
                { "number": 5, "title": "A", "url": "https://github.com/noi/serpiff/pull/5",
                  "updatedAt": "2026-11-28T00:00:00Z", "headRefOid": "a".repeat(40),
                  "repository": { "name": "serpiff", "owner": { "login": "noi" } },
                  "commits": { "nodes": [ { "commit": { "statusCheckRollup": { "state": "PENDING" } } } ] } },
                { "number": 6, "title": "B", "url": "u", "updatedAt": "2026-11-28T00:00:00Z",
                  "headRefOid": "b".repeat(40),
                  "repository": { "name": "serpiff", "owner": { "login": "noi" } },
                  "commits": { "nodes": [ { "commit": { "statusCheckRollup": null } } ] } },
                null
            ] }
        }));
        let found = parse_own_prs(&r, &repos).unwrap();
        assert_eq!(found.viewer, "noi");
        assert_eq!(found.items.len(), 2);
        assert_eq!(found.items[0].owner, "Noi");
        assert_eq!(found.items[0].rollup.as_deref(), Some("PENDING"));
        assert_eq!(found.items[1].rollup, None);
        // issueCount 3, 2 rows: not the whole set.
        assert!(found.truncated);
        assert!(found.unmatched.is_empty());
        // A row of another repository is accounted for, not missing.
        let mut other = response_with_other_repo();
        other.data["search"]["issueCount"] = json!(2);
        let found = parse_own_prs(&other, &repos).unwrap();
        assert_eq!(found.items.len(), 1);
        assert_eq!(found.unmatched, vec!["old/name".to_string()]);
        assert!(!found.truncated);
        // No viewer: nothing can be told from the owner's own words.
        assert!(
            parse_own_prs(
                &response(json!({ "search": { "issueCount": 0, "nodes": [] } })),
                &repos
            )
            .is_err()
        );
    }

    #[test]
    fn activity_is_read_with_authors_and_bots_and_skips_what_has_no_id_or_time() {
        let r = response(json!({ "repository": { "pullRequest": {
            "title": "T", "url": "U",
            "comments": { "nodes": [
                { "id": "C1", "createdAt": "2026-11-28T01:00:00Z", "url": "u1", "body": "hi",
                  "author": { "login": "alice", "__typename": "User" } },
                { "id": "C2", "createdAt": "2026-11-28T01:01:00Z", "url": "u2", "body": "x",
                  "author": null },
                { "createdAt": "2026-11-28T01:01:00Z" }
            ] },
            "reviews": { "nodes": [
                { "id": "R1", "submittedAt": "2026-11-28T02:00:00Z", "url": "ur", "body": "",
                  "state": "APPROVED", "author": { "login": "copilot", "__typename": "Bot" } },
                { "id": "R2", "submittedAt": null, "state": "PENDING", "body": "", "author": null }
            ] },
            "reviewThreads": { "nodes": [ { "comments": { "nodes": [
                { "id": "L1", "createdAt": "2026-11-28T03:00:00Z", "url": "ul", "body": "line",
                  "path": "src/a.rs", "author": { "login": "bob", "__typename": "User" } }
            ] } } ] }
        } } }));
        let a = parse_activity(&r).unwrap();
        assert_eq!((a.title.as_str(), a.url.as_str()), ("T", "U"));
        let ids: Vec<&str> = a.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids, vec!["C1", "C2", "R1", "L1"]);
        assert_eq!(a.items[1].author, None);
        assert!(a.items[2].author_is_bot);
        assert_eq!(a.items[2].state.as_deref(), Some("APPROVED"));
        assert_eq!(a.items[3].kind, ActivityKind::ReviewComment);
        assert_eq!(a.items[3].path.as_deref(), Some("src/a.rs"));
        // A pull request that is gone is a 404.
        let gone = parse_activity(&response(json!({ "repository": { "pullRequest": null } })));
        assert!(matches!(gone, Err(Error::Github { status: 404, .. })));
    }

    #[test]
    fn the_search_query_names_every_repo() {
        let q = own_prs_search_query(&[("a".into(), "b".into()), ("c".into(), "d".into())]);
        assert_eq!(
            q,
            "repo:a/b repo:c/d is:open is:pr author:@me sort:updated-desc"
        );
    }
}
