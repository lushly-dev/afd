//! Search index and structural graph grant families for [`TestServices`].

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use umbel_store::{
    ChunkHit, Direction, DocId, Edge, EdgeKey, GraphBatch, IndexChunk, IndexQuery,
    IndexWriterSession, MAX_NODE_LOOKUP, MAX_QUERY_CHARS, MAX_QUERY_LIMIT, Node, ReaderFilter, Rev,
    StoreError, Subgraph,
};

use super::{SpaceState, TestServices, TestState, lock_state, store_error_to_host};
use crate::{GraphServices, GraphWriteServices, HostError, IndexServices, IndexWriteServices};

fn chunk_matches_filters(chunk: &IndexChunk, query: &IndexQuery) -> bool {
    let f = &query.filters;
    if f.collection
        .as_deref()
        .is_some_and(|c| chunk.collection != c)
    {
        return false;
    }
    if f.doc_type.as_deref().is_some_and(|t| chunk.doc_type != t) {
        return false;
    }
    if !f.tags.iter().all(|tag| chunk.tags.contains(tag)) {
        return false;
    }
    if f.status.as_deref().is_some_and(|s| chunk.status != s) {
        return false;
    }
    if !f.verified.is_empty() && !f.verified.contains(&chunk.verified) {
        return false;
    }
    if f.sensitivity
        .as_deref()
        .is_some_and(|s| chunk.sensitivity != s)
    {
        return false;
    }
    if let Some(after) = &f.updated_after
        && chunk.updated.as_deref().is_none_or(|u| u < after.as_str())
    {
        return false;
    }
    true
}

fn score_chunk(chunk: &IndexChunk, query_text: &str) -> f32 {
    let terms: Vec<String> = query_text
        .split_whitespace()
        .map(|t| t.trim_matches('"').to_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    if terms.is_empty() {
        return 0.0;
    }
    let fields = [
        chunk.title.to_lowercase(),
        chunk.body.to_lowercase(),
        chunk.aliases.join(" ").to_lowercase(),
        chunk
            .description
            .as_deref()
            .unwrap_or_default()
            .to_lowercase(),
        chunk.code.as_deref().unwrap_or_default().to_lowercase(),
    ];
    let mut hits = 0_u32;
    for term in &terms {
        if fields.iter().any(|field| field.contains(term.as_str())) {
            hits += 1;
        }
    }
    hits as f32
}

type AggregatedEdges = BTreeMap<(String, String, String), u64>;

fn aggregate_graph(
    space: &SpaceState,
    reader: &ReaderFilter,
) -> (BTreeMap<String, Node>, AggregatedEdges) {
    let mut nodes: BTreeMap<String, Node> = BTreeMap::new();
    let mut edges: BTreeMap<(String, String, String), u64> = BTreeMap::new();
    for (origin, contribution) in &space.graph_contributions {
        let readable = space
            .documents
            .get(origin)
            .is_some_and(|doc| reader.admits(&doc.access));
        if !readable {
            continue;
        }
        for node in &contribution.nodes {
            nodes.entry(node.id.clone()).or_insert_with(|| node.clone());
        }
        for edge in &contribution.edges {
            let key = (edge.from.clone(), edge.to.clone(), edge.kind.clone());
            let entry = edges.entry(key).or_insert(0);
            *entry = entry.saturating_add(edge.weight);
        }
    }
    edges.retain(|(from, to, _), _| nodes.contains_key(from) && nodes.contains_key(to));
    (nodes, edges)
}

impl IndexServices for TestServices {
    fn index_search(&self, space: &str, query: &IndexQuery) -> Result<Vec<ChunkHit>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("index")?;
        if query.limit == 0 || query.limit > MAX_QUERY_LIMIT {
            return Err(HostError::Invalid(format!(
                "limit must be 1 to {MAX_QUERY_LIMIT}"
            )));
        }
        if query.text.chars().count() > MAX_QUERY_CHARS {
            return Err(HostError::Invalid(format!(
                "query text is at most {MAX_QUERY_CHARS} characters"
            )));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let mut hits = Vec::new();
        for chunks in space_state.index_chunks.values() {
            for chunk in chunks {
                if !reader.admits(&chunk.access) || !chunk_matches_filters(chunk, query) {
                    continue;
                }
                let score = score_chunk(chunk, &query.text);
                if score > 0.0 {
                    hits.push(ChunkHit {
                        doc: chunk.doc.clone(),
                        ordinal: chunk.ordinal,
                        score,
                        snippet: Some(chunk.body.clone()),
                        chunk: chunk.clone(),
                    });
                }
            }
        }
        hits.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| a.doc.cmp(&b.doc))
                .then_with(|| a.ordinal.cmp(&b.ordinal))
        });
        hits.truncate(usize::try_from(query.limit).unwrap_or(usize::MAX));
        Ok(hits)
    }

    fn index_chunks(&self, space: &str, doc: &str) -> Result<Vec<IndexChunk>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("index")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let mut chunks: Vec<IndexChunk> = space_state
            .index_chunks
            .get(doc)
            .into_iter()
            .flatten()
            .filter(|c| reader.admits(&c.access))
            .cloned()
            .collect();
        chunks.sort_by_key(|c| c.ordinal);
        Ok(chunks)
    }

    fn index_applied(&self, space: &str) -> Result<Rev, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("index")?;
        Ok(state.space(space)?.index_applied)
    }
}

struct TestIndexWriter {
    state: Arc<Mutex<TestState>>,
    space: String,
    held: bool,
    cleared: bool,
    staged: BTreeMap<DocId, Vec<IndexChunk>>,
}

impl TestIndexWriter {
    fn release(&mut self) {
        if self.held {
            let mut state = lock_state(&self.state);
            if let Some(space) = state.spaces.get_mut(&self.space) {
                space.index_writer_held = false;
            }
            self.held = false;
        }
    }
}

impl Drop for TestIndexWriter {
    fn drop(&mut self) {
        self.release();
    }
}

impl IndexWriterSession for TestIndexWriter {
    fn applied(&self) -> umbel_store::Result<Rev> {
        let state = lock_state(&self.state);
        let space = state.spaces.get(&self.space).ok_or(StoreError::NotFound)?;
        Ok(space.index_applied)
    }

    fn replace(&mut self, doc: &DocId, chunks: Vec<IndexChunk>) -> umbel_store::Result<()> {
        if !self.held {
            return Err(StoreError::invalid(
                "index writer session has already been closed",
            ));
        }
        self.staged.insert(doc.clone(), chunks);
        Ok(())
    }

    fn clear(&mut self) -> umbel_store::Result<()> {
        if !self.held {
            return Err(StoreError::invalid(
                "index writer session has already been closed",
            ));
        }
        self.cleared = true;
        self.staged.clear();
        Ok(())
    }

    fn commit(&mut self, applied: Rev) -> umbel_store::Result<()> {
        if !self.held {
            return Err(StoreError::invalid(
                "index writer session has already been closed",
            ));
        }
        {
            let mut state = lock_state(&self.state);
            let space = state
                .spaces
                .get_mut(&self.space)
                .ok_or(StoreError::NotFound)?;
            if applied < space.index_applied {
                return Err(StoreError::Conflict {
                    current: Some(space.index_applied.to_string()),
                });
            }
            if self.cleared {
                space.index_chunks.clear();
                self.cleared = false;
            }
            for (doc, chunks) in std::mem::take(&mut self.staged) {
                if chunks.is_empty() {
                    space.index_chunks.remove(&doc);
                } else {
                    space.index_chunks.insert(doc, chunks);
                }
            }
            space.index_applied = applied;
            space.index_writer_held = false;
        }
        self.held = false;
        Ok(())
    }

    fn abort(&mut self) {
        self.cleared = false;
        self.staged.clear();
        self.release();
    }
}

impl IndexWriteServices for TestServices {
    fn index_writer(&self, space: &str) -> Result<Box<dyn IndexWriterSession>, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("index_write")?;
        let space_state = state.space_mut(space)?;
        if space_state.index_writer_held {
            return Err(HostError::Busy(format!(
                "index writer for space `{space}` is already held"
            )));
        }
        space_state.index_writer_held = true;
        Ok(Box::new(TestIndexWriter {
            state: Arc::clone(&self.state),
            space: space.to_owned(),
            held: true,
            cleared: false,
            staged: BTreeMap::new(),
        }))
    }
}

impl GraphServices for TestServices {
    fn graph_neighbors(
        &self,
        space: &str,
        node: &str,
        kinds: &[String],
        direction: Direction,
        limit: u32,
    ) -> Result<Vec<Edge>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("graph")?;
        if limit == 0 {
            return Err(HostError::Invalid("limit must be at least 1".to_owned()));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let (_, edges) = aggregate_graph(space_state, &reader);
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        Ok(edges
            .into_iter()
            .filter(|((from, to, kind), _)| {
                let dir_ok = match direction {
                    Direction::Out => from == node,
                    Direction::In => to == node,
                    Direction::Both => from == node || to == node,
                };
                let kind_ok = kinds.is_empty() || kinds.contains(kind);
                dir_ok && kind_ok
            })
            .take(limit)
            .map(|((from, to, kind), weight)| Edge {
                from,
                to,
                kind,
                weight,
            })
            .collect())
    }

    fn graph_nodes(&self, space: &str, ids: &[String]) -> Result<Vec<Node>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("graph")?;
        if ids.len() > MAX_NODE_LOOKUP {
            return Err(HostError::Invalid(format!(
                "at most {MAX_NODE_LOOKUP} node ids per lookup"
            )));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let (nodes, _) = aggregate_graph(space_state, &reader);
        let wanted: std::collections::BTreeSet<&str> = ids.iter().map(String::as_str).collect();
        Ok(nodes
            .into_iter()
            .filter(|(id, _)| wanted.contains(id.as_str()))
            .map(|(_, node)| node)
            .collect())
    }

    fn graph_edges(
        &self,
        space: &str,
        kind: &str,
        after: Option<&EdgeKey>,
        limit: u32,
    ) -> Result<Vec<Edge>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("graph")?;
        if limit == 0 {
            return Err(HostError::Invalid("limit must be at least 1".to_owned()));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let (_, edges) = aggregate_graph(space_state, &reader);
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        Ok(edges
            .into_iter()
            .filter(|((from, to, k), _)| {
                if k != kind {
                    return false;
                }
                match after {
                    None => true,
                    Some(key) => {
                        (from.as_str(), to.as_str()) > (key.from.as_str(), key.to.as_str())
                    }
                }
            })
            .take(limit)
            .map(|((from, to, kind), weight)| Edge {
                from,
                to,
                kind,
                weight,
            })
            .collect())
    }

    fn graph_subgraph(&self, space: &str) -> Result<Subgraph, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("graph")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let (nodes, edges) = aggregate_graph(space_state, &reader);
        Ok(Subgraph {
            nodes: nodes.into_values().collect(),
            edges: edges
                .into_iter()
                .map(|((from, to, kind), weight)| Edge {
                    from,
                    to,
                    kind,
                    weight,
                })
                .collect(),
        })
    }

    fn graph_applied(&self, space: &str) -> Result<Rev, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("graph")?;
        Ok(state.space(space)?.graph_applied)
    }
}

impl GraphWriteServices for TestServices {
    fn graph_apply(&self, space: &str, batch: GraphBatch, applied: Rev) -> Result<(), HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("graph_write")?;
        batch.check().map_err(store_error_to_host)?;
        let space_state = state.space_mut(space)?;
        if applied < space_state.graph_applied {
            return Err(HostError::Conflict {
                current: Some(space_state.graph_applied.to_string()),
            });
        }
        if applied > space_state.rev {
            return Err(HostError::Invalid(format!(
                "applied revision {applied} exceeds document store head {}",
                space_state.rev
            )));
        }
        for (origin, contribution) in &batch.entries {
            if contribution.is_some() && !space_state.documents.contains_key(origin) {
                return Err(HostError::Invalid(format!(
                    "graph origin document `{origin}` is not stored"
                )));
            }
        }
        for (origin, contribution) in batch.entries {
            match contribution {
                Some(graph) => {
                    space_state.graph_contributions.insert(origin, graph);
                }
                None => {
                    space_state.graph_contributions.remove(&origin);
                }
            }
        }
        space_state.graph_applied = applied;
        Ok(())
    }
}
