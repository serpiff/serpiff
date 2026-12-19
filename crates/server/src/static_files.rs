//! Serves the built web UI (`web/dist`, embedded via `rust-embed`) with an
//! SPA fallback: any GET/HEAD request that doesn't match a known asset (and,
//! by virtue of route matching, isn't `/api/*` — see `routes::router`'s
//! catch-all) serves `index.html` instead, so client-side routing works on
//! a hard refresh.
//!
//! `web/dist` may not exist in a checkout that hasn't run `npm run build`
//! yet (stage 4); `build.rs` creates it with a placeholder `index.html` in
//! that case, since `rust-embed` fails to compile against a missing folder.

use axum::http::{HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use rust_embed::EmbeddedFile;

use crate::error::ApiError;

#[derive(rust_embed::RustEmbed)]
#[folder = "../../web/dist"]
struct Assets;

/// `Cache-Control` for hashed, long-lived build output under `assets/`
/// (Vite's convention: filenames there are content-hashed, so a build never
/// needs to invalidate an old one — it just stops referencing it).
const ASSETS_CACHE_CONTROL: &str = "public, max-age=31536000, immutable";
/// `Cache-Control` for `index.html`: it references the (hashed) asset
/// files, so it must always be revalidated or a stale one could reference
/// assets from a build that's no longer served.
const INDEX_CACHE_CONTROL: &str = "no-cache";

/// Router fallback: serves an embedded static asset matching the request
/// path, or `index.html` for anything else. Only responds to GET/HEAD —
/// any other method gets this API's uniform JSON 405, same as an
/// unsupported method on a known route (see `crate::router`).
pub(crate) async fn fallback(method: Method, uri: Uri) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return ApiError::new(StatusCode::METHOD_NOT_ALLOWED, "method not allowed").into_response();
    }

    let Some(path) = decode_and_sanitize(uri.path()) else {
        return StatusCode::NOT_FOUND.into_response();
    };

    if let Some(file) = Assets::get(&path) {
        return asset_response(&path, file);
    }
    match Assets::get("index.html") {
        Some(file) => index_response(file),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Percent-decodes the request path and strips its leading `/`, rejecting
/// (`None`) anything containing a `..` segment — `rust-embed`'s `get` only
/// ever looks up an exact relative path within the embedded set, so a `..`
/// couldn't actually escape it, but there's no reason to let one reach
/// `Assets::get` at all.
fn decode_and_sanitize(raw_path: &str) -> Option<String> {
    let decoded = percent_encoding::percent_decode_str(raw_path).decode_utf8_lossy();
    let path = decoded.trim_start_matches('/');
    if path.split('/').any(|segment| segment == "..") {
        return None;
    }
    Some(path.to_string())
}

fn asset_response(path: &str, file: EmbeddedFile) -> Response {
    let content_type = content_type_for(path);
    let cache_control = if path.starts_with("assets/") {
        ASSETS_CACHE_CONTROL
    } else {
        INDEX_CACHE_CONTROL
    };
    (
        [
            (header::CONTENT_TYPE, content_type),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static(cache_control),
            ),
        ],
        file.data,
    )
        .into_response()
}

fn index_response(file: EmbeddedFile) -> Response {
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static(INDEX_CACHE_CONTROL),
            ),
        ],
        file.data,
    )
        .into_response()
}

/// Guesses `path`'s MIME type from its extension, appending `; charset=utf-8`
/// for any `text/*` type (HTML, CSS, JS-as-text, ...) so browsers don't have
/// to sniff the encoding.
pub(crate) fn content_type_for(path: &str) -> HeaderValue {
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let value = if mime.type_() == mime_guess::mime::TEXT {
        format!("{mime}; charset=utf-8")
    } else {
        mime.to_string()
    };
    HeaderValue::from_str(&value)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"))
}
