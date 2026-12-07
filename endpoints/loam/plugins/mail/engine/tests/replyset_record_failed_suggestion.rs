//! `OUTBOUND_RECORD_FAILED` from a reply set's send (#4290): the provider
//! accepted a reply but its record could not be saved. `remaining` counts
//! that accepted reply, so the suggestion, for the whole send and a part send
//! alike, must say the provider accepted it, never that the remaining replies
//! were not sent.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::Value;
use support::parts::{approved, input, sent_to, world, written};
use support::synced::Fixture;

const ACCEPTED: &str = "Check your Sent mailbox and mail-status before deciding how to proceed: the provider accepted this reply, and no reply after it was attempted.";

/// Makes the store refuse to record any accepted send, as a full disk or a
/// failing database would, while the provider still takes the mail.
fn refuse_sent_records(fixture: &Fixture) {
    let database = loam_mail::home::Home::at(fixture.directory.path().join("data")).database();
    let connection = rusqlite::Connection::open(database).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER refuse_sent_record BEFORE UPDATE OF state ON outbound
             WHEN NEW.state = 'sent'
             BEGIN SELECT RAISE(ABORT, 'record refused by the test'); END;",
        )
        .unwrap();
}

fn assert_names_the_accepted_reply(failed: &Value, reply: i64) {
    let error = &failed["error"];
    assert_eq!(error["code"], "OUTBOUND_RECORD_FAILED", "{failed}");
    assert_eq!(error["details"]["reply"], reply, "{failed}");
    assert_eq!(error["details"]["recordSaved"], false, "{failed}");
    assert_eq!(error["details"]["sent"], 0, "{failed}");
    assert_eq!(error["details"]["remaining"], 3, "{failed}");
    let suggestion = error["suggestion"].as_str().unwrap();
    assert_eq!(suggestion, ACCEPTED, "{failed}");
    assert!(!suggestion.contains("not sent"), "{failed}");
}

#[test]
fn the_whole_send_says_the_provider_accepted_the_unrecorded_reply() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    refuse_sent_records(&fixture);
    let failed = approved(&fixture, input(&set, set.revision, None));
    assert_names_the_accepted_reply(&failed, set.ada);
    // The provider took Ada's reply, and the send stopped before Bea's.
    assert_eq!(sent_to(&fixture), ["ada@example.com"]);
}

#[test]
fn a_part_send_says_the_same() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    refuse_sent_records(&fixture);
    let failed = approved(
        &fixture,
        input(&set, set.revision, Some(&[set.ada, set.cy])),
    );
    assert_names_the_accepted_reply(&failed, set.ada);
    assert_eq!(sent_to(&fixture), ["ada@example.com"]);
}
