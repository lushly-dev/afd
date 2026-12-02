//! Memory archive v1 validation and transactional import for `umbel-store-postgres` (phase 6
//! specification, sections 4.9 and 6.2; D82, D143).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_decode};
use umbel_store::memory::MemoryFlag;
use umbel_store::{AccessSet, Actor, Envelope, Rev, StoreError};

use crate::error::map_pg_error;
use crate::mirrors::{MemoryKeyMirror, MemoryRecordMirror, MemoryVersionMirror};
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, MemoryAad,
    MemorySealPart, access_lookups, canonical_access_tokens, lookup_value, open_memory_part,
    open_mirror, partition_id_lookup, partition_lookup_value, seal_mirror, unwrap_data_key,
    wrap_data_key,
};
use crate::space::{EpochKeyMap, parse_rev_i64, parse_rfc3339_ms};
use crate::tx::HeadRow;

use super::codec::{
    MARKER_CAPTURE_ERASURE, MARKER_IDEMPOTENCY, MARKER_TOMBSTONE_ERASE, MARKER_TOMBSTONE_FORGET,
    MARKER_TOMBSTONE_RECOVERED, MemoryChangePayload, MemoryMarkerPayload, MemoryRecordExtra,
    MemoryVersionExtra, PendingKeyMirror, StoredObservation, bucketed_content_size,
    canonical_actor_string, encode_memory_flags, epoch_to_i64, idempotency_marker_id, lookup_epoch,
    merge_version_sealed, parse_change_kind, seal_marker_row, seal_memory_change_row,
    seal_memory_record_row, seal_memory_version_row, seal_pending_mirror, tokenize_body_columns,
    upsert_erase_target_marker, wrap_v1_blob_keyed, wrap_v1_blob_pending,
};
use super::erase::append_outbox_notices;
use super::write::{
    insert_memory_terms_for_columns, insert_sealed_marker, insert_sealed_memory_change,
    insert_sealed_memory_record, insert_sealed_memory_version, update_memory_rev, upsert_partition,
};

// ---------------------------------------------------------------------------
// Memory archive validation & import
// ---------------------------------------------------------------------------

pub(crate) struct ValidatedMemoryArchive {
    pub(crate) memories: Vec<ArchiveItem>,
    pub(crate) keys: HashMap<String, ArchiveMemoryKey>,
    pub(crate) changes: Vec<ArchiveItem>,
    pub(crate) erasures: Vec<ArchiveItem>,
    pub(crate) receipts: Vec<ArchiveItem>,
}

impl ValidatedMemoryArchive {
    pub(crate) fn is_empty(&self) -> bool {
        self.memories.is_empty()
            && self.keys.is_empty()
            && self.changes.is_empty()
            && self.erasures.is_empty()
            && self.receipts.is_empty()
    }
}

pub(crate) fn validate_memory_archive(
    memories: Vec<ArchiveItem>,
    memory_keys: Vec<ArchiveItem>,
    changes: Vec<ArchiveItem>,
    erasures: Vec<ArchiveItem>,
    receipts: Vec<ArchiveItem>,
) -> Result<ValidatedMemoryArchive, StoreError> {
    let mut max_created_rev: Rev = 0;
    let mut seen_mem: HashSet<(String, u32)> = HashSet::with_capacity(memories.len());
    for item in &memories {
        let ArchiveItem::Memory {
            id,
            version,
            state,
            metadata,
            sealed,
            aad,
            ..
        } = item
        else {
            unreachable!();
        };
        if !seen_mem.insert((id.clone(), *version)) {
            return Err(StoreError::invalid(format!(
                "archive names memory `{id}` version {version} twice"
            )));
        }
        if *aad != 1 && *aad != 2 {
            return Err(StoreError::invalid(format!(
                "unsupported memory archive aad version {aad}"
            )));
        }
        if matches!(state, MemoryArchiveState::Live) {
            let obj = metadata
                .as_object()
                .ok_or_else(|| StoreError::invalid("memory metadata must be an object"))?;
            for k in ["class", "owner", "sensitivity", "authority"] {
                if obj.get(k).and_then(Value::as_str).is_none() {
                    return Err(StoreError::invalid(format!(
                        "memory metadata missing `{k}`"
                    )));
                }
            }
            for k in [
                "expires",
                "createdRev",
                "storedBytes",
                "validFrom",
                "recordedAt",
            ] {
                if obj.get(k).and_then(Value::as_i64).is_none() {
                    return Err(StoreError::invalid(format!(
                        "memory metadata missing `{k}`"
                    )));
                }
            }
            let created_rev_i64 = obj
                .get("createdRev")
                .and_then(Value::as_i64)
                .ok_or_else(|| StoreError::invalid("memory metadata missing `createdRev`"))?;
            max_created_rev = max_created_rev.max(parse_rev_i64(created_rev_i64)?);
            let access_arr: Vec<String> = serde_json::from_value(
                obj.get("access")
                    .cloned()
                    .ok_or_else(|| StoreError::invalid("memory metadata missing `access`"))?,
            )
            .map_err(|e| StoreError::invalid(format!("memory access: {e}")))?;
            AccessSet::new(access_arr)?;
            if obj.get("envelope").is_none() {
                return Err(StoreError::invalid("memory metadata missing `envelope`"));
            }
            let body_b64 = sealed
                .get("body")
                .ok_or_else(|| StoreError::invalid("live memory missing sealed.body"))?;
            if base64url_decode(body_b64)?.is_empty() {
                return Err(StoreError::invalid(
                    "live memory sealed.body must not be empty",
                ));
            }
            for (k, v) in sealed {
                if k != "body" {
                    base64url_decode(v)?;
                }
            }
        }
    }

    let mut key_map: HashMap<String, ArchiveMemoryKey> = HashMap::with_capacity(memory_keys.len());
    for item in memory_keys {
        let ArchiveItem::MemoryKey { id, key } = item else {
            unreachable!();
        };
        // Defense in depth alongside `umbel_store::archive`'s shared validator (`validate.rs`).
        if let ArchiveMemoryKey::Wrapped { wrapped, .. } = &key
            && base64url_decode(wrapped)?.is_empty()
        {
            return Err(StoreError::invalid("wrapped memory key must be non-empty"));
        }
        if key_map.insert(id.clone(), key).is_some() {
            return Err(StoreError::invalid(format!(
                "archive names memory-key `{id}` twice"
            )));
        }
    }

    let mut seen_ch: HashSet<Rev> = HashSet::with_capacity(changes.len());
    for item in &changes {
        let ArchiveItem::MemoryChange {
            rev, change, at, ..
        } = item
        else {
            unreachable!();
        };
        if *rev == 0 {
            return Err(StoreError::invalid(
                "memory change rev must be >= 1".to_owned(),
            ));
        }
        if !seen_ch.insert(*rev) {
            return Err(StoreError::invalid(format!(
                "archive names memory change rev {rev} twice"
            )));
        }
        parse_change_kind(change)?;
        if parse_rfc3339_ms(at).is_none() {
            return Err(StoreError::invalid(format!(
                "invalid memory change timestamp `{at}`"
            )));
        }
    }
    let max_change_rev = changes.len() as Rev;
    for expected in 1..=max_change_rev {
        if !seen_ch.contains(&expected) {
            return Err(StoreError::invalid(format!(
                "archive memory change log is not dense: missing rev {expected}"
            )));
        }
    }
    if max_created_rev > max_change_rev {
        return Err(StoreError::invalid(format!(
            "archived memory createdRev ({max_created_rev}) exceeds memory change log head ({max_change_rev})"
        )));
    }

    let mut seen_er: HashSet<(String, String)> = HashSet::with_capacity(erasures.len());
    for item in &erasures {
        let ArchiveItem::MemoryErasure {
            owner,
            key_prefix,
            erased_at,
            ..
        } = item
        else {
            unreachable!();
        };
        if !seen_er.insert((owner.clone(), key_prefix.clone())) {
            return Err(StoreError::invalid(format!(
                "archive names memory erasure `({owner}, {key_prefix})` twice"
            )));
        }
        if parse_rfc3339_ms(erased_at).is_none() {
            return Err(StoreError::invalid(format!(
                "invalid memory erasure timestamp `{erased_at}`"
            )));
        }
    }

    let mut seen_rc: HashSet<(String, String, String)> = HashSet::with_capacity(receipts.len());
    for item in &receipts {
        let ArchiveItem::MemoryReceipt {
            owner,
            authority,
            key,
            at,
            ..
        } = item
        else {
            unreachable!();
        };
        if !seen_rc.insert((owner.clone(), authority.clone(), key.clone())) {
            return Err(StoreError::invalid(format!(
                "archive names memory receipt `({owner}, {authority}, {key})` twice"
            )));
        }
        if parse_rfc3339_ms(at).is_none() {
            return Err(StoreError::invalid(format!(
                "invalid memory receipt timestamp `{at}`"
            )));
        }
    }

    Ok(ValidatedMemoryArchive {
        memories,
        keys: key_map,
        changes,
        erasures,
        receipts,
    })
}

struct InsertedRecordState {
    row_ep: u64,
    rk: Option<DataKey>,
    tok_counts: [i32; 3],
    cols: Option<[Vec<String>; 3]>,
    access: Vec<String>,
}

struct DroppedByKey {
    dk: crate::archive_keys::DestroyedMemoryKey,
    owner: String,
    agent_id: Option<String>,
    capture_key: Option<String>,
    access: Vec<String>,
    max_ver: u32,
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

/// Import validated memory items into an empty PostgreSQL space inside `import_items`'s write tx.
///
/// Any record id present in `provided_keys` (supplied in process from `--keys` or unwrapped from
/// another PostgreSQL backend's keyring epoch) is wrapped under `head.current_epoch`, verified
/// against its sealed body/version/mirrors, and indexed into `memory_terms` in the same
/// transaction.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn import_memory_items_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    head: &HeadRow,
    keys: &EpochKeyMap,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    archive: &ValidatedMemoryArchive,
    provided_keys: &HashMap<String, DataKey>,
    destroyed_keys: &HashMap<String, crate::archive_keys::DestroyedMemoryKey>,
    source_archive_digest: Option<&str>,
) -> Result<(), StoreError> {
    if archive.is_empty() {
        return Ok(());
    }

    let cur_ep = head.current_epoch;
    // Expected wrapped DataKey length: 1-byte version (0x01) + 24-byte nonce + 32-byte key + 16-byte tag.
    const WRAPPED_KEY_LEN: usize = 1 + 24 + 32 + 16;
    // Probe each archive wrapping epoch present in this keyring: if at least one record key for
    // epoch `E` unwraps under `keys[E]`, then `keys[E]` is confirmed to be the archive's wrapping
    // key for epoch `E` and any remaining unwrap failure in epoch `E` is tampering (`SealInvalid`).
    // If zero keys unwrap under `keys[E]`, `keys[E]` belongs to a different space/keyring (e.g. a
    // fresh restore target before `carry_keys` / `store-restore --keys`) and rows enter pending.
    // Limit: in an archive whose epoch `E` has only one wrapped key (or every key in epoch `E` is
    // tampered), no other archive item is sealed under the space's epoch key, so same-space
    // pre-`carry_keys` import stages the row as pending and `bind_pending_memory_rows` fails
    // closed with `SealInvalid` once epoch `E`'s wrapping key is carried/bound.
    let mut unwrapped_keys: HashMap<String, (u64, Vec<u8>, DataKey)> = HashMap::new();
    let mut matched_epochs: HashSet<u64> = HashSet::new();
    let mut failed_present_epochs: Vec<(String, u64)> = Vec::new();
    for (rec_id, key_desc) in &archive.keys {
        if let ArchiveMemoryKey::Wrapped { epoch, wrapped } = key_desc {
            let wk = base64url_decode(wrapped)?;
            if wk.len() != WRAPPED_KEY_LEN || wk[0] != 0x01 {
                return Err(StoreError::SealInvalid { id: rec_id.clone() });
            }
            if provided_keys.contains_key(rec_id) {
                continue;
            }
            if let Some((ek_src, lk_src)) = keys.get(epoch) {
                let r_lookup = lookup_value(lk_src, LookupDomain::MemoryRecord, rec_id.as_bytes());
                match unwrap_data_key(ek_src, space_id, *epoch, "memory_keys", &r_lookup, &wk) {
                    Ok(rk) => {
                        matched_epochs.insert(*epoch);
                        unwrapped_keys.insert(rec_id.clone(), (*epoch, wk, rk));
                    }
                    Err(_) => {
                        failed_present_epochs.push((rec_id.clone(), *epoch));
                    }
                }
            }
        }
    }
    for (rec_id, epoch) in failed_present_epochs {
        if matched_epochs.contains(&epoch) {
            return Err(StoreError::SealInvalid { id: rec_id });
        }
    }

    struct EraseTargetEntry {
        owner: String,
        latest_version: u32,
        at: i64,
        access: Vec<String>,
        capture_key: Option<String>,
        agent_id: Option<String>,
    }

    let mut rec_meta: HashMap<String, (String, Option<String>, Vec<String>)> = HashMap::new();
    let mut inserted_records: HashMap<String, InsertedRecordState> = HashMap::new();
    let mut max_ver_by_record: HashMap<String, EraseTargetEntry> = HashMap::new();
    let mut dropped_by_key: BTreeMap<String, DroppedByKey> = BTreeMap::new();
    let mut tombstones: Vec<String> = Vec::new();
    let mut latest_tomb_at: i64 = 0;

    for item in &archive.memories {
        let ArchiveItem::Memory {
            id,
            version,
            state,
            metadata,
            sealed,
            aad,
            ..
        } = item
        else {
            unreachable!();
        };
        let aad_v = i16::try_from(*aad).unwrap_or(AAD_VERSION_V2);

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
                let agent_id = opt_str("agentId");
                let capture_key = opt_str("captureKey");
                let recorded_at = req_i64("recordedAt")?;
                let access_arr: Vec<String> = serde_json::from_value(
                    obj.get("access")
                        .cloned()
                        .ok_or_else(|| StoreError::invalid("memory metadata missing `access`"))?,
                )
                .map_err(|e| StoreError::invalid(format!("memory access: {e}")))?;
                let canonical_access =
                    canonical_access_tokens(AccessSet::new(access_arr)?.tokens());
                rec_meta.insert(
                    id.clone(),
                    (owner.clone(), agent_id.clone(), canonical_access.clone()),
                );
                if let Some(&dk) = destroyed_keys.get(id) {
                    dropped_by_key
                        .entry(id.clone())
                        .and_modify(|d| {
                            if *version > d.max_ver {
                                d.max_ver = *version;
                            }
                        })
                        .or_insert_with(|| DroppedByKey {
                            dk,
                            owner: owner.clone(),
                            agent_id: agent_id.clone(),
                            capture_key: capture_key.clone(),
                            access: canonical_access.clone(),
                            max_ver: *version,
                        });
                    continue;
                }
                max_ver_by_record
                    .entry(id.clone())
                    .and_modify(|entry| {
                        if *version > entry.latest_version {
                            entry.latest_version = *version;
                        }
                        if recorded_at > entry.at {
                            entry.at = recorded_at;
                        }
                    })
                    .or_insert_with(|| EraseTargetEntry {
                        owner: owner.clone(),
                        latest_version: *version,
                        at: recorded_at,
                        access: canonical_access.clone(),
                        capture_key: capture_key.clone(),
                        agent_id: agent_id.clone(),
                    });

                if !inserted_records.contains_key(id) {
                    let body_blob =
                        base64url_decode(sealed.get("body").ok_or_else(|| {
                            StoreError::invalid("live memory missing sealed.body")
                        })?)?;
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
                    let created_rev = req_i64("createdRev")?;

                    // Use the pre-probed unwrapped key when this keyring holds the archive's
                    // matching epoch key, or a caller-provided in-process key (from `--keys` or
                    // cross-backend keyring unwrap); otherwise preserve verbatim wrapped bytes
                    // (or Keyfile store_id descriptor) as pending.
                    let (key_epoch, wrapped_bytes, keyfile_store_id, rk_opt, preserve_wrapped) =
                        if let Some((ep, wk, rk)) = unwrapped_keys.remove(id) {
                            let is_live = head.live_epochs.contains(&ep);
                            (ep, Some(wk), None, Some(rk), is_live)
                        } else if let Some(rk) = provided_keys.get(id) {
                            (cur_ep, None, None, Some(rk.clone()), false)
                        } else {
                            match archive.keys.get(id) {
                                Some(ArchiveMemoryKey::Wrapped { epoch, wrapped }) => {
                                    let wk = base64url_decode(wrapped)?;
                                    (*epoch, Some(wk), None, None, false)
                                }
                                Some(ArchiveMemoryKey::Keyfile { store_id }) => {
                                    (cur_ep, None, Some(store_id.clone()), None, false)
                                }
                                None => (cur_ep, None, None, None, false),
                            }
                        };

                    let extra = MemoryRecordExtra {
                        agent: agent_obj.clone(),
                        supersedes,
                        observations,
                    };
                    let mut extra_val = serde_json::to_value(&extra)
                        .map_err(|e| StoreError::Corrupt(format!("record extra json: {e}")))?;
                    let orig_stored_bytes = req_i64("storedBytes")?;

                    let mut rec_mirror = MemoryRecordMirror {
                        record_id: id.clone(),
                        class: class.clone(),
                        owner: owner.clone(),
                        project: opt_str("project"),
                        agent_id: agent_id.clone(),
                        agent: canonical_actor_string(agent_obj.as_ref())?,
                        session: opt_str("session"),
                        capture_key: capture_key.clone(),
                        content_hash: None,
                        tags: Vec::new(),
                        flags: flags_mask,
                        flagged,
                        expires_at: req_i64("expires")?,
                        created_rev,
                        stored_bytes: orig_stored_bytes,
                        sensitivity: req_str("sensitivity")?,
                        aad_version: aad_v,
                        access: canonical_access.clone(),
                        meta: Some(extra_val.clone()),
                    };

                    if let Some(rk) = &rk_opt {
                        // When the record's source epoch is live on this space, preserve its exact
                        // `(key_epoch, wrapped_bytes)`. When it was retired-but-kept outside
                        // `head.live_epochs` or provided in process from another backend/keyfile,
                        // rewrap and rederive lookups under `cur_ep` so normal readers find and
                        // recall the restored record immediately.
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
                                verify_archived_record_mirror(id, &opened_m, &rec_mirror)?;
                                let plain = open_memory_part(
                                    rk,
                                    &MemoryAad {
                                        aad_version: AAD_VERSION_V2,
                                        space_id,
                                        record_id: id,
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
                                        record_id: id,
                                        owner: &owner,
                                        part: MemorySealPart::Body,
                                        mirror_sha256: None,
                                    },
                                    &body_blob,
                                )
                                .map_err(|_| StoreError::SealInvalid { id: id.clone() })?;
                                (rec_mirror.clone(), None, plain)
                            };

                        let parsed = super::codec::parse_body_plain(id, &body_plain)?;
                        let mut effective_mirror = final_rec_mirror;
                        let stored_body_blob = if aad_v == AAD_VERSION_V1 {
                            effective_mirror.content_hash =
                                Some(parsed.content_hash.as_str().to_owned());
                            effective_mirror.tags = canonical_access_tokens(&parsed.tags);
                            let wrapped = wrap_v1_blob_keyed(
                                rk,
                                space_id,
                                "memory_records",
                                id,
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

                        inserted_records.insert(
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
                        // Record key unavailable right now (destroyed epoch or awaiting `carry_keys`):
                        // preserve verbatim wrapped key, sealed body (padded for AD v1), any archived
                        // v2 mirror, and any embedded `Keyfile { store_id }` inside an epoch-sealed
                        // pending mirror stored at `cur_ep`.
                        let stored_body_blob = if aad_v == AAD_VERSION_V1 {
                            let wrapped = wrap_v1_blob_pending(
                                ek_cur,
                                space_id,
                                cur_ep,
                                "memory_records",
                                id,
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

                        inserted_records.insert(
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

                let state_entry = inserted_records.get(id).ok_or_else(|| {
                    StoreError::Corrupt(format!("missing inserted record state for `{id}`"))
                })?;
                if state_entry.access != canonical_access {
                    return Err(StoreError::SealInvalid { id: id.clone() });
                }
                let row_ep = state_entry.row_ep;
                let tok_counts = state_entry.tok_counts;

                // Insert the version row.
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
                    return Err(StoreError::SealInvalid { id: id.clone() });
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
                    record_version: i64::from(*version),
                    valid_from: req_i64("validFrom")?,
                    valid_until: opt_i64("validUntil"),
                    recorded_at,
                    recorded_until: opt_i64("recordedUntil"),
                    authority: req_str("authority")?,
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
                        verify_archived_version_mirror(id, &opened_vm, &ver_mirror)?;
                        (opened_vm, Some(arch_vsm), Some(sha))
                    } else {
                        (ver_mirror, None, None)
                    };

                    // Authenticate every supplied version ciphertext before committing.
                    if effective_vm.aad_version >= AAD_VERSION_V2 && ver_blob.is_empty() {
                        return Err(StoreError::SealInvalid { id: id.clone() });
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
                                part: MemorySealPart::Version(*version),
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
                            id,
                            u64::from(*version),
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

                    // Index `memory_terms` for EVERY imported version (not just the first).
                    if let Some(cols) = &state_entry.cols {
                        let pk =
                            crate::seal::derive_partition_lookup_key(lk_row, &canonical_access);
                        insert_memory_terms_for_columns(
                            tx,
                            s,
                            &sealed_ver.record_lookup,
                            i64::from(*version),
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
                            id,
                            u64::from(*version),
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
                    id,
                    marker_kind,
                    erased_at,
                    trace_id,
                    &MemoryMarkerPayload::Tombstone {
                        tombstone_kind: kind_str.to_owned(),
                    },
                )?;
                insert_sealed_marker(tx, s, &sealed_m).await?;
                tombstones.push(id.clone());
                latest_tomb_at = latest_tomb_at.max(erased_at);
            }
        }
    }

    // Record authenticated keyless blind-erasure target markers for every imported record (both
    // live and pending/unreadable) so `erase_targets` and `erase` cover them without reading keys.
    for (rec_id, entry) in &max_ver_by_record {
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

    for item in &archive.changes {
        let ArchiveItem::MemoryChange {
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
        } = item
        else {
            unreachable!();
        };
        let at_ms = parse_rfc3339_ms(at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory change timestamp `{at}`"))
        })?;
        let kind = parse_change_kind(change)?;
        let current = rec_meta.get(id);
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
        let orig_bytes = bytes.unwrap_or(0);
        // Derive the bucketed change charge purely from `orig_bytes` on the native PG
        // `256*k + 41` grid so native AD v2 charges stay untouched (idempotent fixed point)
        // and imported embedded AD v1 charges remain identical whether the record is live,
        // pending, or erased and re-imported.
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
            *rev,
            kind,
            id,
            *record_version,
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
    }

    for item in &archive.erasures {
        let ArchiveItem::MemoryErasure {
            owner,
            key_prefix,
            erased_at,
            trace_id,
        } = item
        else {
            unreachable!();
        };
        let at_ms = parse_rfc3339_ms(erased_at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory erasure timestamp `{erased_at}`"))
        })?;
        let mid = super::codec::capture_erasure_marker_id(owner, key_prefix);
        let sealed_m = seal_marker_row(
            space_id,
            cur_ep,
            ek_cur,
            lk_cur,
            &mid,
            MARKER_CAPTURE_ERASURE,
            at_ms,
            trace_id.clone(),
            &MemoryMarkerPayload::CaptureErasure {
                owner: owner.clone(),
                key_prefix: key_prefix.clone(),
            },
        )?;
        insert_sealed_marker(tx, s, &sealed_m).await?;
    }

    for item in &archive.receipts {
        let ArchiveItem::MemoryReceipt {
            owner,
            authority,
            key,
            rev,
            at,
            receipt,
        } = item
        else {
            unreachable!();
        };
        let at_ms = parse_rfc3339_ms(at).ok_or_else(|| {
            StoreError::invalid(format!("invalid memory receipt timestamp `{at}`"))
        })?;
        let mid = idempotency_marker_id(owner, authority, key);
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
                owner: owner.clone(),
                authority: authority.clone(),
                key: key.clone(),
                rev: *rev,
                receipt: receipt.clone(),
            },
        )?;
        insert_sealed_marker(tx, s, &sealed_m).await?;
    }

    let mut next_change_rev = archive
        .changes
        .iter()
        .filter_map(|item| match item {
            ArchiveItem::MemoryChange { rev, .. } => Some(*rev),
            _ => None,
        })
        .max()
        .unwrap_or(0);

    // Apply D83 destroyed-key markers (from a post-forget/post-purge embedded keyfile supplied
    // alongside an earlier archive) inside the same transaction so forgotten/purged records never
    // enter PostgreSQL as bindable pending rows.
    for (rec_id, dropped) in &dropped_by_key {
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
            tombstones.push(rec_id.clone());
            latest_tomb_at = latest_tomb_at.max(dropped.dk.at);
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

    if !tombstones.is_empty() {
        append_outbox_notices(tx, s, space_id, cur_ep, keys, &tombstones, latest_tomb_at).await?;
    }

    let head_rev = next_change_rev.max(archive.changes.len() as Rev);
    update_memory_rev(tx, s, head_rev).await?;
    Ok(())
}
