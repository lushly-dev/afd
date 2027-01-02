//! The engine's commands (the specification's section 11), a step at a time.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use afd::{
    ApprovalDecision, ApprovalPolicy, CommandContext, CommandDefinition, CommandError,
    CommandHandler, CommandInterface, CommandParameter, CommandResult, ExposeOptions,
    JsonSchemaType, TaskSupport, failure, success,
};
use async_trait::async_trait;
use serde_json::json;

use crate::engine::Engine;
use crate::provider::ProviderError;
use crate::secrets::account_key;
use crate::store::{AccountRow, MailboxRow, MailboxStatus, RebuildProgress, StoreError, TokenRole};
use crate::sync::{AccountReport, SyncCounts, SyncError, sync_account_with_hooks};
use crate::work::{Accounts, WithdrawOutcome};

/// A store's refusal as a command's failure, in the engine's own words.
#[must_use]
pub fn store_failure(error: &StoreError) -> CommandError {
    match error {
        StoreError::InUse => CommandError::new("STORE_IN_USE", error.to_string())
            .with_suggestion("Stop the other loam-mail process, or send the command to it."),
        StoreError::Newer { .. } => CommandError::new("STORE_NEWER", error.to_string())
            .with_suggestion("Use the newer loam-mail that wrote this store."),
        StoreError::IndexStale => CommandError::new("INDEX_STALE", error.to_string())
            .with_suggestion("Run `loam-mail mail-rebuild`."),
        StoreError::Sending => CommandError::new("WORK_RUNNING", error.to_string())
            .with_suggestion("Wait for the in-flight send to finish, then check `mail-status`.")
            .with_retryable(true),
        StoreError::InvalidDigest(_) => CommandError::new("INVALID_INPUT", error.to_string())
            .with_retryable(false)
            .with_suggestion(
                "Dismiss this proposal with mail-operation-dismiss and recreate it with exact JSON integers.",
            ),
        other => CommandError::new("STORE_FAILED", other.to_string())
            .with_suggestion("Check the data directory and its disk, then try again."),
    }
}

/// Exposed to the command line alone: not to MCP, the in-app agent or the
/// palette (the specification's section 11).
pub(crate) fn command_line_only() -> ExposeOptions {
    ExposeOptions::new()
        .with_cli(true)
        .with_agent(false)
        .with_palette(false)
}

/// Exposed to the command line and MCP, not the in-app agent or the palette:
/// for the six person-approved commands released over MCP (plugin.spec.md,
/// section 5.1; M18, M31).
pub(crate) fn released_exposure() -> ExposeOptions {
    ExposeOptions::new()
        .with_cli(true)
        .with_mcp(true)
        .with_agent(false)
        .with_palette(false)
}

struct Rebuild {
    engine: Arc<Engine>,
}

/// Marks the store as rebuilding, throwing away what is derived, unless a
/// rebuild is under way already. Returns whether one was. Once marked, a
/// stop loses nothing: the next rebuild, or the next server, carries it on.
pub(crate) fn begin_rebuild(engine: &Engine) -> Result<bool, Box<CommandError>> {
    engine
        .with_store(|store| {
            let resumed = store.rebuilding()?;
            if !resumed {
                store.rebuild_begin()?;
            }
            Ok(resumed)
        })
        .map_err(|error| Box::new(store_failure(&error)))
}

/// Recomputes every derived table and the index of a store marked as
/// rebuilding, a batch at a time, taking the store for each batch alone, so
/// that on a server other commands run between them. `step` hears of each
/// batch; `resumed` is reported as given.
pub(crate) async fn rebuild_in_steps(
    engine: &Engine,
    now: i64,
    resumed: bool,
    mut step: impl FnMut(RebuildProgress) + Send,
) -> Result<serde_json::Value, Box<CommandError>> {
    let mut reported = 0;
    loop {
        let progress = engine
            .with_store(|store| store.rebuild_step(now))
            .map_err(|error| Box::new(store_failure(&error)))?;
        step(progress);
        // A line for each ten thousand messages, and one at the end.
        if progress.finished || progress.done >= reported + 10_000 {
            reported = progress.done;
            engine.report(&format!(
                "rebuilt {} of {} messages",
                progress.done, progress.total
            ));
        }
        if progress.finished {
            let threads = engine
                .with_store(|store| store.thread_count())
                .map_err(|error| Box::new(store_failure(&error)))?;
            return Ok(json!({
                "messages": progress.total,
                "threads": threads,
                "resumed": resumed,
            }));
        }
        // Where a server stops its work, between two batches.
        tokio::task::yield_now().await;
    }
}

#[async_trait]
impl CommandHandler for Rebuild {
    async fn execute(
        &self,
        _input: serde_json::Value,
        context: CommandContext,
    ) -> CommandResult<serde_json::Value> {
        let resumed = match begin_rebuild(&self.engine) {
            Ok(resumed) => resumed,
            Err(error) => return failure(*error),
        };
        let work = self.engine.work();
        if work.serving() {
            return success(work.ask_rebuild(resumed).json("rebuild"));
        }
        match rebuild_in_steps(&self.engine, context.clock().now(), resumed, |_| {}).await {
            Ok(rebuilt) => success(rebuilt),
            Err(error) => failure(*error),
        }
    }
}

/// `mail-rebuild`: recomputes every derived table and the search index from
/// the log (the specification's section 4.3). On a server it asks the server
/// to, and returns at once; `mail-status` reports how far it has come.
#[must_use]
pub fn rebuild(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        "mail-rebuild",
        "Recompute threads, parts and the search index from the stored mail",
        vec![],
        Rebuild { engine },
    )
    .as_mutation()
    .with_expose(command_line_only())
}

/// An optional integer parameter.
fn optional(name: &str, kind: JsonSchemaType, description: &str) -> CommandParameter {
    CommandParameter {
        name: name.to_string(),
        param_type: kind,
        description: description.to_string(),
        required: false,
        default: None,
        enum_values: None,
        schema: None,
    }
}

/// The account a command's input names, if it names one.
fn account_input(input: &serde_json::Value) -> Result<Option<i64>, Box<CommandError>> {
    match input.get("account") {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(value) => value.as_i64().map(Some).ok_or_else(|| {
            Box::new(
                CommandError::new("INVALID_INPUT", "`account` is an account's id, a number")
                    .with_suggestion("Run `loam-mail mail-status` to see the accounts' ids."),
            )
        }),
    }
}

/// The accounts a command acts on: the one named, or every one.
fn accounts_for(engine: &Engine, named: Option<i64>) -> Result<Vec<AccountRow>, Box<CommandError>> {
    let accounts = engine
        .with_store(|store| store.accounts())
        .map_err(|error| Box::new(store_failure(&error)))?;
    let accounts: Vec<AccountRow> = accounts
        .into_iter()
        .filter(|account| named.is_none_or(|id| account.id.0 == id))
        .collect();
    if accounts.is_empty() {
        let error = match named {
            Some(_) => CommandError::new("ACCOUNT_NOT_FOUND", "no account has that id")
                .with_suggestion("Run `loam-mail mail-status` to see the accounts' ids."),
            None => CommandError::new("ACCOUNT_NOT_FOUND", "no account has been added")
                .with_suggestion("Add an account first."),
        };
        return Err(Box::new(error));
    }
    Ok(accounts)
}

/// Why a pass stopped, as a command's failure.
fn sync_failure(error: &SyncError) -> CommandError {
    match error {
        SyncError::Store(error) => store_failure(error),
        SyncError::Provider(error) => provider_failure(error),
    }
}

/// A provider's refusal as a command's failure (the specification's 12.3).
#[must_use]
pub fn provider_failure(error: &ProviderError) -> CommandError {
    match error {
        ProviderError::SignIn => CommandError::new("SIGN_IN_REQUIRED", error.to_string())
            .with_suggestion("Sign in to the account again."),
        ProviderError::ReadOnly => CommandError::new("SIGN_IN_REQUIRED", error.to_string())
            .with_suggestion(
                "Run `loam-mail mail-account-add` for the account at a terminal to sign in again and allow Mail to change it and send from it.",
            ),
        ProviderError::Keychain => CommandError::new("SIGN_IN_REQUIRED", error.to_string())
            .with_suggestion(crate::secrets::REFUSED_SUGGESTION),
        ProviderError::NoCredential => CommandError::new("SIGN_IN_REQUIRED", error.to_string())
            .with_suggestion("Store the account's sign-in, then try again."),
        ProviderError::TooDeep => CommandError::new("PROVIDER_UNAVAILABLE", error.to_string())
            .with_suggestion(
                "The provider's reply cannot be read; trying again gets the same reply.",
            ),
        ProviderError::Limit(_) => CommandError::new("PROVIDER_LIMIT", error.to_string())
            .with_suggestion("Wait a while before trying again.")
            .with_retryable(true),
        _ => CommandError::new("PROVIDER_UNAVAILABLE", error.to_string())
            .with_suggestion(
                "Check the network, then try again; `loam-mail mail-sync` carries on where it stopped.",
            )
            .with_retryable(true),
    }
}

/// A pass's report as a result: ids and counts.
fn report_json(report: &AccountReport) -> serde_json::Value {
    json!({
        "account": report.account,
        "mailboxes": report.mailboxes.iter().map(|mailbox| json!({
            "mailbox": mailbox.mailbox,
            "role": mailbox.role,
            "listedInFull": mailbox.listed_in_full,
            "added": mailbox.added,
            "changed": mailbox.changed,
            "removed": mailbox.removed,
            "notReturned": mailbox.not_returned,
            "bodies": mailbox.bodies,
            "repaired": mailbox.repaired,
            "setAside": mailbox.set_aside,
            "error": mailbox.error,
        })).collect::<Vec<_>>(),
    })
}

/// One pass of sync over the account named, or every account, then a while
/// of deriving again what an older derivation read. With one account its
/// failure is the answer; with several, each one's failure is reported
/// beside the others.
pub(crate) async fn sync_now(
    engine: &Engine,
    named: Option<i64>,
    clock: &dyn afd::Clock,
) -> Result<serde_json::Value, Box<CommandError>> {
    sync_now_inner(engine, named, clock, None, None).await
}

/// One pass of sync run by the background worker, reporting structured counts
/// for task waiters on `pass_id` and stopping cleanly when `stop` is set.
pub(crate) async fn sync_now_for_work(
    engine: &Engine,
    named: Option<i64>,
    clock: &dyn afd::Clock,
    pass_id: u64,
    stop: &AtomicBool,
) -> Result<serde_json::Value, Box<CommandError>> {
    sync_now_inner(engine, named, clock, Some(pass_id), Some(stop)).await
}

async fn sync_now_inner(
    engine: &Engine,
    named: Option<i64>,
    clock: &dyn afd::Clock,
    pass_id: Option<u64>,
    stop: Option<&AtomicBool>,
) -> Result<serde_json::Value, Box<CommandError>> {
    let Some(connector) = engine.connector().cloned() else {
        return Err(Box::new(CommandError::new(
            "PROVIDER_UNAVAILABLE",
            "this build of the engine cannot reach a provider",
        )));
    };
    let should_stop = || stop.is_some_and(|flag| flag.load(Ordering::Acquire));
    let accounts = accounts_for(engine, named)?;
    let mut reports = Vec::new();
    let mut completed_headers: u64 = 0;
    let mut completed_bodies: u64 = 0;
    let mut last_counts = SyncCounts::default();
    for account in &accounts {
        if should_stop() {
            break;
        }
        let progress = |line: &str| {
            engine.report(&format!("account {}: {line}", account.id.0));
        };
        let prior_headers = completed_headers;
        let prior_bodies = completed_bodies;
        let on_counts = |counts: SyncCounts| {
            if let Some(pid) = pass_id {
                let cumulative = SyncCounts {
                    account: counts.account,
                    headers: prior_headers.saturating_add(counts.headers),
                    headers_total: prior_headers.saturating_add(counts.headers_total),
                    bodies: prior_bodies.saturating_add(counts.bodies),
                    rederived: counts.rederived,
                };
                engine
                    .work()
                    .sync_progress(pid, cumulative, counts.describe());
            }
        };
        match sync_account_with_hooks(
            engine,
            connector.as_ref(),
            account,
            engine.sync_options(),
            clock,
            &progress,
            &on_counts,
            stop,
        )
        .await
        {
            Ok(report) => {
                let headers: u64 = report.mailboxes.iter().map(|m| m.added).sum();
                let bodies: u64 = report.mailboxes.iter().map(|m| m.bodies).sum();
                completed_headers = completed_headers.saturating_add(headers);
                completed_bodies = completed_bodies.saturating_add(bodies);
                last_counts = SyncCounts {
                    account: (accounts.len() == 1).then_some(account.id.0),
                    headers: completed_headers,
                    headers_total: completed_headers,
                    bodies: completed_bodies,
                    rederived: 0,
                };
                reports.push(report_json(&report));
            }
            Err(error) if accounts.len() == 1 => return Err(Box::new(sync_failure(&error))),
            Err(error) => {
                let error = sync_failure(&error);
                reports.push(json!({
                    "account": account.id.0,
                    "error": { "code": error.code, "message": error.message },
                }));
            }
        }
    }
    // Mail an older derivation read is read again, a while each pass. A
    // failure here is reported beside the pass, which stands.
    let (rederived, rederive_error) = if should_stop() {
        (0, None)
    } else {
        rederive_for_a_while(engine, clock, pass_id, last_counts, stop).await
    };
    let rederive_error = rederive_error.map(|error| store_failure(&error).message);
    let mut out = json!({
        "accounts": reports,
        "rederived": rederived,
        "rederiveError": rederive_error,
    });
    if should_stop() {
        out["stopped"] = json!(true);
    }
    Ok(out)
}

/// Drops a cancelled task's sync waiter if the handler future is aborted by
/// `tasks/cancel`, recording the final `statusMessage` saying whether the pass
/// stopped or goes on.
struct SyncTaskGuard<'a> {
    engine: &'a Engine,
    pass_id: u64,
    waiter_id: u64,
    accounts: Accounts,
    trace_id: Option<String>,
    armed: bool,
}

impl Drop for SyncTaskGuard<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let outcome = self
            .engine
            .work()
            .withdraw_sync_task(self.pass_id, self.waiter_id);
        let message = match outcome {
            WithdrawOutcome::Stopped => {
                format!("{}: cancelled; the pass stopped", self.accounts.label())
            }
            WithdrawOutcome::Continues => format!(
                "{}: cancelled; the pass goes on for another request",
                self.accounts.label()
            ),
            WithdrawOutcome::AlreadyEnded => return,
        };
        if let Some(trace_id) = &self.trace_id {
            self.engine.work().record_cancel_message(trace_id, message);
        }
    }
}

struct Sync {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Sync {
    async fn execute(
        &self,
        input: serde_json::Value,
        context: CommandContext,
    ) -> CommandResult<serde_json::Value> {
        let named = match account_input(&input) {
            Ok(named) => named,
            Err(error) => return failure(*error),
        };
        let follow = input
            .get("follow")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let engine = &self.engine;
        let work = engine.work();
        if work.serving() {
            if follow {
                return failure(
                    CommandError::new(
                        "INVALID_INPUT",
                        "`follow` is for the command line with no server; the server syncs every few minutes",
                    )
                    .with_suggestion("Call mail-sync without `follow` to ask for a pass now."),
                );
            }
            // The account named must be there now, so the caller hears of it.
            if let Err(error) = accounts_for(engine, named) {
                return failure(*error);
            }
            let accounts = named.map_or(Accounts::All, Accounts::One);
            if !context.is_task() {
                return success(work.ask_sync(accounts).json("sync"));
            }
            return self.wait_for_task(accounts, named, &context).await;
        }
        if follow && context.interface != Some(CommandInterface::Cli) {
            return failure(
                CommandError::new("INVALID_INPUT", "`follow` runs only at the command line")
                    .with_suggestion("Call mail-sync without `follow`; each call runs one pass."),
            );
        }
        let clock = context.clock();
        loop {
            match sync_now(engine, named, clock).await {
                Ok(report) if !follow => return success(report),
                Ok(_) => {}
                Err(error) => return failure(*error),
            }
            engine.report("waiting before the next pass");
            tokio::time::sleep(engine.sync_options().every).await;
        }
    }
}

impl Sync {
    /// Asks the server's worker for a sync pass and waits for it without
    /// holding the store, reporting progress in ids and counts only.
    async fn wait_for_task(
        &self,
        accounts: Accounts,
        named: Option<i64>,
        context: &CommandContext,
    ) -> CommandResult<serde_json::Value> {
        let mut handle = self.engine.work().ask_sync_task(accounts);
        let mut guard = SyncTaskGuard {
            engine: &self.engine,
            pass_id: handle.pass_id,
            waiter_id: handle.waiter_id,
            accounts,
            trace_id: context.trace_id.clone(),
            armed: true,
        };
        let limits = self.engine.limits();
        let wait_for = limits.task_run.saturating_sub(limits.task_lead);
        let deadline = tokio::time::Instant::now() + wait_for;

        let mut last_message: Option<String> = None;
        let initial = handle.rx.borrow_and_update().clone();
        if let Some(outcome) = initial.ended {
            guard.armed = false;
            return success(json!({
                "work": "sync",
                "account": named,
                "finished": true,
                "outcome": outcome,
            }));
        }
        if let Some(message) = initial.message {
            context.report_progress(&message);
            last_message = Some(message);
        }

        loop {
            tokio::select! {
                changed = handle.rx.changed() => {
                    let snapshot = handle.rx.borrow_and_update().clone();
                    if let Some(message) = snapshot.message
                        && last_message.as_deref() != Some(message.as_str())
                    {
                        context.report_progress(&message);
                        last_message = Some(message);
                    }
                    if let Some(outcome) = snapshot.ended {
                        guard.armed = false;
                        return success(json!({
                            "work": "sync",
                            "account": named,
                            "finished": true,
                            "outcome": outcome,
                        }));
                    }
                    if changed.is_err() {
                        guard.armed = false;
                        return failure(
                            CommandError::new(
                                "WORK_STOPPED",
                                "the sync pass ended without reporting an outcome",
                            )
                            .with_suggestion(
                                "Read mail-status to see the engine's current sync state.",
                            ),
                        );
                    }
                }
                () = tokio::time::sleep_until(deadline) => {
                    let counts = handle.rx.borrow().counts;
                    self.engine
                        .work()
                        .detach_sync_task(guard.pass_id, guard.waiter_id);
                    guard.armed = false;
                    let suggestion = "Read mail-status for the pass's current state, or start another mail-sync task to keep following it.";
                    let mut result = success(json!({
                        "work": "sync",
                        "account": named,
                        "finished": false,
                        "counts": {
                            "headers": counts.headers,
                            "headersTotal": counts.headers_total,
                            "bodies": counts.bodies,
                            "rederived": counts.rederived,
                        },
                        "suggestion": suggestion,
                    }));
                    result.suggestions = Some(vec![suggestion.to_string()]);
                    return result;
                }
            }
        }
    }
}

/// `mail-sync`: runs a pass of sync over every account, or the one named
/// (the specification's section 5.7). With `follow`, at the command line, it
/// keeps syncing until stopped. On a server it asks the server for a pass and
/// returns at once; called as an MCP task it waits for its pass and reports
/// counts (`tasks/spec.md`, 8.1).
#[must_use]
pub fn sync(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        "mail-sync",
        "Bring mail from the accounts' providers into the store",
        vec![
            optional(
                "account",
                JsonSchemaType::Integer,
                "The account to sync; every account when left out",
            ),
            optional(
                "follow",
                JsonSchemaType::Boolean,
                "At the command line: keep syncing until stopped",
            ),
        ],
        Sync { engine },
    )
    .as_mutation()
    .with_task(TaskSupport::Optional)
    .with_expose(ExposeOptions::new().with_cli(true).with_mcp(true))
}

/// How long a pass of `mail-sync` spends deriving again what an older
/// version of the derivation read.
const REDERIVE_FOR: std::time::Duration = std::time::Duration::from_secs(30);

/// Derives again, newest first, what an older derivation read, for at most
/// [`REDERIVE_FOR`]. Returns how many messages it derived, and why it stopped
/// short when it did.
async fn rederive_for_a_while(
    engine: &Engine,
    clock: &dyn afd::Clock,
    pass_id: Option<u64>,
    mut counts: SyncCounts,
    stop: Option<&AtomicBool>,
) -> (u64, Option<StoreError>) {
    let started = std::time::Instant::now();
    let mut done = 0u64;
    while started.elapsed() < REDERIVE_FOR {
        if stop.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            break;
        }
        let batch = match engine.with_store(|store| store.rederive_stale(200, clock.now())) {
            Ok(batch) => batch,
            // What was derived before the failure stays derived.
            Err(error) => return (done, Some(error)),
        };
        if batch == 0 {
            break;
        }
        done += u64::try_from(batch).unwrap_or(u64::MAX);
        engine.report(&format!("derived {done} messages again"));
        if let Some(pid) = pass_id {
            counts.rederived = done;
            engine
                .work()
                .sync_progress(pid, counts, format!("rederiving: {done} messages"));
        }
        // Where a server stops its work, between two batches.
        tokio::task::yield_now().await;
    }
    (done, None)
}

/// A mailbox's state (the specification's section 5.7).
fn mailbox_state(row: &MailboxRow, status: &MailboxStatus) -> &'static str {
    if row.cursor.is_none() || status.counts.awaited > 0 {
        "listing"
    } else if row.header_only || status.bodies_wanted == 0 {
        "synced"
    } else {
        "listed"
    }
}

/// How many of the newest proposals `mail-status` names.
const PROPOSALS_SHOWN: u32 = 20;

struct Status {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for Status {
    async fn execute(
        &self,
        input: serde_json::Value,
        context: CommandContext,
    ) -> CommandResult<serde_json::Value> {
        let named = match account_input(&input) {
            Ok(named) => named,
            Err(error) => return failure(*error),
        };
        let accounts = match accounts_for(&self.engine, named) {
            Ok(accounts) => accounts,
            Err(error) => return failure(*error),
        };
        let now = context.clock().now();
        let read = self.engine.with_store(|store| {
            let stale = store.stale_count()?;
            let screening = crate::screening::status_json(store, now)?;
            let mut result = Vec::new();
            for account in &accounts {
                let mut mailboxes = Vec::new();
                let mut synced = true;
                for row in store.mailboxes(account.id)? {
                    if row.gone {
                        continue;
                    }
                    let status = store.mailbox_status(row.id)?;
                    let state = mailbox_state(&row, &status);
                    synced &= state == "synced";
                    mailboxes.push(json!({
                        "mailbox": row.id.0,
                        // The name is the provider's text: labelled as
                        // content (the specification's section 12.1).
                        "name": { "trust": "content", "text": row.name },
                        "role": row.role.as_str(),
                        "state": state,
                        "listed": row.listed,
                        "headers": status.counts.headers_held,
                        "bodies": status.counts.bodies_held,
                        "bodiesWanted": if row.header_only { 0 } else { status.bodies_wanted },
                        "bodiesUnreturned": status.bodies_unreturned,
                        "awaited": status.counts.awaited,
                        "unreturned": status.counts.unreturned,
                        "lastPassAt": row.last_pass_at,
                        "lastError": row.last_error,
                    }));
                }
                result.push(json!({
                    "account": account.id.0,
                    "provider": account.provider,
                    "synced": synced && !mailboxes.is_empty(),
                    "mailboxes": mailboxes,
                }));
            }
            store.expire_proposals(now)?;
            let states = store.operation_states()?;
            // What awaits the person: the newest proposals, with their
            // command, counts and proposer (9.4).
            let tokens = store.tokens()?;
            let agent_tokens = tokens
                .iter()
                .filter(|token| token.role == TokenRole::Agent)
                .count();
            let approver_tokens = tokens
                .iter()
                .filter(|token| token.role == TokenRole::Approver)
                .count();
            let token_counts = json!({
                "agents": agent_tokens,
                "approvers": approver_tokens,
            });
            let mut waiting = Vec::new();
            for row in store.proposals(None, PROPOSALS_SHOWN)? {
                let counts = store.operation_counts(row.id)?;
                let shown = crate::operate::operation_json(&row, &counts, &tokens);
                waiting.push(json!({
                    "operation": row.id,
                    "command": row.command,
                    "messages": row.messages,
                    "waiting": counts.waiting,
                    "proposal": shown["proposal"],
                }));
            }
            let operations = json!({
                "running": states.running,
                "stopped": states.stopped,
                "proposed": states.proposed,
                "proposals": waiting,
            });
            let (unknown_total, unknown_rows) = store.unknown_outbound(PROPOSALS_SHOWN)?;
            let sending_total = store.sending_outbound_count()?;
            let mut unknown_sends = Vec::with_capacity(unknown_rows.len());
            for row in &unknown_rows {
                // A reply set's attempt names its set and reply, so the person
                // settles it by id, never by its recipients.
                let reply = if row.kind == "replyset" {
                    store.reply_of_attempt(row.id)?
                } else {
                    None
                };
                unknown_sends.push(json!({
                    "outbound": row.id,
                    "draft": row.draft,
                    "revision": row.draft_revision,
                    "replyset": reply.map(|(set, _)| set),
                    "reply": reply.map(|(_, reply)| reply),
                    "account": row.account.0,
                    "kind": row.kind,
                    "recipients": row.recipients,
                    "startedAt": row.started_at,
                    "finishedAt": row.finished_at,
                    "error": row.error,
                }));
            }
            let outbound = json!({
                "sending": sending_total,
                "unknown": unknown_total,
                "unknownSends": unknown_sends,
            });
            Ok((result, stale, screening, operations, outbound, token_counts))
        });
        match read {
            Ok((accounts, stale, screening, operations, outbound, token_counts)) => {
                #[cfg_attr(not(feature = "test-doubles"), allow(unused_mut))]
                let mut payload = json!({
                    "accounts": accounts,
                    // Messages an older derivation read, waiting to be read again.
                    "stale": stale,
                    // Whether classes can be read, the queue, suggestions waiting
                    // and recent blocks (the specification's 7.3).
                    "screening": screening,
                    // What a running server carries on; null without one.
                    "work": self.engine.work().status(),
                    // Changes to mail at the provider that run now, that stopped
                    // before their end and can be resumed (9.1), and that wait
                    // for the person's approval (9.4).
                    "operations": operations,
                    // Outbound sends whose outcome is unknown (9.5).
                    "outbound": outbound,
                    // Counts of configured MCP tokens by role (plugin.spec.md 4.3).
                    "tokens": token_counts,
                });
                #[cfg(feature = "test-doubles")]
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("build".to_string(), json!({ "testDoubles": true }));
                }
                success(payload)
            }
            Err(error) => failure(store_failure(&error)),
        }
    }
}

/// `mail-status`: each account's sync state, mailbox by mailbox (the
/// specification's section 5.7).
#[must_use]
pub fn status(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        "mail-status",
        "Show how far each account's mail has synced",
        vec![optional(
            "account",
            JsonSchemaType::Integer,
            "The account to show; every account when left out",
        )],
        Status { engine },
    )
    .with_expose(ExposeOptions::new().with_cli(true).with_mcp(true))
}

/// The providers an account can be added for in this build.
const PROVIDERS: &[&str] = &["icloud", "gmail"];

/// The longest address an account may have (RFC 5321's path limit).
const MOST_ADDRESS: usize = 254;

/// How the command line gathers a provider's sign-in before running
/// `mail-account-add` (never passed in command input, section 3.5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredentialKind {
    /// Prompt the person for a secret without echo (iCloud app-specific password).
    Password,
    /// Run the Desktop app OAuth 2.0 loopback browser sign-in flow for Gmail.
    GmailOAuth {
        /// The Gmail address being added (passed as `login_hint`).
        address: String,
    },
}

/// A secret the command line gathers and keeps in the keychain before it runs
/// a command: never in the command's input (the specification's section 3.5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialAsk {
    /// Where the secret is kept.
    pub key: String,
    /// What the command line asks (used for password prompts).
    pub prompt: String,
    /// How the secret is gathered.
    pub kind: CredentialKind,
}

/// The secret the command line must gather before running `command` with
/// `input`, if any.
#[must_use]
pub fn credential_for(command: &str, input: &serde_json::Value) -> Option<CredentialAsk> {
    if command != "mail-account-add" {
        return None;
    }
    let (provider, address) = account_fields(input).ok()?;
    let key = account_key(provider, &address);
    match provider {
        "gmail" => Some(CredentialAsk {
            key,
            prompt: String::new(),
            kind: CredentialKind::GmailOAuth { address },
        }),
        _ => Some(CredentialAsk {
            key,
            prompt: format!("App-specific password for {address} (not shown): "),
            kind: CredentialKind::Password,
        }),
    }
}

/// What the person is asked to approve for a person's command, in the
/// engine's words: `None` for the command's own prompt. The account's
/// address is the person's own, typed at the terminal, not text from mail.
#[must_use]
pub fn approval_summary(
    engine: &Engine,
    command: &str,
    input: &serde_json::Value,
    now: i64,
) -> Option<String> {
    match command {
        "mail-account-add" => {
            let (provider, address) = account_fields(input).ok()?;
            Some(format!(
                "Add the {provider} account {address}, and sign in to check that the sign-in works"
            ))
        }
        REMOVE => {
            let account = account_input(input).ok()??;
            let preview = engine
                .with_store(|store| store.removal_preview(crate::store::AccountId(account)))
                .ok()??;
            let provider = provider_name(&preview.account.provider);
            // Drafts are the engine's own, kept nowhere else: they do not
            // come back when the account is added again.
            let drafts = if preview.drafts == 0 {
                String::new()
            } else {
                format!(
                    ", and its {}, which are kept nowhere else and go for good (their text stays in the journal)",
                    counted(preview.drafts, "draft", "drafts")
                )
            };
            let replysets = if preview.replysets == 0 {
                String::new()
            } else {
                format!(
                    ", and its {}, which are kept nowhere else and go for good",
                    counted(preview.replysets, "reply set", "reply sets")
                )
            };
            let unknown_sends = if preview.unknown_sends == 0 {
                String::new()
            } else {
                format!(
                    ", and the records of {} whose outcome is unknown",
                    counted(preview.unknown_sends, "send", "sends")
                )
            };
            Some(format!(
                "Remove the {provider} account {}: delete its {} and the {} only it has shown from the store on this computer{drafts}{replysets}{unknown_sends}, and its sign-in from {}. Nothing changes at {provider}; adding the account again syncs its mail again",
                preview.account.address,
                counted(preview.mailboxes, "mailbox", "mailboxes"),
                counted(preview.messages, "message", "messages"),
                crate::secrets::STORE,
            ))
        }
        crate::screening::ACCEPT => crate::screening::approval_summary(engine, input),
        crate::screen_batch::BATCH => crate::screen_batch::approval_summary(engine, input),
        crate::policy::SET => crate::policy::approval_summary(engine, input),
        crate::operations::APPROVE => crate::operations::approval_summary(engine, input, now),
        crate::drafts::SEND => crate::drafts::approval_summary(engine, input),
        crate::replysets::SEND => crate::replysets::approval_summary(engine, input),
        crate::replysets::PART_SEND => crate::replysets::part_approval_summary(engine, input),
        crate::unsubscribe::UNSUBSCRIBE => crate::unsubscribe::approval_summary(engine, input),
        _ => crate::tokens::approval_summary(command, input),
    }
}

/// `mail-account-add`'s provider and address, checked, with the address's
/// domain in lower case, so that one account is not added twice by a
/// difference of case.
fn account_fields(input: &serde_json::Value) -> Result<(&str, String), Box<CommandError>> {
    let provider = input
        .get("provider")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    if !PROVIDERS.contains(&provider) {
        return Err(Box::new(
            CommandError::new("INVALID_INPUT", "`provider` is not one this build can add")
                .with_suggestion("Use `icloud` or `gmail`."),
        ));
    }
    let address = input
        .get("address")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let plausible = address.len() <= MOST_ADDRESS
        && address
            .split_once('@')
            .is_some_and(|(local, domain)| !local.is_empty() && domain.contains('.'))
        && !address.chars().any(|c| c.is_whitespace() || c.is_control());
    if !plausible {
        return Err(Box::new(
            CommandError::new("INVALID_INPUT", "`address` is not an email address")
                .with_suggestion("Give the address the account signs in with."),
        ));
    }
    let (local, domain) = address.split_once('@').unwrap_or((address, ""));
    Ok((provider, format!("{local}@{}", domain.to_ascii_lowercase())))
}

struct AccountAdd {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for AccountAdd {
    async fn execute(
        &self,
        input: serde_json::Value,
        context: CommandContext,
    ) -> CommandResult<serde_json::Value> {
        let (provider, address) = match account_fields(&input) {
            Ok(fields) => fields,
            Err(error) => return failure(*error),
        };
        let address = address.as_str();
        let engine = &self.engine;
        // The sign-in is the keychain's: the command line put it there.
        match engine.secrets().get(&account_key(provider, address)) {
            Ok(Some(_)) => {}
            Ok(None) => {
                return failure(
                    CommandError::new(
                        "SIGN_IN_REQUIRED",
                        "there is no stored sign-in for the account",
                    )
                    .with_suggestion("Run `loam-mail mail-account-add` at a terminal to sign in."),
                );
            }
            Err(error) => {
                return failure(
                    CommandError::new("SIGN_IN_REQUIRED", error.to_string())
                        .with_suggestion(crate::secrets::REFUSED_SUGGESTION),
                );
            }
        }
        let Some(connector) = engine.connector().cloned() else {
            return failure(CommandError::new(
                "PROVIDER_UNAVAILABLE",
                "this build of the engine cannot reach a provider",
            ));
        };
        // Signing in proves the sign-in works; nothing is read or changed.
        let candidate = AccountRow {
            id: crate::store::AccountId(0),
            provider: provider.to_string(),
            address: address.to_string(),
        };
        match connector.connect(&candidate).await {
            Ok(mut session) => session.close().await,
            Err(error) => return failure(sync_failure(&SyncError::Provider(error))),
        }
        let now = context.clock().now();
        let added = engine.with_store(|store| {
            let existed = store
                .accounts()?
                .iter()
                .any(|account| account.provider == provider && account.address == address);
            let account = store.add_account(provider, address, now)?;
            Ok((account, !existed))
        });
        match added {
            Ok((account, new)) => success(json!({
                "account": account.0,
                "provider": provider,
                "added": new,
            })),
            Err(error) => failure(store_failure(&error)),
        }
    }
}

/// `mail-account-add`: adds an account once its sign-in, which the command
/// line keeps in the keychain, works. A person's command (the
/// specification's section 3.5).
#[must_use]
pub fn account_add(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        "mail-account-add",
        "Add a mail account, checking that its sign-in works",
        vec![
            CommandParameter {
                name: "provider".to_string(),
                param_type: JsonSchemaType::String,
                description: "The account's provider: icloud or gmail".to_string(),
                required: true,
                default: None,
                enum_values: Some(PROVIDERS.iter().map(|provider| json!(provider)).collect()),
                schema: None,
            },
            CommandParameter::required_string("address", "The address the account signs in with"),
        ],
        AccountAdd { engine },
    )
    .as_mutation()
    .with_confirm_prompt("Add the account and sign in to check that the sign-in works")
    // Input that cannot be added is refused by the handler without asking
    // the person about it; anything else waits for the person's approval.
    .with_approval(ApprovalPolicy::when(|input, _context| {
        if account_fields(input).is_ok() {
            ApprovalDecision::Required
        } else {
            ApprovalDecision::NotRequired
        }
    }))
    .with_expose(command_line_only())
}

struct AccountList {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for AccountList {
    async fn execute(
        &self,
        _input: serde_json::Value,
        _context: CommandContext,
    ) -> CommandResult<serde_json::Value> {
        match self.engine.with_store(|store| store.accounts()) {
            Ok(accounts) => success(json!({
                "accounts": accounts.iter().map(|account| json!({
                    "account": account.id.0,
                    "provider": account.provider,
                    "address": account.address,
                })).collect::<Vec<_>>(),
            })),
            Err(error) => failure(store_failure(&error)),
        }
    }
}

/// `mail-account-list`: the accounts the engine syncs.
#[must_use]
pub fn account_list(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        "mail-account-list",
        "List the mail accounts",
        vec![],
        AccountList { engine },
    )
    .with_expose(ExposeOptions::new().with_cli(true).with_mcp(true))
}

/// The name of the command that removes an account.
const REMOVE: &str = "mail-account-remove";

/// A provider's name as a person writes it.
fn provider_name(provider: &str) -> &str {
    match provider {
        "icloud" => "iCloud",
        "gmail" => "Gmail",
        other => other,
    }
}

/// `n` and the noun that goes with it.
fn counted(n: u64, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

struct AccountRemove {
    engine: Arc<Engine>,
}

#[async_trait]
impl CommandHandler for AccountRemove {
    async fn execute(
        &self,
        input: serde_json::Value,
        context: CommandContext,
    ) -> CommandResult<serde_json::Value> {
        let engine = &self.engine;
        let named = match account_input(&input) {
            Ok(Some(named)) => named,
            Ok(None) => {
                return failure(
                    CommandError::new("INVALID_INPUT", "`account` is required").with_suggestion(
                        "Run `loam-mail mail-account-list` to see the accounts' ids.",
                    ),
                );
            }
            Err(error) => return failure(*error),
        };
        let account = match accounts_for(engine, Some(named)) {
            Ok(mut accounts) => accounts.remove(0),
            Err(error) => return failure(*error),
        };
        if matches!(
            engine.with_store(|store| store.has_sending_outbound(account.id)),
            Ok(true)
        ) {
            return failure(store_failure(&StoreError::Sending));
        }
        let work = engine.work();
        let serving = work.serving();
        let busy = || {
            failure(
                CommandError::new("WORK_RUNNING", "mail work is still running")
                    .with_suggestion(
                        "Wait for the current change, sync or rebuild to finish, then try again.",
                    )
                    .with_retryable(true),
            )
        };
        let _paused = if serving {
            let Some(paused) = work.pause() else {
                return busy();
            };
            Some(paused)
        } else {
            None
        };
        let now = context.clock().now();
        // Keep the store through the check and deletion. A call starting
        // after the check cannot read the operation before it disappears.
        let removed = match engine.with_store(|store| {
            let going = store.removal_operations(account.id)?;
            if engine.operating_any(&going) {
                return Ok(None);
            }
            let removed = store.remove_account(account.id, now)?;
            work.forget_operations(&going);
            Ok(Some(removed))
        }) {
            Ok(Some(removed)) => removed,
            Ok(None) => return busy(),
            Err(error) => {
                // What was derived may already be gone: derive it again,
                // so a failed removal does not leave the mail unlisted.
                let mut refused = store_failure(&error);
                if engine
                    .with_store(|store| store.rebuilding())
                    .unwrap_or(false)
                {
                    if serving {
                        work.ask_rebuild(true);
                    } else if rebuild_in_steps(engine, now, true, |_| {}).await.is_err() {
                        refused = refused.with_suggestion(
                            "Run `loam-mail mail-rebuild` so the mail is listed again, then try the removal again.",
                        );
                    }
                }
                return failure(refused);
            }
        };
        // A pass asked for the account alone has nothing left to do.
        work.forget_account(account.id.0);
        // The sign-in goes too; the account is gone whether or not the
        // keychain lets it.
        let sign_in_removed = engine
            .secrets()
            .delete(&account_key(&account.provider, &account.address))
            .is_ok();
        // What was derived was thrown away: derive what is left.
        let rebuild = if serving {
            work.ask_rebuild(false).json("rebuild")
        } else {
            match rebuild_in_steps(engine, now, false, |_| {}).await {
                Ok(rebuilt) => rebuilt,
                Err(error) => json!({ "error": { "code": error.code, "message": error.message } }),
            }
        };
        success(json!({
            "account": account.id.0,
            "removed": true,
            "messages": removed.messages,
            "files": removed.files,
            "filesLeft": removed.files_left,
            "signInRemoved": sign_in_removed,
            "rebuild": rebuild,
        }))
    }
}

/// `mail-account-remove`: removes an account and deletes its mail from the
/// store, not from the provider, and its sign-in from the keychain. A
/// person's command, and destructive: what it deletes comes back only by
/// adding the account again and syncing (the specification's section 11).
#[must_use]
pub fn account_remove(engine: Arc<Engine>) -> CommandDefinition {
    CommandDefinition::new(
        REMOVE,
        "Remove a mail account and delete its mail from this computer, not from the provider",
        vec![CommandParameter {
            name: "account".to_string(),
            param_type: JsonSchemaType::Integer,
            description: "The account's id, as mail-account-list shows it".to_string(),
            required: true,
            default: None,
            enum_values: None,
            schema: None,
        }],
        AccountRemove { engine },
    )
    .as_mutation()
    .with_destructive(true)
    .with_confirm_prompt(
        "Remove the account and delete its mail from this computer; the provider keeps it",
    )
    .with_approval(ApprovalPolicy::Required)
    .with_expose(command_line_only())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::home::Home;

    #[test]
    fn a_rebuild_takes_the_store_a_batch_at_a_time() {
        let directory = tempfile::tempdir().unwrap();
        let engine = Engine::new(Some(Home::at(directory.path().join("data"))));
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let resumed = begin_rebuild(&engine).unwrap();
        assert!(!resumed);
        assert!(begin_rebuild(&engine).unwrap(), "one is under way");
        let mut steps = 0;
        let rebuilt = runtime
            .block_on(rebuild_in_steps(&engine, 0, resumed, |_| {
                // Another command, between two batches: it would wait for
                // ever if the rebuild held the store from batch to batch.
                engine.with_store(|store| store.accounts()).unwrap();
                steps += 1;
            }))
            .unwrap();
        assert!(steps >= 1);
        assert_eq!(rebuilt["resumed"], json!(false));
        assert!(!engine.with_store(|store| store.rebuilding()).unwrap());
    }
}
