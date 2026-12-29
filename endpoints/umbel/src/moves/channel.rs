//! In-process streaming copy and memory key rewrapping channel between source and target backends
//! during `store-move` (phase 6 specification, sections 4.9 and 6.3).
//!
//! - Exported items stream through a bounded in-process channel (`BOUNDED_CHANNEL_CAP`) directly
//!   into the target backend's move-bound streaming importer so copy memory does not grow with the
//!   entire space on either embedded or PostgreSQL.
//! - Target archive, graph, and lexical-index writes are bound to `(move_id, target_store_id,
//!   state == "copying")` so a delayed copier can never write into an aborted or replacement
//!   target store.
//! - Memory keys travel only inside process memory (in zeroizing buffers, without unzeroized stack
//!   copies) and never touch a temporary file, log line, or command output.
//! - Moving into PostgreSQL (from embedded OR from another PostgreSQL backend holding restored AD
//!   v1 records) re-seals every live AD v1 memory record to native PostgreSQL AD v2 while keeping
//!   `content_digest` bit-for-bit identical; moving into embedded re-seals live AD v2 records to
//!   D82 AD v1.
//! - Lexical index chunks are enumerated directly from the frozen source index independently of
//!   the current `documents` table, and an empty graph's `graph.applied()` revision is preserved
//!   across the move.

#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
use std::collections::BTreeMap;
#[cfg(feature = "store-postgres")]
use std::collections::HashMap;
#[cfg(feature = "store-postgres")]
use std::sync::Arc;
#[cfg(feature = "store-postgres")]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
use std::sync::mpsc::{self, RecvError};
#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
use std::time::Duration;

#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
use umbel_store::archive::base64url_encode;
#[cfg(feature = "store-postgres")]
use umbel_store::archive::{ArchiveHeads, ArchiveItem, ArchiveMemoryKey, MemoryArchiveState};
#[cfg(feature = "store-postgres")]
use umbel_store::{BackendKind, ContentHash, ReaderFilter, StoreError};
#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
use umbel_store_postgres::open_archived_memory_v2;
#[cfg(feature = "store-postgres")]
use umbel_store_postgres::{
    DataKey, DestroyedMemoryKey, Keyring, PgSpaceContext, apply_pg_graph_applied_for_move,
    import_pg_move_stream_channel, reseal_archived_memory_v1_to_v2, stream_pg_frozen_export,
    stream_pg_frozen_export_channel, unwrap_archive_memory_keys,
};

#[cfg(feature = "store-postgres")]
use crate::store::SpaceStores;
#[cfg(feature = "store-postgres")]
use crate::workspace::{EMBEDDED_BACKEND, SpaceId, Workspace};

/// Bounded in-process channel depth between snapshot export and archive import.
#[cfg(feature = "store-postgres")]
const BOUNDED_CHANNEL_CAP: usize = 64;

/// Outcome of copying one frozen space snapshot, its graph applied revision, and its lexical index
/// into a prepared target.
#[cfg(feature = "store-postgres")]
pub(crate) struct CopySummary {
    pub(crate) content_digest: ContentHash,
    pub(crate) heads: ArchiveHeads,
    pub(crate) items_copied: u64,
    pub(crate) index_copied_rev: u64,
    pub(crate) graph_copied_rev: u64,
    pub(crate) aux_state: umbel_store::archive::MoveAuxState,
}

/// Copy a frozen space from `source` (`source_backend`) to `target` (`target_backend`) through a
/// bounded in-process streaming archive + key-rewrapping channel, bind target archive/graph/index
/// writes to `(move_id, target_store_id, state == "copying")`, verify `content_digest` atomically
/// before the target commits, preserve `graph.applied()`, copy standalone `record_kinds` and
/// unexpired `memory_erase_requests` / dry runs, and copy committed lexical index chunks
/// independently of the current `documents` table while the source remains frozen.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn copy_space_between_backends(
    workspace: &Workspace,
    space: &SpaceId,
    move_id: &str,
    source_backend: &str,
    source_store_id: &str,
    target_backend: &str,
    target_store_id: &str,
    source: &SpaceStores,
    target: &SpaceStores,
    keyring: &Keyring,
    now_ms: i64,
) -> Result<CopySummary, StoreError> {
    let source_kind = backend_kind(source_backend);
    let target_kind = backend_kind(target_backend);
    let source_graph_applied = source.graph.applied()?;

    let (items_copied, content_digest, heads) = match (source_kind, target_kind) {
        (BackendKind::Embedded, BackendKind::Postgres) => {
            copy_embedded_to_pg(workspace, space, move_id, target_store_id, source, target)?
        }
        (BackendKind::Postgres, BackendKind::Embedded) => copy_pg_to_embedded(
            space,
            move_id,
            source_backend,
            source_store_id,
            target_store_id,
            source,
            target,
            keyring,
        )?,
        (BackendKind::Postgres, BackendKind::Postgres) => copy_pg_to_pg(
            space,
            move_id,
            source_backend,
            source_store_id,
            target_store_id,
            source,
            target,
            keyring,
        )?,
        (BackendKind::Embedded, BackendKind::Embedded) => {
            return Err(StoreError::invalid(
                "cannot move an embedded space to embedded",
            ));
        }
    };

    let graph_copied_rev = copy_graph_applied(
        workspace,
        space,
        move_id,
        target_backend,
        target_store_id,
        source_graph_applied,
        target,
    )?;
    let aux_state = copy_auxiliary_state(
        workspace,
        space,
        move_id,
        source_backend,
        target_backend,
        target_store_id,
        source,
        target,
        now_ms,
    )?;
    let index_copied_rev = copy_lexical_index(
        workspace,
        space,
        move_id,
        target_backend,
        target_store_id,
        source,
        target,
    )?;

    Ok(CopySummary {
        content_digest,
        heads,
        items_copied,
        index_copied_rev,
        graph_copied_rev,
        aux_state,
    })
}

/// Export standalone `record_kinds` declarations and unexpired `memory_erase_requests` / dry runs
/// from `backend_id` (used both during copy and during Phase B verification).
#[cfg(feature = "store-postgres")]
pub(crate) fn export_auxiliary_state(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] space: &SpaceId,
    backend_id: &str,
    stores: &SpaceStores,
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] move_target_guard: Option<
        (&str, &str),
    >,
    now_ms: i64,
) -> Result<umbel_store::archive::MoveAuxState, StoreError> {
    if backend_id == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let dir = workspace.layout().space_state_dir(space);
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let verifier = crate::store::embedded::build_move_record_verifier(
                workspace.config().clone(),
                workspace.root().to_path_buf(),
            );
            umbel_store_embedded::export_embedded_move_aux(
                &dir,
                space.as_str(),
                opts,
                now_ms,
                move_target_guard.map(|(mid, sid)| (mid, sid, &["copying", "verified"][..])),
                Some(workspace.connection_limit()),
                Some(&verifier),
            )
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = (stores, now_ms);
            Err(StoreError::invalid(
                "embedded store support is not enabled in this build",
            ))
        }
    } else {
        let pg_admin = stores.pg_admin.as_ref().ok_or_else(|| {
            StoreError::Io("PostgreSQL space is missing its admin handle".to_owned())
        })?;
        umbel_store_postgres::export_pg_move_aux(pg_admin.context(), now_ms)
    }
}

/// Export standalone `record_kinds` declarations and unexpired `memory_erase_requests` / dry runs
/// from `backend_id` without requiring pre-opened [`SpaceStores`] (used during switch verification
/// in [`super::reconcile`]).
#[cfg(feature = "store-postgres")]
pub(crate) fn export_backend_move_aux(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &crate::backends::postgres::PgBackendHub,
    space: &SpaceId,
    backend_id: &str,
    move_target_guard: Option<(&str, &str)>,
    now_ms: i64,
) -> Result<umbel_store::archive::MoveAuxState, super::errors::MoveError> {
    if backend_id == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let dir = workspace.layout().space_state_dir(space);
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let verifier = crate::store::embedded::build_move_record_verifier(
                workspace.config().clone(),
                workspace.root().to_path_buf(),
            );
            let guard =
                move_target_guard.map(|(mid, sid)| (mid, sid, &["copying", "verified"][..]));
            umbel_store_embedded::export_embedded_move_aux(
                &dir,
                space.as_str(),
                opts,
                now_ms,
                guard,
                Some(workspace.connection_limit()),
                Some(&verifier),
            )
            .map_err(super::ops::store_err_to_move_err)
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = (pg_hub, space, move_target_guard, now_ms);
            Err(super::errors::MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }))
        }
    } else {
        let stores = match move_target_guard {
            Some((mid, sid)) => pg_hub
                .open_space_on_backend_for_move_verify(space, backend_id, mid, sid)
                .map_err(|err| super::ops::map_backend_connect_err(backend_id, err))?,
            None => pg_hub
                .open_space_on_backend(space, backend_id, false)
                .map_err(|err| super::ops::map_backend_connect_err(backend_id, err))?,
        };
        let pg_admin = stores.pg_admin.as_ref().ok_or_else(|| {
            super::errors::MoveError::Store(StoreError::Io(
                "PostgreSQL space is missing its admin handle".to_owned(),
            ))
        })?;
        umbel_store_postgres::export_pg_move_aux(pg_admin.context(), now_ms)
            .map_err(|err| super::ops::map_backend_connect_err(backend_id, err))
    }
}

#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn copy_auxiliary_state(
    workspace: &Workspace,
    space: &SpaceId,
    move_id: &str,
    source_backend: &str,
    target_backend: &str,
    target_store_id: &str,
    source: &SpaceStores,
    target: &SpaceStores,
    now_ms: i64,
) -> Result<umbel_store::archive::MoveAuxState, StoreError> {
    let aux = export_auxiliary_state(workspace, space, source_backend, source, None, now_ms)?;
    if target_backend == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let dir = workspace.layout().space_state_dir(space);
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let verifier = crate::store::embedded::build_move_record_verifier(
                workspace.config().clone(),
                workspace.root().to_path_buf(),
            );
            umbel_store_embedded::import_embedded_move_aux_for_move(
                &dir,
                space.as_str(),
                opts,
                move_id,
                target_store_id,
                &aux,
                Some(workspace.connection_limit()),
                Some(&verifier),
            )?;
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = (move_id, target_store_id, target);
            return Err(StoreError::invalid(
                "embedded store support is not enabled in this build",
            ));
        }
    } else {
        let pg_admin = target.pg_admin.as_ref().ok_or_else(|| {
            StoreError::Io("target PostgreSQL space is missing its admin handle".to_owned())
        })?;
        umbel_store_postgres::import_pg_move_aux_for_move(
            pg_admin.context(),
            move_id,
            target_store_id,
            &aux,
        )?;
    }
    Ok(aux)
}

#[cfg(feature = "store-postgres")]
fn backend_kind(backend_id: &str) -> BackendKind {
    if backend_id == EMBEDDED_BACKEND {
        BackendKind::Embedded
    } else {
        BackendKind::Postgres
    }
}

#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
struct OwnedTransformIter<F> {
    rx: mpsc::Receiver<Result<ArchiveItem, StoreError>>,
    transform: F,
}

#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
impl<F> Iterator for OwnedTransformIter<F>
where
    F: FnMut(ArchiveItem) -> Result<ArchiveItem, StoreError>,
{
    type Item = Result<ArchiveItem, StoreError>;

    fn next(&mut self) -> Option<Self::Item> {
        match self.rx.recv() {
            Ok(Ok(item)) => Some((self.transform)(item)),
            Ok(Err(err)) => Some(Err(err)),
            Err(RecvError) => None,
        }
    }
}

#[cfg(feature = "store-postgres")]
struct PgFrozenKeysDigest {
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    has_memory: bool,
    wrapped_entries: Vec<(String, ArchiveMemoryKey)>,
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    destroyed_entries: Vec<(String, bool, i64)>,
    content_digest: ContentHash,
    heads: ArchiveHeads,
}

/// First lightweight streaming pass over a frozen PostgreSQL source collecting ONLY
/// `ArchiveMemoryKey` descriptors, destroyed-key tombstone markers (`#267`), `has_memory`,
/// `heads`, and the canonical `content_digest` (dropping all document/record/memory payloads
/// immediately).
#[cfg(feature = "store-postgres")]
fn collect_pg_frozen_keys_and_digest(
    src_ctx: &PgSpaceContext,
    move_id: &str,
    source_store_id: &str,
) -> Result<PgFrozenKeysDigest, StoreError> {
    let head = src_ctx.read_head_hint()?;
    let heads = ArchiveHeads {
        documents: head.doc_rev,
        memory: head.memory_rev,
    };
    let has_memory = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let wrapped = Arc::new(std::sync::Mutex::new(
        Vec::<(String, ArchiveMemoryKey)>::new(),
    ));
    let destroyed = Arc::new(std::sync::Mutex::new(Vec::<(String, bool, i64)>::new()));
    let has_mem_c = Arc::clone(&has_memory);
    let wrapped_c = Arc::clone(&wrapped);
    let destroyed_c = Arc::clone(&destroyed);

    let content_digest = stream_pg_frozen_export(src_ctx, move_id, source_store_id, move |item| {
        match item {
            ArchiveItem::Memory {
                id,
                state: MemoryArchiveState::Tombstone,
                metadata,
                ..
            } => {
                has_mem_c.store(true, Ordering::Relaxed);
                let forget = metadata
                    .get("tombstoneKind")
                    .and_then(serde_json::Value::as_str)
                    != Some("purge");
                let at = metadata
                    .get("erasedAt")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or(0);
                if let Ok(mut guard) = destroyed_c.lock() {
                    guard.push((id, forget, at));
                }
            }
            ArchiveItem::Memory { .. }
            | ArchiveItem::MemoryChange { .. }
            | ArchiveItem::MemoryErasure { .. }
            | ArchiveItem::MemoryReceipt { .. } => {
                has_mem_c.store(true, Ordering::Relaxed);
            }
            ArchiveItem::MemoryKey { id, key } => {
                has_mem_c.store(true, Ordering::Relaxed);
                match key {
                    ArchiveMemoryKey::Wrapped { .. } => {
                        if let Ok(mut guard) = wrapped_c.lock() {
                            guard.push((id, key));
                        }
                    }
                    ArchiveMemoryKey::Keyfile { .. } => {
                        return Err(StoreError::Corrupt(format!(
                            "source PostgreSQL space has unbound keyfile memory `{id}`; its key was never supplied, so it cannot be moved (forget the record, or restore the space from a backup with its keys)"
                        )));
                    }
                }
            }
            _ => {}
        }
        Ok(())
    })?;
    let wrapped_entries = wrapped
        .lock()
        .map_err(|_| StoreError::Io("wrapped key collector poisoned".to_owned()))?
        .drain(..)
        .collect();
    let destroyed_entries = destroyed
        .lock()
        .map_err(|_| StoreError::Io("destroyed key collector poisoned".to_owned()))?
        .drain(..)
        .collect();
    Ok(PgFrozenKeysDigest {
        has_memory: has_memory.load(Ordering::Relaxed),
        wrapped_entries,
        destroyed_entries,
        content_digest,
        heads,
    })
}

#[cfg(feature = "store-postgres")]
pub(super) fn move_content_digest(
    snapshot: &dyn umbel_store::SpaceSnapshot,
) -> Result<ContentHash, StoreError> {
    snapshot.content_digest()
}

#[cfg(feature = "store-postgres")]
fn copy_embedded_to_pg(
    workspace: &Workspace,
    space: &SpaceId,
    move_id: &str,
    target_store_id: &str,
    source: &SpaceStores,
    target: &SpaceStores,
) -> Result<(u64, ContentHash, ArchiveHeads), StoreError> {
    let pg_admin = target.pg_admin.as_ref().ok_or_else(|| {
        StoreError::Io("target PostgreSQL space is missing its admin handle".to_owned())
    })?;
    let snapshot = source.admin.snapshot()?;
    let source_digest = move_content_digest(snapshot.as_ref())?;
    let heads = snapshot.heads();

    #[cfg_attr(not(feature = "store-embedded"), allow(unused_mut))]
    let mut pg_keys: HashMap<String, DataKey> = HashMap::new();
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_mut))]
    let mut pg_destroyed: HashMap<String, DestroyedMemoryKey> = HashMap::new();

    #[cfg(feature = "store-embedded")]
    {
        let space_dir = workspace.layout().space_state_dir(space);
        let keys_path = space_dir
            .join("store")
            .join(umbel_store_embedded::KEYS_FILE);
        if keys_path.is_file() {
            let timeout = Duration::from_millis(workspace.config().store.lock_timeout_ms);
            let keyfile = umbel_store_embedded::read_keyfile_entries_with_limit(
                &space_dir,
                &keys_path,
                None,
                timeout,
                Some(workspace.connection_limit()),
            )?;
            // Pre-size once before inserting `DataKey`s so the map never rehashes and frees an
            // unzeroized intermediate table buffer.
            pg_keys.reserve(keyfile.entries.len());
            for (rec_id, entry) in keyfile.entries {
                match entry {
                    umbel_store_embedded::ExportedKeyEntry::Live(raw) => {
                        pg_keys.insert(rec_id, DataKey::from_slice(raw.as_bytes())?);
                    }
                    umbel_store_embedded::ExportedKeyEntry::Destroyed { kind, at, .. } => {
                        pg_destroyed.insert(
                            rec_id,
                            DestroyedMemoryKey {
                                forget: matches!(
                                    kind,
                                    umbel_store_embedded::DestroyedKeyKind::Forget
                                ),
                                at,
                            },
                        );
                    }
                }
            }
        }
    }
    #[cfg(not(feature = "store-embedded"))]
    let _ = workspace;

    let keys_arc = Arc::new(pg_keys);
    let space_owned = space.as_str().to_owned();
    let expected_digest = source_digest.clone();
    let (tx, rx) =
        tokio::sync::mpsc::channel::<Result<Option<ArchiveItem>, StoreError>>(BOUNDED_CHANNEL_CAP);
    let count = AtomicU64::new(0);

    let items_copied = std::thread::scope(|scope| {
        let count_ref = &count;
        let keys_for_transform = Arc::clone(&keys_arc);
        let producer = scope.spawn(move || {
            let export_res = snapshot.export(&mut |item| {
                count_ref.fetch_add(1, Ordering::Relaxed);
                let transformed =
                    reseal_v1_if_live_for_pg(&space_owned, item, &keys_for_transform)?;
                tx.blocking_send(Ok(Some(transformed)))
                    .map_err(|_| StoreError::Io("move copy consumer stopped early".to_owned()))
            });
            match export_res {
                Ok(()) => {
                    let _ = tx.blocking_send(Ok(None));
                }
                Err(err) => {
                    let _ = tx.blocking_send(Err(err));
                }
            }
            drop(tx);
        });

        let keys_for_import = Arc::clone(&keys_arc);
        let consume_res = import_pg_move_stream_channel(
            pg_admin.context(),
            move_id,
            target_store_id,
            rx,
            keys_for_import,
            pg_destroyed,
            Some(expected_digest),
        );
        let join_res = producer.join();
        let _report = consume_res?;
        if join_res.is_err() {
            return Err(StoreError::Io("move export thread panicked".to_owned()));
        }
        Ok(count.load(Ordering::Relaxed))
    })?;

    let pending = pg_admin.pending_memory_count()?;
    if pending > 0 {
        return Err(StoreError::Corrupt(format!(
            "move left {pending} unreadable memory records on target"
        )));
    }
    Ok((items_copied, source_digest, heads))
}

#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn copy_pg_to_embedded(
    space: &SpaceId,
    move_id: &str,
    source_backend: &str,
    source_store_id: &str,
    target_store_id: &str,
    source: &SpaceStores,
    target: &SpaceStores,
    keyring: &Keyring,
) -> Result<(u64, ContentHash, ArchiveHeads), StoreError> {
    #[cfg(not(feature = "store-embedded"))]
    {
        let _ = (
            space,
            move_id,
            source_backend,
            source_store_id,
            target_store_id,
            source,
            target,
            keyring,
        );
        Err(StoreError::Unavailable { retryable: false })
    }

    #[cfg(feature = "store-embedded")]
    {
        let src_pg = source.pg_admin.as_ref().ok_or_else(|| {
            StoreError::Io("source PostgreSQL space is missing its admin handle".to_owned())
        })?;
        let embedded_admin = target.embedded_admin.as_ref().ok_or_else(|| {
            StoreError::Io("target embedded space is missing its admin handle".to_owned())
        })?;

        let PgFrozenKeysDigest {
            has_memory,
            wrapped_entries,
            destroyed_entries,
            content_digest,
            heads,
        } = collect_pg_frozen_keys_and_digest(src_pg.context(), move_id, source_store_id)?;
        let unwrapped_keys = if wrapped_entries.is_empty() {
            HashMap::new()
        } else {
            let unwrapped = unwrap_archive_memory_keys(
                keyring,
                space.as_str(),
                Some(source_backend),
                true,
                &wrapped_entries,
            )?;
            if let Some(&epoch) = unwrapped.missing_epochs.first() {
                return Err(StoreError::EpochMissing { epoch });
            }
            unwrapped.keys
        };

        let new_store_id = if has_memory {
            Some(umbel_store_embedded::new_keyfile_store_id()?)
        } else {
            None
        };
        let mut embedded_entries: HashMap<String, umbel_store_embedded::ExportedKeyEntry> =
            HashMap::with_capacity(unwrapped_keys.len() + destroyed_entries.len());
        for (id, rk) in &unwrapped_keys {
            embedded_entries.insert(
                id.clone(),
                umbel_store_embedded::ExportedKeyEntry::Live(
                    umbel_store_embedded::RawRecordKey::from_ref(rk.as_bytes()),
                ),
            );
        }
        // Carry every PostgreSQL tombstone's destruction kind & timestamp into a settled
        // `memory.keys` marker so `key_status().destroyed` matches across PG -> embedded (`#267`).
        for (id, forget, at) in destroyed_entries {
            embedded_entries.entry(id).or_insert(
                umbel_store_embedded::ExportedKeyEntry::Destroyed {
                    kind: if forget {
                        umbel_store_embedded::DestroyedKeyKind::Forget
                    } else {
                        umbel_store_embedded::DestroyedKeyKind::Purge
                    },
                    at,
                    settled: true,
                },
            );
        }

        let keyfile_export = new_store_id
            .as_ref()
            .map(|sid| umbel_store_embedded::KeyfileExport {
                store_id: sid.clone(),
                entries: embedded_entries,
            });
        let space_str = space.as_str();
        let keys_ref = &unwrapped_keys;
        let sid_ref = new_store_id.as_deref();
        let src_ctx = src_pg.context().clone();
        let move_id_owned = move_id.to_owned();
        let src_sid_owned = source_store_id.to_owned();

        let (tx, rx) = mpsc::sync_channel::<Result<ArchiveItem, StoreError>>(BOUNDED_CHANNEL_CAP);
        let count = Arc::new(AtomicU64::new(0));
        let count_c = Arc::clone(&count);

        let items_copied = std::thread::scope(|scope| {
            let producer = scope.spawn(move || {
                let tx_send = tx.clone();
                let res = stream_pg_frozen_export(
                    &src_ctx,
                    &move_id_owned,
                    &src_sid_owned,
                    move |item| {
                        count_c.fetch_add(1, Ordering::Relaxed);
                        tx_send.send(Ok(item)).map_err(|_| {
                            StoreError::Io("move copy consumer stopped early".to_owned())
                        })
                    },
                );
                if let Err(err) = res {
                    let _ = tx.send(Err(err));
                }
                drop(tx);
            });

            let mut iter = OwnedTransformIter {
                rx,
                transform: |item| transform_item_for_embedded(space_str, item, keys_ref, sid_ref),
            };
            let consume_res = embedded_admin.import_archive_for_move(
                &mut iter,
                keyfile_export.as_ref(),
                sid_ref,
                None,
                Some(&content_digest),
                false,
                true,
                move_id,
                target_store_id,
            );
            drop(iter);
            let join_res = producer.join();
            let _report = consume_res?;
            if join_res.is_err() {
                return Err(StoreError::Io("move export thread panicked".to_owned()));
            }
            Ok(count.load(Ordering::Relaxed))
        })?;
        Ok((items_copied, content_digest, heads))
    }
}

#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn copy_pg_to_pg(
    space: &SpaceId,
    move_id: &str,
    source_backend: &str,
    source_store_id: &str,
    target_store_id: &str,
    source: &SpaceStores,
    target: &SpaceStores,
    keyring: &Keyring,
) -> Result<(u64, ContentHash, ArchiveHeads), StoreError> {
    let src_pg = source.pg_admin.as_ref().ok_or_else(|| {
        StoreError::Io("source PostgreSQL space is missing its admin handle".to_owned())
    })?;
    let pg_admin = target.pg_admin.as_ref().ok_or_else(|| {
        StoreError::Io("target PostgreSQL space is missing its admin handle".to_owned())
    })?;

    let PgFrozenKeysDigest {
        has_memory: _,
        wrapped_entries,
        destroyed_entries: _,
        content_digest,
        heads,
    } = collect_pg_frozen_keys_and_digest(src_pg.context(), move_id, source_store_id)?;

    // Unwrap every source record key under `source_backend`'s keyring epochs so the target
    // rewraps every key under its own `current_epoch` before source retirement destroys the
    // source backend's epoch keys, and reseals any live AD v1 records into native PostgreSQL AD v2
    // (section 4.9). `store-restore` reseals embedded records itself since D252, so only a space
    // restored before it, or written by a direct import, still holds them.
    let unwrapped_keys = if wrapped_entries.is_empty() {
        HashMap::new()
    } else {
        let unwrapped = unwrap_archive_memory_keys(
            keyring,
            space.as_str(),
            Some(source_backend),
            true,
            &wrapped_entries,
        )?;
        if let Some(&epoch) = unwrapped.missing_epochs.first() {
            return Err(StoreError::EpochMissing { epoch });
        }
        unwrapped.keys
    };

    let keys_arc = Arc::new(unwrapped_keys);
    let space_owned = space.as_str().to_owned();
    let expected_digest = content_digest.clone();
    let src_ctx = src_pg.context().clone();
    let move_id_owned = move_id.to_owned();
    let src_sid_owned = source_store_id.to_owned();

    let (tx, rx) =
        tokio::sync::mpsc::channel::<Result<Option<ArchiveItem>, StoreError>>(BOUNDED_CHANNEL_CAP);
    let count = Arc::new(AtomicU64::new(0));
    let count_c = Arc::clone(&count);

    let items_copied = std::thread::scope(|scope| {
        let keys_for_transform = Arc::clone(&keys_arc);
        let producer = scope.spawn(move || {
            let tx_send = tx.clone();
            let res = stream_pg_frozen_export_channel(
                &src_ctx,
                &move_id_owned,
                &src_sid_owned,
                tx_send,
                move |item| {
                    count_c.fetch_add(1, Ordering::Relaxed);
                    reseal_v1_if_live_for_pg(&space_owned, item, &keys_for_transform)
                },
            );
            if let Err(err) = res {
                let _ = tx.blocking_send(Err(err));
            }
            drop(tx);
        });

        let keys_for_import = Arc::clone(&keys_arc);
        let consume_res = import_pg_move_stream_channel(
            pg_admin.context(),
            move_id,
            target_store_id,
            rx,
            keys_for_import,
            HashMap::new(),
            Some(expected_digest),
        );
        let join_res = producer.join();
        let _report = consume_res?;
        if join_res.is_err() {
            return Err(StoreError::Io("move export thread panicked".to_owned()));
        }
        Ok(count.load(Ordering::Relaxed))
    })?;

    let pending = pg_admin.pending_memory_count()?;
    if pending > 0 {
        return Err(StoreError::Corrupt(format!(
            "move left {pending} unreadable memory records on target"
        )));
    }
    Ok((items_copied, content_digest, heads))
}

#[cfg(feature = "store-postgres")]
fn reseal_v1_if_live_for_pg(
    space: &str,
    item: ArchiveItem,
    keys: &HashMap<String, DataKey>,
) -> Result<ArchiveItem, StoreError> {
    match &item {
        ArchiveItem::Memory {
            id,
            state: MemoryArchiveState::Live,
            aad: 1,
            ..
        } => {
            let rk = keys
                .get(id)
                .ok_or_else(|| StoreError::KeyAbsent { id: id.clone() })?;
            reseal_archived_memory_v1_to_v2(space, item, rk)
        }
        _ => Ok(item),
    }
}

#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
fn transform_item_for_embedded(
    space: &str,
    item: ArchiveItem,
    unwrapped_keys: &HashMap<String, DataKey>,
    new_store_id: Option<&str>,
) -> Result<ArchiveItem, StoreError> {
    match item {
        ArchiveItem::Memory {
            id,
            version,
            state: MemoryArchiveState::Live,
            metadata,
            sealed,
            aad: 2,
            capture_erased,
        } => {
            let rk = unwrapped_keys
                .get(&id)
                .ok_or_else(|| StoreError::KeyAbsent { id: id.clone() })?;
            let opened_v2 = open_archived_memory_v2(space, &id, version, &metadata, &sealed, rk)?;
            let owner = metadata
                .get("owner")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| StoreError::Corrupt(format!("memory `{id}` missing owner")))?;
            let raw_key = umbel_store_embedded::RawRecordKey::from_ref(rk.as_bytes());
            let body_v1 = umbel_store_embedded::seal_memory_v1(
                space,
                &id,
                owner,
                None,
                &raw_key,
                &opened_v2.body_json,
            )?;
            let mut new_sealed = BTreeMap::new();
            new_sealed.insert("body".to_owned(), base64url_encode(&body_v1));
            if let Some(ver_json) = &opened_v2.version_json {
                let ver_v1 = umbel_store_embedded::seal_memory_v1(
                    space,
                    &id,
                    owner,
                    Some(version),
                    &raw_key,
                    ver_json,
                )?;
                new_sealed.insert("version".to_owned(), base64url_encode(&ver_v1));
            }
            Ok(ArchiveItem::Memory {
                id,
                version,
                state: MemoryArchiveState::Live,
                metadata,
                sealed: new_sealed,
                aad: 1,
                capture_erased,
            })
        }
        ArchiveItem::MemoryKey { id, .. } => {
            let sid = new_store_id
                .ok_or_else(|| StoreError::Corrupt("missing target keyfile storeId".into()))?;
            Ok(ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Keyfile {
                    store_id: sid.to_owned(),
                },
            })
        }
        other => Ok(other),
    }
}

/// Preserve the frozen source graph's `applied()` revision even when the graph has zero live
/// contributions (so `knowledge-describe`'s `graphApplied` does not reset to zero across a move),
/// bound atomically to `(move_id, target_store_id, state == "copying")`.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn copy_graph_applied(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] space: &SpaceId,
    move_id: &str,
    target_backend: &str,
    target_store_id: &str,
    source_graph_applied: u64,
    target: &SpaceStores,
) -> Result<u64, StoreError> {
    let read_target_applied = || -> Result<u64, StoreError> {
        if target_backend == EMBEDDED_BACKEND {
            #[cfg(feature = "store-embedded")]
            {
                let dir = workspace.layout().space_state_dir(space);
                let opts = umbel_store_embedded::StoreOptions {
                    lock_timeout_ms: workspace.config().store.lock_timeout_ms,
                };
                let verifier = crate::store::embedded::build_move_record_verifier(
                    workspace.config().clone(),
                    workspace.root().to_path_buf(),
                );
                umbel_store_embedded::read_embedded_graph_applied(
                    &dir,
                    space.as_str(),
                    opts,
                    Some((move_id, target_store_id, &["copying"][..])),
                    Some(workspace.connection_limit()),
                    Some(&verifier),
                )
            }
            #[cfg(not(feature = "store-embedded"))]
            {
                Err(StoreError::invalid(
                    "embedded store support is not enabled in this build",
                ))
            }
        } else {
            target.graph.applied()
        }
    };
    let target_applied = read_target_applied()?;
    if target_applied != source_graph_applied {
        if target_backend == EMBEDDED_BACKEND {
            #[cfg(feature = "store-embedded")]
            {
                let dir = workspace.layout().space_state_dir(space);
                let opts = umbel_store_embedded::StoreOptions {
                    lock_timeout_ms: workspace.config().store.lock_timeout_ms,
                };
                let verifier = crate::store::embedded::build_move_record_verifier(
                    workspace.config().clone(),
                    workspace.root().to_path_buf(),
                );
                umbel_store_embedded::set_embedded_graph_applied_for_move(
                    &dir,
                    space.as_str(),
                    opts,
                    move_id,
                    target_store_id,
                    source_graph_applied,
                    Some(workspace.connection_limit()),
                    Some(&verifier),
                )?;
            }
        } else {
            let pg_admin = target.pg_admin.as_ref().ok_or_else(|| {
                StoreError::Io("target PostgreSQL space is missing its admin handle".to_owned())
            })?;
            apply_pg_graph_applied_for_move(
                pg_admin.context(),
                move_id,
                target_store_id,
                source_graph_applied,
            )?;
        }
    }
    let after = read_target_applied()?;
    if after != source_graph_applied {
        return Err(StoreError::Corrupt(format!(
            "target graph applied revision {after} disagrees with frozen source {source_graph_applied}"
        )));
    }
    Ok(after)
}

/// Copy every committed lexical chunk from the frozen source index to the target index,
/// enumerating indexed document ids directly from the frozen index independently of the current
/// `documents` table so lagging indexes preserve chunks for documents deleted after `applied()`.
///
/// Both backends bind the commit atomically to `(move_id, target_store_id, state == "copying")`:
/// PostgreSQL enforces `move_writer_guard` inside `upload_file` and `run_atomic_cas_tx`, and
/// embedded enforces `begin_write_for_move` while holding `move.lock` shared through `commit`.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn copy_lexical_index(
    _workspace: &Workspace,
    _space: &SpaceId,
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] move_id: &str,
    target_backend: &str,
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] target_store_id: &str,
    source: &SpaceStores,
    target: &SpaceStores,
) -> Result<u64, StoreError> {
    let applied = source.index.applied()?;
    let derivation = ReaderFilter::derivation();
    let indexed_docs = source.index.indexed_docs(&derivation)?;
    // A freshly created lexical index can legally contain chunks committed at revision 0
    // (`replace` + `commit(0)`); only treat the index as empty when both `applied == 0` and
    // `indexed_docs` is empty.
    if applied == 0 && indexed_docs.is_empty() {
        return Ok(0);
    }
    let mut writer: Box<dyn umbel_store::IndexWriterSession> = if target_backend == EMBEDDED_BACKEND
    {
        #[cfg(feature = "store-embedded")]
        {
            let tantivy = target.tantivy.as_ref().ok_or_else(|| {
                StoreError::Io("target embedded space is missing its TantivyIndex".to_owned())
            })?;
            tantivy.begin_write_for_move(move_id, target_store_id)?
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = (move_id, target_store_id);
            return Err(StoreError::invalid(
                "embedded store support is not enabled in this build",
            ));
        }
    } else {
        target.index.writer()?
    };
    for doc_id in indexed_docs {
        let chunks = source.index.chunks(&doc_id, &derivation)?;
        if !chunks.is_empty() {
            writer.replace(&doc_id, chunks)?;
        }
    }
    writer.commit(applied)?;
    Ok(applied)
}

#[cfg(feature = "store-postgres")]
fn compute_lexical_index_digest_with(
    applied: u64,
    mut docs: Vec<String>,
    mut read_chunks: impl FnMut(&str) -> Result<Vec<umbel_store::IndexChunk>, StoreError>,
) -> Result<String, StoreError> {
    use sha2::{Digest, Sha256};
    docs.sort();
    docs.dedup();
    let mut hasher = Sha256::new();
    hasher.update(b"umbel-lexical-index-v1\0");
    hasher.update(applied.to_be_bytes());
    hasher.update((docs.len() as u64).to_be_bytes());
    for doc_id in &docs {
        hasher.update((doc_id.len() as u64).to_be_bytes());
        hasher.update(doc_id.as_bytes());
        let mut chunks = read_chunks(doc_id)?;
        chunks.sort_by_key(|c| c.ordinal);
        hasher.update((chunks.len() as u64).to_be_bytes());
        for chunk in &chunks {
            let val = serde_json::to_value(chunk).map_err(|e| {
                StoreError::Corrupt(format!("serialize lexical index chunk `{doc_id}`: {e}"))
            })?;
            let canonical = umbel_store::canonical_json(&val);
            hasher.update((canonical.len() as u64).to_be_bytes());
            hasher.update(canonical.as_bytes());
        }
    }
    Ok(format_sha256_hex(&hasher.finalize()))
}

/// Compute a deterministic SHA-256 digest of a lexical index's `applied()` revision, sorted
/// indexed document ids, and canonicalized per-document chunks (sorted by `ordinal`).
#[cfg(feature = "store-postgres")]
pub(crate) fn compute_lexical_index_digest(
    index: &dyn umbel_store::SearchIndex,
) -> Result<String, StoreError> {
    let applied = index.applied()?;
    let derivation = ReaderFilter::derivation();
    let docs = index.indexed_docs(&derivation)?;
    compute_lexical_index_digest_with(applied, docs, |doc_id| index.chunks(doc_id, &derivation))
}

/// Compute the deterministic lexical index digest of an embedded target index during move
/// verification, authenticated against `(expected_move_id, expected_store_id, allowed_states)`
/// (`#276`).
#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
pub(crate) fn compute_embedded_lexical_index_digest_for_move(
    index: &umbel_store_embedded::TantivyIndex,
    expected_move_id: &str,
    expected_store_id: &str,
    allowed_states: &[&str],
) -> Result<String, StoreError> {
    let applied = index.applied_for_move(expected_move_id, expected_store_id, allowed_states)?;
    let derivation = ReaderFilter::derivation();
    let docs = index.indexed_docs_for_move(
        &derivation,
        expected_move_id,
        expected_store_id,
        allowed_states,
    )?;
    compute_lexical_index_digest_with(applied, docs, |doc_id| {
        index.chunks_for_move(
            doc_id,
            &derivation,
            expected_move_id,
            expected_store_id,
            allowed_states,
        )
    })
}

#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
fn empty_lexical_index_digest() -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(b"umbel-lexical-index-v1\0");
    hasher.update(0u64.to_be_bytes());
    hasher.update(0u64.to_be_bytes());
    format_sha256_hex(&hasher.finalize())
}

#[cfg(feature = "store-postgres")]
fn format_sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(7 + bytes.len() * 2);
    out.push_str("sha256:");
    for b in bytes {
        let _ = write!(out, "{b:02x}");
    }
    out
}

/// Compute the deterministic lexical index digest for `backend_id` without mutating or
/// creating an embedded index directory if it is absent (used during pre-switch verification in
/// [`super::reconcile`]).
#[cfg(feature = "store-postgres")]
pub(crate) fn compute_backend_lexical_digest(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &crate::backends::postgres::PgBackendHub,
    space: &SpaceId,
    backend_id: &str,
    move_target_guard: Option<(&str, &str)>,
) -> Result<String, super::errors::MoveError> {
    if backend_id == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let dir = workspace.layout().space_state_dir(space);
            let index_dir = umbel_store_embedded::TantivyIndex::lexical_dir(&dir);
            if !index_dir.exists() {
                return Ok(empty_lexical_index_digest());
            }
            if !index_dir.join("meta.json").is_file() {
                let mut entries = std::fs::read_dir(&index_dir).map_err(|e| {
                    super::errors::MoveError::Store(StoreError::Io(format!(
                        "read embedded lexical index dir `{}`: {e}",
                        index_dir.display()
                    )))
                })?;
                if entries.next().is_none() {
                    return Ok(empty_lexical_index_digest());
                }
                return Err(super::errors::MoveError::Corrupt {
                    reason: format!(
                        "embedded lexical index `{}` is missing meta.json",
                        index_dir.display()
                    ),
                });
            }
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let verifier = crate::store::embedded::build_move_record_verifier(
                workspace.config().clone(),
                workspace.root().to_path_buf(),
            );
            let idx = umbel_store_embedded::TantivyIndex::open_for_move_admin(
                &dir,
                space.as_str(),
                opts,
                Some(workspace.connection_limit().clone()),
                Some(verifier),
            )
            .map_err(super::ops::store_err_to_move_err)?;
            match move_target_guard {
                Some((mid, sid)) => compute_embedded_lexical_index_digest_for_move(
                    &idx,
                    mid,
                    sid,
                    &["copying", "verified"],
                ),
                None => compute_lexical_index_digest(&idx),
            }
            .map_err(super::ops::store_err_to_move_err)
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = (pg_hub, space, move_target_guard);
            Err(super::errors::MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }))
        }
    } else {
        let stores = match move_target_guard {
            Some((mid, sid)) => pg_hub
                .open_space_on_backend_for_move_verify(space, backend_id, mid, sid)
                .map_err(|err| super::ops::map_backend_connect_err(backend_id, err))?,
            None => pg_hub
                .open_space_on_backend(space, backend_id, false)
                .map_err(|err| super::ops::map_backend_connect_err(backend_id, err))?,
        };
        compute_lexical_index_digest(stores.index.as_ref())
            .map_err(|err| super::ops::map_backend_connect_err(backend_id, err))
    }
}

/// Read `graph.applied()` from `backend_id` without creating embedded files (used during
/// pre-switch verification in [`super::reconcile`]).
#[cfg(feature = "store-postgres")]
pub(crate) fn read_backend_graph_applied(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &crate::backends::postgres::PgBackendHub,
    space: &SpaceId,
    backend_id: &str,
    move_target_guard: Option<(&str, &str)>,
) -> Result<u64, super::errors::MoveError> {
    if backend_id == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let dir = workspace.layout().space_state_dir(space);
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let verifier = crate::store::embedded::build_move_record_verifier(
                workspace.config().clone(),
                workspace.root().to_path_buf(),
            );
            let guard =
                move_target_guard.map(|(mid, sid)| (mid, sid, &["copying", "verified"][..]));
            umbel_store_embedded::read_embedded_graph_applied(
                &dir,
                space.as_str(),
                opts,
                guard,
                Some(workspace.connection_limit()),
                Some(&verifier),
            )
            .map_err(super::ops::store_err_to_move_err)
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = (pg_hub, space, move_target_guard);
            Err(super::errors::MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }))
        }
    } else {
        let stores = match move_target_guard {
            Some((mid, sid)) => pg_hub
                .open_space_on_backend_for_move_verify(space, backend_id, mid, sid)
                .map_err(|err| super::ops::map_backend_connect_err(backend_id, err))?,
            None => pg_hub
                .open_space_on_backend(space, backend_id, false)
                .map_err(|err| super::ops::map_backend_connect_err(backend_id, err))?,
        };
        stores
            .graph
            .applied()
            .map_err(|err| super::ops::map_backend_connect_err(backend_id, err))
    }
}

#[cfg(all(test, feature = "store-postgres"))]
#[test]
fn move_reads_only_the_content_digest() {
    use std::cell::Cell;
    use umbel_store::SpaceSnapshot;
    #[derive(Default)]
    struct CountingSnapshot {
        archive: Cell<usize>,
        content: Cell<usize>,
    }
    impl SpaceSnapshot for CountingSnapshot {
        fn heads(&self) -> ArchiveHeads {
            unreachable!()
        }
        fn store_id(&self) -> &str {
            unreachable!()
        }
        fn export(
            &self,
            _: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
        ) -> Result<(), StoreError> {
            unreachable!()
        }
        fn archive_digest(&self) -> Result<ContentHash, StoreError> {
            self.archive.set(self.archive.get() + 1);
            Ok(ContentHash::of(b"archive"))
        }
        fn content_digest(&self) -> Result<ContentHash, StoreError> {
            self.content.set(self.content.get() + 1);
            Ok(ContentHash::of(b"content"))
        }
    }
    let snapshot = CountingSnapshot::default();
    assert_eq!(
        move_content_digest(&snapshot).unwrap(),
        ContentHash::of(b"content")
    );
    assert_eq!(snapshot.content.get(), 1);
    assert_eq!(snapshot.archive.get(), 0);
}
