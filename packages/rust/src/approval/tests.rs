//! The approval gate: policies, the middleware and its token.

use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use super::token::{base64url_decode, base64url_encode, canonical_json, hmac_sha256};
use super::*;
use crate::canonical::js_number;
use crate::{
    error_codes, fixed_clock, success, Actor, ActorKind, CommandDefinition, CommandHandler,
    CommandParameter, CommandRegistry, CommandResult, ManualClock,
};

const SECRET: &str = "test-approval-secret-0123456789abcdef";
const OTHER_SECRET: &str = "another-approval-secret-0123456789abcdef";
/// 2026-10-26T12:00:00.000Z
const START: i64 = 1_793_016_000_000;

/// Issued by TypeScript's `createApprovalMiddleware` with [`SECRET`] at [`START`] for
/// `todo-delete`, [`ts_input`] and [`agent`] (label `x`).
const TS_TOKEN: &str = "afdap1.eyJjIjoidG9kby1kZWxldGUiLCJpIjoiUm9CLWw1UHdtNkNkVnExQzNST3N5bG5WZmRwLTg2QmxKLVkycVpwQWlVSSIsImEiOiJpeUNTdElYTjUxQV9ndC1CZ1VRZFZyUy10ZU54YU5ER1Z5ZW1fX3VmczVFIiwiaWF0IjoxNzkzMDE2MDAwMDAwLCJleHAiOjE3OTMwMTYzMDAwMDAsIm4iOiJodWo0YTQtbmZkOXVZRmZ6Z0R1dFFBIn0.A2P1Bt8puCGai9lqYVR-5nemw3nKo4Fhjt42zSBGrKU";
/// The same, for `todo-delete` with `{ "id": 1 }` and no actor.
const TS_TOKEN_NO_ACTOR: &str = "afdap1.eyJjIjoidG9kby1kZWxldGUiLCJpIjoicUVsNlc3ZWYycWd0TjhUQ2o4b3JQQ0NtRkdfUGJ2WmI2UkM1MVFOcGZLVSIsImEiOiJvUHJDMDZTUkl6ZEtPNlUxR3F4T0pqbmEtT3pRc251SjVkOUpibUtFQS1jIiwiaWF0IjoxNzkzMDE2MDAwMDAwLCJleHAiOjE3OTMwMTYzMDAwMDAsIm4iOiJrOVlpXzc2MElqNERPYWFZam9GT1N3In0.jiR4ZS8yLRc1Ok2P9jTpc5T3wt4ev4qCl1O9Zv2LDDs";

fn ts_input() -> Value {
    json!({ "id": 42, "hard": false, "note": "é\u{2028}\u{1}\"\\", "tags": ["a", { "z": 1.5, "b": 1e21 }] })
}

fn agent() -> Actor {
    Actor::new(ActorKind::Agent)
        .with_id("advisor")
        .with_on_behalf_of("user-1")
}

struct Counting(Arc<AtomicUsize>);

#[async_trait]
impl CommandHandler for Counting {
    async fn execute(&self, input: Value, _: CommandContext) -> CommandResult<Value> {
        self.0.fetch_add(1, Ordering::SeqCst);
        success(input)
    }
}

struct Harness {
    registry: CommandRegistry,
    clock: ManualClock,
    handled: Arc<AtomicUsize>,
}

impl Harness {
    async fn call(
        &self,
        name: &str,
        input: Value,
        context: CommandContext,
    ) -> CommandResult<Value> {
        self.registry.execute(name, input, Some(context)).await
    }

    /// Call as [`agent`], with `token` as the approval evidence when given.
    async fn agent_call(
        &self,
        name: &str,
        input: Value,
        token: Option<&str>,
    ) -> CommandResult<Value> {
        let mut context = CommandContext::new().with_actor(agent());
        if let Some(token) = token {
            context = context.with_approval(token);
        }
        self.call(name, input, context).await
    }

    fn handled(&self) -> usize {
        self.handled.load(Ordering::SeqCst)
    }
}

/// A registry with a gated `todo-delete` and `todo-purge` and an ungated `todo-list`.
fn setup_with(
    policy: ApprovalPolicy,
    configure: impl FnOnce(ApprovalMiddlewareOptions) -> ApprovalMiddlewareOptions,
) -> Harness {
    setup_signed(SECRET, policy, configure)
}

/// [`setup_with`], signing with `secret`.
fn setup_signed(
    secret: &str,
    policy: ApprovalPolicy,
    configure: impl FnOnce(ApprovalMiddlewareOptions) -> ApprovalMiddlewareOptions,
) -> Harness {
    let handled = Arc::new(AtomicUsize::new(0));
    let clock = fixed_clock(START);
    let registry = CommandRegistry::new();
    let delete = CommandDefinition::new(
        "todo-delete",
        "Delete a todo permanently",
        vec![
            CommandParameter::required_number("id", "Todo ID"),
            CommandParameter::required_boolean("hard", "Hard delete").with_default(json!(false)),
        ],
        Counting(Arc::clone(&handled)),
    )
    .as_mutation()
    .with_destructive(true)
    .with_approval(policy);
    let purge = CommandDefinition::new(
        "todo-purge",
        "Purge todos",
        vec![CommandParameter::required_number("id", "Todo ID")],
        Counting(Arc::clone(&handled)),
    )
    .with_approval(ApprovalPolicy::Required);
    let list = CommandDefinition::new(
        "todo-list",
        "List todos",
        vec![],
        Counting(Arc::clone(&handled)),
    );
    for command in [delete, purge, list] {
        registry.register(command).unwrap();
    }
    let options = configure(
        ApprovalMiddlewareOptions::new(secret, registry.list()).with_clock(clock.clone()),
    );
    registry.add_middleware(create_approval_middleware(options).unwrap());
    Harness {
        registry,
        clock,
        handled,
    }
}

fn setup() -> Harness {
    setup_with(ApprovalPolicy::Required, |options| options)
}

fn details(result: &CommandResult<Value>) -> serde_json::Map<String, Value> {
    assert!(!result.success, "expected a failure, got {result:?}");
    let error = result.error.as_ref().unwrap();
    assert_eq!(error.code, error_codes::APPROVAL_REQUIRED, "{error:?}");
    assert_eq!(error.retryable, Some(false));
    error
        .details
        .clone()
        .unwrap()
        .into_iter()
        .collect::<serde_json::Map<_, _>>()
}

fn token_of(result: &CommandResult<Value>) -> String {
    details(result)["approvalToken"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn reason(result: &CommandResult<Value>) -> Option<String> {
    details(result)
        .get("reason")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn payload_of(token: &str) -> Value {
    let payload = token.split('.').nth(1).unwrap();
    serde_json::from_slice(&base64url_decode(payload).unwrap()).unwrap()
}

/// Rewrite payload fields of a token without re-signing it.
fn tamper(token: &str, change: Value) -> String {
    let parts: Vec<&str> = token.split('.').collect();
    let mut payload = payload_of(token);
    for (key, value) in change.as_object().unwrap() {
        payload[key] = value.clone();
    }
    let encoded = base64url_encode(serde_json::to_string(&payload).unwrap().as_bytes());
    format!("{}.{encoded}.{}", parts[0], parts[2])
}

/// A token whose payload is `payload`, signed with [`SECRET`].
fn signed(payload: &str) -> String {
    let signing_input = format!("afdap1.{}", base64url_encode(payload.as_bytes()));
    let mac = base64url_encode(&hmac_sha256(SECRET.as_bytes(), signing_input.as_bytes()));
    format!("{signing_input}.{mac}")
}

// ─── Policies and reporting ───────────────────────────────────────────────────

#[tokio::test]
async fn runs_commands_with_no_policy_or_a_not_required_policy() {
    let harness = setup_with(ApprovalPolicy::NotRequired, |options| options);
    assert!(
        harness
            .agent_call("todo-list", json!({}), None)
            .await
            .success
    );
    assert!(
        harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await
            .success
    );
    assert_eq!(harness.handled(), 2);
}

#[tokio::test]
async fn holds_a_required_command_before_the_handler() {
    let harness = setup();
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), None)
        .await;
    let details = details(&held);
    assert_eq!(details["expiresAt"], "2026-10-26T12:05:00.000Z");
    assert_eq!(details["summary"], "Run todo-delete");
    assert!(details.get("reason").is_none());
    assert!(details["approvalToken"]
        .as_str()
        .unwrap()
        .starts_with("afdap1."));
    let error = held.error.unwrap();
    assert_eq!(error.message, "todo-delete needs approval before it runs");
    assert!(error
        .suggestion
        .unwrap()
        .ends_with("The token expires at 2026-10-26T12:05:00.000Z and works once."));
    assert_eq!(harness.handled(), 0);
}

#[tokio::test]
async fn runs_the_command_when_retried_with_the_token() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let result = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
        .await;
    assert!(result.success, "{result:?}");
    assert_eq!(harness.handled(), 1);
}

#[tokio::test]
async fn binds_the_validated_input_so_defaults_and_key_order_do_not_matter() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let result = harness
        .agent_call(
            "todo-delete",
            json!({ "hard": false, "id": 1 }),
            Some(&token),
        )
        .await;
    assert!(result.success, "{result:?}");
}

#[tokio::test]
async fn evaluates_a_function_policy_against_the_input_and_context() {
    let policy = ApprovalPolicy::when(|input, context| {
        let human = context
            .actor
            .as_ref()
            .is_some_and(|actor| actor.kind == ActorKind::Human);
        if human || input["id"] == 0 {
            ApprovalDecision::NotRequired
        } else {
            ApprovalDecision::Required
        }
    });
    let harness = setup_with(policy, |options| options);
    details(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    assert!(
        harness
            .agent_call("todo-delete", json!({ "id": 0 }), None)
            .await
            .success
    );
    let human = CommandContext::new().with_actor(Actor::new(ActorKind::Human));
    assert!(
        harness
            .call("todo-delete", json!({ "id": 1 }), human)
            .await
            .success
    );
}

#[tokio::test]
async fn awaits_an_async_policy() {
    let policy = ApprovalPolicy::when_async(|input, _| {
        let id = input["id"].as_i64();
        Box::pin(async move {
            tokio::task::yield_now().await;
            if id == Some(0) {
                ApprovalDecision::NotRequired
            } else {
                ApprovalDecision::Required
            }
        })
    });
    let harness = setup_with(policy, |options| options);
    details(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    assert!(
        harness
            .agent_call("todo-delete", json!({ "id": 0 }), None)
            .await
            .success
    );
}

#[tokio::test]
async fn fails_closed_when_a_policy_panics_the_handler_does_not_run() {
    let harness = setup_with(
        ApprovalPolicy::when(|_, _| panic!("policy store unavailable")),
        |options| options,
    );
    let result = harness
        .agent_call("todo-delete", json!({ "id": 1 }), None)
        .await;
    assert_eq!(
        result.error.unwrap().code,
        error_codes::COMMAND_EXECUTION_ERROR
    );
    assert_eq!(harness.handled(), 0);
}

#[test]
fn reports_the_policy_mode() {
    assert_eq!(approval_mode(None), None);
    assert_eq!(
        approval_mode(Some(&ApprovalPolicy::Required)),
        Some(ApprovalMode::Required)
    );
    assert_eq!(
        approval_mode(Some(&ApprovalDecision::NotRequired.into())),
        Some(ApprovalMode::NotRequired)
    );
    let conditional = ApprovalPolicy::when(|_, _| ApprovalDecision::Required);
    assert_eq!(
        approval_mode(Some(&conditional)),
        Some(ApprovalMode::Conditional)
    );
    assert_eq!(json!(ApprovalMode::Conditional), "conditional");
    assert_eq!(json!(ApprovalDecision::NotRequired), "not-required");
    assert_eq!(format!("{conditional:?}"), "Conditional(..)");
}

#[tokio::test]
async fn reports_the_policy_in_tool_meta_afd_help_and_afd_docs() {
    let harness = setup();
    let registry = Arc::new(harness.registry);
    assert_eq!(
        registry.get_tool("todo-delete").unwrap()["_meta"],
        json!({ "approval": "required", "mutation": true })
    );
    assert!(registry
        .get_tool("todo-list")
        .unwrap()
        .get("_meta")
        .is_none());

    crate::register_bootstrap_commands(&registry).unwrap();
    let help = registry
        .execute("afd-help", json!({ "format": "full" }), None)
        .await;
    let commands = help.data.unwrap()["commands"].clone();
    let delete = commands
        .as_array()
        .unwrap()
        .iter()
        .find(|command| command["name"] == "todo-delete")
        .unwrap()
        .clone();
    assert_eq!(delete["approval"], "required");
    let docs = registry
        .execute("afd-docs", json!({ "command": "todo-delete" }), None)
        .await;
    assert!(docs.data.unwrap()["markdown"]
        .as_str()
        .unwrap()
        .contains("**Approval:** required"),);
}

// ─── Rejected tokens ──────────────────────────────────────────────────────────

#[tokio::test]
async fn rejects_a_token_whose_payload_was_changed() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let changed = tamper(&token, json!({ "exp": START + 86_400_000 }));
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&changed))
        .await;
    assert_eq!(reason(&held).as_deref(), Some("invalid-signature"));
    // The held result carries a fresh token.
    assert_ne!(token_of(&held), token);
    assert_eq!(harness.handled(), 0);
}

#[tokio::test]
async fn rejects_another_spelling_of_a_valid_signature() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    // The MAC's last character carries two padding bits; flipping them decodes leniently to
    // the same bytes, and with padding appended likewise.
    let last = token.chars().last().unwrap();
    let index = BASE64URL_ALPHABET.find(last).unwrap();
    let flipped = BASE64URL_ALPHABET.chars().nth(index ^ 1).unwrap();
    let respelled = [
        format!("{}{flipped}", &token[..token.len() - 1]),
        format!("{token}="),
    ];
    for spelling in respelled {
        let held = harness
            .agent_call("todo-delete", json!({ "id": 1 }), Some(&spelling))
            .await;
        assert_eq!(
            reason(&held).as_deref(),
            Some("invalid-signature"),
            "{spelling}"
        );
    }
    assert_eq!(harness.handled(), 0);
}

const BASE64URL_ALPHABET: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

#[tokio::test]
async fn rejects_a_token_whose_signature_was_changed() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let (signing_input, mac) = token.rsplit_once('.').unwrap();
    let first = if mac.starts_with('A') { 'B' } else { 'A' };
    let changed = format!("{signing_input}.{first}{}", &mac[1..]);
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&changed))
        .await;
    assert_eq!(reason(&held).as_deref(), Some("invalid-signature"));
}

#[tokio::test]
async fn rejects_a_token_signed_with_another_secret() {
    let harness = setup();
    let other = setup_signed(OTHER_SECRET, ApprovalPolicy::Required, |options| options);
    let token = token_of(
        &other
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
        .await;
    assert_eq!(reason(&held).as_deref(), Some("invalid-signature"));
}

#[tokio::test]
async fn rejects_an_expired_token_by_the_middleware_clock() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    harness.clock.advance(5 * 60_000);
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
        .await;
    assert_eq!(reason(&held).as_deref(), Some("expired"));
    assert_eq!(details(&held)["expiresAt"], "2026-10-26T12:10:00.000Z");
    assert_eq!(harness.handled(), 0);
}

#[tokio::test]
async fn accepts_a_token_until_the_last_millisecond() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    harness.clock.advance(5 * 60_000 - 1);
    assert!(
        harness
            .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
            .await
            .success
    );
}

#[tokio::test]
async fn rejects_a_token_for_another_command() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-purge", json!({ "id": 1 }), None)
            .await,
    );
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
        .await;
    assert_eq!(reason(&held).as_deref(), Some("command-mismatch"));
}

#[tokio::test]
async fn rejects_a_token_for_another_input() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let held = harness
        .agent_call("todo-delete", json!({ "id": 2 }), Some(&token))
        .await;
    assert_eq!(reason(&held).as_deref(), Some("input-mismatch"));
    // A default the caller overrides is part of the validated input.
    let harder = harness
        .agent_call(
            "todo-delete",
            json!({ "id": 1, "hard": true }),
            Some(&token),
        )
        .await;
    assert_eq!(reason(&harder).as_deref(), Some("input-mismatch"));
    assert_eq!(harness.handled(), 0);
}

#[tokio::test]
async fn rejects_a_token_for_another_actor() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let others = [
        agent().with_id("someone-else"),
        Actor {
            kind: ActorKind::Service,
            ..agent()
        },
        agent().with_on_behalf_of("user-2"),
        Actor {
            on_behalf_of: None,
            ..agent()
        },
    ];
    for actor in others {
        let context = CommandContext::new()
            .with_actor(actor.clone())
            .with_approval(&token);
        let held = harness
            .call("todo-delete", json!({ "id": 1 }), context)
            .await;
        assert_eq!(
            reason(&held).as_deref(),
            Some("actor-mismatch"),
            "{actor:?}"
        );
    }
    let anonymous = CommandContext::new().with_approval(&token);
    let held = harness
        .call("todo-delete", json!({ "id": 1 }), anonymous)
        .await;
    assert_eq!(reason(&held).as_deref(), Some("actor-mismatch"));
    assert_eq!(harness.handled(), 0);
}

#[tokio::test]
async fn rejects_a_token_issued_with_no_actor_presented_by_one() {
    let harness = setup();
    let held = harness
        .call("todo-delete", json!({ "id": 1 }), CommandContext::new())
        .await;
    let token = token_of(&held);
    let presented = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
        .await;
    assert_eq!(reason(&presented).as_deref(), Some("actor-mismatch"));
    let anonymous = CommandContext::new().with_approval(&token);
    assert!(
        harness
            .call("todo-delete", json!({ "id": 1 }), anonymous)
            .await
            .success
    );
}

#[tokio::test]
async fn ignores_the_actor_label_which_is_display_text() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let context = CommandContext::new()
        .with_actor(agent().with_label("Claude (advisor)"))
        .with_approval(&token);
    assert!(
        harness
            .call("todo-delete", json!({ "id": 1 }), context)
            .await
            .success
    );
}

#[tokio::test]
async fn rejects_a_reused_single_use_token() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    assert!(
        harness
            .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
            .await
            .success
    );
    let replay = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
        .await;
    assert_eq!(reason(&replay).as_deref(), Some("already-used"));
    assert!(replay
        .error
        .unwrap()
        .suggestion
        .unwrap()
        .starts_with("The approval token was not accepted (already-used). "));
    assert_eq!(harness.handled(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runs_only_one_of_two_concurrent_calls_with_one_single_use_token() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let (first, second) = tokio::join!(
        harness.agent_call("todo-delete", json!({ "id": 1 }), Some(&token)),
        harness.agent_call("todo-delete", json!({ "id": 1 }), Some(&token)),
    );
    assert_eq!(
        [first.success, second.success]
            .iter()
            .filter(|ok| **ok)
            .count(),
        1
    );
    assert_eq!(harness.handled(), 1);
}

#[tokio::test]
async fn rejects_malformed_evidence() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let parts: Vec<&str> = token.split('.').collect();
    let malformed = [
        String::new(),
        "afdap1".to_owned(),
        format!("afdap2.{}.{}", parts[1], parts[2]),
        format!("{token}.extra"),
        format!("afdap1.{}", parts[1]),
        format!("{token}{}", "A".repeat(1024)),
    ];
    for evidence in malformed {
        let held = harness
            .agent_call("todo-delete", json!({ "id": 1 }), Some(&evidence))
            .await;
        assert_eq!(reason(&held).as_deref(), Some("malformed"), "{evidence}");
    }
    assert_eq!(harness.handled(), 0);
}

#[tokio::test]
async fn rejects_a_validly_signed_payload_that_is_not_a_token() {
    let harness = setup();
    let not_tokens = [
        "[]",
        "null",
        "not json",
        r#"{"c":"todo-delete","i":"x","a":"y","iat":1,"n":"z"}"#,
        r#"{"c":"todo-delete","i":"x","a":"y","iat":"1","exp":9e15,"n":"z"}"#,
        r#"{"c":1,"i":"x","a":"y","iat":1,"exp":9e15,"n":"z"}"#,
    ];
    for payload in not_tokens {
        let evidence = signed(payload);
        let held = harness
            .agent_call("todo-delete", json!({ "id": 1 }), Some(&evidence))
            .await;
        assert_eq!(reason(&held).as_deref(), Some("malformed"), "{payload}");
    }
}

#[tokio::test]
async fn rejects_signed_digests_that_are_not_base64url() {
    let harness = setup();
    let payload = format!(
        r#"{{"c":"todo-delete","i":"not base64!","a":"x","iat":{START},"exp":{},"n":"z"}}"#,
        START + 60_000
    );
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&signed(&payload)))
        .await;
    assert_eq!(reason(&held).as_deref(), Some("input-mismatch"));
}

#[tokio::test]
async fn fails_an_input_it_cannot_bind_without_running_the_handler() {
    let harness = setup_with(ApprovalPolicy::Required, |options| options);
    // 2^53 + 1 reads as 2^53 in TypeScript, so it cannot be bound unambiguously.
    let result = harness
        .agent_call(
            "todo-delete",
            json!({ "id": 9_007_199_254_740_993_u64 }),
            None,
        )
        .await;
    let error = result.error.unwrap();
    assert_eq!(error.code, error_codes::APPROVAL_UNAVAILABLE);
    assert_eq!(
        error.details.unwrap()["reason"],
        json!("input-not-canonical")
    );
    assert_eq!(harness.handled(), 0);
}

// ─── Options ──────────────────────────────────────────────────────────────────

#[tokio::test]
async fn within_ttl_lets_a_token_run_the_same_call_again_until_it_expires() {
    let harness = setup_with(ApprovalPolicy::Required, |options| {
        options.with_replay(ApprovalReplay::WithinTtl)
    });
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), None)
        .await;
    assert!(held
        .error
        .as_ref()
        .unwrap()
        .suggestion
        .as_ref()
        .unwrap()
        .ends_with("The token expires at 2026-10-26T12:05:00.000Z."));
    let token = token_of(&held);
    for _ in 0..2 {
        assert!(
            harness
                .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
                .await
                .success
        );
    }
    harness.clock.advance(5 * 60_000);
    let expired = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
        .await;
    assert_eq!(reason(&expired).as_deref(), Some("expired"));
    assert_eq!(harness.handled(), 2);
}

/// A nonce store that answers `answer` and records what it was asked.
struct Store {
    answer: Option<bool>,
    seen: Mutex<HashSet<String>>,
    asked: Mutex<Vec<(String, i64)>>,
}

#[async_trait]
impl ApprovalNonceStore for Store {
    async fn consume(&self, nonce: &str, expires_at: i64) -> bool {
        self.asked
            .lock()
            .unwrap()
            .push((nonce.to_owned(), expires_at));
        match self.answer {
            Some(answer) => answer,
            None => self.seen.lock().unwrap().insert(nonce.to_owned()),
        }
    }
}

#[async_trait]
impl ApprovalNonceStore for Arc<Store> {
    async fn consume(&self, nonce: &str, expires_at: i64) -> bool {
        self.as_ref().consume(nonce, expires_at).await
    }
}

fn store(answer: Option<bool>) -> Arc<Store> {
    Arc::new(Store {
        answer,
        seen: Mutex::default(),
        asked: Mutex::default(),
    })
}

#[tokio::test]
async fn treats_false_from_a_supplied_store_as_used() {
    let harness = setup_with(ApprovalPolicy::Required, |options| {
        options.with_nonce_store(store(Some(false)))
    });
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
        .await;
    assert_eq!(reason(&held).as_deref(), Some("already-used"));
    assert_eq!(harness.handled(), 0);
}

#[tokio::test]
async fn records_nonces_in_a_supplied_store() {
    let shared = store(None);
    let harness = setup_with(ApprovalPolicy::Required, |options| {
        options.with_nonce_store(Arc::clone(&shared))
    });
    // A second middleware instance sharing the store: a token works once across both.
    let other = setup_with(ApprovalPolicy::Required, |options| {
        options.with_nonce_store(Arc::clone(&shared))
    });
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    assert!(
        harness
            .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
            .await
            .success
    );
    let replay = other
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
        .await;
    assert_eq!(reason(&replay).as_deref(), Some("already-used"));
    let asked = shared.asked.lock().unwrap().clone();
    let nonce = payload_of(&token)["n"].as_str().unwrap().to_owned();
    assert_eq!(
        asked,
        vec![(nonce.clone(), START + 300_000), (nonce, START + 300_000)]
    );
}

#[tokio::test]
async fn uses_summarize_then_the_confirm_prompt_for_the_summary() {
    let handled = Arc::new(AtomicUsize::new(0));
    let registry = CommandRegistry::new();
    for (name, prompt) in [
        ("todo-delete", Some("Delete this todo?")),
        ("todo-purge", None),
    ] {
        let id = vec![CommandParameter::required_number("id", "Todo ID")];
        let mut command = CommandDefinition::new(name, "Gated", id, Counting(Arc::clone(&handled)))
            .with_approval(ApprovalPolicy::Required);
        if let Some(prompt) = prompt {
            command = command.with_confirm_prompt(prompt);
        }
        registry.register(command).unwrap();
    }
    let summarized = |summarize: bool| {
        let options = ApprovalMiddlewareOptions::new(SECRET, registry.list());
        if summarize {
            options.with_summarize(|name, input, _| {
                (name == "todo-delete").then(|| format!("Delete todo {} (permanent)", input["id"]))
            })
        } else {
            options
        }
    };

    registry.add_middleware(create_approval_middleware(summarized(true)).unwrap());
    let held = registry
        .execute("todo-delete", json!({ "id": 42 }), None)
        .await;
    assert_eq!(details(&held)["summary"], "Delete todo 42 (permanent)");
    assert!(held
        .error
        .unwrap()
        .suggestion
        .unwrap()
        .starts_with("Ask the user to approve \"Delete todo 42 (permanent)\"; "));
    // summarize returned None: the confirm prompt, else `Run <command>`.
    let held = registry
        .execute("todo-purge", json!({ "id": 1 }), None)
        .await;
    assert_eq!(details(&held)["summary"], "Run todo-purge");

    // Without summarize, the confirm prompt. Called directly, outside the registry.
    let gate = create_approval_middleware(summarized(false)).unwrap();
    let next: crate::MiddlewareNext = Arc::new(|_context| Box::pin(async { success(json!(null)) }));
    let held = gate(
        "todo-delete".into(),
        Arc::new(json!({})),
        CommandContext::new(),
        Arc::clone(&next),
    )
    .await;
    assert_eq!(details(&held)["summary"], "Delete this todo?");
}

#[tokio::test]
async fn falls_back_to_the_default_summary_for_an_empty_one() {
    let harness = setup_with(ApprovalPolicy::Required, |options| {
        options.with_summarize(|_, _, _| Some(String::new()))
    });
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), None)
        .await;
    assert_eq!(details(&held)["summary"], "Run todo-delete");
}

#[tokio::test]
async fn can_leave_the_token_out_and_hand_it_to_on_approval_required() {
    let requests = Arc::new(Mutex::new(Vec::<ApprovalRequest>::new()));
    let sink = Arc::clone(&requests);
    let harness = setup_with(ApprovalPolicy::Required, move |options| {
        options
            .with_include_token(false)
            .with_on_approval_required(move |request| {
                sink.lock().unwrap().push(request);
                Box::pin(async {})
            })
    });
    let held = harness
        .agent_call("todo-delete", json!({ "id": 1 }), None)
        .await;
    let details = details(&held);
    assert!(details.get("approvalToken").is_none());
    assert!(held
        .error
        .unwrap()
        .suggestion
        .unwrap()
        .ends_with("the application retries the same call once it has recorded the approval."));
    let request = requests.lock().unwrap()[0].clone();
    assert_eq!(request.command, "todo-delete");
    assert_eq!(request.input, json!({ "id": 1, "hard": false }));
    assert_eq!(request.actor, Some(agent()));
    assert_eq!(request.expires_at, "2026-10-26T12:05:00.000Z");
    assert_eq!(request.summary, "Run todo-delete");
    assert_eq!(request.rejected, None);
    let result = harness
        .agent_call(
            "todo-delete",
            json!({ "id": 1 }),
            Some(&request.approval_token),
        )
        .await;
    assert!(result.success);
}

#[tokio::test]
async fn passes_the_rejection_to_on_approval_required() {
    let requests = Arc::new(Mutex::new(Vec::<ApprovalRequest>::new()));
    let sink = Arc::clone(&requests);
    let harness = setup_with(ApprovalPolicy::Required, move |options| {
        options.with_on_approval_required(move |request| {
            sink.lock().unwrap().push(request);
            Box::pin(async {})
        })
    });
    harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some("garbage"))
        .await;
    assert_eq!(
        requests.lock().unwrap()[0].rejected,
        Some(ApprovalRejection::Malformed)
    );
}

#[tokio::test]
async fn verifies_tokens_signed_with_any_rotated_key_and_signs_with_the_first() {
    let old = setup_signed(OTHER_SECRET, ApprovalPolicy::Required, |options| options);
    let old_token = token_of(
        &old.agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let rotated = setup_with(ApprovalPolicy::Required, |options| {
        options.with_previous_secret(OTHER_SECRET)
    });
    assert!(
        rotated
            .agent_call("todo-delete", json!({ "id": 1 }), Some(&old_token))
            .await
            .success
    );
    let new_token = token_of(
        &rotated
            .agent_call("todo-delete", json!({ "id": 2 }), None)
            .await,
    );
    let current = setup();
    assert!(
        current
            .agent_call("todo-delete", json!({ "id": 2 }), Some(&new_token))
            .await
            .success
    );
}

#[tokio::test]
async fn accepts_a_byte_secret() {
    let bytes = [7u8; 32];
    let handled = Arc::new(AtomicUsize::new(0));
    let registry = CommandRegistry::new();
    registry
        .register(
            CommandDefinition::new(
                "todo-delete",
                "Gated",
                vec![],
                Counting(Arc::clone(&handled)),
            )
            .with_approval(ApprovalPolicy::Required),
        )
        .unwrap();
    let options = ApprovalMiddlewareOptions::new(bytes, registry.list());
    registry.add_middleware(create_approval_middleware(options).unwrap());
    let held = registry.execute("todo-delete", json!({}), None).await;
    let context = CommandContext::new().with_approval(token_of(&held));
    assert!(
        registry
            .execute("todo-delete", json!({}), Some(context))
            .await
            .success
    );
}

#[tokio::test]
async fn never_takes_security_time_from_the_context_clock() {
    let harness = setup();
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    harness.clock.advance(10 * 60_000);
    // A caller-supplied clock back at the issue time does not revive the token.
    let context = CommandContext::new()
        .with_actor(agent())
        .with_clock(fixed_clock(START))
        .with_approval(&token);
    let held = harness
        .call("todo-delete", json!({ "id": 1 }), context)
        .await;
    assert_eq!(reason(&held).as_deref(), Some("expired"));
}

#[tokio::test]
async fn holds_a_command_that_is_not_in_its_list_by_its_own_policy() {
    let handled = Arc::new(AtomicUsize::new(0));
    let registry = CommandRegistry::new();
    let options = ApprovalMiddlewareOptions::new(SECRET, Vec::<CommandDefinition>::new());
    registry
        .register(
            CommandDefinition::new(
                "todo-delete",
                "Gated",
                vec![],
                Counting(Arc::clone(&handled)),
            )
            .with_approval(ApprovalPolicy::Required),
        )
        .unwrap();
    registry.add_middleware(create_approval_middleware(options).unwrap());
    let held = registry.execute("todo-delete", json!({}), None).await;
    assert_eq!(
        held.error.map(|error| error.code),
        Some(error_codes::APPROVAL_REQUIRED.to_owned())
    );
    assert_eq!(handled.load(Ordering::SeqCst), 0);
}

#[test]
fn requires_a_secret_of_at_least_32_bytes() {
    let none = Vec::<CommandDefinition>::new;
    let Err(error) = create_approval_middleware(ApprovalMiddlewareOptions::new("", none())) else {
        panic!("an empty secret was accepted");
    };
    assert_eq!(
        error,
        crate::MiddlewareError::InvalidSecret("Approval secret must be at least 32 bytes".into())
    );
    assert!(create_approval_middleware(ApprovalMiddlewareOptions::new([0u8; 31], none())).is_err());
    assert!(create_approval_middleware(
        ApprovalMiddlewareOptions::new(SECRET, none()).with_previous_secret("short")
    )
    .is_err());
    assert!(create_approval_middleware(ApprovalMiddlewareOptions::new([0u8; 32], none())).is_ok());
}

#[test]
fn rejects_a_ttl_that_is_zero_or_exceeds_24_hours() {
    let none = Vec::<CommandDefinition>::new;
    for ttl in [0, 24 * 60 * 60_000 + 1] {
        let options = ApprovalMiddlewareOptions::new(SECRET, none()).with_ttl_ms(ttl);
        assert!(create_approval_middleware(options).is_err(), "{ttl}");
    }
    let options = ApprovalMiddlewareOptions::new(SECRET, none()).with_ttl_ms(24 * 60 * 60_000);
    assert!(create_approval_middleware(options).is_ok());
}

#[test]
fn never_prints_the_secret() {
    let options = ApprovalMiddlewareOptions::new(SECRET, Vec::<CommandDefinition>::new());
    assert!(!format!("{options:?}").contains(SECRET));
}

// ─── Cross-language tokens ────────────────────────────────────────────────────

/// The approval middleware alone, over a handler that counts its calls.
struct Direct {
    gate: crate::CommandMiddleware,
    handled: Arc<AtomicUsize>,
}

impl Direct {
    fn new() -> Self {
        Self::at(START)
    }

    fn at(now: i64) -> Self {
        let handled = Arc::new(AtomicUsize::new(0));
        let command = CommandDefinition::new(
            "todo-delete",
            "Gated",
            vec![],
            Counting(Arc::clone(&handled)),
        )
        .with_approval(ApprovalPolicy::Required);
        let options =
            ApprovalMiddlewareOptions::new(SECRET, [command]).with_clock(fixed_clock(now));
        Self {
            gate: create_approval_middleware(options).unwrap(),
            handled,
        }
    }

    async fn call(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let handled = Arc::clone(&self.handled);
        let next: crate::MiddlewareNext = Arc::new(move |_context| {
            handled.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { success(json!(null)) })
        });
        (self.gate)("todo-delete".into(), Arc::new(input), context, next).await
    }
}

#[tokio::test]
async fn verifies_a_token_issued_by_typescript() {
    let direct = Direct::new();
    let context = CommandContext::new()
        .with_actor(agent().with_label("x"))
        .with_approval(TS_TOKEN);
    let result = direct.call(ts_input(), context).await;
    assert!(result.success, "{result:?}");

    let anonymous = CommandContext::new().with_approval(TS_TOKEN_NO_ACTOR);
    let result = direct.call(json!({ "id": 1 }), anonymous).await;
    assert!(result.success, "{result:?}");
    assert_eq!(direct.handled.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn verifies_the_typescript_token_python_tests_against() {
    // `_TS_TOKEN` in python/tests/test_approval.py: issued by TypeScript with SECRET at
    // 1761480000000 for this input and actor, so the three languages agree on one token.
    let token = concat!(
        "afdap1.eyJjIjoidG9kby1kZWxldGUiLCJpIjoiR3NQWlBNSDlvdzdmZ1dZb3pOWDUzdU5JajN6eVVGTUZhN3p1",
        "SXp3VDdlRSIsImEiOiJjTTV4djJjTzNjWDN3bUJ5dHNwY1lqcFRDRmltRkhENUN1SmhiYW1kT3M0IiwiaWF0Ijox",
        "NzYxNDgwMDAwMDAwLCJleHAiOjE3NjE0ODAzMDAwMDAsIm4iOiJlU251YlIxV2dtYng5dlVSYjZYTWt3In0.",
        "-BEoGpUaFO3f1e9kPdEGJwSH9APJuGOCtvc85d1MzGA",
    );
    let input = json!({
        "id": 42,
        "title": "café ✓",
        "tags": ["a", "b"],
        "ratio": 0.5,
        "big": 1e21,
        "nested": { "z": null, "a": true },
    });
    let actor = Actor::new(ActorKind::Agent)
        .with_id("claude")
        .with_label("Claude")
        .with_on_behalf_of("user-1");
    let direct = Direct::at(1_761_480_000_000);
    let context = CommandContext::new().with_actor(actor).with_approval(token);
    let result = direct.call(input, context).await;
    assert!(result.success, "{result:?}");
}

#[tokio::test]
async fn issues_the_same_digests_and_layout_as_typescript() {
    let direct = Direct::new();
    let held = direct
        .call(ts_input(), CommandContext::new().with_actor(agent()))
        .await;
    let token = token_of(&held);
    let (ours, theirs) = (payload_of(&token), payload_of(TS_TOKEN));
    for field in ["c", "i", "a", "iat", "exp"] {
        assert_eq!(ours[field], theirs[field], "{field}");
    }
    // The payload's key order and spelling, as `JSON.stringify` writes it.
    let payload = base64url_decode(token.split('.').nth(1).unwrap()).unwrap();
    let nonce = ours["n"].as_str().unwrap();
    assert_eq!(nonce.len(), 22);
    assert_eq!(
        String::from_utf8(payload).unwrap(),
        format!(
            r#"{{"c":"todo-delete","i":{},"a":{},"iat":1793016000000,"exp":1793016300000,"n":"{nonce}"}}"#,
            theirs["i"], theirs["a"]
        )
    );
}

#[test]
fn writes_numbers_as_javascript_does() {
    // From `canonicalJson` in TypeScript.
    let cases: [(f64, &str); 18] = [
        (0.0, "0"),
        (-0.0, "0"),
        (1.0, "1"),
        (-1.0, "-1"),
        (1.5, "1.5"),
        (0.1, "0.1"),
        (1e21, "1e+21"),
        (1e20, "100000000000000000000"),
        (123_456_789_012_345_680_000.0, "123456789012345680000"),
        (1e-7, "1e-7"),
        (1.5e-7, "1.5e-7"),
        (0.000_001, "0.000001"),
        (5e-324, "5e-324"),
        (1.797_693_134_862_315_7e308, "1.7976931348623157e+308"),
        (-2.5e-10, "-2.5e-10"),
        (1.0 / 3.0, "0.3333333333333333"),
        (100.0, "100"),
        (1e300, "1e+300"),
    ];
    for (value, expected) in cases {
        assert_eq!(js_number(value), expected, "{value}");
        assert_eq!(canonical_json(&json!(value)).unwrap(), expected, "{value}");
    }
    // Exact ties between two shortest spellings go to the even digit, as ECMAScript requires.
    for (text, expected) in [
        ("662936471232937.25", "662936471232937.2"),
        ("1658206780088562.25", "1658206780088562.2"),
    ] {
        assert_eq!(js_number(text.parse().unwrap()), expected, "{text}");
    }
    assert_eq!(
        canonical_json(&json!(9_007_199_254_740_992_u64)).unwrap(),
        "9007199254740992"
    );
    assert_eq!(
        canonical_json(&json!(1_u64 << 60)).unwrap(),
        "1152921504606847000"
    );
    assert_eq!(
        canonical_json(&json!(-(1_i64 << 60))).unwrap(),
        "-1152921504606847000"
    );
    assert_eq!(
        canonical_json(&json!(i64::MIN)).unwrap(),
        "-9223372036854776000"
    );
    assert!(canonical_json(&json!(9_007_199_254_740_993_u64)).is_err());
    assert!(canonical_json(&json!(u64::MAX)).is_err());
    assert!(canonical_json(&json!([{ "a": i64::MAX }])).is_err());
}

#[test]
fn parses_floats_as_javascript_does() {
    // serde_json's default float parsing reads these as the neighbouring double.
    for text in ["985.6906946328695", "47960.756426982596"] {
        let value: Value = serde_json::from_str(text).unwrap();
        assert_eq!(canonical_json(&value).unwrap(), text);
    }
}

#[test]
fn never_prints_approval_evidence() {
    let context = CommandContext::new().with_approval("afdap1.secret.mac");
    let printed = format!("{context:?}");
    assert!(!printed.contains("afdap1"), "{printed}");
    assert!(printed.contains("[redacted]"));
}

#[test]
fn sorts_object_keys_by_utf16_code_units_at_every_depth() {
    let value = json!({ "\u{1F600}": 1, "\u{FFFF}": 2, "b": 3, "B": 4, "10": 5, "9": 6 });
    assert_eq!(
        canonical_json(&value).unwrap(),
        "{\"10\":5,\"9\":6,\"B\":4,\"b\":3,\"\u{1F600}\":1,\"\u{FFFF}\":2}"
    );
    let nested = json!({ "z": [{ "b": null, "a": true }], "a": "\u{1}\n\"" });
    assert_eq!(
        canonical_json(&nested).unwrap(),
        r#"{"a":"\u0001\n\"","z":[{"a":true,"b":null}]}"#
    );
}

#[test]
fn base64url_round_trips_and_accepts_one_spelling() {
    for length in 0..40 {
        let bytes: Vec<u8> = (0..length).map(|i| (i * 37 + 11) as u8).collect();
        let encoded = base64url_encode(&bytes);
        assert!(!encoded.contains('='));
        assert_eq!(base64url_decode(&encoded), Some(bytes));
    }
    assert_eq!(base64url_encode(b"\xfb\xff"), "-_8");
    assert_eq!(base64url_decode("-_8"), Some(b"\xfb\xff".to_vec()));
    // Non-zero padding bits, padding, a dangling character, the standard alphabet.
    for spelling in ["-_9", "-_8=", "A", "+/8", "ab c"] {
        assert_eq!(base64url_decode(spelling), None, "{spelling}");
    }
}

// ─── Relay evidence (`spec/approvals.md`, "Relay evidence") ─────────────────────────────

/// Credentials of `subject` through `client`.
fn credentials(subject: &str, client: &str) -> crate::Credentials {
    crate::Credentials::new(
        "https://auth.example.com",
        subject,
        client,
        "https://todo.example.com/mcp",
        1_700_000_000,
        4_000_000_000,
    )
}

/// The validated input of `todo-delete` with `id`: `hard` defaults to `false`.
fn validated(id: i64) -> Value {
    json!({ "id": id, "hard": false })
}

/// Relay evidence for `todo-delete` with [`validated`] `1`, [`agent`] and `user-1`'s credentials.
fn evidence() -> relay::RelayEvidence {
    relay::RelayEvidence {
        command: "todo-delete".into(),
        input_digest: crate::input_digest(&validated(1)).unwrap(),
        actor: crate::credentials::actor_binding_json(Some(&agent())),
        credentials_binding: crate::credentials_binding(Some(&credentials("user-1", "app")))
            .unwrap(),
        decision_id: "d-1".into(),
    }
}

/// A call as [`agent`] with `user-1`'s credentials, carrying `evidence`.
fn relayed(evidence: relay::RelayEvidence) -> CommandContext {
    let mut context = CommandContext::new()
        .with_actor(agent())
        .with_credentials(credentials("user-1", "app"));
    context.server_mut().relay_evidence = Some(Arc::new(evidence));
    context
}

#[tokio::test]
async fn relay_evidence_runs_the_call_once() {
    let harness = setup_with(ApprovalPolicy::Required, |options| {
        options.with_include_token(false)
    });
    let ran = harness
        .call("todo-delete", json!({ "id": 1 }), relayed(evidence()))
        .await;
    assert!(ran.success, "{ran:?}");
    assert_eq!(harness.handled(), 1);
    let spent = harness
        .call("todo-delete", json!({ "id": 1 }), relayed(evidence()))
        .await;
    assert_eq!(reason(&spent).as_deref(), Some("already-used"));
    // Tokens stay off: a refused decision carries none.
    assert!(!details(&spent).contains_key("approvalToken"));
    assert_eq!(harness.handled(), 1);
}

#[tokio::test]
async fn relay_evidence_is_single_use_whatever_the_replay_setting() {
    let harness = setup_with(ApprovalPolicy::Required, |options| {
        options.with_replay(ApprovalReplay::WithinTtl)
    });
    for _ in 0..2 {
        harness
            .call("todo-delete", json!({ "id": 1 }), relayed(evidence()))
            .await;
    }
    assert_eq!(harness.handled(), 1);
}

#[tokio::test]
async fn relay_evidence_is_checked_against_the_call_in_order() {
    let other = |change: fn(&mut relay::RelayEvidence)| {
        let mut evidence = evidence();
        change(&mut evidence);
        evidence
    };
    let cases: Vec<(relay::RelayEvidence, &str)> = vec![
        (
            other(|evidence| evidence.command = "todo-purge".into()),
            "command-mismatch",
        ),
        // The command is checked first: every other field is wrong too.
        (
            other(|evidence| {
                evidence.command = "todo-purge".into();
                evidence.input_digest = "x".into();
                evidence.actor = "null".into();
                evidence.credentials_binding = "null".into();
            }),
            "command-mismatch",
        ),
        (
            other(|evidence| evidence.input_digest = crate::input_digest(&validated(2)).unwrap()),
            "input-mismatch",
        ),
        // The digest of the input as sent, before its default, is another input.
        (
            other(|evidence| {
                evidence.input_digest = crate::input_digest(&json!({ "id": 1 })).unwrap()
            }),
            "input-mismatch",
        ),
        (
            other(|evidence| {
                evidence.input_digest = "x".into();
                evidence.actor = "null".into();
            }),
            "input-mismatch",
        ),
        (
            other(|evidence| {
                evidence.actor = crate::credentials::actor_binding_json(Some(
                    &Actor::new(ActorKind::Agent).with_id("advisor"),
                ))
            }),
            "actor-mismatch",
        ),
        (
            other(|evidence| {
                evidence.actor = "null".into();
                evidence.credentials_binding = "null".into();
            }),
            "actor-mismatch",
        ),
        (
            other(|evidence| {
                evidence.credentials_binding =
                    crate::credentials_binding(Some(&credentials("user-1", "other-app"))).unwrap()
            }),
            "credentials-mismatch",
        ),
        (
            other(|evidence| evidence.credentials_binding = "null".into()),
            "credentials-mismatch",
        ),
    ];
    for (evidence, expected) in cases {
        let harness = setup_with(ApprovalPolicy::Required, |options| {
            options.with_include_token(false)
        });
        let refused = harness
            .call("todo-delete", json!({ "id": 1 }), relayed(evidence))
            .await;
        assert_eq!(reason(&refused).as_deref(), Some(expected));
        assert!(!details(&refused).contains_key("approvalToken"));
        assert_eq!(harness.handled(), 0, "{expected}");
    }
}

#[tokio::test]
async fn relay_evidence_needs_bindable_credentials_on_the_call() {
    let harness = setup();
    let mut context = relayed(evidence());
    context.credentials = Some(Arc::new(credentials("", "app")));
    let refused = harness
        .call("todo-delete", json!({ "id": 1 }), context)
        .await;
    assert_eq!(reason(&refused).as_deref(), Some("credentials-mismatch"));
    assert_eq!(harness.handled(), 0);
}

#[tokio::test]
async fn relay_evidence_without_a_decision_id_runs_nothing() {
    let harness = setup();
    let mut empty = evidence();
    empty.decision_id = String::new();
    for _ in 0..2 {
        let refused = harness
            .call("todo-delete", json!({ "id": 1 }), relayed(empty.clone()))
            .await;
        assert_eq!(reason(&refused).as_deref(), Some("already-used"));
    }
    assert_eq!(harness.handled(), 0);
}

#[tokio::test]
async fn relay_evidence_is_the_only_evidence_considered() {
    let harness = setup();
    // A valid token for this exact call...
    let token = token_of(
        &harness
            .agent_call("todo-delete", json!({ "id": 1 }), None)
            .await,
    );
    let mut wrong = evidence();
    wrong.command = "todo-purge".into();
    let mut context = relayed(wrong);
    context.approval = Some(token);
    // ...does not run it beside refused relay evidence.
    let refused = harness
        .call("todo-delete", json!({ "id": 1 }), context)
        .await;
    assert_eq!(reason(&refused).as_deref(), Some("command-mismatch"));
    assert_eq!(harness.handled(), 0);
}

#[tokio::test]
async fn relay_evidence_is_ignored_where_no_approval_is_needed() {
    let harness = setup_with(ApprovalPolicy::NotRequired, |options| options);
    let mut wrong = evidence();
    wrong.command = "todo-purge".into();
    let ran = harness
        .call("todo-delete", json!({ "id": 1 }), relayed(wrong))
        .await;
    assert!(ran.success, "{ran:?}");
}

/// Records whether the handler's context carried relay evidence or an approval relay that asks.
struct Peek(Arc<Mutex<Vec<(bool, bool)>>>);

#[async_trait]
impl CommandHandler for Peek {
    async fn execute(&self, _: Value, context: CommandContext) -> CommandResult<Value> {
        let claimable = context
            .server()
            .approval_relay
            .as_ref()
            .is_some_and(|relay| relay.claim("peek-run"));
        self.0
            .lock()
            .unwrap()
            .push((context.server().relay_evidence.is_some(), claimable));
        success(json!({}))
    }
}

#[tokio::test]
async fn the_handler_never_sees_relay_evidence_or_a_claimable_relay() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let registry = CommandRegistry::new();
    registry
        .register(CommandDefinition::new(
            "peek-run",
            "Peek",
            vec![],
            Peek(Arc::clone(&seen)),
        ))
        .unwrap();
    let mut context = CommandContext::new();
    context.server_mut().relay_evidence = Some(Arc::new(evidence()));
    context.server_mut().approval_relay = Some(Arc::new(relay::ApprovalRelayChannel::asking(
        "peek-run",
        Box::new(|| Some(Arc::new(relay::RoundAnswers::default()))),
    )));
    registry.execute("peek-run", json!({}), Some(context)).await;
    assert_eq!(*seen.lock().unwrap(), vec![(false, false)]);
}

#[test]
fn never_prints_relay_evidence() {
    let printed = format!("{:?}", relayed(evidence()));
    assert!(
        !printed.contains("advisor") && !printed.contains("user-1"),
        "{printed}"
    );
    assert!(!printed.contains("d-1"), "{printed}");
}

// ─── The form-mode relay's answers (`spec/approvals.md`, "Asking the human over MCP") ────

#[test]
fn only_the_routed_command_claims_the_relay_and_only_once() {
    let channel = relay::ApprovalRelayChannel::asking(
        "todo-delete",
        Box::new(|| Some(Arc::new(relay::RoundAnswers::default()))),
    );
    assert!(!channel.claim("todo-purge"));
    assert!(channel.claim("todo-delete"));
    assert!(!channel.claim("todo-delete"));
    assert!(!relay::ApprovalRelayChannel::never_asks().claim("todo-delete"));
}

/// An accepted answer to a relayed approval of `todo-delete` with [`validated`] `1` as [`agent`],
/// signed with [`SECRET`] as the middleware signs its holds, expiring at `expires_at`.
fn accepted_answer(expires_at: i64) -> relay::Asked {
    let input = canonical_json(&validated(1)).unwrap();
    let actor = crate::credentials::actor_binding_json(Some(&agent()));
    let binding = base64url_encode(&hmac_sha256(
        SECRET.as_bytes(),
        format!(
            "relay\0{}",
            canonical_json(&json!(["todo-delete", input, actor])).unwrap()
        )
        .as_bytes(),
    ));
    accepted_binding(binding, expires_at)
}

/// [`accepted_answer`], for an up-front approval within the call `call`.
fn up_front_answer(call: &str, expires_at: i64) -> relay::Asked {
    let input = canonical_json(&validated(1)).unwrap();
    let actor = crate::credentials::actor_binding_json(Some(&agent()));
    let tag = base64url_encode(&hmac_sha256(
        SECRET.as_bytes(),
        format!("relay-call\0{call}").as_bytes(),
    ));
    let binding = base64url_encode(&hmac_sha256(
        SECRET.as_bytes(),
        format!(
            "relay-step\0{}",
            canonical_json(&json!([tag, "todo-delete", input, actor])).unwrap()
        )
        .as_bytes(),
    ));
    accepted_binding(binding, expires_at)
}

/// An accepted answer for `binding`, its nonce and expiry MACed as the middleware does.
fn accepted_binding(binding: String, expires_at: i64) -> relay::Asked {
    let nonce = format!("nonce-{expires_at}");
    let mac = base64url_encode(&hmac_sha256(
        SECRET.as_bytes(),
        format!(
            "relay-hold\0{}",
            canonical_json(&json!([binding, nonce, expires_at])).unwrap()
        )
        .as_bytes(),
    ));
    relay::Asked {
        k: relay::APPROVAL_INPUT_KEY.into(),
        b: binding,
        t: i64::MAX,
        n: Some(nonce),
        x: Some(expires_at),
        m: Some(mac),
    }
}

#[tokio::test]
async fn a_relayed_approval_counts_only_within_this_middlewares_lifetime() {
    // A hold signed with the shared secret by an instance with a longer lifetime, an expired one,
    // and one within this instance's five minutes.
    for (expires_at, runs) in [
        (START + 10 * 60_000, false),
        (START, false),
        (START + 4 * 60_000, true),
    ] {
        let harness = setup_with(ApprovalPolicy::Required, |options| {
            options.with_relay(ApprovalRelay::McpElicitation)
        });
        let answers = Arc::new(relay::RoundAnswers {
            accepted: vec![accepted_answer(expires_at)],
            declined: Vec::new(),
        });
        let channel = Arc::new(relay::ApprovalRelayChannel::asking(
            "todo-delete",
            Box::new(move || Some(Arc::clone(&answers))),
        ));
        let mut context = CommandContext::new().with_actor(agent());
        context.server_mut().approval_relay = Some(Arc::clone(&channel));
        let result = harness
            .call("todo-delete", json!({ "id": 1 }), context)
            .await;
        assert_eq!(result.success, runs, "{expires_at}: {result:?}");
        assert_eq!(channel.held().is_some(), !runs, "{expires_at}");
    }
}

// ─── The up-front approval of afd-batch and afd-pipe (#459) ─────────────────────────────────────

#[tokio::test]
async fn an_up_front_step_takes_only_an_approval_of_its_own_input_once() {
    let harness = setup_with(ApprovalPolicy::Required, |options| {
        options.with_relay(ApprovalRelay::McpElicitation)
    });
    // A single-command answer for the same command, input and actor is not an up-front one.
    let answers = Arc::new(relay::RoundAnswers {
        accepted: vec![
            accepted_answer(START + 4 * 60_000),
            up_front_answer("[]", START + 3 * 60_000),
        ],
        declined: Vec::new(),
    });
    let channel = Arc::new(relay::ApprovalRelayChannel::up_front(Box::new(move || {
        Some(Arc::clone(&answers))
    })));
    let step = relay::UpFrontStep {
        index: 0,
        command: "todo-delete".into(),
        dynamic: false,
        input: Some(validated(1)),
        sent: None,
        approval: Some(ApprovalPolicy::Required),
        confirm_prompt: None,
    };
    let up_front = Arc::new(relay::UpFrontApproval::new(
        "afd-batch",
        Some("[]".into()),
        false,
        vec![step],
        Arc::clone(&channel),
    ));
    let mut context = CommandContext::new().with_actor(agent());
    context.server_mut().up_front_approval = Some(up_front);
    // Another input (say, a nested call's) does not take the step's approval.
    let other = harness
        .call("todo-delete", json!({ "id": 2 }), context.clone())
        .await;
    assert_eq!(
        other.error.map(|error| error.code),
        Some(error_codes::APPROVAL_REQUIRED.to_owned())
    );
    let own = harness
        .call("todo-delete", json!({ "id": 1 }), context.clone())
        .await;
    assert!(own.success, "{own:?}");
    let again = harness
        .call("todo-delete", json!({ "id": 1 }), context)
        .await;
    assert!(!again.success);
    assert_eq!(harness.handled.load(Ordering::SeqCst), 1);
    assert!(channel.held().is_none());
}

#[tokio::test]
async fn the_handler_never_sees_the_up_front_approval() {
    struct Sees(Arc<Mutex<Vec<bool>>>);
    #[async_trait]
    impl CommandHandler for Sees {
        async fn execute(&self, _: Value, context: CommandContext) -> CommandResult<Value> {
            self.0
                .lock()
                .unwrap()
                .push(context.server().up_front_approval.is_some());
            success(json!(null))
        }
    }
    let seen = Arc::new(Mutex::new(Vec::new()));
    let registry = CommandRegistry::new();
    registry
        .register(CommandDefinition::new(
            "peek-run",
            "Peek",
            vec![],
            Sees(Arc::clone(&seen)),
        ))
        .unwrap();
    let mut context = CommandContext::new();
    context.server_mut().up_front_approval = Some(Arc::new(relay::UpFrontApproval::new(
        "afd-batch",
        Some("[]".into()),
        false,
        Vec::new(),
        Arc::new(relay::ApprovalRelayChannel::never_asks()),
    )));
    registry.execute("peek-run", json!({}), Some(context)).await;
    assert_eq!(*seen.lock().unwrap(), vec![false]);
}

#[tokio::test]
async fn a_single_command_answer_is_never_an_up_front_approval() {
    let harness = setup_with(ApprovalPolicy::Required, |options| {
        options.with_relay(ApprovalRelay::McpElicitation)
    });
    let answers = Arc::new(relay::RoundAnswers {
        accepted: vec![accepted_answer(START + 4 * 60_000)],
        declined: Vec::new(),
    });
    let channel = Arc::new(relay::ApprovalRelayChannel::up_front(Box::new(move || {
        Some(Arc::clone(&answers))
    })));
    let step = relay::UpFrontStep {
        index: 0,
        command: "todo-delete".into(),
        dynamic: false,
        input: Some(validated(1)),
        sent: None,
        approval: Some(ApprovalPolicy::Required),
        confirm_prompt: None,
    };
    let mut context = CommandContext::new().with_actor(agent());
    context.server_mut().up_front_approval = Some(Arc::new(relay::UpFrontApproval::new(
        "afd-batch",
        Some("[]".into()),
        false,
        vec![step],
        Arc::clone(&channel),
    )));
    let held = harness
        .call("todo-delete", json!({ "id": 1 }), context)
        .await;
    assert!(!held.success);
    assert_eq!(harness.handled.load(Ordering::SeqCst), 0);
    assert!(channel.held().is_some());
}

/// An approver's call ("Approval evidence from an approver client"), as the MCP server marks it.
fn approver_context(evidence: Option<&str>) -> CommandContext {
    let mut context = CommandContext::new().with_actor(agent());
    context.server_mut().approver = Some(Arc::new(super::approver::ApproverCall::new(
        evidence.map(str::to_owned),
    )));
    context
}

#[tokio::test]
async fn an_approvers_carried_evidence_is_taken_once_by_the_first_command() {
    let harness = setup_with(ApprovalPolicy::Required, |options| {
        options.with_include_token(false)
    });
    let held = harness
        .call("todo-delete", json!({ "id": 1 }), approver_context(None))
        .await;
    // The token reaches an approver whatever `include_token` says.
    let token = held.error.unwrap().details.unwrap()["approvalToken"]
        .as_str()
        .unwrap()
        .to_owned();
    let context = approver_context(Some(&token));
    // The command the call routes to takes it, even one that needs no approval ...
    assert!(
        harness
            .call("todo-list", json!({}), context.clone())
            .await
            .success
    );
    // ... so a command run after it in process never sees it.
    let nested = harness
        .call("todo-delete", json!({ "id": 1 }), context)
        .await;
    let details = nested.error.unwrap().details.unwrap();
    assert!(!details.contains_key("reason"), "{details:?}");
    // The token binds the approver's principal: as a plain actor's evidence it does not hold.
    let outside = harness
        .agent_call("todo-delete", json!({ "id": 1 }), Some(&token))
        .await;
    assert_eq!(
        outside.error.unwrap().details.unwrap()["reason"],
        "actor-mismatch"
    );
    assert_eq!(harness.handled(), 1);
}

/// `spec/recovery.md`, "Engine errors": a hold whose suggestion tells the caller to call the
/// command on its own has no recovery (the caller reshapes the call), and a hold that waits on a
/// person's approval is `external`.
#[tokio::test]
async fn a_hold_recovers_as_its_suggestion_says() {
    let harness = setup_with(ApprovalPolicy::Required, |options| {
        options
            .with_relay(ApprovalRelay::McpElicitation)
            .with_include_token(false)
    });
    let hold = |relay: Option<Arc<relay::ApprovalRelayChannel>>| {
        let mut context = CommandContext::new();
        context.server_mut().approval_relay = relay;
        let registry = &harness.registry;
        async move {
            registry
                .execute("todo-delete", json!({ "id": 1 }), Some(context))
                .await
                .error
                .expect("held")
        }
    };

    // Inside another command: the relay never asks, so the caller calls the command on its own.
    let inside = hold(Some(Arc::new(relay::ApprovalRelayChannel::never_asks()))).await;
    assert_eq!(inside.code, "APPROVAL_REQUIRED");
    assert!(inside
        .suggestion
        .as_deref()
        .unwrap()
        .ends_with("Call todo-delete on its own so the client can ask the user."));
    assert!(inside.recovery.is_none(), "{inside:?}");

    // No relay on this request: a person approves and the application retries.
    let outside = hold(None).await;
    assert_eq!(outside.code, "APPROVAL_REQUIRED");
    assert!(outside
        .suggestion
        .as_deref()
        .unwrap()
        .ends_with("the application retries the same call once it has recorded the approval."));
    assert_eq!(
        serde_json::to_value(&outside.recovery).unwrap(),
        json!({ "kind": "external" })
    );
    assert_eq!(harness.handled.load(Ordering::SeqCst), 0);
}
