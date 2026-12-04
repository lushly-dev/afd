//! Step F7f (the app's amendment, E3): a batch takes as many decisions as
//! Loam's confirmation shows whole, measured as `mounted-approvals.ts`
//! measures a preview (D175): 200 JSON values, containers counted, and
//! 64 KiB of canonical JSON. The preview is 3 values and 10 for each
//! decision, so 19 fit and 20 do not; at the longest address and name a
//! message can give a sender, 19 are still within 64 KiB. One more than
//! the bound is refused `INVALID_INPUT`, naming the bound.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::screen_batch::{DECISION_VALUES, HEAD_VALUES, MOST_DECISIONS, Shown, preview_json};
use loam_mail::store::sender_id;
use serde_json::{Value, json};
use support::batch::{BATCH, SHOW, bytes_of, held, values_in};
use support::imap::World;
use support::synced::{Fixture, mail};

/// Loam's ceilings (`PREVIEW_VALUES_MAX`, `PREVIEW_MAX_BYTES`).
const SHELL_VALUES_MAX: usize = 200;
const SHELL_MAX_BYTES: usize = 64 * 1024;

/// The longest sender name or address the derivation keeps, in characters
/// (`SENDER_LIMIT` in `derive.rs`).
const SENDER_LIMIT: usize = 320;

/// The largest whole number canonical JSON writes exactly.
const LARGEST: u64 = (1 << 53) - 1;

fn shell_shows(data: &Value) -> bool {
    values_in(data) <= SHELL_VALUES_MAX && bytes_of(data) <= SHELL_MAX_BYTES
}

/// A decision as large as one can be: the longest decision words, the
/// largest id and counts, and an address and a name of the most characters
/// kept, each four bytes in UTF-8 (control characters, which JSON would
/// write longer, are never kept).
fn largest(n: usize) -> Shown {
    let wide = "\u{1F600}".repeat(SENDER_LIMIT);
    Shown {
        sender: (1 << 52) - 1 - i64::try_from(n).unwrap(),
        decision: None,
        current: None,
        changes: LARGEST,
        written: LARGEST,
        address: wide.clone(),
        name: wide,
    }
}

#[test]
fn the_bound_is_nineteen_and_its_largest_preview_fits_the_shell() {
    assert_eq!(HEAD_VALUES, 3);
    assert_eq!(DECISION_VALUES, 10);
    assert_eq!(MOST_DECISIONS, 19);
    assert_eq!(HEAD_VALUES + MOST_DECISIONS * DECISION_VALUES, 193);
    assert_eq!(HEAD_VALUES + (MOST_DECISIONS + 1) * DECISION_VALUES, 203);

    let at_bound: Vec<Shown> = (0..MOST_DECISIONS).map(largest).collect();
    let preview = preview_json(&at_bound);
    assert_eq!(values_in(&preview), 193);
    assert!(
        shell_shows(&preview),
        "{} bytes, {} values",
        bytes_of(&preview),
        values_in(&preview)
    );
    let one_more: Vec<Shown> = (0..=MOST_DECISIONS).map(largest).collect();
    let over = preview_json(&one_more);
    assert_eq!(values_in(&over), 203);
    assert!(!shell_shows(&over), "one more is past 200 values");
}

fn many(world: &mut World) {
    world.mailbox("INBOX", &[]);
    for n in 0..=MOST_DECISIONS {
        world.add(
            "INBOX",
            mail(
                &format!("Sender {n} <sender{n}@example.biz>"),
                &format!("m{n}"),
                "",
            ),
            &[],
        );
    }
}

fn decisions(count: usize) -> Value {
    json!(
        (0..count)
            .map(|n| json!({
                "sender": sender_id(&format!("sender{n}@example.biz")),
                "decision": "out",
            }))
            .collect::<Vec<_>>()
    )
}

#[test]
fn nineteen_known_senders_fit_and_twenty_are_refused() {
    let fixture = Fixture::new(many);
    let shown = fixture.person(SHOW, json!({ "decisions": decisions(MOST_DECISIONS) }));
    assert_eq!(shown["success"], true, "{shown}");
    assert_eq!(values_in(&shown["data"]), 193);
    assert!(shell_shows(&shown["data"]));
    let input =
        json!({ "decisions": decisions(MOST_DECISIONS), "digest": shown["data"]["digest"] });
    held(&fixture, &input);

    let past = decisions(MOST_DECISIONS + 1);
    for (name, input) in [
        (SHOW, json!({ "decisions": past })),
        (
            BATCH,
            json!({ "decisions": past, "digest": shown["data"]["digest"] }),
        ),
    ] {
        let refused = fixture.agent("a", name, input);
        assert_eq!(
            refused["error"]["code"], "INVALID_INPUT",
            "{name}: {refused}"
        );
        assert_eq!(
            refused["error"]["suggestion"], "Split the decisions into batches of at most 19.",
            "{name}: {refused}"
        );
    }
}
