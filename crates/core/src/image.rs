//! Extension-based detection of image files, for the diff/file-list views
//! (docs/design.md §2 "画像") and the blob route
//! (`GET /api/sessions/{id}/blob/{side}/{*path}`, docs/design.md §3).
//!
//! serpiff never sniffs content to decide "is this an image" — only a
//! fixed extension allowlist. [`image_mime`] is also the single source of
//! truth for the `Content-Type` the blob route ever serves: it never claims
//! any type outside this list, which is what lets that route pair
//! `Content-Type` with `X-Content-Type-Options: nosniff` and mean it (see
//! that route's own doc comment for why this matters for a maliciously
//! crafted SVG opened directly by URL).

use serde::{Deserialize, Serialize};

/// The `Content-Type` serpiff serves for `path`'s extension, or `None` if
/// it isn't one of the image types the diff view / blob route recognize
/// (png, jpg/jpeg, gif, webp, svg, avif, ico, bmp). Case-insensitive
/// (`.PNG`/`.png` are the same); the extension is taken from `path`'s final
/// `/`-separated segment, so a directory component containing a `.` never
/// leaks into the check.
pub fn image_mime(path: &str) -> Option<&'static str> {
    let name = path.rsplit('/').next().unwrap_or(path);
    let (_, ext) = name.rsplit_once('.')?;
    Some(match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        _ => return None,
    })
}

/// Whether `path` is an SVG — the one recognized image extension that is
/// also plain text. Per docs/design.md §2 "画像", an SVG keeps going through
/// the ordinary text diff path (size caps, line-level diff, an `image` field
/// added alongside it for the UI's raw/rendered toggle) rather than being
/// treated as opaque binary content the way every other image extension is.
pub fn is_svg(path: &str) -> bool {
    image_mime(path) == Some("image/svg+xml")
}

/// Per-side byte sizes of an image file change, reported on
/// [`crate::diff::FileDiff`]/`crate::session::FileEntry` instead of the
/// usual +/- line counts (docs/design.md §2 "画像"): the diff view shows
/// these, not a line-level diff, for an image (an SVG carries both — its
/// text diff and this).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageInfo {
    /// The base-side blob's byte length, or `None` if the file has no base
    /// content (an added file).
    pub base_bytes: Option<u64>,
    /// The head-side blob's byte length, or `None` if the file has no head
    /// content (a deleted file).
    pub head_bytes: Option<u64>,
    /// Whether either present side exceeds
    /// [`crate::config::Config::max_image_bytes`] — the UI shows a
    /// too-large placeholder instead of the image itself when this is set.
    /// A cap of its own, separate from
    /// [`crate::diff::FileDiff::too_large`]'s `max_diff_bytes`/
    /// `max_diff_lines` (docs/design.md §2 "画像", Issue #108 b3): a raster
    /// image never even runs the text caps (see
    /// `crate::session::SessionService::list_files`/`file_diff`), and an
    /// SVG's own image-size cap is checked independently of its text one.
    ///
    /// For a side whose blob is a Git LFS pointer (`lfs` below), this is the
    /// pointer's own `size` field — the real image's byte length, not the
    /// tiny pointer text git actually stores — so this check (and the byte
    /// count shown in the UI) reflects the real object either way.
    pub too_large: bool,
    /// Whether either present side's blob is a Git LFS pointer
    /// (`crate::lfs::parse_pointer`), per docs/design.md §2 "画像"'s LFS
    /// section. When set, `base_bytes`/`head_bytes` (and `too_large`) come
    /// from the pointer's own `size` field, not the pointer text's own
    /// (much smaller) byte length — the blob route
    /// (`SessionService::image_blob`) resolves the real bytes separately,
    /// trying the local LFS store, serpiff's disk cache, and (for a
    /// `pull_request` session) GitHub's LFS batch API in that order; the
    /// web falls back to a text diff of the pointer blobs when none of
    /// those resolve.
    pub lfs: bool,
}

impl ImageInfo {
    /// Builds an [`ImageInfo`] from a change's base/head blob bytes and the
    /// session's configured `max_image_bytes` cap.
    ///
    /// Either side's bytes may be an LFS pointer rather than real image
    /// content (`crate::lfs::parse_pointer`) — when so, that side's byte
    /// count comes from the pointer's own `size` field (the real object's
    /// length) instead of the pointer text's byte length, and `lfs` is set.
    /// This works the same way for every caller (a raw raster image, and
    /// the text diff `diff_without_decls` computes over an SVG's — or, per the
    /// LFS section, a raster's own — pointer blobs), since it only ever
    /// looks at the bytes it's given.
    pub fn from_blobs(base: Option<&[u8]>, head: Option<&[u8]>, max_image_bytes: u64) -> ImageInfo {
        let base_pointer = base.and_then(crate::lfs::parse_pointer);
        let head_pointer = head.and_then(crate::lfs::parse_pointer);
        let base_bytes = base_pointer
            .as_ref()
            .map(|p| p.size)
            .or_else(|| base.map(|b| b.len() as u64));
        let head_bytes = head_pointer
            .as_ref()
            .map(|p| p.size)
            .or_else(|| head.map(|b| b.len() as u64));
        let too_large = base_bytes.is_some_and(|n| n > max_image_bytes)
            || head_bytes.is_some_and(|n| n > max_image_bytes);
        ImageInfo {
            base_bytes,
            head_bytes,
            too_large,
            lfs: base_pointer.is_some() || head_pointer.is_some(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_every_allowlisted_extension_case_insensitively() {
        let cases = [
            ("a.png", "image/png"),
            ("a.PNG", "image/png"),
            ("a.jpg", "image/jpeg"),
            ("a.JPG", "image/jpeg"),
            ("a.jpeg", "image/jpeg"),
            ("a.JPEG", "image/jpeg"),
            ("a.gif", "image/gif"),
            ("a.GIF", "image/gif"),
            ("a.webp", "image/webp"),
            ("a.WEBP", "image/webp"),
            ("a.svg", "image/svg+xml"),
            ("a.SVG", "image/svg+xml"),
            ("a.avif", "image/avif"),
            ("a.AVIF", "image/avif"),
            ("a.ico", "image/x-icon"),
            ("a.ICO", "image/x-icon"),
            ("a.bmp", "image/bmp"),
            ("a.BMP", "image/bmp"),
        ];
        for (path, mime) in cases {
            assert_eq!(image_mime(path), Some(mime), "{path}");
        }
    }

    #[test]
    fn rejects_non_image_extensions_and_no_extension() {
        assert_eq!(image_mime("a.go"), None);
        assert_eq!(image_mime("a.txt"), None);
        assert_eq!(image_mime("a"), None);
        assert_eq!(image_mime("dir/a"), None);
    }

    #[test]
    fn extension_is_taken_from_the_final_path_segment() {
        assert_eq!(image_mime("images/logo.png"), Some("image/png"));
        // A '.' in a directory component (not the final segment) must never
        // be mistaken for the file's own extension.
        assert_eq!(image_mime("no.ext.dir/logo.png"), Some("image/png"));
        assert_eq!(image_mime("no.ext.dir/logo"), None);
    }

    #[test]
    fn is_svg_is_true_only_for_svg() {
        assert!(is_svg("a.svg"));
        assert!(is_svg("a.SVG"));
        assert!(!is_svg("a.png"));
        assert!(!is_svg("a"));
    }

    #[test]
    fn image_info_reports_byte_sizes_and_absent_sides() {
        let both = ImageInfo::from_blobs(Some(b"abc"), Some(b"abcdef"), 100);
        assert_eq!(both.base_bytes, Some(3));
        assert_eq!(both.head_bytes, Some(6));
        assert!(!both.too_large);

        let added = ImageInfo::from_blobs(None, Some(b"abcdef"), 100);
        assert_eq!(added.base_bytes, None);
        assert_eq!(added.head_bytes, Some(6));

        let deleted = ImageInfo::from_blobs(Some(b"abc"), None, 100);
        assert_eq!(deleted.base_bytes, Some(3));
        assert_eq!(deleted.head_bytes, None);
    }

    #[test]
    fn image_info_too_large_when_either_present_side_exceeds_the_cap() {
        assert!(ImageInfo::from_blobs(Some(&[0u8; 11]), None, 10).too_large);
        assert!(ImageInfo::from_blobs(None, Some(&[0u8; 11]), 10).too_large);
        assert!(!ImageInfo::from_blobs(Some(&[0u8; 10]), Some(&[0u8; 10]), 10).too_large);
    }

    fn pointer_text(size: u64) -> String {
        format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize {size}\n",
            "a".repeat(64)
        )
    }

    #[test]
    fn image_info_reports_lfs_false_for_ordinary_bytes() {
        let info = ImageInfo::from_blobs(Some(b"abc"), Some(b"abcdef"), 100);
        assert!(!info.lfs);
        assert_eq!(info.base_bytes, Some(3));
        assert_eq!(info.head_bytes, Some(6));
    }

    #[test]
    fn image_info_uses_the_pointers_own_size_not_the_pointer_texts_byte_length() {
        let pointer = pointer_text(5_000_000);
        let info = ImageInfo::from_blobs(Some(pointer.as_bytes()), None, 10_000_000);
        assert!(info.lfs);
        // The pointer text itself is far smaller than the real 5MB image it
        // points at — this must report the real size, not `pointer.len()`.
        assert_eq!(info.base_bytes, Some(5_000_000));
        assert!(pointer.len() < 200, "sanity: the pointer text is tiny");
        assert!(!info.too_large);
    }

    #[test]
    fn image_info_lfs_too_large_uses_the_pointers_size_against_the_cap() {
        let pointer = pointer_text(20_000_000);
        let info = ImageInfo::from_blobs(None, Some(pointer.as_bytes()), 10_000_000);
        assert!(info.lfs);
        assert_eq!(info.head_bytes, Some(20_000_000));
        assert!(info.too_large);
    }

    #[test]
    fn image_info_lfs_true_when_only_one_side_is_a_pointer() {
        let pointer = pointer_text(42);
        let info = ImageInfo::from_blobs(Some(pointer.as_bytes()), Some(b"real bytes"), 1000);
        assert!(info.lfs);
        assert_eq!(info.base_bytes, Some(42));
        assert_eq!(info.head_bytes, Some(10));
    }
}
