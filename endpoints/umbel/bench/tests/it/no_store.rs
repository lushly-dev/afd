//! The no-store test: `umbel-bench` is a client of Umbel's served commands, so no `umbel` or
//! `umbel-*` crate may enter its dependency closure (issue #3697, rule 1).

use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::process::Command;

use serde_json::{Value, json};

const ROOT: &str = "umbel-bench";

/// Whether a crate is one of Umbel's own: `umbel` or `umbel-*`, this crate aside.
fn is_umbel_crate(name: &str) -> bool {
    name != ROOT && (name == "umbel" || name.starts_with("umbel-") || name.starts_with("umbel_"))
}

/// The Umbel crates in `root`'s dependency closure, read from `cargo metadata`'s resolve graph.
/// The root's own dependencies count in every kind (normal, build and dev); below it, a
/// dependency's dev-dependencies are not built and do not count.
fn umbel_crates_in_closure(metadata: &Value, root: &str) -> Result<BTreeSet<String>, String> {
    let names: HashMap<&str, &str> = metadata["packages"]
        .as_array()
        .ok_or("no packages")?
        .iter()
        .filter_map(|package| Some((package["id"].as_str()?, package["name"].as_str()?)))
        .collect();
    let nodes: HashMap<&str, &Value> = metadata["resolve"]["nodes"]
        .as_array()
        .ok_or("no resolve graph")?
        .iter()
        .filter_map(|node| Some((node["id"].as_str()?, node)))
        .collect();
    let root_id = names
        .iter()
        .find(|(_, name)| **name == root)
        .map(|(id, _)| *id)
        .ok_or_else(|| format!("{root} is not in the metadata"))?;

    let mut found = BTreeSet::new();
    let mut seen = BTreeSet::from([root_id]);
    let mut stack = vec![root_id];
    while let Some(id) = stack.pop() {
        let node = nodes
            .get(id)
            .ok_or_else(|| format!("{id} has no resolve node"))?;
        for dep in node["deps"].as_array().ok_or("a node has no deps")? {
            let kinds = dep["dep_kinds"]
                .as_array()
                .ok_or("a dep has no dep_kinds")?;
            let built = id == root_id
                || kinds
                    .iter()
                    .any(|kind| kind["kind"].as_str() != Some("dev"));
            let dep_id = dep["pkg"].as_str().ok_or("a dep has no pkg")?;
            if !built || !seen.insert(dep_id) {
                continue;
            }
            let name = names
                .get(dep_id)
                .ok_or_else(|| format!("{dep_id} has no package"))?;
            if is_umbel_crate(name) {
                found.insert((*name).to_owned());
            }
            stack.push(dep_id);
        }
    }
    Ok(found)
}

#[test]
fn no_umbel_crate_is_in_the_dependency_closure() {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../Cargo.toml");
    let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    let output = Command::new(cargo)
        .args([
            "metadata",
            "--format-version",
            "1",
            "--locked",
            // Every feature, so an Umbel crate behind an optional feature is counted too.
            "--all-features",
            "--manifest-path",
        ])
        .arg(&workspace)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let metadata: Value = serde_json::from_slice(&output.stdout).unwrap();
    let found = umbel_crates_in_closure(&metadata, ROOT).unwrap();
    assert!(
        found.is_empty(),
        "umbel-bench must reach Umbel only through a binary, and links {found:?}"
    );
}

/// An invented graph, so the walk itself is seen to find what it exists to find.
fn invented_metadata(edges: &[(&str, &str, &str)]) -> Value {
    let mut names: BTreeSet<&str> = BTreeSet::from([ROOT]);
    for (from, to, _) in edges {
        names.insert(from);
        names.insert(to);
    }
    let packages: Vec<Value> = names
        .iter()
        .map(|name| json!({ "id": name, "name": name }))
        .collect();
    let nodes: Vec<Value> = names
        .iter()
        .map(|name| {
            let deps: Vec<Value> = edges
                .iter()
                .filter(|(from, _, _)| from == name)
                .map(|(_, to, kind)| {
                    let kind = if *kind == "normal" {
                        Value::Null
                    } else {
                        json!(kind)
                    };
                    json!({ "pkg": to, "dep_kinds": [{ "kind": kind }] })
                })
                .collect();
            json!({ "id": name, "deps": deps })
        })
        .collect();
    json!({ "packages": packages, "resolve": { "nodes": nodes } })
}

#[test]
fn the_walk_finds_an_umbel_crate_however_it_is_reached() {
    let direct = invented_metadata(&[(ROOT, "umbel-store", "normal")]);
    assert_eq!(
        umbel_crates_in_closure(&direct, ROOT).unwrap(),
        BTreeSet::from(["umbel-store".into()])
    );

    let transitive = invented_metadata(&[(ROOT, "serde", "normal"), ("serde", "umbel", "build")]);
    assert_eq!(
        umbel_crates_in_closure(&transitive, ROOT).unwrap(),
        BTreeSet::from(["umbel".into()])
    );

    let own_dev = invented_metadata(&[(ROOT, "umbel-testkit-pg", "dev")]);
    assert_eq!(
        umbel_crates_in_closure(&own_dev, ROOT).unwrap(),
        BTreeSet::from(["umbel-testkit-pg".into()])
    );

    // A dependency's own dev-dependencies are never built into this crate.
    let their_dev = invented_metadata(&[(ROOT, "serde", "normal"), ("serde", "umbel-sdk", "dev")]);
    assert!(
        umbel_crates_in_closure(&their_dev, ROOT)
            .unwrap()
            .is_empty()
    );

    let clean = invented_metadata(&[(ROOT, "serde", "normal"), (ROOT, "umbelliferae", "normal")]);
    assert!(umbel_crates_in_closure(&clean, ROOT).unwrap().is_empty());
}
