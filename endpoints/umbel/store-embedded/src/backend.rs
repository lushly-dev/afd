//! [`EmbeddedBackend`]: the top-level [`umbel_store::Backend`] implementation for
//! `umbel-store-embedded` (phase 6 specification, section 3.1; D133).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use rusqlite::{Connection, OpenFlags};
use umbel_store::{Backend, BackendDescriptor, BackendKind, SpaceHandle, StoreError};

use crate::admin::{EmbeddedSpaceAdmin, is_space_empty, retire_dir_resume};
use crate::archive::cleanup_interrupted_import;
use crate::move_state::{check_not_retired_dir, read_meta_retired, read_moved_file};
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

/// Embedded reference backend rooted at a workspace's `state/spaces` directory.
#[derive(Clone)]
pub struct EmbeddedBackend {
    spaces_dir: PathBuf,
    options: StoreOptions,
    limit: Option<ConnectionLimit>,
    exclude_memory_from_machine_backup: bool,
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
        }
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
        self.finish_pending_retire(&dir)?;
        cleanup_interrupted_import(&dir, self.options)?;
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
    /// An unfinished retire is rolled forward first, as on every open.
    ///
    /// # Errors
    /// As [`Self::open_space_concrete`].
    pub fn open_space_in(&self, dir: &Path, space: &str) -> Result<EmbeddedSpace, StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        let dir = dir.to_path_buf();
        self.finish_pending_retire(&dir)?;
        cleanup_interrupted_import(&dir, self.options)?;
        let sqlite = Arc::new(match &self.limit {
            Some(limit) => SqliteStore::open_with_limit(&dir, space, self.options, limit.clone())?,
            None => SqliteStore::open(&dir, space, self.options)?,
        });
        let tantivy = Arc::new(TantivyIndex::open(&dir, space, self.options)?);
        let mut memory = SqliteMemoryStore::open(&dir, space, self.options)?
            .with_machine_backup_exclusion(self.exclude_memory_from_machine_backup);
        if let Some(limit) = &self.limit {
            memory = memory.with_connection_limit(limit.clone());
        }
        let sqlite_memory = Arc::new(memory);
        let admin = Arc::new(EmbeddedSpaceAdmin::new(
            dir,
            space.to_owned(),
            self.options,
            Arc::clone(&sqlite),
            Arc::clone(&tantivy),
            Arc::clone(&sqlite_memory),
        ));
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

    /// If `space_dir` carries a retire mark (in `moved.json` or `store.sqlite3` `meta`), roll any
    /// unfinished retire forward and return `Err(StoreError::Retired { to })`.
    fn finish_pending_retire(&self, space_dir: &Path) -> Result<(), StoreError> {
        if let Some(mark) = read_moved_file(space_dir)? {
            if !mark.completed {
                retire_dir_resume(space_dir, self.options)?;
            }
            return Err(StoreError::Retired {
                to: Some(mark.target_backend),
            });
        }
        let db = space_dir.join(STORE_DIR).join(DATABASE_FILE);
        if db.is_file()
            && let Ok(conn) = Connection::open_with_flags(
                &db,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            && let Ok(Some(mark)) = read_meta_retired(&conn)
        {
            drop(conn);
            retire_dir_resume(space_dir, self.options)?;
            return Err(StoreError::Retired {
                to: Some(mark.target_backend),
            });
        }
        Ok(())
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
        if check_not_retired_dir(&dir).is_err() {
            return Err(StoreError::Conflict {
                current: Some("retired".to_owned()),
            });
        }
        cleanup_interrupted_import(&dir, self.options)?;
        if !is_space_empty(&dir)? {
            return Err(StoreError::Conflict {
                current: Some("non-empty".to_owned()),
            });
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
                || crate::move_state::moved_path(&path).is_file();
            if has_state {
                spaces.push(name);
            }
        }
        spaces.sort();
        Ok(spaces)
    }
}
