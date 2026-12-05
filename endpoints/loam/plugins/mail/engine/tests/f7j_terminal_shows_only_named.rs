//! Step F7j (the app's amendment, E2): at the terminal,
//! `mail-replyset-part-send` shows the person the named replies alone, says how many of the
//! set's unsent replies it leaves, and sends what it showed.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::json;
use support::parts::{
    NAME_UNSENT, PART_SEND, SEND, TEXTS, approved, input, reply_state, sent_to, world, written,
    written_of,
};
use support::synced::Fixture;

#[test]
fn the_person_is_shown_and_sends_the_named_replies_alone() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let args = json!({ "replyset": set.id, "replies": [set.bea] }).to_string();
    let (status, out, err, asked) = fixture.terminal(&[PART_SEND, &args], true);
    assert_eq!(status, 0, "{out}{err}");
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert!(err.contains(TEXTS[1]), "{err}");
    assert!(!err.contains(TEXTS[0]) && !err.contains(TEXTS[2]), "{err}");
    assert!(
        err.contains("2 unsent reply/replies of this set are not in this send"),
        "{err}"
    );
    assert!(err.contains("1 of its 3 unsent replies"), "{err}");
    assert_eq!(sent_to(&fixture), ["bea@example.org"]);
    assert_eq!(reply_state(&fixture, set.id, set.ada), "open");
}

#[test]
fn a_list_the_engine_refuses_is_never_asked_about() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let args = json!({ "replyset": set.id, "replies": [set.bea, set.bea] }).to_string();
    let (status, out, err, asked) = fixture.terminal(&[PART_SEND, &args], true);
    assert_ne!(status, 0, "{out}{err}");
    assert!(asked.is_empty(), "{asked:?}");
    let refused: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(refused["error"]["code"], "INVALID_INPUT", "{refused}");
    assert!(sent_to(&fixture).is_empty());
}

#[test]
fn a_part_of_a_set_still_being_written_is_sent_at_the_terminal() {
    let fixture = Fixture::new(world);
    // Cy's reply is not written yet: the whole set cannot be sent, the rest can.
    let set = written_of(&fixture, "", 2);
    let whole = json!({ "replyset": set.id }).to_string();
    let (status, out, _, asked) = fixture.terminal(&[SEND, &whole], true);
    assert_ne!(status, 0);
    assert!(asked.is_empty(), "{asked:?}");
    let refused: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(refused["error"]["code"], "REPLYSET_INCOMPLETE", "{refused}");

    let part = json!({ "replyset": set.id, "replies": [set.ada, set.bea] }).to_string();
    let (status, out, err, asked) = fixture.terminal(&[PART_SEND, &part], true);
    assert_eq!(status, 0, "{out}{err}");
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert!(
        err.contains("1 unsent reply/replies of this set are not in this send"),
        "{err}"
    );
    assert_eq!(sent_to(&fixture), ["ada@example.com", "bea@example.org"]);
}

/// Review finding 10: a list the engine refuses is refused at the terminal
/// with the engine's own error, before the terminal's check for text, even
/// when a reply it names has none.
#[test]
fn a_list_naming_a_reply_not_in_the_set_is_the_engines_refusal_at_the_terminal() {
    let fixture = Fixture::new(world);
    // Cy's reply has no text, and 999999 is no reply of the set.
    let set = written_of(&fixture, "", 2);
    let args = json!({ "replyset": set.id, "replies": [set.cy, 999_999] }).to_string();
    let (status, out, err, asked) = fixture.terminal(&[PART_SEND, &args], true);
    assert_ne!(status, 0, "{out}{err}");
    assert!(asked.is_empty(), "{asked:?}");
    let refused: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(refused["error"]["code"], "INVALID_INPUT", "{refused}");
    assert_eq!(refused["error"]["suggestion"], NAME_UNSENT, "{refused}");
    assert!(sent_to(&fixture).is_empty());
}

/// Review finding 11: a part send shows the person the replies it sends and
/// no other: a reply already sent is counted, and its recipient and text are
/// not shown.
#[test]
fn a_part_send_shows_no_reply_already_sent() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let first = approved(&fixture, input(&set, set.revision, Some(&[set.ada])));
    assert_eq!(first["success"], true, "{first}");
    let args = json!({ "replyset": set.id, "replies": [set.cy] }).to_string();
    let (status, out, err, asked) = fixture.terminal(&[PART_SEND, &args], true);
    assert_eq!(status, 0, "{out}{err}");
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert!(err.contains(TEXTS[2]), "{err}");
    assert!(err.contains("1 reply/replies already sent"), "{err}");
    assert!(!err.contains(TEXTS[0]), "{err}");
    assert!(!err.contains("ada@example.com"), "{err}");
    assert!(!err.contains(TEXTS[1]), "{err}");
    assert_eq!(sent_to(&fixture), ["ada@example.com", "cy@example.net"]);
}
