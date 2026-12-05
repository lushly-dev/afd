//! Step F7h (the app's amendment, E7), from its third review: the two races
//! a send of unknown outcome must not lose, each driven by settling it at
//! the moment the race opens.
//!
//! - A refusal names the attempt the same store read found `unknown`, not
//!   whatever a later read finds once the person has settled it.
//! - At the terminal, a send of a draft left `unknown` is bound to the
//!   revision its preview showed, so settling it between the preview and
//!   the send cannot let an approval be asked for a draft never shown.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;

use afd::{CommandMiddleware, CommandResult};
use async_trait::async_trait;
use loam_mail::cli::{Caller, EXIT_FAILED, Local, Runner, run_on};
use loam_mail::engine::Engine;
use loam_mail::secrets::InMemory;
use loam_mail::store::OutboundState;
use serde_json::{Value, json};
use support::settle::{attempt, names_its_attempt, unknown_draft, unknown_reply, world};
use support::synced::{Fixture, Scripted};

/// Settles `outbound` as `went` straight in the store.
fn settle(engine: &Engine, outbound: i64, went: bool) {
    let settled = engine
        .with_store(|store| store.settle_outbound(outbound, went, 1))
        .unwrap();
    assert!(settled.is_some());
}

/// Settles `outbound` as having gone the moment a command is refused for a
/// send of unknown outcome, before anything after the refusal reads again.
fn settle_on_refusal(fixture: &Fixture, outbound: i64) {
    let engine = Arc::clone(&fixture.engine);
    let hook: CommandMiddleware = Arc::new(move |_name, _input, context, next| {
        let engine = Arc::clone(&engine);
        Box::pin(async move {
            let result = next(context).await;
            if result
                .error
                .as_ref()
                .is_some_and(|error| error.code == "SEND_OUTCOME_UNKNOWN")
            {
                settle(&engine, outbound, true);
            }
            result
        })
    });
    fixture.registry.add_middleware(hook);
}

#[test]
fn a_refusal_names_the_attempt_its_own_read_found() {
    let fixture = Fixture::new(world);
    let draft = unknown_draft(&fixture);
    settle_on_refusal(&fixture, draft.outbound);
    let update = fixture.person(
        "mail-draft-update",
        json!({ "draft": draft.draft, "revision": draft.revision, "body": "x" }),
    );
    names_its_attempt(&update, draft.outbound);
    assert_eq!(attempt(&fixture, draft.outbound), OutboundState::Sent);

    let fixture = Fixture::new(world);
    let reply = unknown_reply(&fixture);
    settle_on_refusal(&fixture, reply.outbound);
    let update = fixture.person(
        "mail-replyset-update",
        json!({
            "replyset": reply.replyset,
            "revision": reply.revision,
            "reply": reply.reply,
            "text": "x",
        }),
    );
    names_its_attempt(&update, reply.outbound);
    assert_eq!(attempt(&fixture, reply.outbound), OutboundState::Sent);
}

/// The command line's runner, settling `outbound` as not gone right after
/// the terminal reads the draft's preview.
struct SettlesAfterTheShow<'a> {
    local: Local<'a>,
    engine: Arc<Engine>,
    outbound: i64,
}

#[async_trait]
impl Runner for SettlesAfterTheShow<'_> {
    async fn run(
        &self,
        name: &str,
        input: Value,
        terminal: bool,
        approval: Option<String>,
    ) -> CommandResult<Value> {
        let result = self.local.run(name, input, terminal, approval).await;
        if name == "mail-draft-show" {
            settle(&self.engine, self.outbound, false);
        }
        result
    }
}

#[test]
fn the_terminal_never_asks_for_a_draft_its_preview_did_not_show() {
    let fixture = Fixture::new(world);
    let draft = unknown_draft(&fixture);
    let sent_before = fixture.smtp.received().len();
    let runner = SettlesAfterTheShow {
        local: Local(&fixture.registry),
        engine: Arc::clone(&fixture.engine),
        outbound: draft.outbound,
    };
    // The revision the draft will reopen at once settled.
    let args = vec![
        "mail-draft-send".to_string(),
        json!({ "draft": draft.draft, "revision": draft.revision + 1 }).to_string(),
    ];
    let mut person = Scripted {
        approve: true,
        asked: Vec::new(),
        typed: std::collections::VecDeque::new(),
    };
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let status = run_on(
        &args,
        &fixture.registry,
        &runner,
        Caller::Terminal(&mut person),
        &InMemory::default(),
        &mut out,
        &mut err,
    )
    .unwrap();
    let (out, err) = (
        String::from_utf8(out).unwrap(),
        String::from_utf8(err).unwrap(),
    );
    assert_eq!(status, EXIT_FAILED, "{out}{err}");
    assert!(person.asked.is_empty(), "{:?}", person.asked);
    let refused: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(refused["error"]["code"], "PREVIEW_CHANGED", "{refused}");
    assert_eq!(fixture.smtp.received().len(), sent_before);
}
