//! Shared-cache network policy guard for M1 (#3240).
//!
//! Until M2 retires the repository-shared `downloads` volume (the workspace's own,
//! `loam-os-cache-<workspace id>-<repository>` since M1 step 8), concurrent policy-active runs
//! (running or unconfirmed-stop) on live machines of the same repository within this workspace
//! must agree on their normalized allowed-host set.

use std::collections::BTreeSet;

use serde_json::json;
use umbel_sdk::{Outcome, failure};

use crate::config::Config;
use crate::machines::records_unreadable;
use crate::records::{MachineRecord, MachineState, Records};

/// Check whether starting a run with `step_policies` on `machine` conflicts with any policy-active
/// run on another live machine of `machine.repository`.
///
/// # Errors
/// Returns a retryable `POLICY_CONFLICT` outcome when another live machine has a policy-active run
/// whose steps' normalized allowed-host set differs, or `RECORDS_UNREADABLE` on a records error.
pub(crate) fn check(
    config: &Config,
    records: &dyn Records,
    machine: &MachineRecord,
    step_policies: &[&str],
) -> Result<(), Outcome> {
    let wanted: Vec<BTreeSet<String>> = step_policies
        .iter()
        .map(|name| policy_hosts(config, name))
        .collect();
    let machines = records
        .machines()
        .map_err(|error| records_unreadable(&error))?;
    let mut conflicts = Vec::new();
    for other in machines {
        if other.id == machine.id
            || other.repository != machine.repository
            || other.state == MachineState::Destroyed
        {
            continue;
        }
        let mut active_runs = records
            .active_machine_runs(&other.id)
            .map_err(|error| records_unreadable(&error))?;
        // Upgrade compatibility with records written before `RunRecord.stop_unconfirmed`: a live
        // machine still holding `stop_pending` keeps its settling/last run under the guard even if
        // that run record predates `stop_unconfirmed`.
        if other.stop_pending
            && let Some(held_id) = other
                .settling
                .as_ref()
                .map(|settling| settling.run.as_str())
                .or(other.last_run.as_deref())
            && !active_runs.iter().any(|run| run.id == held_id)
            && let Some(held_run) = records
                .run(held_id)
                .map_err(|error| records_unreadable(&error))?
        {
            active_runs.push(held_run);
        }
        for run in active_runs {
            let differs = run.steps.iter().any(|step| {
                let hosts = policy_hosts(config, &step.network);
                wanted.iter().any(|w| *w != hosts)
            });
            if differs {
                conflicts.push(run.id);
            }
        }
    }
    if conflicts.is_empty() {
        Ok(())
    } else {
        Err(policy_conflict(&machine.repository, &conflicts))
    }
}

fn policy_hosts(config: &Config, name: &str) -> BTreeSet<String> {
    config
        .policies
        .get(name)
        .map(|policy| {
            policy
                .hosts
                .iter()
                .map(|host| crate::network::clean_host(host))
                .collect()
        })
        .unwrap_or_default()
}

fn policy_conflict(repository: &str, runs: &[String]) -> Outcome {
    failure(
        "POLICY_CONFLICT",
        &format!(
            "repository `{repository}` has an active run under a different network policy, and machines of one repository share the `downloads` cache"
        ),
        "Wait for the active run to end with run-wait or stop it with run-stop, then call run-start again; concurrent runs of one repository must use the same network policy until M2 retires the shared cache.",
    )
    .with_retryable(true)
    .with_error_details(json!({
        "repository": repository,
        "runs": runs,
        "reason": "shared-cache-policy",
    }))
}
