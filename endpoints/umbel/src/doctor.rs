//! The workspace doctor (specification section 2): the checks that need no registry. The plugin
//! checks that need only files (phase 1 specification, section 9.2) are here too.
//!
//! [`run`] reports a workspace that cannot be opened, such as one whose `umbel.toml` does not
//! parse. A sealed host adds the two registry-dependent checks (`mcp.surface`, `cli.verbs`) to
//! the report [`run`] builds, where this module reports them as `skip`.
//!
//! In a hosted mode the report also holds the hosted profile's checks ([`AUTH_CHECKS`], phase 5
//! section 6.1), after `http.config`; they ask each issuer over the network.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use afd::{CommandError, CommandResult, ResultOptions, Warning};
use serde::Serialize;
use serde_json::{Value, json};

use crate::plugins::CompiledCatalog;
use crate::workspace::{
    ConfigFile, FoundBy, Layout, Located, RootProblem, SpaceId, Workspace, WorkspaceError, codes,
    discover_from_process, read_key, read_token, resolve_root, take_lock,
};

/// The message of a check that needs a sealed host.
pub const NEEDS_SEALED_HOST: &str =
    "Needs a sealed host; run umbel workspace doctor on a workspace that opens.";

const DEFAULT_LOCK_TIMEOUT_MS: u64 = 10_000;
const SLOW_LOCK: Duration = Duration::from_secs(1);

/// The outcome of one check.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckStatus {
    /// The check passed.
    Pass,
    /// Something needs attention; the workspace still works.
    Warn,
    /// The workspace is unhealthy.
    Fail,
    /// The check could not run here; it never makes a workspace unhealthy.
    Skip,
}

/// One check of the doctor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[non_exhaustive]
pub struct Check {
    /// The check id, such as `config.parse`.
    pub id: String,
    /// The outcome.
    pub status: CheckStatus,
    /// What was found.
    pub message: String,
    /// What to do about a `warn` or `fail`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
}

impl Check {
    fn new(
        id: &str,
        status: CheckStatus,
        message: impl Into<String>,
        suggestion: Option<&str>,
    ) -> Self {
        Self {
            id: id.to_owned(),
            status,
            message: message.into(),
            suggestion: suggestion.map(str::to_owned),
        }
    }

    /// A passing check.
    pub fn pass(id: &str, message: impl Into<String>) -> Self {
        Self::new(id, CheckStatus::Pass, message, None)
    }

    /// A warning with its suggestion.
    pub fn warn(id: &str, message: impl Into<String>, suggestion: &str) -> Self {
        Self::new(id, CheckStatus::Warn, message, Some(suggestion))
    }

    /// A failure with its suggestion.
    pub fn fail(id: &str, message: impl Into<String>, suggestion: &str) -> Self {
        Self::new(id, CheckStatus::Fail, message, Some(suggestion))
    }

    /// A check that needs a sealed host.
    pub fn skip_sealed(id: &str) -> Self {
        Self::new(id, CheckStatus::Skip, NEEDS_SEALED_HOST, None)
    }

    pub(crate) fn skip(id: &str, message: &str) -> Self {
        Self::new(id, CheckStatus::Skip, message, None)
    }

    /// A check that could not run here, with what to do to run it.
    pub(crate) fn skip_with(id: &str, message: &str, suggestion: &str) -> Self {
        Self::new(id, CheckStatus::Skip, message, Some(suggestion))
    }
}

/// The doctor's report. Build more checks into `checks` to extend it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    /// The workspace directory; `None` when none was found.
    pub workspace: Option<PathBuf>,
    /// The rule that found it.
    pub found_by: Option<FoundBy>,
    /// The checks, in the specification's order.
    pub checks: Vec<Check>,
}

impl Report {
    /// Whether no check failed. A skipped check never makes a workspace unhealthy.
    pub fn healthy(&self) -> bool {
        self.checks
            .iter()
            .all(|check| check.status != CheckStatus::Fail)
    }

    /// The report of a workspace whose host did not start because of `error`. When no check
    /// found a failure, `host.start` fails with the error, so the report never says healthy.
    #[cfg(feature = "cli")]
    pub(crate) fn with_start_error(mut self, error: &crate::host::HostError) -> Self {
        if self.healthy() {
            self.checks.push(Check::fail(
                "host.start",
                error.message(),
                error.suggestion(),
            ));
        }
        self
    }

    /// The `data` object of `workspace-doctor`.
    pub fn data(&self) -> Value {
        json!({
            "workspace": self.workspace.as_ref().map(|path| path.display().to_string()),
            "foundBy": self.found_by,
            "healthy": self.healthy(),
            "checks": self.checks,
        })
    }

    /// The result of `workspace-doctor`: a success with one warning per `warn` check (code
    /// `DOCTOR_<ID>`), or the failure `WORKSPACE_UNHEALTHY` carrying the same object as
    /// `details` and the first failing check's suggestion.
    pub fn into_result(self) -> CommandResult<Value> {
        let data = self.data();
        let first_failure = self
            .checks
            .iter()
            .find(|check| check.status == CheckStatus::Fail);
        if let Some(failed) = first_failure {
            let details: HashMap<String, Value> = match &data {
                Value::Object(map) => map.clone().into_iter().collect(),
                _ => HashMap::new(),
            };
            let error = CommandError::new(
                codes::WORKSPACE_UNHEALTHY,
                format!(
                    "The workspace is unhealthy: {} ({})",
                    failed.message, failed.id
                ),
            )
            .with_suggestion(failed.suggestion.clone().unwrap_or_default())
            .with_details(details);
            return afd::failure(error);
        }
        let warnings: Vec<Warning> = self
            .checks
            .iter()
            .filter(|check| check.status == CheckStatus::Warn)
            .map(|check| {
                let code = format!("DOCTOR_{}", check.id.replace('.', "_").to_uppercase());
                Warning::new(code, &check.message)
            })
            .collect();
        let mut options = ResultOptions::default();
        if !warnings.is_empty() {
            options.warnings = Some(warnings);
        }
        afd::success_with(data, options)
    }
}

/// The doctor's memory checks (phase 3 section 5.3, and phase 5 section 8.4's
/// `stores.memory_erase`), which only a sealed host runs.
pub const MEMORY_CHECKS: [&str; 8] = [
    "stores.memory",
    "stores.memory_keys",
    "stores.memory_modes",
    "stores.memory_backup",
    "stores.principals",
    "stores.sweep",
    "stores.capture",
    "stores.memory_erase",
];

/// The doctor's record lane checks (the records host specification, section 12.3), which only a
/// sealed host runs: it reads the lane of each declared kind of each loaded plugin instance.
pub const RECORD_CHECKS: [&str; 6] = [
    "records.declared",
    "records.standing",
    "records.meaning",
    "records.own",
    "records.size",
    "records.quota",
];

/// The hosted profile's checks (phase 5 specification, section 6.1, with `auth.ca_files` from
/// step 2c, `auth.trusted_proxies` from step 3, `auth.person_listener` from step 5b and
/// `auth.provider` from the auth profiles specification's step U4, 7.4), in the order the report
/// holds them. They apply whenever `auth.mode` is not `none`;
/// in mode `none`, `auth.tls` alone runs, and only when `[http.tls]` is set.
pub const AUTH_CHECKS: [&str; 15] = [
    "auth.mode",
    "auth.public_url",
    "auth.tls",
    "auth.trusted_proxies",
    "auth.ca_files",
    "auth.issuers",
    "auth.provider",
    "auth.subjects",
    "auth.services",
    "auth.principals",
    "auth.person",
    "auth.person_listener",
    "auth.secrets",
    "auth.shared",
    "auth.confirmations",
];

pub use crate::backends::{BACKEND_CHECKS, DEPLOYMENT_CHECKS, KEYRING_CHECKS, STORE_EPOCHS_CHECK};

/// What the hosted profile's checks take from a sealed host: the outbound client's test seams,
/// the commands with `person.mcp`, and the clock time for epoch/root-key age checks. The default
/// is a shipped build's, knowing no command.
#[derive(Debug, Clone, Default)]
pub(crate) struct AuthInputs {
    /// The roots, clock, time limit and secrets the verifier would use.
    #[cfg(feature = "auth")]
    pub(crate) environment: crate::auth::fetch::AuthEnvironment,
    /// The commands with `person.mcp`, once a host has loaded its plugins.
    pub(crate) person_mcp: Option<Vec<String>>,
    /// Clock time in epoch milliseconds (when called from `workspace-doctor` with a host clock).
    pub(crate) now_ms: Option<i64>,
    /// Omit operator-only backend, keyring, and epoch diagnostics (`true` for non-operators).
    pub(crate) hide_backends: bool,
    /// Live plugin artifact & mount digests from a sealed host's `LoadedPlugins` (when available).
    pub(crate) loaded_plugin_digests: Option<std::collections::BTreeMap<String, Value>>,
    /// The live host workspace when called from `workspace-doctor`, so backend/move checks reuse
    /// its shared SQLite `ConnectionLimit` (D204) instead of reopening an unshared workspace.
    pub(crate) workspace: Option<Arc<Workspace>>,
}

/// Inspect the workspace at `path` as if `--workspace` named it. Needs no registry and no
/// sealed host, so it reports a workspace that cannot be opened.
pub fn run(path: impl AsRef<Path>) -> Report {
    run_with(path.as_ref(), None)
}

/// [`run`] with the compiled plugins of the host binary, so a `compiled:<id>` source resolves
/// instead of being skipped.
pub fn run_with_catalog(path: impl AsRef<Path>, catalog: &CompiledCatalog) -> Report {
    run_with(path.as_ref(), Some(catalog))
}

fn run_with(path: &Path, catalog: Option<&CompiledCatalog>) -> Report {
    let root = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let located = if Layout::new(&root).config_file().is_file() {
        Ok(Located {
            root,
            found_by: FoundBy::Flag,
        })
    } else {
        Err(WorkspaceError::not_found(format!(
            "{} holds no umbel.toml",
            root.display()
        )))
    };
    inspect_with_catalog(located, catalog)
}

/// Inspect the workspace the process finds: `flag`, else `UMBEL_WORKSPACE`, else a search upward
/// from the current directory.
pub fn run_discovered(flag: Option<&Path>) -> Report {
    inspect(discover_from_process(flag))
}

/// [`run_discovered`] with the compiled plugins of the host binary.
pub fn run_discovered_with_catalog(flag: Option<&Path>, catalog: &CompiledCatalog) -> Report {
    inspect_with_catalog(discover_from_process(flag), Some(catalog))
}

/// Inspect the outcome of workspace discovery.
pub fn inspect(located: Result<Located, WorkspaceError>) -> Report {
    inspect_with_catalog(located, None)
}

/// [`inspect`] with the compiled plugins of the host binary, when there is a binary to ask.
pub fn inspect_with_catalog(
    located: Result<Located, WorkspaceError>,
    catalog: Option<&CompiledCatalog>,
) -> Report {
    inspect_with(located, catalog, &AuthInputs::default())
}

/// [`inspect_with_catalog`] with what a sealed host knows for the hosted profile's checks.
pub(crate) fn inspect_with(
    located: Result<Located, WorkspaceError>,
    catalog: Option<&CompiledCatalog>,
    auth: &AuthInputs,
) -> Report {
    let located = match located {
        Ok(located) => located,
        Err(error) => {
            return Report {
                workspace: None,
                found_by: None,
                checks: vec![Check::fail(
                    "workspace.found",
                    error.message(),
                    error.suggestion(),
                )],
            };
        }
    };
    let layout = Layout::new(&located.root);
    let mut checks = vec![Check::pass(
        "workspace.found",
        format!(
            "Found {} (by {})",
            located.root.display(),
            located.found_by.as_str()
        ),
    )];

    let (file, parse_check) = config_parse(&layout, &located.root);
    checks.push(parse_check);
    let scan = file.as_ref().map(ConfigFile::scan_keys);
    checks.push(config_keys(scan.as_ref()));
    let spaces = file.as_ref().map(ConfigFile::spaces);
    checks.push(spaces_valid(spaces.as_ref()));
    checks.push(collections_roots(file.as_ref(), &located.root));
    // The store checks open the stores, which only a sealed host does.
    checks.push(Check::skip_sealed("stores.version"));
    checks.push(Check::skip_sealed("stores.access"));
    checks.push(Check::skip_sealed("stores.lag"));
    // Phase 3's memory checks (section 5.3) read the memory stores, which a sealed host opens.
    for id in MEMORY_CHECKS {
        checks.push(Check::skip_sealed(id));
    }
    // The record lane's checks read the lanes of the loaded plugins' declared kinds.
    for id in RECORD_CHECKS {
        checks.push(Check::skip_sealed(id));
    }
    let space_ids: Vec<SpaceId> = match &spaces {
        Some(Ok((spaces, _))) => spaces.iter().map(|space| space.id.clone()).collect(),
        _ => Vec::new(),
    };
    let (config, config_error) = match file
        .as_ref()
        .map(|file| file.clone().into_config(&located.root))
    {
        Some(Ok(config)) => (Some(config), None),
        Some(Err(error)) => (None, Some(error)),
        None => (None, None),
    };
    let lock_timeout_ms = config.as_ref().map_or(DEFAULT_LOCK_TIMEOUT_MS, |config| {
        config.journal.lock_timeout_ms
    });

    let is_shared = config
        .as_ref()
        .is_some_and(|cfg| cfg.backends.instances == crate::workspace::Instances::Shared);
    checks.push(state_writable(&layout, &space_ids));
    if is_shared {
        checks.push(Check::pass(
            "state.lock",
            "shared deployment keeps state in PostgreSQL; no local workspace lock required",
        ));
        checks.push(Check::pass(
            "keys.present",
            "shared deployment keeps host keys in the keyring, not state/keys/",
        ));
    } else {
        checks.push(state_lock(&layout, lock_timeout_ms));
        checks.push(keys_present(&layout));
    }
    if is_shared {
        if let Some(cfg) = config.as_ref() {
            let declared_spaces = matches!(spaces, Some(Ok(_))).then_some(space_ids.as_slice());
            checks.extend(crate::backends::shared_journal_and_events_checks(
                cfg,
                &located.root,
                declared_spaces,
            ));
        } else {
            checks.push(Check::skip("journal.readable", NEEDS_CONFIG));
            checks.push(Check::skip("events.consistent", NEEDS_CONFIG));
        }
    } else {
        let journal = read_journal(&layout);
        checks.push(journal_readable(&journal));
        checks.push(events_consistent(&layout, spaces.as_ref(), &journal));
    }
    checks.push(http_config(file.as_ref()));
    checks.extend(auth_checks(
        file.as_ref(),
        config.as_ref(),
        &located.root,
        auth,
    ));
    if !auth.hide_backends
        && let Some(cfg) = config.as_ref()
    {
        let call_limits = match file.as_ref() {
            Some(f) => f.call_limits().map_err(|e| e.message().to_owned()),
            None => Err("umbel.toml could not be parsed".to_owned()),
        };
        checks.extend(crate::backends::doctor_checks(
            cfg,
            &located.root,
            call_limits,
            auth.now_ms,
            catalog,
            auth.loaded_plugin_digests.as_ref(),
            auth.workspace.as_deref(),
        ));
    }
    checks.push(person_local(config.as_ref()));
    checks.push(Check::skip_sealed("mcp.surface"));
    checks.push(Check::skip_sealed("cli.verbs"));
    checks.extend(crate::plugins::doctor_checks(
        file.as_ref(),
        config.as_ref(),
        &located.root,
        catalog,
    ));
    record_uncovered_config_error(&mut checks, config_error.as_ref());
    Report {
        workspace: Some(located.root),
        found_by: Some(located.found_by),
        checks,
    }
}

/// If building the full [`crate::workspace::Config`] failed even though every individual
/// configuration check passed, report that error under `config.parse` so the doctor never marks
/// a workspace healthy when opening it would fail.
fn record_uncovered_config_error(checks: &mut Vec<Check>, error: Option<&WorkspaceError>) {
    let Some(error) = error else {
        return;
    };
    const CONFIG_CHECKS: [&str; 5] = [
        "config.parse",
        "config.keys",
        "spaces.valid",
        "http.config",
        "plugins.config",
    ];
    let already_failed = checks.iter().any(|check| {
        check.status == CheckStatus::Fail && CONFIG_CHECKS.contains(&check.id.as_str())
    });
    if already_failed {
        return;
    }
    let failed = Check::fail("config.parse", error.message(), error.suggestion());
    if let Some(parse) = checks.iter_mut().find(|check| check.id == "config.parse") {
        *parse = failed;
    } else {
        checks.push(failed);
    }
}

pub(crate) const NEEDS_CONFIG: &str = "Needs a readable umbel.toml; config.parse failed.";

fn config_parse(layout: &Layout, root: &Path) -> (Option<ConfigFile>, Check) {
    let text = match fs::read_to_string(layout.config_file()) {
        Ok(text) => text,
        Err(error) => {
            return (
                None,
                Check::fail(
                    "config.parse",
                    format!("umbel.toml cannot be read: {error}"),
                    "Make umbel.toml readable by this user.",
                ),
            );
        }
    };
    let file = match ConfigFile::parse(&text) {
        Ok(file) => file,
        Err(error) => {
            return (
                None,
                Check::fail("config.parse", error.message(), error.suggestion()),
            );
        }
    };
    let check = match file.validate_rest(root) {
        Ok(()) => Check::pass(
            "config.parse",
            format!("umbel.toml is configuration version {}", file.version()),
        ),
        Err(error) => Check::fail("config.parse", error.message(), error.suggestion()),
    };
    (Some(file), check)
}

fn config_keys(scan: Option<&crate::workspace::KeyScan>) -> Check {
    let Some(scan) = scan else {
        return Check::skip("config.keys", NEEDS_CONFIG);
    };
    if !scan.unknown.is_empty() {
        return Check::fail(
            "config.keys",
            format!("Unknown keys: {}", scan.unknown.join(", ")),
            "Remove or correct the unknown keys in umbel.toml; this umbel reads configuration version 10 (`umbel workspace migrate` moves an older file to it).",
        );
    }
    if !scan.reserved.is_empty() {
        return Check::warn(
            "config.keys",
            format!(
                "Reserved keys are set and unused: {}",
                scan.reserved.join(", ")
            ),
            "Remove the reserved keys until the phase that defines them.",
        );
    }
    Check::pass("config.keys", "Every key is known and unreserved")
}

type SpaceRules = Result<(Vec<crate::workspace::SpaceConfig>, SpaceId), WorkspaceError>;

fn spaces_valid(spaces: Option<&SpaceRules>) -> Check {
    match spaces {
        None => Check::skip("spaces.valid", NEEDS_CONFIG),
        Some(Err(error)) => Check::fail("spaces.valid", error.message(), error.suggestion()),
        Some(Ok((spaces, default))) => Check::pass(
            "spaces.valid",
            format!("{} space(s); default space {default}", spaces.len()),
        ),
    }
}

/// `collections.roots` (phase 2 specification, section 3.5): each declared collection root
/// exists, is a directory and is inside the workspace.
fn collections_roots(file: Option<&ConfigFile>, workspace: &Path) -> Check {
    let Some(file) = file else {
        return Check::skip("collections.roots", NEEDS_CONFIG);
    };
    let collections = match file.collections() {
        Ok(collections) => collections,
        Err(error) => {
            return Check::skip(
                "collections.roots",
                &format!("The collections cannot be read: {}", error.message()),
            );
        }
    };
    if collections.is_empty() {
        return Check::pass("collections.roots", "No collections are declared");
    }
    for (space, collection) in &collections {
        let problem = match resolve_root(workspace, &collection.root) {
            Ok(_) => continue,
            Err(RootProblem::Missing) => "does not exist",
            Err(RootProblem::NotADirectory) => "is not a directory",
            Err(RootProblem::Outside) => "resolves outside the workspace",
        };
        return Check::fail(
            "collections.roots",
            format!(
                "The root `{}` of collection `{}` in space `{space}` {problem}",
                collection.root, collection.id
            ),
            &format!(
                "Create the directory, or fix spaces.{space}.collections.{}.root in umbel.toml: a root is a directory inside the workspace.",
                collection.id
            ),
        );
    }
    Check::pass(
        "collections.roots",
        format!(
            "{} collection root(s) exist inside the workspace",
            collections.len()
        ),
    )
}

/// Whether a file could be created at `path` (or, when its directories are missing, at the
/// first ancestor that exists), by creating and removing a probe file.
pub(crate) fn writable(path: &Path) -> Result<(), String> {
    let dir = path.ancestors().find(|dir| dir.is_dir()).unwrap_or(path);
    if !path.is_dir() && path.exists() {
        return Err(format!("{} exists and is not a directory", path.display()));
    }
    // A new file of a random name: an existing file or a planted link is never followed.
    let probe = dir.join(format!(
        ".umbel-probe-{}-{}",
        std::process::id(),
        crate::host::new_trace_id()
    ));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            Ok(())
        }
        Err(error) => Err(format!("{} is not writable: {error}", dir.display())),
    }
}

fn state_writable(layout: &Layout, spaces: &[SpaceId]) -> Check {
    let mut targets = vec![layout.state_dir()];
    targets.extend(spaces.iter().map(|space| layout.space_state_dir(space)));
    for target in &targets {
        if let Err(problem) = writable(target) {
            return Check::fail(
                "state.writable",
                problem,
                &format!(
                    "Make {} writable by this user, or point --workspace at a workspace you can write.",
                    layout.state_dir().display()
                ),
            );
        }
    }
    Check::pass(
        "state.writable",
        "state/ and each space's state directory are writable or can be created",
    )
}

fn state_lock(layout: &Layout, timeout_ms: u64) -> Check {
    if !layout.state_dir().is_dir() {
        return Check::pass(
            "state.lock",
            "state/ does not exist yet; the lock is created when the workspace opens",
        );
    }
    let started = Instant::now();
    match take_lock(layout, timeout_ms) {
        Ok(lock) => {
            drop(lock);
            let waited = started.elapsed();
            if waited > SLOW_LOCK {
                Check::warn(
                    "state.lock",
                    format!(
                        "Taking the workspace lock waited {} ms; another process held it",
                        waited.as_millis()
                    ),
                    "Another umbel process is running a long operation; retry, or run umbel workspace doctor again when it finishes.",
                )
            } else {
                Check::pass("state.lock", "The workspace lock was taken and released")
            }
        }
        Err(error) => Check::fail("state.lock", error.message(), error.suggestion()),
    }
}

/// Returns `true` unless `path` is confirmed absent (`NotFound`), so permission or I/O errors
/// reading metadata are handed to the fail-closed mode/ACL checks rather than skipped as absent.
pub(crate) fn path_exists_or_unreadable(path: &Path) -> bool {
    !matches!(
        fs::symlink_metadata(path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound
    )
}

pub(crate) fn permissions_wider_than_owner(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        match fs::metadata(path) {
            Ok(meta) => meta.permissions().mode() & 0o077 != 0,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
            // Fail closed when file metadata cannot be read.
            Err(_) => true,
        }
    }
    #[cfg(windows)]
    {
        match (
            umbel_windows::security::current_user(),
            umbel_windows::security::security_of_path(path),
        ) {
            (Ok(me), Ok(sec)) => !umbel_windows::security::is_owner_only_secret(&sec, &me),
            (_, Err(err)) if err.kind() == std::io::ErrorKind::NotFound => false,
            // Fail closed when the current user SID or the file's ACL cannot be read.
            _ => true,
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        false
    }
}

fn key_failure_suggestion(path: &Path, error: &WorkspaceError) -> String {
    if error.code() == codes::WORKSPACE_KEY_INVALID {
        format!(
            "Delete {}; the next open creates a new key.",
            path.display()
        )
    } else {
        format!(
            "Make {} readable by this user, or delete it so the next open creates a new key.",
            path.display()
        )
    }
}

fn keys_present(layout: &Layout) -> Check {
    let keys_creatable = writable(&layout.keys_dir());
    let mut wide = Vec::new();
    let mut notes = Vec::new();
    for (name, path) in [
        ("approval.key", layout.approval_key()),
        ("confirmation.key", layout.confirmation_key()),
    ] {
        if path_exists_or_unreadable(&path) {
            if let Err(error) = read_key(&path) {
                return Check::fail(
                    "keys.present",
                    error.message(),
                    &key_failure_suggestion(&path, &error),
                );
            }
            if permissions_wider_than_owner(&path) {
                wide.push(name);
            }
        } else if let Err(problem) = &keys_creatable {
            return Check::fail(
                "keys.present",
                format!("{name} is missing and cannot be created: {problem}"),
                "Make state/keys writable by this user.",
            );
        } else {
            notes.push(format!("{name} will be created at open"));
        }
    }
    let token = layout.http_token();
    if path_exists_or_unreadable(&token) {
        if let Err(error) = read_token(&token) {
            return Check::fail(
                "keys.present",
                error.message(),
                &key_failure_suggestion(&token, &error),
            );
        }
        if permissions_wider_than_owner(&token) {
            wide.push("http.token");
        }
    }
    for (name, path) in [
        ("limits.key", layout.limits_key()),
        ("cursor.key", layout.cursor_key()),
        ("person.key", layout.person_key()),
        ("relay.key", layout.relay_key()),
    ] {
        if path_exists_or_unreadable(&path) {
            if let Err(error) = read_key(&path) {
                return Check::fail(
                    "keys.present",
                    error.message(),
                    &key_failure_suggestion(&path, &error),
                );
            }
            if permissions_wider_than_owner(&path) {
                wide.push(name);
            }
        }
    }
    if !wide.is_empty() {
        #[cfg(windows)]
        return Check::warn(
            "keys.present",
            format!(
                "Wider permissions than owner-only (this user, SYSTEM, Administrators): {}",
                wide.join(", ")
            ),
            "Restrict each key file's ACL to this user, SYSTEM and Administrators with icacls (/inheritance:r /grant:r and /remove:g for any other explicit grants), then rerun umbel workspace doctor.",
        );
        #[cfg(not(windows))]
        return Check::warn(
            "keys.present",
            format!("Wider permissions than 0600: {}", wide.join(", ")),
            "Run chmod 600 on the key files.",
        );
    }
    let detail = if notes.is_empty() {
        String::new()
    } else {
        format!(" ({})", notes.join("; "))
    };
    Check::pass(
        "keys.present",
        format!("The key files in state/keys are in order{detail}"),
    )
}

/// What the journal segments hold, computed by streaming in O(1) memory.
struct JournalRead {
    entries: u64,
    last_seq: u64,
    bytes: u64,
    torn: bool,
    error: Option<String>,
    /// Mutations stamped with an event version other than this host's (D259).
    retired: u64,
}

/// The doctor reads the journal and the streams where it is called, holding the blocking guard,
/// as it reads key files: the CLI runs it on its runtime thread when a host does not seal.
fn read_journal(layout: &Layout) -> JournalRead {
    umbel_store::blocking::in_blocking(|| read_journal_files(layout))
}

fn read_journal_files(layout: &Layout) -> JournalRead {
    let mut retired = 0;
    match crate::journal::reader(layout).stream_journal(
        0,
        |view| {
            // Only an entry of this host's projection is weighed.
            let Ok(entry) = crate::events::entry_of(view) else {
                return Ok(());
            };
            let extra = entry
                .result
                .metadata
                .as_ref()
                .map(|metadata| &metadata.extra);
            let mutation = extra
                .and_then(|extra| extra.get(crate::middleware::MUTATION_KEY))
                .and_then(Value::as_bool)
                == Some(true);
            let stamped = extra
                .and_then(|extra| extra.get(crate::middleware::EVENT_VERSION_KEY))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if mutation && stamped != u64::from(crate::versions::EVENT_VERSION) {
                retired += 1;
            }
            Ok::<(), String>(())
        },
        |path, error| format!("{} cannot be read: {error}", path.display()),
        |path, message| format!("{}: {message}", path.display()),
    ) {
        Ok(stats) => JournalRead {
            entries: stats.entries,
            last_seq: stats.last_seq,
            bytes: stats.bytes,
            torn: stats.torn,
            error: None,
            retired,
        },
        Err(error) => JournalRead {
            entries: 0,
            last_seq: 0,
            bytes: 0,
            torn: false,
            error: Some(error),
            retired,
        },
    }
}

fn journal_readable(journal: &JournalRead) -> Check {
    if let Some(error) = &journal.error {
        return Check::fail(
            "journal.readable",
            error.clone(),
            "Repair or remove the unparsable line in the reported journal file; AFD journals are JSON Lines.",
        );
    }
    let summary = format!(
        "{} entries, last seq {}, {} bytes",
        journal.entries, journal.last_seq, journal.bytes
    );
    if journal.torn {
        return Check::warn(
            "journal.readable",
            format!("{summary}; the last line is torn"),
            "The next append repairs a torn last line; no action is needed unless no process is running.",
        );
    }
    Check::pass("journal.readable", summary)
}

fn stream_dirs(layout: &Layout, spaces: Option<&SpaceRules>) -> Vec<SpaceId> {
    if let Some(Ok((spaces, _))) = spaces {
        return spaces.iter().map(|space| space.id.clone()).collect();
    }
    let Ok(read) = fs::read_dir(layout.space_states_dir()) else {
        return Vec::new();
    };
    let mut ids: Vec<SpaceId> = read
        .flatten()
        .filter_map(|entry| SpaceId::parse(&entry.file_name().to_string_lossy()).ok())
        .collect();
    ids.sort();
    ids
}

fn events_consistent(layout: &Layout, spaces: Option<&SpaceRules>, journal: &JournalRead) -> Check {
    const REBUILD: &str = "Run umbel event rebuild to rebuild the streams from the journal.";
    let space_list: Vec<String> = stream_dirs(layout, spaces)
        .iter()
        .map(ToString::to_string)
        .collect();
    let found = umbel_store::blocking::in_blocking(|| {
        crate::journal::reader(layout).check_streams(&space_list, journal.error.is_none())
    });
    if let Some(failure) = found.failure {
        return Check::fail("events.consistent", failure, REBUILD);
    }
    // Lines of an event version this host no longer reads (D259): a rebuild refuses them too,
    // so only the migrator answers them.
    let mut retired = Vec::new();
    if journal.retired > 0 {
        retired.push(format!(
            "{} journal mutation(s) are stamped with an event version other than {}",
            journal.retired,
            crate::versions::EVENT_VERSION
        ));
    }
    for space in stream_dirs(layout, spaces) {
        let lines = umbel_store::blocking::in_blocking(|| {
            retired_stream_lines(&layout.events_file(&space))
        });
        if lines > 0 {
            retired.push(format!(
                "{lines} line(s) of state/spaces/{space}/events.jsonl are of an event version other than {}",
                crate::versions::EVENT_VERSION
            ));
        }
    }
    if !retired.is_empty() {
        return Check::fail(
            "events.consistent",
            format!("{}; this umbel no longer reads them", retired.join("; ")),
            crate::workspace::codes::MIGRATE_SUGGESTION,
        );
    }
    if found.pending || found.behind > 0 || !found.torn.is_empty() || !found.stale_index.is_empty()
    {
        let mut why = Vec::new();
        if found.pending {
            why.push("projection.pending is present".to_owned());
        }
        if found.behind > 0 {
            why.push(format!(
                "{} journal mutation(s) have no event",
                found.behind
            ));
        }
        if !found.torn.is_empty() {
            why.push(format!(
                "the last line of {} is torn",
                found.torn.join(", ")
            ));
        }
        if !found.stale_index.is_empty() {
            why.push(format!(
                "the event index of {} names lines its stream does not hold (reads scan the whole stream)",
                found.stale_index.join(", ")
            ));
        }
        return Check::warn("events.consistent", why.join("; "), REBUILD);
    }
    Check::pass(
        "events.consistent",
        format!(
            "{} event(s) in {} stream(s), caught up with the journal",
            found.events,
            space_list.len()
        ),
    )
}

/// How many lines of the stream at `path` hold an event version other than this host's; none
/// when it cannot be read (the stream check reports that).
fn retired_stream_lines(path: &Path) -> usize {
    #[derive(serde::Deserialize)]
    struct Header {
        version: Option<u64>,
    }
    let Ok(file) = fs::File::open(path) else {
        return 0;
    };
    std::io::BufRead::split(std::io::BufReader::new(file), b'\n')
        .map_while(Result::ok)
        .filter(|line| !line.iter().all(u8::is_ascii_whitespace))
        .filter_map(|line| serde_json::from_slice::<Header>(&line).ok())
        .filter(|header| header.version != Some(u64::from(crate::versions::EVENT_VERSION)))
        .count()
}

/// The hosted profile's checks: none in mode `none` (but `auth.tls` with `[http.tls]`), all of
/// [`AUTH_CHECKS`] in a hosted mode, skipped when the configuration does not open.
fn auth_checks(
    file: Option<&ConfigFile>,
    config: Option<&crate::workspace::Config>,
    root: &Path,
    auth: &AuthInputs,
) -> Vec<Check> {
    let Some(config) = config else {
        let hosted = file
            .and_then(|file| file.auth_mode().ok())
            .is_some_and(crate::workspace::AuthMode::is_hosted);
        return if hosted {
            AUTH_CHECKS
                .iter()
                .map(|id| Check::skip(id, NEEDS_CONFIG))
                .collect()
        } else {
            Vec::new()
        };
    };
    #[cfg(feature = "auth")]
    {
        crate::auth::doctor::checks(&crate::auth::doctor::Inputs {
            config,
            root,
            environment: &auth.environment,
            person_mcp: auth.person_mcp.as_deref(),
        })
    }
    #[cfg(not(feature = "auth"))]
    {
        let _ = (root, &auth.person_mcp);
        const WITHOUT: &str = "This build of umbel leaves out the hosted surface (it was built without the `auth` feature).";
        if config.auth.mode.is_hosted() {
            AUTH_CHECKS
                .iter()
                .map(|id| match *id {
                    "auth.mode" => Check::fail(
                        id,
                        format!(
                            "auth.mode is \"{}\", which this build cannot serve or check: {WITHOUT}",
                            config.auth.mode.as_str()
                        ),
                        "Use a build of umbel with the default `auth` feature.",
                    ),
                    _ => Check::skip(id, WITHOUT),
                })
                .collect()
        } else if config.http.tls.is_some() {
            vec![Check::skip("auth.tls", WITHOUT)]
        } else {
            Vec::new()
        }
    }
}

/// `person.local` (the Ideas host-review specification, section 6.5): passes when the local
/// person page is not enabled; warns when it is, naming what it does not prove. It has no
/// sign-in: an agent with a shell can start `umbel person page-serve` itself and post the form,
/// so turning it on relaxes what an agent variable withholds at a terminal. With
/// `person.local.public_origin` set, it also says that whatever reaches that origin can confirm,
/// and, while the page is not enabled, that the key has no effect (A49).
fn person_local(config: Option<&crate::workspace::Config>) -> Check {
    const ID: &str = "person.local";
    let Some(config) = config else {
        return Check::skip(ID, NEEDS_CONFIG);
    };
    let local = &config.person.local;
    // A space whose `verified_levels` lists `local` gives a call for verified content what
    // anything on this machine confirmed on the local page.
    let mut parts: Vec<String> = config
        .spaces
        .iter()
        .filter(|space| {
            space
                .verified_levels
                .contains(&crate::workspace::AssuranceLevel::Local)
        })
        .map(|space| {
            format!(
                "spaces.{}.verified_levels lists local, so a call for verified content there is given what anything on this machine confirmed on the local person page",
                space.id
            )
        })
        .collect();
    if local.enabled {
        parts.insert(0, format!(
            "The local person page is enabled at http://{}/d/ (serving stdio and mode-none HTTP callers). It has no sign-in, so a decision made there shows only that something on this machine posted its form, not that a person clicked: an agent can start umbel person page-serve itself and post the form. Loopback is shared by every account on this machine, so another user can read the list and the previews and approve, and any process here can read what they show. Its decisions are recorded as local, never verified, and a call for verified content leaves them out unless a space's verified_levels lists local",
            local.bind
        ));
        // Behind a proxy (A49): the page is reachable from wherever that origin is.
        if let Some(origin) = &local.public_origin {
            parts.insert(1, format!(
                "person.local.public_origin is {origin}: anyone who can reach that origin can confirm the local person's decisions with no login, so it must be reachable only on a private network you control, through a proxy on this same machine"
            ));
        }
    } else if let Some(origin) = &local.public_origin {
        // Set, but nothing serves it: the key has no effect (A49).
        parts.insert(0, format!(
            "person.local.public_origin is {origin}, but the local person page is not enabled, so the key has no effect"
        ));
    }
    if parts.is_empty() {
        return Check::pass(ID, "The local person page is not enabled");
    }
    Check::warn(
        ID,
        parts.join("; "),
        "Enable [person.local] only where no agent and no other account on this machine should be kept from confirming its requests, and list local in a space's verified_levels only where that is acceptable; for a proof that a person decided, use a hosted workspace with a person login.",
    )
}

fn http_config(file: Option<&ConfigFile>) -> Check {
    match file.map(ConfigFile::http) {
        None => Check::skip("http.config", NEEDS_CONFIG),
        Some(Err(error)) => Check::fail("http.config", error.message(), error.suggestion()),
        Some(Ok(http)) => Check::pass(
            "http.config",
            format!("Binds {} at {}", http.bind, http.path),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Check, CheckStatus, path_exists_or_unreadable, permissions_wider_than_owner,
        record_uncovered_config_error,
    };
    use crate::workspace::WorkspaceError;

    #[test]
    fn uncovered_into_config_error_fails_config_parse_without_duplicating_other_config_failures() {
        let err = WorkspaceError::config_invalid("spaces.alpha.root", "overlaps another root");

        // All config checks passed (even if a non-config check like collections.roots failed):
        // the uncovered into_config error is surfaced on config.parse.
        let mut checks = vec![
            Check::pass("config.parse", "ok"),
            Check::pass("config.keys", "ok"),
            Check::pass("spaces.valid", "ok"),
            Check::fail("collections.roots", "missing", "create it"),
            Check::pass("http.config", "ok"),
            Check::pass("plugins.config", "ok"),
        ];
        record_uncovered_config_error(&mut checks, Some(&err));
        assert_eq!(checks[0].status, CheckStatus::Fail);
        assert!(checks[0].message.contains("spaces.alpha.root"));
        assert_eq!(checks[0].suggestion.as_deref(), Some(err.suggestion()));

        // When another config check already failed, config.parse stays pass.
        let mut checks = vec![
            Check::pass("config.parse", "ok"),
            Check::fail("http.config", "bad bind", "fix bind"),
        ];
        record_uncovered_config_error(&mut checks, Some(&err));
        assert_eq!(checks[0].status, CheckStatus::Pass);

        // When into_config succeeded, nothing changes.
        let mut checks = vec![Check::pass("config.parse", "ok")];
        record_uncovered_config_error(&mut checks, None);
        assert_eq!(checks[0].status, CheckStatus::Pass);
    }

    #[test]
    fn missing_path_is_absent_and_unreadable_parent_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let absent = dir.path().join("absent.key");
        assert!(!path_exists_or_unreadable(&absent));
        assert!(!permissions_wider_than_owner(&absent));

        #[cfg(unix)]
        {
            use std::fs;
            use std::os::unix::fs::PermissionsExt;
            let locked = dir.path().join("locked");
            fs::create_dir(&locked).unwrap();
            let file = locked.join("secret.key");
            fs::write(&file, b"secret").unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
            assert!(path_exists_or_unreadable(&file));
            assert!(!permissions_wider_than_owner(&file));

            // Remove search permission on the parent so metadata inspection fails with
            // PermissionDenied rather than NotFound.
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
            let unreadable = fs::symlink_metadata(&file)
                .err()
                .is_some_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied);
            if unreadable {
                assert!(
                    path_exists_or_unreadable(&file),
                    "metadata PermissionDenied must not drop the path as absent"
                );
                assert!(
                    permissions_wider_than_owner(&file),
                    "metadata PermissionDenied must fail closed"
                );
            }
            // Restore permissions so tempdir cleanup succeeds.
            let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o700));
        }
    }
}
