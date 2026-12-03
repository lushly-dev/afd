//! Standing evaluation, person decisions (`decide_record`), and document own-marks
//! (`mark_document_own`, `unmark_document_own*`, `document_own`) for `umbel-store-postgres`
//! (records host specification, section 6; D160–D162).

use std::collections::{BTreeMap, HashMap};

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::lane::{
    Affirmation, AffirmationSeen, Decided, Decision, Evidence, LabelSource, Marked, OwnBasis,
    OwnInfo, OwnMark, RecordDecision, RecordDecl, SourceSeen, Standing, StandingLabel,
    StandingView,
};
use umbel_store::{ReaderFilter, Rev, StoreError, check_identifier, record_target};

use crate::documents::insert_sealed_change;
use crate::documents_codec::{
    DOC_HEAD_SELECT, OpenedDocumentHead, StoredDocumentMeta, doc_meta_from_head,
    open_document_head, seal_change_row,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::lane::codec::{
    DOC_STANDING_SELECT, OpenedRecordLane, RECORD_DECISION_SELECT, RECORD_EVIDENCE_SELECT,
    RECORD_LANE_SELECT, StoredDocOwn, StoredDocStanding, StoredRecordDecision,
    insert_record_decision, open_doc_standing_row, open_record_decision_row,
    open_record_evidence_row, open_record_lane_row, parse_content_hash,
    sync_doc_standing_from_head, update_record_lane_affirmed_seq,
};
use crate::lane::rotation::move_lane_unit_to_epoch;
use crate::lane::{LANE_BATCH, reader_token_lookups, refuse_derivation, require_ready};
use crate::schema::SchemaName;
use crate::seal::{
    EpochKey, LookupDomain, LookupKey, PaddingBucket, ValueAad, access_lookups, lookup_value,
    seal_value, wrap_data_key,
};
use crate::space::{
    EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, all_epoch_lookups, many_epoch_lookups,
    parse_rev_i64, rev_to_i64,
};
use crate::tx::{HeadRow, TxAccess, TxMode, next_doc_rev};

/// Persist updated `documents.sealed_meta` and ensure the modified `documents` row is written on
/// `current_epoch` (phase 6 §4.7 write-after-switch rule). Updates `opened.id_lookup` and
/// `opened.epoch` in place so subsequent helpers see the new epoch/lookup.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn update_document_meta_at_current_epoch(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    current_epoch: u64,
    cur_ek: &EpochKey,
    cur_lk: &LookupKey,
    opened: &mut OpenedDocumentHead,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let doc_rev = parse_rev_i64(opened.mirror.rev)?;
    let new_meta = StoredDocumentMeta {
        record_json: opened.meta.record_json.clone(),
        held_hash: opened.meta.held_hash.clone(),
        own: opened.meta.own.clone(),
    };
    let payload = serde_json::to_vec(&new_meta)
        .map_err(|e| StoreError::Corrupt(format!("document meta json: {e}")))?;
    let sealed_meta = seal_value(
        &opened.dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: &opened.mirror.id,
            rev: doc_rev,
            column: "sealed_meta",
        },
        &payload,
        PaddingBucket::Content,
    )?;

    if opened.epoch == current_epoch {
        tx.execute(
            &format!(
                "UPDATE {s}.documents SET sealed_meta = $1 \
                 WHERE id_lookup OPERATOR(pg_catalog.=) $2"
            ),
            &[&sealed_meta, &opened.id_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        return Ok(());
    }

    let cur_i64 = crate::lane::codec::epoch_to_i64(current_epoch)?;
    let new_id_lookup = lookup_value(cur_lk, LookupDomain::DocId, opened.mirror.id.as_bytes());
    let new_access = access_lookups(cur_lk, &opened.mirror.access);
    let new_wrapped = wrap_data_key(
        cur_ek,
        space_id,
        current_epoch,
        "documents",
        &new_id_lookup,
        &opened.dk,
    )?;
    tx.execute(
        &format!(
            "UPDATE {s}.documents \
             SET id_lookup = $1, epoch = $2, access = $3, wrapped_key = $4, sealed_meta = $5 \
             WHERE id_lookup OPERATOR(pg_catalog.=) $6"
        ),
        &[
            &new_id_lookup,
            &cur_i64,
            &new_access,
            &new_wrapped,
            &sealed_meta,
            &opened.id_lookup,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    opened.id_lookup = new_id_lookup;
    opened.epoch = current_epoch;
    Ok(())
}

/// Evaluated standing result for one `record_lane` row.
#[derive(Debug, Clone)]
pub(crate) struct EvaluatedStanding {
    pub(crate) admitted: bool,
    pub(crate) label: Option<StandingLabel>,
}

/// Extract `(stored_at, generated_at)` from `documents.sealed_meta.record_json` matching
/// `store-embedded/src/lane/standing.rs`'s `STORED_AT` and `GENERATED_AT`.
pub(crate) fn document_dates(record_json: &str) -> Result<(String, Option<String>), StoreError> {
    let parsed: Value = serde_json::from_str(record_json)
        .map_err(|e| StoreError::Corrupt(format!("document record json: {e}")))?;
    let stored_at = parsed
        .pointer("/envelope/observedAt")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let generated_at = parsed
        .pointer("/envelope/generated/at")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok((stored_at, generated_at))
}

/// Evaluate standing labels and admission for a slice of already reader-authorized `record_lane`
/// rows inside a single snapshot transaction.
///
/// Every query on `record_decisions`, `record_evidence`, and `documents` includes an explicit
/// `access && $reader_tokens` predicate (defence in depth alongside forced RLS). Unreadable cited
/// documents are checked via `doc_standing` solely for `OwnBasis` and `levels`, never exposing any
/// field of the document (`seen: None`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn evaluate_standing(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &HeadRow,
    reader_tokens: &[Vec<u8>],
    keys: &EpochKeyMap,
    decl: &RecordDecl,
    view: &StandingView,
    lanes: &[OpenedRecordLane],
) -> Result<BTreeMap<i64, EvaluatedStanding>, StoreError> {
    let mut out = BTreeMap::new();
    if !decl.standing {
        for lane in lanes {
            out.insert(
                lane.mirror.lane,
                EvaluatedStanding {
                    admitted: true,
                    label: None,
                },
            );
        }
        return Ok(out);
    }
    if lanes.is_empty() {
        return Ok(out);
    }
    let s = schema.as_str();

    // 1. Fetch affirming decisions referenced by `affirmed_seq`, under explicit `access && $reader`.
    //    Do NOT filter on plain `decision = 'affirm'` in SQL so a tampered plain column is still
    //    fetched, mirror-verified, and rejected with `StoreError::Corrupt` (fail closed).
    let mut seqs: Vec<i64> = lanes.iter().filter_map(|l| l.mirror.affirmed_seq).collect();
    seqs.sort_unstable();
    seqs.dedup();
    let mut decisions_by_seq = HashMap::new();
    for chunk in seqs.chunks(LANE_BATCH) {
        let rows = tx
            .query(
                &format!(
                    "SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions \
                     WHERE seq OPERATOR(pg_catalog.=) ANY($1) \
                       AND access OPERATOR(pg_catalog.&&) $2"
                ),
                &[&chunk, &reader_tokens],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for row in rows {
            let opened = open_record_decision_row(&row, space_id, keys)?;
            decisions_by_seq.insert(opened.mirror.seq, opened);
        }
    }

    // 2. Fetch evidence for these lanes, under explicit `access && $reader`.
    //    Do NOT filter on plain `verbatim = true` in SQL so a tampered `verbatim` column is
    //    still fetched, mirror-verified, and rejected with `StoreError::Corrupt`.
    let lane_ids: Vec<i64> = lanes.iter().map(|l| l.mirror.lane).collect();
    let mut evidence_by_lane = HashMap::new();
    for chunk in lane_ids.chunks(LANE_BATCH) {
        let rows = tx
            .query(
                &format!(
                    "SELECT {RECORD_EVIDENCE_SELECT} FROM {s}.record_evidence \
                     WHERE lane OPERATOR(pg_catalog.=) ANY($1) \
                       AND access OPERATOR(pg_catalog.&&) $2"
                ),
                &[&chunk, &reader_tokens],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for row in rows {
            let opened = open_record_evidence_row(&row, space_id, keys)?;
            evidence_by_lane.insert(opened.mirror.lane, opened);
        }
    }

    // 3. For cited verbatim documents, read `doc_standing` (all cited docs, sealed standing facts
    //    only) and `documents` (strictly reader-filtered via RLS + explicit `access && $reader`
    //    for `SourceSeen` and cross-check tamper detection).
    let mut cited_docs: Vec<String> = evidence_by_lane
        .values()
        .filter(|ev| ev.payload.verbatim)
        .map(|ev| ev.payload.doc.clone())
        .collect();
    cited_docs.sort();
    cited_docs.dedup();

    let mut standing_by_doc: HashMap<String, StoredDocStanding> = HashMap::new();
    let mut readable_docs: HashMap<String, (OpenedDocumentHead, umbel_store::DocMeta)> =
        HashMap::new();
    if !cited_docs.is_empty() {
        for chunk in cited_docs.chunks(LANE_BATCH) {
            let doc_lookups = many_epoch_lookups(
                LookupDomain::DocId,
                chunk.iter().map(String::as_bytes),
                &head.live_epochs,
                keys,
            )?;
            let st_rows = tx
                .query(
                    &format!(
                        "SELECT {DOC_STANDING_SELECT} FROM {s}.doc_standing \
                         WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"
                    ),
                    &[&doc_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in st_rows {
                let opened = open_doc_standing_row(&row, space_id, keys)?;
                standing_by_doc.insert(opened.attest.doc_id.clone(), opened.attest);
            }

            let doc_rows = tx
                .query(
                    &format!(
                        "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                         WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND access OPERATOR(pg_catalog.&&) $2"
                    ),
                    &[&doc_lookups, &reader_tokens],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in doc_rows {
                let opened = open_document_head(&row, space_id, keys)?;
                let meta = doc_meta_from_head(&opened)?;
                let expected_own = StoredDocOwn::from_opt_value(opened.meta.own.as_ref())?;
                let expected_held =
                    opened.meta.held_hash.as_deref() == Some(meta.content_hash.as_str());
                let expected_rev = parse_rev_i64(opened.mirror.rev)?;
                if let Some(st) = standing_by_doc.get(&opened.mirror.id) {
                    // Fail closed if `doc_standing` disagrees with a readable `documents` row.
                    if st.rev != expected_rev
                        || st.collection != opened.mirror.collection
                        || st.content_hash != meta.content_hash.as_str()
                        || st.held != expected_held
                        || st.own != expected_own
                    {
                        return Err(StoreError::Corrupt(format!(
                            "doc_standing disagrees with documents row for `{}`",
                            opened.mirror.id
                        )));
                    }
                } else {
                    // Pre-v2 migrated document not yet backfilled into `doc_standing`.
                    standing_by_doc.insert(
                        opened.mirror.id.clone(),
                        StoredDocStanding {
                            doc_id: opened.mirror.id.clone(),
                            rev: expected_rev,
                            collection: opened.mirror.collection.clone(),
                            content_hash: meta.content_hash.as_str().to_owned(),
                            held: expected_held,
                            own: expected_own,
                        },
                    );
                }
                readable_docs.insert(opened.mirror.id.clone(), (opened, meta));
            }
        }
    }

    // 4. Compute standing label and admission per lane.
    for lane in lanes {
        let mut affirmation = None;
        let mut affirmed_at_level = false;
        if let Some(seq) = lane.mirror.affirmed_seq {
            let Some(dec) = decisions_by_seq.get(&seq) else {
                return Err(StoreError::Corrupt(format!(
                    "record_lane {} references missing or inaccessible affirmed_seq {seq}",
                    lane.mirror.lane
                )));
            };
            if dec.mirror.ns != lane.mirror.ns
                || dec.mirror.kind != lane.mirror.kind
                || dec.mirror.id != lane.mirror.id
                || dec.payload.decision != Decision::Affirm.as_str()
            {
                return Err(StoreError::Corrupt(format!(
                    "record_lane {} affirmed_seq {seq} does not reference an affirm decision for this record",
                    lane.mirror.lane
                )));
            }
            if Some(dec.payload.wording_hash.as_str()) == lane.payload.wording_hash.as_deref()
                && view.person.iter().any(|p| p == &dec.payload.by)
            {
                affirmed_at_level = view.levels.is_empty()
                    || view
                        .levels
                        .iter()
                        .any(|lvl| lvl == &dec.payload.assurance.level);
                affirmation = Some(Affirmation {
                    at: dec.payload.at.clone(),
                    level: dec.payload.assurance.level.clone(),
                    seen: Some(AffirmationSeen {
                        by: dec.payload.by.clone(),
                        assurance: dec.payload.assurance.clone(),
                    }),
                });
            }
        }

        let mut source = None;
        let mut attested_at_level = false;
        if let Some(ev) = evidence_by_lane.get(&lane.mirror.lane)
            && ev.payload.verbatim
            && let Some(st) = standing_by_doc.get(&ev.payload.doc)
            && st.content_hash == ev.payload.doc_hash
        {
            let by_collection = st.held
                && view
                    .own
                    .iter()
                    .any(|o| o.id == st.collection && o.speaker == ev.payload.speaker);
            let marked_match = if !view.command_writable.iter().any(|c| c == &st.collection)
                && let Some(own) = &st.own
                && own.doc_hash == st.content_hash
                && view.person.iter().any(|p| p == &own.by)
                && own.speaker == ev.payload.speaker
            {
                let lvl_ok = view.levels.is_empty()
                    || view.levels.iter().any(|lvl| lvl == &own.assurance.level);
                Some(lvl_ok)
            } else {
                None
            };

            if by_collection || marked_match.is_some() {
                let basis = if by_collection {
                    OwnBasis::Collection
                } else {
                    OwnBasis::Marked
                };
                attested_at_level = by_collection || marked_match == Some(true);
                let seen = if let Some((doc_head, _)) = readable_docs.get(&ev.payload.doc) {
                    let (stored_at, generated_at) = document_dates(&doc_head.meta.record_json)?;
                    Some(SourceSeen {
                        doc: ev.payload.doc.clone(),
                        content_hash: parse_content_hash(&ev.payload.doc_hash)?,
                        units: ev.payload.units.clone(),
                        rule: ev.payload.rule.clone(),
                        speaker: ev.payload.speaker.clone(),
                        stored_at,
                        generated_at,
                    })
                } else {
                    None
                };
                source = Some(LabelSource { basis, seen });
            }
        }

        let standing = if affirmation.is_some() {
            Standing::Affirmed
        } else if source.is_some() {
            Standing::Attested
        } else {
            Standing::Unverified
        };
        let admitted = if view.levels.is_empty() {
            view.admits(standing)
        } else {
            match standing {
                Standing::Affirmed => view.admits(Standing::Affirmed) && affirmed_at_level,
                Standing::Attested => view.admits(Standing::Attested) && attested_at_level,
                Standing::Unverified => view.admits(Standing::Unverified),
            }
        };

        out.insert(
            lane.mirror.lane,
            EvaluatedStanding {
                admitted,
                label: Some(StandingLabel {
                    standing,
                    affirmed: affirmation,
                    source,
                }),
            },
        );
    }

    Ok(out)
}

/// Step 7.5 of a declared put: verify the cited document is stored with `evidence.doc_hash` and
/// readable by `writer`. Also lazily backfills `doc_standing` if the document predates v2.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn check_evidence(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &HeadRow,
    keys: &EpochKeyMap,
    evidence: &Evidence,
    writer_tokens: &[Vec<u8>],
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let doc_lookups = all_epoch_lookups(
        LookupDomain::DocId,
        evidence.doc.as_bytes(),
        &head.live_epochs,
        keys,
    )?;
    let rows = tx
        .query(
            &format!(
                "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                   AND access OPERATOR(pg_catalog.&&) $2"
            ),
            &[&doc_lookups, &writer_tokens],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    for row in rows {
        let opened = open_document_head(&row, space_id, keys)?;
        if opened.mirror.id == evidence.doc {
            let meta = doc_meta_from_head(&opened)?;
            if meta.content_hash == evidence.doc_hash {
                // Ensure `doc_standing` exists for pre-v2 migrated documents.
                let has_standing: bool = tx
                    .query_one(
                        &format!(
                            "SELECT EXISTS ( \
                                 SELECT 1 FROM {s}.doc_standing \
                                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                             )"
                        ),
                        &[&doc_lookups],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                if !has_standing {
                    let (cur_ek, cur_lk) =
                        keys.get(&head.current_epoch)
                            .ok_or(StoreError::EpochMissing {
                                epoch: head.current_epoch,
                            })?;
                    sync_doc_standing_from_head(
                        tx,
                        schema,
                        space_id,
                        head.current_epoch,
                        cur_ek,
                        cur_lk,
                        &head.live_epochs,
                        keys,
                        &opened,
                    )
                    .await?;
                }
                return Ok(());
            }
        }
    }
    Err(StoreError::EvidenceInvalid(
        "the cited document must be stored with the cited content hash and readable by the writer"
            .to_owned(),
    ))
}

/// `DocumentStore::decide_record` (section 6.1).
pub(crate) fn decide_record_impl(
    ctx: &PgSpaceContext,
    ns: &str,
    decl: &RecordDecl,
    id: &str,
    decision: RecordDecision,
    view: &StandingView,
    reader: &ReaderFilter,
) -> Result<Decided, StoreError> {
    umbel_store::blocking::check()?;
    refuse_derivation(reader)?;
    if !decl.standing {
        return Err(StoreError::invalid(
            "a decision is made on a record of a standing kind",
        ));
    }
    decision.check()?;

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
    let view_owned = view.clone();
    let reader_owned = reader.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let ns_c = ns_owned.clone();
        let decl_c = decl_owned.clone();
        let id_c = id_owned.clone();
        let dec_c = decision.clone();
        let view_c = view_owned.clone();
        let reader_c = reader_owned.clone();
        let keys_c = keys.clone();

        let ctx_c = ctx.clone();
        let outcome: Result<Decided, Vec<u64>> = ctx.pool.runtime().block_on(async move {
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

            let reader_tokens = reader_token_lookups(&reader_c, &head.live_epochs, &keys_c)?;
            if reader_tokens.is_empty() {
                return Err(StoreError::NotFound);
            }

            let id_lookups = all_epoch_lookups(
                LookupDomain::RecordId,
                id_c.as_bytes(),
                &head.live_epochs,
                &keys_c,
            )?;
            let s = schema_c.as_str();
            let lane_rows = tx
                .query(
                    &format!(
                        "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                         WHERE ns OPERATOR(pg_catalog.=) $1 \
                           AND kind OPERATOR(pg_catalog.=) $2 \
                           AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                           AND access OPERATOR(pg_catalog.&&) $4 \
                         FOR UPDATE"
                    ),
                    &[&ns_c, &decl_c.kind, &id_lookups, &reader_tokens],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let mut found_lane = None;
            for row in lane_rows {
                let opened = open_record_lane_row(&row, &space_c, &keys_c)?;
                if opened.mirror.id == id_c {
                    found_lane = Some(opened);
                    break;
                }
            }
            let Some(mut opened_lane) = found_lane else {
                return Err(StoreError::NotFound);
            };

            // Evaluate current affirmed state using `view_c.person`.
            let before = evaluate_standing(
                &tx,
                &schema_c,
                &space_c,
                &head,
                &reader_tokens,
                &keys_c,
                &decl_c,
                &view_c,
                std::slice::from_ref(&opened_lane),
            )
            .await?;
            let currently_affirmed = before
                .get(&opened_lane.mirror.lane)
                .and_then(|e| e.label.as_ref())
                .is_some_and(|l| l.standing == Standing::Affirmed);
            let writes = match dec_c.decision {
                Decision::Affirm => !currently_affirmed,
                Decision::Withdraw => opened_lane.mirror.affirmed_seq.is_some(),
            };

            let access_tokens = opened_lane.mirror.access.clone();
            let mut taken = None;
            if writes {
                let wording = opened_lane.payload.wording_hash.clone().ok_or_else(|| {
                    StoreError::Corrupt("a standing record's lane row holds no wording".to_owned())
                })?;
                if opened_lane.epoch != head.current_epoch {
                    let _ = move_lane_unit_to_epoch(
                        &tx,
                        &schema_c,
                        &space_c,
                        &keys_c,
                        head.current_epoch,
                        opened_lane.mirror.lane,
                    )
                    .await?;
                    // Reload opened_lane under current epoch.
                    let reloaded = tx
                        .query_one(
                            &format!(
                                "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                                 WHERE lane OPERATOR(pg_catalog.=) $1"
                            ),
                            &[&opened_lane.mirror.lane],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    opened_lane = open_record_lane_row(&reloaded, &space_c, &keys_c)?;
                }

                let (rev, _) = next_doc_rev(&tx, &schema_c).await?;
                let seq = rev_to_i64(rev)?;
                let (cur_ek, cur_lk) =
                    keys_c
                        .get(&head.current_epoch)
                        .ok_or(StoreError::EpochMissing {
                            epoch: head.current_epoch,
                        })?;
                let dec_payload = StoredRecordDecision {
                    id: id_c.clone(),
                    decision: dec_c.decision.as_str().to_owned(),
                    wording_hash: wording,
                    by: dec_c.by.clone(),
                    at: dec_c.at.clone(),
                    assurance: dec_c.assurance.clone(),
                    trace_id: dec_c.trace_id.clone(),
                };
                insert_record_decision(
                    &tx,
                    &schema_c,
                    &space_c,
                    head.current_epoch,
                    cur_ek,
                    cur_lk,
                    seq,
                    &ns_c,
                    &decl_c.kind,
                    &access_tokens,
                    &dec_payload,
                )
                .await?;

                let new_affirmed_seq = match dec_c.decision {
                    Decision::Affirm => Some(seq),
                    Decision::Withdraw => None,
                };
                update_record_lane_affirmed_seq(
                    &tx,
                    &schema_c,
                    &space_c,
                    &opened_lane,
                    new_affirmed_seq,
                )
                .await?;
                opened_lane.mirror.affirmed_seq = new_affirmed_seq;

                let target = record_target(&ns_c, &decl_c.kind, &id_c);
                let change = seal_change_row(
                    &space_c,
                    head.current_epoch,
                    cur_ek,
                    cur_lk,
                    rev,
                    "standing",
                    &target,
                    None,
                    dec_c.trace_id.clone(),
                    Some(dec_c.by.clone()),
                    &dec_c.at,
                    &access_tokens,
                )?;
                insert_sealed_change(&tx, &schema_c, &change).await?;
                taken = Some(rev);
            }

            // Compute the label after the decision (ignoring `view.admit`).
            let after = evaluate_standing(
                &tx,
                &schema_c,
                &space_c,
                &head,
                &reader_tokens,
                &keys_c,
                &decl_c,
                &view_c,
                std::slice::from_ref(&opened_lane),
            )
            .await?;
            let label = after
                .into_values()
                .next()
                .and_then(|e| e.label)
                .ok_or_else(|| {
                    StoreError::Corrupt("a decided record is not labelled".to_owned())
                })?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(Decided {
                label,
                rev: taken,
                access: access_tokens,
            }))
        })?;

        match outcome {
            Ok(decided) => return Ok(decided),
            Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
        }
    }
    Err(StoreError::Busy)
}

/// `DocumentStore::mark_document_own` (section 6.2).
pub(crate) fn mark_document_own_impl(
    ctx: &PgSpaceContext,
    mark: OwnMark,
    reader: &ReaderFilter,
) -> Result<Marked, StoreError> {
    umbel_store::blocking::check()?;
    refuse_derivation(reader)?;
    mark.check()?;

    let hint = ctx.read_head_hint()?;
    let mut needed = hint.live_epochs;
    if !needed.contains(&hint.current_epoch) {
        needed.push(hint.current_epoch);
    }
    let mut keys = ctx.preload_epochs(&needed)?;

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let reader_owned = reader.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let mark_c = mark.clone();
        let reader_c = reader_owned.clone();
        let keys_c = keys.clone();

        let ctx_c = ctx.clone();
        let outcome: Result<Marked, Vec<u64>> = ctx.pool.runtime().block_on(async move {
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

            let reader_tokens = reader_token_lookups(&reader_c, &head.live_epochs, &keys_c)?;
            if reader_tokens.is_empty() {
                return Err(StoreError::NotFound);
            }

            let doc_lookups = all_epoch_lookups(
                LookupDomain::DocId,
                mark_c.doc.as_bytes(),
                &head.live_epochs,
                &keys_c,
            )?;
            let s = schema_c.as_str();
            let rows = tx
                .query(
                    &format!(
                        "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                         WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND access OPERATOR(pg_catalog.&&) $2 \
                         ORDER BY id_lookup ASC FOR UPDATE"
                    ),
                    &[&doc_lookups, &reader_tokens],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let mut matched = None;
            for row in rows {
                let opened = open_document_head(&row, &space_c, &keys_c)?;
                if opened.mirror.id == mark_c.doc {
                    matched = Some(opened);
                    break;
                }
            }
            let Some(mut opened) = matched else {
                return Err(StoreError::NotFound);
            };

            let doc_meta = doc_meta_from_head(&opened)?;
            if doc_meta.content_hash != mark_c.doc_hash {
                return Err(StoreError::Conflict {
                    current: Some(doc_meta.content_hash.as_str().to_owned()),
                });
            }

            if let Some(existing_own) = StoredDocOwn::from_opt_value(opened.meta.own.as_ref())?
                && existing_own.doc_hash == mark_c.doc_hash.as_str()
                && existing_own.speaker == mark_c.speaker
                && existing_own.by == mark_c.by
            {
                let rev = parse_rev_i64(existing_own.rev)?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(Ok(Marked { rev, wrote: false }));
            }

            let (rev, _) = next_doc_rev(&tx, &schema_c).await?;
            let rev_i64 = rev_to_i64(rev)?;
            let stored_own = StoredDocOwn {
                doc_hash: mark_c.doc_hash.as_str().to_owned(),
                speaker: mark_c.speaker.clone(),
                rev: rev_i64,
                by: mark_c.by.clone(),
                at: mark_c.at.clone(),
                assurance: mark_c.assurance.clone(),
                trace_id: mark_c.trace_id.clone(),
            };
            opened.meta.own = Some(stored_own.to_value()?);

            let (cur_ek, cur_lk) =
                keys_c
                    .get(&head.current_epoch)
                    .ok_or(StoreError::EpochMissing {
                        epoch: head.current_epoch,
                    })?;
            update_document_meta_at_current_epoch(
                &tx,
                &schema_c,
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                &mut opened,
            )
            .await?;
            sync_doc_standing_from_head(
                &tx,
                &schema_c,
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                &head.live_epochs,
                &keys_c,
                &opened,
            )
            .await?;

            let change = seal_change_row(
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                rev,
                "standing",
                &mark_c.doc,
                None,
                mark_c.trace_id.clone(),
                Some(mark_c.by.clone()),
                &mark_c.at,
                &opened.mirror.access,
            )?;
            insert_sealed_change(&tx, &schema_c, &change).await?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(Marked { rev, wrote: true }))
        })?;

        match outcome {
            Ok(marked) => return Ok(marked),
            Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
        }
    }
    Err(StoreError::Busy)
}

/// `DocumentStore::unmark_document_own` / `unmark_document_own_by` (section 6.2, #3406).
pub(crate) fn unmark_document_own_impl(
    ctx: &PgSpaceContext,
    doc: &str,
    at: &str,
    trace_id: Option<&str>,
    by: Option<&str>,
    reader: &ReaderFilter,
) -> Result<Rev, StoreError> {
    umbel_store::blocking::check()?;
    refuse_derivation(reader)?;
    check_identifier("a document id", doc)?;

    let hint = ctx.read_head_hint()?;
    let mut needed = hint.live_epochs;
    if !needed.contains(&hint.current_epoch) {
        needed.push(hint.current_epoch);
    }
    let mut keys = ctx.preload_epochs(&needed)?;

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let doc_owned = doc.to_owned();
    let at_owned = at.to_owned();
    let trace_owned = trace_id.map(str::to_owned);
    let by_owned = by.map(str::to_owned);
    let reader_owned = reader.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let doc_c = doc_owned.clone();
        let at_c = at_owned.clone();
        let trace_c = trace_owned.clone();
        let by_c = by_owned.clone();
        let reader_c = reader_owned.clone();
        let keys_c = keys.clone();

        let ctx_c = ctx.clone();
        let outcome: Result<Rev, Vec<u64>> = ctx.pool.runtime().block_on(async move {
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

            let reader_tokens = reader_token_lookups(&reader_c, &head.live_epochs, &keys_c)?;
            if reader_tokens.is_empty() {
                return Err(StoreError::NotFound);
            }

            let doc_lookups = all_epoch_lookups(
                LookupDomain::DocId,
                doc_c.as_bytes(),
                &head.live_epochs,
                &keys_c,
            )?;
            let s = schema_c.as_str();
            let rows = tx
                .query(
                    &format!(
                        "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                         WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND access OPERATOR(pg_catalog.&&) $2 \
                         ORDER BY id_lookup ASC FOR UPDATE"
                    ),
                    &[&doc_lookups, &reader_tokens],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let mut matched = None;
            for row in rows {
                let opened = open_document_head(&row, &space_c, &keys_c)?;
                if opened.mirror.id == doc_c {
                    matched = Some(opened);
                    break;
                }
            }
            let Some(mut opened) = matched else {
                return Err(StoreError::NotFound);
            };
            if opened.meta.own.is_none() {
                return Err(StoreError::NotFound);
            }

            let (rev, _) = next_doc_rev(&tx, &schema_c).await?;
            opened.meta.own = None;

            let (cur_ek, cur_lk) =
                keys_c
                    .get(&head.current_epoch)
                    .ok_or(StoreError::EpochMissing {
                        epoch: head.current_epoch,
                    })?;
            update_document_meta_at_current_epoch(
                &tx,
                &schema_c,
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                &mut opened,
            )
            .await?;
            sync_doc_standing_from_head(
                &tx,
                &schema_c,
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                &head.live_epochs,
                &keys_c,
                &opened,
            )
            .await?;

            let change = seal_change_row(
                &space_c,
                head.current_epoch,
                cur_ek,
                cur_lk,
                rev,
                "standing",
                &doc_c,
                None,
                trace_c,
                by_c,
                &at_c,
                &opened.mirror.access,
            )?;
            insert_sealed_change(&tx, &schema_c, &change).await?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(rev))
        })?;

        match outcome {
            Ok(rev) => return Ok(rev),
            Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
        }
    }
    Err(StoreError::Busy)
}

/// `DocumentStore::document_own` (section 6.2).
pub(crate) fn document_own_impl(
    ctx: &PgSpaceContext,
    doc: &str,
    view: &StandingView,
    reader: &ReaderFilter,
) -> Result<Option<OwnInfo>, StoreError> {
    umbel_store::blocking::check()?;
    refuse_derivation(reader)?;
    if reader.token_list().is_some_and(<[String]>::is_empty) {
        let _ = ctx.read_head_hint()?;
        return Ok(None);
    }

    let doc_owned = doc.to_owned();
    let view_owned = view.clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    ctx.with_read_snapshot(reader, move |tx, head, tx_access, keys| {
        let doc_c = doc_owned.clone();
        let view_c = view_owned.clone();
        let s = schema.as_str().to_owned();
        let space_c = space_id.clone();
        Box::pin(async move {
            let TxAccess::Read(reader_tokens) = tx_access else {
                return Err(StoreError::invalid(
                    "the record lane refuses a derivation reader",
                ));
            };
            let lookups = all_epoch_lookups(
                LookupDomain::DocId,
                doc_c.as_bytes(),
                &head.live_epochs,
                keys,
            )?;
            let rows = tx
                .query(
                    &format!(
                        "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                         WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND access OPERATOR(pg_catalog.&&) $2"
                    ),
                    &[&lookups, reader_tokens],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let mut matched = None;
            for row in rows {
                let opened = open_document_head(&row, &space_c, keys)?;
                if opened.mirror.id == doc_c {
                    matched = Some(opened);
                    break;
                }
            }
            let Some(opened) = matched else {
                return Ok(None);
            };
            let meta = doc_meta_from_head(&opened)?;
            let held = opened.meta.held_hash.as_deref() == Some(meta.content_hash.as_str());
            let own_col = view_c.own.iter().find(|o| o.id == opened.mirror.collection);
            let marked_own = if !view_c
                .command_writable
                .iter()
                .any(|c| c == &opened.mirror.collection)
            {
                StoredDocOwn::from_opt_value(opened.meta.own.as_ref())?.filter(|mark| {
                    mark.doc_hash == meta.content_hash.as_str()
                        && view_c.person.iter().any(|p| p == &mark.by)
                })
            } else {
                None
            };

            let (basis, speaker) = match own_col {
                Some(o) if held => (OwnBasis::Collection, o.speaker.clone()),
                _ => match marked_own {
                    Some(mark) => (OwnBasis::Marked, mark.speaker),
                    None => return Ok(None),
                },
            };
            let (stored_at, generated_at) = document_dates(&opened.meta.record_json)?;
            Ok(Some(OwnInfo {
                basis,
                speaker,
                content_hash: meta.content_hash,
                stored_at,
                generated_at,
            }))
        })
    })
}
