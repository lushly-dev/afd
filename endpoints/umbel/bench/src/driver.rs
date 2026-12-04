//! The driver: a throwaway Umbel instance per question, reached only through its served commands.
//!
//! It runs a built `umbel-first-party` (the `--umbel` path) as a child process:
//!
//! 1. `init` in a fresh temporary directory the driver makes itself, then enables `memory`
//!    ([`enable_memory`]) or `ideas` ([`enable_ideas`]) in that workspace's `umbel.toml`;
//! 2. `serve --stdio` on that workspace, spoken to as MCP 2026-07-28, one JSON-RPC line each way;
//! 3. before the first write, `memory-status` ([`check_empty`]) or `ideas-find`'s totals
//!    ([`check_no_ideas`]), refusing a store that holds anything.
//!
//! Every child runs with `UMBEL_WORKSPACE` and every other inherited `UMBEL_*` variable removed
//! ([`child_command`]), so nothing in the caller's environment can point it at a real workspace.
//! The benchmark takes no flag that names a workspace. It links no Umbel crate.

use std::ffi::OsString;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::Duration;

use serde_json::{Value, json};

use crate::BenchError;
use crate::longmemeval::Question;
use crate::mapping::{
    self, PART_BYTES, RECALL_BUDGET_BYTES, RecordSessions, SessionRef, capture_calls,
};
use crate::models::CheckedModel;
use crate::score::{HostCounts, first_evidence_rank, has_warning};

/// How long one call may take before the driver gives up on the instance.
const CALL_TIMEOUT: Duration = Duration::from_secs(120);
/// The MCP protocol version every request names.
const PROTOCOL: &str = "2026-07-28";

/// A command for `binary` with the environment the caller passed, less every variable whose name
/// starts with `UMBEL_` in any case (Windows reads names without regard to case). `vars` is the
/// caller's environment, `std::env::vars_os()` in a run.
pub fn child_command(
    binary: &Path,
    vars: impl IntoIterator<Item = (OsString, OsString)>,
) -> Command {
    let mut command = Command::new(binary);
    command.env_clear();
    for (name, value) in vars {
        let name_text = name.to_string_lossy();
        let umbel = name_text
            .get(..6)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("UMBEL_"));
        if !umbel {
            command.env(name, value);
        }
    }
    command
}

/// `umbel.toml` as `init` wrote it, with the `memory` plugin enabled for the space `main` and its
/// `memory_write` grant allowed there. Refuses a file that already configures plugins, which a
/// fresh `init` never does.
pub fn enable_memory(config: &str) -> Result<String, BenchError> {
    enable(
        config,
        r#"enabled = ["memory"]

[memory]
source = "compiled:memory"

[memory.grants.memory_write]
allow = ["main"]
"#,
    )
}

/// `config` with `plugins` as its `[plugins]` table, refusing a file that already has one.
fn enable(config: &str, plugins: &str) -> Result<String, BenchError> {
    let mut table: toml::Table = toml::from_str(config).map_err(|error| {
        BenchError::new(
            "WORKSPACE_UNEXPECTED",
            format!("the new workspace's umbel.toml could not be read: {error}"),
            "Check that --umbel names a built umbel-first-party",
        )
    })?;
    if table.contains_key("plugins") {
        return Err(BenchError::new(
            "WORKSPACE_UNEXPECTED",
            "the new workspace's umbel.toml already configures plugins",
            "Check that --umbel names a built umbel-first-party, whose init enables no plugin",
        ));
    }
    let plugins: toml::Table = toml::from_str(plugins).map_err(|error| {
        BenchError::new("WORKSPACE_UNEXPECTED", error.to_string(), "Report this")
    })?;
    table.insert("plugins".to_owned(), toml::Value::Table(plugins));
    toml::to_string(&table)
        .map_err(|error| BenchError::new("WORKSPACE_UNEXPECTED", error.to_string(), "Report this"))
}

/// `umbel.toml` as `init` wrote it, with the `ideas` plugin enabled for the space `main` and its
/// `records_write` grant allowed there. Refuses a file that already configures plugins.
pub fn enable_ideas(config: &str) -> Result<String, BenchError> {
    enable(
        config,
        r#"enabled = ["ideas"]

[ideas]
source = "compiled:ideas"

[ideas.grants.records_write]
allow = ["main"]
"#,
    )
}

/// The plugin a run enables in its throwaway workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plugin {
    /// `memory`, for `memory-recall`.
    Memory,
    /// `ideas`, for `ideas-match`.
    Ideas,
}

/// Refuses an ideas store that is not empty, from two `ideas-find` results with `total`: the live
/// ideas and the declined ones.
pub fn check_no_ideas(live: &Value, declined: &Value) -> Result<(), BenchError> {
    let total = |result: &Value| result.pointer("/data/total").and_then(Value::as_u64);
    match (total(live), total(declined)) {
        (Some(0), Some(0)) => Ok(()),
        (Some(live), Some(declined)) => Err(BenchError::new(
            "STORE_NOT_EMPTY",
            format!(
                "the fresh workspace's ideas store is not empty: {live} live and {declined} \
                 declined ideas"
            ),
            "The benchmark writes only to a store it made empty; check that --umbel names a \
             built umbel-first-party and that nothing else writes to the temporary directory",
        )),
        _ => Err(BenchError::new(
            "STORE_NOT_EMPTY",
            "ideas-find did not report a total, so the store could not be seen empty",
            "Check that --umbel names a built umbel-first-party with the ideas plugin",
        )),
    }
}

/// Refuses a store that is not empty, from a `memory-status` result: one already provisioned, or
/// with any record it can read or not (`counts.total` and `counts.unreadable`). A record of
/// another principal is in neither count, which is why a provisioned store is refused whole.
pub fn check_empty(status: &Value) -> Result<(), BenchError> {
    let data = status.get("data").unwrap_or(&Value::Null);
    let count = |pointer: &str| data.pointer(pointer).and_then(Value::as_u64);
    match (
        data.get("provisioned").and_then(Value::as_bool),
        count("/counts/total"),
        count("/counts/unreadable"),
    ) {
        (Some(false), Some(0), Some(0)) => Ok(()),
        (Some(provisioned), Some(total), Some(unreadable)) => Err(BenchError::new(
            "STORE_NOT_EMPTY",
            format!(
                "the fresh workspace's memory store is not empty: provisioned {provisioned}, \
                 {total} readable and {unreadable} unreadable records"
            ),
            "The benchmark writes only to a store it made empty; check that --umbel names a \
             built umbel-first-party and that nothing else writes to the temporary directory",
        )),
        _ => Err(BenchError::new(
            "STORE_NOT_EMPTY",
            "memory-status did not report provisioned, total and unreadable, so the store could \
             not be seen empty",
            "Check that --umbel names a built umbel-first-party with the memory plugin",
        )),
    }
}

fn umbel_failed(what: &str, detail: impl std::fmt::Display) -> BenchError {
    BenchError::new(
        "UMBEL_FAILED",
        format!("{what}: {detail}"),
        "Check that --umbel names a built umbel-first-party, and run it by hand to see why",
    )
}

/// A running `serve --stdio`.
struct Server {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<String>,
    next_id: u64,
}

impl Server {
    fn start(binary: &Path, workspace: &Path) -> Result<Self, BenchError> {
        let mut child = child_command(binary, std::env::vars_os())
            .arg("--workspace")
            .arg(workspace)
            .args(["serve", "--stdio"])
            .current_dir(workspace)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| umbel_failed("the server did not start", error))?;
        let stdin = child.stdin.take();
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| umbel_failed("the server did not start", "no stdout"))?;
        let (sender, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if sender.send(line).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            child,
            stdin,
            lines,
            next_id: 1,
        })
    }

    /// Runs `command` through `afd-call` and returns its command result. A refused command is
    /// returned as its result, with `success: false`; a broken exchange is an error.
    fn call(
        &mut self,
        command: &str,
        input: &Value,
        budget: Option<u64>,
    ) -> Result<Value, BenchError> {
        let id = self.next_id;
        self.next_id += 1;
        let mut meta = json!({
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientCapabilities": {},
        });
        if let Some(bytes) = budget {
            meta["dev.afd/outputBudget"] = json!({ "maxBytes": bytes });
        }
        let request = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "name": "afd-call",
                "arguments": { "command": command, "input": input },
                "_meta": meta,
            },
        });
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| umbel_failed("the server's stdin is closed", command))?;
        writeln!(stdin, "{request}")
            .and_then(|()| stdin.flush())
            .map_err(|error| umbel_failed("the server stopped reading", error))?;
        loop {
            let line = self
                .lines
                .recv_timeout(CALL_TIMEOUT)
                .map_err(|error| match error {
                    RecvTimeoutError::Timeout => BenchError::new(
                        "UMBEL_TIMEOUT",
                        format!("{command} did not answer in {} s", CALL_TIMEOUT.as_secs()),
                        "Run the benchmark on a machine with less load, or the command by hand",
                    ),
                    RecvTimeoutError::Disconnected => umbel_failed("the server exited", command),
                })?;
            let Ok(response) = serde_json::from_str::<Value>(&line) else {
                return Err(umbel_failed(
                    "the server wrote a line that is not JSON",
                    command,
                ));
            };
            if response.get("id").and_then(Value::as_u64) != Some(id) {
                continue; // A notification, or a line for no request of ours.
            }
            if let Some(error) = response.get("error") {
                let code = error.get("code").cloned().unwrap_or(Value::Null);
                return Err(umbel_failed(
                    &format!("{command} failed at the protocol level"),
                    format!("JSON-RPC error {code}"),
                ));
            }
            return response
                .pointer("/result/structuredContent")
                .filter(|result| result.get("success").is_some())
                .cloned()
                .ok_or_else(|| {
                    umbel_failed("the server's answer holds no command result", command)
                });
        }
    }
}

impl Server {
    /// Closes the server's stdin and waits for it to end by itself, for at most ten seconds.
    fn finish(mut self) {
        drop(self.stdin.take());
        for _ in 0..100 {
            if !matches!(self.child.try_wait(), Ok(None)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        // Dropped here: a server still running is killed.
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The space `init` makes, and the only one a run uses.
pub const SPACE: &str = "main";

/// The principal whose records a run writes and reads: the person `init` has an agent on stdio
/// act for.
pub fn reader(config: &str) -> Result<String, BenchError> {
    toml::from_str::<toml::Table>(config)
        .ok()
        .as_ref()
        .and_then(|table| table.get("principal")?.get("on_behalf_of")?.as_str())
        .map(|id| format!("human:{id}"))
        .ok_or_else(|| {
            BenchError::new(
                "WORKSPACE_UNEXPECTED",
                "the new workspace's umbel.toml names no principal.on_behalf_of",
                "Check that --umbel names a built umbel-first-party",
            )
        })
}

/// A fresh workspace with one plugin enabled, its server running, and its store seen empty.
pub struct Instance {
    /// `None` only between [`Instance::stop`] and [`Instance::start`].
    server: Option<Server>,
    binary: PathBuf,
    workspace: PathBuf,
    reader: String,
    // Dropped after the server, so the directory goes once nothing has it open.
    _dir: tempfile::TempDir,
}

impl Instance {
    /// Makes the workspace with `plugin` enabled, starts its server and checks its store is
    /// empty.
    pub fn create(binary: &Path, plugin: Plugin) -> Result<Self, BenchError> {
        Self::create_with(binary, plugin, None)
    }

    /// [`Instance::create`], with `model` configured for the space's meaning. The model is loaded
    /// by every process of the instance, and serves nothing until a gate report passes.
    pub fn create_with(
        binary: &Path,
        plugin: Plugin,
        model: Option<&CheckedModel>,
    ) -> Result<Self, BenchError> {
        let dir = tempfile::Builder::new()
            .prefix("umbel-bench-")
            .tempdir()
            .map_err(|error| {
                BenchError::new(
                    "TEMP_UNWRITABLE",
                    format!("a temporary directory could not be made: {error}"),
                    "Check that the system's temporary directory is writable, or set TMPDIR",
                )
            })?;
        let workspace = dir.path().join("workspace");
        let output = child_command(binary, std::env::vars_os())
            .arg("init")
            .arg(&workspace)
            .current_dir(dir.path())
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map_err(|error| umbel_failed("init did not start", error))?;
        let result: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
        if !output.status.success() || result.get("success") != Some(&Value::Bool(true)) {
            return Err(umbel_failed(
                "init failed",
                result
                    .pointer("/error/code")
                    .and_then(Value::as_str)
                    .unwrap_or("no command result"),
            ));
        }
        let config_path = workspace.join("umbel.toml");
        let config = std::fs::read_to_string(&config_path)
            .map_err(|error| umbel_failed("init wrote no umbel.toml", error))?;
        let enabled = match plugin {
            Plugin::Memory => enable_memory(&config)?,
            Plugin::Ideas => enable_ideas(&config)?,
        };
        let configured = match model {
            None => enabled,
            Some(model) => {
                model
                    .install(&workspace)
                    .map_err(|error| umbel_failed("the model could not be copied", error))?;
                model.pin.configure(&enabled)?
            }
        };
        std::fs::write(&config_path, configured)
            .map_err(|error| umbel_failed("umbel.toml could not be written", error))?;
        let reader = reader(&config)?;
        let server = Some(Server::start(binary, &workspace)?);
        let mut instance = Self {
            server,
            binary: binary.to_owned(),
            workspace,
            reader,
            _dir: dir,
        };
        match plugin {
            Plugin::Memory => check_empty(&instance.data("memory-status", &json!({}), None)?)?,
            Plugin::Ideas => {
                let live = instance.data("ideas-find", &json!({ "limit": 1 }), None)?;
                let declined = instance.data(
                    "ideas-find",
                    &json!({ "limit": 1, "state": "declined" }),
                    None,
                )?;
                check_no_ideas(&live, &declined)?;
            }
        }
        Ok(instance)
    }

    /// Runs `command` and returns its result, `success: false` included; a broken exchange is
    /// an error.
    pub fn call(
        &mut self,
        command: &str,
        input: &Value,
        budget: Option<u64>,
    ) -> Result<Value, BenchError> {
        self.server
            .as_mut()
            .ok_or_else(|| umbel_failed("the server is stopped", command))?
            .call(command, input, budget)
    }

    /// Runs `command` and returns its result, or an error naming its code.
    pub fn data(
        &mut self,
        command: &str,
        input: &Value,
        budget: Option<u64>,
    ) -> Result<Value, BenchError> {
        let result = self.call(command, input, budget)?;
        if result.get("success") != Some(&Value::Bool(true)) {
            return Err(command_failed(command, &result));
        }
        Ok(result)
    }
}

impl Instance {
    /// The principal whose records the run writes and reads.
    pub fn reader(&self) -> &str {
        &self.reader
    }

    /// Ends the server, so a command line can have the workspace to itself and the next
    /// [`Instance::start`] reads a gate report afresh.
    pub fn stop(&mut self) {
        if let Some(server) = self.server.take() {
            server.finish();
        }
    }

    /// Starts the server again on the same workspace.
    pub fn start(&mut self) -> Result<(), BenchError> {
        if self.server.is_none() {
            self.server = Some(Server::start(&self.binary, &self.workspace)?);
        }
        Ok(())
    }

    /// Writes `value` at `path`, relative to the workspace.
    pub fn write_json(&self, path: &str, value: &Value) -> Result<(), BenchError> {
        let path = self.workspace.join(path);
        path.parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::write(&path, value.to_string()))
            .map_err(|error| umbel_failed("the workspace could not be written", error))
    }

    /// Runs `umbel <args>` on the workspace, for the operator's commands MCP does not expose, and
    /// returns its command result, `success: false` included.
    pub fn cli(&self, args: &[&str]) -> Result<Value, BenchError> {
        let name = args.join(" ");
        let output = child_command(&self.binary, std::env::vars_os())
            .arg("--workspace")
            .arg(&self.workspace)
            .args(args)
            .current_dir(&self.workspace)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map_err(|error| umbel_failed(&format!("`{name}` did not start"), error))?;
        serde_json::from_slice::<Value>(&output.stdout)
            .ok()
            .filter(|result| result.get("success").is_some())
            .ok_or_else(|| umbel_failed(&format!("`{name}` gave no command result"), output.status))
    }

    /// The doctor's `records.meaning` check: its status (`pass`, `warn` or `fail`) and message.
    pub fn meaning_check(&self) -> Result<(String, String), BenchError> {
        let result = self.cli(&["workspace", "doctor"])?;
        let checks = result.pointer("/data/checks").and_then(Value::as_array);
        checks
            .into_iter()
            .flatten()
            .find(|check| check.get("id").and_then(Value::as_str) == Some("records.meaning"))
            .and_then(|check| {
                Some((
                    check.get("status")?.as_str()?.to_owned(),
                    check.get("message")?.as_str()?.to_owned(),
                ))
            })
            .ok_or_else(|| umbel_failed("workspace doctor", "no records.meaning check"))
    }
}

/// The refusal for a command that answered `success: false`.
pub fn command_failed(command: &str, result: &Value) -> BenchError {
    let code = result
        .pointer("/error/code")
        .and_then(Value::as_str)
        .unwrap_or("no code");
    BenchError::new(
        "UMBEL_REFUSED",
        format!("{command} was refused with {code}"),
        "Run the benchmark on dev with --max-questions to reproduce it, and read the command's \
         error by hand",
    )
}

/// What one question's run gave.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuestionOutcome {
    /// The rank of the first evidence session among the sessions recall returned, from 1.
    pub rank: Option<usize>,
    /// How many sessions recall returned, after collapsing its hits.
    pub sessions_returned: usize,
    /// What the host did to the question's text.
    pub counts: HostCounts,
}

/// Captures `question`'s haystack into a fresh instance, recalls with its words and ranks its
/// evidence sessions. The instance is gone when this returns.
pub fn run_question(binary: &Path, question: &Question) -> Result<QuestionOutcome, BenchError> {
    let mut instance = Instance::create(binary, Plugin::Memory)?;
    let mut counts = HostCounts::default();
    let mut records = RecordSessions::default();
    for (position, ((session, date), turns)) in question
        .haystack_session_ids
        .iter()
        .zip(&question.haystack_dates)
        .zip(&question.haystack_sessions)
        .enumerate()
    {
        let parts = mapping::split_session(turns, PART_BYTES);
        if parts.parts.is_empty() {
            counts.empty_sessions += 1;
            continue;
        }
        counts.sessions += 1;
        counts.parts += parts.parts.len();
        counts.turns_cut += parts.turns_cut;
        let at = SessionRef {
            question: &question.question_id,
            position,
            session,
            date,
        };
        for call in capture_calls(at, &parts.parts)? {
            let result = instance
                .data("memory-capture", &call, None)
                .map_err(|error| at_session(error, question, position))?;
            let data = result.get("data").cloned().unwrap_or(Value::Null);
            for record in mapping::receipt_records(&data) {
                records.add(&record, session);
            }
            counts.add_receipt(&data);
        }
    }
    let (query, truncated) = mapping::query_terms(&question.question).ok_or_else(|| {
        BenchError::new(
            "DATASET_INVALID",
            format!(
                "question `{}` has no word to ask with",
                question.question_id
            ),
            "Check that the file is the pinned longmemeval_s_cleaned.json",
        )
    })?;
    if truncated {
        counts.queries_truncated += 1;
    }
    let result = instance.data(
        "memory-recall",
        &mapping::recall_input(&query),
        Some(RECALL_BUDGET_BYTES),
    )?;
    if has_warning(&result, "RESULTS_LIMITED") {
        counts.results_limited += 1;
    }
    let collapsed = mapping::collapse(result.get("data").unwrap_or(&Value::Null), &records);
    counts.unmapped_hits += collapsed.unmapped;
    Ok(QuestionOutcome {
        rank: first_evidence_rank(&collapsed.sessions, &question.answer_session_ids),
        sessions_returned: collapsed.sessions.len(),
        counts,
    })
}

fn at_session(mut error: BenchError, question: &Question, position: usize) -> BenchError {
    error.message = format!(
        "question `{}`, session at position {position}: {}",
        question.question_id, error.message
    );
    error
}

/// Whether `binary` is a file that can be run, before any instance is made.
pub fn check_binary(binary: &Path) -> Result<PathBuf, BenchError> {
    let canonical = binary.canonicalize().map_err(|error| {
        BenchError::new(
            "UMBEL_NOT_FOUND",
            format!("{} could not be opened: {error}", binary.display()),
            "Build it with `cargo build --release --locked -p umbel-first-party` in \
             endpoints/umbel and pass target/release/umbel-first-party",
        )
    })?;
    if !canonical.is_file() {
        return Err(BenchError::new(
            "UMBEL_NOT_FOUND",
            format!("{} is not a file", binary.display()),
            "Pass the built umbel-first-party binary with --umbel",
        ));
    }
    Ok(canonical)
}
