//! Step F7f (the app's amendment, E3): every refusal of
//! `mail-sender-screen-batch` comes before its hold, so an agent's call with
//! input the batch refuses gets that refusal, never `APPROVAL_REQUIRED`, and
//! the person is never asked about a batch that cannot be decided. Its
//! preview refuses the same, and an output budget too small for it is
//! `PREVIEW_TOO_LARGE`. Each suggestion is in E3's words.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use afd::{ActorKind, CommandContext, CommandInterface};
use loam_mail::screen_batch::MOST_DECISIONS;
use serde_json::{Value, json};
use support::batch::{BATCH, NEWS, SHOW, STRANGER, classes, decision, preview, world};
use support::synced::Fixture;

const DIGEST: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/// The code and suggestion of `result`, which must be a failure.
fn refusal(result: &Value) -> (String, String) {
    assert_eq!(result["success"], false, "{result}");
    assert_ne!(result["error"]["code"], "APPROVAL_REQUIRED", "{result}");
    assert!(
        result["error"]["details"].get("approvalToken").is_none(),
        "no hold, so no approval token: {result}"
    );
    (
        result["error"]["code"].as_str().unwrap().to_string(),
        result["error"]["suggestion"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
    )
}

/// Asserts that the batch with `decisions` is refused `code` with
/// `suggestion` for an agent, for stdio's caller and for the person, and
/// that its preview is refused the same.
fn refused(fixture: &Fixture, decisions: &Value, code: &str, suggestion: &str) {
    let input = json!({ "decisions": decisions, "digest": DIGEST });
    for result in [
        fixture.agent("a", BATCH, input.clone()),
        fixture.stdio(BATCH, input.clone()),
        fixture.person(BATCH, input),
        fixture.agent("a", SHOW, json!({ "decisions": decisions })),
    ] {
        let (got, said) = refusal(&result);
        assert_eq!(got, code, "{decisions}: {result}");
        assert!(said.contains(suggestion), "{decisions}: {result}");
    }
}

#[test]
fn every_refusal_comes_before_the_hold() {
    let fixture = Fixture::new(world);
    let before = classes(&fixture);

    // A missing `digest` or `decisions`: the registry's own refusal.
    for input in [
        json!({ "decisions": [decision(STRANGER, "out")] }),
        json!({ "digest": DIGEST }),
    ] {
        let result = fixture.agent("a", BATCH, input.clone());
        assert_eq!(refusal(&result).0, "VALIDATION_ERROR", "{input}: {result}");
    }
    let result = fixture.agent("a", SHOW, json!({}));
    assert_eq!(refusal(&result).0, "VALIDATION_ERROR", "{result}");

    refused(
        &fixture,
        &json!([]),
        "INVALID_INPUT",
        "Give 1 to 19 decisions",
    );
    refused(
        &fixture,
        &json!([decision(STRANGER, "out"), decision(STRANGER, "in")]),
        "INVALID_INPUT",
        "Name each sender once.",
    );
    let too_many: Vec<Value> = (0..=MOST_DECISIONS)
        .map(|n| json!({ "sender": n + 1, "decision": "out" }))
        .collect();
    refused(
        &fixture,
        &json!(too_many),
        "INVALID_INPUT",
        &format!("Split the decisions into batches of at most {MOST_DECISIONS}."),
    );
    refused(
        &fixture,
        &json!([decision(STRANGER, "mine")]),
        "INVALID_INPUT",
        "Say an address is yours at the terminal with mail-sender-screen.",
    );
    refused(
        &fixture,
        &json!([decision(STRANGER, "maybe")]),
        "INVALID_INPUT",
        "Use in, out or undecided.",
    );
    // A sender that is not an id: each decision's keys are declared, so the
    // registry refuses it before the handler (the review's finding 3).
    refused(
        &fixture,
        &json!([{ "sender": "one", "decision": "out" }]),
        "VALIDATION_ERROR",
        "",
    );
    refused(
        &fixture,
        &json!([{ "decision": "out" }]),
        "INVALID_INPUT",
        "Give 1 to 19 decisions",
    );
    refused(
        &fixture,
        &json!([decision(STRANGER, "out"), { "sender": 1, "decision": "in" }]),
        "SENDER_NOT_FOUND",
        "Run mail-sender-list with waiting to see the senders.",
    );

    // A digest that is not the preview's now.
    let result = fixture.agent(
        "a",
        BATCH,
        json!({ "decisions": [decision(STRANGER, "out")], "digest": DIGEST }),
    );
    let (code, said) = refusal(&result);
    assert_eq!(code, "PREVIEW_CHANGED", "{result}");
    assert_eq!(
        said,
        "Read it again with mail-sender-screen-batch-show and ask the person again."
    );

    // A preview larger than the call's budget.
    let small = fixture.execute(
        SHOW,
        json!({ "decisions": [decision(STRANGER, "out")] }),
        CommandContext::new()
            .with_interface(CommandInterface::Cli)
            .with_actor(ActorKind::Human)
            .with_output_budget_ask(64),
    );
    assert_eq!(refusal(&small).0, "PREVIEW_TOO_LARGE", "{small}");

    assert_eq!(classes(&fixture), before, "nothing was decided");
}

#[test]
fn in_or_out_on_an_address_of_the_persons_is_refused_before_the_hold() {
    let fixture = Fixture::new(world);
    // The stranger's address becomes an account's while its sender row is
    // still there, as between an account's adding and the next settling.
    let database = fixture.directory.path().join("data").join("mail.sqlite3");
    rusqlite::Connection::open(database)
        .unwrap()
        .execute(
            "INSERT INTO account (provider, address, created_at) VALUES ('icloud', ?1, 0)",
            [STRANGER],
        )
        .unwrap();
    let before = classes(&fixture);
    for word in ["in", "out"] {
        refused(
            &fixture,
            &json!([decision(NEWS, "in"), decision(STRANGER, word)]),
            "INVALID_INPUT",
            "your own mail is never screened",
        );
    }
    // Taking a decision back is not screening it in or out.
    let shown = preview(&fixture, &json!([decision(STRANGER, "undecided")]));
    assert_eq!(shown["decisions"][0]["decision"], "undecided", "{shown}");
    assert_eq!(classes(&fixture), before);
}

#[test]
fn screening_not_ready_is_refused_before_the_hold_and_can_be_retried() {
    let fixture = Fixture::new(world);
    let decisions = json!([decision(STRANGER, "out")]);
    let digest = preview(&fixture, &decisions)["digest"].clone();
    fixture.make_stale();
    let input = json!({ "decisions": decisions, "digest": digest });
    for result in [
        fixture.agent("a", BATCH, input.clone()),
        fixture.person(BATCH, input.clone()),
        fixture.agent("a", SHOW, json!({ "decisions": decisions })),
    ] {
        let (code, said) = refusal(&result);
        assert_eq!(code, "SCREENING_NOT_READY", "{result}");
        assert_eq!(result["error"]["retryable"], true, "{result}");
        assert!(said.contains("screening.ready"), "{result}");
    }

    // Once derived again, the same batch is held for the person.
    let synced = fixture.cli("mail-sync", json!({}));
    assert_eq!(synced["success"], true, "{synced}");
    let held = fixture.person(BATCH, input);
    assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
}
