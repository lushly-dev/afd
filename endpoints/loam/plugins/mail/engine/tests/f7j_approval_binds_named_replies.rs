//! Step F7j (the app's amendment, E2): the approval of a part send binds the
//! replies it names. The token is bound to the command and its input,
//! `replies` included, so a part send approved for one list never sends
//! another, nor the whole set, and a whole send's approval never sends a part.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::Value;
use support::parts::{held, input, sent_to, with_token, world, written};
use support::synced::Fixture;

fn refused(result: &Value) {
    assert_eq!(result["success"], false, "{result}");
    // Not run: held again, for the input it was given.
    assert_eq!(result["error"]["code"], "APPROVAL_REQUIRED", "{result}");
}

#[test]
fn an_approval_for_one_list_is_refused_for_another() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let ada = input(&set, set.revision, Some(&[set.ada]));
    let token = held(&fixture, &ada);

    refused(&with_token(
        &fixture,
        input(&set, set.revision, Some(&[set.bea])),
        &token,
    ));
    refused(&with_token(
        &fixture,
        input(&set, set.revision, Some(&[set.ada, set.bea])),
        &token,
    ));
    refused(&with_token(
        &fixture,
        input(&set, set.revision, None),
        &token,
    ));
    assert!(sent_to(&fixture).is_empty());

    // The list it was approved for sends that list alone.
    let sent = with_token(&fixture, ada, &token);
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent_to(&fixture), ["ada@example.com"]);
}

#[test]
fn an_approval_for_the_whole_set_is_refused_for_a_part() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let token = held(&fixture, &input(&set, set.revision, None));
    refused(&with_token(
        &fixture,
        input(&set, set.revision, Some(&[set.cy])),
        &token,
    ));
    assert!(sent_to(&fixture).is_empty());
}

#[test]
fn the_same_ids_in_another_order_need_their_own_approval() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let token = held(
        &fixture,
        &input(&set, set.revision, Some(&[set.ada, set.cy])),
    );
    refused(&with_token(
        &fixture,
        input(&set, set.revision, Some(&[set.cy, set.ada])),
        &token,
    ));
    assert!(sent_to(&fixture).is_empty());
}
