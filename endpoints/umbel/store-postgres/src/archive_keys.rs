//! Cross-backend archive key helpers and production memory-key import/binding entry points on
//! [`PgSpaceAdmin`] (phase 6 specification, section 6.2).

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde_json::{Value, json};
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey, base64url_decode};
use umbel_store::memory::MemoryFlag;
use umbel_store::{AccessSet, Actor, ContentHash, Envelope, Millis, StoreError, canonical_json};
use zeroize::Zeroizing;

use crate::admin::PgSpaceAdmin;
use crate::archive::import_items_with_keys;
use crate::keyring::Keyring;
use crate::memory::archive_bind::{
    BindMemoryKeysReport, bind_pending_memory_keys_in_space, count_pending_memory_records,
};
use crate::memory::codec::{
    MemoryRecordExtra, MemoryVersionExtra, StoredObservation, canonical_actor_string,
    encode_memory_flags,
};
use crate::mirrors::{MemoryRecordMirror, MemoryVersionMirror};
use crate::schema::SchemaName;
use crate::seal::{
    AAD_VERSION_V2, DataKey, LookupDomain, MemoryAad, MemorySealPart, canonical_access_tokens,
    derive_space_lookup_key, lookup_value, open_memory_part, open_mirror, unwrap_data_key,
};

pub use crate::memory::archive_bind::BindMemoryKeysReport as PendingMemoryBindReport;

/// A D83 destroyed-key marker from an embedded `memory.keys` file supplied during
/// Embedded -> PostgreSQL restore (when the archive predates a forget or purge recorded in the
/// key file).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DestroyedMemoryKey {
    /// `true` for a forget marker (tombstone `forget-recovered`, `Erased` change, capture erasure
    /// prefix, and outbox notice); `false` for a retention purge marker (`Purged` change only).
    pub forget: bool,
    /// Milliseconds since Unix epoch when the key was destroyed.
    pub at: Millis,
}

/// Expected byte length of a wrapped per-record `DataKey`:
/// 1-byte seal version (`0x01`) + 24-byte nonce + 32-byte key + 16-byte Poly1305 tag.
const WRAPPED_KEY_LEN: usize = 1 + 24 + 32 + 16;

/// Outcome of unwrapping `ArchiveMemoryKey::Wrapped` entries against a [`Keyring`].
pub struct UnwrappedArchiveKeys {
    /// Successfully unwrapped per-record data keys (zeroized on drop).
    pub keys: HashMap<String, DataKey>,
    /// Record IDs whose wrapped key unwrapped directly under `(preferred_backend_id, schema,
    /// epoch)` — meaning the target space's own live epoch key authenticated them and they need
    /// not be rewrapped on restore (preserving same-key-source `archive_digest`).
    pub preferred_keys: BTreeSet<String>,
    /// Epochs referenced by the archive that have no matching live epoch key in the keyring
    /// (destroyed or absent epoch -> `KEYRING_EPOCH_MISSING`).
    pub missing_epochs: BTreeSet<u64>,
}

/// Heads and pre-commit verified digests returned by [`PgSpaceAdmin::import_archive_verified`].
#[derive(Debug, Clone)]
pub struct PgImportReport {
    /// Document and memory heads committed by the import.
    pub heads: umbel_store::archive::ArchiveHeads,
    /// Post-import `archive_digest`, verified inside the import transaction when requested.
    pub archive_digest: Option<ContentHash>,
    /// Post-import `content_digest`, verified inside the import transaction when requested.
    pub content_digest: Option<ContentHash>,
}

/// Decrypted AD v2 memory payload opened in process during cross-backend archive restore or
/// `content_digest` verification (plaintext buffers zeroize on drop).
pub struct OpenedArchivedMemory {
    /// Decrypted body JSON bytes (`{"subject","text","tags","contentHash"}`).
    pub body_json: Zeroizing<Vec<u8>>,
    /// Decrypted version JSON bytes, or `None` when the AD v2 version payload is JSON `null`.
    pub version_json: Option<Zeroizing<Vec<u8>>>,
    /// Canonical plaintext hash `sha256(canonical_json({"body": ..., "version": ...}))`.
    pub plaintext_hash: ContentHash,
}

impl PgSpaceAdmin {
    /// Atomically import `items` into an empty PostgreSQL space in one transaction, wrapping any
    /// caller-supplied `provided_keys` under `head.current_epoch`, applying any D83
    /// `destroyed_keys` (forget/purge) markers, verifying sealed payloads and mirrors, and
    /// indexing `memory_terms` before commit.
    ///
    /// # Errors
    /// Same as [`umbel_store::StoreAdmin::import`], plus [`StoreError::SealInvalid`] if any
    /// supplied key fails to authenticate its record or version payload.
    pub fn import_with_memory_keys(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
        provided_keys: &HashMap<String, DataKey>,
        destroyed_keys: &HashMap<String, DestroyedMemoryKey>,
    ) -> Result<(), StoreError> {
        let _ = import_items_with_keys(
            self.context(),
            items,
            provided_keys,
            destroyed_keys,
            None,
            None,
            None,
            false,
        )?;
        Ok(())
    }

    /// Atomically import `items` into an empty PostgreSQL space in one ACID transaction, stamping
    /// `source_archive_digest` on any pending memory rows, computing the restored space's
    /// `archive_digest` inside the transaction, and verifying `expected_archive_digest` and/or
    /// `expected_content_digest` BEFORE commit (so a mismatch rolls back cleanly and no
    /// concurrent write can interleave before verification).
    ///
    /// # Errors
    /// Same as [`Self::import_with_memory_keys`], plus [`StoreError::Invalid`] if an expected
    /// digest does not match before commit.
    #[allow(clippy::too_many_arguments)]
    pub fn import_archive_verified(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
        provided_keys: &HashMap<String, DataKey>,
        destroyed_keys: &HashMap<String, DestroyedMemoryKey>,
        source_archive_digest: Option<&str>,
        expected_archive_digest: Option<&ContentHash>,
        expected_content_digest: Option<&ContentHash>,
    ) -> Result<PgImportReport, StoreError> {
        import_items_with_keys(
            self.context(),
            items,
            provided_keys,
            destroyed_keys,
            source_archive_digest,
            expected_archive_digest,
            expected_content_digest,
            true,
        )
    }

    /// Bind pending imported memory rows in this space to caller-supplied `provided_keys` under
    /// `head.current_epoch`, applying any D83 `destroyed_keys` (forget/purge) markers and
    /// optionally checking `expected_archive_digest` against the pending rows' stored archive
    /// digest before mutating any row — all in one ACID transaction.
    ///
    /// # Errors
    /// [`StoreError::SealInvalid`] on authentication failure, [`StoreError::Conflict`] on archive
    /// digest mismatch, [`StoreError::Invalid`] when a sealed version's envelope holds a
    /// confirmation the memory store would refuse (#3855), or database/keyring errors.
    pub fn bind_pending_memory_keys(
        &self,
        provided_keys: &HashMap<String, DataKey>,
        destroyed_keys: &HashMap<String, DestroyedMemoryKey>,
        expected_archive_digest: Option<&str>,
        expected_content_digest: Option<&ContentHash>,
    ) -> Result<BindMemoryKeysReport, StoreError> {
        bind_pending_memory_keys_in_space(
            self.context(),
            provided_keys,
            destroyed_keys,
            expected_archive_digest,
            expected_content_digest,
        )
    }

    /// Live epochs currently registered on this space's `head` row.
    ///
    /// # Errors
    /// Database or pool errors when reading `head`.
    pub fn live_epochs(&self) -> Result<Vec<u64>, StoreError> {
        Ok(self.context().read_head_hint()?.live_epochs)
    }

    /// Count pending (unbound) memory record rows in this space.
    ///
    /// # Errors
    /// Database or pool errors.
    pub fn pending_memory_count(&self) -> Result<u64, StoreError> {
        count_pending_memory_records(self.context())
    }
}

/// Unwrap all `ArchiveMemoryKey::Wrapped` entries for `space_id` using `keyring`.
///
/// Checks `(preferred_backend_id, schema, epoch)` first when provided, then any other live
/// `(backend_id, schema, epoch)` entry in `keyring` matching `space_id`'s derived schema.
///
/// Tampering vs destroyed-epoch distinction:
/// - Malformed wrapped-key framing (`len != 73` or version != `0x01`) fails with `SealInvalid`.
/// - When `same_store_id` is `true` and `(preferred_backend_id, schema, epoch)` exists in the
///   keyring, any unwrap failure is tampering (`SealInvalid`), even for a 1-record epoch.
/// - For cross-backend restores (`same_store_id == false`), if a candidate epoch key unwraps at
///   least one record in `epoch`, that candidate is confirmed and any remaining failure in `epoch`
///   is tampering (`SealInvalid`); if zero candidates unwrap `epoch`, `epoch` is reported in
///   `missing_epochs` (`KEYRING_EPOCH_MISSING`).
///
/// # Errors
/// [`StoreError::SealInvalid`] on tampered wrapped keys, or keyring transport errors.
pub fn unwrap_archive_memory_keys(
    keyring: &Keyring,
    space_id: &str,
    preferred_backend_id: Option<&str>,
    same_store_id: bool,
    archive_keys: &[(String, ArchiveMemoryKey)],
) -> Result<UnwrappedArchiveKeys, StoreError> {
    unwrap_archive_memory_keys_multi(
        &[(keyring, preferred_backend_id)],
        space_id,
        same_store_id,
        archive_keys,
    )
}

/// Unwrap every `ArchiveMemoryKey::Wrapped` entry in `archive_keys` across one or more [`Keyring`]
/// sources (typically primary target keyring first, plus an optional external `--keys` keyring),
/// trying all candidate `(keyring, backend_id, schema, epoch)` entries per record before
/// classifying any remaining failure as `SealInvalid` vs `missing_epochs`.
///
/// Records unwrapped directly under `keyrings[0]`'s `preferred_backend_id` are tracked in
/// [`UnwrappedArchiveKeys::preferred_keys`].
///
/// # Errors
/// [`StoreError::SealInvalid`] on tampered wrapped keys, or keyring transport errors.
pub fn unwrap_archive_memory_keys_multi(
    keyrings: &[(&Keyring, Option<&str>)],
    space_id: &str,
    same_store_id: bool,
    archive_keys: &[(String, ArchiveMemoryKey)],
) -> Result<UnwrappedArchiveKeys, StoreError> {
    umbel_store::blocking::check()?;
    let mut by_epoch: BTreeMap<u64, Vec<(String, Vec<u8>)>> = BTreeMap::new();
    for (rec_id, desc) in archive_keys {
        if let ArchiveMemoryKey::Wrapped { epoch, wrapped } = desc {
            let wk = base64url_decode(wrapped)?;
            if wk.len() != WRAPPED_KEY_LEN || wk[0] != 0x01 {
                return Err(StoreError::SealInvalid { id: rec_id.clone() });
            }
            by_epoch
                .entry(*epoch)
                .or_default()
                .push((rec_id.clone(), wk));
        }
    }
    if by_epoch.is_empty() {
        return Ok(UnwrappedArchiveKeys {
            keys: HashMap::new(),
            preferred_keys: BTreeSet::new(),
            missing_epochs: BTreeSet::new(),
        });
    }

    struct KrSource<'a> {
        idx: usize,
        keyring: &'a Keyring,
        pref_bid: Option<&'a str>,
        schema: SchemaName,
        live_entries: std::collections::HashSet<(String, String, u64)>,
    }

    // Preload `(schema, live_entries)` once per supplied keyring.
    let mut kr_sources: Vec<KrSource<'_>> = Vec::with_capacity(keyrings.len());
    for (idx, (kr, pref_bid)) in keyrings.iter().enumerate() {
        let Some(naming_key) = kr.backend().load_long_lived(crate::keyring::NAMING_KEY)? else {
            continue;
        };
        let schema = SchemaName::for_space(&naming_key, space_id);
        let live_entries = kr.backend().list_all_live_epoch_keys()?;
        kr_sources.push(KrSource {
            idx,
            keyring: kr,
            pref_bid: *pref_bid,
            schema,
            live_entries,
        });
    }
    if kr_sources.is_empty() {
        return Ok(UnwrappedArchiveKeys {
            keys: HashMap::new(),
            preferred_keys: BTreeSet::new(),
            missing_epochs: by_epoch.keys().copied().collect(),
        });
    }

    let mut keys = HashMap::new();
    let mut preferred_keys = BTreeSet::new();
    let mut missing_epochs = BTreeSet::new();

    for (epoch, records) in by_epoch {
        // Build ordered candidates across ALL supplied keyrings: primary's preferred backend
        // first, then primary's remaining backends, then each additional keyring's backends.
        let mut candidates: Vec<(&Keyring, String, String, bool)> = Vec::new();
        for src in &kr_sources {
            if let Some(pref) = src.pref_bid
                && src.live_entries.contains(&(
                    pref.to_owned(),
                    src.schema.as_str().to_owned(),
                    epoch,
                ))
            {
                candidates.push((
                    src.keyring,
                    pref.to_owned(),
                    src.schema.as_str().to_owned(),
                    src.idx == 0,
                ));
            }
            let mut others: Vec<String> = src
                .live_entries
                .iter()
                .filter(|(bid, sc, ep)| {
                    sc == src.schema.as_str() && *ep == epoch && src.pref_bid != Some(bid.as_str())
                })
                .map(|(bid, _, _)| bid.clone())
                .collect();
            others.sort();
            others.dedup();
            for bid in others {
                candidates.push((src.keyring, bid, src.schema.as_str().to_owned(), false));
            }
        }

        if candidates.is_empty() {
            missing_epochs.insert(epoch);
            continue;
        }

        let mut resolved: HashMap<String, (DataKey, bool)> = HashMap::with_capacity(records.len());
        let mut preferred_tried = false;
        for (kr, bid, schema_str, is_preferred) in candidates {
            let ek = match kr.epoch_key(&bid, &schema_str, epoch) {
                Ok(ek) => ek,
                Err(StoreError::EpochMissing { .. }) => continue,
                Err(err) => return Err(err),
            };
            if is_preferred {
                preferred_tried = true;
            }
            let lk = derive_space_lookup_key(&ek, space_id, epoch);
            for (rec_id, wk) in &records {
                if resolved.contains_key(rec_id) {
                    continue;
                }
                let r_lookup = lookup_value(&lk, LookupDomain::MemoryRecord, rec_id.as_bytes());
                if let Ok(rk) = unwrap_data_key(&ek, space_id, epoch, "memory_keys", &r_lookup, wk)
                {
                    resolved.insert(rec_id.clone(), (rk, is_preferred));
                }
            }
            if resolved.len() == records.len() {
                break;
            }
        }

        if resolved.len() == records.len() {
            for (rec_id, (rk, is_pref)) in resolved {
                if is_pref {
                    preferred_keys.insert(rec_id.clone());
                }
                keys.insert(rec_id, rk);
            }
        } else if !resolved.is_empty() || (same_store_id && preferred_tried) {
            let failed_id = records
                .iter()
                .find(|(rec_id, _)| !resolved.contains_key(rec_id))
                .map_or_else(|| records[0].0.clone(), |(id, _)| id.clone());
            return Err(StoreError::SealInvalid { id: failed_id });
        } else {
            missing_epochs.insert(epoch);
        }
    }

    Ok(UnwrappedArchiveKeys {
        keys,
        preferred_keys,
        missing_epochs,
    })
}

/// Authenticate and open an archived AD v2 memory item (`body`, `version`, `recordMirror`,
/// `versionMirror`) under `rk` in process, verifying that the authenticated mirrors agree with
/// the archive item's clear metadata.
///
/// # Errors
/// [`StoreError::SealInvalid`] on missing mirror/blob, metadata/mirror mismatch, bad tag, or
/// invalid JSON payload.
pub fn open_archived_memory_v2(
    space_id: &str,
    id: &str,
    version: u32,
    metadata: &Value,
    sealed: &BTreeMap<String, String>,
    rk: &DataKey,
) -> Result<OpenedArchivedMemory, StoreError> {
    let invalid = || StoreError::SealInvalid { id: id.to_owned() };
    let obj = metadata.as_object().ok_or_else(invalid)?;
    let req_str = |k: &str| obj.get(k).and_then(Value::as_str).ok_or_else(invalid);
    let req_i64 = |k: &str| obj.get(k).and_then(Value::as_i64).ok_or_else(invalid);

    let owner = req_str("owner")?;
    let class = req_str("class")?;
    let sensitivity = req_str("sensitivity")?;
    let authority = req_str("authority")?;
    let project = obj.get("project").and_then(Value::as_str);
    let agent_id = obj.get("agentId").and_then(Value::as_str);
    let agent_obj: Option<Actor> = obj
        .get("agent")
        .filter(|v| !v.is_null())
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()
        .map_err(|_| invalid())?;
    let agent_canonical = canonical_actor_string(agent_obj.as_ref()).map_err(|_| invalid())?;
    let session = obj.get("session").and_then(Value::as_str);
    let capture_key = obj.get("captureKey").and_then(Value::as_str);
    let flag_names: Vec<String> =
        serde_json::from_value(obj.get("flags").cloned().ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
    let flags_parsed: Vec<MemoryFlag> = flag_names
        .iter()
        .map(|n| MemoryFlag::parse(n).ok_or_else(invalid))
        .collect::<Result<_, _>>()?;
    let flags_mask = encode_memory_flags(&flags_parsed);
    let flagged = obj
        .get("flagged")
        .and_then(Value::as_bool)
        .ok_or_else(invalid)?;
    let supersedes: Vec<String> = obj
        .get("supersedes")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| invalid())?
        .unwrap_or_default();
    let observations: Vec<StoredObservation> = match obj.get("observations") {
        Some(Value::Array(arr)) => arr
            .iter()
            .map(|o| {
                let Some(map) = o.as_object() else {
                    return Err(invalid());
                };
                let obs_session = match map.get("session") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(_) => return Err(invalid()),
                };
                let obs_at = map.get("at").and_then(Value::as_i64).ok_or_else(invalid)?;
                Ok(StoredObservation {
                    session: obs_session,
                    at: obs_at,
                })
            })
            .collect::<Result<_, _>>()?,
        Some(Value::Null) | None => Vec::new(),
        Some(_) => return Err(invalid()),
    };
    let expires = req_i64("expires")?;
    let created_rev = req_i64("createdRev")?;
    let stored_bytes = req_i64("storedBytes")?;
    let valid_from = req_i64("validFrom")?;
    let valid_until = obj.get("validUntil").and_then(Value::as_i64);
    let recorded_at = req_i64("recordedAt")?;
    let recorded_until = obj.get("recordedUntil").and_then(Value::as_i64);
    let inv_at = obj.get("invAt").and_then(Value::as_i64);
    let inv_by = obj.get("invBy").and_then(Value::as_str).map(str::to_owned);
    let inv_reason = obj
        .get("invReason")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let superseded_by = obj
        .get("supersededBy")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let envelope: Envelope =
        serde_json::from_value(obj.get("envelope").cloned().ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
    let access_arr: Vec<String> =
        serde_json::from_value(obj.get("access").cloned().ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
    let canonical_access =
        canonical_access_tokens(AccessSet::new(access_arr).map_err(|_| invalid())?.tokens());

    let rec_sm_blob =
        base64url_decode(sealed.get("recordMirror").ok_or_else(invalid)?).map_err(|_| invalid())?;
    let ver_sm_blob = base64url_decode(sealed.get("versionMirror").ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    let body_blob =
        base64url_decode(sealed.get("body").ok_or_else(invalid)?).map_err(|_| invalid())?;
    let ver_blob =
        base64url_decode(sealed.get("version").ok_or_else(invalid)?).map_err(|_| invalid())?;
    if body_blob.is_empty() || ver_blob.is_empty() {
        return Err(invalid());
    }

    let (rec_mirror, rec_sha) = open_mirror::<MemoryRecordMirror>(
        rk,
        space_id,
        "memory_records",
        AAD_VERSION_V2,
        &rec_sm_blob,
    )
    .map_err(|_| invalid())?;
    let rec_extra: MemoryRecordExtra = match &rec_mirror.meta {
        Some(v) => serde_json::from_value(v.clone()).map_err(|_| invalid())?,
        None => MemoryRecordExtra {
            agent: None,
            supersedes: Vec::new(),
            observations: Vec::new(),
        },
    };
    let effective_stored_bytes = rec_mirror
        .meta
        .as_ref()
        .and_then(|m| m.get("_archivedStoredBytes"))
        .and_then(Value::as_i64)
        .unwrap_or(rec_mirror.stored_bytes);
    if rec_mirror.record_id != id
        || rec_mirror.owner != owner
        || rec_mirror.class != class
        || rec_mirror.project.as_deref() != project
        || rec_mirror.agent_id.as_deref() != agent_id
        || rec_mirror.agent != agent_canonical
        || rec_mirror.session.as_deref() != session
        || rec_mirror.capture_key.as_deref() != capture_key
        || rec_mirror.flags != flags_mask
        || rec_mirror.flagged != flagged
        || rec_mirror.sensitivity != sensitivity
        || rec_mirror.expires_at != expires
        || rec_mirror.created_rev != created_rev
        || effective_stored_bytes != stored_bytes
        || rec_mirror.aad_version != AAD_VERSION_V2
        || rec_mirror.access != canonical_access
        || rec_extra.agent != agent_obj
        || rec_extra.supersedes != supersedes
        || rec_extra.observations != observations
    {
        return Err(invalid());
    }

    let body_plain = Zeroizing::new(
        open_memory_part(
            rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V2,
                space_id,
                record_id: id,
                owner,
                part: MemorySealPart::Body,
                mirror_sha256: Some(&rec_sha),
            },
            &body_blob,
        )
        .map_err(|_| invalid())?,
    );

    let (ver_mirror, ver_sha) = open_mirror::<MemoryVersionMirror>(
        rk,
        space_id,
        "memory_versions",
        AAD_VERSION_V2,
        &ver_sm_blob,
    )
    .map_err(|_| invalid())?;
    let ver_extra: MemoryVersionExtra = ver_mirror
        .meta
        .as_ref()
        .ok_or_else(invalid)
        .and_then(|v| serde_json::from_value(v.clone()).map_err(|_| invalid()))?;
    let expected_env_json =
        canonical_json(&serde_json::to_value(&envelope).map_err(|_| invalid())?);
    let mirror_env_json =
        canonical_json(&serde_json::to_value(&ver_extra.envelope).map_err(|_| invalid())?);
    if ver_mirror.record_id != id
        || ver_mirror.record_version != i64::from(version)
        || ver_mirror.valid_from != valid_from
        || ver_mirror.valid_until != valid_until
        || ver_mirror.recorded_at != recorded_at
        || ver_mirror.recorded_until != recorded_until
        || ver_mirror.authority != authority
        || ver_mirror.inv_at != inv_at
        || ver_mirror.aad_version != AAD_VERSION_V2
        || ver_mirror.access != canonical_access
        || mirror_env_json != expected_env_json
        || ver_extra.inv_by != inv_by
        || ver_extra.inv_reason != inv_reason
        || ver_extra.superseded_by != superseded_by
    {
        return Err(invalid());
    }

    let ver_plain = Zeroizing::new(
        open_memory_part(
            rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V2,
                space_id,
                record_id: id,
                owner,
                part: MemorySealPart::Version(version),
                mirror_sha256: Some(&ver_sha),
            },
            &ver_blob,
        )
        .map_err(|_| invalid())?,
    );

    let body_val: Value = serde_json::from_slice(&body_plain).map_err(|_| invalid())?;
    let ver_val: Value = serde_json::from_slice(&ver_plain).map_err(|_| invalid())?;
    let canonical = canonical_json(&json!({
        "body": body_val,
        "version": ver_val,
    }));
    let plaintext_hash = ContentHash::of(canonical.as_bytes());
    let version_json = if ver_val.is_null() {
        None
    } else {
        Some(ver_plain)
    };

    Ok(OpenedArchivedMemory {
        body_json: body_plain,
        version_json,
        plaintext_hash,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::codec::{
        MemoryRecordExtra, MemoryVersionExtra, StoredObservation, canonical_actor_string,
        encode_memory_flags,
    };
    use crate::seal::{seal_memory_part, seal_mirror};
    use umbel_store::archive::base64url_encode;
    use umbel_store::memory::MemoryFlag;
    use umbel_store::{Actor, Envelope};

    fn sealed_v2_fixture() -> (DataKey, Value, BTreeMap<String, String>) {
        let rk = DataKey::from_bytes([0x42; 32]);
        let space_id = "main";
        let record_id = "mem_01";
        let owner = "human:ada";
        let access = vec!["space".to_owned()];
        let canonical_access = canonical_access_tokens(&access);
        let actor_val = json!({ "kind": "agent", "id": "bot" });
        let actor: Actor = serde_json::from_value(actor_val.clone()).unwrap();
        let agent_canonical = canonical_actor_string(Some(&actor)).unwrap();
        let flag = MemoryFlag::parse("hidden-text").unwrap();

        let rec_extra = MemoryRecordExtra {
            agent: Some(actor),
            supersedes: vec!["mem_00".to_owned()],
            observations: vec![StoredObservation {
                session: Some("sess-1".to_owned()),
                at: 1_700_000_000_000,
            }],
        };
        let rec_mirror = MemoryRecordMirror {
            record_id: record_id.to_owned(),
            class: "fact".to_owned(),
            owner: owner.to_owned(),
            project: Some("proj".to_owned()),
            agent_id: Some("bot".to_owned()),
            agent: agent_canonical,
            session: Some("sess-1".to_owned()),
            capture_key: Some("cap-1".to_owned()),
            content_hash: Some("sha256:aa".to_owned()),
            tags: Vec::new(),
            flags: encode_memory_flags(&[flag]),
            flagged: true,
            expires_at: 0,
            created_rev: 1,
            stored_bytes: 128,
            sensitivity: "normal".to_owned(),
            aad_version: AAD_VERSION_V2,
            access: canonical_access.clone(),
            meta: Some(serde_json::to_value(&rec_extra).unwrap()),
        };
        let (rec_mirror_blob, rec_sha) =
            seal_mirror(&rk, space_id, "memory_records", AAD_VERSION_V2, &rec_mirror).unwrap();
        let body_bytes = br#"{"subject":"s","text":"hello","tags":[],"contentHash":"sha256:aa"}"#;
        let body_blob = seal_memory_part(
            &rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V2,
                space_id,
                record_id,
                owner,
                part: MemorySealPart::Body,
                mirror_sha256: Some(&rec_sha),
            },
            body_bytes,
        )
        .unwrap();

        let env_val = json!({
            "version": 3,
            "origin": "user-stated",
            "space": "main",
            "observedAt": "2026-01-01T00:00:00Z",
            "authority": "person",
            "principal": "human:ada",
            "access": ["space"],
            "sensitivity": "internal"
        });
        let envelope = Envelope::from_value(env_val.clone()).unwrap();
        let ver_extra = MemoryVersionExtra {
            envelope,
            inv_by: Some("human:ada".to_owned()),
            inv_reason: Some("stale".to_owned()),
            superseded_by: Some("mem_02".to_owned()),
        };
        let ver_mirror = MemoryVersionMirror {
            record_id: record_id.to_owned(),
            record_version: 1,
            valid_from: 1_700_000_000_000,
            valid_until: None,
            recorded_at: 1_700_000_000_000,
            recorded_until: None,
            authority: "explicit".to_owned(),
            inv_at: Some(1_700_000_001_000),
            subject_tokens: 1,
            tags_tokens: 0,
            text_tokens: 1,
            aad_version: AAD_VERSION_V2,
            access: canonical_access,
            meta: Some(serde_json::to_value(&ver_extra).unwrap()),
        };
        let (ver_mirror_blob, ver_sha) = seal_mirror(
            &rk,
            space_id,
            "memory_versions",
            AAD_VERSION_V2,
            &ver_mirror,
        )
        .unwrap();
        let ver_blob = seal_memory_part(
            &rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V2,
                space_id,
                record_id,
                owner,
                part: MemorySealPart::Version(1),
                mirror_sha256: Some(&ver_sha),
            },
            b"null",
        )
        .unwrap();

        let metadata = json!({
            "class": "fact",
            "owner": owner,
            "project": "proj",
            "agentId": "bot",
            "agent": actor_val,
            "session": "sess-1",
            "captureKey": "cap-1",
            "flags": ["hidden-text"],
            "flagged": true,
            "expires": 0_i64,
            "createdRev": 1,
            "storedBytes": 128,
            "sensitivity": "normal",
            "access": ["space"],
            "supersedes": ["mem_00"],
            "observations": [{ "session": "sess-1", "at": 1_700_000_000_000_i64 }],
            "validFrom": 1_700_000_000_000_i64,
            "validUntil": null,
            "recordedAt": 1_700_000_000_000_i64,
            "recordedUntil": null,
            "authority": "explicit",
            "invAt": 1_700_000_001_000_i64,
            "invBy": "human:ada",
            "invReason": "stale",
            "supersededBy": "mem_02",
            "envelope": env_val,
        });
        let mut sealed = BTreeMap::new();
        sealed.insert("body".to_owned(), base64url_encode(&body_blob));
        sealed.insert("version".to_owned(), base64url_encode(&ver_blob));
        sealed.insert(
            "recordMirror".to_owned(),
            base64url_encode(&rec_mirror_blob),
        );
        sealed.insert(
            "versionMirror".to_owned(),
            base64url_encode(&ver_mirror_blob),
        );
        (rk, metadata, sealed)
    }

    #[test]
    fn open_archived_memory_v2_rejects_tampered_mirror_extra_and_flag_fields() {
        let (rk, base_meta, sealed) = sealed_v2_fixture();
        // Untampered metadata opens cleanly.
        open_archived_memory_v2("main", "mem_01", 1, &base_meta, &sealed, &rk)
            .expect("untampered AD v2 record must open");

        // Tampering any of the mirror-authenticated fields must fail with SealInvalid.
        let tampers: Vec<(&str, Value)> = vec![
            ("flags", json!([])),
            ("flagged", json!(false)),
            ("agent", json!({ "kind": "agent", "id": "evil" })),
            ("supersedes", json!(["mem_99"])),
            (
                "observations",
                json!([{ "session": "sess-evil", "at": 1_700_000_000_000_i64 }]),
            ),
            ("invBy", json!("human:evil")),
            ("invReason", json!("forged")),
            ("supersededBy", json!("mem_evil")),
            (
                "envelope",
                json!({
                    "version": 3,
                    "origin": "user-stated",
                    "space": "main",
                    "observedAt": "2026-01-01T00:00:00Z",
                    "authority": "person",
                    "principal": "human:evil",
                    "access": ["space"],
                    "sensitivity": "internal"
                }),
            ),
        ];
        for (field, replacement) in tampers {
            let mut meta = base_meta.clone();
            meta[field] = replacement;
            let err = open_archived_memory_v2("main", "mem_01", 1, &meta, &sealed, &rk)
                .err()
                .unwrap_or_else(|| panic!("tampering `{field}` must be rejected"));
            assert!(
                matches!(err, StoreError::SealInvalid { ref id } if id == "mem_01"),
                "tampering `{field}` returned {err:?}"
            );
        }

        // Removing `flagged` or `flags` entirely must also fail closed with SealInvalid so
        // downstream importers cannot default a flagged record to unflagged.
        for removed_field in ["flagged", "flags"] {
            let mut meta = base_meta.clone();
            meta.as_object_mut().unwrap().remove(removed_field);
            let err = open_archived_memory_v2("main", "mem_01", 1, &meta, &sealed, &rk)
                .err()
                .unwrap_or_else(|| panic!("removing `{removed_field}` must be rejected"));
            assert!(
                matches!(err, StoreError::SealInvalid { ref id } if id == "mem_01"),
                "removing `{removed_field}` returned {err:?}"
            );
        }
    }
}
