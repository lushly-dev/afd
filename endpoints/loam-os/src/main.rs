//! `loam-os`: the Loam OS host, Umbel's command line with the `loamos` plugin compiled in and the
//! MCP server announced as `loam-os` (Umbel D206). Enable the plugin in the host's `umbel.toml`
//! with `plugins.enabled = ["loamos"]` and its configuration under `[plugins.loamos.config]`
//! (see `examples/umbel.toml`).
//!
//! `serve` builds the host here and runs the supervisor beside the server, as long-lived work of
//! `main` and not of a plugin handler (`loam_os_host::serve`). Every other verb is Umbel's command
//! line, which sends each call to that running server (`loam_os_host::forward`, M1 step 10) and
//! refuses one when no host serves the workspace.
#![forbid(unsafe_code)]

use std::io::Write;

use umbel::cli::{is_serve, run_forwarding, run_process};

/// Through `umbel::cli::run_process`, the runtime and bounded teardown every Umbel binary exits
/// through, so the runtime winds down before `atexit` destructors run (#4624).
fn main() {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    let serve = is_serve(args.iter().cloned());
    run_process(serve, move |environment, mut stdout| async move {
        if serve {
            match loam_os_host::serve::parse(&args) {
                // `serve` stops at Ctrl+C or SIGTERM itself (`loam_os_host::serve`). Boxed, as the
                // forwarding work below is: inline, the server's future made this closure's
                // future hundreds of KiB, built on the main thread's stack, past MSVC's default
                // 1 MiB in a debug build (#4523).
                Ok(options) => {
                    Box::pin(loam_os_host::serve::serve(
                        options,
                        &environment,
                        &mut stdout,
                    ))
                    .await
                }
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
            // The verbs that stay in this process (`help`, `docs`, `schema`, `workspace-doctor`
            // and Umbel's other operator commands) build the host as the server does, with no
            // supervisor; every other call goes to the server.
            let catalog = |builder: umbel::HostBuilder| {
                loam_os_host::install(
                    builder,
                    loam_os_host::plugin(),
                    loam_os_host::journal_policies(),
                )
            };
            let forwarder = loam_os_host::forward::Forwarder::default();
            Box::pin(run_forwarding(
                args,
                &environment,
                &mut stdout,
                catalog,
                &forwarder,
            ))
            .await
        }
    })
}
