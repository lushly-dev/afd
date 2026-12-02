//! `init [<dir>] [--name <name>] [--plugins <list>] [--dry-run]`: create a workspace (#3700).
//!
//! `init` is a CLI verb, never a registry command: it runs before any workspace exists, so there
//! is no host to serve it, and it writes a file at a path the caller names, which stays off MCP
//! for the reason `skill-export` does. `--plugins` resolves each name against the plugins this
//! binary compiles in, so every binary built on [`run_as`](super::run_as) gets it and each
//! refuses a plugin it does not have. The workspace it writes is local and single-person, so each
//! enabled plugin's write grants are allowed for the default space (the owner's decision 4). It
//! never changes an existing `umbel.toml`, hosted or not: an agent can always run it again safely.

use std::path::Path;

use afd::error_codes;
use serde_json::{Value, json};

use super::Writers;
use crate::HostBuilder;
use crate::plugins::{CompiledCatalog, Manifest, codes as plugin_codes, needs_allow_list};
use crate::workspace::{InitPlugin, Layout, Workspace, WorkspaceError, codes, init_config};

/// What `init` was asked.
pub(super) struct Request<'a> {
    pub dir: &'a Path,
    pub name: Option<&'a str>,
    pub plugins: &'a [String],
    pub dry_run: bool,
    pub bin_name: &'a str,
}

/// Run `init`; the exit code.
pub(super) fn run(
    request: &Request<'_>,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
    writers: &mut Writers<'_>,
) -> i32 {
    let dir = std::path::absolute(request.dir).unwrap_or_else(|_| request.dir.to_path_buf());
    let plugins = if request.plugins.is_empty() {
        Vec::new()
    } else {
        match plan(&dir, request, configure) {
            Ok(plugins) => plugins,
            Err(failure) => return writers.exit_for(&failure),
        }
    };
    let config_file = Layout::new(&dir).config_file();
    if (request.dry_run || !plugins.is_empty()) && config_file.symlink_metadata().is_ok() {
        return writers.exit_for(&existing(&dir, request.bin_name));
    }
    let listed = plugins_data(&plugins);
    if request.dry_run {
        return match init_config(&dir, request.name, &plugins) {
            Ok(text) => writers.exit_for(&afd::success(json!({
                "dryRun": true,
                "workspace": dir.display().to_string(),
                "config": config_file.display().to_string(),
                "plugins": listed,
                "toml": text,
            }))),
            Err(error) => writers.exit_for(&error.into_result::<Value>()),
        };
    }
    match Workspace::init_with(&dir, request.name, &plugins) {
        Ok(workspace) => writers.exit_for(&afd::success(json!({
            "workspace": workspace.root().display().to_string(),
            "name": workspace.config().name,
            "config": workspace.layout().config_file().display().to_string(),
            "spaces": workspace.spaces().iter().map(|space| space.id.as_str()).collect::<Vec<_>>(),
            "plugins": listed,
        }))),
        Err(error) if error.code() == codes::ALREADY_EXISTS && !plugins.is_empty() => {
            writers.exit_for(&existing(&dir, request.bin_name))
        }
        Err(error) => writers.exit_for(&error.into_result::<Value>()),
    }
}

/// Each named plugin, checked against the binary's compiled plugins, with its write grants.
fn plan(
    dir: &Path,
    request: &Request<'_>,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
) -> Result<Vec<InitPlugin>, afd::CommandResult<Value>> {
    let catalog = Workspace::unwritten(dir)
        .map_err(WorkspaceError::into_result)
        .and_then(|workspace| {
            configure(HostBuilder::from_workspace(workspace))
                .compiled_catalog()
                .map_err(|error| error.into_result())
        })?;
    let bin = request.bin_name;
    // The list's own shape first, so an empty or repeated name is reported as that wherever it
    // stands, before any name is looked up.
    let mut seen: Vec<&str> = Vec::with_capacity(request.plugins.len());
    for id in request.plugins {
        let id = id.trim();
        if id.is_empty() {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                "--plugins holds an empty name".to_owned(),
                format!(
                    "Separate the names with single commas and no spaces, such as {bin} init <dir> --plugins {}.",
                    example(&catalog)
                ),
            ));
        }
        if seen.contains(&id) {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!("--plugins names {id} twice"),
                "Name each plugin once.".to_owned(),
            ));
        }
        seen.push(id);
    }
    let mut plugins: Vec<InitPlugin> = Vec::with_capacity(seen.len());
    for id in seen {
        let Some(text) = catalog.manifest(id) else {
            return Err(refusal(
                plugin_codes::PLUGIN_NOT_FOUND,
                format!("{bin} does not compile in a plugin named {id}"),
                not_found_suggestion(bin, &catalog),
            ));
        };
        let manifest = Manifest::parse(text, id).map_err(|error| error.into_result())?;
        plugins.push(InitPlugin::new(
            id,
            manifest
                .grants
                .iter()
                .filter(|grant| needs_allow_list(&grant.name))
                .map(|grant| grant.name.clone())
                .collect(),
        ));
    }
    Ok(plugins)
}

/// The suggestion for a plugin the binary does not have: the ones it does, or another binary.
fn not_found_suggestion(bin: &str, catalog: &CompiledCatalog) -> String {
    let available: Vec<&str> = catalog.ids().collect();
    if available.is_empty() {
        format!(
            "{bin} compiles in no plugin. Use a binary that does, such as umbel-first-party (umbel-first-party init <dir> --plugins memory,context), or run {bin} init without --plugins."
        )
    } else {
        format!(
            "The plugins {bin} compiles in are: {}. Name only those, such as {bin} init <dir> --plugins {}.",
            available.join(", "),
            example(catalog)
        )
    }
}

/// A `--plugins` value for a suggestion: memory and context when compiled in, else the first.
fn example(catalog: &CompiledCatalog) -> String {
    if catalog.contains("memory") && catalog.contains("context") {
        "memory,context".to_owned()
    } else {
        catalog.ids().next().unwrap_or("<plugin>").to_owned()
    }
}

/// The refusal for a directory that already holds `umbel.toml`: never overwritten or merged.
fn existing(dir: &Path, bin: &str) -> afd::CommandResult<Value> {
    refusal(
        codes::ALREADY_EXISTS,
        format!(
            "{} already holds a workspace (umbel.toml exists); init never changes an existing configuration",
            dir.display()
        ),
        format!(
            "Keep it and check it with {bin} --workspace {} workspace doctor; to enable a plugin there, edit [plugins] in its umbel.toml by hand. Or give init a new directory.",
            dir.display()
        ),
    )
}

/// The `plugins` of the result: each id, its source, and the grants allowed for which spaces.
fn plugins_data(plugins: &[InitPlugin]) -> Value {
    Value::Array(
        plugins
            .iter()
            .map(|plugin| {
                json!({
                    "id": plugin.id,
                    "source": format!("compiled:{}", plugin.id),
                    "grants": plugin.write_grants.iter().map(|grant| json!({
                        "name": grant,
                        "allow": [InitPlugin::allow_entry(grant)],
                    })).collect::<Vec<_>>(),
                })
            })
            .collect(),
    )
}

fn refusal(code: &str, message: String, suggestion: String) -> afd::CommandResult<Value> {
    super::output::pre_run_failure(code, &message, &suggestion)
}
