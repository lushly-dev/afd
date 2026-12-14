//! `workspace-migrate` (`umbel workspace migrate backup=<dir>`; the phase 7 specification, section
//! 1.4; D213, D259; [#1931](https://github.com/lushly-dev/afd/issues/1931)): moves a workspace
//! holding a retired version of a shape to the one version this host reads. It takes
//! `workspace-backup`'s copy into `backup` first (D214 (3), [#1772](https://github.com/lushly-dev/afd/issues/1772)),
//! and the old `umbel.toml` beside its manifest (a downgrade puts it back), then rewrites what it
//! migrates.
//!
//! The shapes it migrates: the configuration, versions 1 to 9 to version 10, and what
//! `super::collapse` moves under `state/` (events, envelopes, proposals, memory records and the
//! host's cursors). Each retired
//! version reads as version 10 with no change of meaning, so the migration changes
//! `config_version` alone, in place, keeping every other byte of `umbel.toml`; before it writes,
//! it reads the new file as version 10 and the old one as its own version and refuses unless the
//! two read the same. A plugin manifest is its author's file, not the deployer's: the migrator
//! never rewrites one, and warns of each plugin directory whose manifest is retired
//! (`plugin manifest-upgrade`, section 1.7).
//!
//! A workspace with nothing to migrate is left as it is: nothing copied, nothing written. A
//! version it does not know, newer or unknown, is refused with `WORKSPACE_VERSION_UNKNOWN`, and
//! any refusal leaves the workspace untouched. It is the operator's, on the command line: the host
//! cannot open a workspace that needs it, so the CLI runs it without sealing one.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ResultOptions,
    Warning, failure, success_with,
};
use async_trait::async_trait;
use serde_json::{Value, json};
use toml::Table;

use super::retired::{changes_only, replace_file, with_version};
use super::{Builtin, blocking, returns_object};
use crate::plugins::{
    MANIFEST_FILE, MANIFEST_VERSION, RETIRED_MANIFEST_VERSIONS, ResolvedSource, resolve_source,
};
use crate::workspace::{
    CONFIG_VERSION, ConfigFile, FoundBy, Layout, Located, RETIRED_CONFIG_VERSIONS, Workspace,
    WorkspaceError,
};

/// What one run did: the shapes it migrated, the backup it took first, and the warnings.
struct Outcome {
    data: Value,
    warnings: Vec<Warning>,
}

fn workspace_error(error: &WorkspaceError) -> CommandError {
    error.to_command_error()
}

fn unsafe_migration(what: &str) -> CommandError {
    CommandError::new(
        crate::workspace::codes::WORKSPACE_CONFIG_INVALID,
        format!("umbel.toml cannot be migrated safely: {what}; nothing was changed"),
    )
    .with_suggestion(
        "Edit config_version by hand only if you know the file reads the same at version 10; otherwise report this with the file's config_version line.",
    )
    .with_retryable(false)
}

/// The configuration version `table` declares, or `WORKSPACE_VERSION_UNKNOWN`.
fn declared_version(table: &Table) -> Result<u32, CommandError> {
    let unknown = |what: String| workspace_error(&WorkspaceError::version_unknown(what));
    match table.get("config_version") {
        None => Err(unknown("umbel.toml declares no config_version".to_owned())),
        Some(toml::Value::Integer(found)) => u32::try_from(*found)
            .ok()
            .filter(|version| {
                *version == CONFIG_VERSION || RETIRED_CONFIG_VERSIONS.contains(version)
            })
            .ok_or_else(|| {
                unknown(format!(
                    "umbel.toml has config_version {found}, which this umbel does not know"
                ))
            }),
        Some(other) => Err(unknown(format!(
            "umbel.toml's config_version is `{other}`, not an integer"
        ))),
    }
}

/// A warning for each enabled plugin directory whose manifest is of a retired version: the
/// migrated workspace will not load it until its author, or the deployer, upgrades it.
fn retired_manifests(root: &Path, config: &crate::workspace::Config) -> Vec<Warning> {
    let mut warnings = Vec::new();
    for instance in &config.plugins.instances {
        let Ok(ResolvedSource::Directory { dir }) =
            resolve_source(root, &instance.id, instance.source.as_deref(), None)
        else {
            continue;
        };
        let Ok(text) = fs::read_to_string(dir.join(MANIFEST_FILE)) else {
            continue;
        };
        let Ok(table) = text.parse::<Table>() else {
            continue;
        };
        let Some(found) = table
            .get("manifest_version")
            .and_then(toml::Value::as_integer)
            .and_then(|found| u32::try_from(found).ok())
            .filter(|found| RETIRED_MANIFEST_VERSIONS.contains(found))
        else {
            continue;
        };
        let shown = dir.display().to_string();
        warnings.push(Warning::new(
            crate::plugins::codes::MANIFEST_VERSION_RETIRED,
            format!(
                "plugins.{}: {shown}/{MANIFEST_FILE} is manifest version {found}, which this umbel no longer loads; the migrator never rewrites a plugin's manifest. Run `umbel plugin manifest-upgrade path={shown}` to see the change, then again with write=true to write manifest version {MANIFEST_VERSION}.",
                instance.id
            ),
        ));
    }
    warnings
}

/// Write `text` to `path`, a new file only this user may read, and sync it.
fn write_private(path: &Path, text: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()
}

/// The migration of the workspace at `root`, backing it up into `backup` first.
fn migrate(root: &Path, backup: &str, now: &str) -> Result<Outcome, CommandError> {
    let layout = Layout::new(root);
    let path = layout.config_file();
    let text = fs::read_to_string(&path).map_err(|error| {
        workspace_error(&match error.kind() {
            std::io::ErrorKind::NotFound => {
                WorkspaceError::not_found(format!("{} holds no umbel.toml", root.display()))
            }
            _ => WorkspaceError::unwritable(&path, error),
        })
    })?;
    // The version first, from the TOML alone: an unknown one is refused before anything opens.
    let table: Table = text.parse().map_err(|error: toml::de::Error| {
        workspace_error(&WorkspaceError::config_syntax(error.message()))
    })?;
    let from = declared_version(&table)?;
    // The old file must read as its own version did: an invalid one is the deployer's to fix
    // first, with the old reader's message.
    let located = Located {
        root: root.to_path_buf(),
        found_by: FoundBy::Flag,
    };
    let workspace = Workspace::open_for_migration(&located).map_err(|e| workspace_error(&e))?;
    let mut warnings = retired_manifests(root, workspace.config());
    let new_text = if from == CONFIG_VERSION {
        None
    } else {
        Some(migrated_config(root, &workspace, &text, from)?)
    };
    // The copy comes first (D214 (3)), and `workspace-backup` copies embedded spaces only. A
    // workspace with a PostgreSQL space is refused for good (phase 7 section 1 item 10): no
    // preview shipped one.
    let on_postgres: Vec<&str> = workspace
        .config()
        .backends
        .space_backends
        .iter()
        .map(|(space, _)| space.as_str())
        .collect();
    // What a sealed host checks before it touches `state/`, which this path opens without: a
    // real directory, and no host-state move begun or finished (the backup would write there).
    let state_dir = workspace.layout().state_dir();
    match fs::symlink_metadata(&state_dir) {
        Ok(meta) if !meta.file_type().is_dir() => {
            return Err(workspace_error(&WorkspaceError::unwritable(
                &state_dir,
                "state path exists and is not a directory; nothing was changed",
            )));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(workspace_error(&WorkspaceError::unwritable(
                &state_dir, error,
            )));
        }
    }
    // Everything the collapse would move is read and checked before anything is copied: the
    // journal, every space's event stream and every embedded space's stores, whatever backend
    // the other spaces use.
    let collapse = super::collapse::plan(&workspace)?;
    if new_text.is_none() && collapse.is_empty() {
        // Nothing here to move. A PostgreSQL space's rows are not read by this command; one the
        // host refuses as retired takes the route the refusal below names.
        return Ok(Outcome {
            data: json!({
                "migrated": [],
                "backup": Value::Null,
                "configVersion": CONFIG_VERSION,
            }),
            warnings,
        });
    }
    if !on_postgres.is_empty() {
        return Err(crate::store::command_error(
            &umbel_store::StoreError::Unsupported(format!(
                "umbel workspace migrate takes workspace-backup's copy first, which holds embedded SQLite/Tantivy spaces only, and space(s) {} are on PostgreSQL; nothing was changed",
                on_postgres.join(", ")
            )),
        )
        .with_suggestion(
            "umbel workspace migrate moves embedded workspaces only: move each PostgreSQL space to the embedded store with `umbel call store-move` from the umbel that last ran this workspace, then run umbel workspace migrate again.",
        ));
    }
    crate::backends::state::check_single_mode_markers(&workspace)
        .map_err(|error| error.to_command_error())?;
    let workspace = Arc::new(workspace);
    let stores: crate::store::Hub = Arc::new(crate::store::Stores::new(Arc::clone(&workspace)));
    // Resolved before the backup creates it, which a second resolution would refuse.
    let target = super::store_backup::destination(&workspace, backup)?;
    // D270: pre-migration backups require a quiet workspace (`requireQuiet: true`), refusing with
    // retryable `WORKSPACE_LIVE` if a live server is detected or unjournaled writes occur.
    let taken = super::workspace_backup::backup(&workspace, &stores, backup, now, true)?;
    drop(stores);
    // The backup's manifest names umbel.toml by its digest alone; a downgrade needs the file
    // itself, so the old one goes beside the manifest (restore reads only what it lists). Should
    // that write fail, the copy goes too, so the same command can run again.
    let kept = target.join("umbel.toml");
    write_private(&kept, &text).map_err(|error| {
        let _ = fs::remove_dir_all(&target);
        workspace_error(&WorkspaceError::unwritable(&kept, error))
    })?;
    // Once the collapse has written, the backup stays: it holds the workspace as it was.
    let kept_backup = |mut error: CommandError| {
        error.message = format!(
            "{} The backup in {} holds the workspace as it was before this run.",
            error.message,
            target.display()
        );
        error
    };
    if !collapse.is_empty() {
        super::collapse::apply(&workspace).map_err(kept_backup)?;
    }
    let mut migrated = Vec::new();
    if let Some(new_text) = &new_text {
        replace_file(&path, new_text, "migrating").map_err(|error| {
            let error = workspace_error(&WorkspaceError::unwritable(&path, error));
            if collapse.is_empty() {
                // Nothing was written yet: the copy goes too, so the same command can run again.
                let _ = fs::remove_dir_all(&target);
                error
            } else {
                kept_backup(error)
            }
        })?;
        migrated.push(json!({
            "shape": "workspace-config",
            "file": "umbel.toml",
            "from": from,
            "to": CONFIG_VERSION,
        }));
    }
    migrated.extend(collapse.migrated());
    warnings.extend(super::workspace_backup::warnings(&taken));
    Ok(Outcome {
        data: json!({
            "migrated": migrated,
            "backup": taken,
            "configVersion": CONFIG_VERSION,
        }),
        warnings,
    })
}

/// `umbel.toml` at configuration version 10, read the same as `text` at version `from`.
fn migrated_config(
    root: &Path,
    workspace: &Workspace,
    text: &str,
    from: u32,
) -> Result<String, CommandError> {
    let Some(new_text) = with_version(text, "config_version", from, CONFIG_VERSION) else {
        return Err(unsafe_migration(
            "config_version is not one plain `config_version = <n>` line before the first table",
        ));
    };
    if !changes_only(text, &new_text, "config_version", CONFIG_VERSION) {
        return Err(unsafe_migration(
            "the rewrite would change more than config_version",
        ));
    }
    // A key reserved at the old version had no effect there; one version 10 reads (or refuses)
    // would change what the file means. The deployer removes it first, which keeps the meaning.
    let reserved_before = ConfigFile::parse_retired(text)
        .map_err(|e| workspace_error(&e))?
        .scan_keys()
        .reserved;
    let reserved_after = ConfigFile::parse_retired(&new_text)
        .map_err(|e| workspace_error(&e))?
        .scan_keys()
        .reserved;
    if let Some(key) = reserved_before
        .iter()
        .find(|key| !reserved_after.contains(key))
    {
        return Err(workspace_error(&WorkspaceError::config_invalid(
            key,
            format!(
                "is reserved at configuration version {from}, where it has no effect, and version {CONFIG_VERSION} reads it; nothing was changed. Remove it, which keeps what the file means, then migrate"
            ),
        )));
    }
    // The new file must read as the old one did: the same configuration, the same call limits.
    let new_file = ConfigFile::parse(&new_text).map_err(|e| workspace_error(&e))?;
    let new_calls = new_file.call_limits().map_err(|e| workspace_error(&e))?;
    let mut new_config = new_file
        .into_config(root)
        .map_err(|e| workspace_error(&e))?;
    new_config.version = workspace.config().version;
    if new_config != *workspace.config() || new_calls != workspace.call_limits() {
        return Err(unsafe_migration(&format!(
            "configuration version {from} would not read the same at version {CONFIG_VERSION}"
        )));
    }
    Ok(new_text)
}

struct Migrate {
    root: PathBuf,
    /// The opened workspace when a sealed host runs the command, for the operator rule; `None`
    /// on the command line, whose caller is the operator.
    workspace: Option<Arc<Workspace>>,
}

#[async_trait]
impl CommandHandler for Migrate {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if let Some(workspace) = &self.workspace
            && let Some(refused) = super::operator_only(workspace, &context, "workspace-migrate")
        {
            return failure(refused);
        }
        let Some(backup) = input
            .get("backup")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .map(str::to_owned)
        else {
            return failure(
                CommandError::new(
                    afd::error_codes::VALIDATION_ERROR,
                    "backup is required: the new directory the workspace is backed up into first",
                )
                .with_suggestion("Run `umbel workspace migrate backup=<dir>` with a new directory inside the workspace, outside state/."),
            );
        };
        let root = self.root.clone();
        let now = super::workspace_backup::now_text(&context);
        match blocking(move || migrate(&root, &backup, &now)).await {
            Ok(outcome) => success_with(
                outcome.data,
                ResultOptions {
                    warnings: (!outcome.warnings.is_empty()).then_some(outcome.warnings),
                    ..ResultOptions::default()
                },
            ),
            Err(error) => failure(error),
        }
    }
}

/// `workspace-migrate` for the workspace at `root`; `workspace` is the opened one when a sealed
/// host registers it.
pub(crate) fn workspace_migrate(root: PathBuf, workspace: Option<Arc<Workspace>>) -> Builtin {
    let definition = CommandDefinition::new(
        "workspace-migrate",
        "Move a workspace holding a retired version of a shape to the one version this umbel reads: check everything first, back it up into a new directory with workspace-backup, then rewrite umbel.toml's config_version (1 to 9 become 10), the journal's envelope and event-version stamps, each space's event stream (events 0 to 4 become 5, cursors 0 become 2) and cursor files (version 0 becomes version 1 holding cursor version 2 at the same position) and each declared embedded space's stores (provenance envelopes 0 to 4 become 5, proposals 1 to 4 become 5, memory records 1 and 2 become 3, store traits 5), each read the same. Changes nothing when the workspace is current, refuses a version it does not know, and refuses a workspace with a PostgreSQL space while anything needs moving",
        vec![],
        Migrate { root, workspace },
    )
    .with_category("workspace")
    .with_returns(returns_object(
        "migrated (each shape, file, from and to, with count for the shapes counted by line, row or file: event, provenance-envelope, proposal, memory-record, cursor and cursor-file), backup (what workspace-backup returned, or null when nothing was migrated) and configVersion",
    ))
    .as_mutation()
    .with_expose(super::cli_only());
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": {
                "backup": {
                    "type": "string",
                    "minLength": 1,
                    "description": "A new directory inside the workspace, outside state/, that workspace-backup writes before anything is migrated; it must not exist. Unused when nothing needs migrating"
                },
            },
            "required": ["backup"],
            "additionalProperties": false,
        }),
    }
}
