//! [`EmbeddedBackend`]: the top-level [`umbel_store::Backend`] implementation for
//! `umbel-store-embedded` (phase 6 specification, section 3.1; D133).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use umbel_store::{Backend, BackendDescriptor, BackendKind, SpaceHandle, StoreError};

use crate::admin::{EmbeddedSpaceAdmin, is_space_empty};
use crate::move_gate::{GateContext, GatePurpose, check_unlocked, recover_and_check_open};
use crate::move_state::lock_space_shared;
use crate::{
    ConnectionLimit, DATABASE_FILE, MEMORY_FILE, SCHEMA_VERSION, STORE_DIR, SqliteMemoryStore,
    SqliteStore, StoreOptions, TantivyIndex,
};

/// Concrete embedded handles for one opened space, plus its backend-neutral [`SpaceHandle`].
pub struct EmbeddedSpace {
    /// Trait handles for the host and conformance suite.
    pub handle: SpaceHandle,
    /// Concrete SQLite document/record/graph store.
    pub sqlite: Arc<SqliteStore>,
    /// Concrete tantivy lexical index.
    pub tantivy: Arc<TantivyIndex>,
    /// Concrete SQLite memory store.
    pub sqlite_memory: Arc<SqliteMemoryStore>,
    /// Concrete space admin handle.
    pub admin: Arc<EmbeddedSpaceAdmin>,
}

/// Callback invoked by embedded public snapshots to authenticate a `meta.move_record` JSON
/// payload (MAC and space/store binding) before admitting reads (`#252`).
pub type MoveRecordVerifier = Arc<dyn Fn(&str, &str, &str) -> Result<(), StoreError> + Send + Sync>;

/// Embedded reference backend rooted at a workspace's `state/spaces` directory.
#[derive(Clone)]
pub struct EmbeddedBackend {
    spaces_dir: PathBuf,
    options: StoreOptions,
    limit: Option<ConnectionLimit>,
    exclude_memory_from_machine_backup: bool,
    move_record_verifier: Option<MoveRecordVerifier>,
}

impl EmbeddedBackend {
    /// Create a backend rooted at `spaces_dir` (`state/spaces`). Touches no files until a space is
    /// opened or provisioned.
    #[must_use]
    pub fn new(spaces_dir: impl Into<PathBuf>, options: StoreOptions) -> Self {
        Self {
            spaces_dir: spaces_dir.into(),
            options,
            limit: None,
            exclude_memory_from_machine_backup: true,
            move_record_verifier: None,
        }
    }

    /// Attach a cryptographic move-record verifier used by public snapshots to authenticate
    /// `meta.move_record` before exporting or digesting a move-bound space (`#252`).
    #[must_use]
    pub fn with_move_record_verifier(mut self, verifier: MoveRecordVerifier) -> Self {
        self.move_record_verifier = Some(verifier);
        self
    }

    /// Share `limit` (`store.max_connections`) across every SQLite store opened by this backend.
    #[must_use]
    pub fn with_connection_limit(mut self, limit: ConnectionLimit) -> Self {
        self.limit = Some(limit);
        self
    }

    /// Control the macOS Time Machine exclusion on memory store files.
    #[must_use]
    pub fn with_machine_backup_exclusion(mut self, exclude: bool) -> Self {
        self.exclude_memory_from_machine_backup = exclude;
        self
    }

    /// Root directory holding per-space subdirectories.
    #[must_use]
    pub fn spaces_dir(&self) -> &Path {
        &self.spaces_dir
    }

    /// Directory for `space` (`<spaces_dir>/<space>`).
    #[must_use]
    pub fn space_dir(&self, space: &str) -> PathBuf {
        self.spaces_dir.join(space)
    }

    /// Check whether `space` is retired, rolling any unfinished retirement forward first.
    ///
    /// # Errors
    /// [`StoreError::Retired`] when the space has been retired, `Invalid` for an invalid slug, or
    /// `Io`/`Corrupt` on storage errors.
    pub fn ensure_space_not_retired(&self, space: &str) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        let dir = self.space_dir(space);
        let _ = recover_and_check_open(
            &dir,
            space,
            self.options,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
            GatePurpose::AdminOpen,
        )?;
        Ok(())
    }

    /// Open `space`, returning both the trait [`SpaceHandle`] and the concrete embedded stores.
    ///
    /// If an unfinished retire mark exists for `space`, rolls retirement forward (steps 2–4) before
    /// returning [`StoreError::Retired`].
    ///
    /// # Errors
    /// `Invalid`, `Retired`, `VersionUnsupported`, `Busy`, `Corrupt`, `Io`.
    pub fn open_space_concrete(&self, space: &str) -> Result<EmbeddedSpace, StoreError> {
        // The space id is checked before its directory is used.
        self.open_space_in(&self.space_dir(space), space)
    }

    /// [`Self::open_space_concrete`] with the space's files in `dir` rather than under
    /// [`Self::spaces_dir`]: what the conformance suite's factory opens, one directory a space.
    /// An unfinished retire is rolled forward first, and any bound move record is authenticated
    /// before returning (D144).
    ///
    /// # Errors
    /// As [`Self::open_space_concrete`].
    pub fn open_space_in(&self, dir: &Path, space: &str) -> Result<EmbeddedSpace, StoreError> {
        self.open_space_in_inner(dir, space, true)
    }

    /// Pre-switch administrative open used by move copy/verification/cleanup when inspecting or
    /// operating on an unswitched (`copying`/`verified`) move target before switch: rolls any
    /// unfinished retirement forward, cleans interrupted imports, and attaches the configured
    /// `move_record_verifier` to every handle without enforcing ordinary switched-readability at
    /// open time.
    ///
    /// # Errors
    /// As [`Self::open_space_concrete`].
    pub fn open_space_for_move_admin(
        &self,
        dir: &Path,
        space: &str,
    ) -> Result<EmbeddedSpace, StoreError> {
        self.open_space_in_inner(dir, space, false)
    }

    fn open_space_in_inner(
        &self,
        dir: &Path,
        space: &str,
        authenticate_open: bool,
    ) -> Result<EmbeddedSpace, StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        let dir = dir.to_path_buf();
        let purpose = if authenticate_open {
            GatePurpose::Open
        } else {
            GatePurpose::AdminOpen
        };
        let _ = recover_and_check_open(
            &dir,
            space,
            self.options,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
            purpose,
        )?;
        // Hold `move.lock` shared and `ConnectionLimit` across opening and binding ALL three
        // stores (documents, index, memory) so a concurrent retire + re-prepare cannot produce a
        // mixed-incarnation `EmbeddedSpace` and zero SQLite work runs outside D204's cap.
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);
        let _move_lock = lock_space_shared(&dir, timeout)?;
        let _turn = crate::limit::enter(self.limit.as_ref(), timeout)?;
        let sqlite_inner = SqliteStore::open_locked(
            &dir,
            space,
            self.options,
            self.limit.clone(),
            self.move_record_verifier.clone(),
            purpose,
        )?;
        if authenticate_open {
            sqlite_inner.check_open_readable_locked()?;
        } else {
            sqlite_inner.check_open_admin_authenticated_locked()?;
        }
        let sqlite = Arc::new(sqlite_inner);
        let tantivy = Arc::new(TantivyIndex::open_locked(
            &dir,
            space,
            self.options,
            self.limit.clone(),
            self.move_record_verifier.clone(),
            purpose,
        )?);
        let memory = SqliteMemoryStore::open_locked(
            &dir,
            space,
            self.options,
            self.limit.clone(),
            self.move_record_verifier.clone(),
            purpose,
        )?
        .with_machine_backup_exclusion(self.exclude_memory_from_machine_backup);
        drop(_turn);
        drop(_move_lock);
        let sqlite_memory = Arc::new(memory);
        let mut admin_inner = EmbeddedSpaceAdmin::new(
            dir,
            space.to_owned(),
            self.options,
            Arc::clone(&sqlite),
            Arc::clone(&tantivy),
            Arc::clone(&sqlite_memory),
        );
        if let Some(verifier) = &self.move_record_verifier {
            admin_inner = admin_inner.with_move_record_verifier(Arc::clone(verifier));
        }
        let admin = Arc::new(admin_inner);
        let handle = SpaceHandle {
            documents: sqlite.clone(),
            graph: sqlite.clone(),
            index: tantivy.clone(),
            memory: sqlite_memory.clone(),
            admin: admin.clone(),
        };
        Ok(EmbeddedSpace {
            handle,
            sqlite,
            tantivy,
            sqlite_memory,
            admin,
        })
    }
}

impl Backend for EmbeddedBackend {
    fn descriptor(&self) -> Result<BackendDescriptor, StoreError> {
        umbel_store::blocking::check()?;
        Ok(BackendDescriptor {
            kind: BackendKind::Embedded,
            crate_name: "umbel-store-embedded".to_owned(),
            crate_version: env!("CARGO_PKG_VERSION").to_owned(),
            schema_version: SCHEMA_VERSION,
            server: None,
            has_epochs: false,
        })
    }

    fn open_space(&self, space: &str) -> Result<SpaceHandle, StoreError> {
        self.open_space_concrete(space).map(|s| s.handle)
    }

    fn provision_space(&self, space: &str) -> Result<SpaceHandle, StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        let dir = self.space_dir(space);
        match recover_and_check_open(
            &dir,
            space,
            self.options,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
            GatePurpose::Open,
        ) {
            Ok(_) => {}
            Err(StoreError::Retired { .. }) => {
                return Err(StoreError::Conflict {
                    current: Some("retired".to_owned()),
                });
            }
            Err(other) => return Err(other),
        }
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);
        {
            let _move_lock = lock_space_shared(&dir, timeout)?;
            let _turn = crate::limit::enter(self.limit.as_ref(), timeout)?;
            let gate_ctx = GateContext::new(
                &dir,
                space,
                timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            );
            match check_unlocked(&gate_ctx, GatePurpose::Open) {
                Ok(_) => {}
                Err(StoreError::Retired { .. }) => {
                    return Err(StoreError::Conflict {
                        current: Some("retired".to_owned()),
                    });
                }
                Err(other) => return Err(other),
            }
            if !is_space_empty(&dir)? {
                return Err(StoreError::Conflict {
                    current: Some("non-empty".to_owned()),
                });
            }
        }
        self.open_space(space)
    }

    fn list_spaces(&self) -> Result<Vec<String>, StoreError> {
        umbel_store::blocking::check()?;
        if !self.spaces_dir.exists() {
            return Ok(Vec::new());
        }
        let entries = std::fs::read_dir(&self.spaces_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", self.spaces_dir.display())))?;
        let mut spaces = Vec::new();
        for entry in entries {
            let entry =
                entry.map_err(|e| StoreError::Io(format!("{}: {e}", self.spaces_dir.display())))?;
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !umbel_store::is_slug(&name) {
                continue;
            }
            let has_state = path.join(STORE_DIR).join(DATABASE_FILE).is_file()
                || path.join(STORE_DIR).join(MEMORY_FILE).is_file()
                || path.join("index").is_dir()
                || crate::move_state::move_path(&path).is_file()
                || crate::move_state::legacy_moved_path(&path).is_file();
            if has_state {
                spaces.push(name);
            }
        }
        spaces.sort();
        Ok(spaces)
    }
}
