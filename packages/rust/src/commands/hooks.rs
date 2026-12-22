//! The registry's `on_command` and `on_error` hooks, as TypeScript's server and direct registry
//! options define them (`onCommand`, `onError`).

use std::any::Any;
use std::fmt;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;

use crate::result::CommandResult;

/// Called once a command run returns a result: [`CommandRegistry::set_on_command`].
///
/// [`CommandRegistry::set_on_command`]: crate::CommandRegistry::set_on_command
pub(crate) type OnCommandHook =
    Arc<dyn Fn(&str, &serde_json::Value, &CommandResult<serde_json::Value>) + Send + Sync>;

/// Called with what went wrong inside a command run: [`CommandRegistry::set_on_error`].
///
/// [`CommandRegistry::set_on_error`]: crate::CommandRegistry::set_on_error
pub(crate) type OnErrorHook = Arc<dyn Fn(&DispatchError) + Send + Sync>;

/// Where a [`DispatchError`] happened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum DispatchErrorStage {
    /// A middleware layer or the handler panicked. The caller got `COMMAND_EXECUTION_ERROR`.
    Execution,
    /// The `on_command` hook panicked. The caller's result is unchanged.
    OnCommand,
}

/// An error the registry reports to its `on_error` hook. It is for the host's logs: `message`
/// is the panic payload when it is a string, which agents never see.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct DispatchError {
    /// The command that was running.
    pub command: String,
    /// Where it went wrong.
    pub stage: DispatchErrorStage,
    /// The panic payload when it is a string, otherwise a fixed description.
    pub message: String,
}

impl DispatchError {
    pub(crate) fn from_panic(
        command: &str,
        stage: DispatchErrorStage,
        payload: &(dyn Any + Send),
    ) -> Self {
        let message = payload
            .downcast_ref::<&str>()
            .map(|text| (*text).to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic with a payload that is not a string".to_string());
        Self {
            command: command.to_string(),
            stage,
            message,
        }
    }
}

impl fmt::Display for DispatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let stage = match self.stage {
            DispatchErrorStage::Execution => "execution",
            DispatchErrorStage::OnCommand => "on_command hook",
        };
        write!(
            f,
            "{stage} of '{}' panicked: {}",
            self.command, self.message
        )
    }
}

impl std::error::Error for DispatchError {}

/// The hooks a registry holds.
#[derive(Clone, Default)]
pub(crate) struct RegistryHooks {
    pub(crate) on_command: Option<OnCommandHook>,
    pub(crate) on_error: Option<OnErrorHook>,
}

impl RegistryHooks {
    /// Report `error` to `on_error`. A panicking `on_error` has nowhere left to report, so its
    /// panic is dropped.
    pub(crate) fn report(&self, error: &DispatchError) {
        if let Some(on_error) = &self.on_error {
            let _ = catch_unwind(AssertUnwindSafe(|| on_error(error)));
        }
    }

    /// Call `on_command`. Its panic goes to `on_error` and never changes the result: the command
    /// may have committed a write.
    pub(crate) fn command_finished(
        &self,
        command: &str,
        input: &serde_json::Value,
        result: &CommandResult<serde_json::Value>,
    ) {
        let Some(on_command) = &self.on_command else {
            return;
        };
        if let Err(payload) = catch_unwind(AssertUnwindSafe(|| on_command(command, input, result)))
        {
            self.report(&DispatchError::from_panic(
                command,
                DispatchErrorStage::OnCommand,
                payload.as_ref(),
            ));
        }
    }
}
