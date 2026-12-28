//! Exhaustive canonical peer-configuration projection for `deployment.instances = "shared"`
//! (phase 6 specification, section 5.6).
//!
//! Destructures [`Config`] with EVERY field explicitly named (no `..` wildcard) so adding any
//! future field to [`Config`] fails to compile until it is classified as either shared-deployment
//! policy/routing (hashed into the peer digest) or explicitly documented as node-local.

use serde_json::{Value, json};

use super::backends::{BackendConfig, BackendsConfig, Instances, KeyringConfig};
use super::config::{
    AccessConfig, AccessGroup, CollectionConfig, Config, HttpConfig, LogConfig, McpConfig,
    PrincipalConfig, SpaceConfig, StoreConfig,
};
use super::discovery_config::DiscoveryConfig;
use super::hosted::{
    AuthConfig, ClientAuth, GatewayConfig, GroupClaim, NamespaceConfig, RateLimits, ServicesConfig,
    TlsConfig, UsageConfig,
};
use super::journal_config::JournalConfig;
use super::person::PersonConfig;
use super::plugins_config::PluginsConfig;
use super::records::ModelProvider;
use super::skills_config::SkillsConfig;

impl Config {
    /// Canonical JSON representation of every shared-deployment semantic field of [`Config`].
    ///
    /// Node-local transport/logging settings (`http.bind`, `http.tls`, `http.person.bind`,
    /// `http.person.tls`, `person.local.bind`, `log.*`, `store.lock_timeout_ms`, and per-node
    /// PostgreSQL connection addresses/credentials) are explicitly excluded and documented below.
    pub(crate) fn canonical_peer_json(&self) -> Value {
        let Config {
            version,
            // Intentionally node-local: `name` defaults to the local workspace directory basename
            // (`root.file_name()`), which differs across machines/containers serving the same
            // shared deployment.
            name: _,
            default_space,
            profile,
            spaces,
            plugins,
            skills,
            discovery,
            mcp,
            http,
            journal,
            log,
            principal,
            access,
            store,
            auth,
            limits,
            usage,
            // Left out: it hashes the `[auth]` and `[access]` tables as written, so peers that
            // differ only in a local path, a secret variable's name or the order of a list would
            // refuse each other (#6256). What those tables decide is hashed field by field below,
            // and the bytes of the files they name in `deployment_config_digest`. Every structure
            // of the two is destructured in full, or hashed whole by its derived `Debug`, so a
            // new field cannot be missed.
            policy_version: _,
            models,
            person,
            record_quota,
            backends,
            command_writable,
        } = self;

        // Intentionally node-local: logging verbosity and format do not affect shared policy or data.
        let LogConfig {
            level: _,
            format: _,
            filter_override: _,
        } = log;

        let mut spaces_json: Vec<Value> = spaces
            .iter()
            .map(|sp| {
                let SpaceConfig {
                    id,
                    title,
                    readers,
                    collections,
                    person: space_person,
                    verified_admits,
                    meaning,
                    verified_levels,
                } = sp;
                let mut readers_sorted = readers.clone();
                readers_sorted.sort();
                let mut cols: Vec<Value> = collections
                    .iter()
                    .map(|c| {
                        let CollectionConfig {
                            id: col_id,
                            root: col_root,
                            kind: col_kind,
                            include: col_inc,
                            exclude: col_exc,
                            access: col_acc,
                            sensitivity,
                            default_type,
                            strict,
                            max_file_bytes,
                            own,
                            speaker,
                        } = c;
                        let mut include = col_inc.clone();
                        include.sort();
                        let mut exclude = col_exc.clone();
                        exclude.sort();
                        let mut col_access = col_acc.clone();
                        col_access.sort();
                        json!({
                            "id": col_id,
                            "root": col_root,
                            "kind": format!("{col_kind:?}"),
                            "source": match backends.source_of(id, col_id) {
                                super::backends::CollectionSource::Files => "files",
                                super::backends::CollectionSource::Store => "store",
                            },
                            "include": include,
                            "exclude": exclude,
                            "access": col_access,
                            "sensitivity": sensitivity,
                            "defaultType": default_type,
                            "strict": strict,
                            "maxFileBytes": max_file_bytes,
                            "own": own,
                            "speaker": speaker,
                        })
                    })
                    .collect();
                cols.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
                let mut vlevels: Vec<String> =
                    verified_levels.iter().map(|v| format!("{v:?}")).collect();
                vlevels.sort();
                json!({
                    "id": id.as_str(),
                    "title": title,
                    "backend": backends.backend_of(id),
                    "readers": readers_sorted,
                    "collections": cols,
                    "person": space_person,
                    "verifiedAdmits": format!("{verified_admits:?}"),
                    "meaning": meaning.as_ref().map(|m| {
                        let super::records::MeaningConfig { model, weight, k } = m;
                        json!({
                            "model": model,
                            "weight": weight,
                            "k": k,
                        })
                    }),
                    "verifiedLevels": vlevels,
                })
            })
            .collect();
        spaces_json.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));

        let AccessConfig { groups } = access;
        let mut access_groups: Vec<Value> = groups
            .iter()
            .map(|g| {
                let AccessGroup {
                    id,
                    members: raw_members,
                    claim: raw_claim,
                } = g;
                let mut members = raw_members.clone();
                members.sort();
                let claim = raw_claim.as_ref().map(|c| {
                    let GroupClaim {
                        issuer,
                        name,
                        value,
                    } = c;
                    json!({
                        "issuer": issuer,
                        "name": name,
                        "value": value,
                    })
                });
                json!({
                    "id": id,
                    "members": members,
                    "claim": claim,
                })
            })
            .collect();
        access_groups.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));

        let BackendsConfig {
            backends: backend_list,
            keyring: keyring_cfg,
            instances,
            state: state_backend,
            max_freeze_minutes,
            space_backends,
            store_held,
        } = backends;

        let mut backends_json: Vec<Value> = backend_list
            .iter()
            .map(|b| {
                // Intentionally node-local: connection endpoint, credentials, CA path, pool size,
                // and per-node statement timeout (verified cluster/database identity is bound
                // separately in `backends::config_digest`).
                let BackendConfig {
                    id,
                    connection: _,
                    pool_size: _,
                    statement_timeout_ms: _,
                    rotate_hours,
                    recovery_days,
                } = b;
                json!({
                    "id": id,
                    "rotateHours": rotate_hours,
                    "recoveryDays": recovery_days,
                })
            })
            .collect();
        backends_json.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));

        let mut space_backends_json: Vec<Value> = space_backends
            .iter()
            .map(|(sp, bk)| json!([sp.as_str(), bk]))
            .collect();
        space_backends_json.sort_by(|a, b| a[0].as_str().cmp(&b[0].as_str()));

        let mut store_held_json: Vec<Value> = store_held
            .iter()
            .map(|(sp, col)| json!([sp.as_str(), col]))
            .collect();
        store_held_json
            .sort_by(|a, b| (a[0].as_str(), a[1].as_str()).cmp(&(b[0].as_str(), b[1].as_str())));

        let keyring_json = match keyring_cfg {
            Some(KeyringConfig::Postgres {
                connection: _,
                key_service,
            }) => json!({
                "kind": "postgres",
                "keyServiceKind": format!("{:?}", key_service.kind),
                "deletionDelayDays": key_service.deletion_delay_days,
            }),
            Some(KeyringConfig::Files) => json!({ "kind": "files" }),
            None => Value::Null,
        };

        let AuthConfig {
            mode,
            scope_prefix,
            filter_tools_by_scope,
            clock_skew_s,
            max_token_lifetime_s,
            require_bound_tokens,
            namespaces: ns_list,
            issuers: issuer_list,
            gateway: gw_cfg,
            scope_qualifier,
            // Doctor-only provenance of preset-filled keys; effective resolved values are hashed.
            preset_filled: _,
        } = auth;

        let mut namespaces_json: Vec<Value> = ns_list
            .iter()
            .map(|ns| {
                let NamespaceConfig { id, person } = ns;
                let person_cfg = person.as_ref().map(|p| {
                    let super::PersonLogin {
                        issuer,
                        client_id,
                        // Env var name is node-local / secret source; non-secret client_id is hashed.
                        client_secret_env: _,
                        subject_claim,
                        max_age_s,
                        acr_values,
                        uv_amr,
                        scopes,
                        claims_supported_check,
                        assurance,
                        // Doctor-only provenance of preset-filled keys; effective values are hashed.
                        preset_filled: _,
                    } = p;
                    let mut amr = uv_amr.clone();
                    amr.sort();
                    let mut scopes_sorted = scopes.clone();
                    scopes_sorted.sort();
                    json!({
                        "issuer": issuer,
                        "clientId": client_id,
                        "subjectClaim": subject_claim,
                        "maxAgeS": max_age_s,
                        // Order-significant: OIDC authorization requests send `acr_values` in
                        // configured preference order.
                        "acrValues": acr_values,
                        "uvAmr": amr,
                        "scopes": scopes_sorted,
                        "claimsSupportedCheck": format!("{claims_supported_check:?}"),
                        "assurance": format!("{assurance:?}"),
                    })
                });
                json!({
                    "id": id,
                    "person": person_cfg,
                })
            })
            .collect();
        namespaces_json.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));

        let mut issuers_json: Vec<Value> = issuer_list
            .iter()
            .map(|i| {
                let super::IssuerConfig {
                    alias,
                    issuer,
                    namespace,
                    subject_claim,
                    verify,
                    algorithms,
                    delegation,
                    services: raw_services,
                    introspection,
                    access_tokens,
                    // Intentionally omitted here: effective CA root DER digests are bound in
                    // `deployment_config_digest` so peers with different local paths to the same
                    // trust roots agree and peers with different CA bytes disagree.
                    ca_file: _,
                    preset,
                    profile,
                    // Doctor-only provenance of preset-filled keys; effective values are hashed.
                    preset_filled: _,
                } = i;
                let mut algs = algorithms.clone();
                algs.sort();
                let services = raw_services.as_ref().map(|sv| {
                    let ServicesConfig {
                        clients: raw_clients,
                        claim,
                    } = sv;
                    let mut clients = raw_clients.clone();
                    clients.sort();
                    json!({
                        "clients": clients,
                        "claim": claim.as_ref().map(|c| format!("{c:?}")),
                    })
                });
                let introspection_json = introspection.as_ref().map(|ic| {
                    let super::IntrospectionClient {
                        client_id,
                        // Env var name is node-local / secret source; non-secret client_id is peer config.
                        client_secret_env: _,
                    } = ic;
                    json!({ "clientId": client_id })
                });
                json!({
                    "alias": alias,
                    "issuer": issuer,
                    "namespace": namespace,
                    "subjectClaim": subject_claim,
                    "verify": format!("{verify:?}"),
                    "algorithms": algs,
                    "delegation": format!("{delegation:?}"),
                    "services": services,
                    "introspection": introspection_json,
                    "accessTokens": access_tokens,
                    "preset": preset.map(|p| format!("{p:?}")),
                    "profile": format!("{profile:?}"),
                })
            })
            .collect();
        issuers_json.sort_by(|a, b| a["alias"].as_str().cmp(&b["alias"].as_str()));

        let gateway_json = gw_cfg.as_ref().map(|g| {
            let GatewayConfig {
                alias,
                namespace,
                issuer,
                // Node-local path: the pinned keys themselves are fingerprinted in
                // `deployment_config_digest`.
                keys: _,
                client_cert_sha256,
                max_assertion_age_s,
                max_scopes,
            } = g;
            let mut certs = client_cert_sha256.clone();
            certs.sort();
            let mut scopes = max_scopes.clone();
            scopes.sort();
            json!({
                "alias": alias,
                "namespace": namespace,
                "issuer": issuer,
                "clientCertSha256": certs,
                "maxAssertionAgeS": max_assertion_age_s,
                "maxScopes": scopes,
            })
        });

        let UsageConfig {
            enabled: usage_enabled,
            readers: usage_readers_raw,
            retention_days: usage_retention_days,
        } = usage;
        let mut usage_readers = usage_readers_raw.clone();
        usage_readers.sort();

        let mut models_json: Vec<Value> = models
            .iter()
            .map(|m| {
                let provider = match &m.provider {
                    ModelProvider::Static { dir, files } => json!({
                        "kind": "static",
                        "dir": dir,
                        "files": files,
                    }),
                    ModelProvider::Onnx {
                        dir,
                        files,
                        pooling,
                        max_length,
                    } => json!({
                        "kind": "onnx",
                        "dir": dir,
                        "files": files,
                        "pooling": pooling.as_str(),
                        "maxLength": max_length,
                    }),
                    ModelProvider::Http {
                        url,
                        dimensions,
                        version,
                        bearer_env,
                        timeout_ms,
                    } => json!({
                        "kind": "http",
                        "url": url,
                        "dimensions": dimensions,
                        "version": version,
                        "bearerEnv": bearer_env,
                        "timeoutMs": timeout_ms,
                    }),
                };
                json!({
                    "id": m.id,
                    "name": m.name,
                    "provider": provider,
                })
            })
            .collect();
        models_json.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));

        let PluginsConfig {
            enabled: plugins_enabled,
            instances: plugin_instances,
        } = plugins;
        let plugins_json: Vec<Value> = plugin_instances
            .iter()
            .map(|p| {
                let super::PluginInstance {
                    id,
                    source,
                    required,
                    spaces,
                    deny: raw_deny,
                    allow: raw_allow,
                    memory_write: raw_memory_write,
                    records_default_access,
                    records_writers,
                    config: inst_config,
                    limits: inst_limits,
                    journal: raw_journal,
                    prefix,
                    url,
                    bearer_env,
                    connect_timeout_ms,
                    timeout_ms,
                    max_result_bytes,
                    env,
                } = p;
                let sp_list = spaces.as_ref().map(|ss| {
                    let mut v: Vec<&str> = ss.iter().map(super::SpaceId::as_str).collect();
                    v.sort_unstable();
                    v
                });
                let mut deny = raw_deny.clone();
                deny.sort();
                let allow: serde_json::Map<String, Value> = raw_allow
                    .iter()
                    .map(|(grant, rules)| {
                        let mut sorted = rules.clone();
                        sorted.sort();
                        (grant.clone(), json!(sorted))
                    })
                    .collect();
                let memory_write = raw_memory_write.as_ref().map(|mw| {
                    let mut writers = mw.writers.clone();
                    writers.sort();
                    let mut editors = mw.editors.clone();
                    editors.sort();
                    let mut erasers = mw.erasers.clone();
                    erasers.sort();
                    json!({
                        "defaultAccess": mw.default_access.as_str(),
                        "writers": writers,
                        "agentsMayShare": mw.agents_may_share,
                        "editors": editors,
                        "erasers": erasers,
                        "eraseApprovals": mw.erase_approvals,
                        "eraseApprovalWindowS": mw.erase_approval_window_s,
                    })
                });
                let records_writers_json = match records_writers {
                    super::RecordsWriters::Any => json!("any"),
                    super::RecordsWriters::Person => json!("person"),
                    super::RecordsWriters::BySpace(by_space) => {
                        let map: serde_json::Map<String, Value> = by_space
                            .iter()
                            .map(|(sp, entries)| {
                                let mut sorted = entries.clone();
                                sorted.sort();
                                (sp.clone(), json!(sorted))
                            })
                            .collect();
                        json!({ "bySpace": map })
                    }
                };
                let journal_p = raw_journal.as_ref().map(|j| {
                    let mut keep = j.keep.clone();
                    keep.sort();
                    let commands: serde_json::Map<String, Value> = j
                        .commands
                        .iter()
                        .map(|(cmd, decl)| {
                            let mut c_keep = decl.keep.clone();
                            c_keep.sort();
                            let mut c_show = decl.show.clone();
                            c_show.sort();
                            (
                                cmd.clone(),
                                json!({
                                    "mode": format!("{:?}", decl.mode),
                                    "keep": c_keep,
                                    "show": c_show,
                                }),
                            )
                        })
                        .collect();
                    json!({
                        "mode": j.mode.map(|m| format!("{m:?}")),
                        "keep": keep,
                        "commands": commands,
                    })
                });
                json!({
                    "id": id,
                    "source": source,
                    "required": required,
                    "prefix": prefix,
                    "spaces": sp_list,
                    "deny": deny,
                    "allow": allow,
                    "memoryWrite": memory_write,
                    "recordsDefaultAccess": records_default_access.as_str(),
                    "recordsWriters": records_writers_json,
                    "journal": journal_p,
                    "config": inst_config,
                    "limits": {
                        "fuel": inst_limits.fuel,
                        "timeoutMs": inst_limits.timeout_ms,
                        "memoryBytes": inst_limits.memory_bytes,
                        "tableElements": inst_limits.table_elements,
                    },
                    "url": url,
                    "bearerEnv": bearer_env,
                    "connectTimeoutMs": connect_timeout_ms,
                    "timeoutMs": timeout_ms,
                    "maxResultBytes": max_result_bytes,
                    "env": env,
                })
            })
            .collect();

        // Intentionally node-local: `bind` and TLS server `cert`/`key` paths (and local `client_ca`
        // file path — its effective DER trust roots are fingerprinted in `deployment_config_digest`).
        // The effective TLS client-authentication policy (`client_auth`) IS shared policy and bound
        // here so peers enforcing mTLS cannot register beside peers accepting unauthenticated TLS.
        let HttpConfig {
            bind: _,
            path: http_path,
            allowed_hosts: raw_allowed_hosts,
            allowed_origins: raw_allowed_origins,
            max_body_bytes,
            public_url,
            tls,
            trusted_proxies: raw_trusted_proxies,
            person: http_person,
        } = http;
        let tls_client_auth = match tls {
            None => "none",
            Some(TlsConfig {
                cert: _,
                key: _,
                client_auth,
                client_ca: _,
            }) => match client_auth {
                ClientAuth::None => "none",
                ClientAuth::Ca => "ca",
                ClientAuth::Any => "any",
            },
        };
        let mut allowed_hosts = raw_allowed_hosts.clone();
        allowed_hosts.sort();
        let mut allowed_origins = raw_allowed_origins.clone();
        allowed_origins.sort();
        let mut trusted_proxies: Vec<String> = raw_trusted_proxies
            .iter()
            .map(ToString::to_string)
            .collect();
        trusted_proxies.sort();
        let person_listener_json = http_person.as_ref().map(|pl| {
            let mut pl_hosts = pl.allowed_hosts.clone();
            pl_hosts.sort();
            let pl_client_auth = match pl.tls.client_auth {
                ClientAuth::None => "none",
                ClientAuth::Ca => "ca",
                ClientAuth::Any => "any",
            };
            json!({
                "publicUrl": pl.public_url,
                "allowedHosts": pl_hosts,
                "tlsClientAuth": pl_client_auth,
            })
        });

        let JournalConfig {
            reads,
            record_failures,
            lock_timeout_ms,
            segment_bytes,
            max_segments,
            max_age_days,
            sync,
        } = journal;

        let PrincipalConfig {
            local_id,
            on_behalf_of,
            agent_env: raw_agent_env,
            equivalents,
        } = principal;
        let mut agent_env = raw_agent_env.clone();
        agent_env.sort();

        // Intentionally node-local: `lock_timeout_ms` tunes per-node busy waiting.
        let StoreConfig {
            lock_timeout_ms: _,
            exclude_memory_from_machine_backup,
        } = store;

        let McpConfig {
            first_class_tools,
            tools_list_ttl_ms,
            confirmations,
            approvals,
            instructions,
        } = mcp;

        let SkillsConfig { host: skills_host } = skills;

        let DiscoveryConfig {
            server_card: discovery_server_card,
            catalog: discovery_catalog,
        } = discovery;

        let RateLimits {
            ip_requests_per_minute,
            calls_per_minute,
            read_bytes_per_minute,
            person_pages_per_hour,
        } = limits;

        let PersonConfig {
            decision_ttl_s,
            pending_list,
            local: person_local,
        } = person;

        let mut command_writable_json: Vec<Value> = command_writable
            .iter()
            .map(|(sp, col)| json!([sp.as_str(), col]))
            .collect();
        command_writable_json
            .sort_by(|a, b| (a[0].as_str(), a[1].as_str()).cmp(&(b[0].as_str(), b[1].as_str())));

        json!({
            "version": version,
            "profile": profile,
            "defaultSpace": default_space.as_str(),
            "deployment": {
                "instances": match instances {
                    Instances::Single => "single",
                    Instances::Shared => "shared",
                },
                "state": state_backend,
                "maxFreezeMinutes": max_freeze_minutes,
            },
            "spaces": spaces_json,
            "spaceBackends": space_backends_json,
            "storeHeld": store_held_json,
            "commandWritable": command_writable_json,
            "models": models_json,
            "access": {
                "groups": access_groups,
            },
            "backends": backends_json,
            "keyring": keyring_json,
            "http": {
                "path": http_path,
                "publicUrl": public_url,
                "tlsClientAuth": tls_client_auth,
                "personListener": person_listener_json,
                "allowedHosts": allowed_hosts,
                "allowedOrigins": allowed_origins,
                "maxBodyBytes": max_body_bytes,
                "trustedProxies": trusted_proxies,
            },
            "journal": {
                "reads": format!("{reads:?}"),
                "recordFailures": record_failures,
                "segmentBytes": segment_bytes,
                "maxSegments": max_segments,
                "maxAgeDays": max_age_days,
                "sync": format!("{sync:?}"),
                "lockTimeoutMs": lock_timeout_ms,
            },
            "store": {
                "excludeMemoryFromMachineBackup": exclude_memory_from_machine_backup,
            },
            "auth": {
                "mode": mode.as_str(),
                "scopePrefix": scope_prefix,
                "scopeQualifier": scope_qualifier,
                "filterToolsByScope": filter_tools_by_scope,
                "clockSkewS": clock_skew_s,
                "maxTokenLifetimeS": max_token_lifetime_s,
                "requireBoundTokens": require_bound_tokens,
                "namespaces": namespaces_json,
                "issuers": issuers_json,
                "gateway": gateway_json,
            },
            "principal": {
                "localId": local_id,
                "onBehalfOf": on_behalf_of,
                "agentEnv": agent_env,
                "equivalents": equivalents,
            },
            "usage": {
                "enabled": usage_enabled,
                "readers": usage_readers,
                "retentionDays": usage_retention_days,
            },
            "limits": {
                "ipRequestsPerMinute": ip_requests_per_minute,
                "callsPerMinute": calls_per_minute,
                "readBytesPerMinute": read_bytes_per_minute,
                "personPagesPerHour": person_pages_per_hour,
            },
            "recordQuota": {
                "kindRecords": record_quota.records,
                "kindPostings": record_quota.postings,
            },
            "person": {
                "decisionTtlS": decision_ttl_s,
                "pendingList": pending_list,
                "localPublicOrigin": person_local.public_origin,
            },
            "mcp": {
                "firstClassTools": first_class_tools,
                "toolsListTtlMs": tools_list_ttl_ms,
                "confirmations": format!("{confirmations:?}"),
                "approvals": format!("{approvals:?}"),
                "instructions": instructions,
            },
            "plugins": {
                "enabled": plugins_enabled,
                "instances": plugins_json,
            },
            "skills": {
                "host": skills_host,
            },
            "discovery": {
                "serverCard": discovery_server_card,
                "catalog": discovery_catalog,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::super::config::ConfigFile;
    use super::super::records::MeaningConfig;

    #[test]
    fn meaning_config_model_weight_and_k_all_affect_canonical_peer_json() {
        let mut base = ConfigFile::parse("config_version = 10\n")
            .expect("parse default config")
            .into_config(Path::new("."))
            .expect("resolve default config");
        base.spaces[0].meaning = None;
        let make = |model: &str, weight: f64, k: u64| {
            let mut c = base.clone();
            c.spaces[0].meaning = Some(MeaningConfig {
                model: model.to_owned(),
                weight,
                k,
            });
            c.canonical_peer_json()
        };
        let a = make("m1", 0.5, 10);
        let b_model = make("m2", 0.5, 10);
        let b_weight = make("m1", 0.8, 10);
        let b_k = make("m1", 0.5, 5);
        assert_ne!(a, b_model, "changing meaning.model must change peer digest");
        assert_ne!(
            a, b_weight,
            "changing meaning.weight must change peer digest"
        );
        assert_ne!(a, b_k, "changing meaning.k must change peer digest");
    }

    #[test]
    fn skills_host_affects_canonical_peer_json() {
        let enabled = ConfigFile::parse("config_version = 10\n")
            .expect("parse default config")
            .into_config(Path::new("."))
            .expect("resolve default config");
        let disabled = ConfigFile::parse("config_version = 10\n[skills]\nhost = false\n")
            .expect("parse skills.host = false config")
            .into_config(Path::new("."))
            .expect("resolve skills.host = false config");
        assert_ne!(
            enabled.canonical_peer_json(),
            disabled.canonical_peer_json(),
            "changing skills.host must change peer digest"
        );
    }

    #[test]
    fn discovery_flags_affect_canonical_peer_json() {
        let mut base = ConfigFile::parse("config_version = 10\n")
            .expect("parse default config")
            .into_config(Path::new("."))
            .expect("resolve default config");
        let off = base.canonical_peer_json();
        base.discovery.server_card = true;
        let card_only = base.canonical_peer_json();
        base.discovery.catalog = true;
        let card_and_catalog = base.canonical_peer_json();
        assert_ne!(
            off, card_only,
            "changing discovery.server_card must change peer digest"
        );
        assert_ne!(
            card_only, card_and_catalog,
            "changing discovery.catalog must change peer digest"
        );
    }
}
