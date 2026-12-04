//! Step F7h (the app's amendment, E7): an unsubscribe of unknown outcome is
//! settled `sent` or `failed` and nothing is reopened or sent again:
//! unsubscribing again is a new confirmation from `mail-unsubscribe-show`.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::OutboundState;
use serde_json::json;
use support::settle::{SETTLE, attempt, unknown_sends, unknown_unsubscribe, world};
use support::synced::Fixture;

#[test]
fn an_unsubscribe_is_settled_and_nothing_is_reopened() {
    for (went, state) in [(true, OutboundState::Sent), (false, OutboundState::Failed)] {
        let fixture = Fixture::new(world);
        let (message, outbound) = unknown_unsubscribe(&fixture);
        let drafts_before = fixture.person("mail-draft-list", json!({}));

        let settled = fixture.person(SETTLE, json!({ "outbound": outbound, "went": went }));
        assert_eq!(settled["success"], true, "{settled}");
        assert_eq!(settled["data"]["kind"], "unsubscribe", "{settled}");
        assert_eq!(settled["data"]["state"], state.as_str(), "{settled}");
        assert!(settled["data"]["draft"].is_null(), "{settled}");
        assert!(settled["data"]["replyset"].is_null(), "{settled}");
        assert_eq!(attempt(&fixture, outbound), state);
        assert_eq!(unknown_sends(&fixture), 0);

        // Nothing was sent again, and no draft appeared.
        assert_eq!(fixture.smtp.received().len(), 1, "went: {went}");
        assert_eq!(
            fixture.person("mail-draft-list", json!({}))["data"],
            drafts_before["data"]
        );
        // Unsubscribing again is a new question to the person.
        let shown = fixture.person("mail-unsubscribe-show", json!({ "message": message }));
        let again = fixture.person(
            "mail-unsubscribe",
            json!({ "message": message, "digest": shown["data"]["unsubscribe"]["digest"] }),
        );
        assert_eq!(again["error"]["code"], "APPROVAL_REQUIRED", "{again}");
        assert_eq!(fixture.smtp.received().len(), 1, "went: {went}");
    }
}
