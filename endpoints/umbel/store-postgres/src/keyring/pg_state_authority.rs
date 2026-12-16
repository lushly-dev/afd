//! Authoritative `@state` content database binding, 3-phase physical-restore fencing, cleanup
//! lock serialization, and authority-bound epoch/move keyring operations (Astra B1–B7).

use std::cell::Cell;
use std::fmt;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::Instant;

thread_local! {
    static PG_KEYRING_DEADLINE: Cell<Option<Instant>> = const { Cell::new(None) };
}

pub(crate) fn current_keyring_deadline() -> Option<Instant> {
    PG_KEYRING_DEADLINE.with(Cell::get)
}

/// Run `f` with a thread-local keyring deadline inherited by synchronous [`PostgresKeyring`]
/// cache refresh (`generation`, `list_all_live_epoch_keys`) and `load_epoch_key` calls (#4101).
pub(crate) fn with_keyring_deadline<T>(deadline: Option<Instant>, f: impl FnOnce() -> T) -> T {
    struct Reset(Option<Instant>);
    impl Drop for Reset {
        fn drop(&mut self) {
            PG_KEYRING_DEADLINE.with(|c| c.set(self.0));
        }
    }
    let prev = PG_KEYRING_DEADLINE.with(|c| c.replace(deadline));
    let _guard = Reset(prev);
    f()
}

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::connect::{PgDedicatedConnection, PgEndpoint, PgPool, PooledPgClient};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyservice::now_ms;
use crate::runtime::PgRuntime;
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::pg_long_lived::{PgKeyringIdentity, query_keyring_identity_tx};
use super::pg_move_keys::{
    KeyringMoveState, map_move_fn_pg_error, parse_keyring_move, validate_keyring_attempt_token,
    validate_keyring_move_id,
};

const CLEANUP_FENCE_LOCK: &str = "umbel_keyring:cleanup-fence";
pub(super) const AUTHORITY_REBIND_LOCK: &str = "umbel_keyring:authority-rebind";

fn normalize_tcp_host(host: &str) -> String {
    host.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn is_loopback_ip_addr(ip: IpAddr) -> bool {
    let canon = ip.to_canonical();
    canon.is_loopback() || canon.is_unspecified()
}

fn is_loopback_ip_str(ip_str: &str) -> bool {
    let trimmed = ip_str.trim().trim_start_matches('[').trim_end_matches(']');
    trimmed.parse::<IpAddr>().is_ok_and(is_loopback_ip_addr)
}

fn is_loopback_host(host: &str) -> bool {
    let h = normalize_tcp_host(host);
    if h == "localhost" || h.ends_with(".localhost") || h == "::1" || h == "::" || h == "0.0.0.0" {
        return true;
    }
    is_loopback_ip_str(&h)
}

/// Derive a domain-separated 128-bit hex hash of the host machine identity so raw `/etc/machine-id`
/// / `IOPlatformUUID` / `MachineGuid` values are never stored or echoed in plain text (Claude I3).
fn hash_host_machine_identity(raw: &str) -> String {
    use sha2::Digest as _;
    let mut hasher = sha2::Sha256::new();
    hasher.update(b"umbel-endpoint-host-v1\0");
    hasher.update(raw.trim().to_ascii_lowercase().as_bytes());
    let digest = hasher.finalize();
    digest[..16].iter().map(|b| format!("{b:02x}")).collect()
}

fn probe_host_machine_identity() -> Result<String, String> {
    #[cfg(target_os = "linux")]
    {
        for path in [
            "/etc/machine-id",
            "/var/lib/dbus/machine-id",
            "/sys/class/dmi/id/product_uuid",
        ] {
            if let Ok(raw) = std::fs::read_to_string(path) {
                let trimmed = raw.trim().to_ascii_lowercase();
                if !trimmed.is_empty() {
                    return Ok(trimmed);
                }
            }
        }
        Err("no readable Linux machine-id (/etc/machine-id)".to_owned())
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("/usr/sbin/ioreg")
            .args(["-rd1", "-c", "IOPlatformExpertDevice"])
            .output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if let Some(rest) = line.split("\"IOPlatformUUID\"").nth(1)
                    && let Some(val) = rest.split('"').nth(1)
                {
                    let trimmed = val.trim().to_ascii_lowercase();
                    if !trimmed.is_empty() {
                        return Ok(trimmed);
                    }
                }
            }
        }
        Err("could not read macOS IOPlatformUUID".to_owned())
    }
    #[cfg(target_os = "windows")]
    {
        let system_root = std::env::var_os("SystemRoot")
            .unwrap_or_else(|| std::ffi::OsString::from(r"C:\Windows"));
        let reg_exe = std::path::Path::new(&system_root)
            .join("System32")
            .join("reg.exe");
        if let Ok(out) = std::process::Command::new(reg_exe)
            .args([
                "query",
                r"HKLM\SOFTWARE\Microsoft\Cryptography",
                "/v",
                "MachineGuid",
            ])
            .output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if line.contains("MachineGuid")
                    && let Some(val) = line.split_whitespace().last()
                {
                    let trimmed = val.trim().to_ascii_lowercase();
                    if !trimmed.is_empty() {
                        return Ok(trimmed);
                    }
                }
            }
        }
        Err("could not read Windows MachineGuid from registry".to_owned())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        Err("unsupported OS for host-local machine identity".to_owned())
    }
}

/// Resolve and cache the stable host machine identity (caching ONLY `Ok` so transient spawn/IO
/// errors are retried instead of sticking for the process lifetime; Claude I4).
fn resolve_host_machine_identity() -> Result<String, StoreError> {
    static MACHINE_ID: Mutex<Option<String>> = Mutex::new(None);
    if let Ok(guard) = MACHINE_ID.lock()
        && let Some(ref cached) = *guard
    {
        return Ok(cached.clone());
    }
    match probe_host_machine_identity() {
        Ok(id) => {
            if let Ok(mut guard) = MACHINE_ID.lock() {
                *guard = Some(id.clone());
            }
            Ok(id)
        }
        Err(reason) => Err(StoreError::Invalid(format!(
            "host-local @state endpoint requires a stable host machine identity ({reason}); use a non-loopback TCP endpoint or provision a host machine ID"
        ))),
    }
}

/// Build an unambiguous canonical endpoint identity for `endpoint`:
/// - Non-loopback TCP (`tcp://<host>:<port>`) is shared by all peers connecting to the primary
///   (including a remote session pooler whose upstream connects to PostgreSQL over loopback).
/// - Host-local Unix sockets (`socket://<host-hash>@<canonical_dir>:<port>`) and loopback TCP
///   (`tcp-local://<host-hash>@<host>:<port>` — classified from BOTH the normalized configured
///   hostname with trailing dots stripped AND Umbel's actual TCP socket peer IP from
///   `TcpStream::peer_addr()`, canonicalizing IPv4-mapped IPv6 addresses) bind a domain-separated
///   SHA-256 hash of the local machine's stable identity (Astra B2 + B3 + B4 + Claude I1/I3/I5).
pub(crate) fn canonical_endpoint_with_ip(
    endpoint: &PgEndpoint,
    host_id_override: Option<&str>,
    peer_ip: Option<IpAddr>,
) -> Result<String, StoreError> {
    let machine_hash = || -> Result<String, StoreError> {
        if let Some(ov) = host_id_override {
            let trimmed = ov.trim();
            if trimmed.is_empty() {
                return Err(StoreError::invalid(
                    "host_identity_override must not be empty",
                ));
            }
            return Ok(hash_host_machine_identity(trimmed));
        }
        Ok(hash_host_machine_identity(&resolve_host_machine_identity()?))
    };
    match endpoint {
        PgEndpoint::Tcp { host, port } => {
            let host_norm = normalize_tcp_host(host);
            let is_local = is_loopback_host(&host_norm) || peer_ip.is_some_and(is_loopback_ip_addr);
            if is_local {
                let mid = machine_hash()?;
                Ok(format!("tcp-local://{mid}@{host_norm}:{port}"))
            } else {
                Ok(format!("tcp://{host_norm}:{port}"))
            }
        }
        PgEndpoint::Socket { dir, port } => {
            let canon = std::fs::canonicalize(dir)
                .map_err(|_| StoreError::Unavailable { retryable: true })?;
            let mid = machine_hash()?;
            Ok(format!(
                "socket://{mid}@{}:{}",
                canon.to_string_lossy(),
                port.unwrap_or(5432)
            ))
        }
    }
}

/// Independently verified identity of the authoritative `@state` primary database:
/// - `system_identifier` + `database`: PostgreSQL cluster and database name.
/// - `endpoint`: canonical connection endpoint (`tcp://<host>:<port>` for shared non-loopback
///   endpoints, `tcp-local://<host-hash>@<host>:<port>` for loopback TCP including DNS aliases
///   resolving to loopback, or `socket://<host-hash>@<canonical_dir>:<port>` for host-local Unix
///   sockets), distinguishing a concurrent writable physical restore booted on another host, port
///   or socket even when `(fence_seq, fence_nonce)` still match.
/// - `timeline_id`: active WAL insertion timeline parsed from
///   `pg_catalog.pg_walfile_name(pg_catalog.pg_current_wal_lsn())`, incremented immediately by
///   PostgreSQL on PITR recovery or standby promotion even before the first post-promotion
///   checkpoint completes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatePrimaryIdentity {
    pub(crate) system_identifier: String,
    pub(crate) database: String,
    pub(crate) endpoint: String,
    pub(crate) timeline_id: i32,
}

/// Summary returned by administrative `@state` authority rebinding
/// (`PgStateKeyAdmin::bind_state_database_admin_report` / `umbel store rebind --state`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateRebindReport {
    /// Bound PostgreSQL cluster `system_identifier`.
    pub system_identifier: String,
    /// Bound PostgreSQL database name.
    pub database: String,
    /// Canonical endpoint identity stored in `umbel_keyring.state_binding` (host-local machine IDs
    /// are domain-separated hashes, never raw OS IDs).
    pub endpoint: String,
    /// Bound live WAL insertion timeline ID.
    pub timeline_id: i32,
    /// New monotonic `fence_seq` installed on both `umbel_keyring.state_binding` and `@state`.
    pub fence_seq: u64,
    /// Whether an in-flight `store-move --state` reservation matching the target database's
    /// AEAD-authenticated move state was preserved intact across the failover rebind.
    pub preserved_active_move: bool,
}

/// AEAD-authenticated active `move:*` / `move-receipt:*` inventory loaded from the target `@state`
/// database inside `bind_state_database_admin_impl` (holding `{s}:deployment-instances` EXCLUSIVE),
/// allowing intentional failover rebind to preserve an active `store-move --state` reservation
/// ONLY when the destination database genuinely holds the matching authenticated move/receipt row
/// (Astra B2).
#[derive(Debug, Default, Clone)]
pub(crate) struct VerifiedTargetMoveState {
    /// `(move_id, move_attempt_token, pending_move_attempt_token, sealed_keyring_token)` from
    /// verified `move:<id>` rows.
    pub(crate) open_moves: Vec<(String, String, Option<String>, Option<String>)>,
    /// `(move_id, receipt_attempt_token)` from verified `move-receipt:<id>` rows.
    pub(crate) receipts: Vec<(String, String)>,
}

impl VerifiedTargetMoveState {
    fn matches_keyring_reservation(&self, raw: &str) -> Result<bool, StoreError> {
        let parsed = parse_keyring_move(raw)?;
        match parsed.state {
            KeyringMoveState::Open => {
                Ok(self.open_moves.iter().any(|(id, tok, pending_tok, _)| {
                    id == parsed.move_id
                        && (tok == parsed.attempt_token
                            || pending_tok.as_deref() == Some(parsed.attempt_token))
                }))
            }
            KeyringMoveState::Sealed => Ok(self
                .receipts
                .iter()
                .any(|(id, tok)| id == parsed.move_id && tok == parsed.attempt_token)
                || self
                    .open_moves
                    .iter()
                    .any(|(id, tok, pending_tok, sealed_tok)| {
                        id == parsed.move_id
                            && (sealed_tok.as_deref() == Some(parsed.attempt_token)
                                || tok == parsed.attempt_token
                                || pending_tok.as_deref() == Some(parsed.attempt_token))
                    })),
            // Once destructive local cleanup has started (`cleaning:`), rebind MUST prove an
            // authenticated `move-receipt:<id>` row (never accepting a lagging standby carrying
            // only `move:<id>`; Class 3 / Astra #2).
            KeyringMoveState::Cleaning => Ok(self
                .receipts
                .iter()
                .any(|(id, tok)| id == parsed.move_id && tok == parsed.attempt_token)),
        }
    }
}

impl StatePrimaryIdentity {
    pub(crate) fn validate(&self) -> Result<(), StoreError> {
        if self.system_identifier.trim().is_empty()
            || self.database.trim().is_empty()
            || self.endpoint.trim().is_empty()
            || self.timeline_id < 1
        {
            return Err(StoreError::invalid(
                "state primary identity (system_identifier, database, endpoint, timeline_id) must be valid and non-empty",
            ));
        }
        Ok(())
    }
}

/// Opaque proof token constructible ONLY inside `umbel-store-postgres` proving the caller holds
/// the authoritative `@state` content database's primary identity and `(fence_seq, fence_nonce)`
/// matching `umbel_keyring.state_binding` (Astra B1 + B3 + B4 + B5).
#[derive(Clone, PartialEq, Eq)]
pub struct StateAuthorityProof {
    pub(crate) primary: StatePrimaryIdentity,
    pub(crate) fence_seq: u64,
    pub(crate) fence_nonce: String,
}

impl StateAuthorityProof {
    pub(crate) fn new(primary: StatePrimaryIdentity, fence_seq: u64, fence_nonce: String) -> Self {
        Self {
            primary,
            fence_seq,
            fence_nonce,
        }
    }
}

impl fmt::Debug for StateAuthorityProof {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StateAuthorityProof")
            .field("primary", &self.primary)
            .field("fence_seq", &self.fence_seq)
            .field("fence_nonce", &"<redacted>")
            .finish()
    }
}

/// Opaque proof token constructible ONLY inside `umbel-store-postgres` after authenticating a
/// durable `@state` `move-receipt:<move_id>` row AND verifying authoritative `@state` fence
/// ownership, preventing external callers of [`super::KeyringBackend`] from clearing a sealed
/// keyring reservation without receipt verification (Astra B5 + Claude I5).
#[derive(Clone)]
pub struct VerifiedReceiptReleaseProof {
    pub(crate) move_id: String,
    pub(crate) receipt_token: String,
    pub(crate) authority: StateAuthorityProof,
}

impl VerifiedReceiptReleaseProof {
    pub(crate) fn new(
        move_id: String,
        receipt_token: String,
        authority: StateAuthorityProof,
    ) -> Self {
        Self {
            move_id,
            receipt_token,
            authority,
        }
    }
}

impl fmt::Debug for VerifiedReceiptReleaseProof {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VerifiedReceiptReleaseProof")
            .field("move_id", &self.move_id)
            .field("receipt_token", &"<redacted>")
            .field("authority", &self.authority)
            .finish()
    }
}

/// Shared session-level keyring advisory lock held across the entire destructive local cleanup
/// phase of `store-move --state` (including staged-file recovery and
/// `release_state_move_reservation`), mutually exclusive with [`bind_state_database_admin_pg`] so
/// an administrative DR failover rebind can never revoke destination authority mid-cleanup
/// (Astra B6).
#[must_use = "dropping KeyringCleanupFence releases the cleanup serialization fence"]
pub struct KeyringCleanupFence {
    conn: Option<PgDedicatedConnection>,
    key: (i32, i32),
}

impl fmt::Debug for KeyringCleanupFence {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeyringCleanupFence")
            .field("active", &self.conn.is_some())
            .finish()
    }
}

impl KeyringCleanupFence {
    /// Construct a no-op cleanup fence for non-PostgreSQL keyrings.
    pub(crate) fn noop() -> Self {
        Self {
            conn: None,
            key: (0, 0),
        }
    }

    /// Explicitly unlock and close the dedicated keyring session connection.
    pub fn release(mut self) {
        self.unlock_now();
    }

    fn unlock_now(&mut self) {
        if let Some(conn) = self.conn.take() {
            let (k1, k2) = self.key;
            let _ = conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                let _ = client
                    .query_one(
                        "SELECT pg_catalog.pg_advisory_unlock_shared($1, $2)",
                        &[&k1, &k2],
                    )
                    .await;
                Ok(())
            });
        }
    }
}

impl Drop for KeyringCleanupFence {
    fn drop(&mut self) {
        self.unlock_now();
    }
}

/// Row loaded from `umbel_keyring.state_binding`.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct StateBindingRow {
    pub(crate) primary: StatePrimaryIdentity,
    pub(crate) fence_seq: u64,
    pub(crate) fence_nonce: String,
}

impl fmt::Debug for StateBindingRow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StateBindingRow")
            .field("primary", &self.primary)
            .field("fence_seq", &self.fence_seq)
            .field("fence_nonce", &"<redacted>")
            .finish()
    }
}

/// Query `umbel_keyring.state_binding` inside an open keyring transaction.
pub(crate) async fn query_state_binding_tx(
    tx: &Transaction<'_>,
) -> Result<Option<StateBindingRow>, StoreError> {
    let row = tx
        .query_opt(
            "SELECT state_system_identifier, state_database, state_endpoint, state_timeline_id, \
                    fence_seq, fence_nonce \
             FROM umbel_keyring.state_binding \
             WHERE id OPERATOR(pg_catalog.=) 1",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    match row {
        None => Ok(None),
        Some(r) => {
            let seq_i64: i64 = r.get(4);
            let fence_seq = u64::try_from(seq_i64).map_err(|_| {
                StoreError::Corrupt("negative fence_seq in umbel_keyring.state_binding".to_owned())
            })?;
            Ok(Some(StateBindingRow {
                primary: StatePrimaryIdentity {
                    system_identifier: r.get(0),
                    database: r.get(1),
                    endpoint: r.get(2),
                    timeline_id: r.get(3),
                },
                fence_seq,
                fence_nonce: r.get(5),
            }))
        }
    }
}

/// Verify inside an already-locked keyring transaction that `umbel_keyring.state_binding` matches
/// `proof`'s primary identity (`system_identifier`, `database`, `endpoint`, `timeline_id`) AND
/// `(fence_seq, fence_nonce)` (Astra B1 + B6).
pub(crate) async fn assert_state_binding_proof_tx(
    tx: &Transaction<'_>,
    proof: &StateAuthorityProof,
) -> Result<(), StoreError> {
    match query_state_binding_tx(tx).await? {
        Some(b)
            if b.primary == proof.primary
                && b.fence_seq == proof.fence_seq
                && !b.fence_nonce.is_empty()
                && b.fence_nonce == proof.fence_nonce =>
        {
            Ok(())
        }
        Some(b) if b.primary != proof.primary => Err(StoreError::Conflict {
            current: Some(format!(
                "keyring is bound to authoritative @state primary `{}/{}@{}` (timeline {}), not `{}/{}@{}` (timeline {}); refusing operation from non-authoritative content database",
                b.primary.system_identifier,
                b.primary.database,
                b.primary.endpoint,
                b.primary.timeline_id,
                proof.primary.system_identifier,
                proof.primary.database,
                proof.primary.endpoint,
                proof.primary.timeline_id
            )),
        }),
        Some(b) => Err(format_fence_mismatch_error(
            b.fence_seq,
            proof.fence_seq,
            false,
        )),
        None => Err(StoreError::Invalid(
            "keyring has no authoritative @state database binding; run `umbel store init` on the authoritative @state database (or run `umbel store rebind --state` after failover or an endpoint change)"
                .to_owned(),
        )),
    }
}

/// Phase 2 of initial production `@state` claim: inserts `(primary, fence_seq=1, fence_nonce)`
/// if unset, succeeds idempotently if `(primary, 1, fence_nonce)` already matches (crash recovery),
/// and fails closed with [`StoreError::Conflict`] if bound to another primary or another fence
/// (Astra B2 + Claude I2).
pub(crate) fn claim_state_binding_pg(
    pool: &PgPool,
    primary: &StatePrimaryIdentity,
    initial_nonce: &str,
) -> Result<(), StoreError> {
    primary.validate()?;
    if initial_nonce.is_empty() {
        return Err(StoreError::invalid(
            "initial state authority fence nonce must not be empty",
        ));
    }
    let inner = pool.inner().clone();
    let primary_owned = primary.clone();
    let nonce_owned = initial_nonce.to_owned();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        if let Some(existing) = query_state_binding_tx(&tx).await? {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            if existing.primary == primary_owned
                && existing.fence_seq == 1
                && existing.fence_nonce == nonce_owned
            {
                return Ok(());
            }
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring is already bound to authoritative @state primary `{}/{}@{}` (timeline {}, fence_seq={}); refusing to initialize `{}/{}@{}` (timeline {})",
                    existing.primary.system_identifier,
                    existing.primary.database,
                    existing.primary.endpoint,
                    existing.primary.timeline_id,
                    existing.fence_seq,
                    primary_owned.system_identifier,
                    primary_owned.database,
                    primary_owned.endpoint,
                    primary_owned.timeline_id
                )),
            });
        }
        let now = now_ms();
        let _claimed: bool = tx
            .query_one(
                "SELECT umbel_keyring.state_binding_claim($1, $2, $3, $4, $5, $6)",
                &[
                    &primary_owned.system_identifier,
                    &primary_owned.database,
                    &primary_owned.endpoint,
                    &primary_owned.timeline_id,
                    &nonce_owned,
                    &now,
                ],
            )
            .await
            .map_err(|e| super::pg_migrate_fns::map_keyring_fn_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Clamp the transaction-local PostgreSQL `lock_timeout` to the smaller of `configured_ms` and
/// the remaining time until `deadline` (minimum `1ms`), so consecutive lock acquisitions share
/// one absolute wall-clock deadline (#4101).
pub(crate) async fn apply_deadline_lock_timeout_tx(
    tx: &Transaction<'_>,
    configured_ms: u64,
    deadline: Instant,
) -> Result<(), StoreError> {
    let budget = deadline.saturating_duration_since(Instant::now());
    if budget.is_zero() {
        return Err(StoreError::Busy);
    }
    let budget_ms = u64::try_from(budget.as_millis()).unwrap_or(u64::MAX);
    let cap_ms = budget_ms.min(configured_ms).max(1);
    let setting = format!("{cap_ms}ms");
    tx.query_one(
        "SELECT pg_catalog.set_config('lock_timeout', $1, true)",
        &[&setting],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Check out a pooled PostgreSQL client before `deadline`, returning retryable [`StoreError::Busy`]
/// if the deadline elapses before a slot becomes free (#4101).
pub(crate) async fn checkout_pool_before(
    pool: &PgPool,
    deadline: Instant,
) -> Result<PooledPgClient, StoreError> {
    let budget = deadline.saturating_duration_since(Instant::now());
    if budget.is_zero() {
        return Err(StoreError::Busy);
    }
    tokio::time::timeout(budget, pool.inner().get())
        .await
        .map_err(|_| StoreError::Busy)?
        .map_err(|e| map_pool_error(&e))
}

/// Phase 2 of the 3-phase crash-safe writer fence advance: under `"umbel_keyring:root"`, verifies
/// `primary` (`system_identifier`, `database`, `endpoint`, `timeline_id`) AND either
/// `(k_seq == cur_seq && k_nonce == cur_nonce)` (normal advance -> updates keyring to
/// `(cur_seq + 1, pending_nonce)`) OR `(k_seq == cur_seq + 1 && k_nonce == pending_nonce)` (crash
/// recovery after Phase 2), returning the authoritative [`StateAuthorityProof`] for
/// `(cur_seq + 1, pending_nonce)` (Astra B1).
pub(crate) fn advance_state_authority_fence_pg(
    pool: &PgPool,
    primary: &StatePrimaryIdentity,
    cur_seq: u64,
    cur_nonce: &str,
    pending_nonce: &str,
) -> Result<StateAuthorityProof, StoreError> {
    advance_state_authority_fence_pg_bounded(pool, primary, cur_seq, cur_nonce, pending_nonce, None)
}

/// Bounded variant of [`advance_state_authority_fence_pg`] that enforces `deadline` across pool
/// checkout and keyring advisory lock acquisition when called from a retry loop (#4101).
pub(crate) fn advance_state_authority_fence_pg_bounded(
    pool: &PgPool,
    primary: &StatePrimaryIdentity,
    cur_seq: u64,
    cur_nonce: &str,
    pending_nonce: &str,
    deadline: Option<Instant>,
) -> Result<StateAuthorityProof, StoreError> {
    primary.validate()?;
    if pending_nonce.is_empty() {
        return Err(StoreError::invalid(
            "pending state authority fence nonce must not be empty",
        ));
    }
    let next_seq = cur_seq
        .checked_add(1)
        .ok_or_else(|| StoreError::Corrupt("state authority fence_seq overflow".to_owned()))?;
    let next_seq_i64 = i64::try_from(next_seq)
        .map_err(|_| StoreError::Corrupt("state authority fence_seq exceeds i64".to_owned()))?;
    let pool_clone = pool.clone();
    let configured_ms = pool.config().lock_timeout_ms();
    let primary_owned = primary.clone();
    let cur_owned = cur_nonce.to_owned();
    let pend_owned = pending_nonce.to_owned();
    pool.runtime().block_on(async move {
        let mut client = if let Some(dl) = deadline {
            checkout_pool_before(&pool_clone, dl).await?
        } else {
            pool_clone
                .inner()
                .get()
                .await
                .map_err(|e| map_pool_error(&e))?
        };
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        if let Some(dl) = deadline {
            apply_deadline_lock_timeout_tx(&tx, configured_ms, dl).await?;
        }
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let Some(bound) = query_state_binding_tx(&tx).await? else {
            return Err(StoreError::Invalid(
                "keyring has no authoritative @state database binding; run `umbel store init` on the authoritative @state database"
                    .to_owned(),
            ));
        };
        if bound.primary != primary_owned {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring is bound to authoritative @state primary `{}/{}@{}` (timeline {}), not `{}/{}@{}` (timeline {})",
                    bound.primary.system_identifier,
                    bound.primary.database,
                    bound.primary.endpoint,
                    bound.primary.timeline_id,
                    primary_owned.system_identifier,
                    primary_owned.database,
                    primary_owned.endpoint,
                    primary_owned.timeline_id
                )),
            });
        }
        let cur_seq_i64 = i64::try_from(cur_seq)
            .map_err(|_| StoreError::Corrupt("state authority cur_seq exceeds i64".to_owned()))?;
        if bound.fence_seq == cur_seq && !cur_owned.is_empty() && bound.fence_nonce == cur_owned {
            let now = now_ms();
            let advanced_seq: i64 = tx
                .query_one(
                    "SELECT umbel_keyring.state_binding_advance_fence($1, $2, $3, $4, $5, $6, $7, $8)",
                    &[
                        &primary_owned.system_identifier,
                        &primary_owned.database,
                        &primary_owned.endpoint,
                        &primary_owned.timeline_id,
                        &cur_seq_i64,
                        &cur_owned,
                        &pend_owned,
                        &now,
                    ],
                )
                .await
                .map_err(|e| {
                    let mapped = super::pg_migrate_fns::map_keyring_fn_pg_error(&e);
                    if let StoreError::Conflict {
                        current: Some(ref msg),
                    } = mapped
                        && let Some(rest) = msg.strip_prefix("fence_mismatch:")
                        && let Some((b_str, c_str)) = rest.split_once(':')
                        && let (Ok(b), Ok(c)) = (b_str.parse::<u64>(), c_str.parse::<u64>())
                    {
                        return format_fence_mismatch_error(b, c, false);
                    }
                    mapped
                })?
                .get(0);
            debug_assert_eq!(advanced_seq, next_seq_i64);
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(StateAuthorityProof::new(
                primary_owned,
                next_seq,
                pend_owned,
            ));
        }
        if bound.fence_seq == next_seq && bound.fence_nonce == pend_owned {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(StateAuthorityProof::new(
                primary_owned,
                next_seq,
                pend_owned,
            ));
        }
        Err(format_fence_mismatch_error(bound.fence_seq, cur_seq, false))
    })
}

/// Verify `umbel_keyring.state_binding` inside an already-open keyring read transaction while
/// acquiring `"umbel_keyring:authority-rebind"` SHARED and `"umbel_keyring:root"` SHARED so no
/// administrative failover rebind can commit until the caller finishes and commits its transaction
/// (Astra B5). When `lock_deadline` is `Some((configured_ms, deadline))`, re-clamps `lock_timeout`
/// before EACH lock wait so consecutive waits share one absolute deadline (#4101).
pub(crate) async fn verify_state_authority_fence_tx(
    tx: &Transaction<'_>,
    primary: &StatePrimaryIdentity,
    cur_seq: u64,
    cur_nonce: &str,
    pending_nonce: Option<&str>,
    lock_deadline: Option<(u64, Instant)>,
) -> Result<StateAuthorityProof, StoreError> {
    primary.validate()?;
    if let Some((configured_ms, dl)) = lock_deadline {
        apply_deadline_lock_timeout_tx(tx, configured_ms, dl).await?;
    }
    let (rk1, rk2) = advisory_lock_key(AdvisoryNamespace::Migration, AUTHORITY_REBIND_LOCK);
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
        &[&rk1, &rk2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    if let Some((configured_ms, dl)) = lock_deadline {
        apply_deadline_lock_timeout_tx(tx, configured_ms, dl).await?;
    }
    let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
        &[&k1, &k2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    let Some(bound) = query_state_binding_tx(tx).await? else {
        return Err(StoreError::Invalid(
            "keyring has no authoritative @state database binding; run `umbel store init` on the authoritative @state database (or run `umbel store rebind --state` after failover or an endpoint change)"
                .to_owned(),
        ));
    };
    if bound.primary != *primary {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "keyring is bound to authoritative @state primary `{}/{}@{}` (timeline {}), not `{}/{}@{}` (timeline {}); run `umbel store rebind --state` after intentional failover or an endpoint change",
                bound.primary.system_identifier,
                bound.primary.database,
                bound.primary.endpoint,
                bound.primary.timeline_id,
                primary.system_identifier,
                primary.database,
                primary.endpoint,
                primary.timeline_id
            )),
        });
    }
    if bound.fence_seq == cur_seq && !cur_nonce.is_empty() && bound.fence_nonce == cur_nonce {
        return Ok(StateAuthorityProof::new(
            primary.clone(),
            bound.fence_seq,
            bound.fence_nonce,
        ));
    }
    if let Some(pend) = pending_nonce
        && !pend.is_empty()
        && bound.fence_seq == cur_seq.saturating_add(1)
        && bound.fence_nonce == pend
    {
        return Ok(StateAuthorityProof::new(
            primary.clone(),
            bound.fence_seq,
            bound.fence_nonce,
        ));
    }
    Err(format_fence_mismatch_error(bound.fence_seq, cur_seq, true))
}

fn format_fence_mismatch_error(
    keyring_seq: u64,
    content_seq: u64,
    with_rebind_hint: bool,
) -> StoreError {
    let suffix = if with_rebind_hint {
        " (run `umbel store rebind --state` after intentional failover)"
    } else {
        ""
    };
    StoreError::Conflict {
        current: Some(format!(
            "authoritative @state writer fence mismatch (keyring fence_seq={keyring_seq} vs content fence_seq={content_seq}); this database may be a stale physical restore or superseded by failover{suffix}"
        )),
    }
}

/// Extract `(keyring_fence_seq, content_fence_seq)` from a writer-fence mismatch conflict error
/// emitted by [`verify_state_authority_fence_tx`] or [`advance_state_authority_fence_pg`].
/// Returns `None` for primary-identity mismatches or any other error variant.
pub(crate) fn parse_fence_mismatch_seqs(err: &StoreError) -> Option<(u64, u64)> {
    let StoreError::Conflict { current: Some(msg) } = err else {
        return None;
    };
    let rest =
        msg.strip_prefix("authoritative @state writer fence mismatch (keyring fence_seq=")?;
    let (kr_str, rest) = rest.split_once(" vs content fence_seq=")?;
    let (content_str, _) = rest.split_once(')')?;
    Some((kr_str.parse().ok()?, content_str.parse().ok()?))
}

/// Read-only verification under `"umbel_keyring:root"` shared lock that `umbel_keyring.state_binding`
/// matches `primary` AND either `(cur_seq, cur_nonce)` or in-flight `(cur_seq + 1, pending_nonce)`
/// (Astra B1 + B2 + B7).
pub(crate) fn verify_state_authority_fence_pg(
    pool: &PgPool,
    primary: &StatePrimaryIdentity,
    cur_seq: u64,
    cur_nonce: &str,
    pending_nonce: Option<&str>,
) -> Result<StateAuthorityProof, StoreError> {
    verify_state_authority_fence_pg_bounded(pool, primary, cur_seq, cur_nonce, pending_nonce, None)
}

/// Bounded variant of [`verify_state_authority_fence_pg`] that enforces `deadline` across pool
/// checkout and both keyring advisory lock acquisitions when called from a retry loop (#4101).
pub(crate) fn verify_state_authority_fence_pg_bounded(
    pool: &PgPool,
    primary: &StatePrimaryIdentity,
    cur_seq: u64,
    cur_nonce: &str,
    pending_nonce: Option<&str>,
    deadline: Option<Instant>,
) -> Result<StateAuthorityProof, StoreError> {
    primary.validate()?;
    let pool_clone = pool.clone();
    let configured_ms = pool.config().lock_timeout_ms();
    let primary_owned = primary.clone();
    let cur_owned = cur_nonce.to_owned();
    let pend_owned = pending_nonce.map(str::to_owned);
    pool.runtime().block_on(async move {
        let mut client = if let Some(dl) = deadline {
            checkout_pool_before(&pool_clone, dl).await?
        } else {
            pool_clone
                .inner()
                .get()
                .await
                .map_err(|e| map_pool_error(&e))?
        };
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let proof = verify_state_authority_fence_tx(
            &tx,
            &primary_owned,
            cur_seq,
            &cur_owned,
            pend_owned.as_deref(),
            deadline.map(|dl| (configured_ms, dl)),
        )
        .await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(proof)
    })
}

/// Atomically verify under `"umbel_keyring:root"` that `proof` still matches
/// `umbel_keyring.state_binding` AND `umbel_keyring.move_reservations` matches `proof`'s sealed
/// receipt (or is absent when `require_sealed == false`) via `umbel_keyring.move_check_sealed`
/// (Astra B3 + Claude I1, Class B).
pub(crate) fn verify_cleanup_authorization_pg(
    pool: &PgPool,
    proof: &VerifiedReceiptReleaseProof,
    require_sealed: bool,
) -> Result<(), StoreError> {
    validate_keyring_move_id(&proof.move_id)?;
    validate_keyring_attempt_token(&proof.receipt_token)?;
    if proof.receipt_token.is_empty() {
        return Err(StoreError::invalid(
            "cleanup authorization requires a non-empty receipt attempt token",
        ));
    }
    let inner = pool.inner().clone();
    let proof_owned = proof.clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        assert_state_binding_proof_tx(&tx, &proof_owned.authority).await?;
        let _: String = tx
            .query_one(
                "SELECT umbel_keyring.move_check_sealed($1, $2, $3)",
                &[
                    &proof_owned.move_id,
                    &proof_owned.receipt_token,
                    &require_sealed,
                ],
            )
            .await
            .map_err(|e| map_move_fn_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Durably transition `umbel_keyring.move_reservations` from `sealed:<move_id>:<token>` to
/// `cleaning:<move_id>:<token>` (idempotent if already `cleaning:`) via
/// `umbel_keyring.move_mark_cleaning` under `"umbel_keyring:root"` EXCLUSIVE after verifying
/// `proof.authority` (Class 3 / Astra #2 / Class B).
fn mark_cleanup_started_pg(
    pool: &PgPool,
    proof: &VerifiedReceiptReleaseProof,
    require_sealed: bool,
) -> Result<(), StoreError> {
    validate_keyring_move_id(&proof.move_id)?;
    validate_keyring_attempt_token(&proof.receipt_token)?;
    if proof.receipt_token.is_empty() {
        return Err(StoreError::invalid(
            "attempt_token must not be empty when entering cleanup state",
        ));
    }
    let inner = pool.inner().clone();
    let proof_owned = proof.clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        assert_state_binding_proof_tx(&tx, &proof_owned.authority).await?;
        tx.execute(
            "SELECT umbel_keyring.move_mark_cleaning($1, $2, $3)",
            &[
                &proof_owned.move_id,
                &proof_owned.receipt_token,
                &require_sealed,
            ],
        )
        .await
        .map_err(|e| map_move_fn_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Acquire the shared session-level `"umbel_keyring:cleanup-fence"` advisory lock on a dedicated
/// keyring connection AND durably transition `sealed:` -> `cleaning:` in
/// `umbel_keyring.move_reservations` under `"umbel_keyring:root"` so even if this session drops
/// mid-deletion, subsequent failover rebind still requires `move-receipt:<move_id>` (Class 3).
pub(crate) fn acquire_cleanup_fence_pg(
    pool: &PgPool,
    proof: &VerifiedReceiptReleaseProof,
    require_sealed: bool,
) -> Result<KeyringCleanupFence, StoreError> {
    let key = advisory_lock_key(AdvisoryNamespace::Migration, CLEANUP_FENCE_LOCK);
    let (k1, k2) = key;
    let conn = pool.connect_dedicated()?;
    let lock_res: Result<(), StoreError> = conn.with_client(move |client_mutex| async move {
        let client = client_mutex.lock().await;
        client
            .query_one(
                "SELECT pg_catalog.pg_advisory_lock_shared($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        Ok(())
    });
    lock_res?;
    let fence = KeyringCleanupFence {
        conn: Some(conn),
        key,
    };
    mark_cleanup_started_pg(pool, proof, require_sealed)?;
    Ok(fence)
}

/// Release a `sealed:` / `cleaning:` keyring reservation using a crate-private
/// [`VerifiedReceiptReleaseProof`] via `umbel_keyring.move_release_sealed`, atomically checking
/// `umbel_keyring.state_binding` inside the same `"umbel_keyring:root"` locked transaction
/// (Astra B2 + B5 + B6, Class B).
pub(crate) fn release_sealed_host_key_move_pg(
    pool: &PgPool,
    proof: &VerifiedReceiptReleaseProof,
) -> Result<(), StoreError> {
    validate_keyring_move_id(&proof.move_id)?;
    validate_keyring_attempt_token(&proof.receipt_token)?;
    if proof.receipt_token.is_empty() {
        return Err(StoreError::invalid(
            "releasing a sealed keyring reservation requires a non-empty receipt attempt token",
        ));
    }
    let inner = pool.inner().clone();
    let proof_owned = proof.clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        assert_state_binding_proof_tx(&tx, &proof_owned.authority).await?;
        tx.execute(
            "SELECT umbel_keyring.move_release_sealed($1, $2)",
            &[&proof_owned.move_id, &proof_owned.receipt_token],
        )
        .await
        .map_err(|e| map_move_fn_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Admin-role rebinding of `umbel_keyring.state_binding` for intentional DR failover to a new
/// authoritative content database:
/// - Acquires exclusive `"umbel_keyring:cleanup-fence"` (`pg_try_advisory_xact_lock`) so rebinding
///   NEVER races an active local cleanup interval (Astra B6).
/// - Acquires exclusive `"umbel_keyring:authority-rebind"` and `"umbel_keyring:root"`, verifies
///   `keyring_admin` identity, and checks `umbel_keyring.move_reservations`:
///   - If no active move exists: proceeds normally.
///   - If an active `open:<id>:<tok>`, `sealed:<id>:<tok>`, or `cleaning:<id>:<tok>` move exists:
///     allows failover rebind ONLY when `target_move_state` (AEAD-authenticated from the
///     destination `@state` database under `{s}:deployment-instances` EXCLUSIVE) matches that exact
///     move and attempt token, preserving `umbel_keyring.move_reservations` verbatim.
/// - Advances `fence_seq = existing.fence_seq + 1` with fresh `new_fence_nonce` and updates
///   `(state_system_identifier, state_database, state_endpoint, state_timeline_id)` so old
///   primaries and stale physical restores lose authority immediately (Astra B1).
#[allow(clippy::too_many_arguments)]
pub(crate) fn bind_state_database_admin_pg(
    keyring_admin_client: Arc<tokio::sync::Mutex<tokio_postgres::Client>>,
    keyring_admin_runtime: &Arc<PgRuntime>,
    expected_keyring: &PgKeyringIdentity,
    primary: &StatePrimaryIdentity,
    target_move_state: &VerifiedTargetMoveState,
    new_fence_nonce: &str,
    min_next_seq: u64,
) -> Result<(u64, bool), StoreError> {
    primary.validate()?;
    if new_fence_nonce.is_empty() {
        return Err(StoreError::invalid(
            "new state authority fence nonce must not be empty",
        ));
    }
    let expected = expected_keyring.clone();
    let primary_owned = primary.clone();
    let move_state = target_move_state.clone();
    let nonce = new_fence_nonce.to_owned();
    keyring_admin_runtime.block_on(async move {
        let mut client = keyring_admin_client.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (ck1, ck2) = advisory_lock_key(AdvisoryNamespace::Migration, CLEANUP_FENCE_LOCK);
        let got_cleanup_lock: bool = tx
            .query_one(
                "SELECT pg_catalog.pg_try_advisory_xact_lock($1, $2)",
                &[&ck1, &ck2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if !got_cleanup_lock {
            return Err(StoreError::Conflict {
                current: Some(
                    "store-move --state cleanup is currently active on the keyring; finish cleanup before rebinding authoritative @state database"
                        .to_owned(),
                ),
            });
        }
        // Exclude in-flight serving lease commits (`register_instance` / `heartbeat_instance`)
        // from committing on the old primary after failover rebind commits (Astra B5).
        let (rk1, rk2) = advisory_lock_key(AdvisoryNamespace::Migration, AUTHORITY_REBIND_LOCK);
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&rk1, &rk2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let Some(actual) = query_keyring_identity_tx(&tx).await? else {
            return Err(StoreError::invalid(
                "keyring_admin database is missing `naming` key; refusing to bind @state database",
            ));
        };
        if actual != expected {
            return Err(StoreError::invalid(
                "keyring_admin does not match the PgStateContext's keyring; refusing to bind @state database",
            ));
        }
        let active_move: Option<String> = tx
            .query_opt(
                "SELECT move_id FROM umbel_keyring.move_reservations \
                 WHERE id OPERATOR(pg_catalog.=) 1 FOR UPDATE",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .map(|r| r.get(0));
        let preserved_active_move = match active_move {
            None => false,
            Some(ref raw) => {
                if !move_state.matches_keyring_reservation(raw)? {
                    return Err(StoreError::Conflict {
                        current: Some(
                            "an active store-move --state reservation exists on the keyring that does not match the target @state database; finish or abort the move (or rebind to the promoted primary carrying the active move) before rebinding"
                                .to_owned(),
                        ),
                    });
                }
                true
            }
        };
        let next_seq = query_state_binding_tx(&tx)
            .await?
            .map_or(1, |b| b.fence_seq.saturating_add(1))
            .max(min_next_seq.max(1));
        let next_seq_i64 = i64::try_from(next_seq)
            .map_err(|_| StoreError::Corrupt("state binding fence_seq exceeds i64".to_owned()))?;
        let now = now_ms();
        tx.execute(
            "INSERT INTO umbel_keyring.state_binding \
             (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, \
              fence_seq, fence_nonce, bound_at) \
             VALUES (1, $1, $2, $3, $4, $5, $6, $7) \
             ON CONFLICT (id) DO UPDATE SET \
                 state_system_identifier = EXCLUDED.state_system_identifier, \
                 state_database = EXCLUDED.state_database, \
                 state_endpoint = EXCLUDED.state_endpoint, \
                 state_timeline_id = EXCLUDED.state_timeline_id, \
                 fence_seq = EXCLUDED.fence_seq, \
                 fence_nonce = EXCLUDED.fence_nonce, \
                 bound_at = EXCLUDED.bound_at",
            &[
                &primary_owned.system_identifier,
                &primary_owned.database,
                &primary_owned.endpoint,
                &primary_owned.timeline_id,
                &next_seq_i64,
                &nonce,
                &now,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.execute(
            "UPDATE umbel_keyring.state SET last_verified_at = NULL, updated_at = $1 \
             WHERE id OPERATOR(pg_catalog.=) 1",
            &[&now],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok((next_seq, preserved_active_move))
    })
}

/// Update `umbel_keyring.epoch_keys.state` to `'current'` or `'retired'`, atomically checking
/// `authority` under `"umbel_keyring:root"` shared lock inside the SAME transaction when
/// `authority` is `Some` (Astra B2 + B3).
pub(crate) fn set_epoch_state_pg(
    pool: &PgPool,
    backend_id: &str,
    schema_name: &str,
    epoch: u64,
    new_state: &'static str,
    at_ms: i64,
    authority: Option<&StateAuthorityProof>,
) -> Result<(), StoreError> {
    let inner = pool.inner().clone();
    let backend_id = backend_id.to_owned();
    let schema_name = schema_name.to_owned();
    let epoch_i64 = i64::try_from(epoch).map_err(|_| StoreError::EpochMissing { epoch })?;
    let auth_owned = authority.cloned();
    let sql = if new_state == "current" {
        "SELECT umbel_keyring.epoch_mark_current($2, $3, $4, $1)"
    } else {
        // An entry already retired keeps its timestamp; one retired now gets `$1` even if it
        // carries a stale one from an earlier retirement (#3939).
        "SELECT umbel_keyring.epoch_mark_retired($2, $3, $4, $1)"
    };
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
        if let Some(ref proof) = auth_owned {
            let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            assert_state_binding_proof_tx(&tx, proof).await?;
        }
        let updated: bool = tx
            .query_one(sql, &[&at_ms, &backend_id, &schema_name, &epoch_i64])
            .await
            .map_err(|e| super::pg_migrate_fns::map_keyring_fn_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        if !updated {
            return Err(StoreError::EpochMissing { epoch });
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use std::net::IpAddr;

    use super::{
        VerifiedTargetMoveState, canonical_endpoint_with_ip, format_fence_mismatch_error,
        parse_fence_mismatch_seqs,
    };
    use crate::connect::PgEndpoint;
    use umbel_store::StoreError;

    #[test]
    fn parse_fence_mismatch_seqs_extracts_sequences_and_ignores_other_errors() {
        let with_hint = format_fence_mismatch_error(6, 5, true);
        assert_eq!(parse_fence_mismatch_seqs(&with_hint), Some((6, 5)));
        let without_hint = format_fence_mismatch_error(4, 7, false);
        assert_eq!(parse_fence_mismatch_seqs(&without_hint), Some((4, 7)));

        let primary_mismatch = StoreError::Conflict {
            current: Some(
                "keyring is bound to authoritative @state primary `a/b@c` (timeline 1), not `d/e@f` (timeline 2)".to_owned(),
            ),
        };
        assert_eq!(parse_fence_mismatch_seqs(&primary_mismatch), None);
        assert_eq!(parse_fence_mismatch_seqs(&StoreError::Busy), None);
        assert_eq!(
            parse_fence_mismatch_seqs(&StoreError::Invalid("unbound".to_owned())),
            None
        );
    }

    #[test]
    fn canonical_endpoint_classifies_trailing_dot_and_peer_ip_loopback_and_hashes_machine_id() {
        let secret_a = "raw-secret-machine-id-alpha";
        let secret_b = "raw-secret-machine-id-beta";
        let localhost_dot = PgEndpoint::Tcp {
            host: "LocalHost.".to_owned(),
            port: 5432,
        };
        let localhost_plain = PgEndpoint::Tcp {
            host: "localhost".to_owned(),
            port: 5432,
        };
        let ep_dot_a = canonical_endpoint_with_ip(&localhost_dot, Some(secret_a), None).unwrap();
        let ep_plain_a =
            canonical_endpoint_with_ip(&localhost_plain, Some(secret_a), None).unwrap();
        let ep_dot_b = canonical_endpoint_with_ip(&localhost_dot, Some(secret_b), None).unwrap();
        assert_eq!(ep_dot_a, ep_plain_a);
        assert!(ep_dot_a.starts_with("tcp-local://"));
        assert!(ep_dot_a.ends_with("@localhost:5432"));
        assert!(
            !ep_dot_a.contains(secret_a),
            "raw machine ID must be hashed"
        );
        assert_ne!(ep_dot_a, ep_dot_b);

        // Direct DNS alias resolving to loopback (IPv4, IPv6, or IPv4-mapped IPv6 ::ffff:127.0.0.1).
        let alias = PgEndpoint::Tcp {
            host: "pg-alias.internal.".to_owned(),
            port: 5433,
        };
        let v4_lo: IpAddr = "127.0.0.1".parse().unwrap();
        let v6_lo: IpAddr = "::1".parse().unwrap();
        let v4_mapped_lo: IpAddr = "::ffff:127.0.0.1".parse().unwrap();
        let ep_alias_v4 = canonical_endpoint_with_ip(&alias, Some(secret_a), Some(v4_lo)).unwrap();
        let ep_alias_v6 = canonical_endpoint_with_ip(&alias, Some(secret_a), Some(v6_lo)).unwrap();
        let ep_alias_mapped =
            canonical_endpoint_with_ip(&alias, Some(secret_a), Some(v4_mapped_lo)).unwrap();
        let ep_alias_b = canonical_endpoint_with_ip(&alias, Some(secret_b), Some(v4_lo)).unwrap();
        assert_eq!(ep_alias_v4, ep_alias_v6);
        assert_eq!(ep_alias_v4, ep_alias_mapped);
        assert!(ep_alias_v4.starts_with("tcp-local://"));
        assert!(ep_alias_v4.ends_with("@pg-alias.internal:5433"));
        assert_ne!(ep_alias_v4, ep_alias_b);

        // Remote session pooler (Umbel's TCP peer IP is 10.0.1.5 even if pooler -> PG is loopback):
        // stays shared `tcp://` with NO host machine hash so multiple hosts share the same identity.
        let remote_pooler = PgEndpoint::Tcp {
            host: "pgbouncer.prod.internal.".to_owned(),
            port: 6432,
        };
        let remote_ip: IpAddr = "10.0.1.5".parse().unwrap();
        let ep_remote_a =
            canonical_endpoint_with_ip(&remote_pooler, Some(secret_a), Some(remote_ip)).unwrap();
        let ep_remote_b =
            canonical_endpoint_with_ip(&remote_pooler, Some(secret_b), Some(remote_ip)).unwrap();
        assert_eq!(ep_remote_a, "tcp://pgbouncer.prod.internal:6432");
        assert_eq!(ep_remote_a, ep_remote_b);
    }

    #[test]
    fn verified_target_move_state_matches_open_pending_and_sealed_reservations_strictly() {
        let empty = VerifiedTargetMoveState::default();
        assert!(!empty.matches_keyring_reservation("open:m1:tok1").unwrap());
        assert!(!empty.matches_keyring_reservation("sealed:m1:tok1").unwrap());

        let open_target = VerifiedTargetMoveState {
            open_moves: vec![(
                "m1".to_owned(),
                "tok1".to_owned(),
                Some("tok2".to_owned()),
                None,
            )],
            receipts: vec![],
        };
        for ok in [
            "open:m1:tok1",
            "open:m1:tok2",
            "sealed:m1:tok1",
            "sealed:m1:tok2",
        ] {
            assert!(open_target.matches_keyring_reservation(ok).unwrap(), "{ok}");
        }
        for bad in [
            "open:m1:tok3",
            "open:m2:tok1",
            "sealed:m1:tok3",
            "cleaning:m1:tok1",
            "cleaning:m1:tok2",
        ] {
            assert!(
                !open_target.matches_keyring_reservation(bad).unwrap(),
                "{bad}"
            );
        }

        let receipt_target = VerifiedTargetMoveState {
            open_moves: vec![],
            receipts: vec![("m1".to_owned(), "tok1".to_owned())],
        };
        for ok in ["sealed:m1:tok1", "cleaning:m1:tok1"] {
            assert!(
                receipt_target.matches_keyring_reservation(ok).unwrap(),
                "{ok}"
            );
        }
        for bad in ["open:m1:tok1", "sealed:m1:tok2", "cleaning:m1:tok2"] {
            assert!(
                !receipt_target.matches_keyring_reservation(bad).unwrap(),
                "{bad}"
            );
        }
    }
}
