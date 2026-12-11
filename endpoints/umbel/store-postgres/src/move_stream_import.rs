//! Atomic move-bound streaming importer for PostgreSQL space moves (section 6.3).
//!
//! Consumes an iterator of validated [`ArchiveItem`]s directly into one ACID write transaction
//! holding `RotationLease` + `<schema>.head FOR UPDATE`, verifying `head.store_id == expected_store_id`
//! and `umbel_meta.moves.state == 'copying'`, inserting every document/record/change/graph/memory
//! version incrementally without buffering whole-space or whole-record version payloads, and
//! verifying `expected_content_digest` via streaming read-back before commit.

use std::collections::{BTreeMap, HashMap};

use serde_json::Value;
use umbel_store::archive::{
    ArchiveHeads, ArchiveItem, ArchiveOrder, ContentDigestHasher, MemoryArchiveState,
    base64url_decode, base64url_encode,
};
use umbel_store::memory::MemoryFlag;
use umbel_store::{AccessSet, Actor, ContentHash, Envelope, StoreError};
use zeroize::Zeroizing;

use crate::archive::is_space_tx_empty;
use crate::archive_keys::{DestroyedMemoryKey, PgImportReport};
use crate::error::map_pg_error;
use crate::import_items::{FinishOrder, ItemImporter};
use crate::memory::codec::{
    MemoryRecordExtra, MemoryVersionExtra, StoredObservation, canonical_actor_string,
    encode_memory_flags, parse_body_plain, tokenize_body_columns,
};
use crate::mirrors::{MemoryRecordMirror, MemoryVersionMirror};
use crate::move_stream::stream_space_items_in_tx;
use crate::rotation::RotationLease;
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, MemoryAad, MemorySealPart, canonical_access_tokens,
    open_memory_part, seal_memory_part, seal_mirror,
};
use crate::space::PgSpaceContext;
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx, lock_head, read_head_raw};

/// Stream archive items directly into a move-prepared PostgreSQL target inside ONE ACID write
/// transaction holding `RotationLease` + `<schema>.head FOR UPDATE`, atomically verifying
/// `head.store_id == expected_store_id` and `umbel_meta.moves.state == 'copying'` before writing
/// or committing, inserting each document/record/change/graph/memory batch directly without
/// buffering space payloads in memory, and verifying `expected_content_digest` via streaming
/// read-back before commit.
///
/// Bridges a synchronous `Iterator` over a bounded async `tokio::sync::mpsc` channel so stalled
/// producers never block a tokio runtime worker (`#204`).
///
/// # Errors
/// [`StoreError::Busy`] if the target was aborted, retired, or re-prepared for another move;
/// [`StoreError::Conflict`] if non-empty; [`StoreError::Invalid`] on validation or digest
/// mismatch; or database/keyring errors.
#[allow(clippy::too_many_arguments)]
pub fn import_pg_move_stream<I>(
    ctx: &PgSpaceContext,
    expected_move_id: &str,
    expected_store_id: &str,
    items: I,
    provided_keys: std::sync::Arc<HashMap<String, DataKey>>,
    destroyed_keys: HashMap<String, DestroyedMemoryKey>,
    expected_content_digest: Option<ContentHash>,
) -> Result<PgImportReport, StoreError>
where
    I: Iterator<Item = Result<ArchiveItem, StoreError>> + Send + 'static,
{
    umbel_store::blocking::check()?;
    let (tx, rx) = tokio::sync::mpsc::channel(64);
    let producer = std::thread::spawn(move || {
        // Send an explicit error into the channel if `items.next()` panics during unwinding so
        // the async transaction rolls back instead of committing an empty or truncated import
        // (`#216`). Normal completion sends a trailing `Ok(None)` end-of-stream marker.
        struct PanicGuard {
            tx: tokio::sync::mpsc::Sender<Result<Option<ArchiveItem>, StoreError>>,
            armed: bool,
        }
        impl Drop for PanicGuard {
            fn drop(&mut self) {
                if self.armed {
                    let _ = self.tx.blocking_send(Err(StoreError::Io(
                        "move stream producer thread panicked".to_owned(),
                    )));
                }
            }
        }
        let mut guard = PanicGuard {
            tx: tx.clone(),
            armed: true,
        };
        for item in items {
            if tx.blocking_send(item.map(Some)).is_err() {
                guard.armed = false;
                return;
            }
        }
        let _ = tx.blocking_send(Ok(None));
        guard.armed = false;
    });
    let res = import_pg_move_stream_channel(
        ctx,
        expected_move_id,
        expected_store_id,
        rx,
        provided_keys,
        destroyed_keys,
        expected_content_digest,
    );
    let join_res = producer.join();
    let report = res?;
    if join_res.is_err() {
        return Err(StoreError::Io(
            "move stream producer thread panicked".to_owned(),
        ));
    }
    Ok(report)
}

/// Async-channel variant of [`import_pg_move_stream`] consuming directly from a bounded
/// [`tokio::sync::mpsc::Receiver`] via `rx.recv().await` so a slow producer yields the PostgreSQL
/// runtime worker instead of blocking it (`#204`).
///
/// The producer MUST send `Ok(Some(item))` for every canonical item followed by a single explicit
/// `Ok(None)` end-of-stream marker. Closing the channel before `Ok(None)` (for example, on
/// producer error or panic) rolls back the transaction and returns [`StoreError::Io`].
///
/// # Errors
/// [`StoreError::Busy`] if the target was aborted, retired, or re-prepared for another move;
/// [`StoreError::Conflict`] if non-empty; [`StoreError::Invalid`] on validation or digest
/// mismatch; [`StoreError::Io`] on truncated stream; or database/keyring errors.
#[allow(clippy::too_many_arguments)]
pub fn import_pg_move_stream_channel(
    ctx: &PgSpaceContext,
    expected_move_id: &str,
    expected_store_id: &str,
    mut rx: tokio::sync::mpsc::Receiver<Result<Option<ArchiveItem>, StoreError>>,
    provided_keys: std::sync::Arc<HashMap<String, DataKey>>,
    destroyed_keys: HashMap<String, DestroyedMemoryKey>,
    expected_content_digest: Option<ContentHash>,
) -> Result<PgImportReport, StoreError> {
    umbel_store::blocking::check()?;
    // `import_pg_move_stream_channel` imports into a `copying` target; the write tx below
    // verifies `head.store_id == expected_store_id` and `umbel_meta.moves.state == 'copying'`.
    let hint = ctx.read_head_hint_raw()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let move_auth = ctx.load_move_auth_keys()?;
    let lease = RotationLease::acquire(ctx.pool(), ctx.schema())?;

    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let exp_move = expected_move_id.to_owned();
    let exp_sid = expected_store_id.to_owned();
    let ctx_c = ctx.clone();

    // Ensure current epoch is loaded before consuming the single-pass stream.
    let missing_cur: Vec<u64> = lease.conn().with_client({
        let schema = schema.clone();
        let keys_ref = keys.clone();
        move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let head = read_head_raw(&tx, &schema).await?;
            let mut m = Vec::new();
            if !keys_ref.contains_key(&head.current_epoch) {
                m.push(head.current_epoch);
            }
            for ep in &head.live_epochs {
                if !keys_ref.contains_key(ep) && !m.contains(ep) {
                    m.push(*ep);
                }
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(m)
        }
    })?;
    if !missing_cur.is_empty() {
        ctx.ensure_epochs_loaded(&mut keys, &missing_cur)?;
    }

    let res = lease.conn().with_client(move |client_mutex| async move {
        let provided_keys = &provided_keys;
        let destroyed_keys = &destroyed_keys;
        let expected_content_digest = expected_content_digest.as_ref();
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let head = lock_head(&tx, &schema).await?;
        ctx_c
            .verify_copying_move_write_locked(&tx, &head, &exp_move, &exp_sid, &move_auth)
            .await?;
        if !is_space_tx_empty(&tx, &schema, &head).await? {
            return Err(StoreError::Conflict {
                current: Some("target space is not empty".to_owned()),
            });
        }
        // Disable `idle_in_transaction_session_timeout` locally for the streaming import
        // transaction so a slow source producer cannot trip a default 30s timeout mid-move
        // (mirrors `archive.rs` streaming import).
        tx.query_one(
            "SELECT pg_catalog.set_config('idle_in_transaction_session_timeout', '0', true)",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let (ek, lk) = keys
            .get(&head.current_epoch)
            .ok_or(StoreError::EpochMissing {
                epoch: head.current_epoch,
            })?;

        // One canonical item order for every importer (D253, #4808 review row 24).
        let mut order = ArchiveOrder::new();
        let mut importer = ItemImporter::new(
            &schema,
            &space_id,
            &head,
            ek,
            lk,
            provided_keys,
            destroyed_keys,
            None,
            false,
        );

        let mut saw_eof = false;
        while let Some(next) = rx.recv().await {
            let Some(item) = next? else {
                saw_eof = true;
                break;
            };
            item.validate()?;
            order.check(&item)?;
            importer.push(&tx, &keys, item).await?;
        }

        if !saw_eof {
            return Err(StoreError::Io(
                "move stream closed before end-of-stream marker".to_owned(),
            ));
        }

        let head_after = importer
            .finish(&tx, &keys, FinishOrder::MemoryFirst)
            .await?;
        let heads = ArchiveHeads {
            documents: head_after.doc_rev,
            memory: head_after.memory_rev,
        };

        let actual_cont = if let Some(exp) = expected_content_digest {
            let mut hasher = ContentDigestHasher::new();
            stream_space_items_in_tx(
                &tx,
                &schema,
                &space_id,
                &keys,
                &head_after,
                &mut |it, ph| hasher.push(&it, ph),
            )
            .await?;
            let actual = hasher.finish();
            if &actual != exp {
                return Err(StoreError::invalid(format!(
                    "restored content digest mismatch before commit (expected {}, got {})",
                    exp.as_str(),
                    actual.as_str()
                )));
            }
            Some(actual)
        } else {
            None
        };

        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(PgImportReport {
            heads,
            archive_digest: None,
            content_digest: actual_cont,
        })
    });
    lease.release();
    if res.is_ok() {
        ctx.id_cache.clear();
    }
    res
}

/// Re-seal a live embedded AD v1 [`ArchiveItem::Memory`] into native PostgreSQL AD v2 (section 4.9:
/// "a move re-seals under the target's version") using the record's in-process [`DataKey`].
///
/// Sets `memory_records.stored_bytes` to the 256-byte-bucketed AD v2 ciphertext length (preserving
/// section 4.12's padding-only size disclosure) while preserving the original `storedBytes` in
/// `rec_mirror.meta._archivedStoredBytes` so PostgreSQL's `content_digest` stays bit-for-bit
/// identical to the embedded source's `content_digest`.
///
/// Non-live items or items already at `aad == 2` are returned unchanged.
///
/// # Errors
/// [`StoreError::SealInvalid`] if authentication fails; [`StoreError::Invalid`] or
/// [`StoreError::Corrupt`] on malformed metadata.
pub fn reseal_archived_memory_v1_to_v2(
    space_id: &str,
    item: ArchiveItem,
    rk: &DataKey,
) -> Result<ArchiveItem, StoreError> {
    let ArchiveItem::Memory {
        id,
        version,
        state: MemoryArchiveState::Live,
        metadata,
        sealed,
        aad,
        capture_erased,
    } = item
    else {
        return Ok(item);
    };
    if aad != 1 {
        return Ok(ArchiveItem::Memory {
            id,
            version,
            state: MemoryArchiveState::Live,
            metadata,
            sealed,
            aad,
            capture_erased,
        });
    }

    let obj = metadata
        .as_object()
        .ok_or_else(|| StoreError::invalid("memory metadata must be an object"))?;
    let req_str = |k: &str| -> Result<String, StoreError> {
        obj.get(k)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| StoreError::invalid(format!("memory metadata missing `{k}`")))
    };
    let opt_str =
        |k: &str| -> Option<String> { obj.get(k).and_then(Value::as_str).map(str::to_owned) };
    let req_i64 = |k: &str| -> Result<i64, StoreError> {
        obj.get(k)
            .and_then(Value::as_i64)
            .ok_or_else(|| StoreError::invalid(format!("memory metadata missing `{k}`")))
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

    let access_arr: Vec<String> = serde_json::from_value(
        obj.get("access")
            .cloned()
            .ok_or_else(|| StoreError::invalid("memory metadata missing `access`"))?,
    )
    .map_err(|e| StoreError::invalid(format!("memory access: {e}")))?;
    let validated_access = AccessSet::new(access_arr)?;
    let canonical_access = canonical_access_tokens(validated_access.tokens());

    let body_b64 = sealed
        .get("body")
        .ok_or_else(|| StoreError::invalid("live memory missing sealed.body"))?;
    let body_blob_v1 = base64url_decode(body_b64)?;
    let body_plain = Zeroizing::new(
        open_memory_part(
            rk,
            &MemoryAad {
                aad_version: AAD_VERSION_V1,
                space_id,
                record_id: &id,
                owner: &owner,
                part: MemorySealPart::Body,
                mirror_sha256: None,
            },
            &body_blob_v1,
        )
        .map_err(|_| StoreError::SealInvalid { id: id.clone() })?,
    );
    let parsed = parse_body_plain(&id, &body_plain)?;
    let cols = tokenize_body_columns(&parsed.subject, &parsed.tags, &parsed.text);
    let tok_counts = [
        i32::try_from(cols[0].len()).unwrap_or(i32::MAX),
        i32::try_from(cols[1].len()).unwrap_or(i32::MAX),
        i32::try_from(cols[2].len()).unwrap_or(i32::MAX),
    ];

    let ver_plain = Zeroizing::new(match sealed.get("version") {
        Some(ver_b64) if !ver_b64.is_empty() => {
            let ver_blob_v1 = base64url_decode(ver_b64)?;
            open_memory_part(
                rk,
                &MemoryAad {
                    aad_version: AAD_VERSION_V1,
                    space_id,
                    record_id: &id,
                    owner: &owner,
                    part: MemorySealPart::Version(version),
                    mirror_sha256: None,
                },
                &ver_blob_v1,
            )
            .map_err(|_| StoreError::SealInvalid { id: id.clone() })?
        }
        _ => b"null".to_vec(),
    });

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
            MemoryFlag::parse(n).ok_or_else(|| StoreError::invalid(format!("unknown flag `{n}`")))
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
                    session: o.get("session").and_then(Value::as_str).map(str::to_owned),
                    at: o.get("at").and_then(Value::as_i64).unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default();

    let extra = MemoryRecordExtra {
        agent: agent_obj.clone(),
        supersedes,
        observations,
    };
    let mut extra_val = serde_json::to_value(&extra)
        .map_err(|e| StoreError::Corrupt(format!("record extra json: {e}")))?;
    if let Some(map) = extra_val.as_object_mut() {
        map.insert(
            "_archivedStoredBytes".to_owned(),
            Value::from(orig_stored_bytes),
        );
    }

    // Native PostgreSQL AD v2 ciphertext length: 256-byte padded plaintext (including the 4-byte
    // length prefix) + 41 bytes of framing (1 version + 24 nonce + 16 tag), matching
    // `memory/write.rs`.
    let padded_body_len =
        crate::seal::padded_len(body_plain.len(), crate::seal::PaddingBucket::Content)?
            + 1
            + 24
            + 16;
    let bucketed_body_len = i64::try_from(padded_body_len)
        .map_err(|_| StoreError::TooLarge("memory body length overflow".to_owned()))?;

    let rec_mirror = MemoryRecordMirror {
        record_id: id.clone(),
        class,
        owner: owner.clone(),
        project: opt_str("project"),
        agent_id: opt_str("agentId"),
        agent: canonical_actor_string(agent_obj.as_ref())?,
        session: opt_str("session"),
        capture_key: opt_str("captureKey"),
        content_hash: Some(parsed.content_hash.as_str().to_owned()),
        tags: canonical_access_tokens(&parsed.tags),
        flags: flags_mask,
        flagged,
        expires_at,
        created_rev,
        stored_bytes: bucketed_body_len,
        sensitivity,
        aad_version: AAD_VERSION_V2,
        access: canonical_access.clone(),
        meta: Some(extra_val),
    };
    let (rec_sm, rec_sha) =
        seal_mirror(rk, space_id, "memory_records", AAD_VERSION_V2, &rec_mirror)?;
    let sealed_body_v2 = seal_memory_part(
        rk,
        &MemoryAad {
            aad_version: AAD_VERSION_V2,
            space_id,
            record_id: &id,
            owner: &owner,
            part: MemorySealPart::Body,
            mirror_sha256: Some(&rec_sha),
        },
        &body_plain,
    )?;
    debug_assert_eq!(sealed_body_v2.len(), padded_body_len);

    let env: Envelope = serde_json::from_value(
        obj.get("envelope")
            .cloned()
            .ok_or_else(|| StoreError::invalid("memory metadata missing `envelope`"))?,
    )
    .map_err(|e| StoreError::invalid(format!("memory envelope: {e}")))?;
    let ver_extra = MemoryVersionExtra {
        envelope: env,
        inv_by: opt_str("invBy"),
        inv_reason: opt_str("invReason"),
        superseded_by: opt_str("supersededBy"),
    };
    let ver_extra_val = serde_json::to_value(&ver_extra)
        .map_err(|e| StoreError::Corrupt(format!("ver extra json: {e}")))?;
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
        aad_version: AAD_VERSION_V2,
        access: canonical_access,
        meta: Some(ver_extra_val),
    };
    let (ver_sm, ver_sha) =
        seal_mirror(rk, space_id, "memory_versions", AAD_VERSION_V2, &ver_mirror)?;
    let sealed_ver_v2 = seal_memory_part(
        rk,
        &MemoryAad {
            aad_version: AAD_VERSION_V2,
            space_id,
            record_id: &id,
            owner: &owner,
            part: MemorySealPart::Version(version),
            mirror_sha256: Some(&ver_sha),
        },
        &ver_plain,
    )?;

    let mut new_sealed = BTreeMap::new();
    new_sealed.insert("body".to_owned(), base64url_encode(&sealed_body_v2));
    new_sealed.insert("version".to_owned(), base64url_encode(&sealed_ver_v2));
    new_sealed.insert("recordMirror".to_owned(), base64url_encode(&rec_sm));
    new_sealed.insert("versionMirror".to_owned(), base64url_encode(&ver_sm));

    Ok(ArchiveItem::Memory {
        id,
        version,
        state: MemoryArchiveState::Live,
        metadata,
        sealed: new_sealed,
        aad: 2,
        capture_erased,
    })
}
