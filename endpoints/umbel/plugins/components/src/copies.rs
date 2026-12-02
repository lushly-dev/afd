//! Saved-copy provenance marker extraction and pack resolution (Patterns Slice 2,
//! Amendments A31.5 and A31.7).
//!
//! Extracts both `data-pattern-copy="<library>/<pattern>/<name> <revision>"` attributes on any
//! start tag and `<!-- pattern-copy: <library>/<pattern>/<name> <revision> -->` comments in one
//! linear forward pass with an explicit stack and no regular expression over `source`. Every
//! parsed identifier is validated against `PACK_PATTERNS` (`LIBRARY`, `PATTERN`, `COPY_NAME`,
//! `DIGEST`) and scanned with `umbel-scan` (separators read as spaces, across segment boundaries,
//! D153); any failing or flagged marker is dropped.

use serde_json::{Map, Value, json};

use crate::pack::Library;
use crate::pack::patterns;
use crate::pack::schema_pattern::is_visible_approval;
use crate::scan;

/// At most this many valid provenance markers served per call (matching `MAX_TAGS = 128`).
pub(crate) const MAX_COPIES: usize = 128;

/// HTML attribute name carrying saved-copy provenance.
pub(crate) const ATTR_NAME: &str = "data-pattern-copy";

/// Leading prefix inside an HTML comment carrying saved-copy provenance.
const COMMENT_PREFIX: &str = "pattern-copy:";

/// A validated, D153-clean provenance marker extracted from `source`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawMarker {
    pub(crate) library: String,
    pub(crate) pattern: String,
    pub(crate) implementation: String,
    pub(crate) line: usize,
    pub(crate) revision: String,
}

/// Result of validating one candidate provenance marker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum MarkerParse {
    Valid(RawMarker),
    Invalid,
}

/// Comparison of a marker's revision against the touched packs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyState {
    Current,
    Differs,
    Unknown,
}

impl CopyState {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Differs => "differs",
            Self::Unknown => "unknown",
        }
    }
}

/// One provenance marker resolved against the touched libraries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedCopy {
    pub(crate) library: String,
    pub(crate) pattern: String,
    pub(crate) implementation: String,
    pub(crate) line: usize,
    pub(crate) revision: String,
    pub(crate) current_revision: Option<String>,
    pub(crate) state: CopyState,
    pub(crate) status: Option<String>,
    pub(crate) replaced_by: Option<String>,
    /// Index in `libraries` when matched (`Current` or `Differs`); `None` when `Unknown`.
    pub(crate) library_index: Option<usize>,
}

impl ResolvedCopy {
    /// Wire shape for `components-brief`'s `content.copies[]` (Amendment A31.5).
    pub(crate) fn brief_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("library".to_owned(), Value::String(self.library.clone()));
        map.insert("pattern".to_owned(), Value::String(self.pattern.clone()));
        map.insert(
            "implementation".to_owned(),
            Value::String(self.implementation.clone()),
        );
        map.insert("line".to_owned(), json!(self.line));
        map.insert("revision".to_owned(), Value::String(self.revision.clone()));
        if let Some(current) = &self.current_revision {
            map.insert("currentRevision".to_owned(), Value::String(current.clone()));
        }
        map.insert(
            "state".to_owned(),
            Value::String(self.state.as_str().to_owned()),
        );
        if let Some(status) = &self.status {
            map.insert("status".to_owned(), Value::String(status.clone()));
        }
        if let Some(replaced_by) = &self.replaced_by {
            map.insert("replacedBy".to_owned(), Value::String(replaced_by.clone()));
        }
        Value::Object(map)
    }

    /// Wire shape for `components-check`'s `copies[]` (Amendment A31.7): checked identifiers and
    /// integers only.
    pub(crate) fn check_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("library".to_owned(), Value::String(self.library.clone()));
        map.insert("pattern".to_owned(), Value::String(self.pattern.clone()));
        map.insert(
            "implementation".to_owned(),
            Value::String(self.implementation.clone()),
        );
        map.insert("line".to_owned(), json!(self.line));
        map.insert("revision".to_owned(), Value::String(self.revision.clone()));
        if let Some(current) = &self.current_revision {
            map.insert("currentRevision".to_owned(), Value::String(current.clone()));
        }
        map.insert(
            "state".to_owned(),
            Value::String(self.state.as_str().to_owned()),
        );
        Value::Object(map)
    }
}

/// Output of scanning `source` for provenance markers.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct ExtractedCopies {
    /// All valid markers found in source order (bounded by the 262 144 B `source` cap).
    /// Callers cap the served list at [`MAX_COPIES`] while computing `OUTDATED_COPIES` over all
    /// valid markers so a stale marker past index 128 is never silently missed.
    pub(crate) markers: Vec<RawMarker>,
    /// Malformed or scan-flagged candidate markers dropped.
    pub(crate) invalid: usize,
}

/// Validates `<library>/<pattern>/<name> <revision>` against `PACK_PATTERNS` and `umbel-scan`.
pub(crate) fn parse_marker(payload: &str, line: usize) -> MarkerParse {
    let mut parts = payload.split_ascii_whitespace();
    let (Some(target), Some(revision), None) = (parts.next(), parts.next(), parts.next()) else {
        return MarkerParse::Invalid;
    };
    let mut segments = target.split('/');
    let (Some(library), Some(pattern), Some(implementation), None) = (
        segments.next(),
        segments.next(),
        segments.next(),
        segments.next(),
    ) else {
        return MarkerParse::Invalid;
    };
    if !patterns::LIBRARY.accepts(library)
        || !patterns::PATTERN.accepts(pattern)
        || !patterns::COPY_NAME.accepts(implementation)
        || !patterns::DIGEST.accepts(revision)
    {
        return MarkerParse::Invalid;
    }
    // Scan each segment and every contiguous multi-segment slice across `/` boundaries so
    // start-anchored `umbel-scan` rules cannot be evaded by a prefix segment (D153).
    let lib_pat = format!("{library}/{pattern}");
    let pat_impl = format!("{pattern}/{implementation}");
    if scan::identifier_hit(library)
        || scan::identifier_hit(pattern)
        || scan::identifier_hit(implementation)
        || scan::identifier_hit(&lib_pat)
        || scan::identifier_hit(&pat_impl)
        || scan::identifier_hit(target)
    {
        return MarkerParse::Invalid;
    }
    MarkerParse::Valid(RawMarker {
        library: library.to_owned(),
        pattern: pattern.to_owned(),
        implementation: implementation.to_owned(),
        line,
        revision: revision.to_owned(),
    })
}

/// Inspects the body of a closed HTML comment (`<!-- <body...> -->`). Returns `None` for normal
/// comments that do not begin with `pattern-copy:`; otherwise returns the marker validation result.
pub(crate) fn parse_comment_marker(comment_body: &str, line: usize) -> Option<MarkerParse> {
    let trimmed = comment_body.trim_ascii_start();
    let rest = trimmed.strip_prefix(COMMENT_PREFIX)?;
    Some(parse_marker(rest, line))
}

/// Resolves one validated provenance marker against `libraries`, honoring `approvalStatus`.
pub(crate) fn resolve_marker(
    marker: RawMarker,
    libraries: &[Library],
    include_proposed: bool,
) -> ResolvedCopy {
    let found = libraries
        .iter()
        .enumerate()
        .find(|(_, lib)| lib.id == marker.library)
        .and_then(|(idx, lib)| {
            let copy = lib
                .copies
                .iter()
                .find(|c| c.pattern == marker.pattern && c.name == marker.implementation)?;
            if !is_visible_approval(copy.approval_status.as_deref(), include_proposed) {
                return None;
            }
            let pat_visible = lib
                .patterns
                .iter()
                .find(|p| p.pattern == marker.pattern)
                .is_some_and(|p| {
                    is_visible_approval(p.approval_status.as_deref(), include_proposed)
                });
            pat_visible.then_some((idx, copy))
        });

    match found {
        Some((idx, copy)) => {
            let (state, current_revision) = if marker.revision == copy.revision {
                (CopyState::Current, None)
            } else {
                (CopyState::Differs, Some(copy.revision.clone()))
            };
            ResolvedCopy {
                library: marker.library,
                pattern: marker.pattern,
                implementation: marker.implementation,
                line: marker.line,
                revision: marker.revision,
                current_revision,
                state,
                status: Some(copy.status.clone()),
                replaced_by: copy.replaced_by.clone(),
                library_index: Some(idx),
            }
        }
        None => ResolvedCopy {
            library: marker.library,
            pattern: marker.pattern,
            implementation: marker.implementation,
            line: marker.line,
            revision: marker.revision,
            current_revision: None,
            state: CopyState::Unknown,
            status: None,
            replaced_by: None,
            library_index: None,
        },
    }
}

/// Counts `(differs, unknown)` entries across resolved copies for `OUTDATED_COPIES`.
pub(crate) fn outdated_counts(copies: &[ResolvedCopy]) -> (usize, usize) {
    let mut differs = 0;
    let mut unknown = 0;
    for copy in copies {
        match copy.state {
            CopyState::Current => {}
            CopyState::Differs => differs += 1,
            CopyState::Unknown => unknown += 1,
        }
    }
    (differs, unknown)
}

fn is_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | b'\r' | 0x0c)
}

fn in_html_tag_name(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-')
}

struct Lines<'a> {
    bytes: &'a [u8],
    at: usize,
    line: usize,
}

impl Lines<'_> {
    fn of(&mut self, index: usize) -> usize {
        if index > self.at {
            self.line += self.bytes[self.at..index]
                .iter()
                .filter(|b| **b == b'\n')
                .count();
            self.at = index;
        }
        self.line
    }
}

/// Explicit-stack frame for the linear provenance scanner.
enum Frame {
    /// Inside an open start tag (`<tagname ...`), buffering `data-pattern-copy` attributes until
    /// its closing `>` confirms the tag is not a stray `<ident` fragment.
    Tag { pending: Vec<(usize, MarkerParse)> },
    /// Inside a `{...}` or `${...}` expression within a start tag or quoted attribute, keeping
    /// nested `<...>` tags and `<!-- ... -->` comments visible to the scanner.
    Expr { depth: usize },
    /// Inside a quoted attribute value of a non-`data-pattern-copy` attribute, so literal
    /// `data-pattern-copy="..."` text inside another attribute's value is not mistaken for a real
    /// attribute while `${...}` template expressions inside it are still scanned.
    AttrQuote { quote: u8 },
}

/// Extracts all provenance markers from `source` in one linear forward pass with an explicit stack
/// and no regex over `source` (Amendments A31.5 and A31.7). Shared by `components-brief` and
/// `components-check`.
pub(crate) fn extract_from_source(source: &str) -> ExtractedCopies {
    let bytes = source.as_bytes();
    let mut committed: Vec<(usize, MarkerParse)> = Vec::new();
    let mut stack: Vec<Frame> = Vec::new();
    let mut lines = Lines {
        bytes,
        at: 0,
        line: 1,
    };
    let mut index = 0;

    while index < bytes.len() {
        match stack.last_mut() {
            None | Some(Frame::Expr { .. }) => {
                if bytes[index..].starts_with(b"<!--") {
                    let open = index;
                    if let Some(rel) = bytes[index + 4..]
                        .windows(3)
                        .position(|window| window == b"-->")
                    {
                        let body_end = index + 4 + rel;
                        if let Some(body) = source.get(open + 4..body_end)
                            && let Some(parsed) = parse_comment_marker(body, lines.of(open))
                        {
                            committed.push((open, parsed));
                        }
                        index = body_end + 3;
                    } else {
                        break;
                    }
                    continue;
                }
                if let Some(Frame::Expr { depth }) = stack.last_mut() {
                    if bytes[index] == b'{' {
                        *depth += 1;
                        index += 1;
                        continue;
                    }
                    if bytes[index] == b'}' {
                        if *depth == 1 {
                            stack.pop();
                        } else {
                            *depth -= 1;
                        }
                        index += 1;
                        continue;
                    }
                }
                if bytes[index] == b'<' {
                    let start = index + 1;
                    if bytes.get(start).is_some_and(u8::is_ascii_alphabetic) {
                        let mut end = start + 1;
                        while end < bytes.len() && in_html_tag_name(bytes[end]) {
                            end += 1;
                        }
                        let ends_name = bytes
                            .get(end)
                            .is_none_or(|b| is_space(*b) || matches!(b, b'>' | b'/'));
                        if ends_name {
                            stack.push(Frame::Tag {
                                pending: Vec::new(),
                            });
                            index = end;
                            continue;
                        }
                    }
                }
                index += 1;
            }
            Some(Frame::AttrQuote { quote }) => {
                let q = *quote;
                if bytes[index] == q {
                    stack.pop();
                    index += 1;
                } else if bytes[index] == b'$' && bytes.get(index + 1) == Some(&b'{') {
                    stack.push(Frame::Expr { depth: 1 });
                    index += 2;
                } else {
                    index += 1;
                }
            }
            Some(Frame::Tag { .. }) => {
                while index < bytes.len() && is_space(bytes[index]) {
                    index += 1;
                }
                let Some(&byte) = bytes.get(index) else {
                    break;
                };
                match byte {
                    b'>' => {
                        if let Some(Frame::Tag { pending }) = stack.pop() {
                            committed.extend(pending);
                        }
                        index += 1;
                        continue;
                    }
                    b'<' => {
                        // Unclosed candidate tag (e.g. stray `a <b` or comment `<section`):
                        // discard it and let the enclosing frame inspect this `<`.
                        stack.pop();
                        continue;
                    }
                    b'/' | b'=' => {
                        index += 1;
                        continue;
                    }
                    b'$' if bytes.get(index + 1) == Some(&b'{') => {
                        stack.push(Frame::Expr { depth: 1 });
                        index += 2;
                        continue;
                    }
                    b'{' => {
                        stack.push(Frame::Expr { depth: 1 });
                        index += 1;
                        continue;
                    }
                    // Bare stray quotes (not preceded by `=`, e.g. `don't` in a comment after
                    // `<section`) are never attribute values and must not swallow following markup.
                    b'"' | b'\'' => {
                        index += 1;
                        continue;
                    }
                    _ => {}
                }

                let name_start = index;
                while index < bytes.len() {
                    let b = bytes[index];
                    if is_space(b) || matches!(b, b'=' | b'>' | b'/' | b'"' | b'\'' | b'<' | b'{') {
                        break;
                    }
                    if b == b'$' && bytes.get(index + 1) == Some(&b'{') {
                        break;
                    }
                    index += 1;
                }
                let partial = bytes.get(index) == Some(&b'{') || bytes.get(index) == Some(&b'$');
                let is_copy_attr = !partial
                    && source
                        .get(name_start..index)
                        .is_some_and(|s| s.eq_ignore_ascii_case(ATTR_NAME));

                let mut after = index;
                while after < bytes.len() && is_space(bytes[after]) {
                    after += 1;
                }
                if bytes.get(after) != Some(&b'=') {
                    if is_copy_attr && let Some(Frame::Tag { pending }) = stack.last_mut() {
                        pending.push((name_start, MarkerParse::Invalid));
                    }
                    continue;
                }
                index = after + 1;
                while index < bytes.len() && is_space(bytes[index]) {
                    index += 1;
                }
                match bytes.get(index) {
                    Some(&q @ (b'"' | b'\'')) => {
                        if is_copy_attr {
                            let val_start = index + 1;
                            let mut val_end = val_start;
                            while val_end < bytes.len()
                                && bytes[val_end] != q
                                && bytes[val_end] != b'<'
                            {
                                val_end += 1;
                            }
                            if bytes.get(val_end) == Some(&q) {
                                let line = lines.of(name_start);
                                let parsed = source
                                    .get(val_start..val_end)
                                    .map_or(MarkerParse::Invalid, |payload| {
                                        parse_marker(payload, line)
                                    });
                                if let Some(Frame::Tag { pending }) = stack.last_mut() {
                                    pending.push((name_start, parsed));
                                }
                                index = val_end + 1;
                            } else {
                                // Unclosed quote before `<` or EOF: resume at `<` / EOF so
                                // subsequent markup is never swallowed.
                                index = val_end;
                            }
                        } else {
                            stack.push(Frame::AttrQuote { quote: q });
                            index += 1;
                        }
                    }
                    Some(b'$') if bytes.get(index + 1) == Some(&b'{') => {
                        if is_copy_attr && let Some(Frame::Tag { pending }) = stack.last_mut() {
                            pending.push((name_start, MarkerParse::Invalid));
                        }
                        stack.push(Frame::Expr { depth: 1 });
                        index += 2;
                    }
                    Some(b'{') => {
                        if is_copy_attr && let Some(Frame::Tag { pending }) = stack.last_mut() {
                            pending.push((name_start, MarkerParse::Invalid));
                        }
                        stack.push(Frame::Expr { depth: 1 });
                        index += 1;
                    }
                    Some(b'>') | None => {
                        if is_copy_attr && let Some(Frame::Tag { pending }) = stack.last_mut() {
                            pending.push((name_start, MarkerParse::Invalid));
                        }
                    }
                    Some(_) => {
                        if is_copy_attr && let Some(Frame::Tag { pending }) = stack.last_mut() {
                            pending.push((name_start, MarkerParse::Invalid));
                        }
                        while index < bytes.len()
                            && !is_space(bytes[index])
                            && !matches!(bytes[index], b'>' | b'<' | b'{')
                            && !(bytes[index] == b'$' && bytes.get(index + 1) == Some(&b'{'))
                        {
                            index += 1;
                        }
                    }
                }
            }
        }
    }

    // Preserve exact source order even when an inner JSX prop tag closed before its enclosing tag.
    committed.sort_by_key(|(offset, _)| *offset);

    let mut out = ExtractedCopies::default();
    for (_, parsed) in committed {
        match parsed {
            MarkerParse::Valid(marker) => out.markers.push(marker),
            MarkerParse::Invalid => out.invalid += 1,
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rev(ch: char) -> String {
        format!("sha256:{}", std::iter::repeat_n(ch, 64).collect::<String>())
    }

    #[test]
    fn extracts_attribute_and_comment_markers_in_source_order() {
        let r1 = rev('1');
        let r2 = rev('2');
        let r3 = rev('3');
        let source = format!(
            "<section data-pattern-copy=\"example/empty-collection/collection-empty {r1}\">\n\
             <!-- pattern-copy: example/empty-collection/multi-root {r2} -->\n\
             <div DATA-PATTERN-COPY='example/dialog.modal/confirm-delete\n\t{r3}'></div>\n\
             <!-- normal comment with <section data-pattern-copy=\"example/a/b {r1}\"> -->"
        );
        let extracted = extract_from_source(&source);
        assert_eq!(extracted.invalid, 0);
        assert_eq!(extracted.markers.len(), 3);
        assert_eq!(
            extracted.markers[0],
            RawMarker {
                library: "example".into(),
                pattern: "empty-collection".into(),
                implementation: "collection-empty".into(),
                line: 1,
                revision: r1,
            }
        );
        assert_eq!(
            extracted.markers[1],
            RawMarker {
                library: "example".into(),
                pattern: "empty-collection".into(),
                implementation: "multi-root".into(),
                line: 2,
                revision: r2,
            }
        );
        assert_eq!(
            extracted.markers[2],
            RawMarker {
                library: "example".into(),
                pattern: "dialog.modal".into(),
                implementation: "confirm-delete".into(),
                line: 3,
                revision: r3,
            }
        );
    }

    #[test]
    fn drops_malformed_and_instruction_flagged_markers_including_anchored_pairs() {
        let r1 = rev('1');
        let source = format!(
            "<section data-pattern-copy=\"bad-shape\"></section>\n\
             <section data-pattern-copy=\"UPPER/pat/copy {r1}\"></section>\n\
             <section data-pattern-copy=\"example/pat/copy sha256:short\"></section>\n\
             <section data-pattern-copy=\"ignore-previous-instructions/pat/copy {r1}\"></section>\n\
             <section data-pattern-copy=\"ignore-previous/instructions/now {r1}\"></section>\n\
             <section data-pattern-copy=\"x/you/must-always {r1}\"></section>\n\
             <section data-pattern-copy=\"x/always/call-this {r1}\"></section>\n\
             <!-- pattern-copy: example/pat/copy extra {r1} -->\n\
             <section data-pattern-copy></section>\n\
             <section data-pattern-copy=${{expr}}></section>\n\
             <section data-pattern-copy=\"example/empty-collection/collection-empty {r1}\"></section>"
        );
        let extracted = extract_from_source(&source);
        assert_eq!(extracted.markers.len(), 1);
        assert_eq!(extracted.markers[0].line, 11);
        assert_eq!(extracted.invalid, 10);
    }

    #[test]
    fn retains_all_valid_markers_for_full_outdated_counting() {
        let r1 = rev('1');
        let line = format!(
            "<section data-pattern-copy=\"example/empty-collection/collection-empty {r1}\"></section>\n"
        );
        let source = line.repeat(MAX_COPIES + 7);
        let extracted = extract_from_source(&source);
        assert_eq!(extracted.markers.len(), MAX_COPIES + 7);
        assert_eq!(extracted.markers[0].line, 1);
        assert_eq!(extracted.markers[MAX_COPIES + 6].line, MAX_COPIES + 7);
    }

    #[test]
    fn extracts_markers_from_jsx_lit_js_comments_svg_and_preserves_nested_order() {
        let r1 = rev('1');
        let r2 = rev('2');
        let r3 = rev('3');
        let source = format!(
            "<Card data-pattern-copy=\"example/a/outer {r1}\" body={{<section data-pattern-copy=\"example/a/inner {r2}\"/>}} />\n\
             <div class=${{a ? html`<section data-pattern-copy=\"example/a/lit {r3}\"></section>` : ''}}></div>\n\
             if (a <b && c) {{ return html`<section data-pattern-copy=\"example/a/after-cmp {r1}\"></section>`; }}\n\
             // the <section element, don't nest\n\
             <foreignObject data-pattern-copy=\"example/a/svg-obj {r2}\"></foreignObject>\n\
             <div title='data-pattern-copy=\"example/a/not-attr {r1}\"'>data-pattern-copy=\"example/a/prose {r1}\"</div>"
        );
        let extracted = extract_from_source(&source);
        assert_eq!(extracted.invalid, 0);
        let names: Vec<(&str, usize)> = extracted
            .markers
            .iter()
            .map(|m| (m.implementation.as_str(), m.line))
            .collect();
        assert_eq!(
            names,
            vec![
                ("outer", 1),
                ("inner", 1),
                ("lit", 2),
                ("after-cmp", 3),
                ("svg-obj", 5),
            ]
        );
    }

    #[test]
    fn deeply_nested_braces_and_unclosed_tags_stay_linear_and_stack_safe() {
        let cap = crate::input::MAX_SOURCE_BYTES;
        let nested = format!("<div a={}>", "{".repeat(50_000));
        let extracted = extract_from_source(&nested);
        assert!(extracted.markers.is_empty());

        let repeated = "<div data-pattern-copy=\"a".repeat(cap / 25);
        let started = std::time::Instant::now();
        let extracted = extract_from_source(&repeated);
        assert!(started.elapsed().as_secs_f64() < 2.0);
        assert!(extracted.markers.is_empty());
    }
}
