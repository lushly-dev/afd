//! Whether a value's text is JSON (phase 6 specification, 10.5): checked without decoding a string, so a lone
//! surrogate's `\u` escape, which `JSON.stringify` writes, passes as written, and without recursion, so a record nested
//! as deep as JavaScript wrote it passes too, where `serde_json`'s recursion limit (128) would refuse it and a recursive
//! check could overflow the stack on a 64 MiB request.

/// What the parser expects next.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Expect {
    /// A value: the document's, an element's or a member's.
    Value,
    /// A member's name or `}` (just after `{`).
    FirstKey,
    /// A member's name (after `,` in an object).
    Key,
    /// `:` after a member's name.
    Colon,
    /// An element or `]` (just after `[`).
    FirstElement,
    /// `,` or the closing bracket of the innermost container, or the end once none is open.
    After,
}

/// Whether `text` is one JSON value (RFC 8259), with whitespace around it.
pub fn is_json(text: &str) -> bool {
    let bytes = text.as_bytes();
    // `true` for an object, `false` for an array.
    let mut open: Vec<bool> = Vec::new();
    let mut expect = Expect::Value;
    let mut at = 0;
    loop {
        while at < bytes.len() && matches!(bytes[at], b' ' | b'\t' | b'\n' | b'\r') {
            at += 1;
        }
        if at == bytes.len() {
            return expect == Expect::After && open.is_empty();
        }
        let byte = bytes[at];
        match expect {
            Expect::Value | Expect::FirstElement => {
                if expect == Expect::FirstElement && byte == b']' {
                    open.pop();
                    at += 1;
                    expect = Expect::After;
                    continue;
                }
                match byte {
                    b'{' => {
                        open.push(true);
                        at += 1;
                        expect = Expect::FirstKey;
                    }
                    b'[' => {
                        open.push(false);
                        at += 1;
                        expect = Expect::FirstElement;
                    }
                    b'"' => match string_end(bytes, at) {
                        Some(end) => {
                            at = end;
                            expect = Expect::After;
                        }
                        None => return false,
                    },
                    b't' | b'f' | b'n' => {
                        let word: &[u8] = match byte {
                            b't' => b"true",
                            b'f' => b"false",
                            _ => b"null",
                        };
                        if !bytes[at..].starts_with(word) {
                            return false;
                        }
                        at += word.len();
                        expect = Expect::After;
                    }
                    b'-' | b'0'..=b'9' => match number_end(bytes, at) {
                        Some(end) => {
                            at = end;
                            expect = Expect::After;
                        }
                        None => return false,
                    },
                    _ => return false,
                }
            }
            Expect::FirstKey | Expect::Key => {
                if expect == Expect::FirstKey && byte == b'}' {
                    open.pop();
                    at += 1;
                    expect = Expect::After;
                    continue;
                }
                if byte != b'"' {
                    return false;
                }
                match string_end(bytes, at) {
                    Some(end) => {
                        at = end;
                        expect = Expect::Colon;
                    }
                    None => return false,
                }
            }
            Expect::Colon => {
                if byte != b':' {
                    return false;
                }
                at += 1;
                expect = Expect::Value;
            }
            Expect::After => {
                let Some(&object) = open.last() else {
                    return false;
                };
                match byte {
                    b',' => {
                        at += 1;
                        expect = if object { Expect::Key } else { Expect::Value };
                    }
                    b'}' if object => {
                        open.pop();
                        at += 1;
                    }
                    b']' if !object => {
                        open.pop();
                        at += 1;
                    }
                    _ => return false,
                }
            }
        }
    }
}

/// The index after the string that opens at `start` (a `"`), or `None` when it is not one: no control character
/// unescaped, and each escape one of JSON's. A `\u` escape is four hex digits, whatever code unit it names.
fn string_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut at = start + 1;
    while at < bytes.len() {
        match bytes[at] {
            b'"' => return Some(at + 1),
            b'\\' => match *bytes.get(at + 1)? {
                b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => at += 2,
                b'u' => {
                    let digits = bytes.get(at + 2..at + 6)?;
                    if !digits.iter().all(u8::is_ascii_hexdigit) {
                        return None;
                    }
                    at += 6;
                }
                _ => return None,
            },
            0x00..=0x1f => return None,
            _ => at += 1,
        }
    }
    None
}

/// The index after the number that starts at `start`, or `None`: `-`? (`0` | [1-9][0-9]*) (`.`[0-9]+)? ([eE][+-]?[0-9]+)?
fn number_end(bytes: &[u8], start: usize) -> Option<usize> {
    let digits = |from: usize| {
        let mut at = from;
        while at < bytes.len() && bytes[at].is_ascii_digit() {
            at += 1;
        }
        at
    };
    let mut at = start;
    if bytes.get(at) == Some(&b'-') {
        at += 1;
    }
    match bytes.get(at)? {
        b'0' => at += 1,
        b'1'..=b'9' => at = digits(at),
        _ => return None,
    }
    if bytes.get(at) == Some(&b'.') {
        let end = digits(at + 1);
        if end == at + 1 {
            return None;
        }
        at = end;
    }
    if matches!(bytes.get(at), Some(b'e' | b'E')) {
        at += 1;
        if matches!(bytes.get(at), Some(b'+' | b'-')) {
            at += 1;
        }
        let end = digits(at);
        if end == at {
            return None;
        }
        at = end;
    }
    Some(at)
}

#[cfg(test)]
mod tests {
    use super::is_json;

    #[test]
    fn p6_d8_json_is_checked_as_written_at_any_depth() {
        for text in [
            "{}",
            "[]",
            " 0 ",
            "-0.5e-3",
            "1E+2",
            "true",
            "null",
            r#""\ud800""#,
            r#"{"a":[1,{"b":"\"\\\/\b\f\n\r\t\u00e9"}],"c":null}"#,
            "[[],{},[{}]]",
        ] {
            assert!(is_json(text), "{text}");
            // What `serde_json` accepts at a shallow depth, so the two agree where both apply.
            assert!(
                serde_json::from_str::<serde::de::IgnoredAny>(text).is_ok(),
                "{text}"
            );
        }
        for text in [
            "",
            "{",
            "[1,]",
            "{\"a\":1,}",
            "{\"a\"}",
            "{a:1}",
            "01",
            "1.",
            ".5",
            "1e",
            "-",
            "tru",
            "nul",
            "\"a",
            "\"\\x\"",
            "\"\\u12\"",
            "\"\u{1}\"",
            "[1 2]",
            "{} {}",
            "]",
            "[}",
            "{]",
            "+1",
            "NaN",
        ] {
            assert!(!is_json(text), "{text:?}");
        }
        // Deeper than `serde_json`'s limit and JSON1's, as JavaScript writes it.
        let deep = format!(
            "{{\"status\":\"a\",\"x\":{}{}}}",
            "[".repeat(100_000),
            "]".repeat(100_000)
        );
        assert!(is_json(&deep));
        assert!(!is_json(&deep[..deep.len() - 1]));
    }
}
