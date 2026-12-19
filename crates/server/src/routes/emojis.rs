//! `GET /api/emojis`: the dictionary behind the `:name` completion in the
//! web UI's comment inputs (docs/design.md §19 「絵文字ショートコード」).

use std::sync::LazyLock;

use axum::Json;
use serde::Serialize;

/// One entry of `GET /api/emojis`.
#[derive(Debug, Serialize)]
pub(crate) struct EmojiEntry {
    pub emoji: &'static str,
    pub shortcodes: Vec<&'static str>,
}

/// Body of `GET /api/emojis`.
#[derive(Debug, Serialize)]
pub(crate) struct EmojiList {
    pub emojis: Vec<EmojiEntry>,
}

/// Built once: the data is static.
static LIST: LazyLock<serde_json::Value> = LazyLock::new(|| {
    let emojis = ::emojis::iter()
        .map(|e| EmojiEntry {
            emoji: e.as_str(),
            shortcodes: e.shortcodes().collect(),
        })
        .filter(|e| !e.shortcodes.is_empty())
        .collect();
    serde_json::to_value(EmojiList { emojis }).expect("emoji list serializes")
});

/// `GET /api/emojis`: the same `emojis` crate list comrak's `shortcodes`
/// extension renders from, in the crate's (Unicode) order, minus emoji
/// without a shortcode, so completion and display never disagree. Static
/// data: no session, no GitHub call.
pub(crate) async fn emojis() -> Json<serde_json::Value> {
    Json(LIST.clone())
}
