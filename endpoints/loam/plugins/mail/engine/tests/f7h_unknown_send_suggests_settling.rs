//! Step F7h (the app's amendment, E7), from its reviews: a
//! `SEND_OUTCOME_UNKNOWN` hands the send to the person, who checks and then
//! settles it with `mail-outbound-settle`, and while unsure leaves it
//! unsettled. These cover the lost draft, the lost reply and the lost
//! unsubscribe by mail and by one-click HTTPS, each naming its attempt; a
//! later update or send of a draft left `unknown`, which names the attempt
//! the engine looks up, at the terminal as well as through the registry;
//! and that the suggestion never tells the caller to settle it itself.
//! A reply set's later refusals are in `f7h_two_sets_name_their_own_sends`.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::cli::EXIT_FAILED;
use serde_json::{Value, json};
use support::http::HttpBehavior;
use support::imap::World;
use support::settle::{
    approved, dropped, find_message, names_its_attempt, unknown_draft, unknown_reply, world,
};
use support::smtp::SmtpFault;
use support::synced::{Fixture, mail};

fn suggestion(result: &Value) -> String {
    assert_eq!(result["error"]["code"], "SEND_OUTCOME_UNKNOWN", "{result}");
    result["error"]["suggestion"].as_str().unwrap().to_string()
}

/// The id of the one send of unknown outcome `mail-status` lists, which
/// must be of `kind`: the attempt a lost send's refusal must name, read
/// apart from the refusal.
fn sole_unknown_send(fixture: &Fixture, kind: &str) -> i64 {
    let status = fixture.person("mail-status", json!({}));
    let rows = status["data"]["outbound"]["unknownSends"]
        .as_array()
        .unwrap();
    assert_eq!(rows.len(), 1, "{status}");
    assert_eq!(rows[0]["kind"], kind, "{status}");
    rows[0]["outbound"].as_i64().unwrap()
}

#[test]
fn a_lost_send_names_its_attempt() {
    let fixture = Fixture::new(world);
    let made = fixture.person(
        "mail-draft-create",
        json!({ "to": ["ada@example.com"], "subject": "Again", "body": "More." }),
    );
    fixture.smtp.world().fault = Some(SmtpFault::DropAfterHandover);
    let lost = approved(
        &fixture,
        "mail-draft-send",
        json!({ "draft": made["data"]["draft"], "revision": made["data"]["revision"] }),
    );
    fixture.smtp.world().fault = None;
    names_its_attempt(&lost, sole_unknown_send(&fixture, "draft"));
}

#[test]
fn a_lost_reply_names_its_attempt() {
    let fixture = Fixture::new(world);
    // `unknown_reply` asserts the refusal names the attempt it records.
    let reply = unknown_reply(&fixture);
    assert!(reply.outbound > 0);
}

#[test]
fn a_lost_unsubscribe_by_mail_names_its_attempt() {
    let fixture = Fixture::new(world);
    let message = find_message(&fixture, "digest0");
    let shown = fixture.person("mail-unsubscribe-show", json!({ "message": message }));
    let lost = dropped(
        &fixture,
        "mail-unsubscribe",
        json!({ "message": message, "digest": shown["data"]["unsubscribe"]["digest"] }),
    );
    names_its_attempt(&lost, sole_unknown_send(&fixture, "unsubscribe"));
}

/// The settle world, with a list whose way out is a one-click HTTPS POST.
fn one_click_world(world_: &mut World) {
    world(world_);
    world_.add(
        "INBOX",
        mail(
            "News <news@lists.example.com>",
            "oneclick0",
            concat!(
                "List-Unsubscribe: <https://lists.example.com/u/41?k=unsub-secret-token>\r\n",
                "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
            ),
        ),
        &[],
    );
}

#[test]
fn a_lost_one_click_unsubscribe_names_its_attempt() {
    let fixture = Fixture::new(one_click_world);
    let message = find_message(&fixture, "oneclick0");
    let shown = fixture.person("mail-unsubscribe-show", json!({ "message": message }));
    fixture.http.world().behavior = HttpBehavior::DropAfterRequest;
    let lost = approved(
        &fixture,
        "mail-unsubscribe",
        json!({ "message": message, "digest": shown["data"]["unsubscribe"]["digest"] }),
    );
    names_its_attempt(&lost, sole_unknown_send(&fixture, "unsubscribe"));
    let text = suggestion(&lost);
    assert!(
        text.contains("watch whether the list still writes to them"),
        "{text}"
    );
}

#[test]
fn a_refusal_of_a_draft_left_unknown_names_its_attempt() {
    let fixture = Fixture::new(world);
    let draft = unknown_draft(&fixture);
    let again = fixture.person(
        "mail-draft-send",
        json!({ "draft": draft.draft, "revision": draft.revision }),
    );
    names_its_attempt(&again, draft.outbound);
    let update = fixture.person(
        "mail-draft-update",
        json!({ "draft": draft.draft, "revision": draft.revision, "body": "x" }),
    );
    names_its_attempt(&update, draft.outbound);
}

#[test]
fn the_terminal_names_the_attempt_of_a_draft_left_unknown() {
    let fixture = Fixture::new(world);
    let draft = unknown_draft(&fixture);
    let input = json!({ "draft": draft.draft }).to_string();
    let (status, out, err, asked) = fixture.terminal(&["mail-draft-send", &input], true);
    assert_eq!(status, EXIT_FAILED, "{out}{err}");
    assert!(asked.is_empty(), "{asked:?}");
    let refused: Value = serde_json::from_str(&out).unwrap();
    names_its_attempt(&refused, draft.outbound);
}

#[test]
fn the_suggestion_hands_the_send_to_the_person() {
    let fixture = Fixture::new(world);
    let draft = unknown_draft(&fixture);
    let named = fixture.person(
        "mail-draft-update",
        json!({ "draft": draft.draft, "revision": draft.revision, "body": "x" }),
    );
    let unnamed = loam_mail::outbound::settle_suggestion(loam_mail::outbound::CHECK_SENT, None);
    for text in [suggestion(&named), unnamed] {
        // What the person does, not what the caller, which may be an agent
        // or a script that cannot settle, should run.
        assert!(
            text.starts_with("Whether it went is for the person: they "),
            "{text}"
        );
        assert!(
            text.contains("then settle it with mail-outbound-settle"),
            "{text}"
        );
        // An inconclusive check leaves it unsettled.
        assert!(
            text.contains("While they are unsure, leave it unsettled"),
            "{text}"
        );
        assert!(!text.contains("ada@example.com"), "{text}");
    }
}
