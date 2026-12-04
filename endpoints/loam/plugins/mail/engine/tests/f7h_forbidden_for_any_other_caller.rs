//! Step F7h (the app's amendment, E7): only the person settles a send of
//! unknown outcome. An agent's token over MCP, stdio's one caller and a
//! script at the command line are refused `FORBIDDEN` before anything is
//! read: an attempt that does not exist is refused the same way, and the
//! attempt of unknown outcome is left as it was.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::OutboundState;
use serde_json::{Value, json};
use support::settle::{ONLY_THE_PERSON, SETTLE, attempt, unknown_draft, world};
use support::synced::Fixture;

#[test]
fn any_caller_but_the_person_is_refused_before_anything_is_read() {
    let fixture = Fixture::new(world);
    let unknown = unknown_draft(&fixture);

    for outbound in [unknown.outbound, 9_999] {
        for went in [true, false] {
            let input = json!({ "outbound": outbound, "went": went });
            let callers: [(&str, Value); 3] = [
                (
                    "an agent's token",
                    fixture.agent("tok_a", SETTLE, input.clone()),
                ),
                ("stdio's caller", fixture.stdio(SETTLE, input.clone())),
                ("a script", fixture.cli(SETTLE, input.clone())),
            ];
            for (who, refused) in callers {
                assert_eq!(refused["error"]["code"], "FORBIDDEN", "{who}: {refused}");
                assert_eq!(
                    refused["error"]["suggestion"], ONLY_THE_PERSON,
                    "{who}: {refused}"
                );
            }
        }
    }

    assert_eq!(attempt(&fixture, unknown.outbound), OutboundState::Unknown);
    let shown = fixture.person("mail-draft-show", json!({ "draft": unknown.draft }));
    assert_eq!(shown["data"]["state"], "unknown", "{shown}");
    assert_eq!(shown["data"]["revision"], unknown.revision, "{shown}");
}
