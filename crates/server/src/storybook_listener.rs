//! The second, API-less HTTP listener that serves a ready Storybook build's
//! static output (docs/design.md §21 "Storybook" "別オリジン", Issue #161).
//!
//! Deliberately a SEPARATE `axum::serve` on its own `127.0.0.1:0` port, not
//! another route under the main `/api/*` router: the main server's origin
//! holds the startup token in `sessionStorage` (docs/design.md §17), which
//! any script running on that SAME origin can read — including one served
//! from inside an `<iframe>` pointed at this route. A malicious PR's built
//! Storybook is exactly such a script. Putting the build output on its own
//! origin (a different port) means an `<iframe src="http://127.0.0.1:<this
//! port>/...">` never shares an origin with serpiff itself, so it can't
//! read that token no matter what it does. No token is required here in
//! exchange (an iframe has no way to attach one anyway, and this output is
//! the very thing under review — not a secret).
//!
//! Every path is `/<build id>/<file>`: `<build id>` comes from
//! [`crate::storybook::StorybookRegistry::build_id_for`] (random,
//! unguessable, unrelated to the on-disk cache path) rather than exposing
//! `storybook_root`'s own layout.

use std::path::{Component, Path, PathBuf};

use axum::Router;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;

use crate::storybook::StorybookRegistry;

/// Builds the listener's whole router: no `/api/*`, no auth layer, no SPA
/// fallback — just this one route.
pub(crate) fn router(registry: std::sync::Arc<StorybookRegistry>) -> Router {
    Router::new()
        .route("/{build_id}/{*file}", get(serve_file))
        .with_state(registry)
}

/// The syntactic half of the path check (review "n4" split this out from
/// the full `safe_join` specifically so it stays a plain, synchronous, unit
/// -testable function — no filesystem access at all): rejects an empty
/// path, an absolute one, one with a `.`/`..` component, or one with an
/// empty or `.` segment (`a//b`, `a/./b`, a trailing `/` or `/.`) — checked
/// on the raw `/`-split, because `Path::components()` never yields those
/// (so the check below doesn't see them) and `canonicalize` then resolves
/// `iframe.html/` to `iframe.html` itself, while
/// [`is_iframe_html`]/[`is_index_html`], which look at the raw last
/// segment, saw `""` and let it dodge the 403. `rel` is
/// already percent-decoded by axum's own `{*file}` wildcard extraction.
/// Returns the syntactically-safe (but not yet existence/containment
/// -checked) joined path.
fn validated_join(root: &Path, rel: &str) -> Option<PathBuf> {
    if rel.is_empty() {
        return None;
    }
    if rel
        .split('/')
        .any(|segment| segment.is_empty() || segment == ".")
    {
        return None;
    }
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return None;
    }
    for component in rel_path.components() {
        if !matches!(component, Component::Normal(_)) {
            return None;
        }
    }
    Some(root.join(rel_path))
}

/// The containment half of the path check (review "n4"): resolves symlinks
/// on both `root` and `candidate` (a build's own `node_modules` could in
/// principle contain one) and confirms the result still starts with `root`
/// — same reasoning as `serpiff_core::refs::resolve_worktree_path`/the
/// blob route's own path checks (docs/design.md §2 "画像"). Runs the two
/// `canonicalize` calls via `tokio::fs` (review "n4": this is called from
/// an async handler, and `std::fs::canonicalize` is a blocking syscall) —
/// `None` if either path doesn't exist, or the resolved candidate escapes
/// `root`.
async fn resolve_within(root: &Path, candidate: &Path) -> Option<PathBuf> {
    let canonical_root = tokio::fs::canonicalize(root).await.ok()?;
    let canonical_candidate = tokio::fs::canonicalize(candidate).await.ok()?;
    canonical_candidate
        .starts_with(&canonical_root)
        .then_some(canonical_candidate)
}

/// [`validated_join`] followed by [`resolve_within`] — the full check
/// `serve_file` uses.
async fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    let candidate = validated_join(root, rel)?;
    resolve_within(root, &candidate).await
}

/// Whether `file`'s last path segment is `iframe.html` — the one
/// path `crates/app`'s own `on_navigation` allow-list lets a TOP-level
/// window navigation reach (docs/design.md §21 "web"/"別オリジン"). Used by
/// [`serve_file`]'s own `Sec-Fetch-Dest` check (review "s1") — a second,
/// server-side layer of the same defense, independent of the app's own
/// allow-list (a plain browser tab has no such allow-list at all). ASCII
/// case is ignored (#702): APFS is case-insensitive by default, so
/// `IFRAME.HTML` reads the very same file.
fn is_iframe_html(file: &str) -> bool {
    file.rsplit('/')
        .next()
        .is_some_and(|name| name.eq_ignore_ascii_case("iframe.html"))
}

/// Whether `file`'s last path segment is exactly `index.html` (Storybook's
/// manager page, wherever it sits in the build output). Used by
/// [`relaxes_csp`] (docs/design.md §21 "composition（`refs`）"). Judged on
/// the last segment only, like [`is_iframe_html`], but unlike it case-
/// sensitive on purpose (#702): this one drops the CSP, so not widening
/// what it matches is the safer side.
fn is_index_html(file: &str) -> bool {
    file.rsplit('/').next() == Some("index.html")
}

/// docs/design.md §21 "composition（`refs`）" (#214): whether this response
/// leaves out [`STORYBOOK_CSP`] — only for `index.html` requested with
/// `Sec-Fetch-Dest: document` (case-insensitive), i.e. the manager loaded as
/// a top-level page by "Open in browser". `index.html` loaded as a subframe
/// (`iframe`), with no `Sec-Fetch-Dest` at all, and every other file keep the
/// CSP. `Sec-Fetch-Site` is deliberately not consulted: "Open in browser"
/// is a load in the system browser, which can be `none`, `same-site` or
/// `cross-site`, so narrowing on it gains nothing (unlike
/// [`is_top_level_document_request`]'s `iframe.html` side, review "s1").
fn relaxes_csp(file: &str, headers: &HeaderMap) -> bool {
    is_index_html(file)
        && headers
            .get("sec-fetch-dest")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.eq_ignore_ascii_case("document"))
}

/// docs/design.md §21 "別オリジン" review "s1"/"a1": a request for
/// `iframe.html` whose `Sec-Fetch-Dest` header says `document` (a browser
/// sets this on the actual page load a tab/window performs, never on an
/// `<iframe src>` load — that one is tagged `iframe`) is refused with 403,
/// but ONLY when its `Sec-Fetch-Site` says the navigation came from
/// somewhere other than this exact origin or a direct user action
/// (`same-origin`/`none`) — a second, independent layer under
/// `crates/app`'s own `on_navigation` allow-list (which only ever lets an
/// `iframe.html` URL through on the assumption that it's the iframe's own
/// load, not a page replacing the whole window), guarding specifically
/// against serpiff's OWN main origin (a different port, same site —
/// `Sec-Fetch-Site: same-site`) or an outside site (`cross-site`)
/// top-level-navigating here.
///
/// **Review "a1"**: an earlier version 403'd on `Sec-Fetch-Dest: document`
/// alone, which also caught Storybook's own manager UI — its "Open in
/// isolation mode" feature (`sb-manager/runtime.js`'s `isolationModeTool`)
/// deliberately does `window.open(previewHref /* this same iframe.html
/// URL */, "_blank")` to open a story as its own top-level page, and that
/// new tab's own load IS a `Sec-Fetch-Dest: document` request — but with
/// `Sec-Fetch-Site: same-origin` (the manager's `index.html` and
/// `iframe.html` are served from the exact same origin), so it's now let
/// through same as always.
///
/// Every OTHER path (`index.html` in particular — what "Open in
/// browser"/a plain browser tab deliberately load top-level, docs/design.md
/// §21 "web") is unaffected regardless of `Sec-Fetch-Site` — a browser sets
/// `Sec-Fetch-Dest: document` on ANY top-level navigation, `index.html`
/// included, but this function only ever inspects that header for
/// `iframe.html`. A request with no `Sec-Fetch-Site` at all (curl, older
/// browsers, most non-browser HTTP clients) is let through unchanged —
/// this narrows what a MODERN BROWSER's own top-level navigation can reach;
/// it was never a complete guarantee against every possible client.
fn is_top_level_document_request(file: &str, headers: &HeaderMap) -> bool {
    if !is_iframe_html(file) {
        return false;
    }
    let dest_is_document = headers
        .get("sec-fetch-dest")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("document"));
    if !dest_is_document {
        return false;
    }
    headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| !v.eq_ignore_ascii_case("same-origin") && !v.eq_ignore_ascii_case("none"))
}

/// `frame-src 'self' blob: data:` — docs/design.md §21 "web" review "m6":
/// blocks a story's own content (an embedded video, or a NESTED `<iframe>`
/// a pathological story's own JS builds) from opening ANOTHER cross-origin
/// iframe inside this one. Without this, wry's `on_navigation` firing for a
/// subframe's own navigation (confirmed for macOS/Linux, docs/design.md
/// §21) would otherwise see that inner frame's cross-origin URL and bounce
/// the system browser open for it — with no click, no user intent, just a
/// story rendering. `'self'` keeps Storybook's own manager UI working (it
/// creates `iframe.html` itself, same origin, at runtime —
/// `sb-manager/runtime.js` in a real build); `blob:`/`data:` cover
/// addon bundles observed using `blob:` URLs (verified against a real
/// `storybook build` output, docs/design.md §21).
///
/// **Review "b4" correction**: `frame-src` governs NESTED browsing
/// contexts (`<iframe>`/`<frame>`) only — it has no effect on a
/// `window.open`-ed pop-up (a separate TOP-level browsing context, not a
/// frame). A pop-up a story's JS tries to open is refused for a completely
/// different reason: wry's `WebviewWindowBuilder` here never registers a
/// new-window/pop-up handler at all, so the underlying webview simply has
/// nothing to open it with. This CSP is unrelated to that.
///
/// **#214 (composition)**: Storybook's "composition" feature (`refs` in
/// `main.ts`, embedding a DIFFERENT Storybook instance — typically on
/// another origin — in the manager UI) needs `frame-src` open, so
/// [`relaxes_csp`] leaves this CSP off the top-level `index.html` that "Open
/// in browser" loads (docs/design.md §21 "composition（`refs`）"). `iframe.html`
/// — the app's own 2-up and the manager's own story preview — still carries
/// it, so an external iframe inside a story still does not appear.
const STORYBOOK_CSP: HeaderValue = HeaderValue::from_static("frame-src 'self' blob: data:");

/// `GET /<build id>/<file>`: the raw bytes of one file from that build's
/// output directory. 404 for an unknown build id (including one from a
/// process that has since restarted — build ids are per-process, per
/// [`StorybookRegistry`]'s own doc) or a path outside it. `X-Content-Type-Options:
/// nosniff` alongside a best-guess `Content-Type` (docs/design.md §21
/// "別オリジン") — the same [`crate::static_files::content_type_for`] the
/// main server's own embedded-asset fallback uses, so `index.html`/`.js`/
/// `.css`/etc. get the same correct types there and here. Every successful
/// response also carries `Content-Security-Policy: frame-src 'self' blob: data:`
/// ([`STORYBOOK_CSP`], review "m6") — except a top-level `index.html`
/// ([`relaxes_csp`], #214) — and, for `iframe.html` specifically, 403s
/// a request that looks like a TOP-level navigation rather than an iframe's
/// own load ([`is_top_level_document_request`], review "s1").
async fn serve_file(
    State(registry): State<std::sync::Arc<StorybookRegistry>>,
    AxumPath((build_id, file)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if is_top_level_document_request(&file, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(out_dir) = registry.output_dir_for(&build_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(path) = safe_join(&out_dir, &file).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(bytes) = tokio::fs::read(&path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let content_type = crate::static_files::content_type_for(&file);
    let mut response = (
        [
            (header::CONTENT_TYPE, content_type),
            (
                HeaderName::from_static("x-content-type-options"),
                HeaderValue::from_static("nosniff"),
            ),
        ],
        bytes,
    )
        .into_response();
    if !relaxes_csp(&file, &headers) {
        response
            .headers_mut()
            .insert(header::CONTENT_SECURITY_POLICY, STORYBOOK_CSP);
    }
    response
}

#[cfg(test)]
mod tests {
    use axum::body::to_bytes;
    use tower::ServiceExt;

    use super::*;

    // -- validated_join (pure, sync — review "n4") -----------------------

    #[test]
    fn validated_join_accepts_a_plain_relative_path() {
        let root = Path::new("/out");
        assert_eq!(
            validated_join(root, "iframe.html"),
            Some(root.join("iframe.html"))
        );
    }

    #[test]
    fn validated_join_accepts_a_nested_relative_path() {
        let root = Path::new("/out");
        assert_eq!(
            validated_join(root, "assets/app.js"),
            Some(root.join("assets/app.js"))
        );
    }

    #[test]
    fn validated_join_rejects_empty_and_dot_segments() {
        // #702: `Path::components()` drops these, so they would otherwise
        // resolve to the same file as `iframe.html` past the 403 check.
        let root = Path::new("/out");
        assert!(validated_join(root, "iframe.html/").is_none());
        assert!(validated_join(root, "iframe.html/.").is_none());
        assert!(validated_join(root, "a//b").is_none());
        assert!(validated_join(root, "a/./b").is_none());
    }

    #[test]
    fn validated_join_rejects_dotdot_absolute_and_empty() {
        let root = Path::new("/out");
        assert!(validated_join(root, "").is_none());
        assert!(validated_join(root, "/etc/passwd").is_none());
        assert!(validated_join(root, "../secret").is_none());
        assert!(validated_join(root, "assets/../../secret").is_none());
    }

    // -- resolve_within / safe_join (async, real filesystem) -------------

    #[tokio::test]
    async fn safe_join_accepts_a_plain_relative_path() {
        let tmp = tempfile::tempdir().expect("tempdir");
        std::fs::write(tmp.path().join("iframe.html"), "<html></html>").expect("write");
        let resolved = safe_join(tmp.path(), "iframe.html").await.expect("resolve");
        assert_eq!(
            resolved,
            std::fs::canonicalize(tmp.path().join("iframe.html")).unwrap()
        );
    }

    #[tokio::test]
    async fn safe_join_accepts_a_nested_relative_path() {
        let tmp = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(tmp.path().join("assets")).expect("mkdir");
        std::fs::write(tmp.path().join("assets/app.js"), "").expect("write");
        assert!(safe_join(tmp.path(), "assets/app.js").await.is_some());
    }

    #[tokio::test]
    async fn safe_join_rejects_a_path_that_does_not_exist() {
        let tmp = tempfile::tempdir().expect("tempdir");
        assert!(safe_join(tmp.path(), "missing.html").await.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn safe_join_rejects_a_symlink_that_escapes_the_output_directory() {
        let secret_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(secret_dir.path().join("secret.txt"), "top secret").expect("write");

        let out_dir = tempfile::tempdir().expect("tempdir");
        std::os::unix::fs::symlink(secret_dir.path(), out_dir.path().join("escape"))
            .expect("symlink");

        // Syntactically fine (no `..` component at all) — only the
        // containment check (resolving the symlink) catches this.
        assert!(
            safe_join(out_dir.path(), "escape/secret.txt")
                .await
                .is_none()
        );
    }

    // -- the real router, end to end (review "n9"(d)) --------------------

    /// Builds a registry and router with `out_dir` (which must already
    /// contain `index.json` — [`StorybookRegistry::status`]'s own
    /// `Ready`/disk check) registered under a fresh build id, returning
    /// that id for the test to build a request URI with.
    fn router_with_output(out_dir: &Path) -> (Router, String) {
        let registry = StorybookRegistry::new(std::sync::Arc::new(
            serpiff_core::session::SessionService::new(
                serpiff_core::store::Store::open_in_memory().expect("open in-memory store"),
                test_config(),
            ),
        ));
        let key = crate::storybook::BuildKey {
            repo_id: serpiff_core::store::RepoId(1),
            sha: "a".repeat(40).parse().expect("valid sha"),
            project_dir: String::new(),
        };
        let build_id = match registry.status(&key, out_dir) {
            crate::storybook::ObservedStatus::Ready { build_id } => build_id,
            other => panic!("expected Ready, got {other:?}"),
        };
        (router(registry), build_id)
    }

    fn test_config() -> serpiff_core::config::Config {
        serpiff_core::config::Config {
            port: 3939,
            poll_interval_secs: 60,
            worktree_root: std::env::temp_dir(),
            github_token: serpiff_core::config::TokenSource::Gh,
            max_diff_lines: 20_000,
            max_diff_bytes: 5 * 1024 * 1024,
            max_image_bytes: 10 * 1024 * 1024,
            lfs_cache_dir: std::env::temp_dir(),
            cargo_target_root: std::env::temp_dir(),
            kotlin_lsp_root: std::env::temp_dir(),
            swiftpm_scratch_root: std::env::temp_dir(),
            jdtls_data_root: std::env::temp_dir(),
            roslyn_artifacts_root: std::env::temp_dir(),
            clangd_data_root: std::env::temp_dir(),
            xcode_data_root: std::env::temp_dir(),
            lsp_orphans_root: std::env::temp_dir().join("lsp-orphans"),
            setup_logs_root: std::env::temp_dir().join("setup-logs"),
            storybook_root: std::env::temp_dir(),
            bot_avatars_root: std::env::temp_dir(),
            lsp: serpiff_core::config::LspConfigToml::default(),
            github_viewed_sync: true,
            max_commit_worktrees: 1,
            max_managed_worktrees: 3,
            develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
            suggestions: Default::default(),
        }
    }

    #[tokio::test]
    async fn serve_file_404s_for_an_unknown_build_id() {
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        let (router, _build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri("/not-a-real-build-id/index.json")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn serve_file_serves_a_known_file_with_nosniff_and_the_right_content_type() {
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), r#"{"v":5}"#).expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/index.json"))
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get("x-content-type-options")
                .expect("nosniff header"),
            "nosniff"
        );
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .expect("content-type"),
            "application/json"
        );
        let body = to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("read body");
        assert_eq!(body.as_ref(), br#"{"v":5}"#);
    }

    #[tokio::test]
    async fn serve_file_guesses_html_content_type_for_iframe_html() {
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("iframe.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/iframe.html"))
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert!(
            response.headers()[header::CONTENT_TYPE]
                .to_str()
                .unwrap()
                .starts_with("text/html")
        );
    }

    // -- is_top_level_document_request (pure, sync — review "s1"/"a1") ----

    fn headers_with(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.insert(
                HeaderName::from_bytes(name.as_bytes()).expect("valid header name"),
                HeaderValue::from_str(value).expect("valid header value"),
            );
        }
        headers
    }

    #[test]
    fn is_top_level_document_request_true_for_document_dest_from_a_same_site_origin() {
        // Review "a1": serpiff's own main origin — a different PORT, same
        // site (both `127.0.0.1`) — is exactly the case this exists to
        // catch, whether or not `crates/app`'s own `on_navigation`
        // allow-list already refused it (a plain browser tab has none).
        let headers = headers_with(&[
            ("sec-fetch-dest", "document"),
            ("sec-fetch-site", "same-site"),
        ]);
        assert!(is_top_level_document_request("iframe.html", &headers));
    }

    #[test]
    fn is_top_level_document_request_ignores_case_of_iframe_html() {
        // #702: APFS reads `IFRAME.HTML` as the same file as `iframe.html`.
        let headers = headers_with(&[
            ("sec-fetch-dest", "document"),
            ("sec-fetch-site", "cross-site"),
        ]);
        assert!(is_top_level_document_request("IFRAME.HTML", &headers));
        assert!(is_top_level_document_request("Iframe.Html", &headers));
        assert!(is_top_level_document_request("sub/IFRAME.HTML", &headers));
    }

    #[test]
    fn is_top_level_document_request_true_for_document_dest_from_a_cross_site_origin() {
        let headers = headers_with(&[
            ("sec-fetch-dest", "document"),
            ("sec-fetch-site", "cross-site"),
        ]);
        assert!(is_top_level_document_request("iframe.html", &headers));
    }

    #[test]
    fn is_top_level_document_request_false_for_document_dest_from_the_same_origin() {
        // Review "a1": Storybook's own manager UI "Open in isolation mode"
        // (`sb-manager/runtime.js`'s `isolationModeTool`) does
        // `window.open(previewHref, "_blank")` on this exact `iframe.html`
        // URL, from `index.html` on the SAME origin — that new tab's own
        // top-level load is `Sec-Fetch-Dest: document` but
        // `Sec-Fetch-Site: same-origin`, and must keep working.
        let headers = headers_with(&[
            ("sec-fetch-dest", "document"),
            ("sec-fetch-site", "same-origin"),
        ]);
        assert!(!is_top_level_document_request("iframe.html", &headers));
    }

    #[test]
    fn is_top_level_document_request_false_for_document_dest_with_site_none() {
        // A direct user action (typed URL, bookmark) — `none` means there
        // is no initiating origin to distrust at all.
        let headers = headers_with(&[("sec-fetch-dest", "document"), ("sec-fetch-site", "none")]);
        assert!(!is_top_level_document_request("iframe.html", &headers));
    }

    #[test]
    fn is_top_level_document_request_false_for_iframe_html_with_iframe_dest() {
        let headers = headers_with(&[
            ("sec-fetch-dest", "iframe"),
            ("sec-fetch-site", "cross-site"),
        ]);
        assert!(!is_top_level_document_request("iframe.html", &headers));
    }

    #[test]
    fn is_top_level_document_request_false_without_sec_fetch_site() {
        // `Sec-Fetch-Dest` alone, no `Sec-Fetch-Site` at all (an older
        // browser, or a client that only sends one of the two) — let
        // through: this check only ever narrows a MODERN browser's own
        // top-level navigation, never a guarantee against every client.
        let headers = headers_with(&[("sec-fetch-dest", "document")]);
        assert!(!is_top_level_document_request("iframe.html", &headers));
    }

    #[test]
    fn is_top_level_document_request_false_without_any_headers() {
        assert!(!is_top_level_document_request(
            "iframe.html",
            &HeaderMap::new()
        ));
    }

    #[test]
    fn is_top_level_document_request_false_for_other_paths_even_with_cross_site_document() {
        let headers = headers_with(&[
            ("sec-fetch-dest", "document"),
            ("sec-fetch-site", "cross-site"),
        ]);
        assert!(!is_top_level_document_request("index.html", &headers));
        assert!(!is_top_level_document_request("assets/app.js", &headers));
    }

    #[tokio::test]
    async fn serve_file_403s_a_cross_site_top_level_navigation_to_iframe_html() {
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("iframe.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/iframe.html"))
            .header("sec-fetch-dest", "document")
            .header("sec-fetch-site", "cross-site")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn serve_file_403s_a_cross_site_top_level_navigation_to_iframe_html_in_upper_case() {
        // #702: the file is lower case on disk; on APFS the upper-case URL
        // would still read it. The 403 comes before any file access.
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("iframe.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/IFRAME.HTML"))
            .header("sec-fetch-dest", "document")
            .header("sec-fetch-site", "cross-site")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn serve_file_404s_a_cross_site_top_level_navigation_to_iframe_html_with_a_trailing_slash()
     {
        // #702: `iframe.html/` must not reach the file (it used to resolve to
        // it and dodge the 403, which only looked at the raw last segment).
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("iframe.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/iframe.html/"))
            .header("sec-fetch-dest", "document")
            .header("sec-fetch-site", "cross-site")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn serve_file_403s_a_same_site_top_level_navigation_to_iframe_html() {
        // Review "a1": serpiff's own main origin, a different port on the
        // same site.
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("iframe.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/iframe.html"))
            .header("sec-fetch-dest", "document")
            .header("sec-fetch-site", "same-site")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn serve_file_allows_a_same_origin_top_level_navigation_to_iframe_html() {
        // Review "a1": Storybook's own "Open in isolation mode" — see
        // `is_top_level_document_request_false_for_document_dest_from_the_same_origin`'s
        // own doc.
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("iframe.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/iframe.html"))
            .header("sec-fetch-dest", "document")
            .header("sec-fetch-site", "same-origin")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .expect("csp header"),
            "frame-src 'self' blob: data:"
        );
    }

    #[tokio::test]
    async fn serve_file_allows_a_document_navigation_with_site_none() {
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("iframe.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/iframe.html"))
            .header("sec-fetch-dest", "document")
            .header("sec-fetch-site", "none")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::OK);
    }

    #[tokio::test]
    async fn serve_file_allows_iframe_html_without_a_document_sec_fetch_dest() {
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("iframe.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/iframe.html"))
            .header("sec-fetch-dest", "iframe")
            .header("sec-fetch-site", "cross-site")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::OK);
    }

    #[tokio::test]
    async fn serve_file_allows_a_cross_site_document_sec_fetch_dest_for_index_html() {
        // Any top-level load of `index.html` (a browser tab, "Open in
        // browser") is `Sec-Fetch-Dest: document` regardless of where it
        // came from — this route is simply never gated on `Sec-Fetch-Site`
        // at all for anything other than `iframe.html`.
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("index.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/index.html"))
            .header("sec-fetch-dest", "document")
            .header("sec-fetch-site", "cross-site")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::OK);
    }

    #[tokio::test]
    async fn serve_file_carries_the_frame_src_csp() {
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/index.json"))
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .expect("csp header"),
            "frame-src 'self' blob: data:"
        );
    }

    // -- relaxes_csp (pure, sync — #214) ----------------------------------

    #[test]
    fn relaxes_csp_true_for_index_html_with_document_dest() {
        assert!(relaxes_csp(
            "index.html",
            &headers_with(&[("sec-fetch-dest", "document")])
        ));
        assert!(relaxes_csp(
            "index.html",
            &headers_with(&[("sec-fetch-dest", "Document")])
        ));
    }

    #[test]
    fn relaxes_csp_false_for_index_html_with_iframe_dest() {
        assert!(!relaxes_csp(
            "index.html",
            &headers_with(&[("sec-fetch-dest", "iframe")])
        ));
    }

    #[test]
    fn relaxes_csp_false_for_index_html_without_sec_fetch_dest() {
        assert!(!relaxes_csp("index.html", &headers_with(&[])));
    }

    #[test]
    fn relaxes_csp_false_for_index_html_in_other_case() {
        // #702: unlike `is_iframe_html`, `is_index_html` stays case-sensitive.
        assert!(!relaxes_csp(
            "INDEX.HTML",
            &headers_with(&[("sec-fetch-dest", "document")])
        ));
    }

    #[test]
    fn relaxes_csp_false_for_iframe_html() {
        assert!(!relaxes_csp(
            "iframe.html",
            &headers_with(&[("sec-fetch-dest", "document")])
        ));
        assert!(!relaxes_csp(
            "iframe.html",
            &headers_with(&[("sec-fetch-dest", "iframe")])
        ));
    }

    #[test]
    fn relaxes_csp_false_for_other_files_even_with_document_dest() {
        assert!(!relaxes_csp(
            "assets/app.js",
            &headers_with(&[("sec-fetch-dest", "document")])
        ));
        assert!(!relaxes_csp(
            "index.json",
            &headers_with(&[("sec-fetch-dest", "document")])
        ));
    }

    #[test]
    fn relaxes_csp_judges_the_last_path_segment() {
        assert!(relaxes_csp(
            "foo/index.html",
            &headers_with(&[("sec-fetch-dest", "document")])
        ));
        assert!(!relaxes_csp(
            "index.html/foo.js",
            &headers_with(&[("sec-fetch-dest", "document")])
        ));
    }

    #[tokio::test]
    async fn serve_file_omits_the_csp_for_a_top_level_index_html() {
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("index.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/index.html"))
            .header("sec-fetch-dest", "document")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert!(
            response
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .is_none()
        );
        assert_eq!(
            response
                .headers()
                .get("x-content-type-options")
                .expect("nosniff"),
            "nosniff"
        );
        assert!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .expect("content type")
                .to_str()
                .expect("str")
                .starts_with("text/html")
        );
    }

    #[tokio::test]
    async fn serve_file_keeps_the_csp_for_index_html_loaded_as_an_iframe() {
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        std::fs::write(out_dir.path().join("index.html"), "<html></html>").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/index.html"))
            .header("sec-fetch-dest", "iframe")
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .expect("csp header"),
            "frame-src 'self' blob: data:"
        );
    }

    #[tokio::test]
    async fn serve_file_404s_for_a_path_traversal_attempt() {
        let out_dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(out_dir.path().join("index.json"), "{}").expect("write");
        let (router, build_id) = router_with_output(out_dir.path());

        // A literal `..` segment in the URI is normalized away by most HTTP
        // stacks before routing; percent-encoding it is what actually
        // reaches our own handler as a `{*file}` capture containing `..`.
        let request = axum::http::Request::builder()
            .uri(format!("/{build_id}/%2e%2e/%2e%2e/etc/passwd"))
            .body(axum::body::Body::empty())
            .expect("build request");
        let response = router.oneshot(request).await.expect("call router");
        assert_eq!(response.status(), axum::http::StatusCode::NOT_FOUND);
    }
}
