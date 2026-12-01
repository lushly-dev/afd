//! What the supervisor saw of a run, as `run-settle` takes it ([`Observed`]): its verdict, its
//! steps and outputs, and why a stop of its container did not go ahead.

#[allow(clippy::wildcard_imports)]
use super::*;

/// What the supervisor saw of a run, as `run-settle` takes it.
pub(super) struct Observed {
    pub(super) state: RunState,
    pub(super) fault: Option<&'static str>,
    pub(super) failed: Option<String>,
    pub(super) limit: Option<&'static str>,
    pub(super) usage: Option<UsageRecord>,
    pub(super) reason: Option<String>,
    pub(super) stop_unconfirmed: bool,
    /// Why a stop of its container did not go ahead, apart from its verdict: the warning's code
    /// and message, the first one seen.
    pub(super) stop: Option<StopNote>,
    /// The id of the container the run's steps used, as its checkout found it: what the run's
    /// last restart stops ([`super::steps::restart_at_end`]).
    pub(super) container_id: Option<String>,
    pub(super) tree: Option<String>,
    pub(super) steps: Vec<Value>,
    pub(super) outputs: Vec<OutputRecord>,
    pub(super) log: PathBuf,
}

impl Observed {
    /// A stop that did not go ahead: the machine is held, and why is kept unless an earlier
    /// reason was.
    pub(super) fn stop_not_done(&mut self, code: &'static str, message: String) {
        self.stop_unconfirmed = true;
        self.stop.get_or_insert((code, message));
    }

    /// A stop that did not go ahead, held on the run's and its machine's records at once
    /// ([`Job::hold_now`]), not only when the run settles. `lock_held` when the caller holds the
    /// machine's lifecycle lock.
    pub(super) fn stop_failed_now(
        &mut self,
        job: &Job,
        supervision: &Supervision,
        error: &RuntimeError,
        lock_held: bool,
    ) {
        let code = error.warning().unwrap_or("STOP_UNCONFIRMED");
        job.hold_now(supervision, code, &error.message, lock_held);
        self.stop_not_done(code, error.message.clone());
    }

    pub(super) fn host_fault(&mut self, reason: String) {
        self.state = RunState::Failed;
        self.fault = Some("host");
        self.reason = Some(reason);
    }

    pub(super) fn into_input(self, id: &str) -> Value {
        let mut input = json!({
            "id": id,
            "state": self.state,
            "steps": self.steps,
            "log": self.log.to_string_lossy(),
            "outputs": self.outputs.iter().map(|output| {
                let mut value = json!({ "name": output.name });
                if let Some(bytes) = output.bytes { value["bytes"] = json!(bytes); }
                if let Some(sha) = &output.sha256 { value["sha256"] = json!(sha); }
                if let Some(location) = &output.location { value["location"] = json!(location); }
                if let Some(omitted) = &output.omitted { value["omitted"] = json!(omitted); }
                value
            }).collect::<Vec<_>>(),
        });
        if let Some(fault) = self.fault {
            input["fault"] = json!(fault);
        }
        if let Some(failed) = self.failed {
            input["failed"] = json!(failed);
        }
        if let Some(limit) = self.limit {
            input["limit"] = json!(limit);
        }
        if let Some(usage) = self.usage {
            input["usage"] = json!(usage);
        }
        if let Some(reason) = self.reason {
            // Within `run-settle`'s bound, whatever an error said: a refusal for its length would
            // lose what the supervisor saw.
            input["reason"] = json!(bounded(&reason, REASON_MAX));
        }
        if self.stop_unconfirmed {
            input["stopUnconfirmed"] = json!(true);
        }
        if let Some((code, message)) = self.stop {
            input["stop"] = json!({ "code": code, "message": bounded(&message, REASON_MAX) });
        }
        if let Some(tree) = self.tree {
            input["tree"] = json!(tree);
        }
        input
    }
}

/// The longest `reason` `run-settle` takes (`schemas/run-settle.input.json`).
pub(super) const REASON_MAX: usize = 2_000;

/// `text`, cut to at most `max` characters with an ellipsis when it was longer.
pub(super) fn bounded(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut kept: String = text.chars().take(max.saturating_sub(1)).collect();
    kept.push('…');
    kept
}
