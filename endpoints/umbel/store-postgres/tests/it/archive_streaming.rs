//! PostgreSQL streaming archive snapshot, digest, and import tests (#3702):
//! - multi-batch (>64 items per table) SQL-cursor snapshot export and single-pass
//!   `archive_digest` / `content_digest` parity;
//! - MVCC `REPEATABLE READ READ ONLY` isolation against concurrent writes occurring after
//!   `StoreAdmin::snapshot()` and before `export()` / `archive_digest()` / `content_digest()`;
//! - cursor cleanup on early `export()` sink error so subsequent calls on the same snapshot still
//!   succeed;
//! - mid-stream import failure after multiple committed batches rolls back the entire transaction
//!   atomically;
//! - non-canonical item ordering (`Graph` before `Document`, `MemoryKey` before `Memory`,
//!   out-of-order `Change` revisions) is refused and writes nothing (D253, #4808 review row 24),
//!   and the export's canonical order then imports cleanly with identical digests.

use std::sync::Arc;

use serde_json::json;
use umbel_store::admin::{CheckSeverity, StoreAdmin};
use umbel_store::archive::{ArchiveItem, SpaceDigests, archive_digest};
use umbel_store::conformance::{SPACE, samples};
use umbel_store::memory::{Confirm, Forget, ForgetSelector, MemoryStore, memory_content_hash};
use umbel_store::{
    Assurance, DocGraph, DocumentStore, Edge, Expect, GraphBatch, GraphStore, Node, ReaderFilter,
    StoreError,
};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, PgAdminConnection, PgDocumentStore,
    PgGraphStore, PgMemoryStore, PgPool, PgSpaceAdmin, PgSpaceContext, PostgresKeyring, SchemaName,
    TestKeyService, migrate_keyring, migrate_meta, migrate_space,
};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use crate::support::{open_runtime_and_admin, test_schema};

struct StreamingHarness {
    _content_cluster: PgCluster,
    _keyring_cluster: PgCluster,
    content_admin: PgAdminConnection,
    content_pool: PgPool,
    keyring: Arc<Keyring>,
    runtime_user: String,
    src_ctx: PgSpaceContext,
    src_docs: PgDocumentStore,
    src_graph: PgGraphStore,
    src_mem: PgMemoryStore,
    src_admin: PgSpaceAdmin,
}

impl StreamingHarness {
    fn new(space_id: &str) -> Self {
        let [content_cluster, keyring_cluster] =
            PgCluster::start_many().expect("content and keyring clusters");
        let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
        let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

        migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
        migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

        let schema = test_schema(space_id);
        migrate_space(
            &content_admin,
            &schema,
            content_cluster.runtime().user(),
            &format!("st-{space_id}"),
        )
        .expect("migrate_space");

        let ks = Arc::new(TestKeyService::new());
        let pg_kr = Arc::new(
            PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
        );
        let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
        let src_ctx = PgSpaceContext::new(
            content_pool.clone(),
            Arc::clone(&keyring),
            "main",
            space_id,
            schema,
            DEFAULT_ROTATE_HOURS,
        );
        src_ctx
            .key_admin()
            .initialize_epoch()
            .expect("init epoch 1");
        let src_docs = PgDocumentStore::new(src_ctx.clone());
        let src_graph = PgGraphStore::new(src_ctx.clone());
        let src_mem = PgMemoryStore::new(src_ctx.clone());
        let src_admin = PgSpaceAdmin::new(src_ctx.clone());
        let runtime_user = content_cluster.runtime().user().to_owned();
        Self {
            _content_cluster: content_cluster,
            _keyring_cluster: keyring_cluster,
            content_admin,
            content_pool,
            keyring,
            runtime_user,
            src_ctx,
            src_docs,
            src_graph,
            src_mem,
            src_admin,
        }
    }

    fn open_empty_target(
        &self,
        schema_key: &str,
        space_id: &str,
    ) -> (PgSpaceContext, PgSpaceAdmin) {
        let schema: SchemaName = test_schema(schema_key);
        migrate_space(
            &self.content_admin,
            &schema,
            &self.runtime_user,
            &format!("st-{schema_key}"),
        )
        .expect("migrate target space");
        let ctx = PgSpaceContext::new(
            self.content_pool.clone(),
            Arc::clone(&self.keyring),
            "main",
            space_id,
            schema,
            DEFAULT_ROTATE_HOURS,
        );
        ctx.key_admin().initialize_epoch().expect("init epoch 1");
        let admin = PgSpaceAdmin::new(ctx.clone());
        (ctx, admin)
    }

    /// Open a fresh empty target space on an isolated PostgreSQL cluster sharing the SAME
    /// `(backend_id, schema, epoch)` keyring entry as `self.src_ctx`, so PG-wrapped memory keys
    /// unwrap natively during streaming import without `carry_memory_keys_between_schemas`.
    fn open_same_keyring_empty_target(
        &self,
        space_id: &str,
        store_tag: &str,
    ) -> (PgCluster, PgSpaceContext, PgSpaceAdmin) {
        let cluster = PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
            .expect("target cluster");
        let (pool, admin_conn) = open_runtime_and_admin(&cluster);
        migrate_meta(&admin_conn, cluster.runtime().user()).expect("migrate target meta");
        let schema = test_schema(space_id);
        migrate_space(
            &admin_conn,
            &schema,
            cluster.runtime().user(),
            &format!("st-{store_tag}"),
        )
        .expect("migrate target space");
        let ctx = PgSpaceContext::new(
            pool,
            Arc::clone(&self.keyring),
            "main",
            space_id,
            schema,
            DEFAULT_ROTATE_HOURS,
        );
        ctx.key_admin()
            .initialize_epoch()
            .expect("init target epoch 1 from shared keyring");
        let admin = PgSpaceAdmin::new(ctx.clone());
        (cluster, ctx, admin)
    }
}

#[test]
fn streaming_snapshot_export_digests_mvcc_isolation_and_import_roundtrip() {
    let h = StreamingHarness::new(SPACE);

    // Seed >70 docs, records, graph origins, and memory records (+ 1 forgotten tombstone) so
    // every SQL cursor FETCH (64) and item batch (32) spans multiple batches.
    const COUNT: usize = 75;
    let mut last_doc_rev = 0;
    for i in 0..COUNT {
        let id = format!("notes/doc-{i:03}");
        let body = format!("streaming body payload #{i} with enough content to span multiple rows");
        let doc = samples::document(&id, &["space"], &body, &format!("tr-doc-{i:03}"));
        let _ = h
            .src_docs
            .put_document(doc, Expect::Absent)
            .expect("put doc");
        let env = samples::envelope(
            &["space"],
            &format!("tr-rec-{i:03}"),
            "2026-11-02T10:00:00.000Z",
        );
        let meta = h
            .src_docs
            .put_record(
                "plugin",
                "note",
                &format!("rec-{i:03}"),
                json!({ "idx": i, "label": format!("record-{i:03}") }),
                env,
                Expect::Absent,
            )
            .expect("put record");
        let rev = meta.rev;
        let graph = DocGraph {
            nodes: vec![Node {
                id: format!("n:{i:03}"),
                kind: "topic".to_owned(),
                label: format!("Topic {i}"),
            }],
            edges: vec![Edge {
                from: format!("n:{i:03}"),
                to: format!("n:{:03}", (i + 1) % COUNT),
                kind: "relates".to_owned(),
                weight: 1,
            }],
        };
        h.src_graph
            .apply(
                GraphBatch {
                    entries: vec![(id, Some(graph))],
                },
                rev,
            )
            .expect("apply graph");
        last_doc_rev = rev;
    }

    let mut mem_ids = Vec::with_capacity(COUNT);
    for i in 0..COUNT {
        let entry = samples::memory_entry(
            (i + 1) as u64,
            "human:alice",
            &["space"],
            &format!("Subject {i:03}"),
            &format!("Memory payload text for streaming item {i:03}"),
        );
        let id = entry.id.clone();
        let batch = samples::memory_batch(samples::MEMORY_AT + i as i64 * 1000, vec![entry]);
        h.src_mem.write(batch).expect("write memory");
        mem_ids.push(id);
    }
    // Forget one memory record so tombstones + outbox markers traverse the streaming path.
    h.src_mem
        .forget(Forget {
            owner: "human:alice".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![mem_ids[0].clone()]),
            at: samples::MEMORY_AT + 500_000,
            trace_id: Some("tr-forget-stream".to_owned()),
        })
        .expect("forget memory");

    // 1. Capture MVCC snapshot.
    let snap = h.src_admin.snapshot().expect("capture snapshot");
    let snap_heads = snap.heads();
    assert_eq!(snap_heads.documents, last_doc_rev);
    assert!(snap_heads.memory > COUNT as u64);

    // 2. Write additional rows AFTER snapshot() returns to prove pinned REPEATABLE READ isolation.
    let after_doc = samples::document(
        "notes/after-snapshot",
        &["space"],
        "must not appear in earlier snapshot",
        "tr-after-doc",
    );
    h.src_docs
        .put_document(after_doc, Expect::Absent)
        .expect("concurrent post-snapshot doc write");
    let after_mem = samples::memory_entry(
        9_999,
        "human:alice",
        &["space"],
        "After snapshot",
        "must not appear in earlier snapshot",
    );
    h.src_mem
        .write(samples::memory_batch(
            samples::MEMORY_AT + 1_000_000,
            vec![after_mem],
        ))
        .expect("concurrent post-snapshot memory write");

    // 3. Abort early exports specifically inside `ArchiveItem::Change` and
    //    `ArchiveItem::MemoryChange` so both `export_cursor_stream` cursors execute their
    //    `CLOSE` + savepoint rollback paths cleanly.
    let mut aborted_in_change = false;
    let change_abort_err = snap
        .export(&mut |item| {
            if matches!(item, ArchiveItem::Change { .. }) {
                aborted_in_change = true;
                return Err(StoreError::Io("simulated Change cursor abort".to_owned()));
            }
            Ok(())
        })
        .expect_err("Change sink abort must surface error");
    assert!(aborted_in_change);
    assert!(matches!(change_abort_err, StoreError::Io(_)));

    let mut aborted_in_mem_change = false;
    let mem_change_abort_err = snap
        .export(&mut |item| {
            if matches!(item, ArchiveItem::MemoryChange { .. }) {
                aborted_in_mem_change = true;
                return Err(StoreError::Io(
                    "simulated MemoryChange cursor abort".to_owned(),
                ));
            }
            Ok(())
        })
        .expect_err("MemoryChange sink abort must surface error");
    assert!(aborted_in_mem_change);
    assert!(matches!(mem_change_abort_err, StoreError::Io(_)));

    // 4. Full streaming export (including one re-entrant `snap.archive_digest()` call while the
    //    `Change` cursor is open) + streaming `archive_digest`, `content_digest`, and single-pass
    //    `digests()` on the SAME pinned snapshot must succeed, match exactly, and exclude
    //    post-snapshot writes.
    let mut exported = Vec::new();
    let mut reentrant_digest = None;
    snap.export(&mut |item| {
        if reentrant_digest.is_none() && matches!(item, ArchiveItem::Change { .. }) {
            reentrant_digest = Some(snap.archive_digest()?);
        }
        exported.push(item);
        Ok(())
    })
    .expect("full streaming export");

    assert!(
        !exported.iter().any(|item| matches!(
            item,
            ArchiveItem::Document { id, .. } if id == "notes/after-snapshot"
        )),
        "MVCC snapshot leaked post-snapshot document write"
    );
    let doc_count = exported
        .iter()
        .filter(|i| matches!(i, ArchiveItem::Document { .. }))
        .count();
    assert_eq!(doc_count, COUNT);

    let streamed_arch = snap.archive_digest().expect("streaming archive_digest");
    let ref_arch = archive_digest(&exported).expect("reference archive_digest");
    assert_eq!(streamed_arch, ref_arch);
    assert_eq!(
        reentrant_digest.expect("re-entrant archive_digest ran inside Change cursor"),
        streamed_arch
    );
    let streamed_cont = snap.content_digest().expect("streaming content_digest");
    let combined = snap.digests().expect("single-pass digests");
    assert_eq!(
        combined,
        SpaceDigests {
            archive: streamed_arch.clone(),
            content: streamed_cont.clone(),
        }
    );
    drop(snap);

    // 5. Mid-stream import error AFTER >32 items (first batch already sent to PostgreSQL) must
    //    roll back the entire write transaction cleanly, leaving the target space empty.
    let (dst_ctx, dst_admin) = h.open_empty_target("stream-target-rollback", SPACE);
    let mut failing_iter = exported
        .iter()
        .take(45)
        .cloned()
        .map(Ok)
        .chain(std::iter::once(Err(StoreError::Io(
            "simulated mid-stream read error".to_owned(),
        ))));
    let imp_err = dst_admin
        .import(&mut failing_iter)
        .expect_err("mid-stream error must abort import");
    assert!(matches!(imp_err, StoreError::Io(_)));
    let empty_snap = dst_admin.snapshot().expect("snapshot after rollback");
    assert_eq!(empty_snap.heads().documents, 0);
    assert_eq!(empty_snap.heads().memory, 0);
    drop(empty_snap);

    // 6. Non-canonical import order (Graph before Document, MemoryKey before Memory, reversed
    //    Change revisions) into that SAME rolled-back space is refused and writes nothing (D253);
    //    the canonical export then imports there and matches digests.
    let mut reordered = Vec::with_capacity(exported.len());
    let mut graphs = Vec::new();
    let mut docs = Vec::new();
    let mut records = Vec::new();
    let mut changes = Vec::new();
    let mut mem_keys = Vec::new();
    let mut memories = Vec::new();
    let mut rest = Vec::new();
    for item in exported.iter().cloned() {
        match item {
            ArchiveItem::Graph { .. } => graphs.push(item),
            ArchiveItem::Document { .. } => docs.push(item),
            ArchiveItem::Record { .. } => records.push(item),
            ArchiveItem::Change { .. } => changes.push(item),
            ArchiveItem::MemoryKey { .. } => mem_keys.push(item),
            ArchiveItem::Memory { .. } => memories.push(item),
            other => rest.push(other),
        }
    }
    changes.reverse();
    reordered.extend(graphs);
    reordered.extend(docs);
    reordered.extend(records);
    reordered.extend(changes);
    reordered.extend(mem_keys);
    reordered.extend(memories);
    reordered.extend(rest);

    // The source's epochs are carried first (#4539 row 26, D251: an import without its memory
    // keys is refused).
    umbel_store_postgres::carry_memory_keys_between_schemas(&h.src_ctx, &dst_ctx)
        .expect("carry memory keys to target schema");
    let mut reordered_iter = reordered.into_iter().map(Ok);
    let refused = dst_admin
        .import(&mut reordered_iter)
        .expect_err("a non-canonical import is refused");
    assert!(
        matches!(&refused, StoreError::Invalid(m) if m.contains("not in canonical ascending order")),
        "{refused:?}"
    );
    let empty_snap = dst_admin.snapshot().expect("snapshot after refusal");
    assert_eq!(empty_snap.heads().documents, 0);
    assert_eq!(empty_snap.heads().memory, 0);
    drop(empty_snap);
    let mut ok_iter = exported.iter().cloned().map(Ok);
    dst_admin
        .import(&mut ok_iter)
        .expect("streaming canonical import");

    let report = dst_admin.check().expect("check target");
    assert!(
        report
            .findings
            .iter()
            .all(|f| f.severity != CheckSeverity::Fail),
        "target space check reported failures: {:?}",
        report.findings
    );

    let dst_snap = dst_admin.snapshot().expect("target snapshot");
    assert_eq!(dst_snap.heads(), snap_heads);
    assert_eq!(
        dst_snap.archive_digest().expect("target archive_digest"),
        streamed_arch
    );
    assert_eq!(
        dst_snap.content_digest().expect("target content_digest"),
        streamed_cont
    );
}

#[test]
fn streaming_import_stage_then_bind_late_versions_writer_rollback_and_in_blocking() {
    let h = StreamingHarness::new(SPACE);

    // Seed 40 multi-version memory records (v1 + v2 -> >80 Memory items across multiple 32-item
    // batches), plus 40 documents so writer-side rollback spans >1 committed batch, plus 1
    // forgotten record.
    const COUNT: usize = 40;
    for i in 0..COUNT {
        let id = format!("notes/stage-{i:03}");
        let doc = samples::document(
            &id,
            &["space"],
            &format!("stage-bind document body #{i}"),
            &format!("tr-stage-doc-{i:03}"),
        );
        h.src_docs
            .put_document(doc, Expect::Absent)
            .expect("put doc");
    }

    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("space reader");
    let mut mem_ids = Vec::with_capacity(COUNT);
    for i in 0..COUNT {
        let v1 = samples::memory_entry(
            (i + 1) as u64,
            "human:alice",
            &["space"],
            &format!("Versioned subject {i:03}"),
            &format!("initial memory body v1 for item {i:03}"),
        );
        let id = v1.id.clone();
        let content_hash = memory_content_hash(&v1.subject, &v1.text)
            .as_str()
            .to_owned();
        h.src_mem
            .write(samples::memory_batch(
                samples::MEMORY_AT + i as i64 * 1000,
                vec![v1],
            ))
            .expect("write memory v1");

        // Confirm the record to create version 2, exercising multi-version staging, in-place
        // binding, and late-version key reload from PostgreSQL.
        h.src_mem
            .confirm(
                Confirm {
                    id: id.clone(),
                    at: samples::MEMORY_AT + 200_000 + i as i64 * 1000,
                    by: "human:alice".to_owned(),
                    equivalents: Vec::new(),
                    content_hash,
                    trace_id: Some(format!("tr-stage-confirm-{i:03}")),
                    assurance: Some(Assurance::terminal()),
                },
                &reader,
            )
            .expect("confirm memory v2");
        mem_ids.push(id);
    }
    h.src_mem
        .forget(Forget {
            owner: "human:alice".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![mem_ids[0].clone()]),
            at: samples::MEMORY_AT + 500_000,
            trace_id: Some("tr-stage-forget".to_owned()),
        })
        .expect("forget memory");

    let snap = h.src_admin.snapshot().expect("capture snapshot");
    let snap_heads = snap.heads();
    let expected_digests = snap.digests().expect("source digests");
    let mut canonical = Vec::new();
    snap.export(&mut |item| {
        canonical.push(item);
        Ok(())
    })
    .expect("canonical export");
    drop(snap);

    // A. Canonical order (`Memory` v1+v2 before `MemoryKey`) on a same-keyring target space:
    //    exercises staging pending rows in PostgreSQL and binding them in place without
    //    `carry_memory_keys_between_schemas`.
    let (_c1, _ctx1, admin1) = h.open_same_keyring_empty_target(SPACE, "stage-canon");
    let mut canon_iter = canonical.iter().cloned().map(Ok);
    admin1
        .import(&mut canon_iter)
        .expect("canonical stage-then-bind import");
    let report1 = admin1.check().expect("check stage-then-bind target");
    assert!(
        report1
            .findings
            .iter()
            .all(|f| f.severity != CheckSeverity::Fail),
        "canonical stage-then-bind target check failed: {:?}",
        report1.findings
    );
    let snap1 = admin1.snapshot().expect("snap1");
    assert_eq!(snap1.heads(), snap_heads);
    assert_eq!(snap1.digests().expect("snap1 digests"), expected_digests);
    drop(snap1);

    // B. Interleaved order: `MemoryChange` BEFORE `Memory`, then all `Memory` v1s, then all
    //    `MemoryKey`s, then all `Memory` v2s. Out of canonical order, so the import is refused and
    //    writes nothing (D253, #4808 review row 24).
    let mut mem_changes = Vec::new();
    let mut mem_v1 = Vec::new();
    let mut mem_keys = Vec::new();
    let mut mem_v2 = Vec::new();
    let mut others = Vec::new();
    for item in canonical.iter().cloned() {
        match item {
            ArchiveItem::MemoryChange { .. } => mem_changes.push(item),
            ArchiveItem::MemoryKey { .. } => mem_keys.push(item),
            ArchiveItem::Memory { version: 1, .. } => mem_v1.push(item),
            ArchiveItem::Memory { version: v, .. } if v >= 2 => mem_v2.push(item),
            other => others.push(other),
        }
    }
    assert!(mem_v1.len() >= COUNT - 1);
    assert!(mem_v2.len() >= COUNT - 1);
    let mut interleaved = Vec::with_capacity(canonical.len());
    interleaved.extend(mem_changes);
    interleaved.extend(mem_v1);
    interleaved.extend(mem_keys);
    interleaved.extend(mem_v2);
    interleaved.extend(others);

    let (_c2, _ctx2, admin2) = h.open_same_keyring_empty_target(SPACE, "stage-interleaved");
    let mut inter_iter = interleaved.into_iter().map(Ok);
    let refused = admin2
        .import(&mut inter_iter)
        .expect_err("an interleaved import is refused");
    assert!(
        matches!(&refused, StoreError::Invalid(m) if m.contains("not in canonical ascending order")),
        "{refused:?}"
    );
    let snap2 = admin2.snapshot().expect("snap2 after refusal");
    assert_eq!(snap2.heads().documents, 0);
    assert_eq!(snap2.heads().memory, 0);
    drop(snap2);

    // C. Writer-side mid-stream validation error AFTER batch 1 (>32 Documents) has already been
    //    inserted into PostgreSQL: a well-formed `Change` delete targeting a non-existent doc
    //    passes producer `item.validate()`, fails inside the async write tx (`ChangeLogCheck`),
    //    and rolls back all already-inserted rows atomically.
    let (_ctx3, admin3) = h.open_empty_target("stage-writer-rollback", SPACE);
    let mut bad_stream: Vec<ArchiveItem> = canonical
        .iter()
        .filter(|i| matches!(i, ArchiveItem::Document { .. }))
        .cloned()
        .collect();
    assert!(bad_stream.len() > 32);
    bad_stream.push(ArchiveItem::Change {
        rev: 1,
        change: "delete".to_owned(),
        target: "notes/does-not-exist".to_owned(),
        content_hash: Some(expected_digests.archive.as_str().to_owned()),
        at: "2026-11-02T10:00:00.000Z".to_owned(),
        trace_id: Some("tr-bad-delete".to_owned()),
        access: Some(vec!["space".to_owned()]),
        principal: None,
    });
    let mut bad_iter = bad_stream.into_iter().map(Ok);
    let writer_err = admin3
        .import(&mut bad_iter)
        .expect_err("writer-side invalid delete change must abort import");
    assert!(matches!(writer_err, StoreError::Invalid(_)));
    let snap3 = admin3.snapshot().expect("snap3 after writer rollback");
    assert_eq!(snap3.heads().documents, 0);
    assert_eq!(snap3.heads().memory, 0);
    drop(snap3);

    // D. Full streaming `import()` called from inside an outer Tokio `current_thread` runtime's
    //    `spawn_blocking` + `umbel_store::blocking::in_blocking` must complete cleanly without
    //    panicking on nested `block_on` / `blocking_send`.
    let (_c4, _ctx4, admin4) = h.open_same_keyring_empty_target(SPACE, "stage-in-blocking");
    let canonical_for_rt = canonical;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("outer current_thread runtime");
    let rt_digests = rt.block_on(async move {
        tokio::task::spawn_blocking(move || {
            umbel_store::blocking::in_blocking(|| {
                let mut iter = canonical_for_rt.into_iter().map(Ok);
                admin4.import(&mut iter)?;
                let snap = admin4.snapshot()?;
                snap.digests()
            })
        })
        .await
        .expect("spawn_blocking join")
    });
    assert_eq!(
        rt_digests.expect("in_blocking streaming import + digests"),
        expected_digests
    );
}
