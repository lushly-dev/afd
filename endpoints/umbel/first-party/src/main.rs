//! `umbel-first-party`: the `umbel` command line with the seven first-party plugins compiled in,
//! `sources`, `knowledge`, `memory`, `context`, `components`, `curator` and `ideas` (decisions
//! D57, D80, D90, D151 and D173). Enable
//! them in `umbel.toml` with `plugins.enabled` and allow their write grants for a space; the stock
//! `umbel` binary compiles in no plugin. It is what `umbel-hook` runs by default.
#![forbid(unsafe_code)]

fn main() {
    umbel::cli::run_main(
        Some(("umbel-first-party", env!("CARGO_PKG_VERSION"))),
        |builder: umbel::HostBuilder| {
            // In a test build (`umbel`'s `testkit` feature), the hold plugin too, which only a
            // workspace that enables it serves (phase 5 step 12's exit test).
            umbel::cli::with_test_plugins(builder)
                .with_server_identity("umbel-first-party", env!("CARGO_PKG_VERSION"))
                .with_release_tag(concat!("umbel-v", env!("CARGO_PKG_VERSION")))
                .with_compiled(umbel::plugins::sdk(
                    umbel_plugin_sources_filesystem::plugin(),
                ))
                .with_compiled(umbel::plugins::sdk(umbel_plugin_knowledge::plugin()))
                .with_compiled(umbel::plugins::sdk(umbel_plugin_memory::plugin()))
                .with_compiled(umbel::plugins::sdk(umbel_plugin_context::plugin()))
                .with_compiled(umbel::plugins::sdk(umbel_plugin_components::plugin()))
                .with_compiled(umbel::plugins::sdk(umbel_plugin_curator::plugin()))
                .with_compiled(umbel::plugins::sdk(umbel_plugin_ideas::plugin()))
        },
    );
}
