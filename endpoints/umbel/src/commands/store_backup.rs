//! `store-backup`: portable space archive v1 (`space-archive.v1.json`) from a consistent
//! snapshot, with no write freeze, working across embedded and PostgreSQL backends (phase 6
//! specification, sections 2.2 and 6.2).
//!
//! Also retains [`copy_space`] (under `store-embedded`) for `workspace-backup`'s physical
//! embedded workspace copy (D214).

#[cfg(feature = "store-embedded")]
use super::backup_files::backup_destination;
use super::backup_files::refusal;
use super::backup_live::live_warnings;
use super::store_common::{space_property, view};
use super::{Builtin, blocking, returns_object};
#[cfg(feature = "store-embedded")]
use crate::store::command_error;
use crate::store::{Hub, codes};
use crate::workspace::Workspace;
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    ResultOptions, Warning, failure, success, success_with,
};
use async_trait::async_trait;
use serde_json::{Value, json};
#[cfg(feature = "store-embedded")]
use std::fs;
#[cfg(feature = "store-embedded")]
use std::path::{Path, PathBuf};
use std::sync::Arc;
#[cfg(feature = "store-embedded")]
use umbel_store::{MemoryStore, StoreError};

struct Handler {
    workspace: Arc<Workspace>,
    stores: Hub,
}

/// The destination helper reused by `workspace-backup`.
#[cfg(feature = "store-embedded")]
pub(super) fn destination(workspace: &Workspace, path: &str) -> Result<PathBuf, CommandError> {
    backup_destination(workspace, path)
}

/// What [`copy_space`] wrote: each file by its name in the copy, and whether memory is in it.
#[cfg(feature = "store-embedded")]
pub(super) struct SpaceCopy {
    pub(super) files: Vec<(String, PathBuf)>,
    pub(super) memory: bool,
}

/// Copy an embedded `space`'s physical stores into `target`, a new directory: `store.sqlite3`
/// with `VACUUM INTO`, memory's stripped copy, and the index's live files, all while holding the
/// index's writer lock so no indexer commits or merges meanwhile, in a frozen space too. Caller
/// must have reconciled `space` before acquiring `lock_space_for_backup` so this path never
/// triggers exclusive move transitions while holding shared `move.lock` (D214 / D240).
#[cfg(feature = "store-embedded")]
pub(super) fn copy_space(
    stores: &Hub,
    space: &str,
    target: &Path,
    backup_guard: &umbel_store_embedded::SpaceBackupGuard,
) -> Result<SpaceCopy, CommandError> {
    let opened = stores
        .embedded_space_for_backup(space, backup_guard)
        .map_err(|e| command_error(&e))?;
    let (Some(sqlite), Some(tantivy), Some(sqlite_memory)) = (
        opened.sqlite.as_ref(),
        opened.tantivy.as_ref(),
        opened.sqlite_memory.as_ref(),
    ) else {
        return Err(command_error(&StoreError::Unsupported(
            "workspace-backup copies embedded SQLite/Tantivy spaces only; use store-backup for PostgreSQL space archives".to_owned(),
        )));
    };
    let writer = tantivy
        .writer_for_backup(backup_guard)
        .map_err(|e| command_error(&e))?;
    let created = target
        .parent()
        .map_or(Ok(()), fs::create_dir_all)
        .and_then(|()| crate::archive::create_dir_0700(target));
    if let Err(e) = created {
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
        #[cfg(windows)]
        umbel_windows::security::ensure_owner_only_dir(&index_dir)
            .map_err(|e| io(&index_dir, e))?;
        #[cfg(not(windows))]
        fs::create_dir_all(&index_dir).map_err(|e| io(&index_dir, e))?;
        for name in tantivy.live_files().map_err(|e| command_error(&e))? {
            let from = tantivy.path().join(&name);
            let to = index_dir.join(&name);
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
    drop(writer);
    if outcome.is_err() {
        let _ = fs::remove_dir_all(target);
    }
    outcome
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(
                CommandError::new(
                    afd::error_codes::COMMAND_NOT_EXPOSED,
                    "store-backup is CLI-only and operator-only",
                )
                .with_suggestion(
                    "Run `umbel call store-backup path=<dir>` at the host's command line.",
                )
                .with_retryable(false),
            );
        }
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
        let require_quiet = input
            .get("requireQuiet")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let workspace = Arc::clone(&self.workspace);
        let stores = Arc::clone(&self.stores);
        let now = chrono::DateTime::from_timestamp_millis(context.clock().now())
            .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            .unwrap_or_default();
        match blocking(move || {
            crate::archive::backup::run(&workspace, &stores, &space, &path, &now, require_quiet)
        })
        .await
        {
            Ok(data) => {
                let mut warnings = Vec::new();
                if data["memory"] == json!(true) {
                    let message = if data["backendKind"] == json!("postgres") {
                        "The archive holds sealed memory without epoch keys, which no store-backup copies: keep the keyring backed up separately, or the memory in it cannot be read."
                    } else {
                        "The archive holds sealed memory without memory.keys, which no store-backup copies: back the key file up yourself, after this backup, or the memory in it cannot be read."
                    };
                    warnings.push(Warning::new(codes::MEMORY_KEYS_NOT_BACKED_UP, message));
                }
                warnings.extend(live_warnings(&data["live"]));
                if warnings.is_empty() {
                    success(data)
                } else {
                    let options = ResultOptions {
                        warnings: Some(warnings),
                        ..ResultOptions::default()
                    };
                    success_with(data, options)
                }
            }
            Err(error) => failure(error),
        }
    }
}

/// `store-backup`.
pub(crate) fn store_backup(workspace: Arc<Workspace>, stores: Hub) -> Builtin {
    let definition = CommandDefinition::new(
        "store-backup",
        "Write a portable space archive v1 from a consistent snapshot without freezing writes; knowledge is stored in plaintext and memory stays sealed without keys",
        vec![],
        Handler { workspace, stores },
    )
    .with_category("store")
    .with_returns(returns_object(
        "space, path, format, backend, backendKind, files, items, bytes, manifest, digest, heads, memory, keys, plaintextKnowledge, disclosure and live",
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
                    "description": "A new directory inside the workspace, outside state/; it must not exist"
                },
                "requireQuiet": {
                    "type": "boolean",
                    "default": false,
                    "description": "Refuse with retryable WORKSPACE_LIVE unless server presence is none at both start and end"
                },
            },
            "required": ["path"],
            "additionalProperties": false,
        }),
    }
}
