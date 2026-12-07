//! `umbel-todo`: the `umbel` command line with the todo plugin compiled in, for the todo example's
//! conformance suite (`--backend umbel`). Enable the plugin in `umbel.toml` with
//! `plugins.enabled = ["todo"]`. The reference hello plugin is in the catalog too and loads only
//! when `plugins.enabled` names it, so the external-client checks can serve both from one binary.
#![forbid(unsafe_code)]

use umbel::plugins::{Asset, CompiledPlugin, PluginCommand, PluginError, Services};

#[derive(Clone)]
struct CompiledTodo(umbel_plugin_todo::Todo);

impl CompiledPlugin for CompiledTodo {
    fn manifest(&self) -> &str {
        umbel_plugin_todo::MANIFEST
    }

    fn assets(&self) -> &'static [Asset] {
        umbel_plugin_todo::assets()
    }

    fn commands(&self, _services: Services) -> Result<Vec<PluginCommand>, PluginError> {
        Ok(self
            .0
            .commands()
            .into_iter()
            .map(|(definition, schema)| PluginCommand::definition(definition, schema))
            .collect())
    }
}

fn main() {
    umbel::cli::run_main(None, |builder: umbel::HostBuilder| {
        builder
            .with_compiled(CompiledTodo(umbel_plugin_todo::plugin()))
            .with_compiled(umbel::plugins::sdk(umbel_plugin_hello::plugin()))
    });
}
