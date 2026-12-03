//! PostgreSQL record operations (`put_record`, `get_record`, `list_records`,
//! `forget_record_history`) backing [`crate::documents::PgDocumentStore`] (phase 6 specification,
//! sections 4.3, 4.5, 4.6 and 8.1).

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::Value;
use umbel_store::{
    Envelope, Expect, MAX_LIST_LIMIT, Page, ReaderFilter, Record, RecordMeta, StoreError,
    check_record, record_target,
};

use crate::documents::{check_limit, insert_sealed_change, slice_sorted_ids};
use crate::documents_codec::{
    CHANGE_FULL_SELECT, RECORD_FULL_SELECT, check_expect, open_change_full, open_record_full,
    seal_change_row, seal_record_row,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::mirrors::{RecordMirror, RecordRowColumns, composite_row_pk};
use crate::seal::{
    AAD_VERSION_V2, LookupDomain, PaddingBucket, ValueAad, open_mirror, open_value, unwrap_data_key,
};
use crate::space::{
    ListScope, MAX_EPOCH_RETRIES, PgSpaceContext, SortedIdKey, all_epoch_lookups,
    many_epoch_lookups, parse_epoch_i64, parse_rev_i64, reader_digest, rev_to_i64, sorted_epochs,
};
use crate::tx::{TxAccess, TxMode, next_doc_rev};

pub(crate) fn put_record_impl(
    ctx: &PgSpaceContext,
    ns: &str,
    kind: &str,
    id: &str,
    body: Value,
    envelope: Envelope,
    expect: Expect,
) -> Result<RecordMeta, StoreError> {
    umbel_store::blocking::check()?;
    let (hash, access) = check_record(ns, kind, id, &body, &envelope, &ctx.space_id)?;

    let hint = ctx.read_head_hint()?;
    let mut needed = hint.live_epochs;
    if !needed.contains(&hint.current_epoch) {
        needed.push(hint.current_epoch);
    }
    let mut keys = ctx.preload_epochs(&needed)?;

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let ns_owned = ns.to_owned();
    let kind_owned = kind.to_owned();
    let id_owned = id.to_owned();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let ctx_c = ctx.clone();
        let ns_c = ns_owned.clone();
        let kind_c = kind_owned.clone();
        let id_c = id_owned.clone();
        let body_c = body.clone();
        let env_c = envelope.clone();
        let expect_c = expect.clone();
        let hash_c = hash.clone();
        let access_tokens: Vec<String> = access.tokens().to_vec();
        let keys_c = keys.clone();

        let outcome: Result<RecordMeta, Vec<u64>> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let (tx, head) = ctx_c
                .begin_space_write_tx(&mut client, TxMode::Derivation)
                .await?;
            let mut missing = Vec::new();
            if !keys_c.contains_key(&head.current_epoch) {
                missing.push(head.current_epoch);
            }
            for &ep in &head.live_epochs {
                if !keys_c.contains_key(&ep) && !missing.contains(&ep) {
                    missing.push(ep);
                }
            }
            if !missing.is_empty() {
                return Ok(Err(missing));
            }

            let id_lookups = all_epoch_lookups(
                LookupDomain::RecordId,
                id_c.as_bytes(),
                &head.live_epochs,
                &keys_c,
            )?;
            let s = schema_c.as_str();
            let existing_rows = tx
                .query(
                    &format!(
                        "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                         WHERE ns OPERATOR(pg_catalog.=) $1 \
                           AND kind OPERATOR(pg_catalog.=) $2 \
                           AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                         ORDER BY id_lookup ASC FOR UPDATE"
                    ),
                    &[&ns_c, &kind_c, &id_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let mut existing = None;
            for row in existing_rows {
                let (rec, _mirror, meta, old_lookup, _ep) =
                    open_record_full(&row, &space_c, &keys_c)?;
                if rec.id == id_c {
                    if existing.is_some() {
                        return Err(StoreError::Corrupt(format!(
                            "duplicate record `{ns_c}/{kind_c}/{id_c}` across live epochs"
                        )));
                    }
                    existing = Some((
                        rec.content_hash,
                        rec.rev,
                        rec.body,
                        meta.standing,
                        old_lookup,
                    ));
                }
            }

            let (current_hash, current_rev, old_body, mut prev_standing, prev_lookup) =
                match existing {
                    Some((h, r, b, st, lk)) => {
                        (Some(h.as_str().to_owned()), Some(r), Some(b), st, Some(lk))
                    }
                    None => (None, None, None, None, None),
                };
            check_expect(&expect_c, current_hash.as_deref(), current_rev)?;
            if current_hash.as_deref() != Some(hash_c.as_str())
                && let Some(serde_json::Value::Object(map)) = prev_standing.as_mut()
            {
                // Mark legacy v1 standing stale and capture its original wording/match bindings
                // from `old_body` before overwriting (using text-only extraction so a temporary
                // invalid key never invalidates valid standing). Unproven bindings clear their
                // dependent evidence/vectors fail-closed; valid bindings stay bound until
                // `reindex_records` compares them against the final body.
                if let Some(old_b) = old_body.as_ref() {
                    crate::lane::archive::normalize_legacy_standing_for_export(old_b, map, None);
                } else {
                    map.insert("kindStale".to_owned(), serde_json::Value::Bool(true));
                }
            }

            let (rev, _) = next_doc_rev(&tx, &schema_c).await?;
            let (cur_ek, cur_lk) =
                keys_c
                    .get(&head.current_epoch)
                    .ok_or(StoreError::EpochMissing {
                        epoch: head.current_epoch,
                    })?;
            let sealed = seal_record_row(
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                &ns_c,
                &kind_c,
                &id_c,
                rev,
                &hash_c,
                &body_c,
                &env_c,
                prev_standing,
            )?;

            if let Some(old_lookup) = prev_lookup {
                // Update in place (even across epochs) so `records.rec_uid` stays stable and
                // `record_lane`'s `ON DELETE CASCADE` FK never fires on legitimate overwrites.
                tx.execute(
                    &format!(
                        "UPDATE {s}.records \
                         SET id_lookup = $1, rev = $2, epoch = $3, updated_at = $4, \
                             trace_id = $5, access = $6, wrapped_key = $7, sealed_id = $8, \
                             sealed_body = $9, sealed_meta = $10, sealed_mirror = $11 \
                         WHERE ns OPERATOR(pg_catalog.=) $12 \
                           AND kind OPERATOR(pg_catalog.=) $13 \
                           AND id_lookup OPERATOR(pg_catalog.=) $14"
                    ),
                    &[
                        &sealed.id_lookup,
                        &sealed.rev_i64,
                        &sealed.epoch_i64,
                        &sealed.updated_at,
                        &sealed.trace_id,
                        &sealed.access,
                        &sealed.wrapped_key,
                        &sealed.sealed_id,
                        &sealed.sealed_body,
                        &sealed.sealed_meta,
                        &sealed.sealed_mirror,
                        &sealed.ns,
                        &sealed.kind,
                        &old_lookup,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            } else {
                tx.execute(
                    &format!(
                        "INSERT INTO {s}.records \
                         (ns, kind, id_lookup, rev, epoch, updated_at, trace_id, access, \
                          wrapped_key, sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)"
                    ),
                    &[
                        &sealed.ns,
                        &sealed.kind,
                        &sealed.id_lookup,
                        &sealed.rev_i64,
                        &sealed.epoch_i64,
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
            }

            let target = record_target(&ns_c, &kind_c, &id_c);
            crate::lane::mark_kind_stale_on_undeclared_put(&tx, &schema_c, &ns_c, &kind_c).await?;
            let change = seal_change_row(
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                rev,
                "record",
                &target,
                Some(hash_c.as_str().to_owned()),
                env_c.trace_id.clone(),
                env_c.principal.clone(),
                &env_c.observed_at,
                &access_tokens,
            )?;
            insert_sealed_change(&tx, &schema_c, &change).await?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(RecordMeta {
                ns: ns_c,
                kind: kind_c,
                id: id_c,
                rev,
                content_hash: hash_c,
            }))
        })?;

        match outcome {
            Ok(meta) => {
                ctx.id_cache.evict_below_rev(meta.rev);
                return Ok(meta);
            }
            Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
        }
    }
    Err(StoreError::Busy)
}

pub(crate) fn get_record_impl(
    ctx: &PgSpaceContext,
    ns: &str,
    kind: &str,
    id: &str,
    reader: &ReaderFilter,
) -> Result<Option<Record>, StoreError> {
    umbel_store::blocking::check()?;
    if reader.token_list().is_some_and(<[String]>::is_empty) {
        let _ = ctx.read_head_hint()?;
        return Ok(None);
    }

    let ns_owned = ns.to_owned();
    let kind_owned = kind.to_owned();
    let id_owned = id.to_owned();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    ctx.with_read_snapshot(reader, move |tx, head, tx_access, keys| {
        let ns_c = ns_owned.clone();
        let kind_c = kind_owned.clone();
        let id_c = id_owned.clone();
        let s = schema.as_str().to_owned();
        let space_c = space_id.clone();
        Box::pin(async move {
            let lookups = all_epoch_lookups(
                LookupDomain::RecordId,
                id_c.as_bytes(),
                &head.live_epochs,
                keys,
            )?;
            let rows = match tx_access {
                TxAccess::Read(reader_tokens) => {
                    tx.query(
                        &format!(
                            "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                             WHERE ns OPERATOR(pg_catalog.=) $1 \
                               AND kind OPERATOR(pg_catalog.=) $2 \
                               AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                               AND access OPERATOR(pg_catalog.&&) $4 \
                             ORDER BY id_lookup ASC"
                        ),
                        &[&ns_c, &kind_c, &lookups, reader_tokens],
                    )
                    .await
                }
                _ => {
                    tx.query(
                        &format!(
                            "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                             WHERE ns OPERATOR(pg_catalog.=) $1 \
                               AND kind OPERATOR(pg_catalog.=) $2 \
                               AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                             ORDER BY id_lookup ASC"
                        ),
                        &[&ns_c, &kind_c, &lookups],
                    )
                    .await
                }
            }
            .map_err(|e| map_pg_error(&e))?;

            for row in rows {
                let (rec, _, _, _, _) = open_record_full(&row, &space_c, keys)?;
                if rec.id == id_c {
                    return Ok(Some(rec));
                }
            }
            Ok(None)
        })
    })
}

pub(crate) fn list_records_impl(
    ctx: &PgSpaceContext,
    ns: &str,
    kind: &str,
    after: Option<&str>,
    limit: u32,
    reader: &ReaderFilter,
) -> Result<Page<Record>, StoreError> {
    umbel_store::blocking::check()?;
    check_limit(limit, MAX_LIST_LIMIT)?;
    if reader.token_list().is_some_and(<[String]>::is_empty) {
        let _ = ctx.read_head_hint()?;
        return Ok(Page {
            items: Vec::new(),
            next: None,
        });
    }

    let ns_owned = ns.to_owned();
    let kind_owned = kind.to_owned();
    let after_owned = after.map(str::to_owned);
    let r_digest = reader_digest(reader);
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let cache = Arc::clone(&ctx.id_cache);
    // Sample generation BEFORE establishing the MVCC read snapshot so no concurrent write or
    // retirement can be overwritten by a stale fill from this listing.
    let pre_snapshot_gen = cache.generation();

    ctx.with_read_snapshot(reader, move |tx, head, tx_access, keys| {
        let ns_c = ns_owned.clone();
        let kind_c = kind_owned.clone();
        let after_c = after_owned.clone();
        let s = schema.as_str().to_owned();
        let space_c = space_id.clone();
        let cache_c = Arc::clone(&cache);
        Box::pin(async move {
            let cache_key = SortedIdKey {
                scope: ListScope::Records {
                    ns: ns_c.clone(),
                    kind: kind_c.clone(),
                },
                doc_rev: head.doc_rev,
                reader_digest: r_digest,
                live_epochs: sorted_epochs(&head.live_epochs),
            };

            let (cached_hit, _) = cache_c.get_with_gen(&cache_key);
            let sorted_ids: Arc<Vec<String>> = if let Some(hit) = cached_hit {
                hit
            } else {
                let rows = match tx_access {
                    TxAccess::Read(reader_tokens) => {
                        tx.query(
                            &format!(
                                "SELECT ns, kind, id_lookup, rev, epoch, updated_at, \
                                        trace_id, access, wrapped_key, sealed_id, \
                                        sealed_mirror \
                                 FROM {s}.records \
                                 WHERE ns OPERATOR(pg_catalog.=) $1 \
                                   AND kind OPERATOR(pg_catalog.=) $2 \
                                   AND access OPERATOR(pg_catalog.&&) $3"
                            ),
                            &[&ns_c, &kind_c, reader_tokens],
                        )
                        .await
                    }
                    _ => {
                        tx.query(
                            &format!(
                                "SELECT ns, kind, id_lookup, rev, epoch, updated_at, \
                                        trace_id, access, wrapped_key, sealed_id, \
                                        sealed_mirror \
                                 FROM {s}.records \
                                 WHERE ns OPERATOR(pg_catalog.=) $1 \
                                   AND kind OPERATOR(pg_catalog.=) $2"
                            ),
                            &[&ns_c, &kind_c],
                        )
                        .await
                    }
                }
                .map_err(|e| map_pg_error(&e))?;

                let mut ids = Vec::with_capacity(rows.len());
                for row in rows {
                    let r_ns: String = row.get(0);
                    let r_kind: String = row.get(1);
                    let id_lookup: Vec<u8> = row.get(2);
                    let rev_i64: i64 = row.get(3);
                    let rev = parse_rev_i64(rev_i64)?;
                    let epoch = parse_epoch_i64(row.get(4))?;
                    let updated_at: i64 = row.get(5);
                    let trace_id: Option<String> = row.get(6);
                    let access: Vec<Vec<u8>> = row.get(7);
                    let wrapped_key: Vec<u8> = row.get(8);
                    let sealed_id: Vec<u8> = row.get(9);
                    let sealed_mirror: Vec<u8> = row.get(10);

                    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
                    let row_pk =
                        composite_row_pk(&[r_ns.as_bytes(), r_kind.as_bytes(), &id_lookup]);
                    let dk =
                        unwrap_data_key(ek, &space_c, epoch, "records", &row_pk, &wrapped_key)?;
                    let (mirror, _): (RecordMirror, _) =
                        open_mirror(&dk, &space_c, "records", AAD_VERSION_V2, &sealed_mirror)?;
                    mirror.verify(
                        lk,
                        &RecordRowColumns {
                            ns: &r_ns,
                            kind: &r_kind,
                            id_lookup: &id_lookup,
                            rev: rev_i64,
                            updated_at,
                            trace_id: trace_id.as_deref(),
                            access: &access,
                        },
                    )?;
                    let target = record_target(&mirror.ns, &mirror.kind, &mirror.id);
                    let plain_id_bytes = open_value(
                        &dk,
                        &ValueAad {
                            space_id: &space_c,
                            table: "records",
                            row_id: &target,
                            rev,
                            column: "sealed_id",
                        },
                        &sealed_id,
                        PaddingBucket::Identifier,
                    )?;
                    let plain_id = String::from_utf8(plain_id_bytes).map_err(|_| {
                        StoreError::Corrupt("sealed record id is not UTF-8".to_owned())
                    })?;
                    if plain_id != mirror.id {
                        return Err(StoreError::Corrupt(
                            "record sealed_id disagrees with row mirror".to_owned(),
                        ));
                    }
                    ids.push(plain_id);
                }
                ids.sort();
                let arc = Arc::new(ids);
                cache_c.insert_if_current(cache_key, Arc::clone(&arc), pre_snapshot_gen);
                arc
            };

            let slice = slice_sorted_ids(&sorted_ids, None, after_c.as_deref());
            let lim = limit as usize;
            let has_more = slice.len() > lim;
            let page_ids = &slice[..slice.len().min(lim)];
            if page_ids.is_empty() {
                return Ok(Page {
                    items: Vec::new(),
                    next: None,
                });
            }

            let page_lookups = many_epoch_lookups(
                LookupDomain::RecordId,
                page_ids.iter().map(String::as_bytes),
                &head.live_epochs,
                keys,
            )?;
            let rows = match tx_access {
                TxAccess::Read(reader_tokens) => {
                    tx.query(
                        &format!(
                            "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                             WHERE ns OPERATOR(pg_catalog.=) $1 \
                               AND kind OPERATOR(pg_catalog.=) $2 \
                               AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                               AND access OPERATOR(pg_catalog.&&) $4"
                        ),
                        &[&ns_c, &kind_c, &page_lookups, reader_tokens],
                    )
                    .await
                }
                _ => {
                    tx.query(
                        &format!(
                            "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                             WHERE ns OPERATOR(pg_catalog.=) $1 \
                               AND kind OPERATOR(pg_catalog.=) $2 \
                               AND id_lookup OPERATOR(pg_catalog.=) ANY($3)"
                        ),
                        &[&ns_c, &kind_c, &page_lookups],
                    )
                    .await
                }
            }
            .map_err(|e| map_pg_error(&e))?;

            let wanted: HashSet<&str> = page_ids.iter().map(String::as_str).collect();
            let mut items = Vec::with_capacity(page_ids.len());
            for row in rows {
                let (rec, _, _, _, _) = open_record_full(&row, &space_c, keys)?;
                if wanted.contains(rec.id.as_str()) {
                    items.push(rec);
                }
            }
            items.sort_by(|a, b| a.id.cmp(&b.id));
            let next = if has_more {
                items.last().map(|r| r.id.clone())
            } else {
                None
            };
            Ok(Page { items, next })
        })
    })
}

pub(crate) fn forget_record_history_impl(
    ctx: &PgSpaceContext,
    ns: &str,
    kind: &str,
    id: &str,
) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let target = record_target(ns, kind, id);

    let hint = ctx.read_head_hint()?;
    let mut needed = hint.live_epochs;
    if !needed.contains(&hint.current_epoch) {
        needed.push(hint.current_epoch);
    }
    let mut keys = ctx.preload_epochs(&needed)?;
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let ns_owned = ns.to_owned();
    let kind_owned = kind.to_owned();
    let id_owned = id.to_owned();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let ctx_c = ctx.clone();
        let ns_c = ns_owned.clone();
        let kind_c = kind_owned.clone();
        let id_c = id_owned.clone();
        let target_c = target.clone();
        let keys_c = keys.clone();

        let outcome: Result<u64, Vec<u64>> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let (tx, head) = ctx_c
                .begin_space_write_tx(&mut client, TxMode::Derivation)
                .await?;
            let mut missing = Vec::new();
            if !keys_c.contains_key(&head.current_epoch) {
                missing.push(head.current_epoch);
            }
            for &ep in &head.live_epochs {
                if !keys_c.contains_key(&ep) && !missing.contains(&ep) {
                    missing.push(ep);
                }
            }
            if !missing.is_empty() {
                return Ok(Err(missing));
            }

            let rec_lookups = all_epoch_lookups(
                LookupDomain::RecordId,
                id_c.as_bytes(),
                &head.live_epochs,
                &keys_c,
            )?;
            let s = schema_c.as_str();
            let rec_rows = tx
                .query(
                    &format!(
                        "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                         WHERE ns OPERATOR(pg_catalog.=) $1 \
                           AND kind OPERATOR(pg_catalog.=) $2 \
                           AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                         ORDER BY id_lookup ASC FOR UPDATE"
                    ),
                    &[&ns_c, &kind_c, &rec_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let mut current_rev = None;
            for row in rec_rows {
                let (rec, _, _, _, _) = open_record_full(&row, &space_c, &keys_c)?;
                if rec.id == id_c {
                    current_rev = Some(rec.rev);
                    break;
                }
            }
            let Some(current_rev) = current_rev else {
                return Err(StoreError::NotFound);
            };
            let current_rev_i64 = rev_to_i64(current_rev)?;

            let target_lookups = all_epoch_lookups(
                LookupDomain::ChangeTarget,
                target_c.as_bytes(),
                &head.live_epochs,
                &keys_c,
            )?;
            let change_rows = tx
                .query(
                    &format!(
                        "SELECT {CHANGE_FULL_SELECT} FROM {s}.changes \
                         WHERE kind OPERATOR(pg_catalog.=) 'record' \
                           AND target_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND rev OPERATOR(pg_catalog.<) $2 \
                         ORDER BY rev ASC FOR UPDATE"
                    ),
                    &[&target_lookups, &current_rev_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let (cur_ek, cur_lk) =
                keys_c
                    .get(&head.current_epoch)
                    .ok_or(StoreError::EpochMissing {
                        epoch: head.current_epoch,
                    })?;

            let update_sql = format!(
                "UPDATE {s}.changes \
                 SET epoch = $1, target_lookup = $2, access = $3, wrapped_key = $4, \
                     sealed_target = $5, sealed_meta = $6, sealed_mirror = $7 \
                 WHERE rev OPERATOR(pg_catalog.=) $8"
            );
            let mut forgotten = 0u64;
            for row in change_rows {
                let (change, mirror) = open_change_full(&row, &space_c, &keys_c)?;
                if change.target != target_c || change.content_hash.is_none() {
                    continue;
                }
                // Section 8.1: re-seal redacted history under a fresh DataKey so the old
                // data key protecting the forgotten hash is deleted immediately.
                let redacted = seal_change_row(
                    &space_c,
                    head.current_epoch,
                    cur_ek,
                    cur_lk,
                    change.rev,
                    &mirror.kind,
                    &change.target,
                    None,
                    change.trace_id,
                    change.principal,
                    &change.at,
                    &mirror.access,
                )?;
                tx.execute(
                    &update_sql,
                    &[
                        &redacted.epoch_i64,
                        &redacted.target_lookup,
                        &redacted.access,
                        &redacted.wrapped_key,
                        &redacted.sealed_target,
                        &redacted.sealed_meta,
                        &redacted.sealed_mirror,
                        &redacted.rev_i64,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                forgotten += 1;
            }

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(forgotten))
        })?;

        match outcome {
            Ok(n) => return Ok(n),
            Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
        }
    }
    Err(StoreError::Busy)
}
