//! Host backend management for phase 6 (sections 2.4, 4.7, 4.10, 4.11 and 7.1–7.4; D134, D235).
//!
//! When built without `store-postgres`, this module exposes the shared doctor check id lists,
//! honest erasure-horizon formatting (section 4.7), and fail-closed refusals for configurations
//! that name PostgreSQL backends. When built with `store-postgres`, it adds runtime/admin
//! PostgreSQL wiring, keyring separation enforcement, `store-init`, `store-certify`, and the
//! `backends.*`, `keyring.*`, and `store.epochs` doctor checks.

#[cfg(feature = "store-postgres")]
pub(crate) mod cert;
#[cfg(feature = "store-postgres")]
pub(crate) mod config_digest;
#[cfg(feature = "store-postgres")]
pub(crate) mod doctor;
#[cfg(feature = "store-postgres")]
pub(crate) mod host_keys;
#[cfg(feature = "store-postgres")]
pub(crate) mod keyring_ops;
#[cfg(feature = "store-postgres")]
pub(crate) mod postgres;
#[cfg(feature = "store-postgres")]
pub(crate) mod preflight;
#[cfg(feature = "store-postgres")]
pub(crate) mod scheduler;
pub(crate) mod state;

#[cfg(feature = "store-postgres")]
pub use scheduler::{
    OrphanedKeyHandle, RotationSchedulerConfig, RotationSchedulerHandle, SchedulerStats,
};

use std::collections::HashMap;
use std::path::Path;
#[cfg(feature = "store-postgres")]
use std::path::PathBuf;

use afd::CommandError;
use serde_json::{Value, json};
#[cfg(feature = "store-postgres")]
use umbel_store::StoreError;
#[cfg(feature = "store-postgres")]
use zeroize::Zeroizing;

use crate::doctor::Check;
use crate::host::HostError;
use crate::store::codes;
#[cfg(feature = "store-postgres")]
use crate::workspace::Secret;
use crate::workspace::{BackendConfig, Config, KeyringConfig, Workspace};

/// The doctor's PostgreSQL backend checks (phase 6 specification, section 7.2).
pub const BACKEND_CHECKS: [&str; 8] = [
    "backends.reachable",
    "backends.server",
    "backends.roles",
    "backends.pooling",
    "backends.database",
    "backends.schema",
    "backends.certified",
    "backends.rls",
];

/// The doctor's keyring checks (phase 6 specification, section 7.2).
pub const KEYRING_CHECKS: [&str; 5] = [
    "keyring.opens",
    "keyring.separate",
    "keyring.key_service",
    "keyring.root_age",
    "keyring.backup",
];

/// The doctor's epoch rotation health check (phase 6 specification, section 7.2).
pub const STORE_EPOCHS_CHECK: &str = "store.epochs";

/// The doctor's shared-deployment checks (phase 6 specification, sections 5.4, 5.5, 5.6 and 7.2).
pub const DEPLOYMENT_CHECKS: [&str; 3] = [
    "deployment.local_state",
    "deployment.config",
    "deployment.clock",
];

/// Whether `config` configures any PostgreSQL backend, keyring, or non-embedded space/state.
#[must_use]
pub(crate) fn has_backend_config(config: &Config) -> bool {
    !config.backends.backends.is_empty()
        || config.backends.keyring.is_some()
        || !config.backends.space_backends.is_empty()
        || config.backends.state.is_some()
}

/// Resolve a configured relative path against the workspace `root`, keeping absolute paths as-is.
#[cfg(feature = "store-postgres")]
#[must_use]
pub(crate) fn resolve_path(root: &Path, raw: &str) -> PathBuf {
    let path = Path::new(raw);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        root.join(path)
    }
}

/// Read a configured secret from a file or environment variable into a zeroizing buffer without
/// ever embedding the secret value in error messages.
#[cfg(feature = "store-postgres")]
pub(crate) fn read_secret(
    root: &Path,
    secret: &Secret,
    label: &str,
) -> Result<Zeroizing<String>, StoreError> {
    match secret {
        Secret::File(path) => {
            let resolved = resolve_path(root, path);
            let bytes = umbel_store_postgres::read_secret_file_capped(&resolved, 64 * 1024, label)?;
            let raw = Zeroizing::new(String::from_utf8(bytes.to_vec()).map_err(|_| {
                StoreError::Invalid(format!(
                    "{label} file `{}` is not valid UTF-8",
                    resolved.display()
                ))
            })?);
            let trimmed = raw.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                return Err(StoreError::Invalid(format!(
                    "{label} file `{}` is empty",
                    resolved.display()
                )));
            }
            Ok(Zeroizing::new(trimmed.to_owned()))
        }
        Secret::Env(var) => {
            let raw = Zeroizing::new(std::env::var(var).map_err(|_| {
                StoreError::Invalid(format!(
                    "environment variable `{var}` for {label} is not set"
                ))
            })?);
            let trimmed = raw.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                return Err(StoreError::Invalid(format!(
                    "environment variable `{var}` for {label} is empty"
                )));
            }
            Ok(Zeroizing::new(trimmed.to_owned()))
        }
    }
}

/// Honest erasure-horizon description for a PostgreSQL backend in section 4.7's terms (D138,
/// D149), rendered identically in `workspace-show` and `store-show` (operator only).
#[must_use]
pub(crate) fn erasure_horizon_value(
    backend: &BackendConfig,
    keyring: Option<&KeyringConfig>,
) -> Value {
    match keyring {
        Some(KeyringConfig::Postgres { key_service, .. }) => {
            let delay = key_service.deletion_delay_days;
            let statement = format!(
                "up to {}h (one epoch) + {}d recovery window + {}d key-service deletion delay \
                 (excluding plaintext archives, the local index cache, and external copies)",
                backend.rotate_hours, backend.recovery_days, delay
            );
            json!({
                "keyring": "postgres",
                "rotateHours": backend.rotate_hours,
                "recoveryDays": backend.recovery_days,
                "keyServiceDeletionDelayDays": delay,
                "unboundedFileCopies": false,
                "statement": statement,
            })
        }
        _ => {
            let statement = format!(
                "up to {}h (one epoch) + {}d recovery window + life of any file-level copy of \
                 state/keys/ (unbounded by Umbel; excluding plaintext archives, the local index \
                 cache, and external copies)",
                backend.rotate_hours, backend.recovery_days
            );
            json!({
                "keyring": "files",
                "rotateHours": backend.rotate_hours,
                "recoveryDays": backend.recovery_days,
                "keyServiceDeletionDelayDays": Value::Null,
                "unboundedFileCopies": true,
                "statement": statement,
            })
        }
    }
}

/// Certification or integrity failure when verifying a PostgreSQL backend before serving a space
/// or starting `serve`.
#[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
#[derive(Debug, Clone)]
pub(crate) enum CertError {
    /// Missing, failed, mismatched, or under-scoped (`Space` where `Full` is required) report.
    Uncertified { backend: String, reason: String },
    /// Stored report MAC verification failed (`STORE_CORRUPT`).
    Tampered { backend: String, reason: String },
    /// Keyring database or key service cannot be reached (`KEYRING_UNAVAILABLE`, retryable).
    #[cfg(feature = "store-postgres")]
    KeyringUnavailable { reason: String },
    /// Underlying store or keyring error.
    #[cfg(feature = "store-postgres")]
    Other(StoreError),
    /// This binary was built without `store-postgres`.
    #[cfg(not(feature = "store-postgres"))]
    FeatureDisabled { backend: String },
}

/// Map a [`CertError`] to an AFD [`CommandError`], keeping backend names and `store-certify`
/// hints strictly operator-only (sections 7.3 and 7.4).
#[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
#[must_use]
pub(crate) fn cert_error_to_command_error(error: &CertError, is_operator: bool) -> CommandError {
    match error {
        CertError::Uncertified { backend, reason } => {
            if is_operator {
                let mut details = HashMap::new();
                details.insert("backend".to_owned(), Value::String(backend.clone()));
                details.insert(
                    "command".to_owned(),
                    Value::String("store-certify".to_owned()),
                );
                CommandError::new(
                    codes::STORE_BACKEND_UNCERTIFIED,
                    format!("Backend `{backend}` is not certified: {reason}"),
                )
                .with_suggestion(format!(
                    "Run `umbel call store-certify backend={backend}` to certify this backend."
                ))
                .with_details(details)
                .with_retryable(false)
            } else {
                CommandError::new(
                    codes::STORE_BACKEND_UNCERTIFIED,
                    "The space's store backend is not certified",
                )
                .with_suggestion("Ask the operator to certify the store backend.")
                .with_retryable(false)
            }
        }
        CertError::Tampered { backend, reason } => {
            if is_operator {
                CommandError::new(
                    codes::STORE_CORRUPT,
                    format!("Backend `{backend}` certification MAC verification failed: {reason}"),
                )
                .with_suggestion(format!(
                    "Investigate tampering in umbel_meta.certifications on `{backend}`, then re-run `umbel call store-certify backend={backend}`."
                ))
                .with_retryable(false)
            } else {
                CommandError::new(
                    codes::STORE_CORRUPT,
                    "The space's store backend failed integrity verification",
                )
                .with_suggestion(
                    "Ask the operator to run workspace-doctor and re-certify the store backend.",
                )
                .with_retryable(false)
            }
        }
        #[cfg(feature = "store-postgres")]
        CertError::KeyringUnavailable { reason } => {
            let msg = if is_operator {
                format!("Keyring or key service is unavailable: {reason}")
            } else {
                "The store keyring is temporarily unavailable".to_owned()
            };
            CommandError::new(codes::KEYRING_UNAVAILABLE, msg)
                .with_suggestion(if is_operator {
                    "Check [keyring] connectivity and [keyring.key_service] availability, then retry."
                } else {
                    "Retry shortly or ask the operator to check workspace-doctor."
                })
                .with_retryable(true)
        }
        #[cfg(feature = "store-postgres")]
        CertError::Other(err) => {
            if is_operator {
                crate::store::command_error(err)
            } else {
                let sanitized = crate::store::sanitize_store_error(match err {
                    StoreError::Unavailable { retryable } => StoreError::Unavailable {
                        retryable: *retryable,
                    },
                    StoreError::Busy => StoreError::Busy,
                    StoreError::Corrupt(_) => {
                        StoreError::Corrupt("the store backend failed integrity checks".to_owned())
                    }
                    StoreError::SchemaMismatch { found, supported } => StoreError::SchemaMismatch {
                        found: *found,
                        supported: *supported,
                    },
                    StoreError::EpochMissing { epoch } => {
                        StoreError::EpochMissing { epoch: *epoch }
                    }
                    _ => StoreError::Unavailable { retryable: false },
                });
                let mut out = crate::store::command_error(&sanitized);
                if matches!(
                    err,
                    StoreError::EpochMissing { .. } | StoreError::Corrupt(_)
                ) {
                    out.details = None;
                }
                out
            }
        }
        #[cfg(not(feature = "store-postgres"))]
        CertError::FeatureDisabled { backend } => {
            let msg = if is_operator {
                format!(
                    "Backend `{backend}` requires the `store-postgres` feature, which this build omits"
                )
            } else {
                "The space's store backend is unavailable in this build".to_owned()
            };
            CommandError::new(codes::STORE_UNAVAILABLE, msg)
                .with_suggestion("Rebuild umbel with `--features store-postgres`.")
                .with_retryable(false)
        }
    }
}

/// Run the phase 6 doctor checks (`backends.*`, `keyring.*`, `store.epochs`, `spaces.moves`, and
/// for shared deployments `deployment.*`) when the workspace configures any backend or keyring (or
/// holds leftover embedded move marks); returns empty for clean all-embedded workspaces.
#[allow(clippy::too_many_arguments)]
pub(crate) fn doctor_checks(
    config: &Config,
    root: &Path,
    call_limits: Result<crate::workspace::CallLimits, String>,
    override_now_ms: Option<i64>,
    catalog: Option<&crate::plugins::CompiledCatalog>,
    loaded_plugin_digests: Option<&std::collections::BTreeMap<String, serde_json::Value>>,
    workspace: Option<&Workspace>,
) -> Vec<Check> {
    let now_ms = override_now_ms.unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    if !has_backend_config(config) {
        if crate::moves::any_embedded_move_marks(config, root, workspace) {
            return vec![crate::moves::check_spaces_moves_config(
                config, root, now_ms, workspace,
            )];
        }
        return Vec::new();
    }
    #[cfg(feature = "store-postgres")]
    {
        let mut checks = doctor::checks(
            config,
            root,
            call_limits,
            override_now_ms,
            catalog,
            loaded_plugin_digests,
        );
        checks.push(crate::moves::check_spaces_moves_config(
            config, root, now_ms, workspace,
        ));
        checks
    }
    #[cfg(not(feature = "store-postgres"))]
    {
        let _ = (
            call_limits,
            override_now_ms,
            catalog,
            loaded_plugin_digests,
            now_ms,
            workspace,
        );
        const WITHOUT: &str = "This build of umbel omits PostgreSQL backend support (built without `store-postgres`).";
        let mut checks = Vec::with_capacity(
            BACKEND_CHECKS.len() + KEYRING_CHECKS.len() + 2 + DEPLOYMENT_CHECKS.len(),
        );
        for id in BACKEND_CHECKS {
            if id == "backends.reachable" {
                checks.push(Check::fail(
                    id,
                    format!("PostgreSQL backends are configured: {WITHOUT}"),
                    "Rebuild umbel with `--features store-postgres`, or point spaces to `embedded`.",
                ));
            } else {
                checks.push(Check::skip(id, WITHOUT));
            }
        }
        for id in KEYRING_CHECKS {
            checks.push(Check::skip(id, WITHOUT));
        }
        checks.push(Check::skip(STORE_EPOCHS_CHECK, WITHOUT));
        if config.backends.instances == crate::workspace::Instances::Shared
            || config.backends.state.is_some()
        {
            let leftovers = state::check_local_state_empty(root);
            if config.backends.instances == crate::workspace::Instances::Shared
                && !leftovers.is_empty()
            {
                checks.push(Check::fail(
                    "deployment.local_state",
                    format!(
                        "local state files present in shared deployment: {}",
                        leftovers.join(", ")
                    ),
                    "Migrate local state with `umbel store move --state --to <backend>` while `deployment.instances = \"single\"`, or remove stale local state files before starting in shared mode.",
                ));
            } else {
                checks.push(Check::pass(
                    "deployment.local_state",
                    "no disallowed local state files present",
                ));
            }
            checks.push(Check::skip("deployment.config", WITHOUT));
            checks.push(Check::skip("deployment.clock", WITHOUT));
        }
        checks.push(Check::skip(crate::moves::SPACES_MOVES_CHECK, WITHOUT));
        checks
    }
}

/// Verify all configured PostgreSQL backends at `serve` startup (reachability, server major/EOL,
/// pooling proxy, schema version, runtime-role keyring separation, certification with `Space`
/// for spaces and `Full` for `deployment.state`, and for `shared` deployments local-state
/// emptiness and peer instance compatibility).
///
/// # Errors
/// [`HostError`] refusing to start if any configured backend or shared-deployment check fails.
pub(crate) fn check_at_start(
    workspace: &Workspace,
    stores: &crate::store::Hub,
    #[cfg(feature = "store-postgres")] shared_state: Option<&std::sync::Arc<state::SharedStateHub>>,
) -> Result<(), HostError> {
    if !has_backend_config(workspace.config()) {
        return Ok(());
    }
    #[cfg(feature = "store-postgres")]
    {
        postgres::check_at_start(workspace, stores, shared_state)
    }
    #[cfg(not(feature = "store-postgres"))]
    {
        let _ = stores;
        Err(HostError::new(
            codes::STORE_UNAVAILABLE,
            "This workspace configures PostgreSQL backends, but this build omits the `store-postgres` feature".to_owned(),
            "Rebuild umbel with `--features store-postgres`.".to_owned(),
        ))
    }
}

/// Shared-mode `journal.readable` and `events.consistent` doctor checks inspecting PostgreSQL
/// `@state` directly instead of local files.
pub(crate) fn shared_journal_and_events_checks(
    config: &Config,
    root: &Path,
    spaces: Option<&[crate::workspace::SpaceId]>,
) -> [Check; 2] {
    #[cfg(feature = "store-postgres")]
    {
        doctor::shared_journal_and_events_checks(config, root, spaces)
    }
    #[cfg(not(feature = "store-postgres"))]
    {
        let _ = (config, root, spaces);
        [
            Check::fail(
                "journal.readable",
                "shared deployment requires the `store-postgres` feature",
                "Rebuild umbel with `--features store-postgres`.",
            ),
            Check::skip("events.consistent", "built without store-postgres feature"),
        ]
    }
}

/// Best-effort operator summary of configured PostgreSQL backends for `workspace-show` (section
/// 7.3): never fails `workspace-show` if a backend is unreachable and never reveals credentials.
pub(crate) fn workspace_show_backends(
    workspace: &Workspace,
    stores: &crate::store::Hub,
) -> Vec<Value> {
    let config = workspace.config();
    if config.backends.backends.is_empty() {
        return Vec::new();
    }
    #[cfg(feature = "store-postgres")]
    {
        postgres::workspace_show_backends(workspace, stores)
    }
    #[cfg(not(feature = "store-postgres"))]
    {
        let _ = stores;
        config
            .backends
            .backends
            .iter()
            .map(|backend| {
                json!({
                    "id": backend.id,
                    "kind": "postgres",
                    "rotateHours": backend.rotate_hours,
                    "recoveryDays": backend.recovery_days,
                    "erasureHorizon": erasure_horizon_value(backend, config.backends.keyring.as_ref()),
                    "certification": {
                        "certified": false,
                        "reason": "built without store-postgres feature",
                    },
                })
            })
            .collect()
    }
}
