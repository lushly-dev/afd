//! Step F7h (the app's amendment, E7) over the server's HTTP routes, as Loam
//! and the command line reach it: a token made with the `approver` role
//! settles a send of unknown outcome, as the person at a terminal does
//! through `/cli`; a token made with the `agent` role, and a script on
//! `/cli`, are refused `FORBIDDEN`. Nothing is held for approval.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;

use loam_mail::serve::router;
use loam_mail::store::OutboundState;
use serde_json::json;
use support::settle::http::{CLI_TOKEN, PORT, call, cli, make_token};
use support::settle::{
    ONLY_THE_PERSON, SETTLE, attempt, unknown_draft, unknown_unsubscribe, world,
};
use support::synced::Fixture;

#[test]
fn an_approver_and_the_person_settle_over_http_and_no_one_else_does() {
    let fixture = Fixture::new(world);
    let draft = unknown_draft(&fixture);
    let (_, unsubscribe) = unknown_unsubscribe(&fixture);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let agent = make_token(&fixture.registry, "claude", "agent").await;
        let loam = make_token(&fixture.registry, "Loam", "approver").await;
        let app = router(
            &fixture.registry,
            Arc::clone(&fixture.engine),
            PORT,
            CLI_TOKEN,
        )
        .unwrap();

        for outbound in [draft.outbound, unsubscribe] {
            let input = json!({ "outbound": outbound, "went": true });
            let by_agent = call(&app, &agent, SETTLE, input.clone()).await;
            assert_eq!(by_agent["error"]["code"], "FORBIDDEN", "{by_agent}");
            assert_eq!(by_agent["error"]["suggestion"], ONLY_THE_PERSON);
            let by_script = cli(&app, SETTLE, input, false).await;
            assert_eq!(by_script["error"]["code"], "FORBIDDEN", "{by_script}");
        }
        assert_eq!(attempt(&fixture, draft.outbound), OutboundState::Unknown);
        assert_eq!(attempt(&fixture, unsubscribe), OutboundState::Unknown);

        // Loam's approver token: settled, with no approval asked.
        let settled = call(
            &app,
            &loam,
            SETTLE,
            json!({ "outbound": draft.outbound, "went": false }),
        )
        .await;
        assert_eq!(settled["success"], true, "{settled}");
        assert_eq!(settled["data"]["draft"]["state"], "open", "{settled}");

        // The person at a terminal, forwarded to the server.
        let by_person = cli(
            &app,
            SETTLE,
            json!({ "outbound": unsubscribe, "went": true }),
            true,
        )
        .await;
        assert_eq!(by_person["success"], true, "{by_person}");
    });
    assert_eq!(attempt(&fixture, draft.outbound), OutboundState::Failed);
    assert_eq!(attempt(&fixture, unsubscribe), OutboundState::Sent);
}
