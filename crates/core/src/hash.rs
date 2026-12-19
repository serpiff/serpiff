//! Content hashing used to detect whether a file's contents changed since it
//! was last marked Viewed.

/// Hashes `bytes` and returns the digest as a lowercase hex string.
///
/// This is a plain content hash (not a git blob hash): no `"blob <len>\0"`
/// header is prepended.
pub fn content_hash(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_content_same_hash() {
        assert_eq!(content_hash(b"hello"), content_hash(b"hello"));
    }

    #[test]
    fn different_content_different_hash() {
        assert_ne!(content_hash(b"hello"), content_hash(b"world"));
    }

    #[test]
    fn hash_is_lowercase_hex() {
        let h = content_hash(b"hello");
        assert_eq!(h.len(), 64);
        assert!(
            h.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        );
    }
}
