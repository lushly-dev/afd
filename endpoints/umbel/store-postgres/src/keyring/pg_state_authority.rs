//! Authoritative `@state` content database binding, 3-phase physical-restore fencing, cleanup
//! lock serialization, and authority-bound epoch/move keyring operations (Astra B1–B7).

use std::fmt;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::connect::{PgEndpoint, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyservice::{KeyHandle, KeyService, KeyState, now_ms};
use crate::runtime::PgRuntime;
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::pg_long_lived::{PgKeyringIdentity, query_keyring_identity_tx};

const CLEANUP_FENCE_LOCK: &str = "umbel_keyring:cleanup-fence";
const AUTHORITY_REBIND_LOCK: &str = "umbel_keyring:authority-rebind";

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
    /// Whether an in-flight `store-move --state` reservation was preserved intact across rebind
    /// (always `false` until `store-move --state` lands in PR 3).
    pub preserved_active_move: bool,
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
        Some(b) => Err(StoreError::Conflict {
            current: Some(format!(
                "authoritative @state writer fence mismatch (keyring fence_seq={} vs content fence_seq={}); this database may be a stale physical restore or superseded by failover",
                b.fence_seq, proof.fence_seq
            )),
        }),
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
        tx.execute(
            "INSERT INTO umbel_keyring.state_binding \
             (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, \
              fence_seq, fence_nonce, bound_at) \
             VALUES (1, $1, $2, $3, $4, 1, $5, $6)",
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
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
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
    let inner = pool.inner().clone();
    let primary_owned = primary.clone();
    let cur_owned = cur_nonce.to_owned();
    let pend_owned = pending_nonce.to_owned();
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
        if bound.fence_seq == cur_seq && !cur_owned.is_empty() && bound.fence_nonce == cur_owned {
            let now = now_ms();
            tx.execute(
                "UPDATE umbel_keyring.state_binding \
                 SET fence_seq = $1, fence_nonce = $2, bound_at = $3 \
                 WHERE id OPERATOR(pg_catalog.=) 1",
                &[&next_seq_i64, &pend_owned, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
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
        Err(StoreError::Conflict {
            current: Some(format!(
                "authoritative @state writer fence mismatch (keyring fence_seq={} vs content fence_seq={cur_seq}); this database may be a stale physical restore or superseded by failover",
                bound.fence_seq
            )),
        })
    })
}

/// Verify `umbel_keyring.state_binding` inside an already-open keyring read transaction while
/// acquiring `"umbel_keyring:authority-rebind"` SHARED and `"umbel_keyring:root"` SHARED so no
/// administrative failover rebind can commit until the caller finishes and commits its transaction
/// (Astra B5).
pub(crate) async fn verify_state_authority_fence_tx(
    tx: &Transaction<'_>,
    primary: &StatePrimaryIdentity,
    cur_seq: u64,
    cur_nonce: &str,
    pending_nonce: Option<&str>,
) -> Result<StateAuthorityProof, StoreError> {
    primary.validate()?;
    let (rk1, rk2) = advisory_lock_key(AdvisoryNamespace::Migration, AUTHORITY_REBIND_LOCK);
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
        &[&rk1, &rk2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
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
    Err(StoreError::Conflict {
        current: Some(format!(
            "authoritative @state writer fence mismatch (keyring fence_seq={} vs content fence_seq={cur_seq}); this database may be a stale physical restore or superseded by failover (run `umbel store rebind --state` after intentional failover)",
            bound.fence_seq
        )),
    })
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
    primary.validate()?;
    let inner = pool.inner().clone();
    let primary_owned = primary.clone();
    let cur_owned = cur_nonce.to_owned();
    let pend_owned = pending_nonce.map(str::to_owned);
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let proof = verify_state_authority_fence_tx(
            &tx,
            &primary_owned,
            cur_seq,
            &cur_owned,
            pend_owned.as_deref(),
        )
        .await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(proof)
    })
}

/// Admin-role rebinding of `umbel_keyring.state_binding` for intentional DR failover to a new
/// authoritative content database:
/// - Acquires exclusive `"umbel_keyring:cleanup-fence"`, `"umbel_keyring:authority-rebind"`, and
///   `"umbel_keyring:root"`, verifying `keyring_admin` identity.
/// - Advances `fence_seq = existing.fence_seq + 1` with fresh `new_fence_nonce` and updates
///   `(state_system_identifier, state_database, state_endpoint, state_timeline_id)` so old
///   primaries and stale physical restores lose authority immediately (Astra B1).
#[allow(clippy::too_many_arguments)]
pub(crate) fn bind_state_database_admin_pg(
    keyring_admin_client: Arc<tokio::sync::Mutex<tokio_postgres::Client>>,
    keyring_admin_runtime: &Arc<PgRuntime>,
    expected_keyring: &PgKeyringIdentity,
    primary: &StatePrimaryIdentity,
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
                    "another administrative cleanup fence is active on the keyring; retry rebinding after it finishes"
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
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok((next_seq, false))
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
    authority: Option<&StateAuthorityProof>,
) -> Result<(), StoreError> {
    let inner = pool.inner().clone();
    let backend_id = backend_id.to_owned();
    let schema_name = schema_name.to_owned();
    let epoch_i64 = i64::try_from(epoch).map_err(|_| StoreError::EpochMissing { epoch })?;
    let auth_owned = authority.cloned();
    let sql = if new_state == "current" {
        "UPDATE umbel_keyring.epoch_keys \
         SET state = 'current', switched_at = COALESCE(switched_at, $1) \
         WHERE backend_id OPERATOR(pg_catalog.=) $2 \
           AND schema_name OPERATOR(pg_catalog.=) $3 \
           AND epoch OPERATOR(pg_catalog.=) $4"
    } else {
        "UPDATE umbel_keyring.epoch_keys \
         SET state = 'retired', retired_at = COALESCE(retired_at, $1) \
         WHERE backend_id OPERATOR(pg_catalog.=) $2 \
           AND schema_name OPERATOR(pg_catalog.=) $3 \
           AND epoch OPERATOR(pg_catalog.=) $4"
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
        let now = now_ms();
        let updated = tx
            .execute(sql, &[&now, &backend_id, &schema_name, &epoch_i64])
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        if updated == 0 {
            return Err(StoreError::EpochMissing { epoch });
        }
        Ok(())
    })
}

/// Delete an epoch key from `umbel_keyring.epoch_keys` and schedule/destroy its period key if no
/// remaining epochs reference that period. When `authority` is `Some` (production `@state`),
/// acquires `"umbel_keyring:root"` shared lock BEFORE the period lock and verifies
/// `umbel_keyring.state_binding` inside the SAME transaction so an administrative rebind can
/// never race epoch destruction (Astra B3).
pub(crate) fn destroy_epoch_key_pg(
    pool: &PgPool,
    key_service: &Arc<dyn KeyService>,
    verify_destructible: impl FnOnce(&KeyHandle) -> Result<(), StoreError>,
    backend_id: &str,
    schema_name: &str,
    epoch: u64,
    authority: Option<&StateAuthorityProof>,
) -> Result<u64, StoreError> {
    let inner = pool.inner().clone();
    let ks = Arc::clone(key_service);
    let backend_id = backend_id.to_owned();
    let schema_name = schema_name.to_owned();
    let epoch_i64 = i64::try_from(epoch).map_err(|_| StoreError::EpochMissing { epoch })?;
    let auth_owned = authority.cloned();

    let (new_gen, destroy_period) = pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
        if let Some(ref proof) = auth_owned {
            let (rk1, rk2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                &[&rk1, &rk2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            assert_state_binding_proof_tx(&tx, proof).await?;
        }
        let lock_scope = format!("umbel_keyring:period:{backend_id}");
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::RotationLease, &lock_scope);
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        let row = tx
            .query_opt(
                "DELETE FROM umbel_keyring.epoch_keys \
                 WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                   AND schema_name OPERATOR(pg_catalog.=) $2 \
                   AND epoch OPERATOR(pg_catalog.=) $3 \
                 RETURNING period_id",
                &[&backend_id, &schema_name, &epoch_i64],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .ok_or(StoreError::EpochMissing { epoch })?;
        let period_i64: i64 = row.get(0);

        let now = now_ms();
        let gen_row = tx
            .query_one(
                "UPDATE umbel_keyring.state \
                 SET generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $1 \
                 WHERE id OPERATOR(pg_catalog.=) 1 \
                 RETURNING generation",
                &[&now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let gen_i64: i64 = gen_row.get(0);
        let new_gen = u64::try_from(gen_i64)
            .map_err(|_| StoreError::Corrupt("negative keyring generation".to_owned()))?;

        let remaining: i64 = tx
            .query_one(
                "SELECT pg_catalog.count(*) FROM umbel_keyring.epoch_keys \
                 WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                   AND period_id OPERATOR(pg_catalog.=) $2",
                &[&backend_id, &period_i64],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);

        let destroy_period = if remaining == 0 {
            let p_row = tx
                .query_opt(
                    "UPDATE umbel_keyring.period_keys \
                     SET state = 'destroying' \
                     WHERE backend_id OPERATOR(pg_catalog.=) $1 \
                       AND period_id OPERATOR(pg_catalog.=) $2 \
                       AND state OPERATOR(pg_catalog.=) 'active' \
                     RETURNING key_handle",
                    &[&backend_id, &period_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            match p_row {
                Some(r) => {
                    let h: String = r.get(0);
                    Some((
                        backend_id.clone(),
                        period_i64,
                        KeyHandle::parse(h).map_err(|e| e.to_store_error())?,
                    ))
                }
                None => None,
            }
        } else {
            None
        };

        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok((new_gen, destroy_period))
    })?;

    if let Some((b_id, period_i64, handle)) = destroy_period {
        verify_destructible(&handle)?;
        let outcome = ks.destroy(&handle).map_err(|e| e.to_store_error())?;
        if outcome.state == KeyState::Destroyed {
            let inner2 = pool.inner().clone();
            pool.runtime().block_on(async move {
                let mut client = inner2.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_write_tx(&mut client, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_keyring.period_keys \
                     SET state = 'destroyed', destroyed_at = $1 \
                     WHERE backend_id OPERATOR(pg_catalog.=) $2 \
                       AND period_id OPERATOR(pg_catalog.=) $3",
                    &[&outcome.destroyed_at_ms, &b_id, &period_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(())
            })?;
        }
    }
    Ok(new_gen)
}

#[cfg(test)]
mod tests {
    use std::net::IpAddr;

    use super::canonical_endpoint_with_ip;
    use crate::connect::PgEndpoint;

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
}
