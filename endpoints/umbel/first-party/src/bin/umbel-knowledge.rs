//! `umbel-knowledge`: the `umbel` command line with the `sources` and `knowledge` plugins compiled
//! in (decision D57). Enable them in `umbel.toml` with `plugins.enabled = ["sources",
//! "knowledge"]`; the stock `umbel` binary compiles in no plugin.
#![forbid(unsafe_code)]

fn main() {
    umbel::cli::run_main(None, |builder: umbel::HostBuilder| {
        builder
            .with_compiled(umbel::plugins::sdk(
                umbel_plugin_sources_filesystem::plugin(),
            ))
            .with_compiled(umbel::plugins::sdk(umbel_plugin_knowledge::plugin()))
    });
}
