//! Transaction helpers, session-local RLS context (`SET LOCAL` via `pg_catalog.set_config`),
//! `head`-row serialisation and advisory lock keys (phase 6 specification, sections 4.2, 4.4 and
//! 4.5; D136).

use std::fmt::Write as _;

use sha2::{Digest, Sha256};
use tokio_postgres::types::Type;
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
    pub(crate) const fn tag(self) -> &'static str {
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

fn read_tx_set_config_cols(mode_expr: &str, reader_expr: &str) -> String {
    format!(
        "pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true), \
         pg_catalog.set_config('default_transaction_read_only', 'on', true), \
         pg_catalog.set_config('umbel.mode', {mode_expr}, true), \
         pg_catalog.set_config('umbel.reader', {reader_expr}, true)"
    )
}

async fn start_read_tx<'a>(
    client: &'a mut Client,
    access: &TxAccess,
    repeatable_read: bool,
) -> Result<(Transaction<'a>, &'static str, String), StoreError> {
    let builder = client
        .build_transaction()
        .read_only(true)
        .isolation_level(if repeatable_read {
            IsolationLevel::RepeatableRead
        } else {
            IsolationLevel::ReadCommitted
        });
    let tx = builder.start().await.map_err(|e| map_pg_error(&e))?;
    let mode = access.mode().as_str();
    let reader = match access {
        TxAccess::Read(tokens) => format_bytea_array(tokens),
        _ => String::new(),
    };
    Ok((tx, mode, reader))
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
    let (tx, mode, reader) = start_read_tx(client, access, repeatable_read).await?;
    let cols = read_tx_set_config_cols("$1", "$2");
    tx.query_typed_one(
        &format!("SELECT {cols}"),
        &[(&mode, Type::TEXT), (&reader, Type::TEXT)],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(tx)
}

/// Like [`begin_read_tx`], and captures a `(clock_before_ms, clock_after_ms)` bracket around the
/// `REPEATABLE READ` snapshot instant in a single simple-query round trip: PostgreSQL sets
/// `statement_timestamp()` at the start of `exec_simple_query` (`<= T_snap`), establishes the
/// transaction snapshot before executing the `SELECT` plan, and evaluates `clock_timestamp()`
/// during execution (`>= T_snap`), avoiding the extended-query `Parse`-vs-`Execute` gap.
///
/// # Errors
/// [`StoreError::Unavailable`] / [`StoreError::Busy`] / [`StoreError::Io`] on database error.
pub async fn begin_read_tx_with_tx_clock_ms<'a>(
    client: &'a mut Client,
    access: &TxAccess,
    repeatable_read: bool,
) -> Result<(Transaction<'a>, i64, i64), StoreError> {
    let (tx, before, after, _) = begin_read_tx_with_tx_clock_ms_inner(
        client,
        access,
        repeatable_read,
        false,
        #[cfg(feature = "testkit")]
        None,
    )
    .await?;
    Ok((tx, before, after))
}

/// The server start marker (D244): the postmaster's start time, which a restart or a failover to
/// another server changes, and the archiver statistics' last reset, which crash recovery changes
/// because it discards the cumulative statistics (the postmaster, and so its start time, survives
/// a backend crash). Compared as `EXTRACT(epoch ...)` numbers, so session `TimeZone` and
/// `DateStyle` cannot make two connections disagree.
pub(crate) const SERVER_START_MARKER_SQL: &str = "pg_catalog.concat(\
     EXTRACT(epoch FROM pg_catalog.pg_postmaster_start_time()), '/', \
     EXTRACT(epoch FROM (SELECT stats_reset FROM pg_catalog.pg_stat_archiver)))";

/// Like [`begin_read_tx_with_tx_clock_ms`], for a rate-limit read (D244): the same setup query
/// also returns the [`SERVER_START_MARKER_SQL`] marker, with no added round trip.
pub(crate) async fn begin_limit_read_tx<'a>(
    client: &'a mut Client,
    access: &TxAccess,
    repeatable_read: bool,
    #[cfg(feature = "testkit")] after_begin_hook: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
) -> Result<(Transaction<'a>, i64, i64, String), StoreError> {
    let (tx, before, after, marker) = begin_read_tx_with_tx_clock_ms_inner(
        client,
        access,
        repeatable_read,
        true,
        #[cfg(feature = "testkit")]
        after_begin_hook,
    )
    .await?;
    let marker =
        marker.ok_or_else(|| StoreError::Corrupt("missing server start marker".to_owned()))?;
    Ok((tx, before, after, marker))
}

async fn begin_read_tx_with_tx_clock_ms_inner<'a>(
    client: &'a mut Client,
    access: &TxAccess,
    repeatable_read: bool,
    with_marker: bool,
    #[cfg(feature = "testkit")] after_begin_hook: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
) -> Result<(Transaction<'a>, i64, i64, Option<String>), StoreError> {
    let (tx, mode, reader) = start_read_tx(client, access, repeatable_read).await?;
    #[cfg(feature = "testkit")]
    if let Some(hook) = after_begin_hook {
        let _ = tokio::task::spawn_blocking(move || hook()).await;
    }
    let cols = read_tx_set_config_cols(
        &format!("'{mode}'"),
        &format!("'{}'", reader.replace('\'', "''")),
    );
    // Evaluate `statement_timestamp()` and `clock_timestamp()` BEFORE the four `set_config`
    // targetlist entries: PostgreSQL already established the `REPEATABLE READ` snapshot in
    // `PortalStart` before targetlist evaluation begins, so placing `clock_timestamp()` first
    // preserves `clock_before_ms <= T_snap <= clock_after_ms` while shrinking the bracket so
    // CPU-loaded runners are far less likely to straddle a 1 ms tick.
    let marker_col = if with_marker {
        format!(", {SERVER_START_MARKER_SQL}")
    } else {
        String::new()
    };
    let sql = format!(
        "SELECT pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.statement_timestamp()) OPERATOR(pg_catalog.*) 1000)::pg_catalog.int8, \
                pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()) OPERATOR(pg_catalog.*) 1000)::pg_catalog.int8, \
                {cols}{marker_col}"
    );
    let msgs = tx.simple_query(&sql).await.map_err(|e| map_pg_error(&e))?;
    let row = msgs
        .iter()
        .find_map(|msg| match msg {
            tokio_postgres::SimpleQueryMessage::Row(r) => Some(r),
            _ => None,
        })
        .ok_or_else(|| StoreError::Corrupt("missing clock row from read tx setup".to_owned()))?;
    let parse_ms = |idx: usize, label: &str| -> Result<i64, StoreError> {
        row.get(idx)
            .ok_or_else(|| StoreError::Corrupt(format!("null {label} in read tx setup")))?
            .parse::<i64>()
            .map_err(|_| StoreError::Corrupt(format!("invalid {label} in read tx setup")))
    };
    let clock_before_ms = parse_ms(0, "statement_timestamp")?;
    let clock_after_ms = parse_ms(1, "clock_timestamp")?;
    // Column 6, after the two clocks and the four `set_config` columns.
    let marker = with_marker.then(|| row.get(6).map(str::to_owned)).flatten();
    Ok((tx, clock_before_ms, clock_after_ms, marker))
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
    let (tx, _) = begin_write_tx_with_cols(client, mode, "").await?;
    Ok(tx)
}

/// Like [`begin_write_tx`], for a rate-limit write (D244): the same setup query also sets
/// `synchronous_commit = off` for this transaction only and reads the [`SERVER_START_MARKER_SQL`]
/// marker, with no added round trip. Returns `(transaction, synchronous_commit now in effect,
/// marker)`.
pub(crate) async fn begin_limit_write_tx<'a>(
    client: &'a mut Client,
    mode: TxMode,
) -> Result<(Transaction<'a>, String, String), StoreError> {
    let extra = format!(
        ", pg_catalog.set_config('synchronous_commit', 'off', true), {SERVER_START_MARKER_SQL}"
    );
    let (tx, row) = begin_write_tx_with_cols(client, mode, &extra).await?;
    Ok((tx, row.get(3), row.get(4)))
}

async fn begin_write_tx_with_cols<'a>(
    client: &'a mut Client,
    mode: TxMode,
    extra_cols: &str,
) -> Result<(Transaction<'a>, tokio_postgres::Row), StoreError> {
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
    let row = tx
        .query_typed_one(
            &format!(
                "SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true), \
                        pg_catalog.set_config('umbel.mode', $1, true), \
                        pg_catalog.set_config('umbel.reader', '', true){extra_cols}"
            ),
            &[(&mode_str, Type::TEXT)],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    Ok((tx, row))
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
    begin_space_write_tx_bound(client, schema, mode, None).await
}

/// Like [`begin_space_write_tx`], and when `bound_store_id` is `Some(expected)` also verifies
/// inside the `head FOR UPDATE` transaction that `head.store_id == expected`, preventing a
/// retained store handle from mutating a replaced or round-tripped space incarnation.
pub(crate) async fn begin_space_write_tx_bound<'a>(
    client: &'a mut Client,
    schema: &SchemaName,
    mode: TxMode,
    bound_store_id: Option<&str>,
) -> Result<(Transaction<'a>, HeadRow), StoreError> {
    let tx = begin_write_tx(client, mode).await?;
    let head = lock_head(&tx, schema).await?;
    ensure_writable(&head)?;
    ensure_not_unswitched_move_target(&tx, &head).await?;
    if let Some(expected) = bound_store_id
        && head.store_id != expected
    {
        return Err(StoreError::Busy);
    }
    Ok((tx, head))
}

/// Reject ordinary writes against a PostgreSQL space whose `head.store_id` names a move target
/// (`mv:<move_id>:<nonce>`) whose `umbel_meta.moves` row has not reached `'switched'` or
/// `'retired'`, or whose JSON payload disagrees with the plain `state` column (`#248`, `#252`).
pub(crate) async fn ensure_not_unswitched_move_target<C: GenericClient>(
    client: &C,
    head: &HeadRow,
) -> Result<(), StoreError> {
    if !head.store_id.starts_with("mv:") {
        return Ok(());
    }
    let Some(move_id) = crate::moves::parse_move_bound_store_id(&head.store_id) else {
        return Err(StoreError::Corrupt(format!(
            "malformed move-bound head.store_id `{}`",
            head.store_id
        )));
    };
    let row = client
        .query_opt(
            "SELECT state, record_json FROM umbel_meta.moves WHERE move_id OPERATOR(pg_catalog.=) $1",
            &[&move_id],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let Some(row) = row else {
        return Err(StoreError::Corrupt(format!(
            "move-bound store `{}` is missing its umbel_meta.moves row `{move_id}`",
            head.store_id
        )));
    };
    let state: String = row.get(0);
    let record_json: Vec<u8> = row.get(1);
    let val: serde_json::Value = serde_json::from_slice(&record_json)
        .map_err(|e| StoreError::Corrupt(format!("move record JSON is malformed: {e}")))?;
    if val.get("state").and_then(serde_json::Value::as_str) != Some(state.as_str()) {
        return Err(StoreError::Corrupt(
            "umbel_meta.moves.state disagrees with record_json.state".to_owned(),
        ));
    }
    if let Some(to_sid) = val
        .get("to")
        .and_then(|t| t.get("storeId"))
        .and_then(serde_json::Value::as_str)
        && to_sid != head.store_id
    {
        return Err(StoreError::Corrupt(
            "umbel_meta.moves record_json.to.storeId disagrees with head.store_id".to_owned(),
        ));
    }
    match state.as_str() {
        "switched" | "retired" => Ok(()),
        "copying" | "verified" | "aborted" => Err(StoreError::Busy),
        other => Err(StoreError::Corrupt(format!(
            "unknown move state `{other}` in umbel_meta.moves"
        ))),
    }
}

/// Authenticate a move-bound PostgreSQL space (`head.store_id` starting with `"mv:"`) against its
/// `umbel_meta.moves` row: verifies HMAC-SHA256 MAC under `attest_key`, checks `move_id`, `state`,
/// `space_lookup`, `mac`, `to.storeId`, and `to.backend` agreement (returning `StoreError::Corrupt`
/// on any disagreement per section 2.3), and admits reads/snapshots/writes ONLY when the
/// authenticated state is `'switched'` or `'retired'` (`#248`, `#252`, `#253`, `#264`).
pub(crate) async fn ensure_mv_store_authenticated<C: GenericClient>(
    client: &C,
    head: &HeadRow,
    space: &str,
    backend_id: &str,
    attest_key: &[u8; 32],
    expected_space_lookup: &[u8],
) -> Result<(), StoreError> {
    ensure_mv_store_authenticated_states(
        client,
        head,
        space,
        backend_id,
        attest_key,
        expected_space_lookup,
        &["switched", "retired"],
    )
    .await
}

/// Like [`ensure_mv_store_authenticated`], allowing caller-specified authenticated move states
/// (used by explicit move-bound writer/verifier handles during `copying` and `verified`, `#264`).
pub(crate) async fn ensure_mv_store_authenticated_states<C: GenericClient>(
    client: &C,
    head: &HeadRow,
    space: &str,
    backend_id: &str,
    attest_key: &[u8; 32],
    expected_space_lookup: &[u8],
    allowed_states: &[&str],
) -> Result<(), StoreError> {
    ensure_mv_store_authenticated_states_locked(
        client,
        head,
        space,
        backend_id,
        attest_key,
        expected_space_lookup,
        allowed_states,
        false,
    )
    .await
}

/// Authenticated identity fields extracted from a verified `umbel_meta.moves` row.
#[derive(Debug, Clone)]
pub(crate) struct AuthenticatedMoveRow {
    pub(crate) state: String,
    pub(crate) to_backend: String,
    pub(crate) to_store_id: String,
}

/// Authenticate one `umbel_meta.moves` row under `attest_key`: verifies that `record_json` omits
/// plaintext `space`, recomputes HMAC-SHA256 over canonical JSON (with `space` re-injected),
/// checks `mac`, `move_id`, `state`, `space_lookup`, and any expected `to.backend` / `to.storeId`,
/// and rejects unknown move states with [`StoreError::Corrupt`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn authenticate_stored_move_row(
    expected_move_id: &str,
    row_move_id: &str,
    row_space_lookup: &[u8],
    row_state: &str,
    record_json: &[u8],
    row_mac: &[u8],
    space: &str,
    expected_backend: Option<&str>,
    expected_store_id: Option<&str>,
    attest_key: &[u8; 32],
    expected_space_lookup: &[u8],
) -> Result<AuthenticatedMoveRow, StoreError> {
    let mut val: serde_json::Value = serde_json::from_slice(record_json)
        .map_err(|e| StoreError::Corrupt(format!("move record JSON is malformed: {e}")))?;
    let obj = val
        .as_object_mut()
        .ok_or_else(|| StoreError::Corrupt("move record must be a JSON object".to_owned()))?;
    if obj.contains_key("space") {
        return Err(StoreError::Corrupt(
            "umbel_meta.moves.record_json must not store plaintext space id".to_owned(),
        ));
    }
    obj.insert(
        "space".to_owned(),
        serde_json::Value::String(space.to_owned()),
    );
    let mac_str = obj
        .get("mac")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| StoreError::Corrupt("move record missing mac field".to_owned()))?;
    let hex = mac_str.strip_prefix("hmac-sha256:").ok_or_else(|| {
        StoreError::Corrupt("move record mac missing hmac-sha256 prefix".to_owned())
    })?;
    if hex.len() != 64 {
        return Err(StoreError::Corrupt(
            "move record mac must be 64 hex chars".to_owned(),
        ));
    }
    let mut raw_mac = [0u8; 32];
    for (idx, chunk) in hex.as_bytes().as_chunks::<2>().0.iter().enumerate() {
        let s = std::str::from_utf8(chunk)
            .map_err(|_| StoreError::Corrupt("move record mac invalid utf8".to_owned()))?;
        raw_mac[idx] = u8::from_str_radix(s, 16)
            .map_err(|_| StoreError::Corrupt("move record mac invalid hex".to_owned()))?;
    }
    if row_mac != raw_mac.as_slice() {
        return Err(StoreError::Corrupt(
            "umbel_meta.moves.mac column disagrees with record_json mac".to_owned(),
        ));
    }
    let mut unsigned = obj.clone();
    unsigned.remove("mac");
    let canonical = umbel_store::canonical_json(&serde_json::Value::Object(unsigned));
    crate::seal::verify_attest_mac(attest_key, canonical.as_bytes(), &raw_mac).map_err(|_| {
        StoreError::Corrupt(
            "move record MAC verification failed under the keyring attest key".to_owned(),
        )
    })?;

    if row_move_id != expected_move_id
        || obj.get("id").and_then(serde_json::Value::as_str) != Some(expected_move_id)
    {
        return Err(StoreError::Corrupt(
            "umbel_meta.moves.move_id disagrees with record_json.id".to_owned(),
        ));
    }
    if obj.get("state").and_then(serde_json::Value::as_str) != Some(row_state) {
        return Err(StoreError::Corrupt(
            "umbel_meta.moves.state disagrees with signed record_json.state".to_owned(),
        ));
    }
    if row_space_lookup != expected_space_lookup {
        return Err(StoreError::Corrupt(
            "umbel_meta.moves.space_lookup disagrees with space".to_owned(),
        ));
    }
    let to_obj = obj
        .get("to")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(|| StoreError::Corrupt("move record missing `to` object".to_owned()))?;
    let to_store_id = to_obj
        .get("storeId")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| StoreError::Corrupt("move record missing `to.storeId`".to_owned()))?
        .to_owned();
    let to_backend = to_obj
        .get("backend")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| StoreError::Corrupt("move record missing `to.backend`".to_owned()))?
        .to_owned();
    if let Some(exp_sid) = expected_store_id
        && to_store_id != exp_sid
    {
        return Err(StoreError::Corrupt(
            "move record to.storeId disagrees with live head.store_id".to_owned(),
        ));
    }
    if let Some(exp_backend) = expected_backend
        && to_backend != exp_backend
    {
        return Err(StoreError::Corrupt(
            "move record to.backend disagrees with backend id".to_owned(),
        ));
    }
    if !matches!(
        row_state,
        "copying" | "verified" | "switched" | "retired" | "aborted"
    ) {
        return Err(StoreError::Corrupt(format!(
            "unknown move state `{row_state}` in umbel_meta.moves"
        )));
    }
    Ok(AuthenticatedMoveRow {
        state: row_state.to_owned(),
        to_backend,
        to_store_id,
    })
}

/// Like [`ensure_mv_store_authenticated_states`], optionally taking `FOR UPDATE` on the
/// `umbel_meta.moves` row so copy-write transactions lock and authenticate the row atomically
/// AFTER locking `<schema>.head` (`#273`, `#277`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn ensure_mv_store_authenticated_states_locked<C: GenericClient>(
    client: &C,
    head: &HeadRow,
    space: &str,
    backend_id: &str,
    attest_key: &[u8; 32],
    expected_space_lookup: &[u8],
    allowed_states: &[&str],
    lock_for_update: bool,
) -> Result<(), StoreError> {
    if !head.store_id.starts_with("mv:") {
        return Ok(());
    }
    let Some(move_id) = crate::moves::parse_move_bound_store_id(&head.store_id) else {
        return Err(StoreError::Corrupt(format!(
            "malformed move-bound head.store_id `{}`",
            head.store_id
        )));
    };
    let sql = if lock_for_update {
        "SELECT move_id, space_lookup, state, record_json, mac \
         FROM umbel_meta.moves WHERE move_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
    } else {
        "SELECT move_id, space_lookup, state, record_json, mac \
         FROM umbel_meta.moves WHERE move_id OPERATOR(pg_catalog.=) $1"
    };
    let row = client
        .query_opt(sql, &[&move_id])
        .await
        .map_err(|e| map_pg_error(&e))?;
    let Some(row) = row else {
        return Err(StoreError::Corrupt(format!(
            "move-bound store `{}` is missing its umbel_meta.moves row `{move_id}`",
            head.store_id
        )));
    };
    let row_move_id: String = row.get(0);
    let row_space_lookup: Vec<u8> = row.get(1);
    let row_state: String = row.get(2);
    let record_json: Vec<u8> = row.get(3);
    let row_mac: Vec<u8> = row.get(4);

    let auth = authenticate_stored_move_row(
        move_id,
        &row_move_id,
        &row_space_lookup,
        &row_state,
        &record_json,
        &row_mac,
        space,
        Some(backend_id),
        Some(head.store_id.as_str()),
        attest_key,
        expected_space_lookup,
    )?;
    if allowed_states.contains(&auth.state.as_str()) {
        Ok(())
    } else {
        Err(StoreError::Busy)
    }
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

/// Lock the space's singleton `<schema>.head` row in shared mode (`SELECT ... FOR SHARE`) so
/// guarded move-target segment uploads preserve the global `<schema>.head` -> `umbel_meta.moves`
/// lock order while never colliding with other shared readers (`#270`, `#273`).
pub(crate) async fn lock_head_share(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<HeadRow, StoreError> {
    let sql = format!(
        "SELECT {HEAD_SELECT_COLS} FROM {s}.head WHERE id OPERATOR(pg_catalog.=) 1 FOR SHARE",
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
///
/// The initial pool checkout and status query use the pool's normal path. If PostgreSQL explicitly
/// reports `'in progress'` (for example, a client socket dropped mid-`COMMIT` while WAL flush is
/// still completing), follow-up polls run under a single absolute 500 ms `tokio::time::timeout`
/// covering sleeps, transactions, and queries; timeout expiry maps fail-closed to
/// `PgXactOutcome::Unknown`.
pub(crate) fn query_xact_outcome(
    pool: &crate::connect::PgPool,
    access: &TxAccess,
    xid_text: &str,
) -> PgXactOutcome {
    const MAX_IN_PROGRESS_WAIT: std::time::Duration = std::time::Duration::from_millis(500);
    const POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(25);

    async fn query_once(
        client: &mut Client,
        access: &TxAccess,
        xid: &str,
    ) -> Result<Option<String>, StoreError> {
        let tx = begin_read_tx(client, access, false).await?;
        let row = tx
            .query_opt(
                "SELECT pg_catalog.pg_xact_status($1::pg_catalog.text::pg_catalog.xid8)",
                &[&xid],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(row.and_then(|r| r.get::<_, Option<String>>(0)))
    }

    let inner = pool.inner().clone();
    let xid = xid_text.to_owned();
    let access = access.clone();
    let res: Result<Option<String>, StoreError> = pool.runtime().block_on(async move {
        let mut client = inner
            .get()
            .await
            .map_err(|e| crate::error::map_pool_error(&e))?;
        let first = query_once(&mut client, &access, &xid).await?;
        if first.as_deref() != Some("in progress") {
            return Ok(first);
        }
        match tokio::time::timeout(MAX_IN_PROGRESS_WAIT, async move {
            loop {
                tokio::time::sleep(POLL_INTERVAL).await;
                let status = query_once(&mut client, &access, &xid).await?;
                if status.as_deref() != Some("in progress") {
                    return Ok(status);
                }
            }
        })
        .await
        {
            Ok(res) => res,
            Err(_) => Ok(None),
        }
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

/// Return `true` when the space holds zero rows across every content, lane, index-segment, and
/// memory/erasure table and zero applied graph/index/lane revisions.
///
/// Allows an empty `PgIndex::open` manifest (`index_atomic` with `index_meta.applied_rev == 0` and
/// zero `index_files`) so archive import on a freshly opened space stays compatible, while
/// rejecting any populated erasure cursor (`memory_erasure_outbox`), erase request, marker, key,
/// partition, lane, or document/graph row.
pub(crate) async fn is_space_tx_empty(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    head: &HeadRow,
) -> Result<bool, StoreError> {
    if head.doc_rev > 0 || head.memory_rev > 0 {
        return Ok(false);
    }
    let s = schema.as_str();
    for table in [
        "documents",
        "doc_standing",
        "records",
        "record_kinds",
        "record_lane",
        "record_terms",
        "record_keys",
        "record_vectors",
        "record_evidence",
        "record_charges",
        "record_decisions",
        "changes",
        "graph_nodes",
        "graph_edges",
        "index_files",
        "index_chunks",
        "memory_records",
        "memory_versions",
        "memory_keys",
        "memory_partitions",
        "memory_terms",
        "memory_changes",
        "memory_markers",
        "memory_erase_requests",
        "memory_erasure_outbox",
    ] {
        let has_any: bool = tx
            .query_one(&format!("SELECT EXISTS (SELECT 1 FROM {s}.{table})"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if has_any {
            return Ok(false);
        }
    }
    let graph_rev: i64 = tx
        .query_one(
            &format!("SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if graph_rev != 0 {
        return Ok(false);
    }
    let index_applied_rev: i64 = tx
        .query_one(
            &format!("SELECT applied_rev FROM {s}.index_meta WHERE id OPERATOR(pg_catalog.=) 1"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if index_applied_rev != 0 {
        return Ok(false);
    }
    let next_lane: i64 = tx
        .query_one(
            &format!(
                "SELECT next_lane FROM {s}.record_lane_meta WHERE id OPERATOR(pg_catalog.=) 1"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    Ok(next_lane == 0)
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
