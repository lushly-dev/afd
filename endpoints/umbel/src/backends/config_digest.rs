//! Shared-deployment canonical peer configuration digest (phase 6 specification, section 5.6).
//!
//! Combines:
//! 1. [`Config::canonical_peer_json`] (exhaustive destructuring of `Config`),
//! 2. Verified PostgreSQL cluster (`system_identifier`) and database (`current_database()`)
//!    identities for every assigned backend alias (`deployment.state`, every space's backend, and
//!    the PostgreSQL keyring if configured),
//! 3. Canonical fingerprint of the gateway's effective JWKS verification keys when
//!    `auth.mode = "gateway"`, and
//! 4. SHA-256 digests of every enabled plugin's manifest and component `.wasm` artifact.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use umbel_store::{StoreError, canonical_json};
use umbel_store_postgres::encode_hex;

use crate::plugins::{
    AssetFiles, CompiledCatalog, DirFiles, MANIFEST_FILE, Manifest, PluginFiles, ResolvedSource,
    compute_plugin_artifact_entry, resolve_source,
};
use crate::workspace::{Config, EMBEDDED_BACKEND, KeyringConfig};

use super::postgres::PgBackendHub;

/// Verified PostgreSQL cluster and database identity for one backend alias.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VerifiedBackendIdentity {
    pub(crate) system_identifier: String,
    pub(crate) database: String,
}

/// Probe verified `(system_identifier, current_database())` for every PostgreSQL backend alias
/// assigned by `config` (`deployment.state` and every non-embedded `space.backend`), plus the
/// PostgreSQL keyring database when `[keyring]` uses PostgreSQL.
pub(crate) fn collect_verified_backend_identities(
    config: &Config,
    pg_hub: &PgBackendHub,
) -> Result<
    (
        BTreeMap<String, VerifiedBackendIdentity>,
        Option<VerifiedBackendIdentity>,
    ),
    StoreError,
> {
    let mut aliases = BTreeSet::new();
    if let Some(state_id) = config.backends.state.as_deref()
        && state_id != EMBEDDED_BACKEND
    {
        aliases.insert(state_id.to_owned());
    }
    for sp in &config.spaces {
        let bk = config.backends.backend_of(&sp.id);
        if bk != EMBEDDED_BACKEND {
            aliases.insert(bk.to_owned());
        }
    }

    let mut out = BTreeMap::new();
    for alias in aliases {
        let pool = pg_hub.pool_for(&alias)?;
        let (system_identifier, database) = pool.probe_database_identity()?;
        out.insert(
            alias,
            VerifiedBackendIdentity {
                system_identifier,
                database,
            },
        );
    }

    let keyring_id = if matches!(
        config.backends.keyring,
        Some(KeyringConfig::Postgres { .. })
    ) {
        let (_, kr_pool, _) = pg_hub.keyring()?;
        let pool = kr_pool.ok_or_else(|| {
            StoreError::Invalid("PostgreSQL keyring pool unavailable for identity check".to_owned())
        })?;
        let (system_identifier, database) = pool.probe_database_identity()?;
        Some(VerifiedBackendIdentity {
            system_identifier,
            database,
        })
    } else {
        None
    };

    Ok((out, keyring_id))
}

fn sha256_prefixed(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    format!("sha256:{}", encode_hex(&digest))
}

/// Whether any configured plugin in `config.plugins.instances` is a mounted MCP plugin whose
/// effective tool schemas are only known when loaded by a live sealed host.
pub(crate) fn has_configured_mounted_plugin(
    config: &Config,
    workspace_root: &Path,
    catalog: Option<&CompiledCatalog>,
) -> bool {
    for inst in &config.plugins.instances {
        let Ok(resolved) =
            resolve_source(workspace_root, &inst.id, inst.source.as_deref(), catalog)
        else {
            continue;
        };
        let manifest_text = match resolved {
            ResolvedSource::Compiled { manifest, .. } => manifest,
            ResolvedSource::Directory { dir } => {
                let Ok(dir_files) = DirFiles::new(&dir) else {
                    continue;
                };
                let Ok(bytes) = dir_files.read(MANIFEST_FILE) else {
                    continue;
                };
                let Ok(text) = String::from_utf8(bytes) else {
                    continue;
                };
                text
            }
            ResolvedSource::Unresolved { .. } => continue,
        };
        if let Ok(parsed) = Manifest::parse(&manifest_text, &inst.id)
            && matches!(parsed.plugin.kind, crate::plugins::PluginKind::Mounted)
        {
            return true;
        }
    }
    false
}

/// Compute SHA-256 digests of every configured plugin instance's manifest, file-backed schemas
/// (for BOTH compiled plugins via `plugin.assets()` and directory plugins via `DirFiles`), and
/// (for component plugins) `.wasm` artifact. When `loaded_digests` contains an entry captured
/// during `plugins::load` from `RecordingFiles`, reuses that exact entry directly (zero double
/// read / zero TOCTOU).
fn plugin_artifact_digests(
    config: &Config,
    workspace_root: &Path,
    catalog: Option<&CompiledCatalog>,
    loaded_digests: Option<&BTreeMap<String, Value>>,
) -> Result<Vec<Value>, StoreError> {
    let mut entries = Vec::with_capacity(config.plugins.instances.len());
    for inst in &config.plugins.instances {
        if let Some(map) = loaded_digests {
            let entry = map.get(&inst.id).ok_or_else(|| {
                StoreError::Invalid(format!(
                    "missing live load outcome for configured plugin `{}` in deployment config digest",
                    inst.id
                ))
            })?;
            entries.push(entry.clone());
            continue;
        }
        let resolved = resolve_source(workspace_root, &inst.id, inst.source.as_deref(), catalog)
            .map_err(|err| {
                StoreError::Invalid(format!(
                    "failed to resolve plugin `{}` for deployment config digest: {}",
                    inst.id,
                    err.message()
                ))
            })?;
        let entry = match resolved {
            ResolvedSource::Compiled { id, manifest } => {
                let parsed =
                    Manifest::parse(&manifest, &format!("compiled:{id}")).map_err(|err| {
                        StoreError::Invalid(format!(
                            "parse compiled plugin `{id}` manifest for deployment config digest: {}",
                            err.message()
                        ))
                    })?;
                let assets = catalog.map_or(&[][..], |cat| cat.assets(&id));
                let files = AssetFiles::new(assets);
                compute_plugin_artifact_entry(
                    &inst.id,
                    Some(&id),
                    manifest.as_bytes(),
                    &parsed,
                    &files,
                )
                .map_err(|err| {
                    StoreError::Invalid(format!(
                        "digest compiled plugin `{}` artifacts for deployment config digest: {err}",
                        inst.id
                    ))
                })?
            }
            ResolvedSource::Directory { dir } => {
                let files = DirFiles::new(&dir).map_err(|err| {
                    StoreError::Io(format!(
                        "open plugin directory {} for deployment config digest: {err}",
                        dir.display()
                    ))
                })?;
                let manifest_bytes = files.read(MANIFEST_FILE).map_err(|err| {
                    StoreError::Io(format!(
                        "read plugin manifest {MANIFEST_FILE} in {} for deployment config digest: {err}",
                        dir.display()
                    ))
                })?;
                let text = String::from_utf8(manifest_bytes.clone()).map_err(|_| {
                    StoreError::Invalid(format!(
                        "plugin manifest {MANIFEST_FILE} in {} is not valid UTF-8",
                        dir.display()
                    ))
                })?;
                let parsed = Manifest::parse(&text, &dir.join(MANIFEST_FILE).display().to_string())
                    .map_err(|err| {
                        StoreError::Invalid(format!(
                            "parse plugin manifest in {} for deployment config digest: {}",
                            dir.display(),
                            err.message()
                        ))
                    })?;
                compute_plugin_artifact_entry(&inst.id, None, &manifest_bytes, &parsed, &files)
                    .map_err(|err| {
                        StoreError::Io(format!(
                            "digest plugin directory {} for deployment config digest: {err}",
                            dir.display()
                        ))
                    })?
            }
            ResolvedSource::Unresolved { id } => json!({
                "id": inst.id,
                "kind": "unresolved",
                "unresolvedId": id,
            }),
        };
        entries.push(entry);
    }
    entries.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    Ok(entries)
}

/// Compute canonical sorted SHA-256 digests of the effective X.509 DER trust roots for every
/// configured OAuth issuer that specifies `ca_file` (so peers with different CA roots disagree,
/// and peers pointing different local paths at the same roots agree). Reuses `preloaded_cas` when
/// provided so the live HTTP/OIDC TLS clients and the peer digest share one validated snapshot.
#[cfg(feature = "auth")]
fn issuer_ca_root_digests(
    config: &Config,
    workspace_root: &Path,
    preloaded_cas: Option<&crate::auth::fetch::PreloadedIssuerCas>,
) -> Result<BTreeMap<String, Vec<String>>, StoreError> {
    let mut out = BTreeMap::new();
    for issuer in &config.auth.issuers {
        let Some(ca_rel) = &issuer.ca_file else {
            continue;
        };
        let certs_owned;
        let certs: &[crate::auth::files::Certificate] = if let Some(snapshot) = preloaded_cas {
            snapshot
                .get(&issuer.alias)
                .map(Vec::as_slice)
                .ok_or_else(|| {
                    StoreError::Invalid(format!(
                        "auth.issuers.{}.ca_file missing from preloaded issuer CA snapshot",
                        issuer.alias
                    ))
                })?
        } else {
            let path = workspace_root.join(ca_rel);
            certs_owned = crate::auth::files::certificates(&path).map_err(|err| {
                StoreError::Invalid(format!(
                    "auth.issuers.{}.ca_file failed to load for deployment config digest: {err}",
                    issuer.alias
                ))
            })?;
            &certs_owned
        };
        let mut hashes: Vec<String> = certs
            .iter()
            .map(|c| sha256_prefixed(c.der.as_ref()))
            .collect();
        hashes.sort();
        hashes.dedup();
        out.insert(issuer.alias.clone(), hashes);
    }
    Ok(out)
}

/// Load and validate `[http.tls].client_ca` X.509 DER trust roots ONCE when
/// `client_auth = "ca"` so the exact same validated certificate bytes feed both
/// `deployment_config_digest` and the live `surfaces::http::tls` client-cert verifier (zero
/// TOCTOU across CA file rotation).
#[cfg(feature = "auth")]
pub(crate) fn load_http_tls_client_ca_der(
    config: &Config,
    workspace_root: &Path,
) -> Result<Option<Vec<Vec<u8>>>, StoreError> {
    let Some(tls) = &config.http.tls else {
        return Ok(None);
    };
    if tls.client_auth != crate::workspace::ClientAuth::Ca {
        return Ok(None);
    }
    let Some(ca_rel) = &tls.client_ca else {
        return Err(StoreError::Invalid(
            "http.tls.client_ca is required when http.tls.client_auth = \"ca\"".to_owned(),
        ));
    };
    let path = workspace_root.join(ca_rel);
    let certs = crate::auth::files::certificates(&path).map_err(|err| {
        StoreError::Invalid(format!(
            "http.tls.client_ca failed to load for deployment config digest: {err}"
        ))
    })?;
    let mut roots = tokio_rustls::rustls::RootCertStore::empty();
    for cert in &certs {
        roots.add(cert.der.clone()).map_err(|err| {
            StoreError::Invalid(format!(
                "http.tls.client_ca holds a certificate that cannot be a trust anchor: {err}"
            ))
        })?;
    }
    Ok(Some(
        certs.into_iter().map(|c| c.der.as_ref().to_vec()).collect(),
    ))
}

/// Compute canonical sorted SHA-256 digests of the effective X.509 DER client-CA trust roots when
/// `[http.tls]` enforces `client_auth = "ca"` so peers trusting different client CAs disagree while
/// peers pointing different machine-local paths at identical roots agree.
#[cfg(feature = "auth")]
fn http_tls_client_ca_root_digests(
    config: &Config,
    workspace_root: &Path,
    preloaded_client_ca_der: Option<&[Vec<u8>]>,
) -> Result<Vec<String>, StoreError> {
    let Some(tls) = &config.http.tls else {
        return Ok(Vec::new());
    };
    if tls.client_auth != crate::workspace::ClientAuth::Ca {
        return Ok(Vec::new());
    }
    let owned_loaded;
    let der_certs: &[Vec<u8>] = match preloaded_client_ca_der {
        Some(pre) => pre,
        None => {
            owned_loaded = load_http_tls_client_ca_der(config, workspace_root)?.unwrap_or_default();
            &owned_loaded
        }
    };
    let mut hashes: Vec<String> = der_certs
        .iter()
        .map(|der| sha256_prefixed(der.as_slice()))
        .collect();
    hashes.sort();
    hashes.dedup();
    Ok(hashes)
}

/// Compute the canonical SHA-256 deployment configuration digest shared across peers (section 5.6).
#[allow(clippy::too_many_arguments)]
pub(crate) fn deployment_config_digest(
    config: &Config,
    workspace_root: &Path,
    call_limits: crate::workspace::CallLimits,
    backend_identities: &BTreeMap<String, VerifiedBackendIdentity>,
    keyring_identity: Option<&VerifiedBackendIdentity>,
    catalog: Option<&CompiledCatalog>,
    loaded_plugin_digests: Option<&BTreeMap<String, Value>>,
    #[cfg(feature = "auth")] preloaded_gateway_keys: Option<&crate::auth::gateway::PinnedKeys>,
    #[cfg(feature = "auth")] preloaded_issuer_cas: Option<&crate::auth::fetch::PreloadedIssuerCas>,
    #[cfg(feature = "auth")] preloaded_http_client_ca_der: Option<&[Vec<u8>]>,
) -> Result<String, StoreError> {
    let mut assigned_identities = serde_json::Map::new();
    let mut required_aliases = BTreeSet::new();
    if let Some(state_id) = config.backends.state.as_deref()
        && state_id != EMBEDDED_BACKEND
    {
        required_aliases.insert(state_id);
    }
    for sp in &config.spaces {
        let bk = config.backends.backend_of(&sp.id);
        if bk != EMBEDDED_BACKEND {
            required_aliases.insert(bk);
        }
    }
    for alias in required_aliases {
        let id = backend_identities.get(alias).ok_or_else(|| {
            StoreError::Invalid(format!(
                "missing verified PostgreSQL identity for assigned backend alias `{alias}`"
            ))
        })?;
        assigned_identities.insert(
            alias.to_owned(),
            json!({
                "systemIdentifier": id.system_identifier,
                "database": id.database,
            }),
        );
    }

    let keyring_id_json = match (&config.backends.keyring, keyring_identity) {
        (Some(KeyringConfig::Postgres { .. }), Some(id)) => json!({
            "systemIdentifier": id.system_identifier,
            "database": id.database,
        }),
        (Some(KeyringConfig::Postgres { .. }), None) => {
            return Err(StoreError::Invalid(
                "missing verified PostgreSQL identity for [keyring]".to_owned(),
            ));
        }
        _ => Value::Null,
    };

    #[cfg(feature = "auth")]
    let gateway_keys_fingerprint: Value = if config.auth.mode == crate::workspace::AuthMode::Gateway
        && let Some(gw) = &config.auth.gateway
    {
        match preloaded_gateway_keys {
            Some(pinned) => Value::String(pinned.fingerprint()),
            None => {
                let pinned =
                    crate::auth::gateway::PinnedKeys::load(workspace_root, gw).map_err(|err| {
                        StoreError::Invalid(format!(
                            "auth.gateway.keys failed to load for deployment config digest: {err}"
                        ))
                    })?;
                Value::String(pinned.fingerprint())
            }
        }
    } else {
        Value::Null
    };
    #[cfg(not(feature = "auth"))]
    let gateway_keys_fingerprint = Value::Null;

    #[cfg(feature = "auth")]
    let issuer_ca_roots = serde_json::to_value(issuer_ca_root_digests(
        config,
        workspace_root,
        preloaded_issuer_cas,
    )?)
    .unwrap_or(Value::Null);
    #[cfg(not(feature = "auth"))]
    let issuer_ca_roots = Value::Null;

    #[cfg(feature = "auth")]
    let http_tls_client_ca_roots =
        http_tls_client_ca_root_digests(config, workspace_root, preloaded_http_client_ca_der)?;
    #[cfg(not(feature = "auth"))]
    let http_tls_client_ca_roots: Vec<String> = Vec::new();

    let plugin_digests =
        plugin_artifact_digests(config, workspace_root, catalog, loaded_plugin_digests)?;

    let payload = json!({
        "v": 12,
        "tasksProfile": "1.1",
        "config": config.canonical_peer_json(),
        "compiledLimits": {
            "compiledCalls": call_limits.compiled_calls,
            "compiledTimeoutMs": call_limits.compiled_timeout_ms,
        },
        "backendIdentities": assigned_identities,
        "keyringIdentity": keyring_id_json,
        "gatewayKeysFingerprint": gateway_keys_fingerprint,
        "issuerCaRoots": issuer_ca_roots,
        "httpTlsClientCaRoots": http_tls_client_ca_roots,
        "pluginArtifacts": plugin_digests,
    });

    let canonical = canonical_json(&payload);
    Ok(sha256_prefixed(canonical.as_bytes()))
}

/// Domain-separated SHA-256 fingerprint of the six shared host signing keys (never discloses raw
/// key material), used to bind a host's sealed signing-key bundle into peer admission so peers
/// with divergent in-memory keys after a keyring rollback can never register together.
pub(crate) fn host_keys_digest(keys: &crate::workspace::SharedHostKeys) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"umbel-shared-host-keys/v1\0");
    for (name, bytes) in [
        ("approval", keys.approval.as_slice()),
        ("confirmation", keys.confirmation.as_slice()),
        ("limits", keys.limits.as_slice()),
        ("cursor", keys.cursor.as_slice()),
        ("person", keys.person.as_slice()),
        ("relay", keys.relay.as_slice()),
    ] {
        hasher.update(name.as_bytes());
        hasher.update(b"\0");
        hasher.update((bytes.len() as u64).to_be_bytes());
        hasher.update(bytes);
    }
    format!("sha256:{}", encode_hex(&hasher.finalize()))
}

/// Per-key SHA-256 digest map (`"approval" -> "sha256:..."`, etc.) for all six shared host keys,
/// persisted in the AEAD-authenticated `@state` `host-keys:sealed` anchor so keyring rollbacks
/// are detected even when zero peers are serving.
pub(crate) fn host_keys_digest_map(
    keys: &crate::workspace::SharedHostKeys,
) -> std::collections::BTreeMap<String, String> {
    let mut out = std::collections::BTreeMap::new();
    for (name, bytes) in [
        ("approval", keys.approval.as_slice()),
        ("confirmation", keys.confirmation.as_slice()),
        ("limits", keys.limits.as_slice()),
        ("cursor", keys.cursor.as_slice()),
        ("person", keys.person.as_slice()),
        ("relay", keys.relay.as_slice()),
    ] {
        out.insert(name.to_owned(), sha256_prefixed(bytes));
    }
    out
}

/// Bind `keys_digest` (from [`host_keys_digest`]) onto a canonical `base_config_digest` for peer
/// admission and `workspace-doctor` comparison.
pub(crate) fn bind_host_keys_digest(base_config_digest: &str, keys_digest: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"umbel-deployment-admission/v1\0");
    hasher.update(base_config_digest.as_bytes());
    hasher.update(b"\0");
    hasher.update(keys_digest.as_bytes());
    format!("sha256:{}", encode_hex(&hasher.finalize()))
}

/// Read all six shared `host:*` keys strictly read-only from `keyring` and return their
/// [`host_keys_digest`], or `Ok(None)` if one or more keys are absent.
pub(crate) fn read_host_keys_digest_readonly(
    keyring: &std::sync::Arc<umbel_store_postgres::Keyring>,
) -> Result<Option<String>, StoreError> {
    use umbel_store::state::KeyStore as _;
    use zeroize::Zeroizing;

    let ks = umbel_store_postgres::PgKeyStore::new(std::sync::Arc::clone(keyring));
    let read = |name: &str| -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        Ok(ks
            .read_key(name)
            .map_err(|e| StoreError::Io(e.to_string()))?
            .map(Zeroizing::new))
    };
    let (Some(approval), Some(confirmation), Some(limits), Some(cursor), Some(person), Some(relay)) = (
        read("approval")?,
        read("confirmation")?,
        read("limits")?,
        read("cursor")?,
        read("person")?,
        read("relay")?,
    ) else {
        return Ok(None);
    };
    let keys = crate::workspace::SharedHostKeys {
        approval,
        confirmation,
        limits,
        cursor,
        person,
        relay,
    };
    Ok(Some(host_keys_digest(&keys)))
}

#[cfg(all(test, feature = "auth"))]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::plugins::{Asset, CompiledCatalog};
    use crate::workspace::{AuthMode, Config, ConfigFile};

    fn base_shared_toml(extra: &str) -> String {
        format!(
            r#"
config_version = 10
default_space = "main"

[principal]
local_id = "corp/ops"

[http]
bind = "127.0.0.1:0"
public_url = "https://umbel.example.com/mcp"
allowed_hosts = ["umbel.example.com"]

[deployment]
instances = "shared"
state = "pg"

[spaces.main]
backend = "pg"

[backends.pg]
kind = "postgres"
host = "pg.example.internal"
port = 5432
database = "umbel"
user = "umbel_rt"
password_file = "pg.pass"
admin_user = "umbel_admin"
admin_password_file = "pg_admin.pass"
ca_file = "pg_ca.pem"

[keyring]
kind = "postgres"
host = "kr.example.internal"
port = 5432
database = "keyring"
user = "kr_rt"
password_file = "kr.pass"
admin_user = "kr_admin"
admin_password_file = "kr_admin.pass"
ca_file = "kr_ca.pem"

[keyring.key_service]
kind = "pkcs11"
module = "libsofthsm2.so"
token_label = "umbel"
pin_file = "hsm.pin"
deletion_delay_days = 7
{extra}
"#
        )
    }

    fn parse_oauth_config(root: &Path, ca_rel: &str, client_id: &str) -> Config {
        let toml = base_shared_toml(&format!(
            r#"
[auth]
mode = "oauth"

[auth.namespaces.corp]

[auth.issuers.corp]
issuer = "https://idp.example.test"
access_tokens = true
namespace = "corp"
verify = "introspection"
ca_file = "{ca_rel}"

[auth.issuers.corp.introspection]
client_id = "{client_id}"
client_secret_env = "UMBEL_INTROSPECT_SECRET"
"#
        ));
        ConfigFile::parse(&toml)
            .expect("parse oauth config")
            .into_config(root)
            .expect("into oauth config")
    }

    fn write_self_signed_ca(path: &Path, cn: &str) {
        let cert = rcgen::generate_simple_self_signed(vec![cn.to_owned()]).expect("generate cert");
        std::fs::write(path, cert.cert.pem()).expect("write ca pem");
    }

    #[test]
    fn deployment_config_digest_covers_oauth_ca_roots_and_introspection_client_id() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        write_self_signed_ca(&dir_a.path().join("ca.pem"), "ca-a.example.test");
        write_self_signed_ca(&dir_b.path().join("ca.pem"), "ca-b.example.test");

        let (ids, kr) = identities();

        let cfg_a = parse_oauth_config(dir_a.path(), "ca.pem", "client-alpha");
        let cfg_b_client = parse_oauth_config(dir_a.path(), "ca.pem", "client-beta");
        let defaults = crate::workspace::CallLimits::default();

        let d_a = peer_digest(&cfg_a, dir_a.path());
        // Identical config + identical CA cert -> identical digest.
        let d_a_again = peer_digest(&cfg_a, dir_a.path());
        assert_eq!(d_a, d_a_again);

        // Astra #6: Preloaded issuer CA snapshot pins the exact validated certs even if `ca.pem`
        // is rotated on disk afterward!
        let now_s = chrono::Utc::now().timestamp();
        let snapshot_a =
            crate::auth::fetch::load_issuer_cas(&cfg_a, dir_a.path(), now_s).expect("load ca a");
        let d_snap = deployment_config_digest(
            &cfg_a,
            dir_b.path(), // dir_b has DIFFERENT ca.pem on disk!
            defaults,
            &ids,
            Some(&kr),
            None,
            None,
            None,
            Some(&snapshot_a),
            None,
        )
        .expect("digest using preloaded CA snapshot");
        assert_eq!(
            d_a, d_snap,
            "preloaded issuer CA snapshot must be used directly without re-reading disk"
        );

        // Astra #9: Different `compiled_calls` or `compiled_timeout_ms` -> DIFFERENT digest!
        let mut diff_calls = defaults;
        diff_calls.compiled_calls += 1;
        let d_calls = deployment_config_digest(
            &cfg_a,
            dir_a.path(),
            diff_calls,
            &ids,
            Some(&kr),
            None,
            None,
            None,
            None,
            None,
        )
        .expect("digest diff calls");
        assert_ne!(
            d_a, d_calls,
            "compiled_calls MUST affect deployment_config_digest"
        );
        let mut diff_timeout = defaults;
        diff_timeout.compiled_timeout_ms += 1000;
        let d_timeout = deployment_config_digest(
            &cfg_a,
            dir_a.path(),
            diff_timeout,
            &ids,
            Some(&kr),
            None,
            None,
            None,
            None,
            None,
        )
        .expect("digest diff timeout");
        assert_ne!(
            d_a, d_timeout,
            "compiled_timeout_ms MUST affect deployment_config_digest"
        );

        // Different `introspection.client_id` -> DIFFERENT digest!
        let d_client = peer_digest(&cfg_b_client, dir_a.path());
        assert_ne!(
            d_a, d_client,
            "OAuth introspection.client_id MUST affect deployment_config_digest"
        );

        // Same `ca_file` path string, DIFFERENT CA root cert contents -> DIFFERENT digest!
        let d_ca = peer_digest(&cfg_a, dir_b.path());
        assert_ne!(
            d_a, d_ca,
            "OAuth issuer ca_file certificate bytes MUST affect deployment_config_digest"
        );

        // Missing `ca_file` fails closed.
        let dir_missing = tempfile::tempdir().unwrap();
        assert!(
            deployment_config_digest(
                &cfg_a,
                dir_missing.path(),
                defaults,
                &ids,
                Some(&kr),
                None,
                None,
                None,
                None,
                None,
            )
            .is_err(),
            "missing OAuth ca_file MUST fail closed"
        );
    }

    #[test]
    fn deployment_config_digest_covers_compiled_plugin_asset_schemas() {
        let dir = tempfile::tempdir().unwrap();
        let toml = base_shared_toml(
            r#"
[auth]
mode = "oauth"

[auth.namespaces.corp]

[auth.issuers.corp]
issuer = "https://idp.example.test"
access_tokens = true
namespace = "corp"

[plugins]
enabled = ["assetplug"]

[plugins.assetplug]
source = "compiled:assetplug"
"#,
        );
        let cfg = ConfigFile::parse(&toml)
            .expect("parse config")
            .into_config(dir.path())
            .expect("into config");
        let manifest = r#"manifest_version = 9
protocol = 1

[plugin]
id = "assetplug"
title = "Asset Plug"
version = "0.1.0"
description = "compiled plugin with file-backed schema"
kind = "compiled"
domains = ["assetplug"]

[[commands]]
name = "assetplug-ping"
description = "ping"
effects = ["inspect"]
input_schema = "schemas/ping.json"
"#;
        const ASSETS_A: &[Asset] = &[Asset {
            path: "schemas/ping.json",
            bytes: br#"{"type":"object","properties":{"a":{"type":"string"}},"additionalProperties":false}"#,
        }];
        const ASSETS_B: &[Asset] = &[Asset {
            path: "schemas/ping.json",
            bytes: br#"{"type":"object","properties":{"b":{"type":"integer"}},"additionalProperties":false}"#,
        }];
        let (ids, kr) = identities();

        let cat_a = CompiledCatalog::new().with_assets("assetplug", manifest, ASSETS_A);
        let cat_b = CompiledCatalog::new().with_assets("assetplug", manifest, ASSETS_B);

        let defaults = crate::workspace::CallLimits::default();
        let d_a = deployment_config_digest(
            &cfg,
            dir.path(),
            defaults,
            &ids,
            Some(&kr),
            Some(&cat_a),
            None,
            None,
            None,
            None,
        )
        .expect("digest cat_a");
        let d_b = deployment_config_digest(
            &cfg,
            dir.path(),
            defaults,
            &ids,
            Some(&kr),
            Some(&cat_b),
            None,
            None,
            None,
            None,
        )
        .expect("digest cat_b");
        assert_ne!(
            d_a, d_b,
            "compiled plugin AssetFiles schema bytes MUST affect deployment_config_digest"
        );

        // Astra #7: A failed optional plugin outcome MUST NOT fall back to disk artifacts and
        // MUST differ from a loaded plugin outcome; missing live outcome MUST fail closed!
        let mut live_failed = BTreeMap::new();
        live_failed.insert(
            "assetplug".to_owned(),
            json!({ "id": "assetplug", "status": "failed" }),
        );
        let d_failed = deployment_config_digest(
            &cfg,
            dir.path(),
            defaults,
            &ids,
            Some(&kr),
            Some(&cat_a),
            Some(&live_failed),
            None,
            None,
            None,
        )
        .expect("digest with failed optional plugin");
        assert_ne!(
            d_a, d_failed,
            "failed optional plugin MUST NOT match a peer where the plugin loaded"
        );
        let empty_live = BTreeMap::new();
        assert!(
            deployment_config_digest(
                &cfg,
                dir.path(),
                defaults,
                &ids,
                Some(&kr),
                Some(&cat_a),
                Some(&empty_live),
                None,
                None,
                None,
            )
            .is_err(),
            "live digest map missing an enabled plugin MUST fail closed instead of falling back"
        );
    }

    #[test]
    fn deployment_config_digest_binds_http_tls_client_auth_and_client_ca_roots() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        write_self_signed_ca(&dir_a.path().join("client-ca-a.pem"), "client-ca-a.test");
        write_self_signed_ca(&dir_b.path().join("client-ca-b.pem"), "client-ca-b.test");
        // Copy CA-A to a different local filename in dir_b to prove path-independence.
        std::fs::copy(
            dir_a.path().join("client-ca-a.pem"),
            dir_b.path().join("alt-client-ca-a.pem"),
        )
        .unwrap();

        let parse_tls = |root: &Path, cert_path: &str, key_path: &str, extra_tls: &str| {
            let toml = base_shared_toml(&format!(
                r#"
[auth]
mode = "oauth"

[auth.namespaces.corp]

[auth.issuers.corp]
issuer = "https://idp.example.test"
access_tokens = true
namespace = "corp"

[http.tls]
cert = "{cert_path}"
key = "{key_path}"
{extra_tls}
"#
            ));
            ConfigFile::parse(&toml)
                .expect("parse tls config")
                .into_config(root)
                .expect("into tls config")
        };

        let (ids, kr) = identities();
        let defaults = crate::workspace::CallLimits::default();
        let digest = peer_digest;

        let cfg_none_1 = parse_tls(dir_a.path(), "node1.crt", "node1.key", "");
        let cfg_none_2 = parse_tls(dir_b.path(), "node2.crt", "node2.key", "");
        assert_eq!(
            digest(&cfg_none_1, dir_a.path()),
            digest(&cfg_none_2, dir_b.path()),
            "machine-local TLS server cert/key paths MUST remain invariant"
        );

        let cfg_any = parse_tls(
            dir_a.path(),
            "node1.crt",
            "node1.key",
            r#"client_auth = "any""#,
        );
        let cfg_ca_a = parse_tls(
            dir_a.path(),
            "node1.crt",
            "node1.key",
            "client_auth = \"ca\"\nclient_ca = \"client-ca-a.pem\"",
        );
        let cfg_ca_a_alt_path = parse_tls(
            dir_b.path(),
            "node2.crt",
            "node2.key",
            "client_auth = \"ca\"\nclient_ca = \"alt-client-ca-a.pem\"",
        );
        let cfg_ca_b = parse_tls(
            dir_b.path(),
            "node2.crt",
            "node2.key",
            "client_auth = \"ca\"\nclient_ca = \"client-ca-b.pem\"",
        );

        let d_none = digest(&cfg_none_1, dir_a.path());
        let d_any = digest(&cfg_any, dir_a.path());
        let d_ca_a = digest(&cfg_ca_a, dir_a.path());
        let d_ca_a_alt = digest(&cfg_ca_a_alt_path, dir_b.path());
        let d_ca_b = digest(&cfg_ca_b, dir_b.path());

        assert_ne!(d_none, d_any, "client_auth none vs any MUST differ");
        assert_ne!(d_none, d_ca_a, "client_auth none vs ca MUST differ");
        assert_ne!(d_any, d_ca_a, "client_auth any vs ca MUST differ");
        assert_eq!(
            d_ca_a, d_ca_a_alt,
            "same client_ca root under different local paths MUST match"
        );
        assert_ne!(d_ca_a, d_ca_b, "different client_ca roots MUST differ");

        // Preloaded client_ca DER snapshot pins the exact roots even if the file on disk changes
        // or disappears afterward (zero TOCTOU between digest and TLS acceptor).
        let preloaded_a = load_http_tls_client_ca_der(&cfg_ca_a, dir_a.path())
            .expect("load preloaded client_ca")
            .expect("Some der certs");
        let dir_empty = tempfile::tempdir().unwrap();
        let d_ca_a_preloaded = deployment_config_digest(
            &cfg_ca_a,
            dir_empty.path(),
            defaults,
            &ids,
            Some(&kr),
            None,
            None,
            None,
            None,
            Some(&preloaded_a),
        )
        .expect("digest with preloaded client_ca");
        assert_eq!(
            d_ca_a, d_ca_a_preloaded,
            "preloaded client_ca DER bytes must be used without re-reading disk"
        );
    }

    /// Every `[auth]` and `[access]` setting mode `oauth` takes: an introspected issuer with its
    /// own CA, and a JWT issuer with a claim profile that serves a person login.
    const OAUTH_POLICY: &str = r#"
[http.tls]
cert = "node.crt"
key = "node.key"
client_auth = "any"

[auth]
mode = "oauth"
scope_prefix = "umbel"
scope_qualifier = "https://umbel.example.com/"
filter_tools_by_scope = true
clock_skew_s = 30
max_token_lifetime_s = 1800
require_bound_tokens = false

[auth.namespaces.corp.person]
issuer = "login"
client_id = "person-client"
client_secret_env = "UMBEL_PERSON_SECRET"
subject_claim = "sub"
max_age_s = 300
acr_values = ["urn:example:uv", "urn:example:hw"]
uv_amr = ["pin", "fpt"]
scopes = ["openid", "profile"]
claims_supported_check = "fail"

[[auth.namespaces.corp.person.assurance]]
name = "badge"
acr_claim = "acr"
acr_values = ["badge-1"]
amr_all = ["swk"]
amr_any = ["otp"]

[auth.namespaces.lab]

[auth.issuers.corp]
issuer = "https://idp.example.test"
access_tokens = true
namespace = "corp"
verify = "introspection"
ca_file = "ca.pem"

[auth.issuers.corp.introspection]
client_id = "client-alpha"
client_secret_env = "UMBEL_INTROSPECT_SECRET"

[auth.issuers.login]
issuer = "https://login.example.test"
access_tokens = true
namespace = "corp"
subject_claim = "employee_id"
algorithms = ["ES256", "RS256"]
delegation = "none"
services = { clients = ["bot-a", "bot-b"], claim = { name = "idtyp", value = "app" } }
audience = "api://umbel"
token_types = ["at+jwt", "JWT"]
token_id_claim = "jti"
client_id_claim = "client_id"
scope_claims = ["scope", "roles"]

[access.groups.staff]
members = ["human:corp/ada", "human:corp/grace"]
claim = { issuer = "login", name = "teams", value = "staff" }
"#;

    /// Every `[auth]` setting mode `gateway` adds.
    const GATEWAY_POLICY: &str = r#"
[http.tls]
cert = "node.crt"
key = "node.key"
client_auth = "any"

[auth]
mode = "gateway"

[auth.namespaces.corp]

[auth.namespaces.lab]

[auth.gateway]
alias = "edge"
namespace = "corp"
issuer = "https://gateway.example.test"
keys = "jwks.json"
client_cert_sha256 = ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]
max_assertion_age_s = 30
max_scopes = ["umbel:read", "umbel:write"]
"#;

    fn parse_policy(root: &Path, policy: &str) -> Config {
        ConfigFile::parse(&base_shared_toml(policy))
            .expect("parse policy")
            .into_config(root)
            .unwrap_or_else(|err| panic!("{err:?} in {policy}"))
    }

    /// `policy` with its one `from` written as `to`.
    fn edited(policy: &str, from: &str, to: &str) -> String {
        assert_eq!(policy.matches(from).count(), 1, "`{from}` must occur once");
        policy.replace(from, to)
    }

    /// RFC 7517 appendix A.1's P-256 key as a pinned key set.
    fn write_jwks(path: &Path, kid: &str) {
        let jwks = json!({ "keys": [{
            "kty": "EC", "crv": "P-256", "kid": kid, "alg": "ES256", "use": "sig",
            "x": "MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4",
            "y": "4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM",
        }] });
        std::fs::write(path, jwks.to_string()).expect("write jwks");
        // The key set is refused when others can write it or its folder, whatever the umask is.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let folder = path.parent().expect("jwks folder");
            for (path, mode) in [(path, 0o644), (folder, 0o700)] {
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
                    .expect("jwks mode");
            }
        }
    }

    /// The verified identities of the state backend `pg` and the keyring.
    fn identities() -> (
        BTreeMap<String, VerifiedBackendIdentity>,
        VerifiedBackendIdentity,
    ) {
        let identity = |system: &str, database: &str| VerifiedBackendIdentity {
            system_identifier: system.to_owned(),
            database: database.to_owned(),
        };
        (
            BTreeMap::from([("pg".to_owned(), identity("sys-1", "db1"))]),
            identity("kr-1", "krdb"),
        )
    }

    /// The digest with default call limits, no plugins and every named file read from `root`.
    fn peer_digest(config: &Config, root: &Path) -> String {
        let (ids, kr) = identities();
        deployment_config_digest(
            config,
            root,
            crate::workspace::CallLimits::default(),
            &ids,
            Some(&kr),
            None,
            None,
            None,
            None,
            None,
        )
        .expect("peer digest")
    }

    /// A shared policy's files: the CA and key set at two paths each, and one other of each.
    fn policy_files() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| dir.path().join(name);
        write_self_signed_ca(&at("ca.pem"), "ca-a.example.test");
        std::fs::copy(at("ca.pem"), at("same-ca.pem")).unwrap();
        write_self_signed_ca(&at("other-ca.pem"), "ca-b.example.test");
        write_jwks(&at("jwks.json"), "key-a");
        write_jwks(&at("same-jwks.json"), "key-a");
        write_jwks(&at("other-jwks.json"), "key-b");
        dir
    }

    #[test]
    fn deployment_config_digest_matches_across_local_paths_secret_envs_and_member_order() {
        let dir = policy_files();
        let digest = |policy: &str| peer_digest(&parse_policy(dir.path(), policy), dir.path());
        let mut refused = Vec::new();
        for (label, policy, from, to) in [
            (
                "the same CA certificate at another path",
                OAUTH_POLICY,
                r#""ca.pem""#,
                r#""same-ca.pem""#,
            ),
            (
                "another introspection secret variable name",
                OAUTH_POLICY,
                "UMBEL_INTROSPECT_SECRET",
                "NODE_B_INTROSPECT_SECRET",
            ),
            (
                "another person login secret variable name",
                OAUTH_POLICY,
                "UMBEL_PERSON_SECRET",
                "NODE_B_PERSON_SECRET",
            ),
            (
                "group members in another order",
                OAUTH_POLICY,
                r#"["human:corp/ada", "human:corp/grace"]"#,
                r#"["human:corp/grace", "human:corp/ada"]"#,
            ),
            (
                "the same gateway keys at another path",
                GATEWAY_POLICY,
                r#""jwks.json""#,
                r#""same-jwks.json""#,
            ),
        ] {
            if digest(policy) != digest(&edited(policy, from, to)) {
                refused.push(label);
            }
        }
        assert!(
            refused.is_empty(),
            "peers that differ only in these MUST agree: {refused:?}"
        );
    }

    /// The backstop `policyVersion` was: a changed value of any `[auth]` or `[access]` key that
    /// affects behaviour, or other bytes in a file one names, makes peers disagree.
    #[test]
    fn deployment_config_digest_covers_every_auth_and_access_setting() {
        let dir = policy_files();
        let digest = |policy: &str| {
            let config = parse_policy(dir.path(), policy);
            assert!(
                config.canonical_peer_json().get("policyVersion").is_none(),
                "the hash of the raw tables would hide a setting this test is to find missing"
            );
            peer_digest(&config, dir.path())
        };
        let issuer_edits: &[(&str, &str)] = &[
            // [auth]
            (r#"scope_prefix = "umbel""#, r#"scope_prefix = "acme""#),
            (
                r#"scope_qualifier = "https://umbel.example.com/""#,
                r#"scope_qualifier = "api://umbel/""#,
            ),
            (
                "filter_tools_by_scope = true",
                "filter_tools_by_scope = false",
            ),
            ("clock_skew_s = 30", "clock_skew_s = 31"),
            ("max_token_lifetime_s = 1800", "max_token_lifetime_s = 1801"),
            (
                "require_bound_tokens = false",
                "require_bound_tokens = true",
            ),
            ("[auth.namespaces.lab]", "[auth.namespaces.plant]"),
            // [auth.namespaces.<ns>.person]
            (
                r#"issuer = "login"
client_id"#,
                r#"issuer = "corp"
client_id"#,
            ),
            (r#""person-client""#, r#""person-client-b""#),
            (r#"subject_claim = "sub""#, r#"subject_claim = "oid""#),
            ("max_age_s = 300", "max_age_s = 301"),
            (
                r#"["urn:example:uv", "urn:example:hw"]"#,
                r#"["urn:example:uv"]"#,
            ),
            // The order the authorization request sends is the deployer's preference.
            (
                r#"["urn:example:uv", "urn:example:hw"]"#,
                r#"["urn:example:hw", "urn:example:uv"]"#,
            ),
            (r#"["pin", "fpt"]"#, r#"["pin"]"#),
            (r#"["openid", "profile"]"#, r#"["openid"]"#),
            (
                r#"claims_supported_check = "fail""#,
                r#"claims_supported_check = "warn""#,
            ),
            (r#"name = "badge""#, r#"name = "badge-b""#),
            (r#"acr_claim = "acr""#, r#"acr_claim = "acrs""#),
            (r#"["badge-1"]"#, r#"["badge-2"]"#),
            (r#"amr_all = ["swk"]"#, r#"amr_all = ["hwk"]"#),
            (r#"amr_any = ["otp"]"#, r#"amr_any = ["sms"]"#),
            // [auth.issuers.<alias>]
            ("https://idp.example.test", "https://idp-b.example.test"),
            (
                r#"namespace = "corp"
verify = "introspection""#,
                r#"namespace = "lab"
verify = "introspection""#,
            ),
            (r#""ca.pem""#, r#""other-ca.pem""#),
            (r#"ca_file = "ca.pem""#, ""),
            (r#""client-alpha""#, r#""client-beta""#),
            (
                r#"verify = "introspection"
ca_file = "ca.pem"

[auth.issuers.corp.introspection]
client_id = "client-alpha"
client_secret_env = "UMBEL_INTROSPECT_SECRET""#,
                r#"verify = "jwt"
ca_file = "ca.pem""#,
            ),
            (r#""employee_id""#, r#""oid""#),
            (r#"["ES256", "RS256"]"#, r#"["ES256"]"#),
            (r#"delegation = "none""#, r#"delegation = "act""#),
            (r#"["bot-a", "bot-b"]"#, r#"["bot-a"]"#),
            (r#"name = "idtyp""#, r#"name = "kind""#),
            (r#"value = "app""#, r#"value = "service""#),
            (r#""api://umbel""#, r#""api://umbel-b""#),
            (r#"["at+jwt", "JWT"]"#, r#"["at+jwt"]"#),
            (r#"token_id_claim = "jti""#, r#"token_id_claim = "uti""#),
            (
                r#"client_id_claim = "client_id""#,
                r#"client_id_claim = "azp""#,
            ),
            (r#"["scope", "roles"]"#, r#"["scope"]"#),
            // Claims are read in this order.
            (r#"["scope", "roles"]"#, r#"["roles", "scope"]"#),
            (
                r#"token_id_claim = "jti""#,
                r#"token_id_claim = "jti"
preset = "entra""#,
            ),
            // [access.groups.<id>]
            ("[access.groups.staff]", "[access.groups.crew]"),
            (r#""human:corp/grace""#, r#""human:corp/edsger""#),
            (r#", "human:corp/grace""#, ""),
            (
                r#"claim = { issuer = "login", name = "teams""#,
                r#"claim = { issuer = "corp", name = "teams""#,
            ),
            (r#"name = "teams""#, r#"name = "units""#),
            (r#"value = "staff""#, r#"value = "crew""#),
        ];
        let gateway_edits: &[(&str, &str)] = &[
            (r#"alias = "edge""#, r#"alias = "edge-b""#),
            (r#"namespace = "corp""#, r#"namespace = "lab""#),
            (
                "https://gateway.example.test",
                "https://gateway-b.example.test",
            ),
            (r#""jwks.json""#, r#""other-jwks.json""#),
            (r#"["aaaa"#, r#"["bbbb"#),
            ("max_assertion_age_s = 30", "max_assertion_age_s = 31"),
            (r#"["umbel:read", "umbel:write"]"#, r#"["umbel:read"]"#),
        ];
        let mut unseen = Vec::new();
        for (policy, edits) in [
            (OAUTH_POLICY, issuer_edits),
            (GATEWAY_POLICY, gateway_edits),
        ] {
            let base = digest(policy);
            for (from, to) in edits {
                if digest(&edited(policy, from, to)) == base {
                    unseen.push(format!("{from} -> {to}"));
                }
            }
        }
        // `access_tokens = false` needs an issuer that no group claim names.
        let login_only = OAUTH_POLICY.replace(
            r#"claim = { issuer = "login", name = "teams", value = "staff" }"#,
            "",
        );
        let profile = login_only
            .split_once("audience = ")
            .and_then(|(_, rest)| rest.split_once("\n[access"))
            .map(|(profile, _)| format!("audience = {profile}"))
            .expect("the login issuer's claim profile");
        let login_only = login_only.replace(&profile, "");
        let refuses_tokens = login_only.replace(
            "issuer = \"https://login.example.test\"\naccess_tokens = true",
            "issuer = \"https://login.example.test\"\naccess_tokens = false",
        );
        assert_ne!(login_only, refuses_tokens);
        if digest(&login_only) == digest(&refuses_tokens) {
            unseen.push("access_tokens".to_owned());
        }
        // No file can change `mode` alone: each mode needs tables the other refuses.
        let mut config = parse_policy(dir.path(), OAUTH_POLICY);
        config.auth.mode = AuthMode::Gateway;
        if digest(OAUTH_POLICY) == peer_digest(&config, dir.path()) {
            unseen.push("mode".to_owned());
        }
        assert!(
            unseen.is_empty(),
            "each of these MUST affect deployment_config_digest: {unseen:#?}"
        );
    }

    /// The payload of [`peer_digest`] for [`parse_oauth_config`], as version 12 writes it.
    fn oauth_payload(cfg: &Config, root: &Path) -> Value {
        let defaults = crate::workspace::CallLimits::default();
        json!({
            "v": 12,
            "tasksProfile": "1.1",
            "config": cfg.canonical_peer_json(),
            "compiledLimits": {
                "compiledCalls": defaults.compiled_calls,
                "compiledTimeoutMs": defaults.compiled_timeout_ms,
            },
            "backendIdentities": {
                "pg": {
                    "systemIdentifier": "sys-1",
                    "database": "db1",
                }
            },
            "keyringIdentity": {
                "systemIdentifier": "kr-1",
                "database": "krdb",
            },
            "gatewayKeysFingerprint": Value::Null,
            "issuerCaRoots": issuer_ca_root_digests(cfg, root, None).unwrap(),
            "httpTlsClientCaRoots": [],
            "pluginArtifacts": [],
        })
    }

    fn payload_digest(payload: &Value) -> String {
        sha256_prefixed(canonical_json(payload).as_bytes())
    }

    #[test]
    fn deployment_config_digest_separates_v12_peers_from_v11_peers() {
        let dir = tempfile::tempdir().unwrap();
        write_self_signed_ca(&dir.path().join("ca.pem"), "ca-a.example.test");
        let cfg = parse_oauth_config(dir.path(), "ca.pem", "client-alpha");
        let current = peer_digest(&cfg, dir.path());

        let v12 = oauth_payload(&cfg, dir.path());
        assert_eq!(current, payload_digest(&v12), "the payload is version 12's");

        // Version 11 (before #6256) also bound `policyVersion`, the hash of the raw tables.
        let mut v11 = v12.clone();
        v11["v"] = json!(11);
        assert_ne!(
            current,
            payload_digest(&v11),
            "the version alone MUST separate v12 peers from v11 peers"
        );
        v11["config"]["policyVersion"] = json!(cfg.policy_version);
        assert_ne!(
            current,
            payload_digest(&v11),
            "v12 peers MUST compute a distinct deployment_config_digest from v11 peers"
        );
    }

    #[test]
    fn deployment_config_digest_separates_tasks_1_1_peers_from_pre_4544_v10_peers() {
        let dir = tempfile::tempdir().unwrap();
        write_self_signed_ca(&dir.path().join("ca.pem"), "ca-a.example.test");
        let cfg = parse_oauth_config(dir.path(), "ca.pem", "client-alpha");
        let current = peer_digest(&cfg, dir.path());

        // Pre-#4544 `tasks` 1.0 peers hashed payload `"v": 10` without `"tasksProfile"`.
        let mut v10 = oauth_payload(&cfg, dir.path());
        v10["v"] = json!(10);
        v10["config"]["policyVersion"] = json!(cfg.policy_version);
        v10.as_object_mut().unwrap().remove("tasksProfile");
        assert_ne!(
            current,
            payload_digest(&v10),
            "tasks 1.1 peers MUST compute a distinct deployment_config_digest from pre-#4544 v10 tasks 1.0 peers"
        );
    }
}
