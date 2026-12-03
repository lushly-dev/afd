//! Declared record writes (`put_declared_record`, `put_record_vector`), D212 quota checks,
//! `#3417` access inheritance, and archive lane restoration (`import_lane_row`).

use serde_json::Value as Json;
use tokio_postgres::Transaction;
use umbel_store::lane::{
    DeclaredPut, LaneWrite, QuotaUse, RecordDecl, RecordQuota, RecordRef, check_access_refs,
    extract,
};
use umbel_store::{
    AccessSet, Envelope, Expect, MemoryFlag, ModelId, ReaderFilter, RecordMeta, Rev, StoreError,
    canonical_json, check_record, meet_access, record_target, unit_vector,
};

use crate::documents::insert_sealed_change;
use crate::documents_codec::{
    CHANGE_FULL_SELECT, RECORD_FULL_SELECT, check_expect, open_change_full, open_record_full,
    seal_change_row, seal_record_row,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::lane::codec::{
    OpenedRecordLane, RECORD_LANE_SELECT, RecordLaneInput, StoredRecordEvidence,
    insert_record_lane, open_record_lane_row, update_record_lane, write_lane_charge,
    write_lane_evidence, write_lane_keys, write_lane_terms, write_lane_vector,
};
use crate::lane::rotation::move_lane_unit_to_epoch;
use crate::lane::standing::check_evidence;
use crate::lane::{
    encode_vector, kind_row, next_lane_id, reader_token_lookups, refuse_derivation, require_ready,
};
use crate::schema::SchemaName;
use crate::seal::{EpochKey, LookupDomain, LookupKey};
use crate::space::{EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, all_epoch_lookups, rev_to_i64};
use crate::tx::{HeadRow, TxMode, next_doc_rev};

/// Step 7.1: ensure `record_kinds` holds a ready declaration row matching `decl`.
async fn claim_kind(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    ns: &str,
    decl: &RecordDecl,
) -> Result<(), StoreError> {
    let hash = decl.hash();
    let s = schema.as_str();
    match kind_row(tx, schema, ns, &decl.kind).await? {
        Some(row) if !row.stale && row.decl_hash == hash.as_str() => Ok(()),
        Some(_) => Err(StoreError::LaneStale),
        None => {
            // Defense-in-depth inside the privileged `Derivation` write tx: if any undeclared
            // record somehow exists without a `record_kinds` sentinel, refuse with `LaneStale`.
            let has_records: bool = tx
                .query_one(
                    &format!(
                        "SELECT EXISTS ( \
                             SELECT 1 FROM {s}.records \
                             WHERE ns OPERATOR(pg_catalog.=) $1 \
                               AND kind OPERATOR(pg_catalog.=) $2 \
                         )"
                    ),
                    &[&ns, &decl.kind],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            if has_records {
                return Err(StoreError::LaneStale);
            }
            let decl_json = canonical_json(&decl.to_json());
            tx.execute(
                &format!(
                    "INSERT INTO {s}.record_kinds \
                     (ns, kind, decl_hash, decl_json, stale, generation, postings, updated_rev) \
                     VALUES ($1, $2, $3, $4, false, 1, 0, 0)"
                ),
                &[&ns, &decl.kind, &hash.as_str(), &decl_json],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            Ok(())
        }
    }
}

/// Find the existing `record_lane` row for `(ns, kind, id)` across all `live_epochs`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn find_lane_row(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &HeadRow,
    keys: &EpochKeyMap,
    ns: &str,
    kind: &str,
    id: &str,
) -> Result<Option<OpenedRecordLane>, StoreError> {
    let id_lookups = all_epoch_lookups(
        LookupDomain::RecordId,
        id.as_bytes(),
        &head.live_epochs,
        keys,
    )?;
    let s = schema.as_str();
    let rows = tx
        .query(
            &format!(
                "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                 WHERE ns OPERATOR(pg_catalog.=) $1 \
                   AND kind OPERATOR(pg_catalog.=) $2 \
                   AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                 ORDER BY lane ASC FOR UPDATE"
            ),
            &[&ns, &kind, &id_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in rows {
        let opened = open_record_lane_row(&row, space_id, keys)?;
        if opened.mirror.id == id {
            return Ok(Some(opened));
        }
    }
    Ok(None)
}

/// Recover `(created_rev, created_at)` from the earliest `record` change for `target`.
async fn first_put(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &HeadRow,
    keys: &EpochKeyMap,
    target: &str,
) -> Result<Option<(Rev, String)>, StoreError> {
    let target_lookups = all_epoch_lookups(
        LookupDomain::ChangeTarget,
        target.as_bytes(),
        &head.live_epochs,
        keys,
    )?;
    let s = schema.as_str();
    let rows = tx
        .query(
            &format!(
                "SELECT {CHANGE_FULL_SELECT} FROM {s}.changes \
                 WHERE kind OPERATOR(pg_catalog.=) 'record' \
                   AND target_lookup OPERATOR(pg_catalog.=) ANY($1) \
                 ORDER BY rev ASC"
            ),
            &[&target_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in rows {
        let (change, _) = open_change_full(&row, space_id, keys)?;
        if change.target == target {
            return Ok(Some((change.rev, change.at)));
        }
    }
    Ok(None)
}

/// Check D212 per-principal quota inside the `head`-serialized write transaction.
/// Opens and mirror-verifies every `record_charges` row of `(ns, kind)` so a tampered
/// `principal_lookup` or `postings` column on ANY existing lane fails closed rather than hiding a
/// principal's usage from admission.
#[allow(clippy::too_many_arguments)]
async fn check_quota(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    _head: &HeadRow,
    keys: &EpochKeyMap,
    quota: &RecordQuota,
    ns: &str,
    kind: &str,
    replacing_lane: Option<i64>,
    principal: &str,
    incoming_postings: u64,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let rows = tx
        .query(
            &format!(
                "SELECT {} FROM {s}.record_charges \
                 WHERE ns OPERATOR(pg_catalog.=) $1 \
                   AND kind OPERATOR(pg_catalog.=) $2",
                crate::lane::codec::RECORD_CHARGE_SELECT
            ),
            &[&ns, &kind],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut before = QuotaUse {
        records: 0,
        postings: 0,
    };
    let mut replaced_held: Option<u64> = None;
    for row in rows {
        let opened = crate::lane::codec::open_record_charge_row(&row, space_id, keys)?;
        let postings = u64::try_from(opened.mirror.postings).map_err(|_| {
            StoreError::Corrupt(format!(
                "negative postings in record_charges lane {}",
                opened.mirror.lane
            ))
        })?;
        if opened.mirror.principal == principal {
            before.records = before.records.saturating_add(1);
            before.postings = before.postings.saturating_add(postings);
            if replacing_lane == Some(opened.mirror.lane) {
                replaced_held = Some(postings);
            }
        }
    }
    let mut after = before;
    if let Some(held) = replaced_held {
        after.records = after.records.saturating_sub(1);
        after.postings = after.postings.saturating_sub(held);
    }
    after.records = after.records.saturating_add(1);
    after.postings = after.postings.saturating_add(incoming_postings);

    if let Some(limit) = quota.refuses(before, after) {
        return Err(StoreError::RecordQuotaExceeded { limit });
    }
    Ok(())
}

/// Resolve `#3417` `inherit_access_from` meet access inside the write transaction.
#[allow(clippy::too_many_arguments)]
async fn resolve_inherited_access(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &HeadRow,
    keys: &EpochKeyMap,
    ns: &str,
    refs: &[RecordRef],
    writer: &ReaderFilter,
    writer_tokens: &[Vec<u8>],
    writer_principal: Option<&str>,
) -> Result<Vec<String>, StoreError> {
    let s = schema.as_str();
    let mut combined: Option<Vec<String>> = None;
    for target in refs {
        let id_lookups = all_epoch_lookups(
            LookupDomain::RecordId,
            target.id.as_bytes(),
            &head.live_epochs,
            keys,
        )?;
        let rows = tx
            .query(
                &format!(
                    "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                     WHERE ns OPERATOR(pg_catalog.=) $1 \
                       AND kind OPERATOR(pg_catalog.=) $2 \
                       AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                       AND access OPERATOR(pg_catalog.&&) $4"
                ),
                &[&ns, &target.kind, &id_lookups, &writer_tokens],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

        let mut target_tokens = None;
        for row in rows {
            let (rec, mirror, _, _, _) = open_record_full(&row, space_id, keys)?;
            if rec.id == target.id {
                target_tokens = Some(mirror.access);
                break;
            }
        }
        let Some(tokens) = target_tokens else {
            return Err(StoreError::AccessTargetInvalid(
                "target record does not exist or is not readable by the writer".to_owned(),
            ));
        };
        combined = Some(match combined {
            None => tokens,
            Some(current) => meet_access(&current, &tokens),
        });
    }
    let inherited = combined.unwrap_or_default();
    if let Ok(set) = AccessSet::new(inherited)
        && set.readable_by(writer)
    {
        return Ok(set.tokens().to_vec());
    }
    if let Some(principal) = writer_principal {
        let set = AccessSet::new([format!("principal:{principal}")]).map_err(|_| {
            StoreError::AccessTargetInvalid(
                "writer principal cannot form a fallback access set".to_owned(),
            )
        })?;
        return Ok(set.tokens().to_vec());
    }
    Err(StoreError::AccessTargetInvalid(
        "targets have no common access set readable by the writer".to_owned(),
    ))
}

/// `DocumentStore::put_declared_record` (section 4.2, step 7).
#[allow(clippy::too_many_arguments)]
pub(crate) fn put_declared_record_impl(
    ctx: &PgSpaceContext,
    ns: &str,
    decl: &RecordDecl,
    id: &str,
    body: Json,
    envelope: Envelope,
    expect: Expect,
    lane: LaneWrite,
    writer: &ReaderFilter,
) -> Result<DeclaredPut, StoreError> {
    umbel_store::blocking::check()?;
    refuse_derivation(writer)?;
    check_access_refs(&lane.inherit_access_from)?;
    if let Some(evidence) = &lane.evidence {
        if !decl.standing {
            return Err(StoreError::invalid(
                "evidence is for a record of a standing kind",
            ));
        }
        evidence.check()?;
    }
    let kind = decl.kind.as_str();
    let (hash, default_access) = check_record(ns, kind, id, &body, &envelope, &ctx.space_id)?;
    let found = extract(decl, &body)?;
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
    let decl_owned = decl.clone();
    let id_owned = id.to_owned();
    let writer_owned = writer.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let ns_c = ns_owned.clone();
        let decl_c = decl_owned.clone();
        let id_c = id_owned.clone();
        let body_c = body.clone();
        let mut env_c = envelope.clone();
        let expect_c = expect.clone();
        let lane_c = lane.clone();
        let writer_c = writer_owned.clone();
        let hash_c = hash.clone();
        let default_access_c = default_access.clone();
        let found_c = found.clone();
        let target_c = target.clone();
        let keys_c = keys.clone();

        let ctx_c = ctx.clone();
        let outcome: Result<DeclaredPut, Vec<u64>> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let (tx, head) =
                ctx_c.begin_space_write_tx(&mut client, TxMode::Derivation).await?;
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

            // Step 7.1: claim or check kind declaration.
            claim_kind(&tx, &schema_c, &ns_c, &decl_c).await?;

            // Step 7.2: check existing record and readability by `writer`.
            let id_lookups = all_epoch_lookups(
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
                    &[&ns_c, &decl_c.kind, &id_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let mut existing_rec = None;
            for row in rec_rows {
                let (rec, mirror, meta, old_lookup, _ep) =
                    open_record_full(&row, &space_c, &keys_c)?;
                if rec.id == id_c {
                    if existing_rec.is_some() {
                        return Err(StoreError::Corrupt(format!(
                            "duplicate record `{ns_c}/{}/{id_c}` across live epochs",
                            decl_c.kind
                        )));
                    }
                    existing_rec = Some((rec, mirror.access, meta.standing, old_lookup));
                }
            }

            if let Some((_, ref stored_access, _, _)) = existing_rec {
                let readable = AccessSet::new(stored_access.clone())
                    .is_ok_and(|set| set.readable_by(&writer_c));
                if !readable {
                    return Err(StoreError::Conflict { current: None });
                }
            }

            // Step 7.3: check `expect`.
            let current_hash = existing_rec
                .as_ref()
                .map(|(r, _, _, _)| r.content_hash.as_str());
            let current_rev = existing_rec.as_ref().map(|(r, _, _, _)| r.rev);
            check_expect(&expect_c, current_hash, current_rev)?;

            // Step 7.4: check existing lane row and fixed wording on standing kinds.
            let existing_lane = find_lane_row(
                &tx,
                &schema_c,
                &space_c,
                &head,
                &keys_c,
                &ns_c,
                &decl_c.kind,
                &id_c,
            )
            .await?;
            let new_wording = found_c.wording_hash.as_ref().map(|h| h.as_str());
            let wording_changed = existing_lane
                .as_ref()
                .is_some_and(|l| l.payload.wording_hash.as_deref() != new_wording);
            if decl_c.standing && wording_changed {
                return Err(StoreError::WordingFixed);
            }

            let writer_tokens = reader_token_lookups(&writer_c, &head.live_epochs, &keys_c)?;

            // Step 7.5: check cited document evidence.
            if let Some(evidence) = &lane_c.evidence {
                check_evidence(
                    &tx,
                    &schema_c,
                    &space_c,
                    &head,
                    &keys_c,
                    evidence,
                    &writer_tokens,
                )
                .await?;
            }

            // Step 7.5b (#3417): resolve inherited access set inside this transaction.
            let inherited = if !lane_c.inherit_access_from.is_empty() {
                Some(
                    resolve_inherited_access(
                        &tx,
                        &schema_c,
                        &space_c,
                        &head,
                        &keys_c,
                        &ns_c,
                        &lane_c.inherit_access_from,
                        &writer_c,
                        &writer_tokens,
                        env_c.principal.as_deref(),
                    )
                    .await?,
                )
            } else {
                None
            };

            // Step 7.5a (D212): check per-principal quota before writing anything.
            if let (Some(quota), Some(principal)) = (&lane_c.quota, env_c.principal.as_deref()) {
                let incoming_postings = u64::try_from(found_c.terms.len()).unwrap_or(u64::MAX);
                check_quota(
                    &tx,
                    &schema_c,
                    &space_c,
                    &head,
                    &keys_c,
                    quota,
                    &ns_c,
                    &decl_c.kind,
                    existing_lane.as_ref().map(|l| l.mirror.lane),
                    principal,
                    incoming_postings,
                )
                .await?;
            }

            let match_changed = match (&existing_lane, &existing_rec, decl_c.match_pointer()) {
                (Some(_), Some((old_rec, ..)), Some(pointer)) if wording_changed => {
                    pointer.get(&old_rec.body).and_then(Json::as_str)
                        != pointer.get(&body_c).and_then(Json::as_str)
                }
                _ => false,
            };

            let (rev, _) = next_doc_rev(&tx, &schema_c).await?;
            let (cur_ek, cur_lk) =
                keys_c
                    .get(&head.current_epoch)
                    .ok_or(StoreError::EpochMissing {
                        epoch: head.current_epoch,
                    })?;

            // Step 7.6: existing record keeps its stored access set; new record inherits or uses default.
            let final_tokens: Vec<String> = if let Some((_, ref stored_access, _, _)) = existing_rec
            {
                env_c.access.clone_from(stored_access);
                stored_access.clone()
            } else if let Some(inherited) = inherited {
                env_c.access.clone_from(&inherited);
                inherited
            } else {
                default_access_c.tokens().to_vec()
            };
            let prev_lookup = existing_rec.as_ref().map(|(_, _, _, lk)| lk.clone());

            let sealed_rec = seal_record_row(
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                &ns_c,
                &decl_c.kind,
                &id_c,
                rev,
                &hash_c,
                &body_c,
                &env_c,
                // Declared puts always maintain v2 lane tables directly; never carry legacy v1
                // `sealed_meta.standing` forward.
                None,
            )?;

            let rec_uid: i64 = if let Some(old_lookup) = prev_lookup {
                let row = tx
                    .query_opt(
                        &format!(
                            "UPDATE {s}.records \
                             SET id_lookup = $1, rev = $2, epoch = $3, updated_at = $4, \
                                 trace_id = $5, access = $6, wrapped_key = $7, sealed_id = $8, \
                                 sealed_body = $9, sealed_meta = $10, sealed_mirror = $11 \
                             WHERE ns OPERATOR(pg_catalog.=) $12 \
                               AND kind OPERATOR(pg_catalog.=) $13 \
                               AND id_lookup OPERATOR(pg_catalog.=) $14 \
                             RETURNING rec_uid"
                        ),
                        &[
                            &sealed_rec.id_lookup,
                            &sealed_rec.rev_i64,
                            &sealed_rec.epoch_i64,
                            &sealed_rec.updated_at,
                            &sealed_rec.trace_id,
                            &sealed_rec.access,
                            &sealed_rec.wrapped_key,
                            &sealed_rec.sealed_id,
                            &sealed_rec.sealed_body,
                            &sealed_rec.sealed_meta,
                            &sealed_rec.sealed_mirror,
                            &ns_c,
                            &decl_c.kind,
                            &old_lookup,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or_else(|| {
                        StoreError::Corrupt(format!(
                            "existing record `{ns_c}/{}/{id_c}` disappeared inside write tx",
                            decl_c.kind
                        ))
                    })?;
                row.get(0)
            } else {
                tx.query_one(
                    &format!(
                        "INSERT INTO {s}.records \
                         (ns, kind, id_lookup, rev, epoch, updated_at, trace_id, access, \
                          wrapped_key, sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) \
                         RETURNING rec_uid"
                    ),
                    &[
                        &sealed_rec.ns,
                        &sealed_rec.kind,
                        &sealed_rec.id_lookup,
                        &sealed_rec.rev_i64,
                        &sealed_rec.epoch_i64,
                        &sealed_rec.updated_at,
                        &sealed_rec.trace_id,
                        &sealed_rec.access,
                        &sealed_rec.wrapped_key,
                        &sealed_rec.sealed_id,
                        &sealed_rec.sealed_body,
                        &sealed_rec.sealed_meta,
                        &sealed_rec.sealed_mirror,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0)
            };

            let lane_id = match existing_lane {
                Some(old_lane) => {
                    let lane_id = old_lane.mirror.lane;
                    let moved_epoch = old_lane.epoch != head.current_epoch;
                    if moved_epoch {
                        // Move dependent rows (`record_vectors`, `record_evidence`, etc.) onto
                        // `current_epoch` before rewriting updated fields.
                        let _ = move_lane_unit_to_epoch(
                            &tx,
                            &schema_c,
                            &space_c,
                            &keys_c,
                            head.current_epoch,
                            lane_id,
                        )
                        .await?;
                    }
                    let new_affirmed = if wording_changed {
                        None
                    } else {
                        old_lane.mirror.affirmed_seq
                    };
                    let created_rev = u64::try_from(old_lane.mirror.created_rev).map_err(|_| {
                        StoreError::Corrupt("negative created_rev in record_lane".to_owned())
                    })?;
                    update_record_lane(
                        &tx,
                        &schema_c,
                        &space_c,
                        head.current_epoch,
                        cur_ek,
                        cur_lk,
                        &RecordLaneInput {
                            lane: lane_id,
                            rec_uid,
                            ns: &ns_c,
                            kind: &decl_c.kind,
                            id: &id_c,
                            rev,
                            created_rev,
                            created_at: &old_lane.payload.created_at,
                            updated_at: &env_c.observed_at,
                            extracted: &found_c,
                            flags: &lane_c.flags,
                            affirmed_seq: new_affirmed,
                            access: &final_tokens,
                        },
                    )
                    .await?;
                    if wording_changed || moved_epoch {
                        write_lane_terms(
                            &tx,
                            &schema_c,
                            &ns_c,
                            &decl_c.kind,
                            lane_id,
                            head.current_epoch,
                            cur_lk,
                            &final_tokens,
                            &found_c.terms,
                            true,
                        )
                        .await?;
                    }
                    if wording_changed {
                        tx.execute(
                            &format!(
                                "DELETE FROM {s}.record_evidence WHERE lane OPERATOR(pg_catalog.=) $1"
                            ),
                            &[&lane_id],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    }
                    if old_lane.payload.keys != found_c.keys || moved_epoch {
                        write_lane_keys(
                            &tx,
                            &schema_c,
                            &ns_c,
                            &decl_c.kind,
                            lane_id,
                            head.current_epoch,
                            cur_lk,
                            &final_tokens,
                            &found_c.keys,
                        )
                        .await?;
                    }
                    if match_changed {
                        tx.execute(
                            &format!(
                                "DELETE FROM {s}.record_vectors WHERE lane OPERATOR(pg_catalog.=) $1"
                            ),
                            &[&lane_id],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    }
                    lane_id
                }
                None => {
                    let (created_rev, created_at) = if existing_rec.is_some() {
                        first_put(&tx, &schema_c, &space_c, &head, &keys_c, &target_c).await?
                    } else {
                        None
                    }
                    .unwrap_or_else(|| (rev, env_c.observed_at.clone()));

                    let lane_id = next_lane_id(&tx, &schema_c).await?;
                    insert_record_lane(
                        &tx,
                        &schema_c,
                        &space_c,
                        head.current_epoch,
                        cur_ek,
                        cur_lk,
                        &RecordLaneInput {
                            lane: lane_id,
                            rec_uid,
                            ns: &ns_c,
                            kind: &decl_c.kind,
                            id: &id_c,
                            rev,
                            created_rev,
                            created_at: &created_at,
                            updated_at: &env_c.observed_at,
                            extracted: &found_c,
                            flags: &lane_c.flags,
                            affirmed_seq: None,
                            access: &final_tokens,
                        },
                    )
                    .await?;
                    write_lane_terms(
                        &tx,
                        &schema_c,
                        &ns_c,
                        &decl_c.kind,
                        lane_id,
                        head.current_epoch,
                        cur_lk,
                        &final_tokens,
                        &found_c.terms,
                        true,
                    )
                    .await?;
                    write_lane_keys(
                        &tx,
                        &schema_c,
                        &ns_c,
                        &decl_c.kind,
                        lane_id,
                        head.current_epoch,
                        cur_lk,
                        &final_tokens,
                        &found_c.keys,
                    )
                    .await?;
                    lane_id
                }
            };

            let postings_i64 = i64::try_from(found_c.terms.len())
                .map_err(|_| StoreError::Corrupt("postings_count exceeds i64".to_owned()))?;
            write_lane_charge(
                &tx,
                &schema_c,
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                lane_id,
                &ns_c,
                &decl_c.kind,
                env_c.principal.as_deref(),
                postings_i64,
            )
            .await?;

            if let Some(evidence) = &lane_c.evidence {
                let stored_ev = StoredRecordEvidence::from_evidence(evidence);
                write_lane_evidence(
                    &tx,
                    &schema_c,
                    &space_c,
                    head.current_epoch,
                    cur_ek,
                    cur_lk,
                    lane_id,
                    &final_tokens,
                    &stored_ev,
                )
                .await?;
            }

            let rev_i64 = rev_to_i64(rev)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.record_kinds SET updated_rev = $1 \
                     WHERE ns OPERATOR(pg_catalog.=) $2 AND kind OPERATOR(pg_catalog.=) $3"
                ),
                &[&rev_i64, &ns_c, &decl_c.kind],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            let change = seal_change_row(
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                rev,
                "record",
                &target_c,
                Some(hash_c.as_str().to_owned()),
                env_c.trace_id.clone(),
                env_c.principal.clone(),
                &env_c.observed_at,
                &final_tokens,
            )?;
            insert_sealed_change(&tx, &schema_c, &change).await?;

            let embed = match (&lane_c.model, found_c.match_digest) {
                (Some(model), Some(digest)) => {
                    let held: bool = tx
                        .query_one(
                            &format!(
                                "SELECT EXISTS ( \
                                     SELECT 1 FROM {s}.record_vectors \
                                     WHERE lane OPERATOR(pg_catalog.=) $1 \
                                       AND model OPERATOR(pg_catalog.=) $2 \
                                 )"
                            ),
                            &[&lane_id, &model.as_str()],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    (!held).then_some(digest)
                }
                _ => None,
            };

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(DeclaredPut {
                meta: RecordMeta {
                    ns: ns_c,
                    kind: decl_c.kind,
                    id: id_c,
                    rev,
                    content_hash: hash_c,
                },
                embed,
                access: final_tokens,
            }))
        })?;

        match outcome {
            Ok(put) => {
                ctx.id_cache.evict_below_rev(put.meta.rev);
                return Ok(put);
            }
            Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
        }
    }
    Err(StoreError::Busy)
}

/// `DocumentStore::put_record_vector` (section 4.2 step 8, section 11.1).
pub(crate) fn put_record_vector_impl(
    ctx: &PgSpaceContext,
    ns: &str,
    decl: &RecordDecl,
    id: &str,
    digest: &[u8; 32],
    model: &ModelId,
    vector: Vec<f32>,
) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    decl.check()?;
    if decl.matched.is_none() {
        return Err(StoreError::invalid(
            "a record vector needs a kind that declares a match field",
        ));
    }
    let unit = unit_vector(&vector).ok_or_else(|| {
        StoreError::invalid("a record vector must be non-empty, finite and non-zero")
    })?;
    let blob = encode_vector(&unit);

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
    let decl_owned = decl.clone();
    let id_owned = id.to_owned();
    let digest_owned = *digest;
    let model_owned = model.as_str().to_owned();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let ns_c = ns_owned.clone();
        let decl_c = decl_owned.clone();
        let id_c = id_owned.clone();
        let model_c = model_owned.clone();
        let blob_c = blob.clone();
        let keys_c = keys.clone();

        let ctx_c = ctx.clone();
        let outcome: Result<bool, Vec<u64>> = ctx.pool.runtime().block_on(async move {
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

            require_ready(&tx, &schema_c, &ns_c, &decl_c).await?;
            let Some(row) = find_lane_row(
                &tx,
                &schema_c,
                &space_c,
                &head,
                &keys_c,
                &ns_c,
                &decl_c.kind,
                &id_c,
            )
            .await?
            else {
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(Ok(false));
            };
            if row.mirror.match_digest.as_ref() != Some(&digest_owned) {
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(Ok(false));
            }

            if row.epoch != head.current_epoch {
                // Keep the entire lane unit on `current_epoch` so `record_vectors` never
                // straddles an older `record_lane` epoch (phase 6 §4.7).
                let _ = move_lane_unit_to_epoch(
                    &tx,
                    &schema_c,
                    &space_c,
                    &keys_c,
                    head.current_epoch,
                    row.mirror.lane,
                )
                .await?;
            }

            let (cur_ek, cur_lk) =
                keys_c
                    .get(&head.current_epoch)
                    .ok_or(StoreError::EpochMissing {
                        epoch: head.current_epoch,
                    })?;
            write_lane_vector(
                &tx,
                &schema_c,
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                row.mirror.lane,
                &model_c,
                &blob_c,
                &row.mirror.access,
            )
            .await?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(true))
        })?;

        match outcome {
            Ok(stored) => return Ok(stored),
            Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
        }
    }
    Err(StoreError::Busy)
}

/// Restore one record's lane metadata and derived index rows inside an archive import transaction.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn import_lane_row(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    rec_uid: i64,
    ns: &str,
    decl: &RecordDecl,
    id: &str,
    rev: Rev,
    body: &Json,
    updated_at: &str,
    access: &[String],
    principal: Option<&str>,
    created_rev: Rev,
    created_at: &str,
    flags: &[MemoryFlag],
    affirmed_seq: Option<i64>,
    kind_stale: bool,
    lane_wording_hash: Option<Option<&str>>,
    lane_match_digest: Option<Option<[u8; 32]>>,
) -> Result<i64, StoreError> {
    let s = schema.as_str();
    let hash = decl.hash();
    let decl_json = canonical_json(&decl.to_json());
    tx.execute(
        &format!(
            "INSERT INTO {s}.record_kinds \
             (ns, kind, decl_hash, decl_json, stale, generation, postings, updated_rev) \
             VALUES ($1, $2, $3, $4, false, 1, 0, 0) \
             ON CONFLICT (ns, kind) DO NOTHING"
        ),
        &[&ns, &decl.kind, &hash.as_str(), &decl_json],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let mut extracted = if kind_stale {
        extract(decl, body).unwrap_or_else(|_| umbel_store::lane::Extracted {
            texts: [None, None, None, None],
            keys: Vec::new(),
            terms: Vec::new(),
            lengths: [0; 4],
            match_digest: None,
            wording_hash: None,
        })
    } else {
        extract(decl, body)?
    };
    if kind_stale {
        if let Some(opt_wording) = lane_wording_hash {
            extracted.wording_hash = match opt_wording {
                Some(raw) => Some(umbel_store::ContentHash::parse(raw).map_err(|e| {
                    StoreError::invalid(format!("archived standing `laneWordingHash`: {e}"))
                })?),
                None => None,
            };
        }
        if let Some(opt_digest) = lane_match_digest {
            extracted.match_digest = opt_digest;
        }
    }
    let lane_id = next_lane_id(tx, schema).await?;
    insert_record_lane(
        tx,
        schema,
        space_id,
        epoch,
        ek,
        lk,
        &RecordLaneInput {
            lane: lane_id,
            rec_uid,
            ns,
            kind: &decl.kind,
            id,
            rev,
            created_rev,
            created_at,
            updated_at,
            extracted: &extracted,
            flags,
            affirmed_seq,
            access,
        },
    )
    .await?;
    let postings = write_lane_terms(
        tx,
        schema,
        ns,
        &decl.kind,
        lane_id,
        epoch,
        lk,
        access,
        &extracted.terms,
        true,
    )
    .await?;
    write_lane_keys(
        tx,
        schema,
        ns,
        &decl.kind,
        lane_id,
        epoch,
        lk,
        access,
        &extracted.keys,
    )
    .await?;
    write_lane_charge(
        tx, schema, space_id, epoch, ek, lk, lane_id, ns, &decl.kind, principal, postings,
    )
    .await?;
    Ok(lane_id)
}
