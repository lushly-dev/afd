//! What the tests that read `spec/vectors/` share (#3156): loading a file, Rust's entry in its
//! `gaps`, naming and listing cases by name with a reason, and comparing a result with a case's
//! expected `CommandResult`. It builds with every feature set; the MCP drivers are in
//! `tests/common`, behind the `server` feature.
#![allow(dead_code)]

use std::path::PathBuf;

use serde::Serialize;
use serde_json::Value;

/// The path of `spec/vectors/<name>`.
pub fn path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../spec/vectors")
        .join(name)
}

/// Read and parse `spec/vectors/<name>`, naming the file when either fails.
pub fn load(name: &str) -> Value {
    let path = path(name);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("{} is not valid JSON: {error}", path.display()))
}

/// What the file's `gaps` lists for Rust, if anything: an issue, or an object of them.
pub fn rust_gap(vectors: &Value) -> Option<&Value> {
    vectors.get("gaps").and_then(|gaps| gaps.get("rust"))
}

/// Assert that the file's `gaps` does not list Rust.
pub fn assert_rust_is_not_a_gap(vectors: &Value) {
    assert!(
        rust_gap(vectors).is_none(),
        "Rust is listed in gaps: {}",
        vectors["gaps"]
    );
}

/// Assert that the file's `gaps` is an object that lists no language at all.
pub fn assert_no_gaps(vectors: &Value) {
    let gaps = vectors["gaps"].as_object().expect("gaps is an object");
    assert!(gaps.is_empty(), "unexpected language gaps: {gaps:?}");
}

/// The case list at `path` in the file (`&["dispatchId", "cases"]`), which must not be empty.
pub fn cases<'a>(vectors: &'a Value, path: &[&str]) -> &'a [Value] {
    let at = path.join(".");
    let cases = path
        .iter()
        .fold(vectors, |section, key| &section[*key])
        .as_array()
        .unwrap_or_else(|| panic!("{at} is not an array"));
    assert!(!cases.is_empty(), "{at} has no cases");
    cases
}

/// A case's name for messages and lists: its `name`, `id`, `description` or `expected`, the first
/// that is a string.
pub fn name(case: &Value) -> &str {
    ["name", "id", "description", "expected"]
        .iter()
        .find_map(|key| case[*key].as_str())
        .unwrap_or("untitled")
}

/// Report a case that does not run, and why.
pub fn skip(section: &str, case: &Value, reason: &str) {
    eprintln!("skipped: {section}: {} ({reason})", name(case));
}

/// When the file's `gaps` lists Rust under one issue (a string: the whole file), report each of
/// `cases` as skipped with it as the reason and return `true`, so the test returns without running
/// them. A gap of named features (an object, as in `dispatch.json`) is the caller's to apply.
pub fn skipped_as_rust_gap(vectors: &Value, section: &str, cases: &[Value]) -> bool {
    let Some(gap) = rust_gap(vectors).and_then(Value::as_str) else {
        return false;
    };
    for case in cases {
        skip(section, case, &format!("documented Rust gap, {gap}"));
    }
    true
}

/// Cases named in a test, each with the reason it is listed: cases skipped, or known to differ.
pub struct ByName(pub &'static [(&'static str, &'static str)]);

impl ByName {
    /// The reason `case` is listed, if it is.
    pub fn reason(&self, case: &Value) -> Option<&'static str> {
        let name = name(case);
        self.0
            .iter()
            .find(|(listed, _)| *listed == name)
            .map(|(_, reason)| *reason)
    }

    /// Assert that every listed name is still a case in `cases`, so the list cannot go stale.
    pub fn assert_listed_cases_exist<'a>(&self, cases: impl IntoIterator<Item = &'a Value>) {
        let names: Vec<&str> = cases.into_iter().map(name).collect();
        for (listed, _) in self.0 {
            assert!(names.contains(listed), "the list names no case: {listed}");
        }
    }
}

/// A result as JSON, as the vectors give it.
pub fn as_json<T: Serialize>(result: &T) -> Value {
    serde_json::to_value(result).expect("the result serializes")
}

/// Assert that `result` (a `CommandResult` as JSON) has each generic member the case's `expect`
/// names: `success`, `code`, `message` and `retryable` (the error's), `recovery` (`null`: there is
/// an error and it has none) and `data` (present and equal, not a subset). Checks for other
/// members, such as replay markers or batch items, stay in the file that needs them.
pub fn assert_result(result: &Value, expect: &Value, at: &str) {
    if let Some(success) = expect.get("success") {
        assert_eq!(&result["success"], success, "{at}: success: {result}");
    }
    for member in ["code", "message", "retryable"] {
        if let Some(value) = expect.get(member) {
            assert_eq!(&result["error"][member], value, "{at}: {member}: {result}");
        }
    }
    match expect.get("recovery") {
        Some(Value::Null) => assert!(
            result["error"].is_object() && result["error"].get("recovery").is_none(),
            "{at}: an error without a recovery: {result}"
        ),
        Some(recovery) => assert_eq!(
            &result["error"]["recovery"], recovery,
            "{at}: recovery: {result}"
        ),
        None => {}
    }
    if let Some(data) = expect.get("data") {
        assert_eq!(result.get("data"), Some(data), "{at}: data: {result}");
    }
}
