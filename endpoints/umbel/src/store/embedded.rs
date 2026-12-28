//! The embedded reference backend as the host opens it.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use umbel_store::StoreError;
use umbel_store_embedded::{
    ConnectionLimit, EmbeddedBackend, EmbeddedSpaceAdmin, SqliteMemoryStore, StoreOptions,
    read_embedded_fast_probe_with_limit,
};

use super::SpaceStores;
use crate::workspace::{SpaceId, Workspace};

type StoreIdentity = (Option<String>, Option<String>);

#[derive(Default)]
struct EmbeddedCaches {
    opened: BTreeMap<String, (StoreIdentity, Arc<SpaceStores>)>,
    memories: BTreeMap<String, (StoreIdentity, Arc<SqliteMemoryStore>)>,
}

/// Build an embedded move-record HMAC verifier backed by the workspace keyring, caching the
/// 32-byte `ATTEST_KEY` in RAM after its first load so ordinary reads, writes, snapshots, and
/// freezes verify HMAC-SHA256 in pure CPU without keyring/network I/O under SQLite locks (`#261`).
pub(crate) fn build_move_record_verifier(
    config: crate::Config,
    root: std::path::PathBuf,
) -> umbel_store_embedded::MoveRecordVerifier {
    #[cfg(feature = "store-postgres")]
    let cached_attest: Arc<std::sync::Mutex<Option<zeroize::Zeroizing<[u8; 32]>>>> =
        Arc::new(std::sync::Mutex::new(None));
    Arc::new(move |space, store_id, raw_json| {
        #[cfg(feature = "store-postgres")]
        {
            if !crate::backends::has_backend_config(&config) {
                return Err(StoreError::Unavailable { retryable: false });
            }
            let attest = {
                let cached = cached_attest
                    .lock()
                    .map_err(|_| StoreError::Io("attest key cache poisoned".to_owned()))?
                    .clone();
                match cached {
                    Some(key) => key,
                    None => {
                        let opened = crate::backends::postgres::open_keyring(&config, &root, false)
                            .map_err(crate::backends::postgres::map_keyring_unavailable)?;
                        let key = opened
                            .keyring
                            .load_long_lived_key(umbel_store_postgres::ATTEST_KEY)
                            .map_err(crate::backends::postgres::map_keyring_unavailable)?;
                        if let Ok(mut guard) = cached_attest.lock() {
                            *guard = Some(key.clone());
                        }
                        key
                    }
                }
            };
            let rec = crate::moves::record::MoveRecord::parse_and_verify(
                raw_json.as_bytes(),
                None,
                &attest,
            )?;
            let matches_embedded_target =
                rec.to.backend == crate::workspace::EMBEDDED_BACKEND && rec.to.store_id == store_id;
            let matches_embedded_source_retire = rec.from.backend
                == crate::workspace::EMBEDDED_BACKEND
                && rec.from.store_id == store_id
                && matches!(
                    rec.state,
                    crate::moves::record::MoveState::Switched
                        | crate::moves::record::MoveState::Retired
                );
            if rec.space != space || (!matches_embedded_target && !matches_embedded_source_retire) {
                return Err(StoreError::Corrupt(format!(
                    "embedded move record `{}` disagrees with live space `{space}` / store_id `{store_id}`",
                    rec.id
                )));
            }
            Ok(())
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            let _ = (&config, &root, space, store_id, raw_json);
            Err(StoreError::Unavailable { retryable: false })
        }
    })
}

/// The embedded stores of every embedded space of a workspace, opened on first use through
/// [`EmbeddedBackend`]. Both document-store and memory-store caches are protected by ONE mutex
/// (eliminating ABBA lock-order deadlocks) and bound to the durable `(store.sqlite3,
/// memory.sqlite3)` `store_id` pair on disk so a long-running host (including memory-only hosts)
/// reopens fresh handles automatically after retirement and re-provisioning.
pub(crate) struct EmbeddedStores {
    workspace: Arc<Workspace>,
    backend: EmbeddedBackend,
    verifier: umbel_store_embedded::MoveRecordVerifier,
    caches: Mutex<EmbeddedCaches>,
    /// `store.max_connections` (D204): the cap every SQLite store of this host shares.
    connections: ConnectionLimit,
}

impl EmbeddedStores {
    pub(crate) fn new(workspace: Arc<Workspace>) -> Self {
        let connections = workspace.connection_limit().clone();
        let options = StoreOptions {
            lock_timeout_ms: workspace.config().store.lock_timeout_ms,
        };
        let verifier =
            build_move_record_verifier(workspace.config().clone(), workspace.root().to_path_buf());
        let backend = EmbeddedBackend::new(workspace.layout().space_states_dir(), options)
            .with_connection_limit(connections.clone())
            .with_machine_backup_exclusion(
                workspace.config().store.exclude_memory_from_machine_backup,
            )
            .with_move_record_verifier(Arc::clone(&verifier));
        Self {
            workspace,
            backend,
            verifier,
            caches: Mutex::new(EmbeddedCaches::default()),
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

    fn lock_timeout(&self) -> std::time::Duration {
        std::time::Duration::from_millis(self.workspace.config().store.lock_timeout_ms)
    }

    fn options(&self) -> StoreOptions {
        StoreOptions {
            lock_timeout_ms: self.workspace.config().store.lock_timeout_ms,
        }
    }

    fn current_identity(&self, id: &SpaceId) -> Result<(bool, StoreIdentity), StoreError> {
        let dir = self.workspace.layout().space_state_dir(id);
        let probe =
            read_embedded_fast_probe_with_limit(&dir, self.options(), Some(&self.connections))?;
        let moved = probe.retired || probe.frozen;
        Ok((moved, (probe.doc_store_id, probe.memory_store_id)))
    }

    /// The memory store of `space` alone (phase 3 section 5.3). Opening it creates nothing: only
    /// a memory write provisions its files, and neither the document store nor the index is
    /// opened, so a memory read leaves the disk as it was.
    ///
    /// # Errors
    /// `Invalid` for an undeclared space.
    pub(crate) fn memory(&self, space: &str) -> Result<Arc<SqliteMemoryStore>, StoreError> {
        let id = self.checked(space)?;
        let (moved, disk_id) = self.current_identity(&id)?;
        let mut caches = self
            .caches
            .lock()
            .map_err(|_| StoreError::Io("the embedded store table is poisoned".into()))?;
        if let Some((cached_id, memory)) = caches.memories.get(space) {
            let stale = moved || cached_id != &disk_id;
            if !stale {
                return Ok(Arc::clone(memory));
            }
            caches.memories.remove(space);
            caches.opened.remove(space);
        }
        let dir = self.workspace.layout().space_state_dir(&id);
        self.backend.ensure_space_not_retired(space)?;
        // A store whose rows predate the collapse to one version (D259) is migrated first.
        umbel_store_embedded::collapse::check_collapsed(&dir, self.lock_timeout())?;
        let memory = Arc::new(
            SqliteMemoryStore::open_for_move_admin(
                &dir,
                space,
                self.options(),
                Some(self.connections.clone()),
                Some(Arc::clone(&self.verifier)),
            )?
            .with_machine_backup_exclusion(
                self.workspace
                    .config()
                    .store
                    .exclude_memory_from_machine_backup,
            ),
        );
        caches
            .memories
            .insert(space.to_owned(), (disk_id, Arc::clone(&memory)));
        Ok(memory)
    }

    /// Open `space`'s embedded stores for administrative move operations (copying target or
    /// frozen source) without populating the ordinary switched-space cache.
    #[cfg(feature = "store-postgres")]
    pub(crate) fn open_for_move_admin(&self, space: &str) -> Result<Arc<SpaceStores>, StoreError> {
        let id = self.checked(space)?;
        let dir = self.workspace.layout().space_state_dir(&id);
        let embedded = self.backend.open_space_for_move_admin(&dir, space)?;
        Ok(Arc::new(SpaceStores {
            documents: embedded.handle.documents,
            graph: embedded.handle.graph,
            index: embedded.handle.index,
            memory: embedded.handle.memory,
            admin: embedded.handle.admin,
            sqlite: Some(embedded.sqlite),
            tantivy: Some(embedded.tantivy),
            sqlite_memory: Some(embedded.sqlite_memory),
            embedded_admin: Some(embedded.admin),
            pg_admin: None,
        }))
    }

    /// Open `space` for a physical `workspace-backup` while the caller ALREADY holds a
    /// [`umbel_store_embedded::SpaceBackupGuard`] (shared `move.lock`). Uses a cached handle when
    /// still current or opens without requesting exclusive `move.lock` (D240).
    pub(crate) fn open_for_backup(
        &self,
        space: &str,
        guard: &umbel_store_embedded::SpaceBackupGuard,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        let id = self.checked(space)?;
        let (moved, disk_id) = self.current_identity(&id)?;
        let mut caches = self
            .caches
            .lock()
            .map_err(|_| StoreError::Io("the embedded store table is poisoned".into()))?;
        if let Some((cached_id, stores)) = caches.opened.get(space) {
            let stale = moved || cached_id != &disk_id;
            if !stale {
                return Ok(Arc::clone(stores));
            }
            caches.opened.remove(space);
            caches.memories.remove(space);
        }
        let embedded = self.backend.open_space_for_backup(space, guard)?;
        Ok(Arc::new(SpaceStores {
            documents: embedded.handle.documents,
            graph: embedded.handle.graph,
            index: embedded.handle.index,
            memory: embedded.handle.memory,
            admin: embedded.handle.admin,
            sqlite: Some(embedded.sqlite),
            tantivy: Some(embedded.tantivy),
            sqlite_memory: Some(embedded.sqlite_memory),
            embedded_admin: Some(embedded.admin),
            #[cfg(feature = "store-postgres")]
            pg_admin: None,
        }))
    }

    /// Open `space` while the caller ALREADY holds [`umbel_store_embedded::SpacePhysicalRestoreGuard`]
    /// (exclusive `move.lock`), never running `recover_and_check_open` (D240).
    pub(crate) fn open_under_physical_restore(
        &self,
        space: &str,
        guard: &umbel_store_embedded::SpacePhysicalRestoreGuard,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        let _id = self.checked(space)?;
        let embedded = self
            .backend
            .open_space_under_physical_restore(space, guard)?;
        Ok(Arc::new(SpaceStores {
            documents: embedded.handle.documents,
            graph: embedded.handle.graph,
            index: embedded.handle.index,
            memory: embedded.handle.memory,
            admin: embedded.handle.admin,
            sqlite: Some(embedded.sqlite),
            tantivy: Some(embedded.tantivy),
            sqlite_memory: Some(embedded.sqlite_memory),
            embedded_admin: Some(embedded.admin),
            #[cfg(feature = "store-postgres")]
            pg_admin: None,
        }))
    }

    /// Open `space` via the restore-specific admission path: checks under `move.lock` that no
    /// `move.json` is present and the space is empty without advancing or rolling forward any
    /// move record (D240).
    pub(crate) fn open_for_restore(&self, space: &str) -> Result<Arc<SpaceStores>, StoreError> {
        let _id = self.checked(space)?;
        let embedded = self.backend.open_space_for_restore(space)?;
        Ok(Arc::new(SpaceStores {
            documents: embedded.handle.documents,
            graph: embedded.handle.graph,
            index: embedded.handle.index,
            memory: embedded.handle.memory,
            admin: embedded.handle.admin,
            sqlite: Some(embedded.sqlite),
            tantivy: Some(embedded.tantivy),
            sqlite_memory: Some(embedded.sqlite_memory),
            embedded_admin: Some(embedded.admin),
            #[cfg(feature = "store-postgres")]
            pg_admin: None,
        }))
    }

    /// Drop any cached handles for `space` after a move or abort changes its state, or before a
    /// failed restore removes its files.
    pub(crate) fn evict(&self, space: &str) {
        if let Ok(mut caches) = self.caches.lock() {
            caches.opened.remove(space);
            caches.memories.remove(space);
        }
    }

    /// The stores of `space`, opened now when this process has not used them yet or when the
    /// durable `(store.sqlite3, memory.sqlite3)` `store_id` pair on disk has changed (e.g. after
    /// retirement and re-provisioning).
    ///
    /// # Errors
    /// The backend's: `Busy`, `Retired`, `VersionUnsupported`, `Corrupt` or `Io`.
    pub(crate) fn space(&self, space: &str) -> Result<Arc<SpaceStores>, StoreError> {
        let id = self.checked(space)?;
        let (moved, disk_id) = self.current_identity(&id)?;
        let mut caches = self
            .caches
            .lock()
            .map_err(|_| StoreError::Io("the embedded store table is poisoned".into()))?;
        if let Some((cached_id, stores)) = caches.opened.get(space) {
            let stale = moved || cached_id != &disk_id;
            if !stale {
                return Ok(Arc::clone(stores));
            }
            caches.opened.remove(space);
            caches.memories.remove(space);
        }
        // A store whose rows predate the collapse to one version (D259) is migrated first.
        umbel_store_embedded::collapse::check_collapsed(
            &self.workspace.layout().space_state_dir(&id),
            self.lock_timeout(),
        )?;
        let embedded = self.backend.open_space_concrete(space)?;
        let dir = self.workspace.layout().space_state_dir(&id);
        let opened_doc_sid = embedded
            .sqlite
            .bound_store_id()
            .map(str::to_owned)
            .or_else(|| embedded.sqlite.store_id().ok());
        let opened_mem_sid =
            read_embedded_fast_probe_with_limit(&dir, self.options(), Some(&self.connections))?
                .memory_store_id;
        let opened_id: StoreIdentity = (opened_doc_sid, opened_mem_sid);
        let existing = caches.memories.get(space).and_then(|(sid, mem)| {
            let mem_matches = sid.1 == opened_id.1;
            let doc_compatible = match (&sid.0, &opened_id.0) {
                (Some(cached), Some(opened)) => cached == opened,
                (None, Some(opened)) => !opened.starts_with("mv:"),
                (None, None) => true,
                (Some(_), None) => false,
            };
            (mem_matches && doc_compatible).then(|| Arc::clone(mem))
        });
        let (sqlite_memory, admin): (Arc<SqliteMemoryStore>, Arc<EmbeddedSpaceAdmin>) =
            if let Some(existing) = existing {
                caches
                    .memories
                    .insert(space.to_owned(), (opened_id.clone(), Arc::clone(&existing)));
                let admin = Arc::new(
                    EmbeddedSpaceAdmin::new(
                        dir,
                        space.to_owned(),
                        self.options(),
                        Arc::clone(&embedded.sqlite),
                        Arc::clone(&embedded.tantivy),
                        Arc::clone(&existing),
                    )
                    .with_move_record_verifier(Arc::clone(&self.verifier)),
                );
                (existing, admin)
            } else {
                caches.memories.insert(
                    space.to_owned(),
                    (opened_id.clone(), Arc::clone(&embedded.sqlite_memory)),
                );
                (embedded.sqlite_memory, embedded.admin)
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
        caches
            .opened
            .insert(space.to_owned(), (opened_id, Arc::clone(&stores)));
        Ok(stores)
    }
}

#[cfg(all(test, feature = "store-postgres"))]
mod tests {
    use super::*;
    use crate::moves::record::{MoveEnd, MoveHeads, MoveRecord, MoveState};
    use umbel_store::{FreezeMark, MemoryStore as _};
    use umbel_store_postgres::{ATTEST_KEY, FilesKeyring, KeyringBackend as _, NAMING_KEY};

    /// Regression test for `#274`: opening a valid switched embedded space memory-first
    /// (`EmbeddedStores::memory` before `EmbeddedStores::open`) constructs a replacement
    /// `EmbeddedSpaceAdmin` that MUST carry `self.verifier` so `snapshot()`, `check()`, and
    /// `freeze()` succeed instead of returning `Unavailable { retryable: false }`.
    #[test]
    fn memory_first_open_attaches_move_verifier_to_replacement_admin() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("umbel.toml"),
            r#"
config_version = 10
default_space = "main"
[principal]
local_id = "ada"
[spaces.main]
[keyring]
kind = "files"
"#,
        )
        .expect("write umbel.toml");
        let kr = FilesKeyring::open(dir.path().join("state/keys/keyring")).expect("files keyring");
        let attest = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest key");
        let _naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming key");

        let ws = Arc::new(Workspace::open(dir.path()).expect("open ws"));
        let space_dir = ws
            .layout()
            .space_state_dir(&SpaceId::parse("main").unwrap());
        let opts = StoreOptions {
            lock_timeout_ms: 500,
        };
        let move_id = "mv-mem-first-274";
        let verifier = build_move_record_verifier(ws.config().clone(), ws.root().to_path_buf());
        let build_rec = |store_id: &str, state: MoveState| -> Result<String, StoreError> {
            let mut rec = MoveRecord {
                version: 1,
                id: move_id.to_owned(),
                space: "main".to_owned(),
                from: MoveEnd {
                    backend: "pg1".to_owned(),
                    store_id: "src-1".to_owned(),
                },
                to: MoveEnd {
                    backend: "embedded".to_owned(),
                    store_id: store_id.to_owned(),
                },
                digest: format!("sha256:{}", "0".repeat(64)),
                heads: MoveHeads {
                    documents: 0,
                    memory: 0,
                },
                state,
                frozen_at: "2026-12-01T00:00:00.000Z".to_owned(),
                copied_at: matches!(state, MoveState::Verified | MoveState::Switched)
                    .then(|| "2026-12-01T00:00:01.000Z".to_owned()),
                switched_at: matches!(state, MoveState::Switched)
                    .then(|| "2026-12-01T00:00:02.000Z".to_owned()),
                retired_at: None,
                mac: String::new(),
            };
            rec.sign(&attest)?;
            serde_json::to_string(&rec).map_err(|e| StoreError::Io(e.to_string()))
        };
        let sid = umbel_store_embedded::prepare_embedded_move_target(
            &space_dir,
            "main",
            move_id,
            opts,
            &verifier,
            |store_id| build_rec(store_id, MoveState::Copying),
        )
        .expect("prepare copying embedded target");
        assert!(sid.starts_with("mv:"));
        let verified_json = build_rec(&sid, MoveState::Verified).expect("build verified");
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            "main",
            opts,
            move_id,
            &sid,
            &["copying"],
            &verified_json,
            None,
            Some(&verifier),
            |raw| {
                let cur = MoveRecord::parse_and_verify(raw.as_bytes(), None, &attest)?;
                Ok((cur.id, cur.state.as_str().to_owned()))
            },
        )
        .expect("copying -> verified");
        let switched_json = build_rec(&sid, MoveState::Switched).expect("build switched");
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            "main",
            opts,
            move_id,
            &sid,
            &["verified"],
            &switched_json,
            None,
            Some(&verifier),
            |raw| {
                let cur = MoveRecord::parse_and_verify(raw.as_bytes(), None, &attest)?;
                Ok((cur.id, cur.state.as_str().to_owned()))
            },
        )
        .expect("verified -> switched");

        let stores = EmbeddedStores::new(Arc::clone(&ws));
        // 1. Open memory FIRST (populates `caches.memories`).
        let mem = stores.memory("main").expect("memory-first open");
        assert!(matches!(mem.head(), Err(StoreError::NotProvisioned)));
        // 2. Now open the full space (hits the `if let Some(existing) = existing` replacement-admin
        //    branch at `embedded.rs:242`!).
        let opened = stores.space("main").expect("open after memory-first");
        let _snap = opened
            .admin
            .snapshot()
            .expect("replacement admin snapshot() MUST succeed on switched embedded space (#274)");
        let report = opened
            .admin
            .check()
            .expect("replacement admin check() MUST succeed on switched embedded space (#274)");
        assert!(report.healthy(), "check report: {:?}", report.findings);
        opened
            .admin
            .freeze(FreezeMark {
                move_id: "mv-next-274".to_owned(),
                target_backend: "pg1".to_owned(),
                frozen_at: "2026-12-01T00:05:00.000Z".to_owned(),
            })
            .expect("replacement admin freeze() MUST succeed on switched embedded space (#274)");
    }
}
