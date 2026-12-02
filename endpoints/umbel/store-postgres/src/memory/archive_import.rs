//! Streaming memory archive v1 validation and transactional import for `umbel-store-postgres`
//! (#3702; phase 6 specification, sections 4.9 and 6.2; D82, D143).
//!
//! Items are validated and inserted directly into the active PostgreSQL write transaction as they
//! stream in, without materializing `Vec<ArchiveItem>` in memory. In canonical archive order
//! (`memory.jsonl` before `memory-keys.jsonl`), live records without caller-supplied keys are
//! staged as pending rows inside the transaction and bound in place as their `ArchiveItem::MemoryKey`
//! entries stream in.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::archive::{ArchiveMemoryKey, MemoryArchiveState, base64url_decode};
use umbel_store::memory::MemoryFlag;
use umbel_store::{AccessSet, Actor, Envelope, Rev, StoreError};

use crate::error::map_pg_error;
use crate::mirrors::{MemoryKeyMirror, MemoryRecordMirror, MemoryVersionMirror};
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, MemoryAad,
    MemorySealPart, access_lookups, canonical_access_tokens, derive_partition_lookup_key,
    lookup_value, open_memory_part, open_mirror, partition_id_lookup, partition_lookup_value,
    seal_mirror, unwrap_data_key, wrap_data_key,
};
use crate::space::{EpochKeyMap, parse_rev_i64};
use crate::tx::HeadRow;

use super::codec::{
    MARKER_TOMBSTONE_ERASE, MARKER_TOMBSTONE_FORGET, MARKER_TOMBSTONE_RECOVERED,
    MemoryMarkerPayload, MemoryRecordExtra, MemoryVersionExtra, PendingKeyMirror,
    StoredObservation, canonical_actor_string, encode_memory_flags, epoch_to_i64, lookup_epoch,
    merge_version_sealed, seal_marker_row, seal_memory_record_row, seal_memory_version_row,
    seal_pending_mirror, tokenize_body_columns, wrap_v1_blob_keyed, wrap_v1_blob_pending,
};
use super::write::{
    insert_memory_terms_for_columns, insert_sealed_marker, insert_sealed_memory_record,
    insert_sealed_memory_version, upsert_partition,
};

/// Expected wrapped DataKey length: 1-byte version (0x01) + 24-byte nonce + 32-byte key + 16-byte tag.
pub(super) const WRAPPED_KEY_LEN: usize = 1 + 24 + 32 + 16;

pub(super) struct InsertedRecordState {
    pub(super) row_ep: u64,
    pub(super) rk: Option<DataKey>,
    pub(super) tok_counts: [i32; 3],
    pub(super) cols: Option<[Vec<String>; 3]>,
    pub(super) access: Vec<String>,
}

pub(super) struct EraseTargetEntry {
    pub(super) owner: String,
    pub(super) latest_version: u32,
    pub(super) at: i64,
    pub(super) access: Vec<String>,
    pub(super) capture_key: Option<String>,
    pub(super) agent_id: Option<String>,
}

pub(super) struct DroppedByKey {
    pub(super) dk: crate::archive_keys::DestroyedMemoryKey,
    pub(super) owner: String,
    pub(super) agent_id: Option<String>,
    pub(super) capture_key: Option<String>,
    pub(super) access: Vec<String>,
    pub(super) max_ver: u32,
}

/// Out-of-order `ArchiveItem::MemoryChange` missing `access` or `owner` staged until `finish()`
/// when every `ArchiveItem::Memory` has populated `rec_meta` (#3702).
pub(super) struct DeferredMemoryChange {
    pub(super) rev: Rev,
    pub(super) kind: umbel_store::memory::MemoryChangeKind,
    pub(super) id: String,
    pub(super) record_version: u32,
    pub(super) trace_id: Option<String>,
    pub(super) at_ms: i64,
    pub(super) access: Option<Vec<String>>,
    pub(super) owner: Option<String>,
    pub(super) agent: Option<String>,
    pub(super) bytes: Option<u64>,
    pub(super) principal: Option<String>,
}

pub(crate) fn verify_archived_record_mirror(
    id: &str,
    opened: &MemoryRecordMirror,
    expected: &MemoryRecordMirror,
) -> Result<(), StoreError> {
    let matches = opened.record_id == expected.record_id
        && opened.class == expected.class
        && opened.owner == expected.owner
        && opened.project == expected.project
        && opened.agent_id == expected.agent_id
        && opened.agent == expected.agent
        && opened.session == expected.session
        && opened.capture_key == expected.capture_key
        && opened.flags == expected.flags
        && opened.flagged == expected.flagged
        && opened.expires_at == expected.expires_at
        && opened.created_rev == expected.created_rev
        && opened.stored_bytes == expected.stored_bytes
        && opened.sensitivity == expected.sensitivity
        && opened.aad_version == expected.aad_version
        && opened.access == expected.access;
    if !matches {
        return Err(StoreError::SealInvalid { id: id.to_owned() });
    }
    Ok(())
}

pub(crate) fn verify_archived_version_mirror(
    id: &str,
    opened: &MemoryVersionMirror,
    expected: &MemoryVersionMirror,
) -> Result<(), StoreError> {
    let matches = opened.record_id == expected.record_id
        && opened.record_version == expected.record_version
        && opened.valid_from == expected.valid_from
        && opened.valid_until == expected.valid_until
        && opened.recorded_at == expected.recorded_at
        && opened.recorded_until == expected.recorded_until
        && opened.authority == expected.authority
        && opened.inv_at == expected.inv_at
        && opened.subject_tokens == expected.subject_tokens
        && opened.tags_tokens == expected.tags_tokens
        && opened.text_tokens == expected.text_tokens
        && opened.aad_version == expected.aad_version
        && opened.access == expected.access;
    if !matches {
        return Err(StoreError::SealInvalid { id: id.to_owned() });
    }
    Ok(())
}

/// Stateful streaming importer for all memory archive categories inside one ACID PostgreSQL write
/// transaction. Holds only compact per-record metadata — never buffered `ArchiveItem` payloads.
pub(crate) struct StreamingMemoryImporter {
    pub(super) has_any: bool,
    pub(super) max_created_rev: Rev,
    pub(super) mem_change_count: u64,
    pub(super) max_mem_change_rev: Rev,
    pub(super) rec_meta: HashMap<String, (String, Option<String>, Vec<String>)>,
    pub(super) inserted_records: HashMap<String, InsertedRecordState>,
    pub(super) pending_for_key: HashMap<String, Vec<String>>,
    pub(super) early_keys: HashMap<String, ArchiveMemoryKey>,
    pub(super) seen_key_ids: HashSet<String>,
    pub(super) live_ids: HashSet<String>,
    pub(super) tombstone_ids: HashSet<String>,
    pub(super) deferred_changes: Vec<DeferredMemoryChange>,
    pub(super) matched_epochs: HashSet<u64>,
    pub(super) failed_present_epochs: Vec<(String, u64)>,
    pub(super) max_ver_by_record: HashMap<String, EraseTargetEntry>,
    pub(super) dropped_by_key: BTreeMap<String, DroppedByKey>,
    pub(super) tombstones: Vec<String>,
    pub(super) latest_tomb_at: i64,
}

impl StreamingMemoryImporter {
    pub(crate) fn new() -> Self {
        Self {
            has_any: false,
            max_created_rev: 0,
            mem_change_count: 0,
            max_mem_change_rev: 0,
            rec_meta: HashMap::new(),
            inserted_records: HashMap::new(),
            pending_for_key: HashMap::new(),
            early_keys: HashMap::new(),
            seen_key_ids: HashSet::new(),
            live_ids: HashSet::new(),
            tombstone_ids: HashSet::new(),
            deferred_changes: Vec::new(),
            matched_epochs: HashSet::new(),
            failed_present_epochs: Vec::new(),
            max_ver_by_record: HashMap::new(),
            dropped_by_key: BTreeMap::new(),
            tombstones: Vec::new(),
            latest_tomb_at: 0,
        }
    }

    /// Stream one `ArchiveItem::Memory` directly into `tx`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn push_memory(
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
        source_archive_digest: Option<&str>,
        id: String,
        version: u32,
        state: MemoryArchiveState,
        metadata: Value,
        sealed: BTreeMap<String, String>,
        aad: u32,
    ) -> Result<(), StoreError> {
        self.has_any = true;
        if aad != 1 && aad != 2 {
            return Err(StoreError::invalid(format!(
                "unsupported memory archive aad version {aad}"
            )));
        }
        let aad_v = i16::try_from(aad).unwrap_or(AAD_VERSION_V2);
        let cur_ep = head.current_epoch;

        match state {
            MemoryArchiveState::Live => {
                if self.tombstone_ids.contains(&id) {
                    return Err(StoreError::invalid(format!(
                        "archive names memory record `{id}` as both live and tombstone"
                    )));
                }
                self.live_ids.insert(id.clone());
                let obj = metadata
                    .as_object()
                    .ok_or_else(|| StoreError::invalid("memory metadata must be an object"))?;
                let req_str = |k: &str| -> Result<String, StoreError> {
                    obj.get(k)
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .ok_or_else(|| {
                            StoreError::invalid(format!("memory metadata missing `{k}`"))
                        })
                };
                let opt_str = |k: &str| -> Option<String> {
                    obj.get(k).and_then(Value::as_str).map(str::to_owned)
                };
                let req_i64 = |k: &str| -> Result<i64, StoreError> {
                    obj.get(k).and_then(Value::as_i64).ok_or_else(|| {
                        StoreError::invalid(format!("memory metadata missing `{k}`"))
                    })
                };
                let opt_i64 = |k: &str| -> Option<i64> { obj.get(k).and_then(Value::as_i64) };

                let class = req_str("class")?;
                let owner = req_str("owner")?;
                let sensitivity = req_str("sensitivity")?;
                let authority = req_str("authority")?;
                let expires = req_i64("expires")?;
                let created_rev = req_i64("createdRev")?;
                let orig_stored_bytes = req_i64("storedBytes")?;
                let valid_from = req_i64("validFrom")?;
                let recorded_at = req_i64("recordedAt")?;
                self.max_created_rev = self.max_created_rev.max(parse_rev_i64(created_rev)?);

                let agent_id = opt_str("agentId");
                let capture_key = opt_str("captureKey");
                let access_arr: Vec<String> = serde_json::from_value(
                    obj.get("access")
                        .cloned()
                        .ok_or_else(|| StoreError::invalid("memory metadata missing `access`"))?,
                )
                .map_err(|e| StoreError::invalid(format!("memory access: {e}")))?;
                let canonical_access =
                    canonical_access_tokens(AccessSet::new(access_arr)?.tokens());

                let body_b64 = sealed
                    .get("body")
                    .ok_or_else(|| StoreError::invalid("live memory missing sealed.body"))?;
                let body_blob = base64url_decode(body_b64)?;
                if body_blob.is_empty() {
                    return Err(StoreError::invalid(
                        "live memory sealed.body must not be empty",
                    ));
                }
                for (k, v) in &sealed {
                    if k != "body" {
                        base64url_decode(v)?;
                    }
                }

                self.rec_meta.insert(
                    id.clone(),
                    (owner.clone(), agent_id.clone(), canonical_access.clone()),
                );

                if let Some(&dk) = destroyed_keys.get(&id) {
                    self.dropped_by_key
                        .entry(id)
                        .and_modify(|d| {
                            if version > d.max_ver {
                                d.max_ver = version;
                            }
                        })
                        .or_insert_with(|| DroppedByKey {
                            dk,
                            owner,
                            agent_id,
                            capture_key,
                            access: canonical_access,
                            max_ver: version,
                        });
                    return Ok(());
                }

                self.max_ver_by_record
                    .entry(id.clone())
                    .and_modify(|entry| {
                        if version > entry.latest_version {
                            entry.latest_version = version;
                        }
                        if recorded_at > entry.at {
                            entry.at = recorded_at;
                        }
                    })
                    .or_insert_with(|| EraseTargetEntry {
                        owner: owner.clone(),
                        latest_version: version,
                        at: recorded_at,
                        access: canonical_access.clone(),
                        capture_key: capture_key.clone(),
                        agent_id: agent_id.clone(),
                    });

                if !self.inserted_records.contains_key(&id) {
                    let archived_rec_mirror_blob = sealed
                        .get("recordMirror")
                        .map(|b| base64url_decode(b))
                        .transpose()?;
                    let agent_obj: Option<Actor> = obj
                        .get("agent")
                        .filter(|v| !v.is_null())
                        .map(|v| serde_json::from_value(v.clone()))
                        .transpose()
                        .map_err(|e| StoreError::invalid(format!("memory agent: {e}")))?;
                    let flag_names: Vec<String> = obj
                        .get("flags")
                        .cloned()
                        .map(serde_json::from_value)
                        .transpose()
                        .map_err(|e| StoreError::invalid(format!("memory flags: {e}")))?
                        .unwrap_or_default();
                    let flags_parsed: Vec<MemoryFlag> = flag_names
                        .iter()
                        .map(|n| {
                            MemoryFlag::parse(n)
                                .ok_or_else(|| StoreError::invalid(format!("unknown flag `{n}`")))
                        })
                        .collect::<Result<_, _>>()?;
                    let flags_mask = encode_memory_flags(&flags_parsed);
                    let flagged = obj
                        .get("flagged")
                        .and_then(Value::as_bool)
                        .unwrap_or(!flags_parsed.is_empty());
                    let supersedes: Vec<String> = obj
                        .get("supersedes")
                        .cloned()
                        .map(serde_json::from_value)
                        .transpose()
                        .map_err(|e| StoreError::invalid(format!("memory supersedes: {e}")))?
                        .unwrap_or_default();
                    let observations: Vec<StoredObservation> = obj
                        .get("observations")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .map(|o| StoredObservation {
                                    session: o
                                        .get("session")
                                        .and_then(Value::as_str)
                                        .map(str::to_owned),
                                    at: o.get("at").and_then(Value::as_i64).unwrap_or(0),
                                })
                                .collect()
                        })
                        .unwrap_or_default();

                    let (key_epoch, wrapped_bytes, keyfile_store_id, rk_opt, preserve_wrapped) =
                        if let Some(rk) = provided_keys.get(&id) {
                            (cur_ep, None, None, Some(rk.clone()), false)
                        } else if let Some(early_desc) = self.early_keys.remove(&id) {
                            match early_desc {
                                ArchiveMemoryKey::Wrapped { epoch, wrapped } => {
                                    let wk = base64url_decode(&wrapped)?;
                                    if wk.len() != WRAPPED_KEY_LEN || wk[0] != 0x01 {
                                        return Err(StoreError::SealInvalid { id });
                                    }
                                    if let Some((ek_src, lk_src)) = keys.get(&epoch) {
                                        let r_lookup = lookup_value(
                                            lk_src,
                                            LookupDomain::MemoryRecord,
                                            id.as_bytes(),
                                        );
                                        match unwrap_data_key(
                                            ek_src,
                                            space_id,
                                            epoch,
                                            "memory_keys",
                                            &r_lookup,
                                            &wk,
                                        ) {
                                            Ok(rk) => {
                                                self.matched_epochs.insert(epoch);
                                                let is_live = head.live_epochs.contains(&epoch);
                                                (epoch, Some(wk), None, Some(rk), is_live)
                                            }
                                            Err(_) => {
                                                self.failed_present_epochs
                                                    .push((id.clone(), epoch));
                                                (epoch, Some(wk), None, None, false)
                                            }
                                        }
                                    } else {
                                        (epoch, Some(wk), None, None, false)
                                    }
                                }
                                ArchiveMemoryKey::Keyfile { store_id } => {
                                    (cur_ep, None, Some(store_id), None, false)
                                }
                            }
                        } else {
                            // Normal canonical order: `MemoryKey` arrives after `Memory`.
                            self.pending_for_key
                                .insert(id.clone(), canonical_access.clone());
                            (cur_ep, None, None, None, false)
                        };

                    let extra = MemoryRecordExtra {
                        agent: agent_obj.clone(),
                        supersedes,
                        observations,
                    };
                    let mut extra_val = serde_json::to_value(&extra)
                        .map_err(|e| StoreError::Corrupt(format!("record extra json: {e}")))?;

                    let mut rec_mirror = MemoryRecordMirror {
                        record_id: id.clone(),
                        class,
                        owner: owner.clone(),
                        project: opt_str("project"),
                        agent_id: agent_id.clone(),
                        agent: canonical_actor_string(agent_obj.as_ref())?,
                        session: opt_str("session"),
                        capture_key,
                        content_hash: None,
                        tags: Vec::new(),
                        flags: flags_mask,
                        flagged,
                        expires_at: expires,
                        created_rev,
                        stored_bytes: orig_stored_bytes,
                        sensitivity,
                        aad_version: aad_v,
                        access: canonical_access.clone(),
                        meta: Some(extra_val.clone()),
                    };

                    if let Some(rk) = &rk_opt {
                        let (target_ep, ek_row, lk_row) = if preserve_wrapped {
                            let (e, l) = lookup_epoch(keys, key_epoch)?;
                            (key_epoch, e, l)
                        } else {
                            (cur_ep, ek_cur, lk_cur)
                        };
                        upsert_partition(
                            tx,
                            s,
                            space_id,
                            target_ep,
                            ek_row,
                            lk_row,
                            &canonical_access,
                        )
                        .await?;

                        let key_lookup =
                            lookup_value(lk_row, LookupDomain::MemoryRecord, id.as_bytes());
                        let wk = if preserve_wrapped {
                            wrapped_bytes.ok_or_else(|| {
                                StoreError::Corrupt(
                                    "wrapped bytes missing for unwrapped memory key".to_owned(),
                                )
                            })?
                        } else {
                            wrap_data_key(
                                ek_row,
                                space_id,
                                target_ep,
                                "memory_keys",
                                &key_lookup,
                                rk,
                            )?
                        };
                        let key_pid = partition_id_lookup(lk_row, &canonical_access);
                        let key_acc = access_lookups(lk_row, &canonical_access);
                        let key_mirror = MemoryKeyMirror {
                            record_id: id.clone(),
                            access: canonical_access.clone(),
                        };
                        let (key_sm, _) =
                            seal_mirror(rk, space_id, "memory_keys", AAD_VERSION_V2, &key_mirror)?;
                        let ep_i64 = epoch_to_i64(target_ep)?;
                        tx.execute(
                            &format!(
                                "INSERT INTO {s}.memory_keys \
                                 (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
                                 VALUES ($1,$2,$3,$4,$5,$6)"
                            ),
                            &[&key_lookup, &key_pid, &ep_i64, &key_acc, &wk, &key_sm],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                        let (final_rec_mirror, final_sm_blob, body_plain) =
                            if aad_v == AAD_VERSION_V2 {
                                let arch_sm = archived_rec_mirror_blob
                                    .ok_or_else(|| StoreError::SealInvalid { id: id.clone() })?;
                                let (opened_m, sha) = open_mirror::<MemoryRecordMirror>(
                                    rk,
                                    space_id,
                                    "memory_records",
                                    AAD_VERSION_V2,
                                    &arch_sm,
                                )?;
                                verify_archived_record_mirror(&id, &opened_m, &rec_mirror)?;
                                let plain = open_memory_part(
                                    rk,
                                    &MemoryAad {
                                        aad_version: AAD_VERSION_V2,
                                        space_id,
                                        record_id: &id,
                                        owner: &owner,
                                        part: MemorySealPart::Body,
                                        mirror_sha256: Some(&sha),
                                    },
                                    &body_blob,
                                )
                                .map_err(|_| StoreError::SealInvalid { id: id.clone() })?;
                                (opened_m, Some(arch_sm), plain)
                            } else {
                                let plain = open_memory_part(
                                    rk,
                                    &MemoryAad {
                                        aad_version: AAD_VERSION_V1,
                                        space_id,
                                        record_id: &id,
                                        owner: &owner,
                                        part: MemorySealPart::Body,
                                        mirror_sha256: None,
                                    },
                                    &body_blob,
                                )
                                .map_err(|_| StoreError::SealInvalid { id: id.clone() })?;
                                (rec_mirror.clone(), None, plain)
                            };

                        let parsed = super::codec::parse_body_plain(&id, &body_plain)?;
                        let mut effective_mirror = final_rec_mirror;
                        let stored_body_blob = if aad_v == AAD_VERSION_V1 {
                            effective_mirror.content_hash =
                                Some(parsed.content_hash.as_str().to_owned());
                            effective_mirror.tags = canonical_access_tokens(&parsed.tags);
                            let wrapped = wrap_v1_blob_keyed(
                                rk,
                                space_id,
                                "memory_records",
                                &id,
                                0,
                                &body_blob,
                            )?;
                            let bucketed = i64::try_from(wrapped.len()).map_err(|_| {
                                StoreError::TooLarge("stored_bytes overflow".to_owned())
                            })?;
                            if let Some(obj_map) = effective_mirror
                                .meta
                                .as_mut()
                                .and_then(Value::as_object_mut)
                            {
                                obj_map.insert(
                                    "_archivedStoredBytes".to_owned(),
                                    Value::from(orig_stored_bytes),
                                );
                            }
                            effective_mirror.stored_bytes = bucketed;
                            wrapped
                        } else {
                            body_blob
                        };
                        let cols =
                            tokenize_body_columns(&parsed.subject, &parsed.tags, &parsed.text);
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
                        if let Some(exact_sm) = final_sm_blob {
                            sealed_rec.sealed_mirror = exact_sm;
                        }
                        insert_sealed_memory_record(tx, s, &sealed_rec).await?;

                        self.inserted_records.insert(
                            id.clone(),
                            InsertedRecordState {
                                row_ep: target_ep,
                                rk: Some(rk.clone()),
                                tok_counts,
                                cols: Some(cols),
                                access: canonical_access.clone(),
                            },
                        );
                    } else {
                        let stored_body_blob = if aad_v == AAD_VERSION_V1 {
                            let wrapped = wrap_v1_blob_pending(
                                ek_cur,
                                space_id,
                                cur_ep,
                                "memory_records",
                                &id,
                                0,
                                &body_blob,
                            )?;
                            let bucketed = i64::try_from(wrapped.len()).map_err(|_| {
                                StoreError::TooLarge("stored_bytes overflow".to_owned())
                            })?;
                            if let Some(obj_map) = extra_val.as_object_mut() {
                                obj_map.insert(
                                    "_archivedStoredBytes".to_owned(),
                                    Value::from(orig_stored_bytes),
                                );
                            }
                            rec_mirror.stored_bytes = bucketed;
                            wrapped
                        } else {
                            body_blob
                        };
                        if let Some(obj_map) = extra_val.as_object_mut() {
                            if let Some(arch_b64) = sealed.get("recordMirror") {
                                obj_map.insert(
                                    "_archivedRecordMirror".to_owned(),
                                    Value::String(arch_b64.clone()),
                                );
                            }
                            if let Some(store_id) = keyfile_store_id {
                                obj_map.insert(
                                    "_archivedKeyfileStoreId".to_owned(),
                                    Value::String(store_id),
                                );
                            }
                            if let Some(dig) = source_archive_digest {
                                obj_map.insert(
                                    "_pendingArchiveDigest".to_owned(),
                                    Value::String(dig.to_owned()),
                                );
                            }
                            rec_mirror.meta = Some(extra_val);
                        }
                        upsert_partition(
                            tx,
                            s,
                            space_id,
                            cur_ep,
                            ek_cur,
                            lk_cur,
                            &canonical_access,
                        )
                        .await?;
                        let rec_lookup_cur =
                            lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
                        let pid_cur = partition_id_lookup(lk_cur, &canonical_access);
                        let acc_cur = access_lookups(lk_cur, &canonical_access);
                        let cur_i64 = epoch_to_i64(cur_ep)?;

                        if let Some(wk) = wrapped_bytes {
                            let pending_key = PendingKeyMirror {
                                record_id: id.clone(),
                                access: canonical_access.clone(),
                                source_epoch: key_epoch,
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
                                &[&rec_lookup_cur, &pid_cur, &cur_i64, &acc_cur, &wk, &key_sm],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        }

                        let (rec_sm, _) = seal_pending_mirror(
                            ek_cur,
                            space_id,
                            cur_ep,
                            "memory_records",
                            aad_v,
                            &rec_mirror,
                        )?;
                        let pk_cur = rec_mirror.partition_key(lk_cur);
                        let owner_l = lookup_value(lk_cur, LookupDomain::Owner, owner.as_bytes());
                        let proj_l = rec_mirror.project.as_deref().map(|v| {
                            partition_lookup_value(
                                &pk_cur,
                                LookupDomain::MemoryScopeProject,
                                v.as_bytes(),
                            )
                        });
                        let aid_l = rec_mirror.agent_id.as_deref().map(|v| {
                            partition_lookup_value(
                                &pk_cur,
                                LookupDomain::MemoryScopeAgentId,
                                v.as_bytes(),
                            )
                        });
                        let ag_l = rec_mirror.agent.as_deref().map(|v| {
                            partition_lookup_value(
                                &pk_cur,
                                LookupDomain::MemoryScopeAgent,
                                v.as_bytes(),
                            )
                        });
                        let sess_l = rec_mirror.session.as_deref().map(|v| {
                            partition_lookup_value(
                                &pk_cur,
                                LookupDomain::MemoryScopeSession,
                                v.as_bytes(),
                            )
                        });
                        let cap_l = rec_mirror.capture_key.as_deref().map(|v| {
                            partition_lookup_value(
                                &pk_cur,
                                LookupDomain::MemoryScopeCaptureKey,
                                v.as_bytes(),
                            )
                        });
                        let empty_tags: Vec<Vec<u8>> = Vec::new();
                        let none_hash: Option<Vec<u8>> = None;
                        tx.execute(
                            &format!(
                                "INSERT INTO {s}.memory_records \
                                 (record_lookup, partition_id, epoch, class, owner_lookup, \
                                  project_lookup, agent_id_lookup, agent_lookup, session_lookup, \
                                  capture_key_lookup, content_hash_lookup, tags, flags, flagged, \
                                  expires_at, created_rev, stored_bytes, sensitivity, aad_version, \
                                  access, sealed_record, sealed_mirror) \
                                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)"
                            ),
                            &[
                                &rec_lookup_cur,
                                &pid_cur,
                                &cur_i64,
                                &rec_mirror.class,
                                &owner_l,
                                &proj_l,
                                &aid_l,
                                &ag_l,
                                &sess_l,
                                &cap_l,
                                &none_hash,
                                &empty_tags,
                                &rec_mirror.flags,
                                &rec_mirror.flagged,
                                &rec_mirror.expires_at,
                                &rec_mirror.created_rev,
                                &rec_mirror.stored_bytes,
                                &rec_mirror.sensitivity,
                                &rec_mirror.aad_version,
                                &acc_cur,
                                &stored_body_blob,
                                &rec_sm,
                            ],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                        self.inserted_records.insert(
                            id.clone(),
                            InsertedRecordState {
                                row_ep: cur_ep,
                                rk: None,
                                tok_counts: [0, 0, 0],
                                cols: None,
                                access: canonical_access.clone(),
                            },
                        );
                    }
                }

                let state_entry = self.inserted_records.get(&id).ok_or_else(|| {
                    StoreError::Corrupt(format!("missing inserted record state for `{id}`"))
                })?;
                if state_entry.access != canonical_access {
                    return Err(StoreError::SealInvalid { id });
                }
                let row_ep = state_entry.row_ep;
                let tok_counts = state_entry.tok_counts;

                let env: Envelope =
                    serde_json::from_value(obj.get("envelope").cloned().ok_or_else(|| {
                        StoreError::invalid("memory metadata missing `envelope`")
                    })?)
                    .map_err(|e| StoreError::invalid(format!("memory envelope: {e}")))?;
                let ver_blob = sealed
                    .get("version")
                    .map(|b| base64url_decode(b))
                    .transpose()?
                    .unwrap_or_default();
                if aad_v >= AAD_VERSION_V2 && ver_blob.is_empty() {
                    return Err(StoreError::SealInvalid { id });
                }
                let archived_ver_mirror_blob = sealed
                    .get("versionMirror")
                    .map(|b| base64url_decode(b))
                    .transpose()?;
                let ver_extra = MemoryVersionExtra {
                    envelope: env,
                    inv_by: opt_str("invBy"),
                    inv_reason: opt_str("invReason"),
                    superseded_by: opt_str("supersededBy"),
                };
                let mut ver_extra_val = serde_json::to_value(&ver_extra)
                    .map_err(|e| StoreError::Corrupt(format!("ver extra json: {e}")))?;
                if aad_v == AAD_VERSION_V1
                    && let Some(obj_map) = ver_extra_val.as_object_mut()
                {
                    obj_map.insert("_v1Envelope".to_owned(), Value::Bool(true));
                }
                let mut ver_mirror = MemoryVersionMirror {
                    record_id: id.clone(),
                    record_version: i64::from(version),
                    valid_from,
                    valid_until: opt_i64("validUntil"),
                    recorded_at,
                    recorded_until: opt_i64("recordedUntil"),
                    authority,
                    inv_at: opt_i64("invAt"),
                    subject_tokens: tok_counts[0],
                    tags_tokens: tok_counts[1],
                    text_tokens: tok_counts[2],
                    aad_version: aad_v,
                    access: canonical_access.clone(),
                    meta: Some(ver_extra_val.clone()),
                };

                if let Some(rk) = &state_entry.rk {
                    let (_, lk_row) = lookup_epoch(keys, row_ep)?;
                    let (effective_vm, exact_vsm, ver_sha) = if aad_v == AAD_VERSION_V2 {
                        let arch_vsm = archived_ver_mirror_blob
                            .ok_or_else(|| StoreError::SealInvalid { id: id.clone() })?;
                        let (opened_vm, sha) = open_mirror::<MemoryVersionMirror>(
                            rk,
                            space_id,
                            "memory_versions",
                            AAD_VERSION_V2,
                            &arch_vsm,
                        )?;
                        verify_archived_version_mirror(&id, &opened_vm, &ver_mirror)?;
                        (opened_vm, Some(arch_vsm), Some(sha))
                    } else {
                        (ver_mirror, None, None)
                    };

                    if effective_vm.aad_version >= AAD_VERSION_V2 && ver_blob.is_empty() {
                        return Err(StoreError::SealInvalid { id });
                    }
                    let ver_plain_opt = if ver_blob.is_empty() {
                        None
                    } else {
                        let plain = open_memory_part(
                            rk,
                            &MemoryAad {
                                aad_version: effective_vm.aad_version,
                                space_id,
                                record_id: &effective_vm.record_id,
                                owner: &owner,
                                part: MemorySealPart::Version(version),
                                mirror_sha256: ver_sha.as_ref(),
                            },
                            &ver_blob,
                        )
                        .map_err(|_| StoreError::SealInvalid { id: id.clone() })?;
                        Some(plain)
                    };
                    let effective_ver_extra: MemoryVersionExtra = effective_vm
                        .meta
                        .as_ref()
                        .ok_or_else(|| StoreError::SealInvalid { id: id.clone() })
                        .and_then(|v| {
                            serde_json::from_value(v.clone())
                                .map_err(|_| StoreError::SealInvalid { id: id.clone() })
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
                            &id,
                            u64::from(version),
                            &ver_blob,
                        )?
                    } else {
                        ver_blob
                    };

                    let mut sealed_ver = seal_memory_version_row(
                        space_id,
                        row_ep,
                        lk_row,
                        rk,
                        &owner,
                        &effective_vm,
                        None,
                        Some(stored_ver_blob),
                    )?;
                    if let Some(vsm) = exact_vsm {
                        sealed_ver.sealed_mirror = vsm;
                    }
                    insert_sealed_memory_version(tx, s, &sealed_ver).await?;

                    if let Some(cols) = &state_entry.cols {
                        let pk = derive_partition_lookup_key(lk_row, &canonical_access);
                        insert_memory_terms_for_columns(
                            tx,
                            s,
                            &sealed_ver.record_lookup,
                            i64::from(version),
                            &sealed_ver.partition_id,
                            sealed_ver.epoch_i64,
                            &sealed_ver.access,
                            &pk,
                            cols,
                        )
                        .await?;
                    }
                } else {
                    if let Some(arch_b64) = sealed.get("versionMirror")
                        && let Some(obj_map) = ver_extra_val.as_object_mut()
                    {
                        obj_map.insert(
                            "_archivedVersionMirror".to_owned(),
                            Value::String(arch_b64.clone()),
                        );
                        ver_mirror.meta = Some(ver_extra_val);
                    }
                    let rec_lookup_cur =
                        lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
                    let pid_cur = partition_id_lookup(lk_cur, &canonical_access);
                    let acc_cur = access_lookups(lk_cur, &canonical_access);
                    let cur_i64 = epoch_to_i64(cur_ep)?;
                    let stored_ver_blob = if aad_v == AAD_VERSION_V1 {
                        wrap_v1_blob_pending(
                            ek_cur,
                            space_id,
                            cur_ep,
                            "memory_versions",
                            &id,
                            u64::from(version),
                            &ver_blob,
                        )?
                    } else {
                        ver_blob
                    };
                    let (ver_sm, _) = seal_pending_mirror(
                        ek_cur,
                        space_id,
                        cur_ep,
                        "memory_versions",
                        aad_v,
                        &ver_mirror,
                    )?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.memory_versions \
                             (record_lookup, record_version, partition_id, epoch, valid_from, \
                              valid_until, recorded_at, recorded_until, authority, inv_at, \
                              subject_tokens, tags_tokens, text_tokens, aad_version, access, \
                              sealed_version, sealed_mirror) \
                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)"
                        ),
                        &[
                            &rec_lookup_cur,
                            &ver_mirror.record_version,
                            &pid_cur,
                            &cur_i64,
                            &ver_mirror.valid_from,
                            &ver_mirror.valid_until,
                            &ver_mirror.recorded_at,
                            &ver_mirror.recorded_until,
                            &ver_mirror.authority,
                            &ver_mirror.inv_at,
                            &ver_mirror.subject_tokens,
                            &ver_mirror.tags_tokens,
                            &ver_mirror.text_tokens,
                            &ver_mirror.aad_version,
                            &acc_cur,
                            &stored_ver_blob,
                            &ver_sm,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }
            }
            MemoryArchiveState::Tombstone | MemoryArchiveState::Destroyed => {
                if self.live_ids.contains(&id) {
                    return Err(StoreError::invalid(format!(
                        "archive names memory record `{id}` as both live and tombstone"
                    )));
                }
                if !self.tombstone_ids.insert(id.clone()) {
                    return Err(StoreError::invalid(format!(
                        "archive names memory tombstone `{id}` twice"
                    )));
                }
                let obj = metadata.as_object();
                let erased_at = obj
                    .and_then(|o| o.get("erasedAt"))
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                let trace_id = obj
                    .and_then(|o| o.get("traceId"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let kind_str = obj
                    .and_then(|o| o.get("tombstoneKind"))
                    .and_then(Value::as_str)
                    .unwrap_or("forget");
                let marker_kind = match kind_str {
                    "erase" => MARKER_TOMBSTONE_ERASE,
                    "forget-recovered" => MARKER_TOMBSTONE_RECOVERED,
                    _ => MARKER_TOMBSTONE_FORGET,
                };
                let sealed_m = seal_marker_row(
                    space_id,
                    cur_ep,
                    ek_cur,
                    lk_cur,
                    &id,
                    marker_kind,
                    erased_at,
                    trace_id,
                    &MemoryMarkerPayload::Tombstone {
                        tombstone_kind: kind_str.to_owned(),
                    },
                )?;
                insert_sealed_marker(tx, s, &sealed_m).await?;
                self.tombstones.push(id);
                self.latest_tomb_at = self.latest_tomb_at.max(erased_at);
            }
        }
        Ok(())
    }
}
