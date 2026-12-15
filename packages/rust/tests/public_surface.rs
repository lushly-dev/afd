//! Tests covering the stable public surface guarantees (#1761):
//! - Domain-scoped typed errors implement `std::error::Error + Send + Sync + 'static`.
//! - `McpHttpService` wraps `rmcp`'s HTTP service behind an `afd`-owned type, and
//!   `afd::server::rmcp` is explicitly re-exported for callers who need `rmcp` directly.

use std::error::Error;
use std::fmt::{Debug, Display};

fn assert_error_type<E: Error + Display + Debug + Send + Sync + 'static>() {}

#[test]
fn core_error_types_implement_standard_error_traits() {
    assert_error_type::<afd::ActorKindParseError>();
    assert_error_type::<afd::CanonicalJsonError>();
    assert_error_type::<afd::ClockParseError>();
    assert_error_type::<afd::ContextError>();
    assert_error_type::<afd::DispatchError>();
    assert_error_type::<afd::IdempotencyStoreError>();
    assert_error_type::<afd::JournalError>();
    assert_error_type::<afd::MiddlewareError>();
    assert_error_type::<afd::RegistryError>();
}

#[cfg(feature = "journal-file-shared")]
#[test]
fn shared_journal_error_types_implement_standard_error_traits() {
    assert_error_type::<afd::JournalLockError>();
}

#[cfg(feature = "server")]
#[test]
fn server_error_types_and_http_service_surface() {
    use afd::server::{
        HttpOptions, McpHttpService, McpServer, ResourceSubscriptionError, ServerCard,
        ServerCardRepository, ServerError, SkillError,
    };
    use afd::CommandRegistry;
    use std::sync::Arc;

    assert_error_type::<ServerError>();
    assert_error_type::<SkillError>();
    assert_error_type::<ResourceSubscriptionError>();

    struct Dummy;

    #[async_trait::async_trait]
    impl afd::CommandHandler for Dummy {
        async fn execute(
            &self,
            _input: serde_json::Value,
            _context: afd::CommandContext,
        ) -> afd::CommandResult<serde_json::Value> {
            afd::success(serde_json::json!({}))
        }
    }

    // RegistryError converts cleanly into ServerError via `From`.
    let reg = CommandRegistry::new();
    let reg_err = reg
        .register(afd::CommandDefinition::new(
            "bad name",
            "Bad",
            vec![],
            Dummy,
        ))
        .unwrap_err();
    let server_err: ServerError = reg_err.into();
    assert!(!server_err.to_string().is_empty());
    assert!(server_err.source().is_some());

    // `McpHttpService` is an `afd`-owned Clone + Debug wrapper returned by `McpServer`.
    let card = ServerCard::new(
        "io.github.lushly-dev/surface",
        "Public surface check",
        "https://example.com/mcp",
    )
    .unwrap()
    .with_repository(
        ServerCardRepository::new("github", "https://github.com/lushly-dev/afd").unwrap(),
    );
    let server = McpServer::new(Arc::new(CommandRegistry::new()), "surface", "0.1.0")
        .with_server_card(card)
        .unwrap();
    assert_eq!(server.server_card().unwrap().path(), "/mcp/server-card");
    let service: McpHttpService = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap()
        .with_nested_mount();
    let cloned: McpHttpService = service.clone();
    assert!(format!("{cloned:?}").contains("McpHttpService"));

    // Explicit `afd::server::rmcp` re-export is reachable.
    let _info: afd::server::rmcp::model::InitializeResult =
        afd::server::rmcp::ServerHandler::get_info(&server);
}

#[cfg(feature = "server-auth")]
#[test]
fn server_auth_error_types_implement_standard_error_traits() {
    assert_error_type::<afd::server::auth::AuthConfigError>();
    assert_error_type::<afd::server::auth::JwksLoadError>();
}

#[tokio::test]
async fn clear_on_command_and_clear_on_error_remove_hooks() {
    use std::sync::{Arc, Mutex};

    struct HookProbe;

    #[async_trait::async_trait]
    impl afd::CommandHandler for HookProbe {
        async fn execute(
            &self,
            input: serde_json::Value,
            _context: afd::CommandContext,
        ) -> afd::CommandResult<serde_json::Value> {
            if input["mode"] == "panic" {
                panic!("boom");
            }
            afd::success(serde_json::json!({"ok": true}))
        }
    }

    let registry = afd::CommandRegistry::new();
    registry
        .register(afd::CommandDefinition::new(
            "hook-probe",
            "Probe hooks",
            vec![afd::CommandParameter::optional_string("mode", "Run mode")],
            HookProbe,
        ))
        .unwrap();

    let commands_seen = Arc::new(Mutex::new(0usize));
    let errors_seen = Arc::new(Mutex::new(0usize));
    let commands_hook = Arc::clone(&commands_seen);
    let errors_hook = Arc::clone(&errors_seen);
    registry.set_on_command(move |_, _, _| *commands_hook.lock().unwrap() += 1);
    registry.set_on_error(move |_| *errors_hook.lock().unwrap() += 1);

    registry
        .execute("hook-probe", serde_json::json!({}), None)
        .await;
    registry
        .execute("hook-probe", serde_json::json!({"mode": "panic"}), None)
        .await;
    assert_eq!(*commands_seen.lock().unwrap(), 1);
    assert_eq!(*errors_seen.lock().unwrap(), 1);

    registry.clear_on_command();
    registry.clear_on_error();

    registry
        .execute("hook-probe", serde_json::json!({}), None)
        .await;
    registry
        .execute("hook-probe", serde_json::json!({"mode": "panic"}), None)
        .await;
    assert_eq!(*commands_seen.lock().unwrap(), 1);
    assert_eq!(*errors_seen.lock().unwrap(), 1);
}
