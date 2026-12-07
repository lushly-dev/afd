//! Gated `optional` task commands a server serves inline while it does not ask a person in a
//! task ([`McpServer::with_inline_gated_tasks`], #4050).

use std::sync::Arc;

use serde_json::Value;

use super::McpServer;
use crate::{CommandDefinition, TaskSupport};

impl McpServer {
    /// Serve the commands named in `names` inline, never as MCP tasks, while this server does
    /// not ask a person in a task:
    /// [`TaskOptions::with_allow_input`](super::TaskOptions::with_allow_input) set it `false`, or
    /// left it unset on a task store that keeps no input
    /// ([`TaskStore::keeps_input`](super::TaskStore::keeps_input)),
    /// where each declares `task: "optional"` and asks a person: `confirm_prompt`,
    /// `confirmation_mode`, or an approval policy other than `not-required` (`spec/tasks.md`,
    /// "Asking a person in a task").
    /// Such a server would otherwise refuse to build. It reports each as `task: "never"` in
    /// `tools/list` and `afd-detail`, and runs a call to it inline even when the request declares
    /// the tasks extension. A server that asks a person in a task serves them as declared, and a
    /// named command that does not ask a person, declares `required` (which cannot run inline)
    /// or does not exist changes nothing.
    ///
    /// The registry is shared by every server built on it and keeps each command's declaration;
    /// this changes only what this server does with it, and it holds for a task store set before
    /// or after it. A host whose registry outlives the store it was built for, such as one that
    /// lets an embedder replace the store, names its gated `optional` commands here once
    /// (TypeScript and Python have no such override: there a server is built with its
    /// registry). Each call adds to the names already given. Set it before serving.
    pub fn with_inline_gated_tasks<I, S>(self, names: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let names: Vec<String> = names.into_iter().map(Into::into).collect();
        self.with(|inner| {
            let mut all = (*inner.inline_tasks).clone();
            all.extend(names);
            inner.inline_tasks = Arc::new(all);
        })
    }

    /// What this server does with `command`'s `task`: its declaration, except that `optional` is
    /// `never` for a gated command named in [`Self::with_inline_gated_tasks`] while the server
    /// does not ask a person in a task.
    pub(crate) fn task_support(&self, command: &CommandDefinition) -> TaskSupport {
        match command.task_support() {
            TaskSupport::Optional
                if self.inner.inline_tasks.contains(&command.name)
                    && !self.inner.tasks.allow_input()
                    && self.asks_a_person(command) =>
            {
                TaskSupport::Never
            }
            support => support,
        }
    }

    /// Whether a call to `command` asks a person before it runs, so that as a task it would need
    /// the server to ask a person in a task: [`crate::commands::person_gate`], or a listing in the
    /// approval middleware.
    fn asks_a_person(&self, command: &CommandDefinition) -> bool {
        crate::commands::person_gate(command).is_some()
            || self
                .inner
                .registry
                .approval_process_state()
                .listed_gated_commands
                .contains(&command.name)
    }

    /// The tool `_meta.task` this server reports for `tool`: `never` where
    /// [`Self::task_support`] overrides the command's declaration.
    pub(super) fn with_served_task(&self, mut tool: Value) -> Value {
        let overridden = tool["name"]
            .as_str()
            .and_then(|name| self.inner.registry.get(name))
            .is_some_and(|command| self.task_support(&command) != command.task_support());
        if overridden {
            if !tool["_meta"].is_object() {
                tool["_meta"] = Value::Object(serde_json::Map::new());
            }
            tool["_meta"]["task"] = serde_json::json!(TaskSupport::Never);
        }
        tool
    }
}
