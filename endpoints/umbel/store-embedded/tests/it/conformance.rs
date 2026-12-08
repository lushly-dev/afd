//! Conformance suite version 4 against the embedded backend, which it certifies (phase 6
//! specification, sections 2.4, 3.3 and 3.4): SQLite for documents, records and the graph,
//! tantivy for the index, the memory store in its own SQLite database with its key file, the
//! space's `StoreAdmin`, and the host-state stores over the host's files. Every group of the suite
//! runs, with no failure and no skip, and the run's `certification.v1.json` report is built and
//! signed; with `UMBEL_CERTIFICATION_OUT` set it is written there.

use crate::support;
use support::{open, open_state, spawn_writer};
use umbel_store::Backend;
use umbel_store::conformance::{GROUP_NAMES, Suite, run_settled, run_suite};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

#[test]
fn the_suite_certifies_the_embedded_backend() {
    let report = run_suite(&Suite {
        factory: &open,
        spawn_writer: Some(spawn_writer),
        state: Some(&open_state),
    });
    println!("{report}");
    report.assert_passed();
    let dir = tempfile::tempdir().expect("a directory");
    let backend = EmbeddedBackend::new(dir.path(), StoreOptions::default())
        .descriptor()
        .expect("the descriptor");
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
        });
    let certification = report.assert_certified(&backend, at);
    assert_eq!(report.groups.len(), GROUP_NAMES.len());
    assert_eq!(certification.suite.groups, 38);
    assert_eq!(certification.suite.store_traits, 4);
    assert!(certification.passed());
    assert!(certification.server.is_none(), "embedded has no server");
    // Every group whole: the record lane's (the records host specification, section 15.1) and
    // each of version 4's.
    for (group, cases) in [
        ("lane", 19),
        ("standing", 17),
        ("matching", 18),
        ("quota", 7),
        ("memory_erase", 8),
        ("exactness", 7),
        ("memory_exactness", 3),
        ("admin", 7),
        ("archive", 5),
        ("instances", 6),
        ("crash", 6),
        ("rotation", 5),
        ("state_events", 6),
        ("state_cursors", 4),
        ("state_nonces", 3),
        ("state_limits", 4),
        ("state_person", 5),
        ("state_tasks", 5),
        ("state_usage", 4),
        ("state_keys", 4),
    ] {
        let found = report.group(group).unwrap_or_else(|| panic!("{group} ran"));
        assert_eq!(found.cases.len(), cases, "{found:?}");
    }
    let signed = certification.sign(b"the suite's test attest key");
    assert_eq!(signed["outcome"], "passed");
    assert_eq!(signed["suite"]["cases"], report.cases());
    if let Ok(path) = std::env::var("UMBEL_CERTIFICATION_OUT") {
        let text = serde_json::to_string_pretty(&signed).expect("the report as JSON");
        std::fs::write(&path, format!("{text}\n")).expect("writing the report");
    }
}

/// The host-state rows of the store backends review settled so far (#4539), outside the
/// certified groups until suite version 5 (#4543).
#[test]
fn the_settled_backend_rows_hold_on_the_embedded_backend() {
    let report = run_settled(&open_state);
    println!("{report}");
    report.assert_passed();
    assert!(
        report.skipped().is_empty(),
        "skipped: {:?}",
        report.skipped()
    );
}
