//! What manifest version 8 adds (D241; the phase 5 specification's amendments from D231, item 4):
//! a gated task. A command with `confirm_prompt` or `approval = "required" | "non-human"` may be
//! `task = "optional"`, and its task asks its person through `input_required`, as an embedder's
//! gated command does (AFD's `tasks` profile 1.1). Versions 5 to 7 refuse the pair, naming
//! version 8.
//!
//! Only `optional`: a host whose task store keeps no input (a shared deployment's PostgreSQL
//! `@state`, a `tasks` 1.0 store) serves the command inline, which [`CommandDecl::served_task`]
//! decides at load. `required` stays refused beside a gate, as do `confirm = "require-human"`
//! (the person page's relay), `authority_prompt` (a person at a terminal), a mounted tool and a
//! component command. A pipeline's step is a task only on its own ([`CommandDecl::step_task`]), so
//! no pipeline becomes a task through a gated step.

use super::{CommandDecl, TaskMode};

/// What a command's gated `task` is checked against.
pub(super) struct Gates {
    pub manifest_version: u32,
    pub confirm_prompt: bool,
    pub approval: bool,
    pub authority_prompt: bool,
    pub require_human: bool,
}

/// Why `task` (not `never`) is refused beside the command's gates, if it is.
pub(super) fn gate_refusal(task: TaskMode, gates: &Gates) -> Option<&'static str> {
    if gates.authority_prompt {
        return Some(
            "is refused beside authority_prompt: a task never waits for a person at a terminal",
        );
    }
    if gates.require_human {
        return Some(
            "is refused beside confirm = \"require-human\": a task never waits for the person page",
        );
    }
    if !gates.confirm_prompt && !gates.approval {
        return None;
    }
    if gates.manifest_version < 8 {
        return Some(if gates.confirm_prompt {
            "is refused beside confirm_prompt before manifest_version = 8, which lets a task ask its confirmation"
        } else {
            "is refused beside approval = \"required\" or \"non-human\" before manifest_version = 8, which lets a task ask its approval"
        });
    }
    (task == TaskMode::Required).then_some(
        "may only be \"optional\" beside confirm_prompt or approval: a host whose task store keeps no input serves the command inline",
    )
}

impl CommandDecl {
    /// Whether a confirmation or an approval gates the command.
    fn gated(&self) -> bool {
        self.confirm_prompt.is_some() || self.approval.is_gated()
    }

    /// The `task` the host registers the command with: its own, except that a gated command is
    /// never a task on a host whose task store keeps no input (`tasks_keep_input` false), where
    /// AFD would refuse it, so the host serves it inline (manifest version 8).
    pub fn served_task(&self, tasks_keep_input: bool) -> TaskMode {
        if self.gated() && !tasks_keep_input {
            TaskMode::Never
        } else {
            self.task
        }
    }

    /// Whether the command declares a task and is gated: a gated task (manifest version 8).
    pub fn is_gated_task(&self) -> bool {
        self.task != TaskMode::Never && self.gated()
    }

    /// The `task` the command counts as when a pipeline names it: never for a gated command,
    /// whose question a pipeline's task would not ask (manifest version 8).
    pub fn step_task(&self) -> TaskMode {
        if self.gated() {
            TaskMode::Never
        } else {
            self.task
        }
    }
}
