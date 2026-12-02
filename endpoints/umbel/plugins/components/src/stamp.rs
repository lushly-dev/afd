//! Deterministic HTML provenance stamping for saved copies (Patterns spec §5.3, Amendment A31.4).
//!
//! Saved `.html` in a pack carries no embedded digest. When `components-pattern-open` serves
//! `source`, this module stamps `data-pattern-copy="<library>/<pattern>/<name> <revision>"` onto
//! the root element when the HTML has a single root element, or prepends
//! `<!-- pattern-copy: <library>/<pattern>/<name> <revision> -->\n` when it has multiple root
//! nodes, begins with a non-element node, or has an unclosed/malformed root element.

/// HTML5 ASCII whitespace (space, tab, LF, FF, CR).
fn is_html_ws(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | b'\x0C' | b'\r')
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && is_html_ws(bytes[i]) {
        i += 1;
    }
    i
}

/// HTML5 void elements that have no closing tag.
fn is_void_element(tag: &str) -> bool {
    const VOIDS: [&str; 14] = [
        "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
        "source", "track", "wbr",
    ];
    VOIDS.iter().any(|v| tag.eq_ignore_ascii_case(v))
}

/// HTML5 foreign-content roots where `/>` self-closes elements.
fn is_foreign_root(tag: &str) -> bool {
    tag.eq_ignore_ascii_case("svg") || tag.eq_ignore_ascii_case("math")
}

/// HTML5 elements whose end tag is implicitly closed when a same-name start tag opens directly
/// inside them (e.g. `<p>a<p>b</p></p>` parses as sibling `<p>` elements, not a single root).
fn is_auto_closing_sibling(tag: &str) -> bool {
    const AUTO_CLOSE: [&str; 11] = [
        "dd", "dt", "li", "optgroup", "option", "p", "rp", "rt", "td", "th", "tr",
    ];
    AUTO_CLOSE.iter().any(|t| tag.eq_ignore_ascii_case(t))
}

/// HTML5 raw-text / RCDATA elements whose content is scanned for a matching end tag without
/// interpreting inner `<tag>` sequences.
fn is_raw_text_element(tag: &str) -> bool {
    const RAW: [&str; 8] = [
        "iframe", "noembed", "noframes", "script", "style", "textarea", "title", "xmp",
    ];
    RAW.iter().any(|r| tag.eq_ignore_ascii_case(r))
}

struct StartTag {
    /// Byte offset immediately after `<tagname`.
    name_end: usize,
    /// Byte offset immediately after the closing `>` (or `/>`).
    tag_end: usize,
    /// Whether the start tag ended with `/>`.
    self_closing: bool,
    /// Byte ranges `(start, end)` of any existing `data-pattern-copy` attributes on this start tag.
    existing_attrs: Vec<(usize, usize)>,
}

/// Parses an HTML start tag beginning at `start` (`bytes[start] == b'<'`), returning `None` if it
/// is not a well-formed, closed start tag.
fn parse_start_tag(html: &str, start: usize, track_existing: bool) -> Option<StartTag> {
    let bytes = html.as_bytes();
    let len = bytes.len();
    if start + 1 >= len || bytes[start] != b'<' || !bytes[start + 1].is_ascii_alphabetic() {
        return None;
    }
    let mut i = start + 1;
    while i < len && !is_html_ws(bytes[i]) && !matches!(bytes[i], b'/' | b'>' | b'<') {
        i += 1;
    }
    let name_end = i;
    if name_end == start + 1 {
        return None;
    }

    let mut existing_attrs = Vec::new();
    loop {
        i = skip_ws(bytes, i);
        if i >= len {
            return None;
        }
        if bytes[i] == b'>' {
            return Some(StartTag {
                name_end,
                tag_end: i + 1,
                self_closing: false,
                existing_attrs,
            });
        }
        if bytes[i] == b'/' {
            if i + 1 < len && bytes[i + 1] == b'>' {
                return Some(StartTag {
                    name_end,
                    tag_end: i + 2,
                    self_closing: true,
                    existing_attrs,
                });
            }
            // Stray `/` inside a start tag separates attributes in HTML5.
            i += 1;
            continue;
        }
        let attr_start = i;
        while i < len && !is_html_ws(bytes[i]) && !matches!(bytes[i], b'=' | b'/' | b'>') {
            i += 1;
        }
        let attr_name_end = i;
        let after_ws = skip_ws(bytes, i);
        if after_ws < len && bytes[after_ws] == b'=' {
            i = skip_ws(bytes, after_ws + 1);
            if i >= len {
                return None;
            }
            if bytes[i] == b'"' || bytes[i] == b'\'' {
                let quote = bytes[i];
                i += 1;
                while i < len && bytes[i] != quote {
                    i += 1;
                }
                if i >= len {
                    return None;
                }
                i += 1;
            } else {
                while i < len && !is_html_ws(bytes[i]) && bytes[i] != b'>' {
                    i += 1;
                }
            }
        }
        let attr_end = i;
        if track_existing
            && html[attr_start..attr_name_end].eq_ignore_ascii_case("data-pattern-copy")
        {
            existing_attrs.push((attr_start, attr_end));
        }
    }
}

/// Skips an HTML comment starting at `start` (`bytes[start..]` starts with `b"<!--"`), handling
/// HTML5 abrupt endings (`<!-->`, `<!--->`), normal `-->`, and `--!>`. Returns `None` if unclosed.
fn skip_comment(bytes: &[u8], start: usize) -> Option<usize> {
    let rest = &bytes[start..];
    if rest.starts_with(b"<!-->") {
        return Some(start + 5);
    }
    if rest.starts_with(b"<!--->") {
        return Some(start + 6);
    }
    let mut i = start + 4;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"-->") {
            return Some(i + 3);
        }
        if bytes[i..].starts_with(b"--!>") {
            return Some(i + 4);
        }
        i += 1;
    }
    None
}

/// Finds the byte offset immediately after the matching closing tag `</tag...>` of a raw-text or
/// RCDATA element, starting at `from`. Returns `None` if unclosed.
fn skip_raw_text(html: &str, from: usize, tag: &str) -> Option<usize> {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let tag_len = tag.len();
    let mut i = from;
    while i + 2 + tag_len < len {
        let rel = bytes[i..].iter().position(|&b| b == b'<')?;
        i += rel;
        if i + 2 + tag_len < len
            && bytes[i + 1] == b'/'
            && html
                .get(i + 2..i + 2 + tag_len)
                .is_some_and(|s| s.eq_ignore_ascii_case(tag))
        {
            let after = bytes[i + 2 + tag_len];
            if is_html_ws(after) || after == b'/' || after == b'>' {
                let close_rel = bytes[i + 2 + tag_len..].iter().position(|&b| b == b'>')?;
                return Some(i + 2 + tag_len + close_rel + 1);
            }
        }
        i += 1;
    }
    None
}

/// Checks whether `html` consists of a single balanced root HTML element (ignoring leading and
/// trailing ASCII whitespace) and returns its parsed opening [`StartTag`] if so.
fn single_root_start_tag(html: &str) -> Option<StartTag> {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let start = skip_ws(bytes, 0);
    if start >= len || bytes[start] != b'<' {
        return None;
    }
    let root = parse_start_tag(html, start, true)?;
    let root_tag = &html[start + 1..root.name_end];

    if is_void_element(root_tag) || (is_foreign_root(root_tag) && root.self_closing) {
        return (skip_ws(bytes, root.tag_end) == len).then_some(root);
    }
    if root_tag.eq_ignore_ascii_case("plaintext") {
        return None;
    }
    if is_raw_text_element(root_tag) {
        let end = skip_raw_text(html, root.tag_end, root_tag)?;
        return (skip_ws(bytes, end) == len).then_some(root);
    }

    let mut depth: usize = 1;
    let mut foreign_depth: usize = usize::from(is_foreign_root(root_tag));
    let mut i = root.tag_end;

    while i < len && depth > 0 {
        let rel = bytes[i..].iter().position(|&b| b == b'<')?;
        i += rel;
        if bytes[i..].starts_with(b"<!--") {
            i = skip_comment(bytes, i)?;
            continue;
        }
        if foreign_depth > 0 && bytes[i..].starts_with(b"<![CDATA[") {
            let end_rel = bytes[i + 9..].windows(3).position(|w| w == b"]]>")?;
            i = i + 9 + end_rel + 3;
            continue;
        }
        if i + 1 >= len {
            return None;
        }
        let next = bytes[i + 1];
        if next == b'!' || next == b'?' {
            let close_rel = bytes[i + 2..].iter().position(|&b| b == b'>')?;
            i = i + 2 + close_rel + 1;
            continue;
        }
        if next == b'/' {
            if i + 2 < len && bytes[i + 2].is_ascii_alphabetic() {
                let mut end_name_end = i + 2;
                while end_name_end < len
                    && !is_html_ws(bytes[end_name_end])
                    && !matches!(bytes[end_name_end], b'/' | b'>' | b'<')
                {
                    end_name_end += 1;
                }
                let end_name = &html[i + 2..end_name_end];
                let close_rel = bytes[end_name_end..].iter().position(|&b| b == b'>')?;
                i = end_name_end + close_rel + 1;
                if end_name.eq_ignore_ascii_case(root_tag) {
                    depth -= 1;
                }
                if foreign_depth > 0 && is_foreign_root(end_name) {
                    foreign_depth -= 1;
                }
            } else {
                let close_rel = bytes[i + 2..].iter().position(|&b| b == b'>')?;
                i = i + 2 + close_rel + 1;
            }
            continue;
        }
        if next.is_ascii_alphabetic() {
            let child = parse_start_tag(html, i, false)?;
            let child_tag = &html[i + 1..child.name_end];
            i = child.tag_end;
            if is_foreign_root(child_tag) {
                if !child.self_closing {
                    foreign_depth += 1;
                    if child_tag.eq_ignore_ascii_case(root_tag) {
                        depth += 1;
                    }
                }
            } else if foreign_depth > 0 && child.self_closing {
                // Self-closing foreign element does not open a new level.
            } else if foreign_depth == 0 && child_tag.eq_ignore_ascii_case("plaintext") {
                return None;
            } else if (foreign_depth == 0 && is_raw_text_element(child_tag))
                || (foreign_depth > 0
                    && (child_tag.eq_ignore_ascii_case("script")
                        || child_tag.eq_ignore_ascii_case("style")))
            {
                i = skip_raw_text(html, i, child_tag)?;
            } else if child_tag.eq_ignore_ascii_case(root_tag) {
                if depth == 1 && is_auto_closing_sibling(root_tag) {
                    return None;
                }
                depth += 1;
            }
            continue;
        }
        i += 1;
    }

    (depth == 0 && skip_ws(bytes, i) == len).then_some(root)
}

/// If `html` begins (after optional ASCII whitespace) with a `<!-- pattern-copy: ... -->`
/// provenance comment, returns its `(start, end)` byte range so it can be replaced in place.
fn leading_pattern_copy_comment(html: &str) -> Option<(usize, usize)> {
    let bytes = html.as_bytes();
    let start = skip_ws(bytes, 0);
    if !bytes[start..].starts_with(b"<!--") {
        return None;
    }
    let end = skip_comment(bytes, start)?;
    let body_start = skip_ws(bytes, start + 4);
    if html.get(body_start..end)?.starts_with("pattern-copy:") {
        Some((start, end))
    } else {
        None
    }
}

/// Deterministically stamps a saved copy's HTML with its provenance marker.
///
/// Single-root HTML elements receive `data-pattern-copy="<library>/<pattern>/<name> <revision>"`
/// on the root element's start tag; multi-root fragments and fragments beginning with a
/// non-element node receive a prepended `<!-- pattern-copy: <library>/<pattern>/<name> <revision> -->\n`
/// (replacing an existing leading `pattern-copy:` comment in place if already present).
pub(crate) fn stamp_copy_html(
    html: &str,
    library: &str,
    pattern: &str,
    name: &str,
    revision: &str,
) -> String {
    let marker = format!("{library}/{pattern}/{name} {revision}");
    let Some(root) = single_root_start_tag(html) else {
        if let Some((start, end)) = leading_pattern_copy_comment(html) {
            return format!(
                "{}<!-- pattern-copy: {marker} -->{}",
                &html[..start],
                &html[end..]
            );
        }
        return format!("<!-- pattern-copy: {marker} -->\n{html}");
    };
    if root.existing_attrs.is_empty() {
        return format!(
            "{} data-pattern-copy=\"{marker}\"{}",
            &html[..root.name_end],
            &html[root.name_end..]
        );
    }
    // Replace the first existing `data-pattern-copy` attribute in place and drop any duplicates.
    let mut out = String::with_capacity(html.len() + marker.len() + 24);
    let mut cursor = 0;
    for (idx, &(attr_start, attr_end)) in root.existing_attrs.iter().enumerate() {
        if idx == 0 {
            out.push_str(&html[cursor..attr_start]);
            out.push_str("data-pattern-copy=\"");
            out.push_str(&marker);
            out.push('"');
        } else {
            let between = &html[cursor..attr_start];
            let trimmed = between.trim_end_matches(|c: char| c.is_ascii() && is_html_ws(c as u8));
            out.push_str(trimmed);
            let had_ws = trimmed.len() < between.len();
            let next_starts_attr = html
                .as_bytes()
                .get(attr_end)
                .is_some_and(|&b| !is_html_ws(b) && !matches!(b, b'/' | b'>'));
            if had_ws && next_starts_attr {
                out.push(' ');
            }
        }
        cursor = attr_end;
    }
    out.push_str(&html[cursor..]);
    out
}

#[cfg(test)]
mod tests {
    use super::stamp_copy_html;

    const REV: &str = "sha256:1111111111111111111111111111111111111111111111111111111111111111";

    fn stamp(html: &str) -> String {
        stamp_copy_html(html, "example", "empty-collection", "collection-empty", REV)
    }

    #[test]
    fn stamps_single_root_element_with_trailing_newline_and_attributes() {
        let marker = format!("example/empty-collection/collection-empty {REV}");
        assert_eq!(
            stamp("<section><h2>No orders</h2></section>\n"),
            format!("<section data-pattern-copy=\"{marker}\"><h2>No orders</h2></section>\n")
        );
        assert_eq!(
            stamp(
                "  <violet-card class=\"empty\" title=\"a > b\">\n\t<p>None</p>\n</violet-card>\n"
            ),
            format!(
                "  <violet-card data-pattern-copy=\"{marker}\" class=\"empty\" title=\"a > b\">\n\t<p>None</p>\n</violet-card>\n"
            )
        );
    }

    #[test]
    fn handles_nested_same_tag_void_elements_comments_and_raw_text() {
        let marker = format!("example/empty-collection/collection-empty {REV}");
        assert_eq!(
            stamp("<div><div>inner</div></div>\n"),
            format!("<div data-pattern-copy=\"{marker}\"><div>inner</div></div>\n")
        );
        assert_eq!(
            stamp("<section><input type=\"text\"><br><img src=\"x\" /></section>"),
            format!(
                "<section data-pattern-copy=\"{marker}\"><input type=\"text\"><br><img src=\"x\" /></section>"
            )
        );
        assert_eq!(
            stamp("<input type=\"text\">\n"),
            format!("<input data-pattern-copy=\"{marker}\" type=\"text\">\n")
        );
        assert_eq!(
            stamp("<svg viewBox=\"0 0 10 10\"><path d=\"M0 0\"/><svg/></svg>"),
            format!(
                "<svg data-pattern-copy=\"{marker}\" viewBox=\"0 0 10 10\"><path d=\"M0 0\"/><svg/></svg>"
            )
        );
        assert_eq!(
            stamp(
                "<section><!-- </section> --><style>.a::before { content: \"</section>\"; }</style><textarea></section></textarea></section>"
            ),
            format!(
                "<section data-pattern-copy=\"{marker}\"><!-- </section> --><style>.a::before {{ content: \"</section>\"; }}</style><textarea></section></textarea></section>"
            )
        );
        assert_eq!(
            stamp("<SECTION>case-insensitive</section>"),
            format!("<SECTION data-pattern-copy=\"{marker}\">case-insensitive</section>")
        );
    }

    #[test]
    fn prepends_comment_for_multi_root_or_non_element_starts_or_unclosed() {
        let prefix =
            format!("<!-- pattern-copy: example/empty-collection/collection-empty {REV} -->\n");
        for html in [
            "<h2>Title</h2>\n<p>Body</p>\n",
            "<div>a</div><div>b</div>",
            "<!-- intro -->\n<section>Hi</section>\n",
            "<section>Hi</section><!-- trailing -->",
            "Plain text <section>Hi</section>",
            "<section>Hi</section> trailing",
            "Just text",
            "   ",
            "<!DOCTYPE html><section>Hi</section>",
            "<section><div>unclosed",
            "<section class=\"broken",
            "<p>one<p>two</p>",
            "<p>one<p>two</p></p>",
            "<li>one<li>two</li></li>",
        ] {
            assert_eq!(stamp(html), format!("{prefix}{html}"), "input: {html:?}");
        }
    }

    #[test]
    fn replaces_existing_data_pattern_copy_on_root_without_duplicating() {
        let marker = format!("example/empty-collection/collection-empty {REV}");
        assert_eq!(
            stamp(
                "<section class=\"a\" data-pattern-copy=\"old/pat/x sha256:00\" id=\"b\">hi</section>"
            ),
            format!("<section class=\"a\" data-pattern-copy=\"{marker}\" id=\"b\">hi</section>")
        );
        assert_eq!(
            stamp("<section data-pattern-copy='old' data-pattern-copy=\"older\">hi</section>"),
            format!("<section data-pattern-copy=\"{marker}\">hi</section>")
        );
        assert_eq!(
            stamp(
                "<section data-pattern-copy=\"a\" class=foo data-pattern-copy=\"b\"id=\"c\">hi</section>"
            ),
            format!("<section data-pattern-copy=\"{marker}\" class=foo id=\"c\">hi</section>")
        );
    }

    #[test]
    fn replaces_existing_leading_pattern_copy_comment_without_duplicating() {
        let marker = format!("example/empty-collection/collection-empty {REV}");
        assert_eq!(
            stamp("<!-- pattern-copy: old/pat/x sha256:00 -->\n<h2>A</h2>\n<p>B</p>\n"),
            format!("<!-- pattern-copy: {marker} -->\n<h2>A</h2>\n<p>B</p>\n")
        );
        assert_eq!(
            stamp("  <!-- pattern-copy: old/pat/x sha256:00 -->\n<section>A</section>"),
            format!("  <!-- pattern-copy: {marker} -->\n<section>A</section>")
        );
    }

    #[test]
    fn handles_utf8_and_abrupt_comments_without_panicking() {
        let marker = format!("example/empty-collection/collection-empty {REV}");
        let html = "<section><!--><span>日本語 — café</span><!---><p>1 < 2</p></section>\n";
        assert_eq!(
            stamp(html),
            format!(
                "<section data-pattern-copy=\"{marker}\"><!--><span>日本語 — café</span><!---><p>1 < 2</p></section>\n"
            )
        );
    }
}
