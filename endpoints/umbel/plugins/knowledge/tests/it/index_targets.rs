//! Link-target existence batching, in-run reuse, >1,000-id chunking, and sealed-caller
//! non-leakage in `knowledge-index` (#5996).

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use umbel_sdk::{
    CallContext, ClockServices, CollectionInfo, CollectionMeta, ConfigServices, ContentServices,
    ContentWriteServices, Cx, DeriveServices, DocumentServices, DocumentWriteServices,
    EventServices, GraphServices, GraphWriteServices, HostError, IndexServices, IndexWriteServices,
    LogServices, MaintenanceServices, MemoryServices, MemoryWriteServices, PackServices, Plugin,
    RandomServices, ReaderServices, RecordServices, RecordWriteServices,
};
use umbel_store::conformance::samples;
use umbel_store::{
    Change, ChunkHit, Direction, DocMeta, Document, DocumentStore, Edge, EdgeKey, Expect,
    GraphBatch, GraphStore, IndexChunk, IndexQuery, IndexWriterSession, ListQuery, Node, Page,
    ReaderFilter, Rev, SearchIndex, StoreError, Subgraph,
};
use umbel_store_embedded::{SqliteStore, StoreOptions, TantivyIndex};

fn map_err(err: StoreError) -> HostError {
    match err {
        StoreError::Invalid(m) => HostError::Invalid(m),
        StoreError::Busy => HostError::Busy("busy".to_owned()),
        StoreError::Corrupt(m) => HostError::Corrupt(m),
        StoreError::Io(m) => HostError::Io(m),
        StoreError::NotFound => HostError::NotFound("not found".to_owned()),
        StoreError::TooLarge(m) => HostError::TooLarge(m),
        StoreError::Conflict { current } => HostError::Conflict { current },
        other => HostError::Io(other.to_string()),
    }
}

#[derive(Default)]
struct Counts {
    derive_doc_calls: AtomicUsize,
    derive_exists_calls: AtomicUsize,
    derive_exists_batches: Mutex<Vec<Vec<String>>>,
    doc_list_calls: AtomicUsize,
    doc_exists_calls: AtomicUsize,
    doc_exists_batches: Mutex<Vec<Vec<String>>>,
}

impl Counts {
    fn reset(&self) {
        self.derive_doc_calls.store(0, Ordering::Relaxed);
        self.derive_exists_calls.store(0, Ordering::Relaxed);
        self.derive_exists_batches.lock().expect("lock").clear();
        self.doc_list_calls.store(0, Ordering::Relaxed);
        self.doc_exists_calls.store(0, Ordering::Relaxed);
        self.doc_exists_batches.lock().expect("lock").clear();
    }
}

#[derive(Clone)]
struct CountingHost {
    store: Arc<SqliteStore>,
    index: Arc<TantivyIndex>,
    reader: ReaderFilter,
    tokens: Vec<String>,
    counts: Arc<Counts>,
}

impl ConfigServices for CountingHost {
    fn config(&self) -> Result<Value, HostError> {
        Ok(json!({}))
    }
}
impl LogServices for CountingHost {}
impl EventServices for CountingHost {}
impl ClockServices for CountingHost {
    fn now_ms(&self) -> Result<i64, HostError> {
        Ok(1_798_243_200_000)
    }
}
impl RandomServices for CountingHost {}
impl ContentWriteServices for CountingHost {}
impl DocumentWriteServices for CountingHost {}
impl RecordServices for CountingHost {}
impl RecordWriteServices for CountingHost {}
impl MemoryServices for CountingHost {}
impl MemoryWriteServices for CountingHost {}
impl ReaderServices for CountingHost {}
impl MaintenanceServices for CountingHost {
    fn checkpoint(&self, _space: &str) -> Result<(), HostError> {
        Ok(())
    }
}

impl PackServices for CountingHost {
    fn pack_list(&self, pack: &str) -> Result<Vec<String>, HostError> {
        if pack == "ranking" {
            Ok(vec!["data/ranking.toml".to_owned()])
        } else {
            Err(HostError::NotFound(format!("unknown pack `{pack}`")))
        }
    }

    fn pack_read(&self, pack: &str, path: &str) -> Result<Vec<u8>, HostError> {
        if pack == "ranking" && path == "data/ranking.toml" {
            Ok(include_bytes!("../../packs/ranking/data/ranking.toml").to_vec())
        } else {
            Err(HostError::NotFound(format!("unknown `{pack}/{path}`")))
        }
    }
}

impl ContentServices for CountingHost {
    fn content_collections(&self, _space: &str) -> Result<Vec<CollectionInfo>, HostError> {
        Ok(vec![CollectionInfo {
            id: "handbook".to_owned(),
            kind: "markdown".to_owned(),
            include: vec!["**/*.md".to_owned()],
            exclude: Vec::new(),
            access: vec!["space".to_owned()],
            sensitivity: "internal".to_owned(),
            default_type: "note".to_owned(),
            strict: false,
            max_file_bytes: 1_048_576,
            source: "files".to_owned(),
        }])
    }
}

impl DocumentServices for CountingHost {
    fn doc_get(&self, _space: &str, id: &str) -> Result<Option<Document>, HostError> {
        self.store.get_document(id, &self.reader).map_err(map_err)
    }

    fn doc_exists(&self, _space: &str, ids: &[String]) -> Result<BTreeSet<String>, HostError> {
        self.counts.doc_exists_calls.fetch_add(1, Ordering::Relaxed);
        self.counts
            .doc_exists_batches
            .lock()
            .expect("lock")
            .push(ids.to_vec());
        self.store
            .documents_exist(ids, &self.reader)
            .map_err(map_err)
    }

    fn doc_list(&self, _space: &str, query: &ListQuery) -> Result<Page<DocMeta>, HostError> {
        self.counts.doc_list_calls.fetch_add(1, Ordering::Relaxed);
        self.store
            .list_documents(query, &self.reader)
            .map_err(map_err)
    }

    fn doc_changes(
        &self,
        _space: &str,
        after: u64,
        limit: u32,
        trace: Option<&str>,
    ) -> Result<Vec<Change>, HostError> {
        self.store
            .changes(after, limit, &self.reader, trace)
            .map_err(map_err)
    }

    fn doc_position(&self, _space: &str, rev: Rev) -> Result<Value, HostError> {
        Ok(json!(rev))
    }

    fn reader_tokens(&self, _space: &str) -> Result<Vec<String>, HostError> {
        Ok(self.tokens.clone())
    }

    fn readable_collections(&self, _space: &str) -> Result<Vec<CollectionMeta>, HostError> {
        Ok(vec![CollectionMeta {
            id: "handbook".to_owned(),
            kind: "markdown".to_owned(),
            access: vec!["space".to_owned()],
            sensitivity: "internal".to_owned(),
        }])
    }
}

impl IndexServices for CountingHost {
    fn index_search(&self, _space: &str, query: &IndexQuery) -> Result<Vec<ChunkHit>, HostError> {
        self.index.search(query, &self.reader).map_err(map_err)
    }

    fn index_chunks(&self, _space: &str, doc: &str) -> Result<Vec<IndexChunk>, HostError> {
        self.index.chunks(doc, &self.reader).map_err(map_err)
    }

    fn index_applied(&self, _space: &str) -> Result<Rev, HostError> {
        self.index.applied().map_err(map_err)
    }
}

impl IndexWriteServices for CountingHost {
    fn index_writer(&self, _space: &str) -> Result<Box<dyn IndexWriterSession>, HostError> {
        self.index.writer().map_err(map_err)
    }
}

impl GraphServices for CountingHost {
    fn graph_neighbors(
        &self,
        _space: &str,
        node: &str,
        kinds: &[String],
        direction: Direction,
        limit: u32,
    ) -> Result<Vec<Edge>, HostError> {
        self.store
            .neighbors(node, kinds, direction, limit, &self.reader)
            .map_err(map_err)
    }

    fn graph_nodes(&self, _space: &str, ids: &[String]) -> Result<Vec<Node>, HostError> {
        self.store.nodes(ids, &self.reader).map_err(map_err)
    }

    fn graph_edges(
        &self,
        _space: &str,
        kind: &str,
        after: Option<&EdgeKey>,
        limit: u32,
    ) -> Result<Vec<Edge>, HostError> {
        self.store
            .edges_of_kind(kind, limit, after, &self.reader)
            .map_err(map_err)
    }

    fn graph_subgraph(&self, _space: &str) -> Result<Subgraph, HostError> {
        self.store.subgraph(&self.reader).map_err(map_err)
    }

    fn graph_applied(&self, _space: &str) -> Result<Rev, HostError> {
        self.store.applied().map_err(map_err)
    }
}

impl GraphWriteServices for CountingHost {
    fn graph_apply(&self, _space: &str, batch: GraphBatch, applied: Rev) -> Result<(), HostError> {
        self.store.apply(batch, applied).map_err(map_err)
    }
}

impl DeriveServices for CountingHost {
    fn derive_changes(
        &self,
        _space: &str,
        after: Rev,
        limit: u32,
    ) -> Result<Vec<Change>, HostError> {
        self.store
            .changes(after, limit, &ReaderFilter::derivation(), None)
            .map_err(map_err)
    }

    fn derive_document(&self, _space: &str, id: &str) -> Result<Option<Document>, HostError> {
        self.counts.derive_doc_calls.fetch_add(1, Ordering::Relaxed);
        self.store
            .get_document(id, &ReaderFilter::derivation())
            .map_err(map_err)
    }

    fn derive_documents_exist(
        &self,
        _space: &str,
        ids: &[String],
    ) -> Result<BTreeSet<String>, HostError> {
        self.counts
            .derive_exists_calls
            .fetch_add(1, Ordering::Relaxed);
        self.counts
            .derive_exists_batches
            .lock()
            .expect("lock")
            .push(ids.to_vec());
        self.store
            .documents_exist(ids, &ReaderFilter::derivation())
            .map_err(map_err)
    }

    fn derive_head(&self, _space: &str) -> Result<Rev, HostError> {
        self.store.head().map_err(map_err)
    }
}

fn open_harness() -> (
    tempfile::TempDir,
    Arc<SqliteStore>,
    CountingHost,
    Arc<Counts>,
) {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Arc::new(
        SqliteStore::open(
            &dir.path().join("space.sqlite3"),
            "main",
            StoreOptions::default(),
        )
        .expect("open sqlite"),
    );
    let index = Arc::new(
        TantivyIndex::open(&dir.path().join("index"), "main", StoreOptions::default())
            .expect("open tantivy"),
    );
    let counts = Arc::new(Counts::default());
    let host = CountingHost {
        store: Arc::clone(&store),
        index,
        reader: ReaderFilter::tokens(["space"]).expect("outsider"),
        tokens: vec!["space".to_owned()],
        counts: Arc::clone(&counts),
    };
    (dir, store, host, counts)
}

fn run_idx(host: &CountingHost, rebuild: bool, sealed: bool) -> Value {
    let call = CallContext {
        space: Some("main".to_owned()),
        spaces: vec!["main".to_owned()],
        sealed_positions: sealed,
        ..CallContext::default()
    };
    let mut cx = Cx::new(call, host.clone());
    let out = umbel_plugin_knowledge::plugin()
        .handle(
            "knowledge-index",
            json!({ "space": "main", "rebuild": rebuild }),
            &mut cx,
        )
        .into_value();
    assert_eq!(out["success"], json!(true), "{out}");
    out["data"].clone()
}

#[test]
fn knowledge_index_reuses_loaded_docs_and_batches_external_link_targets() {
    let (_dir, store, host, counts) = open_harness();

    for i in 0..4 {
        store
            .put_document(
                samples::document(&format!("handbook/t-{i}"), &["space"], "# Target\n", "t1"),
                Expect::Absent,
            )
            .expect("put public target");
    }
    store
        .put_document(
            samples::document("handbook/secret", &["group:platform"], "# Secret\n", "t1"),
            Expect::Absent,
        )
        .expect("put secret target");

    // Initial index of the 5 target docs.
    run_idx(&host, false, false);

    // Add hub linking all 4 public targets, the 1 secret target, and 2 missing targets.
    let hub_md = "# Hub\n\n\
        - [t0](t-0.md)\n- [t1](t-1.md)\n- [t2](t-2.md)\n- [t3](t-3.md)\n\
        - [sec](secret.md)\n- [m1](missing-1.md)\n- [m2](missing-2.md)\n";
    store
        .put_document(
            samples::document("handbook/hub", &["space"], hub_md, "t2"),
            Expect::Absent,
        )
        .expect("put hub");

    // 1. Incremental unsealed: 1 derive_document (hub only) + 1 batched derive_documents_exist.
    counts.reset();
    let inc = run_idx(&host, false, false);
    assert_eq!(inc["graph"]["brokenLinks"], json!(2));
    assert_eq!(inc["graph"]["brokenLinksComplete"], json!(true));
    assert_eq!(
        counts.derive_doc_calls.load(Ordering::Relaxed),
        1,
        "link targets must never trigger derive_document"
    );
    assert_eq!(
        counts.derive_exists_calls.load(Ordering::Relaxed),
        1,
        "all external targets must be checked in one batch"
    );
    assert_eq!(
        counts.derive_exists_batches.lock().expect("lock")[0].len(),
        7
    );

    // 2. Rebuild unsealed: all 6 stored docs loaded in-run, so only the 2 missing targets
    //    are checked via derive_documents_exist (zero duplicate derive_document calls).
    counts.reset();
    let reb = run_idx(&host, true, false);
    assert_eq!(reb["graph"]["brokenLinks"], json!(2));
    assert_eq!(
        counts.derive_doc_calls.load(Ordering::Relaxed),
        6,
        "rebuild must reuse all 5 in-run targets without extra derive_document calls"
    );
    assert_eq!(counts.derive_exists_calls.load(Ordering::Relaxed), 1);
    assert_eq!(
        counts.derive_exists_batches.lock().expect("lock")[0],
        vec![
            "handbook/missing-1".to_owned(),
            "handbook/missing-2".to_owned()
        ]
    );

    // 3. Incremental sealed: secret target counts as broken for outsider (3 broken total),
    //    with 0 derive_documents_exist calls, 0 doc_list calls, and 1 batched doc_exists call.
    store
        .put_document(
            samples::document("handbook/hub", &["space"], &format!("{hub_md}\n"), "t3"),
            Expect::Any,
        )
        .expect("update hub");
    counts.reset();
    let sealed_out = run_idx(&host, false, true);
    assert_eq!(sealed_out["graph"]["brokenLinks"], json!(3));
    assert_eq!(counts.derive_doc_calls.load(Ordering::Relaxed), 1);
    assert_eq!(
        counts.derive_exists_calls.load(Ordering::Relaxed),
        0,
        "sealed runs must not waste derive_documents_exist calls"
    );
    assert_eq!(
        counts.doc_list_calls.load(Ordering::Relaxed),
        0,
        "sealed link-target checks must not call doc_list per target"
    );
    assert_eq!(counts.doc_exists_calls.load(Ordering::Relaxed), 1);
    assert_eq!(counts.doc_exists_batches.lock().expect("lock")[0].len(), 7);

    // 4. Sealed rebuild: readable in-run targets (t-0..t-3) are reused from view.visible, while
    //    the private in-run target (`handbook/secret`) is STILL routed through `doc_exists`
    //    alongside missing targets so hidden touched docs never bypass `doc_exists`.
    counts.reset();
    let sealed_reb = run_idx(&host, true, true);
    assert_eq!(sealed_reb["graph"]["brokenLinks"], json!(3));
    assert_eq!(counts.derive_exists_calls.load(Ordering::Relaxed), 0);
    assert_eq!(counts.doc_exists_calls.load(Ordering::Relaxed), 1);
    assert_eq!(
        counts.doc_exists_batches.lock().expect("lock")[0],
        vec![
            "handbook/missing-1".to_owned(),
            "handbook/missing-2".to_owned(),
            "handbook/secret".to_owned(),
        ]
    );
}

#[test]
fn knowledge_index_chunks_link_target_existence_batches_above_1000() {
    let (_dir, store, host, counts) = open_harness();

    let mut body = String::from("# Big Hub\n\n");
    for i in 0..1005 {
        body.push_str(&format!("- [target {i:04}](target-{i:04}.md)\n"));
    }
    store
        .put_document(
            samples::document("handbook/big-hub", &["space"], &body, "t1"),
            Expect::Absent,
        )
        .expect("put big-hub");

    // Unsealed: 1,005 external targets split into [1000, 5] batches.
    counts.reset();
    let unsealed = run_idx(&host, false, false);
    assert_eq!(unsealed["graph"]["brokenLinks"], json!(1005));
    assert_eq!(unsealed["graph"]["brokenLinksComplete"], json!(true));
    let unsealed_sizes: Vec<usize> = counts
        .derive_exists_batches
        .lock()
        .expect("lock")
        .iter()
        .map(Vec::len)
        .collect();
    assert_eq!(unsealed_sizes, vec![1000, 5]);

    // Sealed: 1,005 external targets split into [1000, 5] doc_exists batches (0 derive_exists).
    store
        .put_document(
            samples::document("handbook/big-hub", &["space"], &format!("{body}\n"), "t2"),
            Expect::Any,
        )
        .expect("update big-hub");
    counts.reset();
    let sealed = run_idx(&host, false, true);
    assert_eq!(sealed["graph"]["brokenLinks"], json!(1005));
    assert_eq!(sealed["graph"]["brokenLinksComplete"], json!(true));
    assert_eq!(counts.derive_exists_calls.load(Ordering::Relaxed), 0);
    let sealed_sizes: Vec<usize> = counts
        .doc_exists_batches
        .lock()
        .expect("lock")
        .iter()
        .map(Vec::len)
        .collect();
    assert_eq!(sealed_sizes, vec![1000, 5]);
}

#[test]
fn knowledge_index_counts_loaded_targets_against_target_lookups_cap() {
    let (_dir, store, host, _counts) = open_harness();

    store
        .put_document(
            samples::document("handbook/loaded-target", &["space"], "# Loaded\n", "t1"),
            Expect::Absent,
        )
        .expect("put loaded-target");

    // 1 loaded target + 10,000 missing targets = 10,001 distinct targets (exceeds TARGET_LOOKUPS).
    let mut body = String::from("# Cap Hub\n\n- [loaded](loaded-target.md)\n");
    for i in 0..10_000 {
        body.push_str(&format!("- [m {i:05}](m-{i:05}.md)\n"));
    }
    store
        .put_document(
            samples::document("handbook/cap-hub", &["space"], &body, "t2"),
            Expect::Absent,
        )
        .expect("put cap-hub");

    let reb = run_idx(&host, true, false);
    assert_eq!(
        reb["graph"]["brokenLinksComplete"],
        json!(false),
        "loaded targets must count toward TARGET_LOOKUPS just like external targets"
    );
    assert_eq!(reb["graph"]["brokenLinks"], json!(9_999));
}

#[test]
fn sealed_rebuild_counts_hidden_touched_target_against_cap_and_queries_doc_exists() {
    let (_dir, store, host, counts) = open_harness();

    store
        .put_document(
            samples::document("handbook/secret", &["group:platform"], "# Secret\n", "t1"),
            Expect::Absent,
        )
        .expect("put secret");

    // 1 hidden touched target + 10,000 missing targets = 10,001 distinct targets.
    let mut body = String::from("# Sealed Cap Hub\n\n- [sec](secret.md)\n");
    for i in 0..10_000 {
        body.push_str(&format!("- [m {i:05}](m-{i:05}.md)\n"));
    }
    store
        .put_document(
            samples::document("handbook/sealed-cap-hub", &["space"], &body, "t2"),
            Expect::Absent,
        )
        .expect("put sealed-cap-hub");

    counts.reset();
    let reb = run_idx(&host, true, true);
    assert_eq!(
        reb["graph"]["brokenLinksComplete"],
        json!(false),
        "a hidden touched target must count toward TARGET_LOOKUPS so sealed callers cannot probe it"
    );
    assert_eq!(reb["graph"]["brokenLinks"], json!(10_000));
    assert_eq!(counts.derive_exists_calls.load(Ordering::Relaxed), 0);
    let queried: BTreeSet<String> = counts
        .doc_exists_batches
        .lock()
        .expect("lock")
        .iter()
        .flatten()
        .cloned()
        .collect();
    assert!(
        queried.contains("handbook/secret"),
        "hidden touched target must go through doc_exists rather than bypassing via totals.per_doc"
    );
}
