//! Streaming memory archive v1 validation and transactional import for `umbel-store-postgres`
//! (phase 6 specification, sections 4.9 and 6.2; D82, D143).
//!
//! Processes `Memory`, `MemoryKey`, `MemoryChange`, `MemoryErasure` and `MemoryReceipt` items
//! directly into an open write transaction without buffering `Vec<ArchiveItem>` payloads in
//! memory: records whose key is already available (`provided_keys` or an earlier `MemoryKey`)
//! are verified and indexed immediately, while records arriving before their `MemoryKey` in
//! canonical archive order are staged as pending rows and bound in place as soon as their
//! `MemoryKey` arrives. A record still pending at `finish()` (no supplied key, a missing epoch)
//! refuses the whole import before commit (#4539 row 26, D251).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::archive::{
    ArchiveMemoryKey, KeySupply, MemoryArchiveState, MemoryKeyCoverage, base64url_decode,
};
use umbel_store::memory::MemoryFlag;
use umbel_store::{AccessSet, Actor, Rev, StoreError};

use crate::archive_keys::DestroyedMemoryKey;
use crate::error::map_pg_error;
use crate::mirrors::{MemoryKeyMirror, MemoryRecordMirror, MemoryVersionMirror};
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, MemoryAad,
    MemorySealPart, access_lookups, canonical_access_tokens, lookup_value, open_memory_part,
    open_mirror, partition_id_lookup, seal_mirror, unwrap_data_key, wrap_data_key,
};
use crate::space::{EpochKeyMap, parse_rfc3339_ms};
use crate::tx::HeadRow;

use super::archive::{
    attach_keyfile_store_id_in_tx, bind_one_staged_memory_record_in_tx,
    insert_pending_key_row_in_tx, insert_pending_memory_record_in_tx,
    insert_pending_memory_version_in_tx, load_live_record_key_and_cols_in_tx,
    verify_archived_record_mirror, verify_archived_version_mirror,
};
use super::archive_copies::RecordCopy;
use super::codec::{
    MARKER_CAPTURE_ERASURE, MARKER_IDEMPOTENCY, MARKER_TOMBSTONE_ERASE, MARKER_TOMBSTONE_FORGET,
    MARKER_TOMBSTONE_RECOVERED, MemoryChangePayload, MemoryMarkerPayload, MemoryRecordExtra,
    MemoryVersionExtra, StoredObservation, bucketed_content_size, canonical_actor_string,
    encode_memory_flags, epoch_to_i64, idempotency_marker_id, lookup_epoch, merge_version_sealed,
    parse_change_kind, seal_marker_row, seal_memory_change_row, seal_memory_record_row,
    seal_memory_version_row, tokenize_body_columns, upsert_erase_target_marker, wrap_v1_blob_keyed,
    wrap_v1_blob_pending,
};
use super::erase::append_outbox_notices;
use super::write::{
    insert_memory_terms_for_columns, insert_sealed_marker, insert_sealed_memory_change,
    insert_sealed_memory_record, insert_sealed_memory_version, update_memory_rev, upsert_partition,
};

/// Expected wrapped DataKey length: 1-byte version (`0x01`) + 24-byte nonce + 32-byte key + 16-byte tag.
const WRAPPED_KEY_LEN: usize = 1 + 24 + 32 + 16;

struct InsertedRecordState {
    row_ep: u64,
    bound: bool,
    tok_counts: [i32; 3],
    access: Vec<String>,
    /// [`RecordCopy::digest`] of the first version's copy, the one stored (#5424).
    first_copy: [u8; 32],
}

struct EraseTargetEntry {
    owner: String,
    latest_version: u32,
    at: i64,
    access: Vec<String>,
    capture_key: Option<String>,
    agent_id: Option<String>,
}

struct DroppedByKey {
    dk: DestroyedMemoryKey,
    owner: String,
    agent_id: Option<String>,
    capture_key: Option<String>,
    access: Vec<String>,
    max_ver: u32,
}

enum EarlyKey {
    Unwrapped {
        epoch: u64,
        wk: Vec<u8>,
        rk: DataKey,
    },
    PendingWrapped {
        epoch: u64,
        wk: Vec<u8>,
    },
    Keyfile(String),
}

struct DeferredMemoryChange {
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
}

/// Streaming transactional importer for all 5 memory archive item kinds.
pub(crate) struct StreamingMemoryImporter<'a> {
    s: &'a str,
    space_id: &'a str,
    head: &'a HeadRow,
    provided_keys: &'a HashMap<String, DataKey>,
    destroyed_keys: &'a HashMap<String, DestroyedMemoryKey>,
    source_archive_digest: Option<&'a str>,

    saw_any_memory_item: bool,
    max_created_rev: Rev,
    next_expected_mem_rev: Rev,
    out_of_order_mem_revs: BTreeSet<Rev>,
    mem_change_count: Rev,
    max_mem_change_rev: Rev,

    matched_epochs: HashSet<u64>,
    failed_present_epochs: Vec<(String, u64)>,
    early_keys: HashMap<String, EarlyKey>,
    rec_meta: HashMap<String, (String, Option<String>, Vec<String>)>,
    inserted_records: HashMap<String, InsertedRecordState>,
    /// Single-entry O(1) cache holding `(id, rk, tokenized_cols)` only for contiguous versions of
    /// the current live record; evicted immediately when another record id arrives so decrypted
    /// tokens and record keys are never retained across the corpus.
    last_live_cache: Option<(String, DataKey, [Vec<String>; 3])>,
    max_ver_by_record: HashMap<String, EraseTargetEntry>,
    dropped_by_key: BTreeMap<String, DroppedByKey>,
    tombstones: Vec<String>,
    latest_tomb_at: i64,
    deferred_mem_changes: Vec<DeferredMemoryChange>,
    /// Ids seen live and erased, so one id both live and erased is refused as the embedded
    /// importer refuses it (#4539 row 22).
    live_ids: HashSet<String>,
    erased_ids: HashSet<String>,
    /// Live records and their key descriptors, checked one to one at `finish()` (row 26).
    coverage: MemoryKeyCoverage,
    /// Stage records without key material as pending rows instead of refusing them (testkit's
    /// `import_allowing_pending` only).
    allow_pending: bool,
}

impl<'a> StreamingMemoryImporter<'a> {
    pub(crate) fn new(
        s: &'a str,
        space_id: &'a str,
        head: &'a HeadRow,
        provided_keys: &'a HashMap<String, DataKey>,
        destroyed_keys: &'a HashMap<String, DestroyedMemoryKey>,
        source_archive_digest: Option<&'a str>,
        allow_pending: bool,
    ) -> Self {
        Self {
            s,
            space_id,
            head,
            provided_keys,
            destroyed_keys,
            source_archive_digest,
            saw_any_memory_item: false,
            max_created_rev: 0,
            next_expected_mem_rev: 1,
            out_of_order_mem_revs: BTreeSet::new(),
            mem_change_count: 0,
            max_mem_change_rev: 0,
            matched_epochs: HashSet::new(),
            failed_present_epochs: Vec::new(),
            early_keys: HashMap::new(),
            rec_meta: HashMap::new(),
            inserted_records: HashMap::new(),
            last_live_cache: None,
            max_ver_by_record: HashMap::new(),
            dropped_by_key: BTreeMap::new(),
            tombstones: Vec::new(),
            latest_tomb_at: 0,
            deferred_mem_changes: Vec::new(),
            live_ids: HashSet::new(),
            erased_ids: HashSet::new(),
            coverage: MemoryKeyCoverage::new(),
            allow_pending,
        }
    }

    /// Validate and stream one [`ArchiveItem::Memory`] into `tx`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn push_memory(
        &mut self,
        tx: &Transaction<'_>,
        keys: &EpochKeyMap,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        id: String,
        version: u32,
        state: MemoryArchiveState,
        metadata: Value,
        sealed: BTreeMap<String, String>,
        aad: u32,
    ) -> Result<(), StoreError> {
        self.saw_any_memory_item = true;
        let (seen, other) = if state == MemoryArchiveState::Live {
            (&mut self.live_ids, &self.erased_ids)
        } else {
            (&mut self.erased_ids, &self.live_ids)
        };
        if other.contains(&id) {
            return Err(StoreError::invalid(
                "the archive holds a memory record both live and erased",
            ));
        }
        if !seen.contains(&id) {
            seen.insert(id.clone());
        }
        if state == MemoryArchiveState::Live {
            self.coverage.note_live(&id);
        }
        if aad != 1 && aad != 2 {
            return Err(StoreError::invalid(format!(
                "unsupported memory archive aad version {aad}"
            )));
        }
        let aad_v = i16::try_from(aad).unwrap_or(AAD_VERSION_V2);
        let cur_ep = self.head.current_epoch;

        match state {
            MemoryArchiveState::Live => {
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
                let expires_at = req_i64("expires")?;
                let created_rev = req_i64("createdRev")?;
                // Checked as soon as it is read, as on the embedded backend (#4700).
                let checked_created_rev =
                    umbel_store::archive::archived_memory_created_rev(created_rev, &id)?;
                self.max_created_rev = self.max_created_rev.max(checked_created_rev);
                let orig_stored_bytes = req_i64("storedBytes")?;
                let valid_from = req_i64("validFrom")?;
                let recorded_at = req_i64("recordedAt")?;

                let access_arr: Vec<String> = serde_json::from_value(
                    obj.get("access")
                        .cloned()
                        .ok_or_else(|| StoreError::invalid("memory metadata missing `access`"))?,
                )
                .map_err(|e| StoreError::invalid(format!("memory access: {e}")))?;
                let canonical_access =
                    canonical_access_tokens(AccessSet::new(access_arr)?.tokens());
                let env = umbel_store::archive::archived_memory_envelope(
                    obj.get("envelope")
                        .ok_or_else(|| StoreError::invalid("memory metadata missing `envelope`"))?,
                    &id,
                )?;
                let body_blob = umbel_store::archive::archived_memory_body(&sealed)?;
                for (k, v) in &sealed {
                    if k != "body" {
                        base64url_decode(v)?;
                    }
                }

                let agent_id = opt_str("agentId");
                let capture_key = opt_str("captureKey");
                self.rec_meta.insert(
                    id.clone(),
                    (owner.clone(), agent_id.clone(), canonical_access.clone()),
                );

                if let Some(&dk) = self.destroyed_keys.get(&id) {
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

                let archived_rec_mirror_blob = sealed
                    .get("recordMirror")
                    .map(|b| base64url_decode(b))
                    .transpose()?;
                let copy =
                    RecordCopy::new(aad_v, body_blob.clone(), archived_rec_mirror_blob.clone());
                let first_copy = copy.digest();
                if !self.inserted_records.contains_key(&id) {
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
                        if let Some(early) = self.early_keys.remove(&id) {
                            match early {
                                EarlyKey::Unwrapped { epoch, wk, rk } => {
                                    let is_live = self.head.live_epochs.contains(&epoch);
                                    (epoch, Some(wk), None, Some(rk), is_live)
                                }
                                EarlyKey::PendingWrapped { epoch, wk } => {
                                    (epoch, Some(wk), None, None, false)
                                }
                                EarlyKey::Keyfile(store_id) => {
                                    (cur_ep, None, Some(store_id), None, false)
                                }
                            }
                        } else if let Some(rk) = self.provided_keys.get(&id) {
                            (cur_ep, None, None, Some(rk.clone()), false)
                        } else {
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
                        agent_id,
                        agent: canonical_actor_string(agent_obj.as_ref())?,
                        session: opt_str("session"),
                        capture_key,
                        content_hash: None,
                        tags: Vec::new(),
                        flags: flags_mask,
                        flagged,
                        expires_at,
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
                            self.s,
                            self.space_id,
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
                                self.space_id,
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
                        let (key_sm, _) = seal_mirror(
                            rk,
                            self.space_id,
                            "memory_keys",
                            AAD_VERSION_V2,
                            &key_mirror,
                        )?;
                        let ep_i64 = epoch_to_i64(target_ep)?;
                        tx.execute(
                            &format!(
                                "INSERT INTO {s}.memory_keys \
                                 (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
                                 VALUES ($1,$2,$3,$4,$5,$6)",
                                s = self.s
                            ),
                            &[&key_lookup, &key_pid, &ep_i64, &key_acc, &wk, &key_sm],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                        let (final_rec_mirror, final_sm_blob, body_plain) =
                            if aad_v == AAD_VERSION_V2 {
                                let arch_sm = archived_rec_mirror_blob
                                    .ok_or_else(|| StoreError::SealInvalid { id: id.clone() })?;
                                // A mirror that does not open is the archive's damage (#4735).
                                let (opened_m, sha) = open_mirror::<MemoryRecordMirror>(
                                    rk,
                                    self.space_id,
                                    "memory_records",
                                    AAD_VERSION_V2,
                                    &arch_sm,
                                )
                                .map_err(|_| StoreError::SealInvalid { id: id.clone() })?;
                                verify_archived_record_mirror(&id, &opened_m, &rec_mirror)?;
                                let plain = open_memory_part(
                                    rk,
                                    &MemoryAad {
                                        aad_version: AAD_VERSION_V2,
                                        space_id: self.space_id,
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
                                        space_id: self.space_id,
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
                                self.space_id,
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
                            self.space_id,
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
                        insert_sealed_memory_record(tx, self.s, &sealed_rec).await?;

                        self.last_live_cache = Some((id.clone(), rk.clone(), cols));
                        self.inserted_records.insert(
                            id.clone(),
                            InsertedRecordState {
                                row_ep: target_ep,
                                bound: true,
                                tok_counts,
                                access: canonical_access.clone(),
                                first_copy,
                            },
                        );
                    } else {
                        let stored_body_blob = if aad_v == AAD_VERSION_V1 {
                            let wrapped = wrap_v1_blob_pending(
                                ek_cur,
                                self.space_id,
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
                            if let Some(dig) = self.source_archive_digest {
                                obj_map.insert(
                                    "_pendingArchiveDigest".to_owned(),
                                    Value::String(dig.to_owned()),
                                );
                            }
                            rec_mirror.meta = Some(extra_val);
                        }
                        upsert_partition(
                            tx,
                            self.s,
                            self.space_id,
                            cur_ep,
                            ek_cur,
                            lk_cur,
                            &canonical_access,
                        )
                        .await?;

                        if let Some(wk) = wrapped_bytes {
                            insert_pending_key_row_in_tx(
                                tx,
                                self.s,
                                self.space_id,
                                cur_ep,
                                ek_cur,
                                lk_cur,
                                &id,
                                &canonical_access,
                                key_epoch,
                                &wk,
                            )
                            .await?;
                        }

                        insert_pending_memory_record_in_tx(
                            tx,
                            self.s,
                            self.space_id,
                            cur_ep,
                            ek_cur,
                            lk_cur,
                            &id,
                            &owner,
                            &canonical_access,
                            &rec_mirror,
                            &stored_body_blob,
                        )
                        .await?;

                        self.last_live_cache = None;
                        self.inserted_records.insert(
                            id.clone(),
                            InsertedRecordState {
                                row_ep: cur_ep,
                                bound: false,
                                tok_counts: [0, 0, 0],
                                access: canonical_access.clone(),
                                first_copy,
                            },
                        );
                    }
                }

                let (row_ep, is_bound, tok_counts, later_copy) = {
                    let state_entry = self.inserted_records.get(&id).ok_or_else(|| {
                        StoreError::Corrupt(format!("missing inserted record state for `{id}`"))
                    })?;
                    if state_entry.access != canonical_access {
                        return Err(StoreError::SealInvalid { id });
                    }
                    (
                        state_entry.row_ep,
                        state_entry.bound,
                        state_entry.tok_counts,
                        (state_entry.first_copy != first_copy).then_some(copy),
                    )
                };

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

                if is_bound {
                    if !self
                        .last_live_cache
                        .as_ref()
                        .is_some_and(|(cached_id, _, _)| cached_id == &id)
                    {
                        let (rk, cols) = load_live_record_key_and_cols_in_tx(
                            tx,
                            self.s,
                            self.space_id,
                            keys,
                            row_ep,
                            &id,
                        )
                        .await?;
                        self.last_live_cache = Some((id.clone(), rk, cols));
                    }
                    let (_, rk, cols) = self.last_live_cache.as_ref().ok_or_else(|| {
                        StoreError::Corrupt(format!("missing cached record key for `{id}`"))
                    })?;
                    if let Some(copy) = &later_copy {
                        // Under the stored record's owner, whatever this version's metadata says.
                        let stored = self.max_ver_by_record.get(&id).map(|e| e.owner.as_str());
                        copy.authenticate(rk, self.space_id, &id, stored.unwrap_or(&owner))?;
                    }
                    let (_, lk_row) = lookup_epoch(keys, row_ep)?;
                    let (effective_vm, exact_vsm, ver_sha) = if aad_v == AAD_VERSION_V2 {
                        let arch_vsm = archived_ver_mirror_blob
                            .ok_or_else(|| StoreError::SealInvalid { id: id.clone() })?;
                        let (opened_vm, sha) = open_mirror::<MemoryVersionMirror>(
                            rk,
                            self.space_id,
                            "memory_versions",
                            AAD_VERSION_V2,
                            &arch_vsm,
                        )
                        .map_err(|_| StoreError::SealInvalid { id: id.clone() })?;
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
                                space_id: self.space_id,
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
                    // The copy the store keeps: at aad 2 the sealed mirror's, not the plaintext (#3855).
                    umbel_store::archive::check_archived_memory_envelope(
                        &effective_ver_extra.envelope,
                        &id,
                    )?;
                    merge_version_sealed(
                        &effective_vm.record_id,
                        &effective_ver_extra,
                        &effective_vm,
                        ver_plain_opt.as_deref(),
                    )?;

                    let stored_ver_blob = if effective_vm.aad_version == AAD_VERSION_V1 {
                        wrap_v1_blob_keyed(
                            rk,
                            self.space_id,
                            "memory_versions",
                            &id,
                            u64::from(version),
                            &ver_blob,
                        )?
                    } else {
                        ver_blob
                    };

                    let mut sealed_ver = seal_memory_version_row(
                        self.space_id,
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
                    insert_sealed_memory_version(tx, self.s, &sealed_ver).await?;

                    let pk = crate::seal::derive_partition_lookup_key(lk_row, &canonical_access);
                    insert_memory_terms_for_columns(
                        tx,
                        self.s,
                        &sealed_ver.record_lookup,
                        i64::from(version),
                        &sealed_ver.partition_id,
                        sealed_ver.epoch_i64,
                        &sealed_ver.access,
                        &pk,
                        cols,
                    )
                    .await?;
                } else {
                    if let Some(obj_map) = ver_extra_val.as_object_mut() {
                        if let Some(arch_b64) = sealed.get("versionMirror") {
                            obj_map.insert(
                                "_archivedVersionMirror".to_owned(),
                                Value::String(arch_b64.clone()),
                            );
                        }
                        // Opened as the key binds the record.
                        if let Some(copy) = &later_copy {
                            copy.stage(obj_map);
                        }
                        ver_mirror.meta = Some(ver_extra_val);
                    }
                    insert_pending_memory_version_in_tx(
                        tx,
                        self.s,
                        self.space_id,
                        cur_ep,
                        ek_cur,
                        lk_cur,
                        &id,
                        version,
                        &canonical_access,
                        &ver_mirror,
                        ver_blob,
                    )
                    .await?;
                }
            }
            MemoryArchiveState::Tombstone | MemoryArchiveState::Destroyed => {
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
                    self.space_id,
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
                insert_sealed_marker(tx, self.s, &sealed_m).await?;
                self.tombstones.push(id);
                self.latest_tomb_at = self.latest_tomb_at.max(erased_at);
            }
        }
        Ok(())
    }

    /// Validate and apply one [`ArchiveItem::MemoryKey`] into `tx`.
    ///
    /// When the corresponding `Memory` record was already staged as pending in `tx`, a wrappable
    /// key binds that record and its versions in place immediately (preserving exact wrapped bytes
    /// on live epochs and indexing `memory_terms`).
    pub(crate) async fn push_memory_key(
        &mut self,
        tx: &Transaction<'_>,
        keys: &EpochKeyMap,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        id: String,
        key: ArchiveMemoryKey,
    ) -> Result<(), StoreError> {
        self.saw_any_memory_item = true;
        self.coverage.note_key(&id, &key)?;
        let cur_ep = self.head.current_epoch;

        match key {
            ArchiveMemoryKey::Wrapped { epoch, wrapped } => {
                let wk = base64url_decode(&wrapped)?;
                if wk.is_empty() {
                    return Err(StoreError::invalid("wrapped memory key must be non-empty"));
                }
                if wk.len() != WRAPPED_KEY_LEN || wk[0] != 0x01 {
                    return Err(StoreError::SealInvalid { id });
                }
                if self.destroyed_keys.contains_key(&id) || self.provided_keys.contains_key(&id) {
                    return Ok(());
                }

                if let Some((ek_src, lk_src)) = keys.get(&epoch) {
                    let r_lookup = lookup_value(lk_src, LookupDomain::MemoryRecord, id.as_bytes());
                    match unwrap_data_key(
                        ek_src,
                        self.space_id,
                        epoch,
                        "memory_keys",
                        &r_lookup,
                        &wk,
                    ) {
                        Ok(rk) => {
                            self.matched_epochs.insert(epoch);
                            if let Some(existing) = self.inserted_records.get(&id) {
                                if !existing.bound {
                                    let canonical_access = existing.access.clone();
                                    let preserve_wrapped = self.head.live_epochs.contains(&epoch);
                                    let (target_ep, ek_row, lk_row) = if preserve_wrapped {
                                        (epoch, ek_src, lk_src)
                                    } else {
                                        (cur_ep, ek_cur, lk_cur)
                                    };
                                    let old_lookup = lookup_value(
                                        lk_cur,
                                        LookupDomain::MemoryRecord,
                                        id.as_bytes(),
                                    );
                                    let bound = bind_one_staged_memory_record_in_tx(
                                        tx,
                                        self.s,
                                        self.space_id,
                                        cur_ep,
                                        ek_cur,
                                        &old_lookup,
                                        &id,
                                        &canonical_access,
                                        target_ep,
                                        ek_row,
                                        lk_row,
                                        &rk,
                                        preserve_wrapped.then_some(wk.as_slice()),
                                        true,
                                    )
                                    .await?;
                                    if let Some(tok_counts) = bound
                                        && let Some(entry) = self.inserted_records.get_mut(&id)
                                    {
                                        entry.row_ep = target_ep;
                                        entry.bound = true;
                                        entry.tok_counts = tok_counts;
                                    }
                                    // Drop `rk` and tokenized columns immediately; any late
                                    // out-of-order version re-opens from `tx` on demand.
                                    self.last_live_cache = None;
                                }
                            } else {
                                self.early_keys
                                    .insert(id, EarlyKey::Unwrapped { epoch, wk, rk });
                            }
                            return Ok(());
                        }
                        Err(_) => {
                            self.failed_present_epochs.push((id.clone(), epoch));
                        }
                    }
                }

                // Epoch absent/destroyed or unwrap failed against a non-matching keyring epoch:
                // keep the wrapped key pending (tamper detection re-checks `failed_present_epochs`
                // against `matched_epochs` at `finish()`).
                if let Some(existing) = self.inserted_records.get(&id) {
                    if !existing.bound {
                        let canonical_access = existing.access.clone();
                        insert_pending_key_row_in_tx(
                            tx,
                            self.s,
                            self.space_id,
                            cur_ep,
                            ek_cur,
                            lk_cur,
                            &id,
                            &canonical_access,
                            epoch,
                            &wk,
                        )
                        .await?;
                    }
                } else {
                    self.early_keys
                        .insert(id, EarlyKey::PendingWrapped { epoch, wk });
                }
            }
            ArchiveMemoryKey::Keyfile { store_id } => {
                if self.destroyed_keys.contains_key(&id) || self.provided_keys.contains_key(&id) {
                    return Ok(());
                }
                if let Some(existing) = self.inserted_records.get(&id) {
                    if !existing.bound {
                        attach_keyfile_store_id_in_tx(
                            tx,
                            self.s,
                            self.space_id,
                            cur_ep,
                            ek_cur,
                            lk_cur,
                            &id,
                            &store_id,
                        )
                        .await?;
                    }
                } else {
                    self.early_keys.insert(id, EarlyKey::Keyfile(store_id));
                }
            }
        }
        Ok(())
    }

    /// Validate and stream one [`ArchiveItem::MemoryChange`] into `tx`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn push_memory_change(
        &mut self,
        tx: &Transaction<'_>,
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
        self.saw_any_memory_item = true;
        if rev == 0 {
            return Err(StoreError::invalid(
                "memory change rev must be >= 1".to_owned(),
            ));
        }
        parse_change_kind(&change)?;
        if parse_rfc3339_ms(&at).is_none() {
            return Err(StoreError::invalid(format!(
                "invalid memory change timestamp `{at}`"
            )));
        }

        // O(1) density tracking in canonical ascending `rev` order.
        self.mem_change_count = self.mem_change_count.saturating_add(1);
        self.max_mem_change_rev = self.max_mem_change_rev.max(rev);
        if rev == self.next_expected_mem_rev {
            self.next_expected_mem_rev = self.next_expected_mem_rev.saturating_add(1);
            while self
                .out_of_order_mem_revs
                .remove(&self.next_expected_mem_rev)
            {
                self.next_expected_mem_rev = self.next_expected_mem_rev.saturating_add(1);
            }
        } else if rev > self.next_expected_mem_rev {
            self.out_of_order_mem_revs.insert(rev);
        }

        let needs_rec_meta = (owner.is_none()
            || access.as_deref().is_none_or(<[String]>::is_empty))
            && !self.rec_meta.contains_key(&id);
        let item = DeferredMemoryChange {
            rev,
            change,
            id,
            record_version,
            trace_id,
            at,
            access,
            owner,
            agent,
            bytes,
            principal,
        };
        if needs_rec_meta {
            self.deferred_mem_changes.push(item);
            return Ok(());
        }
        self.insert_memory_change(tx, ek_cur, lk_cur, &item).await
    }

    async fn insert_memory_change(
        &self,
        tx: &Transaction<'_>,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        item: &DeferredMemoryChange,
    ) -> Result<(), StoreError> {
        let cur_ep = self.head.current_epoch;
        let at_ms = parse_rfc3339_ms(&item.at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory change timestamp `{}`", item.at))
        })?;
        let kind = parse_change_kind(&item.change)?;
        let current = self.rec_meta.get(&item.id);
        let owner_str = item
            .owner
            .as_deref()
            .or_else(|| current.map(|(o, _, _)| o.as_str()))
            .unwrap_or("");
        let agent_str = if item.owner.is_some() {
            item.agent.clone()
        } else {
            current.and_then(|(_, a, _)| a.clone())
        };
        let fallback = vec!["space".to_owned()];
        let acc_tokens: &[String] = item
            .access
            .as_deref()
            .filter(|a| !a.is_empty())
            .or_else(|| current.map(|(_, _, t)| t.as_slice()))
            .unwrap_or(&fallback);
        let orig_bytes = item.bytes.unwrap_or(0);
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
            self.space_id,
            cur_ep,
            ek_cur,
            lk_cur,
            item.rev,
            kind,
            &item.id,
            item.record_version,
            owner_str,
            item.trace_id.clone(),
            at_ms,
            stored_change_bytes,
            acc_tokens,
            &MemoryChangePayload {
                agent: agent_str,
                principal: item.principal.clone(),
                archived_bytes,
            },
        )?;
        insert_sealed_memory_change(tx, self.s, &sealed_c).await
    }

    /// Validate and stream one [`ArchiveItem::MemoryErasure`] into `tx`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn push_memory_erasure(
        &mut self,
        tx: &Transaction<'_>,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        owner: String,
        key_prefix: String,
        erased_at: String,
        trace_id: Option<String>,
    ) -> Result<(), StoreError> {
        self.saw_any_memory_item = true;
        let at_ms = parse_rfc3339_ms(&erased_at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory erasure timestamp `{erased_at}`"))
        })?;
        let mid = super::codec::capture_erasure_marker_id(&owner, &key_prefix);
        let sealed_m = seal_marker_row(
            self.space_id,
            self.head.current_epoch,
            ek_cur,
            lk_cur,
            &mid,
            MARKER_CAPTURE_ERASURE,
            at_ms,
            trace_id,
            &MemoryMarkerPayload::CaptureErasure { owner, key_prefix },
        )?;
        insert_sealed_marker(tx, self.s, &sealed_m).await
    }

    /// Validate and stream one [`ArchiveItem::MemoryReceipt`] into `tx`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn push_memory_receipt(
        &mut self,
        tx: &Transaction<'_>,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        owner: String,
        authority: String,
        key: String,
        rev: Rev,
        at: String,
        receipt: String,
    ) -> Result<(), StoreError> {
        self.saw_any_memory_item = true;
        let at_ms = parse_rfc3339_ms(&at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory receipt timestamp `{at}`"))
        })?;
        let mid = idempotency_marker_id(&owner, &authority, &key);
        let sealed_m = seal_marker_row(
            self.space_id,
            self.head.current_epoch,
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
        insert_sealed_marker(tx, self.s, &sealed_m).await
    }

    /// Verify cross-item memory invariants, flush any deferred non-canonical changes, write
    /// blind-erasure target markers, apply D83 destroyed-key tombstones/changes, append outbox
    /// notices, and update `<schema>.head.memory_rev`.
    pub(crate) async fn finish(
        mut self,
        tx: &Transaction<'_>,
        keys: &EpochKeyMap,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
    ) -> Result<(), StoreError> {
        self.last_live_cache = None;
        if !self.saw_any_memory_item {
            return Ok(());
        }

        if !self.out_of_order_mem_revs.is_empty()
            || self.max_mem_change_rev != self.mem_change_count
        {
            return Err(StoreError::invalid(format!(
                "archive memory change log is not dense: missing rev {}",
                self.next_expected_mem_rev
            )));
        }
        if self.max_created_rev > self.mem_change_count {
            return Err(StoreError::invalid(format!(
                "archived memory createdRev ({}) exceeds memory change log head ({})",
                self.max_created_rev, self.mem_change_count
            )));
        }
        for (rec_id, epoch) in &self.failed_present_epochs {
            if self.matched_epochs.contains(epoch) {
                return Err(StoreError::SealInvalid { id: rec_id.clone() });
            }
        }
        // Fail closed (#4539 row 26, D251): every live record has one descriptor, and its key
        // was supplied or destroyed, so no record is left pending and unreadable.
        let covered = std::mem::take(&mut self.coverage).finish()?;
        if !self.allow_pending {
            covered.require_key_material(|id, _| {
                Ok(if self.dropped_by_key.contains_key(id) {
                    KeySupply::Destroyed
                } else if self.inserted_records.get(id).is_some_and(|r| r.bound) {
                    KeySupply::Live
                } else {
                    KeySupply::Absent
                })
            })?;
        }

        let deferred = std::mem::take(&mut self.deferred_mem_changes);
        for item in &deferred {
            self.insert_memory_change(tx, ek_cur, lk_cur, item).await?;
        }

        let cur_ep = self.head.current_epoch;
        for (rec_id, entry) in &self.max_ver_by_record {
            upsert_erase_target_marker(
                tx,
                self.s,
                self.space_id,
                keys,
                &self.head.live_epochs,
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
                    self.space_id,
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
                insert_sealed_marker(tx, self.s, &sealed_m).await?;
                self.tombstones.push(rec_id.clone());
                self.latest_tomb_at = self.latest_tomb_at.max(dropped.dk.at);
                if let Some(ck) = &dropped.capture_key {
                    let mid = super::codec::capture_erasure_marker_id(&dropped.owner, ck);
                    let sealed_ce = seal_marker_row(
                        self.space_id,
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
                    insert_sealed_marker(tx, self.s, &sealed_ce).await?;
                }
                umbel_store::memory::MemoryChangeKind::Erased
            } else {
                umbel_store::memory::MemoryChangeKind::Purged
            };
            let sealed_c = seal_memory_change_row(
                self.space_id,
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
            insert_sealed_memory_change(tx, self.s, &sealed_c).await?;
        }

        if !self.tombstones.is_empty() {
            append_outbox_notices(
                tx,
                self.s,
                self.space_id,
                cur_ep,
                keys,
                &self.tombstones,
                self.latest_tomb_at,
            )
            .await?;
        }

        let head_rev = next_change_rev.max(self.mem_change_count);
        update_memory_rev(tx, self.s, head_rev).await?;
        Ok(())
    }
}
