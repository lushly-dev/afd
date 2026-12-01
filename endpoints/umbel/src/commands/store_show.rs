//! `store-show`: what a space's stores hold and how far its derived data has caught up.
//!
//! **In a hosted mode it is the operator's** (phase 5 section 9.3: "`store-show` head, CLI
//! only"): its head, applied revisions, segments and file sizes count what every principal
//! wrote, so it is registered for the CLI alone and its handler refuses any other caller, as
//! `workspace-doctor`'s does. Mode `none` is unchanged.

use super::store_common::{is_cli_human, space_property, view};
use super::{Builtin, blocking, expose_everywhere_but_the_palette, returns_object};
use crate::store::{Hub, command_error};
use crate::workspace::Workspace;
use afd::{CommandContext, CommandDefinition, CommandHandler, CommandResult, failure, success};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::Arc;
use umbel_store::SpaceCounts;

struct Handler {
    workspace: Arc<Workspace>,
    stores: Hub,
}

fn counts_json(counts: &SpaceCounts) -> Value {
    json!({
        "documents": counts.documents,
        "records": counts.records,
        "changes": counts.changes,
        "chunks": counts.chunks,
        "nodes": counts.nodes,
        "edges": counts.edges,
    })
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if let Some(refused) = super::operator_only(&self.workspace, &context, "store-show") {
            return failure(refused);
        }
        let is_operator = crate::access::is_operator(&context);
        if crate::backends::has_backend_config(self.workspace.config()) && !is_operator {
            return failure(
                afd::CommandError::new(
                    afd::error_codes::COMMAND_NOT_EXPOSED,
                    "store-show is CLI-only and operator-only when PostgreSQL backends are configured",
                )
                .with_suggestion("Run `umbel call store-show` at the host's command line.")
                .with_retryable(false),
            );
        }
        let (space, filter) = match view(&self.workspace, &input, &context) {
            Ok(view) => view,
            Err(error) => return failure(error),
        };
        let totals = is_cli_human(&context);
        let backend_instance = self
            .workspace
            .config()
            .backends
            .backend_of(&space)
            .to_owned();
        let now = context.clock().now();
        let stores = Arc::clone(&self.stores);
        let space = space.to_string();
        let shown = blocking(move || {
            let fail = |e: umbel_store::StoreError| {
                if is_operator {
                    command_error(&e)
                } else {
                    let sanitized = crate::store::sanitize_store_error(e);
                    let mut cmd = command_error(&sanitized);
                    if matches!(
                        sanitized,
                        umbel_store::StoreError::EpochMissing { .. }
                            | umbel_store::StoreError::Corrupt(_)
                    ) {
                        cmd.details = None;
                    }
                    cmd
                }
            };
            let space_stores = stores.space(&space).map_err(&fail)?;
            let show = space_stores.admin.show(&filter, totals).map_err(&fail)?;
            let mut data = json!({
                "space": show.space,
                "backend": show.backend.as_str(),
                "storeVersion": show.store_version,
                "schemaVersion": show.schema_version,
                "head": show.head,
                "counts": counts_json(&show.counts),
                "index": {
                    "applied": show.index.applied,
                    "schema": show.index.schema,
                    "segments": show.index.segments,
                },
                "graph": { "applied": show.graph_applied },
                "files": {
                    "databaseBytes": show.database_bytes,
                    "walBytes": show.wal_bytes,
                    "indexBytes": show.index.bytes,
                },
            });
            if let Some(ref all) = show.totals {
                data["totals"] = counts_json(all);
            }
            data["memory"] = super::store_memory::show(
                space_stores.memory.as_ref(),
                &show.memory,
                &filter,
                totals,
                now,
            )?;
            // Section 7.3: backend instance, server, certification, epochs, and honest erasure
            // horizon are strictly operator-only.
            if is_operator {
                data["backendInstance"] = json!(backend_instance);
                #[cfg(feature = "store-postgres")]
                if let Some(pg_info) = stores.pg_space_show_info(&space).map_err(fail)? {
                    data["erasureHorizon"] = pg_info.erasure_horizon;
                    data["server"] = json!(pg_info.server);
                    data["certification"] = json!({
                        "scope": pg_info.certification.scope.as_str(),
                        "at": pg_info.certification.at,
                        "suiteVersion": pg_info.certification.suite_version,
                        "groups": pg_info.certification.groups,
                        "cases": pg_info.certification.cases,
                    });
                    data["epochs"] = json!({
                        "current": pg_info.epochs.current_epoch,
                        "live": pg_info.epochs.live_epochs,
                        "rowsBelowCurrent": pg_info.epochs.rows_below_current,
                    });
                    data["idCacheSize"] = json!(pg_info.id_cache_size);
                    data["frozen"] = json!(pg_info.epochs.frozen);
                    data["retired"] = json!(pg_info.epochs.retired);
                }
            }
            Ok(data)
        })
        .await;
        match shown {
            Ok(data) => success(data),
            Err(error) => failure(error),
        }
    }
}

/// `store-show`.
pub(crate) fn store_show(workspace: Arc<Workspace>, stores: Hub) -> Builtin {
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
        "store-show",
        "What a space's stores hold: the head revision, the counts the caller can read, how far the index and the graph have caught up, and the memory store's counts and key file",
        vec![],
        Handler { workspace, stores },
    )
    .with_category("store")
    .with_returns(returns_object(
        "space, backend, storeVersion, schemaVersion, head, counts, index, graph, files, memory, and totals for a person at the CLI",
    ))
    .with_expose(expose);
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": { "space": space_property() },
            "additionalProperties": false,
        }),
    }
}
