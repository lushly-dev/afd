//! The version 4 groups' corpus: a few documents, records, graph rows, chunks and memory records
//! under four access shapes, with non-ASCII ids and ids differing only in case, and what each of
//! three readers reads of it as one string, so two stores compare byte for byte.

use std::fmt::Write as _;

use super::super::memory::{ADA, BO, P_ADA, P_BO};
use super::super::{Ctx, Stores, everyone, reader, samples};
use crate::memory::{AsOf, MemoryList, MemoryOrder, ReadFlags, RecallQuery, ScopeQuery};
use crate::{
    DocGraph, Edge, Expect, GraphBatch, IndexFilters, IndexQuery, ListQuery, MemoryQuery, Node,
    ReaderFilter, Rev,
};

/// The corpus's documents: id, access and text. Ids that differ only in case, and non-ASCII ones
/// (a precomposed letter, CJK, and a combining sequence), so an order by collation fails.
pub(super) const DOCUMENTS: &[(&str, &[&str], &str)] = &[
    ("corpus/Ünïcödé", &["space"], "corpus shared ünïcödé note"),
    ("corpus/doc-a", &["group:eng"], "corpus engineering note"),
    ("corpus/Doc-A", &[P_ADA], "corpus private note for ada"),
    ("corpus/日本語", &[P_BO], "corpus private note for bo"),
    (
        "corpus/e\u{301}",
        &["space", "group:eng"],
        "corpus combining note",
    ),
];

/// The record namespace and kind.
pub(super) const RECORD_NS: &str = "corpus";
pub(super) const RECORD_KIND: &str = "note";

/// The memory records: number, owner, access and text.
pub(super) const MEMORIES: &[(u64, &str, &[&str], &str)] = &[
    (1, ADA, &[P_ADA], "corpus memory for ada alone"),
    (2, BO, &[P_BO], "corpus memory for bo alone"),
    (3, ADA, &["space"], "corpus memory the space shares"),
    (4, BO, &["group:eng"], "corpus memory engineering reads"),
];

/// The three readers every comparison runs for.
pub(super) fn readers() -> [ReaderFilter; 3] {
    [
        reader(&[P_ADA, "space"]),
        reader(&[P_BO, "space"]),
        reader(&["group:eng"]),
    ]
}

/// The graph a document contributes: its node, a node of its own, and an edge between them.
pub(super) fn graph_of(id: &str) -> DocGraph {
    DocGraph {
        nodes: vec![
            Node {
                id: format!("doc:{id}"),
                kind: "document".to_owned(),
                label: id.to_owned(),
            },
            Node {
                id: format!("topic:{id}"),
                kind: "topic".to_owned(),
                label: format!("topic of {id}"),
            },
        ],
        edges: vec![Edge {
            from: format!("doc:{id}"),
            to: format!("topic:{id}"),
            kind: "about".to_owned(),
            weight: 1,
        }],
    }
}

/// Write the documents and their records, the graph and (when there is one) the index at the
/// head, and (when there is one) the memory records. Answers the head.
pub(super) fn write(stores: &Stores) -> Result<Rev, String> {
    let d = &*stores.documents;
    for (id, access, text) in DOCUMENTS {
        d.put_document(
            samples::document(id, access, text, "corpus"),
            Expect::Absent,
        )
        .ctx("put_document")?;
        d.put_record(
            RECORD_NS,
            RECORD_KIND,
            id,
            serde_json::json!({ "about": id, "text": text }),
            samples::envelope(access, "corpus", "2026-11-02T10:00:00.000Z"),
            Expect::Absent,
        )
        .ctx("put_record")?;
    }
    let head = d.head().ctx("head")?;
    let batch = GraphBatch {
        entries: DOCUMENTS
            .iter()
            .map(|(id, _, _)| ((*id).to_owned(), Some(graph_of(id))))
            .collect(),
    };
    stores.graph.apply(batch, head).ctx("graph apply")?;
    if let Some(index) = &stores.index {
        let mut writer = index.writer().ctx("index writer")?;
        for (id, access, text) in DOCUMENTS {
            let chunk = samples::chunk(id, 0, &format!("Title {id}"), text, access);
            writer
                .replace(&(*id).to_owned(), vec![chunk])
                .ctx("replace")?;
        }
        writer.commit(head).ctx("index commit")?;
    }
    if let Some(memory) = &stores.memory {
        // One principal a batch.
        for (n, owner, access, text) in MEMORIES {
            let entry = samples::memory_entry(*n, owner, access, &format!("Corpus {n}"), text);
            memory
                .write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
                .ctx("memory write")?;
        }
    }
    Ok(head)
}

/// What the reads cover besides documents, records, changes and the graph.
#[derive(Clone, Copy)]
pub(super) struct Reads {
    /// The index's search and chunks.
    pub(super) index: bool,
    /// The memory store's list, records and recall.
    pub(super) memory: bool,
}

/// Everything `reader` reads of the store, as one string: documents (listed and fetched),
/// records, changes, the readable head, the graph and, as `reads` says, the index and memory.
pub(super) fn view(stores: &Stores, reader: &ReaderFilter, reads: Reads) -> Result<String, String> {
    let d = &*stores.documents;
    let mut out = String::new();
    let listed = d
        .list_documents(&ListQuery::all(500), reader)
        .ctx("list_documents")?;
    let _ = writeln!(out, "documents {:?}", listed.items);
    for meta in &listed.items {
        let doc = d.get_document(&meta.id, reader).ctx("get_document")?;
        let _ = writeln!(out, "document {:?}", doc.map(|doc| doc.bytes.clone()));
    }
    let records = d
        .list_records(RECORD_NS, RECORD_KIND, None, 500, reader)
        .ctx("list_records")?;
    let _ = writeln!(out, "records {:?}", records.items);
    let changes = d.changes(0, 1000, reader, None).ctx("changes")?;
    let _ = writeln!(out, "changes {changes:?}");
    let head = d.head().ctx("head")?;
    let _ = writeln!(
        out,
        "readable {}",
        d.last_readable_document(head, reader)
            .ctx("last_readable_document")?
    );
    let graph = stores.graph.subgraph(reader).ctx("subgraph")?;
    let _ = writeln!(out, "graph {graph:?}");
    if reads.index
        && let Some(index) = &stores.index
    {
        let query = IndexQuery {
            text: "corpus note".to_owned(),
            filters: IndexFilters::default(),
            limit: 50,
        };
        let hits = index.search(&query, reader).ctx("search")?;
        let _ = writeln!(out, "search {hits:?}");
        for (id, _, _) in DOCUMENTS {
            let _ = writeln!(out, "chunks {:?}", index.chunks(id, reader).ctx("chunks")?);
        }
    }
    if reads.memory
        && let Some(memory) = &stores.memory
    {
        let now = samples::MEMORY_AT + 1;
        let flags = ReadFlags {
            include_flagged: true,
            include_expired: false,
            now,
        };
        let list = MemoryList {
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            push: None,
            as_of: AsOf::at(now),
            flags,
            order: MemoryOrder::Recorded,
            after: None,
            limit: 500,
        };
        let page = match memory.list(&list, reader) {
            // A store nothing was written to reads as empty.
            Err(crate::StoreError::NotProvisioned) => {
                let _ = writeln!(out, "memory none");
                return Ok(out);
            }
            page => page.ctx("memory list")?,
        };
        let _ = writeln!(out, "memory {:?}", page.items);
        for (n, _, _, _) in MEMORIES {
            let record = memory
                .get(&samples::memory_id(*n), AsOf::at(now), flags, reader)
                .ctx("memory get")?;
            let _ = writeln!(out, "memory record {record:?}");
        }
        let recall = RecallQuery {
            query: MemoryQuery::parse("corpus memory").ctx("parse")?,
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            push: None,
            as_of: AsOf::at(now),
            flags,
            limit: 50,
        };
        let _ = writeln!(
            out,
            "recall {:?}",
            memory.recall(&recall, reader).ctx("recall")?
        );
    }
    Ok(out)
}

/// [`view`] for each of the three readers.
pub(super) fn views(stores: &Stores, reads: Reads) -> Result<Vec<String>, String> {
    readers()
        .iter()
        .map(|reader| view(stores, reader, reads))
        .collect()
}

/// Whether anything is readable to the space's readers: a document, a record or a change.
pub(super) fn anything_readable(stores: &Stores) -> Result<bool, String> {
    let d = &*stores.documents;
    let docs = d
        .list_documents(&ListQuery::all(10), &everyone())
        .ctx("list_documents")?;
    Ok(!docs.items.is_empty() || d.head().ctx("head")? > 0)
}
