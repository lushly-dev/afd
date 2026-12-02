//! Multi-chunk PostgreSQL streaming archive export, digest, and import tests (#3702).
//!
//! Exercises every chunk/page boundary (`ROW_STREAM_CHUNK = 64`, `GRAPH_ORIGIN_CHUNK = 16`,
//! `MEMORY_STREAM_CHUNK = 64`, `IMPORT_BATCH_MAX_ITEMS = 64`), MVCC snapshot isolation during
//! streaming, early sink abort + snapshot reuse, mid-stream import rollback across flushed
//! batches, and both canonical and non-canonical (out-of-order) streaming imports.

use std::sync::Arc;

use serde_json::json;
use umbel_store::admin::{CheckSeverity, StoreAdmin};
use umbel_store::archive::{ArchiveItem, archive_digest};
use umbel_store::conformance::{SPACE, samples};
use umbel_store::lane::{
    Decision, LaneWrite, OwnCollection, Pointer, RecordDecision, RecordDecl, Standing, StandingView,
};
use umbel_store::memory::{Forget, ForgetSelector, Invalidate, InvalidationReason, MemoryStore};
use umbel_store::{
    Assurance, DocGraph, DocumentStore, Edge, Expect, GraphBatch, GraphStore, Node, ReaderFilter,
    StoreError,
};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, PgDocumentStore, PgGraphStore, PgMemoryStore,
    PgSpaceAdmin, PgSpaceContext, PostgresKeyring, TestKeyService, drop_space_schema,
    migrate_keyring, migrate_meta, migrate_space,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema};

#[test]
fn streaming_pg_archive_export_digests_and_import_across_chunk_boundaries() {
    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
    );
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));

    let schema = test_schema("stream-archive");
    let open_space = |fresh: bool| {
        if fresh {
            drop_space_schema(&content_admin, &schema).expect("drop_space_schema");
        }
        migrate_space(
            &content_admin,
            &schema,
            content_cluster.runtime().user(),
            "st-stream-archive",
        )
        .expect("migrate_space");
        let ctx = PgSpaceContext::new(
            content_pool.clone(),
            Arc::clone(&keyring),
            "main",
            SPACE,
            schema.clone(),
            DEFAULT_ROTATE_HOURS,
        );
        if !fresh {
            ctx.key_admin().initialize_epoch().expect("init epoch 1");
        }
        let docs = PgDocumentStore::new(ctx.clone());
        let graph = PgGraphStore::new(ctx.clone());
        let mem = PgMemoryStore::new(ctx.clone());
        let admin = PgSpaceAdmin::new(ctx.clone());
        (docs, graph, mem, admin)
    };

    let (src_docs, src_graph, src_mem, src_admin) = open_space(false);

    // 1. Populate > 256 documents (crossing `CURSOR_FETCH_BATCH = 256`, `ROW_STREAM_CHUNK = 64`,
    //    and `CHANGE_PAGE_SIZE = 64`, plus 3 deletes), > 64 declared lane records with decisions
    //    (exercising chunked `fetch_lane_standings_for_chunk` and `ROWS FROM (pg_catalog.unnest)`),
    //    > 16 graph origins, and > 64 memory records (+ 1 invalidated v2 + 1 forgotten tombstone).
    let reader = ReaderFilter::tokens(["space"]).expect("reader filter");
    let mut last_doc_rev = 0;
    for i in 0..265usize {
        let id = format!("notes/doc-{i:03}.md");
        let doc = samples::document(
            &id,
            &["space"],
            &format!("Streaming document payload #{i}"),
            "t-doc",
        );
        let receipt = src_docs.put_document(doc, Expect::Absent).expect("put doc");
        last_doc_rev = receipt.rev;
    }
    for i in 262..265usize {
        let id = format!("notes/doc-{i:03}.md");
        let env = samples::envelope(&["space"], "t-del", "2026-11-29T12:00:00.000Z");
        let rev = src_docs
            .delete_document(&id, Expect::Any, env)
            .expect("delete doc");
        last_doc_rev = rev;
    }

    let decl = RecordDecl {
        kind: "note".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/label").expect("pointer")],
        keys: Vec::new(),
        matched: Some(0),
    };
    let view = StandingView {
        own: vec![OwnCollection {
            id: "notes".to_owned(),
            speaker: None,
        }],
        command_writable: Vec::new(),
        person: vec!["human:ada".to_owned()],
        admit: vec![Standing::Affirmed, Standing::Attested, Standing::Unverified],
        levels: Vec::new(),
    };
    for i in 0..75usize {
        let id = format!("rec-{i:03}");
        let mut env = samples::envelope(&["space"], "t-rec", "2026-11-29T12:00:00.000Z");
        env.principal = Some("human:ada".to_owned());
        src_docs
            .put_declared_record(
                "plugin-a",
                &decl,
                &id,
                json!({ "idx": i, "label": format!("record-{i}") }),
                env,
                Expect::Absent,
                LaneWrite::default(),
                &reader,
            )
            .expect("put declared record");
        if i % 10 == 0 {
            src_docs
                .decide_record(
                    "plugin-a",
                    &decl,
                    &id,
                    RecordDecision {
                        decision: Decision::Affirm,
                        by: "human:ada".to_owned(),
                        at: "2026-11-29T12:01:00.000Z".to_owned(),
                        assurance: Assurance::terminal(),
                        trace_id: Some("t-dec".to_owned()),
                    },
                    &view,
                    &reader,
                )
                .expect("decide record");
        }
    }

    let mut graph_entries = Vec::new();
    for i in 0..25usize {
        let origin = format!("notes/doc-{i:03}.md");
        graph_entries.push((
            origin.clone(),
            Some(DocGraph {
                nodes: vec![Node {
                    id: format!("node:{i:03}"),
                    kind: "topic".to_owned(),
                    label: format!("Topic {i}"),
                }],
                edges: vec![Edge {
                    from: format!("node:{i:03}"),
                    to: format!("node:{:03}", (i + 1) % 25),
                    kind: "relates".to_owned(),
                    weight: 1,
                }],
            }),
        ));
    }
    src_graph
        .apply(
            GraphBatch {
                entries: graph_entries,
            },
            last_doc_rev,
        )
        .expect("apply graph");

    let mut mem_ids = Vec::new();
    for i in 0..75u64 {
        let entry = samples::memory_entry(
            i + 1,
            "human:ada",
            &["space"],
            &format!("subj-{i:03}"),
            &format!("Streaming memory text number {i}"),
        );
        let receipt = src_mem
            .write(samples::memory_batch(
                samples::MEMORY_AT + i as i64,
                vec![entry],
            ))
            .expect("write memory");
        mem_ids.push(receipt.entries[0].id.clone());
    }
    // Create a multi-version record and a tombstone.
    src_mem
        .invalidate(
            Invalidate {
                id: mem_ids[0].clone(),
                at: samples::MEMORY_AT + 1000,
                valid_until: samples::MEMORY_AT + 1000,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Wrong,
                note: Some("v2".to_owned()),
                expect_version: None,
                trace_id: Some("t-inv".to_owned()),
            },
            &reader,
        )
        .expect("invalidate mem 0");
    src_mem
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![mem_ids[1].clone()]),
            at: samples::MEMORY_AT + 2000,
            trace_id: Some("t-fg".to_owned()),
        })
        .expect("forget mem 1");

    // 2. Capture pinned MVCC snapshot, then write post-snapshot rows that must NOT leak into it.
    let snap = src_admin.snapshot().expect("capture snapshot");
    src_docs
        .put_document(
            samples::document(
                "notes/after-snap.md",
                &["space"],
                "post-snapshot",
                "t-after",
            ),
            Expect::Absent,
        )
        .expect("put post-snapshot doc");

    // Early sink abort mid-stream must leave the pinned snapshot reusable.
    let mut seen_before_abort = 0usize;
    let abort_err = snap.export(&mut |_item| {
        seen_before_abort += 1;
        if seen_before_abort == 10 {
            return Err(StoreError::Io("intentional sink abort".to_owned()));
        }
        Ok(())
    });
    assert!(matches!(abort_err, Err(StoreError::Io(_))));
    assert_eq!(seen_before_abort, 10);

    // Full streaming export + streaming archive_digest / content_digest on the same snapshot.
    let mut exported: Vec<ArchiveItem> = Vec::new();
    snap.export(&mut |item| {
        exported.push(item);
        Ok(())
    })
    .expect("stream export after abort");

    for pair in exported.windows(2) {
        assert!(
            pair[0].sort_key() < pair[1].sort_key(),
            "exported items must stay in strictly ascending canonical order"
        );
    }
    assert!(
        !exported
            .iter()
            .any(|i| matches!(i, ArchiveItem::Document { id, .. } if id == "notes/after-snap.md")),
        "post-snapshot write must not appear in pinned MVCC snapshot"
    );

    let src_arch = snap.archive_digest().expect("streamed archive_digest");
    let src_cont = snap.content_digest().expect("streamed content_digest");
    assert_eq!(
        src_arch,
        archive_digest(&exported).expect("reference archive_digest")
    );
    drop(snap);

    // 3. Mid-stream iterator failure after crossing the 64-item batch boundary must roll back
    //    cleanly so the target space stays empty and accepts a subsequent valid import.
    let (_dst1_docs, _dst1_graph, _dst1_mem, dst1_admin) = open_space(true);
    let mut failing_iter = exported
        .iter()
        .take(80)
        .cloned()
        .map(Ok)
        .chain(std::iter::once(Err(StoreError::Io(
            "mid-stream network error".to_owned(),
        ))));
    let import_err = dst1_admin.import(&mut failing_iter);
    assert!(matches!(import_err, Err(StoreError::Io(_))));

    // Canonical streaming import into dst1 (memory arrives before memory-keys -> binds in place!).
    let mut canonical_iter = exported.iter().cloned().map(Ok);
    dst1_admin
        .import(&mut canonical_iter)
        .expect("canonical streaming import");
    let dst1_snap = dst1_admin.snapshot().expect("dst1 snapshot");
    assert_eq!(dst1_snap.archive_digest().unwrap(), src_arch);
    assert_eq!(dst1_snap.content_digest().unwrap(), src_cont);
    drop(dst1_snap);
    let report1 = dst1_admin.check().expect("dst1 check");
    assert!(
        !report1
            .findings
            .iter()
            .any(|f| f.severity == CheckSeverity::Fail),
        "dst1 check findings: {:?}",
        report1.findings
    );

    // 4. Reversed / non-canonical streaming import into dst2 (Graph before Document,
    //    MemoryChange & MemoryKey before Memory, reversed Change revs, and interleaved versions
    //    of `mem_ids[0]` separated by another memory record so `load_live_record_cols_in_tx` runs).
    let (_dst2_docs, _dst2_graph, _dst2_mem, dst2_admin) = open_space(true);
    let mut non_canonical: Vec<ArchiveItem> = exported.iter().rev().cloned().collect();
    if let Some(pos) = non_canonical
        .iter()
        .position(|i| matches!(i, ArchiveItem::Memory { id, version: 1, .. } if id == &mem_ids[0]))
    {
        let v1_item = non_canonical.remove(pos);
        non_canonical.push(v1_item);
    }
    let mut reversed_iter = non_canonical.into_iter().map(Ok);
    dst2_admin
        .import(&mut reversed_iter)
        .expect("non-canonical reversed streaming import");
    let dst2_snap = dst2_admin.snapshot().expect("dst2 snapshot");
    assert_eq!(dst2_snap.archive_digest().unwrap(), src_arch);
    assert_eq!(dst2_snap.content_digest().unwrap(), src_cont);
    drop(dst2_snap);
    let report2 = dst2_admin.check().expect("dst2 check");
    assert!(
        !report2
            .findings
            .iter()
            .any(|f| f.severity == CheckSeverity::Fail),
        "dst2 check findings: {:?}",
        report2.findings
    );
}
