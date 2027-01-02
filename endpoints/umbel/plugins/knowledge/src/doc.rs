//! Reading one stored document: its text by line, its structure and who may see it.

use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use umbel_okf::Structure;
use umbel_okf::structure::count_lines;
use umbel_sdk::{Cx, HostError};
use umbel_store::{DocMeta, Document, ListQuery, MAX_DOC_META_LOOKUP};

use crate::view::View;

/// A serde enum's wire spelling (`stable`, `human`, `internal`), for fields the index and the
/// results spell as strings.
pub(crate) fn label<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// The metadata of the stored document `id` when the caller's reader filter admits it: a metadata
/// read, so no bytes are loaded.
pub(crate) fn meta<V: View + ?Sized>(
    cx: &V,
    space: &str,
    id: &str,
) -> Result<Option<DocMeta>, HostError> {
    let collection = id
        .split_once('/')
        .map(|(collection, _)| collection.to_owned());
    let page = cx.doc_list(
        space,
        &ListQuery {
            collection,
            prefix: Some(id.to_owned()),
            doc_type: None,
            after: None,
            limit: 1,
        },
    )?;
    // Ids are ordered, and an id sorts before every id it is a prefix of.
    Ok(page.items.into_iter().next().filter(|meta| meta.id == id))
}

/// The metadata of whichever stored documents in `ids` the caller's reader filter admits, fetched
/// by exact id in chunks of at most [`MAX_DOC_META_LOOKUP`] without loading document bodies.
pub(crate) fn metas<V: View + ?Sized>(
    cx: &V,
    space: &str,
    ids: &[String],
) -> Result<BTreeMap<String, DocMeta>, HostError> {
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let distinct: Vec<String> = ids
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut found = BTreeMap::new();
    for chunk in distinct.chunks(MAX_DOC_META_LOOKUP) {
        found.extend(cx.doc_metas(space, chunk)?);
    }
    Ok(found)
}

/// Whether the caller's reader filter admits the stored document `id`.
pub(crate) fn readable<V: View + ?Sized>(cx: &V, space: &str, id: &str) -> Result<bool, HostError> {
    Ok(meta(cx, space, id)?.is_some())
}

/// A document's text and its lines.
pub(crate) struct Loaded {
    pub(crate) doc: Document,
    /// The file's text with the byte order mark stripped (line numbers do not depend on it).
    pub(crate) text: String,
    /// Where each line begins, in bytes.
    starts: Vec<usize>,
    total: usize,
    structure: OnceCell<Structure>,
}

/// The document `id` as the caller may read it; `None` when it is absent or not readable.
pub(crate) fn load(cx: &Cx, space: &str, id: &str) -> Result<Option<Loaded>, HostError> {
    Ok(cx.doc_get(space, id)?.map(Loaded::new))
}

impl Loaded {
    pub(crate) fn new(doc: Document) -> Self {
        let whole = String::from_utf8_lossy(&doc.bytes);
        let text = whole.strip_prefix('\u{feff}').unwrap_or(&whole).to_owned();
        let mut starts = vec![0usize];
        for (at, byte) in text.bytes().enumerate() {
            if byte == b'\n' && at + 1 < text.len() {
                starts.push(at + 1);
            }
        }
        let total = count_lines(&text);
        if total == 0 {
            starts.clear();
        }
        Self {
            doc,
            text,
            starts,
            total,
            structure: OnceCell::new(),
        }
    }

    /// The file's line count.
    pub(crate) fn total_lines(&self) -> usize {
        self.total
    }

    /// Whether this is a code file (no markdown structure).
    pub(crate) fn is_code(&self) -> bool {
        self.doc.doc_type == "code"
    }

    /// Lines `start..=end` (1-based, clamped to the file), without the last line ending.
    pub(crate) fn lines(&self, start: usize, end: usize) -> &str {
        if self.total == 0 || start == 0 || start > end {
            return "";
        }
        let end = end.min(self.total);
        let Some(&from) = self.starts.get(start - 1) else {
            return "";
        };
        let to = self.starts.get(end).copied().unwrap_or(self.text.len());
        let slice = &self.text[from..to];
        slice
            .strip_suffix("\r\n")
            .or_else(|| slice.strip_suffix('\n'))
            .unwrap_or(slice)
    }

    /// One line, without its line ending.
    pub(crate) fn line(&self, number: usize) -> &str {
        self.lines(number, number)
    }

    /// The markdown structure; empty for a code file.
    pub(crate) fn structure(&self) -> &Structure {
        self.structure.get_or_init(|| {
            if self.is_code() {
                return Structure::default();
            }
            match umbel_okf::frontmatter::split(self.doc.bytes.as_slice()) {
                Ok(parts) => umbel_okf::structure(parts.text, parts.body_offset),
                Err(_) => Structure::default(),
            }
        })
    }

    /// The heading texts from the top down to the section that holds `line`.
    pub(crate) fn heading_path_at(&self, line: usize) -> Vec<String> {
        let structure = self.structure();
        let mut at = structure
            .headings
            .iter()
            .rposition(|heading| heading.line <= line);
        while let Some(index) = at {
            let heading = &structure.headings[index];
            if heading.lines.end >= line {
                break;
            }
            at = heading.parent;
        }
        structure.heading_path(at)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    use umbel_sdk::HostError;
    use umbel_store::{
        AccessSet, Change, ChunkHit, ContentHash, Direction, DocMeta, Edge, IndexChunk, IndexQuery,
        ListQuery, MAX_DOC_META_LOOKUP, Page, Rev, Sensitivity, Status, Tier,
    };

    use super::metas;
    use crate::view::View;

    #[derive(Default)]
    struct StubView {
        batches: Mutex<Vec<Vec<String>>>,
    }

    impl View for StubView {
        fn doc_list(&self, _space: &str, _query: &ListQuery) -> Result<Page<DocMeta>, HostError> {
            Err(HostError::NotGranted("doc_list".to_owned()))
        }

        fn doc_metas(
            &self,
            _space: &str,
            ids: &[String],
        ) -> Result<BTreeMap<String, DocMeta>, HostError> {
            self.batches.lock().expect("lock").push(ids.to_vec());
            if ids.len() > MAX_DOC_META_LOOKUP {
                return Err(HostError::Invalid("too many ids".to_owned()));
            }
            let mut out = BTreeMap::new();
            for id in ids {
                out.insert(
                    id.clone(),
                    DocMeta {
                        id: id.clone(),
                        rev: 1,
                        collection: "handbook".to_owned(),
                        path: format!("{id}.md"),
                        doc_type: "note".to_owned(),
                        title: id.clone(),
                        status: Status::Stable,
                        stale_after: None,
                        superseded_by: None,
                        verification_tier: Tier::Unverified,
                        content_hash: ContentHash::of(id.as_bytes()),
                        size: 0,
                        sensitivity: Sensitivity::Internal,
                        flags: Vec::new(),
                        access: AccessSet::new(["space".to_owned()]).expect("access"),
                    },
                );
            }
            Ok(out)
        }

        fn doc_changes(
            &self,
            _space: &str,
            _after: Rev,
            _limit: u32,
        ) -> Result<Vec<Change>, HostError> {
            Ok(Vec::new())
        }

        fn index_search(
            &self,
            _space: &str,
            _query: &IndexQuery,
        ) -> Result<Vec<ChunkHit>, HostError> {
            Ok(Vec::new())
        }

        fn index_chunks(&self, _space: &str, _doc: &str) -> Result<Vec<IndexChunk>, HostError> {
            Ok(Vec::new())
        }

        fn index_applied(&self, _space: &str) -> Result<Rev, HostError> {
            Ok(0)
        }

        fn graph_applied(&self, _space: &str) -> Result<Rev, HostError> {
            Ok(0)
        }

        fn graph_neighbors(
            &self,
            _space: &str,
            _node: &str,
            _kinds: &[String],
            _direction: Direction,
            _limit: u32,
        ) -> Result<Vec<Edge>, HostError> {
            Ok(Vec::new())
        }
    }

    #[test]
    fn doc_metas_deduplicates_and_chunks_above_max_doc_meta_lookup() {
        let view = StubView::default();
        assert!(metas(&view, "main", &[]).expect("empty").is_empty());
        assert!(view.batches.lock().expect("lock").is_empty());

        let mut ids: Vec<String> = (0..(MAX_DOC_META_LOOKUP + 17))
            .map(|i| format!("handbook/doc-{i:04}"))
            .collect();
        ids.push("handbook/doc-0000".to_owned());
        ids.push("handbook/doc-0005".to_owned());

        let found = metas(&view, "main", &ids).expect("chunked metas");
        assert_eq!(found.len(), MAX_DOC_META_LOOKUP + 17);
        let batches = view.batches.lock().expect("lock");
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].len(), MAX_DOC_META_LOOKUP);
        assert_eq!(batches[1].len(), 17);
    }
}
