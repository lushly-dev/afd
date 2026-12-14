//! The workspace: discovery, `umbel.toml`, the directory layout, race-safe keys and the
//! workspace lock (phase 0 specification, section 2).

mod access;
mod auth_profiles;
mod backends;
mod call_limits;
mod config;
mod config_version;
mod discovery;
mod discovery_config;
mod error;
mod hosted;
mod journal_config;
mod keys;
mod layout;
#[cfg(feature = "store-postgres")]
mod peer_digest;
mod person;
mod plugins_config;
mod record_limits;
mod records;
mod skills_config;
mod space;

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
#[cfg(feature = "store-postgres")]
use std::sync::OnceLock;
use std::time::Duration;

use afd::{FileJournalSink, JournalFileLock, JournalLockError};
#[cfg(feature = "store-postgres")]
use zeroize::Zeroizing;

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
    McpConfig, Overrides, PrincipalConfig, RETIRED_CONFIG_VERSIONS, SpaceConfig, StoreConfig,
};
pub(crate) use config::{RootProblem, resolve_root};
pub use discovery::{FoundBy, Located, WORKSPACE_ENV, discover, discover_from_process};
pub use discovery_config::DiscoveryConfig;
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
#[cfg(feature = "cli")]
pub(crate) use person::local_page_bind;
pub use person::{
    AssuranceLevel, DEFAULT_DECISION_TTL_S, DEFAULT_LOCAL_PAGE_BIND, DEFAULT_VERIFIED_LEVELS,
    LocalPageConfig, PERSON_DECISION_TTL_MAX_S, PERSON_DECISION_TTL_MIN_S, PersonConfig,
};
#[cfg(feature = "cli")]
pub(crate) use plugins_config::takes_default_access;
pub use plugins_config::{
    DefaultAccess, InstanceJournal, Limits, MemoryWritePolicy, PluginInstance, PluginsConfig,
    RecordsWriters, caps,
};
pub use record_limits::{
    DEFAULT_KIND_POSTINGS, DEFAULT_KIND_RECORDS, MAX_KIND_LIMIT, default_record_quota,
};
pub(crate) use records::effective_root;
#[cfg(feature = "cli")]
pub(crate) use records::is_space_person;
pub use records::{
    DEFAULT_MEANING_K, DEFAULT_MEANING_WEIGHT, DEFAULT_MODEL_MAX_LENGTH, DEFAULT_MODEL_TIMEOUT_MS,
    MeaningConfig, ModelConfig, ModelProvider, Pooling, VerifiedAdmits,
};
pub use skills_config::SkillsConfig;
pub use space::SpaceId;

#[cfg(feature = "auth")]
pub(crate) use hosted::{check_person_origin, check_public_url};
pub(crate) use keys::{read_key, read_token};

/// In-memory zeroizing bundle of the six symmetric host keys loaded once from the keyring at
/// start in a `shared` deployment (phase 6 specification, section 5.5).
#[cfg(feature = "store-postgres")]
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SharedHostKeys {
    pub(crate) approval: Zeroizing<Vec<u8>>,
    pub(crate) confirmation: Zeroizing<Vec<u8>>,
    pub(crate) limits: Zeroizing<Vec<u8>>,
    pub(crate) cursor: Zeroizing<Vec<u8>>,
    pub(crate) person: Zeroizing<Vec<u8>>,
    pub(crate) relay: Zeroizing<Vec<u8>>,
}

#[cfg(feature = "store-postgres")]
impl std::fmt::Debug for SharedHostKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SharedHostKeys").finish_non_exhaustive()
    }
}

#[cfg(feature = "store-postgres")]
#[derive(Clone, Default)]
struct SharedEventLogSlot(Arc<OnceLock<Arc<dyn umbel_store::state::EventLog>>>);

#[cfg(feature = "store-postgres")]
impl std::fmt::Debug for SharedEventLogSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SharedEventLogSlot")
            .field("initialized", &self.0.get().is_some())
            .finish()
    }
}

/// An opened workspace: a validated configuration over a directory whose `state/` and keys exist.
#[derive(Debug, Clone)]
pub struct Workspace {
    layout: Layout,
    config: Config,
    found_by: FoundBy,
    /// `limits.compiled_calls`, `limits.compiled_timeout_ms` and `store.max_connections` (D204).
    calls: CallLimits,
    /// The bound and the deadline of the compiled-plugin calls of the host over this workspace.
    compiled: Arc<crate::plugins::CompiledGate>,
    /// `store.max_connections`: the cap the SQLite stores of the host over this workspace share.
    #[cfg(feature = "store-embedded")]
    connections: umbel_store_embedded::ConnectionLimit,
    /// In-memory host keys loaded from the keyring in `deployment.instances = "shared"` mode.
    #[cfg(feature = "store-postgres")]
    shared_keys: Arc<OnceLock<SharedHostKeys>>,
    #[cfg(feature = "store-postgres")]
    shared_event_log: SharedEventLogSlot,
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

    /// Clone this workspace with a freshly parsed [`Config`], preserving the host's shared
    /// [`ConnectionLimit`] (D204) and compiled-plugin gate so live diagnostics like
    /// `workspace-doctor` observe on-disk `umbel.toml` edits without bypassing the host's
    /// SQLite connection cap.
    #[must_use]
    pub(crate) fn with_fresh_config(&self, config: Config) -> Self {
        let mut next = self.clone();
        next.config = config;
        next
    }

    /// Read and validate `umbel.toml`, apply `overrides`, and create any missing `state/`
    /// directory and approval or confirmation key.
    ///
    /// # Errors
    /// `WORKSPACE_NOT_FOUND` without `umbel.toml`; `WORKSPACE_CONFIG_INVALID` or
    /// `WORKSPACE_CONFIG_UNSUPPORTED` for the file; `WORKSPACE_STATE_UNWRITABLE` when `state/`
    /// cannot be created; `WORKSPACE_KEY_INVALID` for a key under 32 bytes.
    pub fn open_located(located: &Located, overrides: &Overrides) -> Result<Self, WorkspaceError> {
        let workspace = Self::open_located_inner(located, overrides, false)?;
        workspace.ensure_state()?;
        Ok(workspace)
    }

    /// Open a located workspace WITHOUT initializing `state/` directories or host keys. Used by
    /// direct CLI storage commands (`store-init`, `store-certify`, `store-move`, `store-move-abort`)
    /// so opening an unmigrated workspace never creates keys or cursor directories through a
    /// pre-existing symlink before migration validates `state/`.
    #[cfg_attr(not(feature = "cli"), allow(dead_code))]
    pub(crate) fn open_located_without_state_init(
        located: &Located,
        overrides: &Overrides,
    ) -> Result<Self, WorkspaceError> {
        Self::open_located_inner(located, overrides, false)
    }

    /// Open a located workspace whose `umbel.toml` may be of a retired version, read as that
    /// version read before the collapse, without initializing `state/` or keys: only for
    /// `workspace-migrate`, which backs it up and migrates it (phase 7 specification section 1.4).
    /// Never seal a host on it.
    ///
    /// # Errors
    /// As [`open_located`](Self::open_located), but a retired version opens.
    #[cfg_attr(
        not(all(feature = "cli", feature = "store-embedded")),
        allow(dead_code)
    )]
    pub(crate) fn open_for_migration(located: &Located) -> Result<Self, WorkspaceError> {
        Self::open_located_inner(located, &Overrides::default(), true)
    }

    fn open_located_inner(
        located: &Located,
        overrides: &Overrides,
        retired: bool,
    ) -> Result<Self, WorkspaceError> {
        let layout = Layout::new(&located.root);
        let text =
            fs::read_to_string(layout.config_file()).map_err(|error| match error.kind() {
                ErrorKind::NotFound => WorkspaceError::not_found(format!(
                    "{} holds no umbel.toml",
                    located.root.display()
                )),
                _ => WorkspaceError::unwritable(&layout.config_file(), error),
            })?;
        let file = if retired {
            ConfigFile::parse_retired(&text)?
        } else {
            ConfigFile::parse(&text)?
        };
        let calls = file.call_limits()?;
        let config = file.into_config(&located.root)?.with_overrides(overrides)?;
        Ok(Self {
            layout,
            config,
            found_by: located.found_by,
            calls,
            compiled: Arc::new(crate::plugins::CompiledGate::of(calls)),
            #[cfg(feature = "store-embedded")]
            connections: umbel_store_embedded::ConnectionLimit::new(
                usize::try_from(calls.max_connections).unwrap_or(usize::MAX),
            ),
            #[cfg(feature = "store-postgres")]
            shared_keys: Arc::new(OnceLock::new()),
            #[cfg(feature = "store-postgres")]
            shared_event_log: SharedEventLogSlot::default(),
        })
    }

    /// Create a workspace in `dir` (made when missing): `umbel.toml` holding only
    /// `config_version = 10`, when given, `name`, and `[principal] on_behalf_of` equal to the
    /// default `local_id`, so a local agent's records belong to the same person as the CLI's
    /// (phase 3 section 3.2); `spaces/main/`; `state/` with the keys and a `.gitignore` of `*`.
    ///
    /// # Errors
    /// `ALREADY_EXISTS` when `dir` holds `umbel.toml`; `WORKSPACE_CONFIG_INVALID` for a bad
    /// `name`; `WORKSPACE_STATE_UNWRITABLE` when something cannot be written.
    pub fn init(dir: impl AsRef<Path>, name: Option<&str>) -> Result<Self, WorkspaceError> {
        Self::init_with(dir, name, &[], &InitOptions::default())
    }

    /// [`init`](Self::init), with `plugins` enabled in their order and `options` written, as
    /// [`init_config`] writes them (`init --plugins`, #3700; the other options, #4023). Never
    /// overwrites an existing `umbel.toml`.
    ///
    /// # Errors
    /// As [`init`](Self::init), and `WORKSPACE_CONFIG_INVALID` when what it would write does not
    /// validate.
    pub fn init_with(
        dir: impl AsRef<Path>,
        name: Option<&str>,
        plugins: &[InitPlugin],
        options: &InitOptions,
    ) -> Result<Self, WorkspaceError> {
        let dir = std::path::absolute(dir.as_ref()).unwrap_or_else(|_| dir.as_ref().to_path_buf());
        let layout = Layout::new(&dir);
        let text = init_config(&dir, name, plugins, options)?;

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
        let file = ConfigFile::parse(&init_config(dir, None, &[], &InitOptions::default())?)?;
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
            #[cfg(feature = "store-postgres")]
            shared_event_log: SharedEventLogSlot::default(),
            #[cfg(feature = "store-postgres")]
            shared_keys: std::sync::Arc::new(std::sync::OnceLock::new()),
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

    #[cfg(test)]
    pub(crate) fn config_mut(&mut self) -> &mut Config {
        &mut self.config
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

    /// Whether this workspace runs in `deployment.instances = "shared"` mode (section 5.1).
    #[must_use]
    pub fn is_shared_deployment(&self) -> bool {
        self.config.backends.instances == Instances::Shared
    }

    /// Reset shared-deployment runtime slots when sealing a fresh `Host` from a possibly-cloned
    /// `Workspace` so two sealed hosts never share a `SharedHostKeys` or `EventLog` slot (Astra B1).
    #[cfg(feature = "store-postgres")]
    pub(crate) fn reset_shared_slots(&mut self) {
        self.shared_keys = Arc::new(OnceLock::new());
        self.shared_event_log = SharedEventLogSlot::default();
    }

    /// Populate the in-memory host keys loaded once at start from the keyring in `shared` mode,
    /// failing closed if the slot was already populated with a different key bundle.
    #[cfg(feature = "store-postgres")]
    pub(crate) fn set_shared_keys(&self, keys: SharedHostKeys) -> Result<(), WorkspaceError> {
        if let Err(new_keys) = self.shared_keys.set(keys)
            && self.shared_keys.get() != Some(&new_keys)
        {
            return Err(WorkspaceError::unwritable(
                &self.layout.keys_dir(),
                "shared host keys slot is already populated with a different signing bundle; open a fresh Workspace per Host",
            ));
        }
        Ok(())
    }

    #[cfg(feature = "store-postgres")]
    fn shared_key(
        &self,
        name: &str,
        pick: impl FnOnce(&SharedHostKeys) -> &[u8],
    ) -> Result<Vec<u8>, WorkspaceError> {
        let keys = self.shared_keys.get().ok_or_else(|| {
            WorkspaceError::unwritable(
                &self.layout.keys_dir().join(format!("{name}.key")),
                format!("shared host key `{name}` has not been loaded from the keyring yet"),
            )
        })?;
        Ok(pick(keys).to_vec())
    }

    #[cfg(not(feature = "store-postgres"))]
    fn shared_key_unavailable(&self, name: &str) -> WorkspaceError {
        WorkspaceError::unwritable(
            &self.layout.keys_dir().join(format!("{name}.key")),
            "deployment.instances = \"shared\" requires the `store-postgres` feature",
        )
    }

    /// The approval key (at least 32 bytes), created at open (or loaded from the keyring in
    /// `shared` mode).
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a key under 32 bytes.
    pub fn approval_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        if self.is_shared_deployment() {
            #[cfg(feature = "store-postgres")]
            return self.shared_key("approval", |k| &k.approval);
            #[cfg(not(feature = "store-postgres"))]
            return Err(self.shared_key_unavailable("approval"));
        }
        keys::read_key(&self.layout.approval_key())
    }

    /// The confirmation key (at least 32 bytes), created at open and shared by every process.
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a key under 32 bytes.
    pub fn confirmation_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        if self.is_shared_deployment() {
            #[cfg(feature = "store-postgres")]
            return self.shared_key("confirmation", |k| &k.confirmation);
            #[cfg(not(feature = "store-postgres"))]
            return Err(self.shared_key_unavailable("confirmation"));
        }
        keys::read_key(&self.layout.confirmation_key())
    }

    /// The key of the rate limits' counter names (32 bytes), created race-safe on first use and
    /// shared by every process, so every process keys one caller alike.
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a key under 32 bytes; `WORKSPACE_STATE_UNWRITABLE` when it
    /// cannot be created.
    pub fn limits_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        if self.is_shared_deployment() {
            #[cfg(feature = "store-postgres")]
            return self.shared_key("limits", |k| &k.limits);
            #[cfg(not(feature = "store-postgres"))]
            return Err(self.shared_key_unavailable("limits"));
        }
        keys::ensure_key(&self.layout.limits_key())
    }

    /// The key of sealed positions (32 bytes), created race-safe on first use and shared by
    /// every process, so a position one process seals another opens (phase 5 section 9.3).
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a key under 32 bytes; `WORKSPACE_STATE_UNWRITABLE` when it
    /// cannot be created.
    pub fn cursor_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        if self.is_shared_deployment() {
            #[cfg(feature = "store-postgres")]
            return self.shared_key("cursor", |k| &k.cursor);
            #[cfg(not(feature = "store-postgres"))]
            return Err(self.shared_key_unavailable("cursor"));
        }
        keys::ensure_key(&self.layout.cursor_key())
    }

    /// The person page's key (`state/keys/person.key`, phase 5 section 7.2), created race-safe on
    /// first use and shared by every process.
    ///
    /// # Errors
    /// As [`Self::cursor_key`].
    pub fn person_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        if self.is_shared_deployment() {
            #[cfg(feature = "store-postgres")]
            return self.shared_key("person", |k| &k.person);
            #[cfg(not(feature = "store-postgres"))]
            return Err(self.shared_key_unavailable("person"));
        }
        keys::ensure_key(&self.layout.person_key())
    }

    /// The relay's sealing key (`state/keys/relay.key`, phase 5 section 7.3), created race-safe on
    /// first use and shared by every process.
    ///
    /// # Errors
    /// As [`Self::cursor_key`].
    pub fn relay_key(&self) -> Result<Vec<u8>, WorkspaceError> {
        if self.is_shared_deployment() {
            #[cfg(feature = "store-postgres")]
            return self.shared_key("relay", |k| &k.relay);
            #[cfg(not(feature = "store-postgres"))]
            return Err(self.shared_key_unavailable("relay"));
        }
        keys::ensure_key(&self.layout.relay_key())
    }

    /// The HTTP bearer token, created race-safe on first use.
    ///
    /// # Errors
    /// `WORKSPACE_KEY_INVALID` for a malformed token.
    pub fn http_token(&self) -> Result<String, WorkspaceError> {
        keys::ensure_token(&self.layout.http_token())
    }

    /// Install the shared PostgreSQL [`umbel_store::state::EventLog`] once `HostBuilder::seal`
    /// opens `@state` so `journal_sink()` and `store-check` route to PostgreSQL without touching
    /// local disk.
    #[cfg(feature = "store-postgres")]
    pub(crate) fn set_shared_event_log(&self, log: Arc<dyn umbel_store::state::EventLog>) {
        let _ = self.shared_event_log.0.set(log);
    }

    /// Return the installed shared PostgreSQL [`umbel_store::state::EventLog`], if sealed in
    /// `shared` mode.
    #[cfg(feature = "store-postgres")]
    pub(crate) fn shared_event_log(&self) -> Option<Arc<dyn umbel_store::state::EventLog>> {
        self.shared_event_log.0.get().map(Arc::clone)
    }

    /// The segmented journal sink for this workspace, locked through `state/lock` and waiting
    /// `journal.lock_timeout_ms`. In `deployment.instances = "shared"`, routes to the PostgreSQL
    /// `@state` event log when sealed (or refuses local file I/O if unsealed).
    pub fn journal_sink(&self) -> crate::journal::WorkspaceJournalSink {
        if self.is_shared_deployment() {
            #[cfg(feature = "store-postgres")]
            let shared_log = self.shared_event_log();
            #[cfg(not(feature = "store-postgres"))]
            let shared_log = None;
            return crate::journal::WorkspaceJournalSink::new_shared(
                self.layout.clone(),
                self.config.journal.clone(),
                self.spaces().iter().map(|space| space.id.clone()).collect(),
                shared_log,
            );
        }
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
        // Shared deployments keep all host state and host keys in PostgreSQL `@state` and the
        // keyring (sections 5.3, 5.5, 5.6); never create `state/keys/` or `state/spaces/` on disk.
        if self.is_shared_deployment() {
            return Ok(());
        }
        let state_dir = self.layout.state_dir();
        match fs::symlink_metadata(&state_dir) {
            Ok(meta) if !meta.file_type().is_dir() => {
                return Err(WorkspaceError::unwritable(
                    &state_dir,
                    std::io::Error::new(
                        ErrorKind::AlreadyExists,
                        "state path exists and is not a directory",
                    ),
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(WorkspaceError::unwritable(&state_dir, error)),
        }
        // Never recreate deleted local keys or cursor directories while `store-move --state` is in
        // progress (`state/state-move.json`) or after cutover completed (`state/state-moved.json`);
        // `HostBuilder::seal` also refuses to open the workspace in `single` mode.
        if umbel_store_embedded::state::state_move_fenced(&state_dir) {
            return Ok(());
        }
        fs::create_dir_all(&state_dir)
            .map_err(|error| WorkspaceError::unwritable(&state_dir, error))?;
        let _move_guard =
            match umbel_store_embedded::state::acquire_state_write_guard(&state_dir, "workspace") {
                Ok(guard) => guard,
                Err(umbel_store::state::StateError::Timeout { .. }) => {
                    if umbel_store_embedded::state::state_move_fenced(&state_dir) {
                        return Ok(());
                    }
                    return Err(WorkspaceError::lock_timeout(0));
                }
                Err(error) => return Err(WorkspaceError::unwritable(&state_dir, error)),
            };
        let keys_dir = self.layout.keys_dir();
        #[cfg(windows)]
        umbel_windows::security::ensure_owner_only_dir(&keys_dir)
            .map_err(|error| WorkspaceError::unwritable(&keys_dir, error))?;
        #[cfg(not(windows))]
        fs::create_dir_all(&keys_dir)
            .map_err(|error| WorkspaceError::unwritable(&keys_dir, error))?;
        for space in &self.config.spaces {
            let dir = self.layout.cursors_dir(&space.id);
            fs::create_dir_all(&dir).map_err(|error| WorkspaceError::unwritable(&dir, error))?;
        }
        keys::ensure_key(&self.layout.approval_key())?;
        keys::ensure_key(&self.layout.confirmation_key())?;
        Ok(())
    }
}

/// A plugin that `init --plugins` enables (#3700): the compiled plugin `id`, enabled as
/// `source = "compiled:<id>"`, and the write grants (those that need an allow list) that its
/// manifest declares, each allowed for the default space, with the `default_access` of those
/// `init --grant-access` names (#4023).
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct InitPlugin {
    /// The compiled plugin's id, also the instance id.
    pub id: String,
    /// The write grants allowed for the default space, in the manifest's order.
    pub write_grants: Vec<String>,
    /// `default_access` of some of those grants, by grant name; none is written for the rest, and
    /// [`init_config`] refuses a grant that is not one of `write_grants`.
    pub default_access: BTreeMap<String, DefaultAccess>,
}

impl InitPlugin {
    /// The compiled plugin `id`, with `write_grants` allowed for the default space.
    pub fn new(id: impl Into<String>, write_grants: Vec<String>) -> Self {
        Self {
            id: id.into(),
            write_grants,
            default_access: BTreeMap::new(),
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

/// What `init` writes besides the plugins (#4023), each into the table that holds it; `None`
/// or empty writes nothing, so the parser's default holds.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct InitOptions {
    /// `[spaces.main] person`: the person whose decisions give standing in the default space.
    pub person: Option<String>,
    /// `[person.local]`, enabled on this loopback address: the local person page.
    pub person_page: Option<std::net::SocketAddr>,
    /// `[person] decision_ttl_s`.
    pub decision_ttl_s: Option<u64>,
    /// `[mcp] first_class_tools`, in order.
    pub first_class_tools: Vec<String>,
}

impl InitOptions {
    /// Whether any option is set.
    pub fn is_empty(&self) -> bool {
        self == &Self::default()
    }
}

/// The `umbel.toml` that [`Workspace::init_with`] writes in `dir`, validated through the
/// configuration parser and written nowhere: `init --dry-run` prints it. It is a local,
/// single-person workspace, so every write grant of an enabled plugin is allowed for the
/// default space, `main` (the owner's decision 4 on #3700); it sets no hosted mode. Each of
/// `options` and each plugin's `default_access` is written into the table it names, whatever
/// the order of `plugins` (#4023).
///
/// # Errors
/// `WORKSPACE_CONFIG_INVALID` for a bad `name`, a `default_access` for a grant the plugin is not
/// given, or anything that does not validate.
pub fn init_config(
    dir: &Path,
    name: Option<&str>,
    plugins: &[InitPlugin],
    options: &InitOptions,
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
    if let Some(person) = &options.person {
        let mut space = Table::new();
        space.insert("person".into(), Value::String(person.clone()));
        let mut spaces = Table::new();
        spaces.insert(SpaceId::MAIN.into(), Value::Table(space));
        table.insert("spaces".into(), Value::Table(spaces));
    }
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
            if let Some(grant) = plugin
                .default_access
                .keys()
                .find(|grant| !plugin.write_grants.contains(grant))
            {
                return Err(WorkspaceError::config_invalid(
                    &format!("plugins.{}.grants.{grant}.default_access", plugin.id),
                    "names a write grant the plugin is not given",
                ));
            }
            let mut instance = Table::new();
            instance.insert(
                "source".into(),
                Value::String(format!("compiled:{}", plugin.id)),
            );
            if !plugin.write_grants.is_empty() {
                let mut grants = Table::new();
                for grant in &plugin.write_grants {
                    let mut entry = Table::new();
                    entry.insert(
                        "allow".into(),
                        Value::Array(vec![Value::String(InitPlugin::allow_entry(grant))]),
                    );
                    if let Some(access) = plugin.default_access.get(grant) {
                        entry.insert(
                            "default_access".into(),
                            Value::String(access.as_str().to_owned()),
                        );
                    }
                    grants.insert(grant.clone(), Value::Table(entry));
                }
                instance.insert("grants".into(), Value::Table(grants));
            }
            section.insert(plugin.id.clone(), Value::Table(instance));
        }
        table.insert("plugins".into(), Value::Table(section));
    }
    if options.decision_ttl_s.is_some() || options.person_page.is_some() {
        let mut person = Table::new();
        if let Some(ttl) = options.decision_ttl_s {
            person.insert(
                "decision_ttl_s".into(),
                Value::Integer(i64::try_from(ttl).unwrap_or(i64::MAX)),
            );
        }
        if let Some(bind) = options.person_page {
            let mut local = Table::new();
            local.insert("enabled".into(), Value::Boolean(true));
            local.insert("bind".into(), Value::String(bind.to_string()));
            person.insert("local".into(), Value::Table(local));
        }
        table.insert("person".into(), Value::Table(person));
    }
    if !options.first_class_tools.is_empty() {
        let mut mcp = Table::new();
        mcp.insert(
            "first_class_tools".into(),
            Value::Array(
                options
                    .first_class_tools
                    .iter()
                    .map(|tool| Value::String(tool.clone()))
                    .collect(),
            ),
        );
        table.insert("mcp".into(), Value::Table(mcp));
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
