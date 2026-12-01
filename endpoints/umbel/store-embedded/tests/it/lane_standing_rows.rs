//! A lane row's pointer alone is never read as standing (records host specification, sections
//! 4.3 and 6.1; D160, D161), on the embedded backend, with rows written by hand: a record reads
//! affirmed only when the decision its lane row names is an affirmation, of the wording the row
//! holds now, made by the space's person. No service writes the rows these cases need, which is
//! the point: whatever leaves such a row behind, a read does not turn it into standing.

// Integration-test helpers fail by panicking; clippy exempts only `#[test]` bodies themselves.
use crate::support;
use rusqlite::Connection;
use serde_json::json;
use support::open_with;
use umbel_store::conformance::samples;
use umbel_store::lane::{
    Decision, FindOrder, LaneWrite, Pointer, RecordDecision, RecordDecl, RecordFind, Standing,
    StandingView,
};
use umbel_store::{Assurance, DocumentStore, Expect, ReaderFilter};
use umbel_store_embedded::StoreOptions;

const NS: &str = "notes";
const AT: &str = "2026-11-02T10:00:00.000Z";
const PERSON: &str = "human:local";

fn note() -> RecordDecl {
    RecordDecl {
        kind: "note".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/statement").unwrap()],
        keys: Vec::new(),
        matched: Some(0),
    }
}

fn everyone() -> ReaderFilter {
    ReaderFilter::tokens(["space"]).unwrap()
}

fn view(admit: &[Standing]) -> StandingView {
    StandingView {
        own: Vec::new(),
        command_writable: Vec::new(),
        person: vec![PERSON.to_owned()],
        admit: admit.to_vec(),
        levels: Vec::new(),
    }
}

fn all() -> StandingView {
    view(&[Standing::Unverified, Standing::Attested, Standing::Affirmed])
}

fn put(store: &dyn DocumentStore, id: &str, statement: &str) {
    store
        .put_declared_record(
            NS,
            &note(),
            id,
            json!({ "statement": statement }),
            samples::envelope(&["space"], "capture", AT),
            Expect::Absent,
            LaneWrite {
                evidence: None,
                flags: Vec::new(),
                model: None,
                quota: None,
                ..LaneWrite::default()
            },
            &everyone(),
        )
        .expect("a declared put");
}

fn affirm(store: &dyn DocumentStore, id: &str) -> u64 {
    store
        .decide_record(
            NS,
            &note(),
            id,
            RecordDecision {
                decision: Decision::Affirm,
                by: PERSON.to_owned(),
                at: AT.to_owned(),
                assurance: Assurance::terminal(),
                trace_id: None,
            },
            &all(),
            &everyone(),
        )
        .expect("affirm")
        .rev
        .expect("the affirmation took a revision")
}

fn standing(store: &dyn DocumentStore, id: &str) -> Standing {
    store
        .read_record(NS, &note(), id, &all(), &everyone())
        .expect("read")
        .expect("the record is readable")
        .label
        .expect("a label")
        .standing
}

/// How many records a call for affirmed records alone is given.
fn affirmed_total(store: &dyn DocumentStore) -> u64 {
    let query = RecordFind {
        kind: "note".to_owned(),
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        text: None,
        order: FindOrder::Id,
        after: None,
        limit: 200,
        total: true,
    };
    store
        .find_records(
            NS,
            &note(),
            &query,
            &view(&[Standing::Affirmed]),
            &everyone(),
        )
        .expect("find")
        .total
        .expect("a total")
}

#[test]
fn an_affirmation_is_of_the_wording_its_lane_row_holds_now() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let opened = open_with(dir.path(), "main", StoreOptions::default()).expect("opening");
    let store: &dyn DocumentStore = &*opened;
    put(store, "a", "Prune roses in late winter.");
    put(store, "b", "Roses want morning sun.");
    let a = affirm(store, "a");
    let b = affirm(store, "b");
    assert_eq!(standing(store, "a"), Standing::Affirmed);
    assert_eq!(affirmed_total(store), 2);
    let raw = Connection::open(dir.path().join("store").join("store.sqlite3")).expect("raw");
    let run = |sql: &str| {
        raw.execute_batch(sql).expect(sql);
    };
    let restore = format!(
        "UPDATE record_lane SET affirmed_seq = {a} WHERE id = 'a';
         UPDATE record_lane SET affirmed_seq = {b} WHERE id = 'b';"
    );

    // The lane row's wording is not the one the decision was made on: what a wording changed
    // behind the store's services would leave.
    let wording: String = raw
        .query_row(
            "SELECT wording_hash FROM record_lane WHERE id = 'a'",
            [],
            |r| r.get(0),
        )
        .expect("the wording hash");
    run("UPDATE record_lane SET wording_hash = 'sha256:0000' WHERE id = 'a'");
    assert_eq!(standing(store, "a"), Standing::Unverified);
    assert_eq!(standing(store, "b"), Standing::Affirmed);
    assert_eq!(affirmed_total(store), 1, "nor is it counted as affirmed");
    run(&format!(
        "UPDATE record_lane SET wording_hash = '{wording}' WHERE id = 'a'"
    ));
    assert_eq!(standing(store, "a"), Standing::Affirmed);

    // The row names another record's decision, which is of another wording.
    run(&format!(
        "UPDATE record_lane SET affirmed_seq = {b} WHERE id = 'a'"
    ));
    assert_eq!(standing(store, "a"), Standing::Unverified);
    assert_eq!(affirmed_total(store), 1);
    run(&restore);

    // The row names a decision that is not an affirmation.
    run(&format!(
        "UPDATE record_decisions SET decision = 'withdraw' WHERE seq = {a}"
    ));
    assert_eq!(standing(store, "a"), Standing::Unverified);
    assert_eq!(affirmed_total(store), 1);
    run(&format!(
        "UPDATE record_decisions SET decision = 'affirm' WHERE seq = {a}"
    ));

    // The row names a decision that is not stored: unverified, and no failure.
    run("UPDATE record_lane SET affirmed_seq = 99 WHERE id = 'a'");
    assert_eq!(standing(store, "a"), Standing::Unverified);
    assert_eq!(affirmed_total(store), 1);
    run(&restore);

    // The decision was made by someone who is not the space's person.
    run(&format!(
        "UPDATE record_decisions SET by = 'human:someone-else' WHERE seq = {a}"
    ));
    assert_eq!(standing(store, "a"), Standing::Unverified);
    assert_eq!(affirmed_total(store), 1);
    run(&format!(
        "UPDATE record_decisions SET by = '{PERSON}' WHERE seq = {a}"
    ));
    assert_eq!(standing(store, "a"), Standing::Affirmed);
    assert_eq!(affirmed_total(store), 2);
}

#[test]
fn stale_and_unindexed_archives_preserve_state_and_clear_unbound_stale_dependents() {
    use umbel_store::archive::ArchiveItem;
    use umbel_store::lane::{
        Evidence, LaneState, MatchVectors, MeaningState, OwnCollection, RecordMatch, match_digest,
    };
    use umbel_store::{ModelId, StoreAdmin};
    use umbel_store_embedded::EmbeddedBackend;

    let decl = RecordDecl {
        kind: "note".to_owned(),
        text: vec![Pointer::parse("/body").expect("body")],
        keys: Vec::new(),
        matched: Some(0),
        standing: true,
    };
    let model = ModelId::parse("emb-arch@0123456789abcdef").expect("model");
    let v = StandingView {
        own: vec![OwnCollection {
            id: "own".to_owned(),
            speaker: None,
        }],
        command_writable: Vec::new(),
        person: vec![PERSON.to_owned()],
        admit: vec![Standing::Unverified, Standing::Attested, Standing::Affirmed],
        levels: Vec::new(),
    };
    let r = everyone();

    // 1. Ready kind with only an unindexed record and zero decisions preserves Ready state across
    //    export/import with identical archive_digest.
    let src_dir = tempfile::tempdir().expect("src dir");
    let src = EmbeddedBackend::new(src_dir.path(), StoreOptions::default())
        .open_space_concrete("emb-unidx")
        .expect("open src");
    let mut env0 = samples::envelope(&["space"], "bad", AT);
    env0.space = "emb-unidx".to_owned();
    src.sqlite
        .put_record(
            NS,
            "note",
            "bad-only",
            json!({ "body": 123 }),
            env0,
            Expect::Absent,
        )
        .expect("put invalid");
    let rep = src
        .sqlite
        .reindex_records(NS, &decl, &|_| Vec::new(), None, false)
        .expect("reindex invalid");
    assert_eq!(rep.unindexed, 1);
    assert_eq!(
        src.sqlite.lane_state(NS, &decl).expect("src state"),
        LaneState::Ready
    );
    let snap = src.admin.snapshot().expect("src snap");
    let digest = snap.archive_digest().expect("digest");
    let mut items = Vec::new();
    snap.export(&mut |item| {
        items.push(item);
        Ok(())
    })
    .expect("export");
    drop(snap);

    let dst_dir = tempfile::tempdir().expect("dst dir");
    let dst = EmbeddedBackend::new(dst_dir.path(), StoreOptions::default())
        .open_space_concrete("emb-unidx")
        .expect("open dst");
    let mut iter = items.into_iter().map(Ok);
    dst.admin.import(&mut iter).expect("import unindexed");
    assert_eq!(
        dst.sqlite.lane_state(NS, &decl).expect("dst state"),
        LaneState::Ready,
        "embedded restore must keep Ready state for unindexed-only kind with zero decisions"
    );
    let dst_snap = dst.admin.snapshot().expect("dst snap");
    assert_eq!(dst_snap.archive_digest().expect("dst digest"), digest);
    drop(dst_snap);

    // 2. Older stale archive without `laneWordingHash`/`laneMatchDigest` for an un-affirmed edited
    //    record clears unproven evidence and vectors fail-closed on import.
    let s2_dir = tempfile::tempdir().expect("s2 dir");
    let s2 = EmbeddedBackend::new(s2_dir.path(), StoreOptions::default())
        .open_space_concrete("emb-stale")
        .expect("open s2");
    let mut doc = samples::document("own/src", &["space"], "src", "tr-d");
    doc.space = "emb-stale".to_owned();
    doc.envelope.space = "emb-stale".to_owned();
    let doc_meta = s2
        .sqlite
        .put_document_held(doc, Expect::Absent)
        .expect("doc");
    let mut env1 = samples::envelope(&["space"], "r1", AT);
    env1.space = "emb-stale".to_owned();
    s2.sqlite
        .put_declared_record(
            NS,
            &decl,
            "r1",
            json!({ "body": "original text" }),
            env1.clone(),
            Expect::Absent,
            LaneWrite {
                evidence: Some(Evidence {
                    doc: "own/src".to_owned(),
                    doc_hash: doc_meta.content_hash,
                    units: vec![1],
                    rule: "sentences/1".to_owned(),
                    speaker: None,
                    verbatim: true,
                }),
                ..LaneWrite::default()
            },
            &r,
        )
        .expect("put r1");
    s2.sqlite
        .put_record_vector(
            NS,
            &decl,
            "r1",
            &match_digest("original text").expect("digest"),
            &model,
            vec![1.0, 0.0, 0.0],
        )
        .expect("vec r1");
    s2.sqlite
        .put_record(
            NS,
            "note",
            "r1",
            json!({ "body": "edited text" }),
            env1,
            Expect::Any,
        )
        .expect("edit r1");
    let snap2 = s2.admin.snapshot().expect("snap2");
    let mut old_items = Vec::new();
    snap2
        .export(&mut |mut item| {
            if let ArchiveItem::Record {
                standing: Some(serde_json::Value::Object(ref mut map)),
                ..
            } = item
            {
                map.remove("laneWordingHash");
                map.remove("laneMatchDigest");
            }
            old_items.push(item);
            Ok(())
        })
        .expect("export stale");
    drop(snap2);

    let d2_dir = tempfile::tempdir().expect("d2 dir");
    let d2 = EmbeddedBackend::new(d2_dir.path(), StoreOptions::default())
        .open_space_concrete("emb-stale")
        .expect("open d2");
    let mut iter2 = old_items.into_iter().map(Ok);
    d2.admin.import(&mut iter2).expect("import old stale");
    d2.sqlite
        .reindex_records(NS, &decl, &|_| Vec::new(), None, false)
        .expect("reindex d2");
    let rec = d2
        .sqlite
        .read_record(NS, &decl, "r1", &v, &r)
        .expect("read r1")
        .expect("present");
    assert_eq!(rec.label.as_ref().unwrap().standing, Standing::Unverified);
    assert!(rec.label.as_ref().unwrap().source.is_none());
    let page = d2
        .sqlite
        .match_records(
            NS,
            &decl,
            &RecordMatch {
                kind: "note".to_owned(),
                texts: vec!["edited text".to_owned()],
                k: 5,
                keys: Vec::new(),
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            },
            Some(&MatchVectors {
                model,
                weight: 0.5,
                vectors: vec![vec![1.0, 0.0, 0.0]],
            }),
            &v,
            &r,
        )
        .expect("match d2");
    assert_eq!(page.meaning, MeaningState::Incomplete);

    // 3. Conflicting declarations for the same `(ns, kind)` in one archive are rejected
    //    atomically (leaving zero records written).
    let s3_dir = tempfile::tempdir().expect("s3 dir");
    let s3 = EmbeddedBackend::new(s3_dir.path(), StoreOptions::default())
        .open_space_concrete("emb-conflict")
        .expect("open s3");
    let mut env3 = samples::envelope(&["space"], "c", AT);
    env3.space = "emb-conflict".to_owned();
    for rid in ["c1", "c2"] {
        s3.sqlite
            .put_declared_record(
                NS,
                &decl,
                rid,
                json!({ "body": format!("text {rid}") }),
                env3.clone(),
                Expect::Absent,
                LaneWrite::default(),
                &r,
            )
            .expect("put c");
    }
    let alt_decl = RecordDecl {
        standing: false,
        ..decl
    };
    let snap3 = s3.admin.snapshot().expect("snap3");
    let mut conflict_items = Vec::new();
    snap3
        .export(&mut |mut item| {
            if let ArchiveItem::Record {
                ref id,
                standing: Some(serde_json::Value::Object(ref mut map)),
                ..
            } = item
                && id == "c2"
            {
                map.insert("decl".to_owned(), alt_decl.to_json());
            }
            conflict_items.push(item);
            Ok(())
        })
        .expect("export conflict");
    drop(snap3);

    let d3_dir = tempfile::tempdir().expect("d3 dir");
    let d3 = EmbeddedBackend::new(d3_dir.path(), StoreOptions::default())
        .open_space_concrete("emb-conflict")
        .expect("open d3");
    let mut iter3 = conflict_items.into_iter().map(Ok);
    let err = d3
        .admin
        .import(&mut iter3)
        .expect_err("embedded must reject conflicting declarations for one kind");
    assert!(matches!(err, umbel_store::StoreError::Invalid(_)));
    assert!(
        d3.sqlite
            .list_records(NS, "note", None, 10, &r)
            .expect("list")
            .items
            .is_empty()
    );
}
