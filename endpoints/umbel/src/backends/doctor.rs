//! Phase 6 doctor checks: `backends.*`, `keyring.*`, and `store.epochs` (phase 6 specification,
//! sections 4.2, 4.3, 4.5, 4.7, 4.10, 4.11 and 7.2; D134, D138, D149, D235).

use std::path::Path;
use std::sync::Arc;

use umbel_store::ServerInfo;
use umbel_store::conformance::CertificationScope;
use umbel_store_postgres::{
    DEFAULT_INSTANCE_LIVE_TTL_MS, KeyService, KeyServiceDescriptor, KeyState, Keyring, NAMING_KEY,
    PgPool, PgStateContext, SCHEMA_VERSION, STATE_SPACE_NAME, SchemaName, check_database_schemas,
    check_keyring_separation, check_rls, check_schema_version, check_server_support,
    check_state_rls, inspect_space_epochs, space_schema_exists, today_utc,
};

use super::cert::{CertFailure, verify_backend_certification};
use super::config_digest::{
    VerifiedBackendIdentity, bind_host_keys_digest, deployment_config_digest,
    has_configured_mounted_plugin, read_host_keys_digest_readonly,
};
use super::postgres::{connect_backend_runtime, open_keyring};
use super::state::{CLOCK_SKEW_WARN_MS, check_local_state_empty};
use crate::doctor::Check;
use crate::plugins::CompiledCatalog;
use crate::workspace::{BackendConfig, Config, Instances, KeyringConfig};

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

/// Run all 14 phase 6 doctor checks (`backends.*`, `keyring.*`, `store.epochs`, `deployment.*`).
pub(crate) fn checks(
    config: &Config,
    root: &Path,
    call_limits: Result<crate::workspace::CallLimits, String>,
    override_now_ms: Option<i64>,
    catalog: Option<&CompiledCatalog>,
    loaded_plugin_digests: Option<&std::collections::BTreeMap<String, serde_json::Value>>,
) -> Vec<Check> {
    let now_ms = override_now_ms.unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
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

    // 15–17. deployment.{local_state, config, clock} when shared or deployment.state is configured.
    if config.backends.instances == Instances::Shared || config.backends.state.is_some() {
        out.extend(check_deployment(
            config,
            root,
            call_limits,
            &live,
            opened_kr.map(|k| &k.keyring),
            opened_kr.and_then(|k| k.pg_pool.as_ref()),
            override_now_ms,
            catalog,
            loaded_plugin_digests,
        ));
    }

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

    // Account for `deployment.state` when configured so `backends.rls` never passes while skipping
    // `@state` on an unreachable or uninitialized backend.
    if let Some(state_backend_id) = config.backends.state.as_deref() {
        match live.iter().find(|b| b.config.id == state_backend_id) {
            None => errors.push(format!(
                "@state: assigned backend `{state_backend_id}` is unreachable; state RLS not verified"
            )),
            Some(b) if !b.schema_ok => missing.push(format!(
                "@state: assigned backend `{state_backend_id}` has no initialized Umbel metadata schema; state RLS not verified"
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
        let has_state = config.backends.state.as_deref() == Some(b.config.id.as_str());
        let mut schemas = Vec::new();
        let mut state_schema: Option<SchemaName> = None;
        if !configured_spaces.is_empty() || has_state {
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
                    if has_state {
                        let schema = SchemaName::for_space(nk, STATE_SPACE_NAME);
                        match space_schema_exists(&b.pool, &schema) {
                            Ok(true) => state_schema = Some(schema),
                            Ok(false) => missing.push(format!(
                                "{}: configured @state schema `{}` is missing",
                                b.config.id,
                                schema.as_str()
                            )),
                            Err(err) => errors.push(format!(
                                "{}: @state schema check failed: {err}",
                                b.config.id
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
        if let Some(st_schema) = &state_schema {
            match check_state_rls(&b.pool, st_schema) {
                Ok(report) if report.is_ok() => {}
                Ok(report) => missing.push(format!(
                    "{} (@state): {}",
                    b.config.id,
                    report.missing.join(", ")
                )),
                Err(err) => errors.push(format!("{} (@state): {err}", b.config.id)),
            }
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
            KeyringConfig::Files => "file keyring opens and passes state validation".to_owned(),
            KeyringConfig::Postgres { .. } => format!(
                "PostgreSQL keyring opens at schema version {}",
                umbel_store_postgres::KEYRING_SCHEMA_VERSION
            ),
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
                    "Run `umbel call store-root-rotate` with keyring admin credentials.",
                )
            } else {
                Check::pass(
                    "keyring.root_age",
                    format!("keyring root key age is {age_days} day(s)"),
                )
            };
            let backup_check = if info.pending_host_rotation {
                Check::warn(
                    "keyring.backup",
                    "interrupted files host-key rotation detected (pendingHostRotation); backup verification is blocked until rotation finishes",
                    "Complete host-key rotation with `umbel call store-rekey hostKeys=true`, then take and verify a fresh keyring backup with `umbel call store-keyring-verify from=<path>`.",
                )
            } else {
                match info.last_verified_at_ms {
                    Some(verified_ms) if verified_ms < info.created_at_ms => Check::warn(
                        "keyring.backup",
                        "keyring backup verification predates the current root key",
                        "Back up the keyring after the root rotation and verify it with `umbel call store-keyring-verify from=<path>`.",
                    ),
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
                        "Back up the keyring separately from the content database and verify it with `umbel call store-keyring-verify from=<path>`.",
                    ),
                }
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
    let has_pg_spaces =
        !config.backends.space_backends.is_empty() || config.backends.state.is_some();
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
                record_epoch_diagnostics(
                    space.id.as_str(),
                    &diag,
                    now_ms,
                    b.config.rotate_hours,
                    &mut fails,
                    &mut warns,
                );
            }
            Err(err) => fails.push(format!("{}: {err}", space.id)),
        }
    }

    // Also inspect `@state` epoch status when `deployment.state` is configured.
    if let Some(state_backend_id) = config.backends.state.as_deref() {
        match live.iter().find(|b| b.config.id == state_backend_id) {
            None => fails.push(format!(
                "@state: assigned backend `{state_backend_id}` is unreachable; epochs not verified"
            )),
            Some(b) if !b.schema_ok => fails.push(format!(
                "@state: assigned backend `{state_backend_id}` has no initialized Umbel metadata schema; epochs not verified"
            )),
            Some(b) => {
                let schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
                match space_schema_exists(&b.pool, &schema) {
                    Ok(true) => {
                        let ctx = PgStateContext::new(
                            b.pool.clone(),
                            Arc::clone(keyring),
                            b.config.id.clone(),
                            schema,
                            b.config.rotate_hours,
                        );
                        let res = crate::store::run_off_runtime(|| {
                            let admin = ctx.key_admin();
                            let _ = admin.verify_current_epoch_readonly()?;
                            admin.inspect_epochs()
                        });
                        match res {
                            Ok(diag) => {
                                checked += 1;
                                record_epoch_diagnostics(
                                    "@state",
                                    &diag,
                                    now_ms,
                                    b.config.rotate_hours,
                                    &mut fails,
                                    &mut warns,
                                );
                            }
                            Err(err) => fails.push(format!("@state: {err}")),
                        }
                    }
                    Ok(false) => fails.push(format!(
                        "@state: configured @state schema `{}` does not exist on backend `{}`",
                        schema.as_str(),
                        b.config.id
                    )),
                    Err(err) => fails.push(format!("@state: {err}")),
                }
            }
        }
    }

    if !fails.is_empty() {
        Check::fail(
            "store.epochs",
            fails.join("; "),
            "Run `umbel call store-rekey all=true` to finish rewrapping rows and resolve any EpochInUse reference.",
        )
    } else if !warns.is_empty() {
        Check::warn(
            "store.epochs",
            warns.join("; "),
            "Ensure `umbel serve` is running or run `umbel call store-rekey all=true` so epoch rotation catches up.",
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

fn record_epoch_diagnostics(
    label: &str,
    diag: &umbel_store_postgres::SpaceEpochDiagnostics,
    now_ms: i64,
    rotate_hours: u64,
    fails: &mut Vec<String>,
    warns: &mut Vec<String>,
) {
    if !diag.retired_epochs_in_use.is_empty() {
        let detail: Vec<String> = diag
            .retired_epochs_in_use
            .iter()
            .map(|(ep, rows)| format!("epoch {ep} ({rows} row(s))"))
            .collect();
        fails.push(format!(
            "{label}: EpochInUse — retired epoch(s) still referenced: {}",
            detail.join(", ")
        ));
    }
    let overdue_epochs = diag
        .current_epoch_started_at
        .map(|started| {
            let elapsed_hours = u64::try_from((now_ms - started).max(0) / MS_PER_HOUR).unwrap_or(0);
            (elapsed_hours / rotate_hours.max(1)).saturating_sub(1)
        })
        .unwrap_or(0);
    let lag = diag.epochs_behind.max(overdue_epochs);
    if lag >= 4 {
        fails.push(format!(
            "{label}: epoch rotation is {lag} epoch(s) late (current {}, live {:?}, {} row(s) below current)",
            diag.current_epoch, diag.live_epochs, diag.rows_below_current
        ));
    } else if lag >= 1 {
        warns.push(format!(
            "{label}: epoch rotation is {lag} epoch(s) late (current {}, live {:?}, {} row(s) below current)",
            diag.current_epoch, diag.live_epochs, diag.rows_below_current
        ));
    }
}

/// Shared-deployment checks: `deployment.local_state`, `deployment.config`, and `deployment.clock`
/// (phase 6 specification, sections 5.4, 5.5, 5.6 and 7.2).
#[allow(clippy::too_many_arguments)]
fn check_deployment(
    config: &Config,
    root: &Path,
    call_limits: Result<crate::workspace::CallLimits, String>,
    live: &[LiveBackend<'_>],
    keyring: Option<&Arc<Keyring>>,
    keyring_pool: Option<&PgPool>,
    override_now_ms: Option<i64>,
    catalog: Option<&CompiledCatalog>,
    loaded_plugin_digests: Option<&std::collections::BTreeMap<String, serde_json::Value>>,
) -> [Check; 3] {
    // 1. deployment.local_state
    let local_state = if config.backends.instances == Instances::Shared {
        let leftovers = check_local_state_empty(root);
        if leftovers.is_empty() {
            Check::pass(
                "deployment.local_state",
                "no local host-state files present in shared deployment",
            )
        } else {
            Check::fail(
                "deployment.local_state",
                format!(
                    "local state files present in shared deployment: {}",
                    leftovers.join(", ")
                ),
                "Migrate local state with `umbel store move --state --to <backend>` while `deployment.instances = \"single\"`, or remove stale local state files before starting in shared mode.",
            )
        }
    } else {
        Check::pass(
            "deployment.local_state",
            "single-instance deployment permits local state files",
        )
    };

    let Some(state_backend_id) = config.backends.state.as_deref() else {
        return [
            local_state,
            Check::skip("deployment.config", "no deployment.state configured"),
            Check::skip("deployment.clock", "no deployment.state configured"),
        ];
    };
    let Some(backend) = live.iter().find(|b| b.config.id == state_backend_id) else {
        return [
            local_state,
            Check::skip(
                "deployment.config",
                "deployment.state backend is unreachable",
            ),
            Check::skip(
                "deployment.clock",
                "deployment.state backend is unreachable",
            ),
        ];
    };
    if !backend.schema_ok {
        return [
            local_state,
            Check::skip(
                "deployment.config",
                "deployment.state backend schema is not initialized",
            ),
            Check::skip(
                "deployment.clock",
                "deployment.state backend schema is not initialized",
            ),
        ];
    }
    let Some(keyring) = keyring else {
        return [
            local_state,
            Check::skip(
                "deployment.config",
                "needs an open keyring to inspect @state deployment instances",
            ),
            Check::skip(
                "deployment.clock",
                "needs an open keyring to inspect @state clock",
            ),
        ];
    };
    let naming_key = match keyring.load_long_lived_key(NAMING_KEY) {
        Ok(nk) => nk,
        Err(err) => {
            return [
                local_state,
                Check::fail(
                    "deployment.config",
                    format!("cannot load keyring naming key to inspect @state: {err}"),
                    "Restore the keyring naming key or run `umbel call store-init` on a new deployment.",
                ),
                Check::skip("deployment.clock", "needs keyring naming key"),
            ];
        }
    };
    let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
    match space_schema_exists(&backend.pool, &state_schema) {
        Ok(true) => {}
        Ok(false) => {
            return [
                local_state,
                Check::fail(
                    "deployment.config",
                    format!(
                        "@state schema `{}` does not exist on backend `{state_backend_id}`",
                        state_schema.as_str()
                    ),
                    "Run `umbel call store-init` to provision the @state schema.",
                ),
                Check::skip("deployment.clock", "@state schema is not initialized"),
            ];
        }
        Err(err) => {
            return [
                local_state,
                Check::fail(
                    "deployment.config",
                    format!("@state schema lookup failed: {err}"),
                    "Check state backend connectivity and runtime role permissions.",
                ),
                Check::skip("deployment.clock", "@state schema lookup failed"),
            ];
        }
    }

    let ctx = PgStateContext::new(
        backend.pool.clone(),
        Arc::clone(keyring),
        backend.config.id.clone(),
        state_schema,
        backend.config.rotate_hours,
    );
    let mut backend_identities = std::collections::BTreeMap::new();
    let mut identity_err: Option<String> = None;
    for b in live {
        match crate::store::run_off_runtime(|| b.pool.probe_database_identity()) {
            Ok((system_identifier, database)) => {
                backend_identities.insert(
                    b.config.id.clone(),
                    VerifiedBackendIdentity {
                        system_identifier,
                        database,
                    },
                );
            }
            Err(err) => {
                identity_err = Some(format!(
                    "backend `{}` identity probe failed: {err}",
                    b.config.id
                ));
                break;
            }
        }
    }
    let keyring_identity = match (identity_err.as_ref(), keyring_pool) {
        (None, Some(pool)) => {
            match crate::store::run_off_runtime(|| pool.probe_database_identity()) {
                Ok((system_identifier, database)) => Some(VerifiedBackendIdentity {
                    system_identifier,
                    database,
                }),
                Err(err) => {
                    identity_err = Some(format!("keyring identity probe failed: {err}"));
                    None
                }
            }
        }
        _ => None,
    };
    let my_version = env!("CARGO_PKG_VERSION");

    // 2. deployment.config — check local config validity (`call_limits`, backend identities) BEFORE
    //    skipping offline mounted-plugin peer comparison so invalid limits are never hidden by SKIP.
    let config_check = match call_limits {
        Err(parse_err) => Check::fail(
            "deployment.config",
            format!("cannot compute canonical deployment configuration digest: {parse_err}"),
            "Fix [limits] compiled_calls / compiled_timeout_ms in umbel.toml and re-run workspace-doctor.",
        ),
        Ok(_)
            if loaded_plugin_digests.is_none()
                && has_configured_mounted_plugin(config, root, catalog) =>
        {
            Check::skip(
                "deployment.config",
                "offline doctor lacks live mounted-plugin schemas needed to compare against shared peers; run workspace-doctor on a sealed host",
            )
        }
        Ok(_) if identity_err.is_some() => Check::fail(
            "deployment.config",
            format!(
                "cannot compute canonical deployment configuration digest: {}",
                identity_err.as_deref().unwrap_or_default()
            ),
            "Ensure all assigned backends, keyring, gateway keys, and plugins are valid and reachable.",
        ),
        Ok(limits) => match deployment_config_digest(
            config,
            root,
            limits,
            &backend_identities,
            keyring_identity.as_ref(),
            catalog,
            loaded_plugin_digests,
            #[cfg(feature = "auth")]
            None,
            #[cfg(feature = "auth")]
            None,
            #[cfg(feature = "auth")]
            None,
        )
        .map_err(|e| e.to_string())
        {
            Err(err) => Check::fail(
                "deployment.config",
                format!("cannot compute canonical deployment configuration digest: {err}"),
                "Ensure all assigned backends, keyring, gateway keys, and plugins are valid and reachable.",
            ),
            Ok(ref base_digest) => match crate::store::run_off_runtime(|| {
                // Verify all durable `move-receipt:*` and `host-keys:sealed` anchors first so
                // doctor never reports PASS when a missing or rolled-back signing key would fail
                // startup even with zero live peers (Opus I2 + Astra I1).
                ctx.key_admin().verify_all_move_receipt_keys()?;
                match read_host_keys_digest_readonly(ctx.keyring())? {
                    Some(keys_digest) => {
                        let bound = bind_host_keys_digest(base_digest, &keys_digest);
                        ctx.deployment_registry().check_peers_compatible(
                            my_version,
                            &bound,
                            DEFAULT_INSTANCE_LIVE_TTL_MS,
                        )
                    }
                    None => {
                        let peers = ctx
                            .deployment_registry()
                            .list_live_instances(DEFAULT_INSTANCE_LIVE_TTL_MS)?;
                        if !peers.is_empty() {
                            return Err(umbel_store::StoreError::Corrupt(
                                "live peer instance(s) are registered while one or more `host:*` keys are missing from the keyring"
                                    .to_owned(),
                            ));
                        }
                        Ok(peers)
                    }
                }
            }) {
                Ok(peers) => Check::pass(
                    "deployment.config",
                    if peers.is_empty() {
                        "no live peer instances registered; configuration digest verified"
                            .to_owned()
                    } else {
                        format!(
                            "{} live peer instance(s) match configuration digest and binary version compatibility",
                            peers.len()
                        )
                    },
                ),
                Err(err) => Check::fail(
                    "deployment.config",
                    err.to_string(),
                    "Deploy the same umbel.toml and compatible Umbel binary versions (within one minor release) across all instances in this shared deployment.",
                ),
            },
        },
    };

    // 3. deployment.clock (warn when |local - db| > 5_000 ms, section 5.4).
    // In production (`override_now_ms == None`), sample the local wall clock right alongside the
    // database query via `clock_skew_ms()` so earlier diagnostic checks never count as skew.
    let skew_result = crate::store::run_off_runtime(|| match override_now_ms {
        Some(fixed_ms) => ctx
            .query_db_clock_ms()
            .map(|db_ms| fixed_ms.saturating_sub(db_ms)),
        None => ctx
            .deployment_registry()
            .clock_skew_ms()
            .map(|(_, _, skew)| skew),
    });
    let clock_check = match skew_result {
        Ok(skew_ms) => {
            if skew_ms.abs() > CLOCK_SKEW_WARN_MS {
                Check::warn(
                    "deployment.clock",
                    format!(
                        "local host clock differs from state database clock by {skew_ms} ms (threshold: +/-{CLOCK_SKEW_WARN_MS} ms)"
                    ),
                    "Synchronize this machine's NTP clock with the PostgreSQL state server (section 5.4).",
                )
            } else {
                Check::pass(
                    "deployment.clock",
                    format!("host clock within {skew_ms} ms of PostgreSQL clock_timestamp()"),
                )
            }
        }
        Err(err) => Check::fail(
            "deployment.clock",
            format!("cannot read PostgreSQL clock_timestamp(): {err}"),
            "Check state backend connectivity and retry.",
        ),
    };

    [local_state, config_check, clock_check]
}

/// Inspect `journal.readable` and `events.consistent` directly against the PostgreSQL `@state`
/// event log when `deployment.instances = "shared"`, instead of checking local `state/` files.
pub(crate) fn shared_journal_and_events_checks(
    config: &Config,
    root: &Path,
    spaces: Option<&[crate::workspace::SpaceId]>,
) -> [Check; 2] {
    let Some(state_id) = config.backends.state.as_deref() else {
        return [
            Check::fail(
                "journal.readable",
                "shared deployment has no deployment.state backend configured",
                "Configure deployment.state in umbel.toml.",
            ),
            Check::skip(
                "events.consistent",
                "no deployment.state backend configured",
            ),
        ];
    };
    let backend = match super::postgres::find_backend(config, state_id) {
        Ok(b) => b,
        Err(err) => {
            return [
                Check::fail(
                    "journal.readable",
                    format!("cannot locate state backend `{state_id}`: {err}"),
                    "Check [backends] and [deployment] in umbel.toml.",
                ),
                Check::skip("events.consistent", "state backend unavailable"),
            ];
        }
    };
    let pool = match super::postgres::connect_backend_runtime(config, root, backend) {
        Ok(p) => p,
        Err(err) => {
            return [
                Check::fail(
                    "journal.readable",
                    format!("cannot connect to shared state backend `{state_id}`: {err}"),
                    "Check PostgreSQL connectivity and runtime credentials.",
                ),
                Check::skip("events.consistent", "shared state backend unreachable"),
            ];
        }
    };
    let opened_kr = match super::postgres::open_keyring(config, root, false) {
        Ok(k) => k,
        Err(err) => {
            return [
                Check::fail(
                    "journal.readable",
                    format!("cannot open keyring to verify shared journal: {err}"),
                    "Check keyring availability and retry.",
                ),
                Check::skip("events.consistent", "keyring unavailable"),
            ];
        }
    };
    let naming = match opened_kr.keyring.load_long_lived_key(NAMING_KEY) {
        Ok(nk) => nk,
        Err(err) => {
            return [
                Check::fail(
                    "journal.readable",
                    format!("cannot load naming key for @state schema: {err}"),
                    "Run `umbel call store-init` to initialize the backend.",
                ),
                Check::skip("events.consistent", "naming key unavailable"),
            ];
        }
    };
    let state_schema = SchemaName::for_space(&naming, STATE_SPACE_NAME);
    match space_schema_exists(&pool, &state_schema) {
        Ok(true) => {}
        Ok(false) => {
            return [
                Check::fail(
                    "journal.readable",
                    format!(
                        "shared @state schema `{}` is not initialized",
                        state_schema.as_str()
                    ),
                    "Run `umbel call store-init` with admin credentials to provision @state.",
                ),
                Check::skip("events.consistent", "@state schema not initialized"),
            ];
        }
        Err(err) => {
            return [
                Check::fail(
                    "journal.readable",
                    format!("cannot inspect @state schema: {err}"),
                    "Check PostgreSQL connectivity and retry.",
                ),
                Check::skip("events.consistent", "@state schema inspection failed"),
            ];
        }
    }
    let ctx = PgStateContext::new(
        pool,
        Arc::clone(&opened_kr.keyring),
        state_id.to_owned(),
        state_schema,
        backend.rotate_hours,
    );
    let log = umbel_store_postgres::PgEventLog::new(ctx, Arc::new(crate::events::HostProjection));
    let space_names: Option<Vec<String>> =
        spaces.map(|list| list.iter().map(|sp| sp.as_str().to_owned()).collect());
    let report = match log.verify_consistency_snapshot(space_names.as_deref(), |view| {
        crate::events::entry_of(view).map(|_| ())
    }) {
        Ok(report) => report,
        Err(err) => {
            return [
                Check::fail(
                    "journal.readable",
                    format!("shared PostgreSQL journal cannot be read: {err}"),
                    "Inspect @state journal integrity and run `umbel call event-rebuild` if needed.",
                ),
                Check::skip("events.consistent", "shared journal unreadable"),
            ];
        }
    };
    if let Some(err) = report.journal_error {
        return [
            Check::fail(
                "journal.readable",
                format!("shared PostgreSQL journal cannot be read: {err}"),
                "Inspect @state journal integrity and run `umbel call event-rebuild` if needed.",
            ),
            Check::skip("events.consistent", "shared journal unreadable"),
        ];
    }
    let journal_check = Check::pass(
        "journal.readable",
        format!(
            "shared PostgreSQL journal readable ({} retained entries)",
            report.journal_entries
        ),
    );
    let Some(spaces) = spaces else {
        return [
            journal_check,
            Check::skip("events.consistent", "no declared spaces"),
        ];
    };
    if let Some(err) = report.events_error {
        return [
            journal_check,
            Check::fail(
                "events.consistent",
                err,
                "Run `umbel call event-rebuild` to rebuild event streams from the shared journal.",
            ),
        ];
    }
    let events_check = Check::pass(
        "events.consistent",
        format!(
            "shared PostgreSQL event streams consistent across {} space(s) ({} events)",
            spaces.len(),
            report.total_events
        ),
    );
    [journal_check, events_check]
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
