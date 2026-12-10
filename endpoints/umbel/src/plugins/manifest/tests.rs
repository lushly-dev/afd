use super::*;

const MINIMAL: &str = r#"
manifest_version = 9
protocol = 1
[plugin]
id = "hello"
title = "Hello"
version = "0.1.0"
description = "One command."
kind = "compiled"
domains = ["hello"]
"#;

#[test]
fn the_minimal_manifest_parses() {
    let manifest = Manifest::parse(MINIMAL, "umbel-plugin.toml").unwrap();
    assert_eq!(manifest.plugin.id, "hello");
    assert_eq!(manifest.plugin.kind, PluginKind::Compiled);
    assert!(manifest.commands.is_empty());
}

#[test]
fn effects_follow_the_catalog() {
    let table: Table = "e = [\"inspect\", \"external\"]".parse().unwrap();
    let tbl = Tbl::root(&table, "f", 1);
    assert!(tbl.effects("e", true).is_err());
    let table: Table = "e = [\"external\", \"plugin-state\"]".parse().unwrap();
    let tbl = Tbl::root(&table, "f", 1);
    assert_eq!(
        tbl.effects("e", true).unwrap().unwrap(),
        [Effect::External, Effect::PluginState]
    );
}

#[test]
fn input_schemas_pass_the_afd_checker() {
    assert!(check_input_schema(&serde_json::json!({"type": "object", "properties": {}})).is_ok());
    assert!(check_input_schema(&serde_json::json!({"type": "string"})).is_err());
    let with_unsupported = serde_json::json!({
        "type": "object",
        "properties": { "a": { "type": "array", "uniqueItems": true } }
    });
    assert!(check_input_schema(&with_unsupported).is_err());
}
