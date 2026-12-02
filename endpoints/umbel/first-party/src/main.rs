//! `umbel-first-party`: the `umbel` command line with the seven first-party plugins compiled in,
//! `sources`, `knowledge`, `memory`, `context`, `components`, `curator` and `ideas` (decisions
//! D57, D80, D90, D151 and D173). Enable
//! them in `umbel.toml` with `plugins.enabled` and allow their write grants for a space; the stock
//! `umbel` binary compiles in no plugin. It is what `umbel-hook` runs by default.
#![forbid(unsafe_code)]

use std::io::Write;

use umbel::cli::{Environment, is_serve, run_as};

#[tokio::main]
async fn main() {
    let environment = Environment::from_process();
    // In a test build (`umbel`'s `testkit` feature), the hold plugin too, which only a workspace
    // that enables it serves (phase 5 step 12's exit test).
    let catalog = |builder: umbel::HostBuilder| {
        umbel::cli::with_test_plugins(builder)
            .with_compiled(umbel::plugins::sdk(
                umbel_plugin_sources_filesystem::plugin(),
            ))
            .with_compiled(umbel::plugins::sdk(umbel_plugin_knowledge::plugin()))
            .with_compiled(umbel::plugins::sdk(umbel_plugin_memory::plugin()))
            .with_compiled(umbel::plugins::sdk(umbel_plugin_context::plugin()))
            .with_compiled(umbel::plugins::sdk(umbel_plugin_components::plugin()))
            .with_compiled(umbel::plugins::sdk(umbel_plugin_curator::plugin()))
            .with_compiled(umbel::plugins::sdk(umbel_plugin_ideas::plugin()))
    };
    // Not `.lock()`: `umbel serve --stdio` writes JSON-RPC through the same stdout from another
    // thread (the same reasoning as the stock binary's `main`).
    let mut stdout = std::io::stdout();
    let code = {
        let mut work = Box::pin(run_as(
            "umbel-first-party",
            env!("CARGO_PKG_VERSION"),
            std::env::args_os(),
            &environment,
            &mut stdout,
            catalog,
        ));
        if is_serve(std::env::args_os()) {
            work.await
        } else {
            tokio::select! {
                code = &mut work => code,
                _ = tokio::signal::ctrl_c() => 130,
            }
        }
    };
    let _ = stdout.flush();
    std::process::exit(code);
}
