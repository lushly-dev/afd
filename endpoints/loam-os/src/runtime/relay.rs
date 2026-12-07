//! A machine's relay (M1 step 6, #2918): how the host starts it in a machine through the
//! runtime's `exec`, on a port the kernel picks or, for a step a restarted host takes up again,
//! the one the step was told (#4464). Moved out of `runtime.rs` for its size.

use std::io::Read;
use std::process::Stdio;
use std::sync::{Arc, Mutex, PoisonError};

use super::{CliRuntime, HOST_PATH, NODE, RELAY, RELAY_USER, RuntimeError};

/// The host's ends of a machine's relay ([`RELAY`]): what it sends, where to write to it, and how
/// to stop it. The network module speaks its frames ([`crate::network`]).
pub struct RelayIo {
    /// The relay's standard output: its frames.
    pub from_machine: Box<dyn Read + Send>,
    /// The relay's standard input: the host's frames. Closing it ends the relay.
    pub to_machine: Box<dyn std::io::Write + Send>,
    /// Stops the runtime's process that carries the relay.
    pub stop: Box<dyn FnOnce() + Send>,
    /// Whether that process has ended, and how, asked of the runtime's process itself, so it
    /// answers whatever the host is doing with the relay's frames.
    pub ended: Box<dyn Fn() -> Option<String> + Send>,
}

impl std::fmt::Debug for RelayIo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayIo").finish_non_exhaustive()
    }
}

impl CliRuntime {
    /// Start the relay with the runtime's arguments `args` ([`relay_args`]).
    pub(super) fn relay(&self, args: Vec<String>) -> Result<RelayIo, RuntimeError> {
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let mut child = self
            .command(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| {
                RuntimeError::new(format!("cannot start `{}`: {error}", self.program))
            })?;
        let (Some(to_machine), Some(from_machine)) = (child.stdin.take(), child.stdout.take())
        else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RuntimeError::new(
                "the relay's standard input and output were not opened",
            ));
        };
        let child = Arc::new(Mutex::new(child));
        let asked = Arc::clone(&child);
        let program = self.program.clone();
        Ok(RelayIo {
            from_machine: Box::new(from_machine),
            to_machine: Box::new(to_machine),
            stop: Box::new(move || {
                // Killing `exec` leaves the relay running in the machine until its standard
                // input closes, which this does too; the step's end stops whatever is left.
                let mut child = child.lock().unwrap_or_else(PoisonError::into_inner);
                let _ = child.kill();
                let _ = child.wait();
            }),
            ended: Box::new(move || {
                let mut child = asked.lock().unwrap_or_else(PoisonError::into_inner);
                match child.try_wait() {
                    Ok(Some(status)) => Some(format!(
                        "`{program} exec` of the relay exited with {status}"
                    )),
                    Ok(None) => None,
                    // The host cannot tell whether its relay still runs: not the branch's doing.
                    Err(error) => Some(format!(
                        "`{program} exec` of the relay could not be asked whether it runs: {error}"
                    )),
                }
            }),
        })
    }
}

/// The runtime's arguments that start the relay in `container`: as [`RELAY_USER`], from `/`,
/// with only the image's system directories on `PATH`, no home and no Node options, so nothing
/// the steps' user wrote reaches it.
pub fn relay_args(container: &str) -> Vec<String> {
    [
        "exec",
        "--interactive",
        "--user",
        RELAY_USER,
        "--workdir",
        "/",
        "--env",
        HOST_PATH,
        "--env",
        "HOME=/nonexistent",
        "--env",
        "NODE_OPTIONS=",
        container,
        NODE,
        RELAY,
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}
