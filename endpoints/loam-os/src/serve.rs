//! The binary's `serve`: the host built here rather than in Umbel's command line, so `main` holds
//! the sealed host and runs the [supervisor](crate::supervisor) and the [reaper](crate::reaper)
//! beside its server (the
//! proposal's [What Umbel and AFD need]: "the binary builds the host itself"). Every other verb
//! is Umbel's command line, which sends its calls here ([`crate::forward`]).
//!
//! A `serve` of either transport holds `state/loamos/host.lock` while it lives and is refused while
//! another host holds it, so a workspace has one host. Serving plain HTTP in `auth.mode = "none"`
//! also writes where the host listens to `state/loamos/server.json` once it is bound, and removes
//! it when it stops.
//!
//! It takes `[--workspace <dir>] [--log <filter>] serve (--http [--bind <addr>] [--print-token] |
//! --stdio)`, the subset of `umbel serve` a Loam OS host uses; anything else is refused with what
//! it does take. `--log` sets the workspace's log filter as Umbel's does, but Umbel's log output
//! is installed by its own command line, which this one is not, so the host logs only its own
//! lines to standard error (`supervisor` and `reaper` refusals, the listening line).
//!
//! [What Umbel and AFD need]: ../../docs/features/active/loam-os/loam-os.proposal.md#what-umbel-and-afd-need

use std::ffi::OsString;
use std::io::Write;
use std::path::PathBuf;

use umbel::HostBuilder;
use umbel::cli::Environment;
use umbel::workspace::{Overrides, Workspace, discover};

/// How the host serves.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Transport {
    /// MCP over HTTP, on the workspace's `http.bind` or `--bind`.
    Http {
        /// `--bind`.
        bind: Option<String>,
        /// `--print-token`: the loopback token on standard output once listening.
        print_token: bool,
    },
    /// MCP over standard input and output.
    Stdio,
}

/// A `serve` command line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServeArgs {
    /// `--workspace`.
    pub workspace: Option<PathBuf>,
    /// `--log`.
    pub log: Option<String>,
    /// The transport.
    pub transport: Transport,
}

/// How long requests in flight get after a stop, as Umbel's own `serve` gives them.
const GRACE: std::time::Duration = std::time::Duration::from_secs(10);

const USAGE: &str = "loam-os [--workspace <dir>] [--log <filter>] serve (--http [--bind <addr>] [--print-token] | --stdio)";

/// Read `args` (the program's name first) as a `serve` command line.
///
/// # Errors
/// What is wrong with it, with the usage.
pub fn parse(args: &[OsString]) -> Result<ServeArgs, String> {
    let mut words = args
        .iter()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned());
    let mut workspace = None;
    let mut log = None;
    let mut serving = false;
    let mut http = false;
    let mut stdio = false;
    let mut bind = None;
    let mut print_token = false;
    while let Some(word) = words.next() {
        let (flag, inline) = match word.split_once('=') {
            Some((flag, value)) if flag.starts_with("--") => {
                (flag.to_owned(), Some(value.to_owned()))
            }
            _ => (word.clone(), None),
        };
        let mut value = |name: &str| {
            inline
                .clone()
                .or_else(|| words.next())
                .ok_or_else(|| format!("{name} needs a value; usage: {USAGE}"))
        };
        match (serving, flag.as_str()) {
            (false, "--workspace" | "-w") => workspace = Some(PathBuf::from(value("--workspace")?)),
            (false, "--log") => log = Some(value("--log")?),
            (false, "serve") => serving = true,
            (true, "--http") => http = true,
            (true, "--stdio") => stdio = true,
            (true, "--bind") => bind = Some(value("--bind")?),
            (true, "--print-token") => print_token = true,
            (_, other) => {
                return Err(format!("`{other}` is not taken here; usage: {USAGE}"));
            }
        }
    }
    let transport = match (serving, http, stdio) {
        (true, true, false) => Transport::Http { bind, print_token },
        (true, false, true) if bind.is_none() && !print_token => Transport::Stdio,
        _ => return Err(format!("choose exactly one transport; usage: {USAGE}")),
    };
    Ok(ServeArgs {
        workspace,
        log,
        transport,
    })
}

fn failed(code: &str, message: &str, suggestion: &str) -> i32 {
    failed_error(afd::CommandError::new(code, message).with_suggestion(suggestion))
}

fn failed_error(error: afd::CommandError) -> i32 {
    let result = afd::failure::<()>(error);
    let line = serde_json::to_string(&result).unwrap_or_else(|_| "null".to_owned());
    let _ = writeln!(std::io::stderr(), "{line}");
    1
}

/// Until the process is told to stop: Ctrl-C, or `SIGTERM` on Unix (systemd and launchd stop a
/// service with it).
async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = term.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

/// Build the host as [`crate::install`] does, with a supervisor, and serve it until stopped:
/// the exit code, 0 after a clean stop.
pub async fn serve(args: ServeArgs, environment: &Environment, out: &mut dyn Write) -> i32 {
    let located = match discover(
        args.workspace.as_deref(),
        environment.workspace.as_ref(),
        &environment.cwd,
    ) {
        Ok(located) => located,
        Err(error) => {
            let error = umbel::HostError::from(error);
            return failed(
                error.code(),
                error.message(),
                "Pass --workspace <dir> naming a directory that holds umbel.toml.",
            );
        }
    };
    let bind = match &args.transport {
        Transport::Http { bind, .. } => bind.clone(),
        Transport::Stdio => None,
    };
    let overrides = Overrides {
        http_bind: bind,
        log_filter: args.log.clone(),
        http_person_bind: None,
    }
    .or(environment.overrides.clone());
    let workspace = match Workspace::open_located(&located, &overrides) {
        Ok(workspace) => workspace,
        Err(error) => {
            let error = umbel::HostError::from(error);
            return failed(
                error.code(),
                error.message(),
                "Run loam-os workspace-doctor to see what is wrong with the workspace.",
            );
        }
    };
    // One host to a workspace, whichever its transport: callers reach the one that holds the
    // lock (M1 step 10). It is held until this function returns, or the process ends.
    let state = workspace.layout().state_dir();
    let _lock = match crate::forward::lock_host(&state) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            let at = crate::forward::listening(&state).map_or_else(String::new, |listening| {
                format!(" (process {} at {})", listening.pid, listening.address)
            });
            return failed(
                "SERVER_START_FAILED",
                &format!("a loam-os host already serves this workspace{at}"),
                "Call that host with loam-os call, or stop its service before serving again.",
            );
        }
        Err(error) => {
            return failed(
                "SERVER_START_FAILED",
                &format!(
                    "{} cannot be locked: {error}",
                    crate::forward::lock_file(&state).display()
                ),
                "Check the workspace's state directory is writable.",
            );
        }
    };
    // The proxy and the supervisor are `main`'s, long-lived beside the server: every step's
    // network goes through the proxy (M1 step 6).
    let proxy = std::sync::Arc::new(crate::network::Proxy::default());
    let (supervision, supervisor) = crate::supervisor::supervision(proxy);
    // The reaper is `main`'s too, and chooses from the plugin's own records: one handle, so a
    // read never meets a write's rename.
    let records: std::sync::Arc<dyn crate::records::Records> =
        std::sync::Arc::new(crate::records::FileRecords::in_state(&state));
    let reaper = crate::reaper::Reaper::new(std::sync::Arc::clone(&records));
    let builder = crate::install(
        HostBuilder::from_workspace(workspace),
        crate::plugin()
            .with_supervision(supervision)
            .with_records(records),
        crate::journal_policies(),
    );
    let host = match builder.seal() {
        Ok(host) => host,
        Err(error) => {
            return failed(
                error.code(),
                error.message(),
                "Run loam-os workspace-doctor to see what is wrong with the workspace.",
            );
        }
    };
    if let Err(error) = host.check_backends_at_start() {
        return failed_error(error.to_command_error());
    }
    if let Err(error) = host.repair_events() {
        return failed(
            error.code(),
            error.message(),
            "Run loam-os workspace-doctor to see what is wrong with the workspace.",
        );
    }
    // The rebuild at the start comes before the first call (M1 step 7), so no caller reads a run
    // the restart left `running` that the rebuild would settle, and no reaper or prune acts on
    // records the rebuild has yet to settle. Then the supervisor and the reaper together: either
    // ending ends the server, as the supervisor alone did.
    let mut supervisor = supervisor;
    // Each long-lived future boxed: inline, they made this function's own future and frame some
    // hundreds of KiB in a debug build, past MSVC's default 1 MiB main-thread stack (#4523).
    Box::pin(supervisor.start(&host)).await;
    let supervising = async {
        tokio::select! {
            () = Box::pin(supervisor.run(&host)) => {}
            () = Box::pin(reaper.run(&host)) => {}
        }
    };
    match args.transport {
        Transport::Stdio => {
            let shutdown = async {
                tokio::select! {
                    () = supervising => {}
                    () = stop_signal() => {}
                }
            };
            match Box::pin(host.serve_stdio_until(shutdown)).await {
                Ok(()) => 0,
                Err(error) => failed_error(error.to_command_error()),
            }
        }
        Transport::Http { print_token, .. } => {
            if print_token && host.workspace().config().auth.mode.is_hosted() {
                return failed(
                    "SERVER_START_FAILED",
                    "--print-token prints the loopback token of auth.mode = \"none\", which grants nothing in a hosted mode",
                    "Leave out --print-token: a hosted mode's callers get access tokens from its authorization server.",
                );
            }
            let server = match host.http_server() {
                Ok(server) => server,
                Err(error) => {
                    return failed_error(error.to_command_error());
                }
            };
            let address = host.workspace().config().http.bind;
            let listener = match tokio::net::TcpListener::bind(address).await {
                Ok(listener) => listener,
                Err(error) => {
                    return failed(
                        "SERVER_START_FAILED",
                        &format!("binding {address} failed: {error}"),
                        "Choose another address with --bind (port 0 picks a free one), or stop the process using this one.",
                    );
                }
            };
            let bound = listener.local_addr().unwrap_or(address);
            // The command line speaks plain HTTP with the loopback token, so a host it cannot
            // speak to (TLS, or a hosted mode) says nowhere that it listens.
            let config = host.workspace().config();
            let mut announced = None;
            if !server.is_tls() && !config.auth.mode.is_hosted() {
                match crate::forward::announce(&state, bound, &config.http.path) {
                    Ok(announcement) => announced = Some(announcement),
                    Err(error) => {
                        return failed(
                            "SERVER_START_FAILED",
                            &format!(
                                "{} cannot be written: {error}",
                                crate::forward::server_file(&state).display()
                            ),
                            "Check the workspace's state directory is writable.",
                        );
                    }
                }
            }
            eprintln!(
                "loam-os listening on http://{bound}{} (token in {}), with its supervisor and reaper",
                host.workspace().config().http.path,
                host.workspace().layout().http_token().display()
            );
            if print_token {
                match host.workspace().http_token() {
                    Ok(token) => {
                        let _ = writeln!(out, "{token}");
                        let _ = out.flush();
                    }
                    Err(error) => {
                        let error = umbel::HostError::from(error);
                        return failed(
                            error.code(),
                            error.message(),
                            "Check the workspace's state directory is writable.",
                        );
                    }
                }
            }
            let (stop, stopped) = tokio::sync::watch::channel(false);
            let until = async move {
                let mut stopped = stopped;
                let _ = stopped.wait_for(|stop| *stop).await;
            };
            let mut serving = Box::pin(server.serve(listener, until));
            tokio::select! {
                result = &mut serving => match result {
                    Ok(()) => 0,
                    Err(error) => failed("SERVER_START_FAILED", &format!("the HTTP server failed: {error}"), "Check the address and the workspace, then serve again."),
                },
                () = supervising => 0,
                () = stop_signal() => {
                    // No new caller is sent here once the listener stops; as Umbel's own `serve`,
                    // requests in flight get a grace to finish.
                    drop(announced.take());
                    let _ = stop.send(true);
                    let _ = tokio::time::timeout(GRACE, &mut serving).await;
                    0
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(words: &[&str]) -> Vec<OsString> {
        std::iter::once("loam-os")
            .chain(words.iter().copied())
            .map(OsString::from)
            .collect()
    }

    #[test]
    fn serve_takes_the_flags_a_host_uses_and_refuses_the_rest() {
        assert_eq!(
            parse(&args(&[
                "--workspace",
                "/w",
                "serve",
                "--http",
                "--bind",
                "127.0.0.1:7420"
            ])),
            Ok(ServeArgs {
                workspace: Some(PathBuf::from("/w")),
                log: None,
                transport: Transport::Http {
                    bind: Some("127.0.0.1:7420".to_owned()),
                    print_token: false
                },
            })
        );
        assert_eq!(
            parse(&args(&["serve", "--stdio"])).map(|args| args.transport),
            Ok(Transport::Stdio)
        );
        assert_eq!(
            parse(&args(&[
                "--workspace=/w",
                "serve",
                "--http",
                "--print-token"
            ]))
            .map(|args| args.workspace),
            Ok(Some(PathBuf::from("/w")))
        );
        for bad in [
            &["serve"][..],
            &["serve", "--http", "--stdio"],
            &["serve", "--stdio", "--bind", "x"],
            &["serve", "--http", "--metrics-bind", "x"],
            &["--format", "text", "serve", "--http"],
        ] {
            assert!(parse(&args(bad)).is_err(), "{bad:?}");
        }
    }
}
