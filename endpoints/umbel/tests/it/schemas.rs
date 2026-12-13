//! The versioned schema files under `schemas/` (phase 0 specification sections 7 and 10; phase 1
//! sections 2, 8.2 and 9.1; phase 2 section 2; phase 3 section 2; phase 4 section 2, in
//! `schemas/phase4.rs`; phase 5 section 2, in `schemas/phase5.rs` and
//! `schemas/phase5_records.rs`; the records host specification sections 2 and 3, whose version 6
//! schemas are held to the host in `manifest_v6.rs` and `config_v6.rs`; phase 1 section 8.7,
//! whose manifest version 7 schema is held to the host in `manifest_v7.rs`; the Ideas host-review
//! specification sections 3 and 6.4, in `schemas/review.rs`, whose configuration version 7 is
//! held to the host in `config_v7.rs`; phase 6 section 2, in `schemas/phase6.rs`, whose
//! configuration version 9 is held to the host in `config_v9.rs`; the auth profiles
//! specification sections 3.1, 5, 6.1 and 6.3, at the end of this file, whose configuration keys
//! are held to the host in `auth_profiles_config.rs`) and the WIT world.
#[path = "../schemas/phase4.rs"]
mod phase4;
#[path = "../schemas/phase5.rs"]
mod phase5;
#[path = "../schemas/phase5_records.rs"]
mod phase5_records;
#[path = "../schemas/phase6.rs"]
mod phase6;
#[path = "../schemas/review.rs"]
mod review;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use jsonschema::{Retrieve, Uri, Validator};
use serde_json::{Value, json};
use umbel::events::Event;
use umbel::plugins::{Manifest, PackManifest};
use umbel::provenance::Envelope;
use umbel::workspace::ConfigFile;

const STEMS: [&str; 73] = [
    "workspace-config.v1",
    "workspace-config.v2",
    "workspace-config.v3",
    "workspace-config.v4",
    "workspace-config.v5",
    "workspace-config.v6",
    "plugin-manifest.v1",
    "plugin-manifest.v2",
    "plugin-manifest.v3",
    "plugin-manifest.v4",
    "plugin-manifest.v5",
    "plugin-manifest.v6",
    "pack-manifest.v1",
    "principal.v0",
    "provenance-envelope.v0",
    "provenance-envelope.v1",
    "provenance-envelope.v2",
    "event.v0",
    "event.v1",
    "event.v2",
    "memory-record.v1",
    "capture.v1",
    "context-bundle.v1",
    "cursor.v0",
    "cursor-file.v0",
    "document.v1",
    "locator.v1",
    "proposal.v1",
    "proposal.v2",
    "curator-record.v1",
    "curator-report.v1",
    "eval-queries.v1",
    "eval-report.v1",
    "record-probes.v1",
    "record-eval-report.v1",
    "principal.v1",
    "provenance-envelope.v3",
    "event.v3",
    "event.v4",
    "event.v5",
    "memory-record.v2",
    "memory-record.v3",
    "proposal.v3",
    "cursor.v1",
    "locator.v2",
    "task-record.v1",
    "task-record.v2",
    "usage-event.v1",
    "person-decision.v1",
    "protected-resource.v1",
    "event-view.v1",
    "workspace-config.v7",
    "workspace-config.v8",
    "person-decision.v2",
    "provenance-envelope.v4",
    "provenance-envelope.v5",
    "plugin-manifest.v7",
    "store-backup.v1",
    "workspace-backup.v1",
    "workspace-config.v9",
    "space-archive.v1",
    "archive-item.v1",
    "store-move.v1",
    "certification.v1",
    "plugin-manifest.v8",
    "proposal.v4",
    "proposal.v5",
    "workspace-config.v10",
    "plugin-manifest.v9",
    "principal.v2",
    "cursor.v2",
    "cursor-file.v1",
    "locator.v3",
];

fn schemas_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("schemas")
}

fn read(path: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap())
        .unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn schema(stem: &str) -> Value {
    read(&schemas_dir().join(format!("{stem}.json")))
}

/// Resolves a `$ref` to a sibling schema from the files, never from the network.
struct Siblings(BTreeMap<String, Value>);

impl Retrieve for Siblings {
    fn retrieve(
        &self,
        uri: &Uri<String>,
    ) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
        self.0
            .get(uri.as_str())
            .cloned()
            .ok_or_else(|| format!("no schema file has the id {}", uri.as_str()).into())
    }
}

pub(crate) fn validator(stem: &str) -> Validator {
    let siblings = STEMS
        .iter()
        .map(|stem| {
            let value = schema(stem);
            (value["$id"].as_str().unwrap().to_owned(), value)
        })
        .collect();
    jsonschema::options()
        .with_retriever(Siblings(siblings))
        .build(&schema(stem))
        .unwrap_or_else(|e| panic!("{stem}: {e}"))
}

/// Every example of `stem`: `<stem>.json` and `<stem>.<case>.json`.
fn examples(stem: &str) -> Vec<(String, Value)> {
    let mut found = Vec::new();
    for entry in fs::read_dir(schemas_dir().join("examples"))
        .unwrap()
        .flatten()
    {
        let name = entry.file_name().to_string_lossy().into_owned();
        let case = name.strip_suffix(".json").unwrap();
        if case == stem
            || case
                .strip_prefix(stem)
                .is_some_and(|rest| rest.starts_with('.'))
        {
            found.push((name, read(&entry.path())));
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0));
    found
}

#[test]
fn each_schema_file_is_valid_json_schema_2020_12() {
    for stem in STEMS {
        let value = schema(stem);
        assert_eq!(
            value["$schema"], "https://json-schema.org/draft/2020-12/schema",
            "{stem}"
        );
        jsonschema::meta::validate(&value).unwrap_or_else(|e| panic!("{stem}: {e}"));
    }
}

#[test]
fn schemas_are_closed() {
    for stem in STEMS.iter().filter(|stem| !stem.starts_with("cursor.")) {
        let value = schema(stem);
        assert_eq!(value["additionalProperties"], false, "{stem}");
    }
}

#[test]
fn every_example_validates_against_its_schema() {
    for stem in STEMS {
        let validator = validator(stem);
        let found = examples(stem);
        assert!(!found.is_empty(), "{stem} has no example");
        for (name, example) in found {
            if let Err(error) = validator.validate(&example) {
                panic!("{name}: {error}");
            }
        }
    }
}

#[test]
fn every_example_file_belongs_to_a_schema() {
    let known: usize = STEMS.iter().map(|stem| examples(stem).len()).sum();
    let files = fs::read_dir(schemas_dir().join("examples"))
        .unwrap()
        .count();
    assert_eq!(known, files, "an example file matches no schema stem");
}

#[test]
fn version_0_schemas_refuse_each_reserved_field() {
    let cases: [(&str, &[&str]); 2] = [
        (
            "principal.v0",
            &[
                "credentials",
                "delegationChain",
                "tokenBinding",
                "humanPresent",
                "policyDecision",
                "policyVersion",
                "scopes",
                "spaces",
                "tenant",
            ],
        ),
        (
            "provenance-envelope.v0",
            &[
                "sources",
                "generated",
                "contentHash",
                "derivedFrom",
                "access",
                "sensitivity",
                "redactions",
                "delegationChain",
                "tenant",
            ],
        ),
    ];
    for (stem, reserved) in cases {
        let validator = validator(stem);
        let (_, base) = examples(stem).remove(0);
        assert!(validator.is_valid(&base), "{stem}");
        for field in reserved {
            let mut with = base.clone();
            with[*field] = json!("x");
            assert!(
                !validator.is_valid(&with),
                "{stem} accepted reserved field {field}"
            );
        }
    }
}

#[test]
fn nested_reserved_provenance_fields_are_refused_inside_an_event() {
    let validator = validator("event.v0");
    let (_, mut event) = examples("event.v0").remove(0);
    assert!(validator.is_valid(&event));
    event["provenance"]["contentHash"] = json!("sha256:00");
    assert!(!validator.is_valid(&event));
}

#[test]
fn a_version_5_event_holds_any_principal_version_0_recorded() {
    let v0 = validator("event.v0");
    let v5 = validator("event.v5");
    let (_, mut old) = examples("event.v0").remove(0);
    let (_, mut new) = examples("event.v5").remove(0);
    // Version 0 took any string; the migrator keeps it as written.
    for principal in ["local", "research:ada", "human:ada", " "] {
        old["provenance"]["principal"] = json!(principal);
        new["provenance"]["principal"] = json!(principal);
        assert!(v0.is_valid(&old), "{principal:?} at version 0");
        assert!(v5.is_valid(&new), "{principal:?} at version 5");
    }
}

#[test]
fn the_cursor_pattern_accepts_and_refuses() {
    let validator = validator("cursor.v0");
    for ok in ["v0:main:0", "v0:main:12", "v0:a-b2:100"] {
        assert!(validator.is_valid(&json!(ok)), "{ok}");
    }
    for bad in [
        "v0:main:01",
        "v1:main:3",
        "v0:Main:1",
        "v0:main:",
        "main:1",
        "v0:main:-1",
        "v0:1main:1",
    ] {
        assert!(!validator.is_valid(&json!(bad)), "{bad}");
    }
    assert!(!validator.is_valid(&json!(3)));
}

/// Cursor version 2 (D259) holds both forms under new prefixes, and neither old one.
#[test]
fn the_version_2_cursor_holds_both_forms_and_neither_old_prefix() {
    let cursor = validator("cursor.v2");
    let token = "A".repeat(64);
    for ok in [
        "v2:main:0".to_owned(),
        "v2:a-b2:100".to_owned(),
        format!("v2.{token}"),
    ] {
        assert!(cursor.is_valid(&json!(ok)), "{ok}");
    }
    for bad in [
        "v0:main:0".to_owned(),
        format!("v1.{token}"),
        "v2:main:01".to_owned(),
        "v2.short".to_owned(),
        format!("v2:{token}"),
        format!("v2.main:{token}"),
    ] {
        assert!(!cursor.is_valid(&json!(bad)), "{bad}");
    }
    // A version 1 cursor file holds cursor version 2's plain form; version 0 stays frozen on
    // version 0's plain form (D234). An event view holds the sealed form.
    let (_, mut file) = examples("cursor-file.v1").remove(0);
    assert!(validator("cursor-file.v1").is_valid(&file));
    file["cursor"] = json!(format!("v2.{token}"));
    assert!(!validator("cursor-file.v1").is_valid(&file));
    file["cursor"] = json!("v0:main:40");
    assert!(!validator("cursor-file.v1").is_valid(&file));
    let (_, mut old_file) = examples("cursor-file.v0").remove(0);
    assert!(validator("cursor-file.v0").is_valid(&old_file));
    old_file["cursor"] = json!("v2:main:40");
    assert!(!validator("cursor-file.v0").is_valid(&old_file));
    let (_, mut view) = examples("event-view.v1").remove(0);
    view["cursor"] = json!("v2:main:40");
    assert!(!validator("event-view.v1").is_valid(&view));
}

#[test]
fn the_config_schema_refuses_what_the_host_refuses() {
    let validator = validator("workspace-config.v1");
    let bad = [
        json!({}),
        json!({ "config_version": 2 }),
        json!({ "config_version": 1, "unknown": 1 }),
        json!({ "config_version": 1, "http": { "bind": "0.0.0.0:7410" } }),
        json!({ "config_version": 1, "http": { "path": "/" } }),
        json!({ "config_version": 1, "http": { "path": "/health" } }),
        json!({ "config_version": 1, "http": { "path": "/a/../b" } }),
        json!({ "config_version": 1, "http": { "allowed_hosts": ["*"] } }),
        json!({ "config_version": 1, "http": { "allowed_origins": ["*"] } }),
        json!({ "config_version": 1, "http": { "allowed_origins": ["null"] } }),
        json!({ "config_version": 1, "http": { "max_body_bytes": 10 } }),
        json!({ "config_version": 1, "journal": { "lock_timeout_ms": 99 } }),
        json!({ "config_version": 1, "plugins": { "enabled": ["x"] } }),
        json!({ "config_version": 1, "mcp": { "first_class_tools": [] } }),
        json!({ "config_version": 1, "mcp": { "confirmations": "sometimes" } }),
        json!({ "config_version": 1, "spaces": { "Bad": {} } }),
        json!({ "config_version": 1, "profile": "solo" }),
    ];
    for instance in bad {
        assert!(!validator.is_valid(&instance), "{instance}");
    }
}

#[test]
fn the_config_examples_open_in_the_host_too() {
    let validator = validator("workspace-config.v1");
    for (name, example) in examples("workspace-config.v1") {
        assert!(validator.is_valid(&example), "{name}");
        let table = toml::Value::try_from(&example).unwrap();
        let text = toml::to_string(&table).unwrap();
        ConfigFile::parse_retired(&text)
            .and_then(|file| file.into_config(Path::new("/w/example")))
            .unwrap_or_else(|e| panic!("{name}: {e}"));
    }
}

fn as_toml(example: &Value) -> String {
    toml::to_string(&toml::Value::try_from(example).unwrap()).unwrap()
}

#[test]
fn the_version_2_config_schema_refuses_what_the_host_refuses() {
    let validator = validator("workspace-config.v2");
    let ok = [
        json!({ "config_version": 2 }),
        json!({ "config_version": 2, "plugins": { "enabled": [] } }),
        json!({ "config_version": 2, "plugins": { "enabled": ["hello"], "hello": {} } }),
    ];
    for instance in ok {
        assert!(validator.is_valid(&instance), "{instance}");
    }
    let enabled = |instance: Value| json!({ "config_version": 2, "plugins": { "enabled": ["hello"], "hello": instance } });
    let bad = [
        json!({ "config_version": 1 }),
        json!({ "config_version": 3 }),
        json!({ "config_version": 2, "unknown": 1 }),
        json!({ "config_version": 2, "plugins": { "enabled": "hello" } }),
        json!({ "config_version": 2, "plugins": { "enabled": ["Hello"] } }),
        json!({ "config_version": 2, "plugins": { "enabled": ["a", "a"] } }),
        json!({ "config_version": 2, "plugins": { "enabled": [], "Bad": {} } }),
        json!({ "config_version": 2, "plugins": { "enabled": [], "x": 3 } }),
        enabled(json!({ "bogus": 1 })),
        enabled(json!({ "source": "../x" })),
        enabled(json!({ "source": "/abs" })),
        enabled(json!({ "source": "compiled:Bad" })),
        enabled(json!({ "spaces": [] })),
        enabled(json!({ "spaces": ["Bad"] })),
        enabled(json!({ "deny": ["teleport"] })),
        enabled(json!({ "prefix": "workspace" })),
        enabled(json!({ "prefix": "serve" })),
        enabled(json!({ "url": "http://example.com/mcp" })),
        enabled(json!({ "url": "https://user@example.com/mcp" })),
        enabled(json!({ "bearer_env": "not a name" })),
        enabled(json!({ "limits": { "fuel": 20_000_000_001_u64 } })),
        enabled(json!({ "limits": { "timeout_ms": 60_001 } })),
        enabled(json!({ "limits": { "memory_bytes": 1_073_741_825_u64 } })),
        enabled(json!({ "limits": { "table_elements": 1_000_001 } })),
        enabled(json!({ "limits": { "bogus": 1 } })),
        enabled(json!({ "connect_timeout_ms": 60_001 })),
        enabled(json!({ "timeout_ms": 300_001 })),
        enabled(json!({ "max_result_bytes": 16_777_217 })),
        enabled(json!({ "env": { "A": 1 } })),
        enabled(json!({ "grants": { "http": { "allow": "x" } } })),
        enabled(json!({ "grants": { "http": { "other": [] } } })),
    ];
    for instance in bad {
        assert!(!validator.is_valid(&instance), "{instance}");
    }
    // A host the file schema alone cannot judge but the schema still lets through: `enabled`
    // as a table is refused because `enabled` must be an array.
    assert!(!validator.is_valid(&json!({ "config_version": 2, "plugins": { "enabled": {} } })));
}

#[test]
fn the_version_2_config_examples_open_in_the_host_too() {
    let validator = validator("workspace-config.v2");
    let found = examples("workspace-config.v2");
    assert_eq!(found.len(), 3);
    for (name, example) in found {
        assert!(validator.is_valid(&example), "{name}");
        ConfigFile::parse_retired(&as_toml(&example))
            .and_then(|file| file.into_config(Path::new("/w/example")))
            .unwrap_or_else(|e| panic!("{name}: {e}"));
    }
}

#[test]
fn the_plugin_manifest_examples_are_manifests_to_the_host_too() {
    let validator = validator("plugin-manifest.v1");
    let found = examples("plugin-manifest.v1");
    assert_eq!(
        found.len(),
        5,
        "compiled, component, mounted, http and pack"
    );
    for (name, example) in found {
        assert!(validator.is_valid(&example), "{name}");
        Manifest::parse_retired(&as_toml(&example), &name)
            .unwrap_or_else(|e| panic!("{name}: {e}"));
    }
}

#[test]
fn the_pack_manifest_example_is_a_pack_manifest_to_the_host_too() {
    let validator = validator("pack-manifest.v1");
    let (name, example) = examples("pack-manifest.v1").remove(0);
    assert!(validator.is_valid(&example), "{name}");
    PackManifest::parse(&as_toml(&example), &name).unwrap();
    for bad in [json!({ "pack_version": 2 }), json!({ "extra": 1 })] {
        let mut with = example.clone();
        for (key, value) in bad.as_object().unwrap() {
            with[key] = value.clone();
        }
        assert!(!validator.is_valid(&with), "{with}");
    }
    let mut missing = example;
    missing.as_object_mut().unwrap().remove("title");
    assert!(!validator.is_valid(&missing));
}

#[test]
fn the_plugin_manifest_schema_refuses_what_the_host_refuses() {
    let validator = validator("plugin-manifest.v1");
    let base = read(&schemas_dir().join("examples/plugin-manifest.v1.json"));
    assert!(validator.is_valid(&base));
    let with = |edit: &dyn Fn(&mut Value)| {
        let mut manifest = base.clone();
        edit(&mut manifest);
        manifest
    };
    // Versions, and the reserved top-level keys and grant key.
    assert!(!validator.is_valid(&with(&|m| m["manifest_version"] = json!(2))));
    assert!(!validator.is_valid(&with(&|m| m["protocol"] = json!(2))));
    for reserved in [
        "ui",
        "connectors",
        "backends",
        "dependencies",
        "signature",
        "scopes",
        "on_conflict",
    ] {
        assert!(
            !validator.is_valid(&with(&|m| m[reserved] = json!({}))),
            "{reserved}"
        );
    }
    assert!(!validator.is_valid(&with(&|m| m["grants"][0]["allow"] = json!(["x"]))));
    // Closed objects, and a component world key.
    assert!(!validator.is_valid(&with(&|m| m["plugin"]["bogus"] = json!(1))));
    assert!(!validator.is_valid(&with(&|m| m["commands"][0]["bogus"] = json!(1))));
    assert!(!validator.is_valid(&with(&|m| m["commands"][0]["scopes"] = json!(["x"]))));
    // Names and effects.
    assert!(!validator.is_valid(&with(&|m| m["plugin"]["id"] = json!("Hello"))));
    assert!(!validator.is_valid(&with(&|m| m["plugin"]["version"] = json!("1.0"))));
    assert!(!validator.is_valid(&with(&|m| m["plugin"]["domains"] = json!(["workspace"]))));
    assert!(!validator.is_valid(&with(&|m| m["commands"][0]["name"] = json!("hello"))));
    for effects in [
        json!([]),
        json!(["store-write"]),
        json!(["workspace-write"]),
        json!(["inspect", "external"]),
    ] {
        assert!(
            !validator.is_valid(&with(&|m| m["commands"][0]["effects"] = effects.clone())),
            "{effects}"
        );
    }
    assert!(!validator.is_valid(&with(
        &|m| m["commands"][0]["input_schema"] = json!("../x.json")
    )));
    assert!(!validator.is_valid(&with(
        &|m| m["commands"][0]["input_schema"] = json!("/abs.json")
    )));
    assert!(!validator.is_valid(&with(&|m| m["commands"][0]["input_schema"] = json!("a.txt"))));
    // Kind rules.
    assert!(
        !validator.is_valid(&with(&|m| m["plugin"]["kind"] = json!("component"))),
        "component needs its table"
    );
    assert!(
        !validator.is_valid(&with(&|m| m["component"] = json!({ "path": "a.wasm" }))),
        "a compiled plugin has no component"
    );
    assert!(!validator.is_valid(&with(
        &|m| m["mount"] = json!({ "prefix": "hello", "transport": "stdio", "command": ["x"] })
    )));
    assert!(
        !validator.is_valid(&with(&|m| m["plugin"]
            .as_object_mut()
            .unwrap()
            .remove("domains")
            .map(|_| ())
            .unwrap_or(()))),
        "domains are required"
    );
}

#[test]
fn the_plugin_manifest_schema_knows_the_other_kinds() {
    let validator = validator("plugin-manifest.v1");
    let get = |stem: &str| {
        examples("plugin-manifest.v1")
            .into_iter()
            .find(|(name, _)| name.contains(stem))
            .unwrap()
            .1
    };
    let component = get("component");
    let mut wrong = component.clone();
    wrong["component"]["world"] = json!("umbel:plugin/plugin@1.0.0");
    assert!(!validator.is_valid(&wrong), "no world key");
    let mut wrong = component.clone();
    wrong["component"]["path"] = json!("hello.bin");
    assert!(!validator.is_valid(&wrong));

    let mounted = get("mounted");
    for (key, value) in [("url", json!("http://x/mcp")), ("bearer_env", json!("T"))] {
        let mut wrong = mounted.clone();
        wrong["mount"][key] = value;
        assert!(!validator.is_valid(&wrong), "{key} is the deployer's");
    }
    let mut wrong = mounted.clone();
    wrong["grants"] = json!([{ "name": "log", "reason": "x" }]);
    assert!(
        !validator.is_valid(&wrong),
        "a mounted plugin has no grants"
    );
    let mut wrong = mounted.clone();
    wrong["commands"] = json!([]);
    assert!(
        !validator.is_valid(&wrong),
        "mounted commands come from tools/list"
    );
    let mut wrong = mounted.clone();
    wrong["mount"]["bearer"] = json!("required");
    assert!(!validator.is_valid(&wrong), "bearer is an http key");

    let http = get("http");
    let mut wrong = http.clone();
    wrong["mount"]["command"] = json!(["x"]);
    assert!(!validator.is_valid(&wrong), "command is a stdio key");

    let pack = get("pack");
    let mut wrong = pack.clone();
    wrong["plugin"]["domains"] = json!(["style"]);
    assert!(!validator.is_valid(&wrong), "a pack plugin has no domains");
    let mut wrong = pack.clone();
    wrong["contexts"] = json!([]);
    assert!(!validator.is_valid(&wrong), "a pack plugin has no contexts");
}

#[test]
fn defs_holds_every_top_level_property_for_loam_to_reference() {
    let schema = schema("plugin-manifest.v1");
    let properties = schema["properties"].as_object().unwrap();
    for (name, property) in properties {
        assert_eq!(
            property["$ref"],
            format!("#/$defs/{name}"),
            "{name} is not defined under $defs by its own name"
        );
        assert!(schema["$defs"].get(name).is_some(), "{name}");
    }
    // Loam adds `ui` in its own schema; this one keeps it out.
    assert!(!properties.contains_key("ui"));
}

#[test]
fn the_wit_world_is_the_files_the_specification_prints() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let wit = fs::read_to_string(root.join("sdk/wit/umbel-plugin-1.0.0/world.wit")).unwrap();
    assert!(wit.starts_with("package umbel:plugin@1.0.0;"));
    // World 1.0.0 is frozen: its file never changes (the world 1.1.0 specification, D190).
    use sha2::Digest as _;
    let digest: String = sha2::Sha256::digest(wit.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(
        digest,
        "435927e9891d5ed39dc481f4b7b49ae708856bf53af564522ffb5f7cf756f32b"
    );
    for needed in [
        "interface types",
        "interface config",
        "interface log",
        "interface packs",
        "interface events",
        "interface clock",
        "interface random",
        "interface command",
        "world plugin",
        "export command;",
    ] {
        assert!(wit.contains(needed), "{needed}");
    }
    // The specification prints the file; they must not drift apart.
    let spec = fs::read_to_string(root.join("docs/phases/1-plugin-contract/spec.md")).unwrap();
    let start = spec.find("```wit\n").unwrap() + "```wit\n".len();
    let end = start + spec[start..].find("```").unwrap();
    assert_eq!(&spec[start..end], wit);
}

#[test]
fn wit_world_1_1_0_is_the_file_its_specification_prints() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let wit = fs::read_to_string(root.join("sdk/wit/umbel-plugin-1.1.0/world.wit")).unwrap();
    assert!(wit.starts_with("package umbel:plugin@1.1.0;"));
    assert_eq!(umbel::WIT_WORLD, "umbel:plugin/plugin@1.1.0");
    for needed in [
        "interface call",
        "output-budget: func() -> option<u64>;",
        "conflict(option<string>),",
        "busy(string),",
        "corrupt(string),",
        "io(string),",
        "import call;",
        "export command;",
    ] {
        assert!(wit.contains(needed), "{needed}");
    }
    let spec =
        fs::read_to_string(root.join("docs/phases/1-plugin-contract/world-1.1.spec.md")).unwrap();
    let start = spec.find("```wit\n").unwrap() + "```wit\n".len();
    let end = start + spec[start..].find("```").unwrap();
    assert_eq!(&spec[start..end], wit);
}

// ── Phase 2 (section 2) ────────────────────────────────────────────────────────────────────────

fn example(stem: &str, case: &str) -> Value {
    let name = if case.is_empty() {
        format!("{stem}.json")
    } else {
        format!("{stem}.{case}.json")
    };
    read(&schemas_dir().join("examples").join(name))
}

/// `instance` with `edit` applied.
fn edited(instance: &Value, edit: impl FnOnce(&mut Value)) -> Value {
    let mut copy = instance.clone();
    edit(&mut copy);
    copy
}

fn assert_refuses(validator: &Validator, label: &str, instances: &[Value]) {
    for instance in instances {
        assert!(!validator.is_valid(instance), "{label} accepted {instance}");
    }
}

#[test]
fn the_version_3_config_schema_refuses_what_the_host_refuses() {
    let validator = validator("workspace-config.v3");
    let space = |body: Value| json!({ "config_version": 3, "spaces": { "main": body } });
    let collection = |body: Value| space(json!({ "collections": { "handbook": body } }));
    let granting = |grants: Value| json!({ "config_version": 3, "spaces": { "main": {}, "beta": {} }, "plugins": { "enabled": ["x"], "x": { "grants": grants } } });
    let ok = [
        json!({ "config_version": 3 }),
        space(json!({ "readers": ["*"] })),
        space(json!({ "readers": ["human:ada", "group:platform", "agent:a:b"] })),
        collection(json!({ "root": "spaces/main/handbook" })),
        collection(json!({ "root": "a", "max_file_bytes": 16_777_216 })),
        json!({ "config_version": 3, "access": { "groups": { "x": { "members": ["*", "agent:ci"] } } } }),
        json!({ "config_version": 3, "store": { "lock_timeout_ms": 100 } }),
        space(json!({ "backend": "embedded" })),
        granting(json!({ "documents_write": { "allow": ["main/handbook", "beta/*"] } })),
        granting(json!({ "content_write": { "allow": ["main/*"] } })),
        granting(json!({ "records_write": { "allow": ["main", "*"] } })),
        granting(
            json!({ "index_write": { "allow": ["main"] }, "graph_write": { "allow": ["*"] } }),
        ),
        json!({ "config_version": 3, "plugins": { "enabled": ["x"], "x": { "deny": ["content_write", "graph_write", "records"] } } }),
    ];
    for instance in ok {
        assert!(validator.is_valid(&instance), "{instance}");
    }
    let bad = [
        json!({ "config_version": 2 }),
        json!({ "config_version": 4 }),
        // An allow list: only the five write grants take one, each with at least one entry of
        // its form (collection-level or space-level), once.
        granting(json!({ "documents": { "allow": ["main"] } })),
        granting(json!({ "http": { "allow": ["example.com"] } })),
        granting(json!({ "documents_write": {} })),
        granting(json!({ "documents_write": { "allow": [] } })),
        granting(json!({ "documents_write": { "allow": ["main"] } })),
        granting(json!({ "documents_write": { "allow": ["*"] } })),
        granting(json!({ "documents_write": { "allow": ["main/handbook", "main/handbook"] } })),
        granting(json!({ "documents_write": { "allow": "main/*" } })),
        granting(json!({ "documents_write": { "allow": ["main/*"], "other": [] } })),
        granting(json!({ "content_write": { "allow": ["Main/*"] } })),
        granting(json!({ "records_write": { "allow": ["main/notes"] } })),
        granting(json!({ "index_write": { "allow": [] } })),
        granting(json!({ "graph_write": { "allow": [1] } })),
        json!({ "config_version": 3, "unknown": 1 }),
        space(json!({ "content_roots": ["notes"] })),
        space(json!({ "readers": [] })),
        space(json!({ "readers": ["ada"] })),
        space(json!({ "readers": ["space"] })),
        space(json!({ "readers": ["group:Bad"] })),
        space(json!({ "bogus": 1 })),
        space(json!({ "collections": { "Bad": { "root": "a" } } })),
        collection(json!({})),
        collection(json!({ "root": "/abs" })),
        collection(json!({ "root": "../x" })),
        collection(json!({ "root": "a/../b" })),
        collection(json!({ "root": "a\\b" })),
        collection(json!({ "root": "a", "kind": "pdf" })),
        collection(json!({ "root": "a", "include": [""] })),
        collection(json!({ "root": "a", "access": [] })),
        collection(json!({ "root": "a", "access": ["everyone"] })),
        collection(json!({ "root": "a", "access": ["principal:robot:x"] })),
        collection(json!({ "root": "a", "sensitivity": "secret" })),
        collection(json!({ "root": "a", "default_type": "" })),
        collection(json!({ "root": "a", "strict": "yes" })),
        collection(json!({ "root": "a", "max_file_bytes": 0 })),
        collection(json!({ "root": "a", "max_file_bytes": 16_777_217 })),
        collection(json!({ "root": "a", "bogus": 1 })),
        json!({ "config_version": 3, "access": { "bogus": 1 } }),
        json!({ "config_version": 3, "access": { "groups": { "Bad": { "members": [] } } } }),
        json!({ "config_version": 3, "access": { "groups": { "x": {} } } }),
        json!({ "config_version": 3, "access": { "groups": { "x": { "members": ["group:y"] } } } }),
        json!({ "config_version": 3, "access": { "groups": { "x": { "members": ["ada"] } } } }),
        json!({ "config_version": 3, "store": { "lock_timeout_ms": 99 } }),
        json!({ "config_version": 3, "store": { "lock_timeout_ms": 600_001 } }),
        json!({ "config_version": 3, "store": { "bogus": 1 } }),
        json!({ "config_version": 3, "profile": "org" }),
        json!({ "config_version": 3, "plugins": { "enabled": ["x"], "x": { "prefix": "store" } } }),
    ];
    assert_refuses(&validator, "workspace-config.v3", &bad);
}

#[test]
fn the_version_3_config_examples_open_in_the_host_too() {
    let validator = validator("workspace-config.v3");
    let found = examples("workspace-config.v3");
    assert_eq!(found.len(), 3, "minimal, full and reserved");
    for (name, example) in found {
        assert!(validator.is_valid(&example), "{name}");
        ConfigFile::parse_retired(&as_toml(&example))
            .and_then(|file| file.into_config(Path::new("/w/example")))
            .unwrap_or_else(|e| panic!("{name}: {e}"));
    }
    // The older schemas still describe the older files and refuse version 3's keys.
    let v2 = validator_for_config_v2();
    assert!(!v2.is_valid(&example("workspace-config.v3", "full")));
}

fn validator_for_config_v2() -> Validator {
    validator("workspace-config.v2")
}

#[test]
fn the_version_2_manifest_schema_refuses_what_the_host_refuses() {
    let validator = validator("plugin-manifest.v2");
    let base = example("plugin-manifest.v2", "");
    assert!(validator.is_valid(&base));
    let with = |edit: &dyn Fn(&mut Value)| edited(&base, |m| edit(m));
    assert_refuses(
        &validator,
        "plugin-manifest.v2",
        &[
            with(&|m| m["manifest_version"] = json!(1)),
            with(&|m| m["manifest_version"] = json!(3)),
            with(&|m| m["protocol"] = json!(2)),
            with(&|m| m["commands"][0]["effects"] = json!(["inspect", "store-write"])),
            with(&|m| m["commands"][0]["effects"] = json!(["destroy"])),
            // The grants the effects need.
            with(&|m| m["grants"] = json!([{ "name": "documents", "reason": "x" }])),
            with(&|m| m["grants"] = json!([{ "name": "clock", "reason": "x" }])),
            with(&|m| m["grants"] = json!([{ "name": "documents_write", "reason": "x" }])),
            // output_budget.
            with(&|m| m["commands"][0]["output_budget"] = json!({ "default_bytes": 1 })),
            with(&|m| {
                m["commands"][0]["output_budget"] = json!({ "default_bytes": 0, "max_bytes": 1 })
            }),
            with(&|m| {
                m["commands"][0]["output_budget"] =
                    json!({ "default_bytes": 1, "max_bytes": 2, "x": 1 })
            }),
            // confirm.
            with(&|m| m["commands"][1]["confirm"] = json!("always")),
            with(&|m| {
                m["commands"][1]
                    .as_object_mut()
                    .unwrap()
                    .remove("confirm_prompt");
            }),
            with(&|m| m["commands"][1]["expose"]["mcp"] = json!(true)),
            with(&|m| m["commands"][1]["expose"]["agent"] = json!(true)),
            with(&|m| m["commands"][1]["expose"]["cli"] = json!(false)),
            with(&|m| {
                m["commands"][1].as_object_mut().unwrap().remove("expose");
            }),
            // A host domain.
            with(&|m| m["plugin"]["domains"] = json!(["store"])),
        ],
    );
    // A component plugin may declare an output budget (D191); the host checks at load that its
    // component exports world 1.1.0, which no schema can see.
    let mut component = example("plugin-manifest.v1", "component");
    component["manifest_version"] = json!(2);
    assert!(validator.is_valid(&component));
    component["commands"][0]["output_budget"] = json!({ "default_bytes": 1, "max_bytes": 2 });
    assert!(validator.is_valid(&component));
    // A mounted tool holds no grants, so neither new effect fits it.
    let mut mounted = example("plugin-manifest.v1", "mounted");
    mounted["manifest_version"] = json!(2);
    assert!(validator.is_valid(&mounted));
    mounted["mount"]["tools"] = json!([{ "tool": "a", "effects": ["store-write"] }]);
    assert!(!validator.is_valid(&mounted));
    // Version 1 files stay version 1: the version 1 schema refuses what version 2 adds.
    let v1 = self::validator("plugin-manifest.v1");
    assert!(!v1.is_valid(&base));
    assert!(v1.is_valid(&example("plugin-manifest.v1", "")));
}

#[test]
fn the_version_2_manifest_examples_are_manifests_to_the_host_too() {
    let validator = validator("plugin-manifest.v2");
    let found = examples("plugin-manifest.v2");
    assert_eq!(
        found.len(),
        2,
        "a compiled plugin that writes, and a component"
    );
    for (name, example) in found {
        assert!(validator.is_valid(&example), "{name}");
        let manifest = Manifest::parse_retired(&as_toml(&example), &name)
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(manifest.manifest_version, 2, "{name}");
    }
    let manifest =
        Manifest::parse_retired(&as_toml(&example("plugin-manifest.v2", "")), "x").unwrap();
    assert!(manifest.commands.iter().any(|c| c.require_human));
    assert!(manifest.commands.iter().any(|c| c.output_budget.is_some()));
}

#[test]
fn version_1_provenance_refuses_the_still_reserved_fields_and_needs_every_field() {
    let validator = validator("provenance-envelope.v1");
    let base = example("provenance-envelope.v1", "");
    assert!(validator.is_valid(&base));
    for field in ["redactions", "delegationChain", "tenant", "bogus"] {
        assert!(
            !validator.is_valid(&edited(&base, |e| e[field] = json!("x"))),
            "version 1 accepted {field}"
        );
    }
    for field in base.as_object().unwrap().keys() {
        assert!(
            !validator.is_valid(&edited(&base, |e| {
                e.as_object_mut().unwrap().remove(field);
            })),
            "version 1 accepted a missing {field}"
        );
    }
    assert_refuses(
        &validator,
        "provenance-envelope.v1",
        &[
            edited(&base, |e| e["version"] = json!(0)),
            edited(&base, |e| e["access"] = json!([])),
            edited(&base, |e| e["access"] = json!(["everyone"])),
            edited(&base, |e| e["access"] = json!(["space", "space"])),
            edited(&base, |e| e["sensitivity"] = json!("secret")),
            edited(&base, |e| e["sensitivity"] = json!(null)),
            edited(&base, |e| e["contentHash"] = json!("sha256:00")),
            edited(&base, |e| e["contentHash"] = json!("md5:abc")),
            edited(&base, |e| e["principal"] = json!("ada")),
            edited(&base, |e| e["principal"] = json!("robot:x")),
            edited(&base, |e| e["plugin"] = json!("Bad")),
            edited(&base, |e| {
                e["sources"] = json!([{ "title": "no resource" }])
            }),
            edited(&base, |e| {
                e["sources"] = json!([{ "resource": "/a", "url": "https://x" }])
            }),
            edited(&base, |e| {
                e["generated"] = json!({ "by": "human:ada", "at": "2026-10-30T09:00:00" })
            }),
            edited(&base, |e| e["generated"] = json!({ "by": "human:ada" })),
            edited(&base, |e| {
                e["derivedFrom"] = json!([{ "kind": "proposal", "id": "p-1" }])
            }),
            edited(&base, |e| e["confidence"] = json!(1.5)),
        ],
    );
    let many: Vec<Value> = (0..65)
        .map(|n| json!({ "resource": format!("/{n}") }))
        .collect();
    assert!(!validator.is_valid(&edited(&base, |e| e["sources"] = Value::Array(many))));
    // Every access token form is accepted.
    for tokens in [
        json!(["space"]),
        json!(["group:platform"]),
        json!(["principal:human:ada", "principal:agent:a:b"]),
    ] {
        assert!(
            validator.is_valid(&edited(&base, |e| e["access"] = tokens.clone())),
            "{tokens}"
        );
    }
    // The other examples: an agent's, and the bare one.
    for case in ["agent", "unspecified"] {
        assert!(
            validator.is_valid(&example("provenance-envelope.v1", case)),
            "{case}"
        );
    }
}

#[test]
fn version_0_and_version_1_events_sit_side_by_side() {
    let v0 = validator("event.v0");
    let v1 = validator("event.v1");
    for case in ["", "minimal"] {
        let old = example("event.v0", case);
        let new = example("event.v1", case);
        assert!(v0.is_valid(&old) && !v1.is_valid(&old), "event v0 {case}");
        assert!(v1.is_valid(&new) && !v0.is_valid(&new), "event v1 {case}");
    }
    let new = example("event.v1", "");
    assert_refuses(
        &v1,
        "event.v1",
        &[
            // A version 1 event carries an envelope version 1, and the reverse is refused.
            edited(&new, |e| {
                e["provenance"] = example("provenance-envelope.v0", "")
            }),
            edited(&new, |e| e["provenance"]["tenant"] = json!("t")),
            edited(&new, |e| e["changes"] = json!({ "fromRev": 1, "toRev": 2 })),
            edited(&new, |e| {
                e["changes"] = json!({ "fromRev": 0, "toRev": 2, "count": 1 })
            }),
            edited(&new, |e| {
                e["changes"] = json!({ "fromRev": 1, "toRev": 2, "count": 1, "x": 1 })
            }),
        ],
    );
    assert!(v1.is_valid(&edited(&new, |e| {
        e.as_object_mut().unwrap().remove("changes");
    })));
    let old = example("event.v0", "");
    assert!(!v0.is_valid(&edited(&old, |e| e["changes"] =
        json!({ "fromRev": 1, "toRev": 1, "count": 1 }))));
}

#[test]
fn the_host_reads_and_writes_the_examples_it_documents() {
    // Round trip through the host's types and the store's: nothing is added, dropped or renamed.
    for (name, value) in examples("provenance-envelope.v5") {
        let envelope: Envelope = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(envelope.version, 5, "{name}");
        assert_eq!(serde_json::to_value(&envelope).unwrap(), value, "{name}");
        let stored = umbel_store::Envelope::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(&stored).unwrap(), value, "{name}");
    }
    for (name, value) in examples("event.v5") {
        let event: Event = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(event.version, 5, "{name}");
        assert_eq!(serde_json::to_value(&event).unwrap(), value, "{name}");
    }
    let event: Event = serde_json::from_value(example("event.v5", "")).unwrap();
    assert!(event.changes.is_some());
}

#[test]
fn the_host_and_the_store_refuse_every_retired_envelope_and_event_naming_the_migrator() {
    for version in umbel::RETIRED_ENVELOPE_VERSIONS {
        for (name, value) in examples(&format!("provenance-envelope.v{version}")) {
            let host = serde_json::from_value::<Envelope>(value.clone()).unwrap_err();
            assert!(
                host.to_string().contains("umbel workspace migrate"),
                "{name}: {host}"
            );
            let store = umbel_store::Envelope::from_value(value).unwrap_err();
            assert!(
                store.to_string().contains("umbel workspace migrate"),
                "{name}: {store}"
            );
        }
    }
    for version in umbel::RETIRED_EVENT_VERSIONS {
        for (name, value) in examples(&format!("event.v{version}")) {
            assert!(serde_json::from_value::<Event>(value).is_err(), "{name}");
        }
    }
    // A newer version is refused naming an upgrade.
    let newer = set(&example("provenance-envelope.v5", ""), "/version", json!(6));
    let error = umbel_store::Envelope::from_value(newer).unwrap_err();
    assert!(error.to_string().contains("upgrade umbel"), "{error}");
}

#[test]
fn the_document_locator_and_proposal_schemas_refuse_what_the_specification_refuses() {
    let document = validator("document.v1");
    let base = example("document.v1", "");
    assert!(document.is_valid(&base));
    assert!(document.is_valid(&example("document.v1", "code")));
    for field in base.as_object().unwrap().keys() {
        let required = document.is_valid(&edited(&base, |d| {
            d.as_object_mut().unwrap().remove(field);
        }));
        assert!(!required, "document.v1 accepted a missing {field}");
    }
    assert_refuses(
        &document,
        "document.v1",
        &[
            edited(&base, |d| d["version"] = json!(2)),
            edited(&base, |d| d["id"] = json!("no-slash")),
            edited(&base, |d| d["status"] = json!("archived")),
            edited(&base, |d| d["verification"]["tier"] = json!("admin")),
            edited(&base, |d| {
                d["verification"]["last"] = json!({ "by": "human:ada" })
            }),
            edited(&base, |d| d["flags"] = json!(["spooky"])),
            edited(&base, |d| {
                d["flags"] = json!(["hidden-text", "hidden-text"])
            }),
            edited(&base, |d| d["access"] = json!([])),
            edited(&base, |d| d["envelope"]["version"] = json!(0)),
            edited(&base, |d| d["bogus"] = json!(1)),
            edited(&base, |d| d["size"] = json!(-1)),
        ],
    );

    let locator = validator("locator.v1");
    let base = example("locator.v1", "");
    assert!(locator.is_valid(&base));
    assert_refuses(
        &locator,
        "locator.v1",
        &[
            edited(&base, |l| l["version"] = json!(2)),
            edited(&base, |l| l["lines"] = json!({ "start": 0, "end": 3 })),
            edited(&base, |l| l["lines"] = json!({ "start": 1 })),
            edited(&base, |l| l["indexVersion"] = json!("main@1842")),
            edited(&base, |l| l["indexVersion"] = json!("1842/1")),
            edited(&base, |l| l["contentHash"] = json!("9f2c")),
            edited(&base, |l| {
                l.as_object_mut().unwrap().remove("headingPath");
            }),
            edited(&base, |l| l["bogus"] = json!(1)),
        ],
    );
    // Version 3 (D259) holds both forms of indexVersion, as versions 1 and 2 did, and only 3.
    let locator = validator("locator.v3");
    let plain = example("locator.v3", "");
    let sealed = example("locator.v3", "sealed");
    assert!(locator.is_valid(&plain) && locator.is_valid(&sealed));
    assert_refuses(
        &locator,
        "locator.v3",
        &[
            edited(&plain, |l| l["version"] = json!(1)),
            edited(&sealed, |l| l["version"] = json!(2)),
            edited(&plain, |l| l["indexVersion"] = json!("main@r1.short/1")),
            edited(&plain, |l| l["indexVersion"] = json!("main@1842")),
            edited(&plain, |l| l["bogus"] = json!(1)),
        ],
    );

    let proposal = validator("proposal.v1");
    let base = example("proposal.v1", "");
    assert!(proposal.is_valid(&base));
    assert!(proposal.is_valid(&example("proposal.v1", "applied")));
    for field in base.as_object().unwrap().keys() {
        assert!(
            !proposal.is_valid(&edited(&base, |p| {
                p.as_object_mut().unwrap().remove(field);
            })),
            "proposal.v1 accepted a missing {field}"
        );
    }
    let evidence: Vec<Value> = (0..33)
        .map(|n| json!({ "kind": "text", "ref": format!("e{n}") }))
        .collect();
    assert_refuses(
        &proposal,
        "proposal.v1",
        &[
            edited(&base, |p| p["id"] = json!("p-xyz")),
            edited(&base, |p| p["state"] = json!("merged")),
            edited(&base, |p| p["change"]["op"] = json!("delete")),
            // create has no base hash, every other op has one, and update/create carry content.
            edited(&base, |p| p["change"]["baseHash"] = json!(null)),
            edited(&base, |p| {
                p["change"].as_object_mut().unwrap().remove("content");
            }),
            edited(&base, |p| p["rationale"] = json!("")),
            edited(&base, |p| p["rationale"] = json!("x".repeat(4001))),
            edited(&base, |p| p["evidence"] = json!([])),
            edited(&base, |p| p["evidence"] = Value::Array(evidence.clone())),
            edited(&base, |p| p["evidence"][0]["kind"] = json!("rumour")),
            edited(&base, |p| {
                p["evidence"][0]["excerpt"] = json!("x".repeat(1001))
            }),
            edited(&base, |p| p["policy"]["rule"] = json!("curator")),
            edited(&base, |p| p["exception"] = json!("override")),
            edited(&base, |p| p["confidence"] = json!(2)),
            edited(&base, |p| p["proposer"]["principal"] = json!("ada")),
            edited(&base, |p| {
                p["decision"] = json!({ "by": { "kind": "human" } })
            }),
            edited(&base, |p| p["result"] = json!({ "rev": 1 })),
            edited(&base, |p| p["provenance"]["version"] = json!(0)),
        ],
    );
    let create = example("proposal.v1", "applied");
    assert!(
        !proposal.is_valid(&edited(&create, |p| p["change"]["baseHash"] =
            json!("sha256:".to_owned() + &"0".repeat(64))))
    );
}

#[test]
fn the_eval_schemas_refuse_what_the_specification_refuses() {
    let queries = validator("eval-queries.v1");
    let base = example("eval-queries.v1", "");
    assert!(queries.is_valid(&base));
    assert!(queries.is_valid(&example("eval-queries.v1", "unanswerable")));
    for field in base.as_object().unwrap().keys() {
        assert!(
            !queries.is_valid(&edited(&base, |q| {
                q.as_object_mut().unwrap().remove(field);
            })),
            "eval-queries.v1 accepted a missing {field}"
        );
    }
    assert_refuses(
        &queries,
        "eval-queries.v1",
        &[
            edited(&base, |q| q["id"] = json!("q-1")),
            edited(&base, |q| q["kind"] = json!("fuzzy")),
            edited(&base, |q| q["query"] = json!("")),
            edited(&base, |q| q["spaces"] = json!([])),
            edited(&base, |q| q["spaces"] = json!(["alpha", "alpha"])),
            edited(&base, |q| q["principal"] = json!("eval-reader")),
            edited(&base, |q| q["filters"] = json!({ "bogus": 1 })),
            edited(&base, |q| q["qrels"] = json!({ "no-space-prefix": 2 })),
            edited(&base, |q| q["qrels"] = json!({ "alpha:handbook/x": 3 })),
            edited(&base, |q| q["qrels"] = json!({ "alpha:handbook/x": 0 })),
            // Unanswerable means no qrels, and only that kind is unanswerable.
            edited(&base, |q| q["unanswerable"] = json!(true)),
            edited(&base, |q| {
                q["kind"] = json!("unanswerable");
                q["unanswerable"] = json!(true);
            }),
            edited(&base, |q| q["kind"] = json!("unanswerable")),
        ],
    );

    let report = validator("eval-report.v1");
    let base = example("eval-report.v1", "");
    assert!(report.is_valid(&base));
    for field in base.as_object().unwrap().keys() {
        assert!(
            !report.is_valid(&edited(&base, |r| {
                r.as_object_mut().unwrap().remove(field);
            })),
            "eval-report.v1 accepted a missing {field}"
        );
    }
    assert_refuses(
        &report,
        "eval-report.v1",
        &[
            edited(&base, |r| r["k"] = json!(0)),
            edited(&base, |r| r["leaks"] = json!(-1)),
            edited(&base, |r| r["metrics"]["overall"] = json!({})),
            edited(&base, |r| {
                r["metrics"]["overall"]["on"]["recall"] = json!(1.2)
            }),
            edited(&base, |r| {
                r["metrics"]["byKind"] = json!({ "permission": {} })
            }),
            edited(&base, |r| r["unanswerable"]["emptyRate"] = json!(2)),
            edited(&base, |r| r["results"][0]["kind"] = json!("fuzzy")),
            edited(&base, |r| r["results"][0]["runs"] = json!({ "both": [] })),
            edited(&base, |r| {
                r["results"][0]["runs"]["on"][0] = json!({ "space": "alpha" })
            }),
            edited(&base, |r| r["corpusDigest"] = json!("abc")),
            edited(&base, |r| r["bogus"] = json!(1)),
        ],
    );
}

// ── Phase 3 (section 2) ─────────────────────────────────────────────────────────────────────────

#[test]
fn version_2_provenance_closes_authority_and_shapes_its_new_fields() {
    let validator = validator("provenance-envelope.v2");
    let base = example("provenance-envelope.v2", "");
    assert!(validator.is_valid(&base));
    assert!(validator.is_valid(&example("provenance-envelope.v2", "document")));
    // Every field is present on the wire; the reserved ones stay refused.
    for field in base.as_object().unwrap().keys() {
        assert!(
            !validator.is_valid(&edited(&base, |e| {
                e.as_object_mut().unwrap().remove(field);
            })),
            "version 2 accepted a missing {field}"
        );
    }
    for field in ["delegationChain", "tenant", "bogus"] {
        assert!(
            !validator.is_valid(&edited(&base, |e| e[field] = json!("x"))),
            "version 2 accepted {field}"
        );
    }
    for authority in [
        "person",
        "agent",
        "tool",
        "transcript",
        "import",
        "document",
        "external",
    ] {
        assert!(
            validator.is_valid(&edited(&base, |e| e["authority"] = json!(authority))),
            "{authority}"
        );
    }
    assert!(validator.is_valid(&edited(&base, |e| e["authority"] = Value::Null)));
    assert_refuses(
        &validator,
        "provenance-envelope.v2",
        &[
            edited(&base, |e| e["version"] = json!(1)),
            edited(&base, |e| e["authority"] = json!("handbook")),
            edited(&base, |e| {
                e["redactions"] = json!([{ "kind": "pem", "count": 0 }])
            }),
            edited(&base, |e| e["redactions"] = json!([{ "kind": "pem" }])),
            edited(&base, |e| {
                e["redactions"] = json!([{ "kind": "pem", "count": 1, "text": "secret" }])
            }),
            edited(&base, |e| e["constraints"] = json!(["x".repeat(201)])),
            edited(&base, |e| e["constraints"] = json!(vec!["c"; 17])),
            edited(&base, |e| e["confirmation"] = json!({ "by": "human:ada" })),
            edited(&base, |e| {
                e["confirmation"]["priorAuthority"] = json!("handbook")
            }),
            edited(&base, |e| e["confirmation"]["by"] = json!("ada")),
        ],
    );
    let many: Vec<Value> = (0..33)
        .map(|n| json!({ "kind": format!("k{n:02}"), "count": 1 }))
        .collect();
    assert!(!validator.is_valid(&edited(&base, |e| e["redactions"] = Value::Array(many))));
    // Version 1 refuses what version 2 adds, and version 2 refuses version 1's open authority.
    let v1 = self::validator("provenance-envelope.v1");
    assert!(!v1.is_valid(&base));
    assert!(!validator.is_valid(&example("provenance-envelope.v1", "agent")));
}

#[test]
fn events_and_envelopes_of_versions_0_1_and_2_sit_side_by_side() {
    let validators = [
        validator("event.v0"),
        validator("event.v1"),
        validator("event.v2"),
    ];
    let lines = [
        ("v0", example("event.v0", ""), 0),
        ("v1", example("event.v1", ""), 1),
        ("v2", example("event.v2", ""), 2),
        ("v2 document", example("event.v2", "document"), 2),
    ];
    for (label, line, version) in &lines {
        for (index, validator) in validators.iter().enumerate() {
            assert_eq!(
                validator.is_valid(line),
                index == *version,
                "{label} against event.v{index}"
            );
        }
    }
    let envelopes = [
        validator("provenance-envelope.v0"),
        validator("provenance-envelope.v1"),
        validator("provenance-envelope.v2"),
    ];
    for (version, stem) in [
        "provenance-envelope.v0",
        "provenance-envelope.v1",
        "provenance-envelope.v2",
    ]
    .iter()
    .enumerate()
    {
        for (name, envelope) in examples(stem) {
            for (index, validator) in envelopes.iter().enumerate() {
                assert_eq!(
                    validator.is_valid(&envelope),
                    index == version,
                    "{name} against envelope v{index}"
                );
            }
        }
    }
    let v2 = &validators[2];
    let new = example("event.v2", "");
    assert_eq!(new["changes"]["store"], "memory");
    assert_refuses(
        v2,
        "event.v2",
        &[
            // A version 2 event carries an envelope version 2.
            edited(&new, |e| {
                e["provenance"] = example("provenance-envelope.v1", "")
            }),
            edited(&new, |e| e["changes"]["store"] = json!("documents")),
            edited(&new, |e| e["provenance"]["tenant"] = json!("t")),
        ],
    );
    // Without `store` the range is the document store's, as in version 1; version 1 has no
    // `store`.
    assert!(v2.is_valid(&edited(&new, |e| {
        e["changes"].as_object_mut().unwrap().remove("store");
    })));
    let old = example("event.v1", "");
    assert!(!validators[1].is_valid(&edited(&old, |e| e["changes"]["store"] = json!("memory"))));
}

#[test]
fn the_memory_record_is_unverified_and_refuses_phase_4_fields() {
    let validator = validator("memory-record.v1");
    let base = example("memory-record.v1", "");
    assert!(validator.is_valid(&base));
    for field in ["promotedTo", "candidate", "settledAt", "score"] {
        assert!(
            !validator.is_valid(&edited(&base, |r| r[field] = json!("x"))),
            "accepted {field}"
        );
    }
    for field in base.as_object().unwrap().keys() {
        assert!(
            !validator.is_valid(&edited(&base, |r| {
                r.as_object_mut().unwrap().remove(field);
            })),
            "accepted a missing {field}"
        );
    }
    assert_refuses(
        &validator,
        "memory-record.v1",
        &[
            edited(&base, |r| r["verification"] = json!("human")),
            edited(&base, |r| r["id"] = json!("mem-123")),
            edited(&base, |r| r["class"] = json!("fact")),
            edited(&base, |r| r["subject"] = json!("two\nlines")),
            edited(&base, |r| r["subject"] = json!("x".repeat(257))),
            edited(&base, |r| r["tags"] = json!(vec!["t"; 33])),
            edited(&base, |r| r["tags"] = json!(["x".repeat(65)])),
            edited(&base, |r| r["access"] = json!([])),
            edited(&base, |r| r["flags"] = json!(["schema-invalid"])),
            edited(&base, |r| r["trust"] = json!("system")),
            edited(&base, |r| r["scope"]["project"] = json!("/Users/ada/afd")),
            edited(&base, |r| r["scope"]["principal"] = json!("ada")),
            edited(&base, |r| r["invalidation"]["reason"] = json!("bored")),
            edited(&base, |r| {
                r["validFrom"] = json!("2026-10-30T09:00:00+01:00")
            }),
            edited(&base, |r| r["contentHash"] = json!("sha256:00")),
            // The memory store refuses a record without an authority.
            edited(&base, |r| r["provenance"]["authority"] = Value::Null),
            edited(&base, |r| {
                r["provenance"] = example("provenance-envelope.v1", "agent")
            }),
        ],
    );
}

#[test]
fn the_capture_contract_refuses_share_and_the_host_filled_identity() {
    let validator = validator("capture.v1");
    let base = example("capture.v1", "");
    assert!(validator.is_valid(&base));
    assert!(validator.is_valid(&example("capture.v1", "minimal")));
    assert_refuses(
        &validator,
        "capture.v1",
        &[
            // Capture is always private, and the host fills the principal and the agent.
            edited(&base, |c| c["share"] = json!("space")),
            edited(&base, |c| c["principal"] = json!("human:ada")),
            edited(&base, |c| {
                c["agent"] = json!({ "kind": "agent", "id": "x" })
            }),
            edited(&base, |c| c["cwd"] = json!("/Users/ada/afd")),
            edited(&base, |c| c["event"] = json!("session-start")),
            edited(&base, |c| c["idempotencyKey"] = json!("k".repeat(257))),
            edited(&base, |c| {
                c["artifacts"][0]["resource"] = json!("/etc/passwd")
            }),
            edited(&base, |c| c["artifacts"][0]["resource"] = json!("C:\\x")),
            edited(&base, |c| c["artifacts"][0]["hash"] = json!("sha256:00")),
            edited(&base, |c| {
                c["episodes"][0]["endedAt"] = json!("2026-11-02T10:00:00Z")
            }),
            edited(&base, |c| {
                c["decisions"][0]["origin"] = json!("document-derived")
            }),
            edited(&base, |c| c["version"] = json!(2)),
        ],
    );
    assert!(
        validator.is_valid(&edited(&base, |c| c["artifacts"][0]["resource"] =
            json!("https://example.com/runbook")))
    );
}

#[test]
fn the_context_bundle_labels_every_item_and_names_omissions_by_rule() {
    let validator = validator("context-bundle.v1");
    let base = example("context-bundle.v1", "");
    assert!(validator.is_valid(&base));
    assert!(validator.is_valid(&example("context-bundle.v1", "empty")));
    // Rendered: each item's text removed, the block in `text`.
    assert!(validator.is_valid(&edited(&base, |b| {
        for section in b["sections"].as_array_mut().unwrap() {
            for item in section["items"].as_array_mut().unwrap() {
                item.as_object_mut().unwrap().remove("text");
            }
        }
        b["text"] = json!("Context from Umbel.");
    })));
    fn memory(b: &mut Value) -> &mut Value {
        &mut b["sections"][1]["items"][0]
    }
    assert_refuses(
        &validator,
        "context-bundle.v1",
        &[
            edited(&base, |b| {
                memory(b).as_object_mut().unwrap().remove("provenance");
            }),
            edited(&base, |b| {
                memory(b).as_object_mut().unwrap().remove("verification");
            }),
            edited(&base, |b| memory(b)["verification"] = json!("human")),
            edited(&base, |b| memory(b)["flags"] = json!(["instruction-like"])),
            edited(&base, |b| memory(b)["score"] = json!(0.5)),
            edited(&base, |b| {
                memory(b)["provenance"]["authority"] = Value::Null
            }),
            edited(&base, |b| {
                b["sections"][0]["items"][0]["provenance"]["authority"] = json!("person")
            }),
            edited(&base, |b| b["sections"][0]["name"] = json!("notes")),
            edited(&base, |b| {
                b["omissions"][0] = json!({ "section": "semantic", "reason": "budget" })
            }),
            edited(
                &base,
                |b| {
                    b["omissions"][1] =
                        json!({ "section": "semantic", "reason": "authority", "id": "main:mem-1" })
                },
            ),
            edited(
                &base,
                |b| {
                    b["omissions"][3] =
                        json!({ "section": "procedural", "reason": "lane-unavailable", "count": 1 })
                },
            ),
            edited(&base, |b| b["state"]["head"] = json!(1)),
            edited(&base, |b| b["digest"] = json!("sha256:ab12")),
        ],
    );
}

#[test]
fn the_version_3_manifest_schema_refuses_what_the_host_refuses() {
    let validator = validator("plugin-manifest.v3");
    let base = example("plugin-manifest.v3", "");
    assert!(validator.is_valid(&base));
    let with = |edit: &dyn Fn(&mut Value)| edited(&base, |m| edit(m));
    let cases = [
        with(&|m| m["manifest_version"] = json!(2)),
        with(&|m| m["commands"][0]["journal"] = json!({ "mode": "verbose" })),
        with(&|m| m["commands"][0]["journal"] = json!({ "keep": ["space"] })),
        with(&|m| m["commands"][2]["journal"] = json!({ "mode": "plain", "keep": ["space"] })),
        with(&|m| m["commands"][0]["journal"] = json!({ "mode": "digest", "keep": vec!["k"; 17] })),
        with(&|m| m["commands"][0]["journal"]["other"] = json!(1)),
        // A plugin holding memory or memory_write declares journal on every command and pipeline.
        with(&|m| {
            m["commands"][2].as_object_mut().unwrap().remove("journal");
        }),
        with(&|m| {
            m["pipelines"][0].as_object_mut().unwrap().remove("journal");
        }),
        with(&|m| m["commands"][0]["authority_prompt"] = json!("x".repeat(501))),
        with(&|m| m["commands"][0]["authority_prompt"] = json!("")),
        // memory_write beside a document write grant.
        with(&|m| {
            m["grants"]
                .as_array_mut()
                .unwrap()
                .push(json!({ "name": "records_write", "reason": "x" }))
        }),
        // authority_prompt without memory_write.
        with(&|m| {
            m["grants"]
                .as_array_mut()
                .unwrap()
                .retain(|g| g["name"] != "memory_write");
            m["commands"][0]["effects"] = json!(["inspect"]);
            m["pipelines"][0]["effects"] = json!(["inspect"]);
        }),
    ];
    assert_refuses(&validator, "plugin-manifest.v3", &cases);
    // The host refuses each of them too.
    for (index, case) in cases.iter().enumerate() {
        assert!(
            Manifest::parse_retired(&as_toml(case), "m").is_err(),
            "case {index}: the host accepted {case}"
        );
    }
    // A component command and a mounted tool take neither key.
    let mut component = example("plugin-manifest.v1", "component");
    component["manifest_version"] = json!(3);
    assert!(validator.is_valid(&component));
    for (key, value) in [
        ("journal", json!({ "mode": "plain" })),
        ("authority_prompt", json!("Record it?")),
    ] {
        let refused = edited(&component, |m| m["commands"][0][key] = value.clone());
        assert!(!validator.is_valid(&refused), "component {key}");
        assert!(
            Manifest::parse_retired(&as_toml(&refused), "c").is_err(),
            "{key}"
        );
    }
    let mut mounted = example("plugin-manifest.v1", "mounted");
    mounted["manifest_version"] = json!(3);
    assert!(validator.is_valid(&mounted));
    mounted["mount"]["tools"] = json!([{ "tool": "a", "journal": { "mode": "digest" } }]);
    assert!(!validator.is_valid(&mounted));
    assert!(Manifest::parse_retired(&as_toml(&mounted), "m").is_err());
    // Version 2 files stay version 2: the version 2 schema refuses what version 3 adds.
    let v2 = self::validator("plugin-manifest.v2");
    assert!(!v2.is_valid(&base));
    assert!(v2.is_valid(&example("plugin-manifest.v2", "")));
}

#[test]
fn the_version_3_manifest_examples_are_manifests_to_the_host_too() {
    let validator = validator("plugin-manifest.v3");
    let found = examples("plugin-manifest.v3");
    assert_eq!(found.len(), 2, "a memory plugin, and one without memory");
    for (name, example) in found {
        assert!(validator.is_valid(&example), "{name}");
        let manifest = Manifest::parse_retired(&as_toml(&example), &name)
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(manifest.manifest_version, 3, "{name}");
    }
    let manifest =
        Manifest::parse_retired(&as_toml(&example("plugin-manifest.v3", "")), "x").unwrap();
    assert!(manifest.commands.iter().all(|c| c.journal.is_some()));
    assert!(manifest.commands[0].authority_prompt.is_some());
    assert!(manifest.pipelines[0].journal.is_some());
}

#[test]
fn the_version_4_config_schema_refuses_what_the_host_refuses() {
    let validator = validator("workspace-config.v4");
    let granting = |grants: Value| json!({ "config_version": 4, "spaces": { "main": {} }, "plugins": { "enabled": ["x"], "x": { "grants": grants } } });
    let ok = [
        json!({ "config_version": 4 }),
        json!({ "config_version": 4, "principal": { "on_behalf_of": "local", "agent_env": ["MY_AGENT"] } }),
        json!({ "config_version": 4, "store": { "exclude_memory_from_machine_backup": false } }),
        json!({ "config_version": 4, "plugins": { "enabled": ["x"], "x": { "deny": ["memory", "memory_write"] } } }),
        granting(json!({ "memory_write": { "allow": ["main"] } })),
        granting(
            json!({ "memory_write": { "allow": ["*"], "default_access": "space", "writers": ["group:platform", "principal:human:ada", "space"], "agents_may_share": true } }),
        ),
    ];
    for instance in &ok {
        assert!(validator.is_valid(instance), "{instance}");
        ConfigFile::parse_retired(&as_toml(instance))
            .and_then(|file| file.into_config(Path::new("/w/example")))
            .unwrap_or_else(|e| panic!("{instance}: {e}"));
    }
    let bad = [
        json!({ "config_version": 3, "principal": { "agent_env": ["MY_AGENT"] } }),
        json!({ "config_version": 11 }),
        json!({ "config_version": 4, "principal": { "agent_env": ["not a name"] } }),
        json!({ "config_version": 4, "principal": { "agent_env": "MY_AGENT" } }),
        json!({ "config_version": 4, "store": { "exclude_memory_from_machine_backup": "yes" } }),
        json!({ "config_version": 4, "plugins": { "enabled": ["x"], "x": { "deny": ["memory_read"] } } }),
        // The policy keys go on memory_write only, and allow is still required.
        granting(json!({ "records_write": { "allow": ["main"], "default_access": "space" } })),
        granting(json!({ "memory": { "allow": ["main"] } })),
        granting(json!({ "memory_write": { "default_access": "space" } })),
        granting(json!({ "memory_write": { "allow": ["main/x"] } })),
        granting(json!({ "memory_write": { "allow": ["main"], "default_access": "public" } })),
        granting(json!({ "memory_write": { "allow": ["main"], "writers": ["everyone"] } })),
        granting(json!({ "memory_write": { "allow": ["main"], "writers": ["space", "space"] } })),
        granting(json!({ "memory_write": { "allow": ["main"], "agents_may_share": 1 } })),
        granting(json!({ "memory_write": { "allow": ["main"], "share": true } })),
    ];
    for instance in &bad {
        assert!(
            !validator.is_valid(instance),
            "the schema accepted {instance}"
        );
        let parsed = ConfigFile::parse_retired(&as_toml(instance))
            .and_then(|file| file.into_config(Path::new("/w/example")));
        assert!(parsed.is_err(), "the host accepted {instance}");
    }
}

#[test]
fn the_version_4_config_examples_open_in_the_host_too() {
    let validator = validator("workspace-config.v4");
    let found = examples("workspace-config.v4");
    assert_eq!(found.len(), 3, "minimal, full and reserved");
    for (name, example) in found {
        assert!(validator.is_valid(&example), "{name}");
        ConfigFile::parse_retired(&as_toml(&example))
            .and_then(|file| file.into_config(Path::new("/w/example")))
            .unwrap_or_else(|e| panic!("{name}: {e}"));
    }
    // The version 3 schema refuses version 4's keys, and still describes version 3 files.
    let v3 = self::validator("workspace-config.v3");
    assert!(!v3.is_valid(&example("workspace-config.v4", "full")));
    assert!(v3.is_valid(&example("workspace-config.v3", "full")));
}

#[test]
fn records_write_writers_validates_in_v9_and_refuses_older_versions_or_wildcards() {
    let v9 = validator("workspace-config.v9");
    let v8 = validator("workspace-config.v8");
    let with_writers = |version: u32, writers: Value| {
        json!({
            "config_version": version,
            "default_space": "ada",
            "spaces": {
                "ada": { "person": "human:ada" },
                "bo": { "person": "human:bo" },
            },
            "access": {
                "groups": {
                    "team": { "members": ["human:ada", "human:bo"] },
                },
            },
            "plugins": {
                "enabled": ["ideas"],
                "ideas": {
                    "grants": {
                        "records_write": {
                            "allow": ["ada", "bo"],
                            "default_access": "space",
                            "writers": writers,
                        },
                    },
                },
            },
        })
    };

    for ok in [
        with_writers(9, json!("person")),
        with_writers(
            9,
            json!({ "ada": ["human:ada"], "bo": ["human:bo", "group:team"] }),
        ),
        with_writers(9, json!({ "ada": [] })),
    ] {
        assert!(v9.is_valid(&ok), "v9 schema rejected {ok}");
        ConfigFile::parse_retired(&as_toml(&ok))
            .and_then(|file| file.into_config(Path::new("/w/example")))
            .unwrap_or_else(|e| panic!("host rejected {ok}: {e}"));
    }

    // Version 8 refuses `writers` in both the schema and the host, naming config_version = 9.
    let too_old = with_writers(8, json!("person"));
    assert!(!v8.is_valid(&too_old), "v8 schema accepted {too_old}");
    let err = ConfigFile::parse_retired(&as_toml(&too_old))
        .and_then(|file| file.into_config(Path::new("/w/example")))
        .unwrap_err();
    assert!(err.message().contains("needs config_version = 9"), "{err}");

    // Bad values refused by both schema and host.
    for bad in [
        with_writers(9, json!("everyone")),
        with_writers(9, json!(["human:ada"])),
        with_writers(9, json!({ "ada": ["*"] })),
        with_writers(9, json!({ "ada": ["human:ada", "human:ada"] })),
        with_writers(9, json!({ "NOT_A_SPACE": ["human:ada"] })),
    ] {
        assert!(!v9.is_valid(&bad), "v9 schema accepted {bad}");
        let parsed = ConfigFile::parse_retired(&as_toml(&bad))
            .and_then(|file| file.into_config(Path::new("/w/example")));
        assert!(parsed.is_err(), "host accepted {bad}");
    }

    // Undeclared space or group, and invalid writer entry (message must not suggest `*`).
    for bad_ref in [
        with_writers(9, json!({ "ghost": ["human:ada"] })),
        with_writers(9, json!({ "ada": ["group:ghost"] })),
    ] {
        let parsed = ConfigFile::parse_retired(&as_toml(&bad_ref))
            .and_then(|file| file.into_config(Path::new("/w/example")));
        assert!(parsed.is_err(), "host accepted {bad_ref}");
    }
    let invalid_entry = with_writers(9, json!({ "ada": ["not-a-principal"] }));
    let err = ConfigFile::parse_retired(&as_toml(&invalid_entry))
        .and_then(|file| file.into_config(Path::new("/w/example")))
        .unwrap_err();
    assert!(
        !err.message().contains("\"*\""),
        "error message must not suggest `*`: {err}"
    );
}

#[test]
fn record_probes_and_eval_report_schemas_refuse_invalid_shapes() {
    let probes = validator("record-probes.v1");
    let (_, base_probes) = examples("record-probes.v1").remove(0);
    assert!(probes.is_valid(&base_probes));

    let mut bad_probes_version = base_probes.clone();
    bad_probes_version["version"] = json!(2);
    assert!(!probes.is_valid(&bad_probes_version));

    let mut extra_probes_key = base_probes.clone();
    extra_probes_key["extra"] = json!(true);
    assert!(!probes.is_valid(&extra_probes_key));

    let mut empty_probes = base_probes.clone();
    empty_probes["probes"] = json!([]);
    assert!(!probes.is_valid(&empty_probes));

    let mut bad_probe_entry = base_probes.clone();
    bad_probe_entry["probes"][0]["text"] = json!("");
    assert!(!probes.is_valid(&bad_probe_entry));

    let mut extra_probe_key = base_probes;
    extra_probe_key["probes"][0]["unknown"] = json!(1);
    assert!(!probes.is_valid(&extra_probe_key));

    let report = validator("record-eval-report.v1");
    let (_, base_report) = examples("record-eval-report.v1").remove(0);
    assert!(report.is_valid(&base_report));

    let mut bad_report_version = base_report.clone();
    bad_report_version["version"] = json!(2);
    assert!(!report.is_valid(&bad_report_version));

    let mut extra_report_key = base_report.clone();
    extra_report_key["extra"] = json!(1);
    assert!(!report.is_valid(&extra_report_key));

    let mut bad_digest = base_report.clone();
    bad_digest["probesDigest"] = json!("md5:1234");
    assert!(!report.is_valid(&bad_digest));

    let mut negative_leaks = base_report.clone();
    negative_leaks["leaks"] = json!(-1);
    assert!(!report.is_valid(&negative_leaks));

    let mut bad_k = base_report.clone();
    bad_k["k"] = json!(21);
    assert!(!report.is_valid(&bad_k));

    let mut too_many_probes = base_report;
    too_many_probes["probes"] = json!(5001);
    assert!(!report.is_valid(&too_many_probes));
}

// ── The auth profiles specification (sections 3.1, 5, 6.1 and 6.3; step U1) ────────────────────

/// `instance` with the member at the JSON pointer `pointer` set to `value`, inserted when missing.
fn set(instance: &Value, pointer: &str, value: Value) -> Value {
    edited(instance, |v| {
        let (parent, key) = pointer.rsplit_once('/').unwrap();
        let target = if parent.is_empty() {
            v
        } else {
            v.pointer_mut(parent).unwrap()
        };
        target
            .as_object_mut()
            .unwrap()
            .insert(key.to_owned(), value);
    })
}

fn unset(instance: &Value, pointer: &str) -> Value {
    edited(instance, |v| {
        let (parent, key) = pointer.rsplit_once('/').unwrap();
        v.pointer_mut(parent)
            .unwrap()
            .as_object_mut()
            .unwrap()
            .remove(key)
            .unwrap();
    })
}

fn evidence() -> Value {
    json!({ "rule": "entra-passkey", "acrClaim": "acrs", "amr": ["fido", "mfa"] })
}

/// Evidence each schema that holds it refuses (6.3).
fn broken_evidence() -> Vec<Value> {
    vec![
        set(&evidence(), "/rule", json!("standard")),
        set(&evidence(), "/rule", json!("Entra")),
        set(&evidence(), "/acrClaim", json!("amr")),
        set(&evidence(), "/amr", json!([])),
        set(&evidence(), "/amr", json!(vec!["mfa"; 17])),
        set(&evidence(), "/amr", json!(["has space"])),
        set(&evidence(), "/amr", json!(["m".repeat(33)])),
        set(&evidence(), "/extra", json!(1)),
        unset(&evidence(), "/amr"),
    ]
}

#[test]
fn a_declared_person_decision_records_its_evidence_and_only_it_does() {
    let validator = validator("person-decision.v2");
    let declared = example("person-decision.v2", "declared");
    let approved = example("person-decision.v2", "approved");
    assert_eq!(declared["level"], "declared");
    assert!(validator.is_valid(&declared));
    let mut refused = vec![
        // Evidence is required on a declared decision, and only there.
        unset(&declared, "/evidence"),
        set(&approved, "/evidence", evidence()),
        set(&declared, "/level", json!("verified")),
        set(&declared, "/level", json!("local")),
        // A declared decision records its login.
        set(&declared, "/authTime", Value::Null),
        set(&declared, "/acr", Value::Null),
        // A pending decision has no level, so no evidence.
        set(
            &set(&declared, "/status", json!("pending")),
            "/evidence",
            evidence(),
        ),
    ];
    refused.extend(
        broken_evidence()
            .into_iter()
            .map(|broken| set(&declared, "/evidence", broken)),
    );
    assert_refuses(&validator, "person-decision.v2", &refused);
    // A decision under the standard rule is written without the member, as before.
    for (name, decision) in examples("person-decision.v2") {
        if decision["level"] != "declared" {
            assert!(decision.get("evidence").is_none(), "{name}");
        }
    }
}

#[test]
fn a_version_4_and_5_envelope_holds_a_declared_assurance_with_its_evidence() {
    let validator = validator("provenance-envelope.v4");
    let declared = example("provenance-envelope.v4", "declared");
    let assurance = "/confirmation/assurance";
    assert_eq!(declared["confirmation"]["assurance"]["level"], "declared");
    let mut refused = vec![
        unset(&declared, &format!("{assurance}/evidence")),
        unset(&declared, &format!("{assurance}/namespace")),
        unset(&declared, &format!("{assurance}/authTime")),
        unset(&declared, &format!("{assurance}/acr")),
        set(
            &declared,
            &format!("{assurance}/method"),
            json!("local-page"),
        ),
        set(&declared, &format!("{assurance}/level"), json!("verified")),
        set(&declared, "/version", json!(3)),
    ];
    refused.extend(
        broken_evidence()
            .into_iter()
            .map(|broken| set(&declared, &format!("{assurance}/evidence"), broken)),
    );
    assert_refuses(&validator, "provenance-envelope.v4", &refused);
    // Version 3 holds no declared assurance, and a verified one never carries evidence.
    let v3 = self::validator("provenance-envelope.v3");
    assert!(!v3.is_valid(&set(&declared, "/version", json!(3))));
    let verified = example("provenance-envelope.v3", "verified");
    assert!(v3.is_valid(&verified));
    assert!(!v3.is_valid(&set(
        &verified,
        &format!("{assurance}/evidence"),
        evidence()
    )));
    // Version 5 holds it as version 4 did, and the store reads it and holds it to the rule.
    let v5 = self::validator("provenance-envelope.v5");
    let declared = example("provenance-envelope.v5", "declared");
    assert_eq!(declared["confirmation"]["assurance"]["level"], "declared");
    let mut refused_v5 = vec![
        unset(&declared, &format!("{assurance}/evidence")),
        set(&declared, &format!("{assurance}/level"), json!("verified")),
        set(&declared, &format!("{assurance}/level"), json!("local")),
    ];
    refused_v5.extend(
        broken_evidence()
            .into_iter()
            .map(|broken| set(&declared, &format!("{assurance}/evidence"), broken)),
    );
    assert_refuses(&v5, "provenance-envelope.v5", &refused_v5);
    let envelope = umbel_store::Envelope::from_value(declared.clone()).unwrap();
    assert!(envelope.check("main").is_ok());
    assert_eq!(serde_json::to_value(&envelope).unwrap(), declared);
    let mut bare = envelope.clone();
    bare.confirmation
        .as_mut()
        .unwrap()
        .assurance
        .as_mut()
        .unwrap()
        .evidence = None;
    assert!(bare.check("main").is_err());

    // D237: memory-record.v3, event.v5 and event-view.v1 admit a declared confirmation and
    // refuse a local one (H3).
    let local = set(
        &declared,
        "/confirmation/assurance",
        json!({ "level": "local", "method": "local-page" }),
    );
    let memory_v3 = self::validator("memory-record.v3");
    let mem_base = example("memory-record.v3", "");
    let mem_declared = set(&mem_base, "/provenance", declared.clone());
    assert!(memory_v3.is_valid(&mem_declared), "{mem_declared}");
    assert!(!memory_v3.is_valid(&set(&mem_base, "/provenance", local.clone())));

    let event_v5 = self::validator("event.v5");
    let ev_base = example("event.v5", "");
    assert!(event_v5.is_valid(&set(&ev_base, "/provenance", declared.clone())));
    assert!(!event_v5.is_valid(&set(&ev_base, "/provenance", local.clone())));

    let view_v1 = self::validator("event-view.v1");
    let view_base = example("event-view.v1", "");
    assert!(view_v1.is_valid(&set(&view_base, "/provenance", declared)));
    assert!(!view_v1.is_valid(&set(&view_base, "/provenance", local)));
}

#[test]
fn a_principal_may_be_present_as_declared_with_the_fields_verified_requires() {
    let validator = validator("principal.v2");
    let page = example("principal.v2", "person-page");
    let declared = set(&page, "/humanPresent/level", json!("declared"));
    assert!(validator.is_valid(&declared));
    assert_refuses(
        &validator,
        "principal.v2",
        &[
            unset(&declared, "/humanPresent/acr"),
            unset(&declared, "/humanPresent/authTime"),
            set(&declared, "/humanPresent/method", json!("local-page")),
            set(&declared, "/humanPresent/evidence", evidence()),
        ],
    );
    // #4672: principal.v2 admits `humanPresent: local` on loopback HTTP (`authentication: "none"`),
    // and still refuses `terminal`, `verified`, `declared`, or login fields there, and still
    // refuses `local` on `library` (`authentication: "embedder"`).
    let loopback = example("principal.v2", "loopback");
    let cli = example("principal.v2", "cli");
    let library = example("principal.v2", "library");
    let local =
        json!({ "level": "local", "method": "local-page", "at": "2026-12-11T09:05:00.000Z" });
    assert!(
        validator.is_valid(&set(&loopback, "/humanPresent", local.clone())),
        "loopback HTTP with local humanPresent must validate"
    );
    let mut local_with_auth_time = local.clone();
    local_with_auth_time["authTime"] = json!("2026-12-11T09:05:00.000Z");
    assert_refuses(
        &validator,
        "principal.v2 loopback/library local humanPresent",
        &[
            set(&loopback, "/humanPresent", cli["humanPresent"].clone()),
            set(&loopback, "/humanPresent", page["humanPresent"].clone()),
            set(&loopback, "/humanPresent", declared["humanPresent"].clone()),
            set(&loopback, "/humanPresent", local_with_auth_time),
            set(&library, "/humanPresent", local),
        ],
    );
}

#[test]
fn the_version_9_config_schema_holds_the_auth_profile_keys() {
    let v9 = validator("workspace-config.v9");
    let v8 = validator("workspace-config.v8");
    let entra = example("workspace-config.v9", "entra");
    assert!(v9.is_valid(&entra));
    assert!(!v8.is_valid(&set(&entra, "/config_version", json!(8))));
    let issuer = "/auth/issuers/entra";
    let person = "/auth/namespaces/work/person";
    let full = set(
        &set(
            &set(
                &set(
                    &set(
                        &set(
                            &entra,
                            &format!("{issuer}/token_types"),
                            json!(["JWT", "at+jwt"]),
                        ),
                        &format!("{issuer}/token_id_claim"),
                        json!("uti"),
                    ),
                    &format!("{issuer}/client_id_claim"),
                    json!("appid"),
                ),
                &format!("{issuer}/scope_claims"),
                json!(["scp", "roles"]),
            ),
            "/auth/scope_qualifier",
            json!("https://umbel.example.com/mcp/"),
        ),
        &format!("{person}/assurance"),
        json!([
            { "name": "entra-passkey", "acr_claim": "acrs", "acr_values": ["c1"], "amr_all": ["fido", "mfa"] },
            { "name": "any-key", "acr_values": ["c1"], "amr_any": ["hwk", "swk"] }
        ]),
    );
    let full = set(
        &set(
            &full,
            &format!("{person}/scopes"),
            json!(["openid", "profile"]),
        ),
        &format!("{person}/claims_supported_check"),
        json!("warn"),
    );
    assert!(v9.is_valid(&full), "{}", v9.validate(&full).unwrap_err());
    // `declared` is a level a space's verified_levels may list.
    let levels = json!({ "config_version": 9, "spaces": { "main": { "verified_levels": ["terminal", "verified", "local", "declared"] } } });
    assert!(v9.is_valid(&levels));
    ConfigFile::parse_retired(&as_toml(&levels))
        .and_then(|file| file.into_config(Path::new("/w/example")))
        .unwrap();
    let rule = |edit: Value| {
        let mut rule = json!({ "name": "r", "acr_values": ["c1"], "amr_all": ["mfa"] });
        for (key, value) in edit.as_object().unwrap() {
            rule[key] = value.clone();
        }
        set(&entra, &format!("{person}/assurance"), json!([rule]))
    };
    assert!(v9.is_valid(&rule(json!({}))));
    assert_refuses(
        &v9,
        "workspace-config.v9",
        &[
            set(&entra, "/auth/scope_qualifier", json!("has space/")),
            set(&entra, "/auth/scope_qualifier", json!("")),
            set(&entra, &format!("{issuer}/preset"), json!("okta")),
            unset(&entra, &format!("{issuer}/audience")),
            set(&entra, &format!("{issuer}/audience"), json!("has space")),
            set(&entra, &format!("{issuer}/token_types"), json!([])),
            set(&entra, &format!("{issuer}/token_types"), json!(["jwt"])),
            set(
                &entra,
                &format!("{issuer}/token_types"),
                json!(["JWT", "JWT"]),
            ),
            set(&entra, &format!("{issuer}/token_id_claim"), json!("sid")),
            set(&entra, &format!("{issuer}/client_id_claim"), json!("sub")),
            set(&entra, &format!("{issuer}/scope_claims"), json!(["groups"])),
            // A JWT issuer names its audience; the profile is for access-token issuers only.
            set(
                &unset(
                    &set(&entra, &format!("{issuer}/preset"), json!("better-auth")),
                    &format!("{issuer}/audience"),
                ),
                &format!("{issuer}/token_types"),
                json!(["JWT"]),
            ),
            set(&entra, &format!("{issuer}/access_tokens"), json!(false)),
            // The standard rule is both keys or neither.
            set(&entra, &format!("{person}/acr_values"), json!(["phr"])),
            set(&entra, &format!("{person}/uv_amr"), json!(["pin"])),
            set(&entra, &format!("{person}/scopes"), json!(["profile"])),
            set(&entra, &format!("{person}/scopes"), json!([])),
            set(
                &entra,
                &format!("{person}/claims_supported_check"),
                json!("maybe"),
            ),
            rule(json!({ "name": "standard" })),
            rule(json!({ "name": "Upper" })),
            rule(json!({ "acr_claim": "amr" })),
            rule(json!({ "acr_values": [] })),
            rule(json!({ "acr_values": ["c".repeat(65)] })),
            rule(json!({ "amr_all": [] })),
            rule(json!({ "amr_all": ["a.b"] })),
            rule(json!({ "extra": true })),
            set(
                &entra,
                &format!("{person}/assurance"),
                json!(vec![
                    json!({ "name": "r", "acr_values": ["c1"], "amr_all": ["mfa"] });
                    9
                ]),
            ),
            set(&levels, "/spaces/main/verified_levels", json!(["strong"])),
        ],
    );
}

/// Configuration version 10 and manifest version 9 are versions 9 and 8 under the number after
/// each (the phase 7 specification, section 1.2; D259): the same schema but for its id, title,
/// description and the version's `const`, and their examples are what the host's one-version
/// readers read.
#[test]
fn the_collapsed_versions_are_their_predecessors_renumbered() {
    for (stem, key, old, new) in [
        ("workspace-config", "config_version", 9, 10),
        ("plugin-manifest", "manifest_version", 8, 9),
    ] {
        let mut before = schema(&format!("{stem}.v{old}"));
        let mut after = schema(&format!("{stem}.v{new}"));
        assert_eq!(
            after["$id"],
            format!("https://afd.dev/umbel/schemas/{stem}.v{new}.json")
        );
        assert!(
            after["description"]
                .as_str()
                .unwrap()
                .ends_with(before["description"].as_str().unwrap()),
            "{stem}.v{new} keeps version {old}'s description after its own"
        );
        for value in [&mut before, &mut after] {
            let map = value.as_object_mut().unwrap();
            for field in ["$id", "title", "description"] {
                map.remove(field);
            }
        }
        // Phase 7 step 6 (section 6.1) adds `[skills]` and `"umbel"` prefix exclusion, and
        // step 8b (sections 4.2–4.3, D267) adds `[discovery]` to workspace-config.v10; step 6
        // also adds `"umbel"` plugin-id and domain exclusions to plugin-manifest.v9.
        if stem == "workspace-config" {
            let skills_schema = after["properties"]
                .as_object_mut()
                .unwrap()
                .remove("skills")
                .expect("workspace-config.v10 must declare [skills]");
            assert_eq!(skills_schema["properties"]["host"]["type"], "boolean");
            assert_eq!(skills_schema["additionalProperties"], false);
            let discovery_schema = after["properties"]
                .as_object_mut()
                .unwrap()
                .remove("discovery")
                .expect("workspace-config.v10 must declare [discovery]");
            assert_eq!(
                discovery_schema["properties"]["server_card"]["type"],
                "boolean"
            );
            assert_eq!(discovery_schema["properties"]["catalog"]["type"], "boolean");
            assert_eq!(discovery_schema["additionalProperties"], false);
            assert_eq!(
                discovery_schema["allOf"][0]["then"]["properties"]["server_card"]["const"],
                true
            );
            let prefix_enum = after["$defs"]["instance"]["properties"]["prefix"]["not"]["enum"]
                .as_array_mut()
                .expect("workspace-config.v10 instance.prefix.not.enum");
            let pos = prefix_enum
                .iter()
                .position(|v| v == "umbel")
                .expect("workspace-config.v10 must exclude `umbel` as mount prefix");
            prefix_enum.remove(pos);
        }
        if stem == "plugin-manifest" {
            let id_not = after["$defs"]["plugin"]["properties"]["id"]
                .as_object_mut()
                .unwrap()
                .remove("not")
                .expect("plugin-manifest.v9 must exclude `umbel` as plugin.id");
            assert_eq!(id_not, json!({ "const": "umbel" }));
            let domain_enum = after["$defs"]["domain"]["not"]["enum"]
                .as_array_mut()
                .expect("plugin-manifest.v9 domain.not.enum");
            let pos = domain_enum
                .iter()
                .position(|v| v == "umbel")
                .expect("plugin-manifest.v9 must exclude `umbel` as domain");
            domain_enum.remove(pos);
        }
        let text = serde_json::to_string(&before)
            .unwrap()
            .replace(&format!("\"const\":{old}"), &format!("\"const\":{new}"));
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap(),
            after,
            "{stem}.v{new} is version {old} renumbered ({key})"
        );
    }
    let config = validator("workspace-config.v10");
    assert!(config.is_valid(&json!({ "config_version": 10, "skills": { "host": false } })));
    assert!(config.is_valid(&json!({ "config_version": 10, "skills": { "host": true } })));
    assert!(!config.is_valid(&json!({ "config_version": 10, "skills": { "host": "no" } })));
    assert!(!config.is_valid(&json!({ "config_version": 10, "skills": { "unknown": true } })));
    // Mount prefix `umbel` is refused by both the v10 JSON Schema and the Rust parser.
    let bad_prefix = json!({
        "config_version": 10,
        "plugins": { "enabled": ["other"], "other": { "prefix": "umbel" } }
    });
    assert!(!config.is_valid(&bad_prefix));
    assert_eq!(
        ConfigFile::parse(&as_toml(&bad_prefix))
            .and_then(|file| file.into_config(Path::new("/w/example")))
            .unwrap_err()
            .code(),
        "WORKSPACE_CONFIG_INVALID"
    );
    for (name, example) in examples("workspace-config.v10") {
        assert!(config.is_valid(&example), "{name}");
        ConfigFile::parse(&as_toml(&example))
            .and_then(|file| file.into_config(Path::new("/w/example")))
            .unwrap_or_else(|e| panic!("{name}: {e}"));
    }
    let manifest = validator("plugin-manifest.v9");
    // `umbel` is refused as `plugin.id` and `plugin.domains` by both v9 schema and Rust parser,
    // while a commandless pack named `docs` stays valid.
    let umbel_id = json!({
        "manifest_version": 9,
        "protocol": 1,
        "plugin": {
            "id": "umbel",
            "title": "Umbel",
            "version": "0.1.0",
            "description": "Reserved.",
            "kind": "pack"
        }
    });
    assert!(!manifest.is_valid(&umbel_id));
    assert_eq!(
        Manifest::parse(&as_toml(&umbel_id), "umbel")
            .unwrap_err()
            .code(),
        "PLUGIN_MANIFEST_INVALID"
    );
    let umbel_domain = json!({
        "manifest_version": 9,
        "protocol": 1,
        "plugin": {
            "id": "other",
            "title": "Other",
            "version": "0.1.0",
            "description": "Reserved domain.",
            "kind": "compiled",
            "domains": ["umbel"]
        }
    });
    assert!(!manifest.is_valid(&umbel_domain));
    assert_eq!(
        Manifest::parse(&as_toml(&umbel_domain), "other")
            .unwrap_err()
            .code(),
        "PLUGIN_MANIFEST_INVALID"
    );
    let docs_pack = json!({
        "manifest_version": 9,
        "protocol": 1,
        "plugin": {
            "id": "docs",
            "title": "Docs",
            "version": "0.1.0",
            "description": "Commandless pack.",
            "kind": "pack"
        }
    });
    assert!(manifest.is_valid(&docs_pack));
    Manifest::parse(&as_toml(&docs_pack), "docs").unwrap();
    for (name, example) in examples("plugin-manifest.v9") {
        assert!(manifest.is_valid(&example), "{name}");
        Manifest::parse(&as_toml(&example), &name).unwrap_or_else(|e| panic!("{name}: {e}"));
    }
    // The examples of a retired version are refused by those readers and name the command.
    let old = as_toml(&example("workspace-config.v9", ""));
    let refused = ConfigFile::parse(&old).unwrap_err();
    assert_eq!(refused.code(), "WORKSPACE_MIGRATION_REQUIRED");
    let old = as_toml(&example("plugin-manifest.v8", ""));
    let refused = Manifest::parse(&old, "m").unwrap_err();
    assert_eq!(refused.code(), "MANIFEST_VERSION_RETIRED");
}
