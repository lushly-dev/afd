//! Step F7j (the app's amendment, E2), its re-check: at the terminal
//! `mail-replyset-part-send` asks `mail-replyset-part-preview` first, with
//! the caller's inputs, and passes its refusal through unchanged, before the
//! set is read. A stale revision
//! does not hide what the engine refuses first.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::{Value, json};
use support::parts::{PART_PREVIEW, PART_SEND, approved, input, sent_to, world, written};
use support::smtp::SmtpFault;
use support::synced::Fixture;

/// The terminal's refusal of a send of `args`: nothing asked, and its JSON.
fn refused_at_the_terminal(fixture: &Fixture, args: &Value) -> Value {
    let (status, out, err, asked) = fixture.terminal(&[PART_SEND, &args.to_string()], true);
    assert_ne!(status, 0, "{out}{err}");
    assert!(asked.is_empty(), "{asked:?}");
    serde_json::from_str(&out).unwrap()
}

/// A set whose send of unknown outcome is not settled, named at a stale
/// revision, is the engine's `SEND_OUTCOME_UNKNOWN`, which names the send to
/// settle, as the preview gives it, not `PREVIEW_CHANGED`.
#[test]
fn a_stale_part_send_of_an_unknown_set_is_the_engines_unknown_outcome() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    fixture.smtp.world().faults =
        std::collections::VecDeque::from([None, Some(SmtpFault::DropAfterHandover)]);
    let unknown = approved(&fixture, input(&set, set.revision, None));
    fixture.smtp.world().faults.clear();
    assert_eq!(
        unknown["error"]["code"], "SEND_OUTCOME_UNKNOWN",
        "{unknown}"
    );
    let stale = input(&set, set.revision, Some(&[set.cy]));
    let previewed = fixture.person(PART_PREVIEW, stale.clone());
    assert_eq!(
        previewed["error"]["code"], "SEND_OUTCOME_UNKNOWN",
        "{previewed}"
    );
    let refused = refused_at_the_terminal(&fixture, &stale);
    assert_eq!(refused["error"], previewed["error"], "{refused}");
    assert_eq!(sent_to(&fixture), ["ada@example.com", "bea@example.org"]);
}

/// An empty `replies` at a stale revision is the engine's `INVALID_INPUT`,
/// whose list is checked before the store is read, as the preview gives it.
#[test]
fn an_empty_list_at_a_stale_revision_is_the_engines_invalid_input() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let stale = json!({ "replyset": set.id, "revision": set.revision - 1, "replies": [] });
    let previewed = fixture.person(PART_PREVIEW, stale.clone());
    assert_eq!(previewed["error"]["code"], "INVALID_INPUT", "{previewed}");
    let refused = refused_at_the_terminal(&fixture, &stale);
    assert_eq!(refused["error"], previewed["error"], "{refused}");
    assert!(sent_to(&fixture).is_empty());
}

/// A `revision` written as `null` with a named reply is the engine's
/// refusal of that input, as the preview gives it: the terminal never fills
/// in the set's current revision and asks.
#[test]
fn a_null_revision_with_named_replies_is_the_engines_refusal() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let args = json!({ "replyset": set.id, "revision": null, "replies": [set.cy] });
    let previewed = fixture.person(PART_PREVIEW, args.clone());
    assert_eq!(previewed["success"], false, "{previewed}");
    let refused = refused_at_the_terminal(&fixture, &args);
    assert_eq!(refused["error"], previewed["error"], "{refused}");
    assert!(sent_to(&fixture).is_empty());
}

/// A reply named by something other than its number, with no revision, is
/// the engine's refusal of the list, as the preview gives it, not the
/// terminal's word that a revision is needed.
#[test]
fn a_reply_named_by_no_number_is_the_engines_refusal() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let args = json!({ "replyset": set.id, "replies": ["x"] });
    let previewed = fixture.person(PART_PREVIEW, args.clone());
    assert_eq!(previewed["success"], false, "{previewed}");
    let refused = refused_at_the_terminal(&fixture, &args);
    assert_eq!(refused["error"], previewed["error"], "{refused}");
    assert!(sent_to(&fixture).is_empty());
}

/// A `replies` written as `null` is the engine's refusal of that input, as
/// `mail-replyset-part-preview` gives it: a part send names its replies,
/// and the terminal never takes `null` for the whole set.
#[test]
fn a_null_replies_is_the_engines_refusal() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let args = json!({ "replyset": set.id, "revision": set.revision, "replies": null });
    let previewed = fixture.person(PART_PREVIEW, args.clone());
    assert_eq!(previewed["success"], false, "{previewed}");
    let refused = refused_at_the_terminal(&fixture, &args);
    assert_eq!(refused["error"], previewed["error"], "{refused}");
    assert!(sent_to(&fixture).is_empty());
}
