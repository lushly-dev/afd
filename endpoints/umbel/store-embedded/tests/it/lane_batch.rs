//! `put_declared_records` on the embedded backend is one transaction (#4534, the records host
//! specification's M3): a failure of the store at a later item leaves the earlier ones
//! unwritten, and an item refused in its checks writes nothing of itself, not even its kind's
//! declaration row. The suite's `lane` case holds every backend to the rest; these two need the
//! raw database, which only this backend has.

use crate::support;
use rusqlite::Connection;
use serde_json::json;
use support::open_with;
use umbel_store::conformance::samples;
use umbel_store::lane::{DeclaredPutItem, LaneWrite, Pointer, RecordDecl};
use umbel_store::{DocumentStore, Expect, ReaderFilter, StoreError};
use umbel_store_embedded::StoreOptions;

const NS: &str = "notes";
const AT: &str = "2026-11-02T10:00:00.000Z";

fn decl(kind: &str) -> RecordDecl {
    RecordDecl {
        kind: kind.to_owned(),
        standing: false,
        text: vec![Pointer::parse("/statement").unwrap()],
        keys: Vec::new(),
        matched: Some(0),
    }
}

fn item(kind: &str, id: &str, expect: Expect) -> DeclaredPutItem {
    DeclaredPutItem {
        decl: decl(kind),
        id: id.to_owned(),
        body: json!({ "statement": format!("Mulch bed {id} in spring.") }),
        envelope: samples::envelope(&["space"], "batch", AT),
        expect,
        lane: LaneWrite::default(),
    }
}

fn everyone() -> ReaderFilter {
    ReaderFilter::tokens(["space"]).unwrap()
}

fn count(raw: &Connection, sql: &str) -> i64 {
    raw.query_row(sql, [], |r| r.get(0)).unwrap()
}

#[test]
fn a_store_failure_at_a_later_item_leaves_the_earlier_ones_unwritten() {
    let dir = tempfile::tempdir().unwrap();
    let store = open_with(dir.path(), "main", StoreOptions::default()).expect("opening");
    store
        .put_declared_record(
            NS,
            &decl("note"),
            "first",
            json!({ "statement": "Water the beds at dawn." }),
            samples::envelope(&["space"], "before", AT),
            Expect::Absent,
            LaneWrite::default(),
            &everyone(),
        )
        .expect("a put before the batch");
    let raw = Connection::open(dir.path().join("store").join("store.sqlite3")).expect("raw");
    raw.execute_batch(
        "CREATE TRIGGER fail_boom BEFORE INSERT ON records WHEN NEW.id = 'boom'
         BEGIN SELECT RAISE(ABORT, 'a failure of the store'); END;",
    )
    .unwrap();
    let before = (
        count(&raw, "SELECT COUNT(*) FROM records"),
        count(&raw, "SELECT COUNT(*) FROM record_lane"),
        count(&raw, "SELECT COUNT(*) FROM changes"),
    );
    let answer = store.put_declared_records(
        NS,
        vec![
            item("note", "a", Expect::Absent),
            item("note", "boom", Expect::Absent),
            item("note", "c", Expect::Absent),
        ],
        &everyone(),
    );
    assert!(
        answer.is_err(),
        "a failure of the store ends the batch: {answer:?}"
    );
    assert_eq!(
        (
            count(&raw, "SELECT COUNT(*) FROM records"),
            count(&raw, "SELECT COUNT(*) FROM record_lane"),
            count(&raw, "SELECT COUNT(*) FROM changes"),
        ),
        before,
        "nothing of the batch was written, not even the item before the failure"
    );
    // The same items without the failing one commit together.
    raw.execute_batch("DROP TRIGGER fail_boom;").unwrap();
    let answer = store
        .put_declared_records(
            NS,
            vec![
                item("note", "a", Expect::Absent),
                item("note", "c", Expect::Absent),
            ],
            &everyone(),
        )
        .expect("the batch");
    assert!(answer.iter().all(Result::is_ok), "{answer:?}");
    assert_eq!(count(&raw, "SELECT COUNT(*) FROM records"), before.0 + 2);
}

#[test]
fn a_refused_item_of_a_new_kind_leaves_no_declaration_row() {
    let dir = tempfile::tempdir().unwrap();
    let store = open_with(dir.path(), "main", StoreOptions::default()).expect("opening");
    let answer = store
        .put_declared_records(
            NS,
            vec![
                // Refused in its checks, after step 7.1 would have claimed the kind.
                item("bed", "missing", Expect::Rev(7)),
                item("note", "a", Expect::Absent),
            ],
            &everyone(),
        )
        .expect("the batch");
    assert!(
        matches!(
            answer[0],
            Err(StoreError::Conflict { .. } | StoreError::NotFound)
        ),
        "{answer:?}"
    );
    assert!(answer[1].is_ok(), "the item after it goes on: {answer:?}");
    let raw = Connection::open(dir.path().join("store").join("store.sqlite3")).expect("raw");
    assert_eq!(
        count(&raw, "SELECT COUNT(*) FROM record_kinds WHERE kind = 'bed'"),
        0,
        "the refused put claimed no declaration"
    );
    assert_eq!(
        count(
            &raw,
            "SELECT COUNT(*) FROM record_kinds WHERE kind = 'note'"
        ),
        1
    );
}
