//! [`EmbeddedSpaceAdmin`]: per-space [`umbel_store::StoreAdmin`] implementation for
//! `umbel-store-embedded` (phase 6 specification, sections 3.1, 6.1–6.3).

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use umbel_store::archive::{ArchiveItem, SpaceDigests};
use umbel_store::{
    BackendKind, CheckReport, DocumentStore, FreezeMark, GraphStore, IndexShow, KeyAdmin,
    MemoryChangeTrace, MemoryShow, MemoryStore, ReaderFilter, RetiredMark, STORE_TRAITS_VERSION,
    SearchIndex, SpaceCounts, SpaceShow, SpaceSnapshot, StoreAdmin, StoreError,
};

use crate::admin_check::{
    check_change_log_consistency, check_memory, finding_fail, finding_pass, finding_warn,
    not_a_finding,
};
use crate::archive::{
    EmbeddedSpaceSnapshot, import_items, import_items_with_keys, is_memory_empty_for_move,
    is_store_tx_empty, space_store_path,
};
use crate::error::Fail;
use crate::memory::keys::{self, KeyfileExport};
use crate::memory::points;
use crate::move_gate::{MoveWriteMode, commit_move_file_transition};
use crate::move_state::{
    MOVE_FILE_VERSION, MoveFile, MoveFileState, check_no_legacy_meta_keys,
    cleanup_orphan_move_temps, delete_meta_frozen, ensure_move_file_durable, lock_space_exclusive,
    lock_space_shared, read_db_meta_unlocked, read_frozen_file, read_move_file, read_store_id,
    remove_frozen_file, sync_dir, write_frozen_file, write_meta_frozen,
};
use crate::{
    DATABASE_FILE, KEYS_FILE, MEMORY_FILE, STORE_DIR, SqliteMemoryStore, SqliteStore, StoreOptions,
    TantivyIndex,
};

/// Embedded per-space administration handle implementing [`StoreAdmin`].
pub struct EmbeddedSpaceAdmin {
    space_dir: PathBuf,
    space: String,
    options: StoreOptions,
    sqlite: Arc<SqliteStore>,
    tantivy: Arc<TantivyIndex>,
    memory: Arc<SqliteMemoryStore>,
    move_record_verifier: Option<crate::MoveRecordVerifier>,
    hooks: crate::admin_hooks::AdminHooks,
}

impl EmbeddedSpaceAdmin {
    /// Create a space admin handle over one opened space's embedded stores.
    #[must_use]
    pub fn new(
        space_dir: PathBuf,
        space: String,
        options: StoreOptions,
        sqlite: Arc<SqliteStore>,
        tantivy: Arc<TantivyIndex>,
        memory: Arc<SqliteMemoryStore>,
    ) -> Self {
        Self {
            space_dir,
            space,
            options,
            sqlite,
            tantivy,
            memory,
            move_record_verifier: None,
            hooks: crate::admin_hooks::AdminHooks::default(),
        }
    }

    /// Finish interrupted erasures for a freeze, then run the freeze hook. One call, so moving the
    /// roll-forward ahead of `move.lock` moves the hook with it and `#4110`'s test sees the gap.
    /// The caller MUST hold `move.lock` exclusively.
    fn roll_forward_for_freeze(&self) -> Result<(), StoreError> {
        self.memory.finish_interrupted_move_locked()?;
        self.hooks.after_roll_forward();
        Ok(())
    }

    /// Run `hook` in every later freeze of this handle, between the roll-forward of interrupted
    /// erasures and the freeze mark (`#4110`). Compiled in only with the `testkit` feature.
    #[cfg(feature = "testkit")]
    pub fn set_freeze_hook(&self, hook: crate::admin_hooks::FreezeHook) {
        self.hooks.set_freeze(hook);
    }

    /// Answer `fault`'s error from each later check's read it names, past the check's gate
    /// (`#4110`). Compiled in only with the `testkit` feature.
    #[cfg(feature = "testkit")]
    pub fn set_check_fault(&self, fault: crate::admin_hooks::CheckFault) {
        self.hooks.set_check(fault);
    }

    /// Attach a cryptographic move-record verifier used by public snapshots (`#252`).
    #[must_use]
    pub fn with_move_record_verifier(mut self, verifier: crate::MoveRecordVerifier) -> Self {
        self.move_record_verifier = Some(verifier);
        self
    }

    /// Import archive items into an empty embedded space while atomically creating `memory.keys`
    /// from `provided_keys` (used by `store-restore` for cross-backend restores and external
    /// `--keys` files).
    ///
    /// # Errors
    /// Same as [`StoreAdmin::import`], plus [`StoreError::Conflict`] if `memory.keys` already
    /// exists beside the target space.
    pub fn import_with_memory_keys(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
        provided_keys: Option<&KeyfileExport>,
    ) -> Result<(), StoreError> {
        import_items_with_keys(
            &self.space_dir,
            &self.space,
            self.options,
            &self.sqlite,
            &self.memory,
            items,
            provided_keys,
        )
    }

    /// Import archive items, verify any expected post-import digests over a WAL snapshot pinned
    /// BEFORE `meta.import_in_progress` is cleared (rolling back cleanly on mismatch), and return
    /// the post-import heads and computed digests.
    ///
    /// # Errors
    /// Same as [`Self::import_with_memory_keys`], plus [`StoreError::Invalid`] if an expected
    /// digest does not match (after rolling back the target space to empty).
    #[allow(clippy::too_many_arguments)]
    pub fn import_archive_verified(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
        provided_keys: Option<&KeyfileExport>,
        expected_memory_store_id: Option<&str>,
        expected_archive_digest: Option<&umbel_store::ContentHash>,
        expected_content_digest: Option<&umbel_store::ContentHash>,
        compute_archive_digest: bool,
        compute_content_digest: bool,
    ) -> Result<crate::archive::EmbeddedImportReport, StoreError> {
        crate::archive::import_archive_verified(
            &self.space_dir,
            &self.space,
            self.options,
            &self.sqlite,
            &self.memory,
            items,
            provided_keys,
            expected_memory_store_id,
            expected_archive_digest,
            expected_content_digest,
            compute_archive_digest,
            compute_content_digest,
            None,
        )
    }

    /// Like [`Self::import_archive_verified`], additionally asserting inside `store.sqlite3`'s
    /// `BEGIN IMMEDIATE` write transaction that `meta.store_id == expected_store_id` and
    /// `meta.move_record` names `expected_move_id` in state `"copying"`.
    ///
    /// # Errors
    /// Same as [`Self::import_archive_verified`], plus [`StoreError::Busy`] if the target store
    /// was aborted, retired, or re-prepared for another move before commit.
    #[allow(clippy::too_many_arguments)]
    pub fn import_archive_for_move(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
        provided_keys: Option<&KeyfileExport>,
        expected_memory_store_id: Option<&str>,
        expected_archive_digest: Option<&umbel_store::ContentHash>,
        expected_content_digest: Option<&umbel_store::ContentHash>,
        compute_archive_digest: bool,
        compute_content_digest: bool,
        expected_move_id: &str,
        expected_store_id: &str,
    ) -> Result<crate::archive::EmbeddedImportReport, StoreError> {
        crate::archive::import_archive_verified(
            &self.space_dir,
            &self.space,
            self.options,
            &self.sqlite,
            &self.memory,
            items,
            provided_keys,
            expected_memory_store_id,
            expected_archive_digest,
            expected_content_digest,
            compute_archive_digest,
            compute_content_digest,
            Some((expected_move_id, expected_store_id)),
        )
    }

    fn space_counts(&self, reader: &ReaderFilter) -> Result<SpaceCounts, StoreError> {
        let rows = self.sqlite.counts(reader)?;
        let chunks = self.tantivy.count_readable(reader)?;
        Ok(SpaceCounts {
            documents: rows.documents,
            records: rows.records,
            changes: rows.changes,
            chunks,
            nodes: rows.nodes,
            edges: rows.edges,
        })
    }

    fn memory_show(&self) -> Result<MemoryShow, StoreError> {
        let file_len = |p: &Path| std::fs::metadata(p).map_or(0, |m| m.len());
        let db = self.memory.database_path();
        let wal = PathBuf::from(format!("{}-wal", db.display()));
        let keys_path = self.memory.keys_path();
        match self.memory.info() {
            Ok(info) => Ok(MemoryShow {
                provisioned: true,
                head: self.memory.head()?,
                schema_version: Some(info.schema_version),
                database_bytes: info.database_bytes,
                wal_bytes: info.wal_bytes,
                keys_bytes: file_len(&keys_path),
                key_status: self.memory.key_status().ok(),
            }),
            Err(StoreError::NotProvisioned) => Ok(MemoryShow {
                provisioned: false,
                head: 0,
                schema_version: None,
                database_bytes: 0,
                wal_bytes: 0,
                keys_bytes: 0,
                key_status: None,
            }),
            Err(StoreError::KeysMissing | StoreError::KeysMismatch) => Ok(MemoryShow {
                provisioned: true,
                head: self.memory.head()?,
                schema_version: None,
                database_bytes: file_len(&db),
                wal_bytes: file_len(&wal),
                keys_bytes: file_len(&keys_path),
                key_status: self.memory.key_status().ok(),
            }),
            Err(other) => Err(other),
        }
    }
    /// Move-verification health check bound to `(expected_move_id, expected_store_id,
    /// allowed_states)` and authenticated via `move_record_verifier` (`#276`).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] if no verifier is attached; [`StoreError::Corrupt`] on bad MAC;
    /// [`StoreError::Busy`] or [`StoreError::Retired`] if the target left `allowed_states`.
    pub fn check_for_move(
        &self,
        expected_move_id: &str,
        expected_store_id: &str,
        allowed_states: &[&str],
    ) -> Result<CheckReport, StoreError> {
        umbel_store::blocking::check()?;
        let allowed = crate::move_gate::MoveRecordState::parse_slice(allowed_states)?;
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);
        {
            let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, timeout)?;
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                timeout,
                self.sqlite.pool().limit(),
                self.move_record_verifier.as_ref(),
            );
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
        let report = self.check_inner()?;
        {
            let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, timeout)?;
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                timeout,
                self.sqlite.pool().limit(),
                self.move_record_verifier.as_ref(),
            );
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
        Ok(report)
    }

    fn verify_ordinary_check_readable(&self) -> Result<(), StoreError> {
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, timeout)?;
        let binding = crate::move_state::SpaceBinding::Bound {
            move_id: self.sqlite.pool().bound_move_id().map(str::to_owned),
            store_db_id: self.sqlite.pool().bound_store_id().map(str::to_owned),
            memory_db_id: None,
        };
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            timeout,
            self.sqlite.pool().limit(),
            self.move_record_verifier.as_ref(),
        );
        crate::move_gate::check_unlocked(
            &ctx,
            crate::move_gate::GatePurpose::Reader {
                binding: Some(&binding),
                doc_only: true,
            },
        )?;
        Ok(())
    }

    fn gate_with_shared_lock(
        &self,
        purpose: crate::move_gate::GatePurpose<'_>,
    ) -> Result<(), StoreError> {
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);
        let _move_lock = lock_space_shared(&self.space_dir, timeout)?;
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            timeout,
            self.sqlite.pool().limit(),
            self.move_record_verifier.as_ref(),
        );
        crate::move_gate::check_unlocked(&ctx, purpose)?;
        Ok(())
    }

    fn check_inner(&self) -> Result<CheckReport, StoreError> {
        self.gate_with_shared_lock(crate::move_gate::GatePurpose::AdminRead)?;
        let mut findings = Vec::new();

        // 1. SQLite integrity + dense revisions + change log agreement.
        let hooks = &self.hooks;
        match hooks.check_read("integrity", || self.sqlite.integrity_check_for_admin()) {
            Ok(issues) if issues.is_empty() => match hooks
                .check_read("change-log", || check_change_log_consistency(&self.sqlite))
            {
                Ok(None) => findings.push(finding_pass(
                    "store.sqlite",
                    "SQLite's integrity check passed",
                )),
                Ok(Some(problem)) => findings.push(finding_fail(
                    "store.sqlite",
                    problem,
                    "Restore the store from a store-backup.",
                )),
                Err(error) if not_a_finding(&error) => return Err(error),
                Err(error) => findings.push(finding_fail(
                    "store.sqlite",
                    format!("SQLite's change log check failed: {error}"),
                    "Restore the store from a store-backup.",
                )),
            },
            Ok(issues) => findings.push(finding_fail(
                "store.sqlite",
                format!("SQLite reports: {}", issues.join("; ")),
                "Restore the store from a store-backup.",
            )),
            Err(error) if not_a_finding(&error) => return Err(error),
            Err(error) => findings.push(finding_fail(
                "store.sqlite",
                format!("SQLite's integrity check could not run: {error}"),
                "Restore the store from a store-backup.",
            )),
        }

        // 2. Tantivy index checksums.
        match hooks.check_read("index", || self.tantivy.check_for_admin()) {
            Ok(check) if check.damaged.is_empty() => findings.push(finding_pass(
                "store.index",
                "every index segment's checksum is valid",
            )),
            Ok(check) => findings.push(finding_fail(
                "store.index",
                format!(
                    "the index files {} fail their checksum",
                    check.damaged.join(", ")
                ),
                "The index is derived data: run knowledge-index rebuild=true.",
            )),
            Err(error) if not_a_finding(&error) => return Err(error),
            Err(error) => findings.push(finding_fail(
                "store.index",
                format!("the index cannot be checked: {error}"),
                "The index is derived data: run knowledge-index rebuild=true.",
            )),
        }

        // 3. Access tables.
        match hooks.check_read("access", || self.sqlite.access_problems_for_admin()) {
            Ok(problems) if problems.is_empty() => findings.push(finding_pass(
                "store.access",
                "every document, record and change has an access token",
            )),
            Ok(problems) => findings.push(finding_fail(
                "store.access",
                format!("rows without an access token: {}", problems.join(", ")),
                "Restore the store from a store-backup.",
            )),
            Err(error) if not_a_finding(&error) => return Err(error),
            Err(error) => findings.push(finding_fail(
                "store.access",
                format!("the access tables cannot be read: {error}"),
                "Restore the store from a store-backup.",
            )),
        }

        // 4. Applied revisions vs head.
        let revisions = (
            hooks.check_read("head", || self.sqlite.head_for_admin()),
            hooks.check_read("index-applied", || self.tantivy.applied_for_admin()),
            hooks.check_read("graph-applied", || self.sqlite.graph_applied_for_admin()),
        );
        for result in [&revisions.0, &revisions.1, &revisions.2] {
            if let Err(error) = result
                && not_a_finding(error)
            {
                return Err(error.clone());
            }
        }
        match revisions {
            (Ok(head), Ok(index), Ok(graph)) if index > head || graph > head => {
                findings.push(finding_fail(
                    "store.revisions",
                    format!(
                        "the index ({index}) or the graph ({graph}) is ahead of the head ({head})"
                    ),
                    "Run knowledge-index rebuild=true; if it persists, restore from a store-backup.",
                ));
            }
            (Ok(head), Ok(index), Ok(graph)) if index < head || graph < head => {
                findings.push(finding_warn(
                    "store.revisions",
                    format!(
                        "the index ({index}) or the graph ({graph}) is behind the head ({head})"
                    ),
                    "Run knowledge-index (or knowledge-refresh) to catch up.",
                ));
            }
            (Ok(head), Ok(_), Ok(_)) => findings.push(finding_pass(
                "store.revisions",
                format!("the index and the graph reflect the head ({head})"),
            )),
            _ => findings.push(finding_fail(
                "store.revisions",
                "the head or an applied revision cannot be read",
                "Run knowledge-index rebuild=true.",
            )),
        }

        // 5. Best-effort WAL checkpoint on document store.
        if let Err(error) = self.sqlite.checkpoint_for_admin() {
            findings.push(finding_warn(
                "store.checkpoint",
                format!("the checkpoint failed: {error}"),
                "Retry store-check later.",
            ));
        }

        // 6. Memory store checks (a transient error is returned, not turned into a false
        // corruption finding).
        findings.extend(check_memory(&self.memory, &self.hooks)?);

        Ok(CheckReport { findings })
    }
}

impl StoreAdmin for EmbeddedSpaceAdmin {
    fn show(&self, reader: &ReaderFilter, include_totals: bool) -> Result<SpaceShow, StoreError> {
        umbel_store::blocking::check()?;
        let binding = crate::move_state::SpaceBinding::Bound {
            move_id: self.sqlite.pool().bound_move_id().map(str::to_owned),
            store_db_id: self.sqlite.pool().bound_store_id().map(str::to_owned),
            memory_db_id: None,
        };
        self.gate_with_shared_lock(crate::move_gate::GatePurpose::Reader {
            binding: Some(&binding),
            doc_only: true,
        })?;
        let info = self.sqlite.info()?;
        let store_id = self.sqlite.store_id()?;
        let head = self.sqlite.head()?;
        let graph_applied = self.sqlite.applied()?;
        let index_info = self.tantivy.info()?;
        let index_applied = self.tantivy.applied()?;
        let counts = self.space_counts(reader)?;
        let totals = if include_totals {
            Some(self.space_counts(&ReaderFilter::derivation())?)
        } else {
            None
        };
        let memory = self.memory_show()?;
        let frozen = read_frozen_file(&self.space_dir)?;
        Ok(SpaceShow {
            space: self.space.clone(),
            backend: BackendKind::Embedded,
            store_id,
            store_version: STORE_TRAITS_VERSION,
            schema_version: info.schema_version,
            head,
            graph_applied,
            index: IndexShow {
                applied: index_applied,
                schema: index_info.schema_version,
                segments: index_info.segments,
                chunks: index_info.chunks,
                bytes: index_info.bytes,
            },
            database_bytes: info.database_bytes,
            wal_bytes: info.wal_bytes,
            counts,
            totals,
            memory,
            epochs: None,
            frozen,
            retired: None,
            id_cache_size: None,
        })
    }

    fn check(&self) -> Result<CheckReport, StoreError> {
        umbel_store::blocking::check()?;
        self.verify_ordinary_check_readable()?;
        let report = self.check_inner()?;
        self.verify_ordinary_check_readable()?;
        Ok(report)
    }

    fn digest(&self) -> Result<SpaceDigests, StoreError> {
        self.snapshot()?.digests()
    }

    fn snapshot(&self) -> Result<Box<dyn SpaceSnapshot>, StoreError> {
        Ok(Box::new(EmbeddedSpaceSnapshot::open_bound(
            &self.space_dir,
            &self.space,
            self.options,
            self.sqlite.pool().bound_move_id(),
            self.sqlite.pool().bound_store_id(),
            self.sqlite.pool().limit().cloned(),
            self.move_record_verifier.clone(),
        )?))
    }

    fn freeze(&self, mark: FreezeMark) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        validate_freeze_mark(&mark)?;
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);
        let _move_lock = lock_space_exclusive(&self.space_dir, timeout)?;
        // Canonical lock order: move.lock -> ConnectionLimit -> SQLite.
        let _turn = crate::limit::enter(self.sqlite.pool().limit(), timeout)?;
        // Under the exclusive lock, so no writer can interrupt another erasure between this
        // roll-forward and the freeze mark (`#3935`).
        self.roll_forward_for_freeze()?;
        let space_dir = self.space_dir.clone();
        let store_path = space_store_path(&space_dir);
        let mem_path = space_dir.join(STORE_DIR).join(MEMORY_FILE);
        let expected_store_id = self.sqlite.pool().bound_store_id();
        let binding = crate::move_state::SpaceBinding::Bound {
            move_id: self.sqlite.pool().bound_move_id().map(str::to_owned),
            store_db_id: expected_store_id.map(str::to_owned),
            memory_db_id: None,
        };
        if !is_file_checked(&store_path)? {
            let gate_ctx = crate::move_gate::GateContext::new(
                &space_dir,
                &self.space,
                timeout,
                self.sqlite.pool().limit(),
                self.move_record_verifier.as_ref(),
            );
            crate::move_gate::check_unlocked(
                &gate_ctx,
                crate::move_gate::GatePurpose::Writer {
                    binding: Some(&binding),
                    allow_import_in_progress: false,
                    doc_only: true,
                },
            )?;
            return Err(StoreError::Busy);
        }
        // Open the CURRENT on-disk `store.sqlite3` by path under `move.lock` (never an old
        // pooled FD that could still reference an unlinked inode after retire + re-prepare) and
        // verify `meta.store_id == bound_store_id` (`#220`).
        let mut conn =
            crate::connection::connect(&store_path, timeout).map_err(StoreError::from)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let gate_ctx = crate::move_gate::GateContext::new(
            &space_dir,
            &self.space,
            timeout,
            self.sqlite.pool().limit(),
            self.move_record_verifier.as_ref(),
        )
        .with_store_conn(&tx);
        crate::move_gate::check_unlocked(
            &gate_ctx,
            crate::move_gate::GatePurpose::Writer {
                binding: Some(&binding),
                allow_import_in_progress: false,
                doc_only: true,
            },
        )?;
        write_meta_frozen(&tx, &mark).map_err(StoreError::from)?;
        let mut memory_marked = false;
        if is_file_checked(&mem_path)? {
            set_memory_frozen(&mem_path, timeout, Some(&mark)).map_err(StoreError::from)?;
            memory_marked = true;
        }
        let finish = write_frozen_file(&space_dir, &mark)
            .map_err(Fail::Store)
            .and_then(|()| tx.commit().map_err(Fail::from));
        if let Err(error) = finish {
            let _ = remove_frozen_file(&space_dir);
            if memory_marked {
                let _ = set_memory_frozen(&mem_path, timeout, None);
            }
            return Err(StoreError::from(error));
        }
        Ok(())
    }

    fn thaw(&self) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);
        let _move_lock = lock_space_exclusive(&self.space_dir, timeout)?;
        // Canonical lock order: move.lock -> ConnectionLimit -> SQLite.
        let _turn = crate::limit::enter(self.sqlite.pool().limit(), timeout)?;
        let space_dir = self.space_dir.clone();
        let store_path = space_store_path(&space_dir);
        let mem_path = space_dir.join(STORE_DIR).join(MEMORY_FILE);
        let expected_store_id = self.sqlite.pool().bound_store_id();
        let binding = crate::move_state::SpaceBinding::Bound {
            move_id: self.sqlite.pool().bound_move_id().map(str::to_owned),
            store_db_id: expected_store_id.map(str::to_owned),
            memory_db_id: None,
        };
        if !is_file_checked(&store_path)? {
            let gate_ctx = crate::move_gate::GateContext::new(
                &space_dir,
                &self.space,
                timeout,
                self.sqlite.pool().limit(),
                self.move_record_verifier.as_ref(),
            );
            crate::move_gate::check_unlocked(
                &gate_ctx,
                crate::move_gate::GatePurpose::Reader {
                    binding: Some(&binding),
                    doc_only: true,
                },
            )?;
            return Err(StoreError::Busy);
        }
        let mut conn =
            crate::connection::connect(&store_path, timeout).map_err(StoreError::from)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let gate_ctx = crate::move_gate::GateContext::new(
            &space_dir,
            &self.space,
            timeout,
            self.sqlite.pool().limit(),
            self.move_record_verifier.as_ref(),
        )
        .with_store_conn(&tx);
        crate::move_gate::check_unlocked(
            &gate_ctx,
            crate::move_gate::GatePurpose::Reader {
                binding: Some(&binding),
                doc_only: true,
            },
        )?;
        delete_meta_frozen(&tx).map_err(StoreError::from)?;
        tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)))?;
        // Durable decision in store.sqlite3 is now committed; clear sibling marks (any failure or
        // crash here is healed by `sync_freeze_marker` on next open).
        if mem_path.is_file() {
            set_memory_frozen(&mem_path, timeout, None).map_err(StoreError::from)?;
        }
        remove_frozen_file(&space_dir)?;
        Ok(())
    }

    fn export(
        &self,
        sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        self.snapshot()?.export(sink)
    }

    fn import(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
    ) -> Result<(), StoreError> {
        import_items(
            &self.space_dir,
            &self.space,
            self.options,
            &self.sqlite,
            &self.memory,
            items,
        )
    }

    fn retire(&self, mark: RetiredMark) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        validate_retired_mark(&mark)?;
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);
        let _move_lock = lock_space_exclusive(&self.space_dir, timeout)?;
        // Canonical lock order: move.lock -> handle.lock -> ConnectionLimit -> SQLite.
        let space_dir = self.space_dir.clone();
        refuse_links(&space_dir)?;
        // A snapshot or index session of this process holds `handle.lock` shared, so the
        // exclusive lock cannot be taken until those are closed. They are closed only once
        // every check below has passed (`handle_lock_then_turn`), so a retire refused by one of
        // those checks leaves them open. A retire that then cannot take `handle.lock`, or its
        // turn, answers `Busy` with nothing published and with this process's snapshots and
        // index writer closed: retire releases them (a writer's staged batch is lost), and it
        // cannot learn whether another holder has the lock while its own handles share it.
        let pre_handle_lock = if crate::move_state::has_live_handle_locks(&space_dir) {
            None
        } else {
            Some(crate::move_state::lock_handle_exclusive(
                &space_dir, timeout,
            )?)
        };
        let turn = crate::limit::enter(self.sqlite.pool().limit(), timeout)?;
        let gate_ctx = crate::move_gate::GateContext::new(
            &space_dir,
            &self.space,
            timeout,
            self.sqlite.pool().limit(),
            self.move_record_verifier.as_ref(),
        );
        let observed = crate::move_gate::observe_unlocked(&gate_ctx)?;
        match observed {
            crate::move_gate::MoveState::Retired { mark: existing, .. } if existing.completed => {
                return Err(StoreError::Retired {
                    to: Some(existing.target_backend),
                });
            }
            crate::move_gate::MoveState::Retired { mark: existing, .. } => {
                if existing.move_id != mark.move_id {
                    return Err(StoreError::Retired {
                        to: Some(existing.target_backend),
                    });
                }
                let (handle_lock, _turn) = handle_lock_then_turn(
                    &space_dir,
                    self.sqlite.pool().limit(),
                    timeout,
                    pre_handle_lock,
                    turn,
                )?;
                self.sqlite.pool().close_idle();
                self.memory.reset_cached_locked()?;
                self.tantivy.close();
                let _ = retire_dir_resume_with_lock(
                    &space_dir,
                    &self.space,
                    self.options,
                    self.sqlite.pool().limit(),
                    self.move_record_verifier.as_ref(),
                    Some(handle_lock),
                )?;
                return Ok(());
            }
            _ => {}
        }

        let existing_mf = read_move_file(&space_dir)?;
        let expected_store_id = self.sqlite.pool().bound_store_id();
        let live_store_id =
            read_db_meta_unlocked(&space_dir, DATABASE_FILE, timeout, read_store_id)?.flatten();
        if let Some(expected) = expected_store_id
            && live_store_id.as_deref() != Some(expected)
        {
            return Err(StoreError::Busy);
        }
        let live_memory_store_id =
            read_db_meta_unlocked(&space_dir, MEMORY_FILE, timeout, read_store_id)?.flatten();

        // Enforce D240 transition and authentication rules BEFORE writing Step 1 (R7 #5 / Opus #1):
        // - Pre-switch `Copying`/`Verified` targets cannot be retired via standalone `StoreAdmin::retire`
        //   (no signed `aborted` record is available); return `Busy`.
        // - `Aborted` targets may only be retired under their own `move_id` with `aborted = true`
        //   and their authenticated signed `aborted` `moveRecord`.
        // - `Switched` targets cannot be retired under their own `move_id`; retiring them for a
        //   distinct `move_id` uses `StandaloneAdminRetire` (`aborted = false`, `move_record = None`).
        let (mode, aborted, preserved_move_record) = match existing_mf.as_ref() {
            None => (MoveWriteMode::StandaloneAdminRetire, false, None),
            Some(mf) if matches!(mf.state, MoveFileState::Copying | MoveFileState::Verified) => {
                return Err(StoreError::Busy);
            }
            Some(mf) if mf.state == MoveFileState::Aborted => {
                // What the transition gate refuses for an aborted target, checked here so that
                // such a retire is refused before any handle of this process is closed.
                if mf.move_id != mark.move_id || live_store_id != mf.store_id {
                    return Err(StoreError::Busy);
                }
                if self.move_record_verifier.is_none() {
                    return Err(StoreError::Unavailable { retryable: false });
                }
                if mf.move_record.is_none() {
                    return Err(StoreError::Corrupt(
                        "aborted retirement missing signed moveRecord".to_owned(),
                    ));
                }
                (MoveWriteMode::MoveProtocol, true, mf.move_record.clone())
            }
            Some(mf) if mf.state == MoveFileState::Switched => {
                if mf.move_id == mark.move_id {
                    return Err(StoreError::Busy);
                }
                (MoveWriteMode::StandaloneAdminRetire, false, None)
            }
            Some(_) => return Err(StoreError::Busy),
        };

        let retiring_file = MoveFile {
            version: MOVE_FILE_VERSION,
            state: MoveFileState::Retiring,
            move_id: mark.move_id,
            store_id: live_store_id,
            memory_store_id: live_memory_store_id,
            target_backend: Some(mark.target_backend),
            retired_at: Some(mark.retired_at),
            aborted,
            move_record: preserved_move_record,
        };
        // Check the record as the transition gate will, before any handle is closed: a retire
        // the gate would refuse for its record must leave this process's handles as they were.
        let _ = crate::move_gate::authenticate_retirement_move_file(
            &self.space,
            &retiring_file,
            self.move_record_verifier.as_ref(),
        )?;
        // Every check has passed: take `handle.lock` now if a handle of this process held it,
        // before `retiring` is published, so a retire that cannot take it publishes nothing.
        let (handle_lock, _turn) = handle_lock_then_turn(
            &space_dir,
            self.sqlite.pool().limit(),
            timeout,
            pre_handle_lock,
            turn,
        )?;

        // Step 1: validate transition table, authenticate MAC, and atomically publish `move.json`
        // with `state = "retiring"` through the single transition gate.
        commit_move_file_transition(
            &space_dir,
            &self.space,
            &retiring_file,
            mode,
            self.move_record_verifier.as_ref(),
            timeout,
        )?;
        points::crash("retire-mark");

        // Drop cached handles on this admin's stores before step 3 removes files.
        self.sqlite.pool().close_idle();
        self.memory.reset_cached_locked()?;
        self.tantivy.close();

        // Steps 2–4: destroy keys, remove data files, mark `retired`.
        finish_retire_steps(
            &space_dir,
            &self.space,
            &retiring_file,
            self.options,
            handle_lock,
            self.move_record_verifier.as_ref(),
        )
    }

    fn retire_resume(&self) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        retire_dir_resume(
            &self.space_dir,
            &self.space,
            self.options,
            self.sqlite.pool().limit(),
            self.move_record_verifier.as_ref(),
        )
    }

    fn keys(&self) -> Result<Box<dyn KeyAdmin>, StoreError> {
        umbel_store::blocking::check()?;
        Err(StoreError::Unsupported(
            "the embedded backend uses per-record key files, not rotating epochs".to_owned(),
        ))
    }

    fn memory_change_traces(
        &self,
        after: umbel_store::Rev,
        limit: u32,
    ) -> Result<Vec<MemoryChangeTrace>, StoreError> {
        umbel_store::blocking::check()?;
        Ok(self
            .memory
            .change_traces(after, limit)?
            .into_iter()
            .map(|(rev, trace_id, at)| MemoryChangeTrace { rev, trace_id, at })
            .collect())
    }
}

/// Roll an unfinished `retiring` or `aborted` `move.json` forward for `space_dir` (steps 2–4,
/// D240). Returns `true` if an unfinished retirement or abort was completed, `false` otherwise.
pub(crate) fn retire_dir_resume(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    limit: Option<&crate::ConnectionLimit>,
    verifier: Option<&crate::MoveRecordVerifier>,
) -> Result<bool, StoreError> {
    let _move_lock =
        lock_space_exclusive(space_dir, Duration::from_millis(options.lock_timeout_ms))?;
    retire_dir_resume_locked(space_dir, space, options, limit, verifier)
}

pub(crate) fn retire_dir_resume_locked(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    limit: Option<&crate::ConnectionLimit>,
    verifier: Option<&crate::MoveRecordVerifier>,
) -> Result<bool, StoreError> {
    retire_dir_resume_with_lock(space_dir, space, options, limit, verifier, None)
}

/// The exclusive `handle.lock` and a [`crate::ConnectionLimit`] turn for a retire, in the
/// canonical order `move.lock -> handle.lock -> ConnectionLimit -> SQLite` (#3958).
///
/// A caller that took `handle.lock` before its turn passes both through. One that could not,
/// because a snapshot or index session of this process held the lock shared, gives its turn back,
/// closes those handles and takes the lock before a new turn, so it never waits for `handle.lock`
/// while holding a turn. The caller holds `move.lock` exclusively throughout, so what it checked
/// under the first turn still holds under the second.
///
/// Turns nest on one thread (`limit.rs`), so giving this one back frees the limit only when the
/// caller is not itself inside a turn: a retire called from within one (a snapshot export's sink,
/// say) keeps the outer turn through the wait, as every call made under a turn does.
fn handle_lock_then_turn(
    space_dir: &Path,
    limit: Option<&crate::ConnectionLimit>,
    timeout: Duration,
    pre_handle_lock: Option<crate::move_state::SpaceHandleLock>,
    turn: Option<crate::limit::Turn>,
) -> Result<
    (
        crate::move_state::SpaceHandleLock,
        Option<crate::limit::Turn>,
    ),
    StoreError,
> {
    if let Some(lock) = pre_handle_lock {
        return Ok((lock, turn));
    }
    drop(turn);
    crate::move_state::close_space_handles(space_dir);
    let lock = crate::move_state::lock_handle_exclusive(space_dir, timeout)?;
    Ok((lock, crate::limit::enter(limit, timeout)?))
}

/// The exclusive `handle.lock` for rolling a retirement forward, taken before the caller's
/// [`crate::ConnectionLimit`] turn. The space is already marked for retirement and its record is
/// authenticated, so this process's own handles, which can no longer serve it, are closed first
/// if the lock is not yet held: before the surviving files' bindings are checked, since that
/// check reads SQLite and so comes after the lock.
fn resume_handle_lock(
    space_dir: &Path,
    timeout: Duration,
    pre_handle_lock: Option<crate::move_state::SpaceHandleLock>,
) -> Result<crate::move_state::SpaceHandleLock, StoreError> {
    if let Some(lock) = pre_handle_lock {
        return Ok(lock);
    }
    crate::move_state::close_space_handles(space_dir);
    crate::move_state::lock_handle_exclusive(space_dir, timeout)
}

pub(crate) fn retire_dir_resume_with_lock(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    limit: Option<&crate::ConnectionLimit>,
    verifier: Option<&crate::MoveRecordVerifier>,
    pre_handle_lock: Option<crate::move_state::SpaceHandleLock>,
) -> Result<bool, StoreError> {
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let Some(mf) = read_move_file(space_dir)? else {
        return Ok(false);
    };
    match mf.state {
        MoveFileState::Copying | MoveFileState::Verified | MoveFileState::Switched => Ok(false),
        MoveFileState::Retired => {
            // D240 post-rename observer durability barrier + completed retirement check.
            ensure_move_file_durable(space_dir)?;
            let _ = crate::move_gate::authenticate_retirement_move_file(space, &mf, verifier)?;
            let store_dir = space_dir.join(STORE_DIR);
            if symlink_exists_checked(&store_dir.join(DATABASE_FILE))?
                || symlink_exists_checked(&store_dir.join(MEMORY_FILE))?
                || symlink_exists_checked(&store_dir.join(KEYS_FILE))?
            {
                return Err(StoreError::Corrupt(
                    "completed move.json retirement has surviving store files".to_owned(),
                ));
            }
            Ok(false)
        }
        MoveFileState::Aborted => {
            // D240: roll `aborted` forward -> `retiring { aborted: true }` -> steps 2–4 -> `retired`.
            ensure_move_file_durable(space_dir)?;
            let _ = crate::move_gate::authenticate_target_move_file(space, &mf, verifier)?;
            refuse_links(space_dir)?;
            let handle_lock = resume_handle_lock(space_dir, timeout, pre_handle_lock)?;
            let _turn = crate::limit::enter(limit, timeout)?;
            verify_surviving_db_bindings(
                space_dir,
                mf.store_id.as_deref(),
                mf.memory_store_id.as_deref(),
                true,
                timeout,
            )?;
            let live_mem_id =
                read_db_meta_unlocked(space_dir, MEMORY_FILE, timeout, read_store_id)?.flatten();
            let raw = mf.move_record.as_deref().ok_or_else(|| {
                StoreError::Corrupt("aborted move.json missing signed moveRecord".to_owned())
            })?;
            let val: serde_json::Value = serde_json::from_str(raw)
                .map_err(|e| StoreError::Corrupt(format!("aborted moveRecord malformed: {e}")))?;
            let target_backend = val
                .get("from")
                .and_then(|f| f.get("backend"))
                .and_then(serde_json::Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("embedded")
                .to_owned();
            let retired_at = val
                .get("retiredAt")
                .and_then(serde_json::Value::as_str)
                .or_else(|| val.get("copiedAt").and_then(serde_json::Value::as_str))
                .or_else(|| val.get("frozenAt").and_then(serde_json::Value::as_str))
                .filter(|s| !s.is_empty())
                .unwrap_or("1970-01-01T00:00:00.000Z")
                .to_owned();
            let retiring = MoveFile {
                version: MOVE_FILE_VERSION,
                state: MoveFileState::Retiring,
                move_id: mf.move_id,
                store_id: mf.store_id,
                memory_store_id: mf.memory_store_id.or(live_mem_id),
                target_backend: Some(target_backend),
                retired_at: Some(retired_at),
                aborted: true,
                move_record: mf.move_record,
            };
            commit_move_file_transition(
                space_dir,
                space,
                &retiring,
                MoveWriteMode::MoveProtocol,
                verifier,
                timeout,
            )?;
            points::crash("retire-mark");
            finish_retire_steps(space_dir, space, &retiring, options, handle_lock, verifier)?;
            Ok(true)
        }
        MoveFileState::Retiring => {
            // D240 post-rename observer durability barrier before any destructive step.
            ensure_move_file_durable(space_dir)?;
            let _ = crate::move_gate::authenticate_retirement_move_file(space, &mf, verifier)?;
            refuse_links(space_dir)?;
            let handle_lock = resume_handle_lock(space_dir, timeout, pre_handle_lock)?;
            let _turn = crate::limit::enter(limit, timeout)?;
            verify_surviving_db_bindings(
                space_dir,
                mf.store_id.as_deref(),
                mf.memory_store_id.as_deref(),
                false,
                timeout,
            )?;
            finish_retire_steps(space_dir, space, &mf, options, handle_lock, verifier)?;
            Ok(true)
        }
    }
}

/// Verify that any surviving provisioned `store.sqlite3` or `memory.sqlite3` matches the
/// `storeId` / `memoryStoreId` recorded in `move.json` before roll-forward destroys keys or
/// unlinks files (D240). A disposable schema-less `memory.sqlite3` placeholder (`user_version == 0`
/// with zero user objects) has no `meta` table and is allowed to be removed.
fn verify_surviving_db_bindings(
    space_dir: &Path,
    expected_store_id: Option<&str>,
    expected_mem_id: Option<&str>,
    allow_unstamped_memory: bool,
    timeout: Duration,
) -> Result<(), StoreError> {
    let store_db = space_store_path(space_dir);
    if is_file_checked(&store_db)?
        && let Some(live_sid) =
            read_db_meta_unlocked(space_dir, DATABASE_FILE, timeout, read_store_id)?
    {
        match (expected_store_id, live_sid.as_deref()) {
            (Some(expected), Some(actual)) if expected == actual => {}
            (None, _) => {
                return Err(StoreError::Corrupt(
                    "move.json names a retirement without a storeId beside an intact store.sqlite3"
                        .to_owned(),
                ));
            }
            _ => {
                return Err(StoreError::Corrupt(
                    "move.json storeId disagrees with surviving store.sqlite3".to_owned(),
                ));
            }
        }
    }
    let mem_db = space_dir.join(STORE_DIR).join(MEMORY_FILE);
    if is_file_checked(&mem_db)? {
        match read_db_meta_unlocked(space_dir, MEMORY_FILE, timeout, read_store_id)? {
            Some(live_msid) => match (expected_mem_id, live_msid.as_deref()) {
                (Some(expected), Some(actual)) if expected == actual => {}
                (None, _) if allow_unstamped_memory => {}
                (None, _) => {
                    return Err(StoreError::Corrupt(
                        "move.json names a retirement without a memoryStoreId beside an intact memory.sqlite3"
                            .to_owned(),
                    ));
                }
                _ => {
                    return Err(StoreError::Corrupt(
                        "move.json memoryStoreId disagrees with surviving memory.sqlite3"
                            .to_owned(),
                    ));
                }
            },
            None => {
                // Schema-less `memory.sqlite3` without a `meta` table: allow cleanup only when
                // it is a disposable placeholder (`user_version == 0` and zero user objects).
                if !is_disposable_schemaless_db(&mem_db)? {
                    return Err(StoreError::Corrupt(
                        "surviving memory.sqlite3 lacks meta table but is not an empty placeholder"
                            .to_owned(),
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Whether `db_path` is a disposable schema-less SQLite placeholder (`user_version == 0` with zero
/// non-`sqlite_*` objects).
pub(crate) fn is_disposable_schemaless_db(db_path: &Path) -> Result<bool, StoreError> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let user_version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if user_version != 0 {
        return Ok(false);
    }
    let has_objects: bool = conn
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE name NOT GLOB 'sqlite_*')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    Ok(!has_objects)
}

/// Refuse to destroy or mark through a symbolic link: the store directory, the index directory,
/// the key file and both databases must be the space's own, so retire never deletes or rewrites outside it.
pub(crate) fn refuse_links(space_dir: &Path) -> Result<(), StoreError> {
    let store_dir = space_dir.join(STORE_DIR);
    for path in [
        store_dir.clone(),
        space_dir.join("index"),
        store_dir.join(KEYS_FILE),
        store_dir.join(DATABASE_FILE),
        store_dir.join(MEMORY_FILE),
    ] {
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(StoreError::Corrupt(format!(
                    "{} is a symbolic link; retire destroys only the space's own files",
                    path.display()
                )));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(StoreError::Io(format!("{}: {e}", path.display()))),
        }
    }
    Ok(())
}

/// Steps 2–4 of section 6.3 retirement (D240):
/// 2. Destroy all live keys in `memory.keys` under `synchronous=EXTRA`, `secure_delete=ON`.
/// 3. Delete all store-owned files under `store/` (including SQLite databases, WAL/SHM, keyfile,
///    and pre-migration copies), `index/`, `frozen.json`, and orphan `.move.json.*.tmp` files,
///    syncing directories durably. NEVER unlinks `move.lock` or `handle.lock`.
/// 4. Atomically rewrite `move.json` with `state = "retired"`.
///
/// The caller passes the exclusive `handle.lock` it took before its `ConnectionLimit` turn, so
/// these steps can never wait for that lock while holding a turn (#3958).
pub(crate) fn finish_retire_steps(
    space_dir: &Path,
    space: &str,
    retiring: &MoveFile,
    options: StoreOptions,
    _handle_lock: crate::move_state::SpaceHandleLock,
    verifier: Option<&crate::MoveRecordVerifier>,
) -> Result<(), StoreError> {
    let store_dir = space_dir.join(STORE_DIR);
    let keys_path = store_dir.join(KEYS_FILE);
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    refuse_links(space_dir)?;

    crate::move_state::close_space_handles(space_dir);

    // Step 2: destroy every live key in memory.keys (if present).
    if keys_path.is_file() {
        keys::destroy_all_live(&keys_path, timeout).map_err(StoreError::from)?;
    }
    points::crash("retire-keys");

    // Step 3: remove every store-owned file in `store/` and `index/`, leaving `move.json`,
    // `move.lock`, and `handle.lock` intact.
    remove_if_exists(&store_dir.join(DATABASE_FILE))?;
    remove_if_exists(&store_dir.join(MEMORY_FILE))?;
    if store_dir.is_dir() {
        sync_dir(&store_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
    }
    if store_dir.is_dir() {
        let entries = std::fs::read_dir(&store_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
        for entry in entries {
            let entry =
                entry.map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
            let path = entry.path();
            let is_dir = entry
                .file_type()
                .map_err(|e| StoreError::Io(format!("{}: {e}", path.display())))?
                .is_dir();
            if is_dir {
                std::fs::remove_dir_all(&path)
                    .map_err(|e| StoreError::Io(format!("{}: {e}", path.display())))?;
            } else {
                remove_if_exists(&path)?;
            }
        }
        std::fs::remove_dir(&store_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
    }
    let index_dir = space_dir.join("index");
    if index_dir.exists() {
        std::fs::remove_dir_all(&index_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", index_dir.display())))?;
    }
    remove_frozen_file(space_dir)?;
    cleanup_orphan_move_temps(space_dir);
    sync_dir(space_dir).map_err(|e| StoreError::Io(format!("{}: {e}", space_dir.display())))?;
    points::crash("retire-delete");

    // Step 4: atomically rewrite `move.json` with `state = "retired"` through the single
    // transition gate.
    let done = MoveFile {
        state: MoveFileState::Retired,
        ..retiring.clone()
    };
    let mode = if retiring.move_record.is_some() {
        MoveWriteMode::MoveProtocol
    } else {
        MoveWriteMode::StandaloneAdminRetire
    };
    commit_move_file_transition(space_dir, space, &done, mode, verifier, timeout)?;
    Ok(())
}

/// Check whether `path` is a regular file, propagating any metadata error other than `NotFound`
/// (such as `PermissionDenied` on an unreadable `store/` directory, `#222`).
pub(crate) fn is_file_checked(path: &Path) -> Result<bool, StoreError> {
    match std::fs::metadata(path) {
        Ok(meta) => Ok(meta.is_file()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(StoreError::Io(format!("{}: {e}", path.display()))),
    }
}

/// Check whether `path` exists (without following symlinks), propagating any metadata error other
/// than `NotFound` (`#222`).
pub(crate) fn symlink_exists_checked(path: &Path) -> Result<bool, StoreError> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(StoreError::Io(format!("{}: {e}", path.display()))),
    }
}

/// Whether `space_dir` has no stored data (no docs/records/changes/graph, no memory rows, and no
/// pre-existing `store/memory.keys` file). Propagates non-`NotFound` metadata errors (`#222`).
pub(crate) fn is_space_empty(space_dir: &Path) -> Result<bool, StoreError> {
    let store_dir = space_dir.join(STORE_DIR);
    let mem_path = store_dir.join(MEMORY_FILE);
    if is_file_checked(&mem_path)? && !is_memory_empty_for_move(&mem_path, StoreOptions::default())?
    {
        return Ok(false);
    }
    // Reject any pre-existing `store/memory.keys` (even when `memory.sqlite3` is absent): archive
    // import refuses to overwrite an existing key file, and `prepare` Step 0 must never damage an
    // initialized empty `memory.sqlite3` + `memory.keys` pair (D240).
    if symlink_exists_checked(&store_dir.join(KEYS_FILE))? {
        return Ok(false);
    }
    let db = store_dir.join(DATABASE_FILE);
    if is_file_checked(&db)? {
        let conn = Connection::open_with_flags(
            &db,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let has_meta: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if has_meta {
            check_no_legacy_meta_keys(&conn).map_err(StoreError::from)?;
            if !is_store_tx_empty(&conn).map_err(StoreError::from)? {
                return Ok(false);
            }
        }
    }
    crate::index::TantivyIndex::is_empty_unlocked(space_dir, StoreOptions::default())
}

pub(crate) fn set_memory_frozen(
    mem_path: &Path,
    timeout: Duration,
    mark: Option<&FreezeMark>,
) -> Result<(), Fail> {
    // Runs after `conn` closes: the sidecars this open created take the database's mark (#4070).
    let _sidecars = crate::memory::exclusion::SidecarsFollow::new(mem_path);
    let mut conn = crate::memory::pool::connect(mem_path, timeout)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let has_meta: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
        [],
        |r| r.get(0),
    )?;
    if has_meta {
        match mark {
            Some(m) => write_meta_frozen(&tx, m)?,
            None => delete_meta_frozen(&tx)?,
        }
    }
    tx.commit()?;
    Ok(())
}

fn remove_if_exists(path: &Path) -> Result<(), StoreError> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(StoreError::Io(format!("{}: {error}", path.display()))),
    }
}

fn validate_freeze_mark(mark: &FreezeMark) -> Result<(), StoreError> {
    if mark.move_id.is_empty() || mark.target_backend.is_empty() || mark.frozen_at.is_empty() {
        return Err(StoreError::invalid(
            "freeze mark requires non-empty moveId, targetBackend and frozenAt",
        ));
    }
    Ok(())
}

pub(crate) fn validate_retired_mark(mark: &RetiredMark) -> Result<(), StoreError> {
    if mark.move_id.is_empty() || mark.target_backend.is_empty() || mark.retired_at.is_empty() {
        return Err(StoreError::invalid(
            "retired mark requires non-empty moveId, targetBackend and retiredAt",
        ));
    }
    Ok(())
}
