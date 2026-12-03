//! `umbel-hook print-settings claude-code [--workspace <dir>] [--merge <file>]` (section 10.4):
//! the hooks fragment of a Claude Code settings file, or that file with the fragment merged in. It
//! prints and never writes a harness's settings; the person, or their agent with their yes, does.
//!
//! `SessionEnd` shares a 1.5-second budget unless a hook sets `timeout`, so `SessionEnd` and
//! `PreCompact` get 30 seconds and `SessionStart` 10. `Stop` is `async`, so parsing and capture
//! never run in the turn path (Claude Code does not enforce `timeout` on an async hook).
//!
//! **`--workspace <dir>`** adds `--workspace <dir>` to each hook's command, so the hook finds the
//! workspace without `UMBEL_WORKSPACE` (#3700). Claude Code runs a hook's command through a shell,
//! so a path holding anything but letters, digits and `/ . _ - + , : @ % =` is single-quoted, POSIX
//! style, with each `'` in it written `'\''`. The path must be absolute, since the hook runs in
//! whatever directory the harness gives it.
//!
//! **`--merge <file>`** reads that one file and prints it with the fragment merged in: every key
//! and hook it has is kept, in its order, and each of the fragment's entries is appended to its
//! event's list only where no hook in that list already has the same `command`. A second run on
//! its own output prints it unchanged. The output is written afresh, pretty-printed with two
//! spaces: the first merge changes the file's formatting but no value, so whitespace, the spelling
//! of a number (`1e2` is printed `100.0`) and string escapes (`\u00e9` is printed `é`) can
//! change, and a key given twice is printed once, with its last value. The one exception is a
//! number past what a 64-bit integer or a double holds, which is rounded, since `serde_json`'s
//! `arbitrary_precision` would unify across the workspace as `preserve_order` would.

use std::ffi::OsString;
use std::fmt;
use std::io::Read;
use std::path::Path;

use serde::de::{self, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::ser::{SerializeMap, SerializeSeq, Serializer};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::MAX_STDIN_BYTES;

/// Why `print-settings` printed nothing: its code and message for stderr, which hold no path and
/// none of the file's text, and what to do about it.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub(crate) code: &'static str,
    pub(crate) message: &'static str,
    pub(crate) suggestion: &'static str,
    /// 2 for a usage error, 1 for a file that cannot be merged.
    pub(crate) exit: i32,
}

const fn usage(message: &'static str, suggestion: &'static str) -> Refusal {
    Refusal {
        code: "invalid-arguments",
        message,
        suggestion,
        exit: 2,
    }
}

/// The options after `print-settings claude-code`.
#[derive(Debug, Default)]
pub(crate) struct Options {
    workspace: Option<String>,
    merge: Option<OsString>,
}

impl Options {
    pub(crate) fn parse(args: &[OsString]) -> Result<Self, Refusal> {
        let mut options = Self::default();
        let mut iter = args.iter();
        while let Some(arg) = iter.next() {
            match arg.to_str() {
                Some("--workspace") if options.workspace.is_none() => {
                    let dir = iter.next().ok_or(usage(
                        "--workspace takes a directory",
                        "Pass the workspace's absolute path, as in --workspace ~/umbel-ws.",
                    ))?;
                    let dir = dir.to_str().ok_or(usage(
                        "the --workspace path is not UTF-8",
                        "Pass a path a settings file can hold as text.",
                    ))?;
                    if !Path::new(dir).is_absolute() {
                        return Err(usage(
                            "the --workspace path is not absolute",
                            "Pass an absolute path: the hook runs in whatever directory the harness gives it.",
                        ));
                    }
                    options.workspace = Some(dir.to_owned());
                }
                Some("--merge") if options.merge.is_none() => {
                    let file = iter.next().ok_or(usage(
                        "--merge takes a settings file",
                        "Pass the Claude Code settings file to merge into.",
                    ))?;
                    options.merge = Some(file.clone());
                }
                _ => {
                    return Err(usage(
                        "the options are --workspace <dir> and --merge <file>, each at most once",
                        "Run umbel-hook --help for the usage.",
                    ));
                }
            }
        }
        Ok(options)
    }
}

/// `print-settings claude-code` with `options`: the text to print.
pub(crate) fn print(options: &Options) -> Result<String, Refusal> {
    let fragment = fragment(options.workspace.as_deref());
    let Some(file) = &options.merge else {
        return Ok(serde_json::to_string_pretty(&fragment).unwrap_or_default());
    };
    let bytes = read(Path::new(file))?;
    let mut settings: Json = serde_json::from_slice(&bytes).map_err(|_| Refusal {
        code: "settings-invalid",
        message: "the settings file is not JSON",
        suggestion: "Fix the file so it parses as JSON, or run print-settings without --merge and add its hooks by hand.",
        exit: 1,
    })?;
    merge(&mut settings, &fragment)?;
    Ok(serde_json::to_string_pretty(&settings).unwrap_or_default())
}

/// The named file's bytes, at most [`MAX_STDIN_BYTES`].
fn read(path: &Path) -> Result<Vec<u8>, Refusal> {
    let unreadable = Refusal {
        code: "settings-unreadable",
        message: "the settings file cannot be read",
        suggestion: "Check the path and its permissions. For a settings file that does not exist yet, run print-settings without --merge and save what it prints.",
        exit: 1,
    };
    let mut text = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(MAX_STDIN_BYTES as u64 + 1).read_to_end(&mut text))
        .map_err(|_| unreadable)?;
    if text.len() > MAX_STDIN_BYTES {
        return Err(Refusal {
            code: "settings-invalid",
            message: "the settings file is over 16 MiB",
            suggestion: "Name the harness's settings file, not another file.",
            exit: 1,
        });
    }
    Ok(text)
}

fn hook(event: &str, workspace: Option<&str>, extra: &Value) -> Value {
    let mut command = format!("umbel-hook claude-code {event}");
    if let Some(workspace) = workspace {
        command.push_str(" --workspace ");
        command.push_str(&shell_quote(workspace));
    }
    let mut hook = json!({ "type": "command", "command": command });
    if let (Some(hook), Some(extra)) = (hook.as_object_mut(), extra.as_object()) {
        hook.extend(extra.clone());
    }
    hook
}

/// `word` as one POSIX shell word: as it is when every character is safe unquoted, else
/// single-quoted with each `'` written `'\''`.
pub(crate) fn shell_quote(word: &str) -> String {
    let safe = |c: char| c.is_ascii_alphanumeric() || "/._-+,:@%=".contains(c);
    if !word.is_empty() && word.chars().all(safe) {
        return word.to_owned();
    }
    format!("'{}'", word.replace('\'', r"'\''"))
}

/// The fragment.
fn fragment(workspace: Option<&str>) -> Value {
    json!({
        "hooks": {
            "SessionStart": [{
                "matcher": "startup|clear|compact",
                "hooks": [hook("session-start", workspace, &json!({ "timeout": 10 }))],
            }],
            "Stop": [{ "hooks": [hook("stop", workspace, &json!({ "async": true }))] }],
            "PreCompact": [{ "hooks": [hook("pre-compact", workspace, &json!({ "timeout": 30 }))] }],
            "SessionEnd": [{ "hooks": [hook("session-end", workspace, &json!({ "timeout": 30 }))] }],
        }
    })
}

fn not_an_object(message: &'static str) -> Refusal {
    Refusal {
        code: "settings-invalid",
        message,
        suggestion: "Name a Claude Code settings file, whose top level and \"hooks\" are JSON objects and each event's hooks a list, or run print-settings without --merge and add its hooks by hand.",
        exit: 1,
    }
}

/// Merge `fragment`'s hooks into `settings`, keeping everything `settings` has.
fn merge(settings: &mut Json, fragment: &Value) -> Result<(), Refusal> {
    let Json::Object(top) = settings else {
        return Err(not_an_object("the settings file is not a JSON object"));
    };
    let Json::Object(hooks) = entry(top, "hooks", || Json::Object(Vec::new())) else {
        return Err(not_an_object(
            "the settings file's \"hooks\" is not an object",
        ));
    };
    if hooks
        .iter()
        .any(|(_, list)| !matches!(list, Json::Array(_)))
    {
        return Err(not_an_object(
            "an event under the settings file's \"hooks\" is not a list",
        ));
    }
    let Some(events) = fragment["hooks"].as_object() else {
        return Ok(());
    };
    // The fragment's events in the order Claude Code fires them, so a file gains them in that
    // order.
    for event in ["SessionStart", "Stop", "PreCompact", "SessionEnd"] {
        let Some(groups) = events.get(event).and_then(Value::as_array) else {
            continue;
        };
        let Json::Array(list) = entry(hooks, event, || Json::Array(Vec::new())) else {
            return Err(not_an_object(
                "an event under the settings file's \"hooks\" is not a list",
            ));
        };
        for group in groups {
            let commands: Vec<&str> = group["hooks"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|hook| hook["command"].as_str())
                .collect();
            if !commands.iter().any(|command| has_command(list, command)) {
                list.push(Json::from(group));
            }
        }
    }
    Ok(())
}

/// The value at `key`, inserted at the end by `default` when missing.
fn entry<'a>(
    object: &'a mut Vec<(String, Json)>,
    key: &str,
    default: impl FnOnce() -> Json,
) -> &'a mut Json {
    let at = match object.iter().position(|(name, _)| name == key) {
        Some(at) => at,
        None => {
            object.push((key.to_owned(), default()));
            object.len() - 1
        }
    };
    &mut object[at].1
}

/// Whether any hook of any matcher group in `list` runs `command`.
fn has_command(list: &[Json], command: &str) -> bool {
    list.iter().any(|group| {
        let Json::Object(group) = group else {
            return false;
        };
        group.iter().any(|(key, hooks)| {
            key == "hooks"
                && matches!(hooks, Json::Array(hooks) if hooks.iter().any(|hook| {
                    matches!(hook, Json::Object(hook) if hook.iter().any(|(key, value)| {
                        key == "command" && matches!(value, Json::String(text) if text == command)
                    }))
                }))
        })
    })
}

/// A JSON value whose objects keep their keys in the file's order, so a merged settings file
/// differs from the original only by what was added. `serde_json`'s own map sorts its keys, and
/// its `preserve_order` feature would change the order of every map in each crate built with this
/// one. A key given twice keeps its first place and its last value, as `serde_json` keeps the last.
#[derive(Debug, Clone, PartialEq)]
enum Json {
    Null,
    Bool(bool),
    Number(serde_json::Number),
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl From<&Value> for Json {
    fn from(value: &Value) -> Self {
        match value {
            Value::Null => Self::Null,
            Value::Bool(b) => Self::Bool(*b),
            Value::Number(n) => Self::Number(n.clone()),
            Value::String(s) => Self::String(s.clone()),
            Value::Array(items) => Self::Array(items.iter().map(Self::from).collect()),
            Value::Object(map) => Self::Object(
                map.iter()
                    .map(|(key, value)| (key.clone(), Self::from(value)))
                    .collect(),
            ),
        }
    }
}

impl Serialize for Json {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Null => serializer.serialize_unit(),
            Self::Bool(b) => serializer.serialize_bool(*b),
            Self::Number(n) => n.serialize(serializer),
            Self::String(s) => serializer.serialize_str(s),
            Self::Array(items) => {
                let mut seq = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    seq.serialize_element(item)?;
                }
                seq.end()
            }
            Self::Object(entries) => {
                let mut map = serializer.serialize_map(Some(entries.len()))?;
                for (key, value) in entries {
                    map.serialize_entry(key, value)?;
                }
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(JsonVisitor)
    }
}

struct JsonVisitor;

impl<'de> Visitor<'de> for JsonVisitor {
    type Value = Json;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Json, E> {
        Ok(Json::Null)
    }

    fn visit_bool<E: de::Error>(self, value: bool) -> Result<Json, E> {
        Ok(Json::Bool(value))
    }

    fn visit_i64<E: de::Error>(self, value: i64) -> Result<Json, E> {
        Ok(Json::Number(value.into()))
    }

    fn visit_u64<E: de::Error>(self, value: u64) -> Result<Json, E> {
        Ok(Json::Number(value.into()))
    }

    fn visit_f64<E: de::Error>(self, value: f64) -> Result<Json, E> {
        serde_json::Number::from_f64(value)
            .map(Json::Number)
            .ok_or_else(|| E::custom("a number JSON cannot hold"))
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<Json, E> {
        Ok(Json::String(value.to_owned()))
    }

    fn visit_string<E: de::Error>(self, value: String) -> Result<Json, E> {
        Ok(Json::String(value))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Json, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element()? {
            items.push(item);
        }
        Ok(Json::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Json, A::Error> {
        let mut entries: Vec<(String, Json)> = Vec::new();
        while let Some((key, value)) = map.next_entry::<String, Json>()? {
            match entries.iter_mut().find(|(name, _)| *name == key) {
                Some(slot) => slot.1 = value,
                None => entries.push((key, value)),
            }
        }
        Ok(Json::Object(entries))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_safe_path_is_left_bare_and_any_other_single_quoted() {
        assert_eq!(shell_quote("/home/ada/umbel-ws"), "/home/ada/umbel-ws");
        assert_eq!(shell_quote("/home/ada/My Umbel"), "'/home/ada/My Umbel'");
        assert_eq!(shell_quote("/tmp/it's"), r"'/tmp/it'\''s'");
        assert_eq!(shell_quote("/tmp/$HOME`x`"), "'/tmp/$HOME`x`'");
        assert_eq!(shell_quote(""), "''");
    }

    #[test]
    fn keys_keep_the_file_s_order_and_numbers_survive() {
        let text = r#"{"zeta": 1, "alpha": [1.5, -2, 18446744073709551615], "mid": {"b": null, "a": true}}"#;
        let parsed: Json = serde_json::from_str(text).unwrap();
        let printed = serde_json::to_string(&parsed).unwrap();
        assert_eq!(
            printed,
            r#"{"zeta":1,"alpha":[1.5,-2,18446744073709551615],"mid":{"b":null,"a":true}}"#
        );
    }

    #[test]
    fn a_repeated_key_keeps_its_first_place_and_last_value() {
        let parsed: Json = serde_json::from_str(r#"{"a": 1, "b": 2, "a": 3}"#).unwrap();
        assert_eq!(serde_json::to_string(&parsed).unwrap(), r#"{"a":3,"b":2}"#);
    }
}
