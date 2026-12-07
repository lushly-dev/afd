//! Consistent space snapshots, archive v1 `export` / `import`, and section 6.1 digests
//! (`archive_digest` and `content_digest`) for `umbel-store-embedded`.
//!
//! `export.rs` writes a snapshot's items, `import.rs` reads them into an empty space, and
//! `time.rs` parses the archive's timestamps.

pub(crate) mod checks;
mod export;
mod import;
mod import_memory;
mod lane;
mod wrapped;

pub(crate) use checks::cleanup_interrupted_import;
use export::{
    export_changes, export_documents, export_graph, export_memory_changes, export_memory_erasures,
    export_memory_items, export_memory_keys, export_memory_receipts, export_records,
};
pub use import::EmbeddedImportReport;
pub(crate) use import::{import_archive_verified, import_items, import_items_with_keys};

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};
use umbel_store::archive::{
    ArchiveDigestHasher, ArchiveHeads, ArchiveItem, ContentDigestHasher, MemoryArchiveState,
    base64url_decode,
};
use umbel_store::{ContentHash, SpaceSnapshot, StoreError, canonical_json};

use crate::admin::is_file_checked;
use crate::error::{Fail, to_u64};
use crate::memory::keys::{self, KeyFile};
use crate::memory::seal::{Part, Seal};
use crate::move_state::{lock_existing_move_lock_shared, lock_space_shared, read_store_id};
use crate::{DATABASE_FILE, KEYS_FILE, MEMORY_FILE, STORE_DIR, StoreOptions};

struct SnapshotConns {
    store_conn: Connection,
    memory_conn: Option<Connection>,
    _handle_lock: Option<crate::move_state::SpaceHandleLock>,
}

struct SnapshotHandle {
    conns: Mutex<Option<SnapshotConns>>,
    keys: KeyFile,
}

impl crate::move_state::CloseHandle for SnapshotHandle {
    fn close_handles(&self) {
        if let Ok(mut guard) = self.conns.lock() {
            *guard = None;
        }
        self.keys.close_idle();
    }
    fn is_active(&self) -> bool {
        self.conns.lock().map(|g| g.is_some()).unwrap_or(true)
    }
}

/// Consistent read-only snapshot of a space's stores, pinned with `BEGIN DEFERRED` + read query so
/// concurrent writers are never blocked.
pub(crate) struct EmbeddedSpaceSnapshot {
    space_dir: PathBuf,
    lock_timeout: Duration,
    space: String,
    move_id: Option<String>,
    store_id: String,
    memory_store_id: Option<String>,
    heads: ArchiveHeads,
    allow_unswitched_target: bool,
    move_target_guard: Option<(String, String, Vec<crate::move_gate::MoveRecordState>)>,
    limit: Option<crate::ConnectionLimit>,
    move_record_verifier: Option<crate::MoveRecordVerifier>,
    handle: Arc<SnapshotHandle>,
}

#[derive(Clone, Copy)]
enum SnapshotOpenMode<'a> {
    /// Ordinary public snapshot (`EmbeddedSpaceAdmin::snapshot`, `store-backup`): enforces bound
    /// `store_id` when supplied, refuses unswitched `copying`/`verified`/`aborted` move targets,
    /// and authenticates `meta.move_record` (`#232`, `#252`).
    Public {
        expected_move_id: Option<&'a str>,
        expected_store_id: Option<&'a str>,
    },
    /// Move-target digest verification (`compute_embedded_move_content_digest`): requires exact
    /// authenticated `(expected_move_id, expected_store_id, allowed_states)` match (`#289`).
    MoveTarget {
        expected_move_id: &'a str,
        expected_store_id: &'a str,
        allowed_states: &'a [&'a str],
    },
    /// Post-import digest verification while `move.lock` is held exclusively and
    /// `meta.import_in_progress` is active.
    ImportVerify,
}

impl EmbeddedSpaceSnapshot {
    /// Open a consistent public snapshot of `space` under `space_dir`, verifying `expected_store_id`
    /// when bound, refusing unswitched move targets, and authenticating `meta.move_record`
    /// (`#232`, `#252`).
    pub(crate) fn open_bound(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        expected_move_id: Option<&str>,
        expected_store_id: Option<&str>,
        limit: Option<crate::ConnectionLimit>,
        move_record_verifier: Option<crate::MoveRecordVerifier>,
    ) -> Result<Self, StoreError> {
        Self::open_inner(
            space_dir,
            space,
            options,
            SnapshotOpenMode::Public {
                expected_move_id,
                expected_store_id,
            },
            limit,
            move_record_verifier,
        )
    }

    /// Open a consistent snapshot of an embedded move target authenticated against
    /// `(expected_move_id, expected_store_id, allowed_states)` (`#289`).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn open_for_move_target(
        space_dir: &Path,
        space: &str,
        expected_move_id: &str,
        expected_store_id: &str,
        allowed_states: &[&str],
        options: StoreOptions,
        limit: Option<crate::ConnectionLimit>,
        move_record_verifier: Option<crate::MoveRecordVerifier>,
    ) -> Result<Self, StoreError> {
        Self::open_inner(
            space_dir,
            space,
            options,
            SnapshotOpenMode::MoveTarget {
                expected_move_id,
                expected_store_id,
                allowed_states,
            },
            limit,
            move_record_verifier,
        )
    }

    /// Pin a read-only WAL snapshot while `meta.import_in_progress` is still active and
    /// `move.lock` is held exclusively by the importer (for post-import digest verification
    /// with zero concurrent-write window).
    pub(crate) fn open_pinned_for_verify(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: Option<crate::ConnectionLimit>,
        move_record_verifier: Option<crate::MoveRecordVerifier>,
    ) -> Result<Self, StoreError> {
        Self::open_inner(
            space_dir,
            space,
            options,
            SnapshotOpenMode::ImportVerify,
            limit,
            move_record_verifier,
        )
    }

    fn open_inner(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        mode: SnapshotOpenMode<'_>,
        limit: Option<crate::ConnectionLimit>,
        move_record_verifier: Option<crate::MoveRecordVerifier>,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let allow_import_mark = matches!(mode, SnapshotOpenMode::ImportVerify);
        let allow_unswitched_target = !matches!(mode, SnapshotOpenMode::Public { .. });
        let timeout = Duration::from_millis(options.lock_timeout_ms);
        // Public snapshot creation holds the shared space lock across pinning `store.sqlite3`,
        // crossing `move_gate`, and pinning `memory.sqlite3`, so a concurrent import cannot commit
        // between the two pins and produce a torn backup. The importer's private verification path
        // (`ImportVerify`) already holds the exclusive lock.
        let _move_lock = if !allow_import_mark {
            Some(lock_space_shared(space_dir, timeout)?)
        } else {
            None
        };
        let _turn = crate::limit::enter(limit.as_ref(), timeout)?;
        let store_path = space_dir.join(STORE_DIR).join(DATABASE_FILE);
        if !is_file_checked(&store_path)? {
            let ctx = crate::move_gate::GateContext::new(
                space_dir,
                space,
                timeout,
                limit.as_ref(),
                move_record_verifier.as_ref(),
            );
            match mode {
                SnapshotOpenMode::Public {
                    expected_move_id,
                    expected_store_id,
                } => {
                    let binding = crate::move_state::SpaceBinding::Bound {
                        move_id: expected_move_id.map(str::to_owned),
                        store_db_id: expected_store_id.map(str::to_owned),
                        memory_db_id: None,
                    };
                    crate::move_gate::check_unlocked(
                        &ctx,
                        crate::move_gate::GatePurpose::Reader {
                            binding: Some(&binding),
                            doc_only: true,
                        },
                    )?;
                }
                SnapshotOpenMode::MoveTarget {
                    expected_move_id,
                    expected_store_id,
                    allowed_states,
                } => {
                    let allowed = crate::move_gate::MoveRecordState::parse_slice(allowed_states)?;
                    crate::move_gate::check_unlocked(
                        &ctx,
                        crate::move_gate::GatePurpose::MoveTarget {
                            expected_move_id,
                            expected_store_id,
                            allowed_states: &allowed,
                            for_write: false,
                        },
                    )?;
                }
                SnapshotOpenMode::ImportVerify => {
                    crate::move_gate::check_unlocked(
                        &ctx,
                        crate::move_gate::GatePurpose::ImportVerify,
                    )?;
                }
            }
            return Err(StoreError::Busy);
        }
        let store_conn = open_readonly(&store_path, timeout)?;
        // Pin the WAL snapshot immediately with a read statement inside `BEGIN DEFERRED`.
        store_conn
            .execute_batch("BEGIN DEFERRED")
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let doc_head: i64 = store_conn
            .query_row("SELECT COALESCE(MAX(rev), 0) FROM changes", [], |r| {
                r.get(0)
            })
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let mut move_target_guard = None;
        let observed_move_id: Option<String>;
        match mode {
            SnapshotOpenMode::Public {
                expected_move_id,
                expected_store_id,
            } => {
                let binding = crate::move_state::SpaceBinding::Bound {
                    move_id: expected_move_id.map(str::to_owned),
                    store_db_id: expected_store_id.map(str::to_owned),
                    memory_db_id: None,
                };
                let ctx = crate::move_gate::GateContext::new(
                    space_dir,
                    space,
                    timeout,
                    limit.as_ref(),
                    move_record_verifier.as_ref(),
                )
                .with_store_conn(&store_conn);
                let state = crate::move_gate::check_unlocked(
                    &ctx,
                    crate::move_gate::GatePurpose::Reader {
                        binding: Some(&binding),
                        doc_only: true,
                    },
                )?;
                observed_move_id = match state.space_binding() {
                    crate::move_state::SpaceBinding::Bound { move_id, .. } => move_id,
                    _ => None,
                };
            }
            SnapshotOpenMode::MoveTarget {
                expected_move_id,
                expected_store_id,
                allowed_states,
            } => {
                let allowed = crate::move_gate::MoveRecordState::parse_slice(allowed_states)?;
                let ctx = crate::move_gate::GateContext::new(
                    space_dir,
                    space,
                    timeout,
                    limit.as_ref(),
                    move_record_verifier.as_ref(),
                )
                .with_store_conn(&store_conn);
                let state = crate::move_gate::check_unlocked(
                    &ctx,
                    crate::move_gate::GatePurpose::MoveTarget {
                        expected_move_id,
                        expected_store_id,
                        allowed_states: &allowed,
                        for_write: false,
                    },
                )?;
                observed_move_id = match state.space_binding() {
                    crate::move_state::SpaceBinding::Bound { move_id, .. } => move_id,
                    _ => None,
                };
                move_target_guard = Some((
                    expected_move_id.to_owned(),
                    expected_store_id.to_owned(),
                    allowed,
                ));
            }
            SnapshotOpenMode::ImportVerify => {
                let ctx = crate::move_gate::GateContext::new(
                    space_dir,
                    space,
                    timeout,
                    limit.as_ref(),
                    move_record_verifier.as_ref(),
                )
                .with_store_conn(&store_conn);
                let state = crate::move_gate::check_unlocked(
                    &ctx,
                    crate::move_gate::GatePurpose::ImportVerify,
                )?;
                observed_move_id = match state.space_binding() {
                    crate::move_state::SpaceBinding::Bound { move_id, .. } => move_id,
                    _ => None,
                };
            }
        }
        let store_id = read_store_id(&store_conn)
            .map_err(StoreError::from)?
            .ok_or_else(|| StoreError::Corrupt("the store has no store_id recorded".to_owned()))?;

        let mem_path = space_dir.join(STORE_DIR).join(MEMORY_FILE);
        let (memory_conn, memory_store_id, mem_head) = if is_file_checked(&mem_path)? {
            let conn = open_readonly(&mem_path, timeout)?;
            conn.execute_batch("BEGIN DEFERRED")
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            let has_meta: bool = conn
                .query_row(
                    "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            if !has_meta {
                (None, None, 0)
            } else {
                let mem_ctx = crate::move_gate::GateContext::new(
                    space_dir,
                    space,
                    timeout,
                    limit.as_ref(),
                    move_record_verifier.as_ref(),
                )
                .with_store_conn(&store_conn)
                .with_mem_conn(&conn);
                match mode {
                    SnapshotOpenMode::Public {
                        expected_move_id,
                        expected_store_id,
                    } => {
                        let binding = crate::move_state::SpaceBinding::Bound {
                            move_id: expected_move_id.map(str::to_owned),
                            store_db_id: expected_store_id.map(str::to_owned),
                            memory_db_id: None,
                        };
                        crate::move_gate::check_unlocked(
                            &mem_ctx,
                            crate::move_gate::GatePurpose::Reader {
                                binding: Some(&binding),
                                doc_only: true,
                            },
                        )?;
                    }
                    SnapshotOpenMode::MoveTarget {
                        expected_move_id,
                        expected_store_id,
                        allowed_states,
                    } => {
                        let allowed =
                            crate::move_gate::MoveRecordState::parse_slice(allowed_states)?;
                        crate::move_gate::check_unlocked(
                            &mem_ctx,
                            crate::move_gate::GatePurpose::MoveTarget {
                                expected_move_id,
                                expected_store_id,
                                allowed_states: &allowed,
                                for_write: false,
                            },
                        )?;
                    }
                    SnapshotOpenMode::ImportVerify => {
                        crate::move_gate::check_unlocked(
                            &mem_ctx,
                            crate::move_gate::GatePurpose::ImportVerify,
                        )?;
                    }
                }
                let sid: Option<String> = conn
                    .query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
                        r.get(0)
                    })
                    .optional()
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                match sid {
                    Some(sid) => {
                        let rev: i64 = conn
                            .query_row("SELECT COALESCE(MAX(rev), 0) FROM changes", [], |r| {
                                r.get(0)
                            })
                            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                        (Some(conn), Some(sid), to_u64(rev)?)
                    }
                    None => (None, None, 0),
                }
            }
        } else {
            (None, None, 0)
        };

        // Lock order: `move.lock` (shared, held above when `!allow_import_mark`) before
        // `handle.lock` (shared). Holding `handle.lock` while the snapshot lives prevents another
        // process's `retire()` from destroying keys and then hitting a Windows sharing violation
        // while this snapshot still pins `store.sqlite3`.
        let handle_lock = if !allow_import_mark {
            Some(crate::move_state::lock_handle_shared(space_dir, timeout)?)
        } else {
            None
        };
        let mut keys = KeyFile::new(space_dir.join(STORE_DIR).join(KEYS_FILE), timeout);
        if let Some(ref l) = limit {
            keys.set_limit(l.clone());
        }
        let handle = Arc::new(SnapshotHandle {
            conns: Mutex::new(Some(SnapshotConns {
                store_conn,
                memory_conn,
                _handle_lock: handle_lock,
            })),
            keys,
        });
        let weak: Weak<dyn crate::move_state::CloseHandle> =
            Arc::downgrade(&handle) as Weak<dyn crate::move_state::CloseHandle>;
        crate::move_state::register_space_handle(space_dir, weak, !allow_import_mark);
        Ok(Self {
            space_dir: space_dir.to_path_buf(),
            lock_timeout: timeout,
            space: space.to_owned(),
            move_id: observed_move_id,
            store_id,
            memory_store_id,
            heads: ArchiveHeads {
                documents: to_u64(doc_head)?,
                memory: mem_head,
            },
            allow_unswitched_target,
            move_target_guard,
            limit,
            move_record_verifier,
            handle,
        })
    }

    /// Re-verify under the caller's held shared `move.lock` through `move_gate` that the live
    /// on-disk SQLite databases still match this snapshot's pinned incarnation and have not
    /// durably committed a retirement mark (`meta.move_retired`, `#231`). Always crosses
    /// `move_gate` even if `store.sqlite3` was unlinked by retirement so `moved.json`'s preserved
    /// `moveRecord` MAC is authenticated before answering `Retired`.
    fn verify_live_incarnation(&self) -> Result<(), StoreError> {
        let _turn = crate::limit::enter(self.limit.as_ref(), self.lock_timeout)?;
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.lock_timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        if let Some((ref exp_move_id, ref exp_store_id, ref allowed)) = self.move_target_guard {
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::MoveTarget {
                    expected_move_id: exp_move_id,
                    expected_store_id: exp_store_id,
                    allowed_states: allowed,
                    for_write: false,
                },
            )?;
        } else if !self.allow_unswitched_target {
            let binding = crate::move_state::SpaceBinding::Bound {
                move_id: self.move_id.clone(),
                store_db_id: Some(self.store_id.clone()),
                memory_db_id: self.memory_store_id.clone(),
            };
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::Reader {
                    binding: Some(&binding),
                    doc_only: self.memory_store_id.is_none(),
                },
            )?;
        } else {
            crate::move_gate::check_unlocked(&ctx, crate::move_gate::GatePurpose::ImportVerify)?;
        }
        let store_path = self.space_dir.join(STORE_DIR).join(DATABASE_FILE);
        if !is_file_checked(&store_path)? {
            return Err(StoreError::Busy);
        }
        if let Some(expected_mem_sid) = self.memory_store_id.as_deref() {
            let mem_path = self.space_dir.join(STORE_DIR).join(MEMORY_FILE);
            if !is_file_checked(&mem_path)? {
                return Err(StoreError::Busy);
            }
            let live_mem = open_readonly(&mem_path, self.lock_timeout)?;
            let has_meta: bool = live_mem
                .query_row(
                    "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            if !has_meta {
                return Err(StoreError::Busy);
            }
            let mem_ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.lock_timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .with_mem_conn(&live_mem);
            if let Some((ref exp_move_id, ref exp_store_id, ref allowed)) = self.move_target_guard {
                crate::move_gate::check_unlocked(
                    &mem_ctx,
                    crate::move_gate::GatePurpose::MoveTarget {
                        expected_move_id: exp_move_id,
                        expected_store_id: exp_store_id,
                        allowed_states: allowed,
                        for_write: false,
                    },
                )?;
            } else if !self.allow_unswitched_target {
                let binding = crate::move_state::SpaceBinding::Bound {
                    move_id: self.move_id.clone(),
                    store_db_id: Some(self.store_id.clone()),
                    memory_db_id: self.memory_store_id.clone(),
                };
                crate::move_gate::check_unlocked(
                    &mem_ctx,
                    crate::move_gate::GatePurpose::Reader {
                        binding: Some(&binding),
                        doc_only: false,
                    },
                )?;
            } else {
                crate::move_gate::check_unlocked(
                    &mem_ctx,
                    crate::move_gate::GatePurpose::ImportVerify,
                )?;
            }
            let live_mem_sid = read_store_id(&live_mem).map_err(StoreError::from)?;
            if live_mem_sid.as_deref() != Some(expected_mem_sid) {
                return Err(StoreError::Busy);
            }
        }
        Ok(())
    }
}

impl EmbeddedSpaceSnapshot {
    fn gate_unlocked_check(&self) -> Result<(), StoreError> {
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.lock_timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        if let Some((ref exp_move_id, ref exp_store_id, ref allowed)) = self.move_target_guard {
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::MoveTarget {
                    expected_move_id: exp_move_id,
                    expected_store_id: exp_store_id,
                    allowed_states: allowed,
                    for_write: false,
                },
            )?;
        } else if !self.allow_unswitched_target {
            let binding = crate::move_state::SpaceBinding::Bound {
                move_id: self.move_id.clone(),
                store_db_id: Some(self.store_id.clone()),
                memory_db_id: self.memory_store_id.clone(),
            };
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::Reader {
                    binding: Some(&binding),
                    doc_only: self.memory_store_id.is_none(),
                },
            )?;
        } else {
            crate::move_gate::check_unlocked(&ctx, crate::move_gate::GatePurpose::ImportVerify)?;
        }
        Ok(())
    }

    /// Stream every item when the caller ALREADY holds `move.lock` exclusively (used to verify
    /// post-import digests before releasing the import write exclusion).
    pub(crate) fn export_unlocked(
        &self,
        sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let _turn = crate::limit::enter(self.limit.as_ref(), self.lock_timeout)?;
        self.gate_unlocked_check()?;
        // Non-blocking lock prevents a re-entrant caller callback (e.g. calling `archive_digest()`
        // from inside an `export()` sink) from deadlocking on the same snapshot mutex.
        let guard = match self.handle.conns.try_lock() {
            Ok(guard) => guard,
            Err(std::sync::TryLockError::WouldBlock) => return Err(StoreError::Busy),
            Err(std::sync::TryLockError::Poisoned(_)) => {
                return Err(StoreError::Io("snapshot handle lock poisoned".to_owned()));
            }
        };
        let Some(conns) = guard.as_ref() else {
            self.gate_unlocked_check()?;
            return Err(StoreError::Retired { to: None });
        };
        export_documents(&conns.store_conn, sink)?;
        export_records(&conns.store_conn, sink)?;
        export_changes(&conns.store_conn, sink)?;
        export_graph(&conns.store_conn, sink)?;
        if let Some(mem_conn) = &conns.memory_conn {
            export_memory_items(mem_conn, sink)?;
            if let Some(sid) = &self.memory_store_id {
                export_memory_keys(mem_conn, sid, sink)?;
            }
            export_memory_changes(mem_conn, sink)?;
            export_memory_erasures(mem_conn, sink)?;
            export_memory_receipts(mem_conn, sink)?;
        }
        Ok(())
    }

    pub(crate) fn archive_digest_unlocked(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let mut hasher = ArchiveDigestHasher::new();
        self.export_unlocked(&mut |item| hasher.push(&item))?;
        Ok(hasher.finish())
    }

    pub(crate) fn content_digest_unlocked(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let mut hasher = ContentDigestHasher::new();
        let mut loaded_keys: Option<keys::Keys> = None;
        self.export_unlocked(&mut |item| {
            let plaintext_hash = match &item {
                ArchiveItem::Memory {
                    id,
                    version,
                    state: MemoryArchiveState::Live,
                    metadata,
                    sealed,
                    ..
                } => {
                    let sid = self.memory_store_id.as_deref().ok_or_else(|| {
                        StoreError::Corrupt(
                            "live memory exported without a memory store_id".to_owned(),
                        )
                    })?;
                    if loaded_keys.is_none() {
                        let loaded = self
                            .handle
                            .keys
                            .with(sid, |kc| keys::all(kc))
                            .map_err(StoreError::from)?;
                        loaded_keys = Some(loaded);
                    }
                    let all_keys = loaded_keys.as_ref().ok_or_else(|| {
                        StoreError::Corrupt("memory keys failed to load".to_owned())
                    })?;
                    let key = all_keys.require(id).map_err(StoreError::from)?;
                    let owner = metadata
                        .get("owner")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            StoreError::Corrupt(format!("memory `{id}` missing owner"))
                        })?;
                    let body_b64 = sealed.get("body").ok_or_else(|| {
                        StoreError::Corrupt(format!("memory `{id}` missing sealed.body"))
                    })?;
                    let body_blob = base64url_decode(body_b64)?;
                    let body_plain = Seal {
                        space: &self.space,
                        id,
                        owner,
                        part: Part::Body,
                    }
                    .open(key, &body_blob)?;
                    let body_val: Value = serde_json::from_slice(&body_plain)
                        .map_err(|_| StoreError::SealInvalid { id: id.clone() })?;
                    let version_val: Value = match sealed.get("version") {
                        Some(b64) => {
                            let blob = base64url_decode(b64)?;
                            let plain = Seal {
                                space: &self.space,
                                id,
                                owner,
                                part: Part::Version(*version),
                            }
                            .open(key, &blob)?;
                            serde_json::from_slice(&plain)
                                .map_err(|_| StoreError::SealInvalid { id: id.clone() })?
                        }
                        None => Value::Null,
                    };
                    let canonical = canonical_json(&json!({
                        "body": body_val,
                        "version": version_val,
                    }));
                    Some(ContentHash::of(canonical.as_bytes()))
                }
                _ => None,
            };
            hasher.push(&item, plaintext_hash)
        })?;
        Ok(hasher.finish())
    }
}

impl SpaceSnapshot for EmbeddedSpaceSnapshot {
    fn heads(&self) -> ArchiveHeads {
        self.heads
    }

    fn store_id(&self) -> &str {
        &self.store_id
    }

    fn memory_store_id(&self) -> Option<&str> {
        self.memory_store_id.as_deref()
    }

    fn export(
        &self,
        sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        // Retire takes `move.lock` exclusively and writes `meta.move_retired` / `moved.json`
        // before destroying anything, so checking live SQLite retirement and store_id under shared
        // `move.lock` ensures a retained snapshot never streams after durable retirement (`#231`).
        // Note (`#240`): a live snapshot holds `handle.lock` shared while `export` takes
        // `move.lock` shared, whereas cross-process `retire` takes `move.lock` exclusive before
        // `handle.lock` exclusive; if both race simultaneously, both time out cleanly at
        // `lock_timeout_ms` with `StoreError::Busy` before `retire` writes any mark.
        let _move_lock = lock_space_shared(&self.space_dir, self.lock_timeout)?;
        let _turn = crate::limit::enter(self.limit.as_ref(), self.lock_timeout)?;
        self.verify_live_incarnation()?;
        self.export_unlocked(sink)
    }

    fn archive_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = lock_space_shared(&self.space_dir, self.lock_timeout)?;
        let _turn = crate::limit::enter(self.limit.as_ref(), self.lock_timeout)?;
        self.verify_live_incarnation()?;
        self.archive_digest_unlocked()
    }

    fn content_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = lock_space_shared(&self.space_dir, self.lock_timeout)?;
        let _turn = crate::limit::enter(self.limit.as_ref(), self.lock_timeout)?;
        self.verify_live_incarnation()?;
        self.content_digest_unlocked()
    }
}

fn open_readonly(path: &Path, timeout: Duration) -> Result<Connection, StoreError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    crate::busy::set_busy_timeout(&conn, timeout).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    Ok(conn)
}

/// Whether `store.sqlite3` inside `tx` holds zero documents, records, changes, nodes and edges.
/// Schema-version aware: tables added after version 1 (such as `record_kinds`) are queried only
/// when present so supported v1 stores can still be inspected read-only before migration.
pub(crate) fn is_store_tx_empty(conn: &Connection) -> Result<bool, Fail> {
    for table in ["documents", "records", "changes", "nodes", "edges"] {
        let count: i64 =
            conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
        if count > 0 {
            return Ok(false);
        }
    }
    let has_record_kinds: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'record_kinds')",
        [],
        |r| r.get(0),
    )?;
    if has_record_kinds {
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM record_kinds", [], |r| r.get(0))?;
        if count > 0 {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Whether `memory.sqlite3` at `path` holds zero records, versions, changes and tombstones
/// (for archive restore, which preserves pre-existing `erasure_log` rows).
pub(crate) fn is_memory_empty(path: &Path, options: StoreOptions) -> Result<bool, StoreError> {
    is_memory_empty_inner(path, options, false)
}

/// Like [`is_memory_empty`], also rejecting any non-empty `erasure_log` or `erasure_swept` table
/// (for move-target preparation, since `store-move` imports auxiliary erasure
/// outbox state).
pub(crate) fn is_memory_empty_for_move(
    path: &Path,
    options: StoreOptions,
) -> Result<bool, StoreError> {
    is_memory_empty_inner(path, options, true)
}

fn is_memory_empty_inner(
    path: &Path,
    options: StoreOptions,
    include_erasure_outbox: bool,
) -> Result<bool, StoreError> {
    if !path.is_file() {
        return Ok(true);
    }
    let conn = open_readonly(path, Duration::from_millis(options.lock_timeout_ms))?;
    let has_meta: bool = conn
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let user_version: u32 = conn
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if user_version > crate::memory::schema::MEMORY_SCHEMA_VERSION {
        return Err(StoreError::VersionUnsupported {
            found: user_version,
            supported: crate::memory::schema::MEMORY_SCHEMA_VERSION,
        });
    }
    if !has_meta {
        if user_version != 0 {
            return Err(StoreError::Corrupt(format!(
                "existing memory.sqlite3 has no meta table but user_version {user_version}"
            )));
        }
        return Ok(!checks::has_non_sqlite_objects(&conn)?);
    }
    if user_version == 0 {
        return Err(StoreError::Corrupt(
            "existing memory.sqlite3 has meta table but user_version 0".to_owned(),
        ));
    }
    for table in [
        "records",
        "versions",
        "changes",
        "tombstones",
        "capture_erasures",
        "idempotency",
    ] {
        let count: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if count > 0 {
            return Ok(false);
        }
    }
    let optional_tables: &[&str] = if include_erasure_outbox {
        &[
            "pending_wrapped_records",
            "pending_wrapped_versions",
            "erase_requests",
            "erase_dry_runs",
            "erasure_log",
            "erasure_swept",
        ]
    } else {
        &[
            "pending_wrapped_records",
            "pending_wrapped_versions",
            "erase_requests",
            "erase_dry_runs",
        ]
    };
    for table in optional_tables {
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                [table],
                |r| r.get(0),
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if exists {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            if count > 0 {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn enum_to_text<T: serde::Serialize>(value: &T) -> Result<String, StoreError> {
    match serde_json::to_value(value) {
        Ok(Value::String(text)) => Ok(text),
        _ => Err(StoreError::Corrupt(
            "enum did not serialize to string".to_owned(),
        )),
    }
}

/// Check whether both `store.sqlite3` and `memory.sqlite3` under `space_dir` are empty (or
/// absent) without creating or provisioning either file. Any interrupted multi-DB import
/// (`meta.import_in_progress`) is cleaned up through the authenticated recovery path first, and
/// both databases are gated through `move_gate` (`GatePurpose::Open`) under one shared lock.
///
/// # Errors
/// [`StoreError::Retired`], [`StoreError::Unavailable`], [`StoreError::Busy`],
/// [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn is_space_empty_readonly(
    space_dir: &Path,
    options: StoreOptions,
) -> Result<bool, StoreError> {
    let space = space_dir
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| umbel_store::is_slug(s))
        .unwrap_or("space");
    is_space_empty_readonly_with(space_dir, space, options, None, None)
}

/// Like [`is_space_empty_readonly`], additionally threading `space`, `limit`, and `verifier`.
///
/// # Errors
/// As [`is_space_empty_readonly`].
pub fn is_space_empty_readonly_with(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    limit: Option<&crate::ConnectionLimit>,
    verifier: Option<&crate::MoveRecordVerifier>,
) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    if !space_dir.exists() {
        return Ok(true);
    }
    cleanup_interrupted_import(space_dir, space, options, limit, verifier)?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let mut attempt = 0_u8;
    loop {
        let had_lock = space_dir.join("move.lock").exists();
        // Canonical lock order: existing `move.lock` shared -> ConnectionLimit -> SQLite.
        let existing_lock = lock_existing_move_lock_shared(space_dir, timeout)?;
        let res = (|| -> Result<bool, StoreError> {
            let _turn = crate::limit::enter(limit, timeout)?;
            let ctx =
                crate::move_gate::GateContext::new(space_dir, space, timeout, limit, verifier);
            crate::move_gate::check_unlocked(&ctx, crate::move_gate::GatePurpose::Open)?;
            is_space_empty_unlocked(space_dir, options)
        })();
        if existing_lock.is_none()
            && !had_lock
            && space_dir.join("move.lock").exists()
            && attempt == 0
        {
            attempt += 1;
            continue;
        }
        return res;
    }
}

/// Check emptiness of `space_dir` for `store-restore` under `move.lock` + `ConnectionLimit`
/// without ever modifying or rolling forward a move target carrying `move.json` (D240).
///
/// # Errors
/// [`StoreError::Conflict`] with `current: Some("move.json")` if `move.json` is present;
/// [`StoreError::Frozen`] if the space is frozen; or as [`is_space_empty_readonly`].
pub fn is_space_empty_for_restore_with(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    limit: Option<&crate::ConnectionLimit>,
    verifier: Option<&crate::MoveRecordVerifier>,
) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    if !space_dir.exists() {
        return Ok(true);
    }
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let mut attempt = 0_u8;
    loop {
        let had_lock = space_dir.join("move.lock").exists();
        let existing_lock = lock_existing_move_lock_shared(space_dir, timeout)?;
        let step = (|| -> Result<Option<bool>, StoreError> {
            let _turn = crate::limit::enter(limit, timeout)?;
            if std::fs::symlink_metadata(space_dir.join(crate::move_state::MOVE_FILE)).is_ok() {
                return Err(StoreError::Conflict {
                    current: Some("move.json".to_owned()),
                });
            }
            let ctx =
                crate::move_gate::GateContext::new(space_dir, space, timeout, limit, verifier);
            match crate::move_gate::observe_unlocked(&ctx)? {
                crate::move_gate::MoveState::Active {
                    frozen: false,
                    move_id: None,
                    ..
                } => Ok(Some(is_space_empty_unlocked(space_dir, options)?)),
                crate::move_gate::MoveState::Active { frozen: true, .. }
                | crate::move_gate::MoveState::ImportInProgress { frozen: true, .. } => {
                    Err(StoreError::Frozen)
                }
                crate::move_gate::MoveState::ImportInProgress {
                    frozen: false,
                    move_id: None,
                    ..
                } if attempt == 0 => Ok(None),
                crate::move_gate::MoveState::ImportInProgress { move_id: None, .. } => {
                    Err(StoreError::Busy)
                }
                crate::move_gate::MoveState::Active {
                    move_id: Some(_), ..
                }
                | crate::move_gate::MoveState::ImportInProgress {
                    move_id: Some(_), ..
                }
                | crate::move_gate::MoveState::TargetPreSwitch { .. }
                | crate::move_gate::MoveState::Retired { .. } => Err(StoreError::Conflict {
                    current: Some("move.json".to_owned()),
                }),
            }
        })();
        drop(existing_lock);
        match step? {
            None => {
                // Crashed non-move archive import: take exclusive `move.lock`, re-verify
                // `move.json` is still absent, clean up the interrupted import, and re-probe.
                let _excl = crate::move_state::lock_space_exclusive(space_dir, timeout)?;
                let _turn = crate::limit::enter(limit, timeout)?;
                if std::fs::symlink_metadata(space_dir.join(crate::move_state::MOVE_FILE)).is_ok() {
                    return Err(StoreError::Conflict {
                        current: Some("move.json".to_owned()),
                    });
                }
                crate::archive::checks::cleanup_interrupted_import_locked(
                    space_dir, space, options, None, None, verifier,
                )?;
                attempt += 1;
                continue;
            }
            Some(empty) => {
                if !had_lock && space_dir.join("move.lock").exists() && attempt == 0 {
                    attempt += 1;
                    continue;
                }
                return Ok(empty);
            }
        }
    }
}

/// Check emptiness of `space_dir`'s SQLite document and memory stores while the caller already
/// holds `move.lock` (shared or exclusive) and a `ConnectionLimit` turn.
pub(crate) fn is_space_empty_unlocked(
    space_dir: &Path,
    options: StoreOptions,
) -> Result<bool, StoreError> {
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let store_dir = space_dir.join(STORE_DIR);
    let store_path = store_dir.join(DATABASE_FILE);
    if is_file_checked(&store_path)? {
        let conn = open_readonly(&store_path, timeout)?;
        let has_changes: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'changes')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if has_changes && !is_store_tx_empty(&conn).map_err(StoreError::from)? {
            return Ok(false);
        }
    }
    let mem_path = store_dir.join(MEMORY_FILE);
    Ok(!is_file_checked(&mem_path)? || is_memory_empty(&mem_path, options)?)
}

/// Path helper used by `admin.rs`.
pub(crate) fn space_store_path(space_dir: &Path) -> PathBuf {
    space_dir.join(STORE_DIR).join(DATABASE_FILE)
}
