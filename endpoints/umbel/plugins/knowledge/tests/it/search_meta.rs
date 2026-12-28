//! Batched exact-id document metadata lookups and reader enforcement in `knowledge-search` (#5998).

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use umbel_plugin_knowledge::Knowledge;
use umbel_sdk::{
    CallContext, ClockServices, CollectionInfo, CollectionMeta, ConfigServices, ContentServices,
    ContentWriteServices, Cx, DeriveServices, DocumentServices, DocumentWriteServices,
    EventServices, GraphServices, GraphWriteServices, HostError, IndexServices, IndexWriteServices,
    LogServices, MaintenanceServices, MemoryServices, MemoryWriteServices, PackServices, Plugin,
    RandomServices, ReaderServices, RecordServices, RecordWriteServices,
};
use umbel_store::conformance::samples;
use umbel_store::{
    AccessSet, Change, ChunkHit, ContentHash, Direction, DocGraph, DocMeta, Document,
    DocumentStore, Edge, EdgeKey, Expect, GraphBatch, GraphStore, IndexChunk, IndexQuery,
    IndexWriterSession, ListQuery, Node, Page, ReaderFilter, Rev, SearchIndex, StoreError,
    Subgraph,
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
    doc_list_calls: AtomicUsize,
    doc_metas_calls: AtomicUsize,
    doc_metas_batches: Mutex<Vec<Vec<String>>>,
    doc_get_calls: AtomicUsize,
}

impl Counts {
    fn reset(&self) {
        self.doc_list_calls.store(0, Ordering::Relaxed);
        self.doc_metas_calls.store(0, Ordering::Relaxed);
        self.doc_metas_batches.lock().expect("lock").clear();
        self.doc_get_calls.store(0, Ordering::Relaxed);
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
impl ContentServices for CountingHost {
    fn content_collections(&self, _space: &str) -> Result<Vec<CollectionInfo>, HostError> {
        Ok(Vec::new())
    }
}
impl ContentWriteServices for CountingHost {}
impl DocumentWriteServices for CountingHost {}
impl RecordServices for CountingHost {}
impl RecordWriteServices for CountingHost {}
impl IndexWriteServices for CountingHost {}
impl GraphWriteServices for CountingHost {}
impl DeriveServices for CountingHost {}
impl MemoryServices for CountingHost {}
impl MemoryWriteServices for CountingHost {}
impl ReaderServices for CountingHost {}
impl MaintenanceServices for CountingHost {}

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

impl DocumentServices for CountingHost {
    fn doc_get(&self, _space: &str, id: &str) -> Result<Option<Document>, HostError> {
        self.counts.doc_get_calls.fetch_add(1, Ordering::Relaxed);
        self.store.get_document(id, &self.reader).map_err(map_err)
    }

    fn doc_exists(&self, _space: &str, ids: &[String]) -> Result<BTreeSet<String>, HostError> {
        self.store
            .documents_exist(ids, &self.reader)
            .map_err(map_err)
    }

    fn doc_metas(
        &self,
        _space: &str,
        ids: &[String],
    ) -> Result<BTreeMap<String, DocMeta>, HostError> {
        self.counts.doc_metas_calls.fetch_add(1, Ordering::Relaxed);
        self.counts
            .doc_metas_batches
            .lock()
            .expect("lock")
            .push(ids.to_vec());
        self.store
            .documents_meta(ids, &self.reader)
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
        after: Rev,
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

    fn doc_position_of(&self, _space: &str, value: &Value) -> Result<Rev, HostError> {
        value
            .as_u64()
            .ok_or_else(|| HostError::Invalid("rev".to_owned()))
    }

    fn reader_tokens(&self, _space: &str) -> Result<Vec<String>, HostError> {
        Ok(self.tokens.clone())
    }

    fn readable_collections(&self, _space: &str) -> Result<Vec<CollectionMeta>, HostError> {
        Ok(Vec::new())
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

fn make_chunk(id: &str, title: &str, body: &str, access: &[&str]) -> IndexChunk {
    IndexChunk {
        doc: id.to_owned(),
        ordinal: 0,
        line_start: 1,
        line_end: 3,
        heading_path: vec![title.to_owned()],
        chunk_hash: ContentHash::of(body.as_bytes()).as_str().to_owned(),
        title: title.to_owned(),
        description: None,
        code: None,
        body: body.to_owned(),
        tags: Vec::new(),
        aliases: Vec::new(),
        owners: Vec::new(),
        meta: serde_json::Map::new(),
        collection: "handbook".to_owned(),
        doc_type: "note".to_owned(),
        status: "stable".to_owned(),
        verified: "unverified".to_owned(),
        sensitivity: "internal".to_owned(),
        lang: None,
        path: format!("{}.md", id.trim_start_matches("handbook/")),
        updated: Some("2026-01-01T00:00:00Z".to_owned()),
        stale_after: None,
        access: AccessSet::new(access.iter().map(|s| (*s).to_owned())).expect("access"),
    }
}

fn run_search(host: CountingHost, input: Value) -> Value {
    let plugin = Knowledge;
    let mut cx = Cx::new(
        CallContext {
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            ..CallContext::default()
        },
        host,
    );
    plugin
        .handle("knowledge-search", input, &mut cx)
        .into_value()
}

#[test]
fn knowledge_search_batches_hit_and_neighbor_metadata_into_two_queries() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Arc::new(
        SqliteStore::open(dir.path(), "main", StoreOptions::default()).expect("open sqlite"),
    );
    let index = Arc::new(
        TantivyIndex::open(&dir.path().join("index"), "main", StoreOptions::default())
            .expect("open index"),
    );
    let mut writer: Box<dyn IndexWriterSession> = index.writer().expect("writer");
    let mut batch = GraphBatch::default();

    for i in 0..40usize {
        let id = format!("handbook/doc-{i:02}");
        let title = format!("Doc {i:02}");
        let body = if i < 10 {
            format!("# {title}\n\ncanary rollback runbook {i}\n")
        } else {
            format!("# {title}\n\nplain baseline document {i}\n")
        };
        let mut doc = samples::document(&id, &["space"], &body, "seed");
        doc.title = title.clone();
        store.put_document(doc, Expect::Any).expect("put doc");
        writer
            .replace(&id, vec![make_chunk(&id, &title, &body, &["space"])])
            .expect("replace");
    }

    for i in 0..10usize {
        let id = format!("handbook/doc-{i:02}");
        let from_node = format!("doc:{id}");
        let mut nodes = vec![Node {
            id: from_node.clone(),
            kind: "doc".to_owned(),
            label: format!("Doc {i:02}"),
        }];
        let mut edges = Vec::new();
        for n in 0..2usize {
            let target_idx = 10 + i * 2 + n;
            let target_id = format!("handbook/doc-{target_idx:02}");
            let to_node = format!("doc:{target_id}");
            nodes.push(Node {
                id: to_node.clone(),
                kind: "doc".to_owned(),
                label: format!("Doc {target_idx:02}"),
            });
            edges.push(Edge {
                from: from_node.clone(),
                to: to_node,
                kind: "links_to".to_owned(),
                weight: 1,
            });
        }
        batch.entries.push((id, Some(DocGraph { nodes, edges })));
    }
    let head = store.head().expect("head");
    writer.commit(head).expect("commit index");
    store.apply(batch, head).expect("apply graph");

    let counts = Arc::new(Counts::default());
    let host = CountingHost {
        store: Arc::clone(&store),
        index: Arc::clone(&index),
        reader: ReaderFilter::tokens(["space"]).expect("reader"),
        tokens: vec!["space".to_owned()],
        counts: Arc::clone(&counts),
    };

    let result = run_search(
        host.clone(),
        json!({ "query": "canary rollback", "limit": 10, "expand": true }),
    );
    assert_eq!(result["success"], json!(true), "{result}");
    let hits = result["data"]["hits"].as_array().expect("hits");
    assert_eq!(hits.len(), 10);
    assert_eq!(
        counts.doc_list_calls.load(Ordering::Relaxed),
        0,
        "knowledge-search must not issue per-doc doc_list lookups"
    );
    assert_eq!(counts.doc_get_calls.load(Ordering::Relaxed), 0);
    assert_eq!(
        counts.doc_metas_calls.load(Ordering::Relaxed),
        2,
        "one batch for hits and one batch for expanded neighbours"
    );
    let batch_lens: Vec<usize> = counts
        .doc_metas_batches
        .lock()
        .expect("lock")
        .iter()
        .map(Vec::len)
        .collect();
    assert_eq!(batch_lens, vec![10, 20]);

    // Without expansion: exactly 1 metadata batch for the hits.
    counts.reset();
    let no_expand = run_search(
        host.clone(),
        json!({ "query": "canary rollback", "limit": 10, "expand": false }),
    );
    assert_eq!(no_expand["success"], json!(true), "{no_expand}");
    assert_eq!(counts.doc_list_calls.load(Ordering::Relaxed), 0);
    assert_eq!(counts.doc_metas_calls.load(Ordering::Relaxed), 1);
    assert_eq!(counts.doc_metas_batches.lock().expect("lock")[0].len(), 10);

    // Empty search result: 0 metadata queries.
    counts.reset();
    let empty = run_search(
        host,
        json!({ "query": "nonexistenttermxyz", "limit": 10, "expand": true }),
    );
    assert_eq!(empty["success"], json!(true), "{empty}");
    assert_eq!(counts.doc_list_calls.load(Ordering::Relaxed), 0);
    assert_eq!(counts.doc_metas_calls.load(Ordering::Relaxed), 0);
}

#[test]
fn knowledge_search_enforces_reader_rules_and_stale_fallback_in_batched_lookups() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Arc::new(
        SqliteStore::open(dir.path(), "main", StoreOptions::default()).expect("open sqlite"),
    );
    let index = Arc::new(
        TantivyIndex::open(&dir.path().join("index"), "main", StoreOptions::default())
            .expect("open index"),
    );
    let mut writer: Box<dyn IndexWriterSession> = index.writer().expect("writer");
    let mut batch = GraphBatch::default();

    // Seed 4 documents that match `canary`, plus 2 neighbours (`n-public`, `n-secret`).
    // `doc-revoked` starts readable by `space`, is indexed under `space`, and is then narrowed to
    // `group:secret` in the document store without reindexing (simulating a stale index).
    // `doc-deleted` starts readable by `space`, is indexed under `space`, and is then deleted.
    // With `limit: 2`, outsider must skip both stale top candidates and fall back to the tail
    // (`doc-pub-1`, `doc-pub-2`), and must never see `n-secret` in expansion.
    let docs = [
        (
            "handbook/doc-revoked",
            "Revoked",
            "# Revoked\n\ncanary canary canary canary\n",
            &["space"][..],
        ),
        (
            "handbook/doc-deleted",
            "Deleted",
            "# Deleted\n\ncanary canary canary\n",
            &["space"][..],
        ),
        (
            "handbook/doc-pub-1",
            "Pub 1",
            "# Pub 1\n\ncanary canary\n",
            &["space"][..],
        ),
        (
            "handbook/doc-pub-2",
            "Pub 2",
            "# Pub 2\n\ncanary\n",
            &["space"][..],
        ),
        (
            "handbook/n-public",
            "Public Neighbor",
            "# Public Neighbor\n\nlinked guide\n",
            &["space"][..],
        ),
        (
            "handbook/n-secret",
            "Secret Neighbor",
            "# Secret Neighbor\n\nlinked guide\n",
            &["space"][..],
        ),
    ];

    for (id, title, body, access) in docs {
        let mut doc = samples::document(id, access, body, "seed");
        doc.title = title.to_owned();
        store.put_document(doc, Expect::Any).expect("put doc");
        writer
            .replace(&id.to_owned(), vec![make_chunk(id, title, body, access)])
            .expect("replace");
    }

    batch.entries.push((
        "handbook/doc-pub-1".to_owned(),
        Some(DocGraph {
            nodes: vec![
                Node {
                    id: "doc:handbook/doc-pub-1".to_owned(),
                    kind: "doc".to_owned(),
                    label: "Pub 1".to_owned(),
                },
                Node {
                    id: "doc:handbook/n-public".to_owned(),
                    kind: "doc".to_owned(),
                    label: "Public Neighbor".to_owned(),
                },
                Node {
                    id: "doc:handbook/n-secret".to_owned(),
                    kind: "doc".to_owned(),
                    label: "Secret Neighbor".to_owned(),
                },
            ],
            edges: vec![
                Edge {
                    from: "doc:handbook/doc-pub-1".to_owned(),
                    to: "doc:handbook/n-public".to_owned(),
                    kind: "links_to".to_owned(),
                    weight: 1,
                },
                Edge {
                    from: "doc:handbook/doc-pub-1".to_owned(),
                    to: "doc:handbook/n-secret".to_owned(),
                    kind: "links_to".to_owned(),
                    weight: 1,
                },
            ],
        }),
    ));
    let head = store.head().expect("head");
    writer.commit(head).expect("commit index");
    store.apply(batch, head).expect("apply graph");

    // Mutate the document store AFTER indexing without refreshing the index/graph:
    // narrow `doc-revoked` and `n-secret` to `group:secret`, and delete `doc-deleted`.
    let mut narrowed = samples::document(
        "handbook/doc-revoked",
        &["group:secret"],
        "# Revoked\n\ncanary canary canary canary\n",
        "narrow",
    );
    narrowed.title = "Revoked".to_owned();
    store
        .put_document(narrowed, Expect::Any)
        .expect("narrow revoked");

    let mut narrowed_neighbor = samples::document(
        "handbook/n-secret",
        &["group:secret"],
        "# Secret Neighbor\n\nlinked guide\n",
        "narrow",
    );
    narrowed_neighbor.title = "Secret Neighbor".to_owned();
    store
        .put_document(narrowed_neighbor, Expect::Any)
        .expect("narrow neighbor");

    let del_env = samples::envelope(&["space"], "delete", "2026-01-01T00:00:00Z");
    store
        .delete_document("handbook/doc-deleted", Expect::Any, del_env)
        .expect("delete doc");

    // 1. Outsider (`["space"]`): must never see `doc-revoked`, `doc-deleted`, or `n-secret`, and
    //    must still receive 2 readable hits (`doc-pub-1`, `doc-pub-2`) via tail fallback.
    let counts = Arc::new(Counts::default());
    let outsider_host = CountingHost {
        store: Arc::clone(&store),
        index: Arc::clone(&index),
        reader: ReaderFilter::tokens(["space"]).expect("outsider"),
        tokens: vec!["space".to_owned()],
        counts: Arc::clone(&counts),
    };
    let outsider_res = run_search(
        outsider_host.clone(),
        json!({ "query": "canary", "limit": 2, "expand": true }),
    );
    assert_eq!(outsider_res["success"], json!(true), "{outsider_res}");
    let outsider_ids: Vec<&str> = outsider_res["data"]["hits"]
        .as_array()
        .expect("hits")
        .iter()
        .map(|h| h["doc"].as_str().expect("doc"))
        .collect();
    assert_eq!(
        outsider_ids,
        vec!["handbook/doc-pub-1", "handbook/doc-pub-2"],
        "stale deleted/revoked top hits must fall back to readable tail without leaking"
    );
    assert!(!outsider_res.to_string().contains("n-secret"));
    assert!(!outsider_res.to_string().contains("doc-revoked"));
    assert!(!outsider_res.to_string().contains("doc-deleted"));
    assert_eq!(counts.doc_list_calls.load(Ordering::Relaxed), 0);
    // 1 initial top-2 batch + 1 stale tail fallback batch + 1 neighbour batch = 3 batches.
    assert_eq!(counts.doc_metas_calls.load(Ordering::Relaxed), 3);

    // Also run outsider with `limit: 10` so expanded neighbours are not truncated out: `n-public`
    // must surface while stale-graph `n-secret`, `doc-revoked`, and `doc-deleted` remain absent.
    counts.reset();
    let outsider_wide = run_search(
        outsider_host,
        json!({ "query": "canary", "limit": 10, "expand": true }),
    );
    assert_eq!(outsider_wide["success"], json!(true), "{outsider_wide}");
    let outsider_wide_ids: BTreeSet<&str> = outsider_wide["data"]["hits"]
        .as_array()
        .expect("hits")
        .iter()
        .map(|h| h["doc"].as_str().expect("doc"))
        .collect();
    assert_eq!(
        outsider_wide_ids,
        BTreeSet::from([
            "handbook/doc-pub-1",
            "handbook/doc-pub-2",
            "handbook/n-public"
        ]),
        "outsider must surface readable expanded neighbour while filtering stale-graph revoked neighbour"
    );
    assert!(!outsider_wide.to_string().contains("n-secret"));
    assert!(!outsider_wide.to_string().contains("doc-revoked"));
    assert!(!outsider_wide.to_string().contains("doc-deleted"));
    assert_eq!(counts.doc_list_calls.load(Ordering::Relaxed), 0);
    assert_eq!(counts.doc_metas_calls.load(Ordering::Relaxed), 2);

    // 2. Member (`["space", "group:secret"]`): sees `doc-revoked` (still readable) and `doc-pub-1`,
    //    skips `doc-deleted`, and can expand `n-secret` when limit permits.
    counts.reset();
    let member_host = CountingHost {
        store: Arc::clone(&store),
        index: Arc::clone(&index),
        reader: ReaderFilter::tokens(["space", "group:secret"]).expect("member"),
        tokens: vec!["space".to_owned(), "group:secret".to_owned()],
        counts: Arc::clone(&counts),
    };
    let member_res = run_search(
        member_host,
        json!({ "query": "canary", "limit": 10, "expand": true }),
    );
    assert_eq!(member_res["success"], json!(true), "{member_res}");
    let member_ids: BTreeSet<&str> = member_res["data"]["hits"]
        .as_array()
        .expect("hits")
        .iter()
        .map(|h| h["doc"].as_str().expect("doc"))
        .collect();
    assert!(member_ids.contains("handbook/doc-revoked"));
    assert!(member_ids.contains("handbook/doc-pub-1"));
    assert!(member_ids.contains("handbook/doc-pub-2"));
    assert!(member_ids.contains("handbook/n-public"));
    assert!(member_ids.contains("handbook/n-secret"));
    assert!(!member_ids.contains("handbook/doc-deleted"));
    assert_eq!(counts.doc_list_calls.load(Ordering::Relaxed), 0);
    assert_eq!(counts.doc_metas_calls.load(Ordering::Relaxed), 2);
}

#[test]
fn knowledge_search_pages_past_1000_record_changes_for_index_stale() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Arc::new(
        SqliteStore::open(dir.path(), "main", StoreOptions::default()).expect("open sqlite"),
    );
    let index = Arc::new(
        TantivyIndex::open(&dir.path().join("index"), "main", StoreOptions::default())
            .expect("open index"),
    );

    // Seed 1,000 non-document record changes (revs 1..=1000) so page 1 of `doc_changes(0, 1000)`
    // is completely full with no document changes.
    for i in 0..1000usize {
        let env = samples::envelope(&["space"], "record-seed", "2026-01-01T00:00:00Z");
        store
            .put_record(
                "sources",
                "sync",
                &format!("r-{i:04}"),
                json!({ "i": i }),
                env,
                Expect::Any,
            )
            .expect("put record");
    }
    assert_eq!(store.head().expect("head"), 1000);

    let counts = Arc::new(Counts::default());
    let outsider_host = CountingHost {
        store: Arc::clone(&store),
        index: Arc::clone(&index),
        reader: ReaderFilter::tokens(["space"]).expect("outsider"),
        tokens: vec!["space".to_owned()],
        counts: Arc::clone(&counts),
    };

    // No document change yet: not stale, head is 1000.
    let before_doc = run_search(outsider_host.clone(), json!({ "query": "canary" }));
    assert_eq!(before_doc["success"], json!(true), "{before_doc}");
    assert!(
        before_doc["warnings"]
            .as_array()
            .into_iter()
            .flatten()
            .all(|w| w["code"] != "INDEX_STALE"),
        "{before_doc}"
    );
    assert_eq!(
        before_doc["metadata"]["dev.umbel/index"]["main"]["head"],
        json!(1000)
    );

    // Put one readable document change at rev 1001 (page 2 of `doc_changes`).
    let mut late = samples::document(
        "handbook/late",
        &["space"],
        "# Late\n\ncanary update on page two\n",
        "doc-late",
    );
    late.title = "Late".to_owned();
    store.put_document(late, Expect::Any).expect("put late doc");
    assert_eq!(store.head().expect("head"), 1001);

    let after_doc = run_search(outsider_host.clone(), json!({ "query": "canary" }));
    assert_eq!(after_doc["success"], json!(true), "{after_doc}");
    let stale = after_doc["warnings"]
        .as_array()
        .and_then(|warnings| warnings.iter().find(|w| w["code"] == "INDEX_STALE"))
        .unwrap_or_else(|| panic!("expected INDEX_STALE warning: {after_doc}"));
    assert_eq!(stale["details"]["applied"], json!(0), "{after_doc}");
    assert_eq!(stale["details"]["head"], json!(1001), "{after_doc}");
    assert_eq!(
        after_doc["metadata"]["dev.umbel/index"]["main"]["head"],
        json!(1001)
    );

    // A restricted change at rev 1002 does not advance the outsider's head, while a member sees
    // rev 1002.
    let mut restricted = samples::document(
        "handbook/restricted",
        &["group:restricted"],
        "# Restricted\n\nprivate canary\n",
        "doc-restricted",
    );
    restricted.title = "Restricted".to_owned();
    store
        .put_document(restricted, Expect::Any)
        .expect("put restricted doc");
    assert_eq!(store.head().expect("head"), 1002);

    let outsider_after_restricted = run_search(outsider_host, json!({ "query": "canary" }));
    assert_eq!(
        outsider_after_restricted["metadata"]["dev.umbel/index"]["main"]["head"],
        json!(1001)
    );
    let member_host = CountingHost {
        store: Arc::clone(&store),
        index: Arc::clone(&index),
        reader: ReaderFilter::tokens(["space", "group:restricted"]).expect("member"),
        tokens: vec!["space".to_owned(), "group:restricted".to_owned()],
        counts,
    };
    let member_after_restricted = run_search(member_host, json!({ "query": "canary" }));
    let member_stale = member_after_restricted["warnings"]
        .as_array()
        .and_then(|warnings| warnings.iter().find(|w| w["code"] == "INDEX_STALE"))
        .expect("expected INDEX_STALE warning for member");
    assert_eq!(member_stale["details"]["head"], json!(1002));
    assert_eq!(
        member_after_restricted["metadata"]["dev.umbel/index"]["main"]["head"],
        json!(1002)
    );
}
