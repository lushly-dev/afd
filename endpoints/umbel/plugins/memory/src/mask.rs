//! Where the hygiene pack's matches fall and what replaces them (section 8.2, step 2, and
//! implementation note 9).
//!
//! Three passes, all in pack order, give stretches of the original text, and their union is
//! masked, so masking covers every byte the first pass covers:
//!
//! - **The rewriting pass**, the plugin's masking before #5744, step for step: each pattern runs
//!   over the text the earlier patterns rewrote, a match that holds a `[REDACTED:` mark is kept
//!   as it is, and any other match, empty or cutting into a mark, is replaced by a mark. Each
//!   mark, with the marks it cut into or replaced, is kept as the stretch of the original text
//!   they replaced, and marks that only touch stay apart; a mark at an empty match replaced none
//!   and gives none.
//! - **The original-text pass**: each pattern runs over the text as given. A mark of one of the
//!   pack's kinds already in the input is a kept stretch. A match that touches no stretch is
//!   one. A match that starts inside a stretch, after its start, extends it to the furthest end
//!   of the match and the stretches it touches, since the stretch's pattern took in the start of
//!   this one. A match that holds stretches, or starts where one starts, also masks the text
//!   joined to them: before the first, back to whitespace or a quote, when the pattern has a
//!   match that is not empty in the match's own text before that stretch alone (so a second
//!   secret is masked and a bare key such as `x-access-token:` is kept), and the pattern's own
//!   match there, to its earliest end and on to the quote that closes a quoted value, on its
//!   own when it ends first; after the last, up to whitespace or one of `"'&,;`, and nothing
//!   when that text starts with `@` (the end of a URL's user information).
//! - **The second original-text pass**: the original-text pass again, which may only add
//!   stretches, so masking never covers less than the first two passes do. It joins a match to
//!   the stretches it holds as the first does, but masks each of the pattern's own matches
//!   before the first stretch and after the last, from its start to the earliest end of a match
//!   from there (its whole end when a later match ends first) and on to the quote that closes a
//!   quoted value, or else up to whitespace or one of `"'&,;`, up to 8 a side, an empty match
//!   counted, and after the eighth the rest of that side whole; and the text joined after the
//!   last stretch runs to the quote that closes the match's value when it is quoted and still
//!   open (so a password after a token in compact JSON or a query string is masked, and the
//!   fields between them stay readable).
//!
//! Each pass searches the text once for each pattern and walks the stretches forward, and
//! the second original-text pass searches a match beside its stretches again for each of its own matches.

use std::collections::BTreeMap;

use regex::Regex;

/// What a mask begins with.
pub(crate) const MARK: &str = "[REDACTED:";
/// The longest kind a pack may name, so a mark's closing `]` is looked for this far at most.
pub(crate) const MAX_KIND: usize = 64;
/// What ends the text joined after a stretch, besides whitespace: a quote, or a separator of
/// compact JSON or a query string, so their next fields stay readable.
const RIGHT_STOPS: &[char] = &['"', '\'', '&', ',', ';'];

/// A stretch of the original text, `start..end`, the index of its kind, and whether it is a
/// mark already in the input, written out as it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Span {
    start: usize,
    end: usize,
    kind: usize,
    kept: bool,
}

/// `text` masked, and how many masks of each kind were written. `patterns` are in the pack's
/// order, each with the index of its kind in `kinds`.
pub(crate) fn mask(
    text: &str,
    patterns: &[(usize, Regex)],
    kinds: &[String],
) -> (String, BTreeMap<String, u64>) {
    let Some(spans) = spans(text, patterns, kinds) else {
        return (text.to_owned(), BTreeMap::new());
    };
    let mut out = String::with_capacity(text.len());
    let mut counts = BTreeMap::new();
    let mut at = 0;
    for span in &spans {
        out.push_str(&text[at..span.start]);
        if span.kept {
            out.push_str(&text[span.start..span.end]);
        } else {
            let kind = &kinds[span.kind];
            out.push_str(MARK);
            out.push_str(kind);
            out.push(']');
            *counts.entry(kind.clone()).or_default() += 1;
        }
        at = span.end;
    }
    out.push_str(&text[at..]);
    (out, counts)
}

/// A piece of the text the rewriting pass holds: original text `start..end`, or bytes
/// `start..end` of a mark of `kind` that the pass wrote, in `group`.
#[derive(Debug, Clone, Copy)]
enum Piece {
    Plain(usize, usize),
    Written {
        kind: usize,
        start: usize,
        end: usize,
        group: usize,
    },
}

impl Piece {
    fn len(&self) -> usize {
        match *self {
            Piece::Plain(start, end) | Piece::Written { start, end, .. } => end - start,
        }
    }

    /// Bytes `from..to` of this piece.
    fn part(&self, from: usize, to: usize) -> Piece {
        match *self {
            Piece::Plain(start, _) => Piece::Plain(start + from, start + to),
            Piece::Written {
                kind, start, group, ..
            } => Piece::Written {
                kind,
                start: start + from,
                end: start + to,
                group,
            },
        }
    }
}

/// The marks the rewriting pass wrote that hold one another: each mark and the pieces left of a
/// mark another match cut into are one group, which covers the original bytes `cover` and takes
/// the kind of its last mark.
#[derive(Debug, Default)]
struct Groups {
    parent: Vec<usize>,
    cover: Vec<Option<(usize, usize)>>,
    kind: Vec<usize>,
}

impl Groups {
    fn root(&mut self, mut group: usize) -> usize {
        while self.parent[group] != group {
            let up = self.parent[self.parent[group]];
            self.parent[group] = up;
            group = up;
        }
        group
    }

    /// A new group of `kind` over `cover` that takes in `held`.
    fn join(&mut self, kind: usize, cover: Option<(usize, usize)>, held: &[usize]) -> usize {
        let new = self.parent.len();
        self.parent.push(new);
        self.kind.push(kind);
        let mut cover = cover;
        for &group in held {
            let root = self.root(group);
            if root == new {
                continue;
            }
            self.parent[root] = new;
            cover = match (cover, self.cover[root]) {
                (Some((a, b)), Some((c, d))) => Some((a.min(c), b.max(d))),
                (one, other) => one.or(other),
            };
        }
        self.cover.push(cover);
        new
    }
}

/// A forward walk over the pieces of the text a pattern runs over.
struct Walk<'a> {
    pieces: &'a [Piece],
    at: usize,
    inner: usize,
}

impl Walk<'_> {
    /// The next `len` bytes, piece by piece.
    fn take(&mut self, mut len: usize, mut each: impl FnMut(Piece)) {
        while len > 0 {
            let piece = self.pieces[self.at];
            let step = (piece.len() - self.inner).min(len);
            each(piece.part(self.inner, self.inner + step));
            self.inner += step;
            len -= step;
            if self.inner == piece.len() {
                self.at += 1;
                self.inner = 0;
            }
        }
    }

    /// The group of the written piece the walk stands inside, if any.
    fn inside(&self) -> Option<usize> {
        match self.pieces.get(self.at) {
            Some(Piece::Written { group, .. }) if self.inner > 0 => Some(*group),
            _ => None,
        }
    }
}

/// The rewriting pass: the plugin's masking before #5744, step for step, with each byte of the
/// text it rewrites traced to the original or to a mark it wrote.
fn rewriting_pieces(
    text: &str,
    patterns: &[(usize, Regex)],
    kinds: &[String],
    absent: &mut [bool],
) -> (Vec<Piece>, Groups) {
    let marks: Vec<String> = kinds.iter().map(|k| format!("{MARK}{k}]")).collect();
    let mut pieces = vec![Piece::Plain(0, text.len())];
    let mut groups = Groups::default();
    let mut current = text.to_owned();
    let mut rewritten = false;
    for (n, (kind, regex)) in patterns.iter().enumerate() {
        if !regex.is_match(&current) {
            absent[n] = !rewritten;
            continue;
        }
        // As `replace_all` did: each match that holds no mark, empty ones too, becomes a mark.
        let mut next = Vec::with_capacity(pieces.len() + 4);
        let mut walk = Walk {
            pieces: &pieces,
            at: 0,
            inner: 0,
        };
        let mut at = 0;
        for found in regex.find_iter(&current) {
            if found.as_str().contains(MARK) {
                continue;
            }
            walk.take(found.start() - at, |piece| next.push(piece));
            let mut held: Vec<usize> = walk.inside().into_iter().collect();
            let mut cover: Option<(usize, usize)> = None;
            walk.take(found.len(), |piece| match piece {
                Piece::Plain(start, end) => {
                    cover = Some(cover.map_or((start, end), |(a, _)| (a, end)));
                }
                Piece::Written { group, .. } => held.push(group),
            });
            held.extend(walk.inside());
            let group = groups.join(*kind, cover, &held);
            next.push(Piece::Written {
                kind: *kind,
                start: 0,
                end: marks[*kind].len(),
                group,
            });
            at = found.end();
            rewritten = true;
        }
        walk.take(current.len() - at, |piece| next.push(piece));
        pieces = next;
        current.clear();
        for piece in &pieces {
            match *piece {
                Piece::Plain(start, end) => current.push_str(&text[start..end]),
                Piece::Written {
                    kind, start, end, ..
                } => current.push_str(&marks[kind][start..end]),
            }
        }
    }
    (pieces, groups)
}

/// The rewriting pass: each group of marks it wrote that hides original bytes, as the stretch of
/// the original they cover. A mark written at an empty match hides nothing and gives no stretch.
fn rewriting_pass(
    text: &str,
    patterns: &[(usize, Regex)],
    kinds: &[String],
    absent: &mut [bool],
) -> Vec<Span> {
    let (pieces, mut groups) = rewriting_pieces(text, patterns, kinds, absent);
    // A group's pieces are side by side, apart from marks at empty matches between them.
    let mut spans: Vec<Span> = Vec::new();
    let mut seen = vec![false; groups.parent.len()];
    for piece in pieces {
        let Piece::Written { group, .. } = piece else {
            continue;
        };
        let root = groups.root(group);
        if std::mem::replace(&mut seen[root], true) {
            continue;
        }
        if let Some((start, end)) = groups.cover[root]
            && start < end
        {
            spans.push(Span {
                start,
                end,
                kind: groups.kind[root],
                kept: false,
            });
        }
    }
    spans
}

/// Marks of the pack's kinds already in the input.
fn input_marks(text: &str, kinds: &[String]) -> Vec<Span> {
    let mut marks = Vec::new();
    let mut at = 0;
    while let Some(found) = text[at..].find(MARK) {
        let start = at + found;
        let name = start + MARK.len();
        let close = text.as_bytes()[name..]
            .iter()
            .take(MAX_KIND + 1)
            .position(|&b| b == b']');
        if let Some(close) = close
            && let Some(kind) = kinds.iter().position(|k| *k == text[name..name + close])
        {
            let end = name + close + 1;
            marks.push(Span {
                start,
                end,
                kind,
                kept: true,
            });
            at = end;
        } else {
            at = start + 1;
        }
    }
    marks
}

/// The stretches to mask, in order, or `None` when no pattern matches the text.
fn spans(text: &str, patterns: &[(usize, Regex)], kinds: &[String]) -> Option<Vec<Span>> {
    // A pattern that does not match the text before the rewriting pass first changes it does not
    // match the original, and the original-text passes skip it.
    let mut absent = vec![false; patterns.len()];
    let rewritten = rewriting_pass(text, patterns, kinds, &mut absent);
    if absent.iter().all(|&a| a) {
        return None;
    }
    let spans = union(
        rewritten,
        original_pass(text, patterns, kinds, &absent, join),
    );
    // The second original-text pass only adds stretches, so nothing the first two mask is left
    // in clear.
    Some(union(
        spans,
        original_pass(text, patterns, kinds, &absent, join_more),
    ))
}

/// How a match is joined to the stretches it holds: [`join`] or [`join_more`].
type Join = fn(&str, usize, usize, usize, &Regex, &mut Vec<Span>);

/// The original-text pass, each match joined to the stretches it holds by `join`.
fn original_pass(
    text: &str,
    patterns: &[(usize, Regex)],
    kinds: &[String],
    absent: &[bool],
    join: Join,
) -> Vec<Span> {
    let mut spans = input_marks(text, kinds);
    for ((kind, regex), &absent) in patterns.iter().zip(absent) {
        if absent {
            continue;
        }
        let mut out = Vec::with_capacity(spans.len() + 4);
        let mut rest = spans.into_iter().peekable();
        for found in regex.find_iter(text) {
            let (start, end) = (found.start(), found.end());
            if start == end {
                continue;
            }
            while let Some(span) = rest.next_if(|s| s.end <= start) {
                out.push(span);
            }
            // A stretch the pattern's last match left running past its end is touched again.
            let mut held = Vec::new();
            while let Some(span) = out.pop_if(|s| s.end > start) {
                held.insert(0, span);
            }
            while let Some(span) = rest.next_if(|s| s.start < end) {
                held.push(span);
            }
            if held.is_empty() {
                out.push(Span {
                    start,
                    end,
                    kind: *kind,
                    kept: false,
                });
            } else {
                join(text, start, end, *kind, regex, &mut held);
                out.extend(held);
            }
        }
        out.extend(rest);
        spans = out;
    }
    spans
}

/// A match `start..end` of `kind` and `regex` over the stretches it touches, `held`, in order.
fn join(text: &str, start: usize, end: usize, kind: usize, regex: &Regex, held: &mut Vec<Span>) {
    let first = &mut held[0];
    if first.start < start {
        // It starts inside a stretch, whose pattern took in its start: the stretch runs on to
        // its end, over any others. A match that starts where a stretch starts is a broader
        // pattern for the same secret, such as an unterminated key header after a whole key, so
        // only the text joined after it is taken.
        if end > first.end {
            let far = held.iter().map(|s| s.end).fold(end, usize::max);
            let first = &mut held[0];
            first.end = far;
            first.kept = false;
            held.truncate(1);
        }
        return;
    }
    // The text joined before the first stretch, back to whitespace or a quote, when the pattern
    // matches the match's text before it alone with a match that is not empty. Its start is now
    // the match's, so the mask takes the match's kind.
    let mut left = first.start;
    while left > start {
        let Some(c) = text[..left].chars().next_back() else {
            break;
        };
        if c.is_whitespace() || c == '"' || c == '\'' {
            break;
        }
        left -= c.len_utf8();
    }
    let before = &text[start..first.start];
    if let Some(found) = regex.find_iter(before).find(|found| !found.is_empty()) {
        if left < first.start {
            first.start = left;
            first.kind = kind;
            first.kept = false;
        }
        // The pattern's own match there, from its start to its earliest end after its start and
        // on: to the quote that closes a quoted value, or else to whitespace or one of the stops,
        // as a quote ends a value in compact JSON.
        let from = found.start();
        let shortest = regex
            .shortest_match_at(before, from)
            .filter(|&end| end > from)
            .unwrap_or(found.end());
        let run = quoted_run(before, from, shortest).unwrap_or_else(|| {
            before[shortest..]
                .chars()
                .take_while(|&c| !c.is_whitespace() && !RIGHT_STOPS.contains(&c))
                .map(char::len_utf8)
                .sum()
        });
        let (own_start, own_end) = (start + from, start + shortest + run);
        if own_end < first.start {
            held.insert(
                0,
                Span {
                    start: own_start,
                    end: own_end,
                    kind,
                    kept: false,
                },
            );
        } else if own_start < first.start {
            first.start = own_start;
            first.kind = kind;
            first.kept = false;
        }
    }
    // The text joined after the last, unless it starts with `@`.
    let Some(last) = held.last_mut() else {
        return;
    };
    if last.end >= end {
        return;
    }
    let tail = &text[last.end..end];
    if !tail.starts_with('@') {
        let run: usize = tail
            .chars()
            .take_while(|&c| !c.is_whitespace() && !RIGHT_STOPS.contains(&c))
            .map(char::len_utf8)
            .sum();
        if run > 0 {
            last.end += run;
            last.kept = false;
        }
    }
}

/// As [`join`], for the second original-text pass, but each of the pattern's own matches before
/// the first stretch and after the last is masked, to its own earliest end, and the text joined
/// after the last stretch runs to the quote that closes the match's value when it is quoted.
fn join_more(
    text: &str,
    start: usize,
    end: usize,
    kind: usize,
    regex: &Regex,
    held: &mut Vec<Span>,
) {
    let first = &mut held[0];
    if first.start < start {
        // It starts inside a stretch, whose pattern took in its start: the stretch runs on to
        // its end, over any others. A match that starts where a stretch starts is a broader
        // pattern for the same secret, such as an unterminated key header after a whole key, so
        // only the text joined after it is taken.
        if end > first.end {
            let far = held.iter().map(|s| s.end).fold(end, usize::max);
            let first = &mut held[0];
            first.end = far;
            first.kept = false;
            held.truncate(1);
        }
        return;
    }
    // The text joined before the first stretch, back to whitespace or a quote, when
    // [`own_matches`] gives any in the match's text before it.
    let mut left = first.start;
    while left > start {
        let Some(c) = text[..left].chars().next_back() else {
            break;
        };
        if c.is_whitespace() || c == '"' || c == '\'' {
            break;
        }
        left -= c.len_utf8();
    }
    let mut ranges = Vec::new();
    own_matches(&text[..first.start], regex, start, &mut ranges);
    if !ranges.is_empty() {
        ranges.push((left, first.start));
        // All are masked, joined to each other and to the stretch where they meet it. A mask
        // whose start is now the match's takes the match's kind.
        ranges.retain(|(a, b)| a < b);
        ranges.push((first.start, first.start));
        ranges.sort_unstable();
        let mut merged: Vec<(usize, usize)> = Vec::with_capacity(ranges.len());
        for (a, b) in ranges {
            match merged.last_mut() {
                Some(last) if a <= last.1 => last.1 = last.1.max(b),
                _ => merged.push((a, b)),
            }
        }
        // The last holds the stretch's start, since every other ends at or before it.
        if let Some((joined_start, _)) = merged.pop()
            && joined_start < first.start
        {
            first.start = joined_start;
            first.kind = kind;
            first.kept = false;
        }
        held.splice(
            0..0,
            merged.into_iter().map(|(start, end)| Span {
                start,
                end,
                kind,
                kept: false,
            }),
        );
    }
    // The text joined after the last, unless it starts with `@`: to the quote that closes the
    // match's value when it is quoted, or else to whitespace or one of the stops. Then the
    // pattern's own matches in the rest of the match.
    let Some(last) = held.last_mut() else {
        return;
    };
    if last.end >= end {
        return;
    }
    let text = &text[..end];
    if !text[last.end..].starts_with('@') {
        let run = joined_after(text, start, last.end);
        if run > 0 {
            last.end += run;
            last.kept = false;
        }
    }
    let mut ranges = Vec::new();
    own_matches(text, regex, last.end, &mut ranges);
    held.extend(ranges.into_iter().map(|(start, end)| Span {
        start,
        end,
        kind,
        kept: false,
    }));
}

/// How many of a pattern's own matches beside the stretches of one match are looked for, empty
/// ones included; after that many, the rest of the text is taken whole.
const OWN_MATCHES: usize = 8;

/// The pattern's own matches in `text` from `at`, in order, each from where it starts to its
/// earliest end from there, or to its end when another match ends first, and on as
/// [`joined_after`] says.
fn own_matches(text: &str, regex: &Regex, mut at: usize, out: &mut Vec<(usize, usize)>) {
    for _ in 0..OWN_MATCHES {
        if at >= text.len() {
            return;
        }
        let Some(found) = regex.find_at(text, at) else {
            return;
        };
        let from = found.start();
        if found.is_empty() {
            let Some(c) = text[from..].chars().next() else {
                return;
            };
            at = from + c.len_utf8();
            continue;
        }
        let earliest = regex
            .shortest_match_at(text, from)
            .filter(|&end| {
                end > from
                    && regex
                        .find_at(&text[..end], from)
                        .is_some_and(|m| m.start() == from)
            })
            .unwrap_or(found.end());
        let end = earliest + joined_after(text, from, earliest);
        out.push((from, end));
        at = end;
    }
    if at < text.len() {
        out.push((at, text.len()));
    }
}

/// The length of the text joined after the match `from..to` in `text`: to the quote that closes
/// a quoted value, or else to whitespace or one of the stops.
fn joined_after(text: &str, from: usize, to: usize) -> usize {
    quoted_run(text, from, to).unwrap_or_else(|| stops_run(&text[to..]))
}

/// The length of the start of `text` up to whitespace or one of the stops.
fn stops_run(text: &str) -> usize {
    text.chars()
        .take_while(|&c| !c.is_whitespace() && !RIGHT_STOPS.contains(&c))
        .map(char::len_utf8)
        .sum()
}

/// When the match `from..to` in `text` holds a value that opens with a quote, after its first `:`
/// or `=` and any whitespace, and the quote is still open at `to`: the length of the text from
/// `to` to the quote that closes it, unescaped and on the same line. `None` when there is none.
fn quoted_run(text: &str, from: usize, to: usize) -> Option<usize> {
    let matched = &text[from..to];
    let after = matched.find([':', '='])? + 1;
    let value = matched[after..].trim_start();
    let quote = value.chars().next().filter(|&c| c == '"' || c == '\'')?;
    let is_closing = |c: char, escaped: &mut bool| {
        let closes = c == quote && !*escaped;
        *escaped = c == '\\' && !*escaped;
        closes
    };
    let mut escaped = false;
    if value[1..].chars().any(|c| is_closing(c, &mut escaped)) {
        return None;
    }
    let mut len = 0;
    for c in text[to..].chars() {
        if c == '\n' {
            return None;
        }
        if is_closing(c, &mut escaped) {
            return Some(len);
        }
        len += c.len_utf8();
    }
    None
}

/// Both passes' stretches merged where they overlap. A merged stretch takes the kind of the one
/// that starts first, then the longest, then the earliest kind in the pack, and is written out as
/// it is only if every stretch in it is a kept mark.
fn union(a: Vec<Span>, b: Vec<Span>) -> Vec<Span> {
    // Each pass's stretches are apart and in order, so a merge of the two is in order too.
    let order = |x: &Span, y: &Span| {
        x.start
            .cmp(&y.start)
            .then(y.end.cmp(&x.end))
            .then(x.kind.cmp(&y.kind))
    };
    let mut all = Vec::with_capacity(a.len() + b.len());
    let (mut a, mut b) = (a.into_iter().peekable(), b.into_iter().peekable());
    loop {
        let next = match (a.peek(), b.peek()) {
            (Some(x), Some(y)) if order(x, y).is_le() => a.next(),
            (Some(_), Some(_)) | (None, Some(_)) => b.next(),
            (Some(_), None) => a.next(),
            (None, None) => break,
        };
        all.extend(next);
    }
    let mut merged: Vec<Span> = Vec::with_capacity(all.len());
    for span in all {
        if let Some(last) = merged.last_mut()
            && span.start < last.end
        {
            last.end = last.end.max(span.end);
            last.kept = last.kept && span.kept;
            continue;
        }
        merged.push(span);
    }
    merged
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    const DEFAULT: &str = include_str!("../packs/hygiene/data/secrets.toml");

    fn pack() -> (Vec<(usize, Regex)>, Vec<String>) {
        let hygiene = crate::hygiene::Hygiene::parse(DEFAULT).expect("the default pack compiles");
        hygiene.parts()
    }

    /// The plugin's masking before #5744, kept to check the rewriting pass against.
    fn before(text: &str, patterns: &[(usize, Regex)], kinds: &[String]) -> String {
        let mut current = text.to_owned();
        for (kind, regex) in patterns {
            current = regex
                .replace_all(&current, |caps: &regex::Captures<'_>| {
                    let whole = caps.get(0).map_or("", |m| m.as_str());
                    if whole.contains(MARK) {
                        whole.to_owned()
                    } else {
                        format!("{MARK}{}]", kinds[*kind])
                    }
                })
                .into_owned();
        }
        current
    }

    fn render(text: &str, pieces: &[Piece], kinds: &[String]) -> String {
        let mut out = String::new();
        for piece in pieces {
            match *piece {
                Piece::Plain(a, b) => out.push_str(&text[a..b]),
                Piece::Written {
                    kind, start, end, ..
                } => out.push_str(&format!("{MARK}{}]", kinds[kind])[start..end]),
            }
        }
        out
    }

    #[test]
    fn the_rewriting_pass_writes_what_the_earlier_masking_wrote() {
        let (patterns, kinds) = pack();
        let token = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
        for text in [
            String::new(),
            "nothing here".to_owned(),
            format!("token: {token} then more"),
            format!("password=hunter2hunter2&token={token}"),
            format!("Bearer AKIAQWERTYUIOPASDFGH.abcdefghijklmnop {token}"),
            format!("[REDACTED:x] token=[REDACTED:jwt]&password={token}"),
            "-----BEGIN PRIVATE KEY-----\nabc [REDACTED:jwt] AKIAQWERTYUIOPASDFGH".to_owned(),
            format!("xoxb-1234567890token: password =  {token} é"),
        ] {
            let mut absent = vec![false; patterns.len()];
            let (pieces, _) = rewriting_pieces(&text, &patterns, &kinds, &mut absent);
            assert_eq!(
                render(&text, &pieces, &kinds),
                before(&text, &patterns, &kinds),
                "{text}"
            );
        }
    }

    /// Which bytes of `text` the earlier masking left in clear.
    fn before_clear(text: &str, patterns: &[(usize, Regex)], kinds: &[String]) -> Vec<bool> {
        let mut current = text.to_owned();
        let mut from: Vec<Option<usize>> = (0..text.len()).map(Some).collect();
        for (kind, regex) in patterns {
            let (mut next, mut next_from, mut at) = (String::new(), Vec::new(), 0);
            for found in regex.find_iter(&current) {
                next.push_str(&current[at..found.start()]);
                next_from.extend_from_slice(&from[at..found.start()]);
                if found.as_str().contains(MARK) {
                    next.push_str(found.as_str());
                    next_from.extend_from_slice(&from[found.range()]);
                } else {
                    let mark = format!("{MARK}{}]", kinds[*kind]);
                    next_from.extend(std::iter::repeat_n(None, mark.len()));
                    next.push_str(&mark);
                }
                at = found.end();
            }
            next.push_str(&current[at..]);
            next_from.extend_from_slice(&from[at..]);
            (current, from) = (next, next_from);
        }
        let mut clear = vec![false; text.len()];
        for byte in from.into_iter().flatten() {
            clear[byte] = true;
        }
        clear
    }

    /// Which bytes of `text` masking leaves in clear.
    fn after_clear(text: &str, patterns: &[(usize, Regex)], kinds: &[String]) -> Vec<bool> {
        let mut clear = vec![true; text.len()];
        for span in spans(text, patterns, kinds).unwrap_or_default() {
            assert!(span.start < span.end, "{span:?}");
            if !span.kept {
                clear[span.start..span.end].fill(false);
            }
        }
        clear
    }

    fn assert_covers(text: &str, patterns: &[(usize, Regex)], kinds: &[String]) {
        let (before, after) = (
            before_clear(text, patterns, kinds),
            after_clear(text, patterns, kinds),
        );
        let left: Vec<usize> = (0..text.len())
            .filter(|&i| after[i] && !before[i])
            .collect();
        assert!(left.is_empty(), "{text:?} leaves {left:?} in clear");
    }

    /// A pack of its own, in order.
    fn custom(pack: &[(&str, &str)]) -> (Vec<(usize, Regex)>, Vec<String>) {
        let mut kinds: Vec<String> = Vec::new();
        let patterns = pack
            .iter()
            .map(|(kind, regex)| {
                let n = kinds.iter().position(|k| k == kind).unwrap_or_else(|| {
                    kinds.push((*kind).to_owned());
                    kinds.len() - 1
                });
                (n, Regex::new(regex).expect("the test's pattern compiles"))
            })
            .collect();
        (patterns, kinds)
    }

    #[test]
    fn masking_covers_every_byte_the_earlier_masking_covered() {
        let (patterns, kinds) = pack();
        for text in [
            "xoxb-1234567890token: password =  supersecret123",
            "token=00-bearer 1234567890123456.password: AKIAQWERTYUIOPASDFGH;hunter2hunter2",
            "token=00-bearer sk-111111111111111111111111.password=sk-222222222222222222222222&secret=hunter2hunter2",
            "Authorization: Bearer AKIAQWERTYUIOPASDFGH.zyxwvutsrqponmlk then more",
        ] {
            assert_covers(text, &patterns, &kinds);
        }
        let (masked, _) = mask(
            "xoxb-1234567890token: password =  supersecret123",
            &patterns,
            &kinds,
        );
        assert!(!masked.contains("supersecret"), "{masked}");
    }

    #[test]
    fn a_pack_that_matches_its_own_masks_covers_what_it_covered_before() {
        // Matches that end and start inside one mask the rewriting pass wrote.
        let (patterns, kinds) = custom(&[("k", "AAA"), ("m", r"REDACTED|k|\]SECRET")]);
        assert_covers("AAASECRET", &patterns, &kinds);
        let (patterns, kinds) = pack();
        let mut patterns = patterns;
        let mut kinds = kinds;
        kinds.push("long-word".to_owned());
        patterns.push((
            kinds.len() - 1,
            Regex::new("[A-Za-z]{10,}").expect("compiles"),
        ));
        assert_covers("passwd=n:101189\njjpassword=[REDACTED:", &patterns, &kinds);
        assert_covers(
            "TOKEN=sk-api-kkey :passpasswd' =[REDACTED:x]apikey",
            &patterns,
            &kinds,
        );
    }

    #[test]
    fn a_kept_mark_a_mask_takes_in_is_masked() {
        // A mark one pass keeps and another masks is masked.
        let (patterns, kinds) = custom(&[("t", "TOK"), ("m", r"t\]\[")]);
        let (masked, _) = mask("[REDACTED:t]TOK", &patterns, &kinds);
        assert_eq!(masked, "[REDACTED:t]");
    }

    /// Which bytes of `text` the rewriting pass and the first original-text pass leave in clear.
    fn first_passes_clear(text: &str, patterns: &[(usize, Regex)], kinds: &[String]) -> Vec<bool> {
        let mut absent = vec![false; patterns.len()];
        let rewritten = rewriting_pass(text, patterns, kinds, &mut absent);
        let mut clear = vec![true; text.len()];
        if absent.iter().all(|&a| a) {
            return clear;
        }
        for span in union(
            rewritten,
            original_pass(text, patterns, kinds, &absent, join),
        ) {
            if !span.kept {
                clear[span.start..span.end].fill(false);
            }
        }
        clear
    }

    #[test]
    fn the_second_original_text_pass_only_adds_masks() {
        let token = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
        let values = [
            token,
            "AKIAQWERTYUIOPASDFGH",
            "Bearer abcdefghijklmnop",
            "hunter2hunter2",
            "abc",
            "",
            "x",
            "[REDACTED:jwt]",
            "[REDACTED:",
            "-----BEGIN PRIVATE KEY-----",
            "-----END PRIVATE KEY-----",
            "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN",
            "https://x-access-token:",
            "@h/x",
            "s3cr3t!",
        ];
        let keys = ["password", "token", "pwd", "pin", "x", "url", ""];
        let seps = ["=", ":", ": ", "", "/"];
        let quotes = ["\"", "'", ""];
        let joins = ["&", ",", ";", " ", "\n", ""];
        let packs = [
            pack(),
            custom(&[
                ("t", "TOK|ghp_[a-z0-9]{36}"),
                ("m", r"^\S{6,}|x\S*TOK"),
                ("n", r"\bpin\W+\S+"),
            ]),
            custom(&[
                ("t", "AKIA[A-Z]{16}"),
                ("a", r"x.*abc|pass\w*=\S+"),
                ("b", r"abc.*\[|(?m)^.{4}"),
            ]),
        ];
        let mut seed: u64 = 0x5eed_2026;
        let mut next = |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % n as u64) as usize
        };
        for (patterns, kinds) in &packs {
            for _ in 0..20_000 {
                let mut text = String::new();
                for _ in 0..1 + next(6) {
                    let q = quotes[next(quotes.len())];
                    let k = keys[next(keys.len())];
                    let s = seps[next(seps.len())];
                    let v = values[next(values.len())];
                    let j = joins[next(joins.len())];
                    text.push_str(&format!("{q}{k}{q}{s}{q}{v}{q}{j}"));
                }
                let (first, all) = (
                    first_passes_clear(&text, patterns, kinds),
                    after_clear(&text, patterns, kinds),
                );
                let left: Vec<usize> = (0..text.len()).filter(|&i| all[i] && !first[i]).collect();
                assert!(left.is_empty(), "{text:?} leaves {left:?} in clear");
            }
        }
    }

    #[test]
    fn a_match_beside_a_stretch_runs_to_its_own_earliest_end() {
        // A later match of the pattern that ends sooner does not end the one that starts first.
        for (pack, text, secret) in [
            (
                [("t", "T{4}"), ("m", r"pass: \w+ \w+ .*|\w+ key.*")],
                "pass: my key hunter2hunter2 TTTT",
                "hunter2",
            ),
            (
                [("tok", "TOK"), ("alt", "foo.*secret.*|x")],
                "foo x secret123 TOK",
                "secret123",
            ),
        ] {
            let (patterns, kinds) = custom(&pack);
            assert_covers(text, &patterns, &kinds);
            let (masked, _) = mask(text, &patterns, &kinds);
            assert!(!masked.contains(secret), "{text} was masked as {masked}");
        }
    }

    #[test]
    fn every_secret_of_one_match_beside_a_stretch_is_masked() {
        let (patterns, kinds) = pack();
        let token = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";
        for text in [
            format!(r#"{{"password":"hunter2hunter2","secret":"swordfish99","token":"{token}"}}"#),
            format!("password=hunter2hunter2&secret=swordfish99&token={token}"),
            format!("token={token}&password=hunter2hunter2&secret=swordfish99&user=bob"),
        ] {
            assert_covers(&text, &patterns, &kinds);
            let (masked, _) = mask(&text, &patterns, &kinds);
            assert!(
                !masked.contains("hunter2") && !masked.contains("swordfish"),
                "{text} was masked as {masked}"
            );
        }
        // After the eighth on one side, the rest of that side is one mask.
        let text = format!("token={token}{}", "&password=hunter2hunter2".repeat(40));
        assert_covers(&text, &patterns, &kinds);
        let (masked, _) = mask(&text, &patterns, &kinds);
        assert!(!masked.contains("hunter2"), "{masked}");
        assert_eq!(
            masked.matches("[REDACTED:credential-assignment]").count(),
            9,
            "{masked}"
        );
    }

    #[test]
    fn a_stretch_a_match_left_running_on_is_joined_by_the_next_match() {
        // A stretch extended past one match's end is touched by the same pattern's next match.
        let (patterns, kinds) = custom(&[
            ("p0", "A{10}|B{10}"),
            ("p1", "B{5}X.*Z"),
            ("p2", "c1|c2"),
            ("p3", "A{8}..B{10}X.{8}"),
        ]);
        let text = "AAAAAAAAAA..BBBBBBBBBBXc1_c2___SECRET_LEAKEDZ";
        assert_covers(text, &patterns, &kinds);
        let (masked, _) = mask(text, &patterns, &kinds);
        assert!(!masked.contains("SECRET"), "{masked}");
    }

    #[test]
    fn the_rewriting_pass_writes_what_the_earlier_masking_wrote_for_any_pack() {
        // Later patterns that cut into a mark, or match nothing, read what they read before.
        let (default, kinds) = pack();
        let with = |extra: &[(&str, &str)]| {
            let (mut patterns, mut kinds) = (default.clone(), kinds.clone());
            for (kind, regex) in extra {
                kinds.push((*kind).to_owned());
                patterns.push((kinds.len() - 1, Regex::new(regex).expect("compiles")));
            }
            (patterns, kinds)
        };
        let bic = ("bic", r"\b[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?\b");
        let cases = [
            (
                with(&[bic, ("key-value", r"(?i)key\W{1,3}\S{8,}")]),
                "AKIAQWERTYUIOPASDFGH:wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            ),
            (
                with(&[bic, ("token-value", r"(?i)token\W{1,3}\S{8,}")]),
                "ghp_0123456789abcdefghijklmnopqrstuvwxyz:hunter2hunter2",
            ),
            (custom(&[("line", "(?m)^#?"), ("m", r"\]\S+")]), "SECRET"),
            (
                custom(&[("k", "AAA"), ("m", "REDACTED"), ("n", r":k\]SECRET")]),
                "AAASECRET",
            ),
            (
                custom(&[("k", "AAA"), ("m", "ACT"), ("n", r"SECRET\[RED\[")]),
                "SECRETAAA",
            ),
            (
                custom(&[("e", "b*"), ("k", "AAA"), ("m", "ACT"), ("n", r"ED:k\]\S+")]),
                "AAASECRET",
            ),
        ];
        for ((patterns, kinds), text) in &cases {
            let mut absent = vec![false; patterns.len()];
            let (pieces, _) = rewriting_pieces(text, patterns, kinds, &mut absent);
            assert_eq!(
                render(text, &pieces, kinds),
                before(text, patterns, kinds),
                "{text}"
            );
            assert_covers(text, patterns, kinds);
        }
    }

    #[test]
    fn a_pattern_that_can_match_nothing_writes_no_empty_mask() {
        let (patterns, kinds) = custom(&[("p0", "BBB"), ("p1", ".*")]);
        for text in [" BBB", " ,BBB"] {
            // `after_clear` refuses a stretch with no bytes.
            assert_covers(text, &patterns, &kinds);
            let (masked, counts) = mask(text, &patterns, &kinds);
            assert_eq!(masked, "[REDACTED:p1]", "{text}");
            assert_eq!(counts.values().sum::<u64>(), 1, "{text}");
        }
    }

    #[test]
    fn a_mark_without_a_close_is_looked_past_in_linear_time() {
        let kinds = vec!["jwt".to_owned()];
        let text = MARK.repeat(20_000);
        assert!(input_marks(&text, &kinds).is_empty());
        let text = format!("{}[REDACTED:jwt]", MARK.repeat(3));
        assert_eq!(input_marks(&text, &kinds).len(), 1);
    }
}
