//! Transaction helpers, session-local RLS context (`SET LOCAL` via `pg_catalog.set_config`),
//! `head`-row serialisation and advisory lock keys (phase 6 specification, sections 4.2, 4.4 and
//! 4.5; D136).

use std::fmt::Write as _;

use sha2::{Digest, Sha256};
use tokio_postgres::{Client, GenericClient, IsolationLevel, Transaction};
use umbel_store::{Rev, StoreError};

use crate::error::map_pg_error;
use crate::schema::SchemaName;

/// Declared `umbel.mode` for a PostgreSQL transaction (section 4.5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TxMode {
    /// Reader-filtered read (`umbel.reader` carries the reader's access lookup tokens).
    Read,
    /// Derivation / store write transaction (opened only inside a store write, D54).
    Derivation,
    /// `StoreAdmin` maintenance and `store-init` migrations.
    Admin,
    /// `KeyAdmin` epoch rotation and destruction.
    Rotation,
    /// Memory erasure (`erase_targets` and erase commits).
    Erase,
}

impl TxMode {
    /// Wire value written to `umbel.mode`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Derivation => "derivation",
            Self::Admin => "admin",
            Self::Rotation => "rotation",
            Self::Erase => "erase",
        }
    }
}

/// Access context declared on a transaction via `pg_catalog.set_config(..., true)` (section 4.5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TxAccess {
    /// Standard read mode with bound lookup values of the reader's access tokens under every live
    /// epoch. An empty list admits zero rows.
    Read(Vec<Vec<u8>>),
    /// Derivation mode (store writes and derivation reads inside a store write).
    Derivation,
    /// `StoreAdmin` / migration mode.
    Admin,
    /// `KeyAdmin` rotation mode.
    Rotation,
    /// Memory erase mode.
    Erase,
}

impl TxAccess {
    /// Mode tag written to `umbel.mode`.
    #[must_use]
    pub const fn mode(&self) -> TxMode {
        match self {
            Self::Read(_) => TxMode::Read,
            Self::Derivation => TxMode::Derivation,
            Self::Admin => TxMode::Admin,
            Self::Rotation => TxMode::Rotation,
            Self::Erase => TxMode::Erase,
        }
    }
}

/// Snapshot of a space's singleton `<schema>.head` row (sections 4.3, 4.4 and 6.3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadRow {
    /// Current document/record/change revision (dense, commit-ordered).
    pub doc_rev: Rev,
    /// Current memory revision (dense, commit-ordered).
    pub memory_rev: Rev,
    /// Current sealing epoch.
    pub current_epoch: u64,
    /// All epochs with live rows.
    pub live_epochs: Vec<u64>,
    /// Active move freeze id, when frozen.
    pub frozen_move_id: Option<String>,
    /// Target backend of an active freeze, when frozen.
    pub frozen_target: Option<String>,
    /// Timestamp (Unix ms) when the space was frozen, when frozen.
    pub frozen_at: Option<i64>,
    /// Active move retirement id, when retired.
    pub retired_move_id: Option<String>,
    /// Target backend of a retired move, when known.
    pub retired_target: Option<String>,
    /// Timestamp (Unix ms) when retirement began, when retired.
    pub retired_at: Option<i64>,
    /// Whether the retire step finished deleting data and keys.
    pub retired_complete: bool,
    /// Stable identifier of this space store.
    pub store_id: String,
}

/// Advisory-lock namespaces permitted by section 4.4 (only index writer, rotation lease, and
/// schema migration).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdvisoryNamespace {
    /// `INDEX_WRITER_LOCK` (section 4.8).
    IndexWriter,
    /// Epoch rotation / destruction lease (section 4.7).
    RotationLease,
    /// Exclusive schema migration lock (section 4.10).
    Migration,
    /// Shared host-state per-key / rebuild / instance-registration serialisation (section 5.3).
    StateOp,
}

impl AdvisoryNamespace {
    const fn tag(self) -> &'static str {
        match self {
            Self::IndexWriter => "umbel:index-writer:",
            Self::RotationLease => "umbel:rotation-lease:",
            Self::Migration => "umbel:migrate:",
            Self::StateOp => "umbel:state-op:",
        }
    }
}

/// Derive a deterministic `(classid, objid)` advisory lock key from `namespace` and `scope`
/// (section 4.4).
#[must_use]
pub fn advisory_lock_key(namespace: AdvisoryNamespace, scope: &str) -> (i32, i32) {
    let mut hasher = Sha256::new();
    hasher.update(namespace.tag().as_bytes());
    hasher.update(scope.as_bytes());
    let digest = hasher.finalize();
    let k1 = i32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    let k2 = i32::from_be_bytes([digest[4], digest[5], digest[6], digest[7]]);
    (k1, k2)
}

/// Format raw lookup-value byte slices as a PostgreSQL `bytea[]` text literal (`{}` or
/// `{"\\x...","\\x..."}`) for `pg_catalog.set_config('umbel.reader', $1, true)`.
///
/// Only ASCII hex digits, braces, commas, quotes and `\x` prefixes are ever emitted, so the
/// output is structurally safe for PostgreSQL's `bytea[]` input parser.
#[must_use]
pub fn format_bytea_array(tokens: &[Vec<u8>]) -> String {
    if tokens.is_empty() {
        return "{}".to_owned();
    }
    let mut out = String::from("{");
    for (idx, token) in tokens.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str("\"\\\\x");
        for byte in token {
            let _ = write!(&mut out, "{byte:02x}");
        }
        out.push('"');
    }
    out.push('}');
    out
}

/// Open a read-only transaction with transaction-local `search_path = pg_catalog, pg_temp`,
/// `default_transaction_read_only = on`, `umbel.mode` and `umbel.reader` (sections 4.2 and 4.5).
///
/// Set `repeatable_read = true` for multi-statement reads so every statement sees one snapshot
/// (section 4.4).
///
/// # Errors
/// [`StoreError::Unavailable`], [`StoreError::Busy`], [`StoreError::Invalid`], [`StoreError::Io`].
pub async fn begin_read_tx<'a>(
    client: &'a mut Client,
    access: &TxAccess,
    repeatable_read: bool,
) -> Result<Transaction<'a>, StoreError> {
    let mut builder = client.build_transaction().read_only(true);
    if repeatable_read {
        builder = builder.isolation_level(IsolationLevel::RepeatableRead);
    }
    let tx = builder.start().await.map_err(|e| map_pg_error(&e))?;
    let mode = access.mode().as_str();
    let reader = match access {
        TxAccess::Read(tokens) => format_bytea_array(tokens),
        _ => String::new(),
    };
    tx.query_one(
        "SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true), \
                pg_catalog.set_config('default_transaction_read_only', 'on', true), \
                pg_catalog.set_config('umbel.mode', $1, true), \
                pg_catalog.set_config('umbel.reader', $2, true)",
        &[&mode, &reader],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(tx)
}

/// Open a read-write transaction with transaction-local `search_path = pg_catalog, pg_temp` and
/// `umbel.mode` (sections 4.2 and 4.5).
///
/// Refuses [`TxMode::Read`]: write transactions must declare `Derivation`, `Admin`, `Rotation` or
/// `Erase`.
///
/// # Errors
/// [`StoreError::Invalid`] if `mode == TxMode::Read`; [`StoreError::Unavailable`] /
/// [`StoreError::Busy`] / [`StoreError::Io`] on database error.
pub async fn begin_write_tx<'a>(
    client: &'a mut Client,
    mode: TxMode,
) -> Result<Transaction<'a>, StoreError> {
    if mode == TxMode::Read {
        return Err(StoreError::invalid(
            "write transactions cannot open in umbel.mode = 'read'",
        ));
    }
    let tx = client
        .build_transaction()
        .isolation_level(IsolationLevel::ReadCommitted)
        .read_only(false)
        .start()
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mode_str = mode.as_str();
    tx.query_one(
        "SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true), \
                pg_catalog.set_config('umbel.mode', $1, true), \
                pg_catalog.set_config('umbel.reader', '', true)",
        &[&mode_str],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(tx)
}

/// Open a space write transaction and immediately acquire the `<schema>.head FOR UPDATE` lock
/// first, enforcing section 4.4's deadlock-free lock order (`head`, then rows in `id_lookup`
/// order) and rejecting frozen or retired spaces before any table mutation.
///
/// # Errors
/// [`StoreError::Invalid`] if `mode == TxMode::Read`; [`StoreError::Frozen`] /
/// [`StoreError::Retired`] if the space is not writable; [`StoreError::Busy`] on lock timeout.
pub async fn begin_space_write_tx<'a>(
    client: &'a mut Client,
    schema: &SchemaName,
    mode: TxMode,
) -> Result<(Transaction<'a>, HeadRow), StoreError> {
    let tx = begin_write_tx(client, mode).await?;
    let head = lock_head(&tx, schema).await?;
    ensure_writable(&head)?;
    Ok((tx, head))
}

const HEAD_SELECT_COLS: &str = "doc_rev, memory_rev, current_epoch, live_epochs, \
     frozen_move_id, frozen_target, frozen_at, \
     retired_move_id, retired_target, retired_at, retired_complete, store_id";

/// Lock the space's singleton `<schema>.head` row (`SELECT ... FOR UPDATE`) to serialise writes
/// and obtain dense, commit-ordered revisions (section 4.4).
///
/// # Errors
/// [`StoreError::Busy`] on lock timeout, [`StoreError::Corrupt`] if `head` is missing or contains
/// negative counters, or database errors.
pub async fn lock_head(tx: &Transaction<'_>, schema: &SchemaName) -> Result<HeadRow, StoreError> {
    let sql = format!(
        "SELECT {HEAD_SELECT_COLS} FROM {s}.head WHERE id OPERATOR(pg_catalog.=) 1 FOR UPDATE",
        s = schema.as_str()
    );
    let row = tx
        .query_opt(&sql, &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| StoreError::Corrupt(format!("missing {s}.head row", s = schema.as_str())))?;
    parse_head_row(&row)
}

/// Read `<schema>.head` on any [`GenericClient`] (pooled transaction or dedicated client) without
/// locking and without rejecting retired spaces.
pub(crate) async fn read_head_raw_client<C: GenericClient>(
    client: &C,
    schema: &SchemaName,
) -> Result<HeadRow, StoreError> {
    let sql = format!(
        "SELECT {HEAD_SELECT_COLS} FROM {s}.head WHERE id OPERATOR(pg_catalog.=) 1",
        s = schema.as_str()
    );
    let row = client
        .query_opt(&sql, &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| StoreError::Corrupt(format!("missing {s}.head row", s = schema.as_str())))?;
    parse_head_row(&row)
}

/// Read `<schema>.head` on any [`GenericClient`], refusing retired spaces with
/// [`StoreError::Retired`].
pub(crate) async fn check_readable_head_client<C: GenericClient>(
    client: &C,
    schema: &SchemaName,
) -> Result<HeadRow, StoreError> {
    let head = read_head_raw_client(client, schema).await?;
    if head.retired_move_id.is_some() {
        return Err(StoreError::Retired {
            to: head.retired_target,
        });
    }
    Ok(head)
}

/// Read `<schema>.head` without locking and without rejecting retired spaces (for admin
/// `retire_resume` and rotation reconciliation).
///
/// # Errors
/// [`StoreError::Corrupt`] if `head` is missing or malformed, or database errors.
pub(crate) async fn read_head_raw(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<HeadRow, StoreError> {
    read_head_raw_client(tx, schema).await
}

/// Read the space's `<schema>.head` row without locking, refusing retired spaces with
/// [`StoreError::Retired`] (sections 4.4 and 6.3). Frozen spaces remain readable.
///
/// # Errors
/// [`StoreError::Retired`], [`StoreError::Corrupt`], or database errors.
pub async fn check_readable_head(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<HeadRow, StoreError> {
    check_readable_head_client(tx, schema).await
}

/// Lock `<schema>.head`, reject frozen or retired spaces, and atomically allocate the next dense,
/// commit-ordered document revision (sections 4.4 and 6.3).
///
/// # Errors
/// [`StoreError::Retired`], [`StoreError::Frozen`], [`StoreError::Busy`], [`StoreError::Corrupt`].
pub async fn next_doc_rev(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<(Rev, HeadRow), StoreError> {
    let mut head = lock_head(tx, schema).await?;
    ensure_writable(&head)?;
    let next = head
        .doc_rev
        .checked_add(1)
        .ok_or_else(|| StoreError::Corrupt("doc_rev overflow".to_owned()))?;
    let next_i64 =
        i64::try_from(next).map_err(|_| StoreError::Corrupt("doc_rev exceeds i64".to_owned()))?;
    let sql = format!(
        "UPDATE {s}.head SET doc_rev = $1 WHERE id OPERATOR(pg_catalog.=) 1",
        s = schema.as_str()
    );
    tx.execute(&sql, &[&next_i64])
        .await
        .map_err(|e| map_pg_error(&e))?;
    head.doc_rev = next;
    Ok((next, head))
}

/// Lock `<schema>.head`, reject frozen or retired spaces, and atomically allocate the next dense,
/// commit-ordered memory revision (sections 4.4 and 6.3).
///
/// # Errors
/// [`StoreError::Retired`], [`StoreError::Frozen`], [`StoreError::Busy`], [`StoreError::Corrupt`].
pub async fn next_memory_rev(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<(Rev, HeadRow), StoreError> {
    let mut head = lock_head(tx, schema).await?;
    ensure_writable(&head)?;
    let next = head
        .memory_rev
        .checked_add(1)
        .ok_or_else(|| StoreError::Corrupt("memory_rev overflow".to_owned()))?;
    let next_i64 = i64::try_from(next)
        .map_err(|_| StoreError::Corrupt("memory_rev exceeds i64".to_owned()))?;
    let sql = format!(
        "UPDATE {s}.head SET memory_rev = $1 WHERE id OPERATOR(pg_catalog.=) 1",
        s = schema.as_str()
    );
    tx.execute(&sql, &[&next_i64])
        .await
        .map_err(|e| map_pg_error(&e))?;
    head.memory_rev = next;
    Ok((next, head))
}

fn ensure_writable(head: &HeadRow) -> Result<(), StoreError> {
    if head.retired_move_id.is_some() {
        return Err(StoreError::Retired {
            to: head.retired_target.clone(),
        });
    }
    if head.frozen_move_id.is_some() {
        return Err(StoreError::Frozen);
    }
    Ok(())
}

fn parse_head_row(row: &tokio_postgres::Row) -> Result<HeadRow, StoreError> {
    let doc_rev_raw: i64 = row.get(0);
    let memory_rev_raw: i64 = row.get(1);
    let current_epoch_raw: i64 = row.get(2);
    let live_epochs_raw: Vec<i64> = row.get(3);

    let doc_rev = u64::try_from(doc_rev_raw)
        .map_err(|_| StoreError::Corrupt("negative doc_rev in head row".to_owned()))?;
    let memory_rev = u64::try_from(memory_rev_raw)
        .map_err(|_| StoreError::Corrupt("negative memory_rev in head row".to_owned()))?;
    let current_epoch = u64::try_from(current_epoch_raw)
        .map_err(|_| StoreError::Corrupt("negative current_epoch in head row".to_owned()))?;
    let mut live_epochs = Vec::with_capacity(live_epochs_raw.len());
    for ep in live_epochs_raw {
        let ep_u64 = u64::try_from(ep)
            .map_err(|_| StoreError::Corrupt("negative epoch in head.live_epochs".to_owned()))?;
        live_epochs.push(ep_u64);
    }

    Ok(HeadRow {
        doc_rev,
        memory_rev,
        current_epoch,
        live_epochs,
        frozen_move_id: row.get(4),
        frozen_target: row.get(5),
        frozen_at: row.get(6),
        retired_move_id: row.get(7),
        retired_target: row.get(8),
        retired_at: row.get(9),
        retired_complete: row.get(10),
        store_id: row.get(11),
    })
}

/// Durable PostgreSQL transaction status resolved via `pg_catalog.pg_xact_status(xid8)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PgXactOutcome {
    Committed,
    Aborted,
    /// Transaction is still `'in progress'`, status was `NULL`, or status could not be queried.
    /// Callers MUST treat this as unknown and NEVER destroy newly created keys or retry blindly.
    Unknown,
}

/// Assign and return the current write transaction's `xid8` as text (`pg_current_xact_id()::text`)
/// immediately before `COMMIT` so a lost `COMMIT` acknowledgement can be reconciled definitively.
pub(crate) async fn current_xact_id_text(tx: &Transaction<'_>) -> Result<String, StoreError> {
    let row = tx
        .query_one(
            "SELECT pg_catalog.pg_current_xact_id()::pg_catalog.text",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    Ok(row.get(0))
}

/// Query PostgreSQL's CLOG status (`pg_xact_status`) for `xid_text` on a fresh pooled connection.
pub(crate) fn query_xact_outcome(
    pool: &crate::connect::PgPool,
    access: &TxAccess,
    xid_text: &str,
) -> PgXactOutcome {
    let inner = pool.inner().clone();
    let xid = xid_text.to_owned();
    let access = access.clone();
    let res: Result<Option<String>, StoreError> = pool.runtime().block_on(async move {
        let mut client = inner
            .get()
            .await
            .map_err(|e| crate::error::map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &access, false).await?;
        let row = tx
            .query_opt(
                "SELECT pg_catalog.pg_xact_status($1::pg_catalog.text::pg_catalog.xid8)",
                &[&xid],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(row.and_then(|r| r.get::<_, Option<String>>(0)))
    });
    parse_pg_xact_status(res.ok().flatten().as_deref())
}

/// Fault-injection mode for lost-`COMMIT` reconciliation tests (`testkit` only).
#[cfg(feature = "testkit")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommitFault {
    /// Commit the transaction on PostgreSQL, then return a simulated lost-acknowledgement error.
    LostAckAfterCommit,
    /// Roll back the transaction on PostgreSQL, then return a simulated lost-acknowledgement error.
    LostAckAfterAbort,
    /// Roll back the transaction and force `pg_xact_status` reconciliation to observe `Unknown`.
    LostAckUnknown,
}

#[cfg(feature = "testkit")]
pub(crate) type CommitFaultSlot = std::sync::Arc<std::sync::Mutex<Option<CommitFault>>>;

#[cfg(feature = "testkit")]
pub(crate) fn new_commit_fault_slot() -> CommitFaultSlot {
    std::sync::Arc::new(std::sync::Mutex::new(None))
}

#[cfg(feature = "testkit")]
pub(crate) fn take_commit_fault(slot: &CommitFaultSlot) -> Option<CommitFault> {
    slot.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take()
}

#[cfg(feature = "testkit")]
pub(crate) async fn commit_maybe_fault(
    tx: Transaction<'_>,
    fault: Option<CommitFault>,
) -> Result<(), StoreError> {
    match fault {
        None => tx.commit().await.map_err(|e| map_pg_error(&e)),
        Some(CommitFault::LostAckAfterCommit) => {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Err(StoreError::Unavailable { retryable: true })
        }
        Some(CommitFault::LostAckAfterAbort) => {
            tx.rollback().await.map_err(|e| map_pg_error(&e))?;
            Err(StoreError::Unavailable { retryable: true })
        }
        Some(CommitFault::LostAckUnknown) => {
            tx.rollback().await.map_err(|e| map_pg_error(&e))?;
            Err(StoreError::Unavailable { retryable: true })
        }
    }
}

fn parse_pg_xact_status(status: Option<&str>) -> PgXactOutcome {
    match status {
        Some("committed") => PgXactOutcome::Committed,
        Some("aborted") => PgXactOutcome::Aborted,
        _ => PgXactOutcome::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_pg_xact_status_maps_committed_aborted_and_unknown() {
        assert_eq!(
            parse_pg_xact_status(Some("committed")),
            PgXactOutcome::Committed
        );
        assert_eq!(
            parse_pg_xact_status(Some("aborted")),
            PgXactOutcome::Aborted
        );
        assert_eq!(
            parse_pg_xact_status(Some("in progress")),
            PgXactOutcome::Unknown
        );
        assert_eq!(parse_pg_xact_status(None), PgXactOutcome::Unknown);
        assert_eq!(
            parse_pg_xact_status(Some("unexpected")),
            PgXactOutcome::Unknown
        );
    }

    #[test]
    fn bytea_array_literal_formats_empty_and_hex_tokens() {
        assert_eq!(format_bytea_array(&[]), "{}");
        assert_eq!(
            format_bytea_array(&[vec![0x00, 0x0f, 0xab], vec![0xff]]),
            r#"{"\\x000fab","\\xff"}"#
        );
    }

    #[test]
    fn advisory_lock_keys_separate_namespaces_and_schemas() {
        let k_idx = advisory_lock_key(AdvisoryNamespace::IndexWriter, "us_abc");
        let k_rot = advisory_lock_key(AdvisoryNamespace::RotationLease, "us_abc");
        let k_other = advisory_lock_key(AdvisoryNamespace::IndexWriter, "us_def");
        assert_ne!(k_idx, k_rot);
        assert_ne!(k_idx, k_other);
    }
}
