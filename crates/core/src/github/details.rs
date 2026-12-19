//! The Details panel's Assignees, Labels and Milestone (docs/design.md §54,
//! docs/github-api.md §19): one GraphQL read, the writes (ids resolved in one
//! aliased query first) and the dialogs' candidates. Same shape as the
//! Reviewers functions in the parent module (`_at(url, …)` takes the URL so
//! tests can point it at a mock).

use serde::{Deserialize, Serialize};

use super::{
    DEFAULT_GRAPHQL_URL, GraphqlResponse, RawActor, candidates_repo, graphql_at, malformed,
    nodes_of, parse_merge_mutation_response, rank_labels, same_login,
};
use crate::error::{Error, Result};

/// What a write that needs a token scope can fail with: the token lacks the
/// scope (`project` for Projects, `notifications` for the subscription, §56),
/// or anything else.
#[derive(Debug)]
pub enum ScopeError {
    /// GitHub answered `INSUFFICIENT_SCOPES`. The server makes it a 403
    /// carrying the code of the write that was refused: `project_scope`
    /// (§55) or `notifications_scope` (§56).
    Scope,
    Other(Error),
}

impl From<Error> for ScopeError {
    fn from(e: Error) -> Self {
        ScopeError::Other(e)
    }
}

/// Whether any of the errors is `INSUFFICIENT_SCOPES`.
pub(super) fn has_scope_error(response: &GraphqlResponse) -> bool {
    response
        .errors
        .iter()
        .any(|e| e.kind.as_deref() == Some("INSUFFICIENT_SCOPES"))
}

/// An assignee, or a candidate for one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Assignee {
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    pub bot: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetailsLabel {
    pub name: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MilestoneState {
    Open,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DetailsMilestone {
    pub number: u64,
    pub title: String,
    pub state: MilestoneState,
    pub due_on: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IssueState {
    Open,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IssueStateReason {
    Completed,
    NotPlanned,
    Duplicate,
}

/// An Issue the pull request closes when it merges (§56 Development).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DevelopmentIssue {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: IssueState,
    pub state_reason: Option<IssueStateReason>,
    /// `owner/repo` of the Issue (may differ from the pull request's).
    pub repo: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Development {
    /// `owner/repo` of the pull request, as GitHub names it now (a rename or
    /// transfer shows here, unlike the local remote). The web compares it,
    /// case-insensitively, with each Issue's `repo`.
    pub repo: String,
    pub issues: Vec<DevelopmentIssue>,
    pub total_count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SubscriptionState {
    Subscribed,
    Unsubscribed,
    Ignored,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Subscription {
    pub state: SubscriptionState,
    pub viewer_can_subscribe: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Participant {
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Participants {
    pub users: Vec<Participant>,
    pub total_count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LockReason {
    OffTopic,
    TooHeated,
    Resolved,
    Spam,
}

impl LockReason {
    fn graphql(self) -> &'static str {
        match self {
            LockReason::OffTopic => "OFF_TOPIC",
            LockReason::TooHeated => "TOO_HEATED",
            LockReason::Resolved => "RESOLVED",
            LockReason::Spam => "SPAM",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Lock {
    pub locked: bool,
    pub reason: Option<LockReason>,
}

/// Details of a pull request as GitHub reports them (§54, §56).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Details {
    /// Sorted by login, ascending (case-insensitive).
    pub assignees: Vec<Assignee>,
    /// Sorted by name, ascending (case-insensitive).
    pub labels: Vec<DetailsLabel>,
    pub milestone: Option<DetailsMilestone>,
    pub viewer_can_edit: bool,
    /// Creating a label needs WRITE or more (§54 「編集の条件」).
    pub viewer_can_create_labels: bool,
    pub viewer_login: Option<String>,
    pub development: Development,
    pub subscription: Subscription,
    pub participants: Participants,
    pub lock: Lock,
}

#[derive(Debug, Deserialize)]
struct RawMilestone {
    number: Option<u64>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    state: String,
    #[serde(rename = "dueOn")]
    due_on: Option<String>,
}

fn milestone_of(raw: RawMilestone) -> Option<DetailsMilestone> {
    Some(DetailsMilestone {
        number: raw.number?,
        title: raw.title,
        state: if raw.state == "CLOSED" {
            MilestoneState::Closed
        } else {
            MilestoneState::Open
        },
        due_on: raw.due_on,
    })
}

/// `PullRequest.assignees` and `assignableUsers` are UserConnections, which
/// hold no Bots (`assignedActors` does, but serpiff doesn't use it), so `bot`
/// is always false; the field stays for the API's shape (§54).
fn assignee_of(a: RawActor) -> Option<Assignee> {
    Some(Assignee {
        login: a.login?,
        name: a.name.filter(|n| !n.is_empty()),
        avatar_url: a.avatar_url,
        bot: false,
    })
}

fn label_of(l: DetailsLabel) -> DetailsLabel {
    DetailsLabel {
        description: l.description.filter(|d| !d.is_empty()),
        ..l
    }
}

/// Whether the viewer may change Assignees / Labels / Milestone: write-ish
/// access. The pull request's state does not matter (§54: closed and merged
/// ones can be changed).
pub fn viewer_can_edit_details(permission: Option<&str>) -> bool {
    matches!(permission, Some("ADMIN" | "MAINTAIN" | "WRITE" | "TRIAGE"))
}

/// Whether the viewer may create labels in the repository: WRITE or more,
/// stricter than [`viewer_can_edit_details`] (§54, Issue #1066).
pub fn viewer_can_create_labels(permission: Option<&str>) -> bool {
    matches!(permission, Some("ADMIN" | "MAINTAIN" | "WRITE"))
}

fn sort_assignees(rows: &mut [Assignee]) {
    rows.sort_by_cached_key(|a| a.login.to_lowercase());
}

fn sort_labels(rows: &mut [DetailsLabel]) {
    rows.sort_by_cached_key(|l| l.name.to_lowercase());
}

const DETAILS_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    nameWithOwner
    viewerPermission
    pullRequest(number:$number){
      assignees(first:100){ nodes { login name avatarUrl } }
      labels(first:100){ nodes { name color description } }
      milestone { number title state dueOn }
      closingIssuesReferences(first:20){ totalCount nodes { number title url state stateReason repository { nameWithOwner } } }
      viewerSubscription
      viewerCanSubscribe
      participants(first:100){ totalCount nodes { login name avatarUrl } }
      locked
      activeLockReason
    }
  }
  viewer{ login }
}";

fn total_count(v: Option<&serde_json::Value>, fallback: usize) -> u64 {
    v.and_then(|c| c.get("totalCount"))
        .and_then(|n| n.as_u64())
        .unwrap_or(fallback as u64)
}

/// Unknown values follow the milestone's lead: an unknown Issue state is open,
/// an unknown state reason (`REOPENED`, or a future one) is none, an unknown
/// subscription is unsubscribed (the button then offers Subscribe), an unknown
/// lock reason is none (§56).
fn parse_development(repo: &serde_json::Value, pr: &serde_json::Value) -> Development {
    let refs = pr.get("closingIssuesReferences");
    let issues: Vec<DevelopmentIssue> = nodes_of::<serde_json::Value>(refs)
        .iter()
        .filter_map(|n| {
            let str_of = |k: &str| n.get(k).and_then(|v| v.as_str());
            Some(DevelopmentIssue {
                number: n.get("number")?.as_u64()?,
                title: str_of("title").unwrap_or_default().to_string(),
                url: str_of("url")?.to_string(),
                state: if str_of("state") == Some("CLOSED") {
                    IssueState::Closed
                } else {
                    IssueState::Open
                },
                state_reason: match str_of("stateReason") {
                    Some("COMPLETED") => Some(IssueStateReason::Completed),
                    Some("NOT_PLANNED") => Some(IssueStateReason::NotPlanned),
                    Some("DUPLICATE") => Some(IssueStateReason::Duplicate),
                    _ => None,
                },
                repo: n
                    .pointer("/repository/nameWithOwner")
                    .and_then(|v| v.as_str())?
                    .to_string(),
            })
        })
        .collect();
    Development {
        repo: repo
            .get("nameWithOwner")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        total_count: total_count(refs, issues.len()),
        issues,
    }
}

fn parse_subscription(pr: &serde_json::Value) -> Subscription {
    Subscription {
        state: match pr.get("viewerSubscription").and_then(|v| v.as_str()) {
            Some("SUBSCRIBED") => SubscriptionState::Subscribed,
            Some("IGNORED") => SubscriptionState::Ignored,
            _ => SubscriptionState::Unsubscribed,
        },
        viewer_can_subscribe: pr
            .get("viewerCanSubscribe")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    }
}

fn parse_participants(pr: &serde_json::Value) -> Participants {
    let raw = pr.get("participants");
    let users: Vec<Participant> = nodes_of::<RawActor>(raw)
        .into_iter()
        .filter_map(|a| {
            Some(Participant {
                login: a.login?,
                name: a.name.filter(|n| !n.is_empty()),
                avatar_url: a.avatar_url,
            })
        })
        .collect();
    Participants {
        total_count: total_count(raw, users.len()),
        users,
    }
}

fn parse_lock(pr: &serde_json::Value) -> Lock {
    Lock {
        locked: pr.get("locked").and_then(|v| v.as_bool()).unwrap_or(false),
        reason: match pr.get("activeLockReason").and_then(|v| v.as_str()) {
            Some("OFF_TOPIC") => Some(LockReason::OffTopic),
            Some("TOO_HEATED") => Some(LockReason::TooHeated),
            Some("RESOLVED") => Some(LockReason::Resolved),
            Some("SPAM") => Some(LockReason::Spam),
            _ => None,
        },
    }
}

/// The four §56 fields fall back to defaults when GitHub leaves them out, so a
/// field-level error that nulls some of them does not take the whole list
/// down.
fn parse_details_response(response: &GraphqlResponse) -> Result<Details> {
    let repo = candidates_repo(response)?;
    let pr = &repo["pullRequest"];
    let mut assignees: Vec<Assignee> = nodes_of::<RawActor>(pr.get("assignees"))
        .into_iter()
        .filter_map(assignee_of)
        .collect();
    sort_assignees(&mut assignees);
    let mut labels: Vec<DetailsLabel> = nodes_of::<DetailsLabel>(pr.get("labels"))
        .into_iter()
        .map(label_of)
        .collect();
    sort_labels(&mut labels);
    let milestone = pr
        .get("milestone")
        .filter(|v| !v.is_null())
        .and_then(|m| serde_json::from_value::<RawMilestone>(m.clone()).ok())
        .and_then(milestone_of);
    Ok(Details {
        assignees,
        labels,
        milestone,
        viewer_can_edit: viewer_can_edit_details(
            repo.get("viewerPermission").and_then(|v| v.as_str()),
        ),
        viewer_can_create_labels: viewer_can_create_labels(
            repo.get("viewerPermission").and_then(|v| v.as_str()),
        ),
        viewer_login: response
            .data
            .pointer("/viewer/login")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        development: parse_development(repo, pr),
        subscription: parse_subscription(pr),
        participants: parse_participants(pr),
        lock: parse_lock(pr),
    })
}

/// Reads Assignees, Labels and Milestone of PR `number` of `owner/repo` in
/// one GraphQL request.
pub async fn pull_request_details(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<Details> {
    pull_request_details_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number).await
}

/// Same as [`pull_request_details`], against `url`.
pub async fn pull_request_details_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<Details> {
    let variables = serde_json::json!({ "owner": owner, "name": repo, "number": number });
    let response = graphql_at(url, token, DETAILS_QUERY, variables).await?;
    parse_details_response(&response)
}

// ---- writes ----

/// What [`resolve_ids`] looks up. Names are passed as GraphQL variables, never
/// spliced into the query text.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct Wanted<'a> {
    logins: &'a [String],
    labels: &'a [String],
    milestone: Option<u64>,
    /// Also read `repository { id }` (for `createLabel`).
    repository_id: bool,
    /// Labels to attach if they exist, looked up like `labels` but with no
    /// error when they don't (§54: the names `create` is about to make).
    existing: &'a [String],
}

#[derive(Debug, Default, PartialEq, Eq)]
struct ResolvedIds {
    pr_id: String,
    user_ids: Vec<String>,
    label_ids: Vec<String>,
    milestone_id: Option<String>,
    repository_id: Option<String>,
    /// For each of `Wanted.existing`, the id of the label, if there is one.
    existing_ids: Vec<Option<String>>,
}

/// The query and variables that turn the names into node ids in one request:
/// `u0: user(login:$u0){id}`, `repository{ pullRequest{id} l0: label(name:$l0){id}
/// m: milestone(number:$m){id} }`. Pure.
fn build_resolve_request(
    owner: &str,
    repo: &str,
    number: u64,
    wanted: &Wanted<'_>,
) -> (String, serde_json::Value) {
    let mut decls = String::from("$owner:String!,$name:String!,$number:Int!");
    let mut users = String::new();
    let mut inner = String::new();
    let mut variables = serde_json::json!({ "owner": owner, "name": repo, "number": number });
    for (i, login) in wanted.logins.iter().enumerate() {
        decls.push_str(&format!(",$u{i}:String!"));
        users.push_str(&format!("u{i}: user(login:$u{i}){{ id }}\n"));
        variables[format!("u{i}")] = login.as_str().into();
    }
    for (i, name) in wanted.labels.iter().enumerate() {
        decls.push_str(&format!(",$l{i}:String!"));
        inner.push_str(&format!("l{i}: label(name:$l{i}){{ id }}\n"));
        variables[format!("l{i}")] = name.as_str().into();
    }
    for (i, name) in wanted.existing.iter().enumerate() {
        decls.push_str(&format!(",$e{i}:String!"));
        inner.push_str(&format!("e{i}: label(name:$e{i}){{ id }}\n"));
        variables[format!("e{i}")] = name.as_str().into();
    }
    if let Some(m) = wanted.milestone {
        decls.push_str(",$m:Int!");
        inner.push_str("m: milestone(number:$m){ id }\n");
        variables["m"] = m.into();
    }
    if wanted.repository_id {
        inner.push_str("id\n");
    }
    let query = format!(
        "query({decls}){{\n{users}repository(owner:$owner,name:$name){{\npullRequest(number:$number){{ id }}\n{inner}}}\n}}"
    );
    (query, variables)
}

fn not_found(kind: &str, what: &str) -> Error {
    Error::Github {
        status: 422,
        message: format!("{kind} not found: {what}"),
    }
}

/// Reads the ids out of the response of [`build_resolve_request`]. A name that
/// did not resolve is a 422 (never silently dropped). Pure.
fn parse_resolve_response(response: &GraphqlResponse, wanted: &Wanted<'_>) -> Result<ResolvedIds> {
    let repo = candidates_repo(response)?;
    let id_of = |v: Option<&serde_json::Value>| {
        v.and_then(|n| n.get("id"))
            .and_then(|i| i.as_str())
            .map(str::to_string)
    };
    // An alias that came back null: GitHub's own message when the error on it
    // is anything but NOT_FOUND (a permission problem, say), else "not found".
    // `path` is compared whole: `["u0"]`, `["repository", "l0"]`, `["repository", "m"]`.
    let unresolved = |path: &[&str], kind: &str, what: &str| {
        let err = response.errors.iter().find(|e| e.path == path);
        match err {
            Some(e) if e.kind.as_deref() != Some("NOT_FOUND") => Error::Github {
                status: 422,
                message: e.message.clone(),
            },
            _ => not_found(kind, what),
        }
    };
    let mut out = ResolvedIds {
        pr_id: id_of(repo.get("pullRequest")).ok_or_else(|| malformed("missing pullRequest.id"))?,
        ..Default::default()
    };
    for (i, login) in wanted.logins.iter().enumerate() {
        let alias = format!("u{i}");
        out.user_ids.push(
            id_of(response.data.get(&alias))
                .ok_or_else(|| unresolved(&[alias.as_str()], "user", login))?,
        );
    }
    for (i, name) in wanted.labels.iter().enumerate() {
        let alias = format!("l{i}");
        out.label_ids.push(
            id_of(repo.get(&alias))
                .ok_or_else(|| unresolved(&["repository", alias.as_str()], "label", name))?,
        );
    }
    for i in 0..wanted.existing.len() {
        out.existing_ids.push(id_of(repo.get(format!("e{i}"))));
    }
    if let Some(m) = wanted.milestone {
        out.milestone_id = Some(
            id_of(repo.get("m"))
                .ok_or_else(|| unresolved(&["repository", "m"], "milestone", &format!("#{m}")))?,
        );
    }
    if wanted.repository_id {
        out.repository_id =
            Some(id_of(Some(repo)).ok_or_else(|| malformed("missing repository.id"))?);
    }
    Ok(out)
}

/// The node id of the pull request (for `addProjectV2ItemById`, §55).
pub(super) async fn pull_request_node_id(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<String> {
    let ids = resolve_ids(url, token, owner, repo, number, &Wanted::default()).await?;
    Ok(ids.pr_id)
}

async fn resolve_ids(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    wanted: &Wanted<'_>,
) -> Result<ResolvedIds> {
    let (query, variables) = build_resolve_request(owner, repo, number, wanted);
    let response = graphql_at(url, token, &query, variables).await?;
    parse_resolve_response(&response, wanted)
}

const ADD_ASSIGNEES: &str = "
mutation($input: AddAssigneesToAssignableInput!){ addAssigneesToAssignable(input:$input){ clientMutationId } }";
const REMOVE_ASSIGNEES: &str = "
mutation($input: RemoveAssigneesFromAssignableInput!){ removeAssigneesFromAssignable(input:$input){ clientMutationId } }";
const ADD_LABELS: &str = "
mutation($input: AddLabelsToLabelableInput!){ addLabelsToLabelable(input:$input){ clientMutationId } }";
const REMOVE_LABELS: &str = "
mutation($input: RemoveLabelsFromLabelableInput!){ removeLabelsFromLabelable(input:$input){ clientMutationId } }";
const SET_MILESTONE: &str = "
mutation($input: UpdatePullRequestInput!){ updatePullRequest(input:$input){ pullRequest { id } } }";

/// Adds (`add`) or removes `logins` as assignees. GitHub silently ignores
/// people who can't be assigned, so callers compare with [`assignees_not_added`].
/// An unknown login is a 422.
pub async fn change_assignees_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    logins: &[String],
    add: bool,
) -> Result<()> {
    let wanted = Wanted {
        logins,
        ..Default::default()
    };
    let ids = resolve_ids(url, token, owner, repo, number, &wanted).await?;
    let (query, field) = if add {
        (ADD_ASSIGNEES, "addAssigneesToAssignable")
    } else {
        (REMOVE_ASSIGNEES, "removeAssigneesFromAssignable")
    };
    let input = serde_json::json!({ "assignableId": ids.pr_id, "assigneeIds": ids.user_ids });
    let response = graphql_at(url, token, query, serde_json::json!({ "input": input })).await?;
    parse_merge_mutation_response(&response, field).map(|_| ())
}

/// A label to create before it is added (§54 「ラベルを作る」). `color` is a
/// 6-digit hex without `#`; GitHub judges it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewLabel {
    pub name: String,
    pub color: String,
}

const CREATE_LABEL: &str = "
mutation($input: CreateLabelInput!){ createLabel(input:$input){ label { id } } }";

/// The id of the label `createLabel` made, or its error as a 422. Pure.
fn parse_create_label_response(response: &GraphqlResponse) -> Result<String> {
    if let Some(id) = response
        .data
        .pointer("/createLabel/label/id")
        .and_then(|v| v.as_str())
    {
        return Ok(id.to_string());
    }
    // GitHub may answer `createLabel: { label: null }` next to the error, which
    // `parse_merge_mutation_response` would take for done: any error is the 422.
    match response.errors.first() {
        Some(first) => Err(Error::Github {
            status: 422,
            message: first.message.clone(),
        }),
        None => Err(malformed("missing createLabel.label.id")),
    }
}

/// Adds the labels named `names` and makes `create` first, one by one (§54
/// 「ラベルを作る」): `names` are resolved before anything is made (an unknown
/// one is a 422 and nothing is created), then every id goes into one
/// `addLabelsToLabelable`. A `create` name that the same query finds (made by
/// an earlier, part-way run) is attached as it is, not made again. A failure part-way leaves the labels already made
/// in place.
pub async fn add_labels_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    names: &[String],
    create: &[NewLabel],
) -> Result<()> {
    let create_names: Vec<String> = create.iter().map(|l| l.name.clone()).collect();
    let wanted = Wanted {
        labels: names,
        repository_id: !create.is_empty(),
        existing: &create_names,
        ..Default::default()
    };
    let mut ids = resolve_ids(url, token, owner, repo, number, &wanted).await?;
    if let Some(repository_id) = ids.repository_id.take() {
        for (label, found) in create.iter().zip(std::mem::take(&mut ids.existing_ids)) {
            if let Some(id) = found {
                ids.label_ids.push(id);
                continue;
            }
            let input = serde_json::json!({
                "repositoryId": repository_id,
                "name": label.name,
                "color": label.color,
            });
            let response = graphql_at(
                url,
                token,
                CREATE_LABEL,
                serde_json::json!({ "input": input }),
            )
            .await?;
            ids.label_ids.push(parse_create_label_response(&response)?);
        }
    }
    send_label_ids(url, token, &ids, ADD_LABELS, "addLabelsToLabelable").await
}

/// Removes the labels named `names`. An unknown name is a 422.
pub async fn remove_labels_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    names: &[String],
) -> Result<()> {
    let wanted = Wanted {
        labels: names,
        ..Default::default()
    };
    let ids = resolve_ids(url, token, owner, repo, number, &wanted).await?;
    send_label_ids(url, token, &ids, REMOVE_LABELS, "removeLabelsFromLabelable").await
}

async fn send_label_ids(
    url: &str,
    token: &str,
    ids: &ResolvedIds,
    query: &str,
    field: &str,
) -> Result<()> {
    let input = serde_json::json!({ "labelableId": ids.pr_id, "labelIds": ids.label_ids });
    let response = graphql_at(url, token, query, serde_json::json!({ "input": input })).await?;
    parse_merge_mutation_response(&response, field).map(|_| ())
}

/// Sets the milestone to number `milestone`, or clears it (`None`). An unknown
/// number is a 422.
pub async fn set_milestone_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    milestone: Option<u64>,
) -> Result<()> {
    let wanted = Wanted {
        milestone,
        ..Default::default()
    };
    let ids = resolve_ids(url, token, owner, repo, number, &wanted).await?;
    let input = serde_json::json!({ "pullRequestId": ids.pr_id, "milestoneId": ids.milestone_id });
    let response = graphql_at(
        url,
        token,
        SET_MILESTONE,
        serde_json::json!({ "input": input }),
    )
    .await?;
    parse_merge_mutation_response(&response, "updatePullRequest").map(|_| ())
}

const UPDATE_SUBSCRIPTION: &str = "
mutation($input: UpdateSubscriptionInput!){ updateSubscription(input:$input){ clientMutationId } }";
const LOCK_LOCKABLE: &str = "
mutation($input: LockLockableInput!){ lockLockable(input:$input){ clientMutationId } }";
const UNLOCK_LOCKABLE: &str = "
mutation($input: UnlockLockableInput!){ unlockLockable(input:$input){ clientMutationId } }";

/// The answer of a mutation that needs a token scope: a non-null `data.<field>`
/// is done; otherwise `INSUFFICIENT_SCOPES` is [`ScopeError::Scope`] and
/// anything else the first error as a 422. Pure.
fn parse_scoped_mutation_response(
    response: &GraphqlResponse,
    field: &str,
) -> std::result::Result<(), ScopeError> {
    if response.data.get(field).is_some_and(|v| !v.is_null()) {
        return Ok(());
    }
    if has_scope_error(response) {
        return Err(ScopeError::Scope);
    }
    parse_merge_mutation_response(response, field)
        .map(|_| ())
        .map_err(ScopeError::Other)
}

/// Sets the viewer's subscription to the pull request (§56). Needs the
/// `notifications` scope: without it the answer is [`ScopeError::Scope`].
pub async fn update_subscription_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    subscribe: bool,
) -> std::result::Result<(), ScopeError> {
    let id = pull_request_node_id(url, token, owner, repo, number).await?;
    let state = if subscribe {
        "SUBSCRIBED"
    } else {
        "UNSUBSCRIBED"
    };
    let input = serde_json::json!({ "subscribableId": id, "state": state });
    let response = graphql_at(
        url,
        token,
        UPDATE_SUBSCRIPTION,
        serde_json::json!({ "input": input }),
    )
    .await?;
    parse_scoped_mutation_response(&response, "updateSubscription")
}

/// Locks the conversation (with `reason`, if any) or unlocks it (§56).
pub async fn set_lock_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    locked: bool,
    reason: Option<LockReason>,
) -> Result<()> {
    let id = pull_request_node_id(url, token, owner, repo, number).await?;
    let (query, field, input) = if locked {
        let mut input = serde_json::json!({ "lockableId": id });
        if let Some(r) = reason {
            input["lockReason"] = r.graphql().into();
        }
        (LOCK_LOCKABLE, "lockLockable", input)
    } else {
        (
            UNLOCK_LOCKABLE,
            "unlockLockable",
            serde_json::json!({ "lockableId": id }),
        )
    };
    let response = graphql_at(url, token, query, serde_json::json!({ "input": input })).await?;
    parse_merge_mutation_response(&response, field).map(|_| ())
}

/// Of the `logins` that were sent, the ones that are not among `assignees` —
/// what GitHub silently dropped. In the order asked; logins compare
/// case-insensitively like [`crate::github::not_added`]. Pure.
pub fn assignees_not_added(logins: &[String], assignees: &[Assignee]) -> Vec<String> {
    logins
        .iter()
        .filter(|l| !assignees.iter().any(|a| same_login(&a.login, l)))
        .cloned()
        .collect()
}

// ---- candidates ----

/// The most assignee / label / search-milestone candidates (§54).
pub const MAX_ASSIGNEE_CANDIDATES: usize = 20;
pub const MAX_MILESTONE_SEARCH_CANDIDATES: usize = 20;

/// Assignee candidates (§54): the people already assigned are dropped; with an
/// empty query the viewer comes first (added even when `assignableUsers` did
/// not list them, since it is capped at 20 — GitHub ignores a viewer who can't
/// be assigned and the web shows `not_added`). Capped at
/// [`MAX_ASSIGNEE_CANDIDATES`]. Pure.
pub fn filter_assignee_candidates(
    users: Vec<Assignee>,
    viewer: Option<Assignee>,
    assigned: &[String],
    query_is_empty: bool,
) -> Vec<Assignee> {
    let mut out: Vec<Assignee> = Vec::new();
    let mut push = |a: Assignee| {
        if !assigned.iter().any(|l| same_login(l, &a.login))
            && !out.iter().any(|o| same_login(&o.login, &a.login))
        {
            out.push(a);
        }
    };
    if query_is_empty && let Some(v) = viewer {
        push(v);
    }
    for u in users {
        push(u);
    }
    out.truncate(MAX_ASSIGNEE_CANDIDATES);
    out
}

/// Label candidates: the ones already on the pull request are dropped
/// (case-insensitively). The order of `labels` is kept (ranking is
/// [`rank_labels`], done before this). Pure.
pub fn filter_label_candidates(
    labels: Vec<DetailsLabel>,
    attached: &[String],
) -> Vec<DetailsLabel> {
    labels
        .into_iter()
        .filter(|l| {
            let name = l.name.to_lowercase();
            !attached.iter().any(|a| a.to_lowercase() == name)
        })
        .collect()
}

/// Milestone candidates: the current one is dropped. With an empty query only
/// open ones are kept, ordered by due date ascending, those without a due date
/// last, then by title (case-insensitive), then number (the query asks GitHub
/// for `DUE_DATE DESC` only so that the dated ones are fetched first: ASC puts
/// undated ones first and a repo with over 100 open milestones would lose the
/// dated ones). A search lists open ones first in that same order, then closed
/// ones by due date descending (most recent first), undated last, then title,
/// then number; it is cut to [`MAX_MILESTONE_SEARCH_CANDIDATES`] after sorting,
/// so open ones survive any number of closed matches. Pure.
pub fn filter_milestone_candidates(
    mut milestones: Vec<DetailsMilestone>,
    current: Option<u64>,
    query_is_empty: bool,
) -> Vec<DetailsMilestone> {
    milestones.retain(|m| Some(m.number) != current);
    if query_is_empty {
        milestones.retain(|m| m.state == MilestoneState::Open);
    }
    milestones.sort_by(|a, b| {
        let open = |m: &DetailsMilestone| m.state == MilestoneState::Open;
        let by_due = |x: &DetailsMilestone, y: &DetailsMilestone| match (&x.due_on, &y.due_on) {
            (Some(p), Some(q)) if open(x) => p.cmp(q),
            (Some(p), Some(q)) => q.cmp(p),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => std::cmp::Ordering::Equal,
        };
        (!open(a))
            .cmp(&!open(b))
            .then_with(|| by_due(a, b))
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
            .then_with(|| a.number.cmp(&b.number))
    });
    if !query_is_empty {
        milestones.truncate(MAX_MILESTONE_SEARCH_CANDIDATES);
    }
    milestones
}

fn pr_names(pr: &serde_json::Value, field: &str, key: &str) -> Vec<String> {
    nodes_of::<serde_json::Value>(pr.get(field))
        .iter()
        .filter_map(|n| n.get(key).and_then(|v| v.as_str()).map(str::to_string))
        .collect()
}

fn query_var(q: &str) -> serde_json::Value {
    let q = q.trim();
    if q.is_empty() {
        serde_json::Value::Null
    } else {
        q.into()
    }
}

const ASSIGNEE_CANDIDATES_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!,$q:String){
  repository(owner:$owner,name:$name){
    assignableUsers(query:$q,first:20){ nodes { login name avatarUrl } }
    pullRequest(number:$number){ assignees(first:100){ nodes { login } } }
  }
  viewer{ login name avatarUrl }
}";

const LABEL_CANDIDATES_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!,$q:String,$exact:String!){
  repository(owner:$owner,name:$name){
    labels(query:$q,first:50,orderBy:{field:NAME,direction:ASC}){ nodes { name color description } }
    exact: label(name:$exact){ name color description }
    pullRequest(number:$number){ labels(first:100){ nodes { name } } }
  }
}";

const MILESTONE_CANDIDATES_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!,$q:String,$states:[MilestoneState!]){
  repository(owner:$owner,name:$name){
    milestones(query:$q,states:$states,first:100,orderBy:{field:DUE_DATE,direction:DESC}){ nodes { number title state dueOn } }
    pullRequest(number:$number){ milestone { number } }
  }
}";

/// Candidates for the Add assignees dialog (§54).
pub async fn assignee_candidates_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    q: &str,
) -> Result<Vec<Assignee>> {
    let variables = serde_json::json!({
        "owner": owner, "name": repo, "number": number, "q": query_var(q),
    });
    let response = graphql_at(url, token, ASSIGNEE_CANDIDATES_QUERY, variables).await?;
    let repo_value = candidates_repo(&response)?;
    let users = nodes_of::<RawActor>(repo_value.get("assignableUsers"))
        .into_iter()
        .filter_map(assignee_of)
        .collect();
    let viewer = response
        .data
        .get("viewer")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<RawActor>(v.clone()).ok())
        .and_then(assignee_of);
    let assigned = pr_names(&repo_value["pullRequest"], "assignees", "login");
    Ok(filter_assignee_candidates(
        users,
        viewer,
        &assigned,
        q.trim().is_empty(),
    ))
}

/// Candidates for the Add labels dialog (§54).
pub async fn label_candidates_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    q: &str,
) -> Result<Vec<DetailsLabel>> {
    let variables = serde_json::json!({
        "owner": owner, "name": repo, "number": number, "q": query_var(q), "exact": q.trim(),
    });
    let response = graphql_at(url, token, LABEL_CANDIDATES_QUERY, variables).await?;
    let repo_value = candidates_repo(&response)?;
    let labels = nodes_of::<DetailsLabel>(repo_value.get("labels"))
        .into_iter()
        .map(label_of)
        .collect();
    let exact = repo_value
        .get("exact")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<DetailsLabel>(v.clone()).ok())
        .map(label_of);
    let ranked = rank_labels(labels, exact, q, |l| &l.name);
    let attached = pr_names(&repo_value["pullRequest"], "labels", "name");
    Ok(filter_label_candidates(ranked, &attached))
}

/// Candidates for the Set milestone dialog (§54).
pub async fn milestone_candidates_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    q: &str,
) -> Result<Vec<DetailsMilestone>> {
    let empty = q.trim().is_empty();
    let states = if empty {
        serde_json::json!(["OPEN"])
    } else {
        serde_json::Value::Null
    };
    let variables = serde_json::json!({
        "owner": owner, "name": repo, "number": number, "q": query_var(q), "states": states,
    });
    let response = graphql_at(url, token, MILESTONE_CANDIDATES_QUERY, variables).await?;
    let repo_value = candidates_repo(&response)?;
    let milestones = nodes_of::<RawMilestone>(repo_value.get("milestones"))
        .into_iter()
        .filter_map(milestone_of)
        .collect();
    let current = repo_value
        .pointer("/pullRequest/milestone/number")
        .and_then(|v| v.as_u64());
    Ok(filter_milestone_candidates(milestones, current, empty))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn gql(v: serde_json::Value) -> GraphqlResponse {
        serde_json::from_value(v).unwrap()
    }

    fn a(login: &str) -> Assignee {
        Assignee {
            login: login.into(),
            name: None,
            avatar_url: None,
            bot: false,
        }
    }

    fn m(number: u64, title: &str, due: Option<&str>, state: MilestoneState) -> DetailsMilestone {
        DetailsMilestone {
            number,
            title: title.into(),
            state,
            due_on: due.map(str::to_string),
        }
    }

    fn l(name: &str) -> DetailsLabel {
        DetailsLabel {
            name: name.into(),
            color: "fff".into(),
            description: None,
        }
    }

    fn read(permission: &str) -> serde_json::Value {
        json!({ "data": {
            "repository": { "viewerPermission": permission, "pullRequest": {
                "assignees": { "nodes": [
                    { "login": "Zed", "name": "", "avatarUrl": "z", "__typename": "User" },
                    { "login": "amy", "name": "Amy", "avatarUrl": "a", "__typename": "User" },
                ] },
                "labels": { "nodes": [
                    { "name": "bug", "color": "d73a4a", "description": "" },
                    { "name": "Area", "color": "0075ca", "description": "x" },
                ] },
                "milestone": { "number": 3, "title": "v1", "state": "CLOSED", "dueOn": null },
            } },
            "viewer": { "login": "me" },
        } })
    }

    #[test]
    fn details_are_parsed_and_sorted() {
        let d = parse_details_response(&gql(read("WRITE"))).unwrap();
        let logins: Vec<_> = d.assignees.iter().map(|x| x.login.as_str()).collect();
        assert_eq!(logins, ["amy", "Zed"]);
        // UserConnection holds no Bots, so `bot` is always false.
        assert!(d.assignees.iter().all(|x| !x.bot));
        assert_eq!(d.assignees[1].name, None);
        let names: Vec<_> = d.labels.iter().map(|x| x.name.as_str()).collect();
        assert_eq!(names, ["Area", "bug"]);
        assert_eq!(d.labels[1].description, None);
        assert_eq!(d.milestone.unwrap().state, MilestoneState::Closed);
        assert_eq!(d.viewer_login.as_deref(), Some("me"));
        assert!(d.viewer_can_edit);
    }

    #[test]
    fn edit_permission_depends_only_on_the_role() {
        for p in ["ADMIN", "MAINTAIN", "WRITE", "TRIAGE"] {
            assert!(viewer_can_edit_details(Some(p)), "{p}");
        }
        for p in ["READ", ""] {
            assert!(!viewer_can_edit_details(Some(p)), "{p}");
        }
        assert!(!viewer_can_edit_details(None));
    }

    #[test]
    fn creating_labels_needs_write() {
        for p in ["ADMIN", "MAINTAIN", "WRITE"] {
            assert!(viewer_can_create_labels(Some(p)), "{p}");
            assert!(
                parse_details_response(&gql(read(p)))
                    .unwrap()
                    .viewer_can_create_labels
            );
        }
        for p in ["TRIAGE", "READ", ""] {
            assert!(!viewer_can_create_labels(Some(p)), "{p}");
        }
        assert!(!viewer_can_create_labels(None));
        let d = parse_details_response(&gql(read("TRIAGE"))).unwrap();
        assert!(d.viewer_can_edit && !d.viewer_can_create_labels);
    }

    #[test]
    fn the_resolve_request_reads_the_repository_id_only_when_asked() {
        let labels = vec!["x".to_string()];
        let w = Wanted {
            labels: &labels,
            repository_id: true,
            ..Default::default()
        };
        let (q, _) = build_resolve_request("o", "r", 1, &w);
        assert!(q.contains("l0: label(name:$l0){ id }\nid\n}"), "{q}");
        let (q, _) = build_resolve_request("o", "r", 1, &Wanted::default());
        assert!(!q.contains("\nid\n"), "{q}");
        let r = gql(json!({ "data": { "repository": {
            "id": "R_1", "pullRequest": { "id": "PR_1" }, "l0": { "id": "L_x" },
        } } }));
        let ids = parse_resolve_response(&r, &w).unwrap();
        assert_eq!(ids.repository_id.as_deref(), Some("R_1"));
        assert_eq!(ids.label_ids, ["L_x"]);
    }

    #[test]
    fn existing_names_are_looked_up_without_failing_when_missing() {
        let existing = vec!["one".to_string(), "two".to_string()];
        let w = Wanted {
            existing: &existing,
            repository_id: true,
            ..Default::default()
        };
        let (q, v) = build_resolve_request("o", "r", 1, &w);
        assert!(q.contains("$e0:String!,$e1:String!"), "{q}");
        assert!(q.contains("e1: label(name:$e1){ id }"), "{q}");
        assert_eq!(v["e0"], "one");
        assert_eq!(v["e1"], "two");
        let r = gql(json!({ "data": { "repository": {
            "id": "R_1", "pullRequest": { "id": "PR_1" },
            "e0": { "id": "L_one" }, "e1": null,
        } }, "errors": [{ "type": "NOT_FOUND", "path": ["repository", "e1"],
                          "message": "Could not resolve to a Label" }] }));
        let ids = parse_resolve_response(&r, &w).unwrap();
        assert_eq!(ids.existing_ids, [Some("L_one".to_string()), None]);
    }

    #[test]
    fn create_label_answers_with_the_id_or_the_422() {
        let ok = gql(json!({ "data": { "createLabel": { "label": { "id": "L_new" } } } }));
        assert_eq!(parse_create_label_response(&ok).unwrap(), "L_new");
        let taken = gql(json!({ "data": { "createLabel": null }, "errors": [
            { "type": "UNPROCESSABLE", "path": ["createLabel"],
              "message": "Name has already been taken" } ] }));
        match parse_create_label_response(&taken) {
            Err(Error::Github {
                status: 422,
                message,
            }) => {
                assert_eq!(message, "Name has already been taken")
            }
            other => panic!("{other:?}"),
        }
        let null_label = gql(
            json!({ "data": { "createLabel": { "label": null } }, "errors": [
            { "message": "Name has already been taken" } ] }),
        );
        match parse_create_label_response(&null_label) {
            Err(Error::Github {
                status: 422,
                message,
            }) => {
                assert_eq!(message, "Name has already been taken")
            }
            other => panic!("{other:?}"),
        }
        let odd = gql(json!({ "data": { "createLabel": { "label": null } } }));
        assert!(parse_create_label_response(&odd).is_err());
    }

    #[test]
    fn a_missing_pull_request_is_a_404() {
        let r = gql(json!({ "data": { "repository": { "pullRequest": null } } }));
        assert!(matches!(
            parse_details_response(&r),
            Err(Error::Github { status: 404, .. })
        ));
    }

    #[test]
    fn not_added_compares_logins_case_insensitively() {
        let sent = vec!["Amy".to_string(), "bob".to_string()];
        assert_eq!(assignees_not_added(&sent, &[a("amy")]), ["bob"]);
        assert!(assignees_not_added(&sent, &[a("amy"), a("BOB")]).is_empty());
    }

    #[test]
    fn the_resolve_request_passes_every_name_as_a_variable() {
        let logins = vec!["a\") { id } evil: user(login:\"x".to_string()];
        let labels = vec!["bug".to_string()];
        let w = Wanted {
            logins: &logins,
            labels: &labels,
            milestone: Some(3),
            ..Default::default()
        };
        let (q, v) = build_resolve_request("o", "r", 7, &w);
        assert!(q.contains("u0: user(login:$u0)"), "{q}");
        assert!(q.contains("l0: label(name:$l0)"), "{q}");
        assert!(q.contains("m: milestone(number:$m)"), "{q}");
        assert!(!q.contains("evil"), "{q}");
        assert_eq!(v["u0"], logins[0]);
        assert_eq!(v["l0"], "bug");
        assert_eq!(v["m"], 3);
        assert_eq!(v["number"], 7);
    }

    #[test]
    fn resolved_ids_come_back_in_order() {
        let logins = vec!["a".to_string(), "b".to_string()];
        let labels = vec!["x".to_string()];
        let w = Wanted {
            logins: &logins,
            labels: &labels,
            milestone: Some(3),
            ..Default::default()
        };
        let r = gql(json!({ "data": {
            "u0": { "id": "U_a" }, "u1": { "id": "U_b" },
            "repository": { "pullRequest": { "id": "PR_1" }, "l0": { "id": "L_x" }, "m": { "id": "M_3" } },
        } }));
        let ids = parse_resolve_response(&r, &w).unwrap();
        assert_eq!(ids.pr_id, "PR_1");
        assert_eq!(ids.user_ids, ["U_a", "U_b"]);
        assert_eq!(ids.label_ids, ["L_x"]);
        assert_eq!(ids.milestone_id.as_deref(), Some("M_3"));
    }

    #[test]
    fn a_name_that_does_not_resolve_is_a_422() {
        let logins = vec!["a".to_string(), "ghost".to_string()];
        let labels = vec!["nope".to_string()];
        let base = |extra: serde_json::Value| {
            let mut v = json!({ "data": {
                "u0": { "id": "U_a" }, "u1": null,
                "repository": { "pullRequest": { "id": "PR_1" }, "l0": { "id": "L_x" }, "m": null },
            }, "errors": [{ "type": "NOT_FOUND", "message": "Could not resolve to a User" }] });
            v["data"]["repository"]["l0"] = extra;
            gql(v)
        };
        let w = Wanted {
            logins: &logins,
            ..Default::default()
        };
        match parse_resolve_response(&base(json!({ "id": "L" })), &w) {
            Err(Error::Github {
                status: 422,
                message,
            }) => assert!(message.contains("ghost")),
            other => panic!("{other:?}"),
        }
        let w = Wanted {
            labels: &labels,
            ..Default::default()
        };
        match parse_resolve_response(&base(json!(null)), &w) {
            Err(Error::Github {
                status: 422,
                message,
            }) => assert!(message.contains("nope")),
            other => panic!("{other:?}"),
        }
        let w = Wanted {
            milestone: Some(9),
            ..Default::default()
        };
        match parse_resolve_response(&base(json!(null)), &w) {
            Err(Error::Github {
                status: 422,
                message,
            }) => assert!(message.contains("#9")),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_non_not_found_error_on_an_alias_carries_githubs_message() {
        let logins = vec!["a".to_string()];
        let w = Wanted {
            logins: &logins,
            ..Default::default()
        };
        let r = gql(json!({ "data": {
            "u0": null, "repository": { "pullRequest": { "id": "PR_1" } },
        }, "errors": [{ "type": "FORBIDDEN", "path": ["u0"], "message": "Resource not accessible" }] }));
        match parse_resolve_response(&r, &w) {
            Err(Error::Github {
                status: 422,
                message,
            }) => {
                assert_eq!(message, "Resource not accessible")
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn errors_under_repository_are_matched_by_their_whole_path() {
        let labels = vec!["x".to_string()];
        let w = Wanted {
            labels: &labels,
            ..Default::default()
        };
        let r = gql(json!({ "data": { "repository": {
            "pullRequest": { "id": "PR_1" }, "l0": null } },
            "errors": [{ "type": "FORBIDDEN", "path": ["repository", "l0"], "message": "Label denied" }] }));
        match parse_resolve_response(&r, &w) {
            Err(Error::Github {
                status: 422,
                message,
            }) => assert_eq!(message, "Label denied"),
            other => panic!("{other:?}"),
        }
        let w = Wanted {
            milestone: Some(3),
            ..Default::default()
        };
        let r = gql(json!({ "data": { "repository": {
            "pullRequest": { "id": "PR_1" }, "m": null } },
            "errors": [{ "type": "FORBIDDEN", "path": ["repository", "m"], "message": "Milestone denied" }] }));
        match parse_resolve_response(&r, &w) {
            Err(Error::Github {
                status: 422,
                message,
            }) => assert_eq!(message, "Milestone denied"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_null_repository_carries_githubs_message() {
        let w = Wanted::default();
        let r = gql(json!({ "data": { "repository": null },
            "errors": [{ "type": "NOT_FOUND", "message": "Could not resolve to a Repository" }] }));
        match parse_resolve_response(&r, &w) {
            Err(Error::Github {
                status: 404,
                message,
            }) => {
                assert_eq!(message, "Could not resolve to a Repository")
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn assignee_candidates_put_the_viewer_first_only_for_an_empty_query() {
        let users = vec![a("amy"), a("me"), a("zed")];
        let got = filter_assignee_candidates(users.clone(), Some(a("Me")), &[], true);
        let logins: Vec<_> = got.iter().map(|x| x.login.as_str()).collect();
        assert_eq!(logins, ["Me", "amy", "zed"]);
        // Not among assignableUsers: still added in front.
        let got = filter_assignee_candidates(vec![a("amy")], Some(a("me")), &[], true);
        assert_eq!(got[0].login, "me");
        // A search does not add the viewer.
        let got = filter_assignee_candidates(vec![a("amy")], Some(a("me")), &[], false);
        assert_eq!(got.len(), 1);
    }

    #[test]
    fn assignee_candidates_drop_the_assigned_and_cap_at_20() {
        let users: Vec<_> = (0..30).map(|i| a(&format!("u{i:02}"))).collect();
        let got = filter_assignee_candidates(
            users,
            Some(a("me")),
            &["ME".to_string(), "u00".to_string()],
            true,
        );
        assert_eq!(got.len(), MAX_ASSIGNEE_CANDIDATES);
        assert_eq!(got[0].login, "u01");
    }

    #[test]
    fn label_candidates_drop_the_attached() {
        let got = filter_label_candidates(vec![l("Bug"), l("docs")], &["bug".to_string()]);
        assert_eq!(got, [l("docs")]);
    }

    fn rank(names: &[&str], exact: Option<&str>, q: &str) -> Vec<String> {
        rank_labels(names.iter().map(|n| l(n)).collect(), exact.map(l), q, |x| {
            &x.name
        })
        .into_iter()
        .map(|x| x.name)
        .collect()
    }

    #[test]
    fn the_label_query_takes_a_non_null_exact() {
        assert!(LABEL_CANDIDATES_QUERY.contains("$exact:String!"));
        assert!(
            LABEL_CANDIDATES_QUERY.contains("exact: label(name:$exact){ name color description }")
        );
    }

    #[test]
    fn ranking_goes_exact_prefix_substring_rest() {
        let got = rank(
            &["desc-only", "C-bug", "bugfix", "bug", "Bugs"],
            None,
            "bug",
        );
        assert_eq!(got, ["bug", "bugfix", "Bugs", "C-bug", "desc-only"]);
    }

    #[test]
    fn ranking_keeps_github_order_outside_the_prefix_tier() {
        let got = rank(&["C-bug", "A-debuginfo", "zz", "aa"], None, "bug");
        assert_eq!(got, ["C-bug", "A-debuginfo", "zz", "aa"]);
        let got = rank(&["b-x", "bug-z", "Bug-a"], None, "bug");
        assert_eq!(got, ["Bug-a", "bug-z", "b-x"]);
    }

    #[test]
    fn ranking_ignores_case_and_trims_the_query() {
        assert_eq!(rank(&["x-bug", "BUG"], None, "  Bug "), ["BUG", "x-bug"]);
    }

    #[test]
    fn a_blank_query_keeps_the_order_and_adds_nothing() {
        assert_eq!(rank(&["b", "a"], Some("c"), ""), ["b", "a"]);
        assert_eq!(rank(&["b", "a"], Some("c"), "  "), ["b", "a"]);
    }

    #[test]
    fn a_missing_exact_match_is_added_first_but_not_twice() {
        assert_eq!(rank(&["bugfix"], Some("bug"), "bug"), ["bug", "bugfix"]);
        assert_eq!(rank(&["x", "BUG"], Some("bug"), "bug"), ["BUG", "x"]);
        assert_eq!(rank(&["bugfix"], None, "bug"), ["bugfix"]);
    }

    #[test]
    fn an_added_exact_match_is_dropped_when_attached() {
        let ranked = rank_labels(vec![l("bugfix")], Some(l("bug")), "bug", |x| &x.name);
        let got = filter_label_candidates(ranked, &["Bug".to_string()]);
        assert_eq!(got, [l("bugfix")]);
    }

    #[test]
    fn milestone_candidates_without_a_query_sort_by_due_date() {
        use MilestoneState::*;
        let got = filter_milestone_candidates(
            vec![
                m(1, "zeta", None, Open),
                m(2, "Alpha", None, Open),
                m(3, "late", Some("2026-12-01T00:00:00Z"), Open),
                m(4, "soon", Some("2026-11-01T00:00:00Z"), Open),
                m(5, "closed", Some("2026-01-01T00:00:00Z"), Closed),
                m(6, "current", Some("2026-02-01T00:00:00Z"), Open),
            ],
            Some(6),
            true,
        );
        let titles: Vec<_> = got.iter().map(|x| x.title.as_str()).collect();
        assert_eq!(titles, ["soon", "late", "Alpha", "zeta"]);
    }

    #[test]
    fn a_search_lists_open_first_then_closed_most_recent_first() {
        use MilestoneState::*;
        let got = filter_milestone_candidates(
            vec![
                m(1, "c-old", Some("2025-01-01T00:00:00Z"), Closed),
                m(2, "c-none", None, Closed),
                m(3, "o-late", Some("2026-12-01T00:00:00Z"), Open),
                m(4, "c-new", Some("2026-06-01T00:00:00Z"), Closed),
                m(5, "o-none", None, Open),
                m(6, "o-soon", Some("2026-11-01T00:00:00Z"), Open),
            ],
            None,
            false,
        );
        let titles: Vec<_> = got.iter().map(|x| x.title.as_str()).collect();
        assert_eq!(
            titles,
            ["o-soon", "o-late", "o-none", "c-new", "c-old", "c-none"]
        );
    }

    #[test]
    fn open_ones_survive_the_cut_when_closed_ones_fill_20() {
        use MilestoneState::*;
        let mut v: Vec<_> = (0..30)
            .map(|i| m(i, &format!("c{i:02}"), Some("2025-01-01T00:00:00Z"), Closed))
            .collect();
        v.push(m(100, "open", None, Open));
        let got = filter_milestone_candidates(v, None, false);
        assert_eq!(got.len(), MAX_MILESTONE_SEARCH_CANDIDATES);
        assert_eq!(got[0].title, "open");
    }

    #[test]
    fn milestone_search_keeps_closed_ones_and_drops_the_current() {
        use MilestoneState::*;
        let got = filter_milestone_candidates(
            vec![m(1, "b", None, Closed), m(2, "a", None, Open)],
            Some(2),
            false,
        );
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].number, 1);
    }

    fn pr_with(extra: serde_json::Value) -> GraphqlResponse {
        let mut pr = json!({});
        for (k, v) in extra.as_object().unwrap() {
            pr[k] = v.clone();
        }
        gql(json!({ "data": {
            "repository": { "nameWithOwner": "O/R", "viewerPermission": "READ", "pullRequest": pr },
            "viewer": { "login": "me" },
        } }))
    }

    #[test]
    fn development_participants_subscription_and_lock_are_parsed() {
        let d = parse_details_response(&pr_with(json!({
            "closingIssuesReferences": { "totalCount": 25, "nodes": [
                { "number": 7, "title": "Same repo", "url": "https://github.com/o/r/issues/7",
                  "state": "OPEN", "stateReason": null,
                  "repository": { "nameWithOwner": "o/r" } },
                { "number": 3, "title": "Other repo", "url": "https://github.com/x/y/issues/3",
                  "state": "CLOSED", "stateReason": "NOT_PLANNED",
                  "repository": { "nameWithOwner": "x/y" } },
                { "number": 4, "title": "Dup", "url": "https://github.com/o/r/issues/4",
                  "state": "CLOSED", "stateReason": "DUPLICATE",
                  "repository": { "nameWithOwner": "o/r" } },
                { "number": 5, "title": "Done", "url": "https://github.com/o/r/issues/5",
                  "state": "CLOSED", "stateReason": "COMPLETED",
                  "repository": { "nameWithOwner": "o/r" } },
                { "number": 6, "title": "Reopened", "url": "https://github.com/o/r/issues/6",
                  "state": "OPEN", "stateReason": "REOPENED",
                  "repository": { "nameWithOwner": "o/r" } },
            ] },
            "viewerSubscription": "IGNORED",
            "viewerCanSubscribe": true,
            "participants": { "totalCount": 120, "nodes": [
                { "login": "amy", "name": "Amy", "avatarUrl": "a" },
                { "login": "bob", "name": "", "avatarUrl": null },
            ] },
            "locked": true,
            "activeLockReason": "TOO_HEATED",
        })))
        .unwrap();
        assert_eq!(d.development.total_count, 25);
        assert_eq!(d.development.repo, "O/R");
        let got: Vec<_> = d
            .development
            .issues
            .iter()
            .map(|i| (i.number, i.repo.as_str(), i.state, i.state_reason))
            .collect();
        assert_eq!(
            got,
            [
                (7, "o/r", IssueState::Open, None),
                (
                    3,
                    "x/y",
                    IssueState::Closed,
                    Some(IssueStateReason::NotPlanned)
                ),
                (
                    4,
                    "o/r",
                    IssueState::Closed,
                    Some(IssueStateReason::Duplicate)
                ),
                (
                    5,
                    "o/r",
                    IssueState::Closed,
                    Some(IssueStateReason::Completed)
                ),
                (6, "o/r", IssueState::Open, None),
            ]
        );
        assert_eq!(d.subscription.state, SubscriptionState::Ignored);
        assert!(d.subscription.viewer_can_subscribe);
        assert_eq!(d.participants.total_count, 120);
        assert_eq!(d.participants.users.len(), 2);
        assert_eq!(d.participants.users[1].name, None);
        assert_eq!(
            d.lock,
            Lock {
                locked: true,
                reason: Some(LockReason::TooHeated)
            }
        );
        let json = serde_json::to_value(&d).unwrap();
        assert_eq!(
            json["lock"],
            json!({ "locked": true, "reason": "too_heated" })
        );
        assert_eq!(json["subscription"]["state"], "ignored");
        assert_eq!(
            json["development"]["issues"][1]["state_reason"],
            "not_planned"
        );
    }

    #[test]
    fn missing_or_unknown_new_fields_fall_back() {
        let d = parse_details_response(&pr_with(json!({
            "viewerSubscription": "SOMETHING_NEW",
            "locked": true,
            "activeLockReason": null,
        })))
        .unwrap();
        assert!(d.development.issues.is_empty());
        assert_eq!(d.development.total_count, 0);
        assert_eq!(d.subscription.state, SubscriptionState::Unsubscribed);
        assert!(!d.subscription.viewer_can_subscribe);
        assert!(d.participants.users.is_empty());
        assert_eq!(
            d.lock,
            Lock {
                locked: true,
                reason: None
            }
        );
    }

    #[test]
    fn a_scope_error_next_to_another_error_is_still_the_scope() {
        let both = gql(json!({ "data": { "updateSubscription": null }, "errors": [
            { "type": "UNPROCESSABLE", "message": "other" },
            { "type": "INSUFFICIENT_SCOPES", "message": "needs notifications" },
        ] }));
        assert!(matches!(
            parse_scoped_mutation_response(&both, "updateSubscription"),
            Err(ScopeError::Scope)
        ));
    }

    #[test]
    fn a_scoped_mutation_is_done_scope_or_422() {
        let ok = gql(json!({ "data": { "updateSubscription": { "clientMutationId": null } } }));
        assert!(parse_scoped_mutation_response(&ok, "updateSubscription").is_ok());
        let scope = gql(json!({ "errors": [{ "type": "INSUFFICIENT_SCOPES", "message": "m" }] }));
        assert!(matches!(
            parse_scoped_mutation_response(&scope, "updateSubscription"),
            Err(ScopeError::Scope)
        ));
        let other = gql(json!({ "data": { "updateSubscription": null },
            "errors": [{ "type": "UNPROCESSABLE", "message": "nope" }] }));
        assert!(matches!(
            parse_scoped_mutation_response(&other, "updateSubscription"),
            Err(ScopeError::Other(Error::Github { status: 422, .. }))
        ));
    }
}
