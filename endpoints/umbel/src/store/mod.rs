//! The host's stores: one SQLite store and one tantivy index per space, opened on first use and
//! shared by every call of this process (phase 2 specification, section 3.2). Several processes
//! may open one space's stores at once; nothing here is request state.

use std::sync::Arc;

use afd::CommandError;
use umbel_store::StoreError;

#[cfg(feature = "store-embedded")]
pub(crate) mod embedded;

/// Run synchronous store or host-state I/O on Tokio's blocking pool with
/// [`umbel_store::blocking::in_blocking`] set so `umbel_store::blocking::check()` admits it.
///
/// Propagates any active [`afd::server::current_lifecycle_guard`] (covering inline MCP dispatches,
/// background task runners, middleware, WASM components, compiled plugins, and journal/projector
/// appends) onto the blocking worker so shared-deployment teardown cannot deregister while an
/// in-flight blocking store call is still running.
pub(crate) fn store_blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> tokio::task::JoinHandle<T> {
    let lifecycle_guard = afd::server::current_lifecycle_guard();
    tokio::task::spawn_blocking(move || {
        let _lifecycle_guard = lifecycle_guard;
        umbel_store::blocking::in_blocking(work)
    })
}

/// Run synchronous store or host-state I/O off any active Tokio runtime context: spawns a scoped
/// OS thread with [`umbel_store::blocking::in_blocking`] when called from a Tokio thread (including
/// a `LocalSet` on a multi-threaded runtime, where `block_in_place` panics, and keeping the
/// thread free of an entered runtime so PostgreSQL's own dedicated runtime can `block_on` safely),
/// or runs directly otherwise.
pub(crate) fn run_off_runtime<T: Send>(work: impl FnOnce() -> T + Send) -> T {
    if tokio::runtime::Handle::try_current().is_ok() && !umbel_store::blocking::is_in_blocking() {
        std::thread::scope(|scope| {
            scope
                .spawn(|| umbel_store::blocking::in_blocking(work))
                .join()
                .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
        })
    } else {
        umbel_store::blocking::in_blocking(work)
    }
}

/// One space's stores as the services use them: the trait handles, and for embedded spaces
/// their concrete types, which `store-backup`, `store-doctor` and WAL truncation need.
pub(crate) struct SpaceStores {
    pub(crate) documents: Arc<dyn umbel_store::DocumentStore>,
    pub(crate) graph: Arc<dyn umbel_store::GraphStore>,
    pub(crate) index: Arc<dyn umbel_store::SearchIndex>,
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    pub(crate) memory: Arc<dyn umbel_store::MemoryStore>,
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    pub(crate) admin: Arc<dyn umbel_store::StoreAdmin>,
    #[cfg(feature = "store-embedded")]
    pub(crate) sqlite: Option<Arc<umbel_store_embedded::SqliteStore>>,
    #[cfg(feature = "store-embedded")]
    pub(crate) tantivy: Option<Arc<umbel_store_embedded::TantivyIndex>>,
    /// The embedded memory store (phase 3): opens nothing until the first write (`None` on
    /// PostgreSQL spaces).
    #[cfg(feature = "store-embedded")]
    pub(crate) sqlite_memory: Option<Arc<umbel_store_embedded::SqliteMemoryStore>>,
    /// Concrete embedded space admin handle (`None` on PostgreSQL spaces).
    #[cfg(feature = "store-embedded")]
    pub(crate) embedded_admin: Option<Arc<umbel_store_embedded::EmbeddedSpaceAdmin>>,
    /// Concrete PostgreSQL space admin handle (`None` on embedded spaces).
    #[cfg(feature = "store-postgres")]
    pub(crate) pg_admin: Option<Arc<umbel_store_postgres::PgSpaceAdmin>>,
}

#[cfg(feature = "store-postgres")]
type CachedPgSpaces = std::collections::BTreeMap<String, (Option<String>, Arc<SpaceStores>)>;

/// Returns `true` when an embedded space directory carries any durable move mark (`move.json`,
/// `frozen.json`, or a move-bound `meta.store_id`), even if `[backends]` has been removed from
/// `umbel.toml`.
pub(crate) fn has_embedded_move_evidence(
    workspace: &crate::workspace::Workspace,
    id: &crate::workspace::SpaceId,
) -> bool {
    let dir = workspace.layout().space_state_dir(id);
    has_embedded_move_evidence_in_dir_with_limit(
        &dir,
        workspace.config().store.lock_timeout_ms,
        #[cfg(feature = "store-embedded")]
        Some(workspace.connection_limit()),
    )
}

/// Directory-level probe for embedded move evidence that enforces `limit` (D204) and propagates
/// `StoreError` (notably `StoreError::Busy` when the host's `ConnectionLimit` is saturated) so
/// diagnostics like `workspace-doctor` fail closed instead of silently omitting `spaces.moves`.
pub(crate) fn probe_embedded_move_evidence_in_dir_with_limit(
    dir: &std::path::Path,
    lock_timeout_ms: u64,
    #[cfg(feature = "store-embedded")] limit: Option<&umbel_store_embedded::ConnectionLimit>,
) -> Result<bool, StoreError> {
    if std::fs::symlink_metadata(dir.join("move.json")).is_ok()
        || std::fs::symlink_metadata(dir.join("moved.json")).is_ok()
        || std::fs::symlink_metadata(dir.join("frozen.json")).is_ok()
    {
        return Ok(true);
    }
    #[cfg(feature = "store-embedded")]
    {
        let opts = umbel_store_embedded::StoreOptions { lock_timeout_ms };
        let probe = umbel_store_embedded::read_embedded_fast_probe_with_limit(dir, opts, limit)?;
        Ok(probe.retired
            || probe.frozen
            || probe.move_record_json.is_some()
            || probe
                .doc_store_id
                .as_deref()
                .or(probe.move_file_store_id.as_deref())
                .is_some_and(|s| crate::moves::record::parse_move_bound_store_id(s).is_some()))
    }
    #[cfg(not(feature = "store-embedded"))]
    {
        let _ = (dir, lock_timeout_ms);
        Ok(false)
    }
}

/// Directory-level variant of [`has_embedded_move_evidence`] that enforces `limit` (D204) when
/// probing SQLite metadata.
pub(crate) fn has_embedded_move_evidence_in_dir_with_limit(
    dir: &std::path::Path,
    lock_timeout_ms: u64,
    #[cfg(feature = "store-embedded")] limit: Option<&umbel_store_embedded::ConnectionLimit>,
) -> bool {
    // When no marker file exists and the SQLite probe fails (e.g. a corrupted non-moved
    // `store.sqlite3` or an exclusive lock held elsewhere), let the command's normal store open
    // surface its own fail-closed store error and recovery guidance.
    probe_embedded_move_evidence_in_dir_with_limit(
        dir,
        lock_timeout_ms,
        #[cfg(feature = "store-embedded")]
        limit,
    )
    .unwrap_or(false)
}

/// The stores of every space of a workspace, routed per space to its configured backend
/// (`embedded` or a declared `[backends.<id>]` PostgreSQL instance).
///
/// Field declaration order matters: `pg_opened` drops before `pg` so cached `PgIndex` handles
/// close before `PgBackendHub` removes its per-instance index cache directories.
pub(crate) struct Stores {
    workspace: Arc<crate::workspace::Workspace>,
    clock: Option<Arc<dyn afd::Clock>>,
    clean_moves: crate::moves::CleanMoveCache,
    #[cfg(feature = "store-embedded")]
    embedded: embedded::EmbeddedStores,
    #[cfg(feature = "store-postgres")]
    pg_opened: std::sync::Mutex<CachedPgSpaces>,
    #[cfg(feature = "store-postgres")]
    pg: crate::backends::postgres::PgBackendHub,
}

impl Stores {
    #[allow(dead_code)]
    pub(crate) fn new(workspace: Arc<crate::workspace::Workspace>) -> Self {
        Self::with_read_only_and_clock(workspace, false, None)
    }

    #[allow(dead_code)]
    pub(crate) fn new_with_read_only(
        workspace: Arc<crate::workspace::Workspace>,
        read_only: bool,
    ) -> Self {
        Self::with_read_only_and_clock(workspace, read_only, None)
    }

    #[allow(dead_code)]
    pub(crate) fn with_clock(
        workspace: Arc<crate::workspace::Workspace>,
        clock: Option<Arc<dyn afd::Clock>>,
    ) -> Self {
        Self::with_read_only_and_clock(workspace, false, clock)
    }

    pub(crate) fn with_read_only_and_clock(
        workspace: Arc<crate::workspace::Workspace>,
        #[cfg_attr(not(feature = "store-postgres"), allow(unused_variables))] read_only: bool,
        clock: Option<Arc<dyn afd::Clock>>,
    ) -> Self {
        Self {
            #[cfg(feature = "store-embedded")]
            embedded: embedded::EmbeddedStores::new(Arc::clone(&workspace)),
            #[cfg(feature = "store-postgres")]
            pg: crate::backends::postgres::PgBackendHub::new_with_read_only(
                Arc::clone(&workspace),
                read_only,
            ),
            #[cfg(feature = "store-postgres")]
            pg_opened: std::sync::Mutex::new(std::collections::BTreeMap::new()),
            clean_moves: crate::moves::CleanMoveCache::default(),
            workspace,
            clock,
        }
    }

    pub(crate) fn host_now_fn(&self) -> Arc<dyn Fn() -> i64 + Send + Sync> {
        let clock = self.clock.clone();
        Arc::new(move || {
            clock
                .as_ref()
                .map_or_else(crate::moves::record::now_ms, |c| c.now())
        })
    }

    fn checked_space(&self, space: &str) -> Result<crate::workspace::SpaceId, StoreError> {
        let id = crate::workspace::SpaceId::parse(space).map_err(StoreError::invalid)?;
        if !self.workspace.has_space(space) {
            return Err(StoreError::invalid(format!(
                "the space `{space}` is not declared in this workspace"
            )));
        }
        Ok(id)
    }

    /// Run command backend preflight in strict contract order: declared-backend keyring
    /// separation FIRST (in declaration order), then `deployment.state` certification (`Full`),
    /// then touched space backends (`Space`).
    pub(crate) fn check_command_preflight(
        &self,
        check_declared_separation: bool,
        check_state: bool,
        pg_spaces: &[String],
    ) -> Result<(), crate::backends::CertError> {
        #[cfg(feature = "store-postgres")]
        {
            self.pg
                .check_command_preflight(check_declared_separation, check_state, pg_spaces)
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            let config = self.workspace.config();
            if check_declared_separation
                && !config.backends.backends.is_empty()
                && matches!(
                    config.backends.keyring,
                    Some(crate::workspace::KeyringConfig::Postgres { .. })
                )
            {
                return Err(crate::backends::CertError::FeatureDisabled {
                    backend: config.backends.backends[0].id.clone(),
                });
            }
            if check_state && let Some(backend_id) = config.backends.state.as_deref() {
                return Err(crate::backends::CertError::FeatureDisabled {
                    backend: backend_id.to_owned(),
                });
            }
            for space in pg_spaces {
                if let Ok(id) = crate::workspace::SpaceId::parse(space) {
                    let backend_id = config.backends.backend_of(&id);
                    if backend_id != crate::workspace::EMBEDDED_BACKEND {
                        return Err(crate::backends::CertError::FeatureDisabled {
                            backend: backend_id.to_owned(),
                        });
                    }
                }
            }
            Ok(())
        }
    }

    /// Underlying PostgreSQL runtime hub (for `serve` startup checks and `workspace-show`).
    #[cfg(feature = "store-postgres")]
    pub(crate) fn pg_hub(&self) -> &crate::backends::postgres::PgBackendHub {
        &self.pg
    }

    /// Operator-only PostgreSQL metadata for `store-show` (`Ok(None)` on embedded spaces).
    #[cfg(feature = "store-postgres")]
    pub(crate) fn pg_space_show_info(
        &self,
        space: &str,
    ) -> Result<Option<crate::backends::postgres::PgSpaceShowInfo>, StoreError> {
        let id = self.checked_space(space)?;
        if self.workspace.config().backends.backend_of(&id) == crate::workspace::EMBEDDED_BACKEND {
            return Ok(None);
        }
        self.pg.space_show_info(&id).map(Some)
    }

    /// Check whether a PostgreSQL space's schema is initialized on its backend.
    #[cfg(feature = "store-postgres")]
    pub(crate) fn pg_space_schema_exists(
        &self,
        space: &crate::workspace::SpaceId,
    ) -> Result<bool, StoreError> {
        self.pg.space_schema_exists(space)
    }

    /// Run open-time move reconciliation for `space` (phase 6 section 6.3).
    pub(crate) fn reconcile_space_on_open(
        &self,
        space: &str,
    ) -> Result<(), crate::moves::MoveError> {
        let id = self
            .checked_space(space)
            .map_err(crate::moves::MoveError::Store)?;
        let _ = crate::moves::reconcile_space_on_open(
            &self.workspace,
            #[cfg(feature = "store-postgres")]
            &self.pg,
            &self.clean_moves,
            &id,
            self.host_now_fn(),
        )?;
        Ok(())
    }

    /// Run backup-safe move reconciliation for `space`: completes `switched -> retired` without
    /// ever switching a `verified` target or rolling forward transitioning states (D240).
    #[cfg(feature = "store-embedded")]
    pub(crate) fn reconcile_space_for_backup(
        &self,
        space: &str,
    ) -> Result<(), crate::moves::MoveError> {
        let id = self
            .checked_space(space)
            .map_err(crate::moves::MoveError::Store)?;
        let _ = crate::moves::reconcile_space_for_backup(
            &self.workspace,
            #[cfg(feature = "store-postgres")]
            &self.pg,
            &self.clean_moves,
            &id,
            self.host_now_fn(),
        )?;
        Ok(())
    }

    /// Read-only peer-backend authority check for `store-restore` into an embedded space: refuses
    /// if a peer backend is frozen targeting this space, authoritative elsewhere, or unreachable,
    /// without advancing or mutating any move (D240).
    #[cfg(feature = "store-embedded")]
    pub(crate) fn check_peer_backends_not_moving_for_restore(
        &self,
        space: &str,
    ) -> Result<(), crate::moves::MoveError> {
        let id = self
            .checked_space(space)
            .map_err(crate::moves::MoveError::Store)?;
        crate::moves::check_peer_backends_not_moving_for_restore(
            &self.workspace,
            #[cfg(feature = "store-postgres")]
            &self.pg,
            &id,
        )
    }

    /// Evict cached handles for `space` after a move or abort mutates its durable marks, or before
    /// a failed restore removes its files.
    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    pub(crate) fn evict_space(&self, space: &str) {
        #[cfg(feature = "store-postgres")]
        self.clean_moves.evict(space);
        #[cfg(feature = "store-embedded")]
        self.embedded.evict(space);
        #[cfg(feature = "store-postgres")]
        {
            if let Ok(mut opened) = self.pg_opened.lock() {
                opened.remove(space);
            }
            self.pg.evict_context(space);
        }
    }

    /// Open an embedded space directly (completing interrupted-import cleanup if needed) without
    /// running move reconciliation (D240).
    #[cfg(all(test, feature = "store-embedded", feature = "store-postgres"))]
    pub(crate) fn embedded_space_without_reconcile(
        &self,
        space: &str,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        let _ = self.checked_space(space)?;
        self.embedded.space(space)
    }

    /// Open an embedded space for `workspace-backup` while the caller ALREADY holds a
    /// [`umbel_store_embedded::SpaceBackupGuard`] (shared `move.lock`). Never requests exclusive
    /// `move.lock` (D240).
    #[cfg(feature = "store-embedded")]
    pub(crate) fn embedded_space_for_backup(
        &self,
        space: &str,
        guard: &umbel_store_embedded::SpaceBackupGuard,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        let _ = self.checked_space(space)?;
        self.embedded.open_for_backup(space, guard)
    }

    /// Open an embedded space while the caller ALREADY holds
    /// [`umbel_store_embedded::SpacePhysicalRestoreGuard`] (exclusive `move.lock`), so physical
    /// restore validation and rollback stay atomic without running move recovery (D240).
    #[cfg(feature = "store-embedded")]
    pub(crate) fn embedded_space_under_physical_restore(
        &self,
        space: &str,
        guard: &umbel_store_embedded::SpacePhysicalRestoreGuard,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        let _ = self.checked_space(space)?;
        self.embedded.open_under_physical_restore(space, guard)
    }

    /// Open an embedded space for `store-restore` via the restore-specific admission path that
    /// checks `move.json` absence and emptiness under `move.lock` without ever advancing or
    /// rolling forward a move record (D240).
    #[cfg(feature = "store-embedded")]
    pub(crate) fn embedded_space_for_restore(
        &self,
        space: &str,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        let _ = self.checked_space(space)?;
        self.embedded.open_for_restore(space)
    }

    /// Open `space`'s embedded stores directly regardless of `spaces.<id>.backend` (used by
    /// `store-move` when moving between embedded and PostgreSQL).
    #[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
    pub(crate) fn open_embedded_space_direct(
        &self,
        space: &str,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        self.embedded.open_for_move_admin(space)
    }

    /// Open `space`'s stores, routing to embedded or PostgreSQL per `spaces.<id>.backend`.
    pub(crate) fn space(&self, space: &str) -> Result<Arc<SpaceStores>, StoreError> {
        let id = self.checked_space(space)?;
        let backend_id = self.workspace.config().backends.backend_of(&id);
        if backend_id == crate::workspace::EMBEDDED_BACKEND {
            #[cfg(feature = "store-embedded")]
            {
                if crate::backends::has_backend_config(self.workspace.config())
                    || has_embedded_move_evidence(&self.workspace, &id)
                {
                    let _ = crate::moves::reconcile_space_on_open(
                        &self.workspace,
                        #[cfg(feature = "store-postgres")]
                        &self.pg,
                        &self.clean_moves,
                        &id,
                        self.host_now_fn(),
                    )
                    .map_err(crate::moves::move_error_to_store_error)?;
                }
                return self.embedded.space(space);
            }
            #[cfg(not(feature = "store-embedded"))]
            {
                return Err(StoreError::Unavailable { retryable: false });
            }
        }
        #[cfg(feature = "store-postgres")]
        {
            const MAX_RECONCILE_OPEN_RETRIES: usize = 3;
            for attempt in 0..MAX_RECONCILE_OPEN_RETRIES {
                let live_store_id = crate::moves::reconcile_space_on_open(
                    &self.workspace,
                    &self.pg,
                    &self.clean_moves,
                    &id,
                    self.host_now_fn(),
                )
                .map_err(crate::moves::move_error_to_store_error)?;
                let mut opened = self
                    .pg_opened
                    .lock()
                    .map_err(|_| StoreError::Io("the postgres store table is poisoned".into()))?;
                if let Some((cached_sid, stores)) = opened.get(space) {
                    let stale = cached_sid != &live_store_id || cached_sid.is_none();
                    if !stale {
                        return Ok(Arc::clone(stores));
                    }
                    opened.remove(space);
                    self.pg.evict_context(space);
                }
                // Pass the exact reconciled `store_id` into open so a concurrent retire +
                // re-prepare cannot slip an unapproved replacement incarnation past reconciliation
                // (`#197`). When reconciliation saw no schema yet (`None`), refuse any `mv:...`
                // target and retry reconciliation.
                if attempt == 0 {
                    crate::moves::record::pause_point("pg-open-after-reconcile");
                }
                let opened_res = self.pg.open_space_checked(&id, live_store_id.as_deref());
                match opened_res {
                    Ok((stores, opened_sid)) => {
                        let unapproved_mv =
                            live_store_id.is_none() && opened_sid.starts_with("mv:");
                        let mismatched = live_store_id
                            .as_deref()
                            .is_some_and(|exp| exp != opened_sid);
                        if unapproved_mv || mismatched {
                            opened.remove(space);
                            self.pg.evict_context(space);
                            drop(opened);
                            self.clean_moves.evict(space);
                            if attempt + 1 < MAX_RECONCILE_OPEN_RETRIES {
                                continue;
                            }
                            return Err(StoreError::Busy);
                        }
                        opened.insert(space.to_owned(), (Some(opened_sid), Arc::clone(&stores)));
                        return Ok(stores);
                    }
                    Err(StoreError::Busy) if attempt + 1 < MAX_RECONCILE_OPEN_RETRIES => {
                        opened.remove(space);
                        self.pg.evict_context(space);
                        drop(opened);
                        self.clean_moves.evict(space);
                    }
                    Err(err) => return Err(err),
                }
            }
            Err(StoreError::Busy)
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            Err(StoreError::Io(format!(
                "space `{space}` uses backend `{backend_id}`, which requires the `store-postgres` feature"
            )))
        }
    }

    /// Open `space`'s stores strictly read-only for diagnostic inspection (`workspace-doctor`),
    /// bypassing the writable PostgreSQL store cache so even a mixed CLI batch (e.g.
    /// `workspace-doctor` + `afd-help`) never initializes a PostgreSQL index or resumes pending
    /// epoch destruction.
    #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
    pub(crate) fn space_readonly(&self, space: &str) -> Result<Arc<SpaceStores>, StoreError> {
        let id = self.checked_space(space)?;
        let backend_id = self.workspace.config().backends.backend_of(&id);
        if backend_id == crate::workspace::EMBEDDED_BACKEND {
            #[cfg(feature = "store-embedded")]
            {
                return self.embedded.space(space);
            }
            #[cfg(not(feature = "store-embedded"))]
            {
                return Err(StoreError::Unavailable { retryable: false });
            }
        }
        #[cfg(feature = "store-postgres")]
        {
            self.pg.open_space_readonly(&id)
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            Err(StoreError::Io(format!(
                "space `{space}` uses backend `{backend_id}`, which requires the `store-postgres` feature"
            )))
        }
    }

    /// Open `space`'s memory store (`SqliteMemoryStore` lazily on embedded, `PgMemoryStore` on
    /// PostgreSQL).
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    pub(crate) fn memory(
        &self,
        space: &str,
    ) -> Result<Arc<dyn umbel_store::MemoryStore>, StoreError> {
        let id = self.checked_space(space)?;
        if self.workspace.config().backends.backend_of(&id) == crate::workspace::EMBEDDED_BACKEND {
            #[cfg(feature = "store-embedded")]
            {
                if crate::backends::has_backend_config(self.workspace.config())
                    || has_embedded_move_evidence(&self.workspace, &id)
                {
                    let _ = crate::moves::reconcile_space_on_open(
                        &self.workspace,
                        #[cfg(feature = "store-postgres")]
                        &self.pg,
                        &self.clean_moves,
                        &id,
                        self.host_now_fn(),
                    )
                    .map_err(crate::moves::move_error_to_store_error)?;
                }
                return Ok(self.embedded.memory(space)?);
            }
            #[cfg(not(feature = "store-embedded"))]
            {
                return Err(StoreError::Unavailable { retryable: false });
            }
        }
        Ok(Arc::clone(&self.space(space)?.memory))
    }

    /// Concrete embedded memory store handle (`Ok(None)` for PostgreSQL spaces), used by
    /// embedded-only local file checks in `store_doctor`.
    #[cfg(feature = "store-embedded")]
    pub(crate) fn embedded_memory(
        &self,
        space: &str,
    ) -> Result<Option<Arc<umbel_store_embedded::SqliteMemoryStore>>, StoreError> {
        let id = self.checked_space(space)?;
        if self.workspace.config().backends.backend_of(&id) != crate::workspace::EMBEDDED_BACKEND {
            return Ok(None);
        }
        self.embedded.memory(space).map(Some)
    }
}

/// Whether this build links at least one store backend (`store-embedded` or `store-postgres`).
/// Without one every store grant is `PLUGIN_GRANT_UNAVAILABLE` and the `store-*` commands are
/// absent.
pub(crate) const AVAILABLE: bool =
    cfg!(any(feature = "store-embedded", feature = "store-postgres"));

/// The grants that read or write the stores or files (phase 2 specification, section 3.3).
pub const STORE_GRANTS: &[&str] = &[
    "content",
    "content_write",
    "documents",
    "documents_write",
    "records",
    "records_write",
    "index",
    "index_write",
    "graph",
    "graph_write",
    "memory",
    "memory_write",
];

/// `STORE_*` codes of the store built-ins and of the host's refusals.
pub mod codes {
    /// A write outside the instance's `allow` entries, a derivation read without `store-write`,
    /// or `as_reader` where it is refused.
    pub const STORE_WRITE_NOT_ALLOWED: &str = "STORE_WRITE_NOT_ALLOWED";
    /// The store refused an envelope without an origin, an access set or a sensitivity.
    pub const STORE_PROVENANCE_REQUIRED: &str = "STORE_PROVENANCE_REQUIRED";
    /// A compare-and-set or revision check failed.
    pub const STORE_CONFLICT: &str = "STORE_CONFLICT";
    /// A lock wait, or the wait for a turn at the stores (`store.max_connections`, D204), ran past
    /// `store.lock_timeout_ms`.
    pub const STORE_BUSY: &str = "STORE_BUSY";
    /// The stored data is not what the store wrote.
    pub const STORE_CORRUPT: &str = "STORE_CORRUPT";
    /// The operating system or the database failed.
    pub const STORE_IO: &str = "STORE_IO";
    /// The store on disk is newer than this build serves.
    pub const STORE_VERSION_UNSUPPORTED: &str = "STORE_VERSION_UNSUPPORTED";
    /// This build links no store backend.
    pub const STORE_UNAVAILABLE: &str = "STORE_UNAVAILABLE";
    /// A destination that must not exist already does.
    pub const STORE_BACKUP_EXISTS: &str = "STORE_BACKUP_EXISTS";
    /// A backup's file is missing, unreadable, or not the size or digest its manifest gives, or
    /// the manifest names what the backup could not hold (D214).
    pub const STORE_BACKUP_DAMAGED: &str = "STORE_BACKUP_DAMAGED";
    /// A backup's manifest version is one this build does not restore.
    pub const STORE_BACKUP_UNSUPPORTED: &str = "STORE_BACKUP_UNSUPPORTED";
    /// A restore's target already holds a file it would write.
    pub const STORE_RESTORE_NOT_EMPTY: &str = "STORE_RESTORE_NOT_EMPTY";
    /// A store backup is of another space than the restore names.
    pub const STORE_RESTORE_SPACE_MISMATCH: &str = "STORE_RESTORE_SPACE_MISMATCH";
    /// A check of the restored stores did not pass (a warning).
    pub const STORE_RESTORE_CHECK: &str = "STORE_RESTORE_CHECK";
    /// A restored backup's index is of a retired schema and was left out (a warning).
    pub const STORE_RESTORE_INDEX_RETIRED: &str = "STORE_RESTORE_INDEX_RETIRED";
    /// A workspace restore ran under another `umbel.toml` than its backup was taken under (a
    /// warning).
    pub const WORKSPACE_RESTORE_CONFIG_CHANGED: &str = "WORKSPACE_RESTORE_CONFIG_CHANGED";
    /// A space directory with stores that `umbel.toml` no longer declares was left out of a
    /// workspace backup (a warning).
    pub const WORKSPACE_BACKUP_UNDECLARED: &str = "WORKSPACE_BACKUP_UNDECLARED";
    /// A backup or pre-migration backup with `requireQuiet: true` was refused because a server was
    /// running, server presence was unknown/notApplicable, or unjournaled store changes were copied
    /// (D270).
    pub const WORKSPACE_LIVE: &str = "WORKSPACE_LIVE";
    /// A single-mode server was running when a backup started or ended (a warning, D270).
    pub const BACKUP_SERVERS_RUNNING: &str = "BACKUP_SERVERS_RUNNING";
    /// Copied stores hold changes whose journal entry is absent from the backup (a warning, D270).
    pub const BACKUP_CHANGES_UNJOURNALED: &str = "BACKUP_CHANGES_UNJOURNALED";
    /// Server presence could not be determined or is not applicable for a shared deployment (a
    /// warning, D270).
    pub const BACKUP_PRESENCE_UNKNOWN: &str = "BACKUP_PRESENCE_UNKNOWN";
    /// A memory write met its quota (phase 3 section 8.11).
    pub const MEMORY_QUOTA_EXCEEDED: &str = "MEMORY_QUOTA_EXCEEDED";
    /// The memory key file does not exist (phase 3 section 5.4).
    pub const MEMORY_KEYS_MISSING: &str = "MEMORY_KEYS_MISSING";
    /// The memory key file is another database's, or not a key file.
    pub const MEMORY_KEYS_MISMATCH: &str = "MEMORY_KEYS_MISMATCH";
    /// A readable record's key entry is absent.
    pub const MEMORY_KEY_ABSENT: &str = "MEMORY_KEY_ABSENT";
    /// A readable record's sealed blob does not open.
    pub const MEMORY_SEAL_INVALID: &str = "MEMORY_SEAL_INVALID";
    /// A memory query matches more readable records than recall ranks (phase 5 section 9.2).
    pub const MEMORY_QUERY_TOO_BROAD: &str = "MEMORY_QUERY_TOO_BROAD";
    /// The memory key file is never part of a `store-backup` copy (a warning).
    pub const MEMORY_KEYS_NOT_BACKED_UP: &str = "MEMORY_KEYS_NOT_BACKED_UP";
    /// A write, forget or erase during a move's freeze (phase 6 section 7.4).
    pub const SPACE_MOVING: &str = "SPACE_MOVING";
    /// A retired source space after a move (phase 6 section 7.4).
    pub const SPACE_MOVED: &str = "SPACE_MOVED";
    /// The backend's schema is newer than this build serves (phase 6 section 4.10).
    pub const STORE_SCHEMA_TOO_NEW: &str = "STORE_SCHEMA_TOO_NEW";
    /// The backend's schema is older than this build requires (phase 6 section 4.10).
    pub const STORE_SCHEMA_OUTDATED: &str = "STORE_SCHEMA_OUTDATED";
    /// A row's epoch key is destroyed or absent (phase 6 section 7.4).
    pub const KEYRING_EPOCH_MISSING: &str = "KEYRING_EPOCH_MISSING";
    /// An epoch destruction refused because rows still reference it (phase 6 section 7.4).
    pub const KEYRING_EPOCH_IN_USE: &str = "KEYRING_EPOCH_IN_USE";
    /// A PostgreSQL backend has no valid, verified certification matching this binary, server,
    /// suite, and required scope (phase 6 sections 4.11 and 7.4; D235).
    pub const STORE_BACKEND_UNCERTIFIED: &str = "STORE_BACKEND_UNCERTIFIED";
    /// The keyring or its key service cannot be reached (phase 6 section 7.4).
    pub const KEYRING_UNAVAILABLE: &str = "KEYRING_UNAVAILABLE";
    /// A space's configured backend disagrees with a switched move record (phase 6 section 7.4).
    pub const SPACE_BACKEND_UNSYNCED: &str = "SPACE_BACKEND_UNSYNCED";
    /// An archive restore failed integrity or schema checks (phase 6 section 7.4).
    pub const STORE_RESTORE_INVALID: &str = "STORE_RESTORE_INVALID";
    /// A space archive restored documents, but `knowledge-index` was not registered to rebuild the
    /// lexical index and graph (a warning).
    pub const STORE_INDEX_NOT_REBUILT: &str = "STORE_INDEX_NOT_REBUILT";
    /// A space archive committed to the store, but the post-import `knowledge-index rebuild=true`
    /// step failed (a warning).
    pub const STORE_INDEX_REBUILD_FAILED: &str = "STORE_INDEX_REBUILD_FAILED";
    /// A filesystem collection sync targeted a store-held collection (phase 6 section 7.4).
    pub const SOURCES_STORE_HELD: &str = "SOURCES_STORE_HELD";
}

/// The record lane's codes and their messages (the records host specification, section 13). No
/// message holds a record's text or a key's value. Only a build with a store backend serves the
/// lane, so only that build uses them all.
#[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
pub(crate) mod records {
    /// A lane service on a kind the instance's manifest does not declare.
    pub(crate) const RECORD_KIND_NOT_DECLARED: &str = "RECORD_KIND_NOT_DECLARED";
    /// A put of a declared record with no effective principal.
    pub(crate) const RECORD_PRINCIPAL_REQUIRED: &str = "RECORD_PRINCIPAL_REQUIRED";
    /// A value at a text pointer or a key pointer that the declaration does not admit.
    pub(crate) const RECORD_FIELD_INVALID: &str = "RECORD_FIELD_INVALID";
    /// A put that would change the wording of a standing record.
    pub(crate) const RECORD_WORDING_FIXED: &str = "RECORD_WORDING_FIXED";
    /// The kind's lane is being rebuilt or must be rebuilt.
    pub(crate) const RECORD_LANE_STALE: &str = "RECORD_LANE_STALE";
    /// A find that breaks a rule of section 7.
    pub(crate) const RECORD_QUERY_INVALID: &str = "RECORD_QUERY_INVALID";
    /// A ranked find whose counts pass the most postings one call counts.
    pub(crate) const RECORD_QUERY_TOO_BROAD: &str = "RECORD_QUERY_TOO_BROAD";
    /// `record_get` or `record_list` on a standing kind: neither returns a label.
    pub(crate) const RECORD_KIND_STANDING: &str = "RECORD_KIND_STANDING";
    /// `record_put_cited` or `record_decide` on a kind without standing.
    pub(crate) const RECORD_KIND_NOT_STANDING: &str = "RECORD_KIND_NOT_STANDING";
    /// A put's evidence breaks a rule of its shape, or cites a document that is absent, not
    /// readable by the writer or stored with another content hash.
    pub(crate) const RECORD_EVIDENCE_INVALID: &str = "RECORD_EVIDENCE_INVALID";
    /// A declared put named an access-inheritance target that is malformed, undeclared, absent,
    /// or not readable by the writer (D169, #3417).
    pub(crate) const RECORD_ACCESS_TARGET_INVALID: &str = "RECORD_ACCESS_TARGET_INVALID";
    pub(crate) const RECORD_PUTS_TOO_MANY: &str = "RECORD_PUTS_TOO_MANY";
    /// A decision on standing, or a mark, outside a call a person decided.
    pub(crate) const RECORD_DECISION_NOT_GATED: &str = "RECORD_DECISION_NOT_GATED";
    /// A decision on standing, or a mark, by a caller who is not the space's person.
    pub(crate) const RECORD_DECISION_NOT_THE_PERSON: &str = "RECORD_DECISION_NOT_THE_PERSON";
    /// A document put into a collection named as the person's own is not its file on disk.
    pub(crate) const STORE_OWN_SOURCE_MISMATCH: &str = "STORE_OWN_SOURCE_MISMATCH";
    /// A mark on a document that lies where commands write files, or is not its file on disk.
    pub(crate) const STORE_OWN_MARK_REFUSED: &str = "STORE_OWN_MARK_REFUSED";
    /// A probes file is missing, too large, invalid against `record-probes.v1.json`, or names
    /// another space, plugin or kind.
    pub(crate) const RECORD_PROBES_INVALID: &str = "RECORD_PROBES_INVALID";
    /// A declared put past its writer's records write quota (D212): nothing was written.
    pub(crate) const RECORD_QUOTA_EXCEEDED: &str = "RECORD_QUOTA_EXCEEDED";
    /// No model is configured for the space, or its model did not load.
    pub(crate) const RECORD_MODEL_UNAVAILABLE: &str = "RECORD_MODEL_UNAVAILABLE";

    /// `RECORD_LANE_STALE`'s message for `kind`.
    #[must_use]
    pub(crate) fn stale_message(kind: &str) -> String {
        format!("the lane of {kind} is being rebuilt or must be rebuilt")
    }
}

/// The SDK's `HostError` for a store failure (specification section 3.3).
pub(crate) fn host_error(error: StoreError) -> umbel_sdk::HostError {
    use umbel_sdk::HostError;
    match error {
        StoreError::Conflict { current } => HostError::Conflict { current },
        StoreError::NotFound => HostError::NotFound("nothing is stored there".to_owned()),
        StoreError::Busy => {
            HostError::Busy(
                "a lock wait, or the wait for a store connection (store.max_connections), ran past store.lock_timeout_ms; retry"
                    .to_owned(),
            )
        }
        StoreError::Invalid(reason) => HostError::Invalid(reason),
        StoreError::TooLarge(reason) => HostError::TooLarge(reason),
        StoreError::Corrupt(reason) => HostError::Corrupt(reason),
        StoreError::Io(reason) => HostError::Io(reason),
        other @ StoreError::VersionUnsupported { .. } => {
            HostError::Io(format!("{} ({})", codes::STORE_VERSION_UNSUPPORTED, other))
        }
        StoreError::QuotaExceeded {
            limit,
            retry_after_ms,
        } => HostError::QuotaExceeded {
            limit,
            retry_after_ms,
        },
        StoreError::NotProvisioned => HostError::NotProvisioned,
        StoreError::KeysMissing => HostError::KeysMissing,
        StoreError::KeysMismatch => HostError::KeysMismatch,
        StoreError::KeyAbsent { id } => HostError::KeyAbsent { id },
        StoreError::SealInvalid { id } => HostError::SealInvalid { id },
        StoreError::QueryTooBroad { limit } => HostError::QueryTooBroad { limit },
        // The record lane's refusals (the records host specification, section 13): the message
        // begins with the code. A lane service names the kind of a stale lane itself.
        other @ StoreError::LaneStale => {
            HostError::Invalid(format!("{}: {other}", records::RECORD_LANE_STALE))
        }
        other @ StoreError::WordingFixed => {
            HostError::Invalid(format!("{}: {other}", records::RECORD_WORDING_FIXED))
        }
        other @ StoreError::LaneTooBroad { .. } => {
            HostError::Invalid(format!("{}: {other}", records::RECORD_QUERY_TOO_BROAD))
        }
        other @ StoreError::EvidenceInvalid(_) => {
            HostError::Invalid(format!("{}: {other}", records::RECORD_EVIDENCE_INVALID))
        }
        other @ StoreError::AccessTargetInvalid(_) => HostError::Invalid(format!(
            "{}: {other}",
            records::RECORD_ACCESS_TARGET_INVALID
        )),
        // Memory's `MEMORY_QUOTA_EXCEEDED` is its own variant; the record lane's refusals are
        // `Invalid`, code first, and this one names the limit (D212).
        other @ StoreError::RecordQuotaExceeded { .. } => {
            HostError::Invalid(format!("{}: {other}", records::RECORD_QUOTA_EXCEEDED))
        }
        StoreError::Frozen => HostError::Busy(format!(
            "{}: the space is frozen for a move",
            codes::SPACE_MOVING
        )),
        // Section 7.3/7.4: backend names and epochs are operator-only; never leak `to` or `epoch`
        // to plugins through `HostError`.
        StoreError::Retired { .. } => HostError::Io(format!(
            "{}: the space has moved and this store is retired",
            codes::SPACE_MOVED
        )),
        StoreError::Unavailable { retryable: true } => HostError::Busy(format!(
            "{}: the store backend is unavailable",
            codes::STORE_UNAVAILABLE
        )),
        StoreError::Unavailable { retryable: false } => HostError::Io(format!(
            "{}: the store backend is unavailable",
            codes::STORE_UNAVAILABLE
        )),
        other @ StoreError::SchemaMismatch { found, supported } => {
            let code = if found > supported {
                codes::STORE_SCHEMA_TOO_NEW
            } else {
                codes::STORE_SCHEMA_OUTDATED
            };
            HostError::Io(format!("{code} ({other})"))
        }
        StoreError::EpochMissing { .. } => HostError::Io(format!(
            "{}: a required epoch key is missing or destroyed",
            codes::KEYRING_EPOCH_MISSING
        )),
        StoreError::EpochInUse { .. } => HostError::Invalid(format!(
            "{}: the epoch is still in use",
            codes::KEYRING_EPOCH_IN_USE
        )),
        StoreError::Unsupported(_) => {
            HostError::Invalid("this store backend does not support this operation".to_owned())
        }
        other @ StoreError::MigrationRequired(_) => HostError::Io(format!(
            "{}: {other}",
            crate::workspace::codes::WORKSPACE_MIGRATION_REQUIRED
        )),
        other @ StoreError::UpgradeRequired(_) => HostError::Io(format!(
            "{}: {other}",
            crate::workspace::codes::WORKSPACE_UNHEALTHY
        )),
        other => HostError::Io(other.to_string()),
    }
}

/// Strip operator-only details (backend instance names, epoch numbers, backend diagnostics) from a
/// [`StoreError`] that crosses the plugin boundary directly (e.g. an [`umbel_store::IndexWriterSession`]
/// method after the session has already opened; phase 6 sections 7.3 and 7.4).
pub(crate) fn sanitize_store_error(error: StoreError) -> StoreError {
    match error {
        StoreError::Retired { .. } => StoreError::Retired { to: None },
        StoreError::EpochMissing { .. } => StoreError::Io(format!(
            "{}: a required epoch key is missing or destroyed",
            codes::KEYRING_EPOCH_MISSING
        )),
        StoreError::EpochInUse { .. } => StoreError::Invalid(format!(
            "{}: the epoch is still in use",
            codes::KEYRING_EPOCH_IN_USE
        )),
        StoreError::Unsupported(_) => {
            StoreError::Unsupported("this store backend does not support this operation".to_owned())
        }
        other => other,
    }
}

/// The AFD error a built-in command answers for a store failure.
#[cfg_attr(
    not(any(feature = "store-embedded", feature = "store-postgres")),
    allow(dead_code)
)]
pub(crate) fn command_error(error: &StoreError) -> CommandError {
    let (code, suggestion, retryable) = match error {
        StoreError::Conflict { .. } => (
            codes::STORE_CONFLICT,
            "Read the current state and retry.",
            false,
        ),
        StoreError::Busy => (
            codes::STORE_BUSY,
            "Another process holds the store's lock, or every store connection of this host (store.max_connections) is at work; retry in a moment.",
            true,
        ),
        StoreError::Corrupt(_) => (
            codes::STORE_CORRUPT,
            "Run store-check, then knowledge-index rebuild=true if the index is damaged.",
            false,
        ),
        StoreError::VersionUnsupported { .. } => (
            codes::STORE_VERSION_UNSUPPORTED,
            "Upgrade umbel to a version that serves this store.",
            false,
        ),
        StoreError::KeysMissing => (codes::MEMORY_KEYS_MISSING, KEYS_MISSING_SUGGESTION, false),
        StoreError::KeysMismatch => (codes::MEMORY_KEYS_MISMATCH, KEYS_MISMATCH_SUGGESTION, false),
        StoreError::KeyAbsent { .. } => (
            codes::MEMORY_KEY_ABSENT,
            "Restore the key file from your own backup, or forget the record.",
            false,
        ),
        StoreError::SealInvalid { .. } => (
            codes::MEMORY_SEAL_INVALID,
            "Restore the key file that belongs to this database, or forget the record.",
            false,
        ),
        StoreError::QueryTooBroad { .. } => (
            codes::MEMORY_QUERY_TOO_BROAD,
            "Narrow the query: add a required term with +, a field, or a filter.",
            false,
        ),
        StoreError::LaneStale => (
            records::RECORD_LANE_STALE,
            "Run umbel store records-reindex first.",
            false,
        ),
        StoreError::Frozen => (
            codes::SPACE_MOVING,
            "A move is in progress for this space; retry once it completes or is aborted.",
            true,
        ),
        StoreError::Retired { .. } => (
            codes::SPACE_MOVED,
            "This space has moved to another backend; update umbel.toml to point to the target.",
            false,
        ),
        StoreError::Unavailable { retryable } => (
            codes::STORE_UNAVAILABLE,
            "Check that the store backend is reachable and retry.",
            *retryable,
        ),
        StoreError::SchemaMismatch { found, supported } => {
            if found > supported {
                (
                    codes::STORE_SCHEMA_TOO_NEW,
                    "Upgrade umbel to a version that serves this backend schema.",
                    false,
                )
            } else {
                (
                    codes::STORE_SCHEMA_OUTDATED,
                    "Run `umbel call store-init` with admin credentials to upgrade the backend schema.",
                    false,
                )
            }
        }
        StoreError::EpochMissing { .. } => (
            codes::KEYRING_EPOCH_MISSING,
            "The epoch key was destroyed or is absent from the keyring.",
            false,
        ),
        StoreError::EpochInUse { .. } => (
            codes::KEYRING_EPOCH_IN_USE,
            "Complete key rotation before destroying this epoch.",
            false,
        ),
        StoreError::Invalid(msg) if msg.starts_with(codes::STORE_BACKEND_UNCERTIFIED) => (
            codes::STORE_BACKEND_UNCERTIFIED,
            "Run `umbel call store-certify backend=<id>` to certify this backend.",
            false,
        ),
        StoreError::Invalid(msg) if msg.starts_with(codes::KEYRING_UNAVAILABLE) => (
            codes::KEYRING_UNAVAILABLE,
            "Check keyring and key-service availability and retry.",
            true,
        ),
        StoreError::Invalid(msg) if msg.starts_with(codes::STORE_SCHEMA_OUTDATED) => (
            codes::STORE_SCHEMA_OUTDATED,
            "Run `umbel call store-init` with admin credentials to initialize or upgrade the backend schema.",
            false,
        ),
        StoreError::NotProvisioned => (
            codes::STORE_SCHEMA_OUTDATED,
            "Run `umbel call store-init` to initialize the store before opening it.",
            false,
        ),
        StoreError::Invalid(msg) if msg.starts_with(codes::STORE_UNAVAILABLE) => (
            codes::STORE_UNAVAILABLE,
            "Check database connectivity and retry.",
            true,
        ),
        StoreError::Invalid(msg) if msg.starts_with(codes::SPACE_BACKEND_UNSYNCED) => (
            codes::SPACE_BACKEND_UNSYNCED,
            "Finish the space move or revert umbel.toml and run `umbel call store-move-abort space=<space>`.",
            false,
        ),
        StoreError::Invalid(_) | StoreError::TooLarge(_) | StoreError::NotFound => (
            afd::error_codes::VALIDATION_ERROR,
            "Fix the input and try again.",
            false,
        ),
        StoreError::Unsupported(_) => (
            afd::error_codes::VALIDATION_ERROR,
            "This operation is not supported by the active store backend.",
            false,
        ),
        StoreError::MigrationRequired(_) => (
            crate::workspace::codes::WORKSPACE_MIGRATION_REQUIRED,
            crate::workspace::codes::MIGRATE_SUGGESTION,
            false,
        ),
        StoreError::UpgradeRequired(_) => (
            crate::workspace::codes::WORKSPACE_UNHEALTHY,
            "A newer umbel wrote this; upgrade umbel to read it, and leave the line as it is.",
            false,
        ),
        _ => (
            codes::STORE_IO,
            "Run store-check; the state directory must be on a local filesystem.",
            true,
        ),
    };
    let mut cmd = CommandError::new(code, error.to_string())
        .with_suggestion(suggestion)
        .with_retryable(retryable);
    let details: Option<std::collections::HashMap<String, serde_json::Value>> = match error {
        StoreError::SchemaMismatch { found, supported } => Some(
            [
                ("found".to_owned(), serde_json::json!(found)),
                ("supported".to_owned(), serde_json::json!(supported)),
            ]
            .into_iter()
            .collect(),
        ),
        StoreError::EpochMissing { epoch } => Some(
            [("epoch".to_owned(), serde_json::json!(epoch))]
                .into_iter()
                .collect(),
        ),
        StoreError::EpochInUse { epoch, rows } => Some(
            [
                ("epoch".to_owned(), serde_json::json!(epoch)),
                ("rows".to_owned(), serde_json::json!(rows)),
            ]
            .into_iter()
            .collect(),
        ),
        _ => None,
    };
    if let Some(details) = details {
        cmd = cmd.with_details(details);
    }
    cmd
}

/// What to do about `MEMORY_KEYS_MISSING` (phase 3 section 5.4).
#[cfg_attr(
    not(any(feature = "store-embedded", feature = "store-postgres")),
    allow(dead_code)
)]
pub(crate) const KEYS_MISSING_SUGGESTION: &str = "Restore memory.keys from your own backup; or, to start empty, stop every process using the space and remove memory.sqlite3 with its -wal and -shm, which loses all memory.";
/// What to do about `MEMORY_KEYS_MISMATCH` (phase 3 section 5.4).
#[cfg_attr(
    not(any(feature = "store-embedded", feature = "store-postgres")),
    allow(dead_code)
)]
pub(crate) const KEYS_MISMATCH_SUGGESTION: &str = "Put back the memory.keys that belongs to this memory.sqlite3; or restore memory.sqlite3. Never remove either file while you want its memory.";

/// What the services and commands share: the stores of a workspace's spaces.
pub(crate) type Hub = Arc<Stores>;

#[cfg(test)]
mod tests {
    use super::*;
    use umbel_sdk::HostError;

    #[test]
    fn the_record_lanes_refusals_begin_with_their_codes() {
        // The records host specification, section 13: each is `Invalid`, code first.
        let invalid = |error: StoreError| match host_error(error) {
            HostError::Invalid(message) => message,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            invalid(StoreError::LaneStale),
            "RECORD_LANE_STALE: the lane is being rebuilt or must be rebuilt"
        );
        assert_eq!(
            invalid(StoreError::WordingFixed),
            "RECORD_WORDING_FIXED: the wording of a standing record never changes; write a new record"
        );
        assert_eq!(
            invalid(StoreError::LaneTooBroad { limit: 4_000_000 }),
            "RECORD_QUERY_TOO_BROAD: the kind holds more than 4000000 postings, past what a match reads"
        );
        assert_eq!(
            invalid(StoreError::EvidenceInvalid(
                "units must hold 1 to 256 unit numbers".to_owned()
            )),
            "RECORD_EVIDENCE_INVALID: the evidence is not acceptable: units must hold 1 to 256 unit numbers"
        );
        assert_eq!(
            invalid(StoreError::RecordQuotaExceeded {
                limit: umbel_store::lane::RecordQuotaLimit::Postings
            }),
            "RECORD_QUOTA_EXCEEDED: the writer's records quota's kind_postings is reached for this kind; nothing was written"
        );
        assert_eq!(
            records::stale_message("note"),
            "the lane of note is being rebuilt or must be rebuilt"
        );
    }

    #[cfg(feature = "store-embedded")]
    #[test]
    fn a_stale_lane_is_a_command_error_that_names_the_rebuild() {
        let error = command_error(&StoreError::LaneStale);
        assert_eq!(error.code, "RECORD_LANE_STALE");
        assert_eq!(error.retryable, Some(false));
        assert!(
            error
                .suggestion
                .as_deref()
                .is_some_and(|suggestion| suggestion.contains("umbel store records-reindex"))
        );
    }

    #[cfg(feature = "store-embedded")]
    #[test]
    fn phase_6_store_errors_map_to_expected_codes_and_retryability() {
        let frozen = command_error(&StoreError::Frozen);
        assert_eq!(frozen.code, codes::SPACE_MOVING);
        assert_eq!(frozen.retryable, Some(true));

        let retired = command_error(&StoreError::Retired {
            to: Some("pg-main".into()),
        });
        assert_eq!(retired.code, codes::SPACE_MOVED);
        assert_eq!(retired.retryable, Some(false));

        let too_new = command_error(&StoreError::SchemaMismatch {
            found: 9,
            supported: 5,
        });
        assert_eq!(too_new.code, codes::STORE_SCHEMA_TOO_NEW);

        let outdated = command_error(&StoreError::SchemaMismatch {
            found: 4,
            supported: 5,
        });
        assert_eq!(outdated.code, codes::STORE_SCHEMA_OUTDATED);

        let missing = command_error(&StoreError::EpochMissing { epoch: 2 });
        assert_eq!(missing.code, codes::KEYRING_EPOCH_MISSING);

        let in_use = command_error(&StoreError::EpochInUse { epoch: 2, rows: 14 });
        assert_eq!(in_use.code, codes::KEYRING_EPOCH_IN_USE);

        let unavail = command_error(&StoreError::Unavailable { retryable: true });
        assert_eq!(unavail.code, codes::STORE_UNAVAILABLE);
        assert_eq!(unavail.retryable, Some(true));

        // Plugin-facing `host_error` must not leak operator-only backend names or epoch numbers.
        match host_error(StoreError::Retired {
            to: Some("pg-secret-prod".into()),
        }) {
            HostError::Io(msg) => {
                assert!(msg.starts_with(codes::SPACE_MOVED));
                assert!(!msg.contains("pg-secret-prod"));
            }
            other => panic!("{other:?}"),
        }
        match host_error(StoreError::EpochMissing { epoch: 42 }) {
            HostError::Io(msg) => {
                assert!(msg.starts_with(codes::KEYRING_EPOCH_MISSING));
                assert!(!msg.contains("42"));
            }
            other => panic!("{other:?}"),
        }
        match host_error(StoreError::Unsupported(
            "pg-secret-prod lacks epochs".into(),
        )) {
            HostError::Invalid(msg) => {
                assert!(!msg.contains("pg-secret-prod"));
            }
            other => panic!("{other:?}"),
        }
        let sanitized = sanitize_store_error(StoreError::Retired {
            to: Some("pg-secret-prod".into()),
        });
        assert!(!sanitized.to_string().contains("pg-secret-prod"));
        let sanitized_epoch = sanitize_store_error(StoreError::EpochMissing { epoch: 42 });
        assert!(!sanitized_epoch.to_string().contains("42"));
        let sanitized_unsupported =
            sanitize_store_error(StoreError::Unsupported("pg-secret-prod".into()));
        assert!(!sanitized_unsupported.to_string().contains("pg-secret-prod"));
    }
}

#[cfg(all(test, feature = "store-embedded"))]
mod move_tests {
    use crate::moves::MoveError;
    use crate::workspace::Workspace;
    use std::{fs, sync::Arc};

    fn workspace(
        extra: &str,
    ) -> Result<(tempfile::TempDir, Workspace), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        fs::write(
            dir.path().join("umbel.toml"),
            format!("config_version = 10\n[principal]\nlocal_id = 'ada'\n[spaces.main]\n{extra}"),
        )?;
        let ws = Workspace::open(dir.path())?;
        Ok((dir, ws))
    }

    fn reconcile(ws: Workspace) -> Result<(), MoveError> {
        super::Stores::new(Arc::new(ws)).reconcile_space_on_open("main")
    }

    #[cfg(not(feature = "store-postgres"))]
    #[test]
    fn empty_embedded_space_requires_checking_declared_peers() {
        let (_dir, ws) = workspace(
            "backend = 'embedded'
[backends.pg1]
kind = 'postgres'
host = '127.0.0.1'
port = 1
database = 'umbel'
user = 'umbel_rt'
password_file = 'dummy.pw'
[keyring]
kind = 'files'",
        )
        .unwrap();
        let result = reconcile(ws);
        assert!(
            matches!(result, Err(MoveError::TargetUnavailable { .. })),
            "{result:?}"
        );
    }

    #[test]
    fn legacy_retirement_blocks_open() {
        let (_dir, ws) = workspace("").unwrap();
        let path = ws.layout().space_state_dir(&ws.config().spaces[0].id);
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("moved.json"), "{}").unwrap();
        assert!(matches!(reconcile(ws), Err(MoveError::Corrupt { .. })));
    }

    #[test]
    fn memory_only_freeze_blocks_open() {
        let (_dir, ws) = workspace("").unwrap();
        let path = ws.layout().space_state_dir(&ws.config().spaces[0].id);
        fs::create_dir_all(&path).unwrap();
        use umbel_store::{MemoryStore, conformance::samples};
        let mem = umbel_store_embedded::SqliteMemoryStore::open(&path, "main", Default::default())
            .unwrap();
        let mut entry = samples::memory_entry(1, "human:ada", &["space"], "seed", "initial");
        entry.scope.space = "main".to_owned();
        entry.envelope.space = "main".to_owned();
        samples::agree(&mut entry);
        mem.write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
            .unwrap();
        drop(mem);
        assert!(!path.join("store/store.sqlite3").exists());
        rusqlite::Connection::open(path.join("store/memory.sqlite3")).unwrap().execute(
            "INSERT INTO meta (key,value) VALUES ('move_frozen',?1)",
            [r#"{"moveId":"mv-1","targetBackend":"pg1","frozenAt":"2026-12-01T00:00:00.000Z"}"#],
        ).unwrap();
        let result = reconcile(ws);
        assert!(
            matches!(result, Err(MoveError::TargetUnavailable { .. })),
            "{result:?}"
        );
    }
}
