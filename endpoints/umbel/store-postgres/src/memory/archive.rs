//! Deferred key rebinding and pending-record resealing helpers for `umbel-store-postgres`
//! (phase 6 specification, sections 4.9, 6.1 and 6.2; D82, D143).

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::StoreError;
use umbel_store::archive::base64url_decode;

use crate::error::map_pg_error;
use crate::mirrors::{MemoryKeyMirror, MemoryRecordMirror, MemoryVersionMirror};
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, EpochKey, LookupDomain, LookupKey, MemoryAad, MemorySealPart,
    access_lookups, canonical_access_tokens, derive_partition_lookup_key, lookup_value,
    open_memory_part, open_mirror, partition_id_lookup, partition_lookup_value, seal_mirror,
    unwrap_data_key,
};
use crate::space::EpochKeyMap;

use super::codec::{
    KEY_SELECT, MemoryVersionExtra, PendingKeyMirror, RECORD_SELECT_ALIASED,
    VERSION_SELECT_ALIASED, epoch_to_i64, is_pending_mirror, is_v1_epoch_envelope, lookup_epoch,
    merge_version_sealed, mirror_requires_v1_envelope, open_pending_mirror,
    open_pending_record_row, open_pending_version_row, parse_version_i64, seal_memory_record_row,
    seal_memory_version_row, seal_pending_mirror, tokenize_body_columns, unwrap_v1_blob_pending,
    wrap_v1_blob_keyed, wrap_v1_blob_pending,
};
use super::write::{insert_memory_terms_for_columns, upsert_partition};

/// Bind pending imported memory rows after keys have been carried into `ctx`'s keyring (e.g.
/// `pg_carry_keys` in conformance tests or `store-restore --keys`), preserving exact wrapped keys
/// and sealed body/version ciphertexts while sealing mirrors under each record's `DataKey` and
/// rebuilding `memory_terms`. Any pending row whose source epoch is still absent/destroyed is
/// re-sealed onto `(new_cur_ep, new_ek, new_lk)` so the target space stays consistent.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn bind_pending_memory_rows(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    old_keys: &EpochKeyMap,
    old_epoch: u64,
    new_cur_ep: u64,
    new_ek: &EpochKey,
    new_lk: &LookupKey,
    keys: &EpochKeyMap,
) -> Result<(), StoreError> {
    let (old_ek, _) = lookup_epoch(old_keys, old_epoch)?;
    let key_rows = tx
        .query(&format!("SELECT {KEY_SELECT} FROM {s}.memory_keys"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    for kr in key_rows {
        let old_lookup: Vec<u8> = kr.get(0);
        let wrapped_key: Vec<u8> = kr.get(4);
        let mirror_blob: Vec<u8> = kr.get(5);
        if !is_pending_mirror(&mirror_blob) {
            continue;
        }

        let (pending_key, _) = open_pending_mirror::<PendingKeyMirror>(
            old_ek,
            space_id,
            old_epoch,
            "memory_keys",
            AAD_VERSION_V2,
            &mirror_blob,
        )?;
        let source_epoch = pending_key.source_epoch;
        let canonical_access = canonical_access_tokens(&pending_key.access);

        let Some((ek_row, lk_row)) = keys.get(&source_epoch) else {
            // Source epoch is still destroyed/unavailable: move the pending key/record/versions
            // onto `(new_cur_ep, new_ek, new_lk)` so rotation and `check()` remain healthy.
            reseal_pending_record_unit(
                tx,
                s,
                space_id,
                old_keys,
                new_cur_ep,
                new_ek,
                new_lk,
                &old_lookup,
                Some(&pending_key),
            )
            .await?;
            continue;
        };

        let new_lookup = lookup_value(
            lk_row,
            LookupDomain::MemoryRecord,
            pending_key.record_id.as_bytes(),
        );
        let rk = unwrap_data_key(
            ek_row,
            space_id,
            source_epoch,
            "memory_keys",
            &new_lookup,
            &wrapped_key,
        )
        .map_err(|_| StoreError::SealInvalid {
            id: pending_key.record_id.clone(),
        })?;

        let new_pid = partition_id_lookup(lk_row, &canonical_access);
        let new_access = access_lookups(lk_row, &canonical_access);
        let ep_i64 = epoch_to_i64(source_epoch)?;

        upsert_partition(
            tx,
            s,
            space_id,
            source_epoch,
            ek_row,
            lk_row,
            &canonical_access,
        )
        .await?;

        // Update `memory_keys` preserving exact `wrapped_key` and `source_epoch`.
        let key_mirror = MemoryKeyMirror {
            record_id: pending_key.record_id.clone(),
            access: canonical_access.clone(),
        };
        let (key_sm, _) = seal_mirror(&rk, space_id, "memory_keys", AAD_VERSION_V2, &key_mirror)?;
        tx.execute(
            &format!(
                "UPDATE {s}.memory_keys \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, access = $4, sealed_mirror = $5 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $6"
            ),
            &[&new_lookup, &new_pid, &ep_i64, &new_access, &key_sm, &old_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        // Bind `memory_records` row.
        let rec_row_opt = tx
            .query_opt(
                &format!(
                    "SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r \
                     WHERE r.record_lookup OPERATOR(pg_catalog.=) $1"
                ),
                &[&old_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let Some(rec_row) = rec_row_opt else {
            continue;
        };
        let rec_aad: i16 = rec_row.get(18);
        let sealed_record: Vec<u8> = rec_row.get(20);
        let rec_sm_blob: Vec<u8> = rec_row.get(21);
        let (mut rec_mirror, _) = open_pending_mirror::<MemoryRecordMirror>(
            old_ek,
            space_id,
            old_epoch,
            "memory_records",
            rec_aad,
            &rec_sm_blob,
        )?;

        // Extract any archived AD v2 `recordMirror` saved inside the pending mirror's meta.
        let archived_rec_sm: Option<Vec<u8>> = rec_mirror
            .meta
            .as_mut()
            .and_then(Value::as_object_mut)
            .and_then(|m| m.remove("_archivedRecordMirror"))
            .and_then(|v| v.as_str().map(str::to_owned))
            .map(|b64| base64url_decode(&b64))
            .transpose()?;

        let (effective_rec_mirror, exact_rec_sm, body_plain, stored_body_blob) =
            if rec_aad == AAD_VERSION_V2 {
                let arch_sm = archived_rec_sm.ok_or_else(|| StoreError::SealInvalid {
                    id: rec_mirror.record_id.clone(),
                })?;
                let (opened_m, sha) = open_mirror::<MemoryRecordMirror>(
                    &rk,
                    space_id,
                    "memory_records",
                    AAD_VERSION_V2,
                    &arch_sm,
                )?;
                super::archive_import::verify_archived_record_mirror(
                    &rec_mirror.record_id,
                    &opened_m,
                    &rec_mirror,
                )?;
                let plain = open_memory_part(
                    &rk,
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
                    old_ek,
                    space_id,
                    old_epoch,
                    "memory_records",
                    &rec_mirror.record_id,
                    0,
                    &sealed_record,
                    rec_req_env,
                )?;
                let plain = open_memory_part(
                    &rk,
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
                    &rk,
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
            source_epoch,
            lk_row,
            &rk,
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

        // Bind all `memory_versions` rows for this record and insert `memory_terms`.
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
        let new_pk = derive_partition_lookup_key(lk_row, &canonical_access);
        for vrow in ver_rows {
            let ver_num: i64 = vrow.get(1);
            let ver_aad: i16 = vrow.get(13);
            let ver_blob: Vec<u8> = vrow.get(15);
            let ver_sm_blob: Vec<u8> = vrow.get(16);
            let (mut ver_mirror, _) = open_pending_mirror::<MemoryVersionMirror>(
                old_ek,
                space_id,
                old_epoch,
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
                    &rk,
                    space_id,
                    "memory_versions",
                    AAD_VERSION_V2,
                    &arch_vsm,
                )?;
                super::archive_import::verify_archived_version_mirror(
                    &rec_mirror.record_id,
                    &opened_vm,
                    &ver_mirror,
                )?;
                (opened_vm, Some(arch_vsm), Some(sha))
            } else {
                (ver_mirror, None, None)
            };

            // Authenticate version ciphertext before committing.
            let ver_u32 = parse_version_i64(ver_num)?;
            let raw_ver_blob = if effective_vm.aad_version == AAD_VERSION_V1 {
                let ver_req_env = mirror_requires_v1_envelope(effective_vm.meta.as_ref())
                    || mirror_requires_v1_envelope(rec_mirror.meta.as_ref());
                unwrap_v1_blob_pending(
                    old_ek,
                    space_id,
                    old_epoch,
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
                    &rk,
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
                    &rk,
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
                source_epoch,
                lk_row,
                &rk,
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
    }

    // Re-seal any remaining pending `memory_records` without a `memory_keys` row (Keyfile/None).
    let orphan_recs = tx
        .query(
            &format!(
                "SELECT r.record_lookup, r.sealed_mirror FROM {s}.memory_records r \
                 WHERE NOT EXISTS ( \
                     SELECT 1 FROM {s}.memory_keys k \
                     WHERE k.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                 )"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in orphan_recs {
        let old_lookup: Vec<u8> = row.get(0);
        let rec_sm: Vec<u8> = row.get(1);
        if is_pending_mirror(&rec_sm) {
            reseal_pending_record_unit(
                tx,
                s,
                space_id,
                old_keys,
                new_cur_ep,
                new_ek,
                new_lk,
                &old_lookup,
                None,
            )
            .await?;
        }
    }

    Ok(())
}

/// Re-seal an unreadable pending record unit (optional pending `memory_keys` row + pending
/// `memory_records` row + all pending `memory_versions` rows) from its old epoch in `old_keys` to
/// `new_epoch`, verifying every plain column and preserving wrapped keys and sealed ciphertexts.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn reseal_pending_record_unit(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    old_keys: &EpochKeyMap,
    new_epoch: u64,
    new_ek: &EpochKey,
    new_lk: &LookupKey,
    old_lookup: &[u8],
    pending_key: Option<&PendingKeyMirror>,
) -> Result<u64, StoreError> {
    let mut updated = 0u64;
    let new_ep_i64 = epoch_to_i64(new_epoch)?;

    let rec_row_opt = tx
        .query_opt(
            &format!(
                "SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r \
                 WHERE r.record_lookup OPERATOR(pg_catalog.=) $1 FOR UPDATE"
            ),
            &[&old_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let (record_id, canonical_access, opened_rec_opt) = if let Some(ref rec_row) = rec_row_opt {
        let opened = open_pending_record_row(rec_row, 0, space_id, old_keys)?;
        let canonical = canonical_access_tokens(&opened.mirror.access);
        let id = opened.mirror.record_id.clone();
        (id, canonical, Some(opened))
    } else if let Some(pk_m) = pending_key {
        let canonical = canonical_access_tokens(&pk_m.access);
        (pk_m.record_id.clone(), canonical, None)
    } else {
        return Ok(0);
    };

    upsert_partition(
        tx,
        s,
        space_id,
        new_epoch,
        new_ek,
        new_lk,
        &canonical_access,
    )
    .await?;
    let new_lookup = lookup_value(new_lk, LookupDomain::MemoryRecord, record_id.as_bytes());
    let new_pid = partition_id_lookup(new_lk, &canonical_access);
    let new_access = access_lookups(new_lk, &canonical_access);

    if let Some(pk_m) = pending_key {
        let (new_key_sm, _) = seal_pending_mirror(
            new_ek,
            space_id,
            new_epoch,
            "memory_keys",
            AAD_VERSION_V2,
            pk_m,
        )?;
        tx.execute(
            &format!(
                "UPDATE {s}.memory_keys \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, access = $4, sealed_mirror = $5 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $6"
            ),
            &[
                &new_lookup,
                &new_pid,
                &new_ep_i64,
                &new_access,
                &new_key_sm,
                &old_lookup,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        updated += 1;
    }

    if let Some(opened_rec) = opened_rec_opt {
        let rec_mirror = opened_rec.mirror;
        let rec_aad = rec_mirror.aad_version;
        let rec_req_env = mirror_requires_v1_envelope(rec_mirror.meta.as_ref());
        let new_sealed_record = if rec_aad == AAD_VERSION_V1
            && (rec_req_env || is_v1_epoch_envelope(&opened_rec.sealed_record))
        {
            let (old_rec_ek, _) = lookup_epoch(old_keys, opened_rec.epoch)?;
            let raw = unwrap_v1_blob_pending(
                old_rec_ek,
                space_id,
                opened_rec.epoch,
                "memory_records",
                &rec_mirror.record_id,
                0,
                &opened_rec.sealed_record,
                rec_req_env,
            )?;
            wrap_v1_blob_pending(
                new_ek,
                space_id,
                new_epoch,
                "memory_records",
                &rec_mirror.record_id,
                0,
                &raw,
            )?
        } else {
            opened_rec.sealed_record
        };
        let new_pk = derive_partition_lookup_key(new_lk, &canonical_access);
        let new_owner = lookup_value(new_lk, LookupDomain::Owner, rec_mirror.owner.as_bytes());
        let new_proj = rec_mirror.project.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeProject, v.as_bytes())
        });
        let new_aid = rec_mirror.agent_id.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeAgentId, v.as_bytes())
        });
        let new_ag = rec_mirror
            .agent
            .as_deref()
            .map(|v| partition_lookup_value(&new_pk, LookupDomain::MemoryScopeAgent, v.as_bytes()));
        let new_sess = rec_mirror.session.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeSession, v.as_bytes())
        });
        let new_cap = rec_mirror.capture_key.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeCaptureKey, v.as_bytes())
        });
        let (new_rec_sm, _) = seal_pending_mirror(
            new_ek,
            space_id,
            new_epoch,
            "memory_records",
            rec_aad,
            &rec_mirror,
        )?;
        tx.execute(
            &format!(
                "UPDATE {s}.memory_records \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, owner_lookup = $4, \
                     project_lookup = $5, agent_id_lookup = $6, agent_lookup = $7, \
                     session_lookup = $8, capture_key_lookup = $9, access = $10, \
                     sealed_record = $11, sealed_mirror = $12 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $13"
            ),
            &[
                &new_lookup,
                &new_pid,
                &new_ep_i64,
                &new_owner,
                &new_proj,
                &new_aid,
                &new_ag,
                &new_sess,
                &new_cap,
                &new_access,
                &new_sealed_record,
                &new_rec_sm,
                &old_lookup,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        updated += 1;

        let ver_rows = tx
            .query(
                &format!(
                    "SELECT {VERSION_SELECT_ALIASED} FROM {s}.memory_versions v \
                     WHERE v.record_lookup OPERATOR(pg_catalog.=) $1 \
                     ORDER BY v.record_version ASC FOR UPDATE"
                ),
                &[&old_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for vrow in ver_rows {
            let opened_v = open_pending_version_row(&vrow, 0, space_id, old_keys)?;
            let ver_num = opened_v.mirror.record_version;
            let ver_u32 = parse_version_i64(ver_num)?;
            let ver_aad = opened_v.mirror.aad_version;
            let ver_req_env =
                mirror_requires_v1_envelope(opened_v.mirror.meta.as_ref()) || rec_req_env;
            let new_sealed_ver = if ver_aad == AAD_VERSION_V1
                && (ver_req_env || is_v1_epoch_envelope(&opened_v.sealed_version))
            {
                let (old_ver_ek, _) = lookup_epoch(old_keys, opened_v.epoch)?;
                let raw = unwrap_v1_blob_pending(
                    old_ver_ek,
                    space_id,
                    opened_v.epoch,
                    "memory_versions",
                    &opened_v.mirror.record_id,
                    u64::from(ver_u32),
                    &opened_v.sealed_version,
                    ver_req_env,
                )?;
                wrap_v1_blob_pending(
                    new_ek,
                    space_id,
                    new_epoch,
                    "memory_versions",
                    &opened_v.mirror.record_id,
                    u64::from(ver_u32),
                    &raw,
                )?
            } else {
                opened_v.sealed_version
            };
            let (new_ver_sm, _) = seal_pending_mirror(
                new_ek,
                space_id,
                new_epoch,
                "memory_versions",
                ver_aad,
                &opened_v.mirror,
            )?;
            tx.execute(
                &format!(
                    "UPDATE {s}.memory_versions \
                     SET record_lookup = $1, partition_id = $2, epoch = $3, access = $4, \
                         sealed_version = $5, sealed_mirror = $6 \
                     WHERE record_lookup OPERATOR(pg_catalog.=) $7 \
                       AND record_version OPERATOR(pg_catalog.=) $8"
                ),
                &[
                    &new_lookup,
                    &new_pid,
                    &new_ep_i64,
                    &new_access,
                    &new_sealed_ver,
                    &new_ver_sm,
                    &old_lookup,
                    &ver_num,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            updated += 1;
        }
    }

    Ok(updated)
}

pub(crate) use super::check::check_memory_in_tx;
