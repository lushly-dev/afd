//! The doctor's store checks on a sealed host (phase 2 specification, section 3.5):
//! `stores.version`, `stores.access` and `stores.lag`, and phase 3's seven memory checks
//! (section 5.3). They open the stores of every space that
//! already has one; a space nothing has written to is not given an empty store by a health check.

use crate::doctor::Check;
use crate::plugins::{InstanceReport, LoadedPlugins, Status};
use crate::store::Hub;
#[cfg(feature = "store-embedded")]
use crate::store::codes;
use crate::workspace::Workspace;
use std::path::PathBuf;
#[cfg(feature = "store-embedded")]
use std::sync::Arc;
#[cfg(feature = "store-embedded")]
use umbel_store::MemoryStore;
use umbel_store::StoreError;
#[cfg(feature = "store-embedded")]
use umbel_store::memory::{KeyFileState, Retention};

/// Whether a loaded instance holds `grant` (`index_write` or `graph_write`) with an allow list
/// naming `space` (#4217), matched as the store services match it when the plugin writes.
fn holds(workspace: &Workspace, instance: &InstanceReport, grant: &str, space: &str) -> bool {
    matches!(instance.status, Status::Loaded)
        && instance.spaces.iter().any(|s| s == space)
        && instance.grants.iter().any(|g| g.granted && g.name == grant)
        && workspace
            .config()
            .plugins
            .instances
            .iter()
            .find(|configured| configured.id == instance.id)
            .and_then(|configured| configured.allow.get(grant))
            .is_some_and(|allow| crate::plugins::allow_list_covers(allow, space, None))
}

/// One space's revisions as `stores.lag` reads them: which of its index and graph are compared
/// with the head (`counted`, from [`Maintainers`], or both before the plugins load) and which of
/// those are behind it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SpaceLag {
    index_counted: bool,
    graph_counted: bool,
    index_behind: bool,
    graph_behind: bool,
}

impl SpaceLag {
    fn of(counted: (bool, bool), head: u64, index: u64, graph: u64) -> Self {
        Self {
            index_counted: counted.0,
            graph_counted: counted.1,
            index_behind: counted.0 && index < head,
            graph_behind: counted.1 && graph < head,
        }
    }

    fn behind(&self) -> bool {
        self.index_behind || self.graph_behind
    }

    /// The warning's detail for the space, naming only the revisions that are counted.
    fn detail(&self, space: &str, head: u64, index: u64, graph: u64) -> String {
        let mut parts = Vec::new();
        if self.index_counted {
            parts.push(format!("index {index}"));
        }
        if self.graph_counted {
            parts.push(format!("graph {graph}"));
        }
        parts.push(format!("head {head}"));
        format!("{space}: {}", parts.join(", "))
    }
}

/// `stores.lag`'s message when nothing is behind, naming the spaces whose index and graph no
/// loaded plugin maintains, which were not compared with their head.
fn lag_pass_message(unmaintained: &[String]) -> String {
    if unmaintained.is_empty() {
        return "every index and graph reflects its store's head".to_owned();
    }
    let names: Vec<String> = unmaintained.iter().map(|s| format!("`{s}`")).collect();
    format!(
        "every maintained index and graph reflects its store's head; not compared: no loaded plugin indexes {}",
        names.join(", ")
    )
}

/// What builds a space's index and graph: the loaded instances that hold `index_write` for it
/// and those that hold `graph_write`, in load order. Both empty for a space nothing maintains,
/// such as one where only Ideas is enabled.
struct Maintainers<'a> {
    index: Vec<&'a InstanceReport>,
    graph: Vec<&'a InstanceReport>,
}

impl<'a> Maintainers<'a> {
    fn of(workspace: &Workspace, loaded: &'a LoadedPlugins, space: &str) -> Self {
        let holding = |grant: &str| {
            loaded
                .instances
                .iter()
                .filter(|instance| holds(workspace, instance, grant, space))
                .collect()
        };
        Self {
            index: holding("index_write"),
            graph: holding("graph_write"),
        }
    }
}

/// What `stores.lag` suggests for the spaces that are behind, naming only commands the workspace
/// has: `knowledge-index` where an instance that registers it maintains the space,
/// `plugin show` for any other instance that does, and `plugin list` before the plugins load.
#[derive(Default)]
struct LagSuggestion {
    knowledge: bool,
    instances: Vec<String>,
    unknown: bool,
}

impl LagSuggestion {
    fn add(&mut self, behind: &[&InstanceReport]) {
        if behind
            .iter()
            .any(|i| i.commands.iter().any(|c| c == "knowledge-index"))
        {
            self.knowledge = true;
            return;
        }
        for instance in behind {
            if !self.instances.contains(&instance.id) {
                self.instances.push(instance.id.clone());
            }
        }
    }

    /// Adds what a space that is behind needs: the instances that maintain what is behind once
    /// the plugins load (`maintainers`), else `knowledge-index` when the registry has it, else
    /// `plugin list`.
    fn note(&mut self, maintainers: Option<&Maintainers>, lag: SpaceLag, knowledge_index: bool) {
        match maintainers {
            Some(m) => {
                if lag.index_behind {
                    self.add(&m.index);
                }
                if lag.graph_behind {
                    self.add(&m.graph);
                }
            }
            None if knowledge_index => self.knowledge = true,
            None => self.unknown = true,
        }
    }

    fn text(&self) -> String {
        let mut parts = Vec::new();
        if self.knowledge {
            parts.push("Run knowledge-index for the space.".to_owned());
        }
        for id in &self.instances {
            parts.push(format!(
                "Run umbel plugin show plugin={id} to find the command of `{id}` that rebuilds the space's index or graph."
            ));
        }
        if self.unknown {
            parts.push(
                "Run umbel plugin list to find the plugin that indexes the space (it holds index_write or graph_write)."
                    .to_owned(),
            );
        }
        parts.join(" ")
    }
}

/// What rebuilds `space`'s index and graph, naming only commands the workspace has (#4319):
/// `knowledge-index` where an instance that maintains the space registers it, `plugin show` for
/// any other that does, and `plugin list` before the plugins load. `None` when no loaded instance
/// maintains the space, so nothing rebuilds it.
pub(crate) fn rebuild_suggestion(
    workspace: &Workspace,
    loaded: Option<&LoadedPlugins>,
    space: &str,
) -> Option<String> {
    let Some(loaded) = loaded else {
        return Some("Run umbel plugin list to find the plugin that indexes the space (it holds index_write or graph_write), and rebuild with its command.".to_owned());
    };
    let maintainers = Maintainers::of(workspace, loaded, space);
    if maintainers.index.is_empty() && maintainers.graph.is_empty() {
        return None;
    }
    let mut suggest = LagSuggestion::default();
    suggest.add(&maintainers.index);
    suggest.add(&maintainers.graph);
    // The same text `stores.lag` gives, with the rebuild a failed comparison needs; any other
    // maintaining instance stays named beside Knowledge.
    Some(suggest.text().replace(
        "Run knowledge-index for the space.",
        "Run knowledge-index rebuild=true for the space.",
    ))
}

/// `store-check`'s and `store-restore`'s `store.revisions` when the store's own check finds the
/// index or the graph behind the head (#4319). The store admin runs below the plugin host and
/// cannot see which instance builds what, so the host judges the lag as `stores.lag` does: only
/// an index or graph that a loaded instance holds the write grant for is compared with the head,
/// and the suggestion names only commands the workspace has. `loaded` is `None` before the
/// plugins load: then both are compared, and the suggestion is `umbel plugin list`.
pub(crate) fn revisions_behind(
    workspace: &Workspace,
    loaded: Option<&LoadedPlugins>,
    space: &str,
    (head, index, graph): (u64, u64, u64),
) -> Check {
    let maintainers = loaded.map(|loaded| Maintainers::of(workspace, loaded, space));
    let counted = match &maintainers {
        Some(m) => (!m.index.is_empty(), !m.graph.is_empty()),
        None => (true, true),
    };
    let lag = SpaceLag::of(counted, head, index, graph);
    if lag.behind() {
        let mut suggest = LagSuggestion::default();
        suggest.note(maintainers.as_ref(), lag, false);
        return Check::warn(
            "store.revisions",
            format!("behind the head: {}", lag.detail(space, head, index, graph)),
            &suggest.text(),
        );
    }
    let message = if counted == (false, false) {
        format!("not compared with the head ({head}): no loaded plugin indexes `{space}`")
    } else {
        format!("every maintained index and graph reflects the head ({head})")
    };
    Check::pass("store.revisions", message)
}

/// The three checks, in order. `loaded` is the host's loaded plugins, `None` before they load:
/// then every space's index and graph is counted, and `knowledge_index` (whether the registry has
/// `knowledge-index`) decides whether `stores.lag` suggests it.
pub(crate) fn checks(
    workspace: &Workspace,
    stores: &Hub,
    loaded: Option<&LoadedPlugins>,
    knowledge_index: bool,
) -> [Check; 3] {
    let mut opened = Vec::new();
    let mut unserved = Vec::new();
    let mut advice: Vec<String> = Vec::new();
    let mut uninspected: Vec<String> = Vec::new();
    for space in workspace.spaces() {
        let is_embedded =
            workspace.config().backends.backend_of(&space.id) == crate::workspace::EMBEDDED_BACKEND;
        if is_embedded {
            let dir = workspace.layout().space_state_dir(&space.id);
            if !dir.join("store").join("store.sqlite3").is_file() && !dir.join("index").is_dir() {
                continue;
            }
        } else {
            #[cfg(feature = "store-postgres")]
            match stores.pg_space_schema_exists(&space.id) {
                Ok(false) => continue,
                Ok(true) => {}
                Err(error) => {
                    uninspected.push(format!("{}: {error}", space.id));
                    unserved.push(format!(
                        "the stores of `{}` cannot be probed: {error}",
                        space.id
                    ));
                    advice.push(format!("Run store-check for `{}`.", space.id));
                    continue;
                }
            }
            #[cfg(not(feature = "store-postgres"))]
            {
                let backend_id = workspace.config().backends.backend_of(&space.id);
                let msg = format!(
                    "{}: uses backend `{backend_id}`, which requires the `store-postgres` feature",
                    space.id
                );
                uninspected.push(msg.clone());
                unserved.push(format!(
                    "the stores of `{}` cannot be inspected: {msg}",
                    space.id
                ));
                let rebuild =
                    "Rebuild umbel with `--features store-postgres` to inspect PostgreSQL spaces.";
                if !advice.iter().any(|given| given == rebuild) {
                    advice.push(rebuild.to_owned());
                }
                continue;
            }
        }
        match stores.space_readonly(space.id.as_str()) {
            Ok(space_stores) => opened.push((space.id.to_string(), space_stores)),
            Err(StoreError::VersionUnsupported { found, supported }) => {
                uninspected.push(format!(
                    "{}: unsupported version {found} (served up to {supported})",
                    space.id
                ));
                unserved.push(format!(
                    "the store of `{}` is version {found}; this build serves up to version {supported}",
                    space.id
                ));
                advice.push(format!(
                    "Upgrade umbel to a version that serves the store of `{}`.",
                    space.id
                ));
            }
            Err(error) => {
                uninspected.push(format!("{}: {error}", space.id));
                unserved.push(format!(
                    "the stores of `{}` cannot be opened: {error}",
                    space.id
                ));
                advice.push(format!("Run store-check for `{}`.", space.id));
            }
        }
    }
    let version = if unserved.is_empty() {
        Check::pass(
            "stores.version",
            if opened.is_empty() {
                "No space has a store yet".to_owned()
            } else {
                format!("{} space store(s) open at a served version", opened.len())
            },
        )
    } else {
        Check::fail("stores.version", unserved.join("; "), &advice.join(" "))
    };
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(unused_mut)
    )]
    let mut broken: Vec<String> = Vec::new();
    let mut access_errors: Vec<String> = uninspected.clone();
    let mut behind = Vec::new();
    let mut lag_errors = uninspected;
    let mut suggest = LagSuggestion::default();
    let mut unmaintained: Vec<String> = Vec::new();
    for (space, stores) in &opened {
        #[cfg(feature = "store-embedded")]
        if let Some(sqlite) = &stores.sqlite {
            match sqlite.access_problems() {
                Ok(problems) if problems.is_empty() => {}
                Ok(problems) => broken.push(format!("{space}: {}", problems.join(", "))),
                Err(error) => access_errors.push(format!("{space}: {error}")),
            }
        }
        #[cfg(feature = "store-postgres")]
        if let Some(pg_admin) = &stores.pg_admin {
            match pg_admin.access_problems() {
                Ok(problems) if problems.is_empty() => {}
                Ok(problems) => broken.push(format!("{space}: {}", problems.join(", "))),
                Err(error) => access_errors.push(format!("{space}: {error}")),
            }
        }
        // An index or graph that nothing builds is never behind (#4217): each is compared with the
        // head only where an instance holds its write grant for the space. A revision that cannot
        // be read is a failure all the same.
        let maintainers = loaded.map(|loaded| Maintainers::of(workspace, loaded, space));
        match (
            stores.documents.head(),
            stores.index.applied(),
            stores.graph.applied(),
        ) {
            (Ok(head), Ok(index), Ok(graph)) => {
                let counted = match &maintainers {
                    Some(m) => (!m.index.is_empty(), !m.graph.is_empty()),
                    None => (true, true),
                };
                if counted == (false, false) {
                    unmaintained.push(space.clone());
                }
                let lag = SpaceLag::of(counted, head, index, graph);
                if lag.behind() {
                    behind.push(lag.detail(space, head, index, graph));
                    suggest.note(maintainers.as_ref(), lag, knowledge_index);
                }
            }
            (head, index, graph) => {
                let mut errs = Vec::new();
                if let Err(error) = head {
                    errs.push(format!("head: {error}"));
                }
                if let Err(error) = index {
                    errs.push(format!("index: {error}"));
                }
                if let Err(error) = graph {
                    errs.push(format!("graph: {error}"));
                }
                lag_errors.push(format!("{space}: {}", errs.join(", ")));
            }
        }
    }
    let access = if !broken.is_empty() {
        Check::fail(
            "stores.access",
            format!(
                "rows with missing or mismatched access tokens: {}",
                broken.join("; ")
            ),
            "Run store-check for the space and restore from a store-backup.",
        )
    } else if !access_errors.is_empty() {
        Check::fail(
            "stores.access",
            format!(
                "could not inspect store access tokens: {}",
                access_errors.join("; ")
            ),
            "Run store-check for the space.",
        )
    } else {
        Check::pass("stores.access", "every stored row has an access token")
    };
    let lag = if !lag_errors.is_empty() {
        Check::fail(
            "stores.lag",
            format!("could not read store revisions: {}", lag_errors.join("; ")),
            "Run store-check for the space.",
        )
    } else if behind.is_empty() {
        Check::pass("stores.lag", lag_pass_message(&unmaintained))
    } else {
        let suggestion = suggest.text();
        Check::warn(
            "stores.lag",
            format!("behind the head: {}", behind.join("; ")),
            &suggestion,
        )
    };
    [version, access, lag]
}

/// The memory checks, in order: phase 3 section 5.3's `stores.memory`, `stores.memory_keys`,
/// `stores.memory_modes`, `stores.memory_backup`, `stores.principals`, `stores.sweep` and
/// `stores.capture`, and phase 5 section 8.4's `stores.memory_erase`. A space whose memory nothing
/// has written is left as it is: opening its memory store creates nothing.
pub(crate) fn memory_checks(workspace: &Workspace, stores: &Hub, now: i64) -> [Check; 8] {
    #[cfg(feature = "store-embedded")]
    let mut provisioned = Vec::new();
    #[cfg(not(feature = "store-embedded"))]
    let provisioned: Vec<(String, ())> = Vec::new();
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_mut))]
    let mut opens: Vec<String> = Vec::new();
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_mut))]
    let mut keys: Vec<String> = Vec::new();
    #[cfg(not(feature = "store-embedded"))]
    let _ = (stores, now);
    // The files of a memory store that does not open, which are checked all the same.
    #[cfg(feature = "store-embedded")]
    let mut unopened: Vec<PathBuf> = Vec::new();
    #[cfg(feature = "store-embedded")]
    for space in workspace.spaces() {
        let memory = match stores.embedded_memory(space.id.as_str()) {
            Ok(Some(memory)) => memory,
            Ok(None) => continue,
            Err(error) => {
                opens.push(format!("{}: {error}", space.id));
                // As `SqliteMemoryStore::files` lists them.
                let store = workspace.layout().space_state_dir(&space.id).join("store");
                let database = umbel_store_embedded::MEMORY_FILE;
                unopened.extend([
                    store.join(database),
                    store.join(format!("{database}-wal")),
                    store.join(format!("{database}-shm")),
                    store.join(umbel_store_embedded::KEYS_FILE),
                ]);
                continue;
            }
        };
        match memory.info() {
            Err(StoreError::NotProvisioned) => continue,
            Err(error @ StoreError::VersionUnsupported { .. }) => {
                opens.push(format!("{}: {error}", space.id));
            }
            Ok(_) | Err(StoreError::KeysMissing | StoreError::KeysMismatch) => {}
            Err(error) => opens.push(format!("{}: {error}", space.id)),
        }
        match memory.key_status().map(|status| status.file) {
            Ok(KeyFileState::Present) => match memory.keys_integrity_check() {
                Ok(findings) if findings.is_empty() => {}
                Ok(findings) => keys.push(format!("{}: {}", space.id, findings.join("; "))),
                Err(error) => keys.push(format!("{}: {error}", space.id)),
            },
            Ok(KeyFileState::Missing) | Err(StoreError::KeysMissing) => {
                keys.push(format!("{}: {}", space.id, codes::MEMORY_KEYS_MISSING));
            }
            Ok(KeyFileState::Mismatch) | Err(StoreError::KeysMismatch) => {
                keys.push(format!("{}: {}", space.id, codes::MEMORY_KEYS_MISMATCH));
            }
            Err(error) => keys.push(format!("{}: {error}", space.id)),
        }
        provisioned.push((space.id.to_string(), memory));
    }
    let opened = if opens.is_empty() {
        Check::pass(
            "stores.memory",
            if provisioned.is_empty() {
                "No space has a memory store yet".to_owned()
            } else {
                format!(
                    "{} memory store(s) open at a served version",
                    provisioned.len()
                )
            },
        )
    } else {
        Check::fail(
            "stores.memory",
            format!("memory stores that do not open: {}", opens.join("; ")),
            "Upgrade umbel to a version that serves the store, or run store-check for the space.",
        )
    };
    let key_check = if keys.is_empty() {
        Check::pass(
            "stores.memory_keys",
            "every memory store that opens has its own key file, and it passes its integrity check",
        )
    } else {
        Check::fail(
            "stores.memory_keys",
            format!("memory key files: {}", keys.join("; ")),
            "MEMORY_KEYS_MISSING: restore memory.keys from your own backup. MEMORY_KEYS_MISMATCH: put back the memory.keys that belongs to the database. Never recreate it: memory cannot be derived.",
        )
    };
    #[cfg(feature = "store-embedded")]
    let files: Vec<PathBuf> = provisioned
        .iter()
        .flat_map(|(_, memory)| memory.files())
        .chain(unopened)
        .filter(|path| crate::doctor::path_exists_or_unreadable(path))
        .collect();
    #[cfg(not(feature = "store-embedded"))]
    let files: Vec<PathBuf> = Vec::new();
    let exclude = workspace.config().store.exclude_memory_from_machine_backup;
    #[cfg(feature = "store-embedded")]
    let sweep = sweep_check(&provisioned, now);
    #[cfg(not(feature = "store-embedded"))]
    let sweep = Check::pass(
        "stores.sweep",
        "no space holds records past their purge date without a sweep in 30 days",
    );
    [
        opened,
        key_check,
        modes_check(&files),
        backup_check(&files, exclude),
        principals_check(workspace),
        sweep,
        capture_check(hook_state_file().as_deref()),
        memory_erase_check(workspace.config()),
    ]
}

/// `stores.memory_erase` (phase 5 section 8.4, owner decision 9): warns for each instance whose
/// `erasers` can name two people while `erase_approvals` is 1, so one eraser could erase alone
/// where two are available. Two people: two `principal:` entries or static group members that are
/// not one person through `[principal.equivalents]`, or a group that takes members from a token's
/// claim, which can name any number. A group's `*` names no eraser (the host admits only named
/// holders), and is reported too.
pub(crate) fn memory_erase_check(config: &crate::workspace::Config) -> Check {
    let person = |principal: &str| {
        config
            .principal
            .equivalents
            .get(principal)
            .cloned()
            .unwrap_or_else(|| principal.to_owned())
    };
    let mut alone = Vec::new();
    let mut starred = Vec::new();
    for instance in &config.plugins.instances {
        let Some(policy) = &instance.memory_write else {
            continue;
        };
        let mut people = std::collections::BTreeSet::new();
        let mut open = false;
        for token in &policy.erasers {
            if let Some(principal) = token.strip_prefix("principal:") {
                people.insert(person(principal));
            } else if let Some(id) = token.strip_prefix("group:")
                && let Some(group) = config.access.groups.iter().find(|group| group.id == id)
            {
                open |= group.claim.is_some();
                for member in &group.members {
                    if member == "*" {
                        starred.push(format!("{} (group:{id})", instance.id));
                    } else {
                        people.insert(person(member));
                    }
                }
            }
        }
        if policy.erase_approvals < 2 && (open || people.len() >= 2) {
            alone.push(instance.id.clone());
        }
    }
    if alone.is_empty() && starred.is_empty() {
        return Check::pass(
            "stores.memory_erase",
            "no memory_write grant lets one eraser erase alone where two are available",
        );
    }
    let mut message = Vec::new();
    if !alone.is_empty() {
        message.push(format!(
            "{} list erasers who can be two people with erase_approvals = 1: one eraser erases alone",
            alone.join(", ")
        ));
    }
    if !starred.is_empty() {
        message.push(format!(
            "erasers name a group whose members include \"*\", which names no eraser: {}",
            starred.join(", ")
        ));
    }
    Check::warn(
        "stores.memory_erase",
        message.join("; "),
        "Set erase_approvals = 2 under the memory_write grant, so a second eraser, another person, approves each erase; name erasers by principal or by named group members.",
    )
}

/// `stores.memory_modes`: no group or other bits on the memory files on Unix, and an owner-only
/// ACL (this user, SYSTEM and Administrators) on Windows.
fn modes_check(files: &[PathBuf]) -> Check {
    #[cfg(unix)]
    {
        let wide: Vec<String> = files
            .iter()
            .filter(|path| crate::doctor::permissions_wider_than_owner(path))
            .map(|path| path.display().to_string())
            .collect();
        if wide.is_empty() {
            Check::pass(
                "stores.memory_modes",
                "the memory files are readable by their owner alone",
            )
        } else {
            Check::fail(
                "stores.memory_modes",
                format!(
                    "memory files readable beyond their owner: {}",
                    wide.join(", ")
                ),
                "chmod 600 each file: they hold whole conversations and their keys.",
            )
        }
    }
    #[cfg(windows)]
    {
        let wide: Vec<String> = files
            .iter()
            .filter(|path| crate::doctor::permissions_wider_than_owner(path))
            .map(|path| path.display().to_string())
            .collect();
        if wide.is_empty() {
            Check::pass(
                "stores.memory_modes",
                "the memory files are readable by their owner, SYSTEM and Administrators alone",
            )
        } else {
            Check::fail(
                "stores.memory_modes",
                format!(
                    "memory files readable beyond their owner, SYSTEM and Administrators: {}",
                    wide.join(", ")
                ),
                "Restrict each file's ACL to this user, SYSTEM and Administrators with icacls (/inheritance:r /grant:r and /remove:g for any other explicit grants), then rerun umbel workspace doctor: they hold whole conversations and their keys.",
            )
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = files;
        Check::pass(
            "stores.memory_modes",
            "this system has no owner-only file mode: the memory files are as private as the user's profile",
        )
    }
}

/// `stores.memory_backup` (D87).
fn backup_check(files: &[PathBuf], exclude: bool) -> Check {
    const HOW: &str = "Memory is not in machine backups: back it up with store-backup, plus a separate copy of memory.keys taken after it.";
    #[cfg(not(feature = "store-embedded"))]
    {
        let _ = (files, exclude);
        Check::pass("stores.memory_backup", HOW)
    }
    #[cfg(feature = "store-embedded")]
    {
        if !cfg!(target_os = "macos") {
            return Check::pass(
                "stores.memory_backup",
                format!(
                    "{HOW} This system sets no exclusion, so a backup tool copies the memory files, with every live record's text in clear in the index"
                ),
            );
        }
        let wrong: Vec<String> = files
            .iter()
            .filter(|path| {
                umbel_store_embedded::is_excluded_from_machine_backup(path)
                    .is_ok_and(|excluded| excluded != exclude)
            })
            .map(|path| path.display().to_string())
            .collect();
        if wrong.is_empty() {
            let state = if exclude {
                "excluded from"
            } else {
                "included in"
            };
            Check::pass(
                "stores.memory_backup",
                format!(
                    "{HOW} The memory files are {state} Time Machine, as store.exclude_memory_from_machine_backup says"
                ),
            )
        } else if exclude {
            Check::warn(
                "stores.memory_backup",
                format!(
                    "memory files without the Time Machine exclusion: {}",
                    wrong.join(", ")
                ),
                "The next process to open memory sets it, a read included: restart the host. A file copied into place arrives unmarked.",
            )
        } else {
            Check::warn(
                "stores.memory_backup",
                format!(
                    "memory files still excluded from Time Machine with the setting false: {}",
                    wrong.join(", ")
                ),
                "The next process to open memory removes it, a read included: restart the host. A file copied into place keeps the mark it had.",
            )
        }
    }
}

/// `stores.principals` (section 3.2): an instance holding `memory_write` with `on_behalf_of`
/// absent or not `local_id`, so a stdio agent's records are not its person's.
fn principals_check(workspace: &Workspace) -> Check {
    let config = workspace.config();
    let writers: Vec<&str> = config
        .plugins
        .instances
        .iter()
        .filter(|instance| {
            instance
                .allow
                .get("memory_write")
                .is_some_and(|allow| !allow.is_empty())
                && !instance.deny.iter().any(|denied| denied == "memory_write")
        })
        .map(|instance| instance.id.as_str())
        .collect();
    let principal = &config.principal;
    if writers.is_empty() || principal.on_behalf_of.as_deref() == Some(principal.local_id.as_str())
    {
        return Check::pass(
            "stores.principals",
            "a stdio agent's memory is its person's: on_behalf_of equals local_id, or no instance holds memory_write",
        );
    }
    Check::warn(
        "stores.principals",
        format!(
            "{} hold memory_write and principal.on_behalf_of is {}, not local_id `{}`: a hook's captures at the CLI would be invisible to the same person's stdio agent",
            writers.join(", "),
            principal
                .on_behalf_of
                .as_deref()
                .map_or_else(|| "absent".to_owned(), |p| format!("`{p}`")),
            principal.local_id
        ),
        "Set on_behalf_of = local_id under [principal] in umbel.toml, as umbel init writes it.",
    )
}

/// `stores.sweep` (section 8.8): records past their purge date by the default retention, and no
/// sweep's purge in 30 days.
#[cfg(feature = "store-embedded")]
fn sweep_check(
    provisioned: &[(String, Arc<umbel_store_embedded::SqliteMemoryStore>)],
    now: i64,
) -> Check {
    const DAYS_30: i64 = 30 * 86_400_000;
    let mut overdue = Vec::new();
    for (space, memory) in provisioned {
        if let Ok(state) = memory.maintenance(now, Retention::default())
            && state.past_purge > 0
            && state.last_purge.is_none_or(|at| now - at > DAYS_30)
        {
            overdue.push(format!("{space}: {}", state.past_purge));
        }
    }
    if overdue.is_empty() {
        Check::pass(
            "stores.sweep",
            "no space holds records past their purge date without a sweep in 30 days",
        )
    } else {
        Check::warn(
            "stores.sweep",
            format!(
                "records past their purge date (by the default retention) and no sweep in 30 days: {}",
                overdue.join("; ")
            ),
            "Run memory-sweep for the space, from cron, CI or a SessionEnd hook; every write also purges a few.",
        )
    }
}

/// `$XDG_STATE_HOME/umbel-hook/last-error.json`, else under `~/.local/state` (section 10.3).
fn hook_state_file() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_STATE_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/state"))
        })?;
    Some(base.join("umbel-hook").join("last-error.json"))
}

/// `stores.capture`: a hook's last unresolved failure, while its state file exists. It holds
/// `{ at, profile, event, code, count }` and never text.
pub(crate) fn capture_check(file: Option<&std::path::Path>) -> Check {
    let Some(file) = file.filter(|file| file.is_file()) else {
        return Check::pass("stores.capture", "no hook failure is unresolved");
    };
    let state: serde_json::Value = std::fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let field = |key: &str| {
        state
            .get(key)
            .map(|value| {
                value
                    .as_str()
                    .map_or_else(|| value.to_string(), str::to_owned)
            })
            .unwrap_or_else(|| "?".to_owned())
    };
    Check::warn(
        "stores.capture",
        format!(
            "the {} hook's {} event failed with {} ({} time(s), last at {})",
            field("profile"),
            field("event"),
            field("code"),
            field("count"),
            field("at")
        ),
        "Run umbel-hook status, fix the cause, and the next successful capture clears it.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn instance(id: &str, commands: &[&str]) -> InstanceReport {
        InstanceReport {
            id: id.to_owned(),
            required: false,
            source: format!("compiled:{id}"),
            spaces: vec!["main".to_owned()],
            manifest: None,
            grants: Vec::new(),
            commands: commands.iter().map(|c| (*c).to_owned()).collect(),
            packs: Vec::new(),
            contexts: Vec::new(),
            pipelines: Vec::new(),
            mount: None,
            status: Status::Loaded,
        }
    }

    #[test]
    fn a_space_lag_counts_and_names_only_what_is_maintained() {
        // A graph writer and no index writer: only the graph is compared and named.
        let graph_only = SpaceLag::of((false, true), 3, 0, 1);
        assert!(graph_only.behind() && graph_only.graph_behind && !graph_only.index_behind);
        assert_eq!(graph_only.detail("main", 3, 0, 1), "main: graph 1, head 3");
        // Nothing maintained: never behind, however far the head has moved.
        assert!(!SpaceLag::of((false, false), 9, 0, 0).behind());
        // Before the plugins load both are counted, as before #4217.
        let both = SpaceLag::of((true, true), 2, 2, 1);
        assert!(both.graph_behind && !both.index_behind);
        assert_eq!(
            both.detail("main", 2, 2, 1),
            "main: index 2, graph 1, head 2"
        );
    }

    #[test]
    fn the_lag_suggestion_names_only_commands_the_workspace_has() {
        let knowledge = instance("knowledge", &["knowledge-index", "knowledge-search"]);
        let other = instance("indexer", &["indexer-rebuild"]);
        let third = instance("grapher", &[]);
        let behind = SpaceLag::of((true, true), 2, 0, 0);

        // A space maintained by an instance that registers knowledge-index: that, and no plugin show.
        let mut s = LagSuggestion::default();
        let m = Maintainers {
            index: vec![&knowledge],
            graph: vec![&knowledge],
        };
        s.note(Some(&m), behind, false);
        assert_eq!(s.text(), "Run knowledge-index for the space.");

        // Two other instances maintaining one space: each named once.
        let mut s = LagSuggestion::default();
        let m = Maintainers {
            index: vec![&other],
            graph: vec![&other, &third],
        };
        s.note(Some(&m), behind, true);
        let text = s.text();
        assert!(!text.contains("knowledge-index"), "{text}");
        assert_eq!(text.matches("plugin=indexer").count(), 1, "{text}");
        assert!(text.contains("plugin=grapher"), "{text}");

        // Before the plugins load: knowledge-index only when the registry has it.
        let mut s = LagSuggestion::default();
        s.note(None, behind, true);
        assert_eq!(s.text(), "Run knowledge-index for the space.");
        let mut s = LagSuggestion::default();
        s.note(None, behind, false);
        let text = s.text();
        assert!(
            text.contains("umbel plugin list") && !text.contains("knowledge-index"),
            "{text}"
        );
    }

    #[test]
    fn the_lag_pass_names_the_spaces_it_did_not_compare() {
        assert_eq!(
            lag_pass_message(&[]),
            "every index and graph reflects its store's head"
        );
        let message = lag_pass_message(&["main".to_owned(), "beta".to_owned()]);
        assert!(
            message.contains("no loaded plugin indexes `main`, `beta`"),
            "{message}"
        );
    }

    #[test]
    fn the_capture_check_warns_while_the_state_file_exists() {
        let dir = std::env::temp_dir().join(format!("umbel-capture-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("last-error.json");
        let _ = std::fs::remove_file(&file);
        assert_eq!(
            capture_check(Some(&file)).status,
            crate::doctor::CheckStatus::Pass
        );
        assert_eq!(capture_check(None).status, crate::doctor::CheckStatus::Pass);
        let _ = std::fs::write(
            &file,
            r#"{"at":"2026-11-03T00:00:00Z","profile":"claude-code","event":"stop","code":"MEMORY_QUOTA_EXCEEDED","count":2}"#,
        );
        let warned = capture_check(Some(&file));
        assert_eq!(warned.status, crate::doctor::CheckStatus::Warn);
        assert!(
            warned.message.contains("MEMORY_QUOTA_EXCEEDED"),
            "{}",
            warned.message
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn config(policy: &str, groups: &str) -> crate::workspace::Config {
        let text = format!(
            "config_version = 10\ndefault_space = \"main\"\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n{groups}\n[plugins]\nenabled = [\"memory\"]\n[plugins.memory]\nsource = \"compiled:memory\"\n[plugins.memory.grants.memory_write]\nallow = [\"main\"]\n{policy}\n"
        );
        crate::workspace::ConfigFile::parse(&text)
            .and_then(|file| file.into_config(std::path::Path::new("/w")))
            .expect("a valid configuration")
    }

    #[test]
    fn the_erase_check_warns_where_one_eraser_could_erase_alone() {
        use crate::doctor::CheckStatus::{Pass, Warn};
        let status =
            |policy: &str, groups: &str| memory_erase_check(&config(policy, groups)).status;
        // No erasers, or one person, or two with the two-person rule: nothing to say.
        assert_eq!(status("", ""), Pass);
        assert_eq!(status("erasers = [\"principal:human:corp/ada\"]", ""), Pass);
        assert_eq!(
            status(
                "erasers = [\"principal:human:corp/ada\", \"principal:human:corp/bo\"]\nerase_approvals = 2",
                ""
            ),
            Pass
        );
        // Two people with one approval: warned, by principals or by a group's members.
        assert_eq!(
            status(
                "erasers = [\"principal:human:corp/ada\", \"principal:human:corp/bo\"]",
                ""
            ),
            Warn
        );
        assert_eq!(
            status(
                "erasers = [\"group:admins\"]",
                "[access.groups.admins]\nmembers = [\"human:corp/ada\", \"human:corp/bo\"]"
            ),
            Warn
        );
        // A group of everyone names no eraser, and is said so.
        let starred = memory_erase_check(&config(
            "erasers = [\"group:everyone\"]",
            "[access.groups.everyone]\nmembers = [\"*\"]",
        ));
        assert_eq!(starred.status, Warn);
        assert!(
            starred.message.contains("names no eraser"),
            "{}",
            starred.message
        );
    }
}
