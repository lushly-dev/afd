//! `store-check`: the integrity of a space's stores and the cross-check against the journal.

use super::store_common::{space_property, view};
use super::{Builtin, blocking, returns_object};
use crate::doctor::{Check, CheckStatus};
use crate::store::{Hub, codes};
use crate::workspace::Workspace;
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    ResultOptions, Warning, failure, success_with,
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::Arc;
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
}

/// Trace ids held by the retained journal segments, plus the retention floor timestamp if
/// older segments have been pruned (`first_seq > 1`).
#[derive(Clone, Default)]
pub(super) struct JournalTraceWindow {
    pub(super) traces: HashSet<String>,
    pub(super) retained_since_ms: Option<i64>,
}

/// Stream the retained journal segments (or PostgreSQL `@state` event log in shared deployments)
/// to gather trace ids and retention floor.
fn journaled_traces(workspace: &Workspace) -> Result<JournalTraceWindow, String> {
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
                && !missing.contains(trace)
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

pub(crate) fn run(
    workspace: &Workspace,
    stores: &Hub,
    space: &str,
    now_ms: i64,
) -> Result<Vec<Check>, CommandError> {
    let opened = match stores.space(space) {
        Ok(opened) => opened,
        Err(error) => {
            return Ok(vec![Check::fail(
                "store.open",
                format!("the stores of `{space}` cannot be opened: {error}"),
                STORE_OPEN_SUGGESTION,
            )]);
        }
    };
    run_opened(workspace, &opened, space, now_ms)
}

/// Run `store-check` against an already-opened [`crate::store::SpaceStores`] handle without
/// re-entering `Stores::space` move reconciliation.
pub(crate) fn run_opened(
    workspace: &Workspace,
    opened: &crate::store::SpaceStores,
    space: &str,
    now_ms: i64,
) -> Result<Vec<Check>, CommandError> {
    let mut checks = Vec::new();
    let journaled = journaled_traces(workspace);
    let report = match opened.admin.check() {
        Ok(report) => report,
        Err(error) => {
            checks.push(Check::fail(
                "store.open",
                format!("the stores of `{space}` cannot be checked: {error}"),
                STORE_OPEN_SUGGESTION,
            ));
            return Ok(checks);
        }
    };
    let mut memory_checked_rows = false;
    let mut memory_checks = Vec::new();
    for finding in report.findings {
        if finding.id == "store.memory_rows" {
            memory_checked_rows = true;
        }
        if finding.id.starts_with("store.memory") {
            memory_checks.push(finding_to_check(finding));
        } else {
            checks.push(finding_to_check(finding));
        }
    }
    // Host-level journal cross-check for documents/records.
    match journaled
        .clone()
        .and_then(|journaled| missing_from_journal(&journaled, opened.documents.as_ref(), now_ms))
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
    checks.extend(memory_checks);
    if memory_checked_rows {
        checks.push(super::store_memory::journal_check(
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
        let now = context.clock().now();
        let space = space.to_string();
        let checked =
            blocking(move || run(&workspace, &stores, &space, now).map(|checks| (space, checks)))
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
pub(crate) fn store_check(workspace: Arc<Workspace>, stores: Hub) -> Builtin {
    let definition = CommandDefinition::new(
        "store-check",
        "Check a space's stores: SQLite's integrity, the index's checksums, the access tables, the revisions, the journal cross-check, and the memory store with its key file",
        vec![],
        Handler { workspace, stores },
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
