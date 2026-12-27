//! The store methods of [`Cx`] (phase 2 specification, section 3.3): files, documents, records,
//! the index, the graph, derivation reads and `as_reader`, each granted separately and scoped to
//! the call's spaces.
//!
//! Every method takes the space explicitly and the host refuses a space outside
//! [`CallContext::spaces`](crate::CallContext::spaces). [`Cx::in_space`] binds one space after
//! the same check, so a multi-space handler writes `cx.in_space("beta")?.index_search(&query)`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use umbel_store::lane::{FindPage, LaneRecord, MatchPage, RecordFind, RecordMatch, Standing};
use umbel_store::{
    Change, ChunkHit, ContentHash, Direction, DocMeta, Document, DocumentWrite, Edge, EdgeKey,
    Envelope, Expect, GraphBatch, IndexChunk, IndexQuery, IndexWriterSession, ListQuery, Node,
    Page, Record, RecordMeta, Rev, Subgraph,
};

use crate::cx::{Cx, HostError, WalCheckpoint};
use crate::services::ReadServices;

/// One file of a collection, as `content_list` reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContentEntry {
    /// The path relative to the collection root, with `/` separators.
    pub path: String,
    /// The size in bytes.
    pub size: u64,
    /// The modification time, in milliseconds since the Unix epoch.
    pub mtime_ms: i64,
}

/// One collection of a space as the workspace declares it (`[spaces.<id>.collections.<cid>]`),
/// without its root: a plugin addresses files by collection and relative path, and no path
/// outside the collection ever reaches it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CollectionInfo {
    /// The collection id.
    pub id: String,
    /// `markdown` or `code`.
    pub kind: String,
    /// Globset patterns of the files to read.
    pub include: Vec<String>,
    /// Globset patterns of the files to skip.
    pub exclude: Vec<String>,
    /// The default access set of its documents (tokens).
    pub access: Vec<String>,
    /// The default sensitivity of its documents.
    pub sensitivity: String,
    /// The type of a file without frontmatter or without `type`.
    pub default_type: String,
    /// Whether a file whose frontmatter fails the schema is skipped.
    pub strict: bool,
    /// The largest file read, in bytes.
    pub max_file_bytes: u64,
    /// Where the collection's documents are read from (phase 6 section 5.8, D146): `files`, under
    /// its root, or `store`, the document store itself, whose root only `sources-import` and
    /// `sources-export` read and write, at the operator's command line. `files` when absent.
    #[serde(default = "files_source")]
    pub source: String,
}

fn files_source() -> String {
    "files".to_owned()
}

/// One collection of a space as a reader of its documents sees it (phase 4 step 4, amendment 1):
/// its id, kind, default access set and sensitivity, and nothing else. No root, no glob, no file
/// name and no file byte: it says who reads what the collection holds, which is what a document
/// read already reveals of each document, not what it holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CollectionMeta {
    /// The collection id.
    pub id: String,
    /// `markdown` or `code`.
    pub kind: String,
    /// The default access set of its documents (tokens): who can read a document created there.
    pub access: Vec<String>,
    /// The default sensitivity of its documents.
    pub sensitivity: String,
}

/// The read methods as another principal, from [`Cx::as_reader`]: the same filter the host
/// builds for that principal in the call's spaces, and nothing that writes. It holds the four
/// read families only ([`ReadServices`]), so no write method is reachable through it.
pub struct Reader {
    services: Box<dyn ReadServices>,
}

impl Reader {
    /// A reader over services that answer the read methods; the host builds it.
    pub fn new(services: Box<dyn ReadServices>) -> Self {
        Self { services }
    }
}

impl std::fmt::Debug for Reader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Reader").finish_non_exhaustive()
    }
}

/// Where the read methods find their services.
trait Services {
    fn services(&self) -> Result<&dyn ReadServices, HostError>;
    /// The call's spaces are checked here as well as by the host.
    fn guard(&self, space: &str) -> Result<(), HostError>;
}

impl Services for Cx {
    fn services(&self) -> Result<&dyn ReadServices, HostError> {
        self.host().map(|host| host as &dyn ReadServices)
    }

    fn guard(&self, space: &str) -> Result<(), HostError> {
        self.check_space(space)
    }
}

impl Services for Reader {
    fn services(&self) -> Result<&dyn ReadServices, HostError> {
        Ok(self.services.as_ref())
    }

    fn guard(&self, _space: &str) -> Result<(), HostError> {
        // The host built the reader for the call's spaces and checks each read.
        Ok(())
    }
}

macro_rules! reads {
    ($owner:ty) => {
        impl $owner {
            /// Grant `documents`: one document, or `None` when absent or not readable.
            ///
            /// # Errors
            /// See [`DocumentServices::doc_get`](crate::DocumentServices::doc_get).
            pub fn doc_get(&self, space: &str, id: &str) -> Result<Option<Document>, HostError> {
                self.guard(space)?;
                self.services()?.doc_get(space, id)
            }
            /// Grant `documents`: which of `ids` exist and are readable, without loading bodies.
            ///
            /// # Errors
            /// See [`DocumentServices::doc_exists`](crate::DocumentServices::doc_exists).
            pub fn doc_exists(
                &self,
                space: &str,
                ids: &[String],
            ) -> Result<BTreeSet<String>, HostError> {
                self.guard(space)?;
                self.services()?.doc_exists(space, ids)
            }
            /// Grant `documents`: metadata of whichever of `ids` exist and are readable, keyed by
            /// exact document id, without loading bodies.
            ///
            /// # Errors
            /// See [`DocumentServices::doc_metas`](crate::DocumentServices::doc_metas).
            pub fn doc_metas(
                &self,
                space: &str,
                ids: &[String],
            ) -> Result<BTreeMap<String, DocMeta>, HostError> {
                self.guard(space)?;
                self.services()?.doc_metas(space, ids)
            }
            /// Grant `documents`: readable documents, ordered by id.
            ///
            /// # Errors
            /// See [`DocumentServices::doc_list`](crate::DocumentServices::doc_list).
            pub fn doc_list(
                &self,
                space: &str,
                query: &ListQuery,
            ) -> Result<Page<DocMeta>, HostError> {
                self.guard(space)?;
                self.services()?.doc_list(space, query)
            }
            /// Grant `documents`: the readable changes after `after`.
            ///
            /// # Errors
            /// See [`DocumentServices::doc_changes`](crate::DocumentServices::doc_changes).
            pub fn doc_changes(
                &self,
                space: &str,
                after: Rev,
                limit: u32,
                trace: Option<&str>,
            ) -> Result<Vec<Change>, HostError> {
                self.guard(space)?;
                self.services()?.doc_changes(space, after, limit, trace)
            }
            /// Grant `documents`: the access tokens of the caller's reader filter in the space.
            ///
            /// # Errors
            /// See [`DocumentServices::reader_tokens`](crate::DocumentServices::reader_tokens).
            pub fn reader_tokens(&self, space: &str) -> Result<Vec<String>, HostError> {
                self.guard(space)?;
                self.services()?.reader_tokens(space)
            }
            /// Grant `documents`: the space's collections whose readers include the caller, as
            /// metadata only (phase 4 step 4, amendment 1).
            ///
            /// # Errors
            /// See
            /// [`DocumentServices::readable_collections`](crate::DocumentServices::readable_collections).
            pub fn readable_collections(
                &self,
                space: &str,
            ) -> Result<Vec<CollectionMeta>, HostError> {
                self.guard(space)?;
                self.services()?.readable_collections(space)
            }
            /// Grant `records`: one record of the instance's own namespace.
            ///
            /// # Errors
            /// See [`RecordServices::record_get`](crate::RecordServices::record_get).
            pub fn record_get(
                &self,
                space: &str,
                kind: &str,
                id: &str,
            ) -> Result<Option<Record>, HostError> {
                self.guard(space)?;
                self.services()?.record_get(space, kind, id)
            }
            /// Grant `records`: readable records of one kind.
            ///
            /// # Errors
            /// See [`RecordServices::record_list`](crate::RecordServices::record_list).
            pub fn record_list(
                &self,
                space: &str,
                kind: &str,
                after: Option<&str>,
                limit: u32,
            ) -> Result<Page<Record>, HostError> {
                self.guard(space)?;
                self.services()?.record_list(space, kind, after, limit)
            }
            /// Grant `records`: one record of a declared kind, with its label (records host
            /// specification, section 7).
            ///
            /// # Errors
            /// See [`RecordServices::record_read`](crate::RecordServices::record_read).
            pub fn record_read(
                &self,
                space: &str,
                kind: &str,
                id: &str,
                standings: &[Standing],
                verified_only: bool,
            ) -> Result<Option<LaneRecord>, HostError> {
                self.guard(space)?;
                self.services()?
                    .record_read(space, kind, id, standings, verified_only)
            }
            /// Grant `records`: the readable records of a declared kind by key and by text.
            ///
            /// # Errors
            /// See [`RecordServices::record_find`](crate::RecordServices::record_find).
            pub fn record_find(
                &self,
                space: &str,
                query: &RecordFind,
            ) -> Result<FindPage, HostError> {
                self.guard(space)?;
                self.services()?.record_find(space, query)
            }
            /// Grant `records`: the identical and the nearest readable records of each text.
            ///
            /// # Errors
            /// See [`RecordServices::record_match`](crate::RecordServices::record_match).
            pub fn record_match(
                &self,
                space: &str,
                query: &RecordMatch,
            ) -> Result<MatchPage, HostError> {
                self.guard(space)?;
                self.services()?.record_match(space, query)
            }
            /// Grant `index`: search under the reader filter.
            ///
            /// # Errors
            /// See [`IndexServices::index_search`](crate::IndexServices::index_search).
            pub fn index_search(
                &self,
                space: &str,
                query: &IndexQuery,
            ) -> Result<Vec<ChunkHit>, HostError> {
                self.guard(space)?;
                self.services()?.index_search(space, query)
            }
            /// Grant `index`: the stored chunks of one readable document.
            ///
            /// # Errors
            /// See [`IndexServices::index_chunks`](crate::IndexServices::index_chunks).
            pub fn index_chunks(
                &self,
                space: &str,
                doc: &str,
            ) -> Result<Vec<IndexChunk>, HostError> {
                self.guard(space)?;
                self.services()?.index_chunks(space, doc)
            }
            /// Grant `index`: the revision the space's index reflects.
            ///
            /// # Errors
            /// See [`IndexServices::index_applied`](crate::IndexServices::index_applied).
            pub fn index_applied(&self, space: &str) -> Result<Rev, HostError> {
                self.guard(space)?;
                self.services()?.index_applied(space)
            }
            /// Grant `graph`: the readable edges incident to a node.
            ///
            /// # Errors
            /// See [`GraphServices::graph_neighbors`](crate::GraphServices::graph_neighbors).
            pub fn graph_neighbors(
                &self,
                space: &str,
                node: &str,
                kinds: &[String],
                direction: Direction,
                limit: u32,
            ) -> Result<Vec<Edge>, HostError> {
                self.guard(space)?;
                self.services()?
                    .graph_neighbors(space, node, kinds, direction, limit)
            }
            /// Grant `graph`: the readable ones among `ids`.
            ///
            /// # Errors
            /// See [`GraphServices::graph_nodes`](crate::GraphServices::graph_nodes).
            pub fn graph_nodes(&self, space: &str, ids: &[String]) -> Result<Vec<Node>, HostError> {
                self.guard(space)?;
                self.services()?.graph_nodes(space, ids)
            }
            /// Grant `graph`: readable edges of one kind, after `after`.
            ///
            /// # Errors
            /// See [`GraphServices::graph_edges`](crate::GraphServices::graph_edges).
            pub fn graph_edges(
                &self,
                space: &str,
                kind: &str,
                after: Option<&EdgeKey>,
                limit: u32,
            ) -> Result<Vec<Edge>, HostError> {
                self.guard(space)?;
                self.services()?.graph_edges(space, kind, after, limit)
            }
            /// Grant `graph`: the store revision the space's graph reflects.
            ///
            /// # Errors
            /// See [`GraphServices::graph_applied`](crate::GraphServices::graph_applied).
            pub fn graph_applied(&self, space: &str) -> Result<Rev, HostError> {
                self.guard(space)?;
                self.services()?.graph_applied(space)
            }
            /// Grant `graph`: the whole readable graph of the space.
            ///
            /// # Errors
            /// See [`GraphServices::graph_subgraph`](crate::GraphServices::graph_subgraph).
            pub fn graph_subgraph(&self, space: &str) -> Result<Subgraph, HostError> {
                self.guard(space)?;
                self.services()?.graph_subgraph(space)
            }
        }
    };
}

reads!(Cx);
reads!(Reader);

impl Cx {
    /// Grant `documents`: a store revision of `space` as the caller may see it (phase 5 section
    /// 9.3): a sealed `r1.<token>` of the last revision it can read at or below `rev` when its
    /// positions are sealed, else `rev` as a number.
    ///
    /// # Errors
    /// See [`DocumentServices::doc_position`](crate::DocumentServices::doc_position).
    pub fn doc_position(&self, space: &str, rev: Rev) -> Result<Value, HostError> {
        self.check_space(space)?;
        self.host()?.doc_position(space, rev)
    }

    /// Grant `documents`: the revision a value [`Cx::doc_position`] gave this caller names.
    ///
    /// # Errors
    /// See [`DocumentServices::doc_position_of`](crate::DocumentServices::doc_position_of).
    pub fn doc_position_of(&self, space: &str, value: &Value) -> Result<Rev, HostError> {
        self.check_space(space)?;
        self.host()?.doc_position_of(space, value)
    }

    /// Check that `space` is one of the call's spaces; the host checks again.
    pub(crate) fn check_space(&self, space: &str) -> Result<(), HostError> {
        if self.call().spaces.iter().any(|allowed| allowed == space) {
            Ok(())
        } else {
            Err(HostError::NotGranted(format!(
                "the space `{space}` is not one of this call's spaces ({}); the grant `documents` and its siblings are scoped to the spaces the call named",
                self.call().spaces.join(", ")
            )))
        }
    }

    /// Bind one space of the call for the store methods.
    ///
    /// # Errors
    /// [`HostError::NotGranted`] when `space` is not one of the call's spaces.
    pub fn in_space(&self, space: &str) -> Result<SpaceCx<'_>, HostError> {
        self.check_space(space)?;
        Ok(SpaceCx {
            cx: self,
            space: space.to_owned(),
        })
    }

    /// Grant `content`: the files of one collection of the space, sorted by path.
    ///
    /// # Errors
    /// See [`ContentServices::content_list`](crate::ContentServices::content_list).
    pub fn content_list(
        &self,
        space: &str,
        collection: &str,
        after: Option<&str>,
        limit: u32,
    ) -> Result<Page<ContentEntry>, HostError> {
        self.check_space(space)?;
        self.host()?.content_list(space, collection, after, limit)
    }

    /// Grant `content`: the collections of the space, in configuration order.
    ///
    /// # Errors
    /// See [`ContentServices::content_collections`](crate::ContentServices::content_collections).
    pub fn content_collections(&self, space: &str) -> Result<Vec<CollectionInfo>, HostError> {
        self.check_space(space)?;
        self.host()?.content_collections(space)
    }

    /// Grant `content`: one file of a collection.
    ///
    /// # Errors
    /// See [`ContentServices::content_read`](crate::ContentServices::content_read).
    pub fn content_read(
        &self,
        space: &str,
        collection: &str,
        path: &str,
    ) -> Result<Vec<u8>, HostError> {
        self.check_space(space)?;
        self.host()?.content_read(space, collection, path)
    }

    /// Grant `content_write`: replace or create one file after checking `expect`.
    ///
    /// # Errors
    /// See [`ContentWriteServices::content_replace`](crate::ContentWriteServices::content_replace).
    pub fn content_replace(
        &self,
        space: &str,
        collection: &str,
        path: &str,
        bytes: &[u8],
        expect: Expect,
    ) -> Result<ContentHash, HostError> {
        self.check_space(space)?;
        self.host()?
            .content_replace(space, collection, path, bytes, expect)
    }

    /// Grant `documents_write`: write a document.
    ///
    /// # Errors
    /// See [`DocumentWriteServices::doc_put`](crate::DocumentWriteServices::doc_put).
    pub fn doc_put(
        &self,
        space: &str,
        doc: DocumentWrite,
        expect: Expect,
    ) -> Result<DocMeta, HostError> {
        self.check_space(space)?;
        self.host()?.doc_put(space, doc, expect)
    }

    /// Grant `documents_write`: delete a document.
    ///
    /// # Errors
    /// See [`DocumentWriteServices::doc_delete`](crate::DocumentWriteServices::doc_delete).
    pub fn doc_delete(
        &self,
        space: &str,
        id: &str,
        expect: Expect,
        envelope: Envelope,
    ) -> Result<Rev, HostError> {
        self.check_space(space)?;
        self.host()?.doc_delete(space, id, expect, envelope)
    }

    /// Grant `records_write`: write a record of the instance's own namespace.
    ///
    /// # Errors
    /// See [`RecordWriteServices::record_put`](crate::RecordWriteServices::record_put).
    pub fn record_put(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
    ) -> Result<RecordMeta, HostError> {
        self.check_space(space)?;
        self.host()?
            .record_put(space, kind, id, body, envelope, expect)
    }

    /// Grant `index_write`: take the space's index writer.
    ///
    /// # Errors
    /// See [`IndexWriteServices::index_writer`](crate::IndexWriteServices::index_writer).
    pub fn index_writer(&self, space: &str) -> Result<Box<dyn IndexWriterSession>, HostError> {
        self.check_space(space)?;
        self.host()?.index_writer(space)
    }

    /// Grant `graph_write`: apply a batch and record `applied`, in one transaction.
    ///
    /// # Errors
    /// See [`GraphWriteServices::graph_apply`](crate::GraphWriteServices::graph_apply).
    pub fn graph_apply(
        &self,
        space: &str,
        batch: GraphBatch,
        applied: Rev,
    ) -> Result<(), HostError> {
        self.check_space(space)?;
        self.host()?.graph_apply(space, batch, applied)
    }

    /// A derivation read of the change log, for a command that builds derived data.
    ///
    /// # Errors
    /// See [`DeriveServices::derive_changes`](crate::DeriveServices::derive_changes).
    pub fn derive_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
    ) -> Result<Vec<Change>, HostError> {
        self.check_space(space)?;
        self.host()?.derive_changes(space, after, limit)
    }

    /// A derivation read of one document.
    ///
    /// # Errors
    /// See [`DeriveServices::derive_document`](crate::DeriveServices::derive_document).
    pub fn derive_document(&self, space: &str, id: &str) -> Result<Option<Document>, HostError> {
        self.check_space(space)?;
        self.host()?.derive_document(space, id)
    }

    /// A derivation existence check for `ids`, without loading document bodies.
    ///
    /// # Errors
    /// See [`DeriveServices::derive_documents_exist`](crate::DeriveServices::derive_documents_exist).
    pub fn derive_documents_exist(
        &self,
        space: &str,
        ids: &[String],
    ) -> Result<BTreeSet<String>, HostError> {
        self.check_space(space)?;
        self.host()?.derive_documents_exist(space, ids)
    }

    /// A derivation read of the space's true head revision (counts changes the caller cannot
    /// read; for the commands that build derived data).
    ///
    /// # Errors
    /// See [`DeriveServices::derive_head`](crate::DeriveServices::derive_head).
    pub fn derive_head(&self, space: &str) -> Result<Rev, HostError> {
        self.check_space(space)?;
        self.host()?.derive_head(space)
    }

    /// Best-effort store maintenance after a run that wrote.
    ///
    /// # Errors
    /// See [`MaintenanceServices::checkpoint`](crate::MaintenanceServices::checkpoint).
    pub fn checkpoint(&self, space: &str) -> Result<(), HostError> {
        self.check_space(space)?;
        self.host()?.checkpoint(space)
    }

    /// Grant `records_write`: forget the change log's hashes of a record's earlier versions.
    ///
    /// # Errors
    /// See
    /// [`RecordWriteServices::record_forget_history`](crate::RecordWriteServices::record_forget_history).
    pub fn record_forget_history(
        &self,
        space: &str,
        kind: &str,
        id: &str,
    ) -> Result<u64, HostError> {
        self.check_space(space)?;
        self.host()?.record_forget_history(space, kind, id)
    }

    /// A reporting checkpoint of the document store after a write that removed text.
    ///
    /// # Errors
    /// See [`MaintenanceServices::truncate_wal`](crate::MaintenanceServices::truncate_wal).
    pub fn truncate_wal(&self, space: &str) -> Result<WalCheckpoint, HostError> {
        self.check_space(space)?;
        self.host()?.truncate_wal(space)
    }

    /// The read methods as another principal, in the call's spaces.
    ///
    /// # Errors
    /// See [`ReaderServices::as_reader`](crate::ReaderServices::as_reader).
    pub fn as_reader(&self, principal: &str) -> Result<Reader, HostError> {
        self.host()?.as_reader(principal)
    }
}

/// One space of a call, bound by [`Cx::in_space`].
pub struct SpaceCx<'a> {
    pub(crate) cx: &'a Cx,
    pub(crate) space: String,
}

impl SpaceCx<'_> {
    /// The bound space.
    #[must_use]
    pub fn space(&self) -> &str {
        &self.space
    }

    /// Grant `content`: the files of one collection.
    ///
    /// # Errors
    /// See [`Cx::content_list`].
    pub fn content_list(
        &self,
        collection: &str,
        after: Option<&str>,
        limit: u32,
    ) -> Result<Page<ContentEntry>, HostError> {
        self.cx.content_list(&self.space, collection, after, limit)
    }

    /// Grant `content`: the collections of the space.
    ///
    /// # Errors
    /// See [`Cx::content_collections`].
    pub fn content_collections(&self) -> Result<Vec<CollectionInfo>, HostError> {
        self.cx.content_collections(&self.space)
    }

    /// Grant `content`: one file.
    ///
    /// # Errors
    /// See [`Cx::content_read`].
    pub fn content_read(&self, collection: &str, path: &str) -> Result<Vec<u8>, HostError> {
        self.cx.content_read(&self.space, collection, path)
    }

    /// Grant `documents`: one document.
    ///
    /// # Errors
    /// See [`Cx::doc_get`].
    pub fn doc_get(&self, id: &str) -> Result<Option<Document>, HostError> {
        self.cx.doc_get(&self.space, id)
    }

    /// Grant `documents`: which of `ids` exist and are readable, without loading bodies.
    ///
    /// # Errors
    /// See [`Cx::doc_exists`].
    pub fn doc_exists(&self, ids: &[String]) -> Result<BTreeSet<String>, HostError> {
        self.cx.doc_exists(&self.space, ids)
    }

    /// Grant `documents`: metadata of whichever of `ids` exist and are readable, without loading
    /// bodies.
    ///
    /// # Errors
    /// See [`Cx::doc_metas`].
    pub fn doc_metas(&self, ids: &[String]) -> Result<BTreeMap<String, DocMeta>, HostError> {
        self.cx.doc_metas(&self.space, ids)
    }

    /// Grant `documents`: readable documents.
    ///
    /// # Errors
    /// See [`Cx::doc_list`].
    pub fn doc_list(&self, query: &ListQuery) -> Result<Page<DocMeta>, HostError> {
        self.cx.doc_list(&self.space, query)
    }

    /// Grant `index`: search under the reader filter.
    ///
    /// # Errors
    /// See [`Cx::index_search`].
    pub fn index_search(&self, query: &IndexQuery) -> Result<Vec<ChunkHit>, HostError> {
        self.cx.index_search(&self.space, query)
    }

    /// Grant `index`: the chunks of one readable document.
    ///
    /// # Errors
    /// See [`Cx::index_chunks`].
    pub fn index_chunks(&self, doc: &str) -> Result<Vec<IndexChunk>, HostError> {
        self.cx.index_chunks(&self.space, doc)
    }

    /// Grant `index`: the revision the index reflects.
    ///
    /// # Errors
    /// See [`Cx::index_applied`].
    pub fn index_applied(&self) -> Result<Rev, HostError> {
        self.cx.index_applied(&self.space)
    }

    /// Grant `graph`: the readable edges incident to a node.
    ///
    /// # Errors
    /// See [`Cx::graph_neighbors`].
    pub fn graph_neighbors(
        &self,
        node: &str,
        kinds: &[String],
        direction: Direction,
        limit: u32,
    ) -> Result<Vec<Edge>, HostError> {
        self.cx
            .graph_neighbors(&self.space, node, kinds, direction, limit)
    }

    /// Grant `graph`: the readable ones among `ids`.
    ///
    /// # Errors
    /// See [`Cx::graph_nodes`].
    pub fn graph_nodes(&self, ids: &[String]) -> Result<Vec<Node>, HostError> {
        self.cx.graph_nodes(&self.space, ids)
    }

    /// Grant `graph`: the readable edges of one kind, after `after`.
    ///
    /// # Errors
    /// See [`Cx::graph_edges`].
    pub fn graph_edges(
        &self,
        kind: &str,
        after: Option<&EdgeKey>,
        limit: u32,
    ) -> Result<Vec<Edge>, HostError> {
        self.cx.graph_edges(&self.space, kind, after, limit)
    }

    /// Grant `graph`: the store revision the graph reflects.
    ///
    /// # Errors
    /// See [`Cx::graph_applied`].
    pub fn graph_applied(&self) -> Result<Rev, HostError> {
        self.cx.graph_applied(&self.space)
    }

    /// Grant `graph`: the whole readable graph.
    ///
    /// # Errors
    /// See [`Cx::graph_subgraph`].
    pub fn graph_subgraph(&self) -> Result<Subgraph, HostError> {
        self.cx.graph_subgraph(&self.space)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]
    use super::*;
    use crate::cx::CallContext;
    use umbel_store::{Direction, ListQuery};

    fn cx(spaces: &[&str]) -> Cx {
        Cx::without_grants(CallContext {
            spaces: spaces.iter().map(|s| (*s).to_owned()).collect(),
            ..CallContext::default()
        })
    }

    #[test]
    fn a_handle_without_grants_answers_not_granted_for_every_store_method() {
        let cx = cx(&["main"]);
        let not_granted = |result: Result<(), HostError>| {
            assert!(
                matches!(result, Err(HostError::NotGranted(_))),
                "{result:?}"
            );
        };
        not_granted(cx.content_list("main", "c", None, 10).map(drop));
        not_granted(cx.content_read("main", "c", "a.md").map(drop));
        not_granted(cx.doc_get("main", "c/a").map(drop));
        not_granted(cx.doc_list("main", &ListQuery::all(10)).map(drop));
        not_granted(cx.doc_changes("main", 0, 10, None).map(drop));
        not_granted(cx.record_get("main", "k", "i").map(drop));
        not_granted(cx.record_list("main", "k", None, 10).map(drop));
        not_granted(cx.record_read("main", "k", "i", &[], false).map(drop));
        not_granted(cx.index_applied("main").map(drop));
        not_granted(cx.index_writer("main").map(drop));
        not_granted(cx.graph_nodes("main", &[]).map(drop));
        not_granted(
            cx.graph_neighbors("main", "n", &[], Direction::Both, 10)
                .map(drop),
        );
        not_granted(cx.graph_subgraph("main").map(drop));
        not_granted(cx.graph_applied("main").map(drop));
        not_granted(cx.derive_head("main").map(drop));
        not_granted(cx.checkpoint("main"));
        not_granted(cx.derive_changes("main", 0, 10).map(drop));
        not_granted(cx.derive_document("main", "c/a").map(drop));
        not_granted(cx.as_reader("human:ada").map(drop));
    }

    #[test]
    fn in_space_binds_only_a_space_of_the_call() {
        let cx = cx(&["main", "beta"]);
        assert_eq!(cx.in_space("beta").unwrap().space(), "beta");
        let refused = cx.in_space("other").map(drop);
        assert!(
            matches!(refused, Err(HostError::NotGranted(_))),
            "{refused:?}"
        );
        // The explicit forms refuse a space outside the call too, before any grant is consulted.
        let outside = cx.doc_get("other", "c/a").map(drop);
        match outside {
            Err(HostError::NotGranted(message)) => assert!(message.contains("other"), "{message}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn host_errors_display_their_kind() {
        let shown = [
            HostError::Conflict {
                current: Some("sha256:ab".into()),
            },
            HostError::Conflict { current: None },
            HostError::Busy("wait".into()),
            HostError::Corrupt("bad".into()),
            HostError::Io("disk".into()),
        ]
        .map(|e| e.to_string());
        assert!(shown[0].contains("sha256:ab"));
        assert!(shown[1].starts_with("conflict"));
        assert!(shown[2].starts_with("busy"));
        assert!(shown[3].starts_with("corrupt"));
        assert!(shown[4].starts_with("i/o"));
    }
}
