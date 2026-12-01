//! `store-backup`: a consistent copy of a space's stores, with a manifest of digests.
//!
//! The copy holds the index writer, so no indexer commits or merges during it; the database is
//! copied with `VACUUM INTO`. `store-restore` puts it back (D214).

use super::backup_files::{digest, refusal};
use super::store_common::{space_property, view};
use super::{Builtin, blocking, returns_object};
use crate::store::{Hub, codes, command_error};
use crate::workspace::Workspace;
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    ResultOptions, Warning, failure, success, success_with,
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use umbel_store::{MemoryStore, StoreError};

struct Handler {
    workspace: Arc<Workspace>,
    stores: Hub,
}

/// The destination: relative to the workspace (or absolute inside it), without `..`, not
/// existing, and whose parent exists inside the workspace once resolved.
pub(super) fn destination(workspace: &Workspace, path: &str) -> Result<PathBuf, CommandError> {
    let invalid = |why: &str| {
        refusal(
            afd::error_codes::VALIDATION_ERROR,
            format!("path `{path}` {why}"),
            "Name a new directory inside the workspace, such as backups/2026-11-01.",
        )
    };
    if path.is_empty() || path.chars().any(char::is_control) {
        return Err(invalid("is empty or holds a control character"));
    }
    let given = Path::new(path);
    if given
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(invalid("must not hold a `..` segment"));
    }
    let root = workspace.root().canonicalize().map_err(|e| {
        invalid(&format!(
            "cannot be resolved: the workspace is unreadable ({e})"
        ))
    })?;
    let target = if given.is_absolute() {
        given.to_path_buf()
    } else {
        root.join(given)
    };
    // The parent need not exist yet (`backups/2026-11-01`): the deepest ancestor that does must
    // be inside the workspace and outside `state/`, and nothing below it can be a link yet.
    let parent = target
        .parent()
        .ok_or_else(|| invalid("has no parent directory"))?;
    let mut existing = parent;
    let mut missing: Vec<&std::ffi::OsStr> = Vec::new();
    while !existing.exists() {
        missing.push(
            existing
                .file_name()
                .ok_or_else(|| invalid("cannot be resolved"))?,
        );
        existing = existing
            .parent()
            .ok_or_else(|| invalid("cannot be resolved"))?;
    }
    let mut parent = existing
        .canonicalize()
        .map_err(|_| invalid("cannot be resolved"))?;
    for part in missing.into_iter().rev() {
        parent.push(part);
    }
    if !parent.starts_with(&root) || parent.starts_with(root.join("state")) {
        return Err(invalid("must be inside the workspace and outside state/"));
    }
    let target = parent.join(target.file_name().ok_or_else(|| invalid("has no name"))?);
    if target.exists() {
        return Err(refusal(
            codes::STORE_BACKUP_EXISTS,
            format!("path `{path}` already exists"),
            "Name a directory that does not exist; a backup is written to a new one.",
        ));
    }
    Ok(target)
}

/// What [`copy_space`] wrote: each file by its name in the copy, and whether memory is in it.
pub(super) struct SpaceCopy {
    pub(super) files: Vec<(String, PathBuf)>,
    pub(super) memory: bool,
}

/// Copy `space`'s stores into `target`, a new directory: `store.sqlite3` with `VACUUM INTO`,
/// memory's stripped copy, and the index's live files, all while holding the index writer so no
/// indexer commits or merges meanwhile. On failure the directory is removed.
pub(super) fn copy_space(
    stores: &Hub,
    space: &str,
    target: &Path,
) -> Result<SpaceCopy, CommandError> {
    let opened = stores.space(space).map_err(|e| command_error(&e))?;
    let (Some(sqlite), Some(tantivy), Some(sqlite_memory)) = (
        opened.sqlite.as_ref(),
        opened.tantivy.as_ref(),
        opened.sqlite_memory.as_ref(),
    ) else {
        return Err(command_error(&StoreError::Unsupported(
            "store-backup copies embedded SQLite/Tantivy spaces; PostgreSQL archive backup arrives in phase 6 step 6".to_owned(),
        )));
    };
    // Hold the index writer for the whole copy: no indexer commits or merges meanwhile.
    let mut writer = opened.index.writer().map_err(|e| command_error(&e))?;
    // Created here, before the copy whose failure removes it, so a failure never removes a
    // directory another backup to the same path made first.
    let created = target
        .parent()
        .map_or(Ok(()), fs::create_dir_all)
        .and_then(|()| fs::create_dir(target));
    if let Err(e) = created {
        writer.abort();
        return Err(if e.kind() == std::io::ErrorKind::AlreadyExists {
            refusal(
                codes::STORE_BACKUP_EXISTS,
                format!("{} already exists", target.display()),
                "Name a directory that does not exist; a backup is written to a new one.",
            )
        } else {
            command_error(&StoreError::Io(format!("{}: {e}", target.display())))
        });
    }
    let outcome = (|| -> Result<SpaceCopy, CommandError> {
        let io = |what: &Path, e: std::io::Error| {
            command_error(&StoreError::Io(format!("{}: {e}", what.display())))
        };
        let mut files: Vec<(String, PathBuf)> = Vec::new();
        let database = target.join("store.sqlite3");
        sqlite.backup_to(&database).map_err(|e| command_error(&e))?;
        files.push(("store.sqlite3".to_owned(), database));
        // The memory store's stripped copy (phase 3 section 5.4): sealed blobs, no index and
        // never the key file. Nothing to copy before the first memory write.
        let memory = match sqlite_memory.backup(target) {
            Ok(receipt) => {
                files.push((umbel_store_embedded::MEMORY_FILE.to_owned(), receipt.file));
                true
            }
            Err(StoreError::NotProvisioned) => false,
            Err(error) => return Err(command_error(&error)),
        };
        let index_dir = target
            .join("index")
            .join(umbel_store_embedded::INDEX_SCHEMA_DIR);
        fs::create_dir_all(&index_dir).map_err(|e| io(&index_dir, e))?;
        for name in tantivy.live_files().map_err(|e| command_error(&e))? {
            let from = tantivy.path().join(&name);
            let to = index_dir.join(&name);
            // tantivy names the delete file of a segment whose last delete pass removed nothing
            // in `meta.json` without writing it; every other listed file must exist.
            if !from.exists() && name.extension().is_some_and(|ext| ext == "del") {
                continue;
            }
            fs::copy(&from, &to).map_err(|e| io(&from, e))?;
            files.push((
                format!(
                    "index/{}/{}",
                    umbel_store_embedded::INDEX_SCHEMA_DIR,
                    name.display()
                ),
                to,
            ));
        }
        Ok(SpaceCopy { files, memory })
    })();
    writer.abort();
    drop(writer);
    if outcome.is_err() {
        let _ = fs::remove_dir_all(target);
    }
    outcome
}

fn run(
    workspace: &Workspace,
    stores: &Hub,
    space: &str,
    path: &str,
    now: &str,
) -> Result<Value, CommandError> {
    let target = destination(workspace, path)?;
    let SpaceCopy { files, memory } = copy_space(stores, space, &target)?;
    let outcome = (|| -> Result<Value, CommandError> {
        let mut listed = Vec::new();
        let mut bytes = 0u64;
        for (name, file) in &files {
            let (sha256, size) = digest(file)?;
            bytes += size;
            listed.push(json!({ "path": name, "bytes": size, "sha256": sha256 }));
        }
        let mut manifest = json!({
            "version": crate::versions::STORE_BACKUP_VERSION,
            "space": space,
            "createdAt": now,
            "files": listed,
        });
        if memory {
            manifest["memoryKeys"] = json!("excluded");
            manifest["memoryFts"] = json!("excluded");
        }
        let manifest_path = target.join("manifest.json");
        fs::write(
            &manifest_path,
            serde_json::to_vec_pretty(&manifest).unwrap_or_default(),
        )
        .map_err(|e| command_error(&StoreError::Io(format!("{}: {e}", manifest_path.display()))))?;
        Ok(json!({
            "space": space,
            "path": path,
            "files": files.len(),
            "bytes": bytes,
            "manifest": "manifest.json",
            "memory": memory,
        }))
    })();
    if outcome.is_err() {
        let _ = fs::remove_dir_all(&target);
    }
    outcome
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if let Some(refused) = super::operator_only(&self.workspace, &context, "store-backup") {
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
                "Name a new directory inside the workspace.",
            ));
        };
        let workspace = Arc::clone(&self.workspace);
        let stores = Arc::clone(&self.stores);
        let space = space.to_string();
        let now = chrono::DateTime::from_timestamp_millis(context.clock().now())
            .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            .unwrap_or_default();
        match blocking(move || run(&workspace, &stores, &space, &path, &now)).await {
            Ok(data) if data["memory"] == json!(true) => {
                let warning = Warning::new(
                    codes::MEMORY_KEYS_NOT_BACKED_UP,
                    "The copy holds memory.sqlite3 without memory.keys, which no store-backup copies: back the key file up yourself, after this copy, or the memory in it cannot be read.",
                );
                let options = ResultOptions {
                    warnings: Some(vec![warning]),
                    ..ResultOptions::default()
                };
                success_with(data, options)
            }
            Ok(data) => success(data),
            Err(error) => failure(error),
        }
    }
}

/// `store-backup`.
pub(crate) fn store_backup(workspace: Arc<Workspace>, stores: Hub) -> Builtin {
    let definition = CommandDefinition::new(
        "store-backup",
        "Copy a space's stores into a new directory inside the workspace, with a manifest of SHA-256 digests; memory is copied without its key file and index",
        vec![],
        Handler { workspace, stores },
    )
    .with_category("store")
    .with_returns(returns_object("space, path, files, bytes and manifest"))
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
                    "description": "A new directory inside the workspace, outside state/; it must not exist"
                },
            },
            "required": ["path"],
            "additionalProperties": false,
        }),
    }
}
