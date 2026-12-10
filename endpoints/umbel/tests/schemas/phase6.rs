//! Phase 6's record shapes (phase 6 specification, sections 2.2 to 2.4): the space archive's
//! manifest and item lines (D143), the move record (D144) and the certification report (D134,
//! D141), each version 1. Every example validates in `every_example_validates_against_its_schema`;
//! these tests hold what each schema refuses and that every field the specification prints is
//! required. Nothing writes these shapes yet (phase 6 step 1). Configuration version 9 is held to
//! the host in `config_v9.rs`.

use serde_json::{Value, json};

use super::{assert_refuses, edited, example, validator};

fn set(base: &Value, pointer: &str, value: Value) -> Value {
    edited(base, |v| *v.pointer_mut(pointer).unwrap() = value)
}

fn without(base: &Value, field: &str) -> Value {
    edited(base, |v| {
        v.as_object_mut().unwrap().remove(field).unwrap();
    })
}

/// Each top-level field of `base` is required by `stem`'s schema.
fn every_field_is_required(stem: &str, base: &Value) {
    let validator = validator(stem);
    for field in base.as_object().unwrap().keys() {
        if field == "kind" && stem == "archive-item.v1" {
            continue;
        }
        assert!(
            !validator.is_valid(&without(base, field)),
            "{stem} admits a missing {field}"
        );
    }
}

#[test]
fn every_version_constant_names_its_schema() {
    assert_eq!(umbel::ARCHIVE_VERSION, 1);
    assert_eq!(umbel::MOVE_VERSION, 1);
    assert_eq!(umbel::CERTIFICATION_VERSION, 1);
    let stems: Vec<&str> = umbel::SCHEMA_SURFACES
        .iter()
        .map(|(stem, _)| *stem)
        .collect();
    for stem in [
        "space-archive",
        "archive-item",
        "store-move",
        "certification",
    ] {
        assert!(stems.contains(&stem), "{stem}");
    }
}

#[test]
fn the_archive_manifest_never_holds_keys_and_names_where_they_are() {
    let validator = validator("space-archive.v1");
    let pg = example("space-archive.v1", "");
    let embedded = example("space-archive.v1", "embedded");
    every_field_is_required("space-archive.v1", &pg);
    assert_refuses(
        &validator,
        "space-archive.v1",
        &[
            set(&pg, "/version", json!(2)),
            // keys is always excluded (D82).
            set(&pg, "/keys", json!("included")),
            // The index is never archived, and only the seven files exist, each once.
            set(&pg, "/files/0/name", json!("index.jsonl")),
            set(&pg, "/files/1/name", json!("documents.jsonl")),
            set(&pg, "/files", json!([])),
            set(&pg, "/files/0/sha256", json!("sha256:00")),
            set(&pg, "/source/kind", json!("sqlite")),
            set(&pg, "/source/storeTraits", json!(2)),
            set(&pg, "/heads/documents", json!(-1)),
            set(&pg, "/digest", json!("0123")),
            set(&pg, "/createdAt", json!("2026-11-09")),
            set(&pg, "/space", json!("Alpha")),
            // Where the keys are: epochs or a key file, never the key itself.
            set(
                &pg,
                "/memoryKeys",
                json!({ "kind": "epochs", "epochs": [1], "key": "AAAA" }),
            ),
            set(&embedded, "/memoryKeys", json!({ "kind": "keyfile" })),
            // The keys' place follows the source's kind.
            set(
                &pg,
                "/memoryKeys",
                json!({ "kind": "keyfile", "storeId": "pg-7f3a" }),
            ),
            set(
                &embedded,
                "/memoryKeys",
                json!({ "kind": "epochs", "epochs": [1] }),
            ),
            set(&pg, "/memoryKeys", json!({ "kind": "inline", "keys": [] })),
            edited(&pg, |v| {
                v["secret"] = json!(true);
            }),
        ],
    );
}

#[test]
fn an_archive_item_is_one_of_seven_kinds_each_closed() {
    let validator = validator("archive-item.v1");
    let document = example("archive-item.v1", "");
    let change = example("archive-item.v1", "change");
    let key = example("archive-item.v1", "memory-key");
    let memory = example("archive-item.v1", "memory");
    for base in [&document, &change, &key, &memory] {
        every_field_is_required("archive-item.v1", base);
    }
    // A change of a forgotten target carries no hash.
    assert!(validator.is_valid(&set(&change, "/contentHash", Value::Null)));
    assert!(validator.is_valid(&set(
        &key,
        "/key",
        json!({ "kind": "keyfile", "storeId": "emb-2c91" })
    )));
    assert!(validator.is_valid(&json!({
        "kind": "record", "ns": "knowledge", "recordKind": "proposal", "id": "prp-1", "rev": 3,
        "body": {}, "envelope": { "version": 3 }
    })));
    assert!(validator.is_valid(&json!({
        "kind": "graph", "origin": "guides/a", "rev": 2, "contribution": { "nodes": [] }
    })));
    assert!(validator.is_valid(&json!({
        "kind": "memory-change", "rev": 1, "change": "created", "id": "mem-01",
        "recordVersion": 1, "traceId": null, "at": "2026-11-09T10:00:00.000Z"
    })));
    // Optional non-empty principal on change and memory-change (#3406 / step 6).
    assert!(validator.is_valid(&edited(&change, |v| {
        v["principal"] = json!("human:ada");
    })));
    assert!(validator.is_valid(&json!({
        "kind": "memory-change", "rev": 1, "change": "created", "id": "mem-01",
        "recordVersion": 1, "traceId": null, "at": "2026-11-09T10:00:00.000Z",
        "principal": "human:ada"
    })));
    assert_refuses(
        &validator,
        "archive-item.v1",
        &[
            set(&document, "/kind", json!("index")),
            edited(&change, |v| v["principal"] = json!("")),
            json!({
                "kind": "memory-change", "rev": 1, "change": "created", "id": "mem-01",
                "recordVersion": 1, "traceId": null, "at": "2026-11-09T10:00:00.000Z",
                "principal": ""
            }),
            // A field of another kind is refused: each kind is closed.
            edited(&document, |v| v["recordKind"] = json!("proposal")),
            edited(&change, |v| v["bytes"] = json!("AAAA")),
            set(&document, "/bytes", json!("not base64url!")),
            set(&document, "/rev", json!(0)),
            set(&document, "/sensitivity", json!("secret")),
            // access and flags are document.v1.json's.
            set(&document, "/access", json!(["everyone"])),
            set(&document, "/flags", json!(["shiny"])),
            set(&change, "/change", json!("rename")),
            set(&change, "/contentHash", json!("md5:00")),
            // A key's location, never the key.
            set(&key, "/key", json!({ "kind": "raw", "key": "AAAA" })),
            set(&key, "/key", json!({ "kind": "wrapped", "epoch": 42 })),
            set(&memory, "/state", json!("erased")),
            json!({
                "kind": "memory-change", "rev": 1, "change": "put", "id": "mem-01",
                "recordVersion": 1, "traceId": null, "at": "2026-11-09T10:00:00.000Z"
            }),
            set(&memory, "/sealed", json!({ "text": "plain text" })),
            set(&memory, "/aad", json!(0)),
        ],
    );
}

#[test]
fn a_move_record_is_signed_and_says_how_far_it_went() {
    let validator = validator("store-move.v1");
    let record = example("store-move.v1", "");
    every_field_is_required("store-move.v1", &record);
    // An abort comes before the switch, after copying or not: a verified move that aborts keeps
    // its copiedAt.
    assert!(validator.is_valid(&set(&record, "/state", json!("aborted"))));
    for state in ["copying", "aborted"] {
        let early = set(
            &set(&record, "/state", json!(state)),
            "/copiedAt",
            Value::Null,
        );
        assert!(validator.is_valid(&early), "{state}");
    }
    let at = json!("2026-11-09T10:05:00.000Z");
    let switched = set(
        &set(&record, "/state", json!("switched")),
        "/switchedAt",
        at.clone(),
    );
    assert!(validator.is_valid(&switched));
    assert!(validator.is_valid(&set(
        &set(&switched, "/state", json!("retired")),
        "/retiredAt",
        at
    )));
    assert_refuses(
        &validator,
        "store-move.v1",
        &[
            set(&record, "/version", json!(2)),
            set(&record, "/state", json!("done")),
            set(&record, "/id", json!("move-1")),
            set(&record, "/mac", json!("sha256:00")),
            set(
                &record,
                "/mac",
                json!(format!("hmac-sha256:{}", "f".repeat(63))),
            ),
            set(&record, "/from/backend", json!("Main")),
            edited(&record, |v| {
                v["to"].as_object_mut().unwrap().remove("storeId");
            }),
            set(&record, "/frozenAt", Value::Null),
            set(&record, "/heads", json!({ "documents": 1 })),
            // Each state has the times it has passed, and none beyond them.
            set(&record, "/copiedAt", Value::Null),
            set(&record, "/state", json!("copying")),
            set(
                &set(&record, "/state", json!("aborted")),
                "/switchedAt",
                json!("2026-11-09T10:05:00.000Z"),
            ),
            set(&record, "/state", json!("switched")),
            set(
                &set(&record, "/state", json!("retired")),
                "/switchedAt",
                json!("2026-11-09T10:05:00.000Z"),
            ),
            set(&record, "/switchedAt", json!("2026-11-09T10:05:00.000Z")),
            set(
                &set(
                    &set(&record, "/state", json!("switched")),
                    "/switchedAt",
                    json!("2026-11-09T10:05:00.000Z"),
                ),
                "/retiredAt",
                json!("2026-11-09T10:06:00.000Z"),
            ),
        ],
    );
}

#[test]
fn a_certification_report_passes_only_with_no_failure_and_no_skip() {
    let validator = validator("certification.v1");
    let passed = example("certification.v1", "");
    let failed = example("certification.v1", "failed");
    every_field_is_required("certification.v1", &passed);
    let case = json!([{ "group": "exactness", "case": "unreadable_write", "message": "differs" }]);
    assert!(validator.is_valid(&set(
        &set(&passed, "/outcome", json!("failed")),
        "/failures",
        case.clone()
    )));
    assert_refuses(
        &validator,
        "certification.v1",
        &[
            set(&passed, "/version", json!(2)),
            set(&passed, "/scope", json!("state")),
            set(&passed, "/scope", json!("partial")),
            // passed with a failure or a skip; failed with neither.
            set(&passed, "/failures", case.clone()),
            set(&passed, "/skipped", case),
            set(&failed, "/skipped", json!([])),
            // Always the runtime role (D141).
            set(&passed, "/role", json!("admin")),
            set(&passed, "/outcome", json!("partial")),
            set(&passed, "/suite/cases", json!(0)),
            set(&passed, "/suite/storeTraits", json!(2)),
            set(&passed, "/backend/crateVersion", json!("latest")),
            set(&passed, "/mac", json!("hmac-sha1:00")),
            set(&passed, "/failures", json!([{ "group": "exactness" }])),
            // A postgres report names its server, an embedded one none.
            set(&passed, "/server", Value::Null),
            set(&failed, "/server", passed["server"].clone()),
        ],
    );
}

#[test]
fn the_suites_certification_report_is_the_schemas() {
    use umbel_store::conformance::{
        CaseReport, Certification, CertificationScope, GroupReport, Outcome, Report,
        space_suite_cases, suite_cases,
    };
    use umbel_store::{BackendDescriptor, BackendKind, ServerInfo};
    let validator = validator("certification.v1");
    let run = |outcome: Outcome| Report {
        groups: suite_cases()
            .into_iter()
            .map(|(name, cases)| GroupReport {
                name,
                cases: cases
                    .into_iter()
                    .map(|name| CaseReport {
                        name,
                        outcome: outcome.clone(),
                    })
                    .collect(),
            })
            .collect(),
    };
    let run_space_only = |outcome: Outcome| Report {
        groups: space_suite_cases()
            .into_iter()
            .map(|(name, cases)| GroupReport {
                name,
                cases: cases
                    .into_iter()
                    .map(|name| CaseReport {
                        name,
                        outcome: outcome.clone(),
                    })
                    .collect(),
            })
            .collect(),
    };
    let embedded = BackendDescriptor {
        kind: BackendKind::Embedded,
        crate_name: "umbel-store-embedded".to_owned(),
        crate_version: "0.1.0".to_owned(),
        schema_version: 3,
        server: None,
        has_epochs: false,
    };
    let postgres = BackendDescriptor {
        kind: BackendKind::Postgres,
        crate_name: "umbel-store-postgres".to_owned(),
        crate_version: "0.1.0".to_owned(),
        schema_version: 2,
        server: Some(ServerInfo {
            product: "PostgreSQL".to_owned(),
            major: 18,
            version: "18.1".to_owned(),
            system_identifier: "7431289012345678901".to_owned(),
        }),
        has_epochs: true,
    };
    let at = 1_795_946_400_000;
    let passed = run(Outcome::Passed)
        .assert_certified(&embedded, at)
        .sign(b"attest");
    assert!(validator.is_valid(&passed), "{passed}");
    assert_eq!(passed["scope"], "full");
    assert_eq!(passed["suite"]["storeTraits"], 5);
    assert_eq!(passed["suite"]["groups"], 38);
    assert!(Certification::verify_signed_for_scope(
        &passed,
        b"attest",
        CertificationScope::Full
    ));
    let space_passed = run_space_only(Outcome::Passed)
        .assert_space_certified(&postgres, at)
        .sign(b"attest");
    assert!(validator.is_valid(&space_passed), "{space_passed}");
    assert_eq!(space_passed["scope"], "space");
    assert_eq!(space_passed["suite"]["storeTraits"], 5);
    assert_eq!(space_passed["suite"]["groups"], 30);
    assert!(Certification::verify_signed_for_scope(
        &space_passed,
        b"attest",
        CertificationScope::Space
    ));
    assert!(!Certification::verify_signed_for_scope(
        &space_passed,
        b"attest",
        CertificationScope::Full
    ));
    let empty = Report { groups: Vec::new() };
    for failed in [
        run(Outcome::Failed("a leak".to_owned())),
        run(Outcome::Skipped("no spawn_writer".to_owned())),
        empty,
    ] {
        let failed = failed.certification(&embedded, at).sign(b"attest");
        assert_eq!(failed["outcome"], "failed");
        assert!(validator.is_valid(&failed), "{failed}");
    }
}

#[test]
fn a_signed_certification_report_rejects_uppercase_mac_hex() {
    use umbel_store::conformance::{
        CaseReport, Certification, CertificationScope, GroupReport, Outcome, Report, suite_cases,
    };
    use umbel_store::{BackendDescriptor, BackendKind};
    let embedded = BackendDescriptor {
        kind: BackendKind::Embedded,
        crate_name: "umbel-store-embedded".to_owned(),
        crate_version: "0.1.0".to_owned(),
        schema_version: 3,
        server: None,
        has_epochs: false,
    };
    let report = Report {
        groups: suite_cases()
            .into_iter()
            .map(|(name, cases)| GroupReport {
                name,
                cases: cases
                    .into_iter()
                    .map(|name| CaseReport {
                        name,
                        outcome: Outcome::Passed,
                    })
                    .collect(),
            })
            .collect(),
    };
    let signed = report
        .assert_certified(&embedded, 1_795_946_400_000)
        .sign(b"attest");
    let orig_mac = signed["mac"].as_str().expect("mac string");
    let hex_part = orig_mac.strip_prefix("hmac-sha256:").expect("mac prefix");
    let upper_hex = hex_part.to_ascii_uppercase();
    assert_ne!(upper_hex, hex_part, "signed MAC must include hex letters");
    let mut upper_mac = signed.clone();
    upper_mac["mac"] = json!(format!("hmac-sha256:{upper_hex}"));
    assert!(
        !Certification::verify_signed_for_scope(&upper_mac, b"attest", CertificationScope::Full),
        "uppercase hex in mac violates certification.v1.json and must be rejected"
    );
}
