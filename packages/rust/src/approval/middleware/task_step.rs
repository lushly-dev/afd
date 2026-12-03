//! Task-aware approval step builder (`spec/tasks.md`, "Asking a person in a task"; #2507).
//!
//! Hands the task runtime a [`TaskApprovalStep`] whose hold builder, nonce admission check, and
//! continuation closure run against this [`Gate`] without coupling `approval` to `server::tasks`.

use std::sync::Arc;

use serde_json::Value;

use super::{relay_message, summary_of, ApprovalVia, Gate};
use crate::approval::relay::{
    ApprovalHold, TaskApprovalAdmit, TaskApprovalNext, TaskApprovalRunner, TaskApprovalStep,
    TaskHoldBuilder,
};
use crate::commands::{CommandContext, MiddlewareNext};
use crate::errors::{error_codes, CommandError};
use crate::result::CommandResult;

/// Bound command call handed to [`Gate::run_task_approval`].
pub(super) struct TaskApprovalCall {
    pub(super) name: String,
    pub(super) input_binding: String,
    pub(super) actor_binding: String,
    pub(super) summary: String,
}

impl Gate {
    /// Delegate an approval hold inside an MCP task to `task_runner`.
    pub(super) async fn run_task_approval(
        self: &Arc<Self>,
        task_runner: TaskApprovalRunner,
        call: TaskApprovalCall,
        context: CommandContext,
        next: MiddlewareNext,
    ) -> CommandResult<Value> {
        let TaskApprovalCall {
            name,
            input_binding,
            actor_binding,
            summary,
        } = call;
        let bindings = self.relay_bindings(&name, &input_binding, &actor_binding);
        let gate_for_hold = Arc::clone(self);
        let bindings_for_hold = bindings.clone();
        let summary_for_hold = summary.clone();
        let name_for_hold = name.clone();
        let input_binding_for_hold = input_binding.clone();
        let make_hold: TaskHoldBuilder = Arc::new(move |note| {
            let gate = Arc::clone(&gate_for_hold);
            let bindings = bindings_for_hold.clone();
            let summary = summary_for_hold.clone();
            let name = name_for_hold.clone();
            let input_binding = input_binding_for_hold.clone();
            Box::pin(async move {
                let hold_now = gate.clock_now().await;
                let question = gate.question(bindings, hold_now).map_err(|message| {
                    Box::new(
                        CommandError::new(error_codes::COMMAND_EXECUTION_ERROR, message)
                            .with_suggestion("The system random source failed; try again later"),
                    )
                })?;
                Ok((
                    ApprovalHold {
                        questions: vec![question],
                        message: relay_message(&summary, &name, &input_binding, note.as_deref()),
                    },
                    hold_now,
                ))
            })
        });

        let gate_for_admit = Arc::clone(self);
        let bindings_for_admit = bindings.clone();
        let admit: TaskApprovalAdmit = Arc::new(move |answer| {
            let gate = Arc::clone(&gate_for_admit);
            let bindings = bindings_for_admit.clone();
            Box::pin(async move {
                let admit_now = gate.clock_now().await;
                gate.relayed_approval_holds(
                    &bindings,
                    &answer.binding,
                    &answer.nonce,
                    answer.expires_at,
                    &answer.mac,
                    admit_now,
                )
                .await
            })
        });

        let gate_for_next = Arc::clone(self);
        let name_for_next = name;
        let input_binding_for_next = input_binding;
        let run_next: TaskApprovalNext = Box::new(move |nonce, expires_at| {
            Box::pin(async move {
                let summary = summary_of(
                    ApprovalVia::Elicitation,
                    &name_for_next,
                    &input_binding_for_next,
                    &nonce,
                    None,
                    Some(expires_at),
                );
                gate_for_next.admit(summary, context, next).await
            })
        });

        task_runner(TaskApprovalStep {
            summary,
            bindings,
            make_hold,
            admit,
            next: run_next,
        })
        .await
    }
}
