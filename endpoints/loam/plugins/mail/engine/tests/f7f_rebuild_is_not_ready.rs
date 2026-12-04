//! Step F7f (the app's amendment, E3), from its review: while a rebuild is
//! under way the derived senders are gone, so a batch of known senders and
//! its preview are refused `SCREENING_NOT_READY`, which can be retried, and
//! never `SENDER_NOT_FOUND`, which cannot.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::json;
use support::batch::{BATCH, SHOW, STRANGER, decision, preview, world};
use support::synced::Fixture;

#[test]
fn a_batch_during_a_rebuild_is_not_ready_not_unknown() {
    let fixture = Fixture::new(world);
    let decisions = json!([decision(STRANGER, "out")]);
    let digest = preview(&fixture, &decisions)["digest"].clone();
    fixture
        .engine
        .with_store(|store| store.rebuild_begin())
        .unwrap();

    let input = json!({ "decisions": decisions, "digest": digest });
    for result in [
        fixture.agent("a", BATCH, input.clone()),
        fixture.person(BATCH, input.clone()),
        fixture.agent("a", SHOW, json!({ "decisions": decisions })),
    ] {
        assert_eq!(result["success"], false, "{result}");
        assert_eq!(result["error"]["code"], "SCREENING_NOT_READY", "{result}");
        assert_eq!(result["error"]["retryable"], true, "{result}");
        assert!(
            result["error"]["details"].get("approvalToken").is_none(),
            "{result}"
        );
    }
}
