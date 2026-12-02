//! Streaming memory archive v1 validation and transactional import for `umbel-store-postgres`
//! (phase 6 specification, sections 4.9 and 6.2; D82, D143, #3702).
//!
//! Writes each `Memory`, `MemoryKey`, `MemoryChange`, `MemoryErasure`, and `MemoryReceipt` item
//! directly into the active PostgreSQL write transaction as batches arrive, without buffering
//! `Vec<ArchiveItem>` in RAM. In canonical archive order (`memory.jsonl` before
//! `memory-keys.jsonl`), live records without caller-supplied `provided_keys` are inserted into
//! PostgreSQL as pending rows and immediately bound in place when their `ArchiveItem::MemoryKey`
//! arrives in the same transaction.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_decode};
use umbel_store::memory::MemoryFlag;
use umbel_store::{AccessSet, Actor, Envelope, Rev, StoreError};

use crate::archive_keys::DestroyedMemoryKey;
use crate::error::map_pg_error;
use crate::mirrors::{MemoryRecordMirror, MemoryVersionMirror};
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey,
    canonical_access_tokens, lookup_value, unwrap_data_key,
};
use crate::space::{EpochKeyMap, parse_rev_i64, parse_rfc3339_ms};
use crate::tx::HeadRow;

use super::archive_import::{
    attach_keyfile_store_id_to_pending_record, bind_single_pending_record_in_tx,
    insert_live_memory_record_in_tx, insert_live_memory_version_in_tx,
    insert_pending_memory_key_row, insert_pending_memory_record_in_tx,
    insert_pending_memory_version_in_tx, load_live_record_cols_in_tx,
};
use super::codec::{
    MARKER_CAPTURE_ERASURE, MARKER_IDEMPOTENCY, MARKER_TOMBSTONE_ERASE, MARKER_TOMBSTONE_FORGET,
    MARKER_TOMBSTONE_RECOVERED, MemoryChangePayload, MemoryMarkerPayload, MemoryRecordExtra,
    MemoryVersionExtra, StoredObservation, bucketed_content_size, canonical_actor_string,
    encode_memory_flags, idempotency_marker_id, parse_change_kind, seal_marker_row,
    seal_memory_change_row, upsert_erase_target_marker,
};
use super::erase::append_outbox_notices;
use super::write::{insert_sealed_marker, insert_sealed_memory_change, update_memory_rev};

/// Expected wrapped DataKey length: 1-byte version (0x01) + 24-byte nonce + 32-byte key + 16-byte tag.
const WRAPPED_KEY_LEN: usize = 1 + 24 + 32 + 16;

struct InsertedRecordState {
    row_ep: u64,
    rk: Option<DataKey>,
    tok_counts: [i32; 3],
    access: Vec<String>,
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

enum EarlyMemoryKey {
    Unwrapped {
        epoch: u64,
        wrapped: Vec<u8>,
        rk: DataKey,
    },
    PendingWrapped {
        epoch: u64,
        wrapped: Vec<u8>,
    },
    Keyfile {
        store_id: String,
    },
}

struct DeferredMemoryChange {
    rev: Rev,
    kind: umbel_store::memory::MemoryChangeKind,
    id: String,
    record_version: u32,
    trace_id: Option<String>,
    at_ms: i64,
    stored_change_bytes: u64,
    archived_bytes: Option<i64>,
    principal: Option<String>,
    explicit_owner: Option<String>,
    explicit_agent: Option<String>,
    explicit_access: Option<Vec<String>>,
}

/// Streaming transactional importer for all PostgreSQL memory archive categories.
#[derive(Default)]
pub(crate) struct StreamingMemoryImporter {
    saw_any: bool,
    seen_mem: HashSet<(String, u32)>,
    seen_keys: HashSet<String>,
    seen_ch: HashSet<Rev>,
    max_created_rev: Rev,
    max_change_rev: Rev,
    seen_er: HashSet<(String, String)>,
    seen_rc: HashSet<(String, String, String)>,
    matched_epochs: HashSet<u64>,
    failed_present_epochs: Vec<(String, u64)>,
    rec_meta: HashMap<String, (String, Option<String>, Vec<String>)>,
    inserted_records: HashMap<String, InsertedRecordState>,
    /// Single-slot cache of the active live record's tokenized columns so canonical streams index
    /// multi-version records without retaining plaintext tokens for earlier records.
    last_cols: Option<(String, [Vec<String>; 3])>,
    pending_awaiting_key: HashSet<String>,
    early_keys: HashMap<String, EarlyMemoryKey>,
    max_ver_by_record: HashMap<String, EraseTargetEntry>,
    dropped_by_key: BTreeMap<String, DroppedByKey>,
    tombstones: Vec<String>,
    latest_tomb_at: i64,
    deferred_change_meta: Vec<DeferredMemoryChange>,
}

impl StreamingMemoryImporter {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Ingest one memory-category [`ArchiveItem`] directly into `tx`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn ingest_item(
        &mut self,
        tx: &Transaction<'_>,
        s: &str,
        space_id: &str,
        head: &HeadRow,
        keys: &EpochKeyMap,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        provided_keys: &HashMap<String, DataKey>,
        destroyed_keys: &HashMap<String, DestroyedMemoryKey>,
        source_archive_digest: Option<&str>,
        item: ArchiveItem,
    ) -> Result<(), StoreError> {
        self.saw_any = true;
        match item {
            ArchiveItem::Memory {
                id,
                version,
                state,
                metadata,
                sealed,
                aad,
                ..
            } => {
                self.ingest_memory(
                    tx,
                    s,
                    space_id,
                    head,
                    keys,
                    ek_cur,
                    lk_cur,
                    provided_keys,
                    destroyed_keys,
                    source_archive_digest,
                    id,
                    version,
                    state,
                    metadata,
                    sealed,
                    aad,
                )
                .await
            }
            ArchiveItem::MemoryKey { id, key } => {
                self.ingest_memory_key(
                    tx,
                    s,
                    space_id,
                    head,
                    keys,
                    ek_cur,
                    lk_cur,
                    provided_keys,
                    destroyed_keys,
                    id,
                    key,
                )
                .await
            }
            ArchiveItem::MemoryChange {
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
            } => {
                self.ingest_memory_change(
                    tx,
                    s,
                    space_id,
                    head.current_epoch,
                    ek_cur,
                    lk_cur,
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
                )
                .await
            }
            ArchiveItem::MemoryErasure {
                owner,
                key_prefix,
                erased_at,
                trace_id,
            } => {
                self.ingest_memory_erasure(
                    tx,
                    s,
                    space_id,
                    head.current_epoch,
                    ek_cur,
                    lk_cur,
                    owner,
                    key_prefix,
                    erased_at,
                    trace_id,
                )
                .await
            }
            ArchiveItem::MemoryReceipt {
                owner,
                authority,
                key,
                rev,
                at,
                receipt,
            } => {
                self.ingest_memory_receipt(
                    tx,
                    s,
                    space_id,
                    head.current_epoch,
                    ek_cur,
                    lk_cur,
                    owner,
                    authority,
                    key,
                    rev,
                    at,
                    receipt,
                )
                .await
            }
            _ => unreachable!("non-memory item routed to StreamingMemoryImporter"),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn ingest_memory(
        &mut self,
        tx: &Transaction<'_>,
        s: &str,
        space_id: &str,
        head: &HeadRow,
        keys: &EpochKeyMap,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        provided_keys: &HashMap<String, DataKey>,
        destroyed_keys: &HashMap<String, DestroyedMemoryKey>,
        source_archive_digest: Option<&str>,
        id: String,
        version: u32,
        state: MemoryArchiveState,
        metadata: Value,
        sealed: BTreeMap<String, String>,
        aad: u32,
    ) -> Result<(), StoreError> {
        if !self.seen_mem.insert((id.clone(), version)) {
            return Err(StoreError::invalid(format!(
                "archive names memory `{id}` version {version} twice"
            )));
        }
        if aad != 1 && aad != 2 {
            return Err(StoreError::invalid(format!(
                "unsupported memory archive aad version {aad}"
            )));
        }
        let aad_v = i16::try_from(aad).unwrap_or(AAD_VERSION_V2);
        let cur_ep = head.current_epoch;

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
                let orig_stored_bytes = req_i64("storedBytes")?;
                let valid_from = req_i64("validFrom")?;
                let recorded_at = req_i64("recordedAt")?;
                self.max_created_rev = self.max_created_rev.max(parse_rev_i64(created_rev)?);

                let access_arr: Vec<String> = serde_json::from_value(
                    obj.get("access")
                        .cloned()
                        .ok_or_else(|| StoreError::invalid("memory metadata missing `access`"))?,
                )
                .map_err(|e| StoreError::invalid(format!("memory access: {e}")))?;
                let canonical_access =
                    canonical_access_tokens(AccessSet::new(access_arr)?.tokens());

                let env_val = obj
                    .get("envelope")
                    .cloned()
                    .ok_or_else(|| StoreError::invalid("memory metadata missing `envelope`"))?;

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

                let agent_id = opt_str("agentId");
                let capture_key = opt_str("captureKey");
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

                    let (
                        key_epoch,
                        wrapped_bytes,
                        keyfile_store_id,
                        rk_opt,
                        preserve_wrapped,
                        awaiting_key,
                    ) = if let Some(rk) = provided_keys.get(&id) {
                        (cur_ep, None, None, Some(rk.clone()), false, false)
                    } else {
                        match self.early_keys.remove(&id) {
                            Some(EarlyMemoryKey::Unwrapped { epoch, wrapped, rk }) => {
                                let is_live = head.live_epochs.contains(&epoch);
                                (epoch, Some(wrapped), None, Some(rk), is_live, false)
                            }
                            Some(EarlyMemoryKey::PendingWrapped { epoch, wrapped }) => {
                                (epoch, Some(wrapped), None, None, false, false)
                            }
                            Some(EarlyMemoryKey::Keyfile { store_id }) => {
                                (cur_ep, None, Some(store_id), None, false, false)
                            }
                            None => (cur_ep, None, None, None, false, true),
                        }
                    };

                    let extra = MemoryRecordExtra {
                        agent: agent_obj.clone(),
                        supersedes,
                        observations,
                    };
                    let extra_val = serde_json::to_value(&extra)
                        .map_err(|e| StoreError::Corrupt(format!("record extra json: {e}")))?;

                    let rec_mirror = MemoryRecordMirror {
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

                    if let Some(rk) = rk_opt {
                        let (target_ep, tok_counts, cols) = insert_live_memory_record_in_tx(
                            tx,
                            s,
                            space_id,
                            cur_ep,
                            ek_cur,
                            lk_cur,
                            keys,
                            &id,
                            &owner,
                            aad_v,
                            orig_stored_bytes,
                            &canonical_access,
                            key_epoch,
                            preserve_wrapped,
                            wrapped_bytes,
                            &rk,
                            body_blob,
                            archived_rec_mirror_blob,
                            &rec_mirror,
                        )
                        .await?;
                        self.last_cols = Some((id.clone(), cols));
                        self.inserted_records.insert(
                            id.clone(),
                            InsertedRecordState {
                                row_ep: target_ep,
                                rk: Some(rk),
                                tok_counts,
                                access: canonical_access.clone(),
                            },
                        );
                    } else {
                        insert_pending_memory_record_in_tx(
                            tx,
                            s,
                            space_id,
                            cur_ep,
                            ek_cur,
                            lk_cur,
                            &id,
                            &owner,
                            aad_v,
                            orig_stored_bytes,
                            &canonical_access,
                            key_epoch,
                            wrapped_bytes.as_deref(),
                            keyfile_store_id,
                            sealed.get("recordMirror").map(String::as_str),
                            source_archive_digest,
                            body_blob,
                            extra_val,
                            rec_mirror,
                        )
                        .await?;
                        self.inserted_records.insert(
                            id.clone(),
                            InsertedRecordState {
                                row_ep: cur_ep,
                                rk: None,
                                tok_counts: [0, 0, 0],
                                access: canonical_access.clone(),
                            },
                        );
                        if awaiting_key {
                            self.pending_awaiting_key.insert(id.clone());
                        }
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

                let env: Envelope = serde_json::from_value(env_val)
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
                let ver_mirror = MemoryVersionMirror {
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

                let rk_clone = state_entry.rk.clone();
                if let Some(rk) = rk_clone {
                    if !self
                        .last_cols
                        .as_ref()
                        .is_some_and(|(cached_id, _)| cached_id == &id)
                    {
                        let reloaded =
                            load_live_record_cols_in_tx(tx, s, space_id, keys, row_ep, &rk, &id)
                                .await?;
                        self.last_cols = Some((id.clone(), reloaded));
                    }
                    let cols_ref = self.last_cols.as_ref().map(|(_, cols)| cols);
                    insert_live_memory_version_in_tx(
                        tx,
                        s,
                        space_id,
                        keys,
                        row_ep,
                        &rk,
                        &id,
                        &owner,
                        version,
                        aad_v,
                        &canonical_access,
                        ver_blob,
                        archived_ver_mirror_blob,
                        ver_mirror,
                        cols_ref,
                    )
                    .await?;
                } else {
                    insert_pending_memory_version_in_tx(
                        tx,
                        s,
                        space_id,
                        cur_ep,
                        ek_cur,
                        lk_cur,
                        &id,
                        version,
                        aad_v,
                        &canonical_access,
                        ver_blob,
                        sealed.get("versionMirror").map(String::as_str),
                        ver_extra_val,
                        ver_mirror,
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

    #[allow(clippy::too_many_arguments)]
    async fn ingest_memory_key(
        &mut self,
        tx: &Transaction<'_>,
        s: &str,
        space_id: &str,
        head: &HeadRow,
        keys: &EpochKeyMap,
        ek_cur: &EpochKey,
        lk_cur: &LookupKey,
        provided_keys: &HashMap<String, DataKey>,
        destroyed_keys: &HashMap<String, DestroyedMemoryKey>,
        id: String,
        key: ArchiveMemoryKey,
    ) -> Result<(), StoreError> {
        if !self.seen_keys.insert(id.clone()) {
            return Err(StoreError::invalid(format!(
                "archive names memory-key `{id}` twice"
            )));
        }

        let probed = match key {
            ArchiveMemoryKey::Wrapped { epoch, wrapped } => {
                let wk = base64url_decode(&wrapped)?;
                if wk.is_empty() {
                    return Err(StoreError::invalid("wrapped memory key must be non-empty"));
                }
                if wk.len() != WRAPPED_KEY_LEN || wk[0] != 0x01 {
                    return Err(StoreError::SealInvalid { id });
                }
                if provided_keys.contains_key(&id) {
                    return Ok(());
                }
                let unwrapped = if let Some((ek_src, lk_src)) = keys.get(&epoch) {
                    let r_lookup = lookup_value(lk_src, LookupDomain::MemoryRecord, id.as_bytes());
                    match unwrap_data_key(ek_src, space_id, epoch, "memory_keys", &r_lookup, &wk) {
                        Ok(rk) => {
                            self.matched_epochs.insert(epoch);
                            Some(rk)
                        }
                        Err(_) => {
                            self.failed_present_epochs.push((id.clone(), epoch));
                            None
                        }
                    }
                } else {
                    None
                };
                match unwrapped {
                    Some(rk) => EarlyMemoryKey::Unwrapped {
                        epoch,
                        wrapped: wk,
                        rk,
                    },
                    None => EarlyMemoryKey::PendingWrapped { epoch, wrapped: wk },
                }
            }
            ArchiveMemoryKey::Keyfile { store_id } => {
                if provided_keys.contains_key(&id) {
                    return Ok(());
                }
                EarlyMemoryKey::Keyfile { store_id }
            }
        };

        if destroyed_keys.contains_key(&id) {
            return Ok(());
        }

        if self.pending_awaiting_key.remove(&id) {
            let cur_ep = head.current_epoch;
            let state_entry = self.inserted_records.get_mut(&id).ok_or_else(|| {
                StoreError::Corrupt(format!("missing pending record state for `{id}`"))
            })?;
            match probed {
                EarlyMemoryKey::Unwrapped { epoch, wrapped, rk } => {
                    let (target_ep, tok_counts, cols) = bind_single_pending_record_in_tx(
                        tx,
                        s,
                        space_id,
                        head,
                        keys,
                        cur_ep,
                        ek_cur,
                        lk_cur,
                        &id,
                        &state_entry.access,
                        epoch,
                        &wrapped,
                        &rk,
                    )
                    .await?;
                    state_entry.row_ep = target_ep;
                    state_entry.rk = Some(rk);
                    state_entry.tok_counts = tok_counts;
                    self.last_cols = Some((id.clone(), cols));
                }
                EarlyMemoryKey::PendingWrapped { epoch, wrapped } => {
                    insert_pending_memory_key_row(
                        tx,
                        s,
                        space_id,
                        cur_ep,
                        ek_cur,
                        lk_cur,
                        &id,
                        &state_entry.access,
                        epoch,
                        &wrapped,
                    )
                    .await?;
                }
                EarlyMemoryKey::Keyfile { store_id } => {
                    attach_keyfile_store_id_to_pending_record(
                        tx, s, space_id, cur_ep, ek_cur, lk_cur, &id, &store_id,
                    )
                    .await?;
                }
            }
        } else if !self.inserted_records.contains_key(&id) {
            // Non-canonical order (`MemoryKey` arrived before `Memory`) or orphan key.
            self.early_keys.insert(id, probed);
        }

        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn ingest_memory_change(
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
        if rev == 0 {
            return Err(StoreError::invalid(
                "memory change rev must be >= 1".to_owned(),
            ));
        }
        if !self.seen_ch.insert(rev) {
            return Err(StoreError::invalid(format!(
                "archive names memory change rev {rev} twice"
            )));
        }
        self.max_change_rev = self.max_change_rev.max(rev);

        let kind = parse_change_kind(&change)?;
        let at_ms = parse_rfc3339_ms(&at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory change timestamp `{at}`"))
        })?;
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

        let current = self.rec_meta.get(&id);
        let needs_backfill = current.is_none()
            && (owner.is_none() || access.as_deref().is_none_or(|a| a.is_empty()));

        let owner_str = owner
            .as_deref()
            .or_else(|| current.map(|(o, _, _)| o.as_str()))
            .unwrap_or("");
        let agent_str = if owner.is_some() {
            agent.clone()
        } else {
            current.and_then(|(_, a, _)| a.clone())
        };
        let fallback = vec!["space".to_owned()];
        let acc_tokens: &[String] = access
            .as_deref()
            .filter(|a| !a.is_empty())
            .or_else(|| current.map(|(_, _, t)| t.as_slice()))
            .unwrap_or(&fallback);

        let sealed_c = seal_memory_change_row(
            space_id,
            cur_ep,
            ek_cur,
            lk_cur,
            rev,
            kind,
            &id,
            record_version,
            owner_str,
            trace_id.clone(),
            at_ms,
            stored_change_bytes,
            acc_tokens,
            &MemoryChangePayload {
                agent: agent_str,
                principal: principal.clone(),
                archived_bytes,
            },
        )?;
        insert_sealed_memory_change(tx, s, &sealed_c).await?;

        if needs_backfill {
            self.deferred_change_meta.push(DeferredMemoryChange {
                rev,
                kind,
                id,
                record_version,
                trace_id,
                at_ms,
                stored_change_bytes,
                archived_bytes,
                principal,
                explicit_owner: owner,
                explicit_agent: agent,
                explicit_access: access,
            });
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn ingest_memory_erasure(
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
        if !self.seen_er.insert((owner.clone(), key_prefix.clone())) {
            return Err(StoreError::invalid(format!(
                "archive names memory erasure `({owner}, {key_prefix})` twice"
            )));
        }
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

    #[allow(clippy::too_many_arguments)]
    async fn ingest_memory_receipt(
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
        if !self
            .seen_rc
            .insert((owner.clone(), authority.clone(), key.clone()))
        {
            return Err(StoreError::invalid(format!(
                "archive names memory receipt `({owner}, {authority}, {key})` twice"
            )));
        }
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

    /// Finalize end-of-stream validations, backfill any out-of-order change metadata, write
    /// `erase_target` markers, apply D83 `destroyed_keys` drops, append outbox notices, and update
    /// `<schema>.head.memory_rev`.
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
        if !self.saw_any {
            return Ok(());
        }

        // Fail closed if any wrapped key failed unwrap under an epoch that DID unwrap another key.
        for (rec_id, epoch) in self.failed_present_epochs {
            if self.matched_epochs.contains(&epoch) {
                return Err(StoreError::SealInvalid { id: rec_id });
            }
        }

        // Verify memory change log density (`1..=len`) and `createdRev <= head`.
        let expected_count = self.seen_ch.len() as Rev;
        if self.max_change_rev != expected_count {
            for expected in 1..=expected_count.max(self.max_change_rev) {
                if !self.seen_ch.contains(&expected) {
                    return Err(StoreError::invalid(format!(
                        "archive memory change log is not dense: missing rev {expected}"
                    )));
                }
            }
        }
        if self.max_created_rev > expected_count {
            return Err(StoreError::invalid(format!(
                "archived memory createdRev ({}) exceeds memory change log head ({expected_count})",
                self.max_created_rev
            )));
        }

        let cur_ep = head.current_epoch;

        // Backfill any out-of-order `MemoryChange` rows whose `Memory` arrived later in the stream.
        for ch in self.deferred_change_meta {
            let Some((rec_owner, rec_agent, rec_access)) = self.rec_meta.get(&ch.id) else {
                continue;
            };
            let owner_str = ch.explicit_owner.as_deref().unwrap_or(rec_owner.as_str());
            let agent_str = if ch.explicit_owner.is_some() {
                ch.explicit_agent
            } else {
                rec_agent.clone()
            };
            let acc_tokens: &[String] = ch
                .explicit_access
                .as_deref()
                .filter(|a| !a.is_empty())
                .unwrap_or(rec_access.as_slice());
            let sealed_c = seal_memory_change_row(
                space_id,
                cur_ep,
                ek_cur,
                lk_cur,
                ch.rev,
                ch.kind,
                &ch.id,
                ch.record_version,
                owner_str,
                ch.trace_id,
                ch.at_ms,
                ch.stored_change_bytes,
                acc_tokens,
                &MemoryChangePayload {
                    agent: agent_str,
                    principal: ch.principal,
                    archived_bytes: ch.archived_bytes,
                },
            )?;
            tx.execute(
                &format!(
                    "UPDATE {s}.memory_changes \
                     SET owner_lookup = $1, access = $2, wrapped_key = $3, \
                         sealed_change = $4, sealed_mirror = $5 \
                     WHERE rev OPERATOR(pg_catalog.=) $6"
                ),
                &[
                    &sealed_c.owner_lookup,
                    &sealed_c.access,
                    &sealed_c.wrapped_key,
                    &sealed_c.sealed_change,
                    &sealed_c.sealed_mirror,
                    &sealed_c.rev,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }

        // Record authenticated keyless blind-erasure target markers for every imported record.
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

        // Apply D83 destroyed-key markers inside the same transaction.
        let mut next_change_rev = self.max_change_rev;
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

        let head_rev = next_change_rev.max(expected_count);
        update_memory_rev(tx, s, head_rev).await?;
        Ok(())
    }
}
