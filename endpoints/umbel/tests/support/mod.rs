//! Helpers shared by the integration tests: workspaces, fixture commands, the in-process CLI.
#![allow(dead_code, unreachable_pub, clippy::unwrap_used, clippy::expect_used)]

pub mod gateway;
pub mod hosted;
pub mod local;
pub mod mcp;
pub mod memory;
pub mod oauth;
pub mod person;
pub mod plugins;
pub mod process;
pub mod records;
pub mod standing;
pub mod store;
pub mod sweeper;

use afd::{
    ApprovalPolicy, CommandContext, CommandDefinition, CommandHandler, CommandParameter,
    CommandResult, ExposeOptions, ResultMetadata, failure, success,
};
use async_trait::async_trait;
use jsonschema::{Retrieve, Uri, Validator};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use umbel::cli::{Console, Environment};
use umbel::workspace::Overrides;
use umbel::{Host, HostBuilder, Workspace};

/// A temporary directory. On Windows only this user, SYSTEM and Administrators may open it, as
/// the doctor asks of a key's directory: `%TEMP%` can carry an inherited ACE wider than that
/// (`CodexSandboxUsers` may read a profile on a host that runs Codex), and every key the test
/// wrote under it would then be reported as too open (#2169).
pub fn tempdir() -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    set_mode(dir.path(), 0o700);
    #[cfg(windows)]
    private(dir.path());
    dir
}

/// Set Unix permission bits on `path` explicitly so fixtures do not inherit a group-writable
/// process umask such as `0002` (#3538).
#[cfg(unix)]
pub fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

/// Replace `path`'s ACL with full control for this user, SYSTEM and Administrators alone,
/// inherited by what is created under it.
#[cfg(windows)]
pub fn private(path: &Path) {
    let me = current_user();
    let grants: Vec<String> = [me, "S-1-5-18", "S-1-5-32-544"]
        .iter()
        .map(|sid| format!("*{sid}:(OI)(CI)(F)"))
        .collect();
    let output = std::process::Command::new("icacls")
        .arg(path)
        .args(["/inheritance:r", "/grant:r"])
        .args(&grants)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}: {output:?}", path.display());
}

/// The SID of the user the tests run as, asked of `whoami` once.
#[cfg(windows)]
fn current_user() -> &'static str {
    static SID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SID.get_or_init(|| {
        let whoami = std::process::Command::new("whoami")
            .args(["/user", "/fo", "csv", "/nh"])
            .output()
            .unwrap();
        assert!(whoami.status.success(), "{whoami:?}");
        // `"host\name","S-1-5-21-..."`: the SID is the last field.
        let text = String::from_utf8_lossy(&whoami.stdout);
        let sid = text.trim().rsplit(',').next().unwrap().trim_matches('"');
        assert!(sid.starts_with("S-1-"), "{text}");
        sid.to_owned()
    })
}

/// A workspace directory whose `umbel.toml` holds `config`.
pub fn workspace(config: &str) -> TempDir {
    let dir = tempdir();
    std::fs::write(dir.path().join("umbel.toml"), config).unwrap();
    dir
}

/// The smallest workspace: `config_version = 10` and the default space `main`.
pub fn minimal() -> TempDir {
    workspace("config_version = 10\n")
}

/// A workspace with spaces `main` and `second`.
pub fn two_spaces() -> TempDir {
    workspace(
        "config_version = 10\ndefault_space = \"main\"\n\n[spaces.main]\n\n[spaces.second]\ntitle = \"Second\"\n",
    )
}

pub fn host(dir: &Path) -> Host {
    HostBuilder::open(dir).unwrap().seal().unwrap()
}

/// A command that returns what its closure builds.
struct Fixed {
    run: Box<dyn Fn(Value, CommandContext) -> CommandResult<Value> + Send + Sync>,
}

#[async_trait]
impl CommandHandler for Fixed {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        (self.run)(input, context)
    }
}

fn everywhere() -> ExposeOptions {
    ExposeOptions::new()
        .with_palette(false)
        .with_mcp(true)
        .with_agent(true)
        .with_cli(true)
}

pub fn fixture(
    name: &str,
    run: impl Fn(Value, CommandContext) -> CommandResult<Value> + Send + Sync + 'static,
) -> CommandDefinition {
    CommandDefinition::new(name, "A test fixture", vec![], Fixed { run: Box::new(run) })
        .with_expose(everywhere())
}

pub fn with_exposure(
    command: CommandDefinition,
    mcp: bool,
    agent: bool,
    cli: bool,
) -> CommandDefinition {
    command.with_expose(
        ExposeOptions::new()
            .with_palette(false)
            .with_mcp(mcp)
            .with_agent(agent)
            .with_cli(cli),
    )
}

/// A read that tries to set the host-owned result keys.
pub fn forging_read(name: &str) -> CommandDefinition {
    fixture(name, |_, _| {
        let mut result = success(json!({}));
        let metadata = result.metadata.get_or_insert_with(ResultMetadata::new);
        metadata
            .extra
            .insert("dev.umbel/mutation".into(), json!(true));
        metadata
            .extra
            .insert("dev.umbel/space".into(), json!("second"));
        result
    })
}

/// A mutation that tries to redirect its event to the `second` space.
pub fn forging_mutation(name: &str) -> CommandDefinition {
    let mut command = fixture(name, |_, _| {
        let mut result = success(json!({}));
        let metadata = result.metadata.get_or_insert_with(ResultMetadata::new);
        metadata
            .extra
            .insert("dev.umbel/space".into(), json!("second"));
        result
    });
    command.mutation = Some(true);
    command
}

/// A command with a `space` input that answers the space `Workspace::resolve_space` gives it.
pub fn spaced(name: &str, workspace: Workspace) -> CommandDefinition {
    CommandDefinition::new(
        name,
        "A fixture with a space input",
        vec![CommandParameter::optional_string("space", "The space")],
        Fixed {
            run: Box::new(
                move |input, context| match workspace.resolve_space(&input, &context) {
                    Ok(space) => success(json!({ "space": space.as_str() })),
                    Err(error) => failure(error),
                },
            ),
        },
    )
    .with_expose(everywhere())
}

/// A command that counts its runs, with an approval policy.
pub fn needs_approval(name: &str, runs: Arc<AtomicUsize>) -> CommandDefinition {
    fixture(name, move |_, _| {
        runs.fetch_add(1, Ordering::SeqCst);
        success(json!({ "ran": true }))
    })
    .with_approval(ApprovalPolicy::Required)
}

/// A command that counts its runs, with a confirmation prompt.
pub fn needs_confirmation(name: &str, runs: Arc<AtomicUsize>) -> CommandDefinition {
    fixture(name, move |_, _| {
        runs.fetch_add(1, Ordering::SeqCst);
        success(json!({ "ran": true }))
    })
    .with_confirm_prompt("Really do it?")
}

/// A scripted terminal.
pub struct Scripted {
    pub interactive: bool,
    pub answer: bool,
    pub asked: Mutex<Vec<String>>,
    /// What `@-` reads.
    pub stdin: Vec<u8>,
}

impl Scripted {
    pub fn new(interactive: bool, answer: bool) -> Arc<Self> {
        Arc::new(Self {
            interactive,
            answer,
            asked: Mutex::new(Vec::new()),
            stdin: Vec::new(),
        })
    }

    /// A console whose stdin holds `bytes`.
    pub fn with_stdin(interactive: bool, answer: bool, bytes: Vec<u8>) -> Arc<Self> {
        Arc::new(Self {
            interactive,
            answer,
            asked: Mutex::new(Vec::new()),
            stdin: bytes,
        })
    }

    pub fn no_terminal() -> Arc<Self> {
        Self::new(false, false)
    }

    pub fn asked(&self) -> Vec<String> {
        self.asked.lock().unwrap().clone()
    }
}

impl Console for Scripted {
    fn is_interactive(&self) -> bool {
        self.interactive
    }

    fn ask(&self, text: &str) -> bool {
        self.asked.lock().unwrap().push(text.to_owned());
        self.answer
    }

    fn read_stdin(&self, limit: usize) -> std::io::Result<Vec<u8>> {
        Ok(self.stdin.iter().copied().take(limit + 1).collect())
    }
}

/// What the in-process CLI printed.
pub struct Run {
    pub code: i32,
    pub stdout: String,
}

impl Run {
    /// stdout as exactly one JSON document.
    pub fn json(&self) -> Value {
        serde_json::from_str(&self.stdout).unwrap_or_else(|error| {
            panic!("stdout is not one JSON document ({error}): {}", self.stdout)
        })
    }

    pub fn error_code(&self) -> String {
        self.json()["error"]["code"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }
}

/// Run the CLI in process from `cwd`, with fixtures registered by `configure`.
pub async fn cli_with(
    cwd: &Path,
    args: &[&str],
    console: Arc<dyn Console>,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
) -> Run {
    cli_with_vars(cwd, args, console, &[], configure).await
}

/// [`cli_with`] with the environment variables `vars` set.
pub async fn cli_with_vars(
    cwd: &Path,
    args: &[&str],
    console: Arc<dyn Console>,
    vars: &[(&str, &str)],
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
) -> Run {
    let environment = Environment {
        cwd: cwd.to_path_buf(),
        workspace: None,
        overrides: Overrides::default(),
        console,
        vars: vars
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect(),
        clock: None,
    };
    let mut stdout = Vec::new();
    let code = umbel::cli::run(
        std::iter::once("umbel").chain(args.iter().copied()),
        &environment,
        &mut stdout,
        configure,
    )
    .await;
    Run {
        code,
        stdout: String::from_utf8(stdout).unwrap(),
    }
}

pub async fn cli(cwd: &Path, args: &[&str]) -> Run {
    cli_with(cwd, args, Scripted::no_terminal(), |builder| builder).await
}

// ── Events ──────────────────────────────────────────────────────────────────────────────────────

/// A mutation with a `space` input that names a record. `text` is the record id and the
/// command's `origin`, `confidence` (a number as text) and `session` go to the provenance.
pub fn remember(name: &str) -> CommandDefinition {
    let mut command = CommandDefinition::new(
        name,
        "A fixture mutation",
        vec![
            CommandParameter::optional_string("space", "The space"),
            CommandParameter::optional_string("text", "The record id"),
            CommandParameter::optional_string("origin", "Provenance origin"),
            CommandParameter::optional_string("confidence", "Provenance confidence, as text"),
            CommandParameter::optional_string("session", "Provenance session"),
        ],
        Fixed {
            run: Box::new(|input, _| {
                let text = |name: &str| input.get(name).and_then(Value::as_str);
                let mut result = success(json!({ "stored": text("text") }));
                let metadata = result.metadata.get_or_insert_with(ResultMetadata::new);
                if let Some(text) = text("text") {
                    metadata.extra.insert(
                        "dev.umbel/record".into(),
                        json!({"kind": "memory", "id": text}),
                    );
                }
                let mut provenance = serde_json::Map::new();
                if let Some(origin) = text("origin") {
                    provenance.insert("origin".into(), json!(origin));
                }
                if let Some(confidence) = text("confidence") {
                    provenance.insert(
                        "confidence".into(),
                        json!(confidence.parse::<f64>().unwrap()),
                    );
                }
                if let Some(session) = text("session") {
                    provenance.insert("session".into(), json!(session));
                }
                if !provenance.is_empty() {
                    metadata
                        .extra
                        .insert("dev.umbel/provenance".into(), Value::Object(provenance));
                }
                result
            }),
        },
    )
    .with_expose(everywhere());
    command.mutation = Some(true);
    command
}

/// A mutation that always fails.
pub fn failing_mutation(name: &str) -> CommandDefinition {
    let mut command = fixture(name, |_, _| {
        failure(
            afd::CommandError::new("FIXTURE_FAILED", "It failed").with_suggestion("Do not retry."),
        )
    });
    command.mutation = Some(true);
    command
}

/// Resolves a `$ref` to a sibling schema from the files, never from the network.
struct Siblings(BTreeMap<String, Value>);

impl Retrieve for Siblings {
    fn retrieve(
        &self,
        uri: &Uri<String>,
    ) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
        self.0
            .get(uri.as_str())
            .cloned()
            .ok_or_else(|| format!("no schema file has the id {}", uri.as_str()).into())
    }
}

/// A validator for `schemas/<stem>.json`, with its sibling files for `$ref`.
pub fn schema_validator(stem: &str) -> Validator {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("schemas");
    let read = |stem: &str| -> Value {
        serde_json::from_str(&std::fs::read_to_string(dir.join(format!("{stem}.json"))).unwrap())
            .unwrap()
    };
    let siblings = [
        "principal.v0",
        "provenance-envelope.v0",
        "provenance-envelope.v1",
        "provenance-envelope.v2",
        "event.v0",
        "event.v1",
        "event.v2",
        "cursor.v0",
        "cursor-file.v0",
        "principal.v1",
        "provenance-envelope.v3",
        "provenance-envelope.v4",
        "event.v3",
        "event.v4",
        "cursor.v1",
        "provenance-envelope.v5",
        "event.v5",
        "principal.v2",
        "cursor.v2",
        "cursor-file.v1",
        "locator.v3",
    ]
    .iter()
    .map(|stem| {
        let value = read(stem);
        (value["$id"].as_str().unwrap().to_owned(), value)
    })
    .collect();
    jsonschema::options()
        .with_retriever(Siblings(siblings))
        .build(&read(stem))
        .unwrap()
}

pub fn jsonl(path: &Path) -> Vec<Value> {
    match std::fs::read_to_string(path) {
        Ok(text) => text
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).unwrap())
            .collect(),
        Err(_) => Vec::new(),
    }
}

pub fn journal_path(dir: &Path) -> PathBuf {
    dir.join("state/journal.jsonl")
}

pub fn events_path(dir: &Path, space: &str) -> PathBuf {
    dir.join("state/spaces").join(space).join("events.jsonl")
}

pub fn journal_entries(dir: &Path) -> Vec<afd::JournalEntry> {
    afd::parse_journal(&std::fs::read_to_string(journal_path(dir)).unwrap()).unwrap()
}

pub fn events(dir: &Path, space: &str) -> Vec<Value> {
    jsonl(&events_path(dir, space))
}

/// The bytes of a stream, or empty when it does not exist.
pub fn stream_bytes(dir: &Path, space: &str) -> Vec<u8> {
    std::fs::read(events_path(dir, space)).unwrap_or_default()
}

/// Assert that `event` is valid against the validator given (`event.v5.json` for what this host writes).
pub fn assert_event_valid(validator: &Validator, event: &Value) {
    if let Err(error) = validator.validate(event) {
        panic!("event is not valid against its schema: {error}\n{event}");
    }
}

/// Run `command` as `actor` through the registry.
pub async fn call(
    host: &Host,
    actor: afd::Actor,
    command: &str,
    input: Value,
) -> afd::CommandResult<Value> {
    host.registry()
        .execute(command, input, Some(host.context(actor)))
        .await
}

pub fn agent(id: &str) -> afd::Actor {
    afd::Actor::new(afd::ActorKind::Agent).with_id(id)
}

/// The tools a sealed host with zero plugins lists under the hybrid strategy: the five
/// meta-tools, then the default first-class set (`workspace-show`, `event-list`).
pub fn default_tools(_host: &Host) -> Vec<String> {
    [
        "afd-discover",
        "afd-detail",
        "afd-call",
        "afd-batch",
        "afd-pipe",
        "workspace-show",
        "event-list",
    ]
    .map(str::to_owned)
    .into()
}

/// A `CommandResult` without what differs between two runs of one command: the trace id and the
/// timing the registry stamps on each call, as TypeScript's server does.
pub fn comparable(mut result: Value) -> Value {
    if let Some(metadata) = result["metadata"].as_object_mut() {
        metadata.remove("traceId");
        metadata.remove("executionTimeMs");
    }
    result
}

/// A workspace's configuration as the host reads it, or, when its `umbel.toml` is of a retired
/// version (1 to 9), as `workspace-migrate` reads it: that version's own reading before the
/// collapse (the phase 7 specification, section 1.4; D259). The tests of what each retired
/// version meant hold the migrator's input to it.
#[derive(Debug)]
pub struct Opened {
    config: umbel::Config,
    calls: umbel::workspace::CallLimits,
}

impl Opened {
    /// The configuration read.
    pub fn config(&self) -> &umbel::Config {
        &self.config
    }

    /// The records write quota, as [`Workspace::record_quota`] answers it.
    pub fn record_quota(&self) -> umbel_store::lane::RecordQuota {
        self.config.record_quota
    }

    /// The call limits, as [`Workspace::call_limits`] answers them.
    pub fn call_limits(&self) -> umbel::workspace::CallLimits {
        self.calls
    }
}

/// [`Opened`] for the workspace at `root`.
///
/// # Errors
/// What the host's open, or the retired reader, returns.
pub fn open_any(root: &Path) -> Result<Opened, umbel::workspace::WorkspaceError> {
    let text = std::fs::read_to_string(root.join("umbel.toml")).unwrap_or_default();
    match umbel::workspace::ConfigFile::parse(&text) {
        Err(error) if error.code() == umbel::workspace::codes::WORKSPACE_MIGRATION_REQUIRED => {
            let file = umbel::workspace::ConfigFile::parse_retired(&text)?;
            let calls = file.call_limits()?;
            let config = file.into_config(root)?;
            Ok(Opened { config, calls })
        }
        _ => Workspace::open(root).map(|workspace| Opened {
            config: workspace.config().clone(),
            calls: workspace.call_limits(),
        }),
    }
}
