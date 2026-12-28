//! `store-restore`: restore a space archive v1 (`space-archive.v1.json`) into any empty space
//! across embedded and PostgreSQL backends, with in-process memory key rewrapping, or restore a
//! D214 embedded physical backup (`store-backup.v1.json`) into an embedded space only (phase 6
//! specification, section 6.2; D214).

#[cfg(feature = "store-embedded")]
use super::backup_files::{Planned, damaged, manifest_file, place, plain_relative, undo};
use super::backup_files::{backup_source, refusal};
use super::store_common::{space_property, view};
use super::{Builtin, blocking, returns_object};
#[cfg(feature = "store-embedded")]
use crate::doctor::CheckStatus;
use crate::plugins::LoadedPlugins;
#[cfg(feature = "store-embedded")]
use crate::store::command_error;
use crate::store::{Hub, codes};
use crate::workspace::{SpaceId, Workspace};
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandRegistry,
    CommandResult, ExposeOptions, ResultOptions, Warning, failure, success_with,
};
use async_trait::async_trait;
use serde_json::{Value, json};
#[cfg(feature = "store-embedded")]
use std::fs;
use std::io::Read;
use std::path::Path;
#[cfg(feature = "store-embedded")]
use std::path::PathBuf;
use std::sync::{Arc, OnceLock, Weak};
#[cfg(feature = "store-embedded")]
use umbel_store_embedded::{INDEX_SCHEMA_DIR, KEYS_FILE, MEMORY_FILE};

/// Maximum `manifest.json` size accepted on restore (4 MiB).
const MAX_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;

struct Handler {
    workspace: Arc<Workspace>,
    stores: Hub,
    registry: Weak<CommandRegistry>,
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
}

/// The D214 physical backups this build restores: `store-backup`'s physical manifest version 1.
#[cfg(feature = "store-embedded")]
const MANIFEST_VERSIONS: &[u32] = &[crate::versions::STORE_BACKUP_VERSION];

/// Read up to [`MAX_MANIFEST_BYTES`] from a regular non-symlink `dir/manifest.json`.
fn read_manifest_bytes(dir: &Path) -> Result<Vec<u8>, CommandError> {
    let path = dir.join("manifest.json");
    let file = crate::archive::open_regular_nofollow(&path, "manifest.json")?;
    let mut bytes = Vec::new();
    file.take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| {
            crate::archive::restore_invalid(
                format!("archive file `manifest.json` cannot be read: {e}"),
                Some("manifest.json"),
                "Name the directory store-backup or workspace-backup wrote; it holds manifest.json.",
            )
        })?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(crate::archive::restore_invalid(
            "archive file `manifest.json` exceeds the 4 MiB limit",
            Some("manifest.json"),
            "Restore from an undamaged archive written by store-backup.",
        ));
    }
    Ok(bytes)
}

/// Read `dir/manifest.json` for `workspace-restore` (D214 physical backup), refusing symlinks,
/// non-regular files, oversized files, and non-JSON with `STORE_BACKUP_DAMAGED`.
#[cfg(feature = "store-embedded")]
pub(super) fn read_manifest(dir: &Path) -> Result<Value, CommandError> {
    let bytes = read_manifest_bytes(dir).map_err(|_| {
        refusal(
            codes::STORE_BACKUP_DAMAGED,
            format!("{} cannot be read", dir.join("manifest.json").display()),
            "Name the directory store-backup or workspace-backup wrote; it holds manifest.json.",
        )
    })?;
    serde_json::from_slice(&bytes).map_err(|_| damaged("manifest.json", "is not JSON"))
}

/// Read `dir/manifest.json` for `store-restore`, refusing symlinks, non-regular files, oversized
/// files, and malformed JSON with `STORE_RESTORE_INVALID` and `details.file = "manifest.json"`.
fn read_store_manifest(dir: &Path) -> Result<Value, CommandError> {
    let bytes = read_manifest_bytes(dir)?;
    serde_json::from_slice(&bytes).map_err(|e| {
        crate::archive::restore_invalid(
            format!("archive file `manifest.json` is not valid JSON: {e}"),
            Some("manifest.json"),
            "Restore from an undamaged archive written by store-backup.",
        )
    })
}

/// The files of a D214 physical `store-backup` manifest, planned to `space_dir`.
#[cfg(feature = "store-embedded")]
pub(super) struct SpacePlan {
    pub(super) files: Vec<Planned>,
    pub(super) memory: bool,
    pub(super) index_retired: usize,
}

#[cfg(feature = "store-embedded")]
pub(super) fn plan_space(
    manifest: &Value,
    backup: &Path,
    space_dir: &Path,
    prefix: &str,
) -> Result<SpacePlan, CommandError> {
    let files = manifest
        .get("files")
        .and_then(Value::as_array)
        .ok_or_else(|| damaged("manifest.json", "lists no files"))?;
    let mut planned = Vec::new();
    let mut store = None;
    let mut memory = false;
    let mut index_retired = 0;
    let mut seen = std::collections::BTreeSet::new();
    let index_prefix = format!("index/{INDEX_SCHEMA_DIR}/");
    for entry in files {
        let (name, bytes, sha256) = manifest_file(entry)
            .ok_or_else(|| damaged("manifest.json", "has a malformed file entry"))?;
        let Some(local) = name.strip_prefix(prefix) else {
            continue;
        };
        if !seen.insert(local) {
            return Err(damaged(name, "is listed twice"));
        }
        if !plain_relative(local) {
            return Err(damaged(name, "is not a plain relative path"));
        }
        let to = if local == "store.sqlite3" || local == MEMORY_FILE {
            memory |= local == MEMORY_FILE;
            space_dir.join("store").join(local)
        } else if local
            .strip_prefix(&index_prefix)
            .is_some_and(|file| !file.is_empty() && !file.contains('/'))
        {
            space_dir.join(local)
        } else if local
            .strip_prefix("index/")
            .and_then(|rest| rest.split_once('/'))
            .is_some_and(|(dir, file)| dir != INDEX_SCHEMA_DIR && !file.contains('/'))
        {
            index_retired += 1;
            continue;
        } else {
            return Err(refusal(
                codes::STORE_BACKUP_DAMAGED,
                format!(
                    "the backup names `{name}`, which a store backup of this build does not hold"
                ),
                "Restore it with the build that wrote it, or from another backup.",
            ));
        };
        let file = Planned {
            name: name.to_owned(),
            from: backup.join(name),
            to,
            bytes,
            sha256: sha256.to_owned(),
        };
        if local == "store.sqlite3" {
            store = Some(file);
        } else {
            planned.push(file);
        }
    }
    let store = store.ok_or_else(|| damaged("manifest.json", "lists no store.sqlite3"))?;
    planned.push(store);
    Ok(SpacePlan {
        files: planned,
        memory,
        index_retired,
    })
}

/// Physical store/index files that make an embedded space non-empty.
#[cfg(feature = "store-embedded")]
pub(super) fn has_store_files(space_dir: &Path) -> Option<PathBuf> {
    let store = space_dir.join("store");
    let index = space_dir.join("index").join(INDEX_SCHEMA_DIR);
    [
        "store.sqlite3",
        "store.sqlite3-wal",
        "store.sqlite3-journal",
        MEMORY_FILE,
        "memory.sqlite3-wal",
        "memory.sqlite3-journal",
    ]
    .iter()
    .map(|name| store.join(name))
    .find(|path| path.exists())
    .or_else(|| {
        fs::read_dir(&index)
            .ok()?
            .flatten()
            .next()
            .map(|entry| entry.path())
    })
}

/// What would make an embedded space not empty for a D214 physical restore (D240: includes any
/// existing `move.json` marker so retired tombstones and active move state are never overwritten).
#[cfg(feature = "store-embedded")]
pub(super) fn occupied(space_dir: &Path) -> Option<PathBuf> {
    let move_file = space_dir.join("move.json");
    if std::fs::symlink_metadata(&move_file).is_ok() {
        return Some(move_file);
    }
    has_store_files(space_dir)
}

/// Refuse `store-restore` (both D214 physical and space-archive v1) when an embedded space carries
/// `move.json` (retired tombstone or active move state) without advancing any move state (D240).
#[cfg(feature = "store-embedded")]
pub(crate) fn refuse_if_embedded_move_json(
    workspace: &Workspace,
    space: &SpaceId,
) -> Result<(), CommandError> {
    let space_dir = workspace.layout().space_state_dir(space);
    let move_json = space_dir.join("move.json");
    if std::fs::symlink_metadata(&move_json).is_err() {
        return Ok(());
    }
    let opts = umbel_store_embedded::StoreOptions {
        lock_timeout_ms: workspace.config().store.lock_timeout_ms,
    };
    let suggestion = if umbel_store_embedded::inspect_embedded_move_state_with_limit(
        &space_dir,
        opts,
        Some(workspace.connection_limit()),
    )
    .is_ok_and(|st| st.retired.is_some())
    {
        "This space holds a retired move tombstone (`move.json`); finish or clean up the move with `store-move` before restoring."
    } else {
        "This space carries move state (`move.json`); finish or abort the move with `store-move` before restoring."
    };
    Err(refusal(
        codes::STORE_RESTORE_NOT_EMPTY,
        format!("{} already exists", move_json.display()),
        suggestion,
    ))
}

/// Refuse a physical restore whose backup holds memory while the space's `memory.keys` is not in
/// place (#4539 review row 26, D251): a backup never holds keys, and memory restores only with
/// them. `occupied` does not count the key file, so it can be put back before the restore.
#[cfg(feature = "store-embedded")]
pub(super) fn refuse_memory_without_keys(
    memory: bool,
    space_dir: &Path,
    space: &str,
) -> Result<(), CommandError> {
    if memory && !space_dir.join("store").join(KEYS_FILE).is_file() {
        return Err(refusal(
            codes::MEMORY_KEYS_MISSING,
            format!(
                "the backup holds memory for space `{space}` and state/spaces/{space}/store/memory.keys is not in place"
            ),
            &format!(
                "Put the memory.keys kept apart from this backup at state/spaces/{space}/store/memory.keys, then restore. A restore never writes memory it cannot open, so nothing was restored."
            ),
        ));
    }
    Ok(())
}

/// Restore a D214 physical embedded backup (`store-backup.v1.json`) into an embedded space only.
#[allow(clippy::too_many_arguments)]
fn run_physical(
    workspace: &Workspace,
    stores: &Hub,
    space: &SpaceId,
    path: &str,
    backup: &Path,
    manifest: &Value,
    now_ms: i64,
    loaded: Option<&LoadedPlugins>,
) -> Result<(Value, Option<Warning>), CommandError> {
    if workspace.config().backends.backend_of(space) != crate::workspace::EMBEDDED_BACKEND {
        return Err(crate::archive::restore_invalid(
            "physical store-backup.v1 directories restore into embedded spaces only; take a space archive with store-backup to restore into PostgreSQL",
            Some("manifest.json"),
            "Take a space archive v1 with `umbel call store-backup path=<dir>`, then restore it.",
        ));
    }
    #[cfg(feature = "store-embedded")]
    {
        let version = manifest.get("version").and_then(Value::as_u64);
        if !version.is_some_and(|v| MANIFEST_VERSIONS.iter().any(|&known| u64::from(known) == v)) {
            return Err(refusal(
                codes::STORE_BACKUP_UNSUPPORTED,
                format!(
                    "the backup's manifest version is {}; this build restores {MANIFEST_VERSIONS:?}",
                    version.map_or_else(|| "missing".to_owned(), |v| v.to_string())
                ),
                "Restore it with a build that reads that version.",
            ));
        }
        let of = manifest
            .get("space")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if of != space.as_str() {
            return Err(refusal(
                codes::STORE_RESTORE_SPACE_MISMATCH,
                format!("the backup is of space `{of}`, not `{space}`"),
                "Restore it into the space it was taken from (space=<that space>); a store records its space.",
            ));
        }
        refuse_if_embedded_move_json(workspace, space)?;
        stores
            .check_peer_backends_not_moving_for_restore(space.as_str())
            .map_err(|err| crate::moves::move_error_to_command_error(&err, true))?;
        let space_dir = workspace.layout().space_state_dir(space);
        if let Some(present) = occupied(&space_dir) {
            return Err(refusal(
                codes::STORE_RESTORE_NOT_EMPTY,
                format!("{} already exists", present.display()),
                "A restore writes only into an empty space: move state/spaces/<space>/store/store.sqlite3, memory.sqlite3 (each with its -wal, -shm and -journal files) and the index aside first, and keep memory.keys where it is.",
            ));
        }
        let SpacePlan {
            files: planned,
            memory,
            index_retired,
        } = plan_space(manifest, backup, &space_dir, "")?;
        refuse_memory_without_keys(memory, &space_dir, space.as_str())?;
        let lock_timeout =
            std::time::Duration::from_millis(workspace.config().store.lock_timeout_ms);
        // Hold exclusive `move.lock` across final occupancy re-check, physical file placement,
        // guard-aware validation open, and rollback on failure so no concurrent move can publish
        // `move.json` or trigger move recovery in between (D240).
        let (bytes, opened) = {
            let _restore_guard =
                umbel_store_embedded::lock_space_for_physical_restore(&space_dir, lock_timeout)
                    .map_err(|err| match err {
                        umbel_store::StoreError::Conflict {
                            current: Some(ref cur),
                        } if cur == "move.json" => refuse_if_embedded_move_json(workspace, space)
                            .err()
                            .unwrap_or_else(|| command_error(&err)),
                        other => command_error(&other),
                    })?;
            if let Some(present) = occupied(&space_dir) {
                return Err(refusal(
                    codes::STORE_RESTORE_NOT_EMPTY,
                    format!("{} already exists", present.display()),
                    "A restore writes only into an empty space: move state/spaces/<space>/store/store.sqlite3, memory.sqlite3 (each with its -wal, -shm and -journal files) and the index aside first, and keep memory.keys where it is.",
                ));
            }
            refuse_memory_without_keys(memory, &space_dir, space.as_str())?;
            let bytes = place(
                &planned,
                backup,
                &workspace.layout().state_dir(),
                &space_dir.join(".restore-staging"),
            )?;
            // Held to the version its stores record before anything opens them, as a workspace
            // restore is: one from before the collapse (D259) stays, unopened, for the migrator.
            let checked = umbel_store_embedded::collapse::check_collapsed(&space_dir, lock_timeout);
            let opened = match checked {
                Err(umbel_store::StoreError::MigrationRequired(what)) => Ok(Err(what)),
                checked => checked
                    .and_then(|()| {
                        stores
                            .embedded_space_under_physical_restore(space.as_str(), &_restore_guard)
                    })
                    .map(Ok),
            };
            let opened = match opened {
                Ok(opened) => opened,
                Err(error) => {
                    undo(&planned);
                    return Err(command_error(&error));
                }
            };
            (bytes, opened)
        };
        let keys = space_dir.join("store").join(KEYS_FILE);
        let mut data = json!({
            "space": space.as_str(),
            "path": path,
            "format": "store-backup.v1",
            "files": planned.len(),
            "bytes": bytes,
            "memory": memory,
            "memoryKeys": memory_keys(memory, &keys),
            "indexRetired": index_retired,
        });
        let notice = match opened {
            Ok(opened) => {
                let checks = super::store_check::run_opened(
                    workspace,
                    &opened,
                    space.as_str(),
                    now_ms,
                    loaded,
                )?;
                data["healthy"] = json!(checks.iter().all(|c| c.status != CheckStatus::Fail));
                data["checks"] = json!(checks);
                None
            }
            Err(what) => {
                data["migrationRequired"] = json!(true);
                data["checks"] = json!([]);
                Some(migration_required(space.as_str(), &what))
            }
        };
        Ok((data, notice))
    }
    #[cfg(not(feature = "store-embedded"))]
    {
        let _ = (stores, path, backup, manifest, now_ms, loaded);
        Err(crate::archive::restore_invalid(
            "physical store-backup.v1 restore requires a build with the `store-embedded` feature",
            Some("manifest.json"),
            "Rebuild umbel with `store-embedded` or restore a space-archive.v1 backup.",
        ))
    }
}

/// The warning for stores from before the collapse to one version (D259), restored as they were
/// taken: they open again only after `umbel workspace migrate`.
#[cfg(feature = "store-embedded")]
pub(super) fn migration_required(space: &str, what: &str) -> Warning {
    Warning::new(
        crate::workspace::codes::WORKSPACE_MIGRATION_REQUIRED,
        format!(
            "space `{space}`: {what}, which this umbel no longer reads; its stores were restored without their check. Run `umbel workspace migrate backup=<dir>` to move the workspace to the versions this umbel reads"
        ),
    )
}

/// Where the space's memory key file stands after a restore: `none` (no memory, no key file),
/// `present`, `missing` (memory without it) or `unused` (a key file, but no memory restored).
#[cfg(feature = "store-embedded")]
pub(super) fn memory_keys(memory: bool, keys: &Path) -> &'static str {
    match (memory, keys.is_file()) {
        (false, false) => "none",
        (true, true) => "present",
        (true, false) => "missing",
        (false, true) => "unused",
    }
}

/// The warnings a restore's result carries: a key file without memory, a retired index left out,
/// an index not rebuilt, and each check that did not pass. Memory without its keys is refused,
/// never restored with a warning (D251).
pub(super) fn restore_warnings(data: &Value, space: &str) -> Vec<Warning> {
    let mut warnings = Vec::new();
    if data["memoryKeys"] == "unused" {
        warnings.push(Warning::new(
            codes::MEMORY_KEYS_MISMATCH,
            format!("state/spaces/{space}/store/memory.keys is there but the backup holds no memory: the first memory write refuses a key file with no database, so move it aside unless memory is restored next"),
        ));
    }
    if data["indexRetired"].as_u64().unwrap_or(0) > 0 {
        warnings.push(Warning::new(
            codes::STORE_RESTORE_INDEX_RETIRED,
            "the backup's index is of a retired schema and was left out: the plugin that indexes the space writes the current one when it rebuilds (knowledge-index rebuild=true where Knowledge is loaded; umbel plugin list names the plugin)",
        ));
    }
    if let Some(err) = data["indexRebuildError"].as_str()
        && !err.is_empty()
    {
        warnings.push(Warning::new(
            codes::STORE_INDEX_REBUILD_FAILED,
            format!(
                "the archive was committed to the store, but rebuilding the search index failed ({err}): run `umbel call knowledge-index rebuild=true` to finish indexing"
            ),
        ));
    } else if data["format"] == crate::archive::ARCHIVE_FORMAT
        && data["heads"]["documents"].as_u64().unwrap_or(0) > 0
        && data["indexRebuilt"] == json!(false)
    {
        warnings.push(Warning::new(
            codes::STORE_INDEX_NOT_REBUILT,
            "the archive was committed to the store, but `knowledge-index` is not registered here, so the search index and graph were not rebuilt; if a plugin indexes this space, umbel plugin list names it, and its own command rebuilds them",
        ));
    }
    for check in data["checks"].as_array().into_iter().flatten() {
        if check["status"] == "warn" || check["status"] == "fail" {
            warnings.push(Warning::new(
                codes::STORE_RESTORE_CHECK,
                format!(
                    "{}: {}",
                    check["id"].as_str().unwrap_or_default(),
                    check["message"].as_str().unwrap_or_default()
                ),
            ));
        }
    }
    warnings
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(
                CommandError::new(
                    afd::error_codes::COMMAND_NOT_EXPOSED,
                    "store-restore is CLI-only and operator-only",
                )
                .with_suggestion(
                    "Run `umbel call store-restore path=<dir>` at the host's command line.",
                )
                .with_retryable(false),
            );
        }
        if let Some(refused) = super::operator_only(&self.workspace, &context, "store-restore") {
            return failure(refused);
        }
        let (space, _filter) = match view(&self.workspace, &input, &context) {
            Ok(view) => view,
            Err(error) => return failure(error),
        };
        let Some(path) = input.get("path").and_then(Value::as_str).map(str::to_owned) else {
            return failure(refusal(
                afd::error_codes::VALIDATION_ERROR,
                "path is required".to_owned(),
                "Name the directory store-backup wrote.",
            ));
        };
        let keys_arg = input.get("keys").and_then(Value::as_str).map(str::to_owned);

        let ws_open = Arc::clone(&self.workspace);
        let path_open = path.clone();
        let opened_manifest = blocking(move || {
            let backup = backup_source(&ws_open, &path_open)?;
            let manifest = read_store_manifest(&backup)?;
            if manifest.get("scope").and_then(Value::as_str) == Some("workspace") {
                return Err(refusal(
                    codes::STORE_BACKUP_UNSUPPORTED,
                    "the backup is a workspace backup".to_owned(),
                    "Restore it with workspace-restore, into a workspace that holds none of its files.",
                ));
            }
            Ok((backup, manifest))
        })
        .await;
        let (backup_dir, manifest) = match opened_manifest {
            Ok(pair) => pair,
            Err(error) => return failure(error),
        };

        let name = space.to_string();
        let outcome = if crate::archive::is_space_archive_manifest(&manifest) {
            crate::archive::restore::run_archive(
                Arc::clone(&self.workspace),
                Arc::clone(&self.stores),
                Weak::clone(&self.registry),
                self.loaded.get().cloned(),
                space,
                path,
                backup_dir,
                manifest,
                keys_arg,
                context,
            )
            .await
            .map(|data| (data, None))
        } else {
            if keys_arg.is_some() {
                return failure(refusal(
                    afd::error_codes::VALIDATION_ERROR,
                    "keys is only supported for space-archive.v1 backups".to_owned(),
                    "For physical store-backup.v1 restores, place memory.keys beside state/spaces/<space>/store/memory.keys.",
                ));
            }
            let workspace = Arc::clone(&self.workspace);
            let stores = Arc::clone(&self.stores);
            let loaded = self.loaded.get().cloned();
            let now = context.clock().now();
            blocking(move || {
                run_physical(
                    &workspace,
                    &stores,
                    &space,
                    &path,
                    &backup_dir,
                    &manifest,
                    now,
                    loaded.as_deref(),
                )
            })
            .await
        };

        match outcome {
            Ok((data, notice)) => {
                let mut warnings = restore_warnings(&data, &name);
                warnings.extend(notice);
                let options = ResultOptions {
                    warnings: (!warnings.is_empty()).then_some(warnings),
                    ..ResultOptions::default()
                };
                success_with(data, options)
            }
            Err(error) => failure(error),
        }
    }
}

/// `store-restore`.
pub(crate) fn store_restore(
    workspace: Arc<Workspace>,
    stores: Hub,
    registry: Weak<CommandRegistry>,
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
) -> Builtin {
    let definition = CommandDefinition::new(
        "store-restore",
        "Restore a space archive v1 into an empty space across embedded or PostgreSQL backends (rewrapping memory keys in process), or restore a D214 physical backup into an embedded space",
        vec![],
        Handler {
            workspace,
            stores,
            registry,
            loaded,
        },
    )
    .with_category("store")
    .with_returns(returns_object(
        "space, path, format, sourceKind, targetKind, files, items, bytes, heads, archiveDigest, contentDigest, memory, memoryKeys, indexRebuilt, indexRebuildError, healthy, migrationRequired and checks",
    ))
    .as_mutation()
    .with_expose(
        ExposeOptions::new()
            .with_palette(false)
            .with_mcp(false)
            .with_agent(false)
            .with_cli(true),
    );
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": {
                "space": space_property(),
                "path": {
                    "type": "string",
                    "minLength": 1,
                    "description": "The directory store-backup wrote, inside the workspace and outside state/"
                },
                "keys": {
                    "type": "string",
                    "minLength": 1,
                    "description": "Path to the memory keys the archive's live memory needs when the target does not already hold them: the source memory.keys (embedded memory, kept apart from the backup) or a keyring directory or workspace (PostgreSQL memory). A restore whose memory keys are not all supplied is refused and writes nothing"
                },
            },
            "required": ["path"],
            "additionalProperties": false,
        }),
    }
}

#[cfg(all(test, feature = "store-embedded"))]
mod tests {
    use super::*;

    #[test]
    fn occupied_treats_move_json_as_occupied_and_run_physical_suggests_store_move() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(
            dir.path().join("umbel.toml"),
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n",
        )
        .expect("write umbel.toml");
        let ws = Arc::new(Workspace::open(dir.path()).expect("open ws"));
        let stores: Hub = Arc::new(crate::store::Stores::new(Arc::clone(&ws)));
        let space = SpaceId::parse("main").unwrap();
        let space_dir = ws.layout().space_state_dir(&space);
        fs::create_dir_all(&space_dir).expect("mkdir space");
        let move_json = space_dir.join("move.json");
        fs::write(
            &move_json,
            serde_json::to_vec(&json!({
                "version": 1,
                "state": "retired",
                "moveId": "mv-restore-1",
                "targetBackend": "pg1",
                "retiredAt": "2026-12-01T00:01:00.000Z",
                "aborted": false
            }))
            .unwrap(),
        )
        .expect("write retired move.json");

        assert_eq!(occupied(&space_dir), Some(move_json));
        assert_eq!(has_store_files(&space_dir), None);

        let backup_dir = dir.path().join("bk");
        fs::create_dir_all(&backup_dir).expect("mkdir bk");
        let manifest = json!({
            "version": crate::versions::STORE_BACKUP_VERSION,
            "space": "main",
            "files": []
        });
        let err = run_physical(
            &ws,
            &stores,
            &space,
            "bk",
            &backup_dir,
            &manifest,
            1_700_000_000_000,
            None,
        )
        .expect_err("physical store-restore must refuse space with retired move.json");
        assert_eq!(err.code, codes::STORE_RESTORE_NOT_EMPTY);
        assert!(
            err.suggestion
                .as_deref()
                .is_some_and(|s| s.contains("store-move")),
            "expected store-move suggestion, got: {:?}",
            err.suggestion
        );
    }
}
