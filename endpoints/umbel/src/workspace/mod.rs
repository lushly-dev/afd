//! The workspace: discovery, `umbel.toml`, the directory layout, race-safe keys and the
//! workspace lock (phase 0 specification, section 2).

mod access;
mod auth_profiles;
mod backends;
mod call_limits;
mod config;
mod discovery;
mod error;
mod hosted;
mod journal_config;
mod keys;
mod layout;
mod person;
mod plugins_config;
mod record_limits;
mod records;
mod space;

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use afd::{FileJournalSink, JournalFileLock, JournalLockError};

pub use crate::auth::presets::Preset;
pub use crate::journal::WorkspaceJournalSink;
pub use access::{AccessToken, PRINCIPAL_KINDS, ReaderEntry, check_member, parse_principal};
pub use auth_profiles::{
    AcrClaim, AssuranceRule, ClaimProfileConfig, ClaimsSupportedCheck, ClientIdClaim, ScopeClaim,
    TokenIdClaim, TokenType,
};
pub use backends::{
    BackendConfig, BackendsConfig, CollectionSource, Connection, DEFAULT_MAX_FREEZE_MINUTES,
    DEFAULT_PG_PORT, DEFAULT_POOL_SIZE, DEFAULT_RECOVERY_DAYS, DEFAULT_ROTATE_HOURS,
    DEFAULT_STATEMENT_TIMEOUT_MS, EMBEDDED_BACKEND, Endpoint, Instances, KeyServiceConfig,
    KeyServiceKind, KeyringConfig, Secret,
};
pub use call_limits::{
    CallLimits, DEFAULT_COMPILED_CALLS, DEFAULT_COMPILED_TIMEOUT_MS, DEFAULT_STORE_MAX_CONNECTIONS,
    MAX_COMPILED_CALLS, MAX_COMPILED_TIMEOUT_MS, MAX_STORE_MAX_CONNECTIONS,
};
pub use config::{
    AccessConfig, AccessGroup, CONFIG_VERSION, CONFIG_VERSIONS, CollectionConfig, CollectionKind,
    Config, ConfigFile, Confirmations, DEFAULT_LOCAL_ID, DEFAULT_MAX_FILE_BYTES,
    DEFAULT_STORE_LOCK_TIMEOUT_MS, HttpConfig, KeyScan, LogConfig, LogFormat, McpApprovals,
    McpConfig, Overrides, PrincipalConfig, SpaceConfig, StoreConfig,
};
pub(crate) use config::{RootProblem, resolve_root};
pub use discovery::{FoundBy, Located, WORKSPACE_ENV, discover, discover_from_process};
pub use error::{WorkspaceError, codes};
pub use hosted::{
    AuthConfig, AuthMode, ClaimMatch, ClientAuth, Delegation, GatewayConfig, GroupClaim,
    IntrospectionClient, IssuerConfig, NamespaceConfig, PersonListener, PersonLogin, RateLimits,
    ServicesConfig, TlsConfig, TokenCheck, UsageConfig,
};
pub use journal_config::{
    DEFAULT_JOURNAL_MAX_AGE_DAYS, DEFAULT_JOURNAL_MAX_SEGMENTS, DEFAULT_JOURNAL_SEGMENT_BYTES,
    JournalConfig, JournalReads, JournalSync, MAX_JOURNAL_MAX_AGE_DAYS, MAX_JOURNAL_MAX_SEGMENTS,
    MAX_JOURNAL_SEGMENT_BYTES, MIN_JOURNAL_SEGMENT_BYTES,
};
pub use keys::{KEY_BYTES, TOKEN_CHARS};
pub use layout::Layout;
pub use person::{
    AssuranceLevel, DEFAULT_DECISION_TTL_S, DEFAULT_LOCAL_PAGE_BIND, DEFAULT_VERIFIED_LEVELS,
    LocalPageConfig, PERSON_DECISION_TTL_MAX_S, PERSON_DECISION_TTL_MIN_S, PersonConfig,
};
pub use plugins_config::{
    DefaultAccess, InstanceJournal, Limits, MemoryWritePolicy, PluginInstance, PluginsConfig,
    RecordsWriters, caps,
};
pub use record_limits::{
    DEFAULT_KIND_POSTINGS, DEFAULT_KIND_RECORDS, MAX_KIND_LIMIT, default_record_quota,
};
pub(crate) use records::effective_root;
pub use records::{
    DEFAULT_MEANING_K, DEFAULT_MEANING_WEIGHT, DEFAULT_MODEL_MAX_LENGTH, DEFAULT_MODEL_TIMEOUT_MS,
    MeaningConfig, ModelConfig, ModelProvider, Pooling, VerifiedAdmits,
};
pub use space::SpaceId;

#[cfg(feature = "auth")]
pub(crate) use hosted::{check_person_origin, check_public_url};
pub(crate) use keys::{read_key, read_token};

/// An opened workspace: a validated configuration over a directory whose `state/` and keys exist.
#[derive(Debug, Clone)]
pub struct Workspace {
    layout: Layout,
    config: Config,
    found_by: FoundBy,
    /// `limits.compiled_calls`, `limits.compiled_timeout_ms` and `store.max_connections` (D204).
    calls: CallLimits,
    /// The bound and the deadline of the compiled-plugin calls of the host over this workspace.
    compiled: std::sync::Arc<crate::plugins::CompiledGate>,
    /// `store.max_connections`: the cap the SQLite stores of the host over this workspace share.
    #[cfg(feature = "store-embedded")]
    connections: umbel_store_embedded::ConnectionLimit,
}

impl Workspace {
    /// Open the workspace at `root` with no overrides, as if `--workspace` named it.
    ///
    /// # Errors
    /// See [`Workspace::open_located`].
    pub fn open(root: impl AsRef<Path>) -> Result<Self, WorkspaceError> {
        let root =
            std::path::absolute(root.as_ref()).unwrap_or_else(|_| root.as_ref().to_path_buf());
        Self::open_located(
            &Located {
                root,
                found_by: FoundBy::Flag,
            },
            &Overrides::default(),
        )
    }

    /// Read and validate `umbel.toml`, apply `overrides`, and create any missing `state/`
    /// directory and approval or confirmation key.
    ///
    /// # Errors
    /// `WORKSPACE_NOT_FOUND` without `umbel.toml`; `WORKSPACE_CONFIG_INVALID` or
    /// `WORKSPACE_CONFIG_UNSUPPORTED` for the file; `WORKSPACE_STATE_UNWRITABLE` when `state/`
    /// cannot be created; `WORKSPACE_KEY_INVALID` for a key under 32 bytes.
    pub fn open_located(located: &Located, overrides: &Overrides) -> Result<Self, WorkspaceError> {
        let layout = Layout::new(&located.root);
        let text =
            fs::read_to_string(layout.config_file()).map_err(|error| match error.kind() {
                ErrorKind::NotFound => WorkspaceError::not_found(format!(
                    "{} holds no umbel.toml",
                    located.root.display()
                )),
                _ => WorkspaceError::unwritable(&layout.config_file(), error),
            })?;
        let file = ConfigFile::parse(&text)?;
        let calls = file.call_limits()?;
        let config = file.into_config(&located.root)?.with_overrides(overrides)?;
        let workspace = Self {
            layout,
            config,
            found_by: located.found_by,
            calls,
            compiled: std::sync::Arc::new(crate::plugins::CompiledGate::of(calls)),
            #[cfg(feature = "store-embedded")]
            connections: umbel_store_embedded::ConnectionLimit::new(
                usize::try_from(calls.max_connections).unwrap_or(usize::MAX),
            ),
        };
        workspace.ensure_state()?;
        Ok(workspace)
    }

    /// Create a workspace in `dir` (made when missing): `umbel.toml` holding only
    /// `config_version = 9`, when given, `name`, and `[principal] on_behalf_of` equal to the
    /// default `local_id`, so a local agent's records belong to the same person as the CLI's
    /// (phase 3 section 3.2); `spaces/main/`; `state/` with the keys and a `.gitignore` of `*`.
    ///
    /// # Errors
    /// `ALREADY_EXISTS` when `dir` holds `umbel.toml`; `WORKSPACE_CONFIG_INVALID` for a bad
    /// `name`; `WORKSPACE_STATE_UNWRITABLE` when something cannot be written.
    pub fn init(dir: impl AsRef<Path>, name: Option<&str>) -> Result<Self, WorkspaceError> {
        Self::init_with(dir, name, &[])
    }

    /// [`init`](Self::init), with `plugins` enabled in their order, as [`init_config`] writes
    /// them (`init --plugins`, #3700). Never overwrites an existing `umbel.toml`.
    ///
    /// # Errors
    /// As [`init`](Self::init), and `WORKSPACE_CONFIG_INVALID` when a plugin's table does not
    /// validate.
    pub fn init_with(
        dir: impl AsRef<Path>,
        name: Option<&str>,
        plugins: &[InitPlugin],
    ) -> Result<Self, WorkspaceError> {
        let dir = std::path::absolute(dir.as_ref()).unwrap_or_else(|_| dir.as_ref().to_path_buf());
        let layout = Layout::new(&dir);
        let text = init_config(&dir, name, plugins)?;

        fs::create_dir_all(&dir).map_err(|error| WorkspaceError::unwritable(&dir, error))?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(layout.config_file())
            .map_err(|error| match error.kind() {
                ErrorKind::AlreadyExists => WorkspaceError::already_exists(&dir),
                _ => WorkspaceError::unwritable(&layout.config_file(), error),
            })?;
        file.write_all(text.as_bytes())
            .map_err(|error| WorkspaceError::unwritable(&layout.config_file(), error))?;
        drop(file);
        let main = layout.spaces_dir().join(SpaceId::MAIN);
        fs::create_dir_all(&main).map_err(|error| WorkspaceError::unwritable(&main, error))?;

        let workspace = Self::open_located(
            &Located {
                root: dir,
                found_by: FoundBy::Flag,
            },
            &Overrides::default(),
        )?;
        let ignore = workspace.layout.state_dir().join(".gitignore");
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&ignore)
        {
            Ok(mut file) => file
                .write_all(b"*\n")
                .map_err(|error| WorkspaceError::unwritable(&ignore, error))?,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(WorkspaceError::unwritable(&ignore, error)),
        }
        Ok(workspace)
    }

    /// A workspace at `dir` as `init` would write it with no plugins, held in memory and
    /// written nowhere, never opened, and with no `state/`: only for asking a binary's
    /// [`HostBuilder`](crate::HostBuilder) which plugins it compiles in before a workspace exists
    /// (`init --plugins`). Never seal a host on it.
    ///
    /// # Errors
    /// `WORKSPACE_CONFIG_INVALID`, which the default configuration never is.
    #[cfg(feature = "cli")]
    pub(crate) fn unwritten(dir: &Path) -> Result<Self, WorkspaceError> {
        let file = ConfigFile::parse(&init_config(dir, None, &[])?)?;
        let calls = file.call_limits()?;
        let config = file.into_config(dir)?;
        Ok(Self {
            layout: Layout::new(dir),
            config,
            found_by: FoundBy::Flag,
            calls,
            compiled: std::sync::Arc::new(crate::plugins::CompiledGate::of(calls)),
            #[cfg(feature = "store-embedded")]
            connections: umbel_store_embedded::ConnectionLimit::new(
                usize::try_from(calls.max_connections).unwrap_or(usize::MAX),
            ),
        })
    }

    /// The workspace directory (absolute).
    pub fn root(&self) -> &Path {
        self.layout.root()
    }

    /// Where each file lives.
    pub fn layout(&self) -> &Layout {
        &self.layout
    }

    /// `state/`.
    pub fn state_dir(&self) -> PathBuf {
        self.layout.state_dir()
    }

    /// The validated configuration.
    pub fn config(&self) -> &Config {
        &self.config
    }

    /// The compiled-plugin call limits and the SQLite cap (D204), each set or its default.
    pub fn call_limits(&self) -> CallLimits {
        self.calls
    }

    /// The records write quota of each principal in each declared kind (D212).
    #[must_use]
    pub fn record_quota(&self) -> umbel_store::lane::RecordQuota {
        self.config.record_quota
    }

    /// The bound and the deadline every compiled-plugin call over this workspace shares.
    pub(crate) fn compiled_gate(&self) -> &std::sync::Arc<crate::plugins::CompiledGate> {
        &self.compiled
    }

    /// The cap the SQLite stores over this workspace share (`store.max_connections`).
    #[cfg(feature = "store-embedded")]
    pub(crate) fn connection_limit(&self) -> &umbel_store_embedded::ConnectionLimit {
        &self.connections
    }

    /// Hold one of the host's turns at its SQLite stores until the hold is dropped, so a test can
    /// fill `store.max_connections`. Compiled in only with the `testkit` feature.
    #[cfg(all(feature = "testkit", feature = "store-embedded"))]
    #[must_use]
    pub fn hold_store_turn(&self) -> umbel_store_embedded::Hold {
        self.connections.hold()
    }

    /// Which rule found the workspace.
    pub fn found_by(&self) -> FoundBy {
        self.found_by
    }

    /// The spaces, in configuration order.
    pub fn spaces(&self) -> &[SpaceConfig] {
        &self.config.spaces
    }

    /// The space used when a call names none.
    pub fn default_space(&self) -> &SpaceId {
        &self.config.default_space
    }

    /// Whether `id` is a declared space.
    pub fn has_space(&self, id: &str) -> bool {
        self.config
            .spaces
            .iter()
            .any(|space| space.id.as_str() == id)
    }

    /// The approval key (at least 32 bytes), created at open.
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a key under 32 bytes.
    pub fn approval_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        keys::read_key(&self.layout.approval_key())
    }

    /// The confirmation key (at least 32 bytes), created at open and shared by every process.
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a key under 32 bytes.
    pub fn confirmation_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        keys::read_key(&self.layout.confirmation_key())
    }

    /// The key of the rate limits' counter names (32 bytes), created race-safe on first use and
    /// shared by every process, so every process keys one caller alike.
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a key under 32 bytes; `WORKSPACE_STATE_UNWRITABLE` when it
    /// cannot be created.
    pub fn limits_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        keys::ensure_key(&self.layout.limits_key())
    }

    /// The key of sealed positions (32 bytes), created race-safe on first use and shared by
    /// every process, so a position one process seals another opens (phase 5 section 9.3).
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a key under 32 bytes; `WORKSPACE_STATE_UNWRITABLE` when it
    /// cannot be created.
    pub fn cursor_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        keys::ensure_key(&self.layout.cursor_key())
    }

    /// The person page's key (`state/keys/person.key`, phase 5 section 7.2), created race-safe on
    /// first use and shared by every process.
    ///
    /// # Errors
    /// As [`Self::cursor_key`].
    pub fn person_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        keys::ensure_key(&self.layout.person_key())
    }

    /// The relay's sealing key (`state/keys/relay.key`, phase 5 section 7.3), created race-safe on
    /// first use and shared by every process.
    ///
    /// # Errors
    /// As [`Self::cursor_key`].
    pub fn relay_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        keys::ensure_key(&self.layout.relay_key())
    }

    /// The HTTP bearer token, created race-safe on first use.
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a malformed token.
    pub fn http_token(&self) -> Result<String, WorkspaceError> {
        keys::ensure_token(&self.layout.http_token())
    }

    /// The segmented journal sink for this workspace, locked through `state/lock` and waiting
    /// `journal.lock_timeout_ms`. Appends continue monotonic sequences across closed segments and
    /// honor `[journal]` rotation and retention; reads stream across closed segments plus the
    /// active `state/journal.jsonl`. An entry that becomes an event of a declared space marks
    /// that space pending, so its next read catches the stream up.
    pub fn journal_sink(&self) -> crate::journal::WorkspaceJournalSink {
        crate::journal::WorkspaceJournalSink::new(
            self.layout.clone(),
            self.config.journal.clone(),
            self.spaces().iter().map(|space| space.id.clone()).collect(),
        )
    }

    /// Take the workspace journal lock (`state/lock`), waiting up to `journal.lock_timeout_ms`.
    /// Held across journal writes, rotation, pruning, and workspace restore — never across
    /// per-space event projection (which takes `state/spaces/<space>/projection.lock`).
    ///
    /// # Errors
    /// `WORKSPACE_LOCK_TIMEOUT`; `WORKSPACE_STATE_UNWRITABLE` when the lock file cannot be opened.
    pub fn lock(&self) -> Result<JournalFileLock, WorkspaceError> {
        take_lock(&self.layout, self.config.journal.lock_timeout_ms)
    }

    fn ensure_state(&self) -> Result<(), WorkspaceError> {
        let mut dirs = vec![self.layout.keys_dir()];
        dirs.extend(
            self.config
                .spaces
                .iter()
                .map(|space| self.layout.cursors_dir(&space.id)),
        );
        for dir in dirs {
            fs::create_dir_all(&dir).map_err(|error| WorkspaceError::unwritable(&dir, error))?;
        }
        keys::ensure_key(&self.layout.approval_key())?;
        keys::ensure_key(&self.layout.confirmation_key())?;
        Ok(())
    }
}

/// A plugin that `init --plugins` enables (#3700): the compiled plugin `id`, enabled as
/// `source = "compiled:<id>"`, and the write grants (those that need an allow list) that its
/// manifest declares, each allowed for the default space.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct InitPlugin {
    /// The compiled plugin's id, also the instance id.
    pub id: String,
    /// The write grants allowed for the default space, in the manifest's order.
    pub write_grants: Vec<String>,
}

impl InitPlugin {
    /// The compiled plugin `id`, with `write_grants` allowed for the default space.
    pub fn new(id: impl Into<String>, write_grants: Vec<String>) -> Self {
        Self {
            id: id.into(),
            write_grants,
        }
    }

    /// The allow-list entry that gives `grant` the whole default space: `main/*` for a grant
    /// that lists collections (`content_write`, `documents_write`), else `main`.
    pub fn allow_entry(grant: &str) -> String {
        if plugins_config::is_collection_level(grant) {
            format!("{}/*", SpaceId::MAIN)
        } else {
            SpaceId::MAIN.to_owned()
        }
    }
}

/// The `umbel.toml` that [`Workspace::init_with`] writes in `dir`, validated through the
/// configuration parser and written nowhere: `init --dry-run` prints it. It is a local,
/// single-person workspace, so every write grant of an enabled plugin is allowed for the
/// default space, `main` (the owner's decision 4 on #3700); it sets no hosted mode.
///
/// # Errors
/// `WORKSPACE_CONFIG_INVALID` for a bad `name` or a plugin table that does not validate.
pub fn init_config(
    dir: &Path,
    name: Option<&str>,
    plugins: &[InitPlugin],
) -> Result<String, WorkspaceError> {
    use toml::{Table, Value};
    let mut table = Table::new();
    table.insert(
        "config_version".into(),
        Value::Integer(i64::from(CONFIG_VERSION)),
    );
    if let Some(name) = name {
        table.insert("name".into(), Value::String(name.to_owned()));
    }
    let mut principal = Table::new();
    principal.insert(
        "on_behalf_of".into(),
        Value::String(DEFAULT_LOCAL_ID.to_owned()),
    );
    table.insert("principal".into(), Value::Table(principal));
    if !plugins.is_empty() {
        let mut section = Table::new();
        section.insert(
            "enabled".into(),
            Value::Array(
                plugins
                    .iter()
                    .map(|plugin| Value::String(plugin.id.clone()))
                    .collect(),
            ),
        );
        for plugin in plugins {
            let mut instance = Table::new();
            instance.insert(
                "source".into(),
                Value::String(format!("compiled:{}", plugin.id)),
            );
            if !plugin.write_grants.is_empty() {
                let mut grants = Table::new();
                for grant in &plugin.write_grants {
                    let mut allow = Table::new();
                    allow.insert(
                        "allow".into(),
                        Value::Array(vec![Value::String(InitPlugin::allow_entry(grant))]),
                    );
                    grants.insert(grant.clone(), Value::Table(allow));
                }
                instance.insert("grants".into(), Value::Table(grants));
            }
            section.insert(plugin.id.clone(), Value::Table(instance));
        }
        table.insert("plugins".into(), Value::Table(section));
    }
    let text =
        toml::to_string(&table).map_err(|error| WorkspaceError::config_invalid("name", error))?;
    ConfigFile::parse(&text)?.into_config(dir)?;
    Ok(text)
}

pub(crate) fn shared_sink(layout: &Layout, lock_timeout_ms: u64) -> FileJournalSink {
    FileJournalSink::shared(layout.journal_file(), layout.lock_file())
        .with_lock_timeout(Duration::from_millis(lock_timeout_ms))
}

pub(crate) fn take_lock(
    layout: &Layout,
    lock_timeout_ms: u64,
) -> Result<JournalFileLock, WorkspaceError> {
    shared_sink(layout, lock_timeout_ms)
        .lock()
        .map_err(|error| match error {
            JournalLockError::Timeout { waited_ms } => WorkspaceError::lock_timeout(waited_ms),
            other => WorkspaceError::unwritable(&layout.lock_file(), other),
        })
}
