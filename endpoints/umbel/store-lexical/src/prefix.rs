//! Per-segment, per-access-token term lists for bounded prefix expansion (phase 5 section 9.1,
//! phase 6 section 4.8, #3298).
//!
//! Walking a segment's shared term dictionary for a prefix visits every hidden term between
//! readable ones. Instead, for filtered readers (`ReaderFilter::Tokens`), each `(SegmentId,
//! delete_opstamp, access_token)` caches sorted, deduplicated term lists for the seven
//! prefix-capable fields built strictly from the live stored chunks carrying `access_token`:
//! - Segments where `access_token` has no live postings are skipped in O(1) with zero docstore
//!   reads and zero terms visited.
//! - Hidden chunks and hidden terms are never read or visited, even on cold start or after
//!   segment merges.
//! - `"space"` is shared across all readers of the space, and per-segment keying keeps existing
//!   segments warm when hidden documents commit to new segments.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use tantivy::index::SegmentId;
use tantivy::schema::{Field, IndexRecordOption, Value as _};
use tantivy::tokenizer::{MAX_TOKEN_LEN, TokenizerManager};
use tantivy::{DocSet, Searcher, SegmentReader, TERMINATED, TantivyDocument, Term};
use umbel_store::StoreError;

use super::map_tantivy;
use super::schema::{Fields, PLAIN, STEMMED};

/// Maximum cached `(segment, delete_opstamp, access_token)` vocabularies per index.
const MAX_CACHED: usize = 256;

/// Prefix-capable text fields stored inside the `chunk` JSON blob (`body` is stored separately).
#[derive(Deserialize)]
struct StoredChunkFields {
    title: String,
    #[serde(default)]
    aliases: Vec<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    heading_path: Vec<String>,
    #[serde(default)]
    code: Option<String>,
    path: String,
}

type CacheKey = (SegmentId, Option<u64>, String);

/// Sorted, deduplicated terms per prefix-capable field for one `(segment, access_token)`.
pub(crate) struct TokenVocab {
    fields: BTreeMap<Field, Vec<String>>,
}

impl TokenVocab {
    /// Sorted terms for `field`, or an empty slice if none.
    pub(crate) fn terms(&self, field: Field) -> &[String] {
        self.fields.get(&field).map_or(&[], Vec::as_slice)
    }

    /// Build from live chunks in `segment` that carry `token` in `fields.access`.
    /// Returns `Ok(None)` when `token` has no live chunks in `segment`.
    fn build(
        segment: &SegmentReader,
        fields: &Fields,
        tokenizers: &TokenizerManager,
        token: &str,
    ) -> Result<Option<Self>, StoreError> {
        let access_index = segment
            .inverted_index(fields.access)
            .map_err(|e| map_tantivy(&e))?;
        let access_term = Term::from_field_text(fields.access, token);
        let Some(mut postings) = access_index
            .read_postings(&access_term, IndexRecordOption::Basic)
            .map_err(|e| map_tantivy(&tantivy::TantivyError::from(e)))?
        else {
            return Ok(None);
        };
        let mut docs = Vec::new();
        let mut doc = postings.doc();
        while doc != TERMINATED {
            if !segment.is_deleted(doc) {
                docs.push(doc);
            }
            doc = postings.advance();
        }
        if docs.is_empty() {
            return Ok(None);
        }
        let mut sets: BTreeMap<Field, BTreeSet<String>> = BTreeMap::new();
        let store_reader = segment
            .get_store_reader(64)
            .map_err(|e| map_tantivy(&tantivy::TantivyError::from(e)))?;
        for doc in docs {
            let stored: TantivyDocument = store_reader.get(doc).map_err(|e| map_tantivy(&e))?;
            if let Some(body) = stored.get_first(fields.body).and_then(|v| v.as_str()) {
                collect_tokens(
                    tokenizers,
                    STEMMED,
                    body,
                    sets.entry(fields.body).or_default(),
                )?;
            }
            if let Some(blob) = stored.get_first(fields.chunk).and_then(|v| v.as_str()) {
                let parsed: StoredChunkFields = serde_json::from_str(blob)
                    .map_err(|e| StoreError::Corrupt(format!("a stored chunk: {e}")))?;
                collect_tokens(
                    tokenizers,
                    STEMMED,
                    &parsed.title,
                    sets.entry(fields.title).or_default(),
                )?;
                if !parsed.aliases.is_empty() {
                    let joined = parsed.aliases.join(" ");
                    collect_tokens(
                        tokenizers,
                        STEMMED,
                        &joined,
                        sets.entry(fields.aliases).or_default(),
                    )?;
                }
                if let Some(description) = &parsed.description {
                    collect_tokens(
                        tokenizers,
                        STEMMED,
                        description,
                        sets.entry(fields.description).or_default(),
                    )?;
                }
                if !parsed.heading_path.is_empty() {
                    let joined = parsed.heading_path.join(" ");
                    collect_tokens(
                        tokenizers,
                        STEMMED,
                        &joined,
                        sets.entry(fields.headings).or_default(),
                    )?;
                }
                if let Some(code) = &parsed.code {
                    collect_tokens(
                        tokenizers,
                        PLAIN,
                        code,
                        sets.entry(fields.code).or_default(),
                    )?;
                }
                collect_tokens(
                    tokenizers,
                    PLAIN,
                    &parsed.path,
                    sets.entry(fields.path).or_default(),
                )?;
            }
        }
        let fields = sets
            .into_iter()
            .map(|(field, set)| (field, set.into_iter().collect()))
            .collect();
        Ok(Some(Self { fields }))
    }
}

fn collect_tokens(
    tokenizers: &TokenizerManager,
    tokenizer: &str,
    text: &str,
    out: &mut BTreeSet<String>,
) -> Result<(), StoreError> {
    if text.is_empty() {
        return Ok(());
    }
    let mut analyzer = tokenizers.get(tokenizer).ok_or_else(|| {
        StoreError::Corrupt(format!("the tokenizer `{tokenizer}` is not registered"))
    })?;
    let mut stream = analyzer.token_stream(text);
    while stream.advance() {
        let tok = &stream.token().text;
        if tok.len() <= MAX_TOKEN_LEN {
            out.insert(tok.clone());
        }
    }
    Ok(())
}

/// Per-index bounded LRU cache of per-segment, per-access-token vocabularies.
#[derive(Default)]
pub(crate) struct Cache {
    entries: Mutex<Vec<(CacheKey, Arc<TokenVocab>)>>,
}

impl Cache {
    /// Return the cached vocabulary for `(segment, token)`, building it lazily from live chunks
    /// carrying `token` when absent. Returns `Ok(None)` when `token` has no live chunks in
    /// `segment` (zero cache entry allocated).
    pub(crate) fn vocab(
        &self,
        searcher: &Searcher,
        segment: &SegmentReader,
        fields: &Fields,
        tokenizers: &TokenizerManager,
        token: &str,
    ) -> Result<Option<Arc<TokenVocab>>, StoreError> {
        let key: CacheKey = (
            segment.segment_id(),
            segment.delete_opstamp(),
            token.to_owned(),
        );
        if let Ok(mut entries) = self.entries.lock()
            && let Some(pos) = entries.iter().position(|(k, _)| *k == key)
        {
            let entry = entries.remove(pos);
            let found = Arc::clone(&entry.1);
            entries.push(entry);
            return Ok(Some(found));
        }
        let Some(built) = TokenVocab::build(segment, fields, tokenizers, token)? else {
            return Ok(None);
        };
        let vocab = Arc::new(built);
        if let Ok(mut entries) = self.entries.lock() {
            let live: BTreeSet<(SegmentId, Option<u64>)> = searcher
                .segment_readers()
                .iter()
                .map(|s| (s.segment_id(), s.delete_opstamp()))
                .collect();
            entries.retain(|((id, op, _), _)| live.contains(&(*id, *op)));
            if let Some(pos) = entries.iter().position(|(k, _)| *k == key) {
                entries.remove(pos);
            }
            if entries.len() >= MAX_CACHED {
                entries.remove(0);
            }
            entries.push((key, Arc::clone(&vocab)));
        }
        Ok(Some(vocab))
    }
}
