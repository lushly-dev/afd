---
"lushly-botcore": minor
---

### Added

- **One plugin loader, `botcore.plugin.load_plugins`, with a plugin API version (#1795).** `build_host`, `build_namespace` and the global registry all load plugins through it, and `botcore` exports it with `LoadedPlugins` and `BOTCORE_PLUGIN_API`. A plugin declares the API it was written against as `botcore_plugin_api` (an int; none is read as 1), and the loader refuses one newer than `BOTCORE_PLUGIN_API` (1), before reading its configuration, instead of letting it fail later on a missing method (`plugin_api_problem` says why). Each plugin registers into its own `PluginRegistry`, merged (`PluginRegistry.merge`) only when `register()` returns and nothing in it clashes, CLI and MCP identity included, so a refused plugin leaves no registration behind. Where every installed plugin loads, a plugin that fails to import, is refused, or raises from `configure()` or `register()` is logged, left out and recorded (`LoadedPlugins.failures`, `botcore.registry.plugin_failures`); a host that names its plugins still refuses on any failure.

### Changed

- **`build_namespace` leaves out a plugin whose CLI or MCP name conflicts with an earlier one** (by entry-point name) instead of raising, and the global registry gives every plugin Botcore's own identity.

### Fixed

- **A broken plugin no longer breaks every `botcore` subcommand (#1795).** The CLI's group callback imported and registered every installed plugin before any subcommand ran, without `configure()` or any containment, so a plugin whose optional dependency was missing broke `botcore disk-reclaim`. Its own subcommands now load no plugin; `get_client()` fills the global registry on first use (`botcore.registry.load_registry`, under a lock, and again on the next call if a load raises) with Botcore's core commands and the plugins that load. That also fixes `docs_preflight`, whose pipeline went through a client whose registry held none of the docs commands.
- **botcore-teams reports `DISPATCH_UNAVAILABLE`** when Botcore's registry cannot load, rather than raising.
- **botcore-factory requires `lushly-botcore>=0.13.0`**, the release whose APIs it uses, rather than `>=0.7.0`, and declares `botcore_plugin_api = 1`.
