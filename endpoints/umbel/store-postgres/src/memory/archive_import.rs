//! Archived memory row verification, insertion, and in-transaction single-record binding helpers
//! shared across streaming import ([`super::archive_import_stream`]), deferred key binding
//! ([`super::archive_bind`]), and key-carry rebinding ([`super::archive`]).

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::StoreError;
use umbel_store::archive::base64url_decode;

use crate::error::map_pg_error;
use crate::mirrors::{MemoryKeyMirror, MemoryRecordMirror, MemoryVersionMirror};
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, MemoryAad,
    MemorySealPart, access_lookups, canonical_access_tokens, derive_partition_lookup_key,
    lookup_value, open_memory_part, open_mirror, partition_id_lookup, partition_lookup_value,
    seal_mirror, wrap_data_key,
};
use crate::space::EpochKeyMap;
use crate::tx::HeadRow;

use super::codec::{
    MemoryVersionExtra, PendingKeyMirror, RECORD_SELECT_ALIASED, VERSION_SELECT_ALIASED,
    epoch_to_i64, lookup_epoch, merge_version_sealed, mirror_requires_v1_envelope,
    open_memory_record_row, open_pending_mirror, parse_version_i64, seal_memory_record_row,
    seal_memory_version_row, seal_pending_mirror, tokenize_body_columns, unwrap_v1_blob_keyed,
    unwrap_v1_blob_pending, wrap_v1_blob_keyed, wrap_v1_blob_pending,
};
use super::write::{
    insert_memory_terms_for_columns, insert_sealed_memory_record, insert_sealed_memory_version,
    upsert_partition,
};

/// Verify that an authenticated AD v2 `memory_records` mirror agrees on every plain column with
/// the archive item's unsealed metadata.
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

/// Verify that an authenticated AD v2 `memory_versions` mirror agrees on every plain column with
/// the archive item's unsealed metadata.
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

/// Authenticate and insert one live `memory_keys` + `memory_records` pair inside `tx`, returning
/// `(target_ep, tok_counts, cols)`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_live_memory_record_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    keys: &EpochKeyMap,
    id: &str,
    owner: &str,
    aad_v: i16,
    orig_stored_bytes: i64,
    canonical_access: &[String],
    key_epoch: u64,
    preserve_wrapped: bool,
    wrapped_bytes: Option<Vec<u8>>,
    rk: &DataKey,
    body_blob: Vec<u8>,
    archived_rec_mirror_blob: Option<Vec<u8>>,
    rec_mirror: &MemoryRecordMirror,
) -> Result<(u64, [i32; 3], [Vec<String>; 3]), StoreError> {
    let (target_ep, ek_row, lk_row) = if preserve_wrapped {
        let (e, l) = lookup_epoch(keys, key_epoch)?;
        (key_epoch, e, l)
    } else {
        (cur_ep, ek_cur, lk_cur)
    };
    upsert_partition(tx, s, space_id, target_ep, ek_row, lk_row, canonical_access).await?;

    let key_lookup = lookup_value(lk_row, LookupDomain::MemoryRecord, id.as_bytes());
    let wk = if preserve_wrapped {
        wrapped_bytes.ok_or_else(|| {
            StoreError::Corrupt("wrapped bytes missing for unwrapped memory key".to_owned())
        })?
    } else {
        wrap_data_key(ek_row, space_id, target_ep, "memory_keys", &key_lookup, rk)?
    };
    let key_pid = partition_id_lookup(lk_row, canonical_access);
    let key_acc = access_lookups(lk_row, canonical_access);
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
        &[&key_lookup, &key_pid, &ep_i64, &key_acc, &wk, &key_sm],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let (final_rec_mirror, final_sm_blob, body_plain) = if aad_v == AAD_VERSION_V2 {
        let arch_sm = archived_rec_mirror_blob
            .ok_or_else(|| StoreError::SealInvalid { id: id.to_owned() })?;
        let (opened_m, sha) = open_mirror::<MemoryRecordMirror>(
            rk,
            space_id,
            "memory_records",
            AAD_VERSION_V2,
            &arch_sm,
        )?;
        verify_archived_record_mirror(id, &opened_m, rec_mirror)?;
        let plain = open_memory_part(
            rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V2,
                space_id,
                record_id: id,
                owner,
                part: MemorySealPart::Body,
                mirror_sha256: Some(&sha),
            },
            &body_blob,
        )
        .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })?;
        (opened_m, Some(arch_sm), plain)
    } else {
        let plain = open_memory_part(
            rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V1,
                space_id,
                record_id: id,
                owner,
                part: MemorySealPart::Body,
                mirror_sha256: None,
            },
            &body_blob,
        )
        .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })?;
        (rec_mirror.clone(), None, plain)
    };

    let parsed = super::codec::parse_body_plain(id, &body_plain)?;
    let mut effective_mirror = final_rec_mirror;
    let stored_body_blob = if aad_v == AAD_VERSION_V1 {
        effective_mirror.content_hash = Some(parsed.content_hash.as_str().to_owned());
        effective_mirror.tags = canonical_access_tokens(&parsed.tags);
        let wrapped = wrap_v1_blob_keyed(rk, space_id, "memory_records", id, 0, &body_blob)?;
        let bucketed = i64::try_from(wrapped.len())
            .map_err(|_| StoreError::TooLarge("stored_bytes overflow".to_owned()))?;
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
    if let Some(exact_sm) = final_sm_blob {
        sealed_rec.sealed_mirror = exact_sm;
    }
    insert_sealed_memory_record(tx, s, &sealed_rec).await?;
    Ok((target_ep, tok_counts, cols))
}

/// Insert one epoch-sealed pending `memory_records` row (and optional pending `memory_keys` row)
/// inside `tx`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_pending_memory_record_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    id: &str,
    owner: &str,
    aad_v: i16,
    orig_stored_bytes: i64,
    canonical_access: &[String],
    key_epoch: u64,
    wrapped_bytes: Option<&[u8]>,
    keyfile_store_id: Option<String>,
    archived_rec_mirror_b64: Option<&str>,
    source_archive_digest: Option<&str>,
    body_blob: Vec<u8>,
    mut extra_val: Value,
    mut rec_mirror: MemoryRecordMirror,
) -> Result<(), StoreError> {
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
        let bucketed = i64::try_from(wrapped.len())
            .map_err(|_| StoreError::TooLarge("stored_bytes overflow".to_owned()))?;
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
        if let Some(arch_b64) = archived_rec_mirror_b64 {
            obj_map.insert(
                "_archivedRecordMirror".to_owned(),
                Value::String(arch_b64.to_owned()),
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
    upsert_partition(tx, s, space_id, cur_ep, ek_cur, lk_cur, canonical_access).await?;
    let rec_lookup_cur = lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
    let pid_cur = partition_id_lookup(lk_cur, canonical_access);
    let acc_cur = access_lookups(lk_cur, canonical_access);
    let cur_i64 = epoch_to_i64(cur_ep)?;

    if let Some(wk) = wrapped_bytes {
        insert_pending_memory_key_row(
            tx,
            s,
            space_id,
            cur_ep,
            ek_cur,
            lk_cur,
            id,
            canonical_access,
            key_epoch,
            wk,
        )
        .await?;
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
    let proj_l = rec_mirror
        .project
        .as_deref()
        .map(|v| partition_lookup_value(&pk_cur, LookupDomain::MemoryScopeProject, v.as_bytes()));
    let aid_l = rec_mirror
        .agent_id
        .as_deref()
        .map(|v| partition_lookup_value(&pk_cur, LookupDomain::MemoryScopeAgentId, v.as_bytes()));
    let ag_l = rec_mirror
        .agent
        .as_deref()
        .map(|v| partition_lookup_value(&pk_cur, LookupDomain::MemoryScopeAgent, v.as_bytes()));
    let sess_l = rec_mirror
        .session
        .as_deref()
        .map(|v| partition_lookup_value(&pk_cur, LookupDomain::MemoryScopeSession, v.as_bytes()));
    let cap_l = rec_mirror.capture_key.as_deref().map(|v| {
        partition_lookup_value(&pk_cur, LookupDomain::MemoryScopeCaptureKey, v.as_bytes())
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
    Ok(())
}

/// Authenticate and insert one live `memory_versions` row and its `memory_terms` postings inside
/// `tx`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_live_memory_version_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    row_ep: u64,
    rk: &DataKey,
    id: &str,
    owner: &str,
    version: u32,
    aad_v: i16,
    canonical_access: &[String],
    ver_blob: Vec<u8>,
    archived_ver_mirror_blob: Option<Vec<u8>>,
    ver_mirror: MemoryVersionMirror,
    cols: Option<&[Vec<String>; 3]>,
) -> Result<(), StoreError> {
    let (_, lk_row) = lookup_epoch(keys, row_ep)?;
    let (effective_vm, exact_vsm, ver_sha) = if aad_v == AAD_VERSION_V2 {
        let arch_vsm = archived_ver_mirror_blob
            .ok_or_else(|| StoreError::SealInvalid { id: id.to_owned() })?;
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

    if effective_vm.aad_version >= AAD_VERSION_V2 && ver_blob.is_empty() {
        return Err(StoreError::SealInvalid { id: id.to_owned() });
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
                owner,
                part: MemorySealPart::Version(version),
                mirror_sha256: ver_sha.as_ref(),
            },
            &ver_blob,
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
        owner,
        &effective_vm,
        None,
        Some(stored_ver_blob),
    )?;
    if let Some(vsm) = exact_vsm {
        sealed_ver.sealed_mirror = vsm;
    }
    insert_sealed_memory_version(tx, s, &sealed_ver).await?;

    if let Some(cols) = cols {
        let pk = derive_partition_lookup_key(lk_row, canonical_access);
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
    Ok(())
}

/// Insert one epoch-sealed pending `memory_versions` row inside `tx`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_pending_memory_version_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    id: &str,
    version: u32,
    aad_v: i16,
    canonical_access: &[String],
    ver_blob: Vec<u8>,
    archived_ver_mirror_b64: Option<&str>,
    mut ver_extra_val: Value,
    mut ver_mirror: MemoryVersionMirror,
) -> Result<(), StoreError> {
    if let Some(arch_b64) = archived_ver_mirror_b64
        && let Some(obj_map) = ver_extra_val.as_object_mut()
    {
        obj_map.insert(
            "_archivedVersionMirror".to_owned(),
            Value::String(arch_b64.to_owned()),
        );
        ver_mirror.meta = Some(ver_extra_val);
    }
    let rec_lookup_cur = lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
    let pid_cur = partition_id_lookup(lk_cur, canonical_access);
    let acc_cur = access_lookups(lk_cur, canonical_access);
    let cur_i64 = epoch_to_i64(cur_ep)?;
    let stored_ver_blob = if aad_v == AAD_VERSION_V1 {
        wrap_v1_blob_pending(
            ek_cur,
            space_id,
            cur_ep,
            "memory_versions",
            id,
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
    Ok(())
}

/// Insert one epoch-sealed pending `memory_keys` row inside `tx`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_pending_memory_key_row(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    id: &str,
    canonical_access: &[String],
    source_epoch: u64,
    wk: &[u8],
) -> Result<(), StoreError> {
    let rec_lookup_cur = lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
    let pid_cur = partition_id_lookup(lk_cur, canonical_access);
    let acc_cur = access_lookups(lk_cur, canonical_access);
    let cur_i64 = epoch_to_i64(cur_ep)?;
    let pending_key = PendingKeyMirror {
        record_id: id.to_owned(),
        access: canonical_access.to_vec(),
        source_epoch,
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
    Ok(())
}

/// Attach `_archivedKeyfileStoreId` to an already-inserted pending `memory_records` row when its
/// `ArchiveItem::MemoryKey::Keyfile` arrives later in the stream.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn attach_keyfile_store_id_to_pending_record(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    id: &str,
    store_id: &str,
) -> Result<(), StoreError> {
    let rec_lookup_cur = lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
    let Some(row) = tx
        .query_opt(
            &format!(
                "SELECT aad_version, sealed_mirror FROM {s}.memory_records \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $1"
            ),
            &[&rec_lookup_cur],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    else {
        return Ok(());
    };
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
            Value::String(store_id.to_owned()),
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
        &[&new_sm, &rec_lookup_cur],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Bind one pending memory record + all of its already-inserted pending versions in place inside
/// the import transaction once its `ArchiveItem::MemoryKey::Wrapped` unwraps under `keys`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn bind_single_pending_record_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    head: &HeadRow,
    keys: &EpochKeyMap,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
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

    let old_lookup = lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
    let new_lookup = lookup_value(lk_row, LookupDomain::MemoryRecord, id.as_bytes());
    let wk = if preserve_wrapped {
        wrapped_bytes.to_vec()
    } else {
        wrap_data_key(ek_row, space_id, target_ep, "memory_keys", &new_lookup, rk)?
    };
    let key_pid = partition_id_lookup(lk_row, canonical_access);
    let key_acc = access_lookups(lk_row, canonical_access);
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
        &[&new_lookup, &key_pid, &ep_i64, &key_acc, &wk, &key_sm],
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
            let arch_sm = archived_rec_sm.ok_or_else(|| StoreError::SealInvalid {
                id: rec_mirror.record_id.clone(),
            })?;
            let (opened_m, sha) = open_mirror::<MemoryRecordMirror>(
                rk,
                space_id,
                "memory_records",
                AAD_VERSION_V2,
                &arch_sm,
            )?;
            verify_archived_record_mirror(&rec_mirror.record_id, &opened_m, &rec_mirror)?;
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
            .map_err(|_| StoreError::SealInvalid {
                id: opened_m.record_id.clone(),
            })?;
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
            .map_err(|_| StoreError::SealInvalid {
                id: rec_mirror.record_id.clone(),
            })?;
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
    let mut rec_mirror = effective_rec_mirror;

    let parsed = super::codec::parse_body_plain(&rec_mirror.record_id, &body_plain)?;
    if rec_aad == AAD_VERSION_V1 {
        rec_mirror.content_hash = Some(parsed.content_hash.as_str().to_owned());
        rec_mirror.tags = canonical_access_tokens(&parsed.tags);
        rec_mirror.stored_bytes = i64::try_from(stored_body_blob.len())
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
        &rec_mirror,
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

    let ver_rows = tx
        .query(
            &format!(
                "SELECT {VERSION_SELECT_ALIASED} FROM {s}.memory_versions v \
                 WHERE v.record_lookup OPERATOR(pg_catalog.=) $1 \
                 ORDER BY v.record_version ASC"
            ),
            &[&old_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let new_pk = derive_partition_lookup_key(lk_row, canonical_access);
    for vrow in ver_rows {
        let ver_num: i64 = vrow.get(1);
        let ver_aad: i16 = vrow.get(13);
        let ver_blob: Vec<u8> = vrow.get(15);
        let ver_sm_blob: Vec<u8> = vrow.get(16);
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
            let arch_vsm = archived_ver_sm.ok_or_else(|| StoreError::SealInvalid {
                id: rec_mirror.record_id.clone(),
            })?;
            let (opened_vm, sha) = open_mirror::<MemoryVersionMirror>(
                rk,
                space_id,
                "memory_versions",
                AAD_VERSION_V2,
                &arch_vsm,
            )?;
            verify_archived_version_mirror(&rec_mirror.record_id, &opened_vm, &ver_mirror)?;
            (opened_vm, Some(arch_vsm), Some(sha))
        } else {
            (ver_mirror, None, None)
        };

        let ver_u32 = parse_version_i64(ver_num)?;
        let raw_ver_blob = if effective_vm.aad_version == AAD_VERSION_V1 {
            let ver_req_env = mirror_requires_v1_envelope(effective_vm.meta.as_ref())
                || mirror_requires_v1_envelope(rec_mirror.meta.as_ref());
            unwrap_v1_blob_pending(
                ek_cur,
                space_id,
                cur_ep,
                "memory_versions",
                &effective_vm.record_id,
                u64::from(ver_u32),
                &ver_blob,
                ver_req_env,
            )?
        } else {
            ver_blob
        };
        if effective_vm.aad_version >= AAD_VERSION_V2 && raw_ver_blob.is_empty() {
            return Err(StoreError::SealInvalid {
                id: rec_mirror.record_id.clone(),
            });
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
                    owner: &rec_mirror.owner,
                    part: MemorySealPart::Version(ver_u32),
                    mirror_sha256: ver_sha.as_ref(),
                },
                &raw_ver_blob,
            )
            .map_err(|_| StoreError::SealInvalid {
                id: rec_mirror.record_id.clone(),
            })?;
            Some(plain)
        };
        let effective_ver_extra: MemoryVersionExtra = effective_vm
            .meta
            .as_ref()
            .ok_or_else(|| StoreError::SealInvalid {
                id: rec_mirror.record_id.clone(),
            })
            .and_then(|v| {
                serde_json::from_value(v.clone()).map_err(|_| StoreError::SealInvalid {
                    id: rec_mirror.record_id.clone(),
                })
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
                &effective_vm.record_id,
                u64::from(ver_u32),
                &raw_ver_blob,
            )?
        } else {
            raw_ver_blob
        };

        let mut sealed_v = seal_memory_version_row(
            space_id,
            target_ep,
            lk_row,
            rk,
            &rec_mirror.owner,
            &effective_vm,
            None,
            Some(stored_ver_blob),
        )?;
        if let Some(vsm) = exact_vsm {
            sealed_v.sealed_mirror = vsm;
        }
        tx.execute(
            &format!(
                "UPDATE {s}.memory_versions \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, \
                     subject_tokens = $4, tags_tokens = $5, text_tokens = $6, \
                     access = $7, sealed_version = $8, sealed_mirror = $9 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $10 \
                   AND record_version OPERATOR(pg_catalog.=) $11"
            ),
            &[
                &sealed_v.record_lookup,
                &sealed_v.partition_id,
                &sealed_v.epoch_i64,
                &sealed_v.subject_tokens,
                &sealed_v.tags_tokens,
                &sealed_v.text_tokens,
                &sealed_v.access,
                &sealed_v.sealed_version,
                &sealed_v.sealed_mirror,
                &old_lookup,
                &ver_num,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        insert_memory_terms_for_columns(
            tx,
            s,
            &sealed_v.record_lookup,
            ver_num,
            &sealed_v.partition_id,
            sealed_v.epoch_i64,
            &sealed_v.access,
            &new_pk,
            &cols,
        )
        .await?;
    }

    Ok((target_ep, tok_counts, cols))
}

/// Re-derive tokenized body columns for an already-inserted live `memory_records` row when a
/// non-canonical stream interleaves additional versions of an earlier record after `last_cols`
/// moved on to a newer record.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn load_live_record_cols_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    row_ep: u64,
    rk: &DataKey,
    id: &str,
) -> Result<[Vec<String>; 3], StoreError> {
    let (_, lk_row) = lookup_epoch(keys, row_ep)?;
    let rec_lookup = lookup_value(lk_row, LookupDomain::MemoryRecord, id.as_bytes());
    let row = tx
        .query_one(
            &format!(
                "SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r \
                 WHERE r.record_lookup OPERATOR(pg_catalog.=) $1"
            ),
            &[&rec_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let rec = open_memory_record_row(&row, 0, space_id, keys, rk)?;
    let raw_body = if rec.mirror.aad_version == AAD_VERSION_V1 {
        let req_env = mirror_requires_v1_envelope(rec.mirror.meta.as_ref());
        unwrap_v1_blob_keyed(
            rk,
            space_id,
            "memory_records",
            &rec.mirror.record_id,
            0,
            &rec.sealed_record,
            req_env,
        )?
    } else {
        rec.sealed_record
    };
    let body_plain = open_memory_part(
        rk,
        &MemoryAad {
            aad_version: rec.mirror.aad_version,
            space_id,
            record_id: &rec.mirror.record_id,
            owner: &rec.mirror.owner,
            part: MemorySealPart::Body,
            mirror_sha256: (rec.mirror.aad_version == AAD_VERSION_V2).then_some(&rec.mirror_sha256),
        },
        &raw_body,
    )
    .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })?;
    let parsed = super::codec::parse_body_plain(id, &body_plain)?;
    Ok(tokenize_body_columns(
        &parsed.subject,
        &parsed.tags,
        &parsed.text,
    ))
}
