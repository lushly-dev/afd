//! Host-facing PostgreSQL helpers for space moves (phase 6 specification, sections 2.3, 4.9 and
//! 6.3; D144):
//!
//! - Reading and persisting signed `store-move.v1` rows in `umbel_meta.moves`.
//! - Inspecting a space's schema existence, `<schema>.head` marks, emptiness, and move rows
//!   read-only without mutating the database.
//! - Preparing a PostgreSQL target space for `store-move`, including safely re-provisioning a
//!   previously completed-retired schema with a strictly fresh epoch (never reusing destroyed
//!   epoch numbers) and a fresh `store_id`.
//! - Re-sealing embedded AD v1 memory archive items into native PostgreSQL AD v2 items during an
//!   in-process `embedded -> postgres` move while keeping `content_digest` bit-for-bit identical
//!   and `memory_records.stored_bytes` bucketed per section 4.12.

use umbel_store::{RetiredMark, StoreError};
use zeroize::Zeroizing;

use crate::admin::{PgSpaceAdmin, validate_retired_mark};
use crate::connect::PgPool;
use crate::error::{map_pg_error, map_pool_error};
use crate::keyservice::now_ms;
use crate::rotation::RotationLease;
use crate::schema::SchemaName;
use crate::seal::{KEY_BYTES, LookupDomain, LookupKey, lookup_value};
use crate::space::PgSpaceContext;
use crate::tx::{
    AdvisoryNamespace, HeadRow, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
    lock_head, read_head_raw,
};

pub(crate) use crate::move_prepare::cleanup_retired_orphan_epochs_locked;
pub use crate::move_prepare::prepare_pg_move_target;

/// Build a move-bound `store_id` (`mv:<move_id>:<rand_hex>`) written into `<schema>.head.store_id`
/// during target preparation so the live target store is durably bound to its exact move record
/// independently of `umbel_meta.moves.space_lookup`.
#[must_use]
pub fn make_move_bound_store_id(move_id: &str, rand_hex: &str) -> String {
    format!("mv:{move_id}:{rand_hex}")
}

/// Extract the bound `move_id` from a move-bound `store_id` (`mv:<move_id>:<rand_hex>`), if any.
#[must_use]
pub fn parse_move_bound_store_id(store_id: &str) -> Option<&str> {
    let rest = store_id.strip_prefix("mv:")?;
    let (move_id, suffix) = rest.rsplit_once(':')?;
    if !move_id.starts_with("mv-") || suffix.is_empty() {
        return None;
    }
    Some(move_id)
}

/// One persisted row of `umbel_meta.moves` (sections 2.3, 4.3 and 6.3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredMoveRecord {
    /// Move identifier (`mv-...`), primary key of `umbel_meta.moves`.
    pub move_id: String,
    /// Keyed space lookup value `HMAC(naming_key, "space" || space_id)`.
    pub space_lookup: Vec<u8>,
    /// Plain state column (`copying`, `verified`, `switched`, `retired`, `aborted`).
    pub state: String,
    /// Signed `store-move.v1` JSON bytes.
    pub record_json: Vec<u8>,
    /// Raw 32-byte HMAC-SHA256 tag (must match the `mac` field inside `record_json`).
    pub mac: Vec<u8>,
    /// Unix epoch milliseconds when the row was last updated.
    pub updated_at: i64,
}

/// Read-only move state observed for one space on a PostgreSQL backend instance.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgSpaceMoveMarks {
    /// Whether `<schema>.head` exists in this database.
    pub schema_exists: bool,
    /// Raw `<schema>.head` row when `schema_exists == true`.
    pub head: Option<HeadRow>,
    /// All `umbel_meta.moves` rows for `space_lookup`, ordered newest-first.
    pub moves: Vec<StoredMoveRecord>,
    /// Exact `umbel_meta.moves` row fetched by primary key `move_id` when `head.store_id` is
    /// move-bound (`mv:<move_id>:<rand>`), independent of `space_lookup`.
    pub bound_move: Option<StoredMoveRecord>,
    /// Whether the space has zero live documents/records/memory rows.
    pub empty: bool,
    /// PostgreSQL server clock (`clock_timestamp()`) in Unix epoch milliseconds.
    pub pg_now_ms: i64,
}

/// Compute `umbel_meta.moves.space_lookup` for `space_id` under `naming_key`.
#[must_use]
pub fn space_lookup_bytes(naming_key: &Zeroizing<[u8; KEY_BYTES]>, space_id: &str) -> Vec<u8> {
    let lk = LookupKey::from_zeroizing(Zeroizing::new(**naming_key));
    lookup_value(&lk, LookupDomain::Space, space_id.as_bytes())
}

/// Inspect schema existence, `<schema>.head` marks, emptiness, and `umbel_meta.moves` rows for
/// `space_id` in one read-only transaction.
///
/// # Errors
/// Database or corrupt-row errors.
pub fn inspect_pg_space_move_marks(
    pool: &PgPool,
    naming_key: Zeroizing<[u8; KEY_BYTES]>,
    space_id: &str,
    schema: &SchemaName,
) -> Result<PgSpaceMoveMarks, StoreError> {
    umbel_store::blocking::check()?;
    let space_lookup = space_lookup_bytes(&naming_key, space_id);
    let schema = schema.clone();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
        let s = schema.as_str();
        let schema_exists: bool = tx
            .query_one(
                "SELECT EXISTS ( \
                     SELECT 1 FROM pg_catalog.pg_class c \
                     JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                     WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
                       AND c.relname OPERATOR(pg_catalog.=) 'head' \
                 )",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);

        let (head, empty) = if schema_exists {
            let head = read_head_raw(&tx, &schema).await?;
            let empty = crate::archive::is_space_tx_empty(&tx, &schema, &head).await?;
            (Some(head), empty)
        } else {
            (None, true)
        };

        let move_rows = tx
            .query(
                "SELECT move_id, space_lookup, state, record_json, mac, updated_at \
                 FROM umbel_meta.moves \
                 WHERE space_lookup OPERATOR(pg_catalog.=) $1 \
                 ORDER BY updated_at DESC, move_id DESC",
                &[&space_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let moves = move_rows.into_iter().map(parse_move_row).collect();

        let bound_move = if let Some(bound_id) = head
            .as_ref()
            .and_then(|h| parse_move_bound_store_id(&h.store_id))
        {
            tx.query_opt(
                "SELECT move_id, space_lookup, state, record_json, mac, updated_at \
                 FROM umbel_meta.moves \
                 WHERE move_id OPERATOR(pg_catalog.=) $1",
                &[&bound_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .map(parse_move_row)
        } else {
            None
        };

        let pg_now_ms: i64 = tx
            .query_one(
                "SELECT CAST(pg_catalog.floor(EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000) AS bigint)",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);

        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(PgSpaceMoveMarks {
            schema_exists,
            head,
            moves,
            bound_move,
            empty,
            pg_now_ms,
        })
    })
}

/// Fast read-only check of `<schema>.head` (plus the bound `umbel_meta.moves` row by primary key
/// when `head.store_id` is move-bound) used to verify cached clean state on warm hosts without
/// scanning other backends.
///
/// # Errors
/// Database or corrupt-row errors.
pub fn inspect_pg_head_fast(
    pool: &PgPool,
    schema: &SchemaName,
) -> Result<Option<(HeadRow, Option<StoredMoveRecord>)>, StoreError> {
    umbel_store::blocking::check()?;
    let schema = schema.clone();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let s = schema.as_str();
        let exists: bool = tx
            .query_one(
                "SELECT EXISTS ( \
                     SELECT 1 FROM pg_catalog.pg_class c \
                     JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                     WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
                       AND c.relname OPERATOR(pg_catalog.=) 'head' \
                 )",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        let out = if exists {
            let head = read_head_raw(&tx, &schema).await?;
            let bound = if let Some(bound_id) = parse_move_bound_store_id(&head.store_id) {
                tx.query_opt(
                    "SELECT move_id, space_lookup, state, record_json, mac, updated_at \
                     FROM umbel_meta.moves \
                     WHERE move_id OPERATOR(pg_catalog.=) $1",
                    &[&bound_id],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .map(parse_move_row)
            } else {
                None
            };
            Some((head, bound))
        } else {
            None
        };
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(out)
    })
}

/// Thaw a PostgreSQL space ONLY when `<schema>.head.frozen_move_id == expected_move_id` (and
/// `head.store_id == expected_store_id` when supplied), checked atomically under `RotationLease`
/// and `<schema>.head FOR UPDATE`.
///
/// Returns `Ok(true)` if the matching freeze was cleared, or `Ok(false)` if the space is already
/// unfrozen or is frozen for a different move (leaving any newer move's freeze untouched).
///
/// # Errors
/// [`StoreError::Retired`] if the space is retired; database errors otherwise.
pub fn thaw_pg_space_checked(
    ctx: &PgSpaceContext,
    expected_move_id: &str,
    expected_store_id: Option<&str>,
) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    let lease = RotationLease::acquire(ctx.pool(), ctx.schema())?;
    let schema = ctx.schema().clone();
    let move_id = expected_move_id.to_owned();
    let expected_sid = expected_store_id.map(str::to_owned);
    let res = lease.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let head = lock_head(&tx, &schema).await?;
        if head.retired_move_id.is_some() {
            return Err(StoreError::Retired {
                to: head.retired_target,
            });
        }
        if let Some(expected) = expected_sid.as_deref()
            && head.store_id != expected
        {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(false);
        }
        if head.frozen_move_id.as_deref() != Some(move_id.as_str()) {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(false);
        }
        let s = schema.as_str();
        tx.execute(
            &format!(
                "UPDATE {s}.head \
                 SET frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL \
                 WHERE id OPERATOR(pg_catalog.=) 1"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.execute(
            "UPDATE umbel_meta.spaces \
             SET frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL \
             WHERE schema_name OPERATOR(pg_catalog.=) $1",
            &[&s],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(true)
    });
    lease.release();
    res
}

/// Read `<schema>.head` during ordinary space open, authenticating any `mv:` move record under
/// `ATTEST_KEY` and pinning `head.store_id` on `ctx` when the space is live and unguarded so
/// retained handles cannot mutate a replacement incarnation.
pub(crate) fn open_head_auth_and_pin(
    ctx: &PgSpaceContext,
) -> Result<crate::tx::HeadRow, StoreError> {
    let pool = ctx.pool().inner().clone();
    let schema = ctx.schema().clone();
    let ctx_c = ctx.clone();
    let head = ctx.pool().runtime().block_on(async move {
        let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let head = read_head_raw(&tx, &schema).await?;
        if head.retired_move_id.is_none() {
            ctx_c.verify_head_move_access(&tx, &head, None).await?;
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(head)
    })?;
    if head.retired_move_id.is_none()
        && ctx.move_writer_guard.is_none()
        && ctx.move_reader_guard.is_none()
    {
        ctx.bind_store_id(&head.store_id);
    }
    Ok(head)
}

/// Verify inside a single `REPEATABLE READ` snapshot that a PostgreSQL move target still holds
/// `head.store_id == expected_store_id` encoding `expected_move_id`, is neither frozen nor
/// retired, and has an HMAC-authenticated `umbel_meta.moves` row in state `'copying'`.
///
/// # Errors
/// [`StoreError::Busy`] if the target was aborted, retired, or re-prepared for another move;
/// [`StoreError::Corrupt`] if the move record is missing or fails MAC/identity authentication;
/// database or keyring errors otherwise.
pub fn verify_pg_copying_target(
    ctx: &PgSpaceContext,
    expected_move_id: &str,
    expected_store_id: &str,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let (attest, sl) = ctx.load_move_auth_keys()?;
    let schema = ctx.schema().clone();
    let space_id = ctx.space_id().to_owned();
    let backend_id = ctx.backend_id().to_owned();
    let move_id = expected_move_id.to_owned();
    let store_id = expected_store_id.to_owned();
    let inner = ctx.pool().inner().clone();
    ctx.pool().runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
        let head = read_head_raw(&tx, &schema).await?;
        if head.store_id.starts_with("mv:") && parse_move_bound_store_id(&head.store_id).is_none() {
            return Err(StoreError::Corrupt(format!(
                "malformed move-bound head.store_id `{}`",
                head.store_id
            )));
        }
        if head.store_id != store_id
            || parse_move_bound_store_id(&head.store_id) != Some(move_id.as_str())
            || head.frozen_move_id.is_some()
            || head.retired_move_id.is_some()
        {
            return Err(StoreError::Busy);
        }
        crate::tx::ensure_mv_store_authenticated_states(
            &tx,
            &head,
            &space_id,
            &backend_id,
            &attest,
            &sl,
            &["copying"],
        )
        .await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Update `<schema>.graph_applied` for an empty graph during a move ONLY inside `lock_head` when
/// `head.store_id == expected_store_id` and `umbel_meta.moves` for `expected_move_id` is in state
/// `'copying'`.
///
/// # Errors
/// [`StoreError::Busy`] if the target was aborted, retired, or re-prepared for another move;
/// database errors otherwise.
pub fn apply_pg_graph_applied_for_move(
    ctx: &PgSpaceContext,
    expected_move_id: &str,
    expected_store_id: &str,
    rev: umbel_store::Rev,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let rev_i64 = i64::try_from(rev)
        .map_err(|_| StoreError::invalid("graph_applied rev exceeds PostgreSQL bigint"))?;
    let move_auth = ctx.load_move_auth_keys()?;
    let lease = RotationLease::acquire(ctx.pool(), ctx.schema())?;
    let schema = ctx.schema().clone();
    let ctx_c = ctx.clone();
    let move_id = expected_move_id.to_owned();
    let store_id = expected_store_id.to_owned();
    let res = lease.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let head = lock_head(&tx, &schema).await?;
        ctx_c
            .verify_copying_move_write_locked(&tx, &head, &move_id, &store_id, &move_auth)
            .await?;
        if rev > head.doc_rev {
            return Err(StoreError::invalid(format!(
                "graph applied revision {rev} is past document head {}",
                head.doc_rev
            )));
        }
        let s = schema.as_str();
        tx.execute(
            &format!("UPDATE {s}.graph_applied SET rev = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
            &[&rev_i64],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    });
    lease.release();
    res
}

/// Query PostgreSQL server wall clock (`clock_timestamp()`) in Unix epoch milliseconds (section
/// 5.4: shared-deployment decisions use the state backend's clock).
///
/// # Errors
/// Database errors.
pub fn pg_server_time_ms(pool: &PgPool) -> Result<i64, StoreError> {
    umbel_store::blocking::check()?;
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let ms: i64 = tx
            .query_one(
                "SELECT CAST(pg_catalog.floor(EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000) AS bigint)",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(ms)
    })
}

/// Load one `umbel_meta.moves` row by `move_id`.
///
/// # Errors
/// Database errors.
pub fn load_move_record(
    pool: &PgPool,
    move_id: &str,
) -> Result<Option<StoredMoveRecord>, StoreError> {
    umbel_store::blocking::check()?;
    let move_id = move_id.to_owned();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let row = tx
            .query_opt(
                "SELECT move_id, space_lookup, state, record_json, mac, updated_at \
                 FROM umbel_meta.moves \
                 WHERE move_id OPERATOR(pg_catalog.=) $1",
                &[&move_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(row.map(parse_move_row))
    })
}

/// List all `umbel_meta.moves` rows for `space_id`, ordered newest-first.
///
/// # Errors
/// Database errors.
pub fn list_space_move_records(
    pool: &PgPool,
    naming_key: Zeroizing<[u8; KEY_BYTES]>,
    space_id: &str,
) -> Result<Vec<StoredMoveRecord>, StoreError> {
    umbel_store::blocking::check()?;
    let space_lookup = space_lookup_bytes(&naming_key, space_id);
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let rows = tx
            .query(
                "SELECT move_id, space_lookup, state, record_json, mac, updated_at \
                 FROM umbel_meta.moves \
                 WHERE space_lookup OPERATOR(pg_catalog.=) $1 \
                 ORDER BY updated_at DESC, move_id DESC",
                &[&space_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(rows.into_iter().map(parse_move_row).collect())
    })
}

/// Persist or update a signed `umbel_meta.moves` row under `TxMode::Admin`.
///
/// Restricted to test fixtures (`cfg(any(test, feature = "testkit"))`) so production callers
/// always use [`transition_move_record_cas`] or [`insert_aborted_move_tombstone`].
///
/// # Errors
/// Database errors.
#[cfg(any(test, feature = "testkit"))]
pub fn upsert_move_record(pool: &PgPool, record: &StoredMoveRecord) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let rec = record.clone();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        tx.execute(
            "INSERT INTO umbel_meta.moves \
             (move_id, space_lookup, state, record_json, mac, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6) \
             ON CONFLICT (move_id) DO UPDATE SET \
                 space_lookup = EXCLUDED.space_lookup, \
                 state = EXCLUDED.state, \
                 record_json = EXCLUDED.record_json, \
                 mac = EXCLUDED.mac, \
                 updated_at = EXCLUDED.updated_at",
            &[
                &rec.move_id,
                &rec.space_lookup,
                &rec.state,
                &rec.record_json,
                &rec.mac,
                &rec.updated_at,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Atomically record a signed `aborted` tombstone row in `umbel_meta.moves` when no row for
/// `record.move_id` exists yet, serialized via `RotationLease` and `PRIMARY KEY (move_id)`.
///
/// Returns `Ok(true)` if the tombstone won the race (guaranteeing any concurrent
/// [`prepare_pg_move_target`] for the same `move_id` on another host will hit the primary-key
/// conflict and roll back), or `Ok(false)` if another host already committed a row for
/// `record.move_id` (caller must re-read and run the CAS abort / concurrent-switch path).
///
/// # Errors
/// Database errors.
pub fn insert_aborted_move_tombstone(
    pool: &PgPool,
    schema: &SchemaName,
    record: &StoredMoveRecord,
) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    if record.state != "aborted" {
        return Err(StoreError::invalid(
            "insert_aborted_move_tombstone requires state = 'aborted'",
        ));
    }
    let rec = record.clone();
    let schema = schema.clone();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::RotationLease, schema.as_str());
        tx.execute(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        // If another host already inserted any row for `move_id`, return `Ok(false)` so the
        // caller re-reads it via the authenticated CAS/switch path.
        let already_exists = tx
            .query_opt(
                "SELECT 1 FROM umbel_meta.moves WHERE move_id OPERATOR(pg_catalog.=) $1 FOR UPDATE",
                &[&rec.move_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .is_some();
        if already_exists {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(false);
        }
        // Before inserting an `aborted-before-prepare` tombstone, verify `<schema>.head` is NOT
        // already bound to `mv:<move_id>:*` (`#251`). If the row was lost after prepare/switch,
        // refuse with `StoreError::Corrupt` instead of manufacturing a tombstone that a later
        // abort could trust to thaw a stale source!
        let s = schema.as_str();
        let has_head: bool = tx
            .query_one(
                "SELECT EXISTS ( \
                     SELECT 1 FROM pg_catalog.pg_class c \
                     JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                     WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
                       AND c.relname OPERATOR(pg_catalog.=) 'head' \
                 )",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if has_head {
            let head = lock_head(&tx, &schema).await?;
            if parse_move_bound_store_id(&head.store_id) == Some(rec.move_id.as_str()) {
                return Err(StoreError::Corrupt(format!(
                    "target schema `{s}` head `{}` is already bound to move `{}` while its umbel_meta.moves row is missing",
                    head.store_id, rec.move_id
                )));
            }
        }
        let inserted = tx
            .query_opt(
                "INSERT INTO umbel_meta.moves \
                 (move_id, space_lookup, state, record_json, mac, updated_at) \
                 VALUES ($1, $2, $3, $4, $5, $6) \
                 ON CONFLICT (move_id) DO NOTHING \
                 RETURNING move_id",
                &[
                    &rec.move_id,
                    &rec.space_lookup,
                    &rec.state,
                    &rec.record_json,
                    &rec.mac,
                    &rec.updated_at,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(inserted.is_some())
    })
}

/// Source of an authoritative PostgreSQL `clock_timestamp()` sampled inside
/// [`transition_move_record_cas_checked`] after acquiring the space transition locks (`#234`).
pub enum MoveCasClock<'a> {
    /// Do not query PostgreSQL for wall-clock time (e.g. `deployment.instances = "single"`).
    None,
    /// Query `clock_timestamp()` on the target transaction itself (when `deployment.state` is the
    /// same PostgreSQL backend as the move target).
    SamePool,
    /// Query `clock_timestamp()` on a separate `deployment.state` PostgreSQL pool.
    OtherPool(&'a PgPool),
}

/// Action returned by the locked callback of [`transition_move_record_cas_checked`].
pub enum MoveCasAction<T> {
    /// Persist the updated move record row and commit the transaction, returning `T`.
    Commit(StoredMoveRecord, T),
    /// Roll back the transaction cleanly without updating the row, returning `T`.
    Cancel(T),
}

/// Authentication parameters required by [`transition_move_record_cas_checked`] so every
/// production transition authenticates both the locked predecessor and successor rows under
/// `ATTEST_KEY` and binds both to the same move, space, and target identity.
#[derive(Clone, Copy)]
pub struct MoveRowAuth<'a> {
    /// Keyring `ATTEST_KEY` used to authenticate both predecessor and successor HMACs.
    pub attest_key: &'a [u8; KEY_BYTES],
    /// Plaintext space identifier re-injected into canonical JSON for MAC verification.
    pub space_id: &'a str,
    /// Expected HMAC space lookup bytes stored in `umbel_meta.moves.space_lookup`.
    pub space_lookup: &'a [u8],
    /// Optional expected `to.backend` identifier checked on the predecessor row.
    pub expected_backend: Option<&'a str>,
}

/// Test-only unchecked CAS helper that matches only the plain `state` column before replacing the
/// row. Production callers MUST use [`transition_move_record_cas_checked`].
///
/// # Errors
/// [`StoreError::Busy`] on CAS state mismatch, `head.store_id` mismatch, or lock timeout;
/// [`StoreError::Corrupt`] if `<schema>.head` is missing when required; [`StoreError::Retired`] if
/// `<schema>.head` is retired when required; database errors otherwise.
#[cfg(any(test, feature = "testkit"))]
pub fn transition_move_record_cas(
    pool: &PgPool,
    schema: &SchemaName,
    expected_states: &[&str],
    expected_target_store_id: Option<&str>,
    record: &StoredMoveRecord,
) -> Result<(), StoreError> {
    let expected: Vec<String> = expected_states.iter().map(|s| (*s).to_owned()).collect();
    let next = record.clone();
    transition_move_record_cas_inner(
        pool,
        schema,
        &record.move_id,
        expected_target_store_id,
        None,
        MoveCasClock::None,
        move |cur, _| {
            if !expected.iter().any(|s| s == &cur.state) {
                return Err(StoreError::Busy);
            }
            Ok(MoveCasAction::Commit(next, ()))
        },
    )
}

/// Atomically transition a move record in `umbel_meta.moves` under `RotationLease` and
/// `<schema>.head FOR UPDATE`, locking the current `umbel_meta.moves` row `FOR UPDATE`,
/// authenticating the locked predecessor under `auth.attest_key`, sampling any requested
/// authoritative PostgreSQL `clock_timestamp()` (`#234`), invoking `verify_and_build`, and
/// authenticating the returned successor bound to the same move and target before committing.
///
/// # Errors
/// [`StoreError::Corrupt`] if the locked predecessor or returned successor fails MAC/identity
/// authentication or `<schema>.head` is missing when required; [`StoreError::Busy`] on CAS or
/// `store_id` mismatch; [`StoreError::Retired`] if `<schema>.head` is retired when required.
pub fn transition_move_record_cas_checked<F, T>(
    pool: &PgPool,
    schema: &SchemaName,
    move_id: &str,
    expected_target_store_id: Option<&str>,
    auth: MoveRowAuth<'_>,
    clock_source: MoveCasClock<'_>,
    verify_and_build: F,
) -> Result<T, StoreError>
where
    F: FnOnce(&StoredMoveRecord, Option<i64>) -> Result<MoveCasAction<T>, StoreError>
        + Send
        + 'static,
    T: Send + 'static,
{
    let owned_auth = OwnedMoveRowAuth {
        attest_key: Zeroizing::new(*auth.attest_key),
        space_id: auth.space_id.to_owned(),
        space_lookup: auth.space_lookup.to_vec(),
        expected_backend: auth.expected_backend.map(str::to_owned),
    };
    transition_move_record_cas_inner(
        pool,
        schema,
        move_id,
        expected_target_store_id,
        Some(owned_auth),
        clock_source,
        verify_and_build,
    )
}

struct OwnedMoveRowAuth {
    attest_key: Zeroizing<[u8; KEY_BYTES]>,
    space_id: String,
    space_lookup: Vec<u8>,
    expected_backend: Option<String>,
}

fn transition_move_record_cas_inner<F, T>(
    pool: &PgPool,
    schema: &SchemaName,
    move_id: &str,
    expected_target_store_id: Option<&str>,
    auth: Option<OwnedMoveRowAuth>,
    clock_source: MoveCasClock<'_>,
    verify_and_build: F,
) -> Result<T, StoreError>
where
    F: FnOnce(&StoredMoveRecord, Option<i64>) -> Result<MoveCasAction<T>, StoreError>
        + Send
        + 'static,
    T: Send + 'static,
{
    umbel_store::blocking::check()?;
    let move_id = move_id.to_owned();
    let schema = schema.clone();
    let expected_sid = expected_target_store_id.map(str::to_owned);
    let inner = pool.inner().clone();
    let clock_mode = match clock_source {
        MoveCasClock::None => None,
        MoveCasClock::SamePool => Some(None),
        MoveCasClock::OtherPool(other) => Some(Some(other.inner().clone())),
    };
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::RotationLease, schema.as_str());
        tx.execute(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let s = schema.as_str();
        let has_head: bool = tx
            .query_one(
                "SELECT EXISTS ( \
                     SELECT 1 FROM pg_catalog.pg_class c \
                     JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                     WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
                       AND c.relname OPERATOR(pg_catalog.=) 'head' \
                 )",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if let Some(exp_sid) = expected_sid.as_deref() {
            if !has_head {
                return Err(StoreError::Corrupt(format!(
                    "target schema `{s}` head is missing during move `{move_id}` transition"
                )));
            }
            let head = lock_head(&tx, &schema).await?;
            if head.retired_complete || head.retired_at.is_some() {
                return Err(StoreError::Retired {
                    to: head.retired_target,
                });
            }
            if head.store_id != exp_sid {
                return Err(StoreError::Busy);
            }
        } else if has_head {
            let _ = lock_head(&tx, &schema).await?;
        }
        let current_opt = tx
            .query_opt(
                "SELECT move_id, space_lookup, state, record_json, mac, updated_at \
                 FROM umbel_meta.moves \
                 WHERE move_id OPERATOR(pg_catalog.=) $1 \
                 FOR UPDATE",
                &[&move_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let Some(cur_row) = current_opt else {
            return Err(
                if expected_sid
                    .as_deref()
                    .is_some_and(|sid| sid.starts_with("mv:"))
                {
                    StoreError::Corrupt(format!(
                        "move `{move_id}` row is missing from umbel_meta.moves during transition"
                    ))
                } else {
                    StoreError::Busy
                },
            );
        };
        let current = StoredMoveRecord {
            move_id: cur_row.get(0),
            space_lookup: cur_row.get(1),
            state: cur_row.get(2),
            record_json: cur_row.get(3),
            mac: cur_row.get(4),
            updated_at: cur_row.get(5),
        };
        let verified_cur = if let Some(ref a) = auth {
            Some(crate::tx::authenticate_stored_move_row(
                &move_id,
                &current.move_id,
                &current.space_lookup,
                &current.state,
                &current.record_json,
                &current.mac,
                &a.space_id,
                a.expected_backend.as_deref(),
                expected_sid.as_deref(),
                &a.attest_key,
                &a.space_lookup,
            )?)
        } else {
            None
        };
        let pg_now_ms = match clock_mode {
            None => None,
            Some(None) => {
                let ms: i64 = tx
                    .query_one(
                        "SELECT (EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000)::BIGINT",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                Some(ms)
            }
            Some(Some(other_pool)) => {
                let other_client = other_pool.get().await.map_err(|e| map_pool_error(&e))?;
                let ms: i64 = other_client
                    .query_one(
                        "SELECT (EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000)::BIGINT",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                Some(ms)
            }
        };
        match verify_and_build(&current, pg_now_ms)? {
            MoveCasAction::Cancel(val) => {
                tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                Ok(val)
            }
            MoveCasAction::Commit(rec, val) => {
                // Which state may follow which is one rule both backends call (D248).
                umbel_store::check_move_record_step(&current.state, &rec.state)?;
                if let (Some(a), Some(cur_auth)) = (&auth, &verified_cur) {
                    if rec.move_id != current.move_id || rec.space_lookup != current.space_lookup {
                        return Err(StoreError::Corrupt(
                            "move transition successor changed move_id or space_lookup".to_owned(),
                        ));
                    }
                    let _ = crate::tx::authenticate_stored_move_row(
                        &move_id,
                        &rec.move_id,
                        &rec.space_lookup,
                        &rec.state,
                        &rec.record_json,
                        &rec.mac,
                        &a.space_id,
                        Some(&cur_auth.to_backend),
                        Some(&cur_auth.to_store_id),
                        &a.attest_key,
                        &a.space_lookup,
                    )?;
                }
                let updated = tx
                    .execute(
                        "UPDATE umbel_meta.moves \
                         SET space_lookup = $2, \
                             state = $3, \
                             record_json = $4, \
                             mac = $5, \
                             updated_at = $6 \
                         WHERE move_id OPERATOR(pg_catalog.=) $1",
                        &[
                            &rec.move_id,
                            &rec.space_lookup,
                            &rec.state,
                            &rec.record_json,
                            &rec.mac,
                            &rec.updated_at,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if updated != 1 {
                    return Err(StoreError::Busy);
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(val)
            }
        }
    })
}

/// Execute section 6.3's four-step keys-first retirement on a PostgreSQL space, optionally
/// verifying inside the locked `<schema>.head FOR UPDATE` transaction that `head.store_id` matches
/// `expected_store_id` before writing any retirement mark or destroying any keys/rows.
///
/// Idempotent when the space is already retired for the same `mark.move_id`: finishes steps 2–4 if
/// `retired_complete == false`, or returns `Ok(())` if already complete.
///
/// # Errors
/// [`StoreError::Busy`] if `expected_store_id` disagrees with the live `head.store_id`;
/// [`StoreError::Retired`] if already retired for a different move; database or keyring errors.
pub fn retire_pg_space_checked(
    ctx: &PgSpaceContext,
    mark: RetiredMark,
    expected_store_id: Option<&str>,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let retired_at_ms = validate_retired_mark(&mark)?;
    let lease = RotationLease::acquire(ctx.pool(), ctx.schema())?;

    let schema = ctx.schema().clone();
    let move_id = mark.move_id.clone();
    let target_backend = mark.target_backend.clone();
    let expected_sid = expected_store_id.map(str::to_owned);
    let mark_result: Result<bool, StoreError> =
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = lock_head(&tx, &schema).await?;
            if let Some(exp) = expected_sid.as_deref()
                && head.store_id != exp
            {
                return Err(StoreError::Busy);
            }
            if head.retired_complete {
                if head.retired_move_id.as_deref() == Some(move_id.as_str()) {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(true);
                }
                return Err(StoreError::Retired {
                    to: head.retired_target,
                });
            }
            if let Some(existing) = head.retired_move_id.as_deref() {
                if existing != move_id {
                    return Err(StoreError::Retired {
                        to: head.retired_target,
                    });
                }
            } else {
                let s = schema.as_str();
                let now = now_ms();
                tx.execute(
                    &format!(
                        "UPDATE {s}.head \
                         SET retired_move_id = $1, retired_target = $2, retired_at = $3, \
                             retired_complete = false, \
                             frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL \
                         WHERE id OPERATOR(pg_catalog.=) 1"
                    ),
                    &[&move_id, &target_backend, &retired_at_ms],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                tx.execute(
                    "UPDATE umbel_meta.spaces \
                     SET retired_move_id = $1, retired_target = $2, retired_at = $3, \
                         retired_complete = false, \
                         frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL, \
                         updated_at = $4 \
                     WHERE schema_name OPERATOR(pg_catalog.=) $5",
                    &[&move_id, &target_backend, &retired_at_ms, &now, &s],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(false)
        });

    let already_complete = match mark_result {
        Ok(done) => done,
        Err(err) => {
            lease.release();
            return Err(err);
        }
    };
    if already_complete {
        lease.release();
        return Ok(());
    }

    ctx.id_cache.mark_retired();
    crate::space::crash_point("retire-mark");

    let res = PgSpaceAdmin::new(ctx.clone()).finish_retire_locked(&lease);
    lease.release();
    res
}

/// Non-`head` per-space data tables deleted during retirement step 3, in FK-safe order.
pub(crate) const RETIRE_DATA_TABLES: &[&str] = &[
    "documents",
    "doc_standing",
    "record_terms",
    "record_keys",
    "record_vectors",
    "record_evidence",
    "record_charges",
    "record_decisions",
    "record_lane",
    "record_kinds",
    "records",
    "changes",
    "graph_nodes",
    "graph_edges",
    "index_chunks",
    "index_files",
    "index_atomic",
    "memory_terms",
    "memory_versions",
    "memory_records",
    "memory_keys",
    "memory_partitions",
    "memory_changes",
    "memory_markers",
    "memory_erase_requests",
    "memory_erasure_outbox",
];

fn parse_move_row(row: tokio_postgres::Row) -> StoredMoveRecord {
    StoredMoveRecord {
        move_id: row.get(0),
        space_lookup: row.get(1),
        state: row.get(2),
        record_json: row.get(3),
        mac: row.get(4),
        updated_at: row.get(5),
    }
}
