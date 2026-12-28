//! In-process memory key handling for `store-restore` across all four backend-kind directions
//! (phase 6 specification, section 6.2):
//!
//! - Embedded (`keyfile`) -> Embedded: adopt local `memory.keys` or import external `--keys`.
//! - Embedded (`keyfile`) -> PostgreSQL: read `--keys` in process, carry D83 destroyed-key
//!   markers, and rewrap live keys under `current_epoch`.
//! - PostgreSQL (`wrapped`) -> PostgreSQL: unwrap from keyring and preserve or rewrap under
//!   `current_epoch` (preserving any pending `keyfile` descriptors in mixed archives).
//! - PostgreSQL (`wrapped`) -> Embedded: unwrap from keyring, stream AD v2 -> D82 AD v1 re-sealing
//!   in process, and populate a new `memory.keys` directly under `meta.import_in_progress`.
//!
//! Keys never touch a temporary file and are never logged or returned in command output. All
//! verification and content-digest passes stream directly from the verified archive files without
//! buffering archive items in memory.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(feature = "store-embedded")]
use std::time::Duration;

use afd::CommandError;
use serde_json::{Value, json};
#[cfg(feature = "store-postgres")]
use umbel_store::StoreAdmin;
#[cfg(feature = "store-embedded")]
use umbel_store::archive::ArchiveMemoryKeys;
#[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
use umbel_store::archive::base64url_encode;
use umbel_store::archive::{
    ArchiveItem, ArchiveManifest, ArchiveMemoryKey, ContentDigestHasher, MemoryArchiveState,
    base64url_decode,
};
use umbel_store::{BackendKind, ContentHash, StoreError, canonical_json};

use super::restore::VerifiedArchiveSummary;
use super::stream::{ArchiveFileReader, CanonicalArchiveStream};
use super::{restore_epoch_missing, restore_invalid, restore_key_absent, restore_keys_missing};
use crate::commands::backup_files::refusal;
use crate::store::{Hub, SpaceStores, command_error};
use crate::workspace::{SpaceId, Workspace};

/// Per-record key state prepared in process before streaming items into the target space.
pub(crate) struct PreparedRestoreKeys {
    pub(crate) target_kind: BackendKind,
    pub(crate) has_memory: bool,
    pub(crate) memory_keys_status: &'static str,
    pub(crate) expected_content_digest: Option<ContentHash>,
    /// True when the restored snapshot's `archive_digest` must equal `manifest.digest` (section
    /// 6.1 same-kind / same-key-source guarantee).
    pub(crate) verify_archive_digest: bool,
    #[cfg(feature = "store-embedded")]
    pub(crate) embedded_keys: Option<umbel_store_embedded::KeyfileExport>,
    #[cfg(feature = "store-embedded")]
    pub(crate) expected_memory_store_id: Option<String>,
    #[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
    pub(crate) reseal_keys: HashMap<String, umbel_store_postgres::DataKey>,
    #[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
    pub(crate) reseal_store_id: Option<String>,
    #[cfg(feature = "store-postgres")]
    pub(crate) pg_keys: HashMap<String, umbel_store_postgres::DataKey>,
    #[cfg(feature = "store-postgres")]
    pub(crate) pg_destroyed_keys: HashMap<String, umbel_store_postgres::DestroyedMemoryKey>,
    /// Records whose key comes from an embedded key file: a live version sealed with associated
    /// data version 1 is resealed at version 2 on the way into PostgreSQL, as a move reseals it
    /// (D252, review section 4 row 26).
    #[cfg(feature = "store-postgres")]
    pub(crate) pg_reseal_v1: BTreeSet<String>,
}

/// Validate and resolve an optional `--keys` / `keys=` path argument.
pub(crate) fn resolve_keys_path(workspace: &Workspace, raw: &str) -> Result<PathBuf, CommandError> {
    let invalid = |why: &str| {
        refusal(
            afd::error_codes::VALIDATION_ERROR,
            format!("keys path `{raw}` {why}"),
            "Pass keys=<path> pointing at an existing memory.keys file, a files keyring directory, or a workspace directory.",
        )
    };
    if raw.is_empty() || raw.chars().any(char::is_control) {
        return Err(invalid("is empty or holds a control character"));
    }
    let given = Path::new(raw);
    let path = if given.is_absolute() {
        given.to_path_buf()
    } else {
        workspace.root().join(given)
    };
    let sym = fs::symlink_metadata(&path).map_err(|_| invalid("does not exist"))?;
    if sym.file_type().is_symlink() {
        return Err(invalid("must not be a symbolic link"));
    }
    if !sym.file_type().is_file() && !sym.file_type().is_dir() {
        return Err(invalid("must be a regular file or directory"));
    }
    Ok(path)
}

/// Resolve and unwrap memory keys per descriptor in process for the target backend kind, stream
/// `memory.jsonl` to authenticate every unlocked record, and compute the streaming
/// `expected_content_digest` when all live memory records are readable and unchanged by D83 drops.
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_restore_keys(
    workspace: &Workspace,
    stores: &Hub,
    space: &SpaceId,
    target_kind: BackendKind,
    opened: Option<&SpaceStores>,
    backup_dir: &Path,
    verified: &VerifiedArchiveSummary,
    keys_path: Option<&Path>,
) -> Result<PreparedRestoreKeys, CommandError> {
    let manifest = &verified.manifest;
    let mut keyfile_ids: BTreeSet<String> = BTreeSet::new();
    let mut keyfile_store_id: Option<String> = None;
    let mut wrapped_entries: Vec<(String, ArchiveMemoryKey)> = Vec::new();

    for (id, key) in &verified.archive_keys {
        match key {
            ArchiveMemoryKey::Keyfile { store_id } => {
                if let Some(prev) = &keyfile_store_id
                    && prev != store_id
                {
                    return Err(restore_invalid(
                        "archive memory-keys.jsonl entries disagree on storeId",
                        Some("memory-keys.jsonl"),
                        "Restore from an undamaged archive written by store-backup.",
                    ));
                }
                keyfile_store_id = Some(store_id.clone());
                keyfile_ids.insert(id.clone());
            }
            ArchiveMemoryKey::Wrapped { .. } => {
                wrapped_entries.push((id.clone(), key.clone()));
            }
        }
    }

    // No live memory records: no per-record keys need unwrapping or rewrapping, but a history-only
    // memory archive restored into embedded still needs its `memory.sqlite3` `store_id` and
    // matching `memory.keys` established so subsequent `mem-remember` writes work.
    if verified.live_memory_ids.is_empty() {
        let expected = compute_content_digest_streaming(backup_dir, manifest, &HashMap::new())?;
        #[cfg(feature = "store-embedded")]
        if verified.has_memory && target_kind == BackendKind::Embedded {
            let timeout = Duration::from_millis(workspace.config().store.lock_timeout_ms);
            let local_keys = workspace
                .layout()
                .space_state_dir(space)
                .join("store")
                .join(umbel_store_embedded::KEYS_FILE);
            match &manifest.memory_keys {
                ArchiveMemoryKeys::Keyfile { store_id } => {
                    let (source_path, adopt_in_place) =
                        resolve_embedded_keyfile_source(&local_keys, keys_path)?;
                    let (embedded_keys, memory_keys_status) = if let Some(kp) = source_path {
                        let exported = umbel_store_embedded::read_keyfile_entries(
                            &kp,
                            Some(store_id.as_str()),
                            timeout,
                        )
                        .map_err(|e| map_keyfile_error(&e))?;
                        ((!adopt_in_place).then_some(exported), "present")
                    } else {
                        let export = umbel_store_embedded::KeyfileExport {
                            store_id: store_id.clone(),
                            entries: HashMap::new(),
                        };
                        (Some(export), "present")
                    };
                    return Ok(PreparedRestoreKeys {
                        target_kind,
                        has_memory: true,
                        memory_keys_status,
                        expected_content_digest: Some(expected),
                        verify_archive_digest: manifest.source.kind == target_kind,
                        embedded_keys,
                        expected_memory_store_id: Some(store_id.clone()),
                        #[cfg(feature = "store-postgres")]
                        reseal_keys: HashMap::new(),
                        #[cfg(feature = "store-postgres")]
                        reseal_store_id: None,
                        #[cfg(feature = "store-postgres")]
                        pg_keys: HashMap::new(),
                        #[cfg(feature = "store-postgres")]
                        pg_destroyed_keys: HashMap::new(),
                        #[cfg(feature = "store-postgres")]
                        pg_reseal_v1: BTreeSet::new(),
                    });
                }
                ArchiveMemoryKeys::Epochs { .. } => {
                    let (expected_store_id, embedded_keys, memory_keys_status) = if local_keys
                        .is_file()
                    {
                        let existing =
                            umbel_store_embedded::read_keyfile_entries(&local_keys, None, timeout)
                                .map_err(|e| map_keyfile_error(&e))?;
                        (existing.store_id, None, "present")
                    } else {
                        let new_store_id = umbel_store_embedded::new_keyfile_store_id()
                            .map_err(|e| command_error(&e))?;
                        let export = umbel_store_embedded::KeyfileExport {
                            store_id: new_store_id.clone(),
                            entries: HashMap::new(),
                        };
                        (new_store_id, Some(export), "rewrapped")
                    };
                    return Ok(PreparedRestoreKeys {
                        target_kind,
                        has_memory: true,
                        memory_keys_status,
                        expected_content_digest: Some(expected),
                        verify_archive_digest: false,
                        embedded_keys,
                        expected_memory_store_id: Some(expected_store_id),
                        #[cfg(feature = "store-postgres")]
                        reseal_keys: HashMap::new(),
                        #[cfg(feature = "store-postgres")]
                        reseal_store_id: None,
                        #[cfg(feature = "store-postgres")]
                        pg_keys: HashMap::new(),
                        #[cfg(feature = "store-postgres")]
                        pg_destroyed_keys: HashMap::new(),
                        #[cfg(feature = "store-postgres")]
                        pg_reseal_v1: BTreeSet::new(),
                    });
                }
            }
        }
        let memory_keys_status =
            if !verified.has_memory && has_local_embedded_keyfile(workspace, space, target_kind) {
                "unused"
            } else {
                "none"
            };
        return Ok(PreparedRestoreKeys {
            target_kind,
            has_memory: verified.has_memory,
            memory_keys_status,
            expected_content_digest: Some(expected),
            verify_archive_digest: manifest.source.kind == target_kind,
            #[cfg(feature = "store-embedded")]
            embedded_keys: None,
            #[cfg(feature = "store-embedded")]
            expected_memory_store_id: None,
            #[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
            reseal_keys: HashMap::new(),
            #[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
            reseal_store_id: None,
            #[cfg(feature = "store-postgres")]
            pg_keys: HashMap::new(),
            #[cfg(feature = "store-postgres")]
            pg_destroyed_keys: HashMap::new(),
            #[cfg(feature = "store-postgres")]
            pg_reseal_v1: BTreeSet::new(),
        });
    }

    match target_kind {
        BackendKind::Postgres => prepare_for_postgres(
            workspace,
            space,
            opened,
            backup_dir,
            verified,
            &keyfile_ids,
            keyfile_store_id.as_deref(),
            &wrapped_entries,
            keys_path,
        ),
        BackendKind::Embedded => prepare_for_embedded(
            workspace,
            stores,
            space,
            backup_dir,
            verified,
            &keyfile_ids,
            keyfile_store_id.as_deref(),
            &wrapped_entries,
            keys_path,
        ),
    }
}

/// Transform one streamed [`ArchiveItem`] on the fly before handing it to the backend importer.
///
/// Two re-seals mutate items. Into PostgreSQL, a live AD v1 record whose key the embedded key file
/// supplied is re-sealed at AD v2, as a move from embedded re-seals it (D252). Into embedded, AD v2
/// is opened and re-sealed to D82 AD v1 for records whose epoch key was unwrapped, and those
/// records' `MemoryKey` takes the new embedded keyfile `storeId`, leaving unresolved/missing-epoch
/// descriptors untouched.
pub(crate) fn transform_item_for_import(
    space: &str,
    item: ArchiveItem,
    prepared: &PreparedRestoreKeys,
) -> Result<ArchiveItem, CommandError> {
    #[cfg(feature = "store-postgres")]
    if prepared.target_kind == BackendKind::Postgres {
        return super::reseal_pg::reseal_v1_for_postgres(space, item, prepared);
    }
    #[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
    {
        let Some(new_store_id) = &prepared.reseal_store_id else {
            return Ok(item);
        };
        match item {
            ArchiveItem::Memory {
                id,
                version,
                state: MemoryArchiveState::Live,
                metadata,
                mut sealed,
                aad,
                capture_erased,
            } => {
                let Some(rk) = prepared.reseal_keys.get(&id) else {
                    // Missing/destroyed epoch: preserve original descriptor and sealed fields
                    // rather than falsely relabeling AD v2 ciphertext as AD v1.
                    return Ok(ArchiveItem::Memory {
                        id,
                        version,
                        state: MemoryArchiveState::Live,
                        metadata,
                        sealed,
                        aad,
                        capture_erased,
                    });
                };
                let raw_key = umbel_store_embedded::RawRecordKey::from_bytes(*rk.as_bytes());
                if aad == 2 {
                    let opened_v2 = umbel_store_postgres::open_archived_memory_v2(
                        space, &id, version, &metadata, &sealed, rk,
                    )
                    .map_err(|e| map_unwrap_error(&e, "memory.jsonl"))?;
                    let owner = metadata
                        .get("owner")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            restore_invalid(
                                format!("memory `{id}` missing owner"),
                                Some("memory.jsonl"),
                                "Restore from an undamaged archive written by store-backup.",
                            )
                        })?;
                    let body_v1 = umbel_store_embedded::seal_memory_v1(
                        space,
                        &id,
                        owner,
                        None,
                        &raw_key,
                        &opened_v2.body_json,
                    )
                    .map_err(|e| command_error(&e))?;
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
                        )
                        .map_err(|e| command_error(&e))?;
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
                } else {
                    sealed.remove("recordMirror");
                    sealed.remove("versionMirror");
                    Ok(ArchiveItem::Memory {
                        id,
                        version,
                        state: MemoryArchiveState::Live,
                        metadata,
                        sealed,
                        aad: 1,
                        capture_erased,
                    })
                }
            }
            ArchiveItem::MemoryKey { id, key } => {
                if prepared.reseal_keys.contains_key(&id) {
                    Ok(ArchiveItem::MemoryKey {
                        id,
                        key: ArchiveMemoryKey::Keyfile {
                            store_id: new_store_id.clone(),
                        },
                    })
                } else {
                    // Keep the original source descriptor for unresolved records.
                    Ok(ArchiveItem::MemoryKey { id, key })
                }
            }
            other => Ok(other),
        }
    }
    #[cfg(not(all(feature = "store-embedded", feature = "store-postgres")))]
    {
        let _ = (space, prepared);
        Ok(item)
    }
}

fn has_local_embedded_keyfile(
    workspace: &Workspace,
    space: &SpaceId,
    target_kind: BackendKind,
) -> bool {
    if target_kind != BackendKind::Embedded {
        return false;
    }
    #[cfg(feature = "store-embedded")]
    {
        workspace
            .layout()
            .space_state_dir(space)
            .join("store")
            .join(umbel_store_embedded::KEYS_FILE)
            .is_file()
    }
    #[cfg(not(feature = "store-embedded"))]
    {
        let _ = (workspace, space);
        false
    }
}

#[cfg(feature = "store-postgres")]
fn is_keyring_source(path: &Path) -> bool {
    (path.is_dir() && (path.join("state.json").is_file() || path.join("umbel.toml").is_file()))
        || (path.is_file() && path.file_name().is_some_and(|n| n == "umbel.toml"))
}

/// Prepare memory keys for a PostgreSQL target, resolving `Wrapped` and `Keyfile` descriptors
/// independently so mixed archives (e.g. a PG backup holding both pending embedded records and
/// native PG records) restore cleanly.
#[allow(clippy::too_many_arguments)]
fn prepare_for_postgres(
    workspace: &Workspace,
    space: &SpaceId,
    opened: Option<&SpaceStores>,
    backup_dir: &Path,
    verified: &VerifiedArchiveSummary,
    keyfile_ids: &BTreeSet<String>,
    keyfile_store_id: Option<&str>,
    wrapped_entries: &[(String, ArchiveMemoryKey)],
    keys_path: Option<&Path>,
) -> Result<PreparedRestoreKeys, CommandError> {
    #[cfg(feature = "store-postgres")]
    {
        use umbel_store_postgres::{
            DataKey, DestroyedMemoryKey, open_archived_memory_v2, unwrap_archive_memory_keys_multi,
        };

        let manifest = &verified.manifest;
        let pg_admin = opened
            .and_then(|s| s.pg_admin.as_ref())
            .ok_or_else(|| command_error(&StoreError::Unavailable { retryable: false }))?;
        let ctx = pg_admin.context();
        let target_store_id = pg_admin
            .snapshot()
            .map_err(|e| command_error(&e))?
            .store_id()
            .to_owned();
        let target_live_epochs: BTreeSet<u64> = pg_admin
            .live_epochs()
            .map_err(|e| command_error(&e))?
            .into_iter()
            .collect();
        let primary_same_store = target_store_id == manifest.source.store_id;

        let mut wrapped_unwrapped: HashMap<String, DataKey> = HashMap::new();
        let mut preserved_wrapped_ids: BTreeSet<String> = BTreeSet::new();
        let mut missing_epochs: BTreeSet<u64> = BTreeSet::new();

        // 1. Resolve keyfile descriptors and D83 destroyed-key markers from `--keys <memory.keys>`
        //    BEFORE unwrapping `Wrapped` entries, so a D83 forget/purge marker recorded on an
        //    embedded space for an unresolved wrapped record takes precedence over epoch unwrap
        //    (preventing resurrection and suppressing spurious `missing_epochs`).
        #[cfg_attr(not(feature = "store-embedded"), allow(unused_mut))]
        let mut keyfile_live: HashMap<String, DataKey> = HashMap::new();
        #[cfg_attr(not(feature = "store-embedded"), allow(unused_mut))]
        let mut pg_destroyed_keys: HashMap<String, DestroyedMemoryKey> = HashMap::new();
        let should_read_keyfile =
            !keyfile_ids.is_empty() || manifest.source.kind == BackendKind::Embedded;
        if should_read_keyfile
            && let Some(kp) = keys_path
            && !(is_keyring_source(kp) && !wrapped_entries.is_empty())
        {
            #[cfg(feature = "store-embedded")]
            {
                if !kp.is_file() {
                    return Err(restore_invalid(
                        "keys path must name a memory.keys file when restoring an embedded archive into PostgreSQL",
                        None,
                        "Run `umbel call store-restore path=<archive> keys=<path-to-memory.keys>`.",
                    ));
                }
                let manifest_keyfile_store_id = match &manifest.memory_keys {
                    ArchiveMemoryKeys::Keyfile { store_id } => Some(store_id.as_str()),
                    ArchiveMemoryKeys::Epochs { .. } => None,
                };
                let timeout = Duration::from_millis(workspace.config().store.lock_timeout_ms);
                let expected_sid = keyfile_store_id.or(manifest_keyfile_store_id);
                let exported =
                    umbel_store_embedded::read_keyfile_entries(kp, expected_sid, timeout)
                        .map_err(|e| map_keyfile_error(&e))?;
                for (id, entry) in exported.entries {
                    match entry {
                        umbel_store_embedded::ExportedKeyEntry::Live(rk) => {
                            // Restrict live keys strictly to records whose archive descriptor is
                            // `Keyfile`, so an embedded keyfile can never alter a `Wrapped` record.
                            if keyfile_ids.contains(&id) {
                                keyfile_live.insert(id, DataKey::from_bytes(*rk.as_bytes()));
                            }
                        }
                        umbel_store_embedded::ExportedKeyEntry::Destroyed { kind, at, .. } => {
                            // For embedded archives (where `memory.keys` is authenticated against
                            // `manifest.memoryKeys.storeId`), D83 destroyed markers are
                            // authoritative for every live record of that store, including
                            // unresolved `Wrapped` records forgotten while held on embedded.
                            // For mixed PostgreSQL archives, keep the strict `keyfile_ids` gate so
                            // an embedded keyfile can never erase native PostgreSQL records.
                            let applies = if manifest.source.kind == BackendKind::Embedded {
                                verified.live_memory_ids.contains(&id)
                            } else {
                                keyfile_ids.contains(&id)
                            };
                            if applies {
                                let forget =
                                    matches!(kind, umbel_store_embedded::DestroyedKeyKind::Forget);
                                pg_destroyed_keys.insert(id, DestroyedMemoryKey { forget, at });
                            }
                        }
                    }
                }
            }
            #[cfg(not(feature = "store-embedded"))]
            {
                let _ = (workspace, keyfile_store_id);
                return Err(restore_invalid(
                    "reading an embedded memory.keys file requires a build with the `store-embedded` feature",
                    None,
                    "Rebuild umbel with both `store-embedded` and `store-postgres` features enabled.",
                ));
            }
        }

        // 2. Resolve non-destroyed epoch-wrapped descriptors across ALL supplied keyrings (target
        //    keyring plus optional external `--keys` keyring) in one unified pass so mixed
        //    duplicate-epoch archives resolve per-record before classifying authentication failures.
        let active_wrapped_entries: Vec<(String, ArchiveMemoryKey)> = wrapped_entries
            .iter()
            .filter(|(id, _)| !pg_destroyed_keys.contains_key(id))
            .cloned()
            .collect();
        if !active_wrapped_entries.is_empty() {
            let ext_keyring = if let Some(kp) = keys_path {
                if is_keyring_source(kp) {
                    Some(open_external_keyring(kp)?)
                } else if keyfile_ids.is_empty() && manifest.source.kind == BackendKind::Postgres {
                    // Pure wrapped PostgreSQL archive with a non-keyring `--keys` path: reject clearly.
                    let _ = open_external_keyring(kp)?;
                    None
                } else {
                    None
                }
            } else {
                None
            };
            let mut keyring_sources: Vec<(&umbel_store_postgres::Keyring, Option<&str>)> =
                vec![(ctx.keyring(), Some(ctx.backend_id()))];
            if let Some(ext_kr) = &ext_keyring {
                keyring_sources.push((ext_kr, None));
            }
            let unwrapped = unwrap_archive_memory_keys_multi(
                &keyring_sources,
                space.as_str(),
                primary_same_store,
                &active_wrapped_entries,
            )
            .map_err(|e| map_unwrap_error(&e, "memory-keys.jsonl"))?;
            for (id, desc) in &active_wrapped_entries {
                if let ArchiveMemoryKey::Wrapped { epoch, .. } = desc
                    && unwrapped.preferred_keys.contains(id)
                    && target_live_epochs.contains(epoch)
                {
                    preserved_wrapped_ids.insert(id.clone());
                }
            }
            for (id, rk) in unwrapped.keys {
                wrapped_unwrapped.insert(id, rk);
            }
            missing_epochs.extend(unwrapped.missing_epochs);
        }

        // 3. Stream `memory.jsonl` to authenticate every unlocked live record and collect
        //    plaintext hashes for `content_digest`.
        let mut plaintext_hashes: HashMap<(String, u32), ContentHash> = HashMap::new();
        let mut readable_ids: BTreeSet<String> = BTreeSet::new();
        let mut destroyed_live_ids: BTreeSet<String> = BTreeSet::new();
        stream_memory_items(backup_dir, manifest, |item| {
            if let ArchiveItem::Memory {
                id,
                version,
                state: MemoryArchiveState::Live,
                metadata,
                sealed,
                aad,
                ..
            } = item
            {
                if pg_destroyed_keys.contains_key(&id) {
                    destroyed_live_ids.insert(id);
                    return Ok(());
                }
                let key = wrapped_unwrapped.get(&id).or_else(|| keyfile_live.get(&id));
                if let Some(rk) = key {
                    let hash = if aad == 2 {
                        open_archived_memory_v2(
                            space.as_str(),
                            &id,
                            version,
                            &metadata,
                            &sealed,
                            rk,
                        )
                        .map_err(|e| map_unwrap_error(&e, "memory.jsonl"))?
                        .plaintext_hash
                    } else {
                        open_v1_hash_with_pg_key(
                            space.as_str(),
                            &id,
                            version,
                            &metadata,
                            &sealed,
                            rk,
                        )?
                    };
                    plaintext_hashes.insert((id.clone(), version), hash);
                    readable_ids.insert(id);
                }
            }
            Ok(())
        })?;

        // Fail closed before the target is touched (#4539 row 26, D251): every live record's key
        // is supplied or destroyed.
        if !missing_epochs.is_empty() {
            return Err(restore_epoch_missing(
                &missing_epochs.into_iter().collect::<Vec<_>>(),
            ));
        }
        if let Some(id) = verified
            .live_memory_ids
            .iter()
            .find(|id| !readable_ids.contains(*id) && !destroyed_live_ids.contains(*id))
        {
            return Err(if keys_path.is_none() {
                restore_keys_missing(format!(
                    "live memory record `{id}` needs a key this target does not hold and no keys= was supplied"
                ))
            } else {
                restore_key_absent(id)
            });
        }
        let expected_content_digest = if destroyed_live_ids.is_empty() {
            Some(compute_content_digest_streaming(
                backup_dir,
                manifest,
                &plaintext_hashes,
            )?)
        } else {
            None
        };

        // Keys authenticated directly under a live epoch on the target space (`preserved_wrapped_ids`)
        // stay preserved verbatim even when the target space was wiped and re-initialized on the
        // same keyring (preserving section 6.1 same-key-source `archive_digest`); records from
        // non-live epochs, external keyrings, or embedded keyfiles are rewrapped under
        // `current_epoch` so readers find them immediately.
        let pg_reseal_v1: BTreeSet<String> = keyfile_live.keys().cloned().collect();
        let mut pg_keys = keyfile_live;
        for (id, rk) in wrapped_unwrapped {
            if !preserved_wrapped_ids.contains(&id) {
                pg_keys.insert(id, rk);
            }
        }

        let verify_archive_digest = manifest.source.kind == BackendKind::Postgres
            && pg_keys.is_empty()
            && destroyed_live_ids.is_empty()
            && keyfile_ids.is_empty();

        let memory_keys_status = if pg_keys.is_empty() && keyfile_ids.is_empty() {
            "present"
        } else {
            "rewrapped"
        };

        Ok(PreparedRestoreKeys {
            target_kind: BackendKind::Postgres,
            has_memory: true,
            memory_keys_status,
            expected_content_digest,
            verify_archive_digest,
            #[cfg(feature = "store-embedded")]
            embedded_keys: None,
            #[cfg(feature = "store-embedded")]
            expected_memory_store_id: None,
            #[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
            reseal_keys: HashMap::new(),
            #[cfg(all(feature = "store-embedded", feature = "store-postgres"))]
            reseal_store_id: None,
            pg_keys,
            pg_destroyed_keys,
            pg_reseal_v1,
        })
    }
    #[cfg(not(feature = "store-postgres"))]
    {
        let _ = (
            workspace,
            space,
            opened,
            backup_dir,
            verified,
            keyfile_ids,
            keyfile_store_id,
            wrapped_entries,
            keys_path,
        );
        Err(command_error(&StoreError::Unavailable { retryable: false }))
    }
}

/// Prepare memory keys for an embedded target (Embedded -> Embedded or PostgreSQL -> Embedded).
#[allow(clippy::too_many_arguments)]
fn prepare_for_embedded(
    workspace: &Workspace,
    stores: &Hub,
    space: &SpaceId,
    backup_dir: &Path,
    verified: &VerifiedArchiveSummary,
    keyfile_ids: &BTreeSet<String>,
    keyfile_store_id: Option<&str>,
    wrapped_entries: &[(String, ArchiveMemoryKey)],
    keys_path: Option<&Path>,
) -> Result<PreparedRestoreKeys, CommandError> {
    #[cfg(feature = "store-embedded")]
    {
        let manifest_keyfile_store_id = match &verified.manifest.memory_keys {
            ArchiveMemoryKeys::Keyfile { store_id } => Some(store_id.as_str()),
            ArchiveMemoryKeys::Epochs { .. } => None,
        };
        if wrapped_entries.is_empty() {
            prepare_embedded_from_keyfile(
                workspace,
                space,
                backup_dir,
                verified,
                keyfile_store_id,
                wrapped_entries,
                keys_path,
            )
        } else if verified.manifest.source.kind == BackendKind::Embedded {
            // An embedded-to-embedded restore unwraps `Wrapped` descriptors into a fresh keyfile
            // only when the caller passes `keys=<keyring>` for a wrapped-only archive (even if
            // `[backends.keyring]` is configured for another space in this workspace); otherwise
            // the keyfile path refuses them: `MEMORY_KEYS_MISSING` with no `keys=` or key file,
            // `KEYRING_EPOCH_MISSING` with their epochs otherwise (#4539 row 26, D251).
            #[cfg(feature = "store-postgres")]
            let unwrap_with_keyring =
                keyfile_ids.is_empty() && keys_path.is_some_and(is_keyring_source);
            #[cfg(not(feature = "store-postgres"))]
            let unwrap_with_keyring = false;
            if unwrap_with_keyring {
                prepare_embedded_from_epochs(
                    workspace,
                    stores,
                    space,
                    backup_dir,
                    verified,
                    keyfile_ids,
                    wrapped_entries,
                    keys_path,
                )
            } else {
                prepare_embedded_from_keyfile(
                    workspace,
                    space,
                    backup_dir,
                    verified,
                    keyfile_store_id.or(manifest_keyfile_store_id),
                    wrapped_entries,
                    keys_path,
                )
            }
        } else {
            prepare_embedded_from_epochs(
                workspace,
                stores,
                space,
                backup_dir,
                verified,
                keyfile_ids,
                wrapped_entries,
                keys_path,
            )
        }
    }
    #[cfg(not(feature = "store-embedded"))]
    {
        let _ = (
            workspace,
            stores,
            space,
            backup_dir,
            verified,
            keyfile_ids,
            keyfile_store_id,
            wrapped_entries,
            keys_path,
        );
        Err(command_error(&StoreError::Unavailable { retryable: false }))
    }
}

#[cfg(feature = "store-embedded")]
fn resolve_embedded_keyfile_source(
    local_keys: &Path,
    keys_path: Option<&Path>,
) -> Result<(Option<PathBuf>, bool), CommandError> {
    match keys_path {
        Some(kp) => {
            if !kp.is_file() {
                return Err(restore_invalid(
                    "keys path must name a memory.keys file for an embedded archive",
                    None,
                    "Pass keys=<path-to-memory.keys>.",
                ));
            }
            let same = local_keys.is_file()
                && kp
                    .canonicalize()
                    .ok()
                    .zip(local_keys.canonicalize().ok())
                    .is_some_and(|(a, b)| a == b);
            if !same && local_keys.exists() {
                return Err(restore_invalid(
                    "target space already has a memory.keys file; remove or omit keys= to adopt it",
                    None,
                    "Move the existing memory.keys aside or run store-restore without keys=.",
                ));
            }
            Ok((Some(kp.to_path_buf()), same))
        }
        None => match fs::symlink_metadata(local_keys) {
            Ok(meta) if meta.file_type().is_file() => Ok((Some(local_keys.to_path_buf()), true)),
            Ok(_) => Err(restore_invalid(
                "target space memory.keys must be a regular file, not a symlink or directory",
                None,
                "Mount or replace the existing memory.keys entry with a regular file, or move it aside and retry.",
            )),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((None, false)),
            Err(e) => Err(restore_invalid(
                format!("cannot inspect target space memory.keys: {e}"),
                None,
                "Check permissions on the target space store directory and retry.",
            )),
        },
    }
}

#[cfg(feature = "store-embedded")]
fn prepare_embedded_from_keyfile(
    workspace: &Workspace,
    space: &SpaceId,
    backup_dir: &Path,
    verified: &VerifiedArchiveSummary,
    archive_store_id: Option<&str>,
    wrapped_entries: &[(String, ArchiveMemoryKey)],
    keys_path: Option<&Path>,
) -> Result<PreparedRestoreKeys, CommandError> {
    let manifest = &verified.manifest;
    let timeout = Duration::from_millis(workspace.config().store.lock_timeout_ms);
    let local_keys = workspace
        .layout()
        .space_state_dir(space)
        .join("store")
        .join(umbel_store_embedded::KEYS_FILE);

    let wrapped_ids: BTreeSet<&str> = wrapped_entries.iter().map(|(id, _)| id.as_str()).collect();

    let (source_path, adopt_in_place) = resolve_embedded_keyfile_source(&local_keys, keys_path)?;

    // Fail closed (#4539 row 26, D251): live memory restores only with its keys.
    let Some(kp) = source_path else {
        return Err(restore_keys_missing(format!(
            "the archive holds {} live memory records and neither keys= nor a memory.keys file in the target space supplies their keys",
            verified.live_memory_ids.len()
        )));
    };

    let exported = umbel_store_embedded::read_keyfile_entries(&kp, archive_store_id, timeout)
        .map_err(|e| map_keyfile_error(&e))?;

    let mut plaintext_hashes: HashMap<(String, u32), ContentHash> = HashMap::new();
    let mut readable_ids: BTreeSet<String> = BTreeSet::new();
    let mut destroyed_live_ids: BTreeSet<String> = BTreeSet::new();
    let mut unreadable_ids: BTreeSet<String> = BTreeSet::new();

    stream_memory_items(backup_dir, manifest, |item| {
        if let ArchiveItem::Memory {
            id,
            version,
            state: MemoryArchiveState::Live,
            metadata,
            sealed,
            ..
        } = item
        {
            // Check D83 destroyed markers FIRST so an unresolved wrapped record forgotten on
            // embedded restores erased rather than refusing the archive.
            if matches!(
                exported.entries.get(&id),
                Some(umbel_store_embedded::ExportedKeyEntry::Destroyed { .. })
            ) {
                destroyed_live_ids.insert(id);
                return Ok(());
            }
            if wrapped_ids.contains(id.as_str()) {
                unreadable_ids.insert(id);
                return Ok(());
            }
            match exported.entries.get(&id) {
                Some(umbel_store_embedded::ExportedKeyEntry::Live(rk)) => {
                    let hash =
                        verify_v1_item_hash(space.as_str(), &id, version, &metadata, &sealed, rk)?;
                    plaintext_hashes.insert((id.clone(), version), hash);
                    readable_ids.insert(id);
                }
                Some(umbel_store_embedded::ExportedKeyEntry::Destroyed { .. }) => {
                    destroyed_live_ids.insert(id);
                }
                None => {
                    unreadable_ids.insert(id);
                }
            }
        }
        Ok(())
    })?;

    // A `Wrapped` record that no destroyed marker covers stays unresolved: this store has no
    // keyring to unwrap it, so refuse with its epochs; else name the first record without a key.
    let missing_epochs: Vec<u64> = wrapped_entries
        .iter()
        .filter(|(id, _)| unreadable_ids.contains(id))
        .filter_map(|(_, key)| match key {
            ArchiveMemoryKey::Wrapped { epoch, .. } => Some(*epoch),
            ArchiveMemoryKey::Keyfile { .. } => None,
        })
        .collect::<BTreeSet<u64>>()
        .into_iter()
        .collect();
    if !missing_epochs.is_empty() {
        return Err(restore_epoch_missing(&missing_epochs));
    }
    if let Some(id) = unreadable_ids.first() {
        return Err(restore_key_absent(id));
    }
    let expected_content_digest = if destroyed_live_ids.is_empty() {
        Some(compute_content_digest_streaming(
            backup_dir,
            manifest,
            &plaintext_hashes,
        )?)
    } else {
        None
    };
    let verify_archive_digest =
        manifest.source.kind == BackendKind::Embedded && destroyed_live_ids.is_empty();

    Ok(PreparedRestoreKeys {
        target_kind: BackendKind::Embedded,
        has_memory: true,
        memory_keys_status: "present",
        expected_content_digest,
        verify_archive_digest,
        embedded_keys: (!adopt_in_place).then_some(exported),
        expected_memory_store_id: archive_store_id.map(str::to_owned),
        #[cfg(feature = "store-postgres")]
        reseal_keys: HashMap::new(),
        #[cfg(feature = "store-postgres")]
        reseal_store_id: None,
        #[cfg(feature = "store-postgres")]
        pg_keys: HashMap::new(),
        #[cfg(feature = "store-postgres")]
        pg_destroyed_keys: HashMap::new(),
        #[cfg(feature = "store-postgres")]
        pg_reseal_v1: BTreeSet::new(),
    })
}

#[cfg(feature = "store-embedded")]
#[allow(clippy::too_many_arguments)]
fn prepare_embedded_from_epochs(
    workspace: &Workspace,
    stores: &Hub,
    space: &SpaceId,
    backup_dir: &Path,
    verified: &VerifiedArchiveSummary,
    keyfile_ids: &BTreeSet<String>,
    wrapped_entries: &[(String, ArchiveMemoryKey)],
    keys_path: Option<&Path>,
) -> Result<PreparedRestoreKeys, CommandError> {
    if !keyfile_ids.is_empty() {
        return Err(restore_invalid(
            "mixed PostgreSQL archive holds both epoch-wrapped and embedded keyfile memory records; one keys= cannot supply both, so it cannot be restored into an embedded space",
            Some("memory-keys.jsonl"),
            "Restore it into a PostgreSQL space whose keyring holds its epochs, with keys=<memory.keys> for the keyfile records, then take a fresh backup before restoring into an embedded space.",
        ));
    }
    #[cfg(feature = "store-postgres")]
    {
        use umbel_store_postgres::{open_archived_memory_v2, unwrap_archive_memory_keys};

        let manifest = &verified.manifest;
        let keyring = if let Some(kp) = keys_path {
            open_external_keyring(kp)?
        } else if workspace.config().backends.keyring.is_some() {
            stores.pg_hub().keyring().map_err(|e| command_error(&e))?.0
        } else {
            return Err(restore_keys_missing(
                "restoring a PostgreSQL archive with epoch-wrapped memory into an embedded space requires a keyring (no [keyring] configured and no keys= supplied)",
            ));
        };

        let unwrapped =
            unwrap_archive_memory_keys(&keyring, space.as_str(), None, false, wrapped_entries)
                .map_err(|e| map_unwrap_error(&e, "memory-keys.jsonl"))?;
        if !unwrapped.missing_epochs.is_empty() {
            return Err(restore_epoch_missing(
                &unwrapped.missing_epochs.into_iter().collect::<Vec<_>>(),
            ));
        }
        let unwrapped_keys = unwrapped.keys;

        let new_store_id =
            umbel_store_embedded::new_keyfile_store_id().map_err(|e| command_error(&e))?;
        let mut embedded_entries: HashMap<String, umbel_store_embedded::ExportedKeyEntry> =
            HashMap::with_capacity(unwrapped_keys.len());
        for (id, rk) in &unwrapped_keys {
            embedded_entries.insert(
                id.clone(),
                umbel_store_embedded::ExportedKeyEntry::Live(
                    umbel_store_embedded::RawRecordKey::from_bytes(*rk.as_bytes()),
                ),
            );
        }

        // Stream `memory.jsonl` to authenticate every unwrapped live record (including full
        // metadata-vs-mirror verification for AD v2) and collect plaintext hashes.
        let mut plaintext_hashes: HashMap<(String, u32), ContentHash> = HashMap::new();
        let mut readable_ids: BTreeSet<String> = BTreeSet::new();
        stream_memory_items(backup_dir, manifest, |item| {
            if let ArchiveItem::Memory {
                id,
                version,
                state: MemoryArchiveState::Live,
                metadata,
                sealed,
                aad,
                ..
            } = item
                && let Some(rk) = unwrapped_keys.get(&id)
            {
                let hash = if aad == 2 {
                    open_archived_memory_v2(space.as_str(), &id, version, &metadata, &sealed, rk)
                        .map_err(|e| map_unwrap_error(&e, "memory.jsonl"))?
                        .plaintext_hash
                } else {
                    let raw_key = umbel_store_embedded::RawRecordKey::from_bytes(*rk.as_bytes());
                    verify_v1_item_hash(space.as_str(), &id, version, &metadata, &sealed, &raw_key)?
                };
                plaintext_hashes.insert((id.clone(), version), hash);
                readable_ids.insert(id);
            }
            Ok(())
        })?;

        if let Some(id) = verified
            .live_memory_ids
            .iter()
            .find(|id| !readable_ids.contains(*id))
        {
            return Err(restore_key_absent(id));
        }
        let expected_content_digest = Some(compute_content_digest_streaming(
            backup_dir,
            manifest,
            &plaintext_hashes,
        )?);

        let embedded_keys = Some(umbel_store_embedded::KeyfileExport {
            store_id: new_store_id.clone(),
            entries: embedded_entries,
        });

        Ok(PreparedRestoreKeys {
            target_kind: BackendKind::Embedded,
            has_memory: true,
            memory_keys_status: "rewrapped",
            expected_content_digest,
            verify_archive_digest: false,
            embedded_keys,
            expected_memory_store_id: Some(new_store_id.clone()),
            reseal_keys: unwrapped_keys,
            reseal_store_id: Some(new_store_id),
            pg_keys: HashMap::new(),
            pg_destroyed_keys: HashMap::new(),
            #[cfg(feature = "store-postgres")]
            pg_reseal_v1: BTreeSet::new(),
        })
    }
    #[cfg(not(feature = "store-postgres"))]
    {
        let _ = (
            workspace,
            stores,
            space,
            backup_dir,
            verified,
            keyfile_ids,
            wrapped_entries,
            keys_path,
        );
        Err(restore_invalid(
            "restoring a PostgreSQL archive with epoch-wrapped memory keys requires a build with the `store-postgres` feature",
            Some("memory-keys.jsonl"),
            "Rebuild umbel with `--features store-postgres`.",
        ))
    }
}

/// Stream `memory.jsonl` (if listed in `manifest`) while re-checking its SHA-256 and item count.
fn stream_memory_items(
    backup_dir: &Path,
    manifest: &ArchiveManifest,
    mut on_item: impl FnMut(ArchiveItem) -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    let Some(entry) = manifest.files.iter().find(|f| f.name == "memory.jsonl") else {
        return Ok(());
    };
    let mut reader = ArchiveFileReader::open(backup_dir, entry)?;
    while let Some((_, item)) = reader.next_item()? {
        on_item(item)?;
    }
    Ok(())
}

/// Stream the entire archive in canonical order through [`ContentDigestHasher`] without holding
/// archive items in memory.
fn compute_content_digest_streaming(
    backup_dir: &Path,
    manifest: &ArchiveManifest,
    plaintext_hashes: &HashMap<(String, u32), ContentHash>,
) -> Result<ContentHash, CommandError> {
    let mut stream = CanonicalArchiveStream::open(backup_dir, manifest)?;
    let mut hasher = ContentDigestHasher::new();
    while let Some((_, item)) = stream.next_with_file()? {
        let hash = match &item {
            ArchiveItem::Memory {
                id,
                version,
                state: MemoryArchiveState::Live,
                ..
            } => plaintext_hashes.get(&(id.clone(), *version)).cloned(),
            _ => None,
        };
        hasher.push(&item, hash).map_err(|e| command_error(&e))?;
    }
    Ok(hasher.finish())
}

#[cfg(feature = "store-postgres")]
fn open_external_keyring(
    path: &Path,
) -> Result<std::sync::Arc<umbel_store_postgres::Keyring>, CommandError> {
    use umbel_store_postgres::{FilesKeyring, Keyring};

    if path.is_dir() && path.join("state.json").is_file() {
        let backend = FilesKeyring::open(path).map_err(|e| command_error(&e))?;
        return Ok(std::sync::Arc::new(Keyring::new(std::sync::Arc::new(
            backend,
        ))));
    }
    let ws_root = if path.is_file() && path.file_name().is_some_and(|n| n == "umbel.toml") {
        path.parent().unwrap_or(path)
    } else if path.is_dir() && path.join("umbel.toml").is_file() {
        path
    } else {
        return Err(restore_invalid(
            "keys path must point to a files keyring directory (state.json) or a workspace with [keyring] in umbel.toml",
            None,
            "Pass keys=<keyring-dir-or-workspace>.",
        ));
    };
    let ws = Workspace::open(ws_root).map_err(|e| {
        restore_invalid(
            format!("could not open keyring workspace: {e}"),
            None,
            "Pass keys=<keyring-dir-or-workspace> with a valid umbel.toml.",
        )
    })?;
    let opened = crate::backends::postgres::open_keyring(ws.config(), ws.root(), false)
        .map_err(|e| command_error(&e))?;
    Ok(opened.keyring)
}

#[cfg(feature = "store-embedded")]
fn map_keyfile_error(error: &StoreError) -> CommandError {
    match error {
        StoreError::KeysMissing | StoreError::KeysMismatch | StoreError::Corrupt(_) => {
            restore_invalid(
                format!("memory key file rejected: {error}"),
                Some("memory-keys.jsonl"),
                "Supply the memory.keys file whose storeId matches the archive.",
            )
        }
        other => command_error(other),
    }
}

#[cfg(feature = "store-postgres")]
pub(super) fn map_unwrap_error(error: &StoreError, file: &str) -> CommandError {
    match error {
        StoreError::SealInvalid { id } => restore_invalid(
            format!("memory record `{id}` failed authentication during restore"),
            Some(file),
            "Restore from an undamaged archive written by store-backup.",
        ),
        other => command_error(other),
    }
}

#[cfg(feature = "store-embedded")]
fn verify_v1_item_hash(
    space: &str,
    id: &str,
    version: u32,
    metadata: &Value,
    sealed: &BTreeMap<String, String>,
    key: &umbel_store_embedded::RawRecordKey,
) -> Result<ContentHash, CommandError> {
    let owner = metadata
        .get("owner")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            restore_invalid(
                format!("memory `{id}` missing owner"),
                Some("memory.jsonl"),
                "Restore from an undamaged archive written by store-backup.",
            )
        })?;
    let body_b64 = sealed.get("body").ok_or_else(|| {
        restore_invalid(
            format!("memory `{id}` missing sealed.body"),
            Some("memory.jsonl"),
            "Restore from an undamaged archive written by store-backup.",
        )
    })?;
    let body_blob = base64url_decode(body_b64).map_err(|_| {
        restore_invalid(
            format!("memory `{id}` has malformed sealed.body"),
            Some("memory.jsonl"),
            "Restore from an undamaged archive written by store-backup.",
        )
    })?;
    let body_plain = umbel_store_embedded::open_memory_v1(space, id, owner, None, key, &body_blob)
        .map_err(|_| {
            restore_invalid(
                format!("memory `{id}` body failed authentication against key file"),
                Some("memory.jsonl"),
                "Verify the archive and memory.keys belong together and are undamaged.",
            )
        })?;
    let body_val: Value = serde_json::from_slice(&body_plain).map_err(|_| {
        restore_invalid(
            format!("memory `{id}` body is not valid JSON"),
            Some("memory.jsonl"),
            "Restore from an undamaged archive written by store-backup.",
        )
    })?;
    let ver_val: Value = match sealed.get("version") {
        Some(ver_b64) => {
            let ver_blob = base64url_decode(ver_b64).map_err(|_| {
                restore_invalid(
                    format!("memory `{id}` has malformed sealed.version"),
                    Some("memory.jsonl"),
                    "Restore from an undamaged archive written by store-backup.",
                )
            })?;
            let ver_plain = umbel_store_embedded::open_memory_v1(
                space,
                id,
                owner,
                Some(version),
                key,
                &ver_blob,
            )
            .map_err(|_| {
                restore_invalid(
                    format!("memory `{id}` version {version} failed authentication"),
                    Some("memory.jsonl"),
                    "Verify the archive and memory.keys belong together and are undamaged.",
                )
            })?;
            serde_json::from_slice(&ver_plain).map_err(|_| {
                restore_invalid(
                    format!("memory `{id}` version {version} is not valid JSON"),
                    Some("memory.jsonl"),
                    "Restore from an undamaged archive written by store-backup.",
                )
            })?
        }
        None => Value::Null,
    };
    let canonical = canonical_json(&json!({
        "body": body_val,
        "version": ver_val,
    }));
    Ok(ContentHash::of(canonical.as_bytes()))
}

#[cfg(feature = "store-postgres")]
fn open_v1_hash_with_pg_key(
    space: &str,
    id: &str,
    version: u32,
    metadata: &Value,
    sealed: &BTreeMap<String, String>,
    rk: &umbel_store_postgres::DataKey,
) -> Result<ContentHash, CommandError> {
    use umbel_store_postgres::{AAD_VERSION_V1, MemoryAad, MemorySealPart, open_memory_part};

    let owner = metadata
        .get("owner")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            restore_invalid(
                format!("memory `{id}` missing owner"),
                Some("memory.jsonl"),
                "Restore from an undamaged archive written by store-backup.",
            )
        })?;
    let body_blob = base64url_decode(sealed.get("body").ok_or_else(|| {
        restore_invalid(
            format!("memory `{id}` missing sealed.body"),
            Some("memory.jsonl"),
            "Restore from an undamaged archive written by store-backup.",
        )
    })?)
    .map_err(|_| {
        restore_invalid(
            format!("memory `{id}` has malformed sealed.body"),
            Some("memory.jsonl"),
            "Restore from an undamaged archive written by store-backup.",
        )
    })?;
    let body_plain = open_memory_part(
        rk,
        &MemoryAad {
            aad_version: AAD_VERSION_V1,
            space_id: space,
            record_id: id,
            owner,
            part: MemorySealPart::Body,
            mirror_sha256: None,
        },
        &body_blob,
    )
    .map_err(|_| {
        restore_invalid(
            format!("memory `{id}` failed authentication"),
            Some("memory.jsonl"),
            "Restore from an undamaged archive written by store-backup.",
        )
    })?;
    let body_val: Value = serde_json::from_slice(&body_plain).map_err(|_| {
        restore_invalid(
            format!("memory `{id}` body is not valid JSON"),
            Some("memory.jsonl"),
            "Restore from an undamaged archive written by store-backup.",
        )
    })?;
    let ver_val: Value = match sealed.get("version") {
        Some(ver_b64) => {
            let ver_blob = base64url_decode(ver_b64).map_err(|_| {
                restore_invalid(
                    format!("memory `{id}` has malformed sealed.version"),
                    Some("memory.jsonl"),
                    "Restore from an undamaged archive written by store-backup.",
                )
            })?;
            let ver_plain = open_memory_part(
                rk,
                &MemoryAad {
                    aad_version: AAD_VERSION_V1,
                    space_id: space,
                    record_id: id,
                    owner,
                    part: MemorySealPart::Version(version),
                    mirror_sha256: None,
                },
                &ver_blob,
            )
            .map_err(|_| {
                restore_invalid(
                    format!("memory `{id}` version {version} failed authentication"),
                    Some("memory.jsonl"),
                    "Restore from an undamaged archive written by store-backup.",
                )
            })?;
            serde_json::from_slice(&ver_plain).map_err(|_| {
                restore_invalid(
                    format!("memory `{id}` version {version} is not valid JSON"),
                    Some("memory.jsonl"),
                    "Restore from an undamaged archive written by store-backup.",
                )
            })?
        }
        None => Value::Null,
    };
    let canonical = canonical_json(&json!({
        "body": body_val,
        "version": ver_val,
    }));
    Ok(ContentHash::of(canonical.as_bytes()))
}
