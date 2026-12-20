//! Conversions between `lsp_types`' wire shapes and this crate's own
//! [`Position`]/[`Range`]/[`Location`]/[`Hover`]/[`CallTarget`].
//!
//! Kept separate from `server.rs` (which owns the process and the actual
//! request/response round trips) so the normalization logic — hover's three
//! possible `contents` shapes, definition's three possible response shapes —
//! can be unit tested on its own, by constructing `lsp_types` values
//! directly, without spawning gopls.

use std::path::{Path, PathBuf};

use crate::error::{Error, Result};
use crate::types::{Location, Position, Range, SymbolKind};

pub(crate) fn position_to_lsp(pos: Position) -> lsp_types::Position {
    lsp_types::Position {
        line: pos.line,
        character: pos.character,
    }
}

fn position_from_lsp(pos: lsp_types::Position) -> Position {
    Position {
        line: pos.line,
        character: pos.character,
    }
}

pub(crate) fn range_from_lsp(range: lsp_types::Range) -> Range {
    Range {
        start: position_from_lsp(range.start),
        end: position_from_lsp(range.end),
    }
}

// `lsp_types` 0.97 dropped the `url` crate in favor of its own `Uri`
// newtype (a thin wrapper over `fluent_uri`), which has no
// `to_file_path`/`from_file_path` helpers the way `url::Url` used to. Both
// directions are implemented here instead, staying deliberately narrow:
// only the `file://<absolute-path>` shape gopls actually uses, encoded one
// path segment at a time with `percent_encoding` (needed for e.g. spaces or
// non-ASCII bytes in a path — see `core::git`'s "新 name — 日本語.txt"
// test fixture for why that's not a hypothetical case here).
const PATH_SEGMENT: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// Converts a `file://` URI into a path, rejecting anything else (gopls
/// only ever deals in local files, so a non-`file` URI would mean we
/// misunderstood the response).
///
/// Also rejects a non-empty host, e.g. `file://localhost/home/x/a.go`:
/// after stripping `file://`, that leaves `localhost/home/x/a.go`, which
/// doesn't start with `/`. Silently accepting it would build a *relative*
/// `PathBuf` (`localhost/home/x/a.go`) out of what's actually an absolute
/// path elsewhere — and per [`Location`]'s contract, a relative `path`
/// means "relative to root", so this would silently point at the wrong
/// file instead of failing loudly.
pub(crate) fn uri_to_path(uri: &lsp_types::Uri) -> Result<PathBuf> {
    let s = uri.as_str();
    let rest = s
        .strip_prefix("file://")
        .ok_or_else(|| Error::Protocol(format!("non-file uri from gopls: {s}")))?;
    if !rest.starts_with('/') {
        return Err(Error::Protocol(format!(
            "file uri from gopls has a non-empty host, which this crate doesn't support: {s}"
        )));
    }
    let decoded = percent_encoding::percent_decode_str(rest)
        .decode_utf8()
        .map_err(|e| Error::Protocol(format!("invalid percent-encoding in uri {s:?}: {e}")))?;
    let decoded = decoded.into_owned();
    // Only on Windows: `/c:/x` must stay a plain (if odd) Unix path.
    #[cfg(windows)]
    let decoded = windows_drive_path(decoded);

    Ok(PathBuf::from(decoded))
}

/// Turns the percent-decoded path of a `file://` URI into a Windows drive
/// path, when it is one.
///
/// gopls (and any well-behaved LSP client) sends drive-letter paths as
/// `file:///c%3A/x/a.go` — a lowercase drive letter, with the colon
/// percent-encoded (`:` is a URI-reserved character) — but the unencoded
/// `file:///C:/x/a.go` form is accepted too. Either way, after decoding
/// this is `/<letter>:/...`; the leading slash is the URI's path root, not
/// part of the Windows path, so it is dropped. The drive letter is
/// uppercased as well: `Path` comparisons already ignore drive-letter case
/// (so `strip_prefix` against the canonicalized root works either way),
/// but the *string* form — `DeclRef.path` for a location outside the
/// worktree, which is what the UI shows — should match the `C:` spelling
/// `std::fs::canonicalize` produces. Anything else is returned untouched,
/// including a bare `file:///C:` with nothing after the drive: dropping
/// its slash would yield the drive-*relative* `C:`, which per [`Location`]'s
/// contract would then be read as root-relative.
#[cfg(windows)]
fn windows_drive_path(decoded: String) -> String {
    let bytes = decoded.as_bytes();
    let is_drive_path = bytes.len() >= 4
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && bytes[3] == b'/';
    if !is_drive_path {
        return decoded;
    }
    let mut path = decoded[1..].to_string();
    path.replace_range(0..1, &path[0..1].to_ascii_uppercase());
    path
}

/// Builds a `file://` URI for `path`, which must be absolute (LSP requires
/// this; a relative path has no well-defined URI).
pub(crate) fn path_to_file_uri(path: &Path) -> Result<lsp_types::Uri> {
    if !path.is_absolute() {
        return Err(Error::Protocol(format!(
            "cannot build a file uri for {path:?} (not absolute)"
        )));
    }
    let mut encoded = String::from("file://");
    for component in path.components() {
        match component {
            std::path::Component::RootDir => {}
            // Windows absolute paths carry their drive letter as a
            // `Prefix` component instead of being embedded in `RootDir` —
            // `Disk` for the ordinary `C:\...` form, `VerbatimDisk` for the
            // `\\?\C:\...` form `std::fs::canonicalize` returns on
            // Windows. Both become `/<DRIVE>:` right after `file://`, e.g.
            // `C:\Users\x\a.go` -> `file:///C:/Users/x/a.go`. Any other
            // prefix kind (a UNC share, say) has no meaningful `file://`
            // form this crate needs to support, so it's the same
            // `Protocol` error as an unsupported component below.
            std::path::Component::Prefix(prefix) => match prefix.kind() {
                std::path::Prefix::Disk(disk) | std::path::Prefix::VerbatimDisk(disk) => {
                    encoded.push('/');
                    encoded.push(disk as char);
                    encoded.push(':');
                }
                _ => {
                    return Err(Error::Protocol(format!(
                        "unsupported path component {component:?} in {path:?}"
                    )));
                }
            },
            std::path::Component::Normal(segment) => {
                // `to_str` (not `to_string_lossy`): a lossy conversion would
                // silently build a URI for a *different* filename than the
                // one actually on disk if `segment` isn't valid UTF-8 (a
                // real possibility for a `PathBuf` on Unix, which allows
                // arbitrary bytes) — better to fail than hand gopls a path
                // that doesn't exist.
                let segment = segment.to_str().ok_or_else(|| {
                    Error::Protocol(format!(
                        "path {path:?} is not valid utf-8, cannot build a file uri for it"
                    ))
                })?;
                encoded.push('/');
                encoded.push_str(
                    &percent_encoding::utf8_percent_encode(segment, PATH_SEGMENT).to_string(),
                );
            }
            other => {
                // A canonicalized absolute path never has these; be
                // defensive rather than silently produce a bad uri.
                return Err(Error::Protocol(format!(
                    "unsupported path component {other:?} in {path:?}"
                )));
            }
        }
    }
    encoded
        .parse::<lsp_types::Uri>()
        .map_err(|e| Error::Protocol(format!("invalid uri for {path:?}: {e}")))
}

/// Strips Windows' `\\?\` "verbatim" prefix (e.g. `\\?\C:\x` -> `C:\x`),
/// which `Path::canonicalize` prepends on Windows. `path_to_file_uri`
/// already renders a `VerbatimDisk` prefix the same as a plain `Disk` one
/// (so building a URI from a verbatim path is not itself a problem), but
/// [`crate::server::LspServer`] also keeps a canonicalized root around to
/// `strip_prefix` gopls' response locations against (see
/// `LspServer::text_document_position_params`'s doc comment) — and
/// `uri_to_path` never produces a verbatim path (gopls' URIs don't carry
/// one), so a root that still had one would silently fail every
/// `strip_prefix` and every location would come back absolute instead of
/// root-relative. A no-op on Unix, and on any non-`VerbatimDisk` prefix
/// (a `\\?\UNC\...` path, say — `path_to_file_uri` rejects those anyway).
/// Only the prefix is rewritten: a verbatim path keeps `.` and `..`
/// components as-is, and so does this (rather than resolving them and
/// handing back a different path under the guise of "just" a strip).
#[cfg(windows)]
pub(crate) fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    use std::path::{Component, Prefix};

    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return path.to_path_buf();
    };
    let Prefix::VerbatimDisk(disk) = prefix.kind() else {
        return path.to_path_buf();
    };
    let mut result = PathBuf::from(format!("{}:\\", disk as char));
    for component in components {
        // Every component but the root (already in `result`) is pushed
        // verbatim — `.`/`..` included, so nothing gets resolved here.
        if !matches!(component, Component::RootDir) {
            result.push(component.as_os_str());
        }
    }
    result
}

/// `path` made relative to `root`, or `path` itself (as returned) when it
/// isn't under `root`.
///
/// `root` is the symlink-resolved form (`canonical_path`), but a language
/// server may return paths without resolving links (sourcekit-lsp answers
/// `/var/folders/...` where `root` is `/private/var/folders/...`, #1648;
/// docs/design.md §8). So a plain `strip_prefix(root)` is tried first, which
/// asks the file system nothing; only when that fails is `path` resolved with
/// `canonical_path` and tried again. A path that can't be resolved or that
/// resolves outside `root` stays as the server returned it.
pub(crate) fn relative_to_root(path: PathBuf, root: &Path) -> PathBuf {
    if let Ok(relative) = path.strip_prefix(root) {
        return relative.to_path_buf();
    }
    match crate::canonical_path(&path).strip_prefix(root) {
        Ok(relative) => relative.to_path_buf(),
        Err(_) => path,
    }
}

/// Converts one `lsp_types::Location` to our own [`Location`], making
/// `path` relative to `root` when it falls under it (see [`Location`]'s
/// doc comment for why the two cases are distinguished at all).
pub(crate) fn location_from_lsp(loc: lsp_types::Location, root: &Path) -> Result<Location> {
    let path = relative_to_root(uri_to_path(&loc.uri)?, root);
    Ok(Location {
        path,
        range: range_from_lsp(loc.range),
        // A plain `lsp_types::Location` (as opposed to a `LocationLink`)
        // carries no separate "fuller range" — see `Location::target_range`'s
        // own doc. `normalize_definition`'s `Link` branch sets this
        // separately, straight from the wire `LocationLink`, rather than
        // going through this function for that case.
        target_range: None,
    })
}

/// Flattens `textDocument/hover`'s `contents` — a `MarkedString`, a
/// `MarkedString[]`, or a `MarkupContent`, per the LSP spec's evolution of
/// this field — down to one markdown string. gopls sends `MarkupContent`
/// (we ask for markdown in our declared capabilities), but a well-behaved
/// client accepts all three regardless of what it asked for.
pub(crate) fn normalize_hover_contents(contents: lsp_types::HoverContents) -> String {
    match contents {
        lsp_types::HoverContents::Scalar(marked) => marked_string_to_markdown(marked),
        lsp_types::HoverContents::Array(items) => items
            .into_iter()
            .map(marked_string_to_markdown)
            .collect::<Vec<_>>()
            .join("\n\n"),
        lsp_types::HoverContents::Markup(markup) => markup.value,
    }
}

fn marked_string_to_markdown(marked: lsp_types::MarkedString) -> String {
    match marked {
        lsp_types::MarkedString::String(s) => s,
        lsp_types::MarkedString::LanguageString(ls) => {
            format!("```{}\n{}\n```", ls.language, ls.value)
        }
    }
}

/// Whether `uri` is a `file://` URI — [`normalize_definition`]'s own gate
/// (docs/design.md §8 "definition（全言語の変更）", Issue #245): a
/// definition location with any other scheme (kotlin-lsp's own `jar:///…
/// .jar!/…` for a standard-library source) is dropped rather than turned
/// into an [`Error::Protocol`] that would fail the WHOLE request — see that
/// function's own doc.
///
/// `pub(crate)` (review fix b1): `crate::server::LspServer::outgoing_calls`
/// applies this SAME gate to a `callHierarchy/outgoingCalls` response's own
/// `to.uri` — docs/design.md §8 "Kotlin" → "Calls（§12、全言語の変更）", the
/// Calls counterpart of `definition`'s own rule: one `jar:` callee (a
/// stdlib function's own call target) must not fail the WHOLE Calls
/// request with a Protocol error.
pub(crate) fn is_file_uri(uri: &lsp_types::Uri) -> bool {
    uri.as_str().starts_with("file://")
}

/// Normalizes `textDocument/definition`'s three possible response shapes —
/// a single [`lsp_types::Location`], a `Location[]`, or a `LocationLink[]`
/// — to one `Vec<Location>`. `range` is always `target_selection_range` for
/// a `LocationLink` (the callee's name span, matching what a plain
/// `Location` response would have pointed at) — but, review fix r1
/// (2026-09-27, docs/design.md §12): unlike the version of this function
/// that shipped before, `target_range` (the callee's WHOLE declaration,
/// tsc's own) is no longer discarded — it's carried into
/// [`Location::target_range`], for `core::refs` to narrow a nested
/// declaration reference's display with. A plain `Location`/`Location[]`
/// response (gopls, jdtls, Roslyn, kotlin-lsp and sourcekit-lsp, as far as this
/// crate has observed) has no such fuller range to carry, so those go
/// through [`location_from_lsp`] unchanged (`target_range: None`).
///
/// A location whose URI isn't `file://` ([`is_file_uri`]) is silently
/// DROPPED, not turned into an error (docs/design.md §8 "definition（全言語
/// の変更）", Issue #245): kotlin-lsp answers a standard-library definition
/// with a `jar:///…-sources.jar!/…` URI, which [`uri_to_path`] used to
/// reject with [`Error::Protocol`] — failing the ENTIRE `definition`
/// request (503) even when other, real `file://` targets were also present.
/// Treated the same as "no definition here" instead: this affects every
/// language uniformly (gopls/tsc/rust-analyzer have never been observed to
/// answer with anything but `file://`, so this is a no-op for them).
pub(crate) fn normalize_definition(
    response: Option<lsp_types::GotoDefinitionResponse>,
    root: &Path,
) -> Result<Vec<Location>> {
    match response {
        None => Ok(Vec::new()),
        Some(lsp_types::GotoDefinitionResponse::Scalar(loc)) => {
            if !is_file_uri(&loc.uri) {
                return Ok(Vec::new());
            }
            Ok(vec![location_from_lsp(loc, root)?])
        }
        Some(lsp_types::GotoDefinitionResponse::Array(locs)) => locs
            .into_iter()
            .filter(|loc| is_file_uri(&loc.uri))
            .map(|loc| location_from_lsp(loc, root))
            .collect(),
        Some(lsp_types::GotoDefinitionResponse::Link(links)) => links
            .into_iter()
            .filter(|link| is_file_uri(&link.target_uri))
            .map(|link| {
                let mut loc = location_from_lsp(
                    lsp_types::Location {
                        uri: link.target_uri,
                        range: link.target_selection_range,
                    },
                    root,
                )?;
                loc.target_range = Some(range_from_lsp(link.target_range));
                Ok(loc)
            })
            .collect(),
    }
}

/// Converts a `CallHierarchyItem.kind` to this crate's own [`SymbolKind`] —
/// only the kinds [`SymbolKind::is_constructor_like`]/
/// [`SymbolKind::is_value_like`] check for get their own variant (Issue
/// #164's `ENUM_MEMBER`/`STRUCT`, Issue #245's `PROPERTY`/`FIELD`/
/// `VARIABLE`/`CONSTANT`; Issue #55's `FILE`/`MODULE`); everything else becomes [`SymbolKind::Other`].
pub(crate) fn symbol_kind_from_lsp(kind: lsp_types::SymbolKind) -> SymbolKind {
    match kind {
        lsp_types::SymbolKind::ENUM_MEMBER => SymbolKind::EnumMember,
        lsp_types::SymbolKind::STRUCT => SymbolKind::Struct,
        lsp_types::SymbolKind::PROPERTY => SymbolKind::Property,
        lsp_types::SymbolKind::FIELD => SymbolKind::Field,
        lsp_types::SymbolKind::VARIABLE => SymbolKind::Variable,
        lsp_types::SymbolKind::CONSTANT => SymbolKind::Constant,
        lsp_types::SymbolKind::FILE => SymbolKind::File,
        lsp_types::SymbolKind::MODULE => SymbolKind::Module,
        _ => SymbolKind::Other,
    }
}

/// Parses a JSON-RPC response body into `T`. This crate's [`Error`] has no
/// dedicated "bad JSON" variant (see its doc comment), so a shape mismatch
/// becomes [`Error::Protocol`] — `context` names the method, for the
/// message.
pub(crate) fn parse_response<T: serde::de::DeserializeOwned>(
    value: serde_json::Value,
    context: &str,
) -> Result<T> {
    serde_json::from_value(value)
        .map_err(|e| Error::Protocol(format!("unexpected {context} response: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lsp_types::{
        GotoDefinitionResponse, HoverContents, LanguageString, Location as LspLocation,
        LocationLink, MarkedString, MarkupContent, MarkupKind, Position as LspPosition,
        Range as LspRange, Uri,
    };

    fn range(a: u32, b: u32, c: u32, d: u32) -> LspRange {
        LspRange {
            start: LspPosition {
                line: a,
                character: b,
            },
            end: LspPosition {
                line: c,
                character: d,
            },
        }
    }

    fn file_uri(path: &str) -> Uri {
        path_to_file_uri(Path::new(path)).unwrap()
    }

    /// Prefixes `path` with a drive letter on Windows, where a bare
    /// `/root`-style path isn't absolute (no drive, no `\\?\`) the way it
    /// is on Unix — `path_to_file_uri`'s `is_absolute` check would reject
    /// it as given. A no-op on Unix, so these tests exercise the same
    /// "some absolute path" shape on both, just spelled per host.
    #[cfg(windows)]
    fn abs(path: &str) -> String {
        format!("C:{path}")
    }
    #[cfg(not(windows))]
    fn abs(path: &str) -> String {
        path.to_string()
    }

    #[test]
    fn symbol_kind_class_and_constructor_are_ordinary_calls() {
        // Issue #269, docs/design.md §8 "Java" → "Calls（§12）": jdtls reports
        // a constructor call as CONSTRUCTOR (9, explicit) or CLASS (5,
        // implicit). Both stay `Other` — neither constructor-like nor
        // value-like — so `calls` keeps them.
        for kind in [
            lsp_types::SymbolKind::CLASS,
            lsp_types::SymbolKind::CONSTRUCTOR,
        ] {
            let converted = symbol_kind_from_lsp(kind);
            assert_eq!(converted, SymbolKind::Other, "{kind:?}");
            assert!(!converted.is_constructor_like() && !converted.is_value_like());
        }
    }

    #[test]
    fn hover_contents_scalar_string() {
        let contents = HoverContents::Scalar(MarkedString::String("plain".to_string()));
        assert_eq!(normalize_hover_contents(contents), "plain");
    }

    #[test]
    fn hover_contents_scalar_language_string_becomes_a_fenced_block() {
        let contents = HoverContents::Scalar(MarkedString::LanguageString(LanguageString {
            language: "go".to_string(),
            value: "func Foo()".to_string(),
        }));
        assert_eq!(normalize_hover_contents(contents), "```go\nfunc Foo()\n```");
    }

    #[test]
    fn hover_contents_array_joins_with_blank_line() {
        let contents = HoverContents::Array(vec![
            MarkedString::String("first".to_string()),
            MarkedString::String("second".to_string()),
        ]);
        assert_eq!(normalize_hover_contents(contents), "first\n\nsecond");
    }

    #[test]
    fn hover_contents_markup_uses_its_value_as_is() {
        let contents = HoverContents::Markup(MarkupContent {
            kind: MarkupKind::Markdown,
            value: "**bold**".to_string(),
        });
        assert_eq!(normalize_hover_contents(contents), "**bold**");
    }

    #[test]
    fn definition_none_is_empty() {
        let locations = normalize_definition(None, Path::new(&abs("/root"))).unwrap();
        assert!(locations.is_empty());
    }

    #[test]
    fn definition_scalar_location() {
        let response = GotoDefinitionResponse::Scalar(LspLocation {
            uri: file_uri(&abs("/root/pkg/a.go")),
            range: range(1, 2, 1, 5),
        });
        let locations = normalize_definition(Some(response), Path::new(&abs("/root"))).unwrap();
        assert_eq!(locations.len(), 1);
        assert_eq!(locations[0].path, Path::new("pkg/a.go"));
        assert_eq!(locations[0].range.start.line, 1);
    }

    #[test]
    fn definition_array_of_locations() {
        let response = GotoDefinitionResponse::Array(vec![
            LspLocation {
                uri: file_uri(&abs("/root/a.go")),
                range: range(0, 0, 0, 1),
            },
            LspLocation {
                uri: file_uri(&abs("/root/b.go")),
                range: range(2, 0, 2, 1),
            },
        ]);
        let locations = normalize_definition(Some(response), Path::new(&abs("/root"))).unwrap();
        assert_eq!(locations.len(), 2);
        assert_eq!(locations[0].path, Path::new("a.go"));
        assert_eq!(locations[1].path, Path::new("b.go"));
    }

    #[test]
    fn definition_location_links_use_target_selection_range() {
        let response = GotoDefinitionResponse::Link(vec![LocationLink {
            origin_selection_range: None,
            target_uri: file_uri(&abs("/root/a.go")),
            target_range: range(10, 0, 20, 1),
            target_selection_range: range(10, 5, 10, 8),
        }]);
        let locations = normalize_definition(Some(response), Path::new(&abs("/root"))).unwrap();
        assert_eq!(locations.len(), 1);
        assert_eq!(locations[0].range.start.line, 10);
        assert_eq!(locations[0].range.start.character, 5);
        assert_eq!(locations[0].range.end.character, 8);
    }

    #[test]
    fn location_outside_root_stays_absolute() {
        let response = GotoDefinitionResponse::Scalar(LspLocation {
            uri: file_uri(&abs("/usr/local/go/src/fmt/print.go")),
            range: range(0, 0, 0, 1),
        });
        let locations = normalize_definition(Some(response), Path::new(&abs("/root"))).unwrap();
        assert_eq!(
            locations[0].path,
            Path::new(&abs("/usr/local/go/src/fmt/print.go"))
        );
    }

    /// Issue #245, docs/design.md §8 "definition（全言語の変更）": a `jar:`
    /// URI (kotlin-lsp's own shape for a standard-library definition) is
    /// dropped, not turned into an error.
    #[test]
    fn definition_scalar_with_a_non_file_uri_is_dropped_not_an_error() {
        let uri: Uri = "jar:///home/u/.m2/kotlin-stdlib-sources.jar!/_Collections.kt"
            .parse()
            .unwrap();
        let response = GotoDefinitionResponse::Scalar(LspLocation {
            uri,
            range: range(0, 0, 0, 1),
        });
        let locations = normalize_definition(Some(response), Path::new(&abs("/root"))).unwrap();
        assert_eq!(locations, Vec::new());
    }

    #[test]
    fn definition_array_drops_only_the_non_file_entries() {
        let jar_uri: Uri = "jar:///home/u/.m2/kotlin-stdlib-sources.jar!/_Collections.kt"
            .parse()
            .unwrap();
        let response = GotoDefinitionResponse::Array(vec![
            LspLocation {
                uri: jar_uri,
                range: range(0, 0, 0, 1),
            },
            LspLocation {
                uri: file_uri(&abs("/root/a.go")),
                range: range(2, 0, 2, 1),
            },
        ]);
        let locations = normalize_definition(Some(response), Path::new(&abs("/root"))).unwrap();
        assert_eq!(locations.len(), 1);
        assert_eq!(locations[0].path, Path::new("a.go"));
    }

    #[test]
    fn definition_link_with_a_non_file_target_uri_is_dropped() {
        let jar_uri: Uri = "jar:///home/u/.m2/kotlin-stdlib-sources.jar!/_Collections.kt"
            .parse()
            .unwrap();
        let response = GotoDefinitionResponse::Link(vec![LocationLink {
            origin_selection_range: None,
            target_uri: jar_uri,
            target_range: range(0, 0, 1, 0),
            target_selection_range: range(0, 0, 0, 1),
        }]);
        let locations = normalize_definition(Some(response), Path::new(&abs("/root"))).unwrap();
        assert_eq!(locations, Vec::new());
    }

    #[test]
    fn symbol_kind_from_lsp_recognizes_enum_member_and_struct() {
        assert_eq!(
            symbol_kind_from_lsp(lsp_types::SymbolKind::ENUM_MEMBER),
            SymbolKind::EnumMember
        );
        assert_eq!(
            symbol_kind_from_lsp(lsp_types::SymbolKind::STRUCT),
            SymbolKind::Struct
        );
    }

    #[test]
    fn symbol_kind_from_lsp_folds_everything_else_into_other() {
        // A representative sample, not exhaustive: `Function`/`Method` (the
        // ordinary case for a real call) and a couple of kinds that are
        // neither constructor-like nor value-like.
        for kind in [
            lsp_types::SymbolKind::FUNCTION,
            lsp_types::SymbolKind::METHOD,
            lsp_types::SymbolKind::CLASS,
            lsp_types::SymbolKind::CONSTRUCTOR,
            lsp_types::SymbolKind::ENUM,
        ] {
            assert_eq!(symbol_kind_from_lsp(kind), SymbolKind::Other, "{kind:?}");
        }
    }

    #[test]
    fn symbol_kind_from_lsp_recognizes_file_and_module() {
        // Issue #55: tsc's caller for a top-level / anonymous-callback call.
        assert_eq!(
            symbol_kind_from_lsp(lsp_types::SymbolKind::FILE),
            SymbolKind::File
        );
        assert_eq!(
            symbol_kind_from_lsp(lsp_types::SymbolKind::MODULE),
            SymbolKind::Module
        );
        assert!(SymbolKind::File.is_file_like());
        assert!(SymbolKind::Module.is_file_like());
        assert!(!SymbolKind::Other.is_file_like());
    }

    #[test]
    fn symbol_kind_from_lsp_recognizes_property_field_variable_and_constant() {
        // Issue #245, docs/design.md §8 "Kotlin" → "Calls（§12、全言語の
        // 変更）": kotlin-lsp's own wire `SymbolKind` values 7/8/13/14.
        assert_eq!(
            symbol_kind_from_lsp(lsp_types::SymbolKind::PROPERTY),
            SymbolKind::Property
        );
        assert_eq!(
            symbol_kind_from_lsp(lsp_types::SymbolKind::FIELD),
            SymbolKind::Field
        );
        assert_eq!(
            symbol_kind_from_lsp(lsp_types::SymbolKind::VARIABLE),
            SymbolKind::Variable
        );
        assert_eq!(
            symbol_kind_from_lsp(lsp_types::SymbolKind::CONSTANT),
            SymbolKind::Constant
        );
    }

    #[test]
    fn is_constructor_like_is_true_only_for_enum_member_and_struct() {
        assert!(SymbolKind::EnumMember.is_constructor_like());
        assert!(SymbolKind::Struct.is_constructor_like());
        assert!(!SymbolKind::Other.is_constructor_like());
        assert!(!SymbolKind::Property.is_constructor_like());
    }

    #[test]
    fn is_value_like_is_true_only_for_property_field_variable_and_constant() {
        assert!(SymbolKind::Property.is_value_like());
        assert!(SymbolKind::Field.is_value_like());
        assert!(SymbolKind::Variable.is_value_like());
        assert!(SymbolKind::Constant.is_value_like());
        assert!(!SymbolKind::Other.is_value_like());
        assert!(!SymbolKind::EnumMember.is_value_like());
        assert!(!SymbolKind::Struct.is_value_like());
    }

    #[test]
    fn parse_response_maps_shape_mismatch_to_protocol_error() {
        let value = serde_json::json!({"not": "a hover"});
        let result: Result<Option<lsp_types::Location>> = parse_response(value, "test");
        assert!(matches!(result, Err(Error::Protocol(_))));
    }

    #[test]
    fn uri_to_path_rejects_a_non_empty_host() {
        let uri: Uri = "file://localhost/home/x/a.go".parse().unwrap();
        match uri_to_path(&uri) {
            Err(Error::Protocol(msg)) => assert!(msg.contains("host"), "message was: {msg}"),
            other => panic!("expected Protocol error, got {other:?}"),
        }
    }

    #[test]
    fn uri_to_path_accepts_the_empty_host_form() {
        let uri: Uri = "file:///home/x/a.go".parse().unwrap();
        assert_eq!(uri_to_path(&uri).unwrap(), Path::new("/home/x/a.go"));
    }

    #[cfg(unix)]
    #[test]
    fn path_to_file_uri_rejects_non_utf8_paths() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;

        // 0xFF is not valid UTF-8 in any position.
        let bad = OsStr::from_bytes(b"/root/\xff.go");
        match path_to_file_uri(Path::new(bad)) {
            Err(Error::Protocol(msg)) => assert!(msg.contains("utf-8"), "message was: {msg}"),
            other => panic!("expected Protocol error, got {other:?}"),
        }
    }

    #[cfg(windows)]
    #[test]
    fn path_to_file_uri_rejects_non_utf8_paths() {
        use std::ffi::OsString;
        use std::os::windows::ffi::OsStringExt;

        // 0xD800 is an unpaired UTF-16 surrogate, not valid in any UTF-16
        // string (and so not representable as UTF-8 either) — the Windows
        // analogue of the `#[cfg(unix)]` test of the same name above, since `OsStr::from_bytes` (arbitrary bytes) is Unix-only:
        // `OsString` on Windows is WTF-8-over-UTF-16 instead, so an
        // invalid *string* has to be built from invalid UTF-16 units.
        let bad = OsString::from_wide(&[0x0043, 0x003A, 0x005C, 0xD800, 0x002E, 0x0067, 0x006F]);
        match path_to_file_uri(Path::new(&bad)) {
            Err(Error::Protocol(msg)) => assert!(msg.contains("utf-8"), "message was: {msg}"),
            other => panic!("expected Protocol error, got {other:?}"),
        }
    }

    #[cfg(windows)]
    #[test]
    fn path_to_file_uri_converts_a_windows_drive_path() {
        let uri = path_to_file_uri(Path::new(r"C:\Users\x\a.go")).unwrap();
        assert_eq!(uri.as_str(), "file:///C:/Users/x/a.go");
    }

    #[cfg(windows)]
    #[test]
    fn path_to_file_uri_strips_the_verbatim_prefix() {
        // The `\\?\C:\...` form `std::fs::canonicalize` returns on
        // Windows must produce the same uri as the plain form.
        let uri = path_to_file_uri(Path::new(r"\\?\C:\x\a.go")).unwrap();
        assert_eq!(uri.as_str(), "file:///C:/x/a.go");
    }

    #[cfg(windows)]
    #[test]
    fn uri_to_path_decodes_gopls_lowercase_percent_encoded_drive() {
        let uri: Uri = "file:///c%3A/x/a.go".parse().unwrap();
        assert_eq!(uri_to_path(&uri).unwrap(), Path::new(r"C:\x\a.go"));
    }

    #[cfg(windows)]
    #[test]
    fn uri_to_path_decodes_an_uppercase_unencoded_drive() {
        let uri: Uri = "file:///C:/x/a.go".parse().unwrap();
        assert_eq!(uri_to_path(&uri).unwrap(), Path::new(r"C:\x\a.go"));
    }

    #[cfg(windows)]
    #[test]
    fn uri_to_path_leaves_a_bare_drive_alone() {
        // Nothing after the drive: dropping the slash would give the
        // drive-*relative* `C:`, which `Location` would read as
        // root-relative. Keep the (odd but absolute-looking) `/C:` instead.
        let uri: Uri = "file:///C:".parse().unwrap();
        assert_eq!(uri_to_path(&uri).unwrap(), Path::new("/C:"));
    }

    #[cfg(windows)]
    #[test]
    fn strip_verbatim_prefix_rewrites_only_the_prefix() {
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\x\a.go")),
            Path::new(r"C:\x\a.go")
        );
        // `..` is kept, not resolved: a verbatim path keeps it as a
        // component and so must the stripped one.
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\x\..\b")),
            Path::new(r"C:\x\..\b")
        );
        // Not a `VerbatimDisk` prefix: untouched.
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\UNC\srv\share\a.go")),
            Path::new(r"\\?\UNC\srv\share\a.go")
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"C:\x\a.go")),
            Path::new(r"C:\x\a.go")
        );
    }

    #[cfg(target_os = "macos")]
    mod symlinked_root {
        use super::*;

        /// A temp dir under `/var/tmp` (`/var` links to `/private/var`, and the
        /// place does not depend on TMPDIR), and its resolved form.
        fn temp_in_var() -> tempfile::TempDir {
            tempfile::Builder::new().tempdir_in("/var/tmp").unwrap()
        }

        fn dirs() -> (tempfile::TempDir, PathBuf) {
            let dir = temp_in_var();
            assert!(
                !dir.path().starts_with("/private"),
                "test premise: the temp dir is not in /private form"
            );
            let root = crate::canonical_path(dir.path());
            assert!(root.starts_with("/private/var"), "test premise: {root:?}");
            (dir, root)
        }

        fn loc(path: &Path) -> LspLocation {
            LspLocation {
                uri: path_to_file_uri(path).unwrap(),
                range: range(0, 0, 0, 1),
            }
        }

        #[test]
        fn unresolved_path_under_root_is_made_relative() {
            let (dir, root) = dirs();
            std::fs::write(dir.path().join("a.swift"), "").unwrap();
            let got = location_from_lsp(loc(&dir.path().join("a.swift")), &root).unwrap();
            assert_eq!(got.path, PathBuf::from("a.swift"));
        }

        #[test]
        fn unresolved_path_outside_root_stays_as_returned() {
            let (dir, root) = dirs();
            let other = temp_in_var();
            std::fs::write(other.path().join("b.swift"), "").unwrap();
            let given = other.path().join("b.swift");
            let got = location_from_lsp(loc(&given), &root).unwrap();
            assert_eq!(got.path, given);
            assert!(got.path.starts_with("/var"));
            drop(dir);
        }

        #[test]
        fn missing_unresolved_path_stays_absolute() {
            let (dir, root) = dirs();
            let given = dir.path().join("missing.swift");
            let got = location_from_lsp(loc(&given), &root).unwrap();
            assert_eq!(got.path, given);
        }

        #[test]
        fn resolved_path_under_root_is_made_relative() {
            let (_dir, root) = dirs();
            let got = location_from_lsp(loc(&root.join("sub/c.swift")), &root).unwrap();
            assert_eq!(got.path, PathBuf::from("sub/c.swift"));
        }
    }
}
