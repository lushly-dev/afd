//! Step F7j (the app's amendment, E2): after a part send the set is
//! `partial`, and `sent` once its last reply goes, by a part send or by a
//! send of the rest.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::json;
use support::parts::{LIST, approved, input, revision, sent_to, show, world, written};
use support::synced::Fixture;

#[test]
fn partial_after_a_part_and_sent_after_the_last() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let first = approved(&fixture, input(&set, set.revision, Some(&[set.ada])));
    assert_eq!(first["data"]["state"], "partial", "{first}");
    assert_eq!(show(&fixture, set.id)["state"], "partial");

    let now = revision(&fixture, set.id);
    let second = approved(&fixture, input(&set, now, Some(&[set.cy])));
    assert_eq!(second["data"]["state"], "partial", "{second}");

    let now = revision(&fixture, set.id);
    let last = approved(&fixture, input(&set, now, Some(&[set.bea])));
    assert_eq!(last["success"], true, "{last}");
    assert_eq!(last["data"]["state"], "sent", "{last}");
    assert_eq!(show(&fixture, set.id)["state"], "sent");
    assert_eq!(
        sent_to(&fixture),
        ["ada@example.com", "cy@example.net", "bea@example.org"]
    );
    let listed = fixture.person(LIST, json!({}));
    assert_eq!(listed["data"]["replysets"][0]["state"], "sent", "{listed}");
    assert_eq!(listed["data"]["replysets"][0]["sentReplies"], 3, "{listed}");
}

#[test]
fn a_send_without_replies_sends_the_rest_of_a_partial_set() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    approved(&fixture, input(&set, set.revision, Some(&[set.bea])));
    let now = revision(&fixture, set.id);
    let rest = approved(&fixture, input(&set, now, None));
    assert_eq!(rest["success"], true, "{rest}");
    assert_eq!(rest["data"]["state"], "sent", "{rest}");
    assert_eq!(rest["data"]["sent"], 2, "{rest}");
    assert_eq!(
        sent_to(&fixture),
        ["bea@example.org", "ada@example.com", "cy@example.net"]
    );
}
