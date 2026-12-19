//! Git LFS pointer parsing and local object resolution (docs/design.md §2
//! "画像", "LFS" — Issue #108's follow-up: an image tracked by Git LFS is a
//! text *pointer* in the git blob, not the image itself).
//!
//! This module only knows about bytes on disk (pointer parsing, the local
//! `.git/lfs/objects/` store, serpiff's own disk cache, hashing/writing).
//! The network leg (GitHub's LFS batch API + the presigned download it
//! hands back) lives in [`crate::github`] instead, alongside the rest of
//! this crate's one async exception (`crate::github`'s own module doc) —
//! this module stays synchronous like the rest of `serpiff_core`.
//! [`crate::session::SessionService::image_blob`] is what ties the two
//! together, in the order docs/design.md §2 decides: local store, then
//! serpiff's disk cache, then (a `pull_request` session only) GitHub.

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// A valid pointer file is a few dozen bytes; the spec doesn't fix an exact
/// cap, but this is comfortably over any real pointer (extra keys
/// included) while still being small enough that treating anything larger
/// as "not a pointer" without even attempting to parse it is safe — a real
/// image this size or larger is exactly what a pointer exists to avoid
/// storing in git in the first place.
const MAX_POINTER_BYTES: usize = 1024;

/// The pointer spec's fixed first line — matched as an exact literal, not
/// merely a prefix.
const VERSION_LINE: &str = "version https://git-lfs.github.com/spec/v1";

/// A validated Git LFS object id: lowercase hex, exactly 64 characters (a
/// sha256 digest). The only way to build one is [`LfsOid::parse`] — every
/// function in this module that turns an oid into a filesystem path
/// ([`local_object_path`]/[`cache_object_path`]/[`write_cache_object`], and
/// `crate::session::SessionService::cache_lfs_object`) takes this instead
/// of a plain `&str`, so a badly-formed oid can never reach a path (review
/// n3): the validation happens once, at parse time, not re-checked (or
/// forgotten) at every call site that builds a path from it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LfsOid(String);

impl LfsOid {
    /// Validates `hex` as lowercase, exactly 64 hex characters, returning
    /// `None` otherwise.
    pub fn parse(hex: &str) -> Option<LfsOid> {
        let is_hex64 = hex.len() == 64
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        is_hex64.then(|| LfsOid(hex.to_string()))
    }

    /// The validated 64-hex-character string, e.g. for building a request
    /// body or a `tracing` field.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for LfsOid {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// A parsed Git LFS pointer's `oid`/`size` — the two fields
/// [`crate::session::SessionService::image_blob`] needs to resolve the real
/// object. Never serialized/deserialized over the wire (nothing in this
/// crate sends a `LfsPointer` itself to a client or stores one — only its
/// two fields, copied into other wire types), so it derives no
/// `Serialize`/`Deserialize` of its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LfsPointer {
    pub oid: LfsOid,
    pub size: u64,
}

/// Parses `bytes` as a Git LFS pointer file, strictly:
///
/// - `bytes` must be under [`MAX_POINTER_BYTES`] — a real pointer is a
///   fraction of that; anything bigger is real content, not a pointer.
/// - no `\r` anywhere (review n5): the spec's pointer format is LF-only: a
///   naive `str::lines()` split (Rust's own line splitter, which accepts
///   both `\n` and `\r\n`) would silently normalize away a `\r` a real
///   git-lfs client never writes, treating a CRLF-mangled file (or a
///   maliciously crafted one) as an ordinary pointer instead of rejecting
///   it outright. This function only ever splits on a bare `\n`.
/// - the first line must be exactly [`VERSION_LINE`] (not merely start with
///   it).
/// - every remaining line is `<key> <value>`; `key` may contain only
///   `[a-z0-9.-]` (review n5 — the spec's own key grammar; this also
///   rejects a stray space-containing "key" that would otherwise slip
///   through as the first token of a `split_once(' ')`), and keys must
///   appear in sorted (lexicographic) order — the spec's own requirement,
///   and a real cue that the caller invented this content rather than
///   git-lfs. Any key besides `oid`/`size` is otherwise ignored (the spec
///   allows implementation-specific extra keys).
/// - there must be an `oid` line whose value is `sha256:` followed by
///   exactly 64 lowercase hex characters ([`LfsOid::parse`]).
/// - there must be a `size` line whose value is one or more ASCII digits
///   only (review n5: no leading `+`/`-`/whitespace — `u64::from_str`
///   itself accepts a leading `+`, which this rejects explicitly before
///   ever calling it) and parses as a `u64`.
///
/// Returns `None` if any of the above doesn't hold — including for
/// perfectly ordinary binary image content, which is the common case this
/// is called against (every raster/SVG blob `SessionService` reads, most of
/// which are not LFS pointers at all).
pub fn parse_pointer(bytes: &[u8]) -> Option<LfsPointer> {
    if bytes.len() >= MAX_POINTER_BYTES {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    if text.contains('\r') {
        return None;
    }

    // Split on a bare `\n` only (not `str::lines()` — see this function's
    // own doc on why). A well-formed pointer ends with a trailing `\n`,
    // which `split('\n')` turns into one harmless trailing empty segment;
    // drop exactly that one (and only that one) rather than rejecting it as
    // a malformed blank line.
    let mut raw_lines: Vec<&str> = text.split('\n').collect();
    if raw_lines.last() == Some(&"") {
        raw_lines.pop();
    }
    let mut lines = raw_lines.into_iter();

    if lines.next()? != VERSION_LINE {
        return None;
    }

    let mut oid: Option<LfsOid> = None;
    let mut size: Option<u64> = None;
    let mut prev_key: Option<&str> = None;
    for line in lines {
        let (key, value) = line.split_once(' ')?;
        if key.is_empty() || value.is_empty() {
            return None;
        }
        if !key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
        {
            return None;
        }
        if let Some(prev) = prev_key {
            // Strictly greater, not just "not less" — the spec forbids
            // duplicate keys too, and this rejects both at once.
            if key <= prev {
                return None;
            }
        }
        prev_key = Some(key);

        match key {
            "oid" => {
                let hex = value.strip_prefix("sha256:")?;
                oid = Some(LfsOid::parse(hex)?);
            }
            "size" => {
                if !value.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                size = Some(value.parse().ok()?);
            }
            _ => {}
        }
    }

    Some(LfsPointer {
        oid: oid?,
        size: size?,
    })
}

/// The local LFS object store's path for `oid`, given the repository's git
/// **common** dir (shared across every worktree — [`crate::git::Repo::git_common_dir`]'s
/// own doc explains why that, and not a worktree's own `.git`, is the right
/// directory): `<common_dir>/lfs/objects/<oid[0..2]>/<oid[2..4]>/<oid>`,
/// exactly git-lfs's own sharded layout (so an object git-lfs itself
/// fetched is found here too, not just one serpiff downloaded).
pub fn local_object_path(git_common_dir: &Path, oid: &LfsOid) -> PathBuf {
    let oid = oid.as_str();
    git_common_dir
        .join("lfs")
        .join("objects")
        .join(&oid[0..2])
        .join(&oid[2..4])
        .join(oid)
}

/// serpiff's own disk cache path for `oid`, under `cache_dir`
/// ([`crate::config::Config::lfs_cache_dir`], default
/// `<Dirs data dir>/lfs/objects` — see that field's own doc). Flat, unlike
/// [`local_object_path`]'s git-lfs-compatible sharding: this cache is
/// serpiff's own, never read by git-lfs itself, and never holds enough
/// objects (only ones a PR session actually viewed and git-lfs itself
/// didn't already have) for a flat directory to matter.
///
/// Never pruned automatically (docs/design.md §2 "画像" LFS section) — to
/// reclaim the space, delete `cache_dir` (or any file under it) by hand.
pub fn cache_object_path(cache_dir: &Path, oid: &LfsOid) -> PathBuf {
    cache_dir.join(oid.as_str())
}

/// Reads `path` if it exists AND is exactly `expected_size` bytes long —
/// `None` for "doesn't exist", for any other I/O error (permissions, a path
/// component that isn't a directory, ...), or for a size mismatch (review
/// n4: a stale/corrupted local-store or cache entry, or a mid-write file
/// from a concurrent [`write_cache_object`] this reader raced — serpiff
/// writes that one atomically via rename, but checking the size here is a
/// second, cheap line of defense against anything else that could leave a
/// wrong-sized file at this path). The metadata check runs BEFORE the
/// content read, so a wrong-sized file's bytes are never even loaded into
/// memory. Every caller of this ([`crate::session::SessionService::image_blob`])
/// treats a `None` as just one more source to fall through from, not a hard
/// failure, so there's nothing more specific to report by keeping the
/// underlying [`std::io::Error`] around.
///
/// Deliberately NOT a full [`verify_object`] hash check — that's reserved
/// for a GitHub download (untrusted network content); a local store/cache
/// hit is already relatively trusted (git-lfs itself wrote the store, and
/// [`write_cache_object`] only ever writes verified bytes), so a cheap size
/// check is enough to catch the common failure modes without hashing every
/// local read.
pub fn read_object(path: &Path, expected_size: u64) -> Option<Vec<u8>> {
    let metadata = std::fs::metadata(path).ok()?;
    if metadata.len() != expected_size {
        return None;
    }
    std::fs::read(path).ok()
}

/// Whether `bytes` are exactly the object `oid` (sha256) claims and `size`
/// bytes long — the one check a GitHub download's bytes get before they're
/// trusted at all (docs/design.md §2 "画像" LFS section): a length mismatch
/// is checked first (cheap, and avoids hashing megabytes of content that's
/// already known wrong).
pub fn verify_object(bytes: &[u8], oid: &LfsOid, size: u64) -> bool {
    if bytes.len() as u64 != size {
        return false;
    }
    let digest = Sha256::digest(bytes);
    hex_lower(&digest) == oid.as_str()
}

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        write!(s, "{b:02x}").expect("writing to a String never fails");
    }
    s
}

/// Writes `bytes` to serpiff's disk cache at `<cache_dir>/<oid>`
/// ([`cache_object_path`]), atomically: written to a sibling temp file
/// first, then renamed into place, so a reader (this same route, from a
/// concurrent request) never observes a partially-written object, and a
/// crash mid-write never leaves a truncated file at the real path. The temp
/// name includes the process id and a per-process counter, so two
/// concurrent downloads of the same (or different) objects never collide
/// on the same temp file. The temp file is removed (best-effort) if either
/// step fails — the write itself, or the rename after a successful write
/// (review n6: an earlier version only cleaned up after a failed write,
/// leaving a real orphaned temp file behind on a failed rename, e.g. a
/// cross-device `cache_dir`).
pub fn write_cache_object(cache_dir: &Path, oid: &LfsOid, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(cache_dir)?;
    let tmp_path = cache_dir.join(format!(
        ".{oid}.tmp-{}-{}",
        std::process::id(),
        next_tmp_id()
    ));
    let result = std::fs::write(&tmp_path, bytes)
        .and_then(|()| std::fs::rename(&tmp_path, cache_object_path(cache_dir, oid)));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    result
}

/// A per-process counter for [`write_cache_object`]'s temp file names —
/// `std::process::id()` alone isn't enough to disambiguate two concurrent
/// writes from the SAME process (two blob requests racing to cache
/// different objects).
fn next_tmp_id() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    COUNTER.fetch_add(1, Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_pointer_text() -> String {
        format!(
            "{VERSION_LINE}\noid sha256:{}\nsize 12345\n",
            "a".repeat(64)
        )
    }

    #[test]
    fn lfs_oid_parse_accepts_lowercase_64_hex_and_rejects_everything_else() {
        assert!(LfsOid::parse(&"a".repeat(64)).is_some());
        assert!(LfsOid::parse(&"a".repeat(63)).is_none());
        assert!(LfsOid::parse(&"A".repeat(64)).is_none());
        assert!(LfsOid::parse(&"g".repeat(64)).is_none());
        assert!(LfsOid::parse("").is_none());
    }

    #[test]
    fn parses_a_minimal_valid_pointer() {
        let text = valid_pointer_text();
        let p = parse_pointer(text.as_bytes()).expect("valid pointer");
        assert_eq!(p.oid.as_str(), "a".repeat(64));
        assert_eq!(p.size, 12345);
    }

    #[test]
    fn parses_a_pointer_with_extra_sorted_keys() {
        // "x-custom" sorts after "size" and before nothing else here; keys
        // besides oid/size are allowed and simply ignored.
        let text = format!(
            "{VERSION_LINE}\noid sha256:{}\nsize 99\nx-custom value\n",
            "b".repeat(64)
        );
        let p = parse_pointer(text.as_bytes()).expect("valid pointer with extra key");
        assert_eq!(p.size, 99);
    }

    #[test]
    fn rejects_blob_at_or_over_the_size_cap() {
        let mut text = valid_pointer_text();
        while text.len() < MAX_POINTER_BYTES {
            text.push('\n');
        }
        assert!(parse_pointer(text.as_bytes()).is_none());
    }

    #[test]
    fn rejects_wrong_first_line() {
        let text = format!("version 1\noid sha256:{}\nsize 1\n", "a".repeat(64));
        assert!(parse_pointer(text.as_bytes()).is_none());
        // Even a superset (spec URL as a prefix of a longer line) is
        // rejected — the match must be exact.
        let text2 = format!("{VERSION_LINE} \noid sha256:{}\nsize 1\n", "a".repeat(64));
        assert!(parse_pointer(text2.as_bytes()).is_none());
    }

    #[test]
    fn rejects_missing_oid_or_size() {
        let no_oid = format!("{VERSION_LINE}\nsize 1\n");
        assert!(parse_pointer(no_oid.as_bytes()).is_none());
        let no_size = format!("{VERSION_LINE}\noid sha256:{}\n", "a".repeat(64));
        assert!(parse_pointer(no_size.as_bytes()).is_none());
    }

    #[test]
    fn rejects_malformed_oid() {
        // Wrong length.
        let short = format!("{VERSION_LINE}\noid sha256:{}\nsize 1\n", "a".repeat(63));
        assert!(parse_pointer(short.as_bytes()).is_none());
        // Uppercase hex isn't accepted (the spec is lowercase-only).
        let upper = format!("{VERSION_LINE}\noid sha256:{}\nsize 1\n", "A".repeat(64));
        assert!(parse_pointer(upper.as_bytes()).is_none());
        // Missing the "sha256:" prefix.
        let no_prefix = format!("{VERSION_LINE}\noid {}\nsize 1\n", "a".repeat(64));
        assert!(parse_pointer(no_prefix.as_bytes()).is_none());
    }

    #[test]
    fn rejects_non_digit_size() {
        let text = format!("{VERSION_LINE}\noid sha256:{}\nsize abc\n", "a".repeat(64));
        assert!(parse_pointer(text.as_bytes()).is_none());
    }

    #[test]
    fn rejects_a_leading_plus_on_size_even_though_u64_from_str_would_accept_it() {
        // review n5: `"+5".parse::<u64>()` succeeds in Rust — this must be
        // rejected explicitly rather than relying on `u64::from_str` alone.
        let text = format!("{VERSION_LINE}\noid sha256:{}\nsize +5\n", "a".repeat(64));
        assert!(parse_pointer(text.as_bytes()).is_none());
    }

    #[test]
    fn rejects_unsorted_or_duplicate_keys() {
        let unsorted = format!("{VERSION_LINE}\nsize 1\noid sha256:{}\n", "a".repeat(64));
        assert!(parse_pointer(unsorted.as_bytes()).is_none());
        let dup = format!(
            "{VERSION_LINE}\noid sha256:{}\noid sha256:{}\nsize 1\n",
            "a".repeat(64),
            "b".repeat(64)
        );
        assert!(parse_pointer(dup.as_bytes()).is_none());
    }

    #[test]
    fn rejects_a_key_with_characters_outside_a_z0_9_dot_dash() {
        // review n5: an uppercase or underscore key must be rejected, not
        // merely tolerated as "an extra key we don't recognize".
        let uppercase_key = format!("{VERSION_LINE}\nOid sha256:{}\nsize 1\n", "a".repeat(64));
        assert!(parse_pointer(uppercase_key.as_bytes()).is_none());
        let underscore_key = format!("{VERSION_LINE}\nx_custom value\nsize 1\n");
        assert!(parse_pointer(underscore_key.as_bytes()).is_none());
    }

    #[test]
    fn rejects_a_carriage_return_anywhere_rather_than_silently_stripping_it() {
        // review n5: `str::lines()` would treat "line\r\n" the same as
        // "line\n" (stripping the `\r`) — this function must not.
        let crlf = format!(
            "{VERSION_LINE}\r\noid sha256:{}\r\nsize 1\r\n",
            "a".repeat(64)
        );
        assert!(parse_pointer(crlf.as_bytes()).is_none());
        // A bare `\r` with no following `\n` must be rejected too.
        let lone_cr = format!("{VERSION_LINE}\roid sha256:{}\nsize 1\n", "a".repeat(64));
        assert!(parse_pointer(lone_cr.as_bytes()).is_none());
    }

    #[test]
    fn accepts_a_pointer_with_no_trailing_newline() {
        // The spec's pointer files always end with one, but this function
        // shouldn't depend on it — only the ONE trailing empty segment a
        // real trailing `\n` produces is special-cased away.
        let text = format!("{VERSION_LINE}\noid sha256:{}\nsize 1", "a".repeat(64));
        assert!(parse_pointer(text.as_bytes()).is_some());
    }

    #[test]
    fn rejects_ordinary_binary_content() {
        assert!(parse_pointer(&[0u8, 1, 2, 0xff, 0xfe]).is_none());
        assert!(parse_pointer(b"just some text\n").is_none());
    }

    fn oid(hex: &str) -> LfsOid {
        LfsOid::parse(hex).expect("valid test oid")
    }

    #[test]
    fn local_object_path_is_sharded_like_git_lfs() {
        let common = Path::new("/repo/.git");
        let hex = "0123456789abcdef".to_string() + &"0".repeat(48);
        let path = local_object_path(common, &oid(&hex));
        assert_eq!(path, Path::new("/repo/.git/lfs/objects/01/23/").join(&hex));
    }

    #[test]
    fn cache_object_path_is_flat() {
        let cache = Path::new("/data/lfs/objects");
        let hex = "a".repeat(64);
        assert_eq!(cache_object_path(cache, &oid(&hex)), cache.join(&hex));
    }

    #[test]
    fn read_object_returns_none_for_a_missing_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(read_object(&dir.path().join("nope"), 0), None);
    }

    #[test]
    fn read_object_returns_none_and_never_reads_content_on_a_size_mismatch() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("obj");
        std::fs::write(&path, b"12345").expect("write");
        // The real file is 5 bytes; ask for a different size.
        assert_eq!(read_object(&path, 999), None);
        assert_eq!(read_object(&path, 5), Some(b"12345".to_vec()));
    }

    #[test]
    fn verify_object_checks_both_length_and_hash() {
        let bytes = b"hello world";
        let digest = Sha256::digest(bytes);
        let hex = hex_lower(&digest);
        let oid = oid(&hex);
        assert!(verify_object(bytes, &oid, bytes.len() as u64));
        // Wrong size.
        assert!(!verify_object(bytes, &oid, 999));
        // Wrong oid (content doesn't match, even though the size is right).
        assert!(!verify_object(
            bytes,
            &self::oid(&"0".repeat(64)),
            bytes.len() as u64
        ));
    }

    #[test]
    fn write_cache_object_then_read_round_trips_and_leaves_no_temp_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cache_dir = dir.path().join("lfs").join("objects");
        let hex = "c".repeat(64);
        let oid = oid(&hex);
        write_cache_object(&cache_dir, &oid, b"object bytes").expect("write cache object");

        let read_back = read_object(&cache_object_path(&cache_dir, &oid), 12);
        assert_eq!(read_back, Some(b"object bytes".to_vec()));

        let entries: Vec<_> = std::fs::read_dir(&cache_dir)
            .expect("read_dir")
            .map(|e| e.expect("entry").file_name())
            .collect();
        assert_eq!(entries, vec![std::ffi::OsString::from(&hex)]);
    }

    #[test]
    fn write_cache_object_creates_missing_parent_directories() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cache_dir = dir.path().join("does").join("not").join("exist");
        let hex = "d".repeat(64);
        let oid = oid(&hex);
        write_cache_object(&cache_dir, &oid, b"x").expect("write cache object");
        assert_eq!(
            read_object(&cache_object_path(&cache_dir, &oid), 1),
            Some(b"x".to_vec())
        );
    }

    #[test]
    fn write_cache_object_leaves_no_temp_file_when_the_rename_target_is_unwritable() {
        // review n6: force the RENAME step (not the write) to fail, by
        // making `cache_object_path`'s parent directory read-only on
        // platforms where that's enforced for renames into it — skipped
        // where it isn't (permissions aren't reliably enforced for the
        // current user on Windows the way they are on Unix), since the
        // write-failure cleanup path is already covered by every other
        // test in this module exercising a real success. Instead, force a
        // failure that's portable: rename onto a path that is itself an
        // existing DIRECTORY (renaming a file onto a directory always
        // fails, on every platform).
        let dir = tempfile::tempdir().expect("tempdir");
        let cache_dir = dir.path().join("lfs").join("objects");
        std::fs::create_dir_all(&cache_dir).expect("mkdir cache_dir");
        let hex = "e".repeat(64);
        let oid = oid(&hex);
        // Pre-create a DIRECTORY at the real cache path, so the rename onto
        // it fails.
        std::fs::create_dir(cache_object_path(&cache_dir, &oid)).expect("mkdir collision");

        let result = write_cache_object(&cache_dir, &oid, b"x");
        assert!(result.is_err(), "rename onto a directory must fail");

        // No `.{oid}.tmp-*` file left behind.
        let leftover_tmp = std::fs::read_dir(&cache_dir)
            .expect("read_dir")
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().contains(".tmp-"));
        assert!(
            !leftover_tmp,
            "a failed rename must not leave a temp file behind"
        );
    }
}
