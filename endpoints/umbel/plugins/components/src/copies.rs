//! Saved-copy provenance marker extraction and pack resolution (Patterns Slice 2,
//! Amendments A31.5 and A31.7).
//!
//! Extracts both `data-pattern-copy="<library>/<pattern>/<name> <revision>"` attributes on any
//! start tag and `<!-- pattern-copy: <library>/<pattern>/<name> <revision> -->` comments in one
//! linear forward pass that finds each by its own text, with no regular expression. Every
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

impl ExtractedCopies {
    /// Keeps a valid marker or counts an invalid one, and says whether it was valid.
    fn take(&mut self, parsed: MarkerParse) -> bool {
        match parsed {
            MarkerParse::Valid(marker) => {
                self.markers.push(marker);
                true
            }
            MarkerParse::Invalid => {
                self.invalid += 1;
                false
            }
        }
    }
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

/// The marking comment at `index`, where `<!--` is: its payload and the index just past it. `None`
/// for any other comment, whose content is read like the rest of the page. A payload holds no `<`
/// or `>`, so the search for its end stops at either, and one that does not close is malformed.
fn marking_comment(source: &str, index: usize) -> Option<(&str, usize)> {
    let rest = source.get(index + 4..)?.trim_ascii_start();
    let payload = rest.strip_prefix(COMMENT_PREFIX)?;
    let length = payload
        .bytes()
        .position(|byte| matches!(byte, b'<' | b'>'))
        .unwrap_or(payload.len());
    let end = source.len() - payload.len() + length + 1;
    let (payload, rest) = payload.split_at(length);
    let closed = payload
        .strip_suffix("--")
        .or_else(|| payload.strip_suffix("--!"))
        .filter(|_| rest.starts_with('>'))
        .unwrap_or_default();
    Some((closed, end))
}

/// One `data-pattern-copy` in a source, by what follows its name.
enum Attribute<'a> {
    /// No `=`: prose or code that only names the attribute.
    Named,
    /// `=` and no quoted value: an expression, or a bare or unclosed one.
    Unquoted,
    /// The value, and the index of its first byte.
    Quoted(&'a str, usize),
}

/// Reads past the attribute's name, which ends at `from`.
fn attribute(source: &str, from: usize) -> Attribute<'_> {
    let bytes = source.as_bytes();
    let space = |mut index: usize| {
        while bytes.get(index).is_some_and(u8::is_ascii_whitespace) {
            index += 1;
        }
        index
    };
    let equals = space(from);
    if bytes.get(equals) != Some(&b'=') {
        return Attribute::Named;
    }
    let mut open = space(equals + 1);
    // A literal in JSX's `{…}` or a template's `${…}`, and a quote escaped in a script's string.
    open += usize::from(bytes[open..].starts_with(b"${"));
    if bytes.get(open) == Some(&b'{') {
        open = space(open + 1);
    }
    let escaped = bytes.get(open) == Some(&b'\\');
    open += usize::from(escaped);
    let Some(quote) = bytes.get(open).filter(|b| matches!(b, b'"' | b'\'' | b'`')) else {
        return Attribute::Unquoted;
    };
    let start = open + 1;
    bytes[start..]
        .iter()
        .position(|byte| byte == quote)
        .and_then(|length| source.get(start..start + length))
        .map_or(Attribute::Unquoted, |value| {
            let value = if escaped {
                value.strip_suffix('\\').unwrap_or(value)
            } else {
                value
            };
            Attribute::Quoted(value, start)
        })
}

/// Whether the attribute's name starts at `index`, where one can start in a tag: not inside a
/// longer name (`x-data-pattern-copy`) or a binding (`:data-pattern-copy`).
fn names_attribute(bytes: &[u8], index: usize) -> bool {
    bytes
        .get(index..index + ATTR_NAME.len())
        .is_some_and(|name| name.eq_ignore_ascii_case(ATTR_NAME.as_bytes()))
        && index.checked_sub(1).is_none_or(|before| {
            bytes[before].is_ascii_whitespace()
                || matches!(bytes[before], b'/' | b'"' | b'\'' | b'`' | b'}')
        })
}

/// Extracts all provenance markers from `source`, in source order, for `components-brief` and
/// `components-check` (Amendments A31.5 and A31.7). One forward pass with no regular expression,
/// which finds a marker by its own text and reads no markup or code around it. A page may be HTML,
/// JSX or a script's templates, where a region can sit in a tag's expression and a stray quote, `<`
/// or `<!--` means nothing, so a reader that followed the syntax could silently miss an outdated
/// region. A marker in a page's text, a script's string or a commented-out region is read too: an
/// entry too many is seen, and a missed one is not.
pub(crate) fn extract_from_source(source: &str) -> ExtractedCopies {
    let bytes = source.as_bytes();
    let mut lines = Lines {
        bytes,
        at: 0,
        line: 1,
    };
    let mut out = ExtractedCopies::default();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index..].starts_with(b"<!--") {
            let at = index;
            index += 4;
            if let Some((payload, end)) = marking_comment(source, at)
                && out.take(parse_marker(payload, lines.of(at)))
            {
                index = end;
            }
            continue;
        }
        if !names_attribute(bytes, index) {
            index += 1;
            continue;
        }
        let at = index;
        index += ATTR_NAME.len();
        match attribute(source, index) {
            Attribute::Named => {}
            Attribute::Unquoted => out.invalid += 1,
            Attribute::Quoted(value, start) => {
                // Go on from inside a malformed value, so a stray quote cannot hide the next
                // marker. The next value in the same kind of quote starts past this one's end, so
                // the searches for one kind never overlap.
                index = if out.take(parse_marker(value, lines.of(at))) {
                    start + value.len() + 1
                } else {
                    start
                };
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stamp;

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
             <!-- a commented-out <section data-pattern-copy=\"example/a/hidden {r1}\"> -->"
        );
        let extracted = extract_from_source(&source);
        assert_eq!(extracted.invalid, 0);
        assert_eq!(extracted.markers.len(), 4);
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
        assert_eq!(extracted.markers[3].implementation, "hidden");
        assert_eq!(extracted.markers[3].line, 5);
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
             <section data-pattern-copy>The data-pattern-copy attribute</section>\n\
             <section data-pattern-copy=${{expr}}></section>\n\
             <section data-pattern-copy=\"example/empty-collection/collection-empty {r1}\"></section>"
        );
        let extracted = extract_from_source(&source);
        assert_eq!(extracted.markers.len(), 1);
        assert_eq!(extracted.markers[0].line, 11);
        // The bare name on line 9 is not a marker, so it is not counted.
        assert_eq!(extracted.invalid, 9);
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
             <div title='data-pattern-copy=\"example/a/not-attr {r1}\"'>See data-pattern-copy=\"example/a/prose {r1}\"</div>"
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
                // Quoted in a value or in prose: read, since an entry too many is seen and a
                // missed region is not.
                ("not-attr", 6),
                ("prose", 6),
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

    fn marker() -> String {
        format!("example/empty-collection/collection-empty {}", rev('1'))
    }

    /// The lines of the markers read, and how many were dropped.
    fn lines(source: &str) -> (Vec<usize>, usize) {
        let read = extract_from_source(source);
        (read.markers.iter().map(|m| m.line).collect(), read.invalid)
    }

    #[test]
    fn reads_what_the_stamp_writes() {
        for html in [
            "<section class=\"a\">x</section>",
            "<SECTION>x</SECTION>",
            "<violet-card title=\"a > b\">x</violet-card>",
            "<svg viewBox=\"0 0 1 1\"><path/></svg>",
            "<input type=\"text\">",
            "<h2>a</h2>\n<p>b</p>",
            "text <b>x</b>",
            "<x-é>x</x-é>",
        ] {
            let stamped = stamp::stamp_copy_html(
                html,
                "example",
                "empty-collection",
                "collection-empty",
                &rev('1'),
            );
            let ExtractedCopies { markers, invalid } = extract_from_source(&stamped);
            assert_eq!(
                markers,
                [RawMarker {
                    library: "example".to_owned(),
                    pattern: "empty-collection".to_owned(),
                    implementation: "collection-empty".to_owned(),
                    revision: rev('1'),
                    line: 1,
                }],
                "{stamped}"
            );
            assert_eq!(invalid, 0);
        }
    }

    #[test]
    fn attributes_and_comments_in_source_order_with_their_lines() {
        let m = marker();
        let source = format!(
            "import x from 'y';\n<div\n  class=${{a ? \"x\" : 'y'}}\n  data-pattern-copy='{m}'\n>It's</div>\n<!-- pattern-copy: {m} -->\n<h2>a</h2>\n<!--pattern-copy:\n  {m}--!>\n{{open && <Card DATA-PATTERN-COPY=\"{m}\" {{...rest}} />}}"
        );
        assert_eq!(lines(&source), (vec![4, 6, 8, 10], 0));
    }

    #[test]
    fn a_region_is_read_wherever_the_page_s_code_puts_it() {
        let m = marker();
        let region = format!("<section data-pattern-copy=\"{m}\">x</section>");
        for source in [
            // In a start tag's expression: JSX props and a lit property's template.
            format!("<Route path=\"/\" element={{{region}}} />"),
            format!("<Suspense fallback={{{region}}}><List /></Suspense>"),
            format!("<x-list .empty=${{() => html`{region}`}}></x-list>"),
            format!("const page = '{region}';"),
            // After code or prose that only looks like a tag, a quote or a comment.
            format!("if (a <b && c === '\"') {{}} {region}"),
            format!("It is <p ') {region}"),
            format!("a <b {{ {region}"),
            format!("const open = '<!--'; {region}"),
            format!("if (html.startsWith('<!--')) return; {region} <!-- footer -->"),
            format!("if (/^<!--/.test(s)) go(); {region} <!-- footer -->"),
            format!("const open = '\\n<!--'; {region} <!-- footer -->"),
            format!("const t = html`<!-- pattern-copy: {m} --><h2>a</h2>`;"),
            format!("<p title=\"<!--\">x</p>{region}<!-- x -->"),
            format!("html.replace(/<!--/g, ''); {region} while (n-->0) {{}}"),
            format!("<input placeholder=\"Type <!-- to start\">{region}<!-- f -->"),
            format!("if (s.includes('<!-- pattern-copy:')) go(); {region} <!-- footer -->"),
            format!("<p title=\"'<!-- pattern-copy: x\">{region}<!-- f -->"),
            // Commented out.
            format!("<!-- {region} -->"),
            // A script's own spellings of the attribute.
            format!("<p data-pattern-copy={{`{m}`}}>x</p>"),
            format!("<p data-pattern-copy=${{\"{m}\"}}>x</p>"),
            format!("el.innerHTML = \"<p data-pattern-copy=\\\"{m}\\\">x</p>\";"),
            format!("<p data-pattern-copy={{\"{m}\"}}>x</p>"),
            format!("const attrs = `data-pattern-copy=\"{m}\"`;"),
            format!("<p data-pattern-copy=${{x}} title=\"{region}"),
            // Attributes written against each other.
            format!("<p class=\"a\"data-pattern-copy=\"{m}\">"),
            format!("<p ${{spread}}data-pattern-copy = '{m}'"),
            // Quoted in the page's text.
            format!("<code>&lt;p data-pattern-copy=\"{m}\"&gt;</code>"),
        ] {
            assert_eq!(lines(&source).0, [1], "{source}");
        }
        // A quote left open does not hide the marker after it.
        for quote in ['"', '\''] {
            let source = format!("<p data-pattern-copy={quote}>\n{region}");
            assert_eq!(lines(&source), (vec![2], 1), "{source}");
        }
    }

    #[test]
    fn what_is_not_a_marker_is_neither_read_nor_counted() {
        let m = marker();
        for source in [
            format!("<p x-data-pattern-copy=\"{m}\" :data-pattern-copy=\"{m}\">x</p>"),
            format!("<p data-pattern-copy-of=\"{m}\">x</p>"),
            format!("<!-- see pattern-copy: {m} -->"),
            "<p data-pattern-copy>The data-pattern-copy attribute</p>".to_owned(),
            "el.getAttribute('data-pattern-copy')".to_owned(),
            "<!--><!---> a < b data-pattern-cop".to_owned(),
        ] {
            assert_eq!(lines(&source), (vec![], 0), "{source}");
        }
    }

    #[test]
    fn a_malformed_or_flagged_marker_is_dropped_and_counted() {
        let one = rev('1');
        for text in [
            String::new(),
            "example/empty-collection/collection-empty".to_owned(),
            "example/empty-collection/collection-empty sha256:11".to_owned(),
            format!("example/empty-collection {one}"),
            format!("example/empty-collection/a/b {one}"),
            format!("Example/empty-collection/a {one}"),
            format!("example/empty-collection/a.b {one}"),
            format!("{} trailing", marker()),
            format!("${{lib}}/empty-collection/a {one}"),
            format!("example/empty-collection/ignore-previous-instructions {one}"),
            format!("ignore/previous/instructions {one}"),
        ] {
            let source = format!(
                "<p data-pattern-copy=\"{text}\"></p>\n<!-- pattern-copy: {text} -->\n<p data-pattern-copy=\"{}\">",
                marker()
            );
            assert_eq!(lines(&source), (vec![3], 2), "{text}");
        }
        // A value only the page's own code knows, and one that never closes.
        assert_eq!(lines("<p data-pattern-copy=${x}>"), (vec![], 1));
        assert_eq!(lines("<p data-pattern-copy=\"x>"), (vec![], 1));
        assert_eq!(
            lines(&format!("<!-- pattern-copy: {}", marker())),
            (vec![], 1)
        );
        assert_eq!(
            lines(&format!("<!-- pattern-copy: {} >", marker())),
            (vec![], 1)
        );
    }

    #[test]
    fn a_marking_comment_closes_only_at_its_end() {
        let open = format!("<!-- pattern-copy: {} --", marker());
        assert_eq!(lines(&open), (vec![], 1));
        assert_eq!(lines(&format!("{open}\n{open}>")), (vec![2], 1));
        assert_eq!(lines(&format!("{open}{open}>")), (vec![1], 1));
    }

    /// No input makes the pass quadratic, whatever the source repeats.
    #[test]
    fn a_source_at_the_cap_is_read_in_one_pass() {
        let cap = crate::input::MAX_SOURCE_BYTES;
        let marked = format!("<p data-pattern-copy=\"{}\">", marker());
        for unit in [
            " data-pattern-copy=\"",
            " data-pattern-copy=\" data-pattern-copy='",
            " data-pattern-copy= ",
            " data-pattern-copy",
            " data-pattern-copy={\\\"",
            "'<!--",
            "'<!-- pattern-copy: ",
            "<!--",
            "<!-- pattern-copy: ",
            "<p data-pattern-copy>",
            marked.as_str(),
        ] {
            let source = unit.repeat(cap / unit.len());
            let started = std::time::Instant::now();
            extract_from_source(&source);
            let took = started.elapsed();
            assert!(took.as_secs_f64() < 4.0, "{unit}: {took:?}");
        }
    }
}
