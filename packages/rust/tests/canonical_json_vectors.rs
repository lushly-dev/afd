//! The language-neutral vectors in `spec/vectors/canonical-json.json`.
//!
//! The approval canonical JSON (`spec/approvals.md`, "Approvals", rule 3), as `canonical_json`
//! writes it: the JSON inputs every language encodes, and the host values a serde_json `Value`
//! can hold. The kinds it cannot are listed in the file's `unrepresentable.rust` and skipped.
#![cfg(feature = "approval")]

use std::collections::BTreeSet;
use std::path::PathBuf;

use afd::canonical_json;
use serde_json::{Map, Value};

const UNREPRESENTABLE: [&str; 11] = [
    "bigint",
    "cycle",
    "date",
    "instance",
    "keyedToJSON",
    "nonFinite",
    "nullPrototype",
    "shared",
    "sparseArray",
    "toJSON",
    "undefined",
];

fn load_vectors() -> Value {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spec/vectors/canonical-json.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("{} is not valid JSON: {error}", path.display()))
}

fn kinds(value: &Value, found: &mut BTreeSet<String>) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| kinds(item, found)),
        Value::Object(members) => {
            if let Some(Value::String(kind)) = members.get("$host") {
                found.insert(kind.clone());
            }
            members.values().for_each(|item| kinds(item, found));
        }
        _ => {}
    }
}

/// The value an input stands for: `integer` is its decimal digits read as a JSON number.
fn build(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(build).collect()),
        Value::Object(members) => match members.get("$host").and_then(Value::as_str) {
            None => Value::Object(
                members
                    .iter()
                    .map(|(key, item)| (key.clone(), build(item)))
                    .collect::<Map<_, _>>(),
            ),
            Some("integer") => {
                let digits = members["decimal"].as_str().expect("decimal is a string");
                serde_json::from_str(digits).expect("decimal digits are a JSON number")
            }
            Some(kind) => panic!("no Rust form of host kind {kind}"),
        },
        other => other.clone(),
    }
}

#[test]
fn unrepresentable_kinds_match_rust() {
    let vectors = load_vectors();
    let listed: BTreeSet<&str> = vectors["unrepresentable"]["rust"]
        .as_object()
        .expect("unrepresentable.rust is an object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(listed, UNREPRESENTABLE.into_iter().collect());
}

#[test]
fn encodes() {
    let vectors = load_vectors();
    for case in vectors["encodes"].as_array().expect("encodes is an array") {
        let name = case["name"].as_str().unwrap_or_default();
        assert_eq!(
            canonical_json(&case["input"]).as_deref(),
            Ok(case["canonical"].as_str().expect("canonical is a string")),
            "{name}"
        );
    }
}

#[test]
fn host_values() {
    let vectors = load_vectors();
    let mut ran = 0;
    for case in vectors["hostValues"]
        .as_array()
        .expect("hostValues is an array")
    {
        let name = case["name"].as_str().unwrap_or_default();
        let mut found = BTreeSet::new();
        kinds(&case["input"], &mut found);
        if found
            .iter()
            .any(|kind| UNREPRESENTABLE.contains(&kind.as_str()))
        {
            continue;
        }
        let encoded = canonical_json(&build(&case["input"]));
        if case["refused"] == Value::Bool(true) {
            assert!(encoded.is_err(), "{name}: {encoded:?}");
        } else {
            assert_eq!(
                encoded.as_deref(),
                Ok(case["canonical"].as_str().unwrap()),
                "{name}"
            );
        }
        ran += 1;
    }
    assert!(ran > 0, "no host value case ran");
}
