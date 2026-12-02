//! The embedded reference backend as the host opens it.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use umbel_store::StoreError;
use umbel_store_embedded::{
    ConnectionLimit, EmbeddedBackend, EmbeddedSpaceAdmin, SqliteMemoryStore, StoreOptions,
};

use super::SpaceStores;
use crate::workspace::{SpaceId, Workspace};

/// The embedded stores of every embedded space of a workspace, opened on first use through
/// [`EmbeddedBackend`].
pub(crate) struct EmbeddedStores {
    workspace: Arc<Workspace>,
    backend: EmbeddedBackend,
    opened: Mutex<BTreeMap<String, Arc<SpaceStores>>>,
    memories: Mutex<BTreeMap<String, Arc<SqliteMemoryStore>>>,
    /// `store.max_connections` (D204): the cap every SQLite store of this host shares.
    connections: ConnectionLimit,
}

impl EmbeddedStores {
    pub(crate) fn new(workspace: Arc<Workspace>) -> Self {
        let connections = workspace.connection_limit().clone();
        let options = StoreOptions {
            lock_timeout_ms: workspace.config().store.lock_timeout_ms,
        };
        let backend = EmbeddedBackend::new(workspace.layout().space_states_dir(), options)
            .with_connection_limit(connections.clone())
            .with_machine_backup_exclusion(
                workspace.config().store.exclude_memory_from_machine_backup,
            );
        Self {
            workspace,
            backend,
            opened: Mutex::new(BTreeMap::new()),
            memories: Mutex::new(BTreeMap::new()),
            connections,
        }
    }

    fn checked(&self, space: &str) -> Result<SpaceId, StoreError> {
        let id = SpaceId::parse(space).map_err(StoreError::invalid)?;
        if !self.workspace.has_space(space) {
            return Err(StoreError::invalid(format!(
                "the space `{space}` is not declared in this workspace"
            )));
        }
        Ok(id)
    }

    fn options(&self) -> StoreOptions {
        StoreOptions {
            lock_timeout_ms: self.workspace.config().store.lock_timeout_ms,
        }
    }

    /// The memory store of `space` alone (phase 3 section 5.3). Opening it creates nothing: only
    /// a memory write provisions its files, and neither the document store nor the index is
    /// opened, so a memory read leaves the disk as it was.
    ///
    /// # Errors
    /// `Invalid` for an undeclared space.
    pub(crate) fn memory(&self, space: &str) -> Result<Arc<SqliteMemoryStore>, StoreError> {
        let id = self.checked(space)?;
        let mut memories = self
            .memories
            .lock()
            .map_err(|_| StoreError::Io("the memory store table is poisoned".into()))?;
        if let Some(memory) = memories.get(space) {
            return Ok(Arc::clone(memory));
        }
        let dir = self.workspace.layout().space_state_dir(&id);
        self.backend.ensure_space_not_retired(space)?;
        let memory = Arc::new(
            SqliteMemoryStore::open(&dir, space, self.options())?
                .with_machine_backup_exclusion(
                    self.workspace
                        .config()
                        .store
                        .exclude_memory_from_machine_backup,
                )
                .with_connection_limit(self.connections.clone()),
        );
        memories.insert(space.to_owned(), Arc::clone(&memory));
        Ok(memory)
    }

    /// The stores of `space`, opened now when this process has not used them yet.
    ///
    /// # Errors
    /// The backend's: `Busy`, `Retired`, `VersionUnsupported`, `Corrupt` or `Io`.
    pub(crate) fn space(&self, space: &str) -> Result<Arc<SpaceStores>, StoreError> {
        let id = self.checked(space)?;
        let mut opened = self
            .opened
            .lock()
            .map_err(|_| StoreError::Io("the store table is poisoned".into()))?;
        if let Some(stores) = opened.get(space) {
            return Ok(Arc::clone(stores));
        }
        let embedded = self.backend.open_space_concrete(space)?;
        // Share the cached `SqliteMemoryStore` if `memory(space)` already opened one lazily.
        let (sqlite_memory, admin): (Arc<SqliteMemoryStore>, Arc<EmbeddedSpaceAdmin>) = {
            let mut memories = self
                .memories
                .lock()
                .map_err(|_| StoreError::Io("the memory store table is poisoned".into()))?;
            if let Some(existing) = memories.get(space) {
                let dir = self.workspace.layout().space_state_dir(&id);
                let admin = Arc::new(EmbeddedSpaceAdmin::new(
                    dir,
                    space.to_owned(),
                    self.options(),
                    Arc::clone(&embedded.sqlite),
                    Arc::clone(&embedded.tantivy),
                    Arc::clone(existing),
                ));
                (Arc::clone(existing), admin)
            } else {
                memories.insert(space.to_owned(), Arc::clone(&embedded.sqlite_memory));
                (embedded.sqlite_memory, embedded.admin)
            }
        };
        let stores = Arc::new(SpaceStores {
            documents: embedded.handle.documents,
            graph: embedded.handle.graph,
            index: embedded.handle.index,
            memory: sqlite_memory.clone(),
            admin: Arc::clone(&admin) as Arc<dyn umbel_store::StoreAdmin>,
            sqlite: Some(embedded.sqlite),
            tantivy: Some(embedded.tantivy),
            sqlite_memory: Some(sqlite_memory),
            embedded_admin: Some(admin),
            #[cfg(feature = "store-postgres")]
            pg_admin: None,
        });
        opened.insert(space.to_owned(), Arc::clone(&stores));
        Ok(stores)
    }
}
