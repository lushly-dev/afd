//! The scope gate (phase 5 specification, section 5.2): the host's middleware that decides, inside
//! the registry, every call a token narrows, by the same rules as the resolver
//! ([`super::scopes::ScopePolicy`]), on the validated input.
//!
//! It runs after the space check and the access check (section 6.3, layer 7), so every space of
//! the call is one the caller reads and its token grants a verb in: a missing scope it names is
//! one the caller could already learn. It is defence in depth behind the 403 before dispatch and
//! AFD's own check at execution, and the only check for a call that reaches the registry another
//! way (a nested call, an in-process caller with credentials). A call no token narrows (the CLI,
//! stdio, the library, a loopback caller) passes.

use std::collections::HashMap;
use std::sync::Arc;

use afd::{
    BoxFuture, CommandContext, CommandError, CommandMiddleware, CommandResult, MiddlewareNext,
    error_codes, failure,
};
use serde_json::{Value, json};

use super::scopes::{ScopePolicy, Verdict};
use crate::access::{Caller, Narrowing};
use crate::workspace::{AuthMode, Config};

/// `INSUFFICIENT_SCOPE` naming `missing` (section 10.5: `details.scopes`), as AFD words it, its
/// suggestion naming what this workspace's callers obtain to gain a scope: a token for
/// `http.public_url`, or in mode `gateway` a new assertion from the gateway (AFD's
/// `ProtectedResource::with_scope_source`, as the served server holds it there). In mode `oauth`,
/// `auth.scope_qualifier` prefixes each scope in both `details.scopes` and the suggestion (the
/// auth profiles specification, sections 2.2 and 3.3).
pub(crate) fn insufficient_scope(config: &Config, missing: &[String]) -> CommandError {
    let source = if config.auth.mode == AuthMode::Gateway {
        super::GATEWAY_SCOPE_SOURCE.to_owned()
    } else {
        format!(
            "a token for {}",
            config.http.public_url.as_deref().unwrap_or("this server")
        )
    };
    let scopes: Vec<String> = match config
        .auth
        .scope_qualifier
        .as_deref()
        .filter(|_| config.auth.mode == AuthMode::Oauth)
    {
        Some(qualifier) => missing
            .iter()
            .map(|scope| format!("{qualifier}{scope}"))
            .collect(),
        None => missing.to_vec(),
    };
    let suggestion = if scopes.is_empty() {
        format!("Obtain {source} that grants the scopes this call needs, then retry.")
    } else {
        format!(
            "Obtain {source} that also grants {}, then retry.",
            scopes.join(" ")
        )
    };
    CommandError::new(
        error_codes::INSUFFICIENT_SCOPE,
        "The access token lacks a scope this call needs",
    )
    .with_suggestion(suggestion)
    .with_details(HashMap::from([("scopes".to_owned(), json!(scopes))]))
    .with_retryable(false)
}

/// The scope gate over `policy`.
pub(crate) fn scope_gate(policy: Arc<ScopePolicy>) -> CommandMiddleware {
    Arc::new(
        move |name: String,
              input: std::sync::Arc<Value>,
              context: CommandContext,
              next: MiddlewareNext|
              -> BoxFuture<'static, CommandResult<Value>> {
            let config = policy.workspace().config();
            let caller = Caller::of(config, &context);
            let Narrowing::Token(held) = caller.narrowing() else {
                return next(context);
            };
            let held_text = caller.scope_text();
            let reads = |space: &str| {
                config
                    .spaces
                    .iter()
                    .find(|candidate| candidate.id.as_str() == space)
                    .is_some_and(|declared| caller.reads(config, declared))
            };
            let verdict = policy.decide(&name, &input, held, held_text, Some(&reads), false);
            match verdict {
                Verdict::Allowed => next(context),
                Verdict::Hidden => {
                    let error = policy.unknown_command(&name, &context, &|command| {
                        policy.visible(command, held, held_text, &reads)
                    });
                    Box::pin(async move { failure(error) })
                }
                Verdict::Missing(missing) => {
                    let error = insufficient_scope(config, &missing);
                    Box::pin(async move { failure(error) })
                }
                // The space and access checks refuse these first; should one get here, it is
                // refused with section 5.4's one answer, which names nothing.
                Verdict::Unreadable | Verdict::Undecided => {
                    Box::pin(async move { failure(crate::access::space_unavailable()) })
                }
            }
        },
    )
}

/// The hidden-instance check (phase 5 section 9.4; step 3's review), the first host middleware
/// after the event stamp: to a hosted caller a token narrows, a plugin command whose instance
/// serves no space the caller reads does not exist. Its call is answered exactly as AFD answers
/// an unknown name, before the space, access and scope checks could answer it otherwise, so the
/// instance hidden from the listings is not revealed by calling it.
///
/// Over MCP with filtered listings (`auth.filter_tools_by_scope`, the default), AFD answers such
/// a call itself, on every route and before validating its input, since Umbel's resolver says
/// the command is not `known` to the caller (AFD's M6, "Hidden commands"), so the call never
/// reaches this check. It still answers a call that reaches the registry with credentials
/// otherwise: over MCP with unfiltered listings (where `tools/list` names the instance's
/// commands anyway, and an invalid input gets `VALIDATION_ERROR` first), and an in-process
/// caller's.
pub(crate) fn hidden_check(policy: Arc<ScopePolicy>) -> CommandMiddleware {
    Arc::new(
        move |name: String,
              _input: std::sync::Arc<Value>,
              context: CommandContext,
              next: MiddlewareNext|
              -> BoxFuture<'static, CommandResult<Value>> {
            let config = policy.workspace().config();
            let caller = Caller::of(config, &context);
            let Narrowing::Token(held) = caller.narrowing() else {
                return next(context);
            };
            if !caller.gets_one_answer() {
                return next(context);
            }
            let reads = |space: &str| {
                config
                    .spaces
                    .iter()
                    .find(|candidate| candidate.id.as_str() == space)
                    .is_some_and(|declared| caller.reads(config, declared))
            };
            if !policy.hidden(&name, &reads) {
                return next(context);
            }
            let held_text = caller.scope_text();
            let error = policy.unknown_command(&name, &context, &|command| {
                policy.visible(command, held, held_text, &reads)
            });
            Box::pin(async move { failure(error) })
        },
    )
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    fn config(text: &str) -> Config {
        crate::workspace::ConfigFile::parse(text)
            .and_then(|file| file.into_config(std::path::Path::new("/w")))
            .unwrap()
    }

    #[test]
    fn the_suggestion_names_what_the_modes_callers_obtain() {
        let missing = ["umbel:write:main".to_owned()];
        let none = insufficient_scope(&config("config_version = 10\n"), &missing);
        assert!(
            none.suggestion
                .as_deref()
                .unwrap()
                .starts_with("Obtain a token for"),
            "{none:?}"
        );
        let gateway = config(
            "config_version = 10\n[principal]\nlocal_id = \"corp/ada\"\n[http]\npublic_url = \"https://h.test/mcp\"\nallowed_hosts = [\"h.test\"]\n[auth]\nmode = \"gateway\"\n[auth.namespaces.corp]\n[auth.gateway]\nalias = \"edge\"\nnamespace = \"corp\"\nissuer = \"https://g.example.com\"\nkeys = \"k.json\"\nmax_scopes = [\"umbel:read\"]\n",
        );
        let error = insufficient_scope(&gateway, &missing);
        let suggestion = error.suggestion.as_deref().unwrap();
        assert!(
            suggestion.contains("Umbel-Gateway-Assertion") && !suggestion.contains("token"),
            "{suggestion}"
        );
        assert!(suggestion.contains("umbel:write:main"), "{suggestion}");
    }

    #[test]
    fn insufficient_scope_qualifies_scopes_in_oauth_mode_only() {
        let missing = [
            "umbel:write:main".to_owned(),
            "umbel:approve:main".to_owned(),
        ];
        let oauth = config(
            "config_version = 10\n[principal]\nlocal_id = \"work/ada\"\n[http]\npublic_url = \"https://h.test/mcp\"\nallowed_hosts = [\"h.test\"]\n[auth]\nmode = \"oauth\"\nscope_qualifier = \"https://h.test/mcp/\"\n[auth.namespaces.work]\n[auth.issuers.as]\nissuer = \"https://as.example.com\"\nnamespace = \"work\"\n",
        );
        let error = insufficient_scope(&oauth, &missing);
        assert_eq!(
            error.details.as_ref().unwrap()["scopes"],
            json!([
                "https://h.test/mcp/umbel:write:main",
                "https://h.test/mcp/umbel:approve:main"
            ])
        );
        let suggestion = error.suggestion.as_deref().unwrap();
        assert!(
            suggestion.contains(
                "https://h.test/mcp/umbel:write:main https://h.test/mcp/umbel:approve:main"
            ),
            "{suggestion}"
        );

        let gateway = config(
            "config_version = 10\n[principal]\nlocal_id = \"corp/ada\"\n[http]\npublic_url = \"https://h.test/mcp\"\nallowed_hosts = [\"h.test\"]\n[auth]\nmode = \"gateway\"\nscope_qualifier = \"https://h.test/mcp/\"\n[auth.namespaces.corp]\n[auth.gateway]\nalias = \"edge\"\nnamespace = \"corp\"\nissuer = \"https://g.example.com\"\nkeys = \"k.json\"\nmax_scopes = [\"umbel:read\"]\n",
        );
        let gw_error = insufficient_scope(&gateway, &missing);
        assert_eq!(
            gw_error.details.as_ref().unwrap()["scopes"],
            json!(["umbel:write:main", "umbel:approve:main"])
        );
        assert!(
            !gw_error
                .suggestion
                .as_deref()
                .unwrap()
                .contains("https://h.test/mcp/umbel:"),
            "{:?}",
            gw_error.suggestion
        );

        let none = config(
            "config_version = 10\n[auth]\nmode = \"none\"\nscope_qualifier = \"https://h.test/mcp/\"\n",
        );
        let none_error = insufficient_scope(&none, &missing);
        assert_eq!(
            none_error.details.as_ref().unwrap()["scopes"],
            json!(["umbel:write:main", "umbel:approve:main"])
        );
        assert!(
            !none_error
                .suggestion
                .as_deref()
                .unwrap()
                .contains("https://h.test/mcp/umbel:"),
            "{:?}",
            none_error.suggestion
        );
    }
}
