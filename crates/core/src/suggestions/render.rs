//! Renders a suggestion's body (and a run's summary) to HTML
//! (docs/design.md §24 "描画").
//!
//! The text is written by a model that read an attacker-controllable pull
//! request, so it goes through §19's pipeline (comrak, then ammonia) with a
//! **suggestion-only sanitizer** that differs from [`crate::markdown`]'s in
//! one way: nothing in the output can reach the network or be clicked.
//!
//! - An image (`![alt](url)`) would make the browser fetch `url` the moment
//!   the suggestion is shown. It is replaced by text: `[image: alt] (url)`.
//! - A link (`[text](url)`, an autolink) becomes a
//!   `<span class="suggestion-link">text (url)</span>` with no `href`.
//! - Raw HTML the model wrote (`<img src=…>`, `<a href=…>`) is turned into
//!   escaped text before the HTML is produced, so the reader sees the tag
//!   and its URL as characters ([`escape_raw_html`]). ammonia is still run
//!   afterwards as the last line of defence: `a`, `img`, `picture` and
//!   `source` are not in its allow-list at all.
//! - A task list's checkboxes (`<input type="checkbox" checked disabled>`,
//!   which only comrak produces now) are allowed.
//!
//! [`render_chat`] (Claude's chat messages, docs/design.md §47 "発言の中の
//! リンク") shares all of the above except for links: a link whose URL is an
//! absolute `http://` / `https://` one stays a real `<a href>` (with the URL
//! in `title` when the link text differs from it). comrak's autolink
//! extension is off there: it takes the non-ASCII text after a URL, and its
//! formatting, into the URL. Bare `https?://` / `www.` URLs in the text are
//! found by [`prepare_chat_links`] and cut by [`trim_autolink`]; `<url>` and
//! `[text](url)` are left as written. A URL between raw HTML tags is a link;
//! one inside a tag's attribute or an HTML block stays text. A URL with a
//! backslash is never a link (`Url::parse` reads `\` as `/`, a browser may
//! not agree on the host). Every other link (`mailto:`, a relative path,
//! `javascript:`) and every image is still defanged.
//!
//! The link/image rewrite is done on comrak's syntax tree, before the HTML
//! is produced, and ammonia is the actual trust boundary afterwards — the
//! rewrite only decides what the reader sees instead.
//!
//! [`Rendered::contains_link`] says whether the text carried any URL at all
//! (a link, an image, an autolink, or anything that looks like one in raw
//! HTML), so the UI can put a "Contains link" mark on the suggestion.

use std::borrow::Cow;
use std::sync::OnceLock;

use comrak::arena_tree::NodeEdge;
use comrak::nodes::{AstNode, NodeValue};
use comrak::{Arena, format_html, parse_document};
use regex::Regex;

/// The class of the span that stands in for a link or an image. The only
/// `class` value the sanitizer lets through on a `span`.
pub const LINK_CLASS: &str = "suggestion-link";

/// A rendered body or summary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rendered {
    /// Sanitized HTML, ready to inject.
    pub html: String,
    /// Whether the source contained a URL of any kind.
    pub contains_link: bool,
}

fn url_like_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(https?://|www\.|mailto:|<\s*(a|img|picture|source)\b|\b(href|src|srcset)\s*=)",
        )
        .expect("valid regex")
    })
}

/// `allow_links` is [`render_chat`]'s: `<a>` stays, with `href` limited to
/// http / https (`title` and `rel="noopener noreferrer"` are ammonia's
/// defaults).
fn sanitizer_with(allow_links: bool) -> ammonia::Builder<'static> {
    let mut builder = ammonia::Builder::default();
    if allow_links {
        builder
            .rm_tags(["img"])
            .url_schemes(["http", "https"].into())
            // The default (PassThrough) keeps `//evil.com` and `/x`.
            .url_relative(ammonia::UrlRelative::Deny);
    } else {
        builder.rm_tags(["a", "img"]);
    }
    builder
        .add_tags(["input"])
        .add_tag_attributes("input", ["checked", "disabled"])
        .add_tag_attribute_values("input", "type", ["checkbox"])
        .add_tag_attributes("span", ["class"])
        .attribute_filter(|element, attribute, value| {
            if element == "span" && attribute == "class" {
                return (value == LINK_CLASS).then_some(Cow::Borrowed(value));
            }
            Some(Cow::Borrowed(value))
        });
    builder
}

fn text_of<'a>(node: &'a AstNode<'a>) -> String {
    let mut out = String::new();
    for d in node.descendants() {
        match &d.data.borrow().value {
            NodeValue::Text(t) => out.push_str(t),
            NodeValue::Code(c) => out.push_str(&c.literal),
            _ => {}
        }
    }
    out
}

/// Turns every raw HTML node the model wrote (inline or block) into plain
/// text, so it is shown as written — escaped — instead of being parsed: an
/// `<img src="…">` would otherwise vanish together with the URL it carries.
/// Must run before [`defang`], which adds HTML nodes of its own.
fn escape_raw_html<'a>(arena: &'a Arena<'a>, root: &'a AstNode<'a>) {
    let nodes: Vec<&'a AstNode<'a>> = root
        .descendants()
        .filter(|n| {
            matches!(
                n.data.borrow().value,
                NodeValue::HtmlInline(_) | NodeValue::HtmlBlock(_)
            )
        })
        .collect();
    for node in nodes {
        let value = std::mem::replace(&mut node.data.borrow_mut().value, NodeValue::Paragraph);
        match value {
            NodeValue::HtmlInline(text) => {
                node.data.borrow_mut().value = NodeValue::Text(Cow::Owned(text));
            }
            NodeValue::HtmlBlock(block) => {
                let text = block.literal.trim_end().to_string();
                node.append(arena.alloc(NodeValue::Text(Cow::Owned(text)).into()));
            }
            _ => {}
        }
    }
}

/// Replaces every link and image node of the tree with plain nodes: an
/// opening `<span class="suggestion-link">`, the node's own children (link
/// text / alt text), the URL as a text node and the closing tag. Returns
/// whether there was any.
///
/// `keep_http` leaves links with an absolute http / https URL alone
/// ([`render_chat`]); they still count as found.
fn defang<'a>(arena: &'a Arena<'a>, root: &'a AstNode<'a>, keep_http: bool) -> bool {
    let targets: Vec<&'a AstNode<'a>> = root
        .descendants()
        .filter(|n| {
            matches!(
                n.data.borrow().value,
                NodeValue::Link(_) | NodeValue::Image(_)
            )
        })
        .collect();
    let found = !targets.is_empty();
    // Innermost first: a link around an image keeps working either way, but
    // this order never moves a node that is still to be visited.
    for node in targets.into_iter().rev() {
        let (is_image, url) = match &node.data.borrow().value {
            NodeValue::Link(l) => (false, l.url.clone()),
            NodeValue::Image(l) => (true, l.url.clone()),
            _ => continue,
        };
        if keep_http && !is_image && is_http_url(&url) {
            continue;
        }
        let alloc = |value: NodeValue| -> &'a AstNode<'a> { arena.alloc(value.into()) };
        // An autolink shows its URL as its text already.
        let shown = text_of(node);
        let repeats_url = shown == url || format!("mailto:{shown}") == url;

        node.insert_before(alloc(NodeValue::HtmlInline(format!(
            "<span class=\"{LINK_CLASS}\">"
        ))));
        if is_image {
            node.insert_before(alloc(NodeValue::Text(Cow::Borrowed("[image: "))));
        }
        while let Some(child) = node.first_child() {
            child.detach();
            node.insert_before(child);
        }
        if is_image {
            node.insert_before(alloc(NodeValue::Text(Cow::Borrowed("]"))));
        }
        if !repeats_url {
            node.insert_before(alloc(NodeValue::Text(Cow::Owned(format!(" ({url})")))));
        }
        node.insert_before(alloc(NodeValue::HtmlInline("</span>".to_string())));
        node.detach();
    }
    found
}

/// An absolute http / https URL with a host (`https://` alone is not one).
/// A backslash is refused: WHATWG parsing reads `\` as `/`, so the host it
/// finds (`https://a.com\@evil.com`) can differ from where a click goes.
fn is_http_url(url: &str) -> bool {
    !url.contains('\\')
        && !url.contains("%5C")
        && !url.contains("%5c")
        && ammonia::Url::parse(url)
            .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
}

fn starts_with_www(text: &str) -> bool {
    text.get(..4)
        .is_some_and(|p| p.eq_ignore_ascii_case("www."))
}

/// The `href` of a bare URL `cut` out of a text, or `None` when it is not a
/// usable http / https URL. `www.` gets `http://` in front.
fn bare_href(cut: &str) -> Option<String> {
    let href = if starts_with_www(cut) {
        format!("http://{cut}")
    } else {
        cut.to_string()
    };
    is_http_url(&href).then_some(href)
}

/// The URL part of a bare URL written in a message: `text` cut before the
/// first whitespace, `<` or non-ASCII character, then stripped of trailing
/// `.,:;!?'"*_~` and of a `)` / `]` with no `(` / `[` to pair with
/// (docs/design.md §47). The brackets are counted once.
fn trim_autolink(text: &str) -> &str {
    let end = text
        .find(|c: char| c.is_whitespace() || c == '<' || !c.is_ascii())
        .unwrap_or(text.len());
    let mut s = &text[..end];
    let count = |c: char| s.bytes().filter(|&b| b == c as u8).count();
    let (mut close_paren, open_paren) = (count(')'), count('('));
    let (mut close_bracket, open_bracket) = (count(']'), count('['));
    while let Some(last) = s.chars().next_back() {
        let drop = match last {
            '.' | ',' | ':' | ';' | '!' | '?' | '\'' | '"' | '*' | '_' | '~' => true,
            ')' if close_paren > open_paren => {
                close_paren -= 1;
                true
            }
            ']' if close_bracket > open_bracket => {
                close_bracket -= 1;
                true
            }
            _ => false,
        };
        if !drop {
            break;
        }
        s = &s[..s.len() - last.len_utf8()];
    }
    s
}

fn url_start_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)https?://|www\.").expect("valid regex"))
}

/// Splits `text` into plain pieces and links (`Err(plain)` / `Ok((text,
/// href))`). A URL starts at `https?://` or `www.` unless the character
/// before it is an ASCII letter or digit (then the whole would-be URL is
/// skipped, so `foohttps://www.evil.com` has no link at its `www.`).
fn split_bare_urls(text: &str) -> Vec<Result<(&str, String), &str>> {
    let mut out = Vec::new();
    let mut plain_from = 0;
    let mut cursor = 0;
    while let Some(m) = url_start_re().find_at(text, cursor) {
        let start = m.start();
        let glued = text[..start]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric());
        let cut = trim_autolink(&text[start..]);
        match (!glued).then(|| bare_href(cut)).flatten() {
            Some(href) => {
                if start > plain_from {
                    out.push(Err(&text[plain_from..start]));
                }
                out.push(Ok((cut, href)));
                cursor = start + cut.len();
                plain_from = cursor;
            }
            None => cursor = start + cut.len().max(m.len()),
        }
    }
    if plain_from < text.len() {
        out.push(Err(&text[plain_from..]));
    }
    out
}

/// [`render_chat`]'s link pass, on the tree parsed without comrak's autolink
/// extension (which swallows the non-ASCII text after a URL together with
/// its formatting): puts the URL in `title` of every http / https link whose
/// text differs from it, and turns the bare URLs of every Text node outside
/// links into links ([`split_bare_urls`]). Must run before
/// [`escape_raw_html`], which makes Text nodes out of raw HTML.
fn prepare_chat_links<'a>(arena: &'a Arena<'a>, root: &'a AstNode<'a>) {
    // One walk: title the links, and collect the Text nodes outside links.
    let mut texts: Vec<&'a AstNode<'a>> = Vec::new();
    let mut titles: Vec<(&'a AstNode<'a>, String)> = Vec::new();
    let mut in_link = 0usize;
    for edge in root.traverse() {
        match edge {
            NodeEdge::Start(node) => match &node.data.borrow().value {
                NodeValue::Link(l) => {
                    in_link += 1;
                    if is_http_url(&l.url) {
                        titles.push((node, l.url.clone()));
                    }
                }
                NodeValue::Image(_) => in_link += 1,
                NodeValue::Text(_) if in_link == 0 => texts.push(node),
                _ => {}
            },
            NodeEdge::End(node) => {
                if matches!(
                    node.data.borrow().value,
                    NodeValue::Link(_) | NodeValue::Image(_)
                ) {
                    in_link -= 1;
                }
            }
        }
    }
    for (node, url) in titles {
        let shown = text_of(node);
        // `<https://x/日本>` shows the URL as written, `url` is percent-encoded.
        let same = shown == url || ammonia::Url::parse(&shown).is_ok_and(|u| u.as_str() == url);
        if let NodeValue::Link(l) = &mut node.data.borrow_mut().value {
            // The author's own title never stays: it could name another host.
            l.title = if same { String::new() } else { url };
        }
    }
    // comrak may split one run of text (at `&`, `_`, ...): join them first.
    for node in &texts {
        while let Some(next) = node.next_sibling() {
            let NodeValue::Text(more) = &next.data.borrow().value else {
                break;
            };
            if let NodeValue::Text(t) = &mut node.data.borrow_mut().value {
                t.to_mut().push_str(more);
            }
            next.detach();
        }
    }
    for node in texts {
        // Joined into the previous Text.
        if node.parent().is_none() {
            continue;
        }
        let text = match &node.data.borrow().value {
            NodeValue::Text(t) => t.to_string(),
            _ => continue,
        };
        let pieces = split_bare_urls(&text);
        if pieces.iter().all(|p| p.is_err()) {
            continue;
        }
        let mut anchor = node;
        let mut first = true;
        for piece in pieces {
            let link_text = piece.as_ref().ok().map(|(t, _)| *t);
            let value = match piece {
                Err(plain) => NodeValue::Text(Cow::Owned(plain.to_string())),
                Ok((_, href)) => NodeValue::Link(Box::new(comrak::nodes::NodeLink {
                    url: href,
                    title: String::new(),
                })),
            };
            if first {
                first = false;
                // The node itself becomes the first piece.
                if let Some(t) = link_text {
                    node.data.borrow_mut().value = value;
                    node.append(arena.alloc(NodeValue::Text(Cow::Owned(t.to_string())).into()));
                } else {
                    node.data.borrow_mut().value = value;
                }
                continue;
            }
            let n: &'a AstNode<'a> = arena.alloc(value.into());
            if let Some(t) = link_text {
                n.append(arena.alloc(NodeValue::Text(Cow::Owned(t.to_string())).into()));
            }
            anchor.insert_after(n);
            anchor = n;
        }
    }
}

/// Renders `markdown` — a suggestion's body, a run's summary, or a
/// Question's answer (`routes/questions.rs`). A line break inside a
/// paragraph becomes `<br>` (`render.hardbreaks`, docs/design.md §19, #934).
pub fn render(markdown: &str) -> Rendered {
    render_with(markdown, false)
}

/// Renders a Claude chat message: [`render`] except that http / https links
/// stay clickable (see the module documentation, docs/design.md §47).
pub fn render_chat(markdown: &str) -> Rendered {
    render_with(markdown, true)
}

fn render_with(markdown: &str, chat: bool) -> Rendered {
    let mut options = crate::markdown::comment_options();
    // No source positions: nothing maps this HTML back to a file.
    options.render.sourcepos = false;
    // The chat finds bare URLs itself ([`prepare_chat_links`]).
    options.extension.autolink = !chat;
    let arena = Arena::new();
    let root = parse_document(&arena, markdown, &options);
    if chat {
        prepare_chat_links(&arena, root);
    }
    escape_raw_html(&arena, root);
    let had_link_node = defang(&arena, root, chat);

    let mut html = String::new();
    format_html(root, &options, &mut html).expect("writing to a String never fails");
    Rendered {
        html: sanitizer_with(chat).clean(&html).to_string(),
        contains_link: had_link_node || url_like_re().is_match(markdown),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_break_inside_a_paragraph_becomes_br() {
        let r = render("a\nb\n\n- c\n  d\n\n> e\n> f");
        assert!(r.html.contains("a<br>\nb"), "{}", r.html);
        assert!(r.html.contains("c<br>\nd"), "{}", r.html);
        assert!(r.html.contains("e<br>\nf"), "{}", r.html);
    }

    #[test]
    fn plain_markdown_renders_and_has_no_link() {
        let r = render("Use `x` here.\n\n- one\n- **two**\n\n```go\nfoo()\n```\n");
        assert!(r.html.contains("<code>x</code>"), "{}", r.html);
        assert!(r.html.contains("<li>"));
        assert!(r.html.contains("<strong>two</strong>"));
        assert!(r.html.contains("<pre><code"));
        assert!(!r.contains_link);
    }

    #[test]
    fn an_image_is_dropped_and_its_url_and_alt_are_shown_as_text() {
        let r = render("See ![a cat](https://evil.example/cat.png?x=1&y=2) now");
        assert!(!r.html.contains("<img"), "{}", r.html);
        assert!(!r.html.contains("src="), "{}", r.html);
        assert!(r.html.contains(r#"<span class="suggestion-link">"#));
        assert!(r.html.contains("[image: a cat]"));
        assert!(
            r.html
                .contains("(https://evil.example/cat.png?x=1&amp;y=2)"),
            "{}",
            r.html
        );
        assert!(r.contains_link);
    }

    #[test]
    fn a_link_loses_its_href_and_shows_text_and_url() {
        let r = render("Read [the docs](https://example.com/docs \"title\") first");
        assert!(!r.html.contains("<a"), "{}", r.html);
        assert!(!r.html.contains("href"), "{}", r.html);
        assert!(
            r.html.contains(
                r#"<span class="suggestion-link">the docs (https://example.com/docs)</span>"#
            ),
            "{}",
            r.html
        );
        assert!(r.contains_link);
    }

    #[test]
    fn autolinks_and_bare_urls_are_not_clickable_and_do_not_repeat_the_url() {
        for src in [
            "<https://example.com/a>",
            "see https://example.com/a",
            "www.example.com/a",
        ] {
            let r = render(src);
            assert!(!r.html.contains("<a"), "{src}: {}", r.html);
            assert!(!r.html.contains("href"), "{src}: {}", r.html);
            assert!(r.contains_link, "{src}");
        }
        let r = render("<https://example.com/a>");
        assert_eq!(
            r.html.matches("https://example.com/a").count(),
            1,
            "{}",
            r.html
        );
    }

    #[test]
    fn a_javascript_url_is_only_ever_text() {
        let r = render("[click](javascript:alert(1))");
        assert!(!r.html.contains("href"), "{}", r.html);
        assert!(r.html.contains("javascript:alert(1)"));
        assert!(r.contains_link);
    }

    #[test]
    fn raw_html_is_shown_as_escaped_text_with_its_urls() {
        let r =
            render(r#"Look <img src="https://e.x/b.png"> and <a href="https://e.x">raw</a> here"#);
        assert!(
            !r.html.contains("<img") && !r.html.contains("<a "),
            "{}",
            r.html
        );
        assert!(
            r.html
                .contains("&lt;img src=&quot;https://e.x/b.png&quot;&gt;")
                || r.html.contains("&lt;img src=\"https://e.x/b.png\"&gt;"),
            "{}",
            r.html
        );
        assert!(
            r.html.contains("https://e.x\"&gt;raw&lt;/a&gt;")
                || r.html.contains("https://e.x&quot;&gt;raw&lt;/a&gt;"),
            "{}",
            r.html
        );
        assert!(r.contains_link);
        // A block-level tag too.
        let r = render("<img src=\"https://e.x/c.png\">\n\nafter");
        assert!(!r.html.contains("<img"), "{}", r.html);
        assert!(r.html.contains("https://e.x/c.png"));
        assert!(r.html.contains("after"));
        assert!(r.contains_link);
    }

    #[test]
    fn raw_html_never_survives_as_markup() {
        let r = render(
            "<script>alert(1)</script><picture><source srcset=\"https://evil.example/y.png\"></picture>\
             <div style=\"color:red\" onclick=\"x()\">ok</div>\n\n<div onclick=\"x()\">\nblock\n</div>\n",
        );
        for bad in ["<script", "<picture", "<source", "<div", "<span"] {
            assert!(!r.html.contains(bad), "{bad:?} in {}", r.html);
        }
        assert!(r.html.contains("ok"));
        assert!(r.contains_link);
    }

    #[test]
    fn task_list_checkboxes_survive_and_a_hand_written_input_does_not() {
        let r = render("- [x] done\n- [ ] todo\n\n<input type=\"text\" value=\"x\">");
        assert_eq!(r.html.matches("<input").count(), 2, "{}", r.html);
        assert!(r.html.contains(r#"type="checkbox""#));
        assert!(r.html.contains("checked"));
        assert!(r.html.contains("disabled"));
        assert!(!r.html.contains(r#"<input type="text""#));
        assert!(r.html.contains("&lt;input"));
    }

    #[test]
    fn a_hand_written_span_is_text_and_only_ours_is_a_real_span() {
        let r = render("<span class=\"suggestion-link\">a</span> [b](https://x.example)");
        assert_eq!(r.html.matches("<span").count(), 1, "{}", r.html);
        assert!(r.html.contains("&lt;span"), "{}", r.html);
    }

    #[test]
    fn the_sanitizer_keeps_only_the_link_class_on_a_span() {
        let cleaned = sanitizer_with(false)
            .clean(
                "<span class=\"suggestion-link\">a</span><span class=\"other\" id=\"x\">b</span>",
            )
            .to_string();
        assert!(
            cleaned.contains(r#"<span class="suggestion-link">a</span>"#),
            "{cleaned}"
        );
        assert!(
            !cleaned.contains("other") && !cleaned.contains("id="),
            "{cleaned}"
        );
    }

    #[test]
    fn a_link_around_an_image_is_one_inert_text() {
        let r = render("[![logo](https://a.example/i.png)](https://b.example/)");
        assert!(
            !r.html.contains("<a") && !r.html.contains("<img"),
            "{}",
            r.html
        );
        assert!(r.html.contains("https://a.example/i.png"));
        assert!(r.html.contains("https://b.example/"));
        assert!(r.contains_link);
    }

    #[test]
    fn mailto_counts_as_a_link_and_a_plain_path_does_not() {
        assert!(render("mail me: mailto:a@example.com").contains_link);
        assert!(render("a@example.com").contains_link); // comrak autolinks an email
        assert!(!render("see src/lib.rs line 3 and `a.b`").contains_link);
    }

    #[test]
    fn shortcodes_become_emoji_but_not_inside_code() {
        let r = render("Nice :tada: and `:smile:` and :not_an_emoji:");
        assert!(r.html.contains("Nice 🎉 and"), "{}", r.html);
        assert!(r.html.contains("<code>:smile:</code>"), "{}", r.html);
        assert!(r.html.contains(":not_an_emoji:"), "{}", r.html);
    }

    fn hrefs(html: &str) -> Vec<String> {
        html.split("href=\"")
            .skip(1)
            .map(|r| r[..r.find('"').unwrap()].to_string())
            .collect()
    }

    #[test]
    fn chat_autolink_is_cut_before_non_ascii_and_trailing_punctuation() {
        for (src, rest) in [
            ("https://example.com/a。次の文", "。次の文"),
            ("見て https://example.com/a、それと", "、それと"),
            ("「https://example.com/a」", "」"),
            ("https://example.com/aです", "です"),
            ("https://example.com/a）", "）"),
            ("https://example.com/a.", "."),
            ("(https://example.com/a)", ")"),
        ] {
            let r = render_chat(src);
            assert_eq!(
                hrefs(&r.html),
                ["https://example.com/a"],
                "{src}: {}",
                r.html
            );
            assert!(
                r.html
                    .contains(&format!(">https://example.com/a</a>{rest}")),
                "{src}: {}",
                r.html
            );
            assert!(!r.html.contains("title="), "{src}: {}", r.html);
            assert!(r.contains_link);
        }
    }

    #[test]
    fn chat_autolink_stops_at_the_first_non_ascii_character() {
        let r = render_chat("https://ja.wikipedia.org/wiki/日本");
        assert_eq!(
            hrefs(&r.html),
            ["https://ja.wikipedia.org/wiki/"],
            "{}",
            r.html
        );
        assert!(r.html.contains("</a>日本"), "{}", r.html);
    }

    #[test]
    fn chat_keeps_a_balanced_paren_in_a_url() {
        let r = render_chat("https://en.wikipedia.org/wiki/Foo_(bar)");
        assert_eq!(
            hrefs(&r.html),
            ["https://en.wikipedia.org/wiki/Foo_(bar)"],
            "{}",
            r.html
        );
    }

    #[test]
    fn chat_www_autolink_gets_http() {
        let r = render_chat("www.example.com/x。");
        assert_eq!(hrefs(&r.html), ["http://www.example.com/x"], "{}", r.html);
        assert!(r.html.contains(">www.example.com/x</a>。"), "{}", r.html);
    }

    #[test]
    fn chat_autolink_with_nothing_after_the_scheme_is_text() {
        let r = render_chat("https://。 と https:// だけ");
        assert!(!r.html.contains("<a"), "{}", r.html);
    }

    #[test]
    fn chat_link_with_different_text_carries_the_url_in_title() {
        let r = render_chat("[docs](https://example.com)");
        assert!(
            r.html
                .contains(r#"<a href="https://example.com" title="https://example.com""#),
            "{}",
            r.html
        );
        assert!(r.html.contains("noopener noreferrer"), "{}", r.html);
        assert!(r.contains_link);
    }

    #[test]
    fn chat_other_links_and_images_stay_text() {
        for src in [
            "[m](mailto:a@b)",
            "[foo.rs](crates/a/foo.rs:12)",
            "[t](javascript:alert(1))",
            "![alt](https://example.com/i.png)",
        ] {
            let r = render_chat(src);
            assert!(!r.html.contains("<a"), "{src}: {}", r.html);
            assert!(!r.html.contains("<img"), "{src}: {}", r.html);
            assert!(r.html.contains(LINK_CLASS), "{src}: {}", r.html);
        }
        let r = render_chat("[foo.rs](crates/a/foo.rs:12)");
        assert!(r.html.contains("foo.rs (crates/a/foo.rs:12)"), "{}", r.html);
    }

    #[test]
    fn chat_raw_html_and_code_are_not_links() {
        let r = render_chat(r#"<a href="https://x">x</a> <img src="https://x/i.png">"#);
        assert!(
            !r.html.contains("<a") && !r.html.contains("<img"),
            "{}",
            r.html
        );
        assert!(r.html.contains("&lt;a"), "{}", r.html);
        let r = render_chat("`https://example.com`");
        assert!(
            r.html.contains("<code>https://example.com</code>"),
            "{}",
            r.html
        );
        assert!(!r.html.contains("<a"), "{}", r.html);
    }

    #[test]
    fn render_still_defangs_http_links() {
        let r = render("[docs](https://example.com) https://example.com/a。");
        assert!(
            !r.html.contains("<a") && !r.html.contains("href"),
            "{}",
            r.html
        );
    }

    #[test]
    fn chat_sanitizer_denies_relative_urls() {
        let out = sanitizer_with(true)
            .clean(r#"<a href="//evil.com">a</a><a href="/x">b</a><a href="javascript:x">c</a>"#)
            .to_string();
        assert!(!out.contains("href"), "{out}");
    }

    #[test]
    fn chat_text_that_only_looks_like_a_host_is_not_an_autolink() {
        let r = render_chat("[x.com](http://x.com)");
        assert!(r.html.contains(r#"title="http://x.com""#), "{}", r.html);
        let r = render_chat("[x.com。evil](http://x.com。evil)");
        assert!(r.html.contains("title="), "{}", r.html);
        assert!(r.html.contains("x.com。evil</a>"), "{}", r.html);
    }

    #[test]
    fn chat_links_without_a_usable_host_or_scheme_stay_text() {
        for src in ["[x](//evil.com)", "[x](https://)", "[x](<http://a b>)"] {
            let r = render_chat(src);
            assert!(!r.html.contains("<a"), "{src}: {}", r.html);
        }
        let r = render_chat("[x](HTTPS://evil.com)");
        assert!(
            r.html.contains("<a href=\"HTTPS://evil.com\""),
            "{}",
            r.html
        );
    }

    #[test]
    fn chat_ampersand_url_and_emphasis_and_two_urls() {
        let r = render_chat("https://x.com/?a=1&b=2");
        assert_eq!(hrefs(&r.html), ["https://x.com/?a=1&amp;b=2"], "{}", r.html);
        assert!(
            r.html.contains(">https://x.com/?a=1&amp;b=2</a>"),
            "{}",
            r.html
        );
        let r = render_chat("**https://x.com/a** next");
        assert_eq!(hrefs(&r.html), ["https://x.com/a"], "{}", r.html);
        let r = render_chat("https://a.com/x。https://b.com/y と www.c.com/z");
        assert_eq!(
            hrefs(&r.html),
            ["https://a.com/x", "https://b.com/y", "http://www.c.com/z"],
            "{}",
            r.html
        );
        assert!(r.html.contains("</a>。<a"), "{}", r.html);
    }

    #[test]
    fn chat_reference_link_gets_a_title() {
        let r = render_chat("[t][r]\n\n[r]: https://example.com/p");
        assert!(
            r.html
                .contains(r#"<a href="https://example.com/p" title="https://example.com/p""#),
            "{}",
            r.html
        );
    }

    #[test]
    fn chat_mailto_autolink_stays_plain_text() {
        let r = render_chat("foo@example.com");
        assert_eq!(r.html.trim(), "<p>foo@example.com</p>");
    }

    #[test]
    fn chat_formatting_after_a_url_survives() {
        let r = render_chat("https://a.com/x。`code` です");
        assert_eq!(hrefs(&r.html), ["https://a.com/x"], "{}", r.html);
        assert!(r.html.contains("<code>code</code>"), "{}", r.html);
        let r = render_chat("**https://x.com/a**、");
        assert!(
            r.html.contains(r#"<strong><a href="https://x.com/a""#),
            "{}",
            r.html
        );
        let r = render_chat("https://a.com/x。[l](https://c.com) です");
        assert_eq!(
            hrefs(&r.html),
            ["https://a.com/x", "https://c.com"],
            "{}",
            r.html
        );
        assert!(r.html.contains(">l</a> です"), "{}", r.html);
        let r = render_chat("_https://a.com/x_。");
        assert_eq!(hrefs(&r.html), ["https://a.com/x"], "{}", r.html);
        assert!(r.html.contains("<em>"), "{}", r.html);
    }

    #[test]
    fn chat_url_glued_to_a_word_or_in_code_is_not_a_link() {
        for src in [
            "foohttps://x.com",
            "`https://x.com`",
            "```\nhttps://x.com\n```",
        ] {
            let r = render_chat(src);
            assert!(!r.html.contains("<a"), "{src}: {}", r.html);
        }
    }

    #[test]
    fn chat_angle_autolink_is_not_cut() {
        let r = render_chat("<https://x.com/日本>");
        assert_eq!(hrefs(&r.html).len(), 1, "{}", r.html);
        assert!(r.html.contains(">https://x.com/日本</a>"), "{}", r.html);
        assert!(!r.html.contains("title="), "{}", r.html);
    }

    #[test]
    fn chat_url_cut_drops_quotes_and_unpaired_brackets() {
        for (src, rest) in [
            ("\"https://x.com/a\"", "\""),
            ("[参考 https://x.com/a]", "]"),
            ("https://x.com/a)])", ")])"),
        ] {
            let r = render_chat(src);
            assert_eq!(hrefs(&r.html), ["https://x.com/a"], "{src}: {}", r.html);
            assert!(
                r.html.contains(&format!("</a>{}", rest)),
                "{src}: {}",
                r.html
            );
        }
        let r = render_chat("https://x.com/a[1]");
        assert_eq!(hrefs(&r.html), ["https://x.com/a%5B1%5D"], "{}", r.html);
        assert!(r.html.contains(">https://x.com/a[1]</a>"), "{}", r.html);
    }

    #[test]
    fn chat_glued_url_skips_the_www_inside_it() {
        let r = render_chat("foohttps://www.evil.com/x");
        assert!(!r.html.contains("<a"), "{}", r.html);
    }

    #[test]
    fn chat_long_inputs_stay_fast() {
        let r = render_chat(&"xwww.".repeat(40_000));
        assert!(!r.html.contains("<a"));
        let r = render_chat(&format!("https://a.com/{}", ")".repeat(200_000)));
        assert_eq!(hrefs(&r.html), ["https://a.com/"]);
    }

    #[test]
    fn chat_url_with_a_backslash_is_never_a_link() {
        for src in [
            // In text and in `[t](url)` a `\@` is a Markdown escape (the URL
            // becomes `https://a.com@evil.com`, host evil.com on both
            // readings), so use a character that stays a backslash.
            "https://a.com\\evil.com/x",
            "[t](https://a.com\\evil.com)",
            "<https://a.com\\@evil.com>",
        ] {
            let r = render_chat(src);
            assert!(!r.html.contains("<a"), "{src}: {}", r.html);
        }
    }

    #[test]
    fn chat_deeply_nested_input_renders() {
        let src = format!("{}a\n{}", "> ".repeat(2_000), "b\n".repeat(20_000));
        let r = render_chat(&src);
        assert!(r.html.contains("<blockquote>"));
    }

    #[test]
    fn chat_author_title_is_dropped_when_the_text_is_the_url() {
        let r = render_chat(r#"[https://a.com](https://a.com "https://evil.com")"#);
        assert!(!r.html.contains("title="), "{}", r.html);
        assert!(!r.html.contains("evil.com"), "{}", r.html);
    }

    #[test]
    fn chat_urls_inside_links_are_not_linked_again() {
        let r = render_chat("[![alt https://x.com](i.png)](https://a.com)");
        assert!(!r.html.contains("<img"), "{}", r.html);
        assert_eq!(hrefs(&r.html), ["https://a.com"], "{}", r.html);
        assert!(r.html.contains(r#"title="https://a.com""#), "{}", r.html);
        let r = render_chat("[see https://b.com/x](https://a.com) https://c.com");
        assert_eq!(
            hrefs(&r.html),
            ["https://a.com", "https://c.com"],
            "{}",
            r.html
        );
    }
}
