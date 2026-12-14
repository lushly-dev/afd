//! Shared live-backup presence reporting, warnings, strict `requireQuiet` enforcement, and
//! `testkit` hooks for `workspace-backup`, `store-backup`, and `workspace-migrate` (D270, #4251).

use afd::{CommandError, Warning};
use serde_json::{Value, json};
use umbel_store_embedded::state::{ServerPresence, probe_servers};

use crate::store::codes;
use crate::workspace::Workspace;

/// Result of one server-presence probe as reported under `live.servers.{atStart,atEnd}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PresenceSnapshot {
    /// No running single-mode server was detected.
    None,
    /// `count` single-mode server process(es) held active presence locks.
    Running(usize),
    /// Presence could not be determined safely (symlink, permission error, non-regular entry, or
    /// unexpected I/O/locking error).
    Unknown(String),
    /// Shared deployment: servers run across machines and do not hold local single-serve locks.
    NotApplicable,
}

impl PresenceSnapshot {
    /// Probe server presence for `workspace` without creating or removing any file and without
    /// touching `single-serve.lock`.
    #[must_use]
    pub(crate) fn probe(workspace: &Workspace) -> Self {
        if workspace.is_shared_deployment() {
            return Self::NotApplicable;
        }
        match probe_servers(&workspace.layout().state_dir()) {
            ServerPresence::None => Self::None,
            ServerPresence::Running(count) => Self::Running(count),
            ServerPresence::Unknown(reason) => Self::Unknown(reason),
        }
    }

    #[must_use]
    pub(crate) const fn is_none(&self) -> bool {
        matches!(self, Self::None)
    }

    #[must_use]
    pub(crate) fn to_json(&self) -> Value {
        match self {
            Self::None => json!({ "state": "none" }),
            Self::Running(count) => json!({ "state": "running", "count": count }),
            Self::Unknown(reason) => json!({ "state": "unknown", "reason": reason }),
            Self::NotApplicable => json!({ "state": "notApplicable" }),
        }
    }
}

/// Build the `WORKSPACE_LIVE` error returned when `requireQuiet: true` refuses a backup.
///
/// Retryable for running servers, unknown presence, and unjournaled changes; non-retryable on
/// shared deployments (`notApplicable`), where retrying with `requireQuiet: true` cannot succeed.
#[must_use]
pub(crate) fn workspace_live_error(
    phase: &str,
    presence: &PresenceSnapshot,
    unjournaled_total: u64,
) -> CommandError {
    let retryable = !matches!(presence, PresenceSnapshot::NotApplicable);
    let (message, suggestion) = match presence {
        PresenceSnapshot::Running(count) => (
            format!(
                "requireQuiet backup refused: {count} server {} running at backup {phase}",
                if *count == 1 { "was" } else { "were" }
            ),
            "Stop every `serve` on this workspace and retry",
        ),
        PresenceSnapshot::Unknown(reason) => (
            format!(
                "requireQuiet backup refused: server presence unknown at backup {phase} ({reason})"
            ),
            "Stop every `serve` on this workspace and retry",
        ),
        PresenceSnapshot::NotApplicable => (
            format!(
                "requireQuiet backup refused: server presence is notApplicable in a shared deployment at backup {phase}"
            ),
            "Stop writers externally or retry without `requireQuiet: true` on a shared deployment",
        ),
        PresenceSnapshot::None => (
            format!(
                "requireQuiet backup refused: {unjournaled_total} unjournaled {} copied",
                if unjournaled_total == 1 {
                    "change was"
                } else {
                    "changes were"
                }
            ),
            "Stop every `serve` on this workspace and retry",
        ),
    };
    CommandError::new(codes::WORKSPACE_LIVE, message)
        .with_suggestion(suggestion)
        .with_retryable(retryable)
}

/// Build the `live` warnings (`BACKUP_SERVERS_RUNNING`, `BACKUP_CHANGES_UNJOURNALED`,
/// `BACKUP_PRESENCE_UNKNOWN`) from the `live` object of a backup result.
#[must_use]
pub(crate) fn live_warnings(live: &Value) -> Vec<Warning> {
    let mut warnings = Vec::new();
    let at_start = &live["servers"]["atStart"];
    let at_end = &live["servers"]["atEnd"];
    let start_state = at_start["state"].as_str().unwrap_or_default();
    let end_state = at_end["state"].as_str().unwrap_or_default();

    let start_running = start_state == "running";
    let end_running = end_state == "running";
    if start_running || end_running {
        let message = match (start_running, end_running) {
            (true, true) => {
                "A server was running when the backup started and when it ended; see live.servers in the result."
            }
            (true, false) => {
                "A server was running when the backup started; see live.servers in the result."
            }
            (false, true) => {
                "A server was running when the backup ended; see live.servers in the result."
            }
            (false, false) => unreachable!(),
        };
        warnings.push(Warning::new(codes::BACKUP_SERVERS_RUNNING, message));
    }

    let mut unknown_reasons: Vec<String> = Vec::new();
    for (label, probe) in [("atStart", at_start), ("atEnd", at_end)] {
        if probe["state"].as_str() == Some("unknown") {
            let reason = probe["reason"].as_str().unwrap_or("unknown error");
            unknown_reasons.push(format!("{label}: {reason}"));
        }
    }
    if !unknown_reasons.is_empty() {
        warnings.push(Warning::new(
            codes::BACKUP_PRESENCE_UNKNOWN,
            format!(
                "Server presence could not be determined ({}); see live.servers in the result.",
                unknown_reasons.join("; ")
            ),
        ));
    } else if start_state == "notApplicable" || end_state == "notApplicable" {
        warnings.push(Warning::new(
            codes::BACKUP_PRESENCE_UNKNOWN,
            "Server presence is notApplicable in a shared deployment; see live.servers in the result.",
        ));
    }

    if let Some(spaces) = live.get("unjournaled").and_then(Value::as_object) {
        let mut total = 0u64;
        for stores in spaces.values() {
            if let Some(map) = stores.as_object() {
                for count in map.values() {
                    total = total.saturating_add(count.as_u64().unwrap_or(0));
                }
            }
        }
        if total > 0 {
            warnings.push(Warning::new(
                codes::BACKUP_CHANGES_UNJOURNALED,
                format!(
                    "{total} {} in the copied stores {} no journal entry in the backup, so their events are missing too; after a restore, `store-check` reports the document ones that carry a trace id, fall within journal retention, and are over a minute old",
                    if total == 1 { "change" } else { "changes" },
                    if total == 1 { "has" } else { "have" }
                ),
            ));
        }
    }

    warnings
}

/// Named pause points inside `workspace-backup` for deterministic concurrency tests (`testkit`).
#[cfg_attr(not(feature = "testkit"), allow(unreachable_pub))]
#[cfg_attr(
    not(any(feature = "store-embedded", feature = "testkit")),
    allow(dead_code)
)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BackupHookPoint {
    /// Immediately after the `atStart` presence probe and before reading `H0` / taking cut locks.
    AfterStartProbe,
    /// Immediately after acquiring the cut's workspace and projection locks, before copying files.
    BeforeCutCopy,
    /// Immediately after releasing the cut's locks and before copying state/stores.
    AfterCut,
    /// Immediately after copying every declared space's stores and before copying post-store state
    /// (`shared/person`, `shared/tasks`, `shared/nonces`, `journal.ahead.jsonl`).
    AfterStores,
}

#[cfg(feature = "testkit")]
/// Callback installed at a [`BackupHookPoint`] by integration tests.
pub type BackupHook = std::sync::Arc<dyn Fn() + Send + Sync>;

#[cfg(feature = "testkit")]
mod hooks {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};

    use super::{BackupHook, BackupHookPoint};

    type HookKey = (PathBuf, BackupHookPoint);

    fn slots() -> &'static Mutex<HashMap<HookKey, BackupHook>> {
        static SLOTS: OnceLock<Mutex<HashMap<HookKey, BackupHook>>> = OnceLock::new();
        SLOTS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn key(state_dir: &Path, point: BackupHookPoint) -> HookKey {
        let dir = std::fs::canonicalize(state_dir).unwrap_or_else(|_| state_dir.to_path_buf());
        (dir, point)
    }

    pub(super) fn set(state_dir: &Path, point: BackupHookPoint, hook: Option<BackupHook>) {
        let k = key(state_dir, point);
        let mut guard = slots()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match hook {
            Some(h) => {
                guard.insert(k, h);
            }
            None => {
                guard.remove(&k);
            }
        }
    }

    pub(super) fn run(state_dir: &Path, point: BackupHookPoint) {
        let k = key(state_dir, point);
        let hook = slots()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&k)
            .cloned();
        if let Some(hook) = hook {
            hook();
        }
    }
}

/// Install or clear a `testkit` hook at `point` inside `workspace-backup` for `state_dir`.
#[cfg(feature = "testkit")]
pub fn set_backup_hook(
    state_dir: &std::path::Path,
    point: BackupHookPoint,
    hook: Option<BackupHook>,
) {
    hooks::set(state_dir, point, hook);
}

#[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
pub(crate) fn run_backup_hook(state_dir: &std::path::Path, point: BackupHookPoint) {
    #[cfg(feature = "testkit")]
    hooks::run(state_dir, point);
    #[cfg(not(feature = "testkit"))]
    let _ = (state_dir, point);
}

/// Whether `relative` under `state/` is one of the records copied AFTER the spaces' stores (D270):
/// `shared/person.sqlite3`, `shared/tasks.sqlite3`, `shared/nonces.sqlite3`, or
/// `journal.ahead.jsonl`.
#[cfg(feature = "store-embedded")]
pub(crate) fn is_post_store_state(relative: &std::path::Path) -> bool {
    let parts: Option<Vec<&str>> = relative
        .components()
        .map(|c| c.as_os_str().to_str())
        .collect();
    matches!(
        parts.as_deref(),
        Some(
            [
                "shared",
                "person.sqlite3" | "tasks.sqlite3" | "nonces.sqlite3"
            ] | ["journal.ahead.jsonl"]
        )
    )
}

/// Check that `relative` under `root` resolves to a regular file with no symbolic links in any
/// intermediate directory or the leaf component (matching `walk()`'s no-follow guarantees).
#[cfg(feature = "store-embedded")]
pub(crate) fn is_regular_file_under_nofollow(
    root: &std::path::Path,
    relative: &std::path::Path,
) -> bool {
    let components: Vec<&std::ffi::OsStr> = relative
        .components()
        .map(|c| match c {
            std::path::Component::Normal(part) => Some(part),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()
        .unwrap_or_default();
    if components.is_empty() {
        return false;
    }
    let mut cur = root.to_path_buf();
    for (idx, part) in components.iter().enumerate() {
        cur.push(part);
        let Ok(meta) = std::fs::symlink_metadata(&cur) else {
            return false;
        };
        let ft = meta.file_type();
        if idx + 1 == components.len() {
            return ft.is_file();
        }
        if !ft.is_dir() {
            return false;
        }
    }
    false
}

/// Copy `journal.ahead.jsonl` up to its last newline, keeping every intent and dropping any
/// `outcome` line whose end offset exceeds `limit_l` (the file's length before the first store
/// copy, D270 section 3.1).
#[cfg(feature = "store-embedded")]
pub(crate) fn copy_journal_ahead(
    from: &std::path::Path,
    to: &std::path::Path,
    limit_l: u64,
    ensure_dir: impl FnOnce(&std::path::Path) -> Result<(), CommandError>,
) -> Result<(), CommandError> {
    use std::io::{Read as _, Write as _};

    use super::backup_files::io_error;
    use crate::store::command_error;

    let mut input = crate::archive::open_regular_nofollow(from, "state/journal.ahead.jsonl")
        .map_err(|_| {
            command_error(&umbel_store::StoreError::Corrupt(format!(
                "{} cannot be opened as a regular file",
                from.display()
            )))
        })?;
    let mut raw = Vec::new();
    input.read_to_end(&mut raw).map_err(|e| io_error(from, e))?;
    let complete = match raw.iter().rposition(|&b| b == b'\n') {
        Some(pos) => &raw[..=pos],
        None => &[],
    };
    let limit = usize::try_from(limit_l).unwrap_or(usize::MAX);
    let mut filtered = Vec::with_capacity(complete.len());
    let mut offset = 0usize;
    for chunk in complete.split_inclusive(|&b| b == b'\n') {
        let end = offset + chunk.len();
        let drop_outcome = if end > limit {
            let line = chunk.strip_suffix(b"\n").unwrap_or(chunk);
            serde_json::from_slice::<Value>(line)
                .ok()
                .and_then(|v| {
                    v.get("kind")
                        .and_then(Value::as_str)
                        .map(|k| k == "outcome")
                })
                .unwrap_or(false)
        } else {
            false
        };
        if !drop_outcome {
            filtered.extend_from_slice(chunk);
        }
        offset = end;
    }
    if let Some(parent) = to.parent() {
        ensure_dir(parent)?;
    }
    let mut out = crate::archive::create_file_0600(to).map_err(|e| io_error(to, e))?;
    out.write_all(&filtered).map_err(|e| io_error(to, e))?;
    Ok(())
}

/// Collect every `traceId` recorded in the backup's copied journal (`target/state/journal.jsonl`
/// and closed segments under `target/state/journal/`).
#[cfg(feature = "store-embedded")]
pub(crate) fn copied_journal_traces(
    backup_state_dir: &std::path::Path,
) -> Result<std::collections::HashSet<String>, CommandError> {
    use std::sync::Arc;

    use umbel_store_embedded::state::{FileEventLog, JournalOptions, JournalSync as LogSync};

    use super::backup_files::io_error;
    use crate::store::command_error;

    let mut traces = std::collections::HashSet::new();
    let log = FileEventLog::new(
        backup_state_dir,
        JournalOptions {
            lock_timeout_ms: 0,
            segment_bytes: u64::MAX,
            max_segments: 0,
            max_age_days: 0,
            sync: LogSync::None,
        },
        Arc::new(crate::events::HostProjection),
        None,
    );
    log.stream_journal(
        0,
        |entry| {
            if let Some(trace) = entry.trace_id() {
                traces.insert(trace.to_owned());
            }
            Ok::<(), CommandError>(())
        },
        io_error,
        |path, error| {
            command_error(&umbel_store::StoreError::Corrupt(format!(
                "{}: {error}",
                path.display()
            )))
        },
    )?;
    Ok(traces)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_live_error_not_retryable_when_not_applicable() {
        let not_applicable = workspace_live_error("start", &PresenceSnapshot::NotApplicable, 0);
        assert_eq!(not_applicable.code, codes::WORKSPACE_LIVE);
        assert_eq!(not_applicable.retryable, Some(false));

        let running = workspace_live_error("start", &PresenceSnapshot::Running(1), 0);
        assert_eq!(running.retryable, Some(true));

        let unknown = workspace_live_error("start", &PresenceSnapshot::Unknown("eacces".into()), 0);
        assert_eq!(unknown.retryable, Some(true));

        let unjournaled = workspace_live_error("end", &PresenceSnapshot::None, 2);
        assert_eq!(unjournaled.retryable, Some(true));
    }
}
