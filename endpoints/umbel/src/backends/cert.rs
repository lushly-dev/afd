//! Backend certification verification, `store-certify`, and the `store certify --child` writer
//! process (phase 6 specification, sections 2.4 and 4.11; D134, D141, D235).

use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use umbel_store::conformance::{
    BeginEpoch, CarryKeys, Certification, CertificationScope, Damage, ENV_WRITER, Hooks, LaneOpen,
    SUITE_VERSION, SealedRow, SealedUnder, SeededFault, StateStores, Stores as ConformanceStores,
    Suite, is_state_child, run_child, run_state_child, run_suite, suite_projection,
};
use umbel_store::lane::LaneLimits;
use umbel_store::state::{Projection, StateError};
use umbel_store::{
    BackendDescriptor, BackendKind, DocumentStore, ServerInfo, StoreError, canonical_json,
};
use umbel_store_postgres::{
    ATTEST_KEY, CRATE_NAME, CRATE_VERSION, Keyring, KeyringKind, NAMING_KEY, PgAdminConnection,
    PgDocumentStore, PgGraphStore, PgIndex, PgMemoryStore, PgPool, PgSpaceAdmin, PgSpaceContext,
    PgStateContext, PgStateStores, SCHEMA_VERSION, STATE_SPACE_NAME, SchemaName, ScratchFault,
    StoredCertification, carry_memory_keys_between_schemas, certify_keyring_fingerprint,
    check_schema_version, check_server_support, cleanup_certify_long_lived_keys,
    cleanup_scratch_space_meta, delete_certify_scratch, drop_space_schema,
    enable_certify_crash_points, encode_hex, ensure_certify_scratch_table, fill_random,
    has_certify_long_lived_keys, list_certify_scratch, load_certification, migrate_space,
    migrate_state, query_row_epoch_for_certify, record_certification, record_certify_scratch,
    seed_scratch_fault, space_schema_exists, today_utc, try_acquire_certify_lock,
    verify_attest_mac,
};

use super::postgres::{
    admin_connect_config, check_separation_preserving_source, connect_backend_admin,
    connect_backend_runtime, find_backend, map_keyring_unavailable, open_keyring,
};
use crate::workspace::{FoundBy, KeyringConfig, Located, Overrides, Workspace};

const CERTIFY_SPACE_FILE: &str = "certify-space.json";
const CERTIFY_STATE_FILE: &str = "certify-state.json";

/// Verified certification metadata returned on successful verification.
#[derive(Debug, Clone)]
pub(crate) struct VerifiedCertification {
    pub(crate) scope: CertificationScope,
    pub(crate) at: String,
    pub(crate) suite_version: u32,
    pub(crate) groups: u32,
    pub(crate) cases: u32,
}

/// Why [`verify_backend_certification`] rejected a backend.
#[derive(Debug)]
pub(crate) enum CertFailure {
    /// Missing report, failed outcome, mismatched version/server/systemId, or under-scoped
    /// (`Space` report where `Full` is required).
    Uncertified { reason: String },
    /// Stored report `mac` failed verification or disagreed with the table's `mac` column.
    Tampered { reason: String },
    /// Keyring or key service cannot be reached (`KEYRING_UNAVAILABLE`, retryable).
    KeyringUnavailable { reason: String },
    /// Underlying database or keyring error.
    Store(StoreError),
}

/// Verify the stored `umbel_meta.certifications` row for `pool` against `keyring`'s `attest` key,
/// live `server`, and `required_scope` (`Space` for space stores; `Full` for `deployment.state`).
///
/// Always checks the report's `mac` (and its equality with the `mac` column) **first**, so any
/// tampered row fails closed as [`CertFailure::Tampered`] (`STORE_CORRUPT`) rather than quietly
/// looking uncertified.
pub(crate) fn verify_backend_certification(
    pool: &PgPool,
    keyring: &Keyring,
    server: &ServerInfo,
    required_scope: CertificationScope,
) -> Result<VerifiedCertification, CertFailure> {
    verify_backend_certification_memoized(pool, keyring, server, required_scope, None, None)
}

pub(crate) fn verify_backend_certification_memoized(
    pool: &PgPool,
    keyring: &Keyring,
    server: &ServerInfo,
    required_scope: CertificationScope,
    memo: Option<&super::preflight::VerifiedCertMemo>,
    preloaded_attest: Option<&mut super::preflight::LiveAttestSlot>,
) -> Result<VerifiedCertification, CertFailure> {
    let stored = load_certification(
        pool,
        CRATE_NAME,
        CRATE_VERSION,
        SCHEMA_VERSION,
        &server.product,
        server.major,
        SUITE_VERSION,
    )
    .map_err(CertFailure::Store)?;

    let Some(row) = stored else {
        return Err(CertFailure::Uncertified {
            reason: format!(
                "no certification report for {CRATE_NAME} {CRATE_VERSION} (schema {SCHEMA_VERSION}, {} {}, suite {SUITE_VERSION})",
                server.product, server.major
            ),
        });
    };

    // Lazily load `attest` directly from the durable backend at most ONCE per preflight round
    // (or once for standalone calls) so out-of-band deletion or replacement takes effect
    // immediately even without a keyring generation bump. On key-load failure, check `report_json`
    // shape first to preserve `Tampered` precedence over key-load errors.
    let loaded_attest;
    let attest_res: Result<&[u8; 32], StoreError> = match preloaded_attest {
        Some(slot) => {
            let entry = slot.get_or_insert_with(|| keyring.load_long_lived_key_live(ATTEST_KEY));
            match entry {
                Ok(k) => Ok(&**k),
                Err(err) => Err(err.clone()),
            }
        }
        None => {
            loaded_attest = keyring.load_long_lived_key_live(ATTEST_KEY);
            match &loaded_attest {
                Ok(k) => Ok(&**k),
                Err(err) => Err(err.clone()),
            }
        }
    };
    let attest_key = match attest_res {
        Ok(k) => k,
        Err(err) => {
            let report: Value =
                serde_json::from_slice(&row.report_json).map_err(|_| CertFailure::Tampered {
                    reason: "stored certification report_json is not valid JSON".to_owned(),
                })?;
            if !report.is_object() {
                return Err(CertFailure::Tampered {
                    reason: "stored certification report_json is not a JSON object".to_owned(),
                });
            }
            return Err(match err {
                StoreError::Unavailable { .. } => CertFailure::KeyringUnavailable {
                    reason: err.to_string(),
                },
                other => CertFailure::Store(other),
            });
        }
    };

    let memo_digest = memo.map(|m| {
        (
            m,
            super::preflight::certification_digest(&row, server, required_scope, attest_key),
        )
    });
    if let Some((m, ref digest)) = memo_digest
        && let Some(cached) = m.get(digest)
    {
        return Ok(cached);
    }

    let report: Value =
        serde_json::from_slice(&row.report_json).map_err(|_| CertFailure::Tampered {
            reason: "stored certification report_json is not valid JSON".to_owned(),
        })?;
    let Some(obj) = report.as_object() else {
        return Err(CertFailure::Tampered {
            reason: "stored certification report_json is not a JSON object".to_owned(),
        });
    };

    // 1. Verify MAC integrity BEFORE checking outcome or scope so tampering is always `STORE_CORRUPT`.
    let report_mac = decode_report_mac(obj).ok_or_else(|| CertFailure::Tampered {
        reason: "stored certification report has a missing or malformed mac field".to_owned(),
    })?;
    if row.mac.len() != 32 || row.mac.as_slice() != report_mac.as_slice() {
        return Err(CertFailure::Tampered {
            reason: "umbel_meta.certifications.mac column does not match report_json mac"
                .to_owned(),
        });
    }
    let mut unsigned = obj.clone();
    unsigned.remove("mac");
    let canonical = canonical_json(&Value::Object(unsigned));
    if verify_attest_mac(attest_key, canonical.as_bytes(), &report_mac).is_err() {
        return Err(CertFailure::Tampered {
            reason: "certification report MAC does not verify under the keyring attest key"
                .to_owned(),
        });
    }

    // 2. Verify every plain database column agrees with the MAC-verified JSON payload so
    //    tampering any row column (e.g., rewriting `server_major` or `outcome` to impersonate the
    //    live server) fails closed as `STORE_CORRUPT`.
    let signed_backend = obj.get("backend").and_then(Value::as_object);
    let signed_server = obj.get("server").and_then(Value::as_object);
    let signed_suite = obj.get("suite").and_then(Value::as_object);
    let expected_at = umbel_store::memory::format_instant(row.recorded_at);
    let columns_match = signed_backend.is_some_and(|b| {
        b.get("crate").and_then(Value::as_str) == Some(row.crate_name.as_str())
            && b.get("crateVersion").and_then(Value::as_str) == Some(row.crate_version.as_str())
            && b.get("schema").and_then(Value::as_u64) == Some(u64::from(row.schema_version))
    }) && signed_server.is_some_and(|s| {
        s.get("product").and_then(Value::as_str) == Some(row.server_product.as_str())
            && s.get("major").and_then(Value::as_u64) == Some(u64::from(row.server_major))
            && s.get("systemIdentifier").and_then(Value::as_str)
                == Some(row.system_identifier.as_str())
    }) && signed_suite.is_some_and(|s| {
        s.get("suiteVersion").and_then(Value::as_u64) == Some(u64::from(row.suite_version))
    }) && obj.get("outcome").and_then(Value::as_str)
        == Some(row.outcome.as_str())
        && obj.get("at").and_then(Value::as_str) == Some(expected_at.as_str());
    if !columns_match {
        return Err(CertFailure::Tampered {
            reason: "umbel_meta.certifications plain columns disagree with signed report_json"
                .to_owned(),
        });
    }

    // 3. Verify the signed report's backend and live server identity match this binary and cluster.
    let backend_ok = signed_backend.is_some_and(|b| {
        b.get("kind").and_then(Value::as_str) == Some("postgres")
            && b.get("crate").and_then(Value::as_str) == Some(CRATE_NAME)
            && b.get("crateVersion").and_then(Value::as_str) == Some(CRATE_VERSION)
            && b.get("schema").and_then(Value::as_u64) == Some(u64::from(SCHEMA_VERSION))
    });
    if !backend_ok {
        return Err(CertFailure::Uncertified {
            reason: "certification report backend identity does not match this binary".to_owned(),
        });
    }

    let server_ok = signed_server.is_some_and(|s| {
        s.get("product").and_then(Value::as_str) == Some(server.product.as_str())
            && s.get("major").and_then(Value::as_u64) == Some(u64::from(server.major))
            && s.get("systemIdentifier").and_then(Value::as_str)
                == Some(server.system_identifier.as_str())
    });
    if !server_ok {
        return Err(CertFailure::Uncertified {
            reason: format!(
                "certification report server identity does not match live cluster `{}` ({} {})",
                server.system_identifier, server.product, server.major
            ),
        });
    }

    if row.outcome != "passed" {
        return Err(CertFailure::Uncertified {
            reason: format!("stored certification outcome is `{}`", row.outcome),
        });
    }

    // 3. Enforce required scope (`Space` never satisfies `Full`, D235).
    if !Certification::verify_signed_for_scope(&report, attest_key, required_scope) {
        if required_scope == CertificationScope::Full
            && Certification::verify_signed_for_scope(
                &report,
                attest_key,
                CertificationScope::Space,
            )
        {
            return Err(CertFailure::Uncertified {
                reason: "backend is certified for space scope only; host state (deployment.state) requires full-scope certification".to_owned(),
            });
        }
        return Err(CertFailure::Uncertified {
            reason: "stored certification report does not satisfy current suite version or scope"
                .to_owned(),
        });
    }

    let scope = match obj.get("scope").and_then(Value::as_str) {
        Some("full") => CertificationScope::Full,
        _ => CertificationScope::Space,
    };
    let at = obj
        .get("at")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let suite = obj.get("suite").and_then(Value::as_object);
    let suite_version = suite
        .and_then(|s| s.get("suiteVersion").and_then(Value::as_u64))
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(SUITE_VERSION);
    let groups = suite
        .and_then(|s| s.get("groups").and_then(Value::as_u64))
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(0);
    let cases = suite
        .and_then(|s| s.get("cases").and_then(Value::as_u64))
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(0);

    let verified = VerifiedCertification {
        scope,
        at,
        suite_version,
        groups,
        cases,
    };
    if let Some((m, digest)) = memo_digest {
        m.insert(digest, verified.clone());
    }
    Ok(verified)
}

fn decode_report_mac(obj: &serde_json::Map<String, Value>) -> Option<[u8; 32]> {
    let hex = obj
        .get("mac")
        .and_then(Value::as_str)?
        .strip_prefix("hmac-sha256:")?;
    decode_hex_32(hex)
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64
        || !hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let mut out = [0u8; 32];
    let (pairs, rem) = hex.as_bytes().as_chunks::<2>();
    if !rem.is_empty() {
        return None;
    }
    for (idx, chunk) in pairs.iter().enumerate() {
        let pair = std::str::from_utf8(chunk).ok()?;
        out[idx] = u8::from_str_radix(pair, 16).ok()?;
    }
    Some(out)
}

/// Secret-free descriptor written to each ephemeral conformance scratch directory (`mode 0600`).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct CertifySpaceDescriptor {
    workspace: PathBuf,
    backend_id: String,
    space_id: String,
    schema_name: String,
}

struct ActiveCertifySession {
    workspace_root: PathBuf,
    backend_id: String,
    keyring_fingerprint: String,
    runtime_pool: PgPool,
    keyring: Arc<Keyring>,
    rotate_hours: u64,
    prod_state_schema: Option<SchemaName>,
    admin: Option<PgAdminConnection>,
    keyring_admin: Option<PgAdminConnection>,
    /// Ephemeral scratch schemas tracked as `(schema_name, is_state, origin_backend_ids)`.
    created_schemas: Mutex<Vec<(SchemaName, bool, Vec<String>)>>,
}

static ACTIVE_SESSION: Mutex<Option<Arc<ActiveCertifySession>>> = Mutex::new(None);

struct SessionGuard {
    session: Arc<ActiveCertifySession>,
}

impl ActiveCertifySession {
    /// Durably record `schema` in `umbel_meta.certify_scratch` and in the active session BEFORE
    /// creating the schema so both unwinding drops and hard-stopped (`SIGKILL`) recoveries clean
    /// up every scratch schema, its `umbel_meta` rows, its epoch keys, and its `certify:<ns>:*`
    /// long-lived keyring keys.
    fn register_scratch_schema(
        &self,
        admin: &PgAdminConnection,
        schema: &SchemaName,
        is_state: bool,
    ) -> Result<(), StoreError> {
        if self.prod_state_schema.as_ref() == Some(schema) {
            return Err(StoreError::Invalid(
                "scratch certification schema collided with production @state schema".to_owned(),
            ));
        }
        record_certify_scratch(
            admin,
            schema,
            is_state,
            &self.backend_id,
            &self.keyring_fingerprint,
        )?;
        if let Ok(mut list) = self.created_schemas.lock() {
            list.push((schema.clone(), is_state, vec![self.backend_id.clone()]));
        }
        Ok(())
    }

    /// Clean up every ephemeral scratch schema, its `umbel_meta` rows, every scratch epoch key,
    /// and (for `@state` scratch schemas) every `certify:<schema>:*` long-lived keyring key,
    /// deleting its `umbel_meta.certify_scratch` row ONLY after every cleanup step for that schema
    /// succeeds. Returns an error if any step fails so `store-certify` never publishes a passing
    /// certification while scratch state remains.
    fn cleanup_scratch(&self) -> Result<(), StoreError> {
        let Some(admin) = &self.admin else {
            return Ok(());
        };
        let schemas: Vec<(SchemaName, bool, Vec<String>)> = {
            let mut guard = self
                .created_schemas
                .lock()
                .map_err(|_| StoreError::Io("certify scratch schema lock poisoned".to_owned()))?;
            std::mem::take(&mut *guard)
        };
        let mut remaining = Vec::new();
        let mut errors = Vec::new();
        let mut keyring_unavailable = false;
        let mut store_unavailable = false;
        for (schema, is_state, origin_backend_ids) in schemas {
            if self.prod_state_schema.as_ref() == Some(&schema) {
                errors.push(format!(
                    "refusing to drop production @state schema {}",
                    schema.as_str()
                ));
                continue;
            }
            let mut schema_failed = false;
            for origin_backend_id in &origin_backend_ids {
                if let Err(err) = self
                    .keyring
                    .cleanup_scratch_schema_epochs(origin_backend_id, schema.as_str())
                {
                    if matches!(err, StoreError::Unavailable { .. }) {
                        keyring_unavailable = true;
                    }
                    errors.push(format!(
                        "cleanup scratch epochs for {} (backend {}): {err}",
                        schema.as_str(),
                        origin_backend_id
                    ));
                    schema_failed = true;
                }
            }
            if let Err(err) = cleanup_scratch_space_meta(&self.runtime_pool, &schema) {
                if matches!(err, StoreError::Unavailable { .. }) {
                    store_unavailable = true;
                }
                errors.push(format!(
                    "cleanup umbel_meta rows for {}: {err}",
                    schema.as_str()
                ));
                schema_failed = true;
            }
            if let Err(err) = drop_space_schema(admin, &schema) {
                if matches!(err, StoreError::Unavailable { .. }) {
                    store_unavailable = true;
                }
                errors.push(format!("drop scratch schema {}: {err}", schema.as_str()));
                schema_failed = true;
            }
            if is_state {
                let cleanup_res = match self.keyring.kind() {
                    KeyringKind::Postgres => match &self.keyring_admin {
                        Some(kr_admin) => {
                            cleanup_certify_long_lived_keys(kr_admin, schema.as_str())
                        }
                        None => Err(StoreError::invalid(
                            "missing PostgreSQL keyring admin connection to clean up scratch certify long-lived keys",
                        )),
                    },
                    KeyringKind::Files => self
                        .keyring
                        .cleanup_certify_long_lived_keys(schema.as_str()),
                };
                if let Err(err) = cleanup_res {
                    if matches!(err, StoreError::Unavailable { .. }) {
                        keyring_unavailable = true;
                    }
                    errors.push(format!(
                        "cleanup certify long-lived keys for {}: {err}",
                        schema.as_str()
                    ));
                    schema_failed = true;
                }
            }
            if !schema_failed && let Err(err) = delete_certify_scratch(admin, &schema) {
                if matches!(err, StoreError::Unavailable { .. }) {
                    store_unavailable = true;
                }
                errors.push(format!(
                    "delete umbel_meta.certify_scratch row for {}: {err}",
                    schema.as_str()
                ));
                schema_failed = true;
            }
            if schema_failed {
                remaining.push((schema, is_state, origin_backend_ids));
            }
        }
        if !remaining.is_empty()
            && let Ok(mut guard) = self.created_schemas.lock()
        {
            guard.extend(remaining);
        }
        if errors.is_empty() {
            Ok(())
        } else if keyring_unavailable {
            Err(StoreError::Invalid(format!(
                "{}: scratch certification cleanup failed: {}",
                crate::store::codes::KEYRING_UNAVAILABLE,
                errors.join("; ")
            )))
        } else if store_unavailable {
            Err(StoreError::Invalid(format!(
                "{}: scratch certification cleanup failed: {}",
                crate::store::codes::STORE_UNAVAILABLE,
                errors.join("; ")
            )))
        } else {
            Err(StoreError::Io(format!(
                "scratch certification cleanup failed: {}",
                errors.join("; ")
            )))
        }
    }
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = ACTIVE_SESSION.lock() {
            *slot = None;
        }
        // Best-effort unwinding fallback when `certify_backend` exits early or panics.
        let _ = self.session.cleanup_scratch();
    }
}

fn active_session() -> Result<Arc<ActiveCertifySession>, StoreError> {
    ACTIVE_SESSION
        .lock()
        .map_err(|_| StoreError::Io("certify session lock poisoned".to_owned()))?
        .clone()
        .ok_or_else(|| StoreError::Invalid("no active store-certify session".to_owned()))
}

fn read_descriptor_file(dir: &Path, file: &str) -> Result<CertifySpaceDescriptor, StoreError> {
    let raw = fs::read(dir.join(file)).map_err(|e| StoreError::Io(format!("read {file}: {e}")))?;
    serde_json::from_slice(&raw).map_err(|e| StoreError::Corrupt(format!("parse {file}: {e}")))
}

fn read_space_descriptor(dir: &Path) -> Result<CertifySpaceDescriptor, StoreError> {
    read_descriptor_file(dir, CERTIFY_SPACE_FILE)
}

fn read_state_descriptor(dir: &Path) -> Result<CertifySpaceDescriptor, StoreError> {
    read_descriptor_file(dir, CERTIFY_STATE_FILE)
}

fn write_descriptor_file(
    dir: &Path,
    file: &str,
    desc: &CertifySpaceDescriptor,
) -> Result<(), StoreError> {
    let bytes =
        serde_json::to_vec(desc).map_err(|e| StoreError::Io(format!("serialize {file}: {e}")))?;
    let path = dir.join(file);
    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&path)
        .map_err(|e| StoreError::Io(format!("write {}: {e}", path.display())))?;
    file.write_all(&bytes)
        .map_err(|e| StoreError::Io(format!("write {}: {e}", path.display())))?;
    Ok(())
}

fn write_space_descriptor(dir: &Path, desc: &CertifySpaceDescriptor) -> Result<(), StoreError> {
    write_descriptor_file(dir, CERTIFY_SPACE_FILE, desc)
}

fn write_state_descriptor(dir: &Path, desc: &CertifySpaceDescriptor) -> Result<(), StoreError> {
    write_descriptor_file(dir, CERTIFY_STATE_FILE, desc)
}

fn state_context_from_descriptor(
    desc: &CertifySpaceDescriptor,
) -> Result<PgStateContext, StoreError> {
    let session = active_session()?;
    let schema = SchemaName::parse(&desc.schema_name)?;
    PgStateContext::new(
        session.runtime_pool.clone(),
        Arc::clone(&session.keyring),
        desc.backend_id.clone(),
        schema.clone(),
        session.rotate_hours,
    )
    .for_scratch_certify(schema.as_str())
}

fn build_state_stores_from_dir(
    dir: &Path,
    projection: Arc<dyn Projection>,
) -> Result<StateStores, StateError> {
    let desc = read_state_descriptor(dir).map_err(StateError::from)?;
    let ctx = state_context_from_descriptor(&desc).map_err(StateError::from)?;
    let pg = PgStateStores::new(ctx, projection);
    Ok(StateStores {
        nonces: pg.nonces,
        limits: pg.limits,
        person: pg.person,
        events: pg.events,
        cursors: pg.cursors,
        tasks: pg.tasks,
        usage: pg.usage,
        keys: pg.keys,
    })
}

fn context_from_descriptor(desc: &CertifySpaceDescriptor) -> Result<PgSpaceContext, StoreError> {
    let session = active_session()?;
    let schema = SchemaName::parse(&desc.schema_name)?;
    Ok(PgSpaceContext::new(
        session.runtime_pool.clone(),
        Arc::clone(&session.keyring),
        desc.backend_id.clone(),
        desc.space_id.clone(),
        schema,
        session.rotate_hours,
    ))
}

fn certify_carry_keys(source: &Path, target: &Path, _space: &str) -> Result<(), StoreError> {
    let src_ctx = context_from_descriptor(&read_space_descriptor(source)?)?;
    let dst_ctx = context_from_descriptor(&read_space_descriptor(target)?)?;
    carry_memory_keys_between_schemas(&src_ctx, &dst_ctx)
}

fn certify_damage(dir: &Path, _space: &str, fault: SeededFault) -> Result<(), StoreError> {
    let desc = read_space_descriptor(dir)?;
    let session = active_session()?;
    let schema = SchemaName::parse(&desc.schema_name)?;
    let pg_fault = match fault {
        SeededFault::DamagedRow => ScratchFault::DamagedRow,
        SeededFault::MirrorDisagrees => ScratchFault::MirrorDisagrees,
        SeededFault::RevisionGap => ScratchFault::RevisionGap,
        SeededFault::AppliedPastHead => ScratchFault::AppliedPastHead,
    };
    seed_scratch_fault(&session.runtime_pool, &schema, pg_fault)
}

fn certify_begin_epoch(dir: &Path, _space: &str) -> Result<(), StoreError> {
    let ctx = context_from_descriptor(&read_space_descriptor(dir)?)?;
    let _ = ctx.key_admin().begin_epoch_now()?;
    Ok(())
}

fn certify_sealed_under(dir: &Path, _space: &str, row: SealedRow<'_>) -> Result<u64, StoreError> {
    let ctx = context_from_descriptor(&read_space_descriptor(dir)?)?;
    match row {
        SealedRow::Document(id) => query_row_epoch_for_certify(&ctx, false, id),
        SealedRow::Memory(id) => query_row_epoch_for_certify(&ctx, true, id),
    }
}

fn certify_lane_open(
    dir: &Path,
    _space: &str,
    limits: LaneLimits,
) -> Result<Arc<dyn DocumentStore>, StoreError> {
    let ctx = context_from_descriptor(&read_space_descriptor(dir)?)?;
    Ok(Arc::new(PgDocumentStore::new(ctx).with_lane_limits(limits)))
}

fn build_stores_from_dir(dir: &Path) -> Result<ConformanceStores, StoreError> {
    let desc = read_space_descriptor(dir)?;
    let cache_root = dir.join("index-cache");
    let ctx = context_from_descriptor(&desc)?.with_index_cache_root(&cache_root);
    PgSpaceAdmin::new(ctx.clone()).open_and_roll_forward()?;
    let index = Arc::new(PgIndex::open(
        ctx.clone(),
        &cache_root,
        Duration::from_secs(5),
    )?);
    let admin = Arc::new(PgSpaceAdmin::new(ctx.clone()).with_index(Arc::clone(&index)));
    let documents = Arc::new(PgDocumentStore::new(ctx.clone()));
    let graph = Arc::new(PgGraphStore::new(ctx.clone()));
    let memory = Arc::new(PgMemoryStore::new(ctx));

    let carry: CarryKeys = certify_carry_keys;
    let damage: Damage = certify_damage;
    let begin: BeginEpoch = certify_begin_epoch;
    let sealed: SealedUnder = certify_sealed_under;
    let lane_open: LaneOpen = certify_lane_open;

    Ok(ConformanceStores {
        documents,
        graph,
        index: Some(index),
        memory: Some(memory),
        memory_restore: None,
        lane: Some(lane_open),
        admin: Some(admin),
        hooks: Hooks {
            carry_keys: Some(carry),
            damage: Some(damage),
            begin_epoch: Some(begin),
            sealed_under: Some(sealed),
        },
    })
}

fn spawn_certify_child(dir: &Path) -> Command {
    let exe = {
        #[cfg(feature = "testkit")]
        {
            std::env::var_os("UMBEL_TEST_CERTIFY_BIN")
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    std::env::current_exe().unwrap_or_else(|_| PathBuf::from("umbel"))
                })
        }
        #[cfg(not(feature = "testkit"))]
        {
            std::env::current_exe().unwrap_or_else(|_| PathBuf::from("umbel"))
        }
    };
    let workspace = active_session()
        .map(|s| s.workspace_root.clone())
        .unwrap_or_else(|_| PathBuf::from("."));
    let mut cmd = Command::new(exe);
    cmd.arg("--workspace")
        .arg(workspace)
        .args(["store", "certify", "--child"])
        .env(ENV_WRITER, dir);
    cmd
}

/// Entry point for `umbel [--workspace <dir>] store certify --child`: runs conformance suite v5's
/// writer child protocol (`run_child` or `run_state_child`) against the scratch space or `@state`
/// schema named in `UMBEL_CONFORMANCE_WRITER`, emitting only the suite's line protocol on stdout.
#[cfg_attr(not(feature = "cli"), allow(dead_code))]
pub(crate) fn run_certify_child(workspace_flag: Option<&Path>) -> Result<(), StoreError> {
    let dir_os = std::env::var_os(ENV_WRITER).ok_or_else(|| {
        StoreError::Invalid(format!(
            "`store certify --child` requires {ENV_WRITER} set by `store-certify`"
        ))
    })?;
    let dir = PathBuf::from(dir_os);
    let state_child = is_state_child();
    let desc = if state_child {
        read_state_descriptor(&dir)?
    } else {
        read_space_descriptor(&dir)?
    };
    let ws_root = workspace_flag.unwrap_or(&desc.workspace);
    let root = std::path::absolute(ws_root).unwrap_or_else(|_| ws_root.to_path_buf());
    let workspace = Workspace::open_located_without_state_init(
        &Located {
            root,
            found_by: FoundBy::Flag,
        },
        &Overrides::default(),
    )
    .map_err(|e| StoreError::Invalid(e.message().to_owned()))?;
    let config = workspace.config();
    let backend = find_backend(config, &desc.backend_id)?;
    let runtime_pool = connect_backend_runtime(config, workspace.root(), backend)?;
    let opened_kr =
        open_keyring(config, workspace.root(), false).map_err(map_keyring_unavailable)?;
    if let Some(kr_pool) = &opened_kr.pg_pool {
        check_separation_preserving_source(&runtime_pool, kr_pool)?;
    }

    // Only the `--child` writer process enables crash points (never `serve` or other commands).
    enable_certify_crash_points();

    let session = Arc::new(ActiveCertifySession {
        workspace_root: workspace.root().to_path_buf(),
        backend_id: backend.id.clone(),
        keyring_fingerprint: String::new(),
        runtime_pool,
        keyring: opened_kr.keyring,
        rotate_hours: backend.rotate_hours,
        prod_state_schema: None,
        admin: None,
        keyring_admin: None,
        created_schemas: Mutex::new(Vec::new()),
    });
    {
        let mut slot = ACTIVE_SESSION
            .lock()
            .map_err(|_| StoreError::Io("certify session lock poisoned".to_owned()))?;
        *slot = Some(Arc::clone(&session));
    }
    let _guard = SessionGuard { session };

    if state_child {
        let stores = build_state_stores_from_dir(&dir, suite_projection())
            .map_err(|e| StoreError::Io(e.to_string()))?;
        return run_state_child(&stores).map_err(StoreError::Io);
    }

    let stores = build_stores_from_dir(&dir)?;
    run_child(&stores).map_err(StoreError::Io)
}

/// Outcome returned by [`certify_backend`] (`store-certify`).
pub(crate) struct CertifyOutcome {
    pub(crate) passed: bool,
    pub(crate) data: Value,
    pub(crate) failure_summary: Option<String>,
}

/// Run conformance suite v5 (`run_suite`, all 38 groups: 30 space + 8 `state_*`) under the
/// **runtime role** against ephemeral scratch schemas on `backend_id`, sign the
/// `certification.v1.json` report (`scope = "full"`) under the keyring's `attest` key, store it
/// in `umbel_meta.certifications`, and clean up every scratch schema, scratch epoch key, and
/// scratch certify long-lived key.
pub(crate) fn certify_backend(
    workspace: &Workspace,
    backend_id: &str,
    now_ms: i64,
) -> Result<CertifyOutcome, StoreError> {
    let config = workspace.config();
    let root = workspace.root();
    let backend = find_backend(config, backend_id)?;

    // 1. Pre-flight: connect runtime + admin roles and enforce server, role, pooling, schema,
    //    and keyring separation before creating any scratch schema.
    let runtime_pool = connect_backend_runtime(config, root, backend)?;
    let server = runtime_pool.probe_server_info()?;
    check_server_support(&server, today_utc())?;

    let role_report = runtime_pool.check_runtime_role()?;
    if !role_report.is_ok() {
        return Err(StoreError::Invalid(format!(
            "runtime role `{}` on backend `{backend_id}` is over-privileged: {}",
            backend.connection.user,
            role_report.violations().join("; ")
        )));
    }
    runtime_pool.check_pooling()?;
    let _ = check_schema_version(&runtime_pool)?;

    let opened_kr = open_keyring(config, root, false).map_err(map_keyring_unavailable)?;
    if let Some(kr_pool) = &opened_kr.pg_pool {
        check_separation_preserving_source(&runtime_pool, kr_pool)?;
    }
    let attest_key = opened_kr
        .keyring
        .load_long_lived_key(ATTEST_KEY)
        .map_err(map_keyring_unavailable)?;
    let naming_key = opened_kr
        .keyring
        .load_long_lived_key(NAMING_KEY)
        .map_err(map_keyring_unavailable)?;
    let prod_state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
    let pg_identity = opened_kr
        .keyring
        .pg_naming_key_fingerprint()
        .map_err(map_keyring_unavailable)?;
    let keyring_fingerprint =
        certify_keyring_fingerprint(opened_kr.keyring.kind(), &naming_key, pg_identity.as_ref())?;

    let keyring_admin = match config.backends.keyring.as_ref() {
        Some(KeyringConfig::Postgres { connection, .. }) => {
            let kr_admin_cfg = admin_connect_config(
                root,
                connection,
                15_000,
                config.store.lock_timeout_ms,
                "keyring",
            )?;
            Some(PgAdminConnection::connect(kr_admin_cfg).map_err(map_keyring_unavailable)?)
        }
        _ => None,
    };

    let admin = connect_backend_admin(config, root, backend)?;
    try_acquire_certify_lock(&admin)?;
    ensure_certify_scratch_table(&admin, &backend.connection.user)?;
    let abandoned_scratch = list_certify_scratch(&admin)?;
    let mut recovered_schemas: Vec<(SchemaName, bool, Vec<String>)> =
        Vec::with_capacity(abandoned_scratch.len());
    for rec in abandoned_scratch {
        if rec.schema_name == prod_state_schema {
            return Err(StoreError::Corrupt(format!(
                "umbel_meta.certify_scratch references production @state schema `{}`",
                rec.schema_name.as_str()
            )));
        }
        if !rec.backend_id.is_empty() && !rec.keyring_fingerprint.is_empty() {
            if rec.keyring_fingerprint != keyring_fingerprint {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "abandoned certify scratch `{}` belongs to a different keyring (`{}` != `{keyring_fingerprint}`); \
                         re-run `store-certify` with the originating keyring so its scratch keys can be wiped first",
                        rec.schema_name.as_str(),
                        rec.keyring_fingerprint
                    )),
                });
            }
            recovered_schemas.push((rec.schema_name, rec.is_state, vec![rec.backend_id]));
        } else if rec.backend_id.is_empty() && rec.keyring_fingerprint.is_empty() {
            // Legacy 3-column row upgraded by `ALTER TABLE ... DEFAULT ''`: establish ownership
            // from live/pending epoch keys or `certify:<schema>:*` keys in this keyring, or allow
            // cleanup if the schema is already absent; refuse if the schema still exists without
            // matching keys in this keyring.
            let mut aliases = opened_kr
                .keyring
                .scratch_schema_backend_ids(rec.schema_name.as_str())
                .map_err(map_keyring_unavailable)?;
            let has_ll = if rec.is_state {
                match opened_kr.keyring.kind() {
                    KeyringKind::Postgres => match &keyring_admin {
                        Some(kr_admin) => {
                            has_certify_long_lived_keys(kr_admin, rec.schema_name.as_str())
                                .map_err(map_keyring_unavailable)?
                        }
                        None => false,
                    },
                    KeyringKind::Files => opened_kr
                        .keyring
                        .has_certify_long_lived_keys(rec.schema_name.as_str())
                        .map_err(map_keyring_unavailable)?,
                }
            } else {
                false
            };
            let schema_exists = space_schema_exists(&runtime_pool, &rec.schema_name)?;
            if aliases.is_empty() && !has_ll && schema_exists {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "legacy abandoned certify scratch `{}` still exists without matching keys in this keyring; \
                         re-run `store-certify` with the originating keyring so its scratch keys can be wiped first",
                        rec.schema_name.as_str()
                    )),
                });
            }
            if aliases.is_empty() {
                aliases.push(backend.id.clone());
            } else if aliases.len() > 1 {
                // If multiple aliases hold keys for this legacy schema, sweep the secondary
                // aliases while `aliases[0]` still proves ownership on disk, then persist
                // `(aliases[0], keyring_fingerprint)` before deleting the last alias's keys.
                for secondary_alias in aliases.drain(1..) {
                    opened_kr
                        .keyring
                        .cleanup_scratch_schema_epochs(&secondary_alias, rec.schema_name.as_str())
                        .map_err(map_keyring_unavailable)?;
                }
            }
            let persisted_alias = aliases[0].clone();
            // Persist the verified keyring fingerprint and discovered alias BEFORE deleting the
            // remaining epoch keys or dropping the schema so a crash mid-cleanup resumes cleanly
            // on the originating keyring and rejects any other keyring even after the schema drop.
            record_certify_scratch(
                &admin,
                &rec.schema_name,
                rec.is_state,
                &persisted_alias,
                &keyring_fingerprint,
            )?;
            recovered_schemas.push((rec.schema_name, rec.is_state, vec![persisted_alias]));
        } else {
            return Err(StoreError::Corrupt(format!(
                "umbel_meta.certify_scratch row `{}` has partial identity metadata (backend_id=`{}`, keyring_fingerprint=`{}`)",
                rec.schema_name.as_str(),
                rec.backend_id,
                rec.keyring_fingerprint
            )));
        }
    }

    // 2. Register active session guarded by RAII cleanup, and sweep any scratch schemas or
    //    `certify:<ns>:*` keyring keys left behind by a previously hard-stopped (`SIGKILL`) run.
    let session = Arc::new(ActiveCertifySession {
        workspace_root: root.to_path_buf(),
        backend_id: backend.id.clone(),
        keyring_fingerprint,
        runtime_pool: runtime_pool.clone(),
        keyring: Arc::clone(&opened_kr.keyring),
        rotate_hours: backend.rotate_hours.max(1),
        prod_state_schema: Some(prod_state_schema),
        admin: Some(admin),
        keyring_admin,
        created_schemas: Mutex::new(recovered_schemas),
    });
    {
        let mut slot = ACTIVE_SESSION
            .lock()
            .map_err(|_| StoreError::Io("certify session lock poisoned".to_owned()))?;
        if slot.is_some() {
            return Err(StoreError::Busy);
        }
        *slot = Some(Arc::clone(&session));
    }
    let _guard = SessionGuard {
        session: Arc::clone(&session),
    };
    session.cleanup_scratch()?;

    let runtime_user = backend.connection.user.clone();
    let factory = |dir: &Path, space: &str| -> Result<ConformanceStores, StoreError> {
        let meta_path = dir.join(CERTIFY_SPACE_FILE);
        if !meta_path.exists() {
            let sess = active_session()?;
            let admin = sess
                .admin
                .as_ref()
                .ok_or_else(|| StoreError::Invalid("missing admin connection".to_owned()))?;
            let mut rand = [0u8; 8];
            fill_random(&mut rand)?;
            let unique_space = format!("{space}-{}", encode_hex(&rand));
            let mut naming = [0u8; 32];
            fill_random(&mut naming)?;
            let schema = SchemaName::for_space(&naming, &unique_space);
            // Durably record the schema for cleanup BEFORE migrating so even partial creation or
            // a hard-stopped (`SIGKILL`) run gets cleaned up cleanly.
            sess.register_scratch_schema(admin, &schema, false)?;
            migrate_space(admin, &schema, &runtime_user, &format!("st-{unique_space}"))?;
            let desc = CertifySpaceDescriptor {
                workspace: sess.workspace_root.clone(),
                backend_id: sess.backend_id.clone(),
                space_id: space.to_owned(),
                schema_name: schema.as_str().to_owned(),
            };
            write_space_descriptor(dir, &desc)?;
            let ctx = context_from_descriptor(&desc)?;
            ctx.key_admin().initialize_epoch()?;
        }
        build_stores_from_dir(dir)
    };

    let runtime_user_state = backend.connection.user.clone();
    let state_factory =
        |dir: &Path, projection: Arc<dyn Projection>| -> Result<StateStores, StateError> {
            let meta_path = dir.join(CERTIFY_STATE_FILE);
            if !meta_path.exists() {
                let sess = active_session().map_err(StateError::from)?;
                let admin = sess.admin.as_ref().ok_or_else(|| {
                    StateError::from(StoreError::Invalid("missing admin connection".to_owned()))
                })?;
                let mut rand = [0u8; 8];
                fill_random(&mut rand).map_err(StateError::from)?;
                let unique_state = format!("state-{}", encode_hex(&rand));
                let mut naming = [0u8; 32];
                fill_random(&mut naming).map_err(StateError::from)?;
                let schema = SchemaName::for_space(&naming, &unique_state);
                sess.register_scratch_schema(admin, &schema, true)
                    .map_err(StateError::from)?;
                migrate_state(
                    admin,
                    &schema,
                    &runtime_user_state,
                    &format!("st-{unique_state}"),
                )
                .map_err(StateError::from)?;
                let desc = CertifySpaceDescriptor {
                    workspace: sess.workspace_root.clone(),
                    backend_id: sess.backend_id.clone(),
                    space_id: "@state".to_owned(),
                    schema_name: schema.as_str().to_owned(),
                };
                write_state_descriptor(dir, &desc).map_err(StateError::from)?;
                let ctx = state_context_from_descriptor(&desc).map_err(StateError::from)?;
                ctx.key_admin()
                    .initialize_epoch()
                    .map_err(StateError::from)?;
            }
            build_state_stores_from_dir(dir, projection)
        };

    // 3. Run all 38 groups (30 space + 8 state_*) under the runtime role, then clean up all
    //    scratch schemas, scratch epoch keys, and scratch certify long-lived keys BEFORE
    //    publishing the signed report so a cleanup failure can never leave scratch state behind
    //    beside a passing certification.
    let report = run_suite(&Suite {
        factory: &factory,
        spawn_writer: Some(spawn_certify_child),
        state: Some(&state_factory),
    });
    if report.failures().is_empty() && report.skipped().is_empty() {
        verify_database_clock_on_scratch(&session, &runtime_user_state)?;
    }
    session.cleanup_scratch()?;
    let descriptor = BackendDescriptor {
        kind: BackendKind::Postgres,
        crate_name: CRATE_NAME.to_owned(),
        crate_version: CRATE_VERSION.to_owned(),
        schema_version: SCHEMA_VERSION,
        server: Some(server.clone()),
        has_epochs: true,
    };
    let cert = report.certification(&descriptor, now_ms);
    let signed = cert.sign(&*attest_key);
    let mac_bytes = signed
        .as_object()
        .and_then(decode_report_mac)
        .ok_or_else(|| StoreError::Corrupt("failed to sign certification report".to_owned()))?;
    let report_json = serde_json::to_vec(&signed)
        .map_err(|e| StoreError::Io(format!("serialize certification report: {e}")))?;

    record_certification(
        &runtime_pool,
        &StoredCertification {
            crate_name: CRATE_NAME.to_owned(),
            crate_version: CRATE_VERSION.to_owned(),
            schema_version: SCHEMA_VERSION,
            server_product: server.product.clone(),
            server_major: server.major,
            suite_version: SUITE_VERSION,
            system_identifier: server.system_identifier.clone(),
            outcome: cert.outcome.to_owned(),
            report_json,
            mac: mac_bytes.to_vec(),
            recorded_at: now_ms,
        },
    )?;

    let passed = cert.passed();
    let failure_summary = if passed {
        None
    } else {
        Some(format!(
            "backend `{backend_id}` failed full certification ({} failure(s), {} skipped)",
            cert.failures.len(),
            cert.skipped.len()
        ))
    };
    let data = json!({
        "backend": backend_id,
        "scope": cert.scope.as_str(),
        "outcome": cert.outcome,
        "server": server,
        "suite": cert.suite,
        "failures": cert.failures,
        "skipped": cert.skipped,
        "at": cert.at,
        "mac": signed["mac"],
    });
    Ok(CertifyOutcome {
        passed,
        data,
        failure_summary,
    })
}

/// Exercise `StateClockMode::Database` (`pg_catalog.clock_timestamp()`) directly on a fresh
/// scratch `@state` schema under the runtime role before signing a `Full` certification report
/// (verifying that PostgreSQL's database clock governs nonce and rate-limit windows rather than
/// skewed caller timestamps).
fn verify_database_clock_on_scratch(
    session: &Arc<ActiveCertifySession>,
    runtime_user: &str,
) -> Result<(), StoreError> {
    use umbel_store::state::{Admission, LimitStore, UsageStore};

    let admin = session
        .admin
        .as_ref()
        .ok_or_else(|| StoreError::Invalid("missing admin connection".to_owned()))?;
    let mut rand = [0u8; 8];
    fill_random(&mut rand)?;
    let unique_state = format!("state-dbclk-{}", encode_hex(&rand));
    let mut naming = [0u8; 32];
    fill_random(&mut naming)?;
    let schema = SchemaName::for_space(&naming, &unique_state);
    session.register_scratch_schema(admin, &schema, true)?;
    migrate_state(admin, &schema, runtime_user, &format!("st-{unique_state}"))?;
    let ctx = PgStateContext::new(
        session.runtime_pool.clone(),
        Arc::clone(&session.keyring),
        session.backend_id.clone(),
        schema.clone(),
        session.rotate_hours,
    )
    .for_scratch_certify_db_clock(schema.as_str())?;
    ctx.key_admin().initialize_epoch()?;
    let db_now = ctx.query_db_clock_ms()?;
    let pg = PgStateStores::new(ctx, Arc::new(crate::events::HostProjection));

    let expired = pg
        .nonces
        .consume_before(
            "certify-db-clock-expired",
            db_now.saturating_sub(1_000),
            db_now.saturating_add(60_000),
            0,
        )
        .map_err(|e| StoreError::Corrupt(format!("db-clock nonce expired check: {e}")))?;
    let live = pg
        .nonces
        .consume_before(
            "certify-db-clock-live",
            db_now.saturating_add(60_000),
            db_now.saturating_add(60_000),
            db_now.saturating_add(120_000),
        )
        .map_err(|e| StoreError::Corrupt(format!("db-clock nonce live check: {e}")))?;
    let replay = pg
        .nonces
        .consume_before(
            "certify-db-clock-live",
            db_now.saturating_add(60_000),
            db_now.saturating_add(60_000),
            db_now.saturating_add(120_000),
        )
        .map_err(|e| StoreError::Corrupt(format!("db-clock nonce replay check: {e}")))?;
    if expired || !live || replay {
        return Err(StoreError::Corrupt(format!(
            "StateClockMode::Database nonce check failed on scratch @state (expired={expired}, live={live}, replay={replay})"
        )));
    }

    let first_hit = pg
        .limits
        .hit("certify-db-clock", 1, 60_000, 0)
        .map_err(|e| StoreError::Corrupt(format!("db-clock limit first hit: {e}")))?;
    let second_hit = pg
        .limits
        .hit(
            "certify-db-clock",
            1,
            60_000,
            db_now.saturating_add(120_000),
        )
        .map_err(|e| StoreError::Corrupt(format!("db-clock limit second hit: {e}")))?;
    if !matches!(first_hit, Admission::Allowed) || !matches!(second_hit, Admission::Refused { .. })
    {
        return Err(StoreError::Corrupt(format!(
            "StateClockMode::Database limit check failed on scratch @state (first={first_hit:?}, second={second_hit:?})"
        )));
    }

    let db_now_iso = umbel_store::memory::format_instant(db_now);
    let make_usage = |id: &str| {
        serde_json::json!({
            "v": 1,
            "id": id,
            "at": db_now_iso,
            "transport": "http",
            "method": "tools/call",
            "command": "workspace-status",
            "space": null,
            "task": null,
            "principal": "human:certify",
            "actor": "human:certify",
            "agent": null,
            "onBehalfOf": null,
            "outcome": "ok",
            "code": null,
            "durationMs": 1,
            "requestBytes": 16,
            "responseBytes": 16
        })
    };
    let skew_plus = db_now.saturating_add(600_000);
    pg.usage
        .append(
            &[make_usage("certify-db-clock-u1")],
            0,
            db_now,
            db_now.saturating_sub(60_000),
        )
        .map_err(|e| StoreError::Corrupt(format!("db-clock usage append 1: {e}")))?;
    // Append a second record + 1 drop with a +10m skewed caller clock and 60s retention window:
    // in `Database` mode, `clock_timestamp()` must keep the first record alive AND stamp the drop
    // minute at `db_now` (not `skew_plus`).
    pg.usage
        .append(
            &[make_usage("certify-db-clock-u2")],
            1,
            skew_plus,
            skew_plus.saturating_sub(60_000),
        )
        .map_err(|e| StoreError::Corrupt(format!("db-clock usage append 2: {e}")))?;
    let retained = pg
        .usage
        .snapshot_records()
        .map_err(|e| StoreError::Corrupt(format!("db-clock usage snapshot: {e}")))?;
    let drops_all = pg
        .usage
        .dropped(db_now.saturating_sub(120_000))
        .map_err(|e| StoreError::Corrupt(format!("db-clock usage dropped check: {e}")))?;
    let drops_future = pg
        .usage
        .dropped(db_now.saturating_add(120_000))
        .map_err(|e| StoreError::Corrupt(format!("db-clock usage dropped future check: {e}")))?;
    if retained.len() != 2 || drops_all != 1 || drops_future != 0 {
        return Err(StoreError::Corrupt(format!(
            "StateClockMode::Database usage check failed on scratch @state (retained={}, drops_all={drops_all}, drops_future={drops_future})",
            retained.len()
        )));
    }
    Ok(())
}
