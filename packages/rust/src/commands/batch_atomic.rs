//! Atomic batch execution (`spec/atomic-batch.md`): up-front validation,
//! sequential execution, and reverse-order undo-based rollback.

use super::execute::{command_not_found, elapsed_ms};
use super::registry::{call_not_granted, read_lock};
#[allow(clippy::wildcard_imports)]
use super::*;
use crate::idempotency::atomic_guard::AtomicGuard;

pub(super) struct AtomicBatchState {
    pub(super) start_time: Instant,
    pub(super) started_at: String,
    pub(super) timeout_ms: Option<f64>,
    pub(super) deadline: Option<Instant>,
    pub(super) batch_trace_id: Option<String>,
    pub(super) base_context: CommandContext,
    pub(super) caller_cancellation: Option<crate::cancellation::CancellationSignal>,
    #[cfg(feature = "native")]
    pub(super) batch_deadline_signal: Option<crate::cancellation::CancellationSignal>,
    pub(super) command_metadata: Vec<(String, String)>,
}

/// Why the batch that runs with `context` is refused (A13), once one of its calls has shown it.
fn guard_refusal(context: &CommandContext) -> Option<CommandError> {
    context.atomic_guard.as_ref()?.refusal()
}

/// What a caller does about a keyed batch whose entries stay in place (A13, A14).
fn missing_only(label: &str, wait: bool) -> String {
    let check = if wait {
        format!("Wait for {label} to end, then check")
    } else {
        "Check".to_owned()
    };
    format!(
        "{check} which entries are in effect, and send only the missing ones with a new idempotency key"
    )
}

impl CommandRegistry {
    /// Up-front validation for one atomic batch entry (`spec/atomic-batch.md`, A5):
    /// checks grant/exposure/visibility/context/idempotency/input/context-fields/output-budget/scopes
    /// before executing any command middleware or handler.
    pub(super) fn validate_command_for_atomic(
        &self,
        name: &str,
        input: serde_json::Value,
        mut context: CommandContext,
    ) -> Option<CommandError> {
        if context.interface == Some(CommandInterface::Apps)
            && !self.app_call_granted(name, &context)
        {
            return Some(call_not_granted());
        }
        let active_context = context.active_context();
        let visible = |candidate: &CommandDefinition| {
            context
                .interface
                .is_none_or(|interface| candidate.expose.is_exposed_to(interface))
        };
        let known = |candidate: &CommandDefinition| {
            context
                .server()
                .known
                .as_ref()
                .is_none_or(|known| known.allows(candidate))
        };
        let command = self
            .get(name)
            .filter(|command| known(command))
            .filter(|command| !context.server().remote || visible(command));
        let Some(command) = command else {
            let listed = context
                .server()
                .tool_surface
                .as_ref()
                .and_then(|surface| surface.visible.as_ref());
            let callable: Vec<String> = read_lock(&self.commands)
                .ordered
                .iter()
                .filter(|candidate| visible(candidate))
                .filter(|candidate| candidate.is_accessible_in_context(active_context.as_deref()))
                .filter(|candidate| listed.is_none_or(|listed| listed.allows(candidate)))
                .map(|candidate| candidate.name.clone())
                .collect();
            return Some(command_not_found(name, &callable, context.server().remote));
        };
        if let Some(interface) = context.interface {
            if !command.expose.is_exposed_to(interface) {
                return Some(
                    CommandError::new(
                        error_codes::COMMAND_NOT_EXPOSED,
                        format!("Command '{name}' is not exposed to {interface}"),
                    )
                    .with_suggestion(format!(
                        "Call it from an interface it is exposed to, or set expose.{interface} to true in its definition"
                    ))
                    .with_retryable(false)
                    .with_recovery(crate::errors::Recovery::external()),
                );
            }
        }
        if let Some(active) = active_context.as_deref() {
            if !command.is_accessible_in_context(Some(active)) {
                let listed = context
                    .server()
                    .tool_surface
                    .as_ref()
                    .and_then(|surface| surface.visible.as_ref());
                let can = |tool_name: &str| {
                    self.get(tool_name).is_some_and(|tool| {
                        visible(&tool)
                            && known(&tool)
                            && tool.is_accessible_in_context(Some(active))
                            && listed.is_none_or(|listed| listed.allows(&tool))
                    })
                };
                return Some(crate::contexts::not_in_context_error(&command, active, can));
            }
        }
        let call_key = crate::idempotency::key::resolve(&context);
        if call_key == crate::idempotency::key::CallKey::Invalid {
            return Some(crate::idempotency::invalid_idempotency_key_error());
        }
        let carries_key = call_key.key().is_some() && context.server().task_progress.is_none();
        let step = self.idempotency_step();
        let acting_step = step.as_ref().filter(|_| {
            carries_key && command.idempotency == Some(crate::IdempotencySupport::Keyed)
        });
        if let Some(step) = acting_step {
            if let Err(error) = step.principal(&context) {
                return Some(*error);
            }
        }
        let validated = match self.validate(&command, input) {
            Ok(v) => v,
            Err(error) => return Some(*error),
        };
        let context_fields = Arc::clone(&read_lock(&self.context_fields));
        if let Err(error) = apply_context_fields(
            &context_fields.0,
            &context_fields.1,
            &command.name,
            &mut context,
        ) {
            return Some(*error);
        }
        if let Err(error) = crate::output_budget::apply_output_budget(&command, &mut context) {
            return Some(*error);
        }
        if acting_step.is_some() {
            let fields: serde_json::Map<String, serde_json::Value> = context_fields
                .0
                .iter()
                .filter_map(|field| {
                    context
                        .extra
                        .get(&field.name)
                        .filter(|value| !value.is_null())
                        .map(|value| (field.name.clone(), value.clone()))
                })
                .collect();
            if crate::idempotency::step::call_digest(fields, &validated).is_none() {
                return Some(crate::idempotency::input_not_canonical_error(&command.name));
            }
        }
        if let (Some(check), Some(credentials)) =
            (&context.server().scope_check, &context.credentials)
        {
            if let Some(error) = (check.0)(&command, &validated, credentials) {
                return Some(error);
            }
        }
        None
    }

    fn prepare_undo_context(base: &CommandContext) -> CommandContext {
        let mut undo = base.clone();
        undo.approval = None;
        undo.approval_admission = None;
        if undo.server.is_some() {
            let srv = undo.server_mut();
            srv.up_front_approval = None;
            srv.relay_evidence = None;
            srv.approval_relay = None;
            srv.approver = None;
            srv.task_progress = None;
            srv.task_input = None;
            srv.task_input_snapshot = None;
            srv.before_task_handler = None;
            srv.check_undo = None;
        }
        undo
    }

    pub(super) async fn execute_batch_atomic(
        &self,
        commands: Vec<crate::batch::BatchCommand<serde_json::Value>>,
        state: AtomicBatchState,
    ) -> BatchResult<serde_json::Value> {
        let AtomicBatchState {
            start_time,
            started_at,
            timeout_ms,
            deadline,
            batch_trace_id,
            base_context,
            caller_cancellation,
            #[cfg(feature = "native")]
            batch_deadline_signal,
            command_metadata,
        } = state;
        let total_commands = commands.len();
        let caller_cancelled = || {
            caller_cancellation
                .as_ref()
                .is_some_and(crate::cancellation::CancellationSignal::is_cancelled)
        };
        let timeout_error = || {
            CommandError::new(
                error_codes::BATCH_TIMEOUT,
                format!("Batch timeout exceeded ({}ms)", timeout_ms.unwrap_or(0.0)),
            )
            .with_suggestion("Increase timeout or reduce the number of batch commands")
            .with_retryable(true)
            .with_recovery(crate::errors::Recovery::external())
        };
        let cancelled_error = || {
            CommandError::new(
                error_codes::COMMAND_CANCELLED,
                "Command cancelled before starting",
            )
            .with_suggestion("Start the command again if the result is still needed")
            .with_retryable(false)
        };
        let fail_pre = |error: CommandError| {
            let mut res = create_failed_batch_result(error, &started_at);
            res.timing.total_ms = elapsed_ms(start_time);
            res.summary.atomic = Some(true);
            res.summary.rolled_back = Some(0);
            res.summary.not_rolled_back = Some(Vec::new());
            res.metadata = batch_trace_id
                .as_ref()
                .map(|tid| ResultMetadata::new().with_trace_id(tid.clone()));
            res
        };
        let stop_pre = || -> Option<CommandError> {
            if caller_cancelled() {
                Some(cancelled_error())
            } else if deadline
                .is_some_and(|d| d.saturating_duration_since(Instant::now()).is_zero())
            {
                Some(timeout_error())
            } else {
                None
            }
        };
        if let Some(err) = stop_pre() {
            return fail_pre(err);
        }
        for (index, cmd) in commands.iter().enumerate() {
            if let Some(err) = stop_pre() {
                return fail_pre(err);
            }
            let val_ctx = crate::idempotency::key::derived_context(
                base_context.clone(),
                crate::IdempotencyRequestKind::Batch,
                index,
            );
            if let Some(mut err) =
                self.validate_command_for_atomic(&cmd.command, cmd.input.clone(), val_ctx)
            {
                let mut details = err.details.take().unwrap_or_default();
                details.insert(
                    "commandId".to_owned(),
                    serde_json::json!(command_metadata[index].0),
                );
                details.insert("commandIndex".to_owned(), serde_json::json!(index));
                details.insert("command".to_owned(), serde_json::json!(cmd.command));
                err = err.with_details(details);
                return fail_pre(err);
            }
        }
        if let Some(err) = stop_pre() {
            return fail_pre(err);
        }

        // A13: hold the request's key before any handler, or refuse a repeat of a rolled-back batch.
        let mut base_context = base_context;
        // End the hold, for no longer than the batch has left (A10): a store that has not answered
        // by then finishes in the background.
        let end_hold = |guard: Option<Arc<AtomicGuard>>, spent: bool| async move {
            let Some(guard) = guard else { return };
            let settling = async move { guard.settle(spent).await };
            #[cfg(feature = "native")]
            if let Some(d) = deadline {
                let mut settling = Box::pin(settling);
                // Polled once here, so a store that answers at once has settled when the batch ends.
                if futures_util::poll!(&mut settling).is_pending() {
                    let remaining = d.saturating_duration_since(Instant::now());
                    let _ = tokio::time::timeout(remaining, tokio::spawn(settling)).await;
                }
                return;
            }
            settling.await;
        };
        if let Some(step) = self.idempotency_step() {
            let context = base_context.clone();
            let reserving = async move { AtomicGuard::reserve(step, &context, timeout_ms).await };
            #[cfg(feature = "native")]
            let reserved = match deadline {
                Some(d) => {
                    let remaining = d.saturating_duration_since(Instant::now());
                    let mut reserving = Box::pin(reserving);
                    match tokio::time::timeout(remaining, &mut reserving).await {
                        Ok(reserved) => reserved,
                        Err(_) => {
                            // Nothing ran, so a reservation that arrives late is given back.
                            tokio::spawn(async move {
                                if let Some(late) = reserving.await {
                                    late.settle(false).await;
                                }
                            });
                            return fail_pre(timeout_error());
                        }
                    }
                }
                None => reserving.await,
            };
            #[cfg(not(feature = "native"))]
            let reserved = reserving.await;
            base_context.atomic_guard = reserved;
            if let Some(err) = stop_pre() {
                end_hold(base_context.atomic_guard.clone(), false).await;
                return fail_pre(err);
            }
        }

        let run_one = |cmd_name: String,
                       cmd_input: serde_json::Value,
                       mut item_ctx: CommandContext| {
            let timeout_error = &timeout_error;
            #[cfg(feature = "native")]
            let batch_deadline_signal = batch_deadline_signal.clone();
            async move {
                match crate::canonical::new_trace_id() {
                    Ok(id) => item_ctx.trace_id = id,
                    Err(message) => {
                        return (
                            failure(
                                CommandError::new(error_codes::COMMAND_EXECUTION_ERROR, message)
                                    .with_suggestion(
                                        "The system random source failed; try again later",
                                    ),
                            ),
                            false,
                        );
                    }
                }
                let execution = self.execute(&cmd_name, cmd_input, Some(item_ctx));
                match deadline {
                    None => (execution.await, false),
                    Some(d) => {
                        let remaining = d.saturating_duration_since(Instant::now());
                        if remaining.is_zero() {
                            #[cfg(feature = "native")]
                            if let Some(signal) = &batch_deadline_signal {
                                signal.cancel();
                            }
                            (failure(timeout_error()), true)
                        } else {
                            #[cfg(feature = "native")]
                            {
                                match tokio::time::timeout(remaining, execution).await {
                                    Ok(result) => {
                                        if d.saturating_duration_since(Instant::now()).is_zero() {
                                            if let Some(signal) = &batch_deadline_signal {
                                                signal.cancel();
                                            }
                                            (failure(timeout_error()), true)
                                        } else {
                                            (result, false)
                                        }
                                    }
                                    Err(_) => {
                                        if let Some(signal) = &batch_deadline_signal {
                                            signal.cancel();
                                        }
                                        (failure(timeout_error()), true)
                                    }
                                }
                            }
                            #[cfg(not(feature = "native"))]
                            {
                                (execution.await, false)
                            }
                        }
                    }
                }
            }
        };

        let mut results: Vec<Option<BatchCommandResult<serde_json::Value>>> =
            (0..total_commands).map(|_| None).collect();
        let mut failed_index: Option<usize> = None;
        let mut timed_out = false;
        let mut cancelled = false;

        for (index, cmd) in commands.into_iter().enumerate() {
            let (id, command_name) = command_metadata[index].clone();
            if let Some(pre) = stop_pre() {
                if pre.code == error_codes::BATCH_TIMEOUT {
                    timed_out = true;
                } else {
                    cancelled = true;
                }
                failed_index = Some(index);
                results[index] = Some(BatchCommandResult::new(
                    id,
                    index,
                    command_name,
                    failure(pre),
                ));
                break;
            }
            let item_start = Instant::now();
            let item_ctx = crate::idempotency::key::derived_context(
                base_context.clone(),
                crate::IdempotencyRequestKind::Batch,
                index,
            );
            let (res, did_timeout) = run_one(command_name.clone(), cmd.input, item_ctx).await;
            if did_timeout {
                timed_out = true;
            }
            if let Some(refusal) = guard_refusal(&base_context) {
                return fail_pre(refusal);
            }
            let ok = res.success;
            results[index] = Some(
                BatchCommandResult::new(id, index, command_name, res)
                    .with_duration(elapsed_ms(item_start)),
            );
            if !ok {
                failed_index = Some(index);
                break;
            }
        }

        let make_batch = |entries: Vec<BatchCommandResult<serde_json::Value>>,
                          rolled_back: usize,
                          not_rolled_back: Vec<String>| {
            let total_ms = elapsed_ms(start_time);
            let average_ms = (total_ms / entries.len() as f64 * 100.0).round() / 100.0;
            let mut batch = create_batch_result(
                entries,
                BatchTiming::new(
                    started_at.clone(),
                    chrono::Utc::now().to_rfc3339(),
                    total_ms,
                    average_ms,
                ),
                batch_trace_id
                    .clone()
                    .map(|trace_id| ResultMetadata::new().with_trace_id(trace_id)),
            );
            batch.summary.atomic = Some(true);
            batch.summary.rolled_back = Some(rolled_back);
            batch.summary.not_rolled_back = Some(not_rolled_back);
            batch
        };

        let Some(fail_idx) = failed_index else {
            end_hold(base_context.atomic_guard.clone(), false).await;
            let entries: Vec<_> = results.into_iter().flatten().collect();
            return make_batch(entries, 0, Vec::new());
        };

        let completed: Vec<BatchCommandResult<serde_json::Value>> = results
            .into_iter()
            .enumerate()
            .map(|(index, result)| {
                result.unwrap_or_else(|| {
                    let (id, command) = command_metadata[index].clone();
                    let error = if timed_out {
                        timeout_error()
                    } else if cancelled || caller_cancelled() {
                        cancelled_error()
                    } else {
                        CommandError::new(
                            error_codes::COMMAND_SKIPPED,
                            "Command skipped because batch execution stopped after a failure",
                        )
                        .with_suggestion("Disable stopOnError to execute every command")
                    };
                    BatchCommandResult::new(id, index, command, failure(error))
                })
            })
            .collect();

        let undo_of = |entry: &BatchCommandResult<serde_json::Value>| -> Option<String> {
            entry
                .result
                .undo_command
                .as_deref()
                .filter(|s| !crate::wire::is_blank(s))
                .map(ToOwned::to_owned)
        };
        let skip_read_only = |idx: usize| -> bool {
            undo_of(&completed[idx]).is_none()
                && self
                    .get(&command_metadata[idx].1)
                    .is_some_and(|def| def.mutation == Some(false))
        };
        // Whether the idempotency step replayed the entry, so this batch did not apply it (A8).
        let is_replay = |entry: &BatchCommandResult<serde_json::Value>| -> bool {
            base_context.atomic_guard.is_some()
                && entry.result.metadata.as_ref().is_some_and(|metadata| {
                    metadata
                        .extra
                        .get(crate::idempotency::IDEMPOTENT_REPLAY_KEY)
                        == Some(&serde_json::Value::Bool(true))
                })
        };
        let idempotency_of = |idx: usize| {
            self.get(&command_metadata[idx].1)
                .and_then(|def| def.idempotency)
        };
        let unrolled_before = |end: usize| -> Vec<String> {
            (0..end)
                .rev()
                .filter(|&m| !skip_read_only(m))
                .map(|m| completed[m].id.clone())
                .collect()
        };

        let unrolled_from = |from: usize| unrolled_before(from + 1);

        let check_undo = base_context.server().check_undo.clone();
        let mut rolled_back = 0usize;
        let mut not_rolled_back: Vec<String> = Vec::new();
        let mut rollback_error: Option<CommandError> = None;
        let mut undo_started = false;

        let keyed = crate::idempotency::key::resolve(&base_context)
            .key()
            .is_some();
        let failed_entry = &completed[fail_idx];
        let trigger = failed_entry.result.error.clone();
        // A14: another call is still running the entry, and may count on the earlier ones: undo
        // nothing.
        let runs_elsewhere = keyed
            && trigger
                .as_ref()
                .is_some_and(|e| e.code == error_codes::IDEMPOTENCY_IN_PROGRESS)
            && idempotency_of(fail_idx) == Some(crate::IdempotencySupport::Keyed);
        if runs_elsewhere {
            not_rolled_back = unrolled_before(fail_idx);
        }

        for j in (0..if runs_elsewhere { 0 } else { fail_idx }).rev() {
            let entry = &completed[j];
            if skip_read_only(j) {
                continue;
            }
            if is_replay(entry) {
                rollback_error = Some(
                    CommandError::new(
                        error_codes::COMMAND_EXECUTION_ERROR,
                        format!(
                            "Entry '{}' ({}) replayed an earlier call, so this batch did not apply it",
                            entry.id, entry.command
                        ),
                    )
                    .with_suggestion(
                        "Leave the entry in place: the earlier call reported it as applied",
                    )
                    .with_retryable(false),
                );
                not_rolled_back = unrolled_from(j);
                break;
            }
            let Some(undo_cmd) = undo_of(entry) else {
                rollback_error = Some(
                    CommandError::new(
                        error_codes::COMMAND_EXECUTION_ERROR,
                        format!(
                            "Entry '{}' ({}) has no undoCommand and is not marked read-only",
                            entry.id, entry.command
                        ),
                    )
                    .with_suggestion(
                        "Return undoCommand/undoArgs or mark read-only commands with mutation: false",
                    )
                    .with_retryable(false),
                );
                not_rolled_back = unrolled_from(j);
                break;
            };
            let stopped_now = if timed_out {
                Some(timeout_error())
            } else if cancelled {
                Some(cancelled_error())
            } else {
                stop_pre()
            };
            if let Some(stopped_now) = stopped_now {
                rollback_error = Some(stopped_now);
                not_rolled_back = unrolled_from(j);
                break;
            }
            undo_started = true;
            let undo_args = entry
                .result
                .undo_args
                .as_ref()
                .map(|m| {
                    serde_json::Value::Object(
                        m.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
                    )
                })
                .unwrap_or_else(|| serde_json::json!({}));
            if let Some(check) = &check_undo {
                if let Some(err) = (check.0)(&undo_cmd, &undo_args) {
                    rollback_error = Some(err);
                    not_rolled_back = unrolled_from(j);
                    break;
                }
            }
            let undo_ctx = crate::idempotency::key::undo_derived_context(
                Self::prepare_undo_context(&base_context),
                j,
            );
            let (undo_res, undo_timed_out) = run_one(undo_cmd.clone(), undo_args, undo_ctx).await;
            if let Some(refusal) = guard_refusal(&base_context) {
                return fail_pre(refusal);
            }
            if undo_res.success {
                rolled_back += 1;
                continue;
            }
            rollback_error = Some(if undo_timed_out {
                timeout_error()
            } else {
                undo_res.error.unwrap_or_else(|| {
                    CommandError::new(
                        error_codes::COMMAND_EXECUTION_ERROR,
                        format!("Undo command '{undo_cmd}' failed"),
                    )
                    .with_suggestion("Inspect notRolledBack entries and reconcile manually")
                    .with_retryable(false)
                })
            });
            not_rolled_back = unrolled_from(j);
            break;
        }

        end_hold(base_context.atomic_guard.clone(), undo_started).await;

        let label = format!("{} ({})", failed_entry.id, failed_entry.command);
        let mut details = HashMap::new();
        details.insert(
            "failedCommandId".to_owned(),
            serde_json::json!(failed_entry.id),
        );
        details.insert(
            "failedCommandIndex".to_owned(),
            serde_json::json!(failed_entry.index),
        );
        details.insert(
            "failedCommand".to_owned(),
            serde_json::json!(failed_entry.command),
        );
        details.insert("rolledBack".to_owned(), serde_json::json!(rolled_back));
        details.insert(
            "notRolledBack".to_owned(),
            serde_json::json!(not_rolled_back),
        );
        if let Some(rb_err) = &rollback_error {
            details.insert(
                "rollbackError".to_owned(),
                serde_json::to_value(rb_err).unwrap_or(serde_json::Value::Null),
            );
        }
        let unrolled = not_rolled_back.join(", ");
        if runs_elsewhere {
            // The other call may still apply the later entries, and a `natural` entry that runs again
            // could overwrite one that is only replayed. So every entry must be answered by its key
            // or change nothing.
            let may_repeat = |idx: usize| {
                idempotency_of(idx) == Some(crate::IdempotencySupport::Keyed) || skip_read_only(idx)
            };
            let resumable = base_context
                .atomic_guard
                .as_ref()
                .is_some_and(|guard| guard.held())
                && trigger.as_ref().and_then(|e| e.retryable) == Some(true)
                && (0..completed.len()).all(may_repeat);
            let mut reasoning = format!(
                "Atomic batch stopped at {label}, which is still running in another call: nothing was rolled back"
            );
            let (suggestion, recovery) = if resumable {
                let mut suggestion =
                    "Send the same batch again shortly with the same idempotency key".to_owned();
                if !unrolled.is_empty() {
                    suggestion.push_str(&format!(", and leave {unrolled} in place until then"));
                }
                let recovery = crate::errors::Recovery::Retry {
                    after_ms: Some(1000),
                };
                (suggestion, recovery)
            } else {
                (
                    missing_only(&format!("the call that is running {label}"), true),
                    crate::errors::Recovery::external(),
                )
            };
            if !unrolled.is_empty() {
                reasoning.push_str(&format!(", still in effect: {unrolled}"));
            }
            details.insert(
                "meta".to_owned(),
                serde_json::json!(crate::idempotency::AFD_IDEMPOTENCY_KEY_META_KEY),
            );
            let mut batch = make_batch(completed, rolled_back, not_rolled_back);
            batch.success = false;
            batch.confidence = 0.0;
            batch.reasoning = reasoning.clone();
            batch.error = Some(
                CommandError::new(error_codes::IDEMPOTENCY_IN_PROGRESS, reasoning)
                    .with_suggestion(suggestion)
                    .with_retryable(resumable)
                    .with_recovery(recovery)
                    .with_details(details),
            );
            return batch;
        }
        // A repeat under a key whose rollback began would replay results that were undone (A13).
        let key_spent = undo_started && keyed;
        // A rollback stops at the first one it reaches, so none of these was undone.
        let replayed: Vec<&str> = (0..fail_idx)
            .filter(|&idx| is_replay(&completed[idx]) && !skip_read_only(idx))
            .map(|idx| completed[idx].id.as_str())
            .collect();
        // Undoing an entry left in place and repeating its key would replay it as a success (A13).
        let left_in_place =
            keyed && !not_rolled_back.is_empty() && (!undo_started || !replayed.is_empty());
        let uncertain_entry = trigger.as_ref().is_some_and(|e| match e.code.as_str() {
            error_codes::BATCH_TIMEOUT | error_codes::COMMAND_CANCELLED => true,
            // Under a new key nothing stops the failed entry from being applied twice.
            error_codes::TIMEOUT
            | error_codes::COMMAND_EXECUTION_ERROR
            | error_codes::OUTCOME_UNKNOWN
            | error_codes::IDEMPOTENCY_IN_PROGRESS => key_spent || left_in_place,
            _ => false,
        });
        let outcome_note = if uncertain_entry {
            " (entry may still have taken effect)"
        } else {
            ""
        };
        let mut reasoning = if not_rolled_back.is_empty() {
            format!(
                "Atomic batch failed at {label}{outcome_note}: rolled back {rolled_back} prior command{}",
                if rolled_back == 1 { "" } else { "s" }
            )
        } else {
            format!(
                "Atomic batch failed at {label}{outcome_note}: rolled back {rolled_back} prior, {} not rolled back ({unrolled})",
                not_rolled_back.len()
            )
        };
        if !replayed.is_empty() {
            reasoning.push_str(&format!(
                "; in effect from an earlier call: {}",
                replayed.join(", ")
            ));
        } else if key_spent && !not_rolled_back.is_empty() {
            reasoning.push_str(&format!("; reconcile {unrolled} first"));
        }
        let steps = match (uncertain_entry, not_rolled_back.is_empty()) {
            (false, true) => None,
            (true, true) => Some(format!("Check whether {label} took effect")),
            (true, false) => Some(format!(
                "Check whether {label} took effect and reconcile entries not rolled back ({unrolled})"
            )),
            (false, false) => Some(format!("Reconcile entries not rolled back ({unrolled})")),
        };
        // Only a failure that left nothing to check or reconcile can be sent again as it was.
        let retryable = !key_spent
            && steps.is_none()
            && trigger.as_ref().and_then(|e| e.retryable).unwrap_or(false);
        let suggestion = match steps {
            _ if left_in_place => missing_only(&label, uncertain_entry),
            Some(steps) if key_spent => format!(
                "{steps}, then send the batch again with a new idempotency key if nothing it did is still in effect"
            ),
            None if key_spent => format!(
                "Resolve the failure in the result of {label}, then send the batch again with a new idempotency key"
            ),
            Some(steps) => format!("{steps} before retrying"),
            None => trigger
                .as_ref()
                .and_then(|e| e.suggestion.clone())
                .unwrap_or_else(|| "Fix the failing command and retry the atomic batch".to_owned()),
        };
        let err_code = trigger
            .as_ref()
            .map(|e| e.code.clone())
            .unwrap_or_else(|| error_codes::COMMAND_EXECUTION_ERROR.to_owned());

        let mut batch = make_batch(completed, rolled_back, not_rolled_back);
        batch.success = false;
        batch.confidence = 0.0;
        batch.reasoning = reasoning.clone();
        batch.error = Some(
            CommandError::new(err_code, reasoning)
                .with_suggestion(suggestion)
                .with_retryable(retryable)
                .with_details(details),
        );
        batch
    }
}
