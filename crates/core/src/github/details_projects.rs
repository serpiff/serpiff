//! The Details panel's Projects (v2) section (docs/design.md §55,
//! docs/github-api.md §20): the list of projects the pull request is in with
//! their Status, the dialog's candidates and the writes.
//!
//! The list is a request of its own: without the `read:project` scope GitHub
//! answers HTTP 200 with no `data` and `errors[].type = INSUFFICIENT_SCOPES`,
//! which must not take the other sections down (§55 「token のスコープが足りないとき」).

use serde::{Deserialize, Serialize};

use super::details::{ScopeError, has_scope_error, pull_request_node_id, viewer_can_edit_details};
use super::{GraphqlResponse, candidates_repo, graphql_at, malformed};
use crate::error::{Error, Result};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProjectRef {
    pub id: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub owner_login: String,
    pub closed: bool,
    pub viewer_can_update: bool,
}

/// An option of a Status field, or the value an item has. `color` is GitHub's
/// colour name (`GRAY`, `BLUE`, …).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StatusOption {
    pub id: String,
    pub name: String,
    pub color: String,
}

/// The item's current Status value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StatusValue {
    pub option_id: String,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StatusField {
    pub id: String,
    pub options: Vec<StatusOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProjectItem {
    pub item_id: String,
    pub project: ProjectRef,
    pub status: Option<StatusValue>,
    pub status_field: Option<StatusField>,
}

/// The pull request's Projects. With `scope_missing` the items are empty and
/// `hidden_count` is how many projects the pull request is in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProjectsDetails {
    pub items: Vec<ProjectItem>,
    pub scope_missing: bool,
    pub hidden_count: u64,
    pub viewer_can_edit: bool,
}

/// One candidate of the Add to projects dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProjectCandidate {
    pub id: String,
    pub number: u64,
    pub title: String,
    pub owner_login: String,
    pub closed: bool,
    /// Linked to the repository (not only owned by its owner).
    pub linked: bool,
}

/// A read (list, candidates) that the missing scope took down: an
/// `INSUFFICIENT_SCOPES` error and no `data.repository`. A `repository` that
/// came back with the error is partial data we can use (§55), so it is not
/// this. Pure.
fn is_scope_error(response: &GraphqlResponse) -> bool {
    has_scope_error(response) && response.data.get("repository").is_none_or(|r| r.is_null())
}

/// The `nodes` of a connection parsed into `T`. A node that does not parse is
/// dropped with a warning (`nodes_of` drops silently).
fn parse_nodes<T: serde::de::DeserializeOwned>(
    v: Option<&serde_json::Value>,
    what: &str,
) -> Vec<T> {
    v.and_then(|n| n.get("nodes"))
        .and_then(|n| n.as_array())
        .map(|a| {
            a.iter()
                .filter(|x| !x.is_null())
                .filter_map(|x| match serde_json::from_value(x.clone()) {
                    Ok(t) => Some(t),
                    Err(e) => {
                        tracing::warn!(what, error = %e, "dropping a node that does not parse");
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

// ---- list ----

const OWNER_LOGIN: &str = "owner { ... on Organization { login } ... on User { login } }";

fn projects_query() -> String {
    format!(
        "
query($owner:String!,$name:String!,$number:Int!){{
  repository(owner:$owner,name:$name){{
    viewerPermission
    pullRequest(number:$number){{
      projectItems(first:20,includeArchived:false){{
        nodes {{
          id
          project {{
            id number title url closed viewerCanUpdate {OWNER_LOGIN}
            field(name:\"Status\"){{ ... on ProjectV2SingleSelectField {{ id options {{ id name color }} }} }}
          }}
          fieldValueByName(name:\"Status\"){{ ... on ProjectV2ItemFieldSingleSelectValue {{ optionId name color }} }}
        }}
      }}
    }}
  }}
}}"
    )
}

/// The re-read after `INSUFFICIENT_SCOPES`: only the count, which needs no scope.
const PROJECTS_COUNT_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    viewerPermission
    pullRequest(number:$number){ projectItems(first:1,includeArchived:false){ totalCount } }
  }
}";

#[derive(Debug, Deserialize)]
struct RawOwner {
    login: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawProject {
    id: Option<String>,
    number: Option<u64>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    closed: bool,
    #[serde(default, rename = "viewerCanUpdate")]
    viewer_can_update: bool,
    owner: Option<RawOwner>,
    field: Option<RawStatusField>,
}

#[derive(Debug, Deserialize)]
struct RawStatusField {
    id: Option<String>,
    #[serde(default)]
    options: Vec<RawOption>,
}

#[derive(Debug, Deserialize)]
struct RawOption {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    color: String,
}

#[derive(Debug, Deserialize)]
struct RawValue {
    #[serde(rename = "optionId")]
    option_id: Option<String>,
    #[serde(default)]
    name: String,
    #[serde(default)]
    color: String,
}

#[derive(Debug, Deserialize)]
struct RawItem {
    id: Option<String>,
    project: Option<RawProject>,
    #[serde(rename = "fieldValueByName")]
    value: Option<RawValue>,
}

fn item_of(raw: RawItem) -> Option<ProjectItem> {
    let item_id = raw.id?;
    let p = raw.project?;
    let status_field = p.field.and_then(|f| {
        Some(StatusField {
            id: f.id?,
            options: f
                .options
                .into_iter()
                .map(|o| StatusOption {
                    id: o.id,
                    name: o.name,
                    color: o.color,
                })
                .collect(),
        })
    });
    let status = raw.value.and_then(|v| {
        Some(StatusValue {
            option_id: v.option_id?,
            name: v.name,
            color: v.color,
        })
    });
    Some(ProjectItem {
        item_id,
        project: ProjectRef {
            id: p.id?,
            number: p.number?,
            title: p.title,
            url: p.url,
            owner_login: p.owner.and_then(|o| o.login).unwrap_or_default(),
            closed: p.closed,
            viewer_can_update: p.viewer_can_update,
        },
        status,
        status_field,
    })
}

fn permission_of(repo: &serde_json::Value) -> bool {
    viewer_can_edit_details(repo.get("viewerPermission").and_then(|v| v.as_str()))
}

fn parse_projects_response(response: &GraphqlResponse) -> Result<ProjectsDetails> {
    let repo = candidates_repo(response)?;
    let mut items: Vec<ProjectItem> =
        parse_nodes::<RawItem>(repo["pullRequest"].get("projectItems"), "project item")
            .into_iter()
            .filter_map(item_of)
            .collect();
    items.sort_by_cached_key(|i| (i.project.title.to_lowercase(), i.project.number));
    Ok(ProjectsDetails {
        items,
        scope_missing: false,
        hidden_count: 0,
        viewer_can_edit: permission_of(repo),
    })
}

/// The scope-missing answer. Never an error: whatever of the count and the
/// permission could not be read is 0 / false (§55: the count is a nicety).
fn parse_count_response(response: Option<&GraphqlResponse>) -> ProjectsDetails {
    let repo = response.and_then(|r| r.data.get("repository"));
    ProjectsDetails {
        items: Vec::new(),
        scope_missing: true,
        hidden_count: repo
            .and_then(|r| r.pointer("/pullRequest/projectItems/totalCount"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        viewer_can_edit: repo.is_some_and(permission_of),
    }
}

/// Reads the Projects the pull request is in, with Status, against `url`.
/// Without the `read:project` scope the answer is `scope_missing` with the
/// count (a second, scope-free request that may itself come back empty).
pub async fn pull_request_projects_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<ProjectsDetails> {
    let variables = serde_json::json!({ "owner": owner, "name": repo, "number": number });
    let response = graphql_at(url, token, &projects_query(), variables.clone()).await?;
    if is_scope_error(&response) {
        let response = graphql_at(url, token, PROJECTS_COUNT_QUERY, variables).await;
        if let Err(e) = &response {
            tracing::warn!(error = %e, "could not read the project count");
        }
        return Ok(parse_count_response(response.as_ref().ok()));
    }
    parse_projects_response(&response)
}

// ---- candidates ----

/// The most candidates taken from each of the two lists (§55).
const CANDIDATES_PER_LIST: usize = 20;

fn candidates_query() -> String {
    let nodes = format!("nodes {{ id number title closed {OWNER_LOGIN} }}");
    format!(
        "
query($owner:String!,$name:String!,$number:Int!,$q:String!){{
  repository(owner:$owner,name:$name){{
    projectsV2(first:{CANDIDATES_PER_LIST},query:$q,minPermissionLevel:WRITE){{ {nodes} }}
    owner {{ ... on ProjectV2Owner {{ projectsV2(first:{CANDIDATES_PER_LIST},query:$q,minPermissionLevel:WRITE){{ {nodes} }} }} }}
    pullRequest(number:$number){{ projectItems(first:20,includeArchived:false){{ nodes {{ project {{ id }} }} }} }}
  }}
}}"
    )
}

#[derive(Debug, Deserialize)]
struct RawCandidate {
    id: Option<String>,
    number: Option<u64>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    closed: bool,
    owner: Option<RawOwner>,
}

/// Merges the repository-linked and the owner's projects: duplicates by id are
/// dropped (the linked copy wins), the ones the pull request is already in are
/// removed, linked ones come first, each group by title ascending
/// (case-insensitive, then number). Pure.
pub fn merge_project_candidates(
    linked: Vec<ProjectCandidate>,
    owned: Vec<ProjectCandidate>,
    current: &[String],
) -> Vec<ProjectCandidate> {
    let mut out: Vec<ProjectCandidate> = Vec::new();
    for c in linked.into_iter().chain(owned) {
        if current.contains(&c.id) || out.iter().any(|o| o.id == c.id) {
            continue;
        }
        out.push(c);
    }
    out.sort_by_cached_key(|c| (!c.linked, c.title.to_lowercase(), c.number));
    out
}

fn parse_candidates_response(response: &GraphqlResponse) -> Result<Vec<ProjectCandidate>> {
    let repo = candidates_repo(response)?;
    let convert = |raws: Vec<RawCandidate>, linked: bool| -> Vec<ProjectCandidate> {
        raws.into_iter()
            .filter_map(|r| {
                Some(ProjectCandidate {
                    id: r.id?,
                    number: r.number?,
                    title: r.title,
                    owner_login: r.owner.and_then(|o| o.login).unwrap_or_default(),
                    closed: r.closed,
                    linked,
                })
            })
            .collect()
    };
    let current: Vec<String> = repo["pullRequest"]
        .pointer("/projectItems/nodes")
        .and_then(|n| n.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|n| n.pointer("/project/id").and_then(|v| v.as_str()))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Ok(merge_project_candidates(
        convert(
            parse_nodes(repo.get("projectsV2"), "project candidate"),
            true,
        ),
        convert(
            parse_nodes(repo.pointer("/owner/projectsV2"), "project candidate"),
            false,
        ),
        &current,
    ))
}

/// Candidates for the Add to projects dialog (§55): open projects the viewer
/// can write to, linked to the repository or owned by its owner. Needs the
/// `read:project` scope: without it the answer is [`ScopeError::Scope`].
pub async fn project_candidates_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    q: &str,
) -> std::result::Result<Vec<ProjectCandidate>, ScopeError> {
    let q = q.trim();
    let search = if q.is_empty() {
        "is:open".to_string()
    } else {
        format!("is:open {q}")
    };
    let variables =
        serde_json::json!({ "owner": owner, "name": repo, "number": number, "q": search });
    let response = graphql_at(url, token, &candidates_query(), variables).await?;
    if is_scope_error(&response) {
        return Err(ScopeError::Scope);
    }
    Ok(parse_candidates_response(&response)?)
}

// ---- writes ----

/// What one aliased mutation request holds.
struct Batch {
    decls: String,
    body: String,
    variables: serde_json::Map<String, serde_json::Value>,
    aliases: Vec<String>,
}

impl Batch {
    fn new() -> Self {
        Batch {
            decls: String::new(),
            body: String::new(),
            variables: serde_json::Map::new(),
            aliases: Vec::new(),
        }
    }

    /// Adds `a<n>: <field>(input:$i<n>){ <selection> }` with `input`.
    fn push(&mut self, field: &str, input_type: &str, selection: &str, input: serde_json::Value) {
        let n = self.aliases.len();
        if n > 0 {
            self.decls.push(',');
        }
        self.decls.push_str(&format!("$i{n}:{input_type}!"));
        self.body
            .push_str(&format!("a{n}: {field}(input:$i{n}){{ {selection} }}\n"));
        self.variables.insert(format!("i{n}"), input);
        self.aliases.push(format!("a{n}"));
    }

    fn query(&self) -> String {
        format!("\nmutation({}){{\n{}}}", self.decls, self.body)
    }
}

async fn run_batch(url: &str, token: &str, batch: Batch) -> std::result::Result<(), ScopeError> {
    let response = graphql_at(
        url,
        token,
        &batch.query(),
        serde_json::Value::Object(batch.variables.clone()),
    )
    .await?;
    check_batch_response(&response, &batch.aliases)
}

/// When an alias came back null: `INSUFFICIENT_SCOPES` is
/// [`ScopeError::Scope`], anything else a 422 with GitHub's message for that
/// alias. All aliases present is done even with errors alongside (like the
/// other mutations). Pure.
fn check_batch_response(
    response: &GraphqlResponse,
    aliases: &[String],
) -> std::result::Result<(), ScopeError> {
    let Some(missing) = aliases
        .iter()
        .find(|a| response.data.get(a.as_str()).is_none_or(|v| v.is_null()))
    else {
        return Ok(());
    };
    if has_scope_error(response) {
        return Err(ScopeError::Scope);
    }
    // The error on the alias that failed, else the first one (like
    // `parse_resolve_response`).
    let err = response
        .errors
        .iter()
        .find(|e| e.path == [missing.as_str()])
        .or(response.errors.first());
    match err {
        Some(e) => Err(ScopeError::Other(Error::Github {
            status: 422,
            message: e.message.clone(),
        })),
        None => Err(ScopeError::Other(malformed("missing mutation result"))),
    }
}

/// Adds the pull request to each project in `project_ids` (one request).
/// Adding it to a project it is already in returns the same item (§20).
pub async fn add_to_projects_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    project_ids: &[String],
) -> std::result::Result<(), ScopeError> {
    let content_id = pull_request_node_id(url, token, owner, repo, number).await?;
    let mut batch = Batch::new();
    for id in project_ids {
        batch.push(
            "addProjectV2ItemById",
            "AddProjectV2ItemByIdInput",
            "item { id }",
            serde_json::json!({ "projectId": id, "contentId": content_id }),
        );
    }
    run_batch(url, token, batch).await
}

/// Removes the items (`(project_id, item_id)`) from their projects.
pub async fn remove_from_projects_at(
    url: &str,
    token: &str,
    items: &[(String, String)],
) -> std::result::Result<(), ScopeError> {
    let mut batch = Batch::new();
    for (project_id, item_id) in items {
        batch.push(
            "deleteProjectV2Item",
            "DeleteProjectV2ItemInput",
            "deletedItemId",
            serde_json::json!({ "projectId": project_id, "itemId": item_id }),
        );
    }
    run_batch(url, token, batch).await
}

/// Sets the Status of an item to `option_id`, or clears it (`None`).
pub async fn set_project_status_at(
    url: &str,
    token: &str,
    project_id: &str,
    item_id: &str,
    field_id: &str,
    option_id: Option<&str>,
) -> std::result::Result<(), ScopeError> {
    let mut batch = Batch::new();
    match option_id {
        Some(option) => batch.push(
            "updateProjectV2ItemFieldValue",
            "UpdateProjectV2ItemFieldValueInput",
            "projectV2Item { id }",
            serde_json::json!({
                "projectId": project_id, "itemId": item_id, "fieldId": field_id,
                "value": { "singleSelectOptionId": option },
            }),
        ),
        None => batch.push(
            "clearProjectV2ItemFieldValue",
            "ClearProjectV2ItemFieldValueInput",
            "projectV2Item { id }",
            serde_json::json!({
                "projectId": project_id, "itemId": item_id, "fieldId": field_id,
            }),
        ),
    }
    run_batch(url, token, batch).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cand(id: &str, title: &str, linked: bool) -> ProjectCandidate {
        ProjectCandidate {
            id: id.into(),
            number: 1,
            title: title.into(),
            owner_login: "o".into(),
            closed: false,
            linked,
        }
    }

    #[test]
    fn candidates_dedupe_by_id_linked_first_and_drop_current() {
        let got = merge_project_candidates(
            vec![cand("b", "beta", true), cand("z", "Zed", true)],
            vec![
                cand("b", "beta", false),
                cand("a", "alpha", false),
                cand("c", "Charlie", false),
            ],
            &["c".to_string()],
        );
        let ids: Vec<_> = got.iter().map(|c| (c.id.as_str(), c.linked)).collect();
        assert_eq!(ids, [("b", true), ("z", true), ("a", false)]);
    }

    #[test]
    fn batch_query_names_every_alias() {
        let mut b = Batch::new();
        b.push("f", "In", "x", serde_json::json!({}));
        b.push("f", "In", "x", serde_json::json!({}));
        assert_eq!(
            b.query(),
            "\nmutation($i0:In!,$i1:In!){\na0: f(input:$i0){ x }\na1: f(input:$i1){ x }\n}"
        );
    }
}
