//! PostgreSQL [`DocumentStore`] implementation: sealed documents, plugin records, dense
//! commit-ordered change log, `head`-row serialisation, forced-RLS-backed reader filtering, and
//! host-side UTF-8 byte ordering with the 60-second sorted-id cache (phase 6 specification,
//! sections 4.3 to 4.7; D136, D137).

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::Arc;

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::lane::{
    Decided, DeclaredPut, FindPage, LaneLimits, LaneRecord, LaneStatus, LaneWrite, Marked,
    MatchPage, MatchVectors, OwnInfo, OwnMark, RecordDecision, RecordDecl, RecordFind, RecordMatch,
    ReindexReport, StandingView,
};
use umbel_store::{
    Change, ContentHash, DocMeta, Document, DocumentStore, DocumentWrite, Embedder, Envelope,
    Expect, ListQuery, MAX_CHANGES_LIMIT, MAX_DOC_EXISTS_LOOKUP, MAX_DOC_META_LOOKUP,
    MAX_LIST_LIMIT, MemoryFlag, ModelId, Page, ReaderFilter, Record, RecordMeta, Rev, StoreError,
    check_identifier,
};

use crate::documents_codec::{
    CHANGE_FULL_SELECT, DOC_FULL_SELECT, DOC_HEAD_SELECT, DOC_ID_SELECT, check_expect,
    doc_meta_from_head, open_change_full, open_document_full, open_document_head,
    open_document_id_verified, seal_change_row, seal_document_row, sync_graph_origin_access,
};
use crate::epoch_retry::{EpochNeed, TxPlan};
use crate::error::map_pg_error;
use crate::records::{
    forget_record_history_impl, get_record_impl, list_records_impl, put_record_impl,
};
use crate::seal::{LookupDomain, canonical_access_tokens};
use crate::space::{
    ListScope, PgSpaceContext, SortedIdKey, all_epoch_lookups, many_epoch_lookups, reader_digest,
    rev_to_i64, sorted_epochs,
};
use crate::tx::{TxAccess, TxMode, next_doc_rev};

/// PostgreSQL [`DocumentStore`] for one space (phase 6 specification, sections 4.3–4.7).
#[derive(Debug, Clone)]
pub struct PgDocumentStore {
    ctx: PgSpaceContext,
    lane_limits: LaneLimits,
}

impl PgDocumentStore {
    /// Construct a [`PgDocumentStore`] sharing `ctx` with default [`LaneLimits`].
    #[must_use]
    pub fn new(ctx: PgSpaceContext) -> Self {
        Self {
            ctx,
            lane_limits: LaneLimits::default(),
        }
    }

    /// Override the record-lane posting and rebuild-chunk bounds (used by conformance tests).
    #[must_use]
    pub fn with_lane_limits(mut self, lane_limits: LaneLimits) -> Self {
        self.lane_limits = lane_limits;
        self
    }

    /// Active record-lane bounds.
    #[must_use]
    pub fn lane_limits(&self) -> LaneLimits {
        self.lane_limits
    }

    /// Underlying shared space context.
    #[must_use]
    pub fn context(&self) -> &PgSpaceContext {
        &self.ctx
    }

    /// Write a document (`held = true` records `doc_held` inside `sealed_meta` in the same
    /// transaction; `held = false` clears it).
    fn write_document(
        &self,
        doc: DocumentWrite,
        expect: Expect,
        held: bool,
    ) -> Result<DocMeta, StoreError> {
        umbel_store::blocking::check()?;
        doc.check(&self.ctx.space_id)?;

        let hint = self.ctx.read_head_hint()?;
        let mut needed = hint.live_epochs;
        if !needed.contains(&hint.current_epoch) {
            needed.push(hint.current_epoch);
        }
        let mut keys = self.ctx.preload_epochs(&needed)?;
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        let doc_c = doc;
        let expect_c = expect;
        let tx_plan = TxPlan::write(TxMode::Derivation, EpochNeed::LiveAndCurrent);
        let meta = self
            .ctx
            .with_epoch_tx(tx_plan, &mut keys, move |tx, head, keys_c| {
                let schema_c = schema;
                let space_c = space_id;
                Box::pin(async move {
                    let id_lookups = all_epoch_lookups(
                        LookupDomain::DocId,
                        doc_c.id.as_bytes(),
                        &head.live_epochs,
                        keys_c,
                    )?;
                    let s = schema_c.as_str();
                    let existing_rows = tx
                        .query(
                            &format!(
                                "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                             WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                             ORDER BY id_lookup ASC FOR UPDATE"
                            ),
                            &[&id_lookups],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    let mut existing = None;
                    for row in existing_rows {
                        let opened = open_document_head(&row, &space_c, keys_c)?;
                        if opened.mirror.id == doc_c.id {
                            if existing.is_some() {
                                return Err(StoreError::Corrupt(format!(
                                    "duplicate document `{}` across live epochs",
                                    doc_c.id
                                )));
                            }
                            existing = Some(opened);
                        }
                    }

                    let (current_hash, current_rev, prev_access, prev_own, prev_lookup) =
                        match existing {
                            Some(prev) => {
                                let meta = doc_meta_from_head(&prev)?;
                                (
                                    Some(meta.content_hash.as_str().to_owned()),
                                    Some(meta.rev),
                                    Some(prev.mirror.access),
                                    prev.meta.own,
                                    Some(prev.id_lookup),
                                )
                            }
                            None => (None, None, None, None, None),
                        };
                    check_expect(&expect_c, current_hash.as_deref(), current_rev)?;

                    let (rev, _) = next_doc_rev(&tx, &schema_c).await?;
                    let (cur_ek, cur_lk) =
                        keys_c
                            .get(&head.current_epoch)
                            .ok_or(StoreError::EpochMissing {
                                epoch: head.current_epoch,
                            })?;
                    let held_hash = held.then(|| doc_c.content_hash.as_str().to_owned());
                    let sealed = seal_document_row(
                        &space_c,
                        head.current_epoch,
                        cur_ek,
                        cur_lk,
                        &doc_c,
                        rev,
                        held_hash,
                        prev_own.clone(),
                    )?;

                    // Step 4b writer contract: if the replaced row lived on an older epoch, remove
                    // its old-epoch PK first so batch rotation can never collide on a duplicate PK.
                    if let Some(old_lookup) = prev_lookup
                        && old_lookup != sealed.id_lookup
                    {
                        tx.execute(
                        &format!(
                            "DELETE FROM {s}.documents WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&old_lookup],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    }

                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.documents \
                         (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, \
                          flags, padded_size, updated_at, trace_id, access, wrapped_key, \
                          sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) \
                         ON CONFLICT (id_lookup) DO UPDATE SET \
                          rev = EXCLUDED.rev, epoch = EXCLUDED.epoch, \
                          collection = EXCLUDED.collection, doc_type = EXCLUDED.doc_type, \
                          status = EXCLUDED.status, sensitivity = EXCLUDED.sensitivity, \
                          flags = EXCLUDED.flags, padded_size = EXCLUDED.padded_size, \
                          updated_at = EXCLUDED.updated_at, trace_id = EXCLUDED.trace_id, \
                          access = EXCLUDED.access, wrapped_key = EXCLUDED.wrapped_key, \
                          sealed_id = EXCLUDED.sealed_id, sealed_body = EXCLUDED.sealed_body, \
                          sealed_meta = EXCLUDED.sealed_meta, \
                          sealed_mirror = EXCLUDED.sealed_mirror"
                        ),
                        &[
                            &sealed.id_lookup,
                            &sealed.rev_i64,
                            &sealed.epoch_i64,
                            &sealed.collection,
                            &sealed.doc_type,
                            &sealed.status,
                            &sealed.sensitivity,
                            &sealed.flags,
                            &sealed.padded_size,
                            &sealed.updated_at,
                            &sealed.trace_id,
                            &sealed.access,
                            &sealed.wrapped_key,
                            &sealed.sealed_id,
                            &sealed.sealed_body,
                            &sealed.sealed_meta,
                            &sealed.sealed_mirror,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                    let standing_own =
                        crate::lane::codec::stored_doc_own_from_opt_value(prev_own.as_ref())?;
                    crate::lane::codec::upsert_doc_standing(
                        &tx,
                        &schema_c,
                        &space_c,
                        head.current_epoch,
                        cur_ek,
                        cur_lk,
                        &head.live_epochs,
                        keys_c,
                        &crate::lane::codec::StoredDocStanding {
                            doc_id: doc_c.id.clone(),
                            rev,
                            collection: doc_c.collection.clone(),
                            content_hash: doc_c.content_hash.as_str().to_owned(),
                            held,
                            own: standing_own,
                        },
                    )
                    .await?;

                    let change = seal_change_row(
                        &space_c,
                        head.current_epoch,
                        cur_ek,
                        cur_lk,
                        rev,
                        "put",
                        &doc_c.id,
                        Some(doc_c.content_hash.as_str().to_owned()),
                        doc_c.envelope.trace_id.clone(),
                        doc_c.envelope.principal.clone(),
                        &doc_c.envelope.observed_at,
                        doc_c.access.tokens(),
                    )?;
                    insert_sealed_change(&tx, &schema_c, &change).await?;

                    let new_access_plain = canonical_access_tokens(doc_c.access.tokens());
                    if prev_access.as_ref() != Some(&new_access_plain) {
                        sync_graph_origin_access(
                            &tx,
                            &schema_c,
                            &space_c,
                            &doc_c.id,
                            &new_access_plain,
                            &head.live_epochs,
                            keys_c,
                        )
                        .await?;
                    }

                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(doc_c.meta(rev))
                })
            })?;
        self.ctx.id_cache.evict_below_rev(meta.rev);
        Ok(meta)
    }
}

pub(crate) async fn insert_sealed_change(
    tx: &Transaction<'_>,
    schema: &crate::schema::SchemaName,
    change: &crate::documents_codec::SealedChangeRow,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    tx.execute(
        &format!(
            "INSERT INTO {s}.changes \
             (rev, kind, epoch, target_lookup, trace_id, at, access, wrapped_key, \
              sealed_target, sealed_meta, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)"
        ),
        &[
            &change.rev_i64,
            &change.kind,
            &change.epoch_i64,
            &change.target_lookup,
            &change.trace_id,
            &change.at_ms,
            &change.access,
            &change.wrapped_key,
            &change.sealed_target,
            &change.sealed_meta,
            &change.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

pub(crate) fn check_limit(limit: u32, max: u32) -> Result<(), StoreError> {
    if (1..=max).contains(&limit) {
        Ok(())
    } else {
        Err(StoreError::invalid(format!("limit must be 1 to {max}")))
    }
}

impl DocumentStore for PgDocumentStore {
    fn put_document(&self, doc: DocumentWrite, expect: Expect) -> Result<DocMeta, StoreError> {
        self.write_document(doc, expect, false)
    }

    fn put_document_held(&self, doc: DocumentWrite, expect: Expect) -> Result<DocMeta, StoreError> {
        self.write_document(doc, expect, true)
    }

    fn hold_document(&self, doc: &str, hash: &ContentHash) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        check_identifier("a document id", doc)?;

        let hint = self.ctx.read_head_hint()?;
        let mut needed = hint.live_epochs;
        if !needed.contains(&hint.current_epoch) {
            needed.push(hint.current_epoch);
        }
        let mut keys = self.ctx.preload_epochs(&needed)?;
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        let doc_id = doc.to_owned();
        let hash_c = hash.clone();
        let tx_plan = TxPlan::write(TxMode::Derivation, EpochNeed::LiveAndCurrent);
        self.ctx
            .with_epoch_tx(tx_plan, &mut keys, move |tx, head, keys_c| {
                let schema_c = schema;
                let space_c = space_id;
                Box::pin(async move {
                    let lookups = all_epoch_lookups(
                        LookupDomain::DocId,
                        doc_id.as_bytes(),
                        &head.live_epochs,
                        keys_c,
                    )?;
                    let s = schema_c.as_str();
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                             WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                             ORDER BY id_lookup ASC FOR UPDATE"
                            ),
                            &[&lookups],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    let mut matched = None;
                    for row in rows {
                        let opened = open_document_head(&row, &space_c, keys_c)?;
                        if opened.mirror.id == doc_id {
                            if matched.is_some() {
                                return Err(StoreError::Corrupt(format!(
                                    "duplicate document `{doc_id}` across live epochs"
                                )));
                            }
                            matched = Some(opened);
                        }
                    }
                    let Some(opened) = matched else {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(false);
                    };
                    let doc_meta = doc_meta_from_head(&opened)?;
                    if doc_meta.content_hash != hash_c {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(false);
                    }
                    if opened.meta.held_hash.as_deref() == Some(hash_c.as_str()) {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(true);
                    }

                    let mut opened = opened;
                    opened.meta.held_hash = Some(hash_c.as_str().to_owned());
                    let (cur_ek, cur_lk) =
                        keys_c
                            .get(&head.current_epoch)
                            .ok_or(StoreError::EpochMissing {
                                epoch: head.current_epoch,
                            })?;
                    crate::lane::standing::update_document_meta_at_current_epoch(
                        &tx,
                        &schema_c,
                        &space_c,
                        head.current_epoch,
                        cur_ek,
                        cur_lk,
                        &mut opened,
                    )
                    .await?;
                    crate::lane::codec::sync_doc_standing_from_head(
                        &tx,
                        &schema_c,
                        &space_c,
                        head.current_epoch,
                        cur_ek,
                        cur_lk,
                        &head.live_epochs,
                        keys_c,
                        &opened,
                    )
                    .await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(true)
                })
            })
    }

    fn unheld_documents(&self, collection: &str) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let col = collection.to_owned();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        self.ctx
            .with_read_snapshot(&ReaderFilter::derivation(), move |tx, _head, _acc, keys| {
                let col_c = col.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                Box::pin(async move {
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                             WHERE collection OPERATOR(pg_catalog.=) $1"
                            ),
                            &[&col_c],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let mut unheld = 0u64;
                    for row in rows {
                        let opened = open_document_head(&row, &space_c, keys)?;
                        let meta = doc_meta_from_head(&opened)?;
                        if opened.meta.held_hash.as_deref() != Some(meta.content_hash.as_str()) {
                            unheld += 1;
                        }
                    }
                    Ok(unheld)
                })
            })
    }

    fn delete_document(
        &self,
        id: &str,
        expect: Expect,
        envelope: Envelope,
    ) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        check_identifier("a document id", id)?;
        envelope.check(&self.ctx.space_id)?;

        let hint = self.ctx.read_head_hint()?;
        let mut needed = hint.live_epochs;
        if !needed.contains(&hint.current_epoch) {
            needed.push(hint.current_epoch);
        }
        let mut keys = self.ctx.preload_epochs(&needed)?;
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        let doc_id = id.to_owned();
        let expect_c = expect;
        let env_c = envelope;
        let tx_plan = TxPlan::write(TxMode::Derivation, EpochNeed::LiveAndCurrent);
        let rev = self
            .ctx
            .with_epoch_tx(tx_plan, &mut keys, move |tx, head, keys_c| {
                let schema_c = schema;
                let space_c = space_id;
                Box::pin(async move {
                    let lookups = all_epoch_lookups(
                        LookupDomain::DocId,
                        doc_id.as_bytes(),
                        &head.live_epochs,
                        keys_c,
                    )?;
                    let s = schema_c.as_str();
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                             WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                             ORDER BY id_lookup ASC FOR UPDATE"
                            ),
                            &[&lookups],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    let mut matched = None;
                    for row in rows {
                        let opened = open_document_head(&row, &space_c, keys_c)?;
                        if opened.mirror.id == doc_id {
                            if matched.is_some() {
                                return Err(StoreError::Corrupt(format!(
                                    "duplicate document `{doc_id}` across live epochs"
                                )));
                            }
                            matched = Some(opened);
                        }
                    }
                    let Some(prev) = matched else {
                        return Err(StoreError::NotFound);
                    };
                    let prev_meta = doc_meta_from_head(&prev)?;
                    check_expect(
                        &expect_c,
                        Some(prev_meta.content_hash.as_str()),
                        Some(prev_meta.rev),
                    )?;

                    let (rev, _) = next_doc_rev(&tx, &schema_c).await?;
                    tx.execute(
                        &format!(
                            "DELETE FROM {s}.documents WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&prev.id_lookup],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    crate::lane::codec::delete_doc_standing(
                        &tx,
                        &schema_c,
                        &doc_id,
                        &head.live_epochs,
                        keys_c,
                    )
                    .await?;

                    let (cur_ek, cur_lk) =
                        keys_c
                            .get(&head.current_epoch)
                            .ok_or(StoreError::EpochMissing {
                                epoch: head.current_epoch,
                            })?;
                    // Section 3.1 / conformance `changes`: a delete change is readable by the deleted
                    // version's access set, whatever the delete envelope carries.
                    let change = seal_change_row(
                        &space_c,
                        head.current_epoch,
                        cur_ek,
                        cur_lk,
                        rev,
                        "delete",
                        &doc_id,
                        Some(prev_meta.content_hash.as_str().to_owned()),
                        env_c.trace_id.clone(),
                        env_c.principal.clone(),
                        &env_c.observed_at,
                        &prev.mirror.access,
                    )?;
                    insert_sealed_change(&tx, &schema_c, &change).await?;

                    // Hide the deleted document's graph rows from non-derivation readers immediately.
                    sync_graph_origin_access(
                        &tx,
                        &schema_c,
                        &space_c,
                        &doc_id,
                        &[],
                        &head.live_epochs,
                        keys_c,
                    )
                    .await?;

                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(rev)
                })
            })?;
        self.ctx.id_cache.evict_below_rev(rev);
        Ok(rev)
    }

    fn get_document(
        &self,
        id: &str,
        reader: &ReaderFilter,
    ) -> Result<Option<Document>, StoreError> {
        umbel_store::blocking::check()?;
        if reader.token_list().is_some_and(<[String]>::is_empty) {
            let _ = self.ctx.read_head_hint()?;
            return Ok(None);
        }
        let doc_id = id.to_owned();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let doc_id_c = doc_id.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                Box::pin(async move {
                    let lookups = all_epoch_lookups(
                        LookupDomain::DocId,
                        doc_id_c.as_bytes(),
                        &head.live_epochs,
                        keys,
                    )?;
                    let rows = match tx_access {
                        TxAccess::Read(reader_tokens) => {
                            tx.query(
                                &format!(
                                    "SELECT {DOC_FULL_SELECT} FROM {s}.documents \
                                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                   AND access OPERATOR(pg_catalog.&&) $2 \
                                 ORDER BY id_lookup ASC"
                                ),
                                &[&lookups, reader_tokens],
                            )
                            .await
                        }
                        _ => {
                            tx.query(
                                &format!(
                                    "SELECT {DOC_FULL_SELECT} FROM {s}.documents \
                                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                 ORDER BY id_lookup ASC"
                                ),
                                &[&lookups],
                            )
                            .await
                        }
                    }
                    .map_err(|e| map_pg_error(&e))?;

                    for row in rows {
                        let (doc, _) = open_document_full(&row, &space_c, keys)?;
                        if doc.id == doc_id_c {
                            return Ok(Some(doc));
                        }
                    }
                    Ok(None)
                })
            })
    }

    fn documents_exist(
        &self,
        ids: &[String],
        reader: &ReaderFilter,
    ) -> Result<BTreeSet<String>, StoreError> {
        umbel_store::blocking::check()?;
        if ids.len() > MAX_DOC_EXISTS_LOOKUP {
            return Err(StoreError::invalid(format!(
                "documents_exist takes at most {MAX_DOC_EXISTS_LOOKUP} ids"
            )));
        }
        if ids.is_empty() || reader.token_list().is_some_and(<[String]>::is_empty) {
            let _ = self.ctx.read_head_hint()?;
            return Ok(BTreeSet::new());
        }
        let unique: BTreeSet<String> = ids.iter().cloned().collect();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let wanted = unique.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                Box::pin(async move {
                    let lookups = many_epoch_lookups(
                        LookupDomain::DocId,
                        wanted.iter().map(String::as_bytes),
                        &head.live_epochs,
                        keys,
                    )?;
                    let rows = match tx_access {
                        TxAccess::Read(reader_tokens) => {
                            tx.query(
                                &format!(
                                    "SELECT {DOC_ID_SELECT} FROM {s}.documents \
                                     WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                       AND access OPERATOR(pg_catalog.&&) $2 \
                                     ORDER BY id_lookup ASC"
                                ),
                                &[&lookups, reader_tokens],
                            )
                            .await
                        }
                        _ => {
                            tx.query(
                                &format!(
                                    "SELECT {DOC_ID_SELECT} FROM {s}.documents \
                                     WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                     ORDER BY id_lookup ASC"
                                ),
                                &[&lookups],
                            )
                            .await
                        }
                    }
                    .map_err(|e| map_pg_error(&e))?;

                    let mut found = BTreeSet::new();
                    for row in rows {
                        let plain_id = open_document_id_verified(&row, &space_c, keys)?;
                        if wanted.contains(&plain_id) && !found.insert(plain_id.clone()) {
                            return Err(StoreError::Corrupt(format!(
                                "duplicate document `{plain_id}` across live epochs"
                            )));
                        }
                    }
                    Ok(found)
                })
            })
    }

    fn documents_meta(
        &self,
        ids: &[String],
        reader: &ReaderFilter,
    ) -> Result<BTreeMap<String, DocMeta>, StoreError> {
        umbel_store::blocking::check()?;
        if ids.len() > MAX_DOC_META_LOOKUP {
            return Err(StoreError::invalid(format!(
                "documents_meta takes at most {MAX_DOC_META_LOOKUP} ids"
            )));
        }
        if ids.is_empty() || reader.token_list().is_some_and(<[String]>::is_empty) {
            let _ = self.ctx.read_head_hint()?;
            return Ok(BTreeMap::new());
        }
        let unique: BTreeSet<String> = ids.iter().cloned().collect();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let wanted = unique.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                Box::pin(async move {
                    let lookups = many_epoch_lookups(
                        LookupDomain::DocId,
                        wanted.iter().map(String::as_bytes),
                        &head.live_epochs,
                        keys,
                    )?;
                    let rows = match tx_access {
                        TxAccess::Read(reader_tokens) => {
                            tx.query(
                                &format!(
                                    "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                                     WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                       AND access OPERATOR(pg_catalog.&&) $2 \
                                     ORDER BY id_lookup ASC"
                                ),
                                &[&lookups, reader_tokens],
                            )
                            .await
                        }
                        _ => {
                            tx.query(
                                &format!(
                                    "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                                     WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                     ORDER BY id_lookup ASC"
                                ),
                                &[&lookups],
                            )
                            .await
                        }
                    }
                    .map_err(|e| map_pg_error(&e))?;

                    let mut found = BTreeMap::new();
                    for row in rows {
                        let opened = open_document_head(&row, &space_c, keys)?;
                        if wanted.contains(&opened.mirror.id) {
                            let meta = doc_meta_from_head(&opened)?;
                            if found.insert(meta.id.clone(), meta).is_some() {
                                return Err(StoreError::Corrupt(format!(
                                    "duplicate document `{}` across live epochs",
                                    opened.mirror.id
                                )));
                            }
                        }
                    }
                    Ok(found)
                })
            })
    }

    fn list_documents(
        &self,
        query: &ListQuery,
        reader: &ReaderFilter,
    ) -> Result<Page<DocMeta>, StoreError> {
        umbel_store::blocking::check()?;
        check_limit(query.limit, MAX_LIST_LIMIT)?;
        if reader.token_list().is_some_and(<[String]>::is_empty) {
            let _ = self.ctx.read_head_hint()?;
            return Ok(Page {
                items: Vec::new(),
                next: None,
            });
        }

        let query_c = query.clone();
        let r_digest = reader_digest(reader);
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        let cache = Arc::clone(&self.ctx.id_cache);
        // Sample the invalidation generation BEFORE establishing the MVCC read snapshot so any
        // write, delete, import, or retirement that runs after snapshot start cannot be
        // overwritten by a stale fill from this listing.
        let pre_snapshot_gen = cache.generation();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let q = query_c.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                let cache_c = Arc::clone(&cache);
                Box::pin(async move {
                    let cache_key = SortedIdKey {
                        scope: ListScope::Documents {
                            collection: q.collection.clone(),
                            doc_type: q.doc_type.clone(),
                        },
                        doc_rev: head.doc_rev,
                        reader_digest: r_digest,
                        live_epochs: sorted_epochs(&head.live_epochs),
                    };

                    let (cached_hit, _) = cache_c.get_with_gen(&cache_key);
                    let sorted_ids: Arc<Vec<String>> = if let Some(hit) = cached_hit {
                        hit
                    } else {
                        let mut sql =
                            format!("SELECT {DOC_ID_SELECT} FROM {s}.documents WHERE true");
                        let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                            Vec::new();
                        if let Some(col) = &q.collection {
                            params.push(col);
                            sql.push_str(&format!(
                                " AND collection OPERATOR(pg_catalog.=) ${}",
                                params.len()
                            ));
                        }
                        if let Some(dt) = &q.doc_type {
                            params.push(dt);
                            sql.push_str(&format!(
                                " AND doc_type OPERATOR(pg_catalog.=) ${}",
                                params.len()
                            ));
                        }
                        if let TxAccess::Read(reader_tokens) = tx_access {
                            params.push(reader_tokens);
                            sql.push_str(&format!(
                                " AND access OPERATOR(pg_catalog.&&) ${}",
                                params.len()
                            ));
                        }
                        let rows = tx
                            .query(&sql, &params)
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        let mut ids = Vec::with_capacity(rows.len());
                        for row in rows {
                            ids.push(open_document_id_verified(&row, &space_c, keys)?);
                        }
                        // Host-side UTF-8 byte order (section 4.6).
                        ids.sort();
                        let arc = Arc::new(ids);
                        cache_c.insert_if_current(cache_key, Arc::clone(&arc), pre_snapshot_gen);
                        arc
                    };

                    let slice =
                        slice_sorted_ids(&sorted_ids, q.prefix.as_deref(), q.after.as_deref());
                    let limit = q.limit as usize;
                    let has_more = slice.len() > limit;
                    let page_ids = &slice[..slice.len().min(limit)];
                    if page_ids.is_empty() {
                        return Ok(Page {
                            items: Vec::new(),
                            next: None,
                        });
                    }

                    let page_lookups = many_epoch_lookups(
                        LookupDomain::DocId,
                        page_ids.iter().map(String::as_bytes),
                        &head.live_epochs,
                        keys,
                    )?;
                    let rows = match tx_access {
                        TxAccess::Read(reader_tokens) => {
                            tx.query(
                                &format!(
                                    "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                   AND access OPERATOR(pg_catalog.&&) $2"
                                ),
                                &[&page_lookups, reader_tokens],
                            )
                            .await
                        }
                        _ => {
                            tx.query(
                                &format!(
                                    "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"
                                ),
                                &[&page_lookups],
                            )
                            .await
                        }
                    }
                    .map_err(|e| map_pg_error(&e))?;

                    let wanted: HashSet<&str> = page_ids.iter().map(String::as_str).collect();
                    let mut items = Vec::with_capacity(page_ids.len());
                    for row in rows {
                        let opened = open_document_head(&row, &space_c, keys)?;
                        if wanted.contains(opened.mirror.id.as_str()) {
                            items.push(doc_meta_from_head(&opened)?);
                        }
                    }
                    items.sort_by(|a, b| a.id.cmp(&b.id));
                    let next = if has_more {
                        items.last().map(|m| m.id.clone())
                    } else {
                        None
                    };
                    Ok(Page { items, next })
                })
            })
    }

    fn changes(
        &self,
        after: Rev,
        limit: u32,
        reader: &ReaderFilter,
        trace: Option<&str>,
    ) -> Result<Vec<Change>, StoreError> {
        umbel_store::blocking::check()?;
        check_limit(limit, MAX_CHANGES_LIMIT)?;
        let after_i64 = rev_to_i64(after)?;
        let lim_i64 = i64::from(limit);
        if reader.token_list().is_some_and(<[String]>::is_empty) {
            let _ = self.ctx.read_head_hint()?;
            return Ok(Vec::new());
        }

        let trace_owned = trace.map(str::to_owned);
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, _head, tx_access, keys| {
                let trace_c = trace_owned.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                Box::pin(async move {
                    let mut sql = format!(
                        "SELECT {CHANGE_FULL_SELECT} FROM {s}.changes \
                     WHERE rev OPERATOR(pg_catalog.>) $1"
                    );
                    let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                        vec![&after_i64];
                    if let Some(tr) = &trace_c {
                        params.push(tr);
                        sql.push_str(&format!(
                            " AND trace_id OPERATOR(pg_catalog.=) ${}",
                            params.len()
                        ));
                    }
                    if let TxAccess::Read(reader_tokens) = tx_access {
                        params.push(reader_tokens);
                        sql.push_str(&format!(
                            " AND access OPERATOR(pg_catalog.&&) ${}",
                            params.len()
                        ));
                    }
                    params.push(&lim_i64);
                    sql.push_str(&format!(" ORDER BY rev ASC LIMIT ${}", params.len()));

                    let rows = tx
                        .query(&sql, &params)
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let mut out = Vec::with_capacity(rows.len());
                    for row in rows {
                        let (change, _) = open_change_full(&row, &space_c, keys)?;
                        out.push(change);
                    }
                    Ok(out)
                })
            })
    }

    fn head(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        Ok(self.ctx.read_head_hint()?.doc_rev)
    }

    fn last_readable_document(&self, at: Rev, reader: &ReaderFilter) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        let at_i64 = rev_to_i64(at)?;
        if reader.token_list().is_some_and(<[String]>::is_empty) {
            let _ = self.ctx.read_head_hint()?;
            return Ok(0);
        }

        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        self.ctx
            .with_read_snapshot(reader, move |tx, _head, tx_access, keys| {
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                Box::pin(async move {
                    let row = match tx_access {
                        TxAccess::Read(reader_tokens) => {
                            tx.query_opt(
                                &format!(
                                    "SELECT {CHANGE_FULL_SELECT} FROM {s}.changes \
                                 WHERE kind IN ('put', 'delete') \
                                   AND rev OPERATOR(pg_catalog.<=) $1 \
                                   AND access OPERATOR(pg_catalog.&&) $2 \
                                 ORDER BY rev DESC LIMIT 1"
                                ),
                                &[&at_i64, reader_tokens],
                            )
                            .await
                        }
                        _ => {
                            tx.query_opt(
                                &format!(
                                    "SELECT {CHANGE_FULL_SELECT} FROM {s}.changes \
                                 WHERE kind IN ('put', 'delete') \
                                   AND rev OPERATOR(pg_catalog.<=) $1 \
                                 ORDER BY rev DESC LIMIT 1"
                                ),
                                &[&at_i64],
                            )
                            .await
                        }
                    }
                    .map_err(|e| map_pg_error(&e))?;

                    match row {
                        None => Ok(0),
                        Some(row) => {
                            let (change, _) = open_change_full(&row, &space_c, keys)?;
                            Ok(change.rev)
                        }
                    }
                })
            })
    }

    fn put_record(
        &self,
        ns: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
    ) -> Result<RecordMeta, StoreError> {
        put_record_impl(&self.ctx, ns, kind, id, body, envelope, expect)
    }

    fn get_record(
        &self,
        ns: &str,
        kind: &str,
        id: &str,
        reader: &ReaderFilter,
    ) -> Result<Option<Record>, StoreError> {
        get_record_impl(&self.ctx, ns, kind, id, reader)
    }

    fn list_records(
        &self,
        ns: &str,
        kind: &str,
        after: Option<&str>,
        limit: u32,
        reader: &ReaderFilter,
    ) -> Result<Page<Record>, StoreError> {
        list_records_impl(&self.ctx, ns, kind, after, limit, reader)
    }

    fn forget_record_history(&self, ns: &str, kind: &str, id: &str) -> Result<u64, StoreError> {
        forget_record_history_impl(&self.ctx, ns, kind, id)
    }

    fn put_declared_record(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
        lane: LaneWrite,
        writer: &ReaderFilter,
    ) -> Result<DeclaredPut, StoreError> {
        crate::lane::write::put_declared_record_impl(
            &self.ctx, ns, decl, id, body, envelope, expect, lane, writer,
        )
    }

    fn put_record_vector(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        digest: &[u8; 32],
        model: &ModelId,
        vector: Vec<f32>,
    ) -> Result<bool, StoreError> {
        crate::lane::write::put_record_vector_impl(&self.ctx, ns, decl, id, digest, model, vector)
    }

    fn read_record(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<Option<LaneRecord>, StoreError> {
        crate::lane::read::read_record_impl(&self.ctx, ns, decl, id, view, reader)
    }

    fn find_records(
        &self,
        ns: &str,
        decl: &RecordDecl,
        query: &RecordFind,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<FindPage, StoreError> {
        crate::lane::read::find_records_impl(
            &self.ctx,
            self.lane_limits,
            ns,
            decl,
            query,
            view,
            reader,
        )
    }

    fn match_records(
        &self,
        ns: &str,
        decl: &RecordDecl,
        query: &RecordMatch,
        vectors: Option<&MatchVectors>,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<MatchPage, StoreError> {
        crate::lane::matching::match_records_impl(
            &self.ctx,
            self.lane_limits,
            ns,
            decl,
            query,
            vectors,
            view,
            reader,
        )
    }

    fn decide_record(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        decision: RecordDecision,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<Decided, StoreError> {
        crate::lane::standing::decide_record_impl(&self.ctx, ns, decl, id, decision, view, reader)
    }

    fn mark_document_own(
        &self,
        mark: OwnMark,
        reader: &ReaderFilter,
    ) -> Result<Marked, StoreError> {
        crate::lane::standing::mark_document_own_impl(&self.ctx, mark, reader)
    }

    fn unmark_document_own(
        &self,
        doc: &str,
        at: &str,
        trace_id: Option<&str>,
        reader: &ReaderFilter,
    ) -> Result<Rev, StoreError> {
        crate::lane::standing::unmark_document_own_impl(&self.ctx, doc, at, trace_id, None, reader)
    }

    fn unmark_document_own_by(
        &self,
        doc: &str,
        at: &str,
        trace_id: Option<&str>,
        by: Option<&str>,
        reader: &ReaderFilter,
    ) -> Result<Rev, StoreError> {
        crate::lane::standing::unmark_document_own_impl(&self.ctx, doc, at, trace_id, by, reader)
    }

    fn document_own(
        &self,
        doc: &str,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<Option<OwnInfo>, StoreError> {
        crate::lane::standing::document_own_impl(&self.ctx, doc, view, reader)
    }

    fn reindex_records(
        &self,
        ns: &str,
        decl: &RecordDecl,
        scan: &dyn Fn(&str) -> Vec<MemoryFlag>,
        embedder: Option<&dyn Embedder>,
        vectors_only: bool,
    ) -> Result<ReindexReport, StoreError> {
        crate::lane::reindex::reindex_records_impl(
            &self.ctx,
            self.lane_limits,
            ns,
            decl,
            scan,
            embedder,
            vectors_only,
        )
    }

    fn lane_state(
        &self,
        ns: &str,
        decl: &RecordDecl,
    ) -> Result<umbel_store::lane::LaneState, StoreError> {
        crate::lane::status::lane_state_only_impl(&self.ctx, ns, decl)
    }

    fn lane_status(&self, ns: &str, decl: &RecordDecl) -> Result<LaneStatus, StoreError> {
        crate::lane::status::lane_status_impl(&self.ctx, ns, decl)
    }
}

/// Binary-search slice of a UTF-8 byte-sorted id list applying optional `prefix` and exclusive
/// `after` cursor.
pub(crate) fn slice_sorted_ids<'a>(
    sorted: &'a [String],
    prefix: Option<&str>,
    after: Option<&str>,
) -> &'a [String] {
    let range = match prefix {
        Some(pfx) => {
            let start = sorted.partition_point(|id| id.as_str() < pfx);
            let mut end = start;
            while end < sorted.len() && sorted[end].starts_with(pfx) {
                end += 1;
            }
            &sorted[start..end]
        }
        None => sorted,
    };
    match after {
        Some(cursor) => {
            let start = range.partition_point(|id| id.as_str() <= cursor);
            &range[start..]
        }
        None => range,
    }
}

#[cfg(test)]
mod tests {
    use super::slice_sorted_ids;

    #[test]
    fn slice_sorted_ids_handles_prefix_after_and_utf8_order() {
        let mut ids = vec![
            "alpha/a/one".to_owned(),
            "alpha/a/two".to_owned(),
            "alpha/b/one".to_owned(),
            "alphabet/x".to_owned(),
            "beta/a/one".to_owned(),
            "corpus/Doc-A".to_owned(),
            "corpus/doc-a".to_owned(),
            "corpus/Ünïcödé".to_owned(),
            "corpus/日本語".to_owned(),
        ];
        ids.sort();

        assert_eq!(
            slice_sorted_ids(&ids, Some("alpha"), Some("alpha/a/one")),
            &["alpha/a/two", "alpha/b/one", "alphabet/x"]
        );
        assert_eq!(
            slice_sorted_ids(&ids, Some("corpus/"), None),
            &[
                "corpus/Doc-A",
                "corpus/doc-a",
                "corpus/Ünïcödé",
                "corpus/日本語"
            ]
        );
        assert!(slice_sorted_ids(&ids, Some("100%_"), None).is_empty());
    }
}
