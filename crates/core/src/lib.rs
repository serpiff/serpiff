//! Domain logic for serpiff: git access, diffing, hashing.
//!
//! This crate knows nothing about HTTP/axum/SSE — it is meant to be usable
//! as-is from a future Tauri shell as well as from `serpiff-server`.

pub mod app_local_storage;
pub mod app_prefs;
pub mod app_windows;
pub mod bot;
pub mod bot_memory;
pub mod bot_tidy;
pub mod checks;
pub mod claude_chat;
pub mod clone;
pub mod commit_worktree;
pub mod config;
pub mod consent;
pub mod decls;
pub mod diff;
pub mod error;
pub mod generated;
pub mod git;
pub mod github;
pub mod hash;
pub mod image;
mod inline_similarity;
pub mod lfs;
pub mod look_around;
pub mod lsp;
pub mod lsp_update;
pub mod markdown;
pub mod migrate;
mod model;
pub mod onboarding;
pub mod questions;
pub mod refs;
pub mod rendered_diff;
pub mod resolve;
pub mod schedule;
pub mod server_file;
pub mod session;
pub mod standalone;
pub mod store;
pub mod storybook;
pub mod suggestions;
/// Throwaway git repo helpers for tests, also usable from other workspace
/// crates (e.g. `serpiff-server`'s integration tests) when the `test-util`
/// feature is enabled.
#[cfg(any(test, feature = "test-util"))]
pub mod test_util;
pub mod timestamp;
pub mod ui_zoom;
pub mod viewed_patterns;

pub use error::{Error, Result};
