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
        let (space, filter) = match view(&self.workspace, &input, &context) {
            Ok(view) => view,
            Err(error) => return failure(error),
        };
        let totals = is_cli_human(&context);
        let now = context.clock().now();
        let stores = Arc::clone(&self.stores);
        let space = space.to_string();
        let shown = blocking(move || {
            let stores = stores.space(&space).map_err(|e| command_error(&e))?;
            let fail = |e: umbel_store::StoreError| command_error(&e);
            let show = stores.admin.show(&filter, totals).map_err(fail)?;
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
                stores.memory.as_ref(),
                &show.memory,
                &filter,
                totals,
                now,
            )?;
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
    let expose = if workspace.config().auth.mode.is_hosted() {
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
