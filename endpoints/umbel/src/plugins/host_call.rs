//! How long each host service of a compiled plugin's call took (#4854), as two `debug` events on
//! the target `umbel::host_call`: `host service begin` as the service starts and `host service
//! call` when it returns, each with the plugin instance, the command, the call's request id (the
//! one the `umbel::call` line carries; empty when the call has neither a request id nor a trace
//! id, where that line makes a new one) and the service, and the second with its `duration_ms` and
//! whether it succeeded. A begin with no call after it names a service that had not returned,
//! such as one still running when a call passed `limits.compiled_timeout_ms`. Off unless a
//! `tracing` filter enables the target (`--log info,umbel::host_call=debug`), and then no input,
//! result or document id is written.
//!
//! It times the services `sources-sync` calls, so a sync that runs past the deadline on a slow
//! runner shows which call it waited in.

use std::time::Instant;

use umbel_sdk::HostError as ServiceError;

use super::grants::CallServices;
use crate::logging::request_id_if_set;

/// The `tracing` target of the host-service timing events.
pub(super) const TARGET: &str = "umbel::host_call";

impl CallServices {
    /// `run`, the host service `service`, timed when [`TARGET`] is enabled at `debug`.
    pub(super) fn timed<T>(
        &self,
        service: &'static str,
        run: impl FnOnce() -> Result<T, ServiceError>,
    ) -> Result<T, ServiceError> {
        if !tracing::enabled!(target: TARGET, tracing::Level::DEBUG) {
            return run();
        }
        let plugin = &self.shared.instance;
        let command = self.command.as_deref().unwrap_or_default();
        let request_id = request_id_if_set(&self.context).unwrap_or_default();
        tracing::debug!(
            target: TARGET,
            plugin = %plugin,
            command,
            request_id,
            service,
            "host service begin"
        );
        let start = Instant::now();
        let outcome = run();
        tracing::debug!(
            target: TARGET,
            plugin = %plugin,
            command,
            request_id,
            service,
            duration_ms = start.elapsed().as_secs_f64() * 1_000.0,
            ok = outcome.is_ok(),
            "host service call"
        );
        outcome
    }
}
