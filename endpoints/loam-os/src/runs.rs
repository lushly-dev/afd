//! `run-start`, `run-get`, `run-wait`, `run-stop`, `run-log` and the supervisor's own
//! `run-settle` (M1 step 4, #2916): a run is a record the host keeps of steps it ran in a machine
//! on a commit its mirror fetched (the proposal's [A run]).
//!
//! `run-start` judges and records the run and hands it to the supervisor
//! ([`crate::supervisor`]), which checks it out and runs it. A refused `run-start` writes its
//! steps nowhere: its journal intent keeps only the commits (`head`, `base`, digest mode), and
//! no refusal's message repeats a step's values. What a machine wrote, its log lines and its
//! outputs, is labelled `trust: "content"` and never enters the journal or the event log: every
//! run command is journaled in digest mode, which keeps no result.
//!
//! [A run]: ../../docs/features/active/loam-os/loam-os.proposal.md#a-run

use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufRead, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use umbel_sdk::{Cx, Outcome, failure, success};

use crate::config::{Config, ENV_MAX, PASS_LINE_MAX, is_env_name};
use crate::machines::{
    container_spec, draw, iso, naming, now_ms, parse, records_unreadable, records_unwritable,
    runtime_unavailable,
};
use crate::records::{
    MachineRecord, MachineState, OutputRecord, RECORD_VERSION, Records, RunRecord, RunState,
    SettlingRecord, StepRecord, is_record_id,
};
use crate::runtime::Runtime;
use crate::source::{Source, is_commit_id};
use crate::supervisor::{Dirs, Job, SUPERVISOR, Supervision};

/// The most `run-wait` waits in one call: under Umbel's default compiled-call deadline of 25 s
/// (`limits.compiled_timeout_ms`), so a wait answers `waitExpired` and is never cut short. A
/// caller that wants longer calls again.
pub const RUN_WAIT_MAX_MS: u64 = 20_000;

/// How many `run-wait` calls may wait at once. A wait holds one of Umbel's compiled-call turns
/// (`limits.compiled_calls`) for as long as it waits, and the supervisor's `run-settle` needs a
/// turn too, so waits never take the last one: [`install`](crate::install) bounds them at one
/// fewer than the workspace's turns. The bound is on waits alone: other calls share the turns. A wait past the bound answers at once, as an expired wait
/// does, with a [`WAITS_BUSY`] warning. With no bound (a plugin not installed in a workspace)
/// every wait waits.
#[derive(Debug, Clone, Default)]
pub(crate) struct WaitTurns {
    bound: Option<u64>,
    held: Arc<AtomicU64>,
}

/// The warning a wait past the bound answers with.
pub const WAITS_BUSY: &str = "WAITS_BUSY";

/// How long a wait refused with [`WAITS_BUSY`] is told to pause before it calls again, so a
/// caller does not spin while every place is taken.
pub(crate) const WAITS_BUSY_RETRY_MS: u64 = 2_000;

/// One wait's place under the bound, given back when it is dropped.
pub(crate) struct WaitTurn<'a>(&'a AtomicU64);

impl Drop for WaitTurn<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

impl WaitTurns {
    /// Waits bounded to leave one of `compiled_calls` turns free: at most `compiled_calls - 1`
    /// wait at once, so with one turn no wait waits.
    #[must_use]
    pub(crate) fn leaving_one_of(compiled_calls: u64) -> Self {
        Self {
            bound: Some(compiled_calls.saturating_sub(1)),
            held: Arc::default(),
        }
    }

    /// A place for one more wait, or the bound when every place is taken.
    pub(crate) fn take(&self) -> Result<WaitTurn<'_>, u64> {
        let Some(bound) = self.bound else {
            self.held.fetch_add(1, Ordering::AcqRel);
            return Ok(WaitTurn(&self.held));
        };
        self.held
            .try_update(Ordering::AcqRel, Ordering::Acquire, |held| {
                (held < bound).then_some(held + 1)
            })
            .map(|_| WaitTurn(&self.held))
            .map_err(|_| bound)
    }
}

/// How many of the failing step's last log lines a run's result carries.
pub const TAIL_LINES: usize = 20;

/// The longest log line a result or a page carries, in characters; a longer one is cut.
const LINE_MAX: usize = 2_000;

/// How much of a log the tail reads back from its end.
const TAIL_BYTES: u64 = 64 * 1024;

/// The most lines one `run-log` page holds, and the default; and the most bytes it reads.
const PAGE_MAX: usize = 1_000;
const PAGE_DEFAULT: usize = 200;
const PAGE_BYTES: u64 = 1 << 20;
const LINE_BYTES: u64 = 16 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StepInput {
    label: String,
    args: Vec<String>,
    network: String,
    timeout_seconds: Option<u64>,
    env: Option<BTreeMap<String, String>>,
    pass_line: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct OutputInput {
    name: String,
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StartInput {
    machine: String,
    head: String,
    base: Option<String>,
    steps: Vec<StepInput>,
    #[serde(default)]
    outputs: Vec<OutputInput>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct IdInput {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WaitInput {
    id: String,
    timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StopInput {
    id: String,
    reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct LogInput {
    id: String,
    step: Option<String>,
    limit: Option<usize>,
    cursor: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettleStep {
    code: Option<i32>,
    timed_out: Option<bool>,
    duration_ms: Option<u64>,
    log_start: Option<u64>,
    log_end: Option<u64>,
    host_env: Option<BTreeMap<String, String>>,
    connections: Option<crate::network::Connections>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SettleOutput {
    name: String,
    bytes: Option<u64>,
    sha256: Option<String>,
    location: Option<String>,
    omitted: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SettleInput {
    id: String,
    state: RunState,
    fault: Option<String>,
    failed: Option<String>,
    limit: Option<String>,
    usage: Option<crate::records::UsageRecord>,
    reason: Option<String>,
    #[serde(default, rename = "stopUnconfirmed")]
    stop_unconfirmed: Option<bool>,
    /// Why a stop of the machine's container did not go ahead.
    #[serde(default)]
    stop: Option<crate::records::StopRecord>,
    tree: Option<String>,
    #[serde(default)]
    steps: Vec<SettleStep>,
    #[serde(default)]
    outputs: Vec<SettleOutput>,
    log: Option<String>,
    /// Whether the supervisor's stop of what the steps left running was not confirmed, so the
    /// machine waits for a rebuild to stop it before it is ready.
    #[serde(default)]
    unstopped: bool,
}

/// What a run command needs of the host.
pub(crate) struct Runs<'a> {
    pub(crate) config: &'a Config,
    pub(crate) runtime: &'a Arc<dyn Runtime>,
    pub(crate) records: Arc<dyn Records>,
    pub(crate) source: Arc<dyn Source>,
    pub(crate) supervision: Option<&'a Arc<Supervision>>,
    pub(crate) dirs: Option<Dirs>,
    /// The lock `machine-create` and `machine-destroy` hold, held here too while a machine's
    /// state changes with a run's.
    pub(crate) lock: &'a Arc<Mutex<()>>,
    /// The workspace's id, on everything a run's machine is made again with.
    pub(crate) host: &'a str,
    /// How many `run-wait` calls may wait at once.
    pub(crate) waits: &'a WaitTurns,
}

fn run_not_found(id: &str) -> Outcome {
    failure(
        "NOT_FOUND",
        &format!("the host has no run `{id}`"),
        "Call machine-get for a machine's runs; a run whose keeping time has passed is gone.",
    )
    .with_error_details(json!({ "id": id }))
}

fn machine_not_found(id: &str) -> Outcome {
    failure(
        "NOT_FOUND",
        &format!("the host has no machine `{id}`"),
        "Call machine-list for the host's machines, or machine-create for a new one.",
    )
    .with_error_details(json!({ "machine": id }))
}

/// Whether `path`, relative to the workspace, stays inside it: not absolute, no `..` part and no
/// control character.
fn inside_workspace(path: &str) -> bool {
    !path.starts_with('/')
        && !path.starts_with('\\')
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| part != "..")
        && path.split('/').any(|part| !part.is_empty() && part != ".")
}

/// Where in `input` a value matches one of `rules`, named by its place and never by its value.
fn secret_at(input: &StartInput, rules: &[regex::Regex]) -> Option<String> {
    let hit = |text: &str| rules.iter().any(|rule| rule.is_match(text));
    for (index, step) in input.steps.iter().enumerate() {
        if hit(&step.label) {
            return Some(format!("steps[{index}].label"));
        }
        if let Some(arg) = step.args.iter().position(|arg| hit(arg)) {
            return Some(format!("steps[{index}].args[{arg}]"));
        }
        if step.pass_line.as_deref().is_some_and(hit) {
            return Some(format!("steps[{index}].passLine"));
        }
        for (name, value) in step.env.iter().flatten() {
            if hit(name) {
                return Some(format!(
                    "an environment variable's name in steps[{index}].env"
                ));
            }
            if hit(value) {
                return Some(format!("steps[{index}].env.{name}"));
            }
        }
    }
    for (index, output) in input.outputs.iter().enumerate() {
        if hit(&output.name) || hit(&output.path) {
            return Some(format!("outputs[{index}]"));
        }
    }
    None
}

/// The last lines of `path` between `start` and `end`, each cut to [`LINE_MAX`].
fn tail(path: &Path, start: u64, end: u64) -> Vec<String> {
    let Ok(mut file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let from = end.saturating_sub(TAIL_BYTES).max(start);
    if file.seek(SeekFrom::Start(from)).is_err() {
        return Vec::new();
    }
    let mut bytes = Vec::new();
    if file
        .take(end.saturating_sub(from))
        .read_to_end(&mut bytes)
        .is_err()
    {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = text.split('\n').collect();
    // A line cut by the read's start is not a whole line.
    if from > start && lines.len() > 1 {
        lines.remove(0);
    }
    if lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    let skip = lines.len().saturating_sub(TAIL_LINES);
    lines.into_iter().skip(skip).map(cut).collect()
}

pub(crate) fn cut(line: &str) -> String {
    let line = line.strip_suffix('\r').unwrap_or(line);
    if line.chars().count() > LINE_MAX {
        let mut kept: String = line.chars().take(LINE_MAX).collect();
        kept.push('…');
        kept
    } else {
        line.to_owned()
    }
}

/// A run as the run commands return it, its machine's record filling what a run recorded before
/// step 4 did not keep (its branch, size and image).
pub(crate) fn view(run: &RunRecord, machine: Option<&MachineRecord>) -> Value {
    let branch = run
        .branch
        .clone()
        .or_else(|| machine.map(|machine| machine.branch.clone()));
    let size = run
        .size
        .clone()
        .or_else(|| machine.and_then(|machine| machine.size.clone()));
    let image = run
        .image
        .clone()
        .or_else(|| machine.and_then(|machine| machine.image.clone()));
    let steps: Vec<Value> = run
        .steps
        .iter()
        .map(|step| {
            let mut value = json!({
                "label": step.label,
                "args": step.args,
                "network": step.network,
            });
            if let Some(env) = &step.env {
                value["env"] = json!(env);
            }
            if let Some(timeout) = step.timeout_seconds {
                value["timeoutSeconds"] = json!(timeout);
            }
            if let Some(line) = &step.pass_line {
                value["passLine"] = json!(line);
            }
            if let Some(code) = step.code {
                value["code"] = json!(code);
            }
            if let Some(timed_out) = step.timed_out {
                value["timedOut"] = json!(timed_out);
            }
            if let Some(duration) = step.duration_ms {
                value["durationMs"] = json!(duration);
            }
            if let Some(env) = &step.host_env {
                value["hostEnv"] = json!(env);
            }
            if let Some(connections) = &step.connections {
                value["connections"] = json!(connections);
            }
            value
        })
        .collect();
    let outputs: Vec<Value> = run
        .outputs
        .iter()
        .map(|output| {
            let mut value = json!({ "name": output.name, "path": output.path, "trust": "content" });
            if let Some(bytes) = output.bytes {
                value["bytes"] = json!(bytes);
            }
            if let Some(sha) = &output.sha256 {
                value["sha256"] = json!(sha);
            }
            if let Some(location) = &output.location {
                value["location"] = json!({ "kind": "file", "path": location });
            }
            if let Some(omitted) = &output.omitted {
                value["omitted"] = json!(omitted);
            }
            value
        })
        .collect();
    let log = run.log.as_ref().map(|path| {
        let path = Path::new(path);
        let bytes = std::fs::metadata(path).map_or(0, |meta| meta.len());
        // The failing step's tail; a run that failed before any step (the host's checkout) gives
        // the tail of everything it wrote.
        let range = match (&run.failed, run.state) {
            (_, RunState::Passed | RunState::Cancelled | RunState::Running) => None,
            (Some(label), _) => run
                .steps
                .iter()
                .find(|step| &step.label == label)
                .and_then(|step| Some((step.log_start?, step.log_end?))),
            (None, _) => Some((0, bytes)),
        };
        json!({
            "trust": "content",
            "bytes": bytes,
            "tail": range.map(|(start, end)| tail(path, start, end)).unwrap_or_default(),
            "location": { "kind": "file", "path": path.to_string_lossy() },
        })
    });
    let mut value = json!({
        "id": run.id,
        "machine": run.machine,
        "for": branch,
        "head": run.head,
        "base": run.base,
        "tree": run.tree,
        "state": run.state,
        "ended": run.state.is_final(),
        "image": image.map(|image| json!({ "name": image.name, "digest": image.digest })),
        "size": size,
        "steps": steps,
        "stepsTotal": run.steps.len(),
        "outputs": outputs,
        "outputsTotal": run.outputs.len(),
        // A log `host-prune` removed past its keeping time says so (`expired`).
        "log": log.unwrap_or_else(|| {
            let mut gone = json!({ "trust": "content", "bytes": 0, "tail": [] });
            if run.log_expired == Some(true) {
                gone["expired"] = json!(true);
            }
            gone
        }),
        "startedAt": run.started_at,
    });
    // Why a stop of its machine's container did not go ahead, apart from its verdict.
    if let Some(stop) = &run.stop {
        value["stop"] = json!({ "code": stop.code, "message": stop.message });
    }
    // A stop the runtime did not confirm holds the machine: a process it missed may outlive the
    // run, so no output was copied, a pass's included (#4276).
    if run.stop_unconfirmed == Some(true) {
        value["stopUnconfirmed"] = json!(true);
    }
    // Where the fault lay, as far as the host can tell: what was recorded, or by the proposal's
    // rule for a record that kept none, the host's for a lost run and otherwise the branch's.
    let fault = run.fault.clone().or_else(|| match run.state {
        RunState::Failed | RunState::TimedOut | RunState::OverLimit => Some("branch".to_owned()),
        RunState::Lost => Some("host".to_owned()),
        RunState::Running | RunState::Passed | RunState::Cancelled => None,
    });
    for (key, field) in [
        ("fault", &fault),
        ("failed", &run.failed),
        ("limit", &run.limit),
        ("reason", &run.reason),
        ("endedAt", &run.ended_at),
    ] {
        if let Some(text) = field {
            value[key] = json!(text);
        }
    }
    if let Some(from) = run
        .from
        .as_ref()
        .or_else(|| machine.and_then(|machine| machine.from.as_ref()))
    {
        value["from"] = json!({
            "checkpoint": from.checkpoint,
            "head": from.head,
        });
    }
    if let Some(recovered) = run.recovered {
        value["recovered"] = json!(recovered);
    }
    value
}

impl Runs<'_> {
    fn read_run(&self, id: &str) -> Result<RunRecord, Outcome> {
        if !is_record_id(id) {
            return Err(run_not_found(id));
        }
        match self.records.run(id) {
            Ok(Some(run)) => Ok(run),
            Ok(None) => Err(run_not_found(id)),
            Err(error) => Err(records_unreadable(&error)),
        }
    }

    fn view_of(&self, run: &RunRecord) -> Value {
        let machine = self.records.machine(&run.machine).ok().flatten();
        view(run, machine.as_ref())
    }

    /// `run-start`.
    pub(crate) fn start(&self, input: Value, cx: &Cx) -> Outcome {
        match self.try_start(input, cx) {
            Ok(outcome) | Err(outcome) => outcome,
        }
    }

    #[allow(clippy::too_many_lines)]
    fn try_start(&self, input: Value, cx: &Cx) -> Result<Outcome, Outcome> {
        let input: StartInput = parse(input)?;
        let config = self.config;
        // Before anything that could repeat a value: a refused secret is written nowhere.
        let rules = config.secret_rules().map_err(|(index, error)| {
            failure(
                "HOST_CONFIG_INVALID",
                &format!("secret_patterns[{index}] is not a regular expression: {error}"),
                "The operator fixes [plugins.loamos.config] secret_patterns and runs workspace-doctor; until then no run starts.",
            )
        })?;
        if let Some(at) = secret_at(&input, &rules) {
            return Err(failure(
                "SECRET_IN_INPUT",
                &format!("{at} looks like a credential, so the run was not started and its steps were written nowhere"),
                "Pass no credential into a machine: remove the value, or give the step a placeholder. A machine holds none of the host's credentials, by design.",
            )
            .with_error_details(json!({ "at": at })));
        }
        if !is_record_id(&input.machine) {
            return Err(machine_not_found(&input.machine));
        }
        let machine = match self.records.machine(&input.machine) {
            Ok(Some(machine)) => machine,
            Ok(None) => return Err(machine_not_found(&input.machine)),
            Err(error) => return Err(records_unreadable(&error)),
        };
        if matches!(
            machine.state,
            MachineState::Destroyed | MachineState::Broken
        ) {
            return Err(failure(
                "MACHINE_NOT_READY",
                &format!(
                    "machine `{}` is {}, so nothing runs in it",
                    machine.id,
                    serde_json::to_value(machine.state)
                        .ok()
                        .and_then(|v| v.as_str().map(str::to_owned))
                        .unwrap_or_default()
                ),
                if machine.state == MachineState::Broken {
                    "Destroy the broken machine with machine-destroy, then call machine-create for the branch and run-start in the new one."
                } else {
                    "Call machine-create for the branch to get a machine, then run-start in it."
                },
            )
            .with_error_details(json!({ "machine": machine.id, "state": machine.state })));
        }
        let runs = self
            .records
            .machine_runs(&machine.id)
            .map_err(|error| records_unreadable(&error))?;
        let active = |runs: &[RunRecord], id: &str| {
            runs.iter()
                .filter(|run| run.machine == id && run.state == RunState::Running)
                .map(|run| run.id.clone())
                .collect::<Vec<_>>()
        };
        let running = active(&runs, &machine.id);
        if !running.is_empty() || machine.state == MachineState::Busy {
            return Err(run_active(&machine.id, &running));
        }
        if let Some(checkpoint) = &machine.checkpointing {
            return Err(checkpoint_in_progress(&machine.id, checkpoint));
        }
        let max = config.steps.max_timeout_seconds;
        let mut labels = BTreeSet::new();
        for (index, step) in input.steps.iter().enumerate() {
            if !labels.insert(step.label.as_str()) {
                return Err(failure(
                    "VALIDATION_ERROR",
                    &format!("two steps are labelled `{}`", step.label),
                    "Give each step a label of its own: results and run-log name a step by it.",
                )
                .with_error_details(json!({ "step": index })));
            }
            let env = step.env.iter().flatten();
            if step.env.as_ref().is_some_and(|env| env.len() > ENV_MAX)
                || env.clone().any(|(name, _)| !is_env_name(name))
            {
                return Err(failure(
                    "VALIDATION_ERROR",
                    &format!("steps[{index}].env has more than {ENV_MAX} variables, or a name that is not one"),
                    "Name each environment variable with letters, digits and `_`, not starting with a digit, and pass at most 64.",
                )
                .with_error_details(json!({ "step": index })));
            }
            if !config.policies.contains_key(&step.network) {
                return Err(failure(
                    "POLICY_UNKNOWN",
                    &format!("steps[{index}] names network policy `{}`, which the host does not have", step.network),
                    "Call host-status for the network policies this host offers, and name one of those on every step.",
                )
                .with_error_details(json!({
                    "step": index,
                    "network": step.network,
                    "policies": config.policies.keys().collect::<Vec<_>>(),
                })));
            }
            if step.pass_line.as_ref().is_some_and(|line| {
                line.trim().is_empty()
                    || line.chars().count() > PASS_LINE_MAX
                    || line.contains(['\r', '\n'])
            }) {
                return Err(failure(
                    "VALIDATION_ERROR",
                    &format!("steps[{index}].passLine is blank, longer than {PASS_LINE_MAX} characters or more than one line"),
                    "Give passLine as the start of one line the step prints when it passes, such as `[verify] summary`.",
                )
                .with_error_details(json!({ "step": index })));
            }
            if step.timeout_seconds.is_some_and(|timeout| timeout > max) {
                return Err(failure(
                    "VALIDATION_ERROR",
                    &format!("steps[{index}] asks for timeoutSeconds {}, more than this host's most, {max}", step.timeout_seconds.unwrap_or_default()),
                    &format!("Ask for timeoutSeconds of at most {max}, or leave it out for {max}."),
                )
                .with_error_details(json!({ "step": index, "max": max })));
            }
        }
        let mut names = BTreeSet::new();
        for (index, output) in input.outputs.iter().enumerate() {
            if !inside_workspace(&output.path) {
                return Err(failure(
                    "OUTPUT_OUTSIDE_WORKSPACE",
                    &format!("outputs[{index}] (`{}`) is not a path inside the workspace", output.name),
                    "Name each output by a path relative to the workspace (the checkout), with no leading `/` and no `..`.",
                )
                .with_error_details(json!({ "output": index })));
            }
            if !names.insert(output.name.as_str()) {
                return Err(failure(
                    "VALIDATION_ERROR",
                    &format!("two outputs are named `{}`", output.name),
                    "Give each output a name of its own.",
                ));
            }
        }
        let (Some(supervision), Some(dirs)) = (self.supervision, self.dirs.clone()) else {
            return Err(failure(
                "SERVICE_UNAVAILABLE",
                "this process has no supervisor, so it starts no run",
                "Call run-start on the host's running server (loam-os serve --http), which runs the supervisor; loam-os call run-start sends it there. A process that builds the host with no supervision, as an embedder's may, starts no run.",
            ));
        };
        if !supervision.is_open() {
            return Err(supervisor_gone());
        }
        if let Err(error) = self.runtime.version() {
            return Err(runtime_unavailable(self.runtime.as_ref(), &error));
        }
        let repository = &machine.repository;
        let source_down = |error: &dyn std::fmt::Display| {
            failure(
                "HEAD_NOT_FOUND",
                &format!("repository `{repository}`'s source could not be read: {error}"),
                "The host's configured source for the repository did not answer; call host-status, and try again once the source can be read.",
            )
            .with_retryable(true)
        };
        let not_held = |what: &str, commit: &str| {
            failure(
                "HEAD_NOT_FOUND",
                &format!("repository `{repository}`'s configured source does not hold {what} {commit}"),
                "Push or fold the commit into the repository's configured source first (host-status names it), then call run-start again with its full id.",
            )
            .with_error_details({
                let mut details = json!({ "repository": repository });
                details[what] = json!(commit);
                details
            })
        };
        if !is_commit_id(&input.head) {
            return Err(not_held("head", &input.head));
        }
        match self.source.contains(repository, &input.head) {
            Ok(true) => {}
            Ok(false) => return Err(not_held("head", &input.head)),
            Err(error) => return Err(source_down(&error)),
        }
        let base_branch = config
            .repositories
            .get(repository)
            .map_or("main", |found| found.base.as_str());
        let (base, base_branch_head) = match &input.base {
            Some(base) => {
                if !is_commit_id(base) {
                    return Err(not_held("base", base));
                }
                match self.source.contains(repository, base) {
                    Ok(true) => {
                        // Read the host's own view of the base branch head when the run starts,
                        // so `checkpoint-create` verifies `head` and `base` against it rather than
                        // trusting the caller's inputs. Best-effort when an explicit `base` was
                        // given so non-checkpoint runs still start if the base branch is absent.
                        let branch_head = self
                            .source
                            .branch_head(repository, base_branch)
                            .ok()
                            .flatten();
                        (base.clone(), branch_head)
                    }
                    Ok(false) => return Err(not_held("base", base)),
                    Err(error) => return Err(source_down(&error)),
                }
            }
            None => match self.source.branch_head(repository, base_branch) {
                Ok(Some(base)) => (base.clone(), Some(base)),
                Ok(None) => return Err(not_held("base", base_branch)),
                Err(error) => return Err(source_down(&error)),
            },
        };
        let Some(spec) = container_spec(config, &machine, self.host) else {
            return Err(failure(
                "HOST_CONFIG_INVALID",
                &format!(
                    "machine `{}`'s record keeps no image, size or volumes to run it with",
                    machine.id
                ),
                "machine-destroy it and machine-create the branch's machine again.",
            ));
        };

        // The machine's step guard before the shared lock (#3409): a stopped run's last restart
        // in this machine holds it until its outcome is held on the records, so a start never
        // takes the machine as its `last_run` in between.
        let guard = self
            .supervision
            .map(|supervision| supervision.step_guard(&machine.id));
        let _guarded = guard.as_deref().map(|guard| {
            guard
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        });
        let _held = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // The clock is read under the lock, so a start that waited for it is judged at admission,
        // as the reaper's destroy is (#4321).
        let now = now_ms(cx)?;
        // Read again under the lock: another call may have started a run or destroyed it.
        let machine = match self.records.machine(&machine.id) {
            Ok(Some(machine)) if machine.state == MachineState::Ready => machine,
            Ok(Some(machine)) if machine.state == MachineState::Busy => {
                return Err(run_active(&machine.id, &[]));
            }
            Ok(Some(machine)) => {
                return Err(failure(
                    "MACHINE_NOT_READY",
                    &format!("machine `{}` is no longer ready", machine.id),
                    "Call machine-create for the branch to get a machine, then run-start in it.",
                ));
            }
            Ok(None) => return Err(machine_not_found(&input.machine)),
            Err(error) => return Err(records_unreadable(&error)),
        };
        if let Some(checkpoint) = &machine.checkpointing {
            return Err(checkpoint_in_progress(&machine.id, checkpoint));
        }
        // Read under the lock the reaper's `machine-destroy` takes, on the clock it reads: a
        // machine past its `expiresAt` is the reaper's, whose removal of its container can
        // outlive its call (#4321), so nothing starts in it.
        if let Some(refusal) = expired(&machine, now) {
            return Err(refusal);
        }
        let runs = self
            .records
            .machine_runs(&machine.id)
            .map_err(|error| records_unreadable(&error))?;
        let running = active(&runs, &machine.id);
        if !running.is_empty() {
            return Err(run_active(&machine.id, &running));
        }
        // Refuse legacy pre-step-4 machines that still mount a shared `downloads` volume:
        // destroy and recreate them so every run has private volumes (M2 step 4, #4876).
        let all_machines = self
            .records
            .machines()
            .map_err(|error| records_unreadable(&error))?;
        if let Some(mount) = crate::checkpoints::shared_mount(&machine, &all_machines, self.host) {
            return Err(failure(
                "MACHINE_NOT_READY",
                &format!(
                    "machine `{}` still mounts a shared `{mount}` volume, which has been retired, so nothing runs in it",
                    machine.id
                ),
                "Destroy it with machine-destroy, then call machine-create for a fresh machine with private volumes.",
            )
            .with_error_details(json!({
                "machine": machine.id,
                "reason": "shared-mount",
                "mount": mount,
            })));
        }
        // A machine whose container the runtime no longer has (someone's own removal, or a
        // runtime that lost it) runs nothing: destroy it and make it again. One its engine's
        // restart left stopped, as a restart of the runtime's own computer leaves every one, is
        // started again from outside, as a stop does, with nothing of a run in it.
        let gone = match machine
            .container
            .as_deref()
            .map(|name| (name, self.runtime.running(name)))
        {
            None => true,
            Some((_, Ok(true))) => false,
            Some((name, Ok(false))) => {
                match crate::runtime::stop_container(self.runtime.as_ref(), name, self.host) {
                    // A restart refused because the container was being removed is a stop
                    // confirmed by its going (#4321): asked again, it is gone.
                    Ok(()) => {
                        matches!(self.runtime.running(name), Err(error) if error.is_missing())
                    }
                    // Gone between the look and the restart: gone all the same.
                    Err(error) if error.is_missing() => true,
                    Err(error) => return Err(runtime_unavailable(self.runtime.as_ref(), &error)),
                }
            }
            Some((_, Err(error))) if error.is_missing() => true,
            Some((_, Err(error))) => {
                return Err(runtime_unavailable(self.runtime.as_ref(), &error));
            }
        };
        if gone {
            // The runtime answered that it is gone: the record says so from now on, so
            // machine-get shows it and machine-create for the branch replaces it.
            let mut broken = machine.clone();
            broken.state = MachineState::Broken;
            broken.reason = Some(crate::recover::CONTAINER_GONE.to_owned());
            self.records
                .put_machine(&broken)
                .map_err(|error| records_unwritable(&error, "no run was started"))?;
            return Err(failure(
                "MACHINE_NOT_READY",
                &format!("machine `{}`'s container is gone from the runtime, so nothing runs in it", machine.id),
                "Destroy it with machine-destroy, then call machine-create for the branch and run-start in the new one.",
            )
            .with_error_details(json!({ "machine": machine.id, "state": broken.state, "container": "missing" })));
        }
        let replace_work = !runs.is_empty();
        let mut id = draw(cx, "r-")?;
        for _ in 1..4 {
            if self
                .records
                .run(&id)
                .map_err(|error| records_unreadable(&error))?
                .is_none()
            {
                break;
            }
            id = draw(cx, "r-")?;
        }
        if self
            .records
            .run(&id)
            .map_err(|error| records_unreadable(&error))?
            .is_some()
        {
            return Err(failure(
                "INTERNAL_ERROR",
                "the host drew only run ids its records already hold",
                "Call run-start again; a new draw is almost certain to differ.",
            )
            .with_retryable(true));
        }
        let run = RunRecord {
            v: RECORD_VERSION,
            id: id.clone(),
            machine: machine.id.clone(),
            head: input.head.clone(),
            base: Some(base),
            tree: None,
            state: RunState::Running,
            fault: None,
            failed: None,
            limit: None,
            usage: None,
            reason: None,
            recovered: None,
            steps: input
                .steps
                .into_iter()
                .map(|step| StepRecord {
                    label: step.label,
                    args: step.args,
                    env: step.env,
                    timeout_seconds: step.timeout_seconds,
                    pass_line: step.pass_line,
                    network: step.network,
                    code: None,
                    timed_out: None,
                    duration_ms: None,
                    log_start: None,
                    log_end: None,
                    host_env: None,
                    connections: None,
                })
                .collect(),
            branch: Some(machine.branch.clone()),
            size: machine.size.clone(),
            image: machine.image.clone(),
            outputs: input
                .outputs
                .into_iter()
                .map(|output| OutputRecord {
                    name: output.name,
                    path: output.path,
                    bytes: None,
                    sha256: None,
                    location: None,
                    omitted: None,
                })
                .collect(),
            log: Some(dirs.log(&id).to_string_lossy().into_owned()),
            started_at: Some(iso(now)),
            ended_at: None,
            dispatch_id: cx.call().dispatch_id.clone(),
            log_expired: None,
            stop_unconfirmed: None,
            stop: None,
            base_branch_head,
            from: machine.from.clone(),
        };
        let mut busy = machine.clone();
        busy.state = MachineState::Busy;
        busy.last_run = Some(id.clone());
        self.records
            .put_machine(&busy)
            .map_err(|error| records_unwritable(&error, "no run was started"))?;
        if let Err(error) = self.records.put_run(&run) {
            let _ = self.records.put_machine(&machine);
            return Err(records_unwritable(&error, "no run was started"));
        }
        let answer = json!({
            "run": {
                "id": run.id,
                "machine": run.machine,
                "for": run.branch,
                "head": run.head,
                "base": run.base,
                "state": run.state,
                "startedAt": run.started_at,
            }
        });
        let job = Job {
            run: run.clone(),
            machine: machine.clone(),
            config: config.clone(),
            runtime: Arc::clone(self.runtime),
            source: Arc::clone(&self.source),
            records: Arc::clone(&self.records),
            dirs,
            replace_work,
            spec,
            lifecycle: Arc::clone(self.lock),
            resume: None,
        };
        if !supervision.submit(job) {
            // Accepted and recorded, then the supervisor went in between: the run is the host's
            // loss, not a refusal, and it says so.
            let mut lost = run;
            lost.state = RunState::Lost;
            lost.fault = Some("host".to_owned());
            lost.reason =
                Some("the host's supervisor had stopped, so the run never began".to_owned());
            lost.ended_at = Some(iso(now));
            let _ = self.records.put_run(&lost);
            let _ = self.records.put_machine(&machine);
            let mut answer = answer;
            answer["run"]["state"] = json!(lost.state);
            return Ok(naming(success(answer), "run", &id).with_warning(
                "RUN_LOST",
                "the host's supervisor stopped as the run was handed to it, so nothing of it ran; restart the host's server and start it again",
            ));
        }
        Ok(naming(success(answer), "run", &id))
    }

    /// `run-get`.
    pub(crate) fn get(&self, input: Value) -> Outcome {
        let input: IdInput = match parse(input) {
            Ok(input) => input,
            Err(refusal) => return refusal,
        };
        match self.read_run(&input.id) {
            Ok(run) => success(json!({ "run": self.view_of(&run) })),
            Err(refusal) => refusal,
        }
    }

    /// `run-wait`: until the run ends or the wait passes, at most [`RUN_WAIT_MAX_MS`]. A wait
    /// that would pass [`WaitTurns`]' bound answers at once instead, so waits never take every
    /// turn.
    pub(crate) fn wait(&self, input: Value) -> Outcome {
        let input: WaitInput = match parse(input) {
            Ok(input) => input,
            Err(refusal) => return refusal,
        };
        let wait = input
            .timeout_ms
            .unwrap_or(RUN_WAIT_MAX_MS)
            .min(RUN_WAIT_MAX_MS);
        let until = Instant::now() + Duration::from_millis(wait);
        let mut turn = None;
        loop {
            let seen = self.supervision.map(|supervision| supervision.generation());
            let run = match self.read_run(&input.id) {
                Ok(run) => run,
                Err(refusal) => return refusal,
            };
            let ended = run.state.is_final();
            if ended || Instant::now() >= until {
                return success(json!({ "run": self.view_of(&run), "waitExpired": !ended }));
            }
            if turn.is_none() {
                match self.waits.take() {
                    Ok(taken) => turn = Some(taken),
                    Err(bound) => {
                        let why = if bound == 0 {
                            "the host has one compiled-call turn (limits.compiled_calls = 1), which a wait would take from run-settle, so no run-wait waits; this one answered at once. Call run-wait again after retryAfterMs, or raise limits.compiled_calls.".to_owned()
                        } else {
                            format!(
                                "{bound} run-wait call(s) already wait, the most the host lets wait at once so that waits never take every compiled-call turn (limits.compiled_calls) and run-settle can get one; this one answered at once. Call run-wait again after retryAfterMs."
                            )
                        };
                        return success(json!({ "run": self.view_of(&run), "waitExpired": true }))
                            .with_warning_details(
                                WAITS_BUSY,
                                &why,
                                json!({ "waiting": bound, "retryAfterMs": WAITS_BUSY_RETRY_MS }),
                            );
                    }
                }
            }
            match (self.supervision, seen) {
                (Some(supervision), Some(seen)) => supervision.wait_for_an_end(seen, until),
                _ => std::thread::sleep(
                    until
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_millis(200)),
                ),
            }
        }
    }

    /// `run-log`: a page of the run's log, or of one step's part of it, by byte position.
    pub(crate) fn log(&self, input: Value) -> Outcome {
        let input: LogInput = match parse(input) {
            Ok(input) => input,
            Err(refusal) => return refusal,
        };
        // No path is made from an id that cannot be a record's (`../x` would name a file outside
        // the logs).
        if !is_record_id(&input.id) {
            return run_not_found(&input.id);
        }
        // How long the log was before the supervisor's place for the step was read: a step that
        // was still open then had written all of it, and a step after it writes only past it.
        let open_end = self
            .dirs
            .as_ref()
            .map(|dirs| std::fs::metadata(dirs.log(&input.id)).map_or(0, |meta| meta.len()));
        // The supervisor's place for the step before the record: it forgets it only once the
        // record holds it, so one of the two always has it.
        let live = input.step.as_deref().and_then(|label| {
            self.supervision
                .and_then(|supervision| supervision.step_log(&input.id, label))
        });
        let run = match self.read_run(&input.id) {
            Ok(run) => run,
            Err(refusal) => return refusal,
        };
        let path = run.log.clone().unwrap_or_default();
        let path = Path::new(&path);
        let size = std::fs::metadata(path).map_or(0, |meta| meta.len());
        let (start, end) = match &input.step {
            None => (0, size),
            Some(label) => {
                let Some(step) = run.steps.iter().find(|step| &step.label == label) else {
                    return failure(
                        "NOT_FOUND",
                        &format!("run `{}` has no step `{label}`", run.id),
                        "Call run-get for the run's steps and their labels.",
                    )
                    .with_error_details(json!({ "id": run.id, "step": label }));
                };
                step_range((step.log_start, step.log_end), live, open_end, size)
            }
        };
        let from = match &input.cursor {
            None => start,
            Some(cursor) => match cursor.parse::<u64>() {
                Ok(at) if (start..=end).contains(&at) => at,
                _ => {
                    return failure(
                        "VALIDATION_ERROR",
                        "the cursor is not one this run's log gave",
                        "Pass the nextCursor of the page before, or no cursor for the first page.",
                    );
                }
            },
        };
        let limit = input.limit.unwrap_or(PAGE_DEFAULT).clamp(1, PAGE_MAX);
        let (lines, next) = page(path, from, end, limit);
        let mut data = json!({ "trust": "content", "lines": lines });
        if let Some(next) = next {
            data["nextCursor"] = json!(next.to_string());
        }
        // `host-prune` removed it past `retention.logs_days`, and kept the record.
        if run.log_expired == Some(true) {
            return success(data).with_warning(
                "LOG_EXPIRED",
                "the run's log was past its keeping time (retention.logs_days) and host-prune removed it, its failing step's lines with it; run-get still has the run's steps, exit codes and fault",
            );
        }
        success(data)
    }

    /// `run-settle`: what the supervisor observed of a run's end. Only the host's own `service`
    /// actor calls it, and it is on no surface.
    pub(crate) fn settle(&self, input: Value, cx: &Cx) -> Outcome {
        let call = cx.call();
        if call.actor_kind != "service" || call.actor_id.as_deref() != Some(SUPERVISOR) {
            return failure(
                "FORBIDDEN",
                "only the host's supervisor settles a run",
                "Call run-stop to end a run; run-settle is the host's own.",
            );
        }
        let input: SettleInput = match parse(input) {
            Ok(input) => input,
            Err(refusal) => return refusal,
        };
        let now = match now_ms(cx) {
            Ok(now) => now,
            Err(refusal) => return refusal,
        };
        let _held = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut run = match self.read_run(&input.id) {
            Ok(run) => run,
            Err(refusal) => return refusal,
        };
        // Read under the lock `run-stop` holds: a stop of this run the runtime did not confirm,
        // whose hold is not yet on its machine's record, holds the machine whatever the settle
        // the supervisor built before the stop failed says.
        // A settle only ever sets a hold: none it says releases one. A machine held for a stop
        // that was not confirmed stays held until an operator's `machine-destroy`, or the
        // rebuild, confirms its container gone.
        let unstopped = input.unstopped
            || input.stop_unconfirmed.unwrap_or(false)
            || self
                .supervision
                .is_some_and(|supervision| supervision.is_unconfirmed(&run.id));
        if !input.state.is_final() {
            return success(json!({ "run": self.view_of(&run), "changed": false }))
                .with_no_change();
        }
        if run.state.is_final() {
            // Stopped from outside before the supervisor settled it: the state stays, and what
            // the supervisor saw of its steps before the stop is kept.
            let mut kept = run.clone();
            if kept.state == RunState::Cancelled {
                for (step, seen) in kept.steps.iter_mut().zip(&input.steps) {
                    if step.code.is_none() && step.duration_ms.is_none() {
                        step.code = seen.code;
                        step.timed_out = seen.timed_out;
                        step.duration_ms = seen.duration_ms;
                        step.log_start = seen.log_start;
                        step.log_end = seen.log_end;
                        step.host_env.clone_from(&seen.host_env);
                        step.connections.clone_from(&seen.connections);
                    }
                }
                kept.tree = kept.tree.or_else(|| input.tree.clone());
                kept.usage = kept.usage.or(input.usage);
            }
            // Why a stop did not go ahead, kept whoever saw it first.
            kept.stop = kept.stop.clone().or_else(|| input.stop.clone());
            // A late settle of a run whose machine has taken a later run since (which replaced
            // its container and `work`) leaves nothing of this run to stop there.
            // Asked only of a settle that would hold the machine, and of its machine's record
            // alone, which names the run that last took it.
            // Nor of a machine no longer active: its destroy settled its container.
            let unstopped = unstopped
                && match self.records.machine(&kept.machine) {
                    Ok(Some(machine)) => {
                        machine.state.is_active()
                            && machine
                                .last_run
                                .as_deref()
                                .is_none_or(|last| last == kept.id)
                    }
                    Ok(None) => false,
                    Err(error) => return records_unreadable(&error),
                };
            if unstopped {
                kept.stop_unconfirmed = Some(true);
                if let Err(error) = self.hold_for_stop(&kept.machine, None) {
                    return records_unwritable(&error, "the supervisor tries again");
                }
                if let Some(supervision) = self.supervision {
                    supervision.stop_held(&kept.id);
                }
            }
            if kept != run
                && let Err(error) = self.records.put_run(&kept)
            {
                return records_unwritable(&error, "the supervisor tries again");
            }
            if let Err(error) = self.release(&kept.machine, unstopped) {
                return records_unwritable(
                    &error,
                    "the run has ended and its machine still says it is busy; the supervisor tries again",
                );
            }
            return success(json!({ "run": self.view_of(&kept), "changed": false }))
                .with_no_change();
        }
        run.state = input.state;
        run.fault = input.fault;
        run.failed = input.failed;
        run.limit = input.limit;
        run.usage = input.usage;
        run.reason = input.reason;
        // A settle sets a hold and never clears one (M1 step 8).
        if unstopped {
            run.stop_unconfirmed = Some(true);
        }
        run.stop = input.stop.or(run.stop);
        run.tree = input.tree.or(run.tree);
        if input.log.is_some() {
            run.log = input.log;
        }
        for (step, seen) in run.steps.iter_mut().zip(input.steps) {
            step.code = seen.code;
            step.timed_out = seen.timed_out;
            step.duration_ms = seen.duration_ms;
            step.log_start = seen.log_start;
            step.log_end = seen.log_end;
            step.host_env = seen.host_env;
            step.connections = seen.connections;
        }
        for seen in input.outputs {
            if let Some(output) = run
                .outputs
                .iter_mut()
                .find(|output| output.name == seen.name)
            {
                output.bytes = seen.bytes;
                output.sha256 = seen.sha256;
                output.location = seen.location;
                output.omitted = seen.omitted;
            }
        }
        run.ended_at = Some(iso(now));
        // The stop still to be carried out is on the machine's record before the run reads as
        // ended, so no stop of the ended run can free the machine first.
        if unstopped
            && let Err(error) = self.hold_for_stop(&run.machine, Some(SettlingRecord::of(&run)))
        {
            return records_unwritable(
                &error,
                "the run's end is not recorded yet; the supervisor tries again",
            );
        }
        if unstopped && let Some(supervision) = self.supervision {
            supervision.stop_held(&run.id);
        }
        if let Err(error) = self.records.put_run(&run) {
            return records_unwritable(
                &error,
                "the run's end is not recorded yet; the supervisor tries again",
            );
        }
        if let Some(supervision) = self.supervision {
            supervision.ended();
        }
        // A machine still busy is freed by the supervisor's next try, which finds the run ended
        // and finishes this.
        if let Err(error) = self.release(&run.machine, unstopped) {
            return records_unwritable(
                &error,
                "the run's end is recorded and its machine still says it is busy; the supervisor tries again",
            );
        }
        naming(
            success(json!({ "run": self.view_of(&run), "changed": true })),
            "run",
            &run.id,
        )
    }

    /// Clear `stop_pending` and `settling` on `machine` when the supervisor explicitly confirmed
    /// termination for `run_id` (the machine's latest run).
    /// After a run's end: free `machine` (`free_machine`), or, when what the run left running
    /// may still run (`unstopped`), hold it for the rebuild's stop.
    fn release(&self, machine: &str, unstopped: bool) -> Result<(), crate::records::RecordsError> {
        if unstopped {
            self.hold_for_stop(machine, None)
        } else {
            self.free_machine(machine)
        }
    }

    /// Keep on `machine`'s record that a stop is still to be carried out, busy, and ask the
    /// supervisor for the rebuild that carries it out once the runtime answers. With `verdict`,
    /// how its run ended goes in the same write, before the run's own record: a host that
    /// restarts between the two settles the run by it ([`crate::recover`]).
    fn hold_for_stop(
        &self,
        machine: &str,
        verdict: Option<SettlingRecord>,
    ) -> Result<(), crate::records::RecordsError> {
        if let Some(mut record) = self.records.machine(machine)?
            && record.state.is_active()
        {
            // A broken machine stays broken, and is held all the same, so an operator finds it.
            if record.state != MachineState::Broken {
                record.state = MachineState::Busy;
            }
            record.stop_pending = true;
            if verdict.is_some() {
                record.settling = verdict;
            }
            self.records.put_machine(&record)?;
        }
        if let Some(supervision) = self.supervision {
            supervision.request_rebuild();
        }
        Ok(())
    }

    /// Mark `machine` ready when it is busy and no run of it is running: what every end of a run
    /// does, and does again on a repeat, so a write that failed once is finished later.
    fn free_machine(&self, machine: &str) -> Result<(), crate::records::RecordsError> {
        let Some(record) = self.records.machine(machine)? else {
            return Ok(());
        };
        // A stop that was not confirmed holds it: only an operator's destroy, or the rebuild, once
        // either confirms the container gone, releases it (M1 step 8).
        if record.state != MachineState::Busy || record.stop_pending {
            return Ok(());
        }
        // Nor is one freed while a run of it is running, or holds a stop that was not
        // confirmed (a record from before the machine's own flag).
        let kept = self
            .records
            .active_machine_runs(machine)?
            .iter()
            .any(|run| {
                run.machine == machine
                    && (run.state == RunState::Running || run.stop_unconfirmed == Some(true))
            });
        if kept {
            return Ok(());
        }
        let mut ready = record;
        ready.state = MachineState::Ready;
        self.records.put_machine(&ready)
    }
}

fn supervisor_gone() -> Outcome {
    failure(
        "SERVICE_UNAVAILABLE",
        "the host's supervisor has stopped, so no run starts",
        "Restart the host's server (loam-os serve --http) and call run-start again.",
    )
    .with_retryable(true)
}

/// The refusal of a run in `machine`, past its `expiresAt` at `now` (#4321): the reaper
/// destroys it at its next round, and its container's removal can outlive that call, so a run
/// started there would be lost under it. A new machine for the branch takes the run.
fn expired(machine: &MachineRecord, now: i64) -> Option<Outcome> {
    let at = crate::prune::instant(machine.expires_at.as_deref())?;
    (at <= now).then(|| {
        failure(
            "MACHINE_EXPIRED",
            &format!(
                "machine `{}` passed its expiresAt ({}), so the reaper destroys it and nothing new runs in it",
                machine.id,
                machine.expires_at.as_deref().unwrap_or_default()
            ),
            "Destroy it with machine-destroy, then call machine-create for the branch and run-start in the new machine.",
        )
        .with_error_details(json!({
            "machine": machine.id,
            "expiresAt": machine.expires_at,
        }))
    })
}

fn run_active(machine: &str, runs: &[String]) -> Outcome {
    failure(
        "RUN_ACTIVE",
        &format!("machine `{machine}` has a run active, and runs one at a time"),
        "Stop the active run with run-stop, or wait for it with run-wait, then call run-start again.",
    )
    .with_error_details(json!({ "machine": machine, "runs": runs }))
}

fn checkpoint_in_progress(machine: &str, checkpoint: &str) -> Outcome {
    failure(
        "CHECKPOINT_IN_PROGRESS",
        &format!(
            "machine `{machine}` is reserved while checkpoint `{checkpoint}` is being created, so nothing runs in it"
        ),
        "Wait for checkpoint-create to finish, then call run-start again.",
    )
    .with_retryable(true)
    .with_error_details(json!({ "machine": machine, "checkpoint": checkpoint }))
}

/// Up to `limit` whole lines of `path` from byte `from` to `end`, and where the next page starts
/// when there is more.
fn page(path: &Path, from: u64, end: u64, limit: usize) -> (Vec<String>, Option<u64>) {
    let Ok(mut file) = std::fs::File::open(path) else {
        return (Vec::new(), None);
    };
    if from >= end || file.seek(SeekFrom::Start(from)).is_err() {
        return (Vec::new(), None);
    }
    let mut reader = std::io::BufReader::new(file.take(end - from));
    let mut lines = Vec::new();
    let mut at = from;
    let mut read = 0_u64;
    while lines.len() < limit && read < PAGE_BYTES {
        let mut bytes = Vec::new();
        // At most LINE_BYTES of one line are read; a longer line goes on in the next "line", so
        // a log with no newline costs one page's memory and the cursor still moves.
        match (&mut reader).take(LINE_BYTES).read_until(b'\n', &mut bytes) {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                at += count as u64;
                read += count as u64;
                let text = String::from_utf8_lossy(&bytes);
                lines.push(cut(text.strip_suffix('\n').unwrap_or(&text)));
            }
        }
    }
    let next = (at < end).then_some(at);
    (lines, next)
}

/// Where a step's part of the log lies: as its record says once its run is settled; before that,
/// as the supervisor's place for it says, from where it started to where it ended, or, for a step
/// still open, to `open_end`, the log's length before that place was read. A step after it
/// starts writing only once it has ended, so nothing past `open_end` can be its. `size` is the
/// log's length now.
pub(crate) fn step_range(
    recorded: (Option<u64>, Option<u64>),
    live: Option<(u64, Option<u64>)>,
    open_end: Option<u64>,
    size: u64,
) -> (u64, u64) {
    match (recorded, live) {
        ((Some(start), Some(end)), _) => (start, end.min(size)),
        (_, Some((start, Some(end)))) => (start.min(size), end.min(size)),
        (_, Some((start, None))) => {
            let end = open_end.unwrap_or(size).min(size);
            (start.min(end), end)
        }
        _ => (0, 0),
    }
}

mod stop;

#[cfg(test)]
mod tests;
