//! Shared by the integration tests: opening the store and the writer child.
// Each test binary uses a different part of this module.
#![allow(dead_code)]

use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use umbel_store::conformance::{
    Hooks, SPACE, SeededFault, StateStores, Stores, is_state_child, run_child, run_memory_child,
    run_state_child, suite_projection, wait_for_start, write_documents, write_memories,
};
use umbel_store::state::{Projection, StateError};
use umbel_store::{
    ChangeKind, DocGraph, DocumentStore, Expect, GraphBatch, GraphStore, MemoryStore, Node,
    ReaderFilter, StoreError,
};
use umbel_store_embedded::state::{
    FileCursors, FileEventLog, FileKeys, JournalOptions, JournalSync, SqliteLimits, SqliteNonces,
    SqlitePerson, SqliteTasks, SqliteUsage,
};
use umbel_store_embedded::{
    EmbeddedBackend, SqliteMemoryStore, SqliteStore, StoreOptions, TantivyIndex,
};

/// Set to `race` for a child that opens the store only after the start line, `busy` for one
/// that tries a single write with a short lock timeout and reports whether it was `Busy`,
/// `index` for one that writes documents and indexes them in turns with the others, or `hold`
/// for one that takes the index writer and keeps it until told to stop. The memory store's
/// children: `memory` opens the memory store alone and runs the suite's memory child,
/// `memory-race` opens it only after the start line, `memory-busy` tries one memory write with a
/// short lock timeout, and `memory-forever` writes memory records until it is killed.
pub(crate) const ENV_MODE: &str = "UMBEL_STORE_WRITER_MODE";

pub(crate) fn open_with(
    dir: &Path,
    space: &str,
    options: StoreOptions,
) -> Result<Arc<SqliteStore>, StoreError> {
    SqliteStore::open(dir, space, options).map(Arc::new)
}

/// Open the index of `space` under `dir`.
pub(crate) fn open_index(
    dir: &Path,
    space: &str,
    options: StoreOptions,
) -> Result<Arc<TantivyIndex>, StoreError> {
    TantivyIndex::open(dir, space, options).map(Arc::new)
}

/// Open the memory store of `space` under `dir`.
pub(crate) fn open_memory(
    dir: &Path,
    space: &str,
    options: StoreOptions,
) -> Result<Arc<SqliteMemoryStore>, StoreError> {
    SqliteMemoryStore::open(dir, space, options).map(Arc::new)
}

/// The memory factory of `run_memory`: the memory store alone, with the contending lock timeout
/// so the two-thread concurrency case does not hit `Busy` under host load (#2800).
pub(crate) fn memory_factory(dir: &Path, space: &str) -> Result<Arc<dyn MemoryStore>, StoreError> {
    Ok(open_memory(dir, space, child_options())?)
}

/// Section 5.4's restore by hand, as the suite's `MemoryRestore`: with every handle dropped,
/// remove `memory.sqlite3-wal` and `memory.sqlite3-shm` (SQLite would replay a stale WAL into the
/// copy), then copy the backup to `memory.sqlite3` with mode `0600`, beside the current key file.
pub(crate) fn restore_memory(dir: &Path, _space: &str, backup: &Path) -> Result<(), StoreError> {
    let io = |e: std::io::Error| StoreError::Io(e.to_string());
    let db = dir.join("store").join("memory.sqlite3");
    for suffix in ["-wal", "-shm"] {
        let path = std::path::PathBuf::from(format!("{}{suffix}", db.display()));
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(io(e)),
        }
    }
    let bytes = std::fs::read(backup.join("memory.sqlite3")).map_err(io)?;
    let _ = std::fs::remove_file(&db);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&db).map_err(io)?;
    std::io::Write::write_all(&mut file, &bytes).map_err(io)?;
    file.sync_all().map_err(io)
}

/// The lock timeout of the contending writer children and conformance suites: long enough that a
/// machine busy with other suites does not turn a wait into `Busy` (#2637, #2800). The timeout
/// itself is tested by the `busy` and `memory-busy` children (200 ms) and the explicit
/// short-timeout tests.
pub(crate) const CHILD_LOCK_TIMEOUT_MS: u64 = 60_000;

/// The options of a contending writer child or conformance store.
pub(crate) fn child_options() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: CHILD_LOCK_TIMEOUT_MS,
    }
}

/// Open the SQLite stores, the tantivy index and the memory store of `space` under `dir`, with
/// the memory restore of section 5.4 and the contending lock timeout (#2800).
pub(crate) fn open(dir: &Path, space: &str) -> Result<Stores, StoreError> {
    open_stores(dir, space, child_options())
}

/// [`open`] with `options` for every store: the space opened as `EmbeddedBackend` opens one
/// (an unfinished retire rolled forward first), its files in `dir`, with its admin and the
/// suite's hooks.
pub(crate) fn open_stores(
    dir: &Path,
    space: &str,
    options: StoreOptions,
) -> Result<Stores, StoreError> {
    let opened = EmbeddedBackend::new(dir, options).open_space_in(dir, space)?;
    Ok(Stores {
        documents: opened.sqlite.clone(),
        graph: opened.sqlite,
        index: Some(opened.tantivy),
        memory: Some(opened.sqlite_memory),
        memory_restore: Some(restore_memory),
        lane: Some(open_lane),
        admin: Some(opened.admin),
        hooks: hooks(),
    })
}

/// The embedded backend's answers to the suite's hooks; it has no epochs.
pub(crate) fn hooks() -> Hooks {
    Hooks {
        carry_keys: Some(carry_keys),
        damage: Some(damage),
        begin_epoch: None,
        sealed_under: None,
    }
}

/// Section 6.2's key step on embedded: the source's `memory.keys` beside the imported database.
pub(crate) fn carry_keys(source: &Path, target: &Path, _space: &str) -> Result<(), StoreError> {
    let io = |e: std::io::Error| StoreError::Io(e.to_string());
    let from = source.join("store").join("memory.keys");
    if !from.is_file() {
        return Ok(());
    }
    let bytes = std::fs::read(&from).map_err(io)?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(target.join("store").join("memory.keys"))
        .map_err(io)?;
    std::io::Write::write_all(&mut file, &bytes).map_err(io)?;
    file.sync_all().map_err(io)
}

/// Seed `fault` into `store.sqlite3` by hand, as damage on disk would.
pub(crate) fn damage(dir: &Path, _space: &str, fault: SeededFault) -> Result<(), StoreError> {
    let conn = rusqlite::Connection::open(dir.join("store").join("store.sqlite3"))
        .map_err(|e| StoreError::Io(e.to_string()))?;
    let sql = match fault {
        SeededFault::DamagedRow => format!(
            "UPDATE documents SET content_hash = 'sha256:{}' WHERE doc = (SELECT MIN(doc) FROM documents)",
            "0".repeat(64)
        ),
        SeededFault::MirrorDisagrees => "INSERT INTO doc_access (doc, token) \
             SELECT doc, 'group:intruder' FROM documents ORDER BY doc LIMIT 1"
            .to_owned(),
        SeededFault::RevisionGap => {
            "DELETE FROM change_access WHERE rev = 2; DELETE FROM changes WHERE rev = 2".to_owned()
        }
        SeededFault::AppliedPastHead => {
            "UPDATE graph_applied SET rev = (SELECT MAX(rev) FROM changes) + 5 WHERE id = 1"
                .to_owned()
        }
    };
    conn.execute_batch(&sql)
        .map_err(|e| StoreError::Io(e.to_string()))
}

/// The suite's state factory: the embedded host-state stores under `dir`, as the host lays out
/// its `state/` directory.
pub(crate) fn open_state(
    dir: &Path,
    projection: Arc<dyn Projection>,
) -> Result<StateStores, StateError> {
    let failed = |e: std::io::Error| StateError::Failed {
        store: "suite",
        message: e.to_string(),
    };
    for sub in ["shared", "usage", "keys", "spaces"] {
        std::fs::create_dir_all(dir.join(sub)).map_err(failed)?;
    }
    let timeout = CHILD_LOCK_TIMEOUT_MS;
    let journal = JournalOptions {
        lock_timeout_ms: timeout,
        segment_bytes: 64 * 1024,
        max_segments: 0,
        max_age_days: 0,
        sync: JournalSync::Group,
    };
    Ok(StateStores {
        nonces: Arc::new(SqliteNonces::new(
            &dir.join("shared/nonces.sqlite3"),
            timeout,
        )),
        limits: Arc::new(SqliteLimits::open(
            &dir.join("shared/limits.sqlite3"),
            timeout,
        )?),
        person: Arc::new(SqlitePerson::new(
            &dir.join("shared/person.sqlite3"),
            timeout,
        )),
        events: Arc::new(FileEventLog::new(dir, journal, projection, None)),
        cursors: Arc::new(FileCursors::new(&dir.join("spaces"))),
        tasks: Arc::new(SqliteTasks::new(&dir.join("shared/tasks.sqlite3"), timeout)),
        usage: Arc::new(SqliteUsage::new(&dir.join("usage/usage.sqlite3"), timeout)),
        keys: Arc::new(FileKeys::new(&dir.join("keys"))),
    })
}

/// The suite's `LaneOpen`: the document store of `space` under `dir` with the record lane's
/// bounds set to `limits`.
pub(crate) fn open_lane(
    dir: &Path,
    space: &str,
    limits: umbel_store::lane::LaneLimits,
) -> Result<Arc<dyn DocumentStore>, StoreError> {
    let store = SqliteStore::open(dir, space, child_options())?.with_lane_limits(limits);
    Ok(Arc::new(store))
}

/// The command that re-runs this test binary as one writer child (specification section 3.1).
pub(crate) fn spawn_writer(dir: &Path) -> Command {
    let exe = std::env::current_exe().unwrap_or_else(|_| "umbel-store-embedded-tests".into());
    let mut command = Command::new(exe);
    command
        .args(["--exact", "writer_child", "--nocapture"])
        .env(umbel_store::conformance::ENV_WRITER, dir);
    command
}

/// The command that re-runs this test binary as one memory writer child, which opens the memory
/// store alone.
pub(crate) fn spawn_memory_writer(dir: &Path) -> Command {
    let mut command = spawn_writer(dir);
    command.env(ENV_MODE, "memory");
    command
}

/// The command that re-runs this test binary as a writer child whose graph applies each batch
/// in two commits ([`HalfApply`]), for the suite's `crash` group to catch.
pub(crate) fn spawn_half_graph_writer(dir: &Path) -> Command {
    let mut command = spawn_writer(dir);
    command.env(ENV_MODE, "half-graph");
    command
}

/// A graph store that applies each batch in two commits, answering after the first (half of
/// each document's nodes) and making the second at its next apply: a write it answered stays
/// partial until then, so a kill after the answer leaves part of a batch.
pub(crate) struct HalfApply {
    pub(crate) inner: Arc<dyn GraphStore>,
    pub(crate) rest: std::sync::Mutex<Option<GraphBatch>>,
}

impl GraphStore for HalfApply {
    fn apply(&self, batch: GraphBatch, applied: u64) -> Result<(), StoreError> {
        let mut rest = self
            .rest
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(earlier) = rest.take() {
            self.inner.apply(earlier, applied)?;
        }
        let half = GraphBatch {
            entries: batch
                .entries
                .iter()
                .map(|(doc, graph)| {
                    let graph = graph.as_ref().map(|g| DocGraph {
                        nodes: g.nodes[..g.nodes.len() / 2].to_vec(),
                        edges: Vec::new(),
                    });
                    (doc.clone(), graph)
                })
                .collect(),
        };
        self.inner.apply(half, applied)?;
        *rest = Some(batch);
        Ok(())
    }
    fn clear(&self, applied: u64) -> Result<(), StoreError> {
        self.inner.clear(applied)
    }
    fn applied(&self) -> Result<u64, StoreError> {
        self.inner.applied()
    }
    fn neighbors(
        &self,
        node: &str,
        kinds: &[String],
        direction: umbel_store::Direction,
        limit: u32,
        reader: &ReaderFilter,
    ) -> Result<Vec<umbel_store::Edge>, StoreError> {
        self.inner.neighbors(node, kinds, direction, limit, reader)
    }
    fn nodes(&self, ids: &[String], reader: &ReaderFilter) -> Result<Vec<Node>, StoreError> {
        self.inner.nodes(ids, reader)
    }
    fn edges_of_kind(
        &self,
        kind: &str,
        limit: u32,
        after: Option<&umbel_store::EdgeKey>,
        reader: &ReaderFilter,
    ) -> Result<Vec<umbel_store::Edge>, StoreError> {
        self.inner.edges_of_kind(kind, limit, after, reader)
    }
    fn subgraph(&self, reader: &ReaderFilter) -> Result<umbel_store::Subgraph, StoreError> {
        self.inner.subgraph(reader)
    }
}

/// The body of the `writer_child` test: a no-op unless `UMBEL_STORE_WRITER` is set.
pub(crate) fn writer_child() {
    let Ok(dir) = std::env::var(umbel_store::conformance::ENV_WRITER) else {
        return;
    };
    let dir = Path::new(&dir);
    let fail = |why: String| -> ! { panic!("{why}") };
    if is_state_child() {
        let state = open_state(dir, suite_projection())
            .unwrap_or_else(|e| fail(format!("opening the state stores: {e}")));
        run_state_child(&state).unwrap_or_else(|e| fail(e));
        return;
    }
    match std::env::var(ENV_MODE).as_deref() {
        Ok("half-graph") => {
            let mut stores = open_stores(dir, SPACE, child_options())
                .unwrap_or_else(|e| fail(format!("opening the store: {e}")));
            stores.graph = Arc::new(HalfApply {
                inner: stores.graph.clone(),
                rest: std::sync::Mutex::new(None),
            });
            run_child(&stores).unwrap_or_else(|e| fail(e));
        }
        Ok("race") => {
            wait_for_start().unwrap_or_else(|e| fail(e));
            let stores = open_stores(dir, SPACE, child_options())
                .unwrap_or_else(|e| fail(format!("opening the store: {e}")));
            write_documents(&stores).unwrap_or_else(|e| fail(e));
        }
        Ok("index") => {
            wait_for_start().unwrap_or_else(|e| fail(e));
            let stores = open_stores(dir, SPACE, child_options())
                .unwrap_or_else(|e| fail(format!("opening the store: {e}")));
            index_child(&stores).unwrap_or_else(|e| fail(e));
        }
        Ok("hold") => {
            let stores =
                open(dir, SPACE).unwrap_or_else(|e| fail(format!("opening the store: {e}")));
            let index = stores
                .index
                .unwrap_or_else(|| fail("the stores have no index".to_owned()));
            let mut writer = index
                .writer()
                .unwrap_or_else(|e| fail(format!("taking the writer: {e}")));
            println!("UMBEL-HELD {}", writer.applied().unwrap_or(u64::MAX));
            // Hold it until the parent writes a line, or is gone.
            let mut line = String::new();
            let _ = std::io::stdin().read_line(&mut line);
            if line.trim() == "commit" {
                writer
                    .commit(7)
                    .unwrap_or_else(|e| fail(format!("commit: {e}")));
            }
        }
        Ok("memory") => {
            let memory = open_memory(dir, SPACE, child_options())
                .unwrap_or_else(|e| fail(format!("opening the memory store: {e}")));
            run_memory_child(&*memory).unwrap_or_else(|e| fail(e));
        }
        Ok("memory-race") => {
            wait_for_start().unwrap_or_else(|e| fail(e));
            let memory = open_memory(dir, SPACE, child_options())
                .unwrap_or_else(|e| fail(format!("opening the memory store: {e}")));
            write_memories(&*memory).unwrap_or_else(|e| fail(e));
        }
        Ok("memory-forever") => {
            let memory = open_memory(dir, SPACE, child_options())
                .unwrap_or_else(|e| fail(format!("opening the memory store: {e}")));
            let mut n = 0_u64;
            loop {
                let entry = umbel_store::conformance::samples::memory_entry(
                    5000 + n,
                    "human:ada",
                    &["principal:human:ada"],
                    &format!("forever {n}"),
                    &format!("written until killed, number {n}"),
                );
                let batch = umbel_store::conformance::samples::memory_batch(
                    umbel_store::conformance::samples::MEMORY_AT,
                    vec![entry],
                );
                let receipt = memory
                    .write(batch)
                    .unwrap_or_else(|e| fail(format!("write: {e}")));
                println!(
                    "{} {} {}",
                    umbel_store::conformance::WROTE_PREFIX,
                    receipt.to_rev.unwrap_or(0),
                    umbel_store::conformance::samples::memory_id(5000 + n)
                );
                n += 1;
            }
        }
        Ok("memory-busy") => {
            let memory = open_memory(
                dir,
                SPACE,
                StoreOptions {
                    lock_timeout_ms: 200,
                },
            )
            .unwrap_or_else(|e| fail(format!("opening the memory store: {e}")));
            let entry = umbel_store::conformance::samples::memory_entry(
                9000,
                "human:ada",
                &["principal:human:ada"],
                "busy",
                "a write that waits",
            );
            let batch = umbel_store::conformance::samples::memory_batch(
                umbel_store::conformance::samples::MEMORY_AT,
                vec![entry],
            );
            match memory.write(batch) {
                Err(StoreError::Busy) => println!("UMBEL-BUSY"),
                other => println!("UMBEL-UNEXPECTED {other:?}"),
            }
        }
        Ok("busy") => {
            let store = open_with(
                dir,
                SPACE,
                StoreOptions {
                    lock_timeout_ms: 200,
                },
            )
            .unwrap_or_else(|e| fail(format!("opening the store: {e}")));
            let doc =
                umbel_store::conformance::samples::document("busy/doc", &["space"], "x", "busy");
            match store.put_document(doc, Expect::Any) {
                Err(StoreError::Busy) => println!("UMBEL-BUSY"),
                other => println!("UMBEL-UNEXPECTED {other:?}"),
            }
        }
        _ => {
            let stores = open_stores(dir, SPACE, child_options())
                .unwrap_or_else(|e| fail(format!("opening the store: {e}")));
            run_child(&stores).unwrap_or_else(|e| fail(e));
        }
    }
}

/// What one indexing pass saw: the index's and the graph's revisions before and after.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Pass {
    pub(crate) index_before: u64,
    pub(crate) index_after: u64,
    pub(crate) graph_before: u64,
    pub(crate) graph_after: u64,
}

/// The indexing procedure of specification section 8.7, in miniature: take the index writer
/// first, only then read both applied revisions and start from the smaller, read the changes
/// after it, stage the chunks and one graph batch, commit the graph and then the index, neither
/// ever lowering its revision. Documents are indexed as one chunk each, with their id as text.
pub(crate) fn index_pass(stores: &Stores) -> Result<Pass, String> {
    let index = stores.index.as_ref().ok_or("no index")?;
    let mut writer = index.writer().map_err(|e| format!("the writer: {e}"))?;
    let index_applied = writer.applied().map_err(|e| e.to_string())?;
    let graph_applied = stores.graph.applied().map_err(|e| e.to_string())?;
    let from = index_applied.min(graph_applied);
    let changes = stores
        .documents
        .changes(from, 1000, &ReaderFilter::derivation(), None)
        .map_err(|e| format!("changes: {e}"))?;
    let to = changes.last().map_or(from, |c| c.rev);
    let mut graph = GraphBatch::default();
    for change in changes {
        if change.kind != ChangeKind::Put {
            continue;
        }
        // A store already at or past a change's revision skips it.
        if change.rev > index_applied {
            let chunk = umbel_store::conformance::samples::chunk(
                &change.target,
                0,
                &change.target,
                &format!("indexed note {}", change.target),
                &["space"],
            );
            writer
                .replace(&change.target, vec![chunk])
                .map_err(|e| format!("replace: {e}"))?;
        }
        if change.rev > graph_applied {
            graph.entries.push((
                change.target.clone(),
                Some(DocGraph {
                    nodes: vec![Node {
                        id: format!("doc:{}", change.target),
                        kind: "document".to_owned(),
                        label: change.target.clone(),
                    }],
                    edges: vec![],
                }),
            ));
        }
    }
    let graph_to = graph_applied.max(to);
    let index_to = index_applied.max(to);
    stores
        .graph
        .apply(graph, graph_to)
        .map_err(|e| format!("the graph: {e}"))?;
    writer
        .commit(index_to)
        .map_err(|e| format!("the index: {e}"))?;
    Ok(Pass {
        index_before: index_applied,
        index_after: index_to,
        graph_before: graph_applied,
        graph_after: graph_to,
    })
}

/// The `index` child: write a document, then run an indexing pass, `ENV_COUNT` times, printing
/// what each pass saw.
fn index_child(stores: &Stores) -> Result<(), String> {
    let id = std::env::var(umbel_store::conformance::ENV_ID).map_err(|e| e.to_string())?;
    let count: usize = std::env::var(umbel_store::conformance::ENV_COUNT)
        .map_err(|e| e.to_string())?
        .parse()
        .map_err(|e: std::num::ParseIntError| e.to_string())?;
    for n in 0..count {
        let doc_id = format!("{id}/doc-{n:03}");
        let document = umbel_store::conformance::samples::document(
            &doc_id,
            &["space"],
            &doc_id,
            &format!("trace-{id}"),
        );
        stores
            .documents
            .put_document(document, Expect::Absent)
            .map_err(|e| format!("put_document: {e}"))?;
        let pass = index_pass(stores)?;
        println!(
            "UMBEL-INDEXED {} {} {} {}",
            pass.index_before, pass.index_after, pass.graph_before, pass.graph_after
        );
    }
    Ok(())
}
