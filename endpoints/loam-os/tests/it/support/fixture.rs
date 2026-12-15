//! The scenarios' fixtures (`docs/features/active/loam-os/scenarios/fixtures/`), read as
//! written, merged over their `base`, and turned into a fresh host: the operator's configuration
//! in `umbel.toml`, the clock, the fake runtime, the fake source, the records and the storage
//! under the journal. [`PARTS`] says what the harness does with each part of a fixture, so a
//! part no step uses yet is named, with the step that will, and never silently ignored.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use loam_os_host::LoamOs;
use loam_os_host::records::{
    ActorRecord, CheckpointRecord, CheckpointState, FromRecord, ImageRecord, MachineRecord,
    MachineState, RECORD_VERSION, Records, RunRecord, RunState, StepRecord, instant_text,
};
use loam_os_host::runtime::{
    CACHE_LABEL, MOUNTS, RunningStep, SHARED_MOUNT, cache_volume_name, checkpoint_volumes,
    container_name, machine_volumes, volume_name,
};
use serde_json::{Map, Value, json};

use super::fakes::{FakeRuntime, FakeSource, FlakyStorage, MemoryRecords, StepScript};
use super::network::{self, FakeDialer};

/// The feature's scenarios folder.
pub(crate) fn scenarios_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../docs/features/active/loam-os/scenarios")
}

/// Every fixture the scenarios use (`m1` and `warm`).
pub(crate) const FIXTURES: [&str; 9] = [
    "host",
    "full",
    "restart",
    "journal-down",
    "leftovers",
    "runtime-down",
    "ejected",
    "warm",
    "warm-red",
];

/// The fixture file `name` (`full`, or `full.json`), as JSON.
pub(crate) fn read(name: &str) -> Value {
    let file = if name.ends_with(".json") {
        name.to_owned()
    } else {
        format!("{name}.json")
    };
    let path = scenarios_dir().join("fixtures").join(file);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

/// `over` merged over `base`: objects merge key by key, and anything else in `over` replaces
/// what `base` has (so a fixture's `machines` list replaces the base's).
pub(crate) fn merge(base: Value, over: Value) -> Value {
    match (base, over) {
        (Value::Object(mut base), Value::Object(over)) => {
            for (key, value) in over {
                let merged = match base.remove(&key) {
                    Some(old) => merge(old, value),
                    None => value,
                };
                base.insert(key, merged);
            }
            Value::Object(base)
        }
        (_, over) => over,
    }
}

/// A scenario's fixture: `file` (as the scenario names it, `fixtures/full.json`) merged over
/// `base` (`host.json`, beside it) when the scenario names one.
pub(crate) fn load(file: &str, base: Option<&str>) -> Value {
    let name = file.strip_prefix("fixtures/").unwrap_or(file);
    let fixture = read(name);
    match base {
        Some(base) => merge(read(base), fixture),
        None => fixture,
    }
}

/// What the harness does with a part of a fixture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Use {
    /// It seeds the host from it, as the note says.
    Applied(&'static str),
    /// Prose for the reader, or a name the host does not show.
    Note,
}

/// Each part of a fixture, as a path of keys (`*` for any key, `[]` for any item of a list),
/// and what the harness does with it. The longest matching path decides.
pub(crate) const PARTS: [(&str, Use); 66] = [
    ("/app", Use::Note),
    ("/now", Use::Applied("the host's clock")),
    ("/host/name", Use::Note),
    (
        "/host/restartedAt",
        Use::Applied(
            "the harness starts the host over the fixture's records, so it says when it restarted",
        ),
    ),
    (
        "/host/runtime/kind",
        Use::Applied("the fake runtime's kind"),
    ),
    (
        "/host/runtime/reachable",
        Use::Applied("the fake runtime answers or not"),
    ),
    (
        "/host/runtime/reason",
        Use::Applied("why the fake runtime does not answer"),
    ),
    (
        "/journal/mode",
        Use::Applied("the binary's journal policies, always set"),
    ),
    (
        "/journal/writable",
        Use::Applied("the journal's storage fails writes"),
    ),
    ("/journal/reason", Use::Applied("the storage's error")),
    (
        "/repositories",
        Use::Applied("the configuration's repositories"),
    ),
    ("/repositories[]/note", Use::Note),
    (
        "/repositories[]/checkpointSteps",
        Use::Applied("the repository's configured checkpoint steps"),
    ),
    (
        "/images",
        Use::Applied("the configuration's images, pinned by digest"),
    ),
    ("/sizes", Use::Applied("the configuration's sizes")),
    (
        "/policies",
        Use::Applied("the configuration's network policies"),
    ),
    ("/capacity/machines/max", Use::Applied("capacity.machines")),
    ("/capacity/diskGb", Use::Applied("capacity.disk_gb")),
    (
        "/capacity/usedGb",
        Use::Applied("what the fake runtime's data disk holds"),
    ),
    ("/minFreeDiskGb", Use::Applied("capacity.min_free_disk_gb")),
    ("/retention", Use::Applied("the configuration's retention")),
    (
        "/ttlMinutes",
        Use::Applied("the configuration's ttl_minutes"),
    ),
    ("/outputs", Use::Applied("outputs.max_bytes")),
    (
        "/checkpoints",
        Use::Applied("the configuration's checkpoints"),
    ),
    (
        "/steps/maxTimeoutSeconds",
        Use::Applied("steps.max_timeout_seconds"),
    ),
    ("/secretPatterns", Use::Applied("secret_patterns")),
    ("/branches", Use::Applied("the fake source's branches")),
    // Each head's commit id is a commit the fake source holds, and the fake runtime plays its
    // steps by label for a run that checks it out.
    ("/heads/*/note", Use::Note),
    (
        "/heads/*/steps",
        Use::Applied("how the fake runtime plays each step, by label"),
    ),
    (
        "/heads/*/steps/connections",
        Use::Applied("what the step tries to reach through the host's proxy"),
    ),
    (
        "/heads/*/steps/exceeds",
        Use::Applied("a step killed at the memory limit, or one that writes past the disk"),
    ),
    (
        "/heads/*/files",
        Use::Applied("the files the head's checkout holds, by size"),
    ),
    ("/machines[]/id", Use::Applied("a machine's record")),
    ("/machines[]/repository", Use::Applied("a machine's record")),
    ("/machines[]/for", Use::Applied("a machine's record")),
    ("/machines[]/size", Use::Applied("a machine's record")),
    ("/machines[]/state", Use::Applied("a machine's record")),
    (
        "/machines[]/destroyedBy",
        Use::Applied("a machine's record"),
    ),
    ("/machines[]/reason", Use::Applied("a machine's record")),
    ("/machines[]/note", Use::Note),
    (
        "/machines[]/lastRun",
        Use::Applied("the machine's recorded last run"),
    ),
    (
        "/machines[]/runsTotal",
        Use::Applied("verified against the machine's seeded runs"),
    ),
    (
        "/machines[]/runtime/present",
        Use::Applied("whether the fake runtime holds its container and volumes"),
    ),
    (
        "/machines[]/runtime/exits",
        Use::Applied("the exit codes the fake runtime kept of the machine's run in flight"),
    ),
    ("/machines[]/runs[]/id", Use::Applied("a run's record")),
    ("/machines[]/runs[]/head", Use::Applied("a run's record")),
    ("/machines[]/runs[]/base", Use::Applied("a run's record")),
    ("/machines[]/runs[]/state", Use::Applied("a run's record")),
    (
        "/machines[]/runs[]/stateBeforeRestart",
        Use::Applied("a run's record, still running"),
    ),
    ("/machines[]/runs[]/fault", Use::Applied("a run's record")),
    ("/machines[]/runs[]/failed", Use::Applied("a run's record")),
    ("/machines[]/runs[]/steps", Use::Applied("a run's record")),
    ("/machines[]/runs[]/note", Use::Note),
    (
        "/checkpointList[]/id",
        Use::Applied("a checkpoint's record and its runtime volumes"),
    ),
    (
        "/checkpointList[]/repository",
        Use::Applied("a checkpoint's record"),
    ),
    (
        "/checkpointList[]/head",
        Use::Applied("a checkpoint's record"),
    ),
    (
        "/checkpointList[]/digest",
        Use::Applied("a checkpoint's record"),
    ),
    (
        "/checkpointList[]/image",
        Use::Applied("a checkpoint's record"),
    ),
    ("/checkpointList[]/current", Use::Note),
    ("/checkpointList[]/stale", Use::Note),
    (
        "/runtime/unlisted",
        Use::Applied("labelled objects the fake runtime holds and no record names"),
    ),
    ("/runtime/note", Use::Note),
    ("/records/note", Use::Note),
    (
        "/records/expired/runs",
        Use::Applied("runs' records past recordsDays on the fixture's destroyed machine"),
    ),
    (
        "/records/expired/logs",
        Use::Applied("as many of those runs with a log on the host's disk"),
    ),
    // What the logs hold: the harness writes small ones, so the prune's `freedGb` is the
    // leftovers' and theirs.
    ("/records/expired/logsGb", Use::Note),
];

/// Every leaf of `value` as a path of keys: a scalar, or a list of scalars.
pub(crate) fn leaves(value: &Value, path: &str, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                leaves(child, &format!("{path}/{key}"), out);
            }
        }
        Value::Array(items) if items.iter().any(Value::is_object) => {
            for item in items {
                leaves(item, &format!("{path}[]"), out);
            }
        }
        _ => out.push(path.to_owned()),
    }
}

/// A path's keys; a list's `[]` is dropped, so `/heads/*/steps` covers `/heads/x/steps[]/code`.
fn segments(path: &str) -> Vec<&str> {
    path.split('/')
        .filter(|part| !part.is_empty())
        .map(|part| part.trim_end_matches("[]"))
        .collect()
}

/// The use of the part at `path`: the longest entry of [`PARTS`] that is a prefix of it.
pub(crate) fn part_of(path: &str) -> Option<(&'static str, Use)> {
    let path = segments(path);
    PARTS
        .iter()
        .copied()
        .filter(|(entry, _)| {
            let entry = segments(entry);
            entry.len() <= path.len()
                && entry
                    .iter()
                    .zip(&path)
                    .all(|(want, have)| *want == "*" || want == have)
        })
        .max_by_key(|(entry, _)| segments(entry).len())
}

/// A JSON value as a TOML value, inline: the configuration goes into `umbel.toml` as one
/// inline table. JSON's string escapes are TOML's basic-string escapes.
fn toml(value: &Value) -> String {
    match value {
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number.to_string(),
        Value::String(_) => value.to_string(),
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(toml).collect::<Vec<_>>().join(", ")
        ),
        Value::Object(map) => format!(
            "{{ {} }}",
            map.iter()
                .map(|(key, value)| format!("{} = {}", Value::from(key.as_str()), toml(value)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Value::Null => panic!("TOML has no null"),
    }
}

fn named(fixture: &Value, key: &str, entry: impl Fn(&Value) -> Value) -> Value {
    let mut out = Map::new();
    for item in fixture[key].as_array().into_iter().flatten() {
        let name = item["name"].as_str().unwrap().to_owned();
        out.insert(name, entry(item));
    }
    Value::Object(out)
}

/// The operator's configuration (`[plugins.loamos.config]`) the fixture describes.
pub(crate) fn config(fixture: &Value) -> Value {
    let mut capacity = json!({ "machines": fixture["capacity"]["machines"]["max"] });
    if let Some(disk) = fixture["capacity"].get("diskGb") {
        capacity["disk_gb"] = disk.clone();
    }
    if let Some(free) = fixture.get("minFreeDiskGb") {
        capacity["min_free_disk_gb"] = free.clone();
    }
    let mut config = json!({
        "runtime": { "kind": fixture["host"]["runtime"]["kind"].as_str().unwrap_or("docker") },
        "images": named(fixture, "images", |image| json!({
            "reference": format!("{}@{}", image["name"].as_str().unwrap(), image["digest"].as_str().unwrap()),
            "toolchain": image["toolchain"],
        })),
        "sizes": named(fixture, "sizes", |size| json!({
            "cpus": size["cpus"],
            "memory_gb": size["memoryGb"],
            "disk_gb": size["diskGb"],
        })),
        "policies": named(fixture, "policies", |policy| json!({ "hosts": policy["hosts"] })),
        "repositories": named(fixture, "repositories", |repository| {
            let mut entry = json!({
                "source": format!("fixture:{}", repository["name"].as_str().unwrap()),
                "base": repository["base"],
                "image": repository["image"],
                "size": repository.get("size").unwrap_or_else(|| panic!("a fixture repository names no size: {repository}")),
            });
            if let Some(steps) = repository.get("checkpointSteps").and_then(Value::as_array) {
                let converted: Vec<Value> = steps
                    .iter()
                    .map(|step| {
                        let mut out = json!({
                            "label": step["label"],
                            "args": step["args"],
                            "network": step["network"],
                        });
                        if let Some(timeout) = step.get("timeoutSeconds") {
                            out["timeout_seconds"] = timeout.clone();
                        }
                        if let Some(env) = step.get("env") {
                            out["env"] = env.clone();
                        }
                        if let Some(pass_line) = step.get("passLine") {
                            out["pass_line"] = pass_line.clone();
                        }
                        out
                    })
                    .collect();
                entry["checkpoint_steps"] = Value::Array(converted);
            }
            entry
        }),
        "capacity": capacity,
        "ttl_minutes": {
            "default": fixture["ttlMinutes"]["default"],
            "max": fixture["ttlMinutes"]["max"],
        },
        "retention": {
            "records_days": fixture["retention"]["recordsDays"],
            "logs_days": fixture["retention"]["logsDays"],
        },
    });
    if let Some(max) = fixture["steps"].get("maxTimeoutSeconds") {
        config["steps"] = json!({ "max_timeout_seconds": max });
    }
    if let Some(max) = fixture["outputs"].get("maxBytes") {
        config["outputs"] = json!({ "max_bytes": max });
    }
    if let Some(checkpoints) = fixture.get("checkpoints").and_then(Value::as_object) {
        let mut out = Map::new();
        if let Some(keep) = checkpoints.get("keep") {
            out.insert("keep".to_owned(), keep.clone());
        }
        if let Some(path) = checkpoints.get("path") {
            out.insert("path".to_owned(), path.clone());
        }
        if !out.is_empty() {
            config["checkpoints"] = Value::Object(out);
        }
    }
    if let Some(patterns) = fixture.get("secretPatterns") {
        config["secret_patterns"] = patterns.clone();
    }
    config
}

/// The workspace's `umbel.toml` for the fixture: one space and the plugin with its
/// configuration.
pub(crate) fn umbel_toml(fixture: &Value) -> String {
    let mut toml = umbel_toml_of(&config(fixture));
    // Umbel's own tables, such as `[limits]`, when a test's fixture gives them.
    if let Some(umbel) = fixture["umbel"].as_str() {
        toml.push('\n');
        toml.push_str(umbel);
    }
    toml
}

/// The workspace's `umbel.toml` for the plugin's configuration `config`.
pub(crate) fn umbel_toml_of(config: &Value) -> String {
    format!(
        "config_version = 10\ndefault_space = \"main\"\n\n[spaces.main]\n\n[plugins]\nenabled = [\"loamos\"]\n\n[plugins.loamos]\nsource = \"compiled:loamos\"\nconfig = {}\n",
        toml(config)
    )
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn parse<T: serde::de::DeserializeOwned>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap_or_else(|error| panic!("{value}: {error}"))
}

fn run_record(machine: &str, run: &Value) -> RunRecord {
    let state = match (run.get("state"), run.get("stateBeforeRestart")) {
        (Some(state), _) | (None, Some(state)) => parse::<RunState>(state),
        (None, None) => panic!("a fixture run has no state: {run}"),
    };
    let steps = run["steps"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|step| StepRecord {
            label: text(&step["label"]).unwrap(),
            args: parse(&step["args"]),
            env: step
                .get("env")
                .filter(|v| !v.is_null())
                .map(parse::<BTreeMap<String, String>>),
            timeout_seconds: step["timeoutSeconds"].as_u64(),
            pass_line: step["passLine"].as_str().map(str::to_owned),
            network: text(&step["network"]).unwrap(),
            code: step["code"]
                .as_i64()
                .map(|code| i32::try_from(code).unwrap()),
            timed_out: None,
            duration_ms: None,
            log_start: None,
            log_end: None,
            host_env: None,
            connections: None,
        })
        .collect();
    RunRecord {
        v: RECORD_VERSION,
        id: text(&run["id"]).unwrap(),
        machine: machine.to_owned(),
        head: text(&run["head"]).unwrap(),
        base: text(&run["base"]),
        tree: None,
        state,
        fault: text(&run["fault"]),
        failed: text(&run["failed"]),
        limit: None,
        usage: None,
        reason: None,
        recovered: None,
        steps,
        branch: None,
        size: None,
        image: None,
        outputs: Vec::new(),
        log: None,
        started_at: None,
        ended_at: None,
        // A test's own fixture may name the call that made it; the scenarios' do not.
        dispatch_id: text(&run["dispatchId"]),
        log_expired: None,
        stop_unconfirmed: None,
        stop: None,
        base_branch_head: text(&run["baseBranchHead"]),
        from: run.get("from").map(parse::<FromRecord>),
    }
}

/// The requests a fixture step's `connections` say it made: one `CONNECT` to `allowed_host` for
/// each it was allowed (a host the fixture's policies allow, so the count holds only under one
/// that does), then each refused host and port as many times as it was refused.
fn requests(connections: &Value, allowed_host: Option<&str>) -> Vec<String> {
    let allowed = connections["allowed"].as_u64().unwrap_or(0);
    let mut requests = Vec::new();
    if allowed > 0 {
        let host =
            allowed_host.expect("a fixture step allowed connections, and no policy allows a host");
        for _ in 0..allowed {
            requests.push(network::connect(host, 443));
        }
    }
    for refused in connections["refused"].as_array().into_iter().flatten() {
        let host = refused["host"].as_str().unwrap();
        let port = u16::try_from(refused["port"].as_u64().unwrap()).unwrap();
        for _ in 0..refused["count"].as_u64().unwrap_or(1) {
            requests.push(network::connect(host, port));
        }
    }
    requests
}

/// How the fake runtime plays a fixture head's steps, by label.
fn head_steps(head: &Value, allowed_host: Option<&str>) -> BTreeMap<String, StepScript> {
    head["steps"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|step| {
            let script = StepScript {
                code: step["code"]
                    .as_i64()
                    .map(|code| i32::try_from(code).unwrap()),
                duration_ms: step["durationMs"].as_u64().unwrap_or(0),
                log: step["log"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|line| line.as_str().unwrap().to_owned())
                    .collect(),
                hangs: step["hangs"] == json!(true),
                memory_bytes: None,
                cache_bytes: None,
                plants: false,
                oom: step["exceeds"] == json!("memory"),
                // A terabyte, past any size's disk: the host must stop it.
                writes: (step["exceeds"] == json!("disk")).then_some(1_000_000_000_000),
                until_stopped: step["exceeds"] == json!("disk"),
                requests: requests(&step["connections"], allowed_host),
                ends_relay: false,
                starts_late_ms: 0,
                leaves_process: false,
                stall_relay: None,
                timeout_stop_error: None,
            };
            (text(&step["label"]).unwrap(), script)
        })
        .collect()
}

/// The fixture's `records.expired`: runs that ended ten days past `retention.recordsDays` before
/// `now`, on the fixture's destroyed machine, and a log on the host's disk for as many as it
/// says, where the host keeps them (`state/loamos/logs`).
fn seed_expired(
    fixture: &Value,
    records: &MemoryRecords,
    root: &std::path::Path,
    now: Option<afd::ClockInstant>,
) {
    let expired = &fixture["records"]["expired"];
    let runs = expired["runs"].as_u64().unwrap_or(0);
    if runs == 0 {
        return;
    }
    let logs = expired["logs"].as_u64().unwrap_or(0);
    let machine = records
        .machines()
        .unwrap()
        .into_iter()
        .find(|machine| machine.state == MachineState::Destroyed)
        .expect("a fixture's expired runs need a destroyed machine to have run on");
    let days = fixture["retention"]["recordsDays"].as_i64().unwrap() + 10;
    let ended = now
        .expect("a fixture with expired runs sets now")
        .as_millis()
        - days * 86_400_000;
    let head = fixture["branches"]["main"].as_str().unwrap();
    let log_dir = root.join("state").join("loamos").join("logs");
    std::fs::create_dir_all(&log_dir).unwrap();
    for n in 1..=runs {
        let id = format!("r-old-{n:02}");
        let run = run_record(
            &machine.id,
            &json!({ "id": id, "head": head, "base": head, "state": "passed" }),
        );
        let mut run = run;
        run.started_at = Some(instant_text(ended));
        run.ended_at = Some(instant_text(ended));
        if n <= logs {
            let log = log_dir.join(format!("{id}.log"));
            std::fs::write(&log, format!("the log of an old run, {id}\n")).unwrap();
            run.log = Some(log.to_string_lossy().into_owned());
        }
        records.put_run(&run).unwrap();
    }
}

/// A fresh host seeded from a fixture, with handles on its fakes.
pub(crate) struct Seeded {
    /// The host, built as the binary builds it, with its supervisor running beside it as
    /// `main` runs it.
    pub(crate) host: Arc<umbel::Host>,
    /// The workspace's root.
    pub(crate) root: PathBuf,
    /// The fake runtime under it.
    pub(crate) runtime: Arc<FakeRuntime>,
    /// The fake git source.
    pub(crate) source: Arc<FakeSource>,
    /// The records.
    pub(crate) records: Arc<MemoryRecords>,
    /// The storage under the journal policies.
    pub(crate) storage: FlakyStorage,
    /// What the host's proxy reaches an allowed host through.
    pub(crate) dialer: Arc<FakeDialer>,
    /// The host's clock, stopped at the fixture's `now`, which a test may move.
    pub(crate) clock: Option<afd::ManualClock>,
    /// What the plugin shares with the supervisor.
    pub(crate) supervision: Arc<loam_os_host::supervisor::Supervision>,
    _dir: tempfile::TempDir,
}

impl Seeded {
    /// Once the supervisor has looked, at its start, for a rebuild from the fixture's records and
    /// the runtime, and tried it once when one was due: a host's first calls after a restart.
    pub(crate) async fn started(&self) {
        let until = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while !self.supervision.start_tried() {
            assert!(
                std::time::Instant::now() < until,
                "the supervisor did not look for a rebuild at its start"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }
}

/// How often the supervisor measures a running step's machine in a seeded host.
pub(crate) const MEASURE_EVERY: std::time::Duration = std::time::Duration::from_millis(50);

/// How often the supervisor of a seeded host tends a rebuild that waits for the runtime.
pub(crate) const RECOVER_EVERY: std::time::Duration = std::time::Duration::from_millis(50);

/// The version the fake runtime answers with.
pub(crate) const RUNTIME_VERSION: &str = "29.9.3";

/// The workspace id a seeded host labels what it makes with.
pub(crate) const HOST_ID: &str = "h-0000000000000001";

/// A fresh host from `fixture` (already merged over its base).
pub(crate) fn seed(fixture: &Value) -> Seeded {
    seed_with(fixture, |plugin| plugin)
}

/// [`seed`], with the plugin changed by `adjust` before the host is built.
pub(crate) fn seed_with(fixture: &Value, adjust: impl FnOnce(LoamOs) -> LoamOs) -> Seeded {
    seed_over(fixture, FlakyStorage::default(), adjust)
}

/// [`seed_with`], over the journal's storage `storage`: what an earlier host left in its
/// write-ahead file, for a host that starts over it.
pub(crate) fn seed_over(
    fixture: &Value,
    storage: FlakyStorage,
    adjust: impl FnOnce(LoamOs) -> LoamOs,
) -> Seeded {
    seed_from(fixture, storage, adjust, MemoryRecords::default(), |_| {})
}

/// A new host over what an earlier one left: its `records` (a copy, so the earlier host's
/// supervisor writes nothing into them), and a runtime that `prepare` gives what it still holds,
/// all before the new host's supervisor starts. What a restart of the host's process is.
pub(crate) fn seed_restarted(
    fixture: &Value,
    records: MemoryRecords,
    prepare: impl FnOnce(&FakeRuntime),
) -> Seeded {
    seed_from(
        fixture,
        FlakyStorage::default(),
        |plugin| plugin,
        records,
        prepare,
    )
}

fn seed_from(
    fixture: &Value,
    storage: FlakyStorage,
    adjust: impl FnOnce(LoamOs) -> LoamOs,
    records: MemoryRecords,
    prepare: impl FnOnce(&FakeRuntime),
) -> Seeded {
    let runtime_part = &fixture["host"]["runtime"];
    let kind = runtime_part["kind"].as_str().unwrap_or("docker");
    let runtime = Arc::new(if runtime_part["reachable"] == json!(false) {
        FakeRuntime::unreachable(
            kind,
            runtime_part["reason"].as_str().unwrap_or("unreachable"),
        )
    } else {
        FakeRuntime::reachable(kind, RUNTIME_VERSION)
    });
    // A test's own fixture may have the runtime fail every stop from outside; the scenarios' do
    // not.
    runtime.fail_stops(runtime_part["stopError"].as_str());
    runtime.fail_removals(runtime_part["removalError"].as_str());
    if runtime_part["awayAtTheNextStop"] == json!(true) {
        runtime.go_away_at_the_next_stop();
    }
    if let Some(count) = runtime_part["droppedStops"].as_u64() {
        runtime.drop_the_next_stops(usize::try_from(count).unwrap());
    }

    if fixture["journal"]["writable"] == json!(false) {
        storage.set_down(Some(
            fixture["journal"]["reason"]
                .as_str()
                .unwrap_or("the journal cannot be written"),
        ));
    }

    let allowed_host = fixture["policies"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|policy| policy["hosts"].get(0).and_then(Value::as_str));
    for (head, played) in fixture["heads"].as_object().into_iter().flatten() {
        let files = played["files"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(path, bytes)| (path.clone(), bytes.as_u64().unwrap()))
            .collect();
        runtime.head(head, head_steps(played, allowed_host), files);
    }
    // The clock cannot move between a scenario's steps, so a run's steps wait until its caller
    // waits for it (the harness releases them at `run-wait`).
    runtime.hold_steps();

    let source = Arc::new(FakeSource::default());
    for repository in fixture["repositories"].as_array().into_iter().flatten() {
        let name = repository["name"].as_str().unwrap();
        for (branch, commit) in fixture["branches"].as_object().into_iter().flatten() {
            source.branch(name, branch, commit.as_str().unwrap());
        }
        for commit in fixture["heads"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(id, _)| id)
        {
            source.commit(name, commit);
        }
    }

    let images: BTreeMap<&str, &str> = fixture["images"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|image| {
            (
                image["name"].as_str().unwrap(),
                image["digest"].as_str().unwrap(),
            )
        })
        .collect();
    let repositories: BTreeMap<&str, &Value> = fixture["repositories"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|repository| (repository["name"].as_str().unwrap(), repository))
        .collect();

    let now = fixture["now"]
        .as_str()
        .map(|now| afd::ClockInstant::parse(now).unwrap_or_else(|error| panic!("now: {error}")));
    let records = Arc::new(records);
    for machine in fixture["machines"].as_array().into_iter().flatten() {
        let id = text(&machine["id"]).unwrap();
        let repository = text(&machine["repository"]).unwrap();
        let repo_entry = repositories.get(repository.as_str()).copied();
        let mut runs: Vec<RunRecord> = machine["runs"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|run| run_record(&id, run))
            .collect();
        let mut last_run_id: Option<String> = None;
        if let Some(last_run) = machine.get("lastRun").filter(|v| v.is_object()) {
            let mut expanded = last_run.clone();
            if expanded.get("steps").and_then(Value::as_str) == Some("checkpointSteps") {
                let state = parse::<RunState>(&expanded["state"]);
                let configured = repo_entry
                    .and_then(|repo| repo.get("checkpointSteps"))
                    .and_then(Value::as_array)
                    .expect(
                        "lastRun.steps=\"checkpointSteps\" requires repository.checkpointSteps",
                    );
                let last_index = configured.len().saturating_sub(1);
                let steps: Vec<Value> = configured
                    .iter()
                    .enumerate()
                    .map(|(index, step)| {
                        let mut item = step.clone();
                        let code = match state {
                            RunState::Passed => Some(0),
                            RunState::Failed if index < last_index => Some(0),
                            RunState::Failed => Some(1),
                            _ => None,
                        };
                        if let Some(code) = code {
                            item["code"] = json!(code);
                        }
                        item
                    })
                    .collect();
                expanded["steps"] = Value::Array(steps);
            }
            if let Some(base_branch) = repo_entry.and_then(|repo| repo["base"].as_str())
                && let Some(base_commit) = fixture["branches"][base_branch].as_str()
            {
                if expanded.get("base").is_none() {
                    expanded["base"] = json!(base_commit);
                }
                if expanded.get("baseBranchHead").is_none() {
                    expanded["baseBranchHead"] = json!(base_commit);
                }
            }
            let record = run_record(&id, &expanded);
            last_run_id = Some(record.id.clone());
            runs.push(record);
        }
        if let Some(total) = machine["runsTotal"].as_u64() {
            assert_eq!(
                runs.len(),
                usize::try_from(total).unwrap(),
                "machine {id}: runsTotal does not match seeded runs"
            );
        }
        let state = match machine.get("state") {
            Some(state) => parse::<MachineState>(state),
            None if runs.iter().any(|run| run.state == RunState::Running) => MachineState::Busy,
            None => MachineState::Ready,
        };
        let image = repo_entry
            .and_then(|found| found["image"].as_str())
            .and_then(|name| {
                images.get(name).map(|digest| ImageRecord {
                    name: name.to_owned(),
                    digest: (*digest).to_owned(),
                })
            });
        let active = state.is_active();
        let present = machine["runtime"]["present"] != json!(false);
        let container = active.then(|| container_name(&id));
        // Every machine now gets private `work`, `build` and `downloads` volumes (M2 step 4); a
        // test fixture may set `sharedDownloads: true` to seed a legacy pre-step-4 machine.
        let shared_downloads = machine["sharedDownloads"] == json!(true);
        let volumes: BTreeMap<String, String> = if active {
            if shared_downloads {
                MOUNTS
                    .iter()
                    .map(|mount| {
                        let name = if *mount == SHARED_MOUNT {
                            cache_volume_name(&repository, HOST_ID)
                        } else {
                            volume_name(&id, mount)
                        };
                        ((*mount).to_owned(), name)
                    })
                    .collect()
            } else {
                machine_volumes(&id, &repository, HOST_ID)
            }
        } else {
            BTreeMap::new()
        };
        if active && present {
            if let Some(name) = &container {
                // A test's own fixture may say what the machine's container holds on disk and
                // how many of its processes were killed at its memory limit; the scenarios' do not.
                runtime.hold_container(
                    name,
                    &id,
                    machine["runtime"]["diskBytes"].as_u64().unwrap_or(0),
                );
                if let Some(kills) = machine["runtime"]["oomKills"].as_u64() {
                    runtime.set_oom_kills(name, kills);
                }
                // What the runtime kept of its run in flight across the restart.
                if let Some(exits) = machine["runtime"]["exits"].as_object() {
                    let exits: BTreeMap<String, i32> = exits
                        .iter()
                        .map(|(label, code)| {
                            (
                                label.clone(),
                                i32::try_from(code.as_i64().unwrap()).unwrap(),
                            )
                        })
                        .collect();
                    for run in runs.iter().filter(|run| run.state == RunState::Running) {
                        runtime.keep_exits(name, &run.id, exits.clone());
                    }
                }
                // A step of its run in flight that still runs (#4464): its label, how long it has
                // run, the port it was told, and the code it ends with once followed.
                if let Some(running) = machine["runtime"]["running"].as_object() {
                    for run in runs.iter().filter(|run| run.state == RunState::Running) {
                        runtime.keep_running(
                            name,
                            &run.id,
                            running["label"].as_str().unwrap(),
                            RunningStep {
                                elapsed: std::time::Duration::from_millis(
                                    running["elapsedMs"].as_u64().unwrap_or(0),
                                ),
                                proxy_port: running["proxyPort"]
                                    .as_u64()
                                    .map(|port| u16::try_from(port).unwrap()),
                            },
                            running["code"]
                                .as_i64()
                                .map(|code| i32::try_from(code).unwrap()),
                        );
                    }
                }
            }
            for (mount, name) in &volumes {
                let label = if mount == SHARED_MOUNT && shared_downloads {
                    CACHE_LABEL
                } else {
                    id.as_str()
                };
                runtime.hold_volume(name, label, 0);
            }
        }
        records
            .put_machine(&MachineRecord {
                v: RECORD_VERSION,
                id: id.clone(),
                repository,
                branch: text(&machine["for"]).unwrap(),
                size: text(&machine["size"]),
                limits: None,
                image: if active { image } else { None },
                state,
                created_at: None,
                expires_at: None,
                destroyed_at: None,
                destroyed_by: machine.get("destroyedBy").map(parse::<ActorRecord>),
                reason: text(&machine["reason"]),
                container,
                volumes,
                // A test's own fixture may name the call that made it; the scenarios' do not.
                dispatch_id: text(&machine["dispatchId"]),
                stop_pending: false,
                last_run: last_run_id,
                settling: None,
                from: machine.get("from").map(parse::<FromRecord>),
                baseline_bytes: BTreeMap::new(),
                checkpointing: text(&machine["checkpointing"]),
            })
            .unwrap();
        for run in runs {
            records.put_run(&run).unwrap();
        }
    }

    for (index, cp) in fixture["checkpointList"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let id = text(&cp["id"]).unwrap();
        let head = text(&cp["head"]).unwrap();
        let volumes = checkpoint_volumes(&id);
        for vol in volumes.values() {
            runtime.hold_volume(vol, &id, 0);
        }
        let created_at = text(&cp["createdAt"]).or_else(|| {
            now.map(|instant| {
                instant_text(instant.as_millis() - i64::try_from(index + 1).unwrap() * 3_600_000)
            })
        });
        let size_bytes = cp["sizeGb"].as_f64().map(|gb| {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let bytes = (gb * 1e9) as u64;
            bytes
        });
        records
            .put_checkpoint(&CheckpointRecord {
                v: RECORD_VERSION,
                id,
                repository: text(&cp["repository"]).unwrap(),
                base: text(&cp["base"]).unwrap_or_else(|| head.clone()),
                head,
                image: ImageRecord {
                    name: text(&cp["image"]["name"]).unwrap(),
                    digest: text(&cp["image"]["digest"]).unwrap(),
                },
                digest: text(&cp["digest"]),
                size_bytes: size_bytes.or(Some(0)),
                mount_bytes: BTreeMap::new(),
                volumes,
                machine: text(&cp["machine"]),
                run: text(&cp["run"]),
                dispatch_id: text(&cp["dispatchId"]),
                created_at,
                state: CheckpointState::Ready,
            })
            .unwrap();
    }

    for object in fixture["runtime"]["unlisted"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let name = object["name"].as_str().unwrap();
        let gb = object["sizeGb"].as_f64().unwrap_or(0.0);
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let bytes = (gb * 1e9) as u64;
        match object["kind"].as_str().unwrap() {
            "container" => runtime.hold_container(name, "unknown", bytes),
            "volume" => runtime.hold_volume(name, "unknown", bytes),
            other => panic!("an unlisted object of kind {other}"),
        }
        // A test's own fixture may say which `machine-create` call made it; the scenarios' do not.
        if let Some(dispatch) = object["madeBy"].as_str() {
            runtime.label_made_by(name, dispatch);
        }
        // And which workspace's it is: the tests' own unless it says, `null` for the host's label
        // alone, from before the id.
        if let Some(owner) = object.get("owner") {
            runtime.label_owner(name, owner.as_str());
        }
    }

    // The data disk is the operator's figure, and holds what the fixture says it does.
    let gb = |value: &Value| {
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        value.as_f64().map(|gb| (gb * 1e9) as u64)
    };
    runtime.set_disk(
        gb(&fixture["capacity"]["diskGb"]),
        gb(&fixture["capacity"]["usedGb"]),
    );

    prepare(&runtime);
    let (dir, root) = super::workspace(&umbel_toml(fixture));
    seed_expired(fixture, &records, &root, now);
    // The host's own proxy, which reaches only the test's listener.
    let dialer = FakeDialer::new();
    let proxy = Arc::new(loam_os_host::network::Proxy::new(dialer.clone()));
    let (supervision, supervisor) =
        loam_os_host::supervisor::supervision_with(MEASURE_EVERY, proxy);
    supervision.set_recover_every(RECOVER_EVERY);
    let plugin = adjust(
        LoamOs::default()
            .with_runtime(runtime.clone())
            .with_source(source.clone())
            .with_records(records.clone())
            .with_supervision(Arc::clone(&supervision))
            .with_host_id(HOST_ID),
    );
    let clock = now.map(afd::fixed_clock);
    let host = Arc::new(super::host_on(
        &root,
        plugin,
        Some(storage.clone()),
        clock.clone(),
    ));
    // The host starts over the fixture's records, as a host that restarted does; the harness
    // waits for its rebuild ([`Seeded::started`]).
    super::supervise(&host, supervisor);
    Seeded {
        host,
        root,
        runtime,
        source,
        records,
        storage,
        dialer,
        clock,
        supervision,
        _dir: dir,
    }
}
