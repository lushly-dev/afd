//! Phase 6's configuration (phase 6 specification section 2.1, D142, version 9 under D170):
//! `[backends.<id>]` with `[backends.<id>.epochs]`, `[keyring]` with `[keyring.key_service]`,
//! `[deployment]`, `store.max_freeze_minutes`, `spaces.<id>.backend` (reserved in versions 1 to
//! 8) and a collection's `source`. They are read and checked here, and nothing acts on them yet
//! (phase 6 step 1): every space is served from the embedded store whatever it names.
//!
//! Versions 1 to 8 read as version 9 with every space on `embedded`, no backend, no keyring,
//! `instances = "single"`, `max_freeze_minutes = 60` and every collection `source = "files"`;
//! the keys version 9 adds are refused before it, `spaces.<id>.backend` staying reserved.

use toml::{Table, Value};

use super::config::{CollectionKind, ConfigFile, KeyScan, Reader, SpaceConfig, scan_table};
use super::error::WorkspaceError;
use super::hosted::{AuthMode, check_env_key, check_file_path, is_v5_key};
use super::person::is_v7_key;
use super::record_limits::is_v8_key;
use super::records::is_v6_key;
use super::space::SpaceId;

/// The backend every space has unless it names another; built in, needing no entry.
pub const EMBEDDED_BACKEND: &str = "embedded";
/// The default `port` of a `postgres` instance.
pub const DEFAULT_PG_PORT: u16 = 5432;
/// The default `pool_size`.
pub const DEFAULT_POOL_SIZE: u64 = 16;
/// The default `statement_timeout_ms`.
pub const DEFAULT_STATEMENT_TIMEOUT_MS: u64 = 15_000;
/// The default `epochs.rotate_hours`.
pub const DEFAULT_ROTATE_HOURS: u64 = 24;
/// The default `epochs.recovery_days` (owner question 3, D138).
pub const DEFAULT_RECOVERY_DAYS: u64 = 30;
/// The default `store.max_freeze_minutes`.
pub const DEFAULT_MAX_FREEZE_MINUTES: u64 = 60;

const TOP_KEYS_V9: &[&str] = &["backends", "keyring", "deployment"];
const CONNECTION_KEYS: &[&str] = &[
    "host",
    "socket",
    "port",
    "database",
    "user",
    "password_file",
    "password_env",
    "admin_user",
    "admin_password_file",
    "admin_password_env",
    "ca_file",
];
const BACKEND_ONLY: &[&str] = &["kind", "pool_size", "statement_timeout_ms", "epochs"];
const KEYRING_ONLY: &[&str] = &["kind", "key_service"];
const EPOCH_KEYS: &[&str] = &["rotate_hours", "recovery_days"];
const KEY_SERVICE_KEYS: &[&str] = &[
    "kind",
    "module",
    "token_label",
    "pin_file",
    "pin_env",
    "deletion_delay_days",
];
const DEPLOYMENT_KEYS: &[&str] = &["instances", "state"];
/// The longest database, role or host name: PostgreSQL's identifier limit, and a DNS name's.
const MAX_NAME: usize = 63;
const MAX_HOST: usize = 253;
/// The longest PKCS#11 token label (`CK_TOKEN_INFO.label`).
const MAX_TOKEN_LABEL: usize = 32;

/// A secret named by a file or an environment variable (phase 5 section 10.4), never a literal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Secret {
    /// `*_file`: a path read when the secret is needed.
    File(String),
    /// `*_env`: the name of the variable that holds it.
    Env(String),
}

/// Where a `postgres` connection goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Endpoint {
    /// `host` and `port`, always over TLS (section 4.2).
    Tcp {
        /// `host`: a name or an address.
        host: String,
        /// `port`, 5432 by default.
        port: u16,
    },
    /// `socket`: a Unix socket directory.
    Socket(String),
}

/// The connection keys a `postgres` backend instance and a `postgres` keyring share.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct Connection {
    /// `host` and `port`, or `socket`.
    pub endpoint: Endpoint,
    /// `database`.
    pub database: String,
    /// The runtime role.
    pub user: String,
    /// The runtime role's password: required over TCP, optional on a socket (peer
    /// authentication).
    pub password: Option<Secret>,
    /// The admin role, used only by the schema-changing CLI commands.
    pub admin_user: Option<String>,
    /// The admin role's password: required over TCP with `admin_user`.
    pub admin_password: Option<Secret>,
    /// Only these roots, never the platform's, when set.
    pub ca_file: Option<String>,
}

#[cfg(feature = "store-postgres")]
impl Connection {
    /// Parse a PostgreSQL connection table using the same validation rules as `[keyring]` and
    /// `[backends.<id>]`.
    pub(crate) fn from_toml(table: &Table, at: &str) -> Result<Self, WorkspaceError> {
        connection(table, at)
    }
}

/// `[backends.<id>]`: a `postgres` instance.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct BackendConfig {
    /// The instance id, matching the space id grammar.
    pub id: String,
    /// How the runtime and admin roles connect.
    pub connection: Connection,
    /// `pool_size`, 1 to 256.
    pub pool_size: u64,
    /// `statement_timeout_ms`, 1 000 to 600 000.
    pub statement_timeout_ms: u64,
    /// `epochs.rotate_hours`.
    pub rotate_hours: u64,
    /// `epochs.recovery_days`.
    pub recovery_days: u64,
}

/// `keyring.key_service.kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyServiceKind {
    /// A PKCS#11 library.
    Pkcs11,
    /// The in-process service of `testkit` builds.
    Test,
}

/// `[keyring.key_service]` (D149).
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct KeyServiceConfig {
    /// `kind`.
    pub kind: KeyServiceKind,
    /// `module`: the vendor's PKCS#11 library; required with `pkcs11`.
    pub module: Option<String>,
    /// `token_label`; required with `pkcs11`.
    pub token_label: Option<String>,
    /// `pin_file` or `pin_env`; required with `pkcs11`.
    pub pin: Option<Secret>,
    /// The service's own delay before destroyed material is gone from it: the deployer's
    /// statement, with no default.
    pub deletion_delay_days: u64,
}

/// `[keyring]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyringConfig {
    /// Key files under `state/keys/keyring/`; single machines only.
    Files,
    /// A PostgreSQL keyring holding only material its key service wraps.
    Postgres {
        /// How the keyring's roles connect.
        connection: Box<Connection>,
        /// `[keyring.key_service]`, which wraps everything the keyring holds.
        key_service: Box<KeyServiceConfig>,
    },
}

/// `deployment.instances`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Instances {
    /// One machine (the default).
    #[default]
    Single,
    /// Several machines behind one URL (D145).
    Shared,
}

/// Where a collection's documents are read from: `source`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum CollectionSource {
    /// Files under the collection's root (the default).
    #[default]
    Files,
    /// The store itself (D146).
    Store,
}

/// What version 9 adds, read and checked; every default before it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct BackendsConfig {
    /// The `postgres` instances, in configuration order.
    pub backends: Vec<BackendConfig>,
    /// `[keyring]`; none when not set.
    pub keyring: Option<KeyringConfig>,
    /// `deployment.instances`.
    pub instances: Instances,
    /// `deployment.state`: the instance holding host state.
    pub state: Option<String>,
    /// `store.max_freeze_minutes`, 5 to 1 440.
    pub max_freeze_minutes: u64,
    /// Each space that names a backend other than `embedded`, with it.
    pub space_backends: Vec<(SpaceId, String)>,
    /// Each collection whose `source` is `store`, as `(space, collection)`.
    pub store_held: Vec<(SpaceId, String)>,
}

impl Default for BackendsConfig {
    fn default() -> Self {
        Self {
            backends: Vec::new(),
            keyring: None,
            instances: Instances::Single,
            state: None,
            max_freeze_minutes: DEFAULT_MAX_FREEZE_MINUTES,
            space_backends: Vec::new(),
            store_held: Vec::new(),
        }
    }
}

impl BackendsConfig {
    /// The backend `space` names: an instance id, or [`EMBEDDED_BACKEND`].
    #[must_use]
    pub fn backend_of(&self, space: &SpaceId) -> &str {
        self.space_backends
            .iter()
            .find(|(id, _)| id == space)
            .map_or(EMBEDDED_BACKEND, |(_, backend)| backend.as_str())
    }

    /// Where a collection's documents are read from.
    #[must_use]
    pub fn source_of(&self, space: &SpaceId, collection: &str) -> CollectionSource {
        if self
            .store_held
            .iter()
            .any(|(id, cid)| id == space && cid == collection)
        {
            CollectionSource::Store
        } else {
            CollectionSource::Files
        }
    }
}

/// A store-held collection's folder is the operator's alone (phase 6, the amendments from step
/// 10), and the host gates it by collection. So no other collection, of any space, may have a root
/// that overlaps it, and no plugin's pack directory (`spaces/<space>/packs`) may either, as written
/// or as resolved through symbolic links, made yet or not: their grants would reach the same files.
/// And it cannot be the person's own (`own = true`), whose file is a document's source.
pub(super) fn check_store_held_roots(
    spaces: &[SpaceConfig],
    store_held: &[(SpaceId, String)],
    workspace: &std::path::Path,
) -> Result<(), WorkspaceError> {
    let overlap = |a: &std::path::Path, b: &std::path::Path| a.starts_with(b) || b.starts_with(a);
    for (held_space, held_id) in store_held {
        let Some(held) = spaces
            .iter()
            .filter(|space| &space.id == held_space)
            .flat_map(|space| space.collections.iter())
            .find(|collection| &collection.id == held_id)
        else {
            continue;
        };
        let key = format!("spaces.{held_space}.collections.{held_id}");
        if held.own {
            return Err(WorkspaceError::config_invalid(
                &format!("{key}.own"),
                "a store-held collection's documents are the source, so it cannot be the person's own, whose files are",
            ));
        }
        // Where its files are or will be: a root not made yet still lands under a link.
        let held_resolved = super::effective_root(workspace, &held.root);
        for space in spaces {
            let packs = format!("spaces/{}/packs", space.id);
            if super::config::roots_overlap(&held.root, &packs)
                || overlap(&held_resolved, &super::effective_root(workspace, &packs))
            {
                return Err(WorkspaceError::config_invalid(
                    &format!("{key}.root"),
                    format!(
                        "`{}` overlaps `{packs}`, where plugins' pack overrides are read; a store-held collection's folder must be apart",
                        held.root
                    ),
                ));
            }
            for collection in &space.collections {
                if &space.id == held_space && &collection.id == held_id {
                    continue;
                }
                let resolved = super::effective_root(workspace, &collection.root);
                if super::config::roots_overlap(&held.root, &collection.root)
                    || overlap(&held_resolved, &resolved)
                {
                    return Err(WorkspaceError::config_invalid(
                        &format!("spaces.{}.collections.{}.root", space.id, collection.id),
                        format!(
                            "`{}` overlaps the root of `{held_space}/{held_id}`, which is held in the store; no other collection may reach a store-held collection's folder",
                            collection.root
                        ),
                    ));
                }
            }
        }
    }
    Ok(())
}

fn invalid(key: &str, problem: impl std::fmt::Display) -> WorkspaceError {
    WorkspaceError::config_invalid(key, problem)
}

fn table_at<'a>(value: Option<&'a Value>, key: &str) -> Result<Option<&'a Table>, WorkspaceError> {
    match value {
        None => Ok(None),
        Some(Value::Table(table)) => Ok(Some(table)),
        Some(_) => Err(invalid(key, "must be a table")),
    }
}

/// A database, role or host name: 1 to `max` visible ASCII characters.
fn name(
    reader: &Reader<'_>,
    at: &str,
    key: &str,
    max: usize,
) -> Result<Option<String>, WorkspaceError> {
    let Some(value) = reader.string(key)? else {
        return Ok(None);
    };
    if value.is_empty() || value.len() > max || !value.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(invalid(
            &format!("{at}.{key}"),
            format!("must be 1 to {max} visible ASCII characters with no space"),
        ));
    }
    Ok(Some(value))
}

/// At most one of `<stem>_file` and `<stem>_env`.
fn secret(reader: &Reader<'_>, at: &str, stem: &str) -> Result<Option<Secret>, WorkspaceError> {
    let (file_key, env_key) = (format!("{stem}_file"), format!("{stem}_env"));
    match (reader.string(&file_key)?, reader.string(&env_key)?) {
        (Some(_), Some(_)) => Err(invalid(
            &format!("{at}.{env_key}"),
            format!("cannot be set with {file_key}; name the secret one way"),
        )),
        (Some(path), None) => {
            check_file_path(&path).map_err(|p| invalid(&format!("{at}.{file_key}"), p))?;
            Ok(Some(Secret::File(path)))
        }
        (None, Some(var)) => {
            check_env_key(&var, &format!("{at}.{env_key}"))?;
            Ok(Some(Secret::Env(var)))
        }
        (None, None) => Ok(None),
    }
}

fn connection(table: &Table, at: &str) -> Result<Connection, WorkspaceError> {
    let reader = Reader::new(Some(table), at);
    let host = name(&reader, at, "host", MAX_HOST)?;
    if host.as_deref().is_some_and(|h| h.contains('/')) {
        return Err(invalid(
            &format!("{at}.host"),
            "must be a host name or an address",
        ));
    }
    let socket = reader.string("socket")?;
    let port = reader.integer("port", 1, 65_535)?;
    let endpoint = match (host, socket) {
        (Some(host), None) => Endpoint::Tcp {
            host,
            port: port
                .and_then(|p| u16::try_from(p).ok())
                .unwrap_or(DEFAULT_PG_PORT),
        },
        (None, Some(socket)) => {
            if port.is_some() {
                return Err(invalid(
                    &format!("{at}.port"),
                    "is only for host, not socket",
                ));
            }
            check_file_path(&socket).map_err(|p| invalid(&format!("{at}.socket"), p))?;
            if !socket.starts_with('/') {
                return Err(invalid(
                    &format!("{at}.socket"),
                    "must be an absolute directory",
                ));
            }
            Endpoint::Socket(socket)
        }
        (Some(_), Some(_)) => {
            return Err(invalid(
                &format!("{at}.socket"),
                "cannot be set with host; set exactly one",
            ));
        }
        (None, None) => return Err(invalid(&format!("{at}.host"), "is required, or socket")),
    };
    let required = |key: &str| {
        name(&reader, at, key, MAX_NAME)?
            .ok_or_else(|| invalid(&format!("{at}.{key}"), "is required"))
    };
    let database = required("database")?;
    let user = required("user")?;
    let tcp = matches!(endpoint, Endpoint::Tcp { .. });
    let password = secret(&reader, at, "password")?;
    if tcp && password.is_none() {
        return Err(invalid(
            &format!("{at}.password_file"),
            "is required over TCP (SCRAM-SHA-256), or password_env; never a literal password",
        ));
    }
    let admin_user = name(&reader, at, "admin_user", MAX_NAME)?;
    let admin_password = secret(&reader, at, "admin_password")?;
    if admin_user.is_none() && admin_password.is_some() {
        return Err(invalid(
            &format!("{at}.admin_user"),
            "is required with an admin password",
        ));
    }
    if tcp && admin_user.is_some() && admin_password.is_none() {
        return Err(invalid(
            &format!("{at}.admin_password_file"),
            "is required over TCP with admin_user, or admin_password_env",
        ));
    }
    let ca_file = reader.string("ca_file")?;
    if let Some(path) = &ca_file {
        check_file_path(path).map_err(|p| invalid(&format!("{at}.ca_file"), p))?;
    }
    Ok(Connection {
        endpoint,
        database,
        user,
        password,
        admin_user,
        admin_password,
        ca_file,
    })
}

fn kind_postgres(reader: &Reader<'_>, at: &str, other: &[&str]) -> Result<String, WorkspaceError> {
    let kind = reader
        .string("kind")?
        .ok_or_else(|| invalid(&format!("{at}.kind"), "is required"))?;
    if kind == "postgres" || other.contains(&kind.as_str()) {
        Ok(kind)
    } else {
        let all: Vec<String> = std::iter::once("postgres")
            .chain(other.iter().copied())
            .map(|k| format!("\"{k}\""))
            .collect();
        Err(invalid(
            &format!("{at}.kind"),
            format!("must be {}", all.join(" or ")),
        ))
    }
}

fn backend(id: &str, table: &Table) -> Result<BackendConfig, WorkspaceError> {
    let at = format!("backends.{id}");
    if id == EMBEDDED_BACKEND {
        return Err(invalid(
            &at,
            "is reserved: the embedded backend is built in and needs no entry",
        ));
    }
    SpaceId::parse(id).map_err(|_| {
        invalid(
            &at,
            format!("`{id}` is not a valid backend id; use ^[a-z][a-z0-9-]{{0,62}}$"),
        )
    })?;
    let reader = Reader::new(Some(table), &at);
    kind_postgres(&reader, &at, &[])?;
    let connection = connection(table, &at)?;
    let epochs_at = format!("{at}.epochs");
    let epochs = Reader::new(table_at(table.get("epochs"), &epochs_at)?, &epochs_at);
    Ok(BackendConfig {
        id: id.to_owned(),
        connection,
        pool_size: reader
            .integer("pool_size", 1, 256)?
            .unwrap_or(DEFAULT_POOL_SIZE),
        statement_timeout_ms: reader
            .integer("statement_timeout_ms", 1_000, 600_000)?
            .unwrap_or(DEFAULT_STATEMENT_TIMEOUT_MS),
        rotate_hours: epochs
            .integer("rotate_hours", 1, 168)?
            .unwrap_or(DEFAULT_ROTATE_HOURS),
        recovery_days: epochs
            .integer("recovery_days", 1, 90)?
            .unwrap_or(DEFAULT_RECOVERY_DAYS),
    })
}

fn key_service(table: &Table) -> Result<KeyServiceConfig, WorkspaceError> {
    let at = "keyring.key_service";
    let reader = Reader::new(Some(table), at);
    let kind = match reader.string("kind")?.as_deref() {
        Some("pkcs11") => KeyServiceKind::Pkcs11,
        Some("test") if cfg!(feature = "testkit") => KeyServiceKind::Test,
        Some("test") => {
            return Err(invalid(
                "keyring.key_service.kind",
                "\"test\" exists only in builds with the testkit feature; use \"pkcs11\"",
            ));
        }
        Some(_) => return Err(invalid("keyring.key_service.kind", "must be \"pkcs11\"")),
        None => return Err(invalid("keyring.key_service.kind", "is required")),
    };
    let module = reader.string("module")?;
    if let Some(path) = &module {
        check_file_path(path).map_err(|p| invalid("keyring.key_service.module", p))?;
    }
    let token_label = name(&reader, at, "token_label", MAX_TOKEN_LABEL)?;
    let pin = secret(&reader, at, "pin")?;
    if kind == KeyServiceKind::Pkcs11 {
        for (key, set) in [
            ("module", module.is_some()),
            ("token_label", token_label.is_some()),
            ("pin_file", pin.is_some()),
        ] {
            if !set {
                let also = if key == "pin_file" {
                    ", or pin_env"
                } else {
                    ""
                };
                return Err(invalid(
                    &format!("{at}.{key}"),
                    format!("is required with kind = \"pkcs11\"{also}"),
                ));
            }
        }
    }
    let deletion_delay_days = reader.integer("deletion_delay_days", 0, 365)?.ok_or_else(|| {
        invalid(
            "keyring.key_service.deletion_delay_days",
            "is required: the key service's own delay, backups included, before destroyed material is gone from it (0 to 365); Umbel never guesses it",
        )
    })?;
    Ok(KeyServiceConfig {
        kind,
        module,
        token_label,
        pin,
        deletion_delay_days,
    })
}

fn keyring(table: &Table) -> Result<KeyringConfig, WorkspaceError> {
    let reader = Reader::new(Some(table), "keyring");
    if kind_postgres(&reader, "keyring", &["files"])? == "files" {
        if let Some(key) = table.keys().find(|key| *key != "kind") {
            return Err(invalid(
                &format!("keyring.{key}"),
                "is only for kind = \"postgres\"",
            ));
        }
        return Ok(KeyringConfig::Files);
    }
    let connection = connection(table, "keyring")?;
    let service = table_at(table.get("key_service"), "keyring.key_service")?.ok_or_else(|| {
        invalid(
            "keyring.key_service",
            "is required with kind = \"postgres\" (D149)",
        )
    })?;
    Ok(KeyringConfig::Postgres {
        connection: Box::new(connection),
        key_service: Box::new(key_service(service)?),
    })
}

impl ConfigFile {
    /// Version 9's backends, keyring and deployment, checked against `spaces` and `mode`;
    /// [`BackendsConfig::default`] before version 9.
    ///
    /// # Errors
    /// `WORKSPACE_CONFIG_INVALID` naming the first key that breaks a rule of section 2.1.
    pub(crate) fn backends(
        &self,
        spaces: &[SpaceConfig],
        mode: AuthMode,
    ) -> Result<BackendsConfig, WorkspaceError> {
        let mut config = BackendsConfig::default();
        if self.version() < 9 {
            return Ok(config);
        }
        for (id, value) in self.section("backends")?.into_iter().flatten() {
            let Some(table) = table_at(Some(value), &format!("backends.{id}"))? else {
                continue;
            };
            config.backends.push(backend(id, table)?);
        }
        let declared = |id: &str| config.backends.iter().any(|backend| backend.id == id);
        let store = Reader::new(self.section("store")?, "store");
        config.max_freeze_minutes = store
            .integer("max_freeze_minutes", 5, 1_440)?
            .unwrap_or(DEFAULT_MAX_FREEZE_MINUTES);
        let deployment = Reader::new(self.section("deployment")?, "deployment");
        config.instances = match deployment.string("instances")?.as_deref() {
            None | Some("single") => Instances::Single,
            Some("shared") => Instances::Shared,
            Some(_) => {
                return Err(invalid(
                    "deployment.instances",
                    "must be \"single\" or \"shared\"",
                ));
            }
        };
        config.state = deployment.string("state")?;
        if let Some(state) = &config.state
            && !declared(state)
        {
            return Err(invalid(
                "deployment.state",
                format!("`{state}` must name a declared [backends.<id>] postgres instance"),
            ));
        }
        let raw_spaces = self.section("spaces")?;
        for space in spaces {
            let at = format!("spaces.{}", space.id.as_str());
            let raw = raw_spaces.and_then(|t| t.get(space.id.as_str()));
            let entry = Reader::new(table_at(raw, &at)?, &at);
            if let Some(name) = entry.string("backend")? {
                if name != EMBEDDED_BACKEND && !declared(&name) {
                    return Err(invalid(
                        &format!("{at}.backend"),
                        format!("`{name}` must be \"embedded\" or a declared [backends.<id>]"),
                    ));
                }
                if name != EMBEDDED_BACKEND {
                    config.space_backends.push((space.id.clone(), name));
                }
            }
            let collections = entry.table_value("collections").and_then(Value::as_table);
            for collection in &space.collections {
                let cat = format!("{at}.collections.{}", collection.id);
                let raw = collections
                    .and_then(|t| t.get(&collection.id))
                    .and_then(Value::as_table);
                match Reader::new(raw, &cat).string("source")?.as_deref() {
                    None | Some("files") => {}
                    Some("store") => {
                        // Section 2.1 admits `store` for markdown and code; a new kind decides here.
                        match collection.kind {
                            CollectionKind::Markdown | CollectionKind::Code => {}
                        }
                        config
                            .store_held
                            .push((space.id.clone(), collection.id.clone()));
                    }
                    Some(_) => {
                        return Err(invalid(
                            &format!("{cat}.source"),
                            "must be \"files\" or \"store\"",
                        ));
                    }
                }
            }
        }
        config.keyring = self.section("keyring")?.map(keyring).transpose()?;
        let uses_postgres = !config.space_backends.is_empty() || config.state.is_some();
        if uses_postgres && config.keyring.is_none() {
            return Err(invalid(
                "keyring",
                "is required when a space or deployment.state names a postgres instance",
            ));
        }
        if config.instances == Instances::Shared {
            check_shared(&config, spaces, mode)?;
        }
        Ok(config)
    }
}

/// `instances = "shared"`'s rules (D145, D146, D149).
fn check_shared(
    config: &BackendsConfig,
    spaces: &[SpaceConfig],
    mode: AuthMode,
) -> Result<(), WorkspaceError> {
    if config.state.is_none() {
        return Err(invalid(
            "deployment.state",
            "is required with instances = \"shared\": the postgres instance holding host state",
        ));
    }
    for space in spaces {
        if config.backend_of(&space.id) == EMBEDDED_BACKEND {
            return Err(invalid(
                &format!("spaces.{}.backend", space.id.as_str()),
                "must name a postgres instance with instances = \"shared\" (D145)",
            ));
        }
        for collection in &space.collections {
            if config.source_of(&space.id, &collection.id) != CollectionSource::Store {
                return Err(invalid(
                    &format!(
                        "spaces.{}.collections.{}.source",
                        space.id.as_str(),
                        collection.id
                    ),
                    "must be \"store\" with instances = \"shared\" (D146)",
                ));
            }
        }
    }
    match &config.keyring {
        Some(KeyringConfig::Postgres { .. }) => {}
        Some(KeyringConfig::Files) => {
            return Err(invalid(
                "keyring.kind",
                "\"files\" is refused with instances = \"shared\" (D149); use \"postgres\"",
            ));
        }
        None => {
            return Err(invalid(
                "keyring",
                "is required with instances = \"shared\"",
            ));
        }
    }
    if !mode.is_hosted() {
        return Err(invalid(
            "auth.mode",
            "must be \"oauth\" or \"gateway\" with instances = \"shared\"; mode none's token is one machine's loopback secret",
        ));
    }
    Ok(())
}

/// `scan` with version 9's keys known when the file is of version 9 or later: the three tables
/// and what they hold, `store.max_freeze_minutes`, a collection's `source`, and
/// `spaces.<id>.backend`, no longer reserved. Each removes one entry the scan made for a key the
/// file really holds there, so a quoted key of the same spelling elsewhere stays unknown.
pub(super) fn known(table: &Table, version: u32, mut scan: KeyScan) -> KeyScan {
    if version < 9 {
        return scan;
    }
    let mut known_unknown: Vec<String> = TOP_KEYS_V9
        .iter()
        .filter(|key| table.contains_key(**key))
        .map(|key| (*key).to_owned())
        .collect();
    let mut known_reserved = Vec::new();
    if let Some(Value::Table(store)) = table.get("store")
        && store.contains_key("max_freeze_minutes")
    {
        known_unknown.push("store.max_freeze_minutes".to_owned());
    }
    for (id, space) in table
        .get("spaces")
        .and_then(Value::as_table)
        .into_iter()
        .flatten()
    {
        let Value::Table(space) = space else { continue };
        if space.contains_key("backend") {
            known_reserved.push(format!("spaces.{id}.backend"));
        }
        let collections = space.get("collections").and_then(Value::as_table);
        for (cid, collection) in collections.into_iter().flatten() {
            if collection
                .as_table()
                .is_some_and(|c| c.contains_key("source"))
            {
                known_unknown.push(format!("spaces.{id}.collections.{cid}.source"));
            }
        }
    }
    let drop_one = |list: &mut Vec<String>, path: &str| {
        if let Some(at) = list.iter().position(|key| key == path) {
            list.remove(at);
        }
    };
    for path in &known_unknown {
        drop_one(&mut scan.unknown, path);
    }
    for path in &known_reserved {
        drop_one(&mut scan.reserved, path);
    }
    scan_v9(table, &mut scan);
    scan
}

/// The unknown keys inside the tables version 9 adds.
fn scan_v9(table: &Table, scan: &mut KeyScan) {
    let with = |only: &[&'static str]| -> Vec<&'static str> {
        CONNECTION_KEYS.iter().chain(only).copied().collect()
    };
    let backend_keys = with(BACKEND_ONLY);
    for (id, entry) in table
        .get("backends")
        .and_then(Value::as_table)
        .into_iter()
        .flatten()
    {
        let Value::Table(entry) = entry else { continue };
        let prefix = format!("backends.{id}");
        scan_table(entry, &prefix, &backend_keys, &[], scan);
        if let Some(Value::Table(epochs)) = entry.get("epochs") {
            scan_table(epochs, &format!("{prefix}.epochs"), EPOCH_KEYS, &[], scan);
        }
    }
    if let Some(Value::Table(keyring)) = table.get("keyring") {
        scan_table(keyring, "keyring", &with(KEYRING_ONLY), &[], scan);
        if let Some(Value::Table(service)) = keyring.get("key_service") {
            scan_table(service, "keyring.key_service", KEY_SERVICE_KEYS, &[], scan);
        }
    }
    if let Some(Value::Table(deployment)) = table.get("deployment") {
        scan_table(deployment, "deployment", DEPLOYMENT_KEYS, &[], scan);
    }
}

/// Whether `key` is one configuration version 9 adds, for the message an older version gives it:
/// phase 6's and the auth profiles specification's (`auth.scope_qualifier`, an issuer's `preset`
/// and claim profile, a person login's `scopes`, `claims_supported_check` and `assurance`).
/// `spaces.<id>.backend` is not: before version 9 it stays reserved, as it was.
fn is_v9_key(key: &str) -> bool {
    let parts: Vec<&str> = key.split('.').collect();
    match parts.as_slice() {
        [top, ..] if TOP_KEYS_V9.contains(top) => true,
        ["store", "max_freeze_minutes"]
        | ["spaces", _, "collections", _, "source"]
        | ["plugins", _, "grants", "records_write", "writers"] => true,
        // The auth profiles specification's keys (3.1, 5; D236).
        ["auth", key] => super::auth_profiles::AUTH_KEYS_V9.contains(key),
        ["auth", "issuers", _, key] => super::auth_profiles::ISSUER_KEYS_V9.contains(key),
        ["auth", "namespaces", _, "person", key] => {
            super::auth_profiles::PERSON_KEYS_V9.contains(key)
        }
        _ => false,
    }
}

/// Why `key`, which the scan of a file of configuration version `version` found unknown, is
/// refused: the version that adds it, or that it is not a known key. Here because the reasons
/// end with version 9's.
pub(super) fn unknown_key(version: u32, key: &str) -> &'static str {
    if version >= 3 && key.ends_with(".content_roots") {
        "was replaced by collections in configuration version 3; declare [spaces.<id>.collections.<cid>] with a root"
    } else if version < 5 && is_v5_key(key) {
        "needs config_version = 5"
    } else if version < 6 && is_v6_key(key) {
        "needs config_version = 6"
    } else if version < 7 && is_v7_key(key) {
        "needs config_version = 7"
    } else if version < 8 && is_v8_key(key) {
        "needs config_version = 8"
    } else if version < 9 && is_v9_key(key) {
        "needs config_version = 9"
    } else if version < 10 && (key == "skills" || key.starts_with("skills.")) {
        "needs config_version = 10"
    } else {
        "is not a known key"
    }
}
