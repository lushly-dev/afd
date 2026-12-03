//! `store-rebind`: CLI-only, operator-only command that rebinds `umbel_keyring.state_binding` and
//! `<state>.deployment_instances` (`authority:fence`) to the configured PostgreSQL `@state` primary
//! after HA failover/promotion or an intentional endpoint change.

use std::sync::Arc;

#[cfg(feature = "store-postgres")]
use afd::success;
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    failure,
};
use async_trait::async_trait;
use serde_json::{Value, json};

#[cfg(feature = "store-postgres")]
use super::blocking;
use super::{Builtin, returns_object, validation_error};
#[cfg(not(feature = "store-postgres"))]
use crate::store::codes;
#[cfg(feature = "store-postgres")]
use crate::store::command_error;
use crate::workspace::Workspace;

struct RebindHandler {
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    workspace: Arc<Workspace>,
}

fn rebind_cli_operator_only() -> CommandError {
    CommandError::new(
        afd::error_codes::COMMAND_NOT_EXPOSED,
        "store-rebind is CLI-only and operator-only",
    )
    .with_suggestion(
        "Run `umbel store rebind --state` (or `umbel call store-rebind state=true`) at the host's command line.",
    )
    .with_retryable(false)
}

#[async_trait]
impl CommandHandler for RebindHandler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(rebind_cli_operator_only());
        }
        let state_flag = input.get("state").and_then(Value::as_bool).unwrap_or(false);
        if !state_flag {
            return failure(validation_error(
                "store-rebind requires state=true (--state)".to_owned(),
                "Pass `--state` (or `state=true`) to rebind the PostgreSQL keyring's authoritative @state primary after HA failover, promotion, or an endpoint change.",
            ));
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            failure(
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "This umbel binary was built without the store-postgres feature",
                )
                .with_suggestion(
                    "Rebuild umbel with `--features store-postgres` to rebind PostgreSQL @state authority.",
                )
                .with_retryable(false),
            )
        }
        #[cfg(feature = "store-postgres")]
        {
            let workspace = Arc::clone(&self.workspace);
            match blocking(move || rebind_state_database(&workspace).map_err(|e| command_error(&e)))
                .await
            {
                Ok(data) => success(data),
                Err(error) => failure(error),
            }
        }
    }
}

/// `store-rebind`: CLI-only, operator-only command that rebinds `umbel_keyring.state_binding` and
/// `<state>.deployment_instances` (`authority:fence`) to the configured PostgreSQL `@state` primary
/// after HA failover/promotion or an intentional endpoint change.
pub(crate) fn store_rebind(workspace: Arc<Workspace>) -> Builtin {
    let definition = CommandDefinition::new(
        "store-rebind",
        "Rebind the PostgreSQL keyring's authoritative @state primary after HA failover, promotion, or an intentional endpoint change (CLI-only, operator-only)",
        vec![],
        RebindHandler { workspace },
    )
    .with_category("store")
    .with_returns(returns_object(
        "rebound, backend, schema, systemIdentifier, database and endpoint",
    ))
    .as_mutation()
    .with_expose(
        ExposeOptions::new()
            .with_palette(false)
            .with_mcp(false)
            .with_agent(false)
            .with_cli(true),
    );
    Builtin {
        definition,
        schema: json!({
            "type": "object",
            "properties": {
                "state": {
                    "type": "boolean",
                    "description": "Rebind the configured PostgreSQL @state backend as authoritative on the PostgreSQL keyring"
                }
            },
            "required": ["state"],
            "additionalProperties": false,
        }),
    }
}

#[cfg(feature = "store-postgres")]
fn rebind_state_database(workspace: &Workspace) -> Result<Value, umbel_store::StoreError> {
    use umbel_store::StoreError;
    use umbel_store_postgres::{
        NAMING_KEY, PgAdminConnection, PgStateContext, STATE_SPACE_NAME, SchemaName,
        space_schema_exists,
    };

    use crate::backends::postgres::{
        admin_connect_config, check_separation_preserving_source, connect_backend_runtime,
        find_backend, map_keyring_unavailable, open_keyring,
    };
    use crate::workspace::KeyringConfig;

    let config = workspace.config();
    let root = workspace.root();
    let Some(state_backend_id) = config.backends.state.as_deref() else {
        return Err(StoreError::Invalid(
            "store-rebind --state requires `[deployment] state = \"<backend>\"` to be configured"
                .to_owned(),
        ));
    };
    let Some(KeyringConfig::Postgres {
        connection: ref kr_conn,
        ..
    }) = config.backends.keyring
    else {
        return Err(StoreError::Invalid(
            "store-rebind --state requires [keyring] kind = \"postgres\" (D149)".to_owned(),
        ));
    };
    let kr_admin_cfg = admin_connect_config(
        root,
        kr_conn,
        15_000,
        config.store.lock_timeout_ms,
        "keyring",
    )
    .map_err(|err| match err {
        StoreError::Invalid(detail) => StoreError::Invalid(format!(
            "store-rebind --state requires `[keyring] admin_user` (with `admin_password_file` or `admin_password_env` if password auth is used): {detail}"
        )),
        other => other,
    })?;
    let backend = find_backend(config, state_backend_id)?;
    let pool = connect_backend_runtime(config, root, backend)?;
    let server = pool.probe_server_info()?;
    umbel_store_postgres::check_server_support(&server, umbel_store_postgres::today_utc())?;
    let role_report = pool.check_runtime_role()?;
    if !role_report.is_ok() {
        return Err(StoreError::Invalid(format!(
            "runtime role `{}` on backend `{state_backend_id}` is over-privileged: {}",
            backend.connection.user,
            role_report.violations().join("; ")
        )));
    }
    pool.check_pooling()?;
    let _ = umbel_store_postgres::check_schema_version(&pool)?;

    let opened_kr = open_keyring(config, root, false).map_err(map_keyring_unavailable)?;
    let Some(kr_pool) = &opened_kr.pg_pool else {
        return Err(StoreError::Invalid(
            "store-rebind --state requires a PostgreSQL keyring".to_owned(),
        ));
    };
    check_separation_preserving_source(&pool, kr_pool)?;
    crate::backends::cert::verify_backend_certification(
        &pool,
        &opened_kr.keyring,
        &server,
        umbel_store::conformance::CertificationScope::Full,
    )
    .map_err(|err| match err {
        crate::backends::cert::CertFailure::Uncertified { reason } => StoreError::Invalid(format!(
            "{}: {reason}",
            crate::store::codes::STORE_BACKEND_UNCERTIFIED
        )),
        crate::backends::cert::CertFailure::Tampered { reason } => StoreError::Corrupt(reason),
        crate::backends::cert::CertFailure::KeyringUnavailable { reason } => StoreError::Invalid(
            format!("{}: {reason}", crate::store::codes::KEYRING_UNAVAILABLE),
        ),
        crate::backends::cert::CertFailure::Store(err) => err,
    })?;

    let naming_key = opened_kr
        .keyring
        .load_long_lived_key(NAMING_KEY)
        .map_err(map_keyring_unavailable)?;
    let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
    if !space_schema_exists(&pool, &state_schema)? {
        return Err(StoreError::Invalid(format!(
            "{}: @state schema `{}` is not initialized on backend `{state_backend_id}`",
            crate::store::codes::STORE_SCHEMA_OUTDATED,
            state_schema.as_str()
        )));
    }

    let ctx = PgStateContext::new(
        pool,
        Arc::clone(&opened_kr.keyring),
        backend.id.clone(),
        state_schema.clone(),
        backend.rotate_hours,
    );
    let keyring_admin =
        PgAdminConnection::connect(kr_admin_cfg).map_err(map_keyring_unavailable)?;
    let report = ctx
        .key_admin()
        .bind_state_database_admin_report(&keyring_admin)?;

    tracing::warn!(
        backend = %state_backend_id,
        schema = %state_schema.as_str(),
        system_identifier = %report.system_identifier,
        database = %report.database,
        endpoint = %report.endpoint,
        timeline_id = report.timeline_id,
        fence_seq = report.fence_seq,
        preserved_active_move = report.preserved_active_move,
        "operator rebound authoritative @state database binding"
    );

    Ok(json!({
        "rebound": true,
        "backend": state_backend_id,
        "schema": state_schema.as_str(),
        "systemIdentifier": report.system_identifier,
        "database": report.database,
        "endpoint": report.endpoint,
        "timelineId": report.timeline_id,
        "fenceSeq": report.fence_seq,
        "preservedActiveMove": report.preserved_active_move,
    }))
}
