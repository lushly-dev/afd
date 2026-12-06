//! Step F7j (the app's amendment, E2): a `replies` that does not name unsent
//! replies of the set is `INVALID_INPUT` ("Name unsent replies of this set,
//! from mail-replyset-show."), from the preview and from the send before it
//! is held, so no approval is ever asked for it and nothing is sent.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::{Value, json};
use support::parts::{
    PART_PREVIEW, PART_SEND, Set, approved, input, names_no_unsent, revision, sent_to, world,
    written,
};
use support::synced::Fixture;

/// The preview and the send of `replies` from `set` at its revision now are
/// each refused before any hold, and nothing more is sent.
fn refused_everywhere(fixture: &Fixture, set: &Set, replies: &Value) {
    let before = sent_to(fixture).len();
    let now = revision(fixture, set.id);
    let preview = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "revision": now, "replies": replies }),
    );
    names_no_unsent(&preview);
    let send = fixture.person(
        PART_SEND,
        json!({ "replyset": set.id, "revision": now, "replies": replies }),
    );
    names_no_unsent(&send);
    assert!(
        send["error"]["details"]["approvalToken"].is_null(),
        "{send}"
    );
    // A caller over MCP is refused the same way.
    let stdio = fixture.stdio(
        PART_SEND,
        json!({ "replyset": set.id, "revision": now, "replies": replies }),
    );
    names_no_unsent(&stdio);
    assert_eq!(sent_to(fixture).len(), before);
}

#[test]
fn an_empty_list_is_refused() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    refused_everywhere(&fixture, &set, &json!([]));
}

#[test]
fn an_id_not_in_the_set_is_refused() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let other = written(&fixture, "");
    refused_everywhere(&fixture, &set, &json!([other.ada]));
    refused_everywhere(&fixture, &set, &json!([set.ada, 999_999]));
    refused_everywhere(&fixture, &set, &json!([0]));
}

#[test]
fn a_duplicate_is_refused() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    refused_everywhere(&fixture, &set, &json!([set.bea, set.bea]));
    refused_everywhere(&fixture, &set, &json!([set.ada, set.bea, set.ada]));
}

#[test]
fn a_reply_already_sent_is_refused() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let sent = approved(&fixture, input(&set, set.revision, Some(&[set.ada])));
    assert_eq!(sent["success"], true, "{sent}");
    refused_everywhere(&fixture, &set, &json!([set.ada]));
    refused_everywhere(&fixture, &set, &json!([set.bea, set.ada]));
}

#[test]
fn a_list_of_anything_but_ids_is_the_registrys_refusal() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    for replies in [
        json!(["x"]),
        json!([1.5]),
        json!("1"),
        json!({ "reply": 1 }),
    ] {
        let send = fixture.person(
            PART_SEND,
            json!({ "replyset": set.id, "revision": set.revision, "replies": replies }),
        );
        assert_eq!(send["error"]["code"], "VALIDATION_ERROR", "{send}");
    }
    assert!(sent_to(&fixture).is_empty());
}

/// Review finding 16: a list of more replies than a reply set can hold (51
/// distinct ids) is refused by the preview and by the send before any hold.
#[test]
fn a_list_longer_than_any_set_is_refused_before_any_token() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let mut many: Vec<i64> = vec![set.ada, set.bea, set.cy];
    many.extend((1..=48).map(|n| 1_000_000 + n));
    assert_eq!(many.len(), 51);
    for name in [PART_PREVIEW, PART_SEND] {
        let refused = fixture.person(name, input(&set, set.revision, Some(&many)));
        names_no_unsent(&refused);
        assert!(
            refused["error"]["message"]
                .as_str()
                .unwrap()
                .contains("more replies than a reply set holds"),
            "{refused}"
        );
        assert!(
            refused["error"]["details"]["approvalToken"].is_null(),
            "{refused}"
        );
    }
    assert!(sent_to(&fixture).is_empty());
}

/// Review finding 12: a part send of a set already sent whole is checked
/// against its revision first, so a stale revision is `PREVIEW_CHANGED`, and
/// at its revision now it is refused for naming a reply that is not unsent,
/// by the preview, the send and the terminal alike.
#[test]
fn a_part_send_of_a_sent_set_is_checked_against_its_revision_first() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let whole = approved(&fixture, input(&set, set.revision, None));
    assert_eq!(whole["success"], true, "{whole}");
    let now = revision(&fixture, set.id);
    assert!(now > set.revision, "sending raises the revision");
    let before = sent_to(&fixture).len();
    for name in [PART_PREVIEW, PART_SEND] {
        let stale = fixture.person(name, input(&set, set.revision, Some(&[set.ada])));
        assert_eq!(stale["error"]["code"], "PREVIEW_CHANGED", "{name}: {stale}");
        // Re-check finding 40: the whole set's preview would show replies this
        // send does not send, so a part command names its own preview.
        assert_eq!(
            stale["error"]["suggestion"],
            "Read it again with mail-replyset-part-preview, naming the same replies, and ask the person again.",
            "{name}: {stale}"
        );
        let current = fixture.person(name, input(&set, now, Some(&[set.ada])));
        names_no_unsent(&current);
    }
    for (asked, code) in [(set.revision, "PREVIEW_CHANGED"), (now, "INVALID_INPUT")] {
        let args = input(&set, asked, Some(&[set.ada])).to_string();
        let (status, out, err, prompted) = fixture.terminal(&[PART_SEND, &args], true);
        assert_ne!(status, 0, "{out}{err}");
        assert!(prompted.is_empty(), "{prompted:?}");
        let refused: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(refused["error"]["code"], code, "{refused}");
        if code == "PREVIEW_CHANGED" {
            let suggestion = refused["error"]["suggestion"].as_str().unwrap_or_default();
            assert!(
                suggestion.contains("mail-replyset-part-preview"),
                "{refused}"
            );
        }
        if code == "INVALID_INPUT" {
            names_no_unsent(&refused);
        }
    }
    assert_eq!(sent_to(&fixture).len(), before);
}
