//! Where the hygiene pack's matches fall and what replaces them (section 8.2, step 2, and
//! implementation note 9).
//!
//! Two passes, both in pack order, give stretches of the original text, and their union is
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
//!   own when it ends first; after each, up to whitespace or one of `"'&,;`, and nothing
//!   when that text starts with `@` (the end of a URL's user information).
//!
//! Then each pattern searches what those stretches leave in clear, up to the next stretch, so the
//! field after a masked token is masked when it is a credential too (#5956). A stretch that ends in
//! a second key also takes that key's value. This only adds to what is masked.
//!
//! Each pass searches the text once for each pattern and walks the stretches forward.

use std::collections::BTreeMap;

use regex::Regex;

/// What a mask begins with.
pub(crate) const MARK: &str = "[REDACTED:";
/// The longest kind a pack may name, so a mark's closing `]` is looked for this far at most.
pub(crate) const MAX_KIND: usize = 64;
/// What ends the text joined after a stretch, besides whitespace: a quote, or a separator of
/// compact JSON or a query string, so their next fields stay readable.
const RIGHT_STOPS: &[char] = &['"', '\'', '&', ',', ';'];
/// How far before a stretch's start or end a key whose value goes on past it is looked for, so the
/// search stays linear. A key and the `=` after it are shorter.
const MAX_KEY: usize = 64;

/// A stretch of the original text, `start..end`, the index of its kind, and whether it is a
/// mark already in the input, written out as it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Span {
    start: usize,
    end: usize,
    kind: usize,
    kept: bool,
}

impl Span {
    /// Take in the text joined after the stretch, up to `stop`, unless it starts with `@`.
    fn take_joined(&mut self, text: &str, stop: usize) {
        if self.end >= stop || text[self.end..].starts_with('@') {
            return;
        }
        let run: usize = text[self.end..stop]
            .chars()
            .take_while(|&c| !c.is_whitespace() && !RIGHT_STOPS.contains(&c))
            .map(char::len_utf8)
            .sum();
        if run > 0 {
            self.end += run;
            self.kept = false;
        }
    }
}

/// `text` masked, and how many masks of each kind were written. `patterns` are in the pack's
/// order, each with the index of its kind in `kinds`.
pub(crate) fn mask(
    text: &str,
    patterns: &[(usize, Regex)],
    kinds: &[String],
) -> (String, BTreeMap<String, u64>) {
    // A pattern that does not match the text before the rewriting pass first changes it does not
    // match the original, and the original-text pass skips it.
    let mut absent = vec![false; patterns.len()];
    let rewritten = rewriting_pass(text, patterns, kinds, &mut absent);
    if absent.iter().all(|&a| a) {
        return (text.to_owned(), BTreeMap::new());
    }
    let spans = union(rewritten, original_pass(text, patterns, kinds, &absent));
    let spans = between_pass(text, patterns, &absent, spans);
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

/// The original-text pass.
fn original_pass(
    text: &str,
    patterns: &[(usize, Regex)],
    kinds: &[String],
    absent: &[bool],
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
    for i in 0..held.len() {
        let stop = held.get(i + 1).map_or(end, |next| next.start);
        held[i].take_joined(text, stop);
    }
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

/// `spans` with every match in the text they leave in clear. A match that held stretches leaves the
/// fields between and after them in clear, and its pattern's search went on from its end, so a
/// second credential there has not been looked for (#5956). Each piece in clear is searched up to
/// the stretch after it, with the text before it in view, so a pattern that asks for the start of
/// a line finds only a real one. It only adds to what is masked.
fn between_pass(
    text: &str,
    patterns: &[(usize, Regex)],
    absent: &[bool],
    mut spans: Vec<Span>,
) -> Vec<Span> {
    for ((kind, regex), &absent) in patterns.iter().zip(absent) {
        if absent || spans.is_empty() {
            continue;
        }
        let mut out: Vec<Span> = Vec::with_capacity(spans.len() + 4);
        for i in 0..=spans.len() {
            loop {
                if let Some(last) = out.last_mut() {
                    run_on(text, regex, last, &mut spans[i..]);
                }
                let at = out.last().map_or(0, |last| last.end);
                let clear = &text[..spans.get(i).map_or(text.len(), |next| next.start)];
                let mut found = find_secret(clear, regex, at);
                if let Some(next) = spans.get(i)
                    && let Some((start, _)) = found.filter(|&(_, end)| end == next.start)
                {
                    // The end of the piece is no end of a line or a word, so the match counts only
                    // if there is one with the next stretch in view too. When that one goes on into
                    // the stretch, the text joined after it is of the same value.
                    match match_end(&text[..next.end], regex, start) {
                        Some(end) if end > next.start => join_after(text, &mut spans[i..]),
                        Some(_) => {}
                        None => found = None,
                    }
                }
                let Some((start, end)) = found else {
                    if spans
                        .get(i)
                        .is_some_and(|next| holds(text, regex, at, next))
                    {
                        join_after(text, &mut spans[i..]);
                    }
                    break;
                };
                out.push(Span {
                    start,
                    end,
                    kind: *kind,
                    kept: false,
                });
            }
            out.extend(spans.get(i));
        }
        spans = out;
    }
    spans
}

/// The first match in `text` from `at` on that is not empty.
fn find_secret(text: &str, regex: &Regex, mut at: usize) -> Option<(usize, usize)> {
    while at < text.len() {
        let found = regex.find_at(text, at)?;
        if !found.is_empty() {
            return Some((found.start(), found.end()));
        }
        at = found.end() + next_len(text, found.end());
    }
    None
}

/// The end of the match of `regex` that starts at `start` in `text` and is not empty.
fn match_end(text: &str, regex: &Regex, start: usize) -> Option<usize> {
    let found = regex.find_at(text, start)?;
    (found.start() == start && !found.is_empty()).then_some(found.end())
}

/// Mask the text joined after the first of `spans`, and after each that it reaches.
fn join_after(text: &str, spans: &mut [Span]) {
    for i in 0..spans.len() {
        let next = spans.get(i + 1).map(|next| next.start);
        spans[i].take_joined(text, next.unwrap_or(text.len()));
        if next != Some(spans[i].end) {
            break;
        }
    }
}

/// Whether a match that starts in the clear text from `at` up to `next`, near its end, runs into
/// `next`, so the text joined after it is of the same value: `password= ghp_...:<rest>`.
fn holds(text: &str, regex: &Regex, at: usize, next: &Span) -> bool {
    let from = char_at(text, next.start.saturating_sub(MAX_KEY).max(at));
    from < next.start
        && regex
            .find_at(&text[..next.end], from)
            .is_some_and(|found| found.start() < next.start && found.end() > next.start)
}

/// Mask the value of a second key that `span` ends in: `token=...;password= <value>`. A match that
/// starts in `span`, near its end, and goes on past it is that key's, unless the pattern also
/// matches from there within `span`: then the value is there, and `span` ends where it does on
/// purpose, as at a quote or the end of a private key. When the value holds the stretch after `span`, the first of `rest`, the
/// text up to that and the text joined after it are masked.
fn run_on(text: &str, regex: &Regex, span: &mut Span, rest: &mut [Span]) {
    if span.kept {
        return;
    }
    // Past the next stretch nothing is searched, so all the searches together read the text once.
    let text_end = text.len();
    let (next_start, next_end) = rest
        .first()
        .map_or((text_end, text_end), |next| (next.start, next.end));
    let near = |span: &Span| char_at(text, span.end.saturating_sub(MAX_KEY).max(span.start));
    let seen = &text[..next_end];
    let mut from = near(span);
    while span.end < next_start
        && let Some(found) = regex.find_at(seen, from)
        && found.start() < span.end
    {
        let value_is_past =
            found.end() > span.end && match_end(&text[..span.end], regex, found.start()).is_none();
        if !value_is_past {
            from = found.start() + next_len(text, found.start());
        } else if found.end() <= next_start {
            span.end = found.end();
            from = near(span);
        } else {
            if !text[span.end..next_start].trim().is_empty() {
                span.end = next_start;
            }
            join_after(text, rest);
            return;
        }
    }
}

/// `at`, or the start of the next character when `at` is inside one.
fn char_at(text: &str, mut at: usize) -> usize {
    while !text.is_char_boundary(at) {
        at += 1;
    }
    at
}

/// The length of the character at `at`, or 1 at the end.
fn next_len(text: &str, at: usize) -> usize {
    text[at..].chars().next().map_or(1, char::len_utf8)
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
        let mut absent = vec![false; patterns.len()];
        let rewritten = rewriting_pass(text, patterns, kinds, &mut absent);
        let mut clear = vec![true; text.len()];
        let spans = union(rewritten, original_pass(text, patterns, kinds, &absent));
        for span in between_pass(text, patterns, &absent, spans) {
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
    fn a_stretch_that_ends_in_a_second_key_takes_its_value() {
        let (patterns, kinds) = pack();
        for text in [
            "token=abcdefgh1234;password= hunter2hunter2",
            "token=abcdefgh1234;password = hunter2hunter2",
            "secret: bob-\"password\": \"hunter2hunter2\"",
            "api_key=AKIAQWERTYUIOPASDFGH-password = hunter2hunter2 password = hunter2hunter2",
            "token=abcdefgh;secret= abcdefgh;password= hunter2hunter2",
            "token=abcdefgh;api_key= AKIAQWERTYUIOPASDFGH:hunter2hunter2",
            "password= AKIAQWERTYUIOPASDFGH,secret: AKIAQWERTYUIOPASDFGH:hunter2hunter2",
            "password= AKIAQWERTYUIOPASDFGH,secret: AKIAQWERTYUIOPASDFGH:x:AKIAQWERTYUIOPASDFGH:hunter2hunter2",
            "api_key=AKIAQWERTYUIOPASDFGH&password= prefix12:AKIAQWERTYUIOPASDFGH:hunter2hunter2",
            "token=abcdefgh;secret= AKIAQWERTYUIOPASDFGH:x:AKIAQWERTYUIOPASDFGH:hunter2hunter2",
        ] {
            let (masked, _) = mask(text, &patterns, &kinds);
            assert!(!masked.contains("hunter2"), "{text} was masked as {masked}");
        }
    }

    #[test]
    fn a_short_private_key_does_not_take_the_text_after_it() {
        let (patterns, kinds) = pack();
        for before in ["", "secret=12345678"] {
            let text = format!(
                "{before}-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----\nnote=keep"
            );
            let (masked, _) = mask(&text, &patterns, &kinds);
            assert!(masked.ends_with("]\nnote=keep"), "{masked}");
            assert!(!masked.contains("PRIVATE KEY"), "{masked}");
        }
    }

    #[test]
    fn a_mask_is_not_the_start_or_end_of_a_line() {
        for (line, text, want) in [
            (
                "(?m)^[a-z]+",
                "one AAAtwo\nthree AAAfour",
                "[REDACTED:line] [REDACTED:k]two\n[REDACTED:line] [REDACTED:k]four",
            ),
            (
                "(?m)[a-z]+$",
                "oneAAA two\nthreeAAA four",
                "one[REDACTED:k] [REDACTED:line]\nthree[REDACTED:k] [REDACTED:line]",
            ),
        ] {
            let (patterns, kinds) = custom(&[("k", "AAA"), ("line", line)]);
            assert_eq!(mask(text, &patterns, &kinds).0, want, "{line}");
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
