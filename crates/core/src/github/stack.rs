//! The stacked pull request a PR belongs to, every entry of it (docs/design.md
//! §74, docs/github-api.md §17): one GraphQL read. Unlike the `stack` of
//! [`MergeState`](super::MergeState) (only the open entries below the PR, for
//! the merge), this keeps merged and closed entries so the web can show the
//! whole stack. Same shape as the Details functions (`_at(url, …)` takes the
//! URL so tests can point it at a mock).

use serde::Serialize;

use super::{
    DEFAULT_GRAPHQL_URL, GraphqlResponse, bool_field, candidates_repo, graphql_at, malformed,
    str_field,
};
use crate::error::{Error, Result};

const STACK_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      stack { number size baseRefName entries(first:100) { totalCount nodes { position pullRequest { number title state isDraft headRefName } } } }
      stackEntry { position }
    }
  }
}";

/// The state of one entry: GitHub's `state` and `isDraft` folded into the four
/// the web draws (merged first, a closed draft is closed, draft only when open).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PrStackEntryState {
    Open,
    Draft,
    Closed,
    Merged,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PrStackEntry {
    pub position: u32,
    pub number: u64,
    pub title: String,
    pub state: PrStackEntryState,
    pub head_ref: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PrStack {
    /// The stack's number (not a PR's), for the stack page.
    pub number: u64,
    /// `https://github.com/{owner}/{repo}/stack/{number}`.
    pub url: String,
    /// The position of the PR asked about.
    pub position: u32,
    pub size: u32,
    pub base_ref: String,
    /// GitHub's `totalCount`; may exceed `entries.len()` (at most 100 are read,
    /// and entries whose PR is null are dropped).
    pub total: u32,
    /// By position, ascending.
    pub entries: Vec<PrStackEntry>,
}

fn entry_state(state: &str, is_draft: bool) -> Option<PrStackEntryState> {
    match state {
        "MERGED" => Some(PrStackEntryState::Merged),
        "CLOSED" => Some(PrStackEntryState::Closed),
        "OPEN" if is_draft => Some(PrStackEntryState::Draft),
        "OPEN" => Some(PrStackEntryState::Open),
        _ => None,
    }
}

fn u32_field(v: &serde_json::Value, key: &str) -> Option<u32> {
    v.get(key)
        .and_then(|x| x.as_u64())
        .and_then(|n| u32::try_from(n).ok())
}

/// Turns the response of [`STACK_QUERY`] into the stack, or `None` when the PR
/// is in none (`stack` or `stackEntry` null) and GitHub reported no errors; a
/// null there next to `errors` is a field-level failure, not "no stack", so it
/// is 502 with the first message. A missing PR is 404 and entirely-null `data`
/// is 502, like `parse_details_response`. Entries whose PR is null or
/// unreadable are dropped. Pure.
fn parse_stack_response(
    response: &GraphqlResponse,
    owner: &str,
    repo: &str,
) -> Result<Option<PrStack>> {
    let pr = &candidates_repo(response)?["pullRequest"];
    let (Some(stack), Some(entry)) = (
        pr.get("stack").filter(|v| !v.is_null()),
        pr.get("stackEntry").filter(|v| !v.is_null()),
    ) else {
        return match response.errors.first() {
            Some(e) => Err(Error::Github {
                status: 502,
                message: e.message.clone(),
            }),
            None => Ok(None),
        };
    };
    let number = stack
        .get("number")
        .and_then(|x| x.as_u64())
        .ok_or_else(|| malformed("missing stack.number"))?;
    let position =
        u32_field(entry, "position").ok_or_else(|| malformed("missing stackEntry.position"))?;
    let size = u32_field(stack, "size").ok_or_else(|| malformed("missing stack.size"))?;
    let base_ref = str_field(stack, "baseRefName").unwrap_or_default();
    let entries_node = stack.get("entries");
    let nodes = entries_node
        .and_then(|e| e.get("nodes"))
        .and_then(|n| n.as_array())
        .ok_or_else(|| malformed("missing stack.entries"))?;
    let mut entries: Vec<PrStackEntry> = nodes
        .iter()
        .filter_map(|node| {
            let pr = node.get("pullRequest").filter(|v| !v.is_null())?;
            Some(PrStackEntry {
                position: u32_field(node, "position")?,
                number: pr.get("number")?.as_u64()?,
                title: str_field(pr, "title")?,
                state: entry_state(&str_field(pr, "state")?, bool_field(pr, "isDraft"))?,
                head_ref: str_field(pr, "headRefName")?,
            })
        })
        .collect();
    entries.sort_by_key(|e| e.position);
    let total = entries_node
        .and_then(|e| u32_field(e, "totalCount"))
        .unwrap_or(entries.len() as u32);
    Ok(Some(PrStack {
        number,
        url: format!("https://github.com/{owner}/{repo}/stack/{number}"),
        position,
        size,
        base_ref,
        total,
        entries,
    }))
}

/// Reads the stack PR `number` of `owner/repo` is in, if any.
pub async fn pull_request_stack(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<Option<PrStack>> {
    pull_request_stack_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number).await
}

/// Same as [`pull_request_stack`], against `url`.
pub async fn pull_request_stack_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<Option<PrStack>> {
    let variables = serde_json::json!({ "owner": owner, "name": repo, "number": number });
    let response = graphql_at(url, token, STACK_QUERY, variables).await?;
    parse_stack_response(&response, owner, repo)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn gql(v: serde_json::Value) -> GraphqlResponse {
        serde_json::from_value(v).unwrap()
    }

    fn node(position: u32, number: u64, state: &str, draft: bool) -> serde_json::Value {
        json!({ "position": position, "pullRequest": {
            "number": number, "title": format!("t{number}"), "state": state,
            "isDraft": draft, "headRefName": format!("b{number}"),
        } })
    }

    fn body(stack: serde_json::Value, entry: serde_json::Value) -> GraphqlResponse {
        gql(json!({ "data": { "repository": { "pullRequest": {
            "stack": stack, "stackEntry": entry,
        } } } }))
    }

    fn parse(r: &GraphqlResponse) -> Option<PrStack> {
        parse_stack_response(r, "o", "r").unwrap()
    }

    #[test]
    fn states_are_folded_and_the_url_is_built() {
        let r = body(
            json!({ "number": 7, "size": 4, "baseRefName": "main", "entries": {
                "totalCount": 4,
                "nodes": [
                    node(1, 10, "MERGED", false),
                    node(2, 11, "CLOSED", true),
                    node(3, 12, "OPEN", true),
                    node(4, 13, "OPEN", false),
                ] } }),
            json!({ "position": 3 }),
        );
        let s = parse(&r).unwrap();
        assert_eq!(s.url, "https://github.com/o/r/stack/7");
        assert_eq!((s.number, s.position, s.size, s.total), (7, 3, 4, 4));
        assert_eq!(s.base_ref, "main");
        let states: Vec<_> = s.entries.iter().map(|e| e.state).collect();
        assert_eq!(
            states,
            [
                PrStackEntryState::Merged,
                PrStackEntryState::Closed,
                PrStackEntryState::Draft,
                PrStackEntryState::Open
            ]
        );
        assert_eq!(s.entries[0].head_ref, "b10");
        assert_eq!(s.entries[0].title, "t10");
    }

    #[test]
    fn a_merged_draft_is_merged() {
        let r = body(
            json!({ "number": 7, "size": 1, "baseRefName": "main", "entries": {
                "totalCount": 1, "nodes": [node(1, 10, "MERGED", true)] } }),
            json!({ "position": 1 }),
        );
        assert_eq!(
            parse(&r).unwrap().entries[0].state,
            PrStackEntryState::Merged
        );
    }

    #[test]
    fn null_pull_requests_are_dropped_and_total_is_the_count() {
        let r = body(
            json!({ "number": 7, "size": 30, "baseRefName": "main", "entries": {
                "totalCount": 30,
                "nodes": [
                    node(1, 10, "OPEN", false),
                    { "position": 2, "pullRequest": null },
                    node(3, 12, "OPEN", false),
                ] } }),
            json!({ "position": 1 }),
        );
        let s = parse(&r).unwrap();
        assert_eq!(s.entries.len(), 2);
        assert_eq!(s.total, 30);
        assert_eq!(s.size, 30);
    }

    #[test]
    fn entries_are_sorted_by_position() {
        let r = body(
            json!({ "number": 7, "size": 3, "baseRefName": "main", "entries": {
                "totalCount": 3,
                "nodes": [node(3, 12, "OPEN", false), node(1, 10, "OPEN", false), node(2, 11, "OPEN", false)] } }),
            json!({ "position": 2 }),
        );
        let numbers: Vec<_> = parse(&r)
            .unwrap()
            .entries
            .iter()
            .map(|e| e.number)
            .collect();
        assert_eq!(numbers, [10, 11, 12]);
    }

    #[test]
    fn not_in_a_stack_is_none() {
        assert_eq!(parse(&body(json!(null), json!(null))), None);
        let stack = json!({ "number": 7, "size": 1, "baseRefName": "main", "entries": {
            "totalCount": 0, "nodes": [] } });
        assert_eq!(parse(&body(stack, json!(null))), None);
    }

    #[test]
    fn a_missing_pull_request_is_404() {
        let r = gql(json!({ "data": { "repository": { "pullRequest": null } } }));
        let e = parse_stack_response(&r, "o", "r").unwrap_err();
        assert!(matches!(e, crate::error::Error::Github { status: 404, .. }));
    }

    fn errors() -> serde_json::Value {
        json!([{ "message": "API rate limit exceeded" }])
    }

    fn with_errors(mut r: GraphqlResponse) -> GraphqlResponse {
        r.errors = serde_json::from_value(errors()).unwrap();
        r
    }

    fn github_status(e: crate::error::Error) -> (u16, String) {
        match e {
            crate::error::Error::Github { status, message } => (status, message),
            other => panic!("not a GitHub error: {other:?}"),
        }
    }

    fn one_stack() -> serde_json::Value {
        json!({ "number": 7, "size": 1, "baseRefName": "main", "entries": {
            "totalCount": 1, "nodes": [node(1, 10, "OPEN", false)] } })
    }

    #[test]
    fn a_null_stack_or_entry_next_to_errors_is_502() {
        for r in [
            body(json!(null), json!(null)),
            body(json!(null), json!({ "position": 1 })),
            body(one_stack(), json!(null)),
        ] {
            let e = parse_stack_response(&with_errors(r), "o", "r").unwrap_err();
            assert_eq!(github_status(e), (502, "API rate limit exceeded".into()));
        }
    }

    #[test]
    fn errors_next_to_a_readable_stack_are_ignored() {
        let r = with_errors(body(one_stack(), json!({ "position": 1 })));
        assert_eq!(parse(&r).unwrap().number, 7);
    }

    #[test]
    fn null_data_with_errors_is_502() {
        let r = gql(json!({ "data": null, "errors": errors() }));
        let e = parse_stack_response(&r, "o", "r").unwrap_err();
        assert_eq!(github_status(e), (502, "API rate limit exceeded".into()));
    }

    #[test]
    fn a_missing_number_size_or_position_is_502() {
        let e = json!({ "position": 1 });
        for (stack, entry) in [
            (json!({ "size": 1, "entries": { "nodes": [] } }), e.clone()),
            (
                json!({ "number": 7, "entries": { "nodes": [] } }),
                e.clone(),
            ),
            (
                json!({ "number": 7, "size": 1, "entries": { "nodes": [] } }),
                json!({}),
            ),
        ] {
            let err = parse_stack_response(&body(stack, entry), "o", "r").unwrap_err();
            assert_eq!(github_status(err).0, 502);
        }
    }

    #[test]
    fn entries_that_are_not_an_array_are_502() {
        for entries in [
            json!(null),
            json!({ "totalCount": 1 }),
            json!({ "totalCount": 1, "nodes": null }),
        ] {
            let stack =
                json!({ "number": 7, "size": 1, "baseRefName": "main", "entries": entries });
            let err =
                parse_stack_response(&body(stack, json!({ "position": 1 })), "o", "r").unwrap_err();
            assert_eq!(github_status(err).0, 502);
        }
        let stack = json!({ "number": 7, "size": 1, "baseRefName": "main" });
        let err =
            parse_stack_response(&body(stack, json!({ "position": 1 })), "o", "r").unwrap_err();
        assert_eq!(github_status(err).0, 502);
    }

    #[test]
    fn an_unknown_state_is_dropped_and_a_missing_total_is_the_row_count() {
        let r = body(
            json!({ "number": 7, "size": 2, "baseRefName": "main", "entries": {
                "nodes": [node(1, 10, "OPEN", false), node(2, 11, "WEIRD", false)] } }),
            json!({ "position": 1 }),
        );
        let s = parse(&r).unwrap();
        assert_eq!(s.entries.len(), 1);
        assert_eq!(s.total, 1);
    }

    #[test]
    fn the_query_asks_for_what_the_parser_reads() {
        for part in [
            "entries(first:100)",
            "totalCount",
            "number title state isDraft headRefName",
            "number size baseRefName",
            "stackEntry { position }",
        ] {
            assert!(STACK_QUERY.contains(part), "{part}");
        }
    }
}
