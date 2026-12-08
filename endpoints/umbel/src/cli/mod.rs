//! The `umbel` command line.
//!
//! [`run`] is the whole CLI: it parses the arguments, finds and opens the workspace, seals a host
//! and runs one command through [`Host::cli_client`](crate::Host::cli_client), so the registry
//! enforces `expose.cli`. A binary's `main` calls [`run_main`], which runs it on a runtime of its
//! own and tears that down before the process exits (an embedder with its own `serve` calls
//! [`run_process`] for the same); tests call [`run`] with a
//! fixture-registering `configure` and a scripted [`Console`]. [`run_forwarding`] is the
//! same command line for an embedder whose commands must reach its running server instead
//! ([`Forward`], D227).
//!
//! stdout holds exactly one JSON document (or the text layout with `--format text`); prompts and
//! logs go to stderr.

mod args;
mod init;
mod output;
mod parse;
mod person;
mod preview;
mod process;
mod prompt;
mod serve;
mod stdin;
mod store_flags;
#[cfg(test)]
mod suggested_commands;
mod terminal;
// The test kit's stand-ins for a frozen clock and a person at a terminal: never in a normal build.
#[cfg(feature = "testkit")]
mod test_env;

pub use process::{run_main, run_process};
pub use prompt::Console;
use store_flags::{normalize_command_flags, rewrite_store_move_flags};

use crate::host::{Host, HostBuilder, HostError};
use crate::plugins::CompiledCatalog;
use crate::workspace::{
    Located, LogFormat, Overrides, WORKSPACE_ENV, Workspace, WorkspaceError, discover,
};
use crate::{doctor, logging, surfaces};
use afd::{BatchRequest, CommandInterface, CommandResult, error_codes};
use clap::{CommandFactory, FromArgMatches, Parser};
use output::Format;
use parse::{Cli, FormatArg, Verb};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// What the CLI reads from its surroundings: the current directory, `UMBEL_WORKSPACE`, the
/// `UMBEL_LOG`, `UMBEL_HTTP_BIND` and `UMBEL_HTTP_PERSON_BIND` overrides, the terminal, and the
/// environment variables (`UMBEL_METRICS_BIND` among them, read from `vars`).
pub struct Environment {
    /// The current directory: where `init` creates a workspace and the upward search starts.
    pub cwd: PathBuf,
    /// `UMBEL_WORKSPACE`.
    pub workspace: Option<OsString>,
    /// `UMBEL_LOG`, `UMBEL_HTTP_BIND` and `UMBEL_HTTP_PERSON_BIND`.
    pub overrides: Overrides,
    /// Where prompts go and answers come from, and where `@-` reads its input.
    pub console: Arc<dyn Console>,
    /// The environment variables, for the agent variables that withhold
    /// `dev.umbel/human-present` (phase 3 section 3.3).
    pub vars: BTreeMap<String, String>,
    /// A fixed clock for every call, in epoch milliseconds; `None` is the system clock.
    pub clock: Option<i64>,
}

impl Environment {
    /// The process's current directory, environment variables and terminal.
    pub fn from_process() -> Self {
        let console: Arc<dyn Console> = Arc::new(prompt::StdConsole);
        let clock = None;
        #[cfg(feature = "testkit")]
        let (console, clock) = {
            let console: Arc<dyn Console> = if test_env::human_present() {
                Arc::new(test_env::PersonAtTerminal)
            } else {
                console
            };
            (console, test_env::clock().or(clock))
        };
        Self {
            cwd: std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            workspace: std::env::var_os(WORKSPACE_ENV),
            overrides: Overrides::from_env(),
            console,
            vars: std::env::vars_os()
                .map(|(key, value)| {
                    (
                        key.to_string_lossy().into_owned(),
                        value.to_string_lossy().into_owned(),
                    )
                })
                .collect(),
            clock,
        }
    }
}

/// Where the CLI writes its result. Prompts and logs go to stderr by themselves.
struct Writers<'a> {
    out: &'a mut dyn Write,
    format: Format,
}

impl Writers<'_> {
    fn result(&mut self, result: &CommandResult<Value>) {
        let value = serde_json::to_value(result).unwrap_or(Value::Null);
        let text = match self.format {
            Format::Json => output::json_document(&value),
            Format::Text => output::result_text(&value),
        };
        let _ = self.out.write_all(text.as_bytes());
        let _ = self.out.flush();
    }

    fn batch(&mut self, value: &Value) {
        let text = match self.format {
            Format::Json => output::json_document(value),
            Format::Text => output::batch_text(value),
        };
        let _ = self.out.write_all(text.as_bytes());
        let _ = self.out.flush();
    }

    fn failure(&mut self, code: &str, message: &str, suggestion: &str) -> i32 {
        self.result(&output::pre_run_failure(code, message, suggestion));
        1
    }

    fn host_error(&mut self, error: HostError) -> i32 {
        self.result(&error.into_result());
        1
    }

    fn exit_for(&mut self, result: &CommandResult<Value>) -> i32 {
        self.result(result);
        i32::from(!result.success)
    }
}

/// A future a [`Forward`] returns.
pub type Forwarded<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// Where the command line sends a command instead of running it in its own process (D227): an
/// embedder whose running server holds what a second process must not open (Loam OS's records
/// and supervisor) passes one to [`run_forwarding`]. The command line still parses the input
/// (`key=value`, a JSON object, `@-`) and prints the result as it prints its own.
pub trait Forward: Send + Sync {
    /// Whether `command` goes to the server; one that does not runs in this process, as [`run`]
    /// runs it.
    fn forwards(&self, command: &str) -> bool;
    /// Whether `command` goes to the server for the workspace at `workspace`: defaults to
    /// [`Self::forwards`], and lets an embedder keep a command local when that workspace's
    /// configuration restricts it to the command line (such as `store-show` on a PostgreSQL or
    /// hosted workspace).
    fn forwards_in(&self, workspace: &Path, command: &str) -> bool {
        let _ = workspace;
        self.forwards(command)
    }
    /// `command` with `input`, on the server of the workspace at `workspace` (found as [`run`]
    /// finds it): its result, or why it could not be reached. `confirmed` is `--yes`, which the
    /// server reads as the caller's acknowledgement of a confirmation (`confirm: true`).
    fn call<'a>(
        &'a self,
        workspace: &'a Path,
        command: &'a str,
        input: Value,
        confirmed: bool,
    ) -> Forwarded<'a, CommandResult<Value>>;
    /// An afd-batch request, on the server of the workspace at `workspace`: the batch result, or
    /// the failure that kept it from running.
    fn batch<'a>(
        &'a self,
        workspace: &'a Path,
        request: Value,
    ) -> Forwarded<'a, Result<Value, CommandResult<Value>>>;
}

/// The test build's own compiled plugins, added to a binary's catalog: in a build with the
/// `testkit` feature, [`crate::testkit::hold::Hold`] (phase 5 step 12's exit test), which a
/// workspace serves only when it enables `hold`; in any other build, nothing.
pub fn with_test_plugins(builder: HostBuilder) -> HostBuilder {
    #[cfg(feature = "testkit")]
    let builder = builder.with_compiled(crate::plugins::sdk(crate::testkit::hold::Hold));
    builder
}

/// Run the `umbel` command line and return its exit code: 0 on success, 1 when the command
/// failed, the command line was invalid or the workspace could not be opened, 2 when `batch`
/// completed with failed commands.
///
/// `configure` receives the builder before it is sealed; the binary passes the identity, and
/// tests register fixtures through it. `init --plugins` also calls it, on a builder whose
/// workspace is held in memory and not on disk yet, only to read the compiled plugins: it must
/// add plugins and set options, and never read or write files under the builder's workspace.
pub async fn run<I, T>(
    args: I,
    environment: &Environment,
    out: &mut dyn Write,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
) -> i32
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    Box::pin(run_with(None, args, environment, out, configure, None)).await
}

/// [`run`], reporting `name` and `version` for `--version` / `-V` and usage text so an embedder
/// binary (such as `umbel-first-party`) displays its own crate version rather than `umbel`'s.
pub async fn run_as<I, T>(
    name: &'static str,
    version: &'static str,
    args: I,
    environment: &Environment,
    out: &mut dyn Write,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
) -> i32
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    Box::pin(run_with(
        Some((name, version)),
        args,
        environment,
        out,
        configure,
        None,
    ))
    .await
}

/// [`run`], sending each command `forward` takes to its server instead of opening the workspace
/// (D227). `init`, `serve`, `help`, `docs`, `schema` and the commands `forward` leaves run as
/// [`run`] runs them; a `batch` goes to the server when `forward` takes every command in it and
/// is refused when it takes some (an empty one goes to the server). On a command that goes to the server, `--yes` is sent as the
/// acknowledgement a confirmation asks for, which the server's `mcp.confirmations` weighs, and
/// `--approve` is refused, since no terminal prompt can answer the server's approval.
pub async fn run_forwarding<I, T>(
    args: I,
    environment: &Environment,
    out: &mut dyn Write,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
    forward: &dyn Forward,
) -> i32
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    Box::pin(run_with(
        None,
        args,
        environment,
        out,
        configure,
        Some(forward),
    ))
    .await
}

async fn run_with<I, T>(
    binary: Option<(&'static str, &'static str)>,
    args: I,
    environment: &Environment,
    out: &mut dyn Write,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
    forward: Option<&dyn Forward>,
) -> i32
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    let args: Vec<OsString> = args.into_iter().map(Into::into).collect();
    let serving = names_serve(&args);
    let clock = environment.clock;
    let configure = move |builder: HostBuilder| {
        let builder = configure(builder);
        match clock {
            Some(at) => builder.with_clock(afd::fixed_clock(at)),
            None => builder,
        }
    };
    let bin_name = binary.map_or("umbel", |(name, _)| name);
    // The name `init`'s suggestions give: this binary's own, from its path when it did not pass
    // one, so `umbel-memory` never suggests the stock `umbel`, which compiles in no plugin.
    let program = args
        .first()
        .and_then(|path| Path::new(path).file_stem())
        .and_then(|stem| stem.to_str())
        .map(str::to_owned);
    let init_name = binary.map_or_else(
        || program.unwrap_or_else(|| "umbel".to_owned()),
        |(name, _)| name.to_owned(),
    );
    let mut command = Cli::command();
    if let Some((name, version)) = binary {
        command = command.name(name).bin_name(name).version(version);
    }
    let cli = match command
        .try_get_matches_from(&args)
        .and_then(|matches| Cli::from_arg_matches(&matches))
    {
        Ok(cli) => cli,
        Err(error) => {
            use clap::error::ErrorKind;
            if matches!(
                error.kind(),
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion
            ) {
                let _ = out.write_all(error.to_string().as_bytes());
                return 0;
            }
            if serving {
                return fail_on_stderr(&output::pre_run_failure(
                    error_codes::INVALID_INPUT,
                    error.to_string().trim_end(),
                    &format!("Run {bin_name} serve --help for the usage."),
                ));
            }
            let mut writers = Writers {
                out,
                format: Format::Json,
            };
            return writers.failure(
                error_codes::INVALID_INPUT,
                error.to_string().trim_end(),
                &format!("Run {bin_name} --help for the usage."),
            );
        }
    };
    let format = match cli.format {
        FormatArg::Json => Format::Json,
        FormatArg::Text => Format::Text,
    };
    let mut writers = Writers { out, format };

    // `help`, `docs` and `schema` read the registry the binary compiles in, so they never go to
    // a server (D227).
    let bootstrap = matches!(
        cli.command,
        Verb::Help { .. } | Verb::Docs { .. } | Verb::Schema { .. }
    );
    let (command, words, flags) = match cli.command {
        Verb::Init {
            dir,
            name,
            plugins,
            grant_access,
            person,
            person_page,
            decision_ttl_s,
            first_class_tools,
            dry_run,
        } => {
            // `--workspace` is global, so `init` takes it as every other verb does (#4134): it
            // names the directory to create, and it must agree with a positional `<DIR>`.
            let dir = match init::dir(&environment.cwd, dir, cli.workspace) {
                Ok(dir) => dir,
                Err(message) => {
                    return writers.failure(
                        error_codes::INVALID_INPUT,
                        &message,
                        &format!(
                            "Give the directory once: {init_name} init <DIR>, or {init_name} --workspace <DIR> init."
                        ),
                    );
                }
            };
            let request = init::Request {
                dir: &dir,
                name: name.as_deref(),
                plugins: &plugins,
                grant_access: &grant_access,
                person: person.as_deref(),
                person_page: person_page.as_deref(),
                decision_ttl_s,
                first_class_tools: &first_class_tools,
                dry_run,
                bin_name: &init_name,
            };
            return init::run(&request, configure, &mut writers);
        }
        Verb::Serve {
            stdio,
            http,
            bind,
            person_bind,
            print_token,
            metrics_bind,
        } => {
            let metrics = match serve_metrics(metrics_bind, environment) {
                Ok(metrics) => metrics,
                Err(message) => {
                    return fail_on_stderr(&output::pre_run_failure(
                        error_codes::INVALID_INPUT,
                        &message,
                        "Give a loopback address such as 127.0.0.1:9464; to scrape from another machine, put a proxy or tunnel you secure in front of it.",
                    ));
                }
            };
            let mode = match (stdio, http) {
                (true, false) if bind.is_none() && person_bind.is_none() && !print_token => {
                    serve::Mode::Stdio
                }
                (false, true) => serve::Mode::Http { print_token },
                _ => {
                    return fail_on_stderr(&output::pre_run_failure(
                        error_codes::INVALID_INPUT,
                        "Choose exactly one transport: --stdio, or --http with the optional --bind, --person-bind and --print-token",
                        &format!(
                            "Run {bin_name} serve --stdio, or {bin_name} serve --http [--bind <addr>] [--person-bind <addr>] [--print-token]."
                        ),
                    ));
                }
            };
            return Box::pin(serve_host(
                &cli.workspace,
                &cli.log,
                (bind, person_bind),
                environment,
                configure,
                serve::Options { mode, metrics },
                writers.out,
            ))
            .await;
        }
        Verb::Help { filter, full } => {
            let mut input = json!({ "format": if full { "full" } else { "brief" } });
            if let Some(filter) = filter {
                input["filter"] = json!(filter);
            }
            (
                "afd-help".to_owned(),
                Target::Input(input),
                parse::Flags::default(),
            )
        }
        Verb::Docs { command } => {
            let input = command.map_or_else(|| json!({}), |command| json!({ "command": command }));
            (
                "afd-docs".to_owned(),
                Target::Input(input),
                parse::Flags::default(),
            )
        }
        Verb::Schema { schema_format } => {
            let input =
                schema_format.map_or_else(|| json!({}), |format| json!({ "format": format }));
            (
                "afd-schema".to_owned(),
                Target::Input(input),
                parse::Flags::default(),
            )
        }
        Verb::Call { words } => {
            let (words, flags) = parse::split_flags(&words);
            let Some((command, rest)) = words.split_first() else {
                return writers.failure(
                    error_codes::INVALID_INPUT,
                    "Missing command",
                    &format!(
                        "Run {bin_name} call <command> [input], or {bin_name} help to list the commands."
                    ),
                );
            };
            (command.clone(), Target::Words(rest.to_vec()), flags)
        }
        Verb::External(words) => {
            #[cfg(feature = "store-postgres")]
            if matches!(
                words.as_slice(),
                [domain, action, flag] if domain == "store" && action == "certify" && flag == "--child"
            ) {
                return Box::pin(run_certify_child_cli(cli.workspace.as_deref())).await;
            }
            let words = rewrite_store_move_flags(words);
            let (words, flags) = parse::split_flags(&words);
            match parse::project(bin_name, &words) {
                Ok((command, rest)) => (command, Target::Words(rest), flags),
                Err(message) => {
                    return writers.failure(
                        error_codes::INVALID_INPUT,
                        &message,
                        &format!("Run {bin_name} help to list the commands."),
                    );
                }
            }
        }
        Verb::Batch { request } => {
            let request = match read_batch_request(&request, &environment.cwd) {
                Ok(request) => request,
                Err(message) => {
                    return writers.failure(
                        error_codes::INVALID_INPUT,
                        &message,
                        "Pass an afd-batch request object, {\"commands\":[...]}, or the path to a .json file holding one.",
                    );
                }
            };
            if let Some(forward) = forward {
                let workspace = discover(
                    cli.workspace.as_deref(),
                    environment.workspace.as_ref(),
                    &environment.cwd,
                )
                .ok()
                .map(|located| located.root);
                let taken = request
                    .commands
                    .iter()
                    .filter(|command| match workspace.as_deref() {
                        Some(root) => forward.forwards_in(root, &command.command),
                        None => forward.forwards(&command.command),
                    })
                    .count();
                // An empty batch goes there too: nothing here opens the workspace for one.
                if taken == request.commands.len() {
                    let Some(workspace) = locate(&cli.workspace, environment, &mut writers) else {
                        return 1;
                    };
                    return Box::pin(forward_batch(forward, &workspace, request, &mut writers))
                        .await;
                }
                if taken > 0 {
                    return writers.failure(
                        error_codes::INVALID_INPUT,
                        "This batch mixes commands the server runs with commands this process runs, and a batch runs in one place",
                        "Split the batch: one of the commands the server runs, and one of the rest.",
                    );
                }
            }
            if request
                .commands
                .iter()
                .any(|item| is_direct_store_cli_command(&item.command))
            {
                return writers.failure(
                    error_codes::INVALID_INPUT,
                    "store-init, store-certify, store-move, store-move-abort, store-rebind, store-rekey, store-root-rotate, and store-keyring-verify cannot run inside a batch because they manage storage outside a sealed host",
                    "Run `umbel store init`, `umbel store certify`, `umbel store move --state --to <backend>`, `umbel store move-abort --state`, `umbel store rebind --state`, `umbel call store-rekey ...`, `umbel call store-root-rotate`, or `umbel call store-keyring-verify from=<path>` as a standalone CLI command.",
                );
            }
            let doctor_only = !request.commands.is_empty()
                && request
                    .commands
                    .iter()
                    .all(|item| item.command == "workspace-doctor");
            let Some(host) = open_host(
                &cli.workspace,
                &cli.log,
                environment,
                configure,
                &mut writers,
                doctor_only.then_some("workspace-doctor"),
            )
            .await
            else {
                return 1;
            };
            return Box::pin(run_batch(&host, request, &mut writers)).await;
        }
    };

    let input = match words {
        Target::Input(input) => Input::Ready(input),
        Target::Words(words) if stdin::is_stdin(&words) => Input::Stdin,
        Target::Words(words) => {
            let words = normalize_command_flags(&command, words);
            match args::parse_input(&words) {
                Ok(input) => Input::Ready(input),
                Err(reason) => {
                    return writers.failure(
                        error_codes::INVALID_INPUT,
                        &args::describe_error(&reason),
                        "Pass one JSON object, key=value pairs such as space=main, or @- to read one JSON object from stdin.",
                    );
                }
            }
        }
    };
    if let Some(forward) = forward.filter(|forward| !bootstrap && forward.forwards(&command)) {
        let Some(workspace) = locate(&cli.workspace, environment, &mut writers) else {
            return 1;
        };
        if forward.forwards_in(&workspace, &command) {
            return Box::pin(forward_command(
                forward,
                &workspace,
                &command,
                input,
                &flags,
                environment,
                &mut writers,
            ))
            .await;
        }
    }
    let input = match input {
        Input::Stdin if matches!(command.as_str(), "store-move" | "store-move-abort") => {
            match stdin::read_object(environment.console.as_ref()) {
                Ok(value) => Input::ReadyFromStdin(value),
                Err(error) => return writers.exit_for(&afd::failure(*error)),
            }
        }
        other => other,
    };
    if matches!(command.as_str(), "store-move" | "store-move-abort")
        && let Input::Ready(ref value) | Input::ReadyFromStdin(ref value) = input
        && value.get("state") == Some(&Value::Bool(true))
        && value.get("space").is_some()
    {
        let suggestion = if command == "store-move" {
            "Pass either `umbel call store-move state=true to=<backend>` or `umbel call store-move space=<space> to=<backend>`, not both."
        } else {
            "Pass either `umbel call store-move-abort state=true` or `umbel call store-move-abort space=<space>`, not both."
        };
        return writers.failure(
            error_codes::VALIDATION_ERROR,
            "state=true (--state) and space=<space> are mutually exclusive",
            suggestion,
        );
    }
    let mut configure = Some(configure);
    if should_run_direct_cli(&command, &input)
        && let Some(code) = Box::pin(try_run_direct_cli_command(
            &cli.workspace,
            &cli.log,
            &command,
            &input,
            environment,
            &mut configure,
            &mut writers,
        ))
        .await
    {
        return code;
    }
    let Some(configure) = configure else {
        return 1;
    };
    let Some(host) = open_host(
        &cli.workspace,
        &cli.log,
        environment,
        configure,
        &mut writers,
        Some(&command),
    )
    .await
    else {
        return 1;
    };
    Box::pin(run_command(
        &host,
        &command,
        input,
        &flags,
        environment,
        &mut writers,
    ))
    .await
}

/// CLI-only, operator-only storage management commands that are refused inside CLI batches
/// (`UNPROJECTED_MUTATIONS`).
fn is_direct_store_cli_command(command: &str) -> bool {
    matches!(
        command,
        "store-init"
            | "store-certify"
            | "store-move"
            | "store-move-abort"
            | "store-rebind"
            | "store-rekey"
            | "store-root-rotate"
            | "store-keyring-verify"
    )
}

/// Whether `command` with `input` must bypass [`HostBuilder::seal`] and run directly against an
/// opened workspace.
///
/// Any `store-move` or `store-move-abort` call carrying `space` stays on the sealed [`Host`] path
/// so deployment admission (single-mode cutover fence, shared-mode `CertificationScope::Full` and
/// authority checks), embedder `JournalPolicies`, and ordinary mutation audit journaling all apply.
/// Calls without `space` (host-state `--state` migrations and bare selectorless probes) stay on
/// the direct CLI path; `MoveHandler` and `AbortHandler` refuse to execute any space operation
/// unless `space` is present.
fn should_run_direct_cli(command: &str, input: &Input) -> bool {
    match command {
        "store-init" | "store-certify" | "store-rebind" | "store-rekey" => true,
        "store-move" | "store-move-abort" => !matches!(
            input,
            Input::Ready(value) | Input::ReadyFromStdin(value) if value.get("space").is_some()
        ),
        _ => false,
    }
}

/// Run CLI-only operator storage commands directly against an opened workspace without sealing a
/// full [`Host`] in both `single` and `shared` modes (`store-init`, `store-certify`,
/// `store-move --state`, `store-move-abort --state`, `store-rebind`, `store-rekey`).
///
/// Still invokes the embedder's `configure` callback once the workspace opens so configured
/// [`crate::JournalPolicies`] (including [`crate::JournalPolicy::Required`]) and custom clocks
/// take effect before the command handler runs.
async fn try_run_direct_cli_command<F>(
    flag: &Option<PathBuf>,
    log: &Option<String>,
    command: &str,
    input: &Input,
    environment: &Environment,
    configure: &mut Option<F>,
    writers: &mut Writers<'_>,
) -> Option<i32>
where
    F: FnOnce(HostBuilder) -> HostBuilder,
{
    if !should_run_direct_cli(command, input) {
        return None;
    }
    let located = discover(
        flag.as_deref(),
        environment.workspace.as_ref(),
        &environment.cwd,
    );
    let located = match located {
        Ok(loc) => loc,
        Err(err) => return Some(writers.host_error(HostError::from(err))),
    };
    let flags = Overrides {
        http_bind: None,
        log_filter: log.clone(),
        http_person_bind: None,
    };
    let workspace = match Workspace::open_located_without_state_init(
        &located,
        &flags.or(environment.overrides.clone()),
    ) {
        Ok(ws) => ws,
        Err(err) => return Some(writers.host_error(HostError::from(err))),
    };
    logging::init(
        workspace.config().log.filter(),
        workspace.config().log.format == LogFormat::Json,
    );
    let configure = configure.take()?;
    let (workspace, journal_policies, configured_clock) =
        configure(HostBuilder::from_workspace(workspace)).into_direct_cli_parts();
    if workspace.is_shared_deployment() && journal_policies.is_some() {
        return Some(writers.host_error(HostError::new(
            crate::workspace::codes::WORKSPACE_CONFIG_INVALID,
            "Embedder journal policies (`state/journal.ahead.jsonl`) are not supported when `deployment.instances = \"shared\"`".to_owned(),
            "Remove `HostBuilder::with_journal_policies` in shared deployments so no mutable journal state lives on local disk (section 5.1).".to_owned(),
        )));
    }
    let input_value = match input {
        Input::Ready(value) | Input::ReadyFromStdin(value) => value.clone(),
        Input::Stdin => match stdin::read_object(environment.console.as_ref()) {
            Ok(value) => value,
            Err(error) => {
                writers.result(&afd::failure(*error));
                return Some(1);
            }
        },
    };
    let ws = Arc::new(workspace);
    let actor = afd::Actor::new(afd::ActorKind::Human).with_id(&ws.config().principal.local_id);
    let mut ctx = afd::CommandContext::new()
        .with_trace_id(crate::host::new_trace_id())
        .with_interface(CommandInterface::Cli);
    crate::principal::Principal::new(
        actor,
        crate::principal::Transport::Cli,
        crate::principal::Authentication::Process,
    )
    .with_policy_version(ws.config().policy_version.clone())
    .apply(&mut ctx);
    let effective_clock: Option<Arc<dyn afd::Clock>> = configured_clock.clone().or_else(|| {
        environment
            .clock
            .map(|at| Arc::new(afd::fixed_clock(at)) as Arc<dyn afd::Clock>)
    });
    if let Some(clock) = effective_clock.as_ref() {
        ctx.clock = Some(Arc::clone(clock));
    }
    crate::authority::seal_cli(&mut ctx);
    let registry = afd::CommandRegistry::new();
    let expected_abort_move_id = match crate::journal_policy::attach_direct_cli_journaling(
        &registry,
        &ws,
        command,
        &input_value,
        journal_policies,
        configured_clock,
    )
    .await
    {
        Ok(move_id) => move_id,
        Err(err_result) => return Some(writers.exit_for(&err_result)),
    };
    let builtin = match command {
        "store-init" => crate::commands::store_init(Arc::clone(&ws)),
        "store-certify" => crate::commands::store_certify(Arc::clone(&ws)),
        "store-move" => {
            let stores = Arc::new(crate::store::Stores::with_read_only_and_clock(
                Arc::clone(&ws),
                false,
                effective_clock.clone(),
            ));
            crate::commands::store_move(Arc::clone(&ws), stores)
        }
        "store-move-abort" => {
            let stores = Arc::new(crate::store::Stores::with_read_only_and_clock(
                Arc::clone(&ws),
                false,
                effective_clock.clone(),
            ));
            crate::commands::store_move_abort_expected(
                Arc::clone(&ws),
                stores,
                expected_abort_move_id,
            )
        }
        "store-rebind" => crate::commands::store_rebind(Arc::clone(&ws)),
        "store-rekey" => {
            let stores = Arc::new(crate::store::Stores::new_with_read_only(
                Arc::clone(&ws),
                true,
            ));
            crate::commands::store_rekey(Arc::clone(&ws), stores)
        }
        "store-root-rotate" => {
            let stores = Arc::new(crate::store::Stores::new_with_read_only(
                Arc::clone(&ws),
                true,
            ));
            crate::commands::store_root_rotate(Arc::clone(&ws), stores)
        }
        "store-keyring-verify" => {
            let stores = Arc::new(crate::store::Stores::new_with_read_only(
                Arc::clone(&ws),
                true,
            ));
            crate::commands::store_keyring_verify(Arc::clone(&ws), stores)
        }
        _ => {
            return Some(writers.failure(
                error_codes::INTERNAL_ERROR,
                &format!("unexpected direct CLI command `{command}`"),
                "Report this internal error.",
            ));
        }
    };
    if let Err(err) = registry.register_with_schema(builtin.definition, builtin.schema) {
        return Some(writers.failure(
            error_codes::INTERNAL_ERROR,
            &format!("failed to register direct CLI command `{command}`: {err}"),
            "Report this internal error.",
        ));
    }
    let result = registry.execute(command, input_value, Some(ctx)).await;
    Some(writers.exit_for(&result))
}

/// The metrics listener's address (D217): `--metrics-bind`, else `UMBEL_METRICS_BIND` (an empty
/// one is unset), else none, since metrics are off by default. Loopback only.
fn serve_metrics(
    flag: Option<String>,
    environment: &Environment,
) -> Result<Option<std::net::SocketAddr>, String> {
    let chosen = flag.map(|value| (value, "--metrics-bind")).or_else(|| {
        environment
            .vars
            .get("UMBEL_METRICS_BIND")
            .filter(|value| !value.is_empty())
            .map(|value| (value.clone(), "UMBEL_METRICS_BIND"))
    });
    chosen
        .map(|(value, source)| crate::metrics::parse_bind(&value, source))
        .transpose()
}

/// Whether the arguments name the `serve` verb, loosely: a startup failure of `serve` is written
/// to stderr, never stdout, even when the arguments do not parse.
fn names_serve(args: &[OsString]) -> bool {
    args.iter().skip(1).any(|arg| arg == "serve")
}

/// Whether `umbel` is invoked as `umbel ... serve ...`. The binary does not turn Ctrl+C into exit
/// code 130 for it: `serve` stops on SIGINT and SIGTERM with exit code 0.
pub fn is_serve<I, T>(args: I) -> bool
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    Cli::try_parse_from(args).is_ok_and(|cli| matches!(cli.command, Verb::Serve { .. }))
}

/// A startup failure of `serve`: one failure `CommandResult` as JSON on one line of stderr,
/// nothing on stdout, exit code 1.
fn fail_on_stderr(result: &CommandResult<Value>) -> i32 {
    let line = serde_json::to_string(result).unwrap_or_else(|_| "null".to_owned());
    let _ = writeln!(std::io::stderr(), "{line}");
    1
}

async fn serve_host(
    flag: &Option<PathBuf>,
    log: &Option<String>,
    bind: (Option<String>, Option<String>),
    environment: &Environment,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
    options: serve::Options,
    out: &mut dyn Write,
) -> i32 {
    let (sealed, _, _) = build_host(flag, log, bind, environment, configure, false);
    let outcome = match sealed {
        Ok(host) => serve::serve(&host, options, out).await,
        Err(error) => Err(error),
    };
    match outcome {
        Ok(()) => 0,
        Err(error) => fail_on_stderr(&error.into_result()),
    }
}

/// The input of a command: ready, or still words to parse.
enum Target {
    Input(Value),
    Words(Vec<String>),
}

/// A parsed input, or `@-`: one JSON object to read from stdin once the command is known.
enum Input {
    Ready(Value),
    /// Already read from `@-` stdin so pre-dispatch can route `store-move` / `store-move-abort`
    /// without reading stdin twice while keeping `from_stdin` intact for `require-human` and
    /// `human-present` checks.
    ReadyFromStdin(Value),
    Stdin,
}

/// Find the workspace, open it, install logging and seal a host. On failure prints the failure
/// and returns `None`; `workspace-doctor` instead prints the doctor's report of the workspace as
/// far as it opens, because that is its job.
async fn open_host(
    flag: &Option<PathBuf>,
    log: &Option<String>,
    environment: &Environment,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
    writers: &mut Writers<'_>,
    command: Option<&str>,
) -> Option<Host> {
    let read_only_state = command == Some("workspace-doctor");
    let (sealed, located, catalog) = build_host(
        flag,
        log,
        (None, None),
        environment,
        configure,
        read_only_state,
    );
    match sealed {
        Ok(host) => Some(host),
        Err(error) => {
            if command == Some("workspace-doctor") {
                let report = doctor::inspect_with_catalog(located, catalog.as_ref());
                let result = report.into_result();
                writers.exit_for(&result);
            } else {
                writers.host_error(error);
            }
            None
        }
    }
}

/// Find the workspace, open it, install logging and seal a host; also the discovery result, which
/// the doctor reports when the workspace does not open, and the binary's compiled plugins, which
/// it resolves `compiled:` sources against even when `seal` fails. The catalog is `None` when the
/// workspace never opened, so `configure` never ran.
fn build_host(
    flag: &Option<PathBuf>,
    log: &Option<String>,
    bind: (Option<String>, Option<String>),
    environment: &Environment,
    configure: impl FnOnce(HostBuilder) -> HostBuilder,
    read_only_state: bool,
) -> (
    Result<Host, HostError>,
    Result<Located, WorkspaceError>,
    Option<CompiledCatalog>,
) {
    let located = discover(
        flag.as_deref(),
        environment.workspace.as_ref(),
        &environment.cwd,
    );
    let opened = open_with(&located, log, bind, environment);
    let mut catalog = None;
    let sealed = opened.and_then(|workspace| {
        logging::init(
            workspace.config().log.filter(),
            workspace.config().log.format == LogFormat::Json,
        );
        let builder =
            configure(HostBuilder::from_workspace(workspace)).with_read_only_state(read_only_state);
        catalog = builder.compiled_catalog().ok();
        builder.seal()
    });
    (sealed, located, catalog)
}

fn open_with(
    located: &Result<Located, WorkspaceError>,
    log: &Option<String>,
    (bind, person_bind): (Option<String>, Option<String>),
    environment: &Environment,
) -> Result<Workspace, HostError> {
    let located = located.clone().map_err(HostError::from)?;
    let flags = Overrides {
        http_bind: bind,
        log_filter: log.clone(),
        http_person_bind: person_bind,
    };
    Workspace::open_located(&located, &flags.or(environment.overrides.clone()))
        .map_err(HostError::from)
}

async fn run_command(
    host: &Host,
    command: &str,
    input: Input,
    flags: &parse::Flags,
    environment: &Environment,
    writers: &mut Writers<'_>,
) -> i32 {
    let gate = host.registry().get(command).and_then(|definition| {
        definition
            .confirm_prompt
            .clone()
            .filter(|_| definition.expose.cli)
    });
    // `confirm = "require-human"` (phase 2 specification, section 3.4): whatever
    // `mcp.confirmations` says, only a person at a terminal confirms, and neither `--yes` nor
    // `--approve` stands in for them.
    let require_human = host.requires_human(command);
    if require_human && (flags.yes || flags.approve) {
        return writers.exit_for(&afd::failure(
            afd::CommandError::new(
                afd::error_codes::CONFIRMATION_REQUIRED,
                format!("'{command}' must be confirmed by a person at a terminal; --yes and --approve do not count"),
            )
            .with_suggestion("Run it at a terminal without --yes or --approve, and answer its prompt.")
            .with_retryable(false),
        ));
    }
    // `@-` (phase 3 section 10.6): a require-human command's stdin is the prompt's.
    let from_stdin = matches!(input, Input::Stdin | Input::ReadyFromStdin(_));
    if from_stdin && require_human {
        return writers.exit_for(&afd::failure(stdin::require_human_refusal(command)));
    }
    let input = match input {
        Input::Ready(input) | Input::ReadyFromStdin(input) => input,
        Input::Stdin => match stdin::read_object(environment.console.as_ref()) {
            Ok(input) => input,
            Err(error) => return writers.exit_for(&afd::failure(*error)),
        },
    };
    // `person.cli = "verified"` (phase 5 section 7.1): the person decides on the person page,
    // never at this terminal; the CLI prints the link and waits.
    if host
        .person_decl(command)
        .is_some_and(|person| person.cli == crate::plugins::Assurance::Verified)
    {
        // The registry's metrics layer writes the call line (D217).
        let result = person::run(host, command, input, environment).await;
        return writers.exit_for(&result);
    }
    // Whether a person is at the terminal (phase 3 section 3.3): stdin and stderr are terminals,
    // the input is not `@-`, neither `--yes` nor `--approve`, and no agent variable is set.
    let agent = crate::authority::agent_env_set(
        |name| environment.vars.contains_key(name),
        &host.workspace().config().principal.agent_env,
    );
    let present = environment.console.is_interactive()
        && !from_stdin
        && !flags.yes
        && !flags.approve
        && agent.is_none();
    // The confirmation preview (phase 4 section 8.1), before the prompt it explains: run under a
    // fresh trace id without the marks, shown only where a person can read it, and a failure
    // refuses the call before anything runs.
    if gate.is_some()
        && let Some(preview) = host.confirm_preview(command)
    {
        match preview::run(host, command, &preview, &input).await {
            Ok(text) if environment.console.is_interactive() => environment.console.show(&text),
            Ok(_) => {}
            Err(error) => return writers.exit_for(&afd::failure(*error)),
        }
    }
    if let Some(prompt) = gate {
        let mode = if require_human {
            afd::server::ConfirmationMode::RequireHuman
        } else {
            surfaces::mcp::mode(host.workspace().config().mcp.confirmations)
        };
        let console = Arc::clone(&environment.console);
        if let Err(error) = prompt::confirm(mode, command, &prompt, flags.yes, console).await {
            return writers.exit_for(&afd::failure(*error));
        }
    }
    // The authority prompt (D86), after any confirm prompt, and only where a person is present:
    // otherwise nothing is asked and the write goes ahead as `tool` or `agent`.
    let mut answered = false;
    if present && let Some(prompt) = host.authority_prompt(command) {
        let console = Arc::clone(&environment.console);
        if let Err(error) = prompt::authority(command, &prompt, console).await {
            return writers.exit_for(&afd::failure(*error));
        }
        answered = true;
    }
    let client = host
        .cli_client()
        .with_on_approval_needed(prompt::approval_hook(
            flags.approve && !require_human,
            Arc::clone(&environment.console),
        ));
    let mut context = host.cli_context();
    if present {
        context.extra.insert(
            crate::authority::HUMAN_PRESENT_KEY.to_owned(),
            Value::String(command.to_owned()),
        );
    }
    if require_human || answered {
        // The prompt was answered by a person; the plugin gate refuses a require-human command
        // without it, and the host gives `person` only with both marks naming this command.
        context.extra.insert(
            crate::middleware::HUMAN_CONFIRMED_KEY.to_owned(),
            Value::String(command.to_owned()),
        );
    }
    let result = client.call(command, input, Some(context)).await;
    writers.exit_for(&result)
}

async fn run_batch(
    host: &Host,
    mut request: BatchRequest<Value>,
    writers: &mut Writers<'_>,
) -> i32 {
    // The request's `context` is caller input merged into `extra`, where host-owned keys such as
    // the terminal confirmation mark live, so it is dropped, as the MCP route ignores it.
    request.context = None;
    let mut context = host.cli_context();
    context.interface = Some(CommandInterface::Cli);
    let result = host
        .registry()
        .execute_batch_with_context(request, context)
        .await;
    let value = serde_json::to_value(&result).unwrap_or(Value::Null);
    writers.batch(&value);
    if !result.success {
        1
    } else if result.summary.failure_count > 0 {
        2
    } else {
        0
    }
}

/// The workspace directory a forwarded command goes to, found as [`build_host`] finds it, without
/// opening it; `None` once the failure is printed.
fn locate(
    flag: &Option<PathBuf>,
    environment: &Environment,
    writers: &mut Writers<'_>,
) -> Option<PathBuf> {
    match discover(
        flag.as_deref(),
        environment.workspace.as_ref(),
        &environment.cwd,
    ) {
        Ok(located) => Some(located.root),
        Err(error) => {
            writers.host_error(HostError::from(error));
            None
        }
    }
}

/// A command [`Forward`] takes: its input read here, then the server's result printed as this
/// process prints its own.
async fn forward_command(
    forward: &dyn Forward,
    workspace: &Path,
    command: &str,
    input: Input,
    flags: &parse::Flags,
    environment: &Environment,
    writers: &mut Writers<'_>,
) -> i32 {
    if flags.approve {
        return writers.failure(
            error_codes::INVALID_INPUT,
            &format!("'{command}' runs on the server, so --approve does not apply to it"),
            "Leave out --approve: an approval the server asks for is answered over MCP, not at this terminal.",
        );
    }
    let input = match input {
        Input::Ready(input) | Input::ReadyFromStdin(input) => input,
        Input::Stdin => match stdin::read_object(environment.console.as_ref()) {
            Ok(input) => input,
            Err(error) => return writers.exit_for(&afd::failure(*error)),
        },
    };
    let result = forward.call(workspace, command, input, flags.yes).await;
    writers.exit_for(&result)
}

/// A batch [`Forward`] takes, with the exit codes [`run_batch`] gives.
async fn forward_batch(
    forward: &dyn Forward,
    workspace: &Path,
    mut request: BatchRequest<Value>,
    writers: &mut Writers<'_>,
) -> i32 {
    // As `run_batch` drops it: the server's afd-batch ignores a `context` argument too.
    request.context = None;
    let request = serde_json::to_value(&request).unwrap_or(Value::Null);
    match forward.batch(workspace, request).await {
        Ok(value) => {
            writers.batch(&value);
            let failures = value["summary"]["failureCount"].as_u64().unwrap_or(0);
            if value["success"] != Value::Bool(true) {
                1
            } else if failures > 0 {
                2
            } else {
                0
            }
        }
        Err(failure) => writers.exit_for(&failure),
    }
}

/// An afd-batch request: a JSON object, or the path to a `.json` file holding one.
fn read_batch_request(argument: &str, cwd: &Path) -> Result<BatchRequest<Value>, String> {
    let text = if argument.trim_start().starts_with('{') {
        argument.to_owned()
    } else if argument.ends_with(".json") {
        std::fs::read_to_string(cwd.join(argument))
            .map_err(|error| format!("Cannot read {argument}: {error}"))?
    } else {
        return Err(format!(
            "'{argument}' is neither a JSON object nor a path ending in .json"
        ));
    };
    let value: Value =
        serde_json::from_str(&text).map_err(|error| format!("Invalid batch request: {error}"))?;
    if !value.is_object() {
        return Err("A batch request is a JSON object: {\"commands\":[...]}".to_owned());
    }
    serde_json::from_value(value).map_err(|error| format!("Invalid batch request: {error}"))
}

#[cfg(feature = "store-postgres")]
async fn run_certify_child_cli(workspace: Option<&Path>) -> i32 {
    let workspace = workspace.map(Path::to_path_buf);
    let (tx, rx) = tokio::sync::oneshot::channel();
    // Run on a dedicated OS thread outside Tokio's runtime context so `PgRuntime::drop` shuts
    // down synchronously instead of calling `shutdown_background()` and racing process exit.
    let handle = match std::thread::Builder::new()
        .name("umbel-certify-child".to_owned())
        .spawn(move || {
            let result = crate::backends::cert::run_certify_child(workspace.as_deref());
            let _ = tx.send(result);
        }) {
        Ok(handle) => handle,
        Err(error) => {
            eprintln!("store-certify child failed to spawn: {error}");
            return 1;
        }
    };
    let outcome = rx.await;
    let joined = tokio::task::spawn_blocking(move || handle.join()).await;
    match (outcome, joined) {
        (Ok(Ok(())), Ok(Ok(()))) => 0,
        (Ok(Err(error)), _) => {
            eprintln!("store-certify child failed: {error}");
            1
        }
        (Ok(Ok(())), Ok(Err(_))) => {
            eprintln!("store-certify child panicked during teardown");
            1
        }
        (Err(_), Ok(Ok(()))) => {
            eprintln!("store-certify child exited without reporting a result");
            1
        }
        (Err(_), Ok(Err(_))) | (_, Err(_)) => {
            eprintln!("store-certify child panicked");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type ServeHostArgs<'a> = (
        &'a Option<PathBuf>,
        &'a Option<String>,
        (Option<String>, Option<String>),
        &'a Environment,
        serve::Options,
        &'a mut Vec<u8>,
    );

    fn future_size_of<A, F: std::future::Future>(_: fn(A) -> F) -> usize {
        std::mem::size_of::<F>()
    }

    /// Metrics are off unless asked for; the flag wins over the variable, an empty variable is
    /// unset, and a refusal names where the value came from (D217).
    #[test]
    fn the_metrics_address_comes_from_the_flag_then_the_variable() {
        let mut environment = Environment::from_process();
        environment.vars.remove("UMBEL_METRICS_BIND");
        assert_eq!(serve_metrics(None, &environment), Ok(None));
        environment
            .vars
            .insert("UMBEL_METRICS_BIND".to_owned(), String::new());
        assert_eq!(serve_metrics(None, &environment), Ok(None));
        environment
            .vars
            .insert("UMBEL_METRICS_BIND".to_owned(), "127.0.0.1:9100".to_owned());
        assert_eq!(
            serve_metrics(None, &environment),
            Ok(Some("127.0.0.1:9100".parse().unwrap()))
        );
        assert_eq!(
            serve_metrics(Some("[::1]:9200".to_owned()), &environment),
            Ok(Some("[::1]:9200".parse().unwrap()))
        );
        let flag = serve_metrics(Some("0.0.0.0:9200".to_owned()), &environment).unwrap_err();
        assert!(flag.starts_with("--metrics-bind"), "{flag}");
        environment
            .vars
            .insert("UMBEL_METRICS_BIND".to_owned(), "0.0.0.0:9100".to_owned());
        let variable = serve_metrics(None, &environment).unwrap_err();
        assert!(variable.starts_with("UMBEL_METRICS_BIND"), "{variable}");
    }

    /// Windows debug builds give the main thread a 1 MiB stack, so `cli::run` and its boxed
    /// subcommand state machines must each stay small on the stack (#2309).
    #[test]
    fn cli_run_future_stays_small_enough_for_windows_main_stack() {
        let environment = Environment::from_process();
        let mut out = Vec::<u8>::new();
        let run_future = run(
            std::iter::empty::<OsString>(),
            &environment,
            &mut out,
            |builder| builder,
        );
        let run_size = std::mem::size_of_val(&run_future);
        let mut sink = Vec::<u8>::new();
        let run_with_future = run_with(
            None,
            std::iter::empty::<OsString>(),
            &environment,
            &mut sink,
            |builder| builder,
            None,
        );
        let run_with_size = std::mem::size_of_val(&run_with_future);
        drop(run_with_future);
        let serve_host_size =
            future_size_of(|(flag, log, bind, env, mode, out): ServeHostArgs<'_>| {
                serve_host(flag, log, bind, env, |builder| builder, mode, out)
            });
        let run_command_size = future_size_of(
            |(host, command, input, flags, env, writers): (
                &Host,
                &str,
                Input,
                &parse::Flags,
                &Environment,
                &mut Writers<'_>,
            )| run_command(host, command, input, flags, env, writers),
        );
        let forward_command_size = future_size_of(
            |(forward, workspace, command, input, flags, env, writers): (
                &dyn Forward,
                &Path,
                &str,
                Input,
                &parse::Flags,
                &Environment,
                &mut Writers<'_>,
            )| forward_command(forward, workspace, command, input, flags, env, writers),
        );
        let forward_batch_size = future_size_of(
            |(forward, workspace, request, writers): (
                &dyn Forward,
                &Path,
                BatchRequest<Value>,
                &mut Writers<'_>,
            )| forward_batch(forward, workspace, request, writers),
        );
        let run_batch_size = future_size_of(
            |(host, request, writers): (&Host, BatchRequest<Value>, &mut Writers<'_>)| {
                run_batch(host, request, writers)
            },
        );
        for (name, size) in [
            ("cli::run", run_size),
            ("cli::run_with", run_with_size),
            ("cli::serve_host", serve_host_size),
            ("cli::run_command", run_command_size),
            ("cli::run_batch", run_batch_size),
            ("cli::forward_command", forward_command_size),
            ("cli::forward_batch", forward_batch_size),
        ] {
            assert!(
                size <= 16 * 1024,
                "{name} future is {size} bytes; box heavy subcommand futures so Windows debug builds do not overflow the 1 MiB main thread stack"
            );
        }
    }

    #[tokio::test]
    async fn run_as_reports_embedder_name_version_and_usage_hints() {
        let environment = Environment::from_process();
        let mut out = Vec::<u8>::new();
        let code = run_as(
            "umbel-first-party",
            "0.1.0-preview.0",
            ["umbel-first-party", "--version"],
            &environment,
            &mut out,
            |builder| builder,
        )
        .await;
        assert_eq!(code, 0);
        assert_eq!(
            String::from_utf8(out).unwrap().trim(),
            "umbel-first-party 0.1.0-preview.0"
        );

        let mut err_out = Vec::<u8>::new();
        let err_code = run_as(
            "umbel-first-party",
            "0.1.0-preview.0",
            ["umbel-first-party", "call", "--yes"],
            &environment,
            &mut err_out,
            |builder| builder,
        )
        .await;
        assert_eq!(err_code, 1);
        let body = String::from_utf8(err_out).unwrap();
        assert!(
            body.contains("Run umbel-first-party call <command>"),
            "expected embedder name in usage suggestion, got: {body}"
        );

        let mut ext_out = Vec::<u8>::new();
        let ext_code = run_as(
            "umbel-first-party",
            "0.1.0-preview.0",
            ["umbel-first-party", "workspace"],
            &environment,
            &mut ext_out,
            |builder| builder,
        )
        .await;
        assert_eq!(ext_code, 1);
        let ext_body = String::from_utf8(ext_out).unwrap();
        assert!(
            ext_body.contains("umbel-first-party workspace <action>"),
            "expected embedder name in external projection error, got: {ext_body}"
        );
    }
}
