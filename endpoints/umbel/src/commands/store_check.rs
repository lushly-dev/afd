//! `store-check`: the integrity of a space's stores and the cross-check against the journal.

use super::store_common::{space_property, view};
use super::{Builtin, blocking, returns_object};
use crate::doctor::{Check, CheckStatus};
use crate::plugins::LoadedPlugins;
use crate::store::{Hub, codes};
use crate::workspace::Workspace;
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    ResultOptions, Warning, failure, success_with,
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, OnceLock};
use umbel_store::{CheckFinding, CheckSeverity, DocumentStore, ReaderFilter};

/// A change newer than this has not necessarily had its journal entry appended yet: the entry is
/// written after the handler returns (specification section 3.5).
const RECENT_SECONDS: i64 = 60;
/// The most trace ids a finding names.
const NAMED: usize = 10;
/// What to do when a space's stores do not open (phase 3 section 14, step 4): the knowledge
/// stores can be derived again, and memory cannot.
pub(crate) const STORE_OPEN_SUGGESTION: &str = "Restore state/spaces from a backup. To derive the knowledge stores again, move store.sqlite3 and the index aside and run sources-sync and knowledge-index rebuild=true. Keep memory.sqlite3 and memory.keys: memory cannot be derived.";

struct Handler {
    workspace: Arc<Workspace>,
    stores: Hub,
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
}

/// Trace ids held by the retained journal segments, plus the retention floor timestamp if
/// older segments have been pruned (`first_seq > 1`).
#[derive(Default)]
pub(super) struct JournalTraceWindow {
    pub(super) traces: HashSet<String>,
    pub(super) retained_since_ms: Option<i64>,
}

#[cfg(test)]
thread_local! {
    pub(super) static JOURNAL_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Stream the retained journal segments (or PostgreSQL `@state` event log in shared deployments)
/// to gather trace ids and retention floor.
pub(super) fn journaled_traces(workspace: &Workspace) -> Result<JournalTraceWindow, String> {
    #[cfg(test)]
    JOURNAL_READS.set(JOURNAL_READS.get() + 1);
    if workspace.is_shared_deployment() {
        #[cfg(feature = "store-postgres")]
        {
            let Some(log) = workspace.shared_event_log() else {
                return Err(
                    "shared deployment event log is not initialized on workspace".to_owned(),
                );
            };
            let mut traces = HashSet::new();
            let mut first_seq: Option<u64> = None;
            let mut earliest_ms: Option<i64> = None;
            log.read_journal(0, &mut |view| {
                if first_seq.is_none() {
                    first_seq = Some(view.seq());
                }
                if let Ok(entry) = crate::events::entry_of(view) {
                    if let Some(trace) = entry.trace_id.as_deref() {
                        traces.insert(trace.to_owned());
                    }
                    if let Ok(ts) = chrono::DateTime::parse_from_rfc3339(&entry.timestamp) {
                        let ms = ts.timestamp_millis();
                        earliest_ms = Some(earliest_ms.map_or(ms, |cur| cur.min(ms)));
                    }
                }
                Ok(())
            })
            .map_err(|error| format!("the shared journal cannot be read: {error}"))?;
            let retained_since_ms = first_seq.filter(|first| *first > 1).and(earliest_ms);
            return Ok(JournalTraceWindow {
                traces,
                retained_since_ms,
            });
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            return Err("shared deployment requires the `store-postgres` feature".to_owned());
        }
    }
    let mut traces = HashSet::new();
    let stats = crate::journal::reader(workspace.layout()).stream_journal(
        0,
        |entry| {
            if let Some(trace) = entry.trace_id() {
                traces.insert(trace.to_owned());
            }
            Ok::<(), String>(())
        },
        |_path, error| format!("the journal cannot be read: {error}"),
        |_path, error| format!("the journal cannot be read: {error}"),
    )?;
    let retained_since_ms = stats
        .first_seq
        .filter(|first| *first > 1)
        .and(stats.earliest_timestamp_ms);
    Ok(JournalTraceWindow {
        traces,
        retained_since_ms,
    })
}

fn missing_from_journal(
    journaled: &JournalTraceWindow,
    documents: &dyn DocumentStore,
    now_ms: i64,
) -> Result<Vec<String>, String> {
    let mut missing = Vec::new();
    let mut seen = HashSet::new();
    let mut after = 0;
    loop {
        let page = documents
            .changes(after, 1000, &ReaderFilter::derivation(), None)
            .map_err(|error| error.to_string())?;
        let Some(last) = page.last() else { break };
        after = last.rev;
        for change in &page {
            let Some(trace) = &change.trace_id else {
                continue;
            };
            let Some(at_ms) = chrono::DateTime::parse_from_rfc3339(&change.at)
                .ok()
                .map(|at| at.timestamp_millis())
            else {
                continue;
            };
            let old_enough = now_ms - at_ms > RECENT_SECONDS * 1000;
            let within_retention = journaled
                .retained_since_ms
                .is_none_or(|floor| at_ms >= floor);
            if old_enough
                && within_retention
                && !journaled.traces.contains(trace)
                && seen.insert(trace.clone())
            {
                missing.push(trace.clone());
            }
        }
        if page.len() < 1000 {
            break;
        }
    }
    Ok(missing)
}

fn finding_to_check(finding: CheckFinding) -> Check {
    let suggestion = finding.suggestion.unwrap_or_default();
    match finding.severity {
        CheckSeverity::Pass => Check::pass(&finding.id, finding.message),
        CheckSeverity::Warn => Check::warn(&finding.id, finding.message, &suggestion),
        CheckSeverity::Fail => Check::fail(&finding.id, finding.message, &suggestion),
    }
}

/// `store-check` for `space`. `loaded` is the host's loaded plugins (`None` before they load),
/// which decide what `store.revisions` compares with the head ([`revisions_check`]).
pub(crate) fn run(
    workspace: &Workspace,
    stores: &Hub,
    space: &str,
    now_ms: i64,
    loaded: Option<&LoadedPlugins>,
) -> Result<Vec<Check>, CommandError> {
    let opened = match stores.space(space) {
        Ok(opened) => opened,
        Err(error) => {
            return Ok(vec![open_check(space, "opened", &error)]);
        }
    };
    run_opened(workspace, &opened, space, now_ms, loaded)
}

/// `store.revisions` from the store's own finding, judged again by the host, which knows what
/// builds the space's index and graph (#4319). A warning that either is behind is compared again
/// with [`super::store_doctor::revisions_behind`]. A failure (ahead of the head, or unreadable)
/// stands, with a suggestion naming only what the workspace has
/// ([`super::store_doctor::rebuild_suggestion`]). A pass stands as it is.
fn revisions_check(
    workspace: &Workspace,
    opened: &crate::store::SpaceStores,
    space: &str,
    loaded: Option<&LoadedPlugins>,
    finding: CheckFinding,
) -> Check {
    let rebuild = || super::store_doctor::rebuild_suggestion(workspace, loaded, space);
    let unmaintained =
        || format!("No loaded plugin indexes `{space}`, so nothing rebuilds its index or graph.");
    match finding.severity {
        CheckSeverity::Pass => finding_to_check(finding),
        CheckSeverity::Fail => {
            let suggestion = match rebuild() {
                Some(rebuild) => {
                    format!("{rebuild} If it persists, restore the space from a store-backup.")
                }
                None => format!(
                    "No loaded plugin indexes `{space}`, so nothing rebuilds its index or graph: restore the space from a store-backup."
                ),
            };
            Check::fail(&finding.id, finding.message, &suggestion)
        }
        CheckSeverity::Warn => {
            // The index and graph first, the head last: a writer that moves between the reads
            // can only raise the head, so a lag read this way is never smaller than a real one.
            let index = opened.index.applied();
            let graph = opened.graph.applied();
            let head = opened.documents.head();
            match (head, index, graph) {
                (Ok(head), Ok(index), Ok(graph)) => super::store_doctor::revisions_behind(
                    workspace,
                    loaded,
                    space,
                    (head, index, graph),
                ),
                _ => Check::warn(
                    &finding.id,
                    finding.message,
                    &rebuild().unwrap_or_else(unmaintained),
                ),
            }
        }
    }
}

/// `store.open` for stores that could not be `verb` ("opened" or "checked"). It always fails,
/// since nothing was checked, but a lock wait, an unreachable backend, or a space frozen or moved
/// says nothing about the stored data, and a store of another version needs only the upgrade or
/// migration [`crate::store::command_error`] names, so neither suggestion says to restore from a
/// backup (#3934, #6276); any other error's does.
fn open_check(space: &str, verb: &str, error: &umbel_store::StoreError) -> Check {
    use umbel_store::StoreError;
    let versioned;
    let suggestion = match error {
        StoreError::Busy | StoreError::Unavailable { retryable: true } => {
            "Retry store-check: another process held the space's lock, or the backend could not be reached for a moment."
        }
        StoreError::Unavailable { retryable: false } => {
            "The backend could not be reached: check its connection settings and credentials, then run store-check again."
        }
        StoreError::Frozen => {
            "The space is frozen for a move: run store-check again once store-move finishes, or run store-move-abort."
        }
        StoreError::Retired { .. } => {
            "The space has moved to another backend: run store-check where it is configured now."
        }
        StoreError::VersionUnsupported { .. }
        | StoreError::SchemaMismatch { .. }
        | StoreError::MigrationRequired(_)
        | StoreError::UpgradeRequired(_) => {
            versioned = crate::store::command_error(error).suggestion;
            versioned.as_deref().unwrap_or_default()
        }
        _ => STORE_OPEN_SUGGESTION,
    };
    Check::fail(
        "store.open",
        format!("the stores of `{space}` cannot be {verb}: {error}"),
        suggestion,
    )
}

/// Run `store-check` against an already-opened [`crate::store::SpaceStores`] handle without
/// re-entering `Stores::space` move reconciliation.
pub(crate) fn run_opened(
    workspace: &Workspace,
    opened: &crate::store::SpaceStores,
    space: &str,
    now_ms: i64,
    loaded: Option<&LoadedPlugins>,
) -> Result<Vec<Check>, CommandError> {
    run_with_journal(
        workspace,
        opened,
        space,
        now_ms,
        loaded,
        &journaled_traces(workspace),
    )
}

pub(super) fn run_with_journal(
    workspace: &Workspace,
    opened: &crate::store::SpaceStores,
    space: &str,
    now_ms: i64,
    loaded: Option<&LoadedPlugins>,
    journaled: &Result<JournalTraceWindow, String>,
) -> Result<Vec<Check>, CommandError> {
    let mut checks = Vec::new();
    let report = match opened.admin.check() {
        Ok(report) => report,
        Err(error) => {
            checks.push(open_check(space, "checked", &error));
            return Ok(checks);
        }
    };
    let mut memory_checks = Vec::new();
    for finding in report.findings {
        if finding.id.starts_with("store.memory") {
            memory_checks.push(finding_to_check(finding));
        } else if finding.id == "store.revisions" {
            checks.push(revisions_check(workspace, opened, space, loaded, finding));
        } else {
            checks.push(finding_to_check(finding));
        }
    }
    // Host-level journal cross-check for documents/records.
    match journaled
        .as_ref()
        .map_err(Clone::clone)
        .and_then(|journaled| missing_from_journal(journaled, opened.documents.as_ref(), now_ms))
    {
        Ok(missing) if missing.is_empty() => checks.push(Check::pass(
            "store.journal",
            "every store change older than a minute has a journal entry",
        )),
        Ok(missing) => checks.push(Check::warn(
            "store.journal",
            format!(
                "{} store change(s) older than a minute have no journal entry (trace ids: {})",
                missing.len(),
                missing
                    .iter()
                    .take(NAMED)
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            "A crash between a store write and its journal entry leaves this; the journal is fail-open, so nothing is lost but the audit line.",
        )),
        Err(message) => checks.push(Check::warn(
            "store.journal",
            message,
            "Run workspace-doctor.",
        )),
    }
    // A memory store that did not open (its check failed before reporting its rows) already has
    // a line saying what to do; a journal line read from it would only repeat that failure. A store
    // that opened gets the comparison whatever else failed, and PostgreSQL reports no memory
    // findings at all.
    let memory_unopened = memory_checks
        .iter()
        .any(|check| check.status == CheckStatus::Fail)
        && memory_checks
            .iter()
            .all(|check| check.id != "store.memory_rows");
    checks.extend(memory_checks);
    if !memory_unopened {
        checks.extend(super::store_memory::journal_check(
            opened.admin.as_ref(),
            journaled.as_ref().map_err(String::as_str),
            now_ms,
        ));
    }
    Ok(checks)
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if let Some(refused) = super::operator_only(&self.workspace, &context, "store-check") {
            return failure(refused);
        }
        if crate::backends::has_backend_config(self.workspace.config())
            && !crate::access::is_operator(&context)
        {
            return failure(
                CommandError::new(
                    afd::error_codes::COMMAND_NOT_EXPOSED,
                    "store-check is CLI-only and operator-only when PostgreSQL backends are configured",
                )
                .with_suggestion("Run `umbel call store-check` at the host's command line.")
                .with_retryable(false),
            );
        }
        let (space, _filter) = match view(&self.workspace, &input, &context) {
            Ok(view) => view,
            Err(error) => return failure(error),
        };
        let workspace = Arc::clone(&self.workspace);
        let stores = Arc::clone(&self.stores);
        let loaded = self.loaded.get().cloned();
        let now = context.clock().now();
        let space = space.to_string();
        let checked = blocking(move || {
            run(&workspace, &stores, &space, now, loaded.as_deref()).map(|checks| (space, checks))
        })
        .await;
        let (space, checks) = match checked {
            Ok(done) => done,
            Err(error) => return failure(error),
        };
        let healthy = checks.iter().all(|check| check.status != CheckStatus::Fail);
        let data = json!({ "space": space, "healthy": healthy, "checks": checks });
        if let Some(failed) = checks
            .iter()
            .find(|check| check.status == CheckStatus::Fail)
        {
            let details = match &data {
                Value::Object(map) => map.clone().into_iter().collect(),
                _ => std::collections::HashMap::new(),
            };
            return failure(
                CommandError::new(
                    codes::STORE_CORRUPT,
                    format!(
                        "The stores of `{space}` are unhealthy: {} ({})",
                        failed.message, failed.id
                    ),
                )
                .with_suggestion(failed.suggestion.clone().unwrap_or_default())
                .with_details(details)
                .with_retryable(false),
            );
        }
        let warnings: Vec<Warning> = checks
            .iter()
            .filter(|check| check.status == CheckStatus::Warn)
            .map(|check| {
                let id = check.id.strip_prefix("store.").unwrap_or(&check.id);
                Warning::new(format!("STORE_CHECK_{}", id.to_uppercase()), &check.message)
            })
            .collect();
        let mut options = ResultOptions::default();
        if !warnings.is_empty() {
            options.warnings = Some(warnings);
        }
        success_with(data, options)
    }
}

/// `store-check`.
pub(crate) fn store_check(
    workspace: Arc<Workspace>,
    stores: Hub,
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
) -> Builtin {
    let definition = CommandDefinition::new(
        "store-check",
        "Check a space's stores: SQLite's integrity, the index's checksums, the access tables, the revisions, the journal cross-check, and the memory store with its key file",
        vec![],
        Handler {
            workspace,
            stores,
            loaded,
        },
    )
    .with_category("store")
    .with_returns(returns_object("space, healthy and the checks"))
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
            "properties": { "space": space_property() },
            "additionalProperties": false,
        }),
    }
}

#[cfg(test)]
mod open_check_tests {
    use super::{STORE_OPEN_SUGGESTION, open_check};
    use crate::doctor::CheckStatus;
    use umbel_store::StoreError;

    /// A check that could not run always fails, so no caller reads it as healthy; only damage's
    /// suggestion says to restore (#3934).
    #[test]
    fn only_damage_says_to_restore() {
        for error in [
            StoreError::Busy,
            StoreError::Unavailable { retryable: true },
            StoreError::Unavailable { retryable: false },
            StoreError::Frozen,
            StoreError::Retired { to: None },
            StoreError::VersionUnsupported {
                found: 99,
                supported: 1,
            },
            StoreError::SchemaMismatch {
                found: 1,
                supported: 2,
            },
            StoreError::MigrationRequired("x".into()),
            StoreError::UpgradeRequired("x".into()),
        ] {
            let check = open_check("main", "checked", &error);
            assert_eq!(check.status, CheckStatus::Fail, "{error:?}");
            let suggestion = check.suggestion.unwrap();
            assert!(!suggestion.is_empty(), "{error:?}");
            assert_ne!(suggestion, STORE_OPEN_SUGGESTION, "{error:?}");
        }
        let check = open_check("main", "checked", &StoreError::Corrupt("x".into()));
        assert_eq!(check.status, CheckStatus::Fail);
        assert_eq!(check.suggestion.as_deref(), Some(STORE_OPEN_SUGGESTION));
    }
}
