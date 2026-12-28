//! `init [<dir>] [--name <name>] [--plugins <list>] [--grant-access <plugin>.<grant>=<access>]...
//! [--person <principal>] [--person-page <bind>] [--decision-ttl-s <n>]
//! [--first-class-tools <list>] [--dry-run]`: create a workspace (#3700, #4023).
//!
//! `init` is a CLI verb, never a registry command: it runs before any workspace exists, so there
//! is no host to serve it, and it writes a file at a path the caller names, which stays off MCP
//! for the reason `skill-export` does. `--plugins` resolves each name against the plugins this
//! binary compiles in, so every binary built on [`run_as`](super::run_as) gets it and each
//! refuses a plugin it does not have. The workspace it writes is local and single-person, so each
//! enabled plugin's write grants are allowed for the default space (the owner's decision 4). It
//! never changes an existing `umbel.toml`, hosted or not: an agent can always run it again safely.
//!
//! The other options (#4023) are general, so the host knows nothing of any one plugin: each is
//! checked here against the rule the parser applies, or against the manifests of the plugins
//! `--plugins` names, and refused with a suggestion before anything is written; each is written
//! into the table it names, whatever the order of `--plugins`; and the whole text then goes
//! through the parser as before.

use std::path::{Path, PathBuf};

use afd::error_codes;
use serde_json::{Value, json};

use super::Writers;
use crate::HostBuilder;
use crate::plugins::loader::mcp_registered;
use crate::plugins::{
    ALLOW_REQUIRED_GRANTS, CompiledCatalog, Manifest, codes as plugin_codes, needs_allow_list,
};
use crate::workspace::{
    DEFAULT_DECISION_TTL_S, DEFAULT_LOCAL_ID, DEFAULT_LOCAL_PAGE_BIND, DefaultAccess, InitOptions,
    InitPlugin, Layout, PERSON_DECISION_TTL_MAX_S, PERSON_DECISION_TTL_MIN_S, Workspace,
    WorkspaceError, codes, init_config, is_space_person, local_page_bind, takes_default_access,
};

/// What `init` was asked.
pub(super) struct Request<'a> {
    pub dir: &'a Path,
    pub name: Option<&'a str>,
    pub plugins: &'a [String],
    pub grant_access: &'a [String],
    pub person: Option<&'a str>,
    pub person_page: Option<&'a str>,
    pub decision_ttl_s: Option<u64>,
    pub first_class_tools: &'a [String],
    pub dry_run: bool,
    pub bin_name: &'a str,
}

/// A plugin `--plugins` names, as its manifest declares it.
struct Planned {
    plugin: InitPlugin,
    /// Its commands and pipelines that register for MCP in the workspace asked for, in the
    /// manifest's order.
    mcp_commands: Vec<String>,
    /// Its commands that would register for MCP only with `--person-page`.
    page_commands: Vec<String>,
}

type Refusal = afd::CommandResult<Value>;

/// Run `init`; the exit code.
pub(super) fn run(
    request: &Request<'_>,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
    writers: &mut Writers<'_>,
) -> i32 {
    let dir = std::path::absolute(request.dir).unwrap_or_else(|_| request.dir.to_path_buf());
    let (plugins, options) = match checked(&dir, request, configure) {
        Ok(checked) => checked,
        Err(failure) => return writers.exit_for(&failure),
    };
    // Anything beyond a bare `init` gets the refusal that says how to change the file instead.
    let more = !plugins.is_empty() || !options.is_empty();
    let config_file = Layout::new(&dir).config_file();
    if (request.dry_run || more) && config_file.symlink_metadata().is_ok() {
        return writers.exit_for(&existing(&dir, request.bin_name));
    }
    let listed = plugins_data(&plugins);
    if request.dry_run {
        return match init_config(&dir, request.name, &plugins, &options) {
            Ok(text) => {
                let mut data = json!({
                    "dryRun": true,
                    "workspace": dir.display().to_string(),
                    "config": config_file.display().to_string(),
                    "plugins": listed,
                });
                add_options(&mut data, &options);
                data["toml"] = Value::String(text);
                writers.exit_for(&afd::success(data))
            }
            Err(error) => writers.exit_for(&error.into_result::<Value>()),
        };
    }
    match Workspace::init_with(&dir, request.name, &plugins, &options) {
        Ok(workspace) => {
            let mut data = json!({
                "workspace": workspace.root().display().to_string(),
                "name": workspace.config().name,
                "config": workspace.layout().config_file().display().to_string(),
                "spaces": workspace.spaces().iter().map(|space| space.id.as_str()).collect::<Vec<_>>(),
                "plugins": listed,
            });
            add_options(&mut data, &options);
            writers.exit_for(&afd::success(data))
        }
        Err(error) if error.code() == codes::ALREADY_EXISTS && more => {
            writers.exit_for(&existing(&dir, request.bin_name))
        }
        Err(error) => writers.exit_for(&error.into_result::<Value>()),
    }
}

/// Every option checked, in the order of `init --help`: the plugins, with the access of the
/// grants `--grant-access` names, and the rest.
fn checked(
    dir: &Path,
    request: &Request<'_>,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
) -> Result<(Vec<InitPlugin>, InitOptions), Refusal> {
    let bin = request.bin_name;
    let mut planned = if request.plugins.is_empty() {
        Vec::new()
    } else {
        plan(dir, request, configure)?
    };
    grant_access(&mut planned, request.grant_access, bin)?;
    let mut options = InitOptions::default();
    if let Some(person) = request.person {
        if !is_space_person(person) {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!(
                    "--person {person} is not a principal string human:<id>: the one person whose decisions give standing in the space"
                ),
                format!(
                    "Name a person as human:<id>, such as human:{DEFAULT_LOCAL_ID}, the person a local agent acts for (principal.on_behalf_of = \"{DEFAULT_LOCAL_ID}\")."
                ),
            ));
        }
        options.person = Some(person.to_owned());
    }
    if let Some(bind) = request.person_page {
        if !cfg!(feature = "auth") {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!("{bin} has no local person page: it is built without the auth feature"),
                "Use a binary built with it, such as umbel-first-party, or leave --person-page out."
                    .to_owned(),
            ));
        }
        let bind = local_page_bind(bind).map_err(|problem| {
            refusal(
                error_codes::INVALID_INPUT,
                format!("--person-page {problem}"),
                format!(
                    "Give a loopback address and port, such as {DEFAULT_LOCAL_PAGE_BIND}: the local page has no sign-in."
                ),
            )
        })?;
        options.person_page = Some(bind);
    }
    if let Some(ttl) = request.decision_ttl_s {
        if !(PERSON_DECISION_TTL_MIN_S..=PERSON_DECISION_TTL_MAX_S).contains(&ttl) {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!(
                    "--decision-ttl-s {ttl} is outside {PERSON_DECISION_TTL_MIN_S} to {PERSON_DECISION_TTL_MAX_S} seconds"
                ),
                format!(
                    "Give a lifetime from {PERSON_DECISION_TTL_MIN_S} to {PERSON_DECISION_TTL_MAX_S} seconds, or leave --decision-ttl-s out for the default of {DEFAULT_DECISION_TTL_S}."
                ),
            ));
        }
        options.decision_ttl_s = Some(ttl);
    }
    options.first_class_tools = first_class_tools(&planned, request.first_class_tools, bin)?;
    Ok((
        planned.into_iter().map(|planned| planned.plugin).collect(),
        options,
    ))
}

/// Each `--grant-access <plugin>.<grant>=<access>` set on the plugin it names: a plugin
/// `--plugins` names, a write grant its manifest declares, one whose table takes a default
/// access, and an access the parser accepts.
fn grant_access(planned: &mut [Planned], values: &[String], bin: &str) -> Result<(), Refusal> {
    let accesses = || {
        DefaultAccess::ALL
            .iter()
            .map(|access| access.as_str())
            .collect::<Vec<_>>()
            .join(" or ")
    };
    for value in values {
        let parsed = value.split_once('=').and_then(|(target, access)| {
            target
                .split_once('.')
                .map(|(plugin, grant)| (plugin, grant, access))
        });
        let Some((plugin, grant, access)) = parsed.filter(|(plugin, grant, access)| {
            !plugin.is_empty() && !grant.is_empty() && !access.is_empty()
        }) else {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!("--grant-access {value} is not <plugin>.<grant>=<access>"),
                format!(
                    "Write it as <plugin>.<grant>=<access>: a plugin --plugins names, one of its write grants, and {}.",
                    accesses()
                ),
            ));
        };
        if planned.is_empty() {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                "--grant-access needs --plugins: it sets a grant of a plugin init enables"
                    .to_owned(),
                format!(
                    "Name the plugin in --plugins too: {bin} init <dir> --plugins {plugin} --grant-access {value}."
                ),
            ));
        }
        let enabled = planned
            .iter()
            .map(|planned| planned.plugin.id.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        let Some(target) = planned
            .iter_mut()
            .find(|planned| planned.plugin.id == plugin)
        else {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!("--grant-access names {plugin}, which --plugins does not enable"),
                format!("Add {plugin} to --plugins, or name a plugin it enables: {enabled}."),
            ));
        };
        let target = &mut target.plugin;
        let takers: Vec<&str> = target
            .write_grants
            .iter()
            .map(String::as_str)
            .filter(|grant| takes_default_access(grant))
            .collect();
        let takers_suggestion = || {
            if takers.is_empty() {
                format!(
                    "{plugin} declares no write grant that takes a default access; leave --grant-access out for it."
                )
            } else {
                format!(
                    "The write grants of {plugin} that take a default access: {}.",
                    takers.join(", ")
                )
            }
        };
        if !target.write_grants.iter().any(|declared| declared == grant) {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                if needs_allow_list(grant) {
                    format!("{plugin} declares no write grant {grant}")
                } else {
                    format!(
                        "{grant} is not a write grant: only {} are",
                        ALLOW_REQUIRED_GRANTS.join(", ")
                    )
                },
                takers_suggestion(),
            ));
        }
        if !takers.contains(&grant) {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!("the write grant {grant} of {plugin} takes no default access"),
                takers_suggestion(),
            ));
        }
        let Some(access) = DefaultAccess::parse(access) else {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!("--grant-access {value}: {access} is not an access {grant} takes"),
                format!("Give {plugin}.{grant} {}.", accesses()),
            ));
        };
        if target.default_access.contains_key(grant) {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!("--grant-access sets {plugin}.{grant} twice"),
                "Give each grant one access.".to_owned(),
            ));
        }
        target.default_access.insert(grant.to_owned(), access);
    }
    Ok(())
}

/// `--first-class-tools`: at most the MCP server's cap, each named once, and each a command
/// that a plugin `--plugins` names, or the host itself, exposes to MCP.
fn first_class_tools(
    planned: &[Planned],
    tools: &[String],
    bin: &str,
) -> Result<Vec<String>, Refusal> {
    let max = afd::server::MAX_FIRST_CLASS_TOOLS;
    let mut seen: Vec<String> = Vec::with_capacity(tools.len());
    for tool in tools {
        let tool = tool.trim();
        if tool.is_empty() {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                "--first-class-tools holds an empty name".to_owned(),
                format!(
                    "Separate the names with single commas, such as {bin} init <dir> --first-class-tools workspace-show,event-list."
                ),
            ));
        }
        if seen.iter().any(|name| name == tool) {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!("--first-class-tools names {tool} twice"),
                "Name each tool once.".to_owned(),
            ));
        }
        seen.push(tool.to_owned());
    }
    if seen.len() > max {
        return Err(refusal(
            error_codes::INVALID_INPUT,
            format!(
                "--first-class-tools names {} tools; at most {max} are first-class",
                seen.len()
            ),
            format!("Name at most {max}; the rest stay reachable through afd-call."),
        ));
    }
    let builtins = crate::commands::local_mcp_builtins();
    let allowed: Vec<&str> = planned
        .iter()
        .flat_map(|planned| planned.mcp_commands.iter())
        .chain(&builtins)
        .map(String::as_str)
        .collect();
    if let Some(unknown) = seen.iter().find(|tool| !allowed.contains(&tool.as_str())) {
        if planned.iter().any(|p| p.page_commands.contains(unknown)) {
            return Err(refusal(
                error_codes::INVALID_INPUT,
                format!(
                    "--first-class-tools names {unknown}, which a person decides on the person page: MCP has it only where that page is served"
                ),
                format!(
                    "Add --person-page {DEFAULT_LOCAL_PAGE_BIND} (it needs a binary built with the auth feature, such as umbel-first-party), or leave {unknown} out."
                ),
            ));
        }
        let needs = if planned.is_empty() {
            "; a plugin's command needs that plugin in --plugins"
        } else {
            ""
        };
        return Err(refusal(
            error_codes::INVALID_INPUT,
            if afd::AFD_META_TOOL_NAMES.contains(&unknown.as_str())
                || afd::AFD_CONTEXT_COMMAND_NAMES.contains(&unknown.as_str())
            {
                format!(
                    "--first-class-tools names {unknown}, which the MCP server always lists (meta-tools and context tools always are)"
                )
            } else {
                format!(
                    "--first-class-tools names {unknown}, which neither the host nor a plugin --plugins names exposes to MCP"
                )
            },
            format!("Name only these{needs}: {}.", allowed.join(", ")),
        ));
    }
    Ok(seen)
}

/// The options set, beside `plugins` in the result: only those given.
fn add_options(data: &mut Value, options: &InitOptions) {
    if let Some(person) = &options.person {
        data["person"] = json!(person);
    }
    if let Some(bind) = options.person_page {
        data["personPage"] = json!(bind.to_string());
    }
    if let Some(ttl) = options.decision_ttl_s {
        data["decisionTtlS"] = json!(ttl);
    }
    if !options.first_class_tools.is_empty() {
        data["firstClassTools"] = json!(options.first_class_tools);
    }
}

/// Each named plugin, checked against the binary's compiled plugins, with its write grants and
/// the commands it exposes to MCP.
fn plan(
    dir: &Path,
    request: &Request<'_>,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
) -> Result<Vec<Planned>, Refusal> {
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
                    "Separate the names with single commas, such as {bin} init <dir> --plugins {}.",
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
    let mut manifests: Vec<(&str, Manifest)> = Vec::with_capacity(seen.len());
    for id in seen {
        let Some(text) = catalog.manifest(id) else {
            return Err(refusal(
                plugin_codes::PLUGIN_NOT_FOUND,
                format!("{bin} does not compile in a plugin named {id}"),
                not_found_suggestion(bin, &catalog),
            ));
        };
        let manifest = Manifest::parse(text, id).map_err(|error| error.into_result())?;
        manifests.push((id, manifest));
    }
    // A pipeline registers only when every step is a registered command (`pipelines::plan`).
    // Here only the planned plugins' own commands are counted: a pipeline with a step from a
    // plugin --plugins leaves out, or from the host, is not offered as a first-class tool,
    // since init cannot tell that it registers.
    let declared: Vec<&str> = manifests
        .iter()
        .flat_map(|(_, manifest)| manifest.commands.iter())
        .map(|command| command.name.as_str())
        .collect();
    let person_page = request.person_page.is_some();
    let mut plugins: Vec<Planned> = Vec::with_capacity(manifests.len());
    for (id, manifest) in &manifests {
        let mcp_commands = manifest
            .commands
            .iter()
            .filter(|command| mcp_registered(command, person_page))
            .map(|command| command.name.clone())
            .chain(
                manifest
                    .pipelines
                    .iter()
                    .filter(|pipeline| {
                        pipeline.expose.mcp
                            && pipeline
                                .steps
                                .iter()
                                .all(|step| declared.contains(&step.command.as_str()))
                    })
                    .map(|pipeline| pipeline.name.clone()),
            )
            .collect();
        plugins.push(Planned {
            plugin: InitPlugin::new(
                *id,
                manifest
                    .grants
                    .iter()
                    .filter(|grant| needs_allow_list(&grant.name))
                    .map(|grant| grant.name.clone())
                    .collect(),
            ),
            mcp_commands,
            page_commands: manifest
                .commands
                .iter()
                .filter(|command| !person_page && mcp_registered(command, true))
                .filter(|command| !mcp_registered(command, false))
                .map(|command| command.name.clone())
                .collect(),
        });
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
fn existing(dir: &Path, bin: &str) -> Refusal {
    refusal(
        codes::ALREADY_EXISTS,
        format!(
            "{} already holds a workspace (umbel.toml exists); init never changes an existing configuration",
            dir.display()
        ),
        format!(
            "Keep it and check it with {bin} --workspace {} workspace doctor; to change it (a plugin, a grant's access, a person, the person page or first-class tools), edit its umbel.toml by hand. Or give init a new directory.",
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
                    "grants": plugin.write_grants.iter().map(|grant| {
                        let mut entry = json!({
                            "name": grant,
                            "allow": [InitPlugin::allow_entry(grant)],
                        });
                        if let Some(access) = plugin.default_access.get(grant) {
                            entry["defaultAccess"] = json!(access.as_str());
                        }
                        entry
                    }).collect::<Vec<_>>(),
                })
            })
            .collect(),
    )
}

fn refusal(code: &str, message: String, suggestion: String) -> Refusal {
    super::output::pre_run_failure(code, &message, &suggestion)
}

/// `path` with `.` dropped and each `..` taking off the component before it, without reading the
/// disk, so two spellings of a directory not created yet compare equal.
fn lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                // `..` above a root is the root. After a bare prefix (`C:..`, relative to that
                // drive's current directory) it still means the parent, so it is kept.
                Some(Component::RootDir) => {}
                _ => out.push(component),
            },
            other => out.push(other),
        }
    }
    out
}

/// `path` as the disk resolves it: its longest existing ancestor canonicalized, so a symlink, a
/// case-folding file system or a short name decides for the part that exists, then the rest,
/// which names nothing on disk yet, as written without `.` and `..` (so two spellings of a new
/// folder that differ only in case are refused). `None` when no ancestor can be read.
fn resolved(path: &Path) -> Option<PathBuf> {
    let components: Vec<_> = path.components().collect();
    (1..=components.len()).rev().find_map(|existing| {
        let ancestor: PathBuf = components[..existing].iter().collect();
        let mut joined = ancestor.canonicalize().ok()?;
        joined.extend(&components[existing..]);
        Some(lexical(&joined))
    })
}

/// The directory `init` creates the workspace in: the positional `<DIR>` or `--workspace`, each
/// relative to `cwd`, else `cwd` itself. Both given and naming different directories is refused.
pub(super) fn dir(
    cwd: &Path,
    dir: Option<PathBuf>,
    workspace: Option<PathBuf>,
) -> Result<PathBuf, String> {
    match (dir, workspace) {
        (Some(dir), Some(workspace)) => {
            let (dir, workspace) = (cwd.join(dir), cwd.join(workspace));
            // Each resolved through its longest existing ancestor, so a symlink decides where it
            // exists; as written, without `.` and `..`, only when neither can be read at all.
            let same = match (resolved(&dir), resolved(&workspace)) {
                (Some(a), Some(b)) => a == b,
                _ => lexical(&dir) == lexical(&workspace),
            };
            if same {
                Ok(dir)
            } else {
                Err(format!(
                    "init was given two directories: {} and --workspace {}",
                    dir.display(),
                    workspace.display()
                ))
            }
        }
        (dir, workspace) => Ok(cwd.join(dir.or(workspace).unwrap_or_default())),
    }
}

/// The lock file coordinating concurrent `serve --stdio --init-if-empty` startups on one fresh
/// directory, removed as soon as initialization finishes.
const INIT_LOCK_NAME: &str = ".umbel-init.lock";
const INIT_LOCK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

fn dir_has_other_entries(dir: &Path) -> Result<bool, WorkspaceError> {
    let entries = std::fs::read_dir(dir).map_err(|error| WorkspaceError::unwritable(dir, error))?;
    for entry in entries {
        let entry = entry.map_err(|error| WorkspaceError::unwritable(dir, error))?;
        if entry.file_name() != INIT_LOCK_NAME {
            return Ok(true);
        }
    }
    Ok(false)
}

fn acquire_init_lock(
    lock_path: &Path,
    config_file: &Path,
) -> Result<std::fs::File, WorkspaceError> {
    let started = std::time::Instant::now();
    let file = loop {
        if std::fs::symlink_metadata(lock_path).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return Err(WorkspaceError::unwritable(
                lock_path,
                "init lock path is a symbolic link",
            ));
        }
        match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)
        {
            Ok(file) => break file,
            Err(error)
                if cfg!(windows)
                    && error.kind() == std::io::ErrorKind::PermissionDenied
                    && (config_file.is_file()
                        || std::fs::symlink_metadata(lock_path).is_err_and(|meta_err| {
                            meta_err.kind() == std::io::ErrorKind::PermissionDenied
                        })) =>
            {
                if started.elapsed() >= INIT_LOCK_TIMEOUT {
                    return Err(WorkspaceError::lock_timeout(
                        u64::try_from(INIT_LOCK_TIMEOUT.as_millis()).unwrap_or(u64::MAX),
                    ));
                }
                // On Windows, unlinking the lock file while another waiting client still holds a
                // handle leaves the path DELETE_PENDING briefly, returning PermissionDenied.
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(error) => return Err(WorkspaceError::unwritable(lock_path, error)),
        }
    };
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) => {
                if started.elapsed() >= INIT_LOCK_TIMEOUT {
                    return Err(WorkspaceError::lock_timeout(
                        u64::try_from(INIT_LOCK_TIMEOUT.as_millis()).unwrap_or(u64::MAX),
                    ));
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(std::fs::TryLockError::Error(error)) => {
                return Err(WorkspaceError::unwritable(lock_path, error));
            }
        }
    }
}

/// For `serve --stdio --init-if-empty` (phase 7 specification section 2.4): resolve the effective
/// directory from `--workspace` or `UMBEL_WORKSPACE` (never searching upward), and initialize it
/// if missing or empty. Returns `(resolved_dir, from_flag)` so `serve` opens the exact directory
/// that was checked while preserving `FoundBy::Flag` vs `FoundBy::Env`. Concurrent first launches
/// on one fresh directory serialize on a temporary lock file until initialization completes. An
/// existing workspace (`umbel.toml`) is left alone; a directory holding other files without
/// `umbel.toml` is refused with `WORKSPACE_NOT_EMPTY`.
pub(super) fn init_if_empty(
    flag: &Option<PathBuf>,
    environment: &super::Environment,
    bin_name: &str,
) -> Result<(PathBuf, bool), Refusal> {
    let explicit = flag
        .as_deref()
        .filter(|path| !path.as_os_str().is_empty())
        .map(|path| (path, true))
        .or_else(|| {
            environment
                .workspace
                .as_deref()
                .filter(|value| !value.is_empty())
                .map(|value| (Path::new(value), false))
        });
    let Some((raw, from_flag)) = explicit else {
        return Err(refusal(
            error_codes::INVALID_INPUT,
            "--init-if-empty requires --workspace <DIR> or UMBEL_WORKSPACE; it never searches upward"
                .to_owned(),
            format!(
                "Pass --workspace <DIR> or set {} to a missing, empty, or initialized workspace directory, such as `{bin_name} --workspace <DIR> serve --stdio --init-if-empty`.",
                crate::workspace::WORKSPACE_ENV
            ),
        ));
    };
    let joined = environment.cwd.join(raw);
    let abs = std::path::absolute(&joined).unwrap_or(joined);
    // Resolve the longest existing ancestor and collapse `..` so a spelling like
    // `<nonempty>/missing/..` is checked as `<nonempty>`, never as a missing directory.
    let dir = resolved(&abs).unwrap_or_else(|| lexical(&abs));
    let config_file = Layout::new(&dir).config_file();
    let lock_path = dir.join(INIT_LOCK_NAME);

    // Pre-check before creating anything so a non-empty user folder or non-directory path is
    // refused untouched.
    match std::fs::symlink_metadata(&dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(WorkspaceError::unwritable(&dir, error).into_result());
        }
        Ok(_) => {
            let meta = std::fs::metadata(&dir)
                .map_err(|error| WorkspaceError::unwritable(&dir, error).into_result())?;
            if !meta.is_dir() {
                return Err(
                    WorkspaceError::unwritable(&dir, "path exists and is not a directory")
                        .into_result(),
                );
            }
            if config_file.is_file() && std::fs::symlink_metadata(&lock_path).is_err() {
                return Ok((dir, from_flag));
            }
            // Only refuse before locking when no concurrent `--init-if-empty` holds the init lock:
            // a sibling initializer may create `umbel.toml` and workspace subdirectories between
            // `!config_file.is_file()` and `read_dir`, so checking both lock and config before and
            // after scanning closes that TOCTOU window while leaving non-empty user folders
            // untouched.
            if !config_file.is_file()
                && std::fs::symlink_metadata(&lock_path).is_err()
                && dir_has_other_entries(&dir).map_err(WorkspaceError::into_result)?
                && std::fs::symlink_metadata(&lock_path).is_err()
                && !config_file.is_file()
            {
                return Err(WorkspaceError::not_empty(&dir).into_result());
            }
        }
    }

    std::fs::create_dir_all(&dir)
        .map_err(|error| WorkspaceError::unwritable(&dir, error).into_result())?;
    let outcome = {
        let lock =
            acquire_init_lock(&lock_path, &config_file).map_err(WorkspaceError::into_result)?;
        let result = if config_file.is_file() {
            Ok(())
        } else if dir_has_other_entries(&dir).map_err(WorkspaceError::into_result)? {
            Err(WorkspaceError::not_empty(&dir).into_result())
        } else {
            Workspace::init(&dir, None)
                .map(|_| ())
                .map_err(WorkspaceError::into_result)
        };
        let _ = lock.unlock();
        result
    };
    let _ = std::fs::remove_file(&lock_path);
    outcome.map(|()| (dir, from_flag))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    #[test]
    fn two_spellings_of_one_directory_not_made_yet_are_the_same() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path();
        std::fs::create_dir(cwd.join("made")).unwrap();
        let same = |a: &str, b: &str| super::dir(cwd, Some(a.into()), Some(b.into())).is_ok();
        // One spelling through a directory that exists, one through one that does not.
        assert!(same("made/../new", "./missing/../new"));
        assert!(same(".", "./missing/.."));
        // An absolute <DIR> beside a relative --workspace naming the same existing directory.
        assert!(same(cwd.join("made").to_str().unwrap(), "made"));
        assert!(!same("made", "new"));
        assert!(!same("made/one", "made/two"));
    }

    #[cfg(unix)]
    #[test]
    fn a_path_through_a_symlink_resolves_where_it_points() {
        let root = tempfile::tempdir().unwrap();
        let cwd = root.path();
        std::fs::create_dir_all(cwd.join("real/inner")).unwrap();
        std::os::unix::fs::symlink(cwd.join("real/inner"), cwd.join("link")).unwrap();
        let same = |a: &str, b: &str| super::dir(cwd, Some(a.into()), Some(b.into())).is_ok();
        // `link/..` is `real`, not the directory that holds `link`.
        assert!(same("link/../new", "real/new"));
        assert!(!same("link/../new", "new"));
    }

    #[test]
    fn a_parent_after_a_bare_prefix_is_kept() {
        #[cfg(windows)]
        assert_eq!(
            super::lexical(std::path::Path::new("C:../one")),
            std::path::PathBuf::from("C:../one")
        );
        assert_eq!(
            super::lexical(std::path::Path::new("/../one")),
            std::path::PathBuf::from("/one")
        );
    }

    /// The built-ins `--first-class-tools` admits are what a sealed host with no plugin exposes
    /// to MCP over the workspace `init` writes, in this build.
    #[test]
    fn the_builtins_it_admits_are_what_a_sealed_host_exposes_to_mcp() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = crate::workspace::Workspace::init(dir.path(), None).unwrap();
        let host = crate::HostBuilder::from_workspace(workspace)
            .seal()
            .unwrap();
        let mut exposed: Vec<String> = host
            .registry()
            .list()
            .into_iter()
            .filter(|command| command.expose.is_exposed_to(afd::CommandInterface::Mcp))
            .map(|command| command.name.clone())
            .collect();
        exposed.sort();
        let mut admitted = crate::commands::local_mcp_builtins();
        admitted.sort();
        assert_eq!(admitted, exposed);
    }

    #[test]
    fn init_if_empty_serializes_concurrent_callers() {
        let root = tempfile::tempdir().unwrap();
        for round in 0..16 {
            let dir = root.path().join(format!("ws-{round}"));
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
            let handles: Vec<_> = (0..8)
                .map(|_| {
                    let barrier = std::sync::Arc::clone(&barrier);
                    let cwd = root.path().to_path_buf();
                    let target = dir.clone();
                    std::thread::spawn(move || {
                        let mut env = crate::cli::Environment::from_process();
                        env.cwd = cwd;
                        env.workspace = None;
                        barrier.wait();
                        let res = super::init_if_empty(&Some(target.clone()), &env, "umbel");
                        if res.is_ok() {
                            assert!(
                                crate::workspace::Workspace::open(&target).is_ok(),
                                "workspace must be immediately openable after init_if_empty in round {round}"
                            );
                        }
                        res
                    })
                })
                .collect();
            for handle in handles {
                let outcome = handle.join().unwrap();
                assert!(
                    outcome.is_ok(),
                    "concurrent --init-if-empty caller failed in round {round}: {:?}",
                    outcome.err()
                );
            }
            assert!(
                crate::workspace::Workspace::open(&dir).is_ok(),
                "workspace must be openable after concurrent init in round {round}"
            );
        }
    }
}
