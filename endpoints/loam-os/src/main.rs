//! `loam-os`: the Loam OS host, Umbel's command line with the `loamos` plugin compiled in and the
//! MCP server announced as `loam-os` (Umbel D206). Enable the plugin in the host's `umbel.toml`
//! with `plugins.enabled = ["loamos"]` and its configuration under `[plugins.loamos.config]`
//! (see `examples/umbel.toml`).
//!
//! `serve` builds the host here and runs the supervisor beside the server, as long-lived work of
//! `main` and not of a plugin handler (`loam_os_host::serve`); every other verb is Umbel's command
//! line, whose process runs no supervisor, so `run-start` there is refused until M1 step 10
//! forwards it to the server.
#![forbid(unsafe_code)]

use std::io::Write;

use umbel::cli::{Environment, is_serve, run};

#[tokio::main]
async fn main() {
    let environment = Environment::from_process();
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    // Not `.lock()`: `serve --stdio` writes JSON-RPC through the same stdout from another
    // thread (as Umbel's own binaries do).
    let mut stdout = std::io::stdout();
    let code = if is_serve(args.iter().cloned()) {
        match loam_os_host::serve::parse(&args) {
            Ok(serve) => loam_os_host::serve::serve(serve, &environment, &mut stdout).await,
            Err(message) => {
                let result = afd::failure::<()>(
                    afd::CommandError::new("INVALID_INPUT", message)
                        .with_suggestion("Run loam-os serve --http or loam-os serve --stdio."),
                );
                let line = serde_json::to_string(&result).unwrap_or_else(|_| "null".to_owned());
                let _ = writeln!(std::io::stderr(), "{line}");
                1
            }
        }
    } else {
        // The plugin keeps its records in the workspace's state, and the host journals each of
        // its commands by its policy (Umbel D224), reported live by `host-status`.
        let catalog = |builder: umbel::HostBuilder| {
            loam_os_host::install(
                builder,
                loam_os_host::plugin(),
                loam_os_host::journal_policies(),
            )
        };
        let mut work = Box::pin(run(args, &environment, &mut stdout, catalog));
        tokio::select! {
            code = &mut work => code,
            _ = tokio::signal::ctrl_c() => 130,
        }
    };
    let _ = stdout.flush();
    std::process::exit(code);
}
