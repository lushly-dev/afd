//! The store grants of a call (phase 2 specification, section 3.3): documents, records, the
//! index, the graph, derivation reads and `as_reader`, each scoped to the call's spaces, each
//! read filtered by the caller's reader filter, each write checked against the instance's `allow`
//! entries and given the call's provenance.
//!
//! Compiled plugins are trusted code (owner decision 1 of 2026-11-01): these gates are API
//! discipline and a declaration to the deployer, not a sandbox.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde_json::Value;
use umbel_sdk::{CollectionMeta, HostError as ServiceError, ReadServices, Reader};
use umbel_store::{
    AccessSet, Actor, ActorKind, Change, ChunkHit, Direction, DocMeta, Document, DocumentWrite,
    Edge, EdgeKey, Envelope, Expect, GraphBatch, IndexChunk, IndexQuery, IndexWriterSession,
    ListQuery, Node, Page, ReaderFilter, Record, RecordMeta, Rev, Subgraph,
};

use super::grants::CallServices;
use crate::access::{
    Caller, effective_principal_of, is_operator, matches_named_entries, person_identities,
    reader_filter,
};
use crate::store::{SpaceStores, codes, host_error, records};
use crate::workspace::RecordsWriters;

type Result<T> = std::result::Result<T, ServiceError>;

/// The one record kind the host's erasure sweep reaches (phase 5 section 8.5).
const SWEPT_KIND: &str = "proposal";

/// A `NotGranted` whose message names `STORE_WRITE_NOT_ALLOWED`.
fn write_not_allowed(message: impl std::fmt::Display) -> ServiceError {
    ServiceError::NotGranted(format!("{}: {message}", codes::STORE_WRITE_NOT_ALLOWED))
}

/// Whether `entries` (an `allow` list) cover `space` and, for the collection-level grants,
/// `collection`.
pub(crate) fn allows(entries: &[String], space: &str, collection: Option<&str>) -> bool {
    entries.iter().any(|entry| match collection {
        Some(collection) => entry
            .split_once('/')
            .is_some_and(|(s, c)| s == space && (c == "*" || c == collection)),
        None => entry == "*" || entry == space,
    })
}

/// The grants that write the stores; a checkpoint is maintenance after any of them.
const WRITE_GRANTS: [&str; 4] = [
    "documents_write",
    "records_write",
    "index_write",
    "graph_write",
];

/// Whether any entry of an `allow` list names `space`, whatever the collection.
fn allows_space(entries: &[String], space: &str) -> bool {
    entries.iter().any(|entry| {
        entry == "*" || entry == space || entry.split_once('/').is_some_and(|(s, _)| s == space)
    })
}

impl CallServices {
    /// A read or write on `space` needs `grant` and a space of this call.
    pub(super) fn scoped(&self, grant: &str, space: &str) -> Result<()> {
        self.require(grant)?;
        if self
            .spaces()
            .iter()
            .any(|allowed| allowed.as_str() == space)
        {
            Ok(())
        } else {
            Err(ServiceError::NotGranted(format!(
                "the space `{space}` is not one of this call's spaces ({}); a store grant is scoped to the spaces the call named",
                self.spaces()
                    .iter()
                    .map(|s| s.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )))
        }
    }

    /// Writes need a call that is not `as_reader`'s read-only view.
    pub(super) fn writable(&self) -> Result<()> {
        if self.read_only {
            Err(write_not_allowed("a Reader holds no write grant"))
        } else {
            Ok(())
        }
    }

    /// The write grant `grant` on `space` (and `collection`), against the instance's `allow`
    /// entries: a write outside them is `STORE_WRITE_NOT_ALLOWED` (rule 1).
    pub(super) fn allowed(&self, grant: &str, space: &str, collection: Option<&str>) -> Result<()> {
        self.scoped(grant, space)?;
        self.writable()?;
        let entries = self.shared.allow.get(grant).map_or(&[][..], Vec::as_slice);
        if allows(entries, space, collection) {
            Ok(())
        } else {
            Err(write_not_allowed(format!(
                "the instance `{}` may not use `{grant}` on {}; list it under [plugins.{}.grants.{grant}] allow in umbel.toml",
                self.shared.instance,
                collection.map_or_else(|| format!("`{space}`"), |c| format!("`{space}/{c}`")),
                self.shared.instance
            )))
        }
    }

    /// Note on this invocation's ledger slot, under its dispatch id, which the plugin gate holds
    /// a slot under while the handler runs: never its trace id, which a caller can repeat
    /// (#3296, #3416). A call with no dispatch id (the host's own erasure sweep) notes nothing.
    pub(super) fn note(&self, change: impl FnOnce(&super::ledger::Ledger, &str)) {
        if let Some(call) = self.context.dispatch_id() {
            change(&self.shared.ledger, call);
        }
    }

    pub(super) fn note_use(&self) {
        self.note(super::ledger::Ledger::note_use);
    }

    pub(super) fn note_write(&self, rev: Rev) {
        self.note(|ledger, call| ledger.note_write(call, rev));
        self.note_invocation_write();
    }

    /// The invocation wrote a store revision (#3296).
    pub(super) fn note_invocation_write(&self) {
        self.note(super::ledger::Ledger::note_invocation_write);
    }

    /// The invocation put or decided a declared record of `space` whose stored access set is
    /// `tokens` (#3296).
    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    pub(super) fn note_record_access(&self, space: &str, tokens: &[String]) {
        self.note(|ledger, call| ledger.note_record_access(call, space, tokens));
    }

    /// The reader filter of the caller in `space`; `SPACE_NOT_READABLE` is `NotGranted`.
    pub(super) fn filter(&self, space: &str) -> Result<ReaderFilter> {
        let config = self.shared.workspace.config();
        let caller = Caller::of(config, &self.context);
        // Claim groups are the caller's own: reading as another principal gets none, and keeps
        // this call's narrowing (phase 5 section 5.4).
        let caller = match &self.as_principal {
            Some(principal) => caller.reading_as(config, Some(principal.clone())),
            None => caller,
        };
        reader_filter(config, space, &caller)
            .map_err(|error| ServiceError::NotGranted(format!("{}: {}", error.code, error.message)))
    }

    fn stores(&self, space: &str) -> Result<Arc<SpaceStores>> {
        self.shared.stores.space(space).map_err(host_error)
    }

    /// Read access to `space` under `grant`: the stores and the caller's filter.
    pub(super) fn reading(
        &self,
        grant: &str,
        space: &str,
    ) -> Result<(Arc<SpaceStores>, ReaderFilter)> {
        self.scoped(grant, space)?;
        let filter = self.filter(space)?;
        self.note_use();
        Ok((self.stores(space)?, filter))
    }

    /// Who may write records in `space` under `[plugins.<id>.grants.records_write] writers`
    /// (Ideas I1-1b): `Any` admits every reader; `Person` admits the space's configured `person`
    /// (and equivalents via `person_identities`) plus the sealed CLI operator; `BySpace` admits
    /// the named principals and groups for `space` (omitted spaces fail closed for non-operators)
    /// plus the sealed CLI operator. An MCP caller matching `principal.local_id` is never an
    /// operator (`access::is_operator`).
    fn record_writer_allowed(&self, space: &str) -> Result<()> {
        let writers = &self.shared.records_writers;
        if matches!(writers, RecordsWriters::Any) || is_operator(&self.context) {
            return Ok(());
        }
        let config = self.shared.workspace.config();
        let allowed = match writers {
            RecordsWriters::Any => true,
            RecordsWriters::Person => {
                let person = config
                    .spaces
                    .iter()
                    .find(|declared| declared.id.as_str() == space)
                    .and_then(|declared| declared.person.as_deref());
                let persons = person_identities(config, person);
                effective_principal_of(&self.context)
                    .is_some_and(|principal| persons.contains(&principal))
            }
            RecordsWriters::BySpace(by_space) => by_space.get(space).is_some_and(|entries| {
                let caller = Caller::of(config, &self.context);
                matches_named_entries(config, &caller, entries)
            }),
        };
        if allowed {
            Ok(())
        } else {
            Err(write_not_allowed(format!(
                "the caller may not use `records_write` on `{space}` under [plugins.{}.grants.records_write] writers",
                self.shared.instance
            )))
        }
    }

    /// Write access to `space` under `grant` for `collection`.
    pub(super) fn writing(
        &self,
        grant: &str,
        space: &str,
        collection: Option<&str>,
    ) -> Result<Arc<SpaceStores>> {
        self.allowed(grant, space, collection)?;
        if grant == "records_write" {
            self.record_writer_allowed(space)?;
        }
        self.note_use();
        self.stores(space)
    }

    /// The call's actor when its kind is `agent`, `service` or `script`: the envelope's and a
    /// memory record's `agent`.
    pub(super) fn agent_actor(&self) -> Option<Actor> {
        self.context.actor.as_ref().and_then(|actor| {
            let kind = match actor.kind {
                afd::ActorKind::Agent => ActorKind::Agent,
                afd::ActorKind::Service => ActorKind::Service,
                afd::ActorKind::Script => ActorKind::Script,
                _ => return None,
            };
            Some(Actor {
                kind,
                id: actor.id.clone(),
                label: actor.label.clone(),
                on_behalf_of: actor.on_behalf_of.clone(),
            })
        })
    }

    /// The envelope of a write, with the identity fields the host owns filled from the call,
    /// overwriting what the plugin sent (rule 4): the space, plugin, agent, principal, trace id,
    /// time and the delegation chain (phase 5 step 6); then checked: envelope version 5, an
    /// origin that is not `unspecified`, a valid access set, a sensitivity and a closed authority.
    pub(super) fn seal(&self, space: &str, mut envelope: Envelope) -> Result<Envelope> {
        envelope.space = space.to_owned();
        envelope.plugin = Some(self.shared.instance.clone());
        envelope.agent = self.agent_actor();
        envelope.principal = effective_principal_of(&self.context);
        envelope.trace_id = self.context.trace_id.clone();
        // Filled only by the host (phase 5 section 2.4): the envelope records the writing
        // principal's chain, whatever the plugin sent. A
        // document or a record is never confirmed (only `memory-confirm` is, by the memory
        // services), so a confirmation a plugin sends is dropped.
        envelope.delegation_chain = Some(crate::principal::Principal::chain_of(&self.context));
        envelope.confirmation = None;
        envelope.observed_at = chrono::DateTime::from_timestamp_millis(self.context.clock().now())
            .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            .unwrap_or_default();
        envelope.check(space).map_err(|error| {
            ServiceError::Invalid(format!("{}: {error}", codes::STORE_PROVENANCE_REQUIRED))
        })?;
        Ok(envelope)
    }

    /// A derivation read: for a command with the `store-write` effect whose instance holds
    /// `index_write` or `graph_write` for `space` (rule 3).
    fn deriving(&self, space: &str) -> Result<Arc<SpaceStores>> {
        self.task_guard()?;
        let command = self
            .command
            .as_deref()
            .and_then(|name| self.shared.commands.get(name));
        if !command.is_some_and(|policy| policy.store_write) {
            return Err(write_not_allowed(
                "a derivation read needs a command with the `store-write` effect",
            ));
        }
        self.writable()?;
        let held = ["index_write", "graph_write"].into_iter().any(|grant| {
            self.shared.granted.contains(grant)
                && allows(
                    self.shared.allow.get(grant).map_or(&[][..], Vec::as_slice),
                    space,
                    None,
                )
        });
        if !held {
            return Err(write_not_allowed(format!(
                "a derivation read of `{space}` needs `index_write` or `graph_write` allowed for it"
            )));
        }
        if !self
            .spaces()
            .iter()
            .any(|allowed| allowed.as_str() == space)
        {
            return Err(ServiceError::NotGranted(format!(
                "the space `{space}` is not one of this call's spaces"
            )));
        }
        self.note_use();
        self.stores(space)
    }

    /// Read access to the files of `space` under `grant`: the caller may read the space.
    pub(super) fn content_scope(&self, grant: &str, space: &str) -> Result<()> {
        self.scoped(grant, space)?;
        self.filter(space)?;
        self.note_use();
        Ok(())
    }

    /// Write access to the files of `collection` in `space`: the `content_write` allow list.
    pub(super) fn content_write_scope(&self, space: &str, collection: &str) -> Result<()> {
        self.allowed("content_write", space, Some(collection))?;
        self.note_use();
        Ok(())
    }

    pub(super) fn svc_doc_get(&self, space: &str, id: &str) -> Result<Option<Document>> {
        let (stores, filter) = self.reading("documents", space)?;
        let mut found = stores
            .documents
            .get_document(id, &filter)
            .map_err(host_error)?;
        if self.seals_positions()
            && let Some(doc) = &mut found
            && !Self::wrote_principal(&filter, doc.write.envelope.principal.as_deref())
        {
            doc.write.envelope.trace_id = None;
            doc.write.envelope.session = None;
        }
        Ok(found)
    }

    pub(super) fn svc_doc_exists(&self, space: &str, ids: &[String]) -> Result<BTreeSet<String>> {
        let (stores, filter) = self.reading("documents", space)?;
        stores
            .documents
            .documents_exist(ids, &filter)
            .map_err(host_error)
    }

    pub(super) fn svc_doc_metas(
        &self,
        space: &str,
        ids: &[String],
    ) -> Result<BTreeMap<String, DocMeta>> {
        let (stores, filter) = self.reading("documents", space)?;
        stores
            .documents
            .documents_meta(ids, &filter)
            .map_err(host_error)
    }

    /// The space's collections whose default access set the caller's reader filter admits, as
    /// metadata only (phase 4 step 4, amendment 1): under `documents`, since it says of a
    /// collection only who reads the documents in it, which reading them under the same filter
    /// already says. Nothing of a collection's root, globs or files.
    pub(super) fn svc_readable_collections(&self, space: &str) -> Result<Vec<CollectionMeta>> {
        self.scoped("documents", space)?;
        let filter = self.filter(space)?;
        self.note_use();
        let config = self.shared.workspace.config();
        let declared = config
            .spaces
            .iter()
            .find(|declared| declared.id.as_str() == space)
            .ok_or_else(|| {
                ServiceError::NotFound(format!("the space `{space}` is not declared"))
            })?;
        Ok(declared
            .collections
            .iter()
            .filter(|collection| {
                AccessSet::new(collection.access.iter().map(String::as_str))
                    .is_ok_and(|access| filter.admits(&access))
            })
            .map(|collection| CollectionMeta {
                id: collection.id.clone(),
                kind: collection.kind.as_str().to_owned(),
                access: collection.access.clone(),
                sensitivity: collection.sensitivity.clone(),
            })
            .collect())
    }

    pub(super) fn svc_reader_tokens(&self, space: &str) -> Result<Vec<String>> {
        self.scoped("documents", space)?;
        let filter = self.filter(space)?;
        Ok(filter
            .token_list()
            .map(<[String]>::to_vec)
            .unwrap_or_default())
    }

    pub(super) fn svc_doc_list(&self, space: &str, query: &ListQuery) -> Result<Page<DocMeta>> {
        let (stores, filter) = self.reading("documents", space)?;
        stores
            .documents
            .list_documents(query, &filter)
            .map_err(host_error)
    }

    pub(super) fn svc_doc_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
        trace: Option<&str>,
    ) -> Result<Vec<Change>> {
        let (stores, filter) = self.reading("documents", space)?;
        if !self.seals_positions() {
            return stores
                .documents
                .changes(after, limit, &filter, trace)
                .map_err(host_error);
        }
        // #3406: a sealed caller sees a change's trace id, and matches a `trace` filter, only for
        // writes by its own effective principal (including configured equivalents).
        if trace.is_some() {
            if limit == 0 {
                return stores
                    .documents
                    .changes(after, 0, &filter, trace)
                    .map_err(host_error);
            }
            let cap = usize::try_from(limit).unwrap_or(usize::MAX);
            let mut matched = Vec::new();
            let mut cursor = after;
            while matched.len() < cap {
                let page = stores
                    .documents
                    .changes(cursor, limit, &filter, trace)
                    .map_err(host_error)?;
                let full = page.len() == cap;
                for change in page {
                    cursor = change.rev;
                    if Self::wrote_principal(&filter, change.principal.as_deref()) {
                        matched.push(change);
                        if matched.len() >= cap {
                            break;
                        }
                    }
                }
                if !full {
                    break;
                }
            }
            return Ok(matched);
        }
        let mut changes = stores
            .documents
            .changes(after, limit, &filter, None)
            .map_err(host_error)?;
        for change in &mut changes {
            if !Self::wrote_principal(&filter, change.principal.as_deref()) {
                change.trace_id = None;
            }
        }
        Ok(changes)
    }

    /// How this call's caller sees positions (phase 5 section 9.3): the call's own caller, never
    /// a principal read as.
    fn presenter(&self) -> Result<crate::positions::Presenter> {
        let caller = Caller::of(self.shared.workspace.config(), &self.context);
        crate::positions::Presenter::of(&self.shared.workspace, &caller)
            .map_err(|error| ServiceError::Io(format!("{}: {}", error.code, error.message)))
    }

    pub(super) fn svc_doc_position(&self, space: &str, rev: Rev) -> Result<Value> {
        let (stores, filter) = self.reading("documents", space)?;
        let presenter = self.presenter()?;
        if !presenter.seals() {
            return Ok(Value::from(rev));
        }
        let last = stores
            .documents
            .last_readable_document(rev, &filter)
            .map_err(host_error)?;
        Ok(presenter.revision(space, last))
    }

    pub(super) fn svc_doc_position_of(&self, space: &str, value: &Value) -> Result<Rev> {
        self.scoped("documents", space)?;
        self.filter(space)?;
        let presenter = self.presenter()?;
        let rev = if presenter.seals() {
            value
                .as_str()
                .and_then(|text| presenter.open(crate::positions::Kind::Revision, space, text))
        } else {
            value.as_u64()
        };
        rev.ok_or_else(|| {
            ServiceError::Invalid(if presenter.seals() {
                "not a revision this space gave you; pass one as it was returned".to_owned()
            } else {
                "a revision is a non-negative integer".to_owned()
            })
        })
    }

    pub(super) fn svc_doc_put(
        &self,
        space: &str,
        mut doc: DocumentWrite,
        expect: Expect,
    ) -> Result<DocMeta> {
        let collection = doc.collection.clone();
        let stores = self.writing("documents_write", space, Some(&collection))?;
        if doc.space != space {
            return Err(ServiceError::Invalid(format!(
                "the document names the space `{}`, not `{space}`",
                doc.space
            )));
        }
        // A document put into a collection named as the person's own equals its file (the
        // records host specification, section 3, rule 2): the host reads `<root>/<path>` itself
        // and refuses a put whose content is not that file's. So what such a collection holds
        // is what is on disk there, never a command's input.
        //
        // The document's size is the plugin's word until the store checks it, and the host
        // reads a file of that length: so the size is held to the bytes sent, and to the
        // largest document, before any file is read. A put that passed is stored with the fact
        // that the host held it to its file, in the same transaction; any other put clears it.
        let own = self.own_collection(space, &collection);
        if own {
            if doc.size != doc.bytes.len() as u64 {
                return Err(ServiceError::Invalid(
                    "size is not the length of the bytes".to_owned(),
                ));
            }
            if doc.bytes.len() > umbel_store::MAX_DOCUMENT_BYTES {
                return Err(ServiceError::TooLarge(format!(
                    "a document is at most {} bytes",
                    umbel_store::MAX_DOCUMENT_BYTES
                )));
            }
            if self
                .own_file_hash(space, &collection, &doc.path, doc.size)
                .as_ref()
                != Some(&doc.content_hash)
            {
                return Err(ServiceError::Invalid(format!(
                    "{}: a document of a collection named as the person's own must equal its file on disk",
                    records::STORE_OWN_SOURCE_MISMATCH
                )));
            }
        }
        doc.envelope = self.seal(space, doc.envelope)?;
        let meta = if own {
            stores.documents.put_document_held(doc, expect)
        } else {
            stores.documents.put_document(doc, expect)
        }
        .map_err(host_error)?;
        self.note_write(meta.rev);
        Ok(meta)
    }

    pub(super) fn svc_doc_delete(
        &self,
        space: &str,
        id: &str,
        expect: Expect,
        envelope: Envelope,
    ) -> Result<Rev> {
        let collection = id.split_once('/').map_or(id, |(collection, _)| collection);
        let stores = self.writing("documents_write", space, Some(collection))?;
        let envelope = self.seal(space, envelope)?;
        let rev = stores
            .documents
            .delete_document(id, expect, envelope)
            .map_err(host_error)?;
        self.note_write(rev);
        Ok(rev)
    }

    /// Whether the collection `collection` of `space` is configured as the person's own.
    pub(super) fn own_collection(&self, space: &str, collection: &str) -> bool {
        self.shared
            .workspace
            .config()
            .spaces
            .iter()
            .find(|declared| declared.id.as_str() == space)
            .is_some_and(|declared| {
                declared
                    .collections
                    .iter()
                    .any(|declared| declared.id == collection && declared.own)
            })
    }

    /// `record_get` and `record_list` return a bare record, with no label. On a standing kind
    /// they are refused (the records host specification, section 6.5), so that no read of a
    /// standing record is unlabelled: the plugin reads through `record_read` and `record_find`.
    fn refuse_standing_kind(&self, kind: &str) -> Result<()> {
        if self
            .shared
            .records
            .get(kind)
            .is_some_and(|decl| decl.standing)
        {
            return Err(ServiceError::Invalid(format!(
                "{}: {kind} is a standing kind: read it with record_read or record_find, which label it",
                records::RECORD_KIND_STANDING
            )));
        }
        Ok(())
    }

    /// The stores under the host's erasure sweep (phase 5 section 8.5): only the `proposal` kind
    /// of the instance's own namespace (the only one these services reach), in the call's one
    /// space, with `grant` held and, for a write, allowed there. `None` for any other call.
    fn sweep_stores(
        &self,
        grant: &str,
        space: &str,
        kind: &str,
    ) -> Result<Option<Arc<SpaceStores>>> {
        if self.host_task.is_none() {
            return Ok(None);
        }
        if kind != SWEPT_KIND {
            return Err(ServiceError::NotGranted(format!(
                "the erasure sweep of `{}` reaches only its own `{SWEPT_KIND}` records, not `{kind}`",
                self.shared.instance
            )));
        }
        self.require_for_sweep(grant)?;
        if !self
            .spaces()
            .iter()
            .any(|allowed| allowed.as_str() == space)
        {
            return Err(ServiceError::NotGranted(format!(
                "the erasure sweep runs in its own space, not `{space}`"
            )));
        }
        let entries = self.shared.allow.get(grant).map_or(&[][..], Vec::as_slice);
        if grant.ends_with("_write") && !allows(entries, space, None) {
            return Err(write_not_allowed(format!(
                "the instance `{}` may not use `{grant}` on `{space}`",
                self.shared.instance
            )));
        }
        Ok(Some(self.stores(space)?))
    }

    /// The reading of `kind` in `space` under `records`: the caller's filter, or under the
    /// erasure sweep every record of the kind ([`Self::sweep_stores`]).
    fn reading_records(&self, space: &str, kind: &str) -> Result<(Arc<SpaceStores>, ReaderFilter)> {
        if let Some(stores) = self.sweep_stores("records", space, kind)? {
            return Ok((stores, ReaderFilter::derivation()));
        }
        let read = self.reading("records", space)?;
        self.refuse_standing_kind(kind)?;
        Ok(read)
    }

    pub(super) fn svc_record_get(
        &self,
        space: &str,
        kind: &str,
        id: &str,
    ) -> Result<Option<Record>> {
        let (stores, filter) = self.reading_records(space, kind)?;
        let mut found = stores
            .documents
            .get_record(&self.shared.instance, kind, id, &filter)
            .map_err(host_error)?;
        if self.seals_positions()
            && let Some(record) = &mut found
            && !Self::wrote_principal(&filter, record.envelope.principal.as_deref())
        {
            record.envelope.trace_id = None;
            record.envelope.session = None;
        }
        Ok(found)
    }

    pub(super) fn svc_record_list(
        &self,
        space: &str,
        kind: &str,
        after: Option<&str>,
        limit: u32,
    ) -> Result<Page<Record>> {
        let (stores, filter) = self.reading_records(space, kind)?;
        let mut page = stores
            .documents
            .list_records(&self.shared.instance, kind, after, limit, &filter)
            .map_err(host_error)?;
        if self.seals_positions() {
            for record in &mut page.items {
                if !Self::wrote_principal(&filter, record.envelope.principal.as_deref()) {
                    record.envelope.trace_id = None;
                    record.envelope.session = None;
                }
            }
        }
        Ok(page)
    }

    pub(super) fn svc_record_put(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
    ) -> Result<RecordMeta> {
        let stores = match self.sweep_stores("records_write", space, kind)? {
            Some(stores) => stores,
            None => self.writing("records_write", space, None)?,
        };
        // A kind the instance's manifest declares is written with its lane rows (records host
        // specification, section 4.2); an undeclared kind behaves as it always has.
        #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
        if let Some(decl) = self.declared_kind(kind) {
            return self.put_declared(
                space,
                &stores,
                decl,
                id,
                body,
                envelope,
                expect,
                None,
                Vec::new(),
            );
        }
        let envelope = self.seal(space, envelope)?;
        let meta = stores
            .documents
            .put_record(&self.shared.instance, kind, id, body, envelope, expect)
            .map_err(host_error)?;
        self.note_write(meta.rev);
        Ok(meta)
    }

    /// The change log's hashes of a record's earlier versions, forgotten (phase 4 section 9.1):
    /// a write grant on the instance's own namespace, as `record_put` needs.
    pub(super) fn svc_record_forget_history(
        &self,
        space: &str,
        kind: &str,
        id: &str,
    ) -> Result<u64> {
        let stores = match self.sweep_stores("records_write", space, kind)? {
            Some(stores) => stores,
            None => self.writing("records_write", space, None)?,
        };
        stores
            .documents
            .forget_record_history(&self.shared.instance, kind, id)
            .map_err(host_error)
    }

    pub(super) fn svc_index_search(
        &self,
        space: &str,
        query: &IndexQuery,
    ) -> Result<Vec<ChunkHit>> {
        let (stores, filter) = self.reading("index", space)?;
        stores.index.search(query, &filter).map_err(host_error)
    }

    pub(super) fn svc_index_chunks(&self, space: &str, doc: &str) -> Result<Vec<IndexChunk>> {
        let (stores, filter) = self.reading("index", space)?;
        stores.index.chunks(doc, &filter).map_err(host_error)
    }

    pub(super) fn svc_index_applied(&self, space: &str) -> Result<Rev> {
        let (stores, _filter) = self.reading("index", space)?;
        stores.index.applied().map_err(host_error)
    }

    pub(super) fn svc_index_writer(&self, space: &str) -> Result<Box<dyn IndexWriterSession>> {
        let stores = self.writing("index_write", space, None)?;
        let session = stores.index.writer().map_err(host_error)?;
        Ok(Box::new(GuardedWriter {
            inner: session,
            services: self.guard_view(),
        }))
    }

    /// What a writer session needs to run a call's guard after the call that opened it returned.
    fn guard_view(&self) -> GuardView {
        GuardView {
            workspace: Arc::clone(&self.shared.workspace),
            context: self.context.clone(),
            spaces: self.spaces().to_vec(),
            revoked: self.revoked(),
            #[cfg(feature = "testkit")]
            command: self.command.clone(),
        }
    }

    pub(super) fn svc_graph_neighbors(
        &self,
        space: &str,
        node: &str,
        kinds: &[String],
        direction: Direction,
        limit: u32,
    ) -> Result<Vec<Edge>> {
        let (stores, filter) = self.reading("graph", space)?;
        stores
            .graph
            .neighbors(node, kinds, direction, limit, &filter)
            .map_err(host_error)
    }

    pub(super) fn svc_graph_nodes(&self, space: &str, ids: &[String]) -> Result<Vec<Node>> {
        let (stores, filter) = self.reading("graph", space)?;
        stores.graph.nodes(ids, &filter).map_err(host_error)
    }

    pub(super) fn svc_graph_edges(
        &self,
        space: &str,
        kind: &str,
        after: Option<&EdgeKey>,
        limit: u32,
    ) -> Result<Vec<Edge>> {
        let (stores, filter) = self.reading("graph", space)?;
        stores
            .graph
            .edges_of_kind(kind, limit, after, &filter)
            .map_err(host_error)
    }

    pub(super) fn svc_graph_subgraph(&self, space: &str) -> Result<Subgraph> {
        let (stores, filter) = self.reading("graph", space)?;
        // The embedded backend serves the whole-graph read from its per-process cache: one built
        // graph per applied revision, filtered for each reader on the origins' current access
        // sets (step 3, C5; D216). PostgreSQL spaces serve directly through `GraphStore::subgraph`.
        #[cfg(feature = "store-embedded")]
        if let Some(sqlite) = &stores.sqlite {
            return sqlite
                .readable_graph(&filter)
                .map(|graph| graph.to_subgraph())
                .map_err(host_error);
        }
        stores.graph.subgraph(&filter).map_err(host_error)
    }

    pub(super) fn svc_graph_applied(&self, space: &str) -> Result<Rev> {
        let (stores, _filter) = self.reading("graph", space)?;
        stores.graph.applied().map_err(host_error)
    }

    pub(super) fn svc_graph_apply(
        &self,
        space: &str,
        batch: GraphBatch,
        applied: Rev,
    ) -> Result<()> {
        let stores = self.writing("graph_write", space, None)?;
        stores.graph.apply(batch, applied).map_err(host_error)
    }

    pub(super) fn svc_derive_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
    ) -> Result<Vec<Change>> {
        let stores = self.deriving(space)?;
        stores
            .documents
            .changes(after, limit, &ReaderFilter::derivation(), None)
            .map_err(host_error)
    }

    pub(super) fn svc_derive_document(&self, space: &str, id: &str) -> Result<Option<Document>> {
        let stores = self.deriving(space)?;
        stores
            .documents
            .get_document(id, &ReaderFilter::derivation())
            .map_err(host_error)
    }

    pub(super) fn svc_derive_documents_exist(
        &self,
        space: &str,
        ids: &[String],
    ) -> Result<BTreeSet<String>> {
        let stores = self.deriving(space)?;
        stores
            .documents
            .documents_exist(ids, &ReaderFilter::derivation())
            .map_err(host_error)
    }

    /// The store's true head: a count of every change, readable or not, so only a derivation read
    /// sees it (rule 3; the hidden-count side channel of section 6).
    pub(super) fn svc_derive_head(&self, space: &str) -> Result<Rev> {
        let stores = self.deriving(space)?;
        stores.documents.head().map_err(host_error)
    }

    /// Best-effort maintenance after a run that wrote: the instance must hold a write grant
    /// allowed for the space (a `Reader`'s view holds none).
    pub(super) fn svc_checkpoint(&self, space: &str) -> Result<()> {
        self.maintaining(space)?;
        self.stores(space)?
            .documents
            .checkpoint()
            .map_err(host_error)
    }

    /// A reporting checkpoint (phase 4 section 9.1): `wal_checkpoint(TRUNCATE)` on the space's
    /// `store.sqlite3` with no lock wait, answering `Clean` or `Pending`, under the same rules as
    /// [`Self::svc_checkpoint`]. A redaction says with it whether the removed bytes are gone.
    pub(super) fn svc_truncate_wal(&self, space: &str) -> Result<umbel_sdk::WalCheckpoint> {
        self.maintaining(space)?;
        let stores = self.stores(space)?;
        #[cfg(feature = "store-embedded")]
        if let Some(sqlite) = &stores.sqlite {
            use umbel_store_embedded::WalCheckpoint as Embedded;
            return sqlite
                .truncate_wal()
                .map(|state| match state {
                    Embedded::Clean => umbel_sdk::WalCheckpoint::Clean,
                    Embedded::Pending => umbel_sdk::WalCheckpoint::Pending,
                })
                .map_err(host_error);
        }
        #[cfg(feature = "store-postgres")]
        {
            let _ = stores;
            Ok(umbel_sdk::WalCheckpoint::Clean)
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            let _ = stores;
            Err(ServiceError::Io(
                "this build of umbel links no store backend".to_owned(),
            ))
        }
    }

    /// Store maintenance needs a writable call holding a write grant allowed for `space`, in one
    /// of the call's spaces.
    fn maintaining(&self, space: &str) -> Result<()> {
        self.task_guard()?;
        self.writable()?;
        let held = WRITE_GRANTS.iter().any(|grant| {
            self.shared.granted.contains(*grant)
                && self
                    .shared
                    .allow
                    .get(*grant)
                    .is_some_and(|entries| allows_space(entries, space))
        });
        if !held {
            return Err(write_not_allowed(format!(
                "a checkpoint of `{space}` needs a store write grant allowed for it"
            )));
        }
        if !self
            .spaces()
            .iter()
            .any(|allowed| allowed.as_str() == space)
        {
            return Err(ServiceError::NotGranted(format!(
                "the space `{space}` is not one of this call's spaces"
            )));
        }
        self.note_use();
        Ok(())
    }

    pub(super) fn svc_as_reader(&self, principal: &str) -> Result<Reader> {
        self.task_guard()?;
        let policy = self
            .command
            .as_deref()
            .and_then(|name| self.shared.commands.get(name));
        let human = self
            .context
            .actor
            .as_ref()
            .is_some_and(|actor| actor.kind == afd::ActorKind::Human);
        if !policy.is_some_and(|policy| policy.cli_only) || !human {
            return Err(write_not_allowed(
                "as_reader works only in a command exposed to the CLI alone, for a human",
            ));
        }
        crate::workspace::parse_principal(principal).map_err(ServiceError::Invalid)?;
        self.note_use();
        let reader = self.read_only_view(principal);
        Ok(Reader::new(Box::new(reader) as Box<dyn ReadServices>))
    }
}

/// A call's guard, held by an index writer session ([`CallServices::task_guard`]).
struct GuardView {
    workspace: Arc<crate::workspace::Workspace>,
    context: afd::CommandContext,
    spaces: Vec<crate::workspace::SpaceId>,
    revoked: Arc<std::sync::atomic::AtomicBool>,
    #[cfg(feature = "testkit")]
    command: Option<String>,
}

impl GuardView {
    fn check(&self) -> umbel_store::Result<()> {
        let outcome =
            super::grants::task_guard(self.workspace.config(), &self.context, &self.spaces);
        if matches!(&outcome, Err(super::grants::Refusal::Unreadable)) {
            self.revoked
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
        #[cfg(feature = "testkit")]
        if self.context.is_task() {
            crate::testkit::note_task_service(
                self.command.as_deref().unwrap_or_default(),
                outcome.is_err(),
            );
        }
        match outcome {
            Ok(()) => Ok(()),
            Err(refusal) => Err(umbel_store::StoreError::Invalid(match refusal {
                super::grants::Refusal::Stopped => {
                    "the task running this call was stopped, so its index writer reads, stages and commits nothing more"
                        .to_owned()
                }
                super::grants::Refusal::Cancelled => {
                    "COMMAND_CANCELLED: this call was cancelled or timed out, so its index writer reads, stages and commits nothing more"
                        .to_owned()
                }
                super::grants::Refusal::Unreadable => {
                    "the task running this call can no longer read its space, so its index writer reads, stages and commits nothing more"
                        .to_owned()
                }
            })),
        }
    }
}

/// An index writer session that runs a call's guard before each read or write step, so a stopped
/// task or cancelled inline call reads, stages and commits nothing more, even with a session it
/// opened before it was stopped. `abort` stays unguarded for cleanup.
struct GuardedWriter {
    inner: Box<dyn IndexWriterSession>,
    services: GuardView,
}

impl IndexWriterSession for GuardedWriter {
    fn applied(&self) -> umbel_store::Result<Rev> {
        self.services.check()?;
        self.inner
            .applied()
            .map_err(crate::store::sanitize_store_error)
    }

    fn replace(
        &mut self,
        doc: &umbel_store::DocId,
        chunks: Vec<IndexChunk>,
    ) -> umbel_store::Result<()> {
        self.services.check()?;
        self.inner
            .replace(doc, chunks)
            .map_err(crate::store::sanitize_store_error)
    }

    fn clear(&mut self) -> umbel_store::Result<()> {
        self.services.check()?;
        self.inner
            .clear()
            .map_err(crate::store::sanitize_store_error)
    }

    fn commit(&mut self, applied: Rev) -> umbel_store::Result<()> {
        self.services.check()?;
        self.inner
            .commit(applied)
            .map_err(crate::store::sanitize_store_error)
    }

    fn abort(&mut self) {
        self.inner.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::allows;

    fn list(entries: &[&str]) -> Vec<String> {
        entries.iter().map(|e| (*e).to_owned()).collect()
    }

    #[test]
    fn allow_entries_match_spaces_and_collections() {
        let docs = list(&["main/handbook", "beta/*"]);
        assert!(allows(&docs, "main", Some("handbook")));
        assert!(!allows(&docs, "main", Some("secret")));
        assert!(allows(&docs, "beta", Some("anything")));
        assert!(!allows(&docs, "gamma", Some("handbook")));
        let spaces = list(&["main"]);
        assert!(allows(&spaces, "main", None));
        assert!(!allows(&spaces, "beta", None));
        assert!(allows(&list(&["*"]), "beta", None));
        assert!(!allows(&[], "main", None));
    }

    #[test]
    fn guarded_writer_redacts_operator_details_from_post_open_errors() {
        use std::sync::Arc;
        use std::sync::atomic::AtomicBool;
        use umbel_store::{DocId, IndexChunk, IndexWriterSession, Rev, StoreError};

        struct FailingWriter;
        impl IndexWriterSession for FailingWriter {
            fn applied(&self) -> umbel_store::Result<Rev> {
                Err(StoreError::Retired {
                    to: Some("pg-secret-prod".into()),
                })
            }
            fn replace(
                &mut self,
                _doc: &DocId,
                _chunks: Vec<IndexChunk>,
            ) -> umbel_store::Result<()> {
                Err(StoreError::EpochMissing { epoch: 77 })
            }
            fn clear(&mut self) -> umbel_store::Result<()> {
                Err(StoreError::Unsupported("pg-secret-prod detail".into()))
            }
            fn commit(&mut self, _applied: Rev) -> umbel_store::Result<()> {
                Err(StoreError::Retired {
                    to: Some("pg-secret-prod".into()),
                })
            }
            fn abort(&mut self) {}
        }

        let dir = tempfile::tempdir().expect("tempdir");
        crate::workspace::Workspace::init(dir.path(), Some("main")).expect("init");
        let workspace = Arc::new(crate::workspace::Workspace::open(dir.path()).expect("open"));
        let mut writer = super::GuardedWriter {
            inner: Box::new(FailingWriter),
            services: super::GuardView {
                workspace,
                context: afd::CommandContext::default(),
                spaces: vec![crate::workspace::SpaceId::parse("main").unwrap()],
                revoked: Arc::new(AtomicBool::new(false)),
                #[cfg(feature = "testkit")]
                command: None,
            },
        };

        let applied_err = writer.applied().unwrap_err();
        assert!(matches!(applied_err, StoreError::Retired { to: None }));
        assert!(!applied_err.to_string().contains("pg-secret-prod"));

        let replace_err = writer
            .replace(&"notes/a.md".to_owned(), Vec::new())
            .unwrap_err();
        assert!(!replace_err.to_string().contains("77"));

        let clear_err = writer.clear().unwrap_err();
        assert!(!clear_err.to_string().contains("pg-secret-prod"));

        let commit_err = writer.commit(1).unwrap_err();
        assert!(matches!(commit_err, StoreError::Retired { to: None }));
        assert!(!commit_err.to_string().contains("pg-secret-prod"));
    }
}
