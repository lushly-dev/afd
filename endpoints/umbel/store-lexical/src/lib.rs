//! Umbel's lexical search index (phase 2 sections 3.1, 3.2 and 8.1; phase 5 section 9.1; phase 6
//! D139): one tantivy document per chunk, LZ4 compression, English stems, per-reader BM25
//! statistics and reader-scoped prefix expansion, generic over tantivy's [`Directory`].
//!
//! Both the embedded backend (`MmapDirectory`, plus a Windows file guard) and the PostgreSQL
//! backend (`PgDirectory`) run this exact indexing, query and scoring code so that ranking,
//! snippets and every exactness property stay identical across backends.

mod prefix;
mod query;
mod schema;
mod stats;
mod writer;

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde_json::Value;
use tantivy::collector::TopDocs;
use tantivy::directory::INDEX_WRITER_LOCK;
use tantivy::directory::error::LockError;
use tantivy::query::Query;
use tantivy::schema::Value as _;
use tantivy::snippet::SnippetGenerator;
use tantivy::store::Compressor;
use tantivy::{
    Directory, Index, IndexReader, ReloadPolicy, Searcher, TantivyDocument, TantivyError, Term,
};
use umbel_store::{
    ChunkHit, IndexChunk, IndexQuery, IndexWriterSession, MAX_QUERY_LIMIT, ReaderFilter, Rev,
    SearchIndex, StoreError,
};

use schema::Fields;
pub use schema::{RETIRED_DIRS, SCHEMA_DIR, SCHEMA_VERSION};

/// The writer's memory budget (one indexing thread).
const WRITER_BUDGET: usize = 64 * 1024 * 1024;
/// How often a waiter retries the writer lock.
const LOCK_POLL: Duration = Duration::from_millis(50);
/// A snippet's length, in characters (the concise form of phase 2 section 8.2).
const SNIPPET_CHARS: usize = 240;
/// Scores are rounded to this many decimal places (phase 2 section 8.2).
const SCORE_SCALE: f64 = 10_000.0;

/// Coordinates reading `meta.json` against replacing it during commits and merges.
///
/// On Windows an open file blocks renaming over it, so `umbel-store-embedded` supplies a
/// cross-process file lock; on Unix and PostgreSQL [`NoopMetaLock`] does nothing.
pub trait MetaLock: Send + Sync {
    /// Acquire a shared hold while reading index metadata.
    ///
    /// # Errors
    /// `Io` when the underlying lock fails.
    fn reading(&self) -> Result<Box<dyn Send>, StoreError>;

    /// Acquire an exclusive hold while replacing index metadata.
    ///
    /// # Errors
    /// `Io` when the underlying lock fails.
    fn writing(&self) -> Result<Box<dyn Send>, StoreError>;
}

/// A [`MetaLock`] that takes no lock (used on Unix and for directories whose metadata updates do
/// not conflict with open readers).
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopMetaLock;

impl MetaLock for NoopMetaLock {
    fn reading(&self) -> Result<Box<dyn Send>, StoreError> {
        Ok(Box::new(()))
    }

    fn writing(&self) -> Result<Box<dyn Send>, StoreError> {
        Ok(Box::new(()))
    }
}

/// What `store-show` and `store-backup` need to know about an index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexInfo {
    /// The store revision the index reflects.
    pub applied: Rev,
    /// The index schema version.
    pub schema_version: u32,
    /// Searchable segments.
    pub segments: usize,
    /// Chunks in the index.
    pub chunks: u64,
    /// The size of the index's files, in bytes.
    pub bytes: u64,
}

/// What checksum validation found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexCheck {
    /// The files of live segments whose checksum does not match, by name. Empty when sound.
    pub damaged: Vec<String>,
}

/// One space's lexical index over any tantivy [`Directory`].
pub struct LexicalIndex {
    index: Index,
    fields: Fields,
    reader: IndexReader,
    lock_timeout: Duration,
    meta: Arc<dyn MetaLock>,
    /// The readable chunks of each reader, per segment set (phase 5 section 9.1).
    statistics: stats::Cache,
    /// Per-segment, per-access-token term lists for bounded prefix expansion (#3298).
    prefixes: prefix::Cache,
    /// Work-done counter: terms inspected during prefix expansion (#3298).
    prefix_terms_visited: AtomicU64,
}

/// Map a tantivy error to [`StoreError`].
#[must_use]
pub fn map_tantivy(error: &TantivyError) -> StoreError {
    match error {
        TantivyError::LockFailure(LockError::LockBusy, _) => StoreError::Busy,
        TantivyError::DataCorruption(_)
        | TantivyError::IncompatibleIndex(_)
        | TantivyError::SchemaError(_)
        | TantivyError::DeserializeError(_)
        | TantivyError::OpenReadError(_) => StoreError::Corrupt(error.to_string()),
        _ => StoreError::Io(error.to_string()),
    }
}

/// The revision a commit recorded, `0` for an index nothing was committed to.
///
/// # Errors
/// `VersionUnsupported` when the commit payload names a newer schema, `Corrupt` when malformed,
/// `Io` when metadata cannot be read.
pub fn read_applied(index: &Index) -> Result<Rev, StoreError> {
    let metas = index.load_metas().map_err(|e| map_tantivy(&e))?;
    let Some(payload) = metas.payload else {
        return Ok(0);
    };
    let value: Value = serde_json::from_str(&payload)
        .map_err(|e| StoreError::Corrupt(format!("the index's commit payload: {e}")))?;
    let field = |name: &str| value.get(name).and_then(Value::as_u64);
    let schema = field("schema")
        .and_then(|s| u32::try_from(s).ok())
        .ok_or_else(|| StoreError::Corrupt("the index's commit payload names no schema".into()))?;
    if schema > SCHEMA_VERSION {
        return Err(StoreError::VersionUnsupported {
            found: schema,
            supported: SCHEMA_VERSION,
        });
    }
    field("applied")
        .ok_or_else(|| StoreError::Corrupt("the index's commit payload names no revision".into()))
}

impl LexicalIndex {
    /// Open (creating when new) the lexical index over `directory`.
    ///
    /// Several processes may open at once: creation happens under tantivy's writer lock, and an
    /// existing index is opened without taking it so readers never wait for an indexer.
    ///
    /// # Errors
    /// `Busy` when the lock wait ran past `lock_timeout`, `VersionUnsupported` when the index is
    /// a newer schema, `Corrupt` when it is not the index this build writes, `Io` otherwise.
    pub fn open<D>(
        directory: D,
        lock_timeout: Duration,
        meta: Arc<dyn MetaLock>,
    ) -> Result<Self, StoreError>
    where
        D: Directory + Clone + 'static,
    {
        Self::open_inner(directory, lock_timeout, meta, true)
    }

    /// Open the current schema directory after the embedded backend has retired prior versions.
    ///
    /// # Errors
    /// As for [`Self::open`], also refusing any older schema in the current directory.
    pub fn open_versioned<D: Directory + Clone + 'static>(
        directory: D,
        lock_timeout: Duration,
        meta: Arc<dyn MetaLock>,
    ) -> Result<Self, StoreError> {
        Self::open_inner(directory, lock_timeout, meta, false)
    }

    fn open_inner<D: Directory + Clone + 'static>(
        directory: D,
        lock_timeout: Duration,
        meta: Arc<dyn MetaLock>,
        migrate: bool,
    ) -> Result<Self, StoreError> {
        let (tantivy_schema, fields) = schema::build(false);
        // Embedded indexes use versioned directories. A PostgreSQL directory instead
        // keeps its name. Only replace a known v2 schema, and recheck under the writer
        // lock because a competing opener may already have rebuilt it.
        let open = || -> Result<Option<Index>, StoreError> {
            if !Index::exists(&directory).map_err(|e| StoreError::Io(e.to_string()))? {
                return Ok(None);
            }
            let index = Index::open(directory.clone()).map_err(|e| map_tantivy(&e))?;
            if index.schema() == tantivy_schema {
                // An interrupted upgrade may have published the empty schema before
                // retiring its predecessor's segments. Retry under the writer lock.
                if migrate
                    && let metadata = index.load_metas().map_err(|e| map_tantivy(&e))?
                    && metadata.segments.is_empty()
                    && metadata.payload.is_none()
                    && index
                        .directory()
                        .list_managed_files()
                        .iter()
                        .any(|path| path != std::path::Path::new("meta.json"))
                {
                    return Ok(None);
                }
                return Ok(Some(index));
            }
            read_applied(&index)?;
            if migrate
                && index.schema() == schema::build(true).0
                && index.settings() == &schema::settings()
            {
                return Ok(None);
            }
            Err(StoreError::Corrupt(
                "unexpected lexical index schema".into(),
            ))
        };
        let existing = {
            let _meta = meta.reading()?;
            open()?
        };
        let index = if let Some(index) = existing {
            index
        } else {
            let deadline = Instant::now() + lock_timeout;
            loop {
                match directory.acquire_lock(&INDEX_WRITER_LOCK) {
                    Ok(_held) => {
                        let _meta = meta.writing()?;
                        if let Some(index) = open()? {
                            break index;
                        }
                        let replacing =
                            Index::exists(&directory).map_err(|e| StoreError::Io(e.to_string()))?;
                        let mut fresh = Index::create(
                            directory.clone(),
                            tantivy_schema.clone(),
                            schema::settings(),
                        )
                        .map_err(|e| map_tantivy(&e))?;
                        if replacing {
                            // Creating empty metadata leaves the old managed files registered.
                            // Retire them under the same writer lock as the schema switch.
                            let result = fresh
                                .directory_mut()
                                .garbage_collect(|| [PathBuf::from("meta.json")].into())
                                .map_err(|e| map_tantivy(&e))?;
                            if !result.failed_to_delete_files.is_empty() {
                                return Err(StoreError::Io(
                                    "could not retire previous index files".into(),
                                ));
                            }
                        }
                        break fresh;
                    }
                    Err(LockError::LockBusy) if Instant::now() < deadline => {
                        std::thread::sleep(LOCK_POLL);
                    }
                    Err(LockError::LockBusy) => return Err(StoreError::Busy),
                    Err(LockError::IoError(e)) => return Err(StoreError::Io(e.to_string())),
                }
            }
        };
        if index.settings().docstore_compression != Compressor::Lz4 {
            return Err(StoreError::Corrupt(
                "the index was not written with LZ4 compression".into(),
            ));
        }
        let reader = {
            let _meta = meta.reading()?;
            // A newer commit payload is refused here, not at the first search.
            read_applied(&index)?;
            index
                .reader_builder()
                .reload_policy(ReloadPolicy::Manual)
                .try_into()
                .map_err(|e| map_tantivy(&e))?
        };
        Ok(Self {
            index,
            fields,
            reader,
            lock_timeout,
            meta,
            statistics: stats::Cache::default(),
            prefixes: prefix::Cache::default(),
            prefix_terms_visited: AtomicU64::new(0),
        })
    }

    /// Total term entries inspected by prefix expansion since open or reset (#3298).
    #[must_use]
    pub fn prefix_terms_visited(&self) -> u64 {
        self.prefix_terms_visited.load(Ordering::Relaxed)
    }

    /// Reset the prefix-expansion work counter (#3298).
    pub fn reset_prefix_terms_visited(&self) {
        self.prefix_terms_visited.store(0, Ordering::Relaxed);
    }

    /// A searcher over the latest commit, whoever made it.
    pub(crate) fn searcher(&self) -> Result<Searcher, StoreError> {
        let _meta = self.meta.reading()?;
        self.reader.reload().map_err(|e| map_tantivy(&e))?;
        Ok(self.reader.searcher())
    }

    /// The index's revision, schema, segments, chunk count and supplied byte size, for
    /// `store-show`.
    ///
    /// # Errors
    /// `Io` or `Corrupt` if the index cannot be read.
    pub fn info(&self, bytes: u64) -> Result<IndexInfo, StoreError> {
        let searcher = self.searcher()?;
        Ok(IndexInfo {
            applied: {
                let _meta = self.meta.reading()?;
                read_applied(&self.index)?
            },
            schema_version: SCHEMA_VERSION,
            segments: searcher.segment_readers().len(),
            chunks: searcher.num_docs(),
            bytes,
        })
    }

    /// The number of chunks `reader` can read (all of them for a derivation read).
    ///
    /// # Errors
    /// `Io` or `Corrupt` if the index cannot be read.
    pub fn count_readable(&self, reader: &ReaderFilter) -> Result<u64, StoreError> {
        let searcher = self.searcher()?;
        Self::count_in(&searcher, &self.fields, reader)
    }

    /// Count readable chunks in a pinned PostgreSQL snapshot without creating or
    /// upgrading the index. The access field has the same layout in v2 and v3.
    ///
    /// # Errors
    /// Returns an error for unreadable or unknown schemas.
    pub fn count_snapshot<D: Directory + 'static>(
        directory: D,
        reader: &ReaderFilter,
    ) -> Result<u64, StoreError> {
        let index = Index::open(directory).map_err(|e| map_tantivy(&e))?;
        read_applied(&index)?;
        let (current, fields) = schema::build(false);
        if index.schema() != current && index.schema() != schema::build(true).0 {
            return Err(StoreError::Corrupt(
                "unexpected lexical index schema".into(),
            ));
        }
        let snapshot: IndexReader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()
            .map_err(|e| map_tantivy(&e))?;
        Self::count_in(&snapshot.searcher(), &fields, reader)
    }

    fn count_in(
        searcher: &Searcher,
        fields: &Fields,
        reader: &ReaderFilter,
    ) -> Result<u64, StoreError> {
        let query: Box<dyn tantivy::query::Query> = match query::reader_clause(fields, reader) {
            Some(clause) => clause,
            None => Box::new(tantivy::query::AllQuery),
        };
        let count = query.count(searcher).map_err(|e| map_tantivy(&e))?;
        Ok(u64::try_from(count).unwrap_or(0))
    }

    /// Validate the checksum of every file of every live segment (`store-check`).
    ///
    /// # Errors
    /// `Io` or `Corrupt` if the index's metadata cannot be read.
    pub fn check(&self) -> Result<IndexCheck, StoreError> {
        let _meta = self.meta.reading()?;
        let damaged = self
            .index
            .validate_checksum()
            .map_err(|e| map_tantivy(&e))?;
        let mut damaged: Vec<String> = damaged
            .into_iter()
            .map(|p| p.display().to_string())
            .collect();
        damaged.sort();
        Ok(IndexCheck { damaged })
    }

    /// The files a copy of the index must hold: `meta.json` and the live segments' files. A copy
    /// is consistent only while the caller holds the writer.
    ///
    /// # Errors
    /// `Io` or `Corrupt` if the index's metadata cannot be read.
    pub fn live_files(&self) -> Result<Vec<PathBuf>, StoreError> {
        let metas = {
            let _meta = self.meta.reading()?;
            self.index.load_metas().map_err(|e| map_tantivy(&e))?
        };
        let mut files: Vec<PathBuf> = vec![PathBuf::from("meta.json")];
        files.extend(metas.list_segment_files());
        files.sort();
        files.dedup();
        Ok(files)
    }

    fn chunk_of(&self, document: &TantivyDocument) -> Result<IndexChunk, StoreError> {
        let text = |field| {
            document
                .get_first(field)
                .and_then(|v| v.as_str())
                .map(str::to_owned)
        };
        let blob = text(self.fields.chunk)
            .ok_or_else(|| StoreError::Corrupt("a stored chunk has no record".into()))?;
        let body = text(self.fields.body).unwrap_or_default();
        let mut value: Value = serde_json::from_str(&blob)
            .map_err(|e| StoreError::Corrupt(format!("a stored chunk: {e}")))?;
        if let Value::Object(map) = &mut value {
            map.insert("body".to_owned(), Value::String(body));
        }
        serde_json::from_value(value)
            .map_err(|e| StoreError::Corrupt(format!("a stored chunk: {e}")))
    }

    /// A stored chunk's document id and ordinal.
    fn address(&self, document: &TantivyDocument) -> Result<(String, u64), StoreError> {
        let doc = document
            .get_first(self.fields.doc)
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .ok_or_else(|| StoreError::Corrupt("a stored chunk has no document id".into()))?;
        let ordinal = document
            .get_first(self.fields.ordinal)
            .and_then(|v| v.as_u64())
            .ok_or_else(|| StoreError::Corrupt("a stored chunk has no ordinal".into()))?;
        Ok((doc, ordinal))
    }

    /// The snippet generator of `query`: tantivy's own, weighting each body term by how few
    /// readable live chunks hold it (phase 5 section 9.1), where tantivy's would count every
    /// chunk of the index. `None` when the body's tokenizer is missing, as before.
    fn snippets(
        &self,
        searcher: &Searcher,
        readable: &stats::Readable,
        query: &dyn Query,
    ) -> Result<Option<SnippetGenerator>, StoreError> {
        let body = self.fields.body;
        let mut terms: BTreeSet<Term> = BTreeSet::new();
        query.query_terms(&mut |term, _| {
            if term.field() == body {
                terms.insert(term.clone());
            }
        });
        let mut weights: BTreeMap<String, f32> = BTreeMap::new();
        for term in terms {
            let Some(text) = term.value().as_str().map(str::to_owned) else {
                continue;
            };
            let found = readable
                .doc_freq(searcher, &term)
                .map_err(|e| map_tantivy(&e))?;
            if found > 0 {
                #[allow(clippy::cast_precision_loss)]
                weights.insert(text, 1.0 / (1.0 + found as f32));
            }
        }
        Ok(self
            .index
            .tokenizer_for_field(body)
            .ok()
            .map(|tokenizer| SnippetGenerator::new(weights, tokenizer, body, SNIPPET_CHARS)))
    }
}

/// A score as the integer its fourth decimal place makes: what ordering compares.
#[allow(clippy::cast_possible_truncation)]
fn rounded(score: f32) -> i64 {
    (f64::from(score) * SCORE_SCALE).round() as i64
}

/// The highlighted fragment with `**` around each match, or `None` when nothing matched.
fn highlight(snippet: &tantivy::snippet::Snippet) -> Option<String> {
    let fragment = snippet.fragment();
    if fragment.is_empty() || snippet.highlighted().is_empty() {
        return None;
    }
    let mut out = String::with_capacity(fragment.len() + 8);
    let mut at = 0;
    for range in snippet.highlighted() {
        out.push_str(&fragment[at..range.start]);
        out.push_str("**");
        out.push_str(&fragment[range.clone()]);
        out.push_str("**");
        at = range.end;
    }
    out.push_str(&fragment[at..]);
    Some(out)
}

impl SearchIndex for LexicalIndex {
    fn writer(&self) -> Result<Box<dyn IndexWriterSession>, StoreError> {
        let deadline = Instant::now() + self.lock_timeout;
        loop {
            match self
                .index
                .writer_with_num_threads::<TantivyDocument>(1, WRITER_BUDGET)
            {
                Ok(writer) => {
                    let session = writer::Session::new(
                        &self.index,
                        writer,
                        self.fields.clone(),
                        Arc::clone(&self.meta),
                    )?;
                    return Ok(Box::new(session));
                }
                Err(TantivyError::LockFailure(LockError::LockBusy, _))
                    if Instant::now() < deadline =>
                {
                    std::thread::sleep(LOCK_POLL);
                }
                Err(e) => return Err(map_tantivy(&e)),
            }
        }
    }

    fn applied(&self) -> Result<Rev, StoreError> {
        let _meta = self.meta.reading()?;
        read_applied(&self.index)
    }

    fn search(&self, q: &IndexQuery, reader: &ReaderFilter) -> Result<Vec<ChunkHit>, StoreError> {
        if q.limit == 0 || q.limit > MAX_QUERY_LIMIT {
            return Err(StoreError::invalid(format!(
                "a query limit is 1 to {MAX_QUERY_LIMIT}"
            )));
        }
        let searcher = self.searcher()?;
        let readable = self.statistics.readable(&searcher, &self.fields, reader)?;
        let expansion = query::Expansion {
            searcher: &searcher,
            fields: &self.fields,
            tokenizers: self.index.tokenizers(),
            reader,
            readable: &readable,
            prefixes: &self.prefixes,
            terms_visited: &self.prefix_terms_visited,
        };
        let query: Box<dyn Query> = query::build(
            &self.index,
            &self.fields,
            &q.text,
            &q.filters,
            reader,
            &expansion,
        )?;
        let statistics = stats::Statistics {
            searcher: &searcher,
            readable: &readable,
        };
        let limit = q.limit as usize;
        // The order is total: the score at four decimals descending, then the document id, then
        // the ordinal. Collecting by that key keeps exactly the first `limit`, so which tied
        // chunks make the cut never depends on segment layout, which writes the reader cannot
        // read also change (phase 5 section 9.1).
        let collector =
            TopDocs::with_limit(limit).tweak_score(move |segment: &tantivy::SegmentReader| {
                let docs = segment.fast_fields().str(schema::DOC_FIELD).ok().flatten();
                let ordinals = segment.fast_fields().u64("ordinal").ok();
                move |doc: tantivy::DocId, score: tantivy::Score| {
                    let mut name = String::new();
                    if let Some(column) = &docs
                        && let Some(ord) = column.term_ords(doc).next()
                    {
                        let _ = column.ord_to_str(ord, &mut name);
                    }
                    let ordinal = ordinals
                        .as_ref()
                        .and_then(|column| column.first(doc))
                        .unwrap_or(0);
                    (
                        rounded(score),
                        std::cmp::Reverse(name),
                        std::cmp::Reverse(ordinal),
                    )
                }
            });
        let scored = searcher
            .search_with_statistics_provider(&*query, &collector, &statistics)
            .map_err(|e| map_tantivy(&e))?;
        let mut candidates: Vec<(i64, String, u64, TantivyDocument)> =
            Vec::with_capacity(scored.len());
        for ((score, _, _), address) in scored {
            let document: TantivyDocument = searcher.doc(address).map_err(|e| map_tantivy(&e))?;
            let (doc, ordinal) = self.address(&document)?;
            candidates.push((score, doc, ordinal, document));
        }
        candidates.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.cmp(&b.1))
                .then(a.2.cmp(&b.2))
        });
        let generator = self.snippets(&searcher, &readable, &*query)?;
        candidates
            .into_iter()
            .map(|(score, _, _, document)| {
                let chunk = self.chunk_of(&document)?;
                let snippet = generator
                    .as_ref()
                    .and_then(|g| highlight(&g.snippet(&chunk.body)));
                #[allow(clippy::cast_possible_truncation)]
                let score = (score as f64 / SCORE_SCALE) as f32;
                Ok(ChunkHit {
                    doc: chunk.doc.clone(),
                    ordinal: chunk.ordinal,
                    score,
                    snippet,
                    chunk,
                })
            })
            .collect()
    }

    fn chunks(&self, doc: &str, reader: &ReaderFilter) -> Result<Vec<IndexChunk>, StoreError> {
        let clause = query::constant(Box::new(tantivy::query::TermQuery::new(
            Term::from_field_text(self.fields.doc, doc),
            tantivy::schema::IndexRecordOption::Basic,
        )));
        let mut clauses = vec![(tantivy::query::Occur::Must, clause)];
        if let Some(access) = query::reader_clause(&self.fields, reader) {
            clauses.push((tantivy::query::Occur::Must, query::constant(access)));
        }
        let all = tantivy::query::BooleanQuery::new(clauses);
        let searcher = self.searcher()?;
        let found = searcher
            .search(
                &all,
                &TopDocs::with_limit(schema::MAX_CHUNKS_PER_DOCUMENT + 1).order_by_score(),
            )
            .map_err(|e| map_tantivy(&e))?;
        let mut chunks = Vec::with_capacity(found.len());
        for (_, address) in found {
            let document: TantivyDocument = searcher.doc(address).map_err(|e| map_tantivy(&e))?;
            chunks.push(self.chunk_of(&document)?);
        }
        chunks.sort_by_key(|c| c.ordinal);
        Ok(chunks)
    }

    fn indexed_docs(&self, reader: &ReaderFilter) -> Result<Vec<String>, StoreError> {
        let searcher = self.searcher()?;
        let mut docs = BTreeSet::new();
        for seg in searcher.segment_readers() {
            let store_reader = seg
                .get_store_reader(1)
                .map_err(|e| StoreError::Io(e.to_string()))?;
            for doc_id in 0..seg.max_doc() {
                if seg.is_deleted(doc_id) {
                    continue;
                }
                let document: TantivyDocument =
                    store_reader.get(doc_id).map_err(|e| map_tantivy(&e))?;
                let (id, _) = self.address(&document)?;
                if reader.is_derivation() {
                    docs.insert(id);
                } else {
                    let chunk = self.chunk_of(&document)?;
                    if reader.admits(&chunk.access) {
                        docs.insert(id);
                    }
                }
            }
        }
        Ok(docs.into_iter().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tantivy::directory::RamDirectory;

    #[test]
    fn an_unversioned_directory_replaces_v2_once_and_keeps_v3_commits() {
        for interrupted in [false, true] {
            let dir = RamDirectory::create();
            // Captured from a populated embedded v2 index before the schema change.
            let legacy =
                serde_json::from_str(include_str!("../tests/fixtures/schema-v2.json")).unwrap();
            let old = Index::create(dir.clone(), legacy, schema::settings()).unwrap();
            let mut writer = old.writer::<TantivyDocument>(WRITER_BUDGET).unwrap();
            let mut doc = TantivyDocument::default();
            doc.add_text(old.schema().get_field("access").unwrap(), "space");
            writer.add_document(doc).unwrap();
            let mut commit = writer.prepare_commit().unwrap();
            commit.set_payload(r#"{"schema":2,"applied":42}"#);
            commit.commit().unwrap();
            let files = old.directory().list_managed_files();
            assert!(files.len() > 1);
            drop(writer);
            let open = || {
                LexicalIndex::open(dir.clone(), Duration::from_secs(5), Arc::new(NoopMetaLock))
                    .unwrap()
            };
            if interrupted {
                // A restart after publishing the new metadata but before retiring old files.
                let current = LexicalIndex::open(
                    RamDirectory::create(),
                    Duration::from_secs(5),
                    Arc::new(NoopMetaLock),
                )
                .unwrap();
                Index::create(dir.clone(), current.index.schema(), schema::settings()).unwrap();
            }
            let index = open();
            assert_eq!(index.applied().unwrap(), 0);
            for file in files {
                assert_eq!(
                    dir.exists(&file).unwrap(),
                    file == std::path::Path::new("meta.json")
                );
            }
            let mut session = index.writer().unwrap();
            session.commit(7).unwrap();
            assert_eq!(open().applied().unwrap(), 7);
        }
    }
}
