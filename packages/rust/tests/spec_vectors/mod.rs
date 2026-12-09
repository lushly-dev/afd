//! What the tests that read `spec/vectors/` share (#3156): loading a file (whole, or as an
//! implementation of the core alone runs it, #4414), Rust's entry in its `gaps`, naming and
//! listing cases by name with a reason, and comparing a result with a case's expected
//! `CommandResult`. It builds with every feature set; the MCP drivers are in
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

/// One slot a `spec/registry.json` path picks: a member of an object or an element of an array.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Slot {
    Member(String),
    Element(usize),
}

/// A path step: `name`, `name[*]` (every element of array `name`) or `name[key=value]` (the
/// elements whose `key` is `value`).
fn parse_segment(segment: &str) -> Option<(&str, Option<&str>)> {
    match segment.split_once('[') {
        None => (!segment.is_empty() && !segment.contains(']')).then_some((segment, None)),
        Some((name, rest)) => {
            let selector = rest.strip_suffix(']')?;
            let well_formed = !name.is_empty()
                && !name.contains(']')
                && !selector.contains(['[', ']'])
                && (selector == "*"
                    || selector
                        .split_once('=')
                        .is_some_and(|(key, value)| !key.is_empty() && !value.is_empty()));
            well_formed.then_some((name, Some(selector)))
        }
    }
}

/// Member `key` of `item` as TypeScript's `String()` writes it, for `[key=value]` and the `parts`
/// keys; `None` when `item` has no such member.
fn member_text(item: &Value, key: &str) -> Option<String> {
    let value = item.as_object()?.get(key)?;
    Some(match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    })
}

/// The slots a path picks, each as the steps from the root to it. Only slots that exist. This is
/// the grammar `spec/registry.md` states, with string or integer keys; TypeScript's `select` also
/// reads forms no registry path uses (a numeric step into an array, two `=` in a selector), which
/// this does not.
pub fn select(json: &Value, path: &str) -> Vec<Vec<Slot>> {
    let mut nodes: Vec<(Vec<Slot>, &Value)> = vec![(Vec::new(), json)];
    let mut picked = Vec::new();
    for segment in path.split('/') {
        let Some((name, selector)) = parse_segment(segment) else {
            return Vec::new();
        };
        let mut next = Vec::new();
        picked = Vec::new();
        for (at, node) in &nodes {
            let Some(value) = node.as_object().and_then(|object| object.get(name)) else {
                continue;
            };
            let mut member = at.clone();
            member.push(Slot::Member(name.to_string()));
            match selector {
                None => {
                    picked.push(member.clone());
                    next.push((member, value));
                }
                Some(selector) => {
                    let Some(items) = value.as_array() else {
                        continue;
                    };
                    let wanted = selector.split_once('=');
                    for (index, item) in items.iter().enumerate() {
                        let keep = match wanted {
                            None => true,
                            Some((key, value)) => member_text(item, key).as_deref() == Some(value),
                        };
                        if keep {
                            let mut element = member.clone();
                            element.push(Slot::Element(index));
                            picked.push(element.clone());
                            next.push((element, item));
                        }
                    }
                }
            }
        }
        nodes = next;
    }
    picked
}

fn at_mut<'a>(json: &'a mut Value, steps: &[Slot]) -> &'a mut Value {
    steps.iter().fold(json, |node, step| match step {
        Slot::Member(name) => &mut node[name.as_str()],
        Slot::Element(index) => &mut node[*index],
    })
}

/// Remove each slot. Array slots go last first, so earlier indexes stay valid.
pub fn remove(json: &mut Value, slots: &[Vec<Slot>]) {
    for slot in slots.iter().rev() {
        let (last, parent) = slot.split_last().expect("a slot has a step");
        match (at_mut(json, parent), last) {
            (Value::Object(object), Slot::Member(name)) => {
                object.remove(name);
            }
            (Value::Array(items), Slot::Element(index)) => {
                items.remove(*index);
            }
            (node, step) => panic!("no slot {step:?} in {node}"),
        }
    }
}

/// Keep only the elements of each array slot that `keep` accepts.
fn retain(json: &mut Value, slots: &[Vec<Slot>], keep: impl Fn(&Value) -> bool) {
    for slot in slots {
        if let Value::Array(items) = at_mut(json, slot) {
            items.retain(|item| keep(item));
        }
    }
}

/// Read `spec/registry.json`.
pub fn registry() -> Value {
    load("../registry.json")
}

/// `spec/vectors/<name>` as an implementation that claims only `profiles` runs it (#2904,
/// `spec/registry.md`, "Running the core alone"): the setup `registry.json`'s `profileSetup`
/// gives to a profile it does not claim is left out, and so are the sections and entries `parts`
/// gives to such a profile. With no profiles, this is the core alone. Mirrors TypeScript's
/// `loadVectorsFor` (`packages/core/test-support/vectors.ts`).
pub fn load_for(name: &str, profiles: &[&str]) -> Value {
    let file = format!("spec/vectors/{name}");
    let mut json = load(name);
    let registry = registry();
    let claimed = |owner: &str| owner == "core" || profiles.contains(&owner);
    let empty = Vec::new();
    let list = |value: &Value| value.as_array().unwrap_or(&empty).clone();

    for setup in list(&registry["profileSetup"]) {
        if setup["file"] != file.as_str() || claimed(setup["profile"].as_str().unwrap()) {
            continue;
        }
        for rule in list(&setup["removeNames"]) {
            let names = list(&json[rule["listedIn"].as_str().unwrap()]);
            let slots = select(&json, rule["from"].as_str().unwrap());
            retain(&mut json, &slots, |item| !names.contains(item));
        }
        for path in list(&setup["remove"]) {
            let slots = select(&json, path.as_str().unwrap());
            remove(&mut json, &slots);
        }
    }

    let records: Vec<Value> = list(&registry["parts"])
        .into_iter()
        .filter(|part| part["file"] == file.as_str())
        .collect();
    // Deeper entries first, so an entry inside an item another rule removes is still found.
    let mut rules: Vec<Value> = records
        .iter()
        .flat_map(|part| list(&part["entries"]))
        .collect();
    rules.sort_by_key(|rule| std::cmp::Reverse(rule["path"].as_str().unwrap().split('/').count()));
    for rule in rules {
        let key = rule["key"].as_str().unwrap();
        let dropped: Vec<String> = rule["owners"]
            .as_object()
            .unwrap()
            .iter()
            .filter(|(owner, _)| !claimed(owner))
            .flat_map(|(_, names)| list(names))
            .map(|name| name.as_str().unwrap().to_string())
            .collect();
        let slots = select(&json, rule["path"].as_str().unwrap());
        retain(&mut json, &slots, |item| {
            member_text(item, key).is_none_or(|text| !dropped.contains(&text))
        });
    }
    for part in &records {
        if let Some(sections) = part["sections"].as_object() {
            for (section, owner) in sections {
                if !claimed(owner.as_str().unwrap()) {
                    json.as_object_mut().unwrap().remove(section);
                }
            }
        }
    }
    json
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
