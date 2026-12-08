//! Document-store and move rows (the record lane, the graph, the move marks) of the store backends
//! review's section 4,
//! settled on one answer (#4539) and pinned on both backends, the way `settled.rs` pins the
//! host-state rows.

use serde_json::json;
use umbel_store::admin::{FreezeMark, RetiredMark, StoreAdmin};
use umbel_store::conformance::samples;
use umbel_store::lane::{LaneWrite, Pointer, RecordDecl, derivation_refused};
use umbel_store::{
    Backend, Direction, DocGraph, DocumentStore, Edge, Expect, GraphBatch, GraphStore, Node,
    ReaderFilter, StoreError, summed_weight_overflows,
};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};
use umbel_store_postgres::{PgDocumentStore, PgGraphStore, PgSpaceAdmin};

use crate::pair::PgTestEnv;

/// Row 15. A declared write with the derivation reader is refused with one error on both
/// backends, `umbel_store::lane::derivation_refused`: the code was the same, the message not.
#[test]
fn row_15_a_derivation_writer_is_refused_with_one_error() {
    let decl = RecordDecl {
        kind: "claim".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/statement").expect("pointer")],
        keys: Vec::new(),
        matched: Some(0),
    };
    let put = |documents: &dyn DocumentStore| {
        documents
            .put_declared_record(
                "notes",
                &decl,
                "c1",
                json!({ "statement": "Tea is better than coffee" }),
                samples::envelope(&["space"], "settled", "2026-11-02T10:00:00.000Z"),
                Expect::Absent,
                LaneWrite::default(),
                &ReaderFilter::derivation(),
            )
            .map(|_| ())
    };
    let want = derivation_refused().to_string();

    let dir = tempfile::tempdir().unwrap();
    let embedded = EmbeddedBackend::new(dir.path().join("e"), StoreOptions::default())
        .open_space("main")
        .expect("embedded space");
    let pg = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let postgres = PgDocumentStore::new(pg.provision_space("main", cache.path()));

    for (backend, answer) in [
        ("embedded", put(&*embedded.documents)),
        ("postgres", put(&postgres)),
    ] {
        assert_eq!(
            answer.map_err(|e| e.to_string()),
            Err(want.clone()),
            "{backend}"
        );
    }
}

/// Row 17. An edge whose weights, summed over its readable origins, do not fit a signed 64-bit
/// integer is answered with one error on both backends, `umbel_store::summed_weight_overflows`:
/// PostgreSQL's own; embedded gave SQLite's message.
#[test]
fn row_17_an_overflowing_summed_edge_weight_is_one_error() {
    let read =
        |documents: &dyn DocumentStore, graph: &dyn GraphStore| -> [Result<(), StoreError>; 3] {
            let mut entries = Vec::new();
            for id in ["notes/a", "notes/b"] {
                documents
                    .put_document(
                        samples::document(id, &["space"], "Tea", "settled"),
                        Expect::Absent,
                    )
                    .expect("put_document");
                let node = |n: &str| Node {
                    id: n.to_owned(),
                    kind: "topic".to_owned(),
                    label: n.to_owned(),
                };
                entries.push((
                    id.to_owned(),
                    Some(DocGraph {
                        nodes: vec![node("topic:x"), node("topic:y")],
                        edges: vec![Edge {
                            from: "topic:x".to_owned(),
                            to: "topic:y".to_owned(),
                            kind: "about".to_owned(),
                            weight: i64::MAX as u64,
                        }],
                    }),
                ));
            }
            graph
                .apply(GraphBatch { entries }, documents.head().expect("head"))
                .expect("graph apply");
            let reader = ReaderFilter::tokens(["space"]).expect("reader");
            [
                graph.subgraph(&reader).map(|_| ()),
                graph
                    .neighbors("topic:x", &[], Direction::Out, 10, &reader)
                    .map(|_| ()),
                graph.edges_of_kind("about", 10, None, &reader).map(|_| ()),
            ]
        };
    let want = summed_weight_overflows().to_string();

    let dir = tempfile::tempdir().unwrap();
    let embedded = EmbeddedBackend::new(dir.path().join("e"), StoreOptions::default())
        .open_space("main")
        .expect("embedded space");
    let pg = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let ctx = pg.provision_space("main", cache.path());

    for (backend, answers) in [
        ("embedded", read(&*embedded.documents, &*embedded.graph)),
        (
            "postgres",
            read(&PgDocumentStore::new(ctx.clone()), &PgGraphStore::new(ctx)),
        ),
    ] {
        for (read, answer) in ["subgraph", "neighbors", "edges_of_kind"]
            .iter()
            .zip(answers)
        {
            assert_eq!(
                answer.map_err(|e| e.to_string()),
                Err(want.clone()),
                "{backend}, {read}"
            );
        }
    }
}

/// Row 23. A freeze or retired mark whose time is not a UTC instant in the `Z` form is refused on
/// both backends, by the one check in `umbel_store` (`FreezeMark::check`, `RetiredMark::check`):
/// PostgreSQL parsed the time but took an offset, embedded checked only that it was not empty.
#[test]
fn row_23_a_mark_time_that_is_not_an_instant_is_refused() {
    let freeze = |at: &str| FreezeMark {
        move_id: "mv-settled".to_owned(),
        target_backend: "pg1".to_owned(),
        frozen_at: at.to_owned(),
    };
    let retired = RetiredMark {
        move_id: "mv-settled".to_owned(),
        target_backend: "pg1".to_owned(),
        retired_at: "2026-12-08T10:00:00.000+00:00".to_owned(),
        completed: false,
    };

    let dir = tempfile::tempdir().unwrap();
    let embedded = EmbeddedBackend::new(dir.path().join("e"), StoreOptions::default())
        .open_space("main")
        .expect("embedded space");
    let pg = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let postgres = PgSpaceAdmin::new(pg.provision_space("main", cache.path()));
    let admins: [(&str, &dyn StoreAdmin); 2] =
        [("embedded", &*embedded.admin), ("postgres", &postgres)];

    for at in ["2026-13-45T10:00:00.000Z", "2026-12-08T10:00:00.000+00:00"] {
        let mark = freeze(at);
        let want = mark.check().expect_err("the mark is refused").to_string();
        for (backend, admin) in admins {
            assert_eq!(
                admin.freeze(mark.clone()).map_err(|e| e.to_string()),
                Err(want.clone()),
                "{backend}, frozenAt {at}"
            );
        }
    }
    let want = retired
        .check()
        .expect_err("the mark is refused")
        .to_string();
    for (backend, admin) in admins {
        assert_eq!(
            admin.retire(retired.clone()).map_err(|e| e.to_string()),
            Err(want.clone()),
            "{backend}, a retired mark"
        );
    }
}
