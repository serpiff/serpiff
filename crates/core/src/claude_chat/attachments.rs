//! Attachments of a chat message (docs/design.md §63): the check of what the
//! web sends, and the blocks written to `claude`'s stdin. Pure: nothing here
//! depends on the server's state.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// One image or PDF may be this big (bytes, after base64 is decoded). The web
/// counts MB the same way (1024 * 1024).
pub const MAX_BINARY_BYTES: usize = 20 * 1024 * 1024;
/// One text file may be this big (bytes).
pub const MAX_TEXT_BYTES: usize = 512 * 1024;
/// All the attachments of one message together (bytes).
pub const MAX_TOTAL_BYTES: usize = 30 * 1024 * 1024;
/// How many attachments one message may carry.
pub const MAX_COUNT: usize = 20;
/// The longest thumbnail (data URL) kept; a longer one is dropped.
pub const MAX_THUMBNAIL_BYTES: usize = 64 * 1024;
/// The thumbnails of one message together; the later ones are dropped.
pub const MAX_THUMBNAILS_TOTAL_BYTES: usize = 512 * 1024;
/// A name is cut to this many characters.
pub const MAX_NAME_CHARS: usize = 255;
/// The prefixes a thumbnail may have (no `svg+xml` and the like).
const THUMBNAIL_PREFIXES: &[&str] = &["data:image/jpeg;base64,", "data:image/png;base64,"];

const IMAGE_TYPES: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/heic",
];
/// A file of another kind over this many bytes is refused without being
/// decoded to see whether it is text.
const TEXT_KIND_CUTOFF: usize = 4 * 1024 * 1024;
const PDF_TYPE: &str = "application/pdf";

/// An attachment as the web sends it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Attachment {
    pub name: String,
    pub media_type: String,
    /// base64 of the file.
    pub data: String,
    /// A small image (data URL) the web made; for images only.
    #[serde(default)]
    pub thumbnail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentKind {
    Image,
    Pdf,
    Text,
}

/// What a `user` event says of an attachment (no contents).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentInfo {
    pub name: Option<String>,
    pub kind: AttachmentKind,
    /// The decoded size in bytes; unknown for what a transcript holds.
    pub size: Option<u64>,
    pub thumbnail: Option<String>,
}

/// Attachments that passed [`check`]: what the event shows and the content
/// blocks for `claude`, in the order sent.
#[derive(Debug, Clone, PartialEq)]
pub struct Checked {
    pub infos: Vec<AttachmentInfo>,
    pub blocks: Vec<Value>,
}

/// The decoded size `data` (base64 of that length) has at least; a file of
/// less than this is not what `data` holds, so one over a limit by this is
/// refused without being decoded.
fn min_decoded_len(data: &str) -> usize {
    (data.len() / 4 * 3).saturating_sub(2)
}

/// Checks `attachments` by the rules of §63 (kind, size, UTF-8 of text, count,
/// total). The error is a message for the user (English). The contents are
/// moved into the blocks, not copied.
pub fn check(attachments: Vec<Attachment>) -> Result<Checked, String> {
    if attachments.len() > MAX_COUNT {
        return Err(format!(
            "At most {MAX_COUNT} attachments can be sent at once."
        ));
    }
    let mut total = 0usize;
    let mut thumbnails = 0usize;
    let mut infos = Vec::new();
    let mut blocks = Vec::new();
    for a in attachments {
        let Attachment {
            name,
            media_type,
            mut data,
            thumbnail,
        } = a;
        let name: String = name.chars().take(MAX_NAME_CHARS).collect();
        if data.trim().len() != data.len() {
            data = data.trim().to_string();
        }
        let is_image = IMAGE_TYPES.contains(&media_type.as_str());
        let is_pdf = media_type == PDF_TYPE;
        let binary = is_image || is_pdf;
        let limit = if binary {
            MAX_BINARY_BYTES
        } else {
            MAX_TEXT_BYTES
        };
        let unsupported = || format!("{name} is not an image, a PDF or a UTF-8 text file.");
        // Only what is clearly too big is refused unread: a binary over its
        // limit, or something far over the text limit (not a text file). A
        // text file a little over 512 KiB is decoded to tell "too large"
        // from "another kind".
        let estimate = min_decoded_len(&data);
        if binary && estimate > limit {
            return Err(format!("{name} is too large (at most 20 MiB)."));
        }
        if !binary && estimate > TEXT_KIND_CUTOFF {
            return Err(unsupported());
        }
        let bytes = STANDARD
            .decode(&data)
            .map_err(|_| format!("{name} is not valid base64."))?;
        let size = bytes.len();
        // An empty image or PDF is no file (an empty text file is fine: the
        // API takes it).
        if binary && size == 0 {
            return Err(unsupported());
        }
        let text = if binary {
            drop(bytes);
            None
        } else {
            // The kind first (a file that is not text is "another kind",
            // whatever its size), then the size.
            let text = String::from_utf8(bytes)
                .ok()
                .filter(|t| !t.contains('\0'))
                .ok_or_else(unsupported)?;
            Some(text)
        };
        if size > limit {
            return Err(if binary {
                format!("{name} is too large (at most 20 MiB).")
            } else {
                format!("{name} is too large (at most 512 KiB).")
            });
        }
        total += size;
        if total > MAX_TOTAL_BYTES {
            return Err(format!(
                "Attachments are over {} MiB in total.",
                MAX_TOTAL_BYTES / (1024 * 1024)
            ));
        }
        // The skeleton by `json!`; the contents are moved in (not copied).
        let (kind, block) = if is_image {
            let mut block = json!({
                "type": "image",
                "source": { "type": "base64", "media_type": media_type, "data": null },
            });
            block["source"]["data"] = Value::String(data);
            (AttachmentKind::Image, block)
        } else if let Some(text) = text {
            let mut block = json!({
                "type": "document",
                "source": { "type": "text", "media_type": "text/plain", "data": null },
                "title": name,
            });
            block["source"]["data"] = Value::String(text);
            (AttachmentKind::Text, block)
        } else {
            let mut block = json!({
                "type": "document",
                "source": { "type": "base64", "media_type": PDF_TYPE, "data": null },
                "title": name,
            });
            block["source"]["data"] = Value::String(data);
            (AttachmentKind::Pdf, block)
        };
        let thumbnail = thumbnail.filter(|t| {
            kind == AttachmentKind::Image
                && t.len() <= MAX_THUMBNAIL_BYTES
                && THUMBNAIL_PREFIXES.iter().any(|p| t.starts_with(p))
                && thumbnails + t.len() <= MAX_THUMBNAILS_TOTAL_BYTES
        });
        thumbnails += thumbnail.as_ref().map_or(0, String::len);
        infos.push(AttachmentInfo {
            name: Some(name),
            kind,
            size: Some(size as u64),
            thumbnail,
        });
        blocks.push(block);
    }
    Ok(Checked { infos, blocks })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn att(name: &str, media_type: &str, bytes: &[u8]) -> Attachment {
        Attachment {
            name: name.into(),
            media_type: media_type.into(),
            data: STANDARD.encode(bytes),
            thumbnail: None,
        }
    }

    #[test]
    fn kinds_become_blocks_in_order() {
        let mut img = att("a.png", "image/png", b"\x89PNG");
        img.thumbnail = Some("data:image/jpeg;base64,AAAA".into());
        let c = check(vec![
            img,
            att("s.pdf", "application/pdf", b"%PDF"),
            att("n.txt", "text/plain", "héllo".as_bytes()),
            att("x.rs", "application/octet-stream", b"fn main() {}"),
        ])
        .unwrap();
        assert_eq!(c.blocks[0]["type"], "image");
        assert_eq!(c.blocks[0]["source"]["type"], "base64");
        assert_eq!(c.blocks[0]["source"]["media_type"], "image/png");
        assert_eq!(c.blocks[1]["type"], "document");
        assert_eq!(c.blocks[1]["source"]["media_type"], "application/pdf");
        assert_eq!(c.blocks[1]["title"], "s.pdf");
        assert_eq!(c.blocks[2]["source"]["type"], "text");
        assert_eq!(c.blocks[2]["source"]["data"], "héllo");
        assert_eq!(c.blocks[3]["source"]["media_type"], "text/plain");
        let kinds: Vec<_> = c.infos.iter().map(|i| i.kind).collect();
        assert_eq!(
            kinds,
            [
                AttachmentKind::Image,
                AttachmentKind::Pdf,
                AttachmentKind::Text,
                AttachmentKind::Text
            ]
        );
        assert_eq!(c.infos[0].size, Some(4));
        assert_eq!(
            c.infos[0].thumbnail.as_deref(),
            Some("data:image/jpeg;base64,AAAA")
        );
        assert_eq!(c.infos[2].size, Some("héllo".len() as u64));
    }

    #[test]
    fn text_must_be_utf8_without_nul() {
        assert!(check(vec![att("a", "text/plain", &[0xff, 0xfe])]).is_err());
        assert!(check(vec![att("a", "text/plain", b"a\0b")]).is_err());
        assert!(check(vec![att("a", "application/zip", b"PK\x03\x04\0")]).is_err());
        assert!(check(vec![att("a", "text/plain", b"")]).is_ok());
    }

    #[test]
    fn bad_base64_is_refused() {
        let mut a = att("a", "image/png", b"x");
        a.data = "***".into();
        assert!(check(vec![a]).is_err());
    }

    #[test]
    fn size_limits() {
        let big = vec![b'a'; MAX_BINARY_BYTES];
        assert!(check(vec![att("a.pdf", "application/pdf", &big)]).is_ok());
        let over = vec![b'a'; MAX_BINARY_BYTES + 1];
        assert!(check(vec![att("a.pdf", "application/pdf", &over)]).is_err());
        assert!(check(vec![att("a.png", "image/png", &over)]).is_err());
        let text = vec![b'a'; MAX_TEXT_BYTES];
        assert!(check(vec![att("a.txt", "text/plain", &text)]).is_ok());
        let over = vec![b'a'; MAX_TEXT_BYTES + 1];
        assert!(check(vec![att("a.txt", "text/plain", &over)]).is_err());
    }

    #[test]
    fn count_and_total_limits() {
        let one = |i: usize| att(&format!("{i}.txt"), "text/plain", b"x");
        let twenty: Vec<_> = (0..MAX_COUNT).map(one).collect();
        assert!(check(twenty).is_ok());
        let twenty_one: Vec<_> = (0..=MAX_COUNT).map(one).collect();
        assert!(check(twenty_one).is_err());

        // 20 MB + 10 MB is exactly the total; one byte more is not.
        let a = vec![b'a'; MAX_BINARY_BYTES];
        let b = vec![b'b'; MAX_TOTAL_BYTES - MAX_BINARY_BYTES];
        let pdf_a = att("a.pdf", "application/pdf", &a);
        let pdf_b = att("b.pdf", "application/pdf", &b);
        assert!(check(vec![pdf_a.clone(), pdf_b]).is_ok());
        let b = vec![b'b'; MAX_TOTAL_BYTES - MAX_BINARY_BYTES + 1];
        assert!(check(vec![pdf_a, att("b.pdf", "application/pdf", &b)]).is_err());
    }

    #[test]
    fn bad_thumbnails_are_dropped() {
        let with = |t: String, media: &str| {
            let mut a = att("a", media, b"x");
            a.thumbnail = Some(t);
            check(vec![a]).unwrap().infos[0].thumbnail.clone()
        };
        assert!(with("http://x/y.png".into(), "image/png").is_none());
        assert!(with("data:image/svg+xml;base64,AA".into(), "image/png").is_none());
        let long = format!("data:image/jpeg;base64,{}", "A".repeat(MAX_THUMBNAIL_BYTES));
        assert!(with(long, "image/png").is_none());
        assert!(with("data:image/jpeg;base64,AA".into(), "application/pdf").is_none());
        assert!(with("data:image/jpeg;base64,AA".into(), "image/png").is_some());
        assert!(with("data:image/png;base64,AA".into(), "image/heic").is_some());
    }

    #[test]
    fn thumbnails_are_capped_in_total_from_the_back() {
        let thumb = format!(
            "data:image/jpeg;base64,{}",
            "A".repeat(MAX_THUMBNAIL_BYTES - 23)
        );
        assert_eq!(thumb.len(), MAX_THUMBNAIL_BYTES);
        let many: Vec<_> = (0..10)
            .map(|i| {
                let mut a = att(&format!("{i}.png"), "image/png", b"x");
                a.thumbnail = Some(thumb.clone());
                a
            })
            .collect();
        let infos = check(many).unwrap().infos;
        let kept = infos.iter().filter(|i| i.thumbnail.is_some()).count();
        assert_eq!(kept, MAX_THUMBNAILS_TOTAL_BYTES / MAX_THUMBNAIL_BYTES);
        assert!(infos[..kept].iter().all(|i| i.thumbnail.is_some()));
    }

    #[test]
    fn a_long_name_is_cut_in_characters() {
        let name = "あ".repeat(300);
        let c = check(vec![att(&name, "text/plain", b"x")]).unwrap();
        let cut = "あ".repeat(MAX_NAME_CHARS);
        assert_eq!(c.infos[0].name.as_deref(), Some(cut.as_str()));
        assert_eq!(c.blocks[0]["title"], cut);
    }

    #[test]
    fn heic_is_an_image_and_errors_say_what_is_wrong() {
        let c = check(vec![att("a.heic", "image/heic", b"x")]).unwrap();
        assert_eq!(c.infos[0].kind, AttachmentKind::Image);
        let over = vec![b'a'; MAX_BINARY_BYTES + 1];
        let e = check(vec![att("a.png", "image/png", &over)]).unwrap_err();
        assert!(e.contains("20 MiB"), "{e}");
        // A non-text kind that is big is "another kind" without decoding.
        let e = check(vec![att("a.zip", "application/zip", &over)]).unwrap_err();
        assert!(e.contains("not an image"), "{e}");
        // Text just over its limit is "too large".
        let e = check(vec![att(
            "a.txt",
            "text/plain",
            &vec![b'a'; MAX_TEXT_BYTES + 1],
        )])
        .unwrap_err();
        assert!(e.contains("512 KiB"), "{e}");
    }

    #[test]
    fn text_counts_toward_the_total() {
        let a = vec![b'a'; MAX_BINARY_BYTES];
        let b = vec![b'b'; MAX_TOTAL_BYTES - MAX_BINARY_BYTES - MAX_TEXT_BYTES];
        let pdf = att("a.pdf", "application/pdf", &a);
        let img = att("b.png", "image/png", &b);
        let txt = att("c.txt", "text/plain", &vec![b'c'; MAX_TEXT_BYTES]);
        assert!(check(vec![pdf.clone(), img.clone(), txt.clone()]).is_ok());
        let more = att("d.txt", "text/plain", b"x");
        let e = check(vec![pdf, img, txt, more]).unwrap_err();
        assert!(e.contains("in total"), "{e}");
    }

    #[test]
    fn a_text_a_little_over_the_limit_is_too_large_but_a_binary_is_another_kind() {
        let e = check(vec![att("a.txt", "text/plain", &vec![b'a'; 600_000])]).unwrap_err();
        assert!(e.contains("too large") && e.contains("512 KiB"), "{e}");
        let e = check(vec![att(
            "a.bin",
            "application/octet-stream",
            &vec![0xff; 600_000],
        )])
        .unwrap_err();
        assert!(e.contains("not an image"), "{e}");
    }

    #[test]
    fn an_empty_file_is_fine() {
        let c = check(vec![att("e.txt", "text/plain", b"")]).unwrap();
        assert_eq!(c.infos[0].size, Some(0));
        assert_eq!(c.blocks[0]["source"]["data"], "");
    }

    #[test]
    fn an_empty_image_or_pdf_is_another_kind() {
        for (name, ty) in [("e.png", "image/png"), ("e.pdf", "application/pdf")] {
            let err = check(vec![att(name, ty, b"")]).unwrap_err();
            assert!(
                err.contains("is not an image, a PDF or a UTF-8 text file"),
                "{err}"
            );
        }
    }

    #[test]
    fn nothing_is_fine() {
        let c = check(vec![]).unwrap();
        assert!(c.infos.is_empty() && c.blocks.is_empty());
    }
}
