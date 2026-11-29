//! Every case of Specimen's conformance corpus gets the verdict the corpus records for it.
//!
//! The corpus (`foundations/specimen/fixtures/pack/conformance/`) is generated from the format's
//! one source, the Zod schemas in `foundations/specimen/src/pack-schema.ts`: a base pack for each
//! format version a reader reads, and for every constraint the schemas state, a case that breaks
//! it and, where one exists, one at its limit, each with `checkPack`'s problems. A case is its
//! base with its edits applied as `foundations/specimen/fixtures/pack-conformance-apply.ts`
//! defines them, which `apply_case` repeats. So when the schemas change, the corpus changes, and
//! this reader's port of them (`src/pack/schema.rs`, `src/pack/schema_pattern.rs`) is held to it.
//! A case records where this reader is meant to answer differently under `readers.rust`, with its
//! problems and a reason, which this test requires; the corpus's hand cases say which and why.
use std::collections::BTreeMap;

use crate::support;
use serde_json::{Map, Value, json};
use support::*;

fn segments(at: &str) -> Vec<String> {
    if at.is_empty() {
        return Vec::new();
    }
    at[1..]
        .split('/')
        .map(|part| part.replace("~1", "/").replace("~0", "~"))
        .collect()
}

fn at_mut<'v>(root: &'v mut Value, parts: &[String]) -> &'v mut Value {
    parts.iter().fold(root, |node, part| match node {
        Value::Object(map) => map.get_mut(part).unwrap_or_else(|| panic!("no {part}")),
        Value::Array(items) => &mut items[part.parse::<usize>().unwrap()],
        _ => panic!("{part} is under a value that holds nothing"),
    })
}

fn object(value: &mut Value) -> &mut Map<String, Value> {
    value.as_object_mut().expect("an object")
}

/// One edit to a file's JSON, as the corpus's `ConformanceEdit` defines it.
fn edit(root: &mut Value, change: &Value) {
    let op = change["op"].as_str().unwrap();
    let at = change["at"].as_str().unwrap();
    if op == "set" && at.is_empty() {
        *root = change["value"].clone();
        return;
    }
    let mut parts = segments(at);
    match op {
        "pad" => {
            let node = at_mut(root, &parts);
            let text = node.as_str().unwrap().to_owned();
            let to = change["to"].as_u64().unwrap() as usize;
            let missing = to.saturating_sub(text.chars().count());
            *node = json!(format!("{text}{}", "a".repeat(missing)));
        }
        "grow" => {
            let node = at_mut(root, &parts);
            let to = change["to"].as_u64().unwrap() as usize;
            match node {
                Value::Array(items) => {
                    let first = items[0].clone();
                    while items.len() < to {
                        items.push(first.clone());
                    }
                }
                Value::Object(map) => {
                    // serde_json's map is ordered by key, byte order, which for these ASCII keys
                    // is the UTF-16 order the corpus names.
                    let (least, value) = map
                        .iter()
                        .next()
                        .map(|(key, value)| (key.clone(), value.clone()))
                        .unwrap();
                    let mut index = 1;
                    while map.len() < to {
                        map.entry(format!("{least}x{index}"))
                            .or_insert_with(|| value.clone());
                        index += 1;
                    }
                }
                _ => panic!("{at} is neither an array nor an object"),
            }
        }
        _ => {
            let last = parts.pop().unwrap();
            let parent = at_mut(root, &parts);
            match op {
                "set" => match parent {
                    Value::Array(items) => {
                        items[last.parse::<usize>().unwrap()] = change["value"].clone()
                    }
                    _ => {
                        object(parent).insert(last, change["value"].clone());
                    }
                },
                "remove" => {
                    object(parent)
                        .remove(&last)
                        .unwrap_or_else(|| panic!("no key {at}"));
                }
                "rename" => {
                    let value = object(parent)
                        .remove(&last)
                        .unwrap_or_else(|| panic!("no key {at}"));
                    object(parent).insert(change["to"].as_str().unwrap().to_owned(), value);
                }
                other => panic!("no edit {other}"),
            }
        }
    }
}

fn is_catalog(path: &str) -> bool {
    path.starts_with("data/") && path.ends_with("/library.json") && path.matches('/').count() == 2
}

/// The pack a case gives: record and rules edits, then the catalogs' digests, then catalog edits.
fn apply_case(base: &Pack, edits: &[Value]) -> Pack {
    let mut pack = base.clone();
    let mut paths: Vec<&str> = Vec::new();
    for change in edits {
        let path = change["path"].as_str().unwrap();
        if !paths.contains(&path) {
            paths.push(path);
        }
    }
    let apply_to = |pack: &mut Pack, path: &str| {
        let mut value: Option<Value> = None;
        for change in edits.iter().filter(|change| change["path"] == path) {
            match change["op"].as_str().unwrap() {
                "delete" => {
                    pack.files.remove(path);
                    value = None;
                }
                "raw" => {
                    pack.set_raw(path, change["text"].as_str().unwrap());
                    value = None;
                }
                _ => {
                    let mut current = value
                        .take()
                        .or_else(|| pack.files.contains_key(path).then(|| pack.json(path)))
                        .unwrap_or(Value::Null);
                    edit(&mut current, change);
                    pack.set_json(path, &current);
                    value = Some(current);
                }
            }
        }
    };
    for path in paths.iter().filter(|path| !is_catalog(path)) {
        apply_to(&mut pack, path);
    }
    if paths.iter().any(|path| !is_catalog(path)) {
        let libraries: Vec<String> = pack
            .files
            .keys()
            .filter(|path| is_catalog(path))
            .map(|path| path.split('/').nth(1).unwrap().to_owned())
            .collect();
        for library in libraries {
            pack.regenerate(&library);
        }
    }
    for path in paths.iter().filter(|path| is_catalog(path)) {
        apply_to(&mut pack, path);
    }
    pack
}

fn recorded(problems: &Value) -> Vec<(String, Option<String>, String)> {
    let mut out: Vec<_> = problems
        .as_array()
        .unwrap()
        .iter()
        .map(|problem| {
            (
                problem["path"].as_str().unwrap().to_owned(),
                problem["at"].as_str().map(str::to_owned),
                problem["code"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    out.sort();
    out
}

#[tokio::test]
async fn every_conformance_case_gets_its_recorded_verdict() {
    let root = specimen_fixtures().join("conformance");
    let manifest: Value =
        serde_json::from_slice(&std::fs::read(root.join("cases.json")).unwrap()).unwrap();
    let bases: BTreeMap<String, Pack> = manifest["bases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|base| {
            let name = base.as_str().unwrap().to_owned();
            let files = read_tree(&root.join(&name));
            (name, Pack { files })
        })
        .collect();
    assert_eq!(bases.keys().collect::<Vec<_>>(), ["v1", "v2"]);
    let cases = manifest["cases"].as_array().unwrap();
    assert!(cases.len() > 1000, "{} cases", cases.len());

    // One host, its pack rewritten for each case: the plugin reads the pack on every call.
    let fx = bases["v2"].host();
    let dir = fx.override_dir();
    let mut failures = Vec::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let base = &bases[case["base"].as_str().unwrap()];
        let pack = apply_case(base, case["edits"].as_array().unwrap());
        for sub in ["data", "rules"] {
            let _ = std::fs::remove_dir_all(dir.join(sub));
        }
        pack.write(&dir);
        let result = fx.list(json!({})).await;
        let wanted = match case.pointer("/readers/rust") {
            Some(difference) => {
                let reason = difference["reason"].as_str().unwrap_or_default();
                assert!(
                    !reason.trim().is_empty(),
                    "{name}: a difference with no reason"
                );
                &difference["problems"]
            }
            None => &case["problems"],
        };
        let wanted = recorded(wanted);
        let found = if result["success"] == true {
            Vec::new()
        } else {
            let mut found = problems(&result);
            found.sort();
            found
        };
        if found != wanted {
            failures.push(format!("{name}\n  wanted {wanted:?}\n  found  {found:?}"));
            continue;
        }
        if !wanted.is_empty() {
            let inconsistent = wanted
                .iter()
                .all(|(_, _, code)| code == "DIGEST_MISMATCH" || code == "CATALOG_MISMATCH");
            let failure = if inconsistent {
                "PACK_INCONSISTENT"
            } else {
                "PACK_INVALID"
            };
            if code(&result) != failure {
                failures.push(format!("{name}: {} rather than {failure}", code(&result)));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {} cases disagree:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n")
    );
}
