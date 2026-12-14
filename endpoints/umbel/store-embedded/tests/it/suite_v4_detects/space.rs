//! The space groups' faults: `exactness`, `instances`, `crash`, `admin`, `archive` and
//! `rotation`.

use std::sync::{Arc, Mutex};

use super::{caught, run_opened, run_space};
use crate::support;
use umbel_store::admin::{
    CheckReport, FreezeMark, KeyAdmin, MemoryChangeTrace, RetiredMark, SpaceShow, SpaceSnapshot,
    StoreAdmin,
};
use umbel_store::archive::{ArchiveItem, SpaceDigests};
use umbel_store::{
    ChunkHit, Direction, Edge, EdgeKey, GraphBatch, GraphStore, IndexChunk, IndexQuery,
    IndexWriterSession, Node, ReaderFilter, Rev, SearchIndex, StoreError, Subgraph,
};

/// Searches every chunk, then drops what the reader cannot read: its statistics count them.
struct PostFilterIndex(Arc<dyn SearchIndex>);

impl SearchIndex for PostFilterIndex {
    fn writer(&self) -> Result<Box<dyn IndexWriterSession>, StoreError> {
        self.0.writer()
    }
    fn applied(&self) -> Result<Rev, StoreError> {
        self.0.applied()
    }
    fn search(
        &self,
        query: &IndexQuery,
        reader: &ReaderFilter,
    ) -> Result<Vec<ChunkHit>, StoreError> {
        let all = self.0.search(query, &ReaderFilter::derivation())?;
        Ok(all
            .into_iter()
            .filter(|hit| reader.admits(&hit.chunk.access))
            .collect())
    }
    fn chunks(&self, doc: &str, reader: &ReaderFilter) -> Result<Vec<IndexChunk>, StoreError> {
        self.0.chunks(doc, reader)
    }
    fn indexed_docs(&self, reader: &ReaderFilter) -> Result<Vec<String>, StoreError> {
        self.0.indexed_docs(reader)
    }
}

#[test]
fn a_search_filtered_after_ranking_is_caught_by_exactness() {
    let report = run_space("exactness", support::spawn_writer, |mut stores| {
        let index = stores.index.take().expect("an index");
        stores.index = Some(Arc::new(PostFilterIndex(index)));
        stores
    });
    caught(
        &report,
        "exactness",
        "unreadable_chunks_change_no_byte_of_a_search",
        "a post-filtered search",
        "moved with what he cannot read",
    );
}

/// Keeps the first subgraph it read, per handle: a cache another handle's writes never reach.
struct CachedGraph {
    inner: Arc<dyn GraphStore>,
    cache: Mutex<Option<Subgraph>>,
}

impl GraphStore for CachedGraph {
    fn apply(&self, batch: GraphBatch, applied: Rev) -> Result<(), StoreError> {
        self.inner.apply(batch, applied)
    }
    fn clear(&self, applied: Rev) -> Result<(), StoreError> {
        self.inner.clear(applied)
    }
    fn applied(&self) -> Result<Rev, StoreError> {
        self.inner.applied()
    }
    fn neighbors(
        &self,
        node: &str,
        kinds: &[String],
        direction: Direction,
        limit: u32,
        reader: &ReaderFilter,
    ) -> Result<Vec<Edge>, StoreError> {
        self.inner.neighbors(node, kinds, direction, limit, reader)
    }
    fn nodes(&self, ids: &[String], reader: &ReaderFilter) -> Result<Vec<Node>, StoreError> {
        self.inner.nodes(ids, reader)
    }
    fn edges_of_kind(
        &self,
        kind: &str,
        limit: u32,
        after: Option<&EdgeKey>,
        reader: &ReaderFilter,
    ) -> Result<Vec<Edge>, StoreError> {
        self.inner.edges_of_kind(kind, limit, after, reader)
    }
    fn subgraph(&self, reader: &ReaderFilter) -> Result<Subgraph, StoreError> {
        let mut cache = self
            .cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(cached) = cache.as_ref() {
            return Ok(cached.clone());
        }
        let fresh = self.inner.subgraph(reader)?;
        *cache = Some(fresh.clone());
        Ok(fresh)
    }
}

#[test]
fn a_handle_that_caches_its_reads_is_caught_by_instances() {
    let report = run_space("instances", support::spawn_writer, |mut stores| {
        stores.graph = Arc::new(CachedGraph {
            inner: stores.graph.clone(),
            cache: Mutex::new(None),
        });
        stores
    });
    caught(
        &report,
        "instances",
        "a_commit_on_one_handle_is_read_on_another",
        "a per-handle cache",
        "the other handle's next reads",
    );
}

#[test]
fn a_graph_apply_in_two_commits_is_caught_by_crash() {
    // The writer children apply each batch in two commits (`support::HalfApply`).
    let report = run_space("crash", support::spawn_half_graph_writer, |stores| stores);
    caught(
        &report,
        "crash",
        "a_graph_apply_killed_leaves_nothing_partial",
        "a graph apply that is not atomic",
        "left part of its batch",
    );
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum AdminFault {
    /// `check` finds nothing.
    BlindCheck,
    /// `export` leaves records out.
    ExportDropsRecords,
    /// `keys` answers neither its admin nor `Unsupported`.
    KeysInvalid,
    /// `memory_change_traces` treats `after` as `>=` instead of strictly `>`.
    TracesInclusiveAfter,
}

struct FaultyAdmin {
    inner: Arc<dyn StoreAdmin>,
    fault: AdminFault,
}

impl StoreAdmin for FaultyAdmin {
    fn show(&self, reader: &ReaderFilter, totals: bool) -> Result<SpaceShow, StoreError> {
        self.inner.show(reader, totals)
    }
    fn check(&self) -> Result<CheckReport, StoreError> {
        if self.fault == AdminFault::BlindCheck {
            return Ok(CheckReport::default());
        }
        self.inner.check()
    }
    fn digest(&self) -> Result<SpaceDigests, StoreError> {
        self.inner.digest()
    }
    fn snapshot(&self) -> Result<Box<dyn SpaceSnapshot>, StoreError> {
        self.inner.snapshot()
    }
    fn freeze(&self, mark: FreezeMark) -> Result<(), StoreError> {
        self.inner.freeze(mark)
    }
    fn thaw(&self) -> Result<(), StoreError> {
        self.inner.thaw()
    }
    fn export(
        &self,
        sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        let drop_records = self.fault == AdminFault::ExportDropsRecords;
        self.inner.export(&mut |item| {
            if drop_records && matches!(item, ArchiveItem::Record { .. }) {
                return Ok(());
            }
            sink(item)
        })
    }
    fn import(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
    ) -> Result<(), StoreError> {
        self.inner.import(items)
    }
    fn retire(&self, mark: RetiredMark) -> Result<(), StoreError> {
        self.inner.retire(mark)
    }
    fn retire_resume(&self) -> Result<bool, StoreError> {
        self.inner.retire_resume()
    }
    fn keys(&self) -> Result<Box<dyn KeyAdmin>, StoreError> {
        if self.fault == AdminFault::KeysInvalid {
            return Err(StoreError::invalid("no keys here"));
        }
        self.inner.keys()
    }
    fn memory_change_traces(
        &self,
        after: Rev,
        limit: u32,
    ) -> Result<Vec<MemoryChangeTrace>, StoreError> {
        let after = if self.fault == AdminFault::TracesInclusiveAfter {
            after.saturating_sub(1)
        } else {
            after
        };
        self.inner.memory_change_traces(after, limit)
    }
}

#[test]
fn each_admin_fault_is_caught() {
    for (fault, group, case, because) in [
        (
            AdminFault::BlindCheck,
            "admin",
            "check_finds_each_seeded_fault",
            "check passed a store with",
        ),
        (
            AdminFault::ExportDropsRecords,
            "archive",
            "an_imported_export_reads_alike_for_three_readers",
            "archive change log expects live record",
        ),
        (
            AdminFault::KeysInvalid,
            "rotation",
            "reads_stay_identical_while_a_rotation_is_in_progress",
            "answered neither its admin nor Unsupported",
        ),
        (
            AdminFault::TracesInclusiveAfter,
            "admin",
            "memory_change_traces_pages_and_handles_lifecycle",
            "after is strictly exclusive",
        ),
    ] {
        let report = run_space(group, support::spawn_writer, |mut stores| {
            let inner = stores.admin.take().expect("an admin");
            stores.admin = Some(Arc::new(FaultyAdmin { inner, fault }));
            stores
        });
        caught(&report, group, case, &format!("{fault:?}"), because);
    }
}

#[test]
fn an_open_that_answers_retired_without_finishing_is_caught_by_admin() {
    // A space whose `move.json` is there answers `Retired` at once, its roll-forward skipped.
    let report = run_opened("admin", support::spawn_writer, |dir, space| {
        if dir.join("move.json").is_file() {
            return Err(StoreError::Retired { to: None });
        }
        support::open(dir, space)
    });
    caught(
        &report,
        "admin",
        "a_retire_stopped_after_its_mark_is_finished_on_open",
        "an open that skips the roll-forward",
        "the next open finished the retire",
    );
}
