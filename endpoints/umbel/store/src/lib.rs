//! Umbel's store traits, version 4 (phase 2 section 3.1, phase 3 section 5.2, the records host
//! specification section 11, phase 6 section 3.1).
//!
//! Synchronous, object-safe traits per space: [`DocumentStore`] (documents, plugin records,
//! record lanes and the change log), [`SearchIndex`] (the lexical lane), [`GraphStore`] (the
//! structural graph), [`MemoryStore`] (memory records, bitemporal history, erase methods and the
//! erasure outbox), plus [`Backend`], [`StoreAdmin`], [`KeyAdmin`], space archives ([`archive`]),
//! the blocking-call guard ([`blocking`]) and host-state traits ([`state`]). Every record carries
//! an [`AccessSet`]; every read takes a [`ReaderFilter`] and applies it inside its own query. The
//! crate links no database and builds for `wasm32-wasip2`; the `conformance` feature adds the
//! suite every backend runs.

mod access;
pub mod admin;
pub mod archive;
pub mod backend;
pub mod blocking;
mod canonical;
pub mod collapse;
mod document;
mod embed;
mod envelope;
mod error;
mod graph;
mod index;
pub mod lane;
pub mod memory;
pub mod migration_copy;
pub mod moves;
/// The erasure log notice shape (phase 5 section 8.5; methods folded into [`MemoryStore`] in v4).
pub mod outbox;
pub mod state;
mod traits;

#[cfg(feature = "conformance")]
pub mod conformance;

pub use access::{AccessSet, MAX_READER_TOKENS, ReaderFilter, meet_access, validate_token};
pub use admin::{
    CheckFinding, CheckReport, CheckSeverity, FreezeMark, IndexShow, KeyAdmin, KeyEpochStatus,
    MemoryChangeTrace, MemoryShow, RetiredMark, RotateStepResult, SpaceCounts, SpaceShow,
    SpaceSnapshot, StoreAdmin,
};
pub use archive::{
    ARCHIVE_VERSION, ArchiveFileEntry, ArchiveHeads, ArchiveItem, ArchiveManifest,
    ArchiveMemoryKey, ArchiveMemoryKeys, ArchiveSource, MemoryArchiveState, SpaceDigests,
    archive_digest, base64url_decode, base64url_encode, content_digest, file_sha256,
};
pub use backend::{Backend, BackendDescriptor, BackendKind, ServerInfo, SpaceHandle};
pub use canonical::{ContentHash, base64_decode, base64_encode, canonical_json};
pub use document::{
    Change, ChangeKind, DocId, DocMeta, Document, DocumentWrite, Expect, Flag, ListQuery,
    MAX_CHANGES_LIMIT, MAX_DOC_EXISTS_LOOKUP, MAX_DOC_ID_BYTES, MAX_DOC_META_LOOKUP,
    MAX_DOCUMENT_BYTES, MAX_DOCUMENT_METADATA_BYTES, MAX_LIST_LIMIT, MAX_RECORD_BYTES, Page,
    Record, RecordMeta, RelativePathProblem, Rev, Status, Tier, Verification, check_carried_record,
    check_identifier, check_record, check_relative_path, check_visible_relative_path, is_slug,
    record_target,
};
pub use embed::{EmbedError, Embedder, ModelId, unit_vector};
pub use envelope::{
    Actor, ActorKind, Assurance, Authority, ByAt, ChainLink, Confirmation, DerivedFrom,
    ENVELOPE_VERSION, Envelope, Evidence, MAX_CONSTRAINT_CHARS, MAX_CONSTRAINTS,
    MAX_DELEGATION_CHAIN, MAX_ENVELOPE_LIST, MAX_EVIDENCE_AMR, MAX_EVIDENCE_AMR_CHARS,
    MAX_REDACTIONS, Origin, Redaction, Sensitivity, Source, current_version,
};
pub use error::{Result, StoreError};
pub use graph::{
    Direction, DocGraph, Edge, EdgeKey, GraphBatch, MAX_CONTRIBUTION_ITEMS, MAX_NODE_LOOKUP, Node,
    Subgraph, summed_weight_overflows,
};
pub use index::{ChunkHit, IndexChunk, IndexFilters, IndexQuery, MAX_QUERY_CHARS, MAX_QUERY_LIMIT};
pub use memory::{
    AsOf, ForgetSelector, MemoryBatch, MemoryClass, MemoryFlag, MemoryQuery, MemoryRecord,
    MemoryStore, MemoryWrite, Millis, PushFilter, ReadFlags, ScopeQuery,
};
pub use moves::{MoveRecordState, check_move_record_step};
pub use outbox::{ErasureNotice, MAX_NOTICE_IDS};
pub use traits::{DocumentStore, GraphStore, IndexWriterSession, SearchIndex};

/// The store traits' version (`workspace-show`'s `versions.store`). Owned here from phase 2 step
/// 2; the host re-exports it. Version 2 is phase 3's (`MemoryStore`). Version 3 is the records
/// host specification's (`lane`, `Embedder`, eleven `DocumentStore` lane methods; D170). Version
/// 4 is phase 6 step 2's (D133 amended under D170): [`Backend`], [`StoreAdmin`], [`KeyAdmin`],
/// [`blocking`], [`archive`], [`state`], `ErasureOutbox` folded into [`MemoryStore`], and the new
/// [`StoreError`] variants and [`memory::KeyStatus`] epoch form. Version 5 is phase 7 step 1's
/// (D259): one provenance envelope version, [`ENVELOPE_VERSION`] 5, which every store reads and
/// writes alone, and [`StoreError::MigrationRequired`] for a store whose rows predate it. An
/// embedded store records the version it was written under in `meta.store_traits_version`;
/// one below 5 holds older envelopes, and `umbel workspace migrate` moves it.
pub const STORE_TRAITS_VERSION: u32 = 5;
