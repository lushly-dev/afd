//! Key binding, change/marker ingestion, and finalization for [`StreamingMemoryImporter`]
//! (#3702; phase 6 specification, sections 4.9 and 6.2; D82, D143).

use std::collections::HashMap;

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::archive::{ArchiveMemoryKey, base64url_decode};
use umbel_store::{Rev, StoreError};

use crate::archive_stream::EXPORT_BATCH_SIZE;
use crate::error::map_pg_error;
use crate::mirrors::{MemoryKeyMirror, MemoryRecordMirror, MemoryVersionMirror};
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, MemoryAad,
    MemorySealPart, access_lookups, canonical_access_tokens, derive_partition_lookup_key,
    lookup_value, open_memory_part, open_mirror, partition_id_lookup, seal_mirror, unwrap_data_key,
    wrap_data_key,
};
use crate::space::{EpochKeyMap, parse_rfc3339_ms};
use crate::tx::HeadRow;

use super::archive_import::{
    DeferredMemoryChange, InsertedRecordState, StreamingMemoryImporter, WRAPPED_KEY_LEN,
    verify_archived_record_mirror, verify_archived_version_mirror,
};
use super::codec::{
    MARKER_CAPTURE_ERASURE, MARKER_IDEMPOTENCY, MARKER_TOMBSTONE_RECOVERED, MemoryChangePayload,
    MemoryMarkerPayload, MemoryVersionExtra, PendingKeyMirror, RECORD_SELECT_ALIASED,
    VERSION_SELECT_ALIASED, bucketed_content_size, epoch_to_i64, idempotency_marker_id,
    lookup_epoch, merge_version_sealed, mirror_requires_v1_envelope, open_pending_mirror,
    parse_change_kind, parse_version_i64, seal_marker_row, seal_memory_change_row,
    seal_memory_record_row, seal_memory_version_row, seal_pending_mirror, tokenize_body_columns,
    unwrap_v1_blob_pending, upsert_erase_target_marker, wrap_v1_blob_keyed,
};
use super::erase::append_outbox_notices;
use super::write::{
    insert_memory_terms_for_columns, insert_sealed_marker, insert_sealed_memory_change,
    update_memory_rev, upsert_partition,
};

impl StreamingMemoryImporter {
    /// Stream one `ArchiveItem::MemoryKey`, binding any pending row already staged in `tx` or
    /// staging the key descriptor for an out-of-order stream.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn push_memory_key(
        &mut self,
        tx: &Transaction<'_>,
        s: &str,
        space_id: &str,
        head: &HeadRow,
        keys: &EpochKeyMap,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        provided_keys: &HashMap<String, DataKey>,
        destroyed_keys: &HashMap<String, crate::archive_keys::DestroyedMemoryKey>,
        id: String,
        key: ArchiveMemoryKey,
    ) -> Result<(), StoreError> {
        self.has_any = true;
        if !self.seen_key_ids.insert(id.clone()) {
            return Err(StoreError::invalid(format!(
                "archive names memory-key `{id}` twice"
            )));
        }
        if let ArchiveMemoryKey::Wrapped { wrapped, .. } = &key {
            let wk = base64url_decode(wrapped)?;
            if wk.is_empty() {
                return Err(StoreError::invalid("wrapped memory key must be non-empty"));
            }
            if wk.len() != WRAPPED_KEY_LEN || wk[0] != 0x01 {
                return Err(StoreError::SealInvalid { id });
            }
        }
        if provided_keys.contains_key(&id) || destroyed_keys.contains_key(&id) {
            return Ok(());
        }
        let Some(canonical_access) = self.pending_for_key.remove(&id) else {
            // Non-canonical order (`MemoryKey` before `Memory`): keep compact descriptor until
            // `Memory` arrives.
            if !self.inserted_records.contains_key(&id) {
                self.early_keys.insert(id, key);
            }
            return Ok(());
        };

        let cur_ep = head.current_epoch;
        let old_lookup = lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
        match key {
            ArchiveMemoryKey::Keyfile { store_id } => {
                // Stamp `_archivedKeyfileStoreId` onto the pending `memory_records` mirror so
                // re-exporting before key binding emits the original `Keyfile` descriptor.
                let row = tx
                    .query_one(
                        &format!(
                            "SELECT aad_version, sealed_mirror FROM {s}.memory_records \
                             WHERE record_lookup OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&old_lookup],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let aad_v: i16 = row.get(0);
                let sm_blob: Vec<u8> = row.get(1);
                let (mut rec_mirror, _) = open_pending_mirror::<MemoryRecordMirror>(
                    ek_cur,
                    space_id,
                    cur_ep,
                    "memory_records",
                    aad_v,
                    &sm_blob,
                )?;
                if let Some(obj_map) = rec_mirror.meta.as_mut().and_then(Value::as_object_mut) {
                    obj_map.insert(
                        "_archivedKeyfileStoreId".to_owned(),
                        Value::String(store_id),
                    );
                }
                let (new_sm, _) = seal_pending_mirror(
                    ek_cur,
                    space_id,
                    cur_ep,
                    "memory_records",
                    aad_v,
                    &rec_mirror,
                )?;
                tx.execute(
                    &format!(
                        "UPDATE {s}.memory_records SET sealed_mirror = $1 \
                         WHERE record_lookup OPERATOR(pg_catalog.=) $2"
                    ),
                    &[&new_sm, &old_lookup],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
            ArchiveMemoryKey::Wrapped { epoch, wrapped } => {
                let wk = base64url_decode(&wrapped)?;
                let mut unwrapped: Option<DataKey> = None;
                if let Some((ek_src, lk_src)) = keys.get(&epoch) {
                    let r_lookup = lookup_value(lk_src, LookupDomain::MemoryRecord, id.as_bytes());
                    match unwrap_data_key(ek_src, space_id, epoch, "memory_keys", &r_lookup, &wk) {
                        Ok(rk) => {
                            self.matched_epochs.insert(epoch);
                            unwrapped = Some(rk);
                        }
                        Err(_) => {
                            self.failed_present_epochs.push((id.clone(), epoch));
                        }
                    }
                }

                if let Some(rk) = unwrapped {
                    let (target_ep, tok_counts, cols) = bind_staged_record_in_tx(
                        tx,
                        s,
                        space_id,
                        head,
                        keys,
                        cur_ep,
                        ek_cur,
                        lk_cur,
                        &old_lookup,
                        &id,
                        &canonical_access,
                        epoch,
                        &wk,
                        &rk,
                    )
                    .await?;
                    self.inserted_records.insert(
                        id,
                        InsertedRecordState {
                            row_ep: target_ep,
                            rk: Some(rk),
                            tok_counts,
                            cols: Some(cols),
                            access: canonical_access,
                        },
                    );
                } else {
                    let pid_cur = partition_id_lookup(lk_cur, &canonical_access);
                    let acc_cur = access_lookups(lk_cur, &canonical_access);
                    let cur_i64 = epoch_to_i64(cur_ep)?;
                    let pending_key = PendingKeyMirror {
                        record_id: id,
                        access: canonical_access,
                        source_epoch: epoch,
                    };
                    let (key_sm, _) = seal_pending_mirror(
                        ek_cur,
                        space_id,
                        cur_ep,
                        "memory_keys",
                        AAD_VERSION_V2,
                        &pending_key,
                    )?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.memory_keys \
                             (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
                             VALUES ($1,$2,$3,$4,$5,$6)"
                        ),
                        &[&old_lookup, &pid_cur, &cur_i64, &acc_cur, &wk, &key_sm],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }
            }
        }
        Ok(())
    }

    /// Stream one `ArchiveItem::MemoryChange` directly into `tx`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn push_memory_change(
        &mut self,
        tx: &Transaction<'_>,
        s: &str,
        space_id: &str,
        cur_ep: u64,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        rev: Rev,
        change: String,
        id: String,
        record_version: u32,
        trace_id: Option<String>,
        at: String,
        access: Option<Vec<String>>,
        owner: Option<String>,
        agent: Option<String>,
        bytes: Option<u64>,
        principal: Option<String>,
    ) -> Result<(), StoreError> {
        self.has_any = true;
        if rev == 0 {
            return Err(StoreError::invalid("memory change rev must be >= 1"));
        }
        let kind = parse_change_kind(&change)?;
        let at_ms = parse_rfc3339_ms(&at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory change timestamp `{at}`"))
        })?;
        self.mem_change_count += 1;
        self.max_mem_change_rev = self.max_mem_change_rev.max(rev);

        let needs_owner = owner.is_none();
        let needs_access = access.as_deref().is_none_or(|a| a.is_empty());
        if (needs_owner || needs_access) && !self.rec_meta.contains_key(&id) {
            // Out-of-order stream where `MemoryChange` preceded its `Memory`: stage until
            // `finish()` so inherited `owner`/`access`/`agent` resolve from the record's actual
            // metadata instead of falling back to `["space"]` / `""` (#3702).
            self.deferred_changes.push(DeferredMemoryChange {
                rev,
                kind,
                id,
                record_version,
                trace_id,
                at_ms,
                access,
                owner,
                agent,
                bytes,
                principal,
            });
            return Ok(());
        }

        Self::insert_memory_change_row(
            &self.rec_meta,
            tx,
            s,
            space_id,
            cur_ep,
            ek_cur,
            lk_cur,
            rev,
            kind,
            &id,
            record_version,
            trace_id,
            at_ms,
            access.as_deref(),
            owner.as_deref(),
            agent,
            bytes,
            principal,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert_memory_change_row(
        rec_meta: &HashMap<String, (String, Option<String>, Vec<String>)>,
        tx: &Transaction<'_>,
        s: &str,
        space_id: &str,
        cur_ep: u64,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        rev: Rev,
        kind: umbel_store::memory::MemoryChangeKind,
        id: &str,
        record_version: u32,
        trace_id: Option<String>,
        at_ms: i64,
        access: Option<&[String]>,
        owner: Option<&str>,
        agent: Option<String>,
        bytes: Option<u64>,
        principal: Option<String>,
    ) -> Result<(), StoreError> {
        let current = rec_meta.get(id);
        let owner_str = owner
            .or_else(|| current.map(|(o, _, _)| o.as_str()))
            .unwrap_or("");
        let agent_str = if owner.is_some() {
            agent
        } else {
            current.and_then(|(_, a, _)| a.clone())
        };
        let fallback = vec!["space".to_owned()];
        let acc_tokens: &[String] = access
            .filter(|a| !a.is_empty())
            .or_else(|| current.map(|(_, _, t)| t.as_slice()))
            .unwrap_or(&fallback);
        let orig_bytes = bytes.unwrap_or(0);
        let orig_i64 = i64::try_from(orig_bytes)
            .ok()
            .filter(|&v| v <= i64::MAX - 256)
            .ok_or_else(|| StoreError::TooLarge("memory change bytes overflow".to_owned()))?;
        let bucketed = bucketed_content_size(orig_i64);
        let (stored_change_bytes, archived_bytes) = if bucketed == orig_i64 {
            (orig_bytes, None)
        } else {
            (u64::try_from(bucketed).unwrap_or(0), Some(orig_i64))
        };
        let sealed_c = seal_memory_change_row(
            space_id,
            cur_ep,
            ek_cur,
            lk_cur,
            rev,
            kind,
            id,
            record_version,
            owner_str,
            trace_id,
            at_ms,
            stored_change_bytes,
            acc_tokens,
            &MemoryChangePayload {
                agent: agent_str,
                principal,
                archived_bytes,
            },
        )?;
        insert_sealed_memory_change(tx, s, &sealed_c).await?;
        Ok(())
    }

    /// Stream one `ArchiveItem::MemoryErasure` directly into `tx`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn push_memory_erasure(
        &mut self,
        tx: &Transaction<'_>,
        s: &str,
        space_id: &str,
        cur_ep: u64,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        owner: String,
        key_prefix: String,
        erased_at: String,
        trace_id: Option<String>,
    ) -> Result<(), StoreError> {
        self.has_any = true;
        let at_ms = parse_rfc3339_ms(&erased_at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory erasure timestamp `{erased_at}`"))
        })?;
        let mid = super::codec::capture_erasure_marker_id(&owner, &key_prefix);
        let sealed_m = seal_marker_row(
            space_id,
            cur_ep,
            ek_cur,
            lk_cur,
            &mid,
            MARKER_CAPTURE_ERASURE,
            at_ms,
            trace_id,
            &MemoryMarkerPayload::CaptureErasure { owner, key_prefix },
        )?;
        insert_sealed_marker(tx, s, &sealed_m).await?;
        Ok(())
    }

    /// Stream one `ArchiveItem::MemoryReceipt` directly into `tx`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn push_memory_receipt(
        &mut self,
        tx: &Transaction<'_>,
        s: &str,
        space_id: &str,
        cur_ep: u64,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        owner: String,
        authority: String,
        key: String,
        rev: Rev,
        at: String,
        receipt: String,
    ) -> Result<(), StoreError> {
        self.has_any = true;
        let at_ms = parse_rfc3339_ms(&at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory receipt timestamp `{at}`"))
        })?;
        let mid = idempotency_marker_id(&owner, &authority, &key);
        let sealed_m = seal_marker_row(
            space_id,
            cur_ep,
            ek_cur,
            lk_cur,
            &mid,
            MARKER_IDEMPOTENCY,
            at_ms,
            None,
            &MemoryMarkerPayload::Idempotency {
                owner,
                authority,
                key,
                rev,
                receipt,
            },
        )?;
        insert_sealed_marker(tx, s, &sealed_m).await?;
        Ok(())
    }

    /// Verify cross-item memory invariants and finalize markers, D83 drops, outbox notices, and
    /// `head.memory_rev` inside `tx`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn finish(
        mut self,
        tx: &Transaction<'_>,
        s: &str,
        space_id: &str,
        head: &HeadRow,
        keys: &EpochKeyMap,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
    ) -> Result<(), StoreError> {
        if !self.has_any {
            return Ok(());
        }
        let cur_ep = head.current_epoch;

        for (rec_id, epoch) in &self.failed_present_epochs {
            if self.matched_epochs.contains(epoch) {
                return Err(StoreError::SealInvalid { id: rec_id.clone() });
            }
        }
        // Reject orphan `ArchiveItem::MemoryKey` entries whose record never appeared in
        // `memory.jsonl` (matching `store-embedded/src/archive/import.rs`).
        if let Some(orphan_id) = self
            .early_keys
            .keys()
            .find(|id| !self.dropped_by_key.contains_key(*id))
        {
            return Err(StoreError::invalid(format!(
                "archive memory-key `{orphan_id}` has no matching live memory record"
            )));
        }
        if self.mem_change_count != self.max_mem_change_rev {
            return Err(StoreError::invalid(format!(
                "archive memory change log is not dense: {} items for max rev {}",
                self.mem_change_count, self.max_mem_change_rev
            )));
        }
        if self.max_created_rev > self.max_mem_change_rev {
            return Err(StoreError::invalid(format!(
                "archived memory createdRev ({}) exceeds memory change log head ({})",
                self.max_created_rev, self.max_mem_change_rev
            )));
        }

        // Resolve any out-of-order `MemoryChange` items staged before their `Memory` arrived.
        for ch in std::mem::take(&mut self.deferred_changes) {
            Self::insert_memory_change_row(
                &self.rec_meta,
                tx,
                s,
                space_id,
                cur_ep,
                ek_cur,
                lk_cur,
                ch.rev,
                ch.kind,
                &ch.id,
                ch.record_version,
                ch.trace_id,
                ch.at_ms,
                ch.access.as_deref(),
                ch.owner.as_deref(),
                ch.agent,
                ch.bytes,
                ch.principal,
            )
            .await?;
        }

        for (rec_id, entry) in &self.max_ver_by_record {
            upsert_erase_target_marker(
                tx,
                s,
                space_id,
                keys,
                &head.live_epochs,
                cur_ep,
                rec_id,
                &entry.owner,
                entry.latest_version,
                &entry.access,
                entry.capture_key.as_deref(),
                entry.agent_id.as_deref(),
                entry.at,
            )
            .await?;
        }

        let mut next_change_rev = self.max_mem_change_rev;
        for (rec_id, dropped) in &self.dropped_by_key {
            next_change_rev = next_change_rev.saturating_add(1);
            let change_kind = if dropped.dk.forget {
                let sealed_m = seal_marker_row(
                    space_id,
                    cur_ep,
                    ek_cur,
                    lk_cur,
                    rec_id,
                    MARKER_TOMBSTONE_RECOVERED,
                    dropped.dk.at,
                    None,
                    &MemoryMarkerPayload::Tombstone {
                        tombstone_kind: "forget-recovered".to_owned(),
                    },
                )?;
                insert_sealed_marker(tx, s, &sealed_m).await?;
                self.tombstones.push(rec_id.clone());
                self.latest_tomb_at = self.latest_tomb_at.max(dropped.dk.at);
                if let Some(ck) = &dropped.capture_key {
                    let mid = super::codec::capture_erasure_marker_id(&dropped.owner, ck);
                    let sealed_ce = seal_marker_row(
                        space_id,
                        cur_ep,
                        ek_cur,
                        lk_cur,
                        &mid,
                        MARKER_CAPTURE_ERASURE,
                        dropped.dk.at,
                        None,
                        &MemoryMarkerPayload::CaptureErasure {
                            owner: dropped.owner.clone(),
                            key_prefix: ck.clone(),
                        },
                    )?;
                    insert_sealed_marker(tx, s, &sealed_ce).await?;
                }
                umbel_store::memory::MemoryChangeKind::Erased
            } else {
                umbel_store::memory::MemoryChangeKind::Purged
            };
            let sealed_c = seal_memory_change_row(
                space_id,
                cur_ep,
                ek_cur,
                lk_cur,
                next_change_rev,
                change_kind,
                rec_id,
                dropped.max_ver,
                &dropped.owner,
                None,
                dropped.dk.at,
                0,
                &dropped.access,
                &MemoryChangePayload {
                    agent: dropped.agent_id.clone(),
                    principal: None,
                    archived_bytes: None,
                },
            )?;
            insert_sealed_memory_change(tx, s, &sealed_c).await?;
        }

        if !self.tombstones.is_empty() {
            append_outbox_notices(
                tx,
                s,
                space_id,
                cur_ep,
                keys,
                &self.tombstones,
                self.latest_tomb_at,
            )
            .await?;
        }

        let head_rev = next_change_rev.max(self.mem_change_count);
        update_memory_rev(tx, s, head_rev).await?;
        Ok(())
    }
}

/// Bind one staged pending memory record and all of its versions in place inside `tx` once its
/// `ArchiveMemoryKey::Wrapped` descriptor arrives and unwraps under `keys`.
#[allow(clippy::too_many_arguments)]
async fn bind_staged_record_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    head: &HeadRow,
    keys: &EpochKeyMap,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    old_lookup: &[u8],
    id: &str,
    canonical_access: &[String],
    source_epoch: u64,
    wrapped_bytes: &[u8],
    rk: &DataKey,
) -> Result<(u64, [i32; 3], [Vec<String>; 3]), StoreError> {
    let preserve_wrapped = head.live_epochs.contains(&source_epoch);
    let (target_ep, ek_row, lk_row) = if preserve_wrapped {
        let (e, l) = lookup_epoch(keys, source_epoch)?;
        (source_epoch, e, l)
    } else {
        (cur_ep, ek_cur, lk_cur)
    };
    upsert_partition(tx, s, space_id, target_ep, ek_row, lk_row, canonical_access).await?;

    let new_lookup = lookup_value(lk_row, LookupDomain::MemoryRecord, id.as_bytes());
    let new_pid = partition_id_lookup(lk_row, canonical_access);
    let new_acc = access_lookups(lk_row, canonical_access);
    let wk = if preserve_wrapped {
        wrapped_bytes.to_vec()
    } else {
        wrap_data_key(ek_row, space_id, target_ep, "memory_keys", &new_lookup, rk)?
    };
    let key_mirror = MemoryKeyMirror {
        record_id: id.to_owned(),
        access: canonical_access.to_vec(),
    };
    let (key_sm, _) = seal_mirror(rk, space_id, "memory_keys", AAD_VERSION_V2, &key_mirror)?;
    let ep_i64 = epoch_to_i64(target_ep)?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_keys \
             (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6)"
        ),
        &[&new_lookup, &new_pid, &ep_i64, &new_acc, &wk, &key_sm],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let rec_row = tx
        .query_one(
            &format!(
                "SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r \
                 WHERE r.record_lookup OPERATOR(pg_catalog.=) $1"
            ),
            &[&old_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let rec_aad: i16 = rec_row.get(18);
    let sealed_record: Vec<u8> = rec_row.get(20);
    let rec_sm_blob: Vec<u8> = rec_row.get(21);
    let (mut rec_mirror, _) = open_pending_mirror::<MemoryRecordMirror>(
        ek_cur,
        space_id,
        cur_ep,
        "memory_records",
        rec_aad,
        &rec_sm_blob,
    )?;

    let archived_rec_sm: Option<Vec<u8>> = rec_mirror
        .meta
        .as_mut()
        .and_then(Value::as_object_mut)
        .and_then(|m| {
            m.remove("_archivedKeyfileStoreId");
            m.remove("_pendingArchiveDigest");
            m.remove("_archivedRecordMirror")
        })
        .and_then(|v| v.as_str().map(str::to_owned))
        .map(|b64| base64url_decode(&b64))
        .transpose()?;

    let (effective_rec_mirror, exact_rec_sm, body_plain, stored_body_blob) =
        if rec_aad == AAD_VERSION_V2 {
            let arch_sm =
                archived_rec_sm.ok_or_else(|| StoreError::SealInvalid { id: id.to_owned() })?;
            let (opened_m, sha) = open_mirror::<MemoryRecordMirror>(
                rk,
                space_id,
                "memory_records",
                AAD_VERSION_V2,
                &arch_sm,
            )?;
            verify_archived_record_mirror(id, &opened_m, &rec_mirror)?;
            let plain = open_memory_part(
                rk,
                &MemoryAad {
                    aad_version: AAD_VERSION_V2,
                    space_id,
                    record_id: &opened_m.record_id,
                    owner: &opened_m.owner,
                    part: MemorySealPart::Body,
                    mirror_sha256: Some(&sha),
                },
                &sealed_record,
            )
            .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })?;
            (opened_m, Some(arch_sm), plain, sealed_record)
        } else {
            let rec_req_env = mirror_requires_v1_envelope(rec_mirror.meta.as_ref());
            let raw_v1 = unwrap_v1_blob_pending(
                ek_cur,
                space_id,
                cur_ep,
                "memory_records",
                &rec_mirror.record_id,
                0,
                &sealed_record,
                rec_req_env,
            )?;
            let plain = open_memory_part(
                rk,
                &MemoryAad {
                    aad_version: AAD_VERSION_V1,
                    space_id,
                    record_id: &rec_mirror.record_id,
                    owner: &rec_mirror.owner,
                    part: MemorySealPart::Body,
                    mirror_sha256: None,
                },
                &raw_v1,
            )
            .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })?;
            let wrapped_v1 = wrap_v1_blob_keyed(
                rk,
                space_id,
                "memory_records",
                &rec_mirror.record_id,
                0,
                &raw_v1,
            )?;
            (rec_mirror, None, plain, wrapped_v1)
        };

    let mut effective_mirror = effective_rec_mirror;
    let parsed = super::codec::parse_body_plain(id, &body_plain)?;
    if rec_aad == AAD_VERSION_V1 {
        effective_mirror.content_hash = Some(parsed.content_hash.as_str().to_owned());
        effective_mirror.tags = canonical_access_tokens(&parsed.tags);
        effective_mirror.stored_bytes = i64::try_from(stored_body_blob.len())
            .map_err(|_| StoreError::TooLarge("stored_bytes overflow".to_owned()))?;
    }
    let cols = tokenize_body_columns(&parsed.subject, &parsed.tags, &parsed.text);
    let tok_counts = [
        i32::try_from(cols[0].len()).unwrap_or(i32::MAX),
        i32::try_from(cols[1].len()).unwrap_or(i32::MAX),
        i32::try_from(cols[2].len()).unwrap_or(i32::MAX),
    ];

    let mut sealed_rec = seal_memory_record_row(
        space_id,
        target_ep,
        lk_row,
        rk,
        &effective_mirror,
        None,
        Some(stored_body_blob),
    )?;
    if let Some(exact_sm) = exact_rec_sm {
        sealed_rec.sealed_mirror = exact_sm;
    }

    tx.execute(
        &format!(
            "UPDATE {s}.memory_records \
             SET record_lookup = $1, partition_id = $2, epoch = $3, owner_lookup = $4, \
                 project_lookup = $5, agent_id_lookup = $6, agent_lookup = $7, \
                 session_lookup = $8, capture_key_lookup = $9, content_hash_lookup = $10, \
                 tags = $11, stored_bytes = $12, access = $13, sealed_record = $14, \
                 sealed_mirror = $15 \
             WHERE record_lookup OPERATOR(pg_catalog.=) $16"
        ),
        &[
            &sealed_rec.record_lookup,
            &sealed_rec.partition_id,
            &sealed_rec.epoch_i64,
            &sealed_rec.owner_lookup,
            &sealed_rec.project_lookup,
            &sealed_rec.agent_id_lookup,
            &sealed_rec.agent_lookup,
            &sealed_rec.session_lookup,
            &sealed_rec.capture_key_lookup,
            &sealed_rec.content_hash_lookup,
            &sealed_rec.tags,
            &sealed_rec.stored_bytes,
            &sealed_rec.access,
            &sealed_rec.sealed_record,
            &sealed_rec.sealed_mirror,
            &old_lookup,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let pk = derive_partition_lookup_key(lk_row, canonical_access);
    let page_limit = i64::try_from(EXPORT_BATCH_SIZE).unwrap_or(64);
    let mut after_ver: i64 = 0;
    loop {
        let ver_rows = tx
            .query(
                &format!(
                    "SELECT {VERSION_SELECT_ALIASED} FROM {s}.memory_versions v \
                     WHERE v.record_lookup OPERATOR(pg_catalog.=) $1 \
                       AND v.record_version OPERATOR(pg_catalog.>) $2 \
                     ORDER BY v.record_version ASC \
                     LIMIT $3"
                ),
                &[&old_lookup, &after_ver, &page_limit],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if ver_rows.is_empty() {
            break;
        }
        for vr in ver_rows {
            let ver_i64: i64 = vr.get(1);
            after_ver = ver_i64;
            let ver_num = parse_version_i64(ver_i64)?;
            let ver_aad: i16 = vr.get(13);
            let sealed_version: Vec<u8> = vr.get(15);
            let ver_sm_blob: Vec<u8> = vr.get(16);

            let (mut ver_mirror, _) = open_pending_mirror::<MemoryVersionMirror>(
                ek_cur,
                space_id,
                cur_ep,
                "memory_versions",
                ver_aad,
                &ver_sm_blob,
            )?;
            let archived_ver_sm: Option<Vec<u8>> = ver_mirror
                .meta
                .as_mut()
                .and_then(Value::as_object_mut)
                .and_then(|m| m.remove("_archivedVersionMirror"))
                .and_then(|v| v.as_str().map(str::to_owned))
                .map(|b64| base64url_decode(&b64))
                .transpose()?;
            ver_mirror.subject_tokens = tok_counts[0];
            ver_mirror.tags_tokens = tok_counts[1];
            ver_mirror.text_tokens = tok_counts[2];

            let (effective_vm, exact_vsm, ver_sha) = if ver_aad == AAD_VERSION_V2 {
                let arch_vsm =
                    archived_ver_sm.ok_or_else(|| StoreError::SealInvalid { id: id.to_owned() })?;
                let (opened_vm, sha) = open_mirror::<MemoryVersionMirror>(
                    rk,
                    space_id,
                    "memory_versions",
                    AAD_VERSION_V2,
                    &arch_vsm,
                )?;
                verify_archived_version_mirror(id, &opened_vm, &ver_mirror)?;
                (opened_vm, Some(arch_vsm), Some(sha))
            } else {
                (ver_mirror, None, None)
            };

            let raw_ver_blob = if ver_aad == AAD_VERSION_V1 {
                let ver_req_env = mirror_requires_v1_envelope(effective_vm.meta.as_ref());
                unwrap_v1_blob_pending(
                    ek_cur,
                    space_id,
                    cur_ep,
                    "memory_versions",
                    &effective_vm.record_id,
                    u64::from(ver_num),
                    &sealed_version,
                    ver_req_env,
                )?
            } else {
                sealed_version
            };

            if effective_vm.aad_version >= AAD_VERSION_V2 && raw_ver_blob.is_empty() {
                return Err(StoreError::SealInvalid { id: id.to_owned() });
            }
            let ver_plain_opt = if raw_ver_blob.is_empty() {
                None
            } else {
                let plain = open_memory_part(
                    rk,
                    &MemoryAad {
                        aad_version: effective_vm.aad_version,
                        space_id,
                        record_id: &effective_vm.record_id,
                        owner: &effective_mirror.owner,
                        part: MemorySealPart::Version(ver_num),
                        mirror_sha256: ver_sha.as_ref(),
                    },
                    &raw_ver_blob,
                )
                .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })?;
                Some(plain)
            };
            let effective_ver_extra: MemoryVersionExtra = effective_vm
                .meta
                .as_ref()
                .ok_or_else(|| StoreError::SealInvalid { id: id.to_owned() })
                .and_then(|v| {
                    serde_json::from_value(v.clone())
                        .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })
                })?;
            merge_version_sealed(
                &effective_vm.record_id,
                &effective_ver_extra,
                &effective_vm,
                ver_plain_opt.as_deref(),
            )?;

            let stored_ver_blob = if effective_vm.aad_version == AAD_VERSION_V1 {
                wrap_v1_blob_keyed(
                    rk,
                    space_id,
                    "memory_versions",
                    id,
                    u64::from(ver_num),
                    &raw_ver_blob,
                )?
            } else {
                raw_ver_blob
            };

            let mut sealed_ver = seal_memory_version_row(
                space_id,
                target_ep,
                lk_row,
                rk,
                &effective_mirror.owner,
                &effective_vm,
                None,
                Some(stored_ver_blob),
            )?;
            if let Some(vsm) = exact_vsm {
                sealed_ver.sealed_mirror = vsm;
            }
            tx.execute(
                &format!(
                    "UPDATE {s}.memory_versions \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, subject_tokens = $4, \
                     tags_tokens = $5, text_tokens = $6, access = $7, sealed_version = $8, \
                     sealed_mirror = $9 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $10 \
                   AND record_version OPERATOR(pg_catalog.=) $11"
                ),
                &[
                    &sealed_ver.record_lookup,
                    &sealed_ver.partition_id,
                    &sealed_ver.epoch_i64,
                    &sealed_ver.subject_tokens,
                    &sealed_ver.tags_tokens,
                    &sealed_ver.text_tokens,
                    &sealed_ver.access,
                    &sealed_ver.sealed_version,
                    &sealed_ver.sealed_mirror,
                    &old_lookup,
                    &ver_i64,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            insert_memory_terms_for_columns(
                tx,
                s,
                &sealed_ver.record_lookup,
                ver_i64,
                &sealed_ver.partition_id,
                sealed_ver.epoch_i64,
                &sealed_ver.access,
                &pk,
                &cols,
            )
            .await?;
        }
    }

    Ok((target_ep, tok_counts, cols))
}
