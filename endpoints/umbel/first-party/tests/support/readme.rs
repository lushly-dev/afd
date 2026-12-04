//! The commands a README's `sh` blocks give, split into words as a shell would, so a test runs
//! each through the binary's own argument parser (`ideas_first_use.rs`, `hook_readme.rs`).

use std::path::Path;

/// Every command of `program` in the `sh` blocks of `text`, as words: `~/` is `home`, and a
/// double-quoted `"$name"` is the value `vars` gives it. A line that ends in ` \` goes on into the
/// next. A command ends at the end of its line or at the `)` that closes a `$(...)`.
pub fn commands(text: &str, program: &str, home: &Path, vars: &[(&str, &str)]) -> Vec<Vec<String>> {
    let prefix = format!("{program} ");
    let mut commands = Vec::new();
    for block in text.split("```sh\n").skip(1) {
        let block = block.split_once("```").unwrap().0.replace(" \\\n", " ");
        for line in block.lines() {
            let mut rest = line;
            while let Some(at) = rest.find(&prefix) {
                rest = &rest[at + prefix.len()..];
                let (words, end) = shell_words(rest, home, vars);
                commands.push(words);
                rest = &rest[end..];
            }
        }
    }
    commands
}

/// The words of `text` up to an unquoted `)` or its end, and where they stopped.
fn shell_words(text: &str, home: &Path, vars: &[(&str, &str)]) -> (Vec<String>, usize) {
    let home = format!("{}/", home.display());
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut chars = text.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        match c {
            ')' => return (finish(words, word), at),
            ' ' | '\t' => {
                if let Some(done) = word.take() {
                    words.push(done);
                }
            }
            '\'' => {
                let current = word.get_or_insert_with(String::new);
                for (_, q) in chars.by_ref() {
                    if q == '\'' {
                        break;
                    }
                    current.push(q);
                }
            }
            '"' => {
                let mut quoted = String::new();
                for (_, q) in chars.by_ref() {
                    if q == '"' {
                        break;
                    }
                    quoted.push(q);
                }
                let quoted = match vars.iter().find(|(name, _)| quoted == format!("${name}")) {
                    Some((_, value)) => (*value).to_owned(),
                    None => {
                        assert!(
                            !quoted.contains('$'),
                            "a variable the test does not know: {quoted}"
                        );
                        quoted
                    }
                };
                word.get_or_insert_with(String::new).push_str(&quoted);
            }
            '~' if word.is_none() && chars.peek().is_some_and(|(_, next)| *next == '/') => {
                chars.next();
                word = Some(home.clone());
            }
            '$' | '`' | '|' | ';' | '&' | '>' | '<' => {
                panic!("a shell construct the test does not read, in: {text}")
            }
            other => word.get_or_insert_with(String::new).push(other),
        }
    }
    (finish(words, word), text.len())
}

fn finish(mut words: Vec<String>, word: Option<String>) -> Vec<String> {
    words.extend(word);
    words
}
