//! `plugin-manifest-upgrade` (`umbel plugin manifest-upgrade path=<dir>`; the phase 7
//! specification, section 1.7; D259): moves a plugin directory's `umbel-plugin.toml` from a retired
//! manifest version, 1 to 8, to the one version this host loads, 9.
//!
//! A manifest is its author's file, so nothing changes it unasked: without `write=true` the command
//! prints the difference and writes nothing. Each retired version reads as version 9 with no change
//! of meaning, save that version 9 checks a version 1 to 3 pipeline's exposure at seal (a warning
//! says so), so the upgrade changes `manifest_version` alone, in place, keeping every other byte;
//! before it writes, it reads the new text as version 9 and the old as its own version and refuses
//! unless the two manifests are the same. A manifest already at version 9 is left as it is.

use std::fs;
use std::path::{Path, PathBuf};

use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ResultOptions,
    Warning, failure, success_with,
};
use async_trait::async_trait;
use serde_json::{Value, json};

use super::retired::{changes_only, replace_file, with_version};
use super::{Builtin, blocking, returns_object, validation_error};
use crate::plugins::{MANIFEST_FILE, MANIFEST_VERSION, Manifest, PluginError};

fn plugin_error(error: &PluginError) -> CommandError {
    error.to_command_error()
}

fn unsafe_upgrade(file: &str, what: &str) -> CommandError {
    CommandError::new(
        crate::plugins::codes::PLUGIN_MANIFEST_INVALID,
        format!("{file} cannot be upgraded safely: {what}; nothing was changed"),
    )
    .with_suggestion(format!(
        "Set manifest_version = {MANIFEST_VERSION} by hand only if the manifest reads the same at version {MANIFEST_VERSION}; otherwise report this with the file's manifest_version line."
    ))
    .with_retryable(false)
}

/// The upgrade of the manifest in `dir`, written when `write`, and its warnings.
fn upgrade(dir: &Path, write: bool) -> Result<(Value, Vec<Warning>), CommandError> {
    let path = dir.join(MANIFEST_FILE);
    let file = path.display().to_string();
    let text = fs::read_to_string(&path).map_err(|error| {
        CommandError::new(
            crate::plugins::codes::PLUGIN_NOT_FOUND,
            format!("{file} cannot be read: {error}"),
        )
        .with_suggestion("Pass path=<dir>: the plugin directory that holds umbel-plugin.toml.")
        .with_retryable(false)
    })?;
    // The old manifest must be valid in its own version: its author fixes it first, with the old
    // reader's message.
    let old = Manifest::parse_retired(&text, &file).map_err(|e| plugin_error(&e))?;
    let from = old.manifest_version;
    if from == MANIFEST_VERSION {
        return Ok((
            json!({
                "path": file,
                "from": from,
                "to": MANIFEST_VERSION,
                "changed": false,
                "written": false,
                "difference": "",
            }),
            Vec::new(),
        ));
    }
    let Some(new_text) = with_version(&text, "manifest_version", from, MANIFEST_VERSION) else {
        return Err(unsafe_upgrade(
            &file,
            "manifest_version is not one plain `manifest_version = <n>` line before the first table",
        ));
    };
    if !changes_only(&text, &new_text, "manifest_version", MANIFEST_VERSION) {
        return Err(unsafe_upgrade(
            &file,
            "the rewrite would change more than manifest_version",
        ));
    }
    let mut new = Manifest::parse(&new_text, &file).map_err(|e| plugin_error(&e))?;
    new.manifest_version = from;
    if new != old {
        return Err(unsafe_upgrade(
            &file,
            &format!(
                "manifest version {from} would not read the same at version {MANIFEST_VERSION}"
            ),
        ));
    }
    let difference = text
        .lines()
        .zip(new_text.lines())
        .enumerate()
        .filter(|(_, (before, after))| before != after)
        .map(|(index, (before, after))| format!("@@ line {}\n-{before}\n+{after}", index + 1))
        .collect::<Vec<_>>()
        .join("\n");
    if write {
        replace_file(&path, &new_text, "upgrading").map_err(|error| {
            CommandError::new(
                afd::error_codes::INTERNAL_ERROR,
                format!("{file} cannot be written: {error}"),
            )
            .with_suggestion("Check the directory's permissions, then run the command again.")
        })?;
    }
    // The one rule that differs: versions 1 to 3 left a pipeline's exposure unchecked, and
    // version 9 checks it at seal against its steps, which may be other plugins' commands.
    let warnings = if from <= 3 && !old.pipelines.is_empty() {
        vec![Warning::new(
            crate::plugins::codes::PLUGIN_MANIFEST_INVALID,
            format!(
                "{file}: manifest version {from} left each pipeline's exposure unchecked; version {MANIFEST_VERSION} checks it when the host seals, and refuses a pipeline exposed to an interface one of its steps is not. Its steps may be other plugins' commands, so start the host in each workspace that enables this plugin after the upgrade: it names a pipeline it refuses, whose expose you then narrow."
            ),
        )]
    } else {
        Vec::new()
    };
    Ok((
        json!({
            "path": file,
            "from": from,
            "to": MANIFEST_VERSION,
            "changed": true,
            "written": write,
            "difference": difference,
        }),
        warnings,
    ))
}

struct Handler;

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        let Some(path) = input
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
        else {
            return failure(validation_error(
                "path is required".to_owned(),
                "Pass path=<dir>: the plugin directory that holds umbel-plugin.toml.",
            ));
        };
        let dir = PathBuf::from(path);
        let write = input.get("write").and_then(Value::as_bool).unwrap_or(false);
        match blocking(move || upgrade(&dir, write)).await {
            Ok((data, warnings)) => success_with(
                data,
                ResultOptions {
                    warnings: (!warnings.is_empty()).then_some(warnings),
                    ..ResultOptions::default()
                },
            ),
            Err(error) => failure(error),
        }
    }
}

/// `plugin-manifest-upgrade`: reads and may write a file, so only the CLI reaches it.
pub(crate) fn plugin_manifest_upgrade() -> Builtin {
    let definition = CommandDefinition::new(
        "plugin-manifest-upgrade",
        "Move a plugin directory's umbel-plugin.toml from a retired manifest version (1 to 8) to version 9, the one this umbel loads: prints the changed line, and writes it only with write=true. The manifest must read the same at version 9, or nothing is written",
        vec![],
        Handler,
    )
    .with_category("plugins")
    .with_returns(returns_object(
        "path, from, to, changed, written and difference (each changed line, before and after)",
    ))
    .as_mutation()
    .with_expose(super::cli_only());
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "The plugin directory, the one that holds umbel-plugin.toml"
                },
                "write": {
                    "type": "boolean",
                    "description": "Write the upgraded manifest; without it nothing is written. Default false"
                },
            },
            "required": ["path"],
            "additionalProperties": false,
        }),
    }
}
