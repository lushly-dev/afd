//! What the key-echo guard matches with: the key matcher, and the decoder of JSON string escapes that feeds it.
//! Neither knows about streams, frames or channels.

/// Finds the key in text fed one character at a time (Knuth-Morris-Pratt).
pub(super) struct KmpMatcher {
    pub(super) pattern: Vec<char>,
    lps: Vec<usize>,
}

impl KmpMatcher {
    pub(super) fn new(key: &str) -> Self {
        let pattern: Vec<char> = key.chars().collect();
        let mut lps = vec![0usize; pattern.len()];
        let mut len = 0usize;
        let mut i = 1usize;
        while i < pattern.len() {
            if pattern[i] == pattern[len] {
                len += 1;
                lps[i] = len;
                i += 1;
            } else if len > 0 {
                len = lps[len - 1];
            } else {
                lps[i] = 0;
                i += 1;
            }
        }
        Self { pattern, lps }
    }

    pub(super) fn step(&self, mut q: usize, ch: char) -> (usize, bool) {
        while q > 0 && self.pattern[q] != ch {
            q = self.lps[q - 1];
        }
        if self.pattern[q] == ch {
            q += 1;
        }
        if q == self.pattern.len() {
            (self.lps[q - 1], true)
        } else {
            (q, false)
        }
    }

    pub(super) fn contains(&self, text: &str) -> bool {
        let mut q = 0usize;
        for ch in text.chars() {
            let (next, matched) = self.step(q, ch);
            if matched {
                return true;
            }
            q = next;
        }
        false
    }
}

/// Stateful incremental JSON-string escape decoder (`\/`, `\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, `\uXXXX`).
/// Lone or paired surrogates (`0xD800..=0xDFFF`) map immediately to `U+FFFD` so a high surrogate never swallows
/// a following `\uXXXX` escape and pending state is bounded to at most 5 characters (`\uXXX`).
#[derive(Clone, Default)]
pub(super) struct JsonEscapeDecoder {
    pending: String,
}

impl JsonEscapeDecoder {
    pub(super) fn pending_len(&self) -> usize {
        self.pending.len()
    }

    pub(super) fn feed<F: FnMut(char) -> bool>(&mut self, text: &str, on_char: &mut F) -> bool {
        for ch in text.chars() {
            if self.feed_char(ch, on_char) {
                return true;
            }
        }
        false
    }

    pub(super) fn flush<F: FnMut(char) -> bool>(&mut self, on_char: &mut F) -> bool {
        if self.pending.is_empty() {
            return false;
        }
        let rest = std::mem::take(&mut self.pending);
        for ch in rest.chars() {
            if on_char(ch) {
                return true;
            }
        }
        false
    }

    fn feed_char<F: FnMut(char) -> bool>(&mut self, ch: char, on_char: &mut F) -> bool {
        if self.pending.is_empty() {
            if ch == '\\' {
                self.pending.push('\\');
                return false;
            }
            return on_char(ch);
        }
        if self.pending == "\\" {
            self.pending.clear();
            return match ch {
                '"' => on_char('"'),
                '\\' => on_char('\\'),
                '/' => on_char('/'),
                'b' => on_char('\u{0008}'),
                'f' => on_char('\u{000C}'),
                'n' => on_char('\n'),
                'r' => on_char('\r'),
                't' => on_char('\t'),
                'u' => {
                    self.pending.push_str("\\u");
                    false
                }
                other => {
                    if on_char('\\') {
                        return true;
                    }
                    self.feed_char(other, on_char)
                }
            };
        }
        // `pending` is `\u` + 0..3 hex digits.
        if ch.is_ascii_hexdigit() {
            self.pending.push(ch);
            if self.pending.len() == 6 {
                let value = u32::from_str_radix(&self.pending[2..6], 16).unwrap_or(0xFFFD);
                self.pending.clear();
                let scalar = char::from_u32(value).unwrap_or('\u{FFFD}');
                return on_char(scalar);
            }
            return false;
        }
        let literal = std::mem::take(&mut self.pending);
        for c in literal.chars() {
            if on_char(c) {
                return true;
            }
        }
        self.feed_char(ch, on_char)
    }
}
