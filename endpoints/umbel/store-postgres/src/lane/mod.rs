//! PostgreSQL implementation of `DocumentStore`'s declared record-lane methods (records host
//! specification, sections 2–12 and D158–D171, D212; phase 6 specification, schema v2, #3655).

pub(crate) mod archive;
pub(crate) mod check;
pub(crate) mod codec;
pub(crate) mod matching;
pub mod mirrors;
pub(crate) mod rank;
pub(crate) mod read;
pub(crate) mod reindex;
pub(crate) mod rotation;
pub(crate) mod standing;
pub(crate) mod status;
pub(crate) mod write;

use tokio_postgres::Transaction;
use umbel_store::lane::{LaneState, RecordDecl};
use umbel_store::{ReaderFilter, StoreError};

use crate::error::map_pg_error;
use crate::schema::SchemaName;

/// Maximum lanes fetched in one batched `IN` / `ANY` follow-on query.
pub(crate) const LANE_BATCH: usize = 500;

/// Stored metadata of one `record_kinds` row.
#[derive(Debug, Clone)]
pub(crate) struct KindRow {
    pub(crate) decl_hash: String,
    pub(crate) decl_json: Option<String>,
    pub(crate) stale: bool,
    pub(crate) postings: i64,
}

/// Refuse `ReaderFilter::Derivation` on any record-lane read or declared write (D159).
pub(crate) fn refuse_derivation(reader: &ReaderFilter) -> Result<(), StoreError> {
    if reader.is_derivation() {
        return Err(StoreError::invalid(
            "the record lane refuses a derivation reader",
        ));
    }
    Ok(())
}

/// Compute lookup values for all tokens in a non-derivation [`ReaderFilter`] across `live_epochs`.
pub(crate) fn reader_token_lookups(
    reader: &ReaderFilter,
    live_epochs: &[u64],
    keys: &crate::space::EpochKeyMap,
) -> Result<Vec<Vec<u8>>, StoreError> {
    let Some(tokens) = reader.token_list() else {
        return Err(StoreError::invalid(
            "the record lane refuses a derivation reader",
        ));
    };
    if tokens.is_empty() {
        return Ok(Vec::new());
    }
    crate::space::many_epoch_lookups(
        crate::seal::LookupDomain::AccessToken,
        tokens.iter().map(String::as_bytes),
        live_epochs,
        keys,
    )
}

/// Read the `record_kinds` row for `(ns, kind)`, if present.
pub(crate) async fn kind_row(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    ns: &str,
    kind: &str,
) -> Result<Option<KindRow>, StoreError> {
    let s = schema.as_str();
    let row = tx
        .query_opt(
            &format!(
                "SELECT decl_hash, decl_json, stale, postings \
                 FROM {s}.record_kinds \
                 WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
            ),
            &[&ns, &kind],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let Some(row) = row else {
        return Ok(None);
    };
    let decl_hash: String = row.get(0);
    let decl_json_raw: String = row.get(1);
    let stale: bool = row.get(2);
    let postings: i64 = row.get(3);
    let decl_json = (!decl_json_raw.is_empty()).then_some(decl_json_raw);
    Ok(Some(KindRow {
        decl_hash,
        decl_json,
        stale,
        postings,
    }))
}

/// Compute [`LaneState`] for `(ns, decl)` inside `tx` purely from shared `record_kinds` metadata.
///
/// Every undeclared `put_record`, archive import of undeclared records, and v1→v2 upgrade seeds a
/// stale sentinel row in `record_kinds` (`SPACE_SHARED_TABLES`), so readiness never touches
/// `records` and every reader observes the exact same state regardless of which records it may read.
pub(crate) async fn lane_state(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    ns: &str,
    decl: &RecordDecl,
) -> Result<LaneState, StoreError> {
    decl.check()?;
    let hash = decl.hash();
    let ready = match kind_row(tx, schema, ns, &decl.kind).await? {
        Some(row) => !row.stale && row.decl_hash == hash.as_str(),
        None => true,
    };
    Ok(if ready {
        LaneState::Ready
    } else {
        LaneState::Stale
    })
}

/// Require `(ns, decl)` to be `Ready`, else fail with [`StoreError::LaneStale`].
pub(crate) async fn require_ready(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    ns: &str,
    decl: &RecordDecl,
) -> Result<(), StoreError> {
    match lane_state(tx, schema, ns, decl).await? {
        LaneState::Ready => Ok(()),
        LaneState::Stale => Err(StoreError::LaneStale),
    }
}

/// Check the kind-level posting bound (section 8.2) before reading any term or record.
pub(crate) async fn within_bound(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    ns: &str,
    kind: &str,
    bound: u64,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let postings: i64 = tx
        .query_opt(
            &format!(
                "SELECT postings FROM {s}.record_kinds \
                 WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
            ),
            &[&ns, &kind],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .map_or(0, |r| r.get(0));
    let postings_u64 = u64::try_from(postings)
        .map_err(|_| StoreError::Corrupt(format!("negative postings count {postings}")))?;
    if postings_u64 > bound {
        return Err(StoreError::LaneTooBroad { limit: bound });
    }
    Ok(())
}

/// Allocate the next monotonic `record_lane.lane` surrogate id inside a `head`-locked write tx.
pub(crate) async fn next_lane_id(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<i64, StoreError> {
    let s = schema.as_str();
    let next: i64 = tx
        .query_one(
            &format!(
                "UPDATE {s}.record_lane_meta \
                 SET next_lane = next_lane OPERATOR(pg_catalog.+) 1 \
                 WHERE id OPERATOR(pg_catalog.=) 1 \
                 RETURNING next_lane"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    Ok(next)
}

/// Mark an existing `record_kinds` row stale and bump its generation inside a `put_record` tx,
/// or insert a sentinel stale row when an undeclared record is written to a kind that has no
/// declaration yet so subsequent reads under forced RLS still detect `LaneStale` even when the
/// reader cannot read the undeclared record.
pub(crate) async fn mark_kind_stale_on_undeclared_put(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    ns: &str,
    kind: &str,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    tx.execute(
        &format!(
            "INSERT INTO {s}.record_kinds \
             (ns, kind, decl_hash, decl_json, stale, generation, postings, updated_rev) \
             VALUES ($1, $2, '', '', true, 1, 0, 0) \
             ON CONFLICT (ns, kind) DO UPDATE SET \
              stale = true, \
              generation = {s}.record_kinds.generation OPERATOR(pg_catalog.+) 1"
        ),
        &[&ns, &kind],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Encode a unit `f32` vector as little-endian IEEE 754 bytes (exact archive v1 / embedded format).
pub(crate) fn encode_vector(values: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 4);
    for &v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

/// Decode little-endian IEEE 754 `f32` bytes into a vector.
pub(crate) fn decode_vector(bytes: &[u8]) -> Result<Vec<f32>, StoreError> {
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return Err(StoreError::Corrupt(format!(
            "record vector byte length {} is invalid",
            bytes.len()
        )));
    }
    let mut out = Vec::with_capacity(bytes.len() / 4);
    let (chunks, _) = bytes.as_chunks::<4>();
    for chunk in chunks {
        let v = f32::from_le_bytes(*chunk);
        if !v.is_finite() {
            return Err(StoreError::Corrupt(
                "record vector contains a non-finite float".to_owned(),
            ));
        }
        out.push(v);
    }
    Ok(out)
}
