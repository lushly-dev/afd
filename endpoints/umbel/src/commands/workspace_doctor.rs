//! `workspace-doctor`: the checks of specification section 2, on a sealed host.
//!
//! [`doctor::run`](crate::doctor::run) reports the registry-independent checks and `skip`s the
//! two that need a registry; this command runs the same checks and then fills those two in.
//!
//! **In a hosted mode it is the operator's** (phase 5 sections 4.7 and 6.1; amendment from step
//! 2c): the report names the workspace's path, its files, its issuers, the variables that hold
//! its secrets and its operator, which no remote caller may learn. It is registered for the CLI
//! alone there, so MCP neither lists nor serves it, and its handler refuses any caller but the
//! CLI's (transport `cli`, authentication `process`) whatever route reached it.

use super::{Builtin, empty_input, expose_everywhere_but_the_palette, returns_object};
use crate::doctor::{self, AuthInputs, Check, CheckStatus};
use crate::host::RESERVED_VERBS;
use crate::plugins::{
    CompiledCatalog, LoadedPlugins, config_checks_check, first_class_check, loaded_check,
    pack_checks_check, pipelines_check,
};
use crate::store::Hub;
use crate::surfaces::{self, FirstClassPlan};
use crate::workspace::{Located, Workspace};
use afd::{CommandContext, CommandDefinition, CommandHandler, CommandRegistry, CommandResult};
use async_trait::async_trait;
use serde_json::Value;
use std::sync::{Arc, OnceLock, Weak};

struct Handler {
    workspace: Arc<Workspace>,
    registry: Weak<CommandRegistry>,
    first_class: Arc<OnceLock<Vec<String>>>,
    plan: Arc<OnceLock<FirstClassPlan>>,
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
    catalog: Arc<CompiledCatalog>,
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    stores: Hub,
    #[cfg_attr(
        not(any(feature = "store-embedded", feature = "store-postgres")),
        allow(dead_code)
    )]
    meaning: Arc<crate::meaning::MeaningHub>,
    #[cfg(feature = "auth")]
    auth_environment: crate::auth::fetch::AuthEnvironment,
}

/// `COMMAND_NOT_EXPOSED` for a caller other than the operator in a hosted mode.
fn operator_only() -> afd::CommandError {
    afd::CommandError::new(
        afd::error_codes::COMMAND_NOT_EXPOSED,
        "workspace-doctor is the operator's in a hosted mode",
    )
    .with_suggestion("Run umbel workspace doctor at the host's command line.")
    .with_retryable(false)
}

/// Whether the workspace's `umbel.toml`, as it is on disk now, asks for a hosted mode.
fn file_is_hosted(workspace: &Workspace) -> bool {
    std::fs::read_to_string(workspace.layout().config_file())
        .ok()
        .and_then(|text| crate::workspace::ConfigFile::parse(&text).ok())
        .and_then(|file| file.auth_mode().ok())
        .is_some_and(crate::workspace::AuthMode::is_hosted)
}

/// The commands with `person.mcp` of the loaded plugins (manifest version 5).
fn person_mcp(loaded: &LoadedPlugins) -> Vec<String> {
    loaded
        .instances
        .iter()
        .filter_map(|instance| instance.manifest.as_ref())
        .flat_map(|manifest| manifest.commands.iter())
        .filter(|command| command.person.is_some_and(|person| person.mcp.is_some()))
        .map(|command| command.name.clone())
        .collect()
}

impl Handler {
    fn mcp_surface(&self, registry: &Arc<CommandRegistry>) -> Check {
        let first_class = self.first_class.get().cloned().unwrap_or_default();
        // The live registry already has the context commands, so none are passed here; the
        // server's announced identity and the plugins' instructions do not change what validates,
        // so Umbel's own identity and no paragraph serve.
        match surfaces::mcp::build_server(
            registry,
            &self.workspace,
            &first_class,
            &[],
            &[],
            None,
            &surfaces::mcp::ServerIdentity::default(),
        ) {
            Ok(_) => Check::pass(
                "mcp.surface",
                format!(
                    "the first-class set ({}) validates against the registry",
                    first_class.join(", ")
                ),
            ),
            Err(error) => Check::fail("mcp.surface", error.message(), error.suggestion()),
        }
    }

    fn cli_verbs(registry: &CommandRegistry) -> Check {
        let clashes: Vec<String> = registry
            .list()
            .iter()
            .filter(|command| {
                let first = command.name.split('-').next().unwrap_or_default();
                RESERVED_VERBS.contains(&first)
            })
            .map(|command| command.name.clone())
            .collect();
        if clashes.is_empty() {
            Check::pass("cli.verbs", "no command starts with a reserved CLI verb")
        } else {
            Check::fail(
                "cli.verbs",
                format!(
                    "{} start with a reserved CLI verb ({})",
                    clashes.join(", "),
                    RESERVED_VERBS.join(", ")
                ),
                "Rename the commands so that their first word is not a reserved CLI verb.",
            )
        }
    }
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, _input: Value, context: CommandContext) -> CommandResult<Value> {
        // Hosted by the configuration this host sealed, or by the file the report will read: a
        // mode-`none` host whose umbel.toml was since edited to a hosted mode reports a hosted
        // profile too, and that report is the operator's as well.
        let is_operator = crate::access::is_operator(&context);
        if (self.workspace.config().auth.mode.is_hosted()
            || file_is_hosted(&self.workspace)
            || crate::backends::has_backend_config(self.workspace.config()))
            && !is_operator
        {
            return afd::failure(operator_only());
        }
        // AFD's timer started before this handler: the plugins' own checks get their deadline
        // from here, as a compiled call does from its start, so the report answers before it.
        let start = tokio::time::Instant::now();
        let registry = self.registry.upgrade();
        let first_class_ready = self.first_class.get().is_some();
        let inspection = async {
            let workspace = Arc::clone(&self.workspace);
            let catalog = Arc::clone(&self.catalog);
            let auth = AuthInputs {
                #[cfg(feature = "auth")]
                environment: self.auth_environment.clone(),
                person_mcp: self.loaded.get().map(|loaded| person_mcp(loaded)),
                now_ms: context.clock.as_ref().map(|clock| clock.now()),
                hide_backends: !is_operator,
                loaded_plugin_digests: self
                    .loaded
                    .get()
                    .map(|loaded| loaded.artifact_digests.clone()),
                workspace: Some(Arc::clone(&self.workspace)),
            };
            #[cfg_attr(
                not(any(feature = "store-embedded", feature = "store-postgres")),
                allow(unused_mut)
            )]
            let mut report = crate::store::store_blocking(move || {
                doctor::inspect_with(
                    Ok(Located {
                        root: workspace.root().to_path_buf(),
                        found_by: workspace.found_by(),
                    }),
                    Some(&catalog),
                    &auth,
                )
            })
            .await
            .unwrap_or_else(|_| doctor::run_with_catalog(self.workspace.root(), &self.catalog));
            #[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
            {
                let stores = Arc::clone(&self.stores);
                let workspace = Arc::clone(&self.workspace);
                let meaning = Arc::clone(&self.meaning);
                let now = context.clock().now();
                let loaded = self.loaded.get().cloned();
                let knowledge_index = registry
                    .as_ref()
                    .is_some_and(|registry| registry.get("knowledge-index").is_some());
                let found = crate::store::store_blocking(move || {
                    let mut found: Vec<Check> = super::store_doctor_checks(
                        &workspace,
                        &stores,
                        loaded.as_deref(),
                        knowledge_index,
                    )
                    .into();
                    found.extend(super::store_memory_checks(&workspace, &stores, now));
                    if let Some(loaded) = &loaded {
                        found.extend(super::store_record_checks(
                            &workspace, &stores, loaded, &meaning,
                        ));
                    }
                    found
                })
                .await;
                if let Ok(found) = found {
                    for found in found {
                        if let Some(check) = report.checks.iter_mut().find(|c| c.id == found.id) {
                            *check = found;
                        }
                    }
                }
            }
            report
        };
        // The plugins' own checks are compiled-plugin code: they take D204's turns, and run
        // beside the inspection, so a slow inspection does not use up their time.
        let plugin_checks = async {
            match self.loaded.get() {
                Some(loaded) if registry.is_some() => {
                    let gate = self.workspace.compiled_gate();
                    let deadline = gate.check_deadline(&context, start);
                    let (packs, config) = tokio::join!(
                        pack_checks_check(loaded, gate.turns(), deadline),
                        config_checks_check(loaded, gate.turns(), deadline),
                    );
                    (Some(packs), Some(config))
                }
                _ => (None, None),
            }
        };
        let (mut report, (pack_checks, config_checks)) = tokio::join!(inspection, plugin_checks);
        if let Some(registry) = registry {
            let mut pack_checks = pack_checks;
            let mut config_checks = config_checks;
            for check in &mut report.checks {
                if check.status != CheckStatus::Skip {
                    continue;
                }
                match check.id.as_str() {
                    "mcp.surface" if first_class_ready => *check = self.mcp_surface(&registry),
                    "cli.verbs" => *check = Self::cli_verbs(&registry),
                    "plugins.loaded" => {
                        if let Some(loaded) = self.loaded.get() {
                            *check = loaded_check(loaded);
                        }
                    }
                    "plugins.first_class" => {
                        if let Some(plan) = self.plan.get() {
                            *check = first_class_check(plan);
                        }
                    }
                    "plugins.pipelines" => {
                        if let Some(loaded) = self.loaded.get() {
                            *check = pipelines_check(loaded);
                        }
                    }
                    "plugins.pack_checks" => {
                        if let Some(found) = pack_checks.take() {
                            *check = found;
                        }
                    }
                    "plugins.config_checks" => {
                        if let Some(found) = config_checks.take() {
                            *check = found;
                        }
                    }
                    _ => {}
                }
            }
        }
        report.into_result()
    }
}

/// `workspace-doctor`: exposed everywhere but the palette in mode `none`, and to the CLI alone in
/// a hosted mode.
#[allow(clippy::too_many_arguments)]
pub(crate) fn workspace_doctor(
    workspace: Arc<Workspace>,
    registry: Weak<CommandRegistry>,
    first_class: Arc<OnceLock<Vec<String>>>,
    plan: Arc<OnceLock<FirstClassPlan>>,
    loaded: Arc<OnceLock<Arc<LoadedPlugins>>>,
    catalog: Arc<CompiledCatalog>,
    stores: Hub,
    meaning: Arc<crate::meaning::MeaningHub>,
    #[cfg(feature = "auth")] auth_environment: crate::auth::fetch::AuthEnvironment,
) -> Builtin {
    let expose = if workspace.config().auth.mode.is_hosted()
        || crate::backends::has_backend_config(workspace.config())
    {
        afd::ExposeOptions::new()
            .with_palette(false)
            .with_mcp(false)
            .with_agent(false)
            .with_cli(true)
    } else {
        expose_everywhere_but_the_palette()
    };
    let definition = CommandDefinition::new(
        "workspace-doctor",
        "Check this workspace: configuration, state, keys, the lock, the journal, the HTTP and MCP settings",
        vec![],
        Handler {
            workspace,
            registry,
            first_class,
            plan,
            loaded,
            catalog,
            stores,
            meaning,
            #[cfg(feature = "auth")]
            auth_environment,
        },
    )
    .with_category("workspace")
    .with_returns(returns_object(
        "workspace, foundBy, healthy and checks (id, status, message, suggestion)",
    ))
    .with_expose(expose);
    Builtin {
        definition,
        schema: empty_input(),
    }
}
