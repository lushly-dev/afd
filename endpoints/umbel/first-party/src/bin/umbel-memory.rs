//! `umbel-memory`: the `umbel` command line with the `memory` plugin compiled
//! in (decisions D57 and D80). Enable it in `umbel.toml` with `plugins.enabled = ["memory"]` and
//! allow its `memory_write` grant for a space; the stock `umbel` binary compiles in no plugin.
#![forbid(unsafe_code)]

fn main() {
    umbel::cli::run_main(None, |builder: umbel::HostBuilder| {
        builder.with_compiled(umbel::plugins::sdk(umbel_plugin_memory::plugin()))
    });
}
