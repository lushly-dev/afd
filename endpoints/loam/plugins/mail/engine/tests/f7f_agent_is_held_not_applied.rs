//! Step F7f (the app's amendment, E3): a batch from a caller that is not
//! the person is held and never decides. An agent's token over MCP and
//! stdio's one caller get `APPROVAL_REQUIRED` with no approval token and the
//! engine's suggestion; a script at the command line, which gets a token
//! bound to itself, is refused `PERSON_REQUIRED` when it presents it; and the
//! person's token presented by an agent is refused. The summary holds no
//! address or name.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use afd::{Actor, ActorKind, CommandContext, CommandInterface};
use serde_json::json;
use support::batch::{
    BATCH, FROM_MESSAGES, NEWS, STRANGER, classes, decision, held, preview, world,
};
use support::synced::{Fixture, assert_labelled};

#[test]
fn an_agent_or_a_script_never_decides() {
    let fixture = Fixture::new(world);
    let before = classes(&fixture);
    let decisions = json!([decision(STRANGER, "out"), decision(NEWS, "in")]);
    let digest = preview(&fixture, &decisions)["digest"].clone();
    let input = json!({ "decisions": decisions, "digest": digest });

    for result in [
        fixture.agent("a", BATCH, input.clone()),
        fixture.stdio(BATCH, input.clone()),
    ] {
        let error = &result["error"];
        assert_eq!(error["code"], "APPROVAL_REQUIRED", "{result}");
        assert_eq!(error["retryable"], false, "{result}");
        assert!(error["details"].get("approvalToken").is_none(), "{result}");
        assert_eq!(
            error["details"]["summary"],
            "Decide on 2 senders: screen in 1 sender, so its mail is known; block 1 sender; 5 held messages change class",
            "{result}"
        );
        assert_labelled(&error["details"], FROM_MESSAGES);
        assert!(
            error["suggestion"]
                .as_str()
                .unwrap()
                .contains("loam-mail mail-sender-screen-batch"),
            "{result}"
        );
    }

    // A script's own token reaches the command, which refuses it.
    let by_script = fixture.cli(BATCH, input.clone());
    let token = by_script["error"]["details"]["approvalToken"]
        .as_str()
        .unwrap()
        .to_string();
    let presented = fixture.execute(
        BATCH,
        input.clone(),
        CommandContext::new()
            .with_interface(CommandInterface::Cli)
            .with_actor(ActorKind::Script)
            .with_approval(token),
    );
    assert_eq!(presented["error"]["code"], "PERSON_REQUIRED", "{presented}");

    // The person's token is bound to the person: an agent cannot use it.
    let token = held(&fixture, &input);
    let stolen = fixture.execute(
        BATCH,
        input,
        CommandContext::new()
            .with_interface(CommandInterface::Mcp)
            .with_actor(Actor::new(ActorKind::Agent).with_id("a"))
            .with_approval(token),
    );
    assert_eq!(stolen["success"], false, "{stolen}");
    // The gate does not take a token bound to another actor: the call is
    // held again, and an agent is given no token of its own.
    assert_eq!(stolen["error"]["code"], "APPROVAL_REQUIRED", "{stolen}");
    assert!(
        stolen["error"]["details"].get("approvalToken").is_none(),
        "{stolen}"
    );

    assert_eq!(classes(&fixture), before, "nothing was decided");
}
