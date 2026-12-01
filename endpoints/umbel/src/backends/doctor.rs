//! Phase 6 doctor checks: `backends.*`, `keyring.*`, and `store.epochs` (phase 6 specification,
//! sections 4.2, 4.3, 4.5, 4.7, 4.10, 4.11 and 7.2; D134, D138, D149, D235).

use std::path::Path;
use std::sync::Arc;

use umbel_store::ServerInfo;
use umbel_store::conformance::CertificationScope;
use umbel_store_postgres::{
    KeyService, KeyServiceDescriptor, KeyState, Keyring, NAMING_KEY, PgPool, SCHEMA_VERSION,
    SchemaName, check_database_schemas, check_keyring_separation, check_rls, check_schema_version,
    check_server_support, inspect_space_epochs, space_schema_exists, today_utc,
};

use super::cert::{CertFailure, verify_backend_certification};
use super::postgres::{connect_backend_runtime, open_keyring};
use crate::doctor::Check;
use crate::workspace::{BackendConfig, Config, KeyringConfig};

/// Warn when the keyring root key is older than 400 days (section 4.7, 7.2).
const ROOT_KEY_MAX_AGE_DAYS: i64 = 400;
const MS_PER_DAY: i64 = 86_400_000;
const MS_PER_HOUR: i64 = 3_600_000;

struct LiveBackend<'a> {
    config: &'a BackendConfig,
    pool: PgPool,
    server: Option<ServerInfo>,
    schema_ok: bool,
}

/// Run all 14 phase 6 doctor checks (`backends.*`, `keyring.*`, `store.epochs`).
pub(crate) fn checks(config: &Config, root: &Path, now_ms: i64) -> Vec<Check> {
    let mut out = Vec::with_capacity(14);
    let mut live: Vec<LiveBackend<'_>> = Vec::new();
    let mut unreachable = Vec::new();

    // 1. backends.reachable
    for backend in &config.backends.backends {
        match connect_backend_runtime(config, root, backend) {
            Ok(pool) => live.push(LiveBackend {
                config: backend,
                pool,
                server: None,
                schema_ok: false,
            }),
            Err(err) => unreachable.push(format!("{}: {err}", backend.id)),
        }
    }
    if config.backends.backends.is_empty() {
        out.push(Check::pass(
            "backends.reachable",
            "no PostgreSQL backends declared",
        ));
    } else if unreachable.is_empty() {
        out.push(Check::pass(
            "backends.reachable",
            format!("{} PostgreSQL backend(s) reachable", live.len()),
        ));
    } else {
        out.push(Check::fail(
            "backends.reachable",
            format!("cannot reach backend(s): {}", unreachable.join("; ")),
            "Check [backends.<id>] host/socket, TLS ca_file, credentials, and network reachability.",
        ));
    }

    // 2. backends.server
    if live.is_empty() {
        out.push(Check::skip(
            "backends.server",
            "no reachable PostgreSQL backend",
        ));
    } else {
        let mut problems = Vec::new();
        let today = today_utc();
        for b in &mut live {
            match b.pool.probe_server_info() {
                Ok(info) => {
                    if let Err(err) = check_server_support(&info, today) {
                        problems.push(format!("{}: {err}", b.config.id));
                    }
                    b.server = Some(info);
                }
                Err(err) => problems.push(format!("{}: {err}", b.config.id)),
            }
        }
        if problems.is_empty() {
            out.push(Check::pass(
                "backends.server",
                "every reachable PostgreSQL server is a supported major within its support window",
            ));
        } else {
            out.push(Check::fail(
                "backends.server",
                problems.join("; "),
                "Upgrade PostgreSQL to a supported major version (>= 16, before EOL).",
            ));
        }
    }

    // 3. backends.roles
    if live.is_empty() {
        out.push(Check::skip(
            "backends.roles",
            "no reachable PostgreSQL backend",
        ));
    } else {
        let mut problems = Vec::new();
        for b in &live {
            match b.pool.check_runtime_role() {
                Ok(report) if report.is_ok() => {}
                Ok(report) => problems.push(format!(
                    "{} ({}): {}",
                    b.config.id,
                    b.config.connection.user,
                    report.violations().join(", ")
                )),
                Err(err) => problems.push(format!("{}: {err}", b.config.id)),
            }
        }
        if problems.is_empty() {
            out.push(Check::pass(
                "backends.roles",
                "every runtime role is least-privilege (not superuser/BYPASSRLS/CREATEROLE/CREATEDB, owns no Umbel table, holds no CREATE on Umbel schemas)",
            ));
        } else {
            out.push(Check::fail(
                "backends.roles",
                format!("over-privileged runtime role(s): {}", problems.join("; ")),
                "Revoke superuser, BYPASSRLS, CREATEROLE, CREATEDB, table ownership, and schema CREATE from the runtime role.",
            ));
        }
    }

    // 4. backends.pooling
    if live.is_empty() {
        out.push(Check::skip(
            "backends.pooling",
            "no reachable PostgreSQL backend",
        ));
    } else {
        let mut problems = Vec::new();
        for b in &live {
            if let Err(err) = b.pool.check_pooling() {
                problems.push(format!("{}: {err}", b.config.id));
            }
        }
        if problems.is_empty() {
            out.push(Check::pass(
                "backends.pooling",
                "session settings and advisory locks survive across transactions on every backend",
            ));
        } else {
            out.push(Check::fail(
                "backends.pooling",
                format!("pooling proxy issue(s): {}", problems.join("; ")),
                "Connect directly to PostgreSQL or configure your pooler in session mode; transaction and statement pooling break advisory locks and session state.",
            ));
        }
    }

    // 5. backends.database (warns on non-Umbel schemas, section 4.3 & 7.2)
    if live.is_empty() {
        out.push(Check::skip(
            "backends.database",
            "no reachable PostgreSQL backend",
        ));
    } else {
        let mut extra_notes = Vec::new();
        let mut errors = Vec::new();
        for b in &live {
            match check_database_schemas(&b.pool) {
                Ok(extra) if extra.is_empty() => {}
                Ok(extra) => extra_notes.push(format!(
                    "{}: non-Umbel schema(s) [{}]",
                    b.config.id,
                    extra.join(", ")
                )),
                Err(err) => errors.push(format!("{}: {err}", b.config.id)),
            }
        }
        if !errors.is_empty() {
            out.push(Check::fail(
                "backends.database",
                errors.join("; "),
                "Ensure the runtime role can inspect pg_catalog.pg_namespace.",
            ));
        } else if !extra_notes.is_empty() {
            out.push(Check::warn(
                "backends.database",
                extra_notes.join("; "),
                "Give Umbel its own dedicated PostgreSQL database with no unrelated user schemas (section 4.3).",
            ));
        } else {
            out.push(Check::pass(
                "backends.database",
                "every PostgreSQL database holds only Umbel schemas",
            ));
        }
    }

    // 6. backends.schema
    if live.is_empty() {
        out.push(Check::skip(
            "backends.schema",
            "no reachable PostgreSQL backend",
        ));
    } else {
        let mut problems = Vec::new();
        for b in &mut live {
            match check_schema_version(&b.pool) {
                Ok(v) if v == SCHEMA_VERSION => b.schema_ok = true,
                Ok(v) => problems.push(format!(
                    "{}: schema version {v} (expected {SCHEMA_VERSION})",
                    b.config.id
                )),
                Err(err) => problems.push(format!("{}: {err}", b.config.id)),
            }
        }
        if problems.is_empty() {
            out.push(Check::pass(
                "backends.schema",
                format!("every backend is at schema version {SCHEMA_VERSION}"),
            ));
        } else {
            out.push(Check::fail(
                "backends.schema",
                problems.join("; "),
                "Run `umbel call store-init` with admin credentials to initialize or migrate the backend schema.",
            ));
        }
    }

    // Open the keyring once for `backends.certified`, `backends.rls`, `keyring.*`, and `store.epochs`.
    let keyring_result = if config.backends.keyring.is_some() {
        Some(open_keyring(config, root, false))
    } else {
        None
    };
    let opened_kr = keyring_result.as_ref().and_then(|res| res.as_ref().ok());

    // 7. backends.certified (enforces Full for deployment.state, Space otherwise; D235)
    out.push(check_certified(
        config,
        &live,
        opened_kr.map(|k| &k.keyring),
    ));

    // 8. backends.rls
    out.push(check_rls_all(config, &live, opened_kr.map(|k| &k.keyring)));

    // 9–13. keyring.{opens, separate, key_service, root_age, backup}
    let (kr_opens, kr_separate, kr_service, kr_age, kr_backup) =
        check_keyring(config, &live, keyring_result.as_ref(), now_ms);
    out.push(kr_opens);
    out.push(kr_separate);
    out.push(kr_service);
    out.push(kr_age);
    out.push(kr_backup);

    // 14. store.epochs
    out.push(check_store_epochs(
        config,
        &live,
        opened_kr.map(|k| &k.keyring),
        now_ms,
    ));

    out
}

fn check_certified(
    config: &Config,
    live: &[LiveBackend<'_>],
    keyring: Option<&Arc<Keyring>>,
) -> Check {
    if live.is_empty() {
        return Check::skip("backends.certified", "no reachable PostgreSQL backend");
    }
    let Some(keyring) = keyring else {
        return Check::skip(
            "backends.certified",
            "needs an open keyring to verify certification report MACs",
        );
    };
    let mut failures = Vec::new();
    let mut checked = 0usize;
    for b in live {
        if !b.schema_ok {
            failures.push(format!(
                "{}: schema is not at version {SCHEMA_VERSION}",
                b.config.id
            ));
            continue;
        }
        let Some(server) = &b.server else {
            failures.push(format!("{}: server identity unavailable", b.config.id));
            continue;
        };
        let required = if config.backends.state.as_deref() == Some(b.config.id.as_str()) {
            CertificationScope::Full
        } else {
            CertificationScope::Space
        };
        match verify_backend_certification(&b.pool, keyring, server, required) {
            Ok(_) => checked += 1,
            Err(CertFailure::Tampered { reason }) => {
                failures.push(format!(
                    "{}: MAC verification failed ({reason})",
                    b.config.id
                ));
            }
            Err(CertFailure::Uncertified { reason }) => {
                failures.push(format!("{}: {reason}", b.config.id));
            }
            Err(CertFailure::KeyringUnavailable { reason }) => {
                failures.push(format!("{}: keyring unavailable ({reason})", b.config.id));
            }
            Err(CertFailure::Store(err)) => {
                failures.push(format!("{}: {err}", b.config.id));
            }
        }
    }
    if failures.is_empty() {
        Check::pass(
            "backends.certified",
            format!("{checked} PostgreSQL backend(s) hold a valid, MAC-verified certification"),
        )
    } else {
        Check::fail(
            "backends.certified",
            failures.join("; "),
            "Run `umbel call store-certify backend=<id>` to certify the backend; if a MAC failed, investigate database tampering first.",
        )
    }
}

fn check_rls_all(
    config: &Config,
    live: &[LiveBackend<'_>],
    keyring: Option<&Arc<Keyring>>,
) -> Check {
    if live.is_empty() {
        return Check::skip("backends.rls", "no reachable PostgreSQL backend");
    }
    if live.iter().all(|b| !b.schema_ok) {
        return Check::skip("backends.rls", "needs initialized backend schema");
    }
    // Load naming key read-only (never create a replacement key during inspection!).
    let naming_key_result = keyring.map(|kr| kr.load_long_lived_key(NAMING_KEY));
    let mut missing = Vec::new();
    let mut errors = Vec::new();
    let mut naming_key_not_found = false;
    let mut naming_key_unavailable = false;

    // Account for every configured PostgreSQL space whose assigned backend is unreachable or
    // uninitialized so `backends.rls` never reports `pass` while skipping an assigned space.
    for space in &config.spaces {
        let backend_id = config.backends.backend_of(&space.id);
        if backend_id == crate::workspace::EMBEDDED_BACKEND {
            continue;
        }
        match live.iter().find(|b| b.config.id == backend_id) {
            None => errors.push(format!(
                "{}: assigned backend `{backend_id}` is unreachable; space RLS not verified",
                space.id
            )),
            Some(b) if !b.schema_ok => missing.push(format!(
                "{}: assigned backend `{backend_id}` has no initialized Umbel metadata schema; space RLS not verified",
                space.id
            )),
            Some(_) => {}
        }
    }

    for b in live {
        if !b.schema_ok {
            continue;
        }
        let configured_spaces: Vec<&crate::workspace::SpaceConfig> = config
            .spaces
            .iter()
            .filter(|space| config.backends.backend_of(&space.id) == b.config.id)
            .collect();
        let mut schemas = Vec::new();
        if !configured_spaces.is_empty() {
            match &naming_key_result {
                Some(Ok(nk)) => {
                    for space in &configured_spaces {
                        let schema = SchemaName::for_space(nk, space.id.as_str());
                        match space_schema_exists(&b.pool, &schema) {
                            Ok(true) => schemas.push(schema),
                            Ok(false) => missing.push(format!(
                                "{}: configured space `{}` schema `{}` is missing",
                                b.config.id,
                                space.id,
                                schema.as_str()
                            )),
                            Err(err) => errors.push(format!(
                                "{}: space `{}` schema check failed: {err}",
                                b.config.id, space.id
                            )),
                        }
                    }
                }
                Some(Err(err)) => {
                    match err {
                        umbel_store::StoreError::NotFound => naming_key_not_found = true,
                        umbel_store::StoreError::Unavailable { .. } => {
                            naming_key_unavailable = true;
                        }
                        _ => {}
                    }
                    errors.push(format!(
                        "{}: cannot load keyring naming key to inspect configured space RLS: {err}",
                        b.config.id
                    ));
                }
                None => errors.push(format!(
                    "{}: keyring unavailable; cannot inspect configured space RLS",
                    b.config.id
                )),
            }
        }
        match check_rls(&b.pool, &schemas) {
            Ok(report) if report.is_ok() => {}
            Ok(report) => missing.push(format!("{}: {}", b.config.id, report.missing.join(", "))),
            Err(err) => errors.push(format!("{}: {err}", b.config.id)),
        }
    }
    if !errors.is_empty() {
        let suggestion = if naming_key_not_found {
            "Restore the original keyring naming key from your keyring backup; do not run store-init on an initialized deployment, as a fresh naming key derives different space schema names."
        } else if naming_key_unavailable {
            "Check [keyring] and [keyring.key_service] connectivity and retry."
        } else {
            "Ensure every assigned backend is reachable and the runtime role can inspect pg_catalog RLS metadata."
        };
        Check::fail("backends.rls", errors.join("; "), suggestion)
    } else if !missing.is_empty() {
        Check::fail(
            "backends.rls",
            format!("forced RLS or policy violations: {}", missing.join("; ")),
            "Initialize any uninitialized new backend or restore forced RLS and exact Umbel policies with admin credentials.",
        )
    } else {
        Check::pass(
            "backends.rls",
            "every Umbel table has forced row-level security and exact Umbel policies",
        )
    }
}

fn check_keyring(
    config: &Config,
    live: &[LiveBackend<'_>],
    opened: Option<&Result<super::postgres::OpenedKeyring, umbel_store::StoreError>>,
    now_ms: i64,
) -> (Check, Check, Check, Check, Check) {
    let Some(kr_cfg) = &config.backends.keyring else {
        let msg = "no [keyring] configured";
        return (
            Check::skip("keyring.opens", msg),
            Check::skip("keyring.separate", msg),
            Check::skip("keyring.key_service", msg),
            Check::skip("keyring.root_age", msg),
            Check::skip("keyring.backup", msg),
        );
    };

    let kr = match opened {
        Some(Ok(kr)) => kr,
        Some(Err(err)) => {
            let opens = Check::fail(
                "keyring.opens",
                format!("cannot open keyring: {err}"),
                "Check [keyring] connection/path, run `umbel call store-init` if uninitialized, and verify key-service availability.",
            );
            let skip = |id: &str| Check::skip(id, "needs an open keyring");
            return (
                opens,
                skip("keyring.separate"),
                skip("keyring.key_service"),
                skip("keyring.root_age"),
                skip("keyring.backup"),
            );
        }
        None => unreachable!("config.backends.keyring is Some"),
    };

    let opens = Check::pass(
        "keyring.opens",
        match kr_cfg {
            KeyringConfig::Files => "file keyring opens and passes state validation",
            KeyringConfig::Postgres { .. } => "PostgreSQL keyring opens at schema version 1",
        },
    );

    // keyring.separate
    let separate = match (kr_cfg, &kr.pg_pool) {
        (KeyringConfig::Files, _) => Check::pass(
            "keyring.separate",
            "single-machine file keyring is stored locally under state/keys/keyring/",
        ),
        (KeyringConfig::Postgres { .. }, Some(kr_pool)) => {
            if live.is_empty() {
                Check::skip(
                    "keyring.separate",
                    "no reachable PostgreSQL content backend to compare system_identifier against",
                )
            } else {
                let mut problems = Vec::new();
                for b in live {
                    if let Err(err) = check_keyring_separation(&b.pool, kr_pool) {
                        problems.push(format!("{}: {err}", b.config.id));
                    }
                }
                if problems.is_empty() {
                    Check::pass(
                        "keyring.separate",
                        "keyring cluster has a distinct pg_control_system() system_identifier from every content cluster under the runtime role",
                    )
                } else {
                    Check::fail(
                        "keyring.separate",
                        problems.join("; "),
                        "Host the keyring on a separate PostgreSQL cluster, and ensure the runtime role holds `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system()`.",
                    )
                }
            }
        }
        (KeyringConfig::Postgres { .. }, None) => Check::fail(
            "keyring.separate",
            "PostgreSQL keyring pool unavailable",
            "Check [keyring] connection settings.",
        ),
    };

    // keyring.key_service
    let key_service = check_key_service(kr_cfg, &kr.keyring, kr.key_service.as_ref());

    // keyring.root_age & keyring.backup
    let (root_age, backup) = match kr.keyring.backend().root_key_info() {
        Ok(info) => {
            let age_days = (now_ms - info.created_at_ms).max(0) / MS_PER_DAY;
            let age_check = if age_days > ROOT_KEY_MAX_AGE_DAYS {
                Check::warn(
                    "keyring.root_age",
                    format!(
                        "keyring root key is {age_days} days old (threshold: {ROOT_KEY_MAX_AGE_DAYS} days)"
                    ),
                    "Rotate the keyring root key (`store-root-rotate`) with keyring admin credentials.",
                )
            } else {
                Check::pass(
                    "keyring.root_age",
                    format!("keyring root key age is {age_days} day(s)"),
                )
            };
            let backup_check = match info.last_verified_at_ms {
                Some(verified_ms) => {
                    let age_ms = (now_ms - verified_ms).max(0);
                    let age_days = age_ms / MS_PER_DAY;
                    let msg = if age_days >= 1 {
                        format!("keyring backup copy verified {age_days} day(s) ago")
                    } else {
                        let age_hours = age_ms / MS_PER_HOUR;
                        format!("keyring backup copy verified {age_hours} hour(s) ago")
                    };
                    Check::pass("keyring.backup", msg)
                }
                None => Check::warn(
                    "keyring.backup",
                    "no keyring backup copy has been verified yet",
                    "Back up the keyring separately from the content database and verify it (`store-keyring-verify`).",
                ),
            };
            (age_check, backup_check)
        }
        Err(err) => (
            Check::fail(
                "keyring.root_age",
                format!("cannot read keyring root key info: {err}"),
                "Run `umbel call store-init` if the keyring is not initialized.",
            ),
            Check::fail(
                "keyring.backup",
                format!("cannot read keyring backup state: {err}"),
                "Run `umbel call store-init` if the keyring is not initialized.",
            ),
        ),
    };

    (opens, separate, key_service, root_age, backup)
}

fn check_key_service(
    kr_cfg: &KeyringConfig,
    keyring: &Keyring,
    ks: Option<&Arc<dyn KeyService>>,
) -> Check {
    match kr_cfg {
        KeyringConfig::Files => Check::pass(
            "keyring.key_service",
            "file keyring uses local key files (single-machine mode)",
        ),
        KeyringConfig::Postgres { .. } => {
            let Some(ks) = ks else {
                return Check::fail(
                    "keyring.key_service",
                    "a postgres keyring requires a configured [keyring.key_service] (D149)",
                    "Configure [keyring.key_service] with a hardware/KMS PKCS#11 provider.",
                );
            };
            let desc = ks.descriptor();
            if let Some(fail) = check_software_token_policy(&desc, cfg!(feature = "testkit")) {
                return fail;
            }
            match keyring.backend().root_key_info() {
                Ok(info) => {
                    if let Some(handle) = info.handle {
                        match ks.state(&handle) {
                            Ok(KeyState::Active) => Check::pass(
                                "keyring.key_service",
                                format!(
                                    "key service `{}` ({}) active, root key non-extractable (deletion delay {}d)",
                                    desc.product, desc.manufacturer, desc.deletion_delay_days
                                ),
                            ),
                            Ok(other) => Check::fail(
                                "keyring.key_service",
                                format!("root key `{handle}` is not active ({other:?})"),
                                "Restore or rotate the keyring root key.",
                            ),
                            Err(err) => Check::fail(
                                "keyring.key_service",
                                format!("root key verification failed: {err}"),
                                "Replace any extractable key with a freshly generated non-extractable key (`CKA_NEVER_EXTRACTABLE = true`).",
                            ),
                        }
                    } else {
                        Check::fail(
                            "keyring.key_service",
                            "postgres keyring has no root key handle",
                            "Run `umbel call store-init` to initialize the keyring root key.",
                        )
                    }
                }
                Err(err) => Check::fail(
                    "keyring.key_service",
                    format!("cannot read root key handle from keyring: {err}"),
                    "Run `umbel call store-init` to initialize the keyring.",
                ),
            }
        }
    }
}

fn check_store_epochs(
    config: &Config,
    live: &[LiveBackend<'_>],
    keyring: Option<&Arc<Keyring>>,
    now_ms: i64,
) -> Check {
    if live.is_empty() {
        return Check::skip("store.epochs", "no reachable PostgreSQL backend");
    }
    if live.iter().all(|b| !b.schema_ok) {
        return Check::skip("store.epochs", "needs initialized backend schema");
    }
    let Some(keyring) = keyring else {
        return Check::skip("store.epochs", "needs an open keyring");
    };
    let has_pg_spaces = !config.backends.space_backends.is_empty();
    let naming_key = match keyring.load_long_lived_key(NAMING_KEY) {
        Ok(nk) => nk,
        Err(err) => {
            if has_pg_spaces {
                let suggestion = match err {
                    umbel_store::StoreError::NotFound => {
                        "Restore the original keyring naming key from your keyring backup; do not run store-init on an initialized deployment, as a fresh naming key derives different space schema names."
                    }
                    umbel_store::StoreError::Unavailable { .. } => {
                        "Check [keyring] and [keyring.key_service] connectivity and retry."
                    }
                    _ => "Inspect keyring permissions and integrity, then re-run workspace-doctor.",
                };
                return Check::fail(
                    "store.epochs",
                    format!("cannot load keyring naming key to inspect space epochs: {err}"),
                    suggestion,
                );
            }
            return Check::skip("store.epochs", "naming key is not yet provisioned");
        }
    };

    let mut fails = Vec::new();
    let mut warns = Vec::new();
    let mut checked = 0usize;

    for space in &config.spaces {
        let backend_id = config.backends.backend_of(&space.id);
        if backend_id == crate::workspace::EMBEDDED_BACKEND {
            continue;
        }
        let Some(b) = live.iter().find(|b| b.config.id == backend_id) else {
            fails.push(format!(
                "{}: assigned backend `{backend_id}` is unreachable; epochs not verified",
                space.id
            ));
            continue;
        };
        if !b.schema_ok {
            fails.push(format!(
                "{}: assigned backend `{backend_id}` has no initialized Umbel metadata schema; epochs not verified",
                space.id
            ));
            continue;
        }
        let schema = SchemaName::for_space(&naming_key, space.id.as_str());
        match space_schema_exists(&b.pool, &schema) {
            Ok(true) => {}
            Ok(false) => {
                fails.push(format!(
                    "{}: configured space schema `{}` does not exist on backend `{}`",
                    space.id,
                    schema.as_str(),
                    b.config.id
                ));
                continue;
            }
            Err(err) => {
                fails.push(format!("{}: {err}", space.id));
                continue;
            }
        }
        match inspect_space_epochs(&b.pool, keyring, &b.config.id, &schema) {
            Ok(diag) => {
                checked += 1;
                if !diag.retired_epochs_in_use.is_empty() {
                    let detail: Vec<String> = diag
                        .retired_epochs_in_use
                        .iter()
                        .map(|(ep, rows)| format!("epoch {ep} ({rows} row(s))"))
                        .collect();
                    fails.push(format!(
                        "{}: EpochInUse — retired epoch(s) still referenced: {}",
                        space.id,
                        detail.join(", ")
                    ));
                }
                let overdue_epochs = diag
                    .current_epoch_started_at
                    .map(|started| {
                        let elapsed_hours =
                            u64::try_from((now_ms - started).max(0) / MS_PER_HOUR).unwrap_or(0);
                        (elapsed_hours / b.config.rotate_hours.max(1)).saturating_sub(1)
                    })
                    .unwrap_or(0);
                let lag = diag.epochs_behind.max(overdue_epochs);
                if lag >= 4 {
                    fails.push(format!(
                        "{}: epoch rotation is {lag} epoch(s) late (current {}, live {:?}, {} row(s) below current)",
                        space.id, diag.current_epoch, diag.live_epochs, diag.rows_below_current
                    ));
                } else if lag >= 1 {
                    warns.push(format!(
                        "{}: epoch rotation is {lag} epoch(s) late (current {}, live {:?}, {} row(s) below current)",
                        space.id, diag.current_epoch, diag.live_epochs, diag.rows_below_current
                    ));
                }
            }
            Err(err) => fails.push(format!("{}: {err}", space.id)),
        }
    }

    if !fails.is_empty() {
        Check::fail(
            "store.epochs",
            fails.join("; "),
            "Run epoch rotation (`store-rekey`) to finish rewrapping rows and resolve any EpochInUse reference.",
        )
    } else if !warns.is_empty() {
        Check::warn(
            "store.epochs",
            warns.join("; "),
            "Ensure `umbel serve` is running or run `store-rekey` so epoch rotation catches up.",
        )
    } else if checked == 0 {
        Check::pass(
            "store.epochs",
            "no PostgreSQL space schemas initialized yet",
        )
    } else {
        Check::pass(
            "store.epochs",
            format!("{checked} PostgreSQL space(s) on current epoch with no overdue rotation"),
        )
    }
}

fn check_software_token_policy(desc: &KeyServiceDescriptor, allow_software: bool) -> Option<Check> {
    if desc.is_software_token && !allow_software {
        Some(Check::fail(
            "keyring.key_service",
            format!(
                "software token `{}` ({}) is refused outside testkit builds (section 4.7)",
                desc.product, desc.manufacturer
            ),
            "Use a hardware HSM or KMS-backed PKCS#11 provider for production deployments.",
        ))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doctor::CheckStatus;
    use umbel_store_postgres::KeyServiceKind;

    #[test]
    fn software_token_is_refused_outside_testkit_builds() {
        let softhsm = KeyServiceDescriptor {
            kind: KeyServiceKind::Pkcs11,
            product: "SoftHSM v2".to_owned(),
            manufacturer: "SoftHSM project".to_owned(),
            deletion_delay_days: 7,
            is_software_token: true,
        };
        let refused = check_software_token_policy(&softhsm, false);
        assert!(refused.is_some());
        let check = refused.unwrap_or_else(|| unreachable!());
        assert_eq!(check.id, "keyring.key_service");
        assert_eq!(check.status, CheckStatus::Fail);
        assert!(check.message.contains("software token"));
        assert!(check_software_token_policy(&softhsm, true).is_none());

        let hardware = KeyServiceDescriptor {
            is_software_token: false,
            ..softhsm
        };
        assert!(check_software_token_policy(&hardware, false).is_none());
    }
}
