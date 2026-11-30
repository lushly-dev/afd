//! The local page's mark is the call's own, whatever trace id it runs under (#3590). Since #3430
//! AFD draws every MCP call's trace id itself, batch items' and pipeline steps' included, but a
//! caller in process still sets its own call's (`CommandContext::trace_id`). So an embedder can
//! send a person-gated call over the local page's MCP arm under the trace id another call runs
//! under. Neither may refuse, or answer, the other's local-page decision.
use crate::support;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use afd::{CommandContext, CommandHandler, CommandInterface, CommandResult};
use async_trait::async_trait;
use serde_json::{Value, json};
use support::local::{Local, decide, decision_of};
use support::person::{MANIFEST, Seen};
use support::plugins::{Raw, closure};
use tokio::sync::Notify;
use umbel::plugins::PluginCommand;
use umbel::testkit::mcp::{Stdio, command_result};

/// The signals between Ada's waiting call and the test.
#[derive(Default)]
struct Signals {
    /// Ada's call waits in the host's check before it begins her decision.
    checking: Notify,
    /// Ada's call may go on.
    release: Notify,
    /// Ada's check has waited once.
    waited: AtomicBool,
    /// The context Ada's call runs under, as the host's check sees it: her trace id, actor and
    /// host fields.
    ada: Mutex<Option<CommandContext>>,
    /// The proposal and trace id of every check the host ran, in order.
    checks: Mutex<Vec<(String, Option<String>)>>,
}

/// `gate-preview`. The host runs it as the caller, under the call's own trace id, before it
/// begins a decision, while the plugin gate's local arm holds the call's slot; the first such
/// check of proposal `ada` keeps the context it ran under and waits there.
struct Preview(Arc<Signals>);

#[async_trait]
impl CommandHandler for Preview {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let checking = context
            .extra
            .get("dev.umbel/person-check")
            .is_some_and(|check| !check.is_null());
        if checking {
            self.0.checks.lock().unwrap().push((
                input["proposal"].as_str().unwrap_or_default().to_owned(),
                context.trace_id.clone(),
            ));
        }
        if checking && input["proposal"] == "ada" && !self.0.waited.swap(true, Ordering::SeqCst) {
            *self.0.ada.lock().unwrap() = Some(context.clone());
            self.0.checking.notify_one();
            self.0.release.notified().await;
        }
        afd::success(json!({ "preview": format!("Proposal {}: apply it", input["proposal"]) }))
    }
}

/// The `gate` plugin: `gate-approve` records the mark it was handed, `gate-preview` is
/// [`Preview`].
fn plugin(seen: &Seen, signals: &Arc<Signals>) -> Raw {
    let (seen, signals) = (seen.clone(), Arc::clone(signals));
    Raw::new(MANIFEST.to_owned(), move |_| {
        let answer = |input: Value, _: CommandContext| afd::success(json!({ "done": input }));
        let seen = seen.clone();
        Ok(vec![
            closure("gate-approve", move |input, context| {
                seen.0.lock().unwrap().push(json!({
                    "command": "gate-approve",
                    "input": input,
                    "mark": context.extra.get("dev.umbel/person-decision"),
                }));
                afd::success(json!({ "done": input["proposal"] }))
            }),
            closure("gate-reject", answer),
            closure("gate-terminal", answer),
            PluginCommand::handler("gate-preview", Preview(Arc::clone(&signals))),
        ])
    })
}

/// `afd-pipe` over its own stdio session: one `gate-approve` step for `proposal`, under a trace
/// id the server draws. Answers the step's outcome.
async fn piped(local: &Local, proposal: &str) -> Value {
    let mut stdio = Stdio::connect(&local.host).await;
    let response = stdio
        .request(
            "tools/call",
            json!({ "name": "afd-pipe", "arguments": {
                "id": "ada-pipeline",
                "steps": [{ "command": "gate-approve", "input": { "proposal": proposal } }],
                "confirm": ["gate-approve"],
            } }),
        )
        .await;
    let result = command_result(&response);
    let step = &result["steps"][0];
    assert!(step.is_object(), "{result}");
    if step["error"].is_object() {
        json!({ "success": false, "error": step["error"] })
    } else {
        json!({ "success": true, "data": step["data"] })
    }
}

/// Bo's call in process, through the local page's MCP arm, as the same stdio caller, under the
/// trace id of `ada`'s call, which he chose.
async fn in_process(local: &Local, ada: &CommandContext, proposal: &str) -> Value {
    let mut context = CommandContext::new();
    context.trace_id = ada.trace_id.clone();
    context.actor = ada.actor.clone();
    context.extra = ada.extra.clone();
    context.extra.remove("dev.umbel/person-check");
    context.interface = Some(CommandInterface::Mcp);
    let result = local
        .host
        .registry()
        .execute(
            "gate-approve",
            json!({ "proposal": proposal }),
            Some(context),
        )
        .await;
    serde_json::to_value(result).unwrap()
}

#[tokio::test]
async fn two_calls_sharing_a_trace_id_keep_their_own_local_marks() {
    let signals = Arc::new(Signals::default());
    let local = Local::start_plugin("", |seen| plugin(seen, &signals)).await;
    // Ada's pipeline step, over stdio: it waits in the host's check before her decision is
    // begun, its slot held.
    let ada = piped(&local, "ada");
    // Bo's call, in process under the very trace id Ada's step runs under, sent while it waits.
    let bo = async {
        // Bounded, so a step that never reaches its check fails the test instead of hanging.
        let waited = std::time::Duration::from_secs(30);
        let outcome = match tokio::time::timeout(waited, signals.checking.notified()).await {
            Ok(()) => {
                let ada = signals.ada.lock().unwrap().clone().unwrap();
                assert!(ada.trace_id.is_some(), "Ada's step runs under a trace id");
                Some((in_process(&local, &ada, "bo").await, ada))
            }
            Err(_) => None,
        };
        signals.release.notify_one();
        outcome
    };
    // Bounded as a whole too, so a call that stalls behind the other fails instead of hanging.
    let (ada, bo) = tokio::time::timeout(std::time::Duration::from_secs(60), async {
        tokio::join!(ada, bo)
    })
    .await
    .expect("the two calls ran side by side");
    let (bo, ada_context) =
        bo.unwrap_or_else(|| panic!("Ada's step never reached its check: {ada}"));
    // Neither was refused for the other's slot: each was asked for a decision of its own on the
    // page.
    assert_eq!(bo["error"]["code"], "CONFIRMATION_REQUIRED", "{bo}");
    assert_eq!(bo["error"]["retryable"], true, "{bo}");
    let bo_decision = decision_of(&bo);
    let ada_decision = decision_of(&ada);
    assert_ne!(bo_decision, ada_decision);
    // And both were begun under the one trace id: each check runs under its call's own.
    let checks = signals.checks.lock().unwrap().clone();
    let trace_of = |proposal: &str| {
        checks
            .iter()
            .find(|(checked, _)| checked == proposal)
            .and_then(|(_, trace)| trace.clone())
            .unwrap_or_else(|| panic!("no check of {proposal}: {checks:?}"))
    };
    assert_eq!(trace_of("ada"), trace_of("bo"), "{checks:?}");
    assert_eq!(ada_context.trace_id, Some(trace_of("ada")));
    assert_eq!(local.seen.runs("gate-approve"), 0);
    // Each decision answers its own call alone: approved, each call sent again (Bo's under
    // Ada's trace id still) runs with its own mark. The two are sent one after the other, so
    // this half checks the hand-over, not the race above.
    for (proposal, decision) in [("bo", &bo_decision), ("ada", &ada_decision)] {
        assert_eq!(decide(&local, decision, "approve").await.status, 200);
        let ran = match proposal {
            "bo" => in_process(&local, &ada_context, proposal).await,
            _ => piped(&local, proposal).await,
        };
        assert_eq!(ran["success"], true, "{ran}");
        let runs = local.seen.of("gate-approve");
        let run = runs.last().unwrap();
        assert_eq!(run["input"]["proposal"], proposal, "{runs:?}");
        assert_eq!(run["mark"]["id"], decision.as_str(), "{runs:?}");
        assert_eq!(run["mark"]["level"], "local", "{runs:?}");
    }
    assert_eq!(local.seen.runs("gate-approve"), 2);
}
