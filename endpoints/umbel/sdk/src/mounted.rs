//! `serve_mounted` (feature `mounted`): the plugin as a stdio MCP server.
//!
//! There is no host. The plugin's own manifest (`Plugin::manifest`, the compiled build's) names
//! the commands, their schemas and the default packs; each becomes one tool of an
//! `afd::server::McpServer` with the individual tool strategy, alongside AFD's bootstrap commands
//! (`afd-help`, `afd-docs`, `afd-schema`) and `McpServer`'s built-in `afd-detail` / `afd-call`, so
//! both Umbel's mounted loader and AFD hosts that discover through `afd-help` and `afd-detail`
//! (such as Loam) can mount the server directly. `Cx` answers from built-in defaults: `config` is
//! the configuration schema's defaults; `pack_read` and `pack_list` read the default packs in
//! `assets()`; `clock` and `random` come from the AFD command context; `log` writes to stderr;
//! `events` alone answers `NotGranted`. `call().space` is the input's `space` argument as given,
//! with no resolution.

use std::io;
use std::path::{Component, Path};
use std::sync::Arc;

use afd::server::{McpServer, ToolStrategy};
use afd::{
    CommandContext, CommandDefinition, CommandHandler, CommandRegistry, CommandResult,
    ExposeOptions,
};
use async_trait::async_trait;
use serde_json::{Map, Value};

use crate::{
    Asset, CallContext, ClockServices, ConfigServices, ContentServices, ContentWriteServices, Cx,
    DeriveServices, DocumentServices, DocumentWriteServices, EventServices, GraphServices,
    GraphWriteServices, HostError, IndexServices, IndexWriteServices, Level, LogServices,
    MaintenanceServices, MemoryServices, MemoryWriteServices, PackServices, Plugin, RandomServices,
    ReaderServices, RecordServices, RecordWriteServices,
};

/// One manifest command, as the server needs it.
struct Spec {
    name: String,
    description: String,
    schema: Value,
    mutation: bool,
}

/// What the services of every call share.
struct Shared {
    config: Value,
    /// `(pack id, directory)`.
    packs: Vec<(String, String)>,
    assets: &'static [Asset],
}

/// Serve `plugin` as an MCP server on stdio until the client disconnects.
///
/// # Errors
/// An unreadable manifest, or the server failing to start or to serve.
pub async fn serve_mounted(plugin: impl Plugin) -> io::Result<()> {
    let server = mounted_server(plugin).map_err(io::Error::other)?;
    server.serve_stdio().await.map_err(io::Error::other)
}

/// The MCP server [`serve_mounted`] serves, for a host that wants another transport (the tests
/// serve it over Streamable HTTP).
///
/// # Errors
/// A manifest that cannot be read, a schema file it names that is not in `assets()`, or a
/// command the registry refuses.
pub fn mounted_server(plugin: impl Plugin) -> Result<McpServer, String> {
    let manifest: toml::Table = plugin
        .manifest()
        .parse()
        .map_err(|error: toml::de::Error| format!("the manifest is not valid TOML: {error}"))?;
    let assets = plugin.assets();
    let (title, version) = identity(&manifest);
    let shared = Arc::new(Shared {
        config: config_defaults(&manifest, assets)?,
        packs: packs(&manifest),
        assets,
    });
    let plugin = Arc::new(plugin);
    let registry = Arc::new(CommandRegistry::new());
    for spec in commands(&manifest, assets)? {
        let mut definition = CommandDefinition::new(
            &spec.name,
            &spec.description,
            vec![],
            Handler {
                plugin: Arc::clone(&plugin),
                name: spec.name.clone(),
                shared: Arc::clone(&shared),
            },
        )
        .with_expose(
            ExposeOptions::new()
                .with_palette(false)
                .with_mcp(true)
                .with_agent(true)
                .with_cli(true),
        );
        definition = definition.with_mutation(spec.mutation);
        registry
            .register_with_schema(definition, spec.schema)
            .map_err(|error| error.to_string())?;
    }
    afd::register_bootstrap_commands(&registry).map_err(|error| error.to_string())?;
    Ok(McpServer::new(registry, title, version).with_tool_strategy(ToolStrategy::Individual))
}

fn identity(manifest: &toml::Table) -> (String, String) {
    let plugin = manifest.get("plugin").and_then(toml::Value::as_table);
    let text = |key: &str, default: &str| {
        plugin
            .and_then(|table| table.get(key))
            .and_then(toml::Value::as_str)
            .unwrap_or(default)
            .to_owned()
    };
    (text("id", "umbel-plugin"), text("version", "0.0.0"))
}

/// Why `path` is not a path that stays inside the plugin: the host's rule (`lexical_problem` in
/// its `plugins/files.rs`), which this crate cannot depend on.
fn path_problem(path: &str) -> Option<&'static str> {
    if path.is_empty() {
        return Some("is empty");
    }
    if path.contains(['\\', '\0']) {
        return Some("must use / separators and no NUL");
    }
    if path.starts_with('/') {
        return Some("must be relative, not absolute");
    }
    Path::new(path)
        .components()
        .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
        .then_some("must not contain `..` or a drive")
}

/// `path` without `.` segments, repeated separators and a trailing `/`, as the host reads it.
fn normalize(path: &str) -> String {
    path.split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>()
        .join("/")
}

fn asset<'a>(assets: &'a [Asset], path: &str) -> Result<&'a [u8], String> {
    if let Some(problem) = path_problem(path) {
        return Err(format!("the manifest names `{path}`, which {problem}"));
    }
    let wanted = normalize(path);
    assets
        .iter()
        .find(|asset| asset.path == wanted)
        .map(|asset| asset.bytes)
        .ok_or_else(|| format!("the manifest names `{path}`, which the plugin does not embed"))
}

/// A schema given as a path into `assets()` or as an inline table.
fn schema(value: &toml::Value, assets: &[Asset]) -> Result<Value, String> {
    match value {
        toml::Value::String(path) => serde_json::from_slice(asset(assets, path)?)
            .map_err(|error| format!("`{path}` is not JSON: {error}")),
        table @ toml::Value::Table(_) => {
            serde_json::to_value(table).map_err(|error| format!("an inline schema: {error}"))
        }
        _ => Err("a schema must be a path or an inline table".to_owned()),
    }
}

fn commands(manifest: &toml::Table, assets: &[Asset]) -> Result<Vec<Spec>, String> {
    let Some(entries) = manifest.get("commands").and_then(toml::Value::as_array) else {
        return Ok(Vec::new());
    };
    entries
        .iter()
        .map(|entry| {
            let table = entry
                .as_table()
                .ok_or_else(|| "a [[commands]] entry is not a table".to_owned())?;
            let text = |key: &str| {
                table
                    .get(key)
                    .and_then(toml::Value::as_str)
                    .map(str::to_owned)
                    .ok_or_else(|| format!("a [[commands]] entry has no `{key}`"))
            };
            let mutation = table
                .get("effects")
                .and_then(toml::Value::as_array)
                .is_some_and(|effects| effects.iter().any(|e| e.as_str() != Some("inspect")));
            Ok(Spec {
                name: text("name")?,
                description: text("description")?,
                schema: schema(
                    table
                        .get("input_schema")
                        .ok_or_else(|| "a [[commands]] entry has no `input_schema`".to_owned())?,
                    assets,
                )?,
                mutation,
            })
        })
        .collect()
}

/// The configuration schema's defaults, for a configuration that sets nothing.
fn config_defaults(manifest: &toml::Table, assets: &[Asset]) -> Result<Value, String> {
    let Some(path) = manifest
        .get("config")
        .and_then(toml::Value::as_table)
        .and_then(|table| table.get("schema"))
    else {
        return Ok(Value::Object(Map::new()));
    };
    let schema = schema(path, assets)?;
    let mut config = Value::Object(Map::new());
    apply_defaults(&schema, &mut config);
    Ok(config)
}

/// Insert each property's `default` where the value has none, down through nested objects, as the
/// host does (`apply_defaults` in its `plugins/config.rs`).
fn apply_defaults(schema: &Value, value: &mut Value) {
    let (Some(properties), Value::Object(map)) =
        (schema.get("properties").and_then(Value::as_object), value)
    else {
        return;
    };
    for (key, sub) in properties {
        if !map.contains_key(key)
            && let Some(default) = sub.get("default")
        {
            map.insert(key.clone(), default.clone());
        }
        if let Some(inner) = map.get_mut(key) {
            apply_defaults(sub, inner);
        }
    }
}

fn packs(manifest: &toml::Table) -> Vec<(String, String)> {
    manifest
        .get("packs")
        .and_then(toml::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let table = entry.as_table()?;
            Some((
                table.get("id")?.as_str()?.to_owned(),
                normalize(table.get("path")?.as_str()?),
            ))
        })
        .collect()
}

struct Services {
    shared: Arc<Shared>,
    context: CommandContext,
}

fn not_granted<T>(grant: &str) -> Result<T, HostError> {
    Err(HostError::NotGranted(format!(
        "the grant `{grant}` is not available to a plugin built as a mounted server"
    )))
}

impl Services {
    fn pack_directory(&self, pack: &str) -> Result<&str, HostError> {
        self.shared
            .packs
            .iter()
            .find(|(id, _)| id == pack)
            .map(|(_, directory)| directory.as_str())
            .ok_or_else(|| HostError::NotFound(format!("no pack `{pack}`")))
    }
}

impl ConfigServices for Services {
    fn config(&self) -> Result<Value, HostError> {
        Ok(self.shared.config.clone())
    }
}

impl LogServices for Services {
    fn log(&self, level: Level, message: &str) {
        eprintln!("[{level:?}] {message}");
    }
}

impl PackServices for Services {
    fn pack_list(&self, pack: &str) -> Result<Vec<String>, HostError> {
        let directory = format!("{}/", self.pack_directory(pack)?);
        let mut names: Vec<_> = self
            .shared
            .assets
            .iter()
            .filter_map(|asset| asset.path.strip_prefix(&directory).map(str::to_owned))
            .collect();
        names.sort();
        Ok(names)
    }

    fn pack_read(&self, pack: &str, path: &str) -> Result<Vec<u8>, HostError> {
        let directory = self.pack_directory(pack)?;
        if let Some(problem) = path_problem(path) {
            return Err(HostError::Invalid(format!(
                "the path `{path}` {problem}: it must stay inside the pack"
            )));
        }
        let full = format!("{directory}/{path}");
        asset(self.shared.assets, &full)
            .map(<[u8]>::to_vec)
            .map_err(|_| HostError::NotFound(format!("the pack `{pack}` has no file `{path}`")))
    }
}

impl EventServices for Services {
    fn events(
        &self,
        _space: Option<&str>,
        _after: Option<&str>,
        _limit: u32,
    ) -> Result<Value, HostError> {
        not_granted("events")
    }
}

impl ClockServices for Services {
    fn now_ms(&self) -> Result<i64, HostError> {
        Ok(self.context.clock().now())
    }
}

impl RandomServices for Services {
    fn random(&self) -> Result<f64, HostError> {
        Ok(self.context.random().next())
    }
}

// A mounted server is outside the host: it has no store, so every store family answers its
// default, `NotGranted`.
impl ContentServices for Services {}
impl ContentWriteServices for Services {}
impl DocumentServices for Services {}
impl DocumentWriteServices for Services {}
impl RecordServices for Services {}
impl RecordWriteServices for Services {}
impl IndexServices for Services {}
impl IndexWriteServices for Services {}
impl GraphServices for Services {}
impl GraphWriteServices for Services {}
impl DeriveServices for Services {}
impl MaintenanceServices for Services {}
impl ReaderServices for Services {}
impl MemoryServices for Services {}
impl MemoryWriteServices for Services {}

struct Handler<P: Plugin> {
    plugin: Arc<P>,
    name: String,
    shared: Arc<Shared>,
}

#[async_trait]
impl<P: Plugin> CommandHandler for Handler<P> {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let call = CallContext {
            command: self.name.clone(),
            trace_id: context.trace_id.clone().unwrap_or_default(),
            // The argument as given: a mounted server has no host to resolve it.
            space: input
                .get("space")
                .and_then(Value::as_str)
                .map(str::to_owned),
            spaces: Vec::new(),
            output_budget: None,
            actor_kind: String::new(),
            actor_id: None,
            on_behalf_of: None,
            interface: "mcp".to_owned(),
            // A mounted server is outside the host, which attests nothing to it.
            pipeline: None,
            person: false,
            equivalents: Vec::new(),
            sealed_positions: false,
            delegation_chain: Vec::new(),
            person_decision: None,
            person_check: None,
            preview_page: None,
            host_task: None,
            dispatch_id: None,
        };
        let services = Services {
            shared: Arc::clone(&self.shared),
            context,
        };
        let plugin = Arc::clone(&self.plugin);
        let name = self.name.clone();
        let joined = tokio::task::spawn_blocking(move || {
            let mut cx = Cx::new(call, services);
            plugin.handle(&name, input, &mut cx)
        })
        .await;
        match joined {
            Ok(outcome) => serde_json::from_value::<CommandResult<Value>>(outcome.into_value())
                .unwrap_or_else(|error| {
                    afd::failure(
                        afd::CommandError::new(
                            "PLUGIN_RESULT_INVALID",
                            format!(
                                "the plugin returned something that is not a CommandResult: {error}"
                            ),
                        )
                        .with_suggestion("The plugin failed; report it to its author.")
                        .with_retryable(false),
                    )
                }),
            Err(error) if error.is_panic() => std::panic::resume_unwind(error.into_panic()),
            Err(error) => afd::failure(
                afd::CommandError::new(
                    afd::error_codes::INTERNAL_ERROR,
                    format!("the plugin command `{}` was cancelled: {error}", self.name),
                )
                .with_suggestion("Retry the command.")
                .with_retryable(true),
            ),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    const ASSETS: &[Asset] = &[
        Asset {
            path: "schemas/config.json",
            bytes: br#"{
                "properties": {
                    "greeting": { "default": "Hello" },
                    "limits": {
                        "default": { "tags": 9 },
                        "properties": {
                            "tags": { "default": 3 },
                            "notes": { "default": 5 }
                        }
                    },
                    "absent": { "properties": { "inner": { "default": 1 } } }
                }
            }"#,
        },
        Asset {
            path: "packs/starter/z.txt",
            bytes: b"z",
        },
        Asset {
            path: "packs/starter/pack.toml",
            bytes: b"",
        },
        Asset {
            path: "packs/starter/data/file.txt",
            bytes: b"hi",
        },
    ];

    fn services() -> Services {
        let manifest: toml::Table = r#"
            config = { schema = "./schemas/config.json" }
            packs = [{ id = "starter", path = "./packs/starter/" }]
        "#
        .parse()
        .unwrap();
        Services {
            shared: Arc::new(Shared {
                config: config_defaults(&manifest, ASSETS).unwrap(),
                packs: packs(&manifest),
                assets: ASSETS,
            }),
            context: CommandContext::default(),
        }
    }

    #[test]
    fn config_defaults_fill_nested_objects_as_the_host_does() {
        assert_eq!(
            services().config().unwrap(),
            json!({ "greeting": "Hello", "limits": { "tags": 9, "notes": 5 } })
        );
    }

    #[test]
    fn pack_paths_are_normalised_and_refused_as_the_host_does() {
        let services = services();
        assert_eq!(
            services.pack_list("starter").unwrap(),
            ["data/file.txt", "pack.toml", "z.txt"]
        );
        for path in ["data/file.txt", "./data/file.txt", "data/.//file.txt"] {
            assert_eq!(
                services.pack_read("starter", path).unwrap(),
                b"hi",
                "{path}"
            );
        }
        for path in [
            "",
            "/data/file.txt",
            "../file.txt",
            "data\\file.txt",
            "data\0",
        ] {
            assert!(
                matches!(
                    services.pack_read("starter", path),
                    Err(HostError::Invalid(_))
                ),
                "{path:?}"
            );
        }
        assert!(matches!(
            services.pack_read("starter", "data/none.txt"),
            Err(HostError::NotFound(_))
        ));
        assert!(matches!(
            services.pack_read("none", "a\\b"),
            Err(HostError::NotFound(_))
        ));
    }
}
