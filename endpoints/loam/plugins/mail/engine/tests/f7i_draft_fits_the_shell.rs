//! Step F7i (the app's amendment, 5.3): how many recipients a draft may
//! have for Loam's confirmation to show its send whole, measured on
//! `mail-draft-show`'s real output as `mounted-approvals.ts` measures a
//! preview (D175, as F7f's bound is): 200 JSON values, containers counted,
//! and 64 KiB of canonical JSON. The draft is 42 values and 2 for each
//! recipient (its address and its basis), so 79 recipients fit and 80 do
//! not, though the engine allows 100.
//!
//! The bytes are pinned at the worst case the engine can give at 79
//! recipients, with an empty subject and body: each recipient the longest
//! address the engine takes (254 characters) with the longest basis
//! (`written-to`); sent from an account whose address is 254 bytes, 252 of
//! them a character JSON writes in two; written by a token of the longest
//! name (64 characters of four bytes each); and every id and time at the
//! most canonical JSON writes, 2^53 - 1, past which it refuses a number.
//! That head is `WORST_HEAD_BYTES` (23,547), so `ROOM_AT_THE_BOUND` (41,989)
//! bytes are left for the subject and body, written as JSON: a body of that
//! many plain letters fits beside 79 such recipients, and one more does not.
//! With one recipient, the engine's longest body (48 KiB) of letters fits.
//! The mail app measures each preview it reads the same way and refuses
//! Send, in words, for one past either ceiling (`app/src/ceiling.ts`).

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::{TokenRole, TokenRow};
use serde_json::{Value, json};
use support::batch::{bytes_of, values_in};
use support::imap::{USER, World};
use support::synced::{Fixture, mail};

/// Loam's ceilings (`PREVIEW_VALUES_MAX`, `PREVIEW_MAX_BYTES`).
const SHELL_VALUES_MAX: usize = 200;
const SHELL_MAX_BYTES: usize = 64 * 1024;

/// What `mail-draft-show` holds whatever its recipients: the pin the app's
/// `MOST_CONFIRMED_RECIPIENTS` rests on.
const HEAD_VALUES: usize = 42;
const RECIPIENT_VALUES: usize = 2;
/// The most recipients whose send Loam's confirmation shows whole.
const MOST_CONFIRMED_RECIPIENTS: usize = 79;
/// The most the engine allows (`MOST_RECIPIENTS` in `drafts.rs`).
const MOST_RECIPIENTS: usize = 100;

/// The worst preview at 79 recipients with an empty subject and body, in
/// bytes of canonical JSON, and the room it leaves for the subject and body.
const WORST_HEAD_BYTES: usize = 23_547;
const ROOM_AT_THE_BOUND: usize = SHELL_MAX_BYTES - WORST_HEAD_BYTES;

/// The token that writes the draft, with a name of the most characters a
/// token's name may have (64), each four bytes in UTF-8.
const TOKEN: &str = "tok_00000000000000f7";

/// The account's address: 254 bytes, the most `mail-account-add` takes,
/// 252 of them `"`, which JSON writes as two. The engine asks only for a
/// local part, an `@` and a `.` in the domain (`account_fields`), so `@.`
/// is the shortest rest it takes, and the address is 506 bytes as JSON.
fn worst_account_address() -> String {
    let address = format!("{}@.", "\"".repeat(252));
    assert_eq!(address.len(), 254);
    address
}

/// The longest address the engine takes, 254 characters: a local part of
/// 64 and a domain of 189 in labels of at most 63; `n` makes each its own.
fn longest(n: usize) -> String {
    let address = format!(
        "{n:0>64}@{}.{}.{}",
        "a".repeat(63),
        "b".repeat(63),
        "c".repeat(61)
    );
    assert_eq!(address.len(), 254);
    address
}

/// A sent mailbox with one message from the person to each of the longest
/// addresses, so each is `written-to`, the longest basis.
fn world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.mailbox("Sent Messages", &["\\Sent"]);
    for n in 0..=MOST_RECIPIENTS {
        world.add(
            "Sent Messages",
            mail(
                USER,
                &format!("sent{n}"),
                &format!("To: {}\r\n", longest(n)),
            ),
            &["\\Seen"],
        );
    }
}

/// The fixture with a second account of the worst address and a token of
/// the longest name; the account's id.
fn fixture() -> (Fixture, i64) {
    let fixture = Fixture::new(world);
    let account = fixture
        .engine
        .with_store(|store| {
            let id = store.add_account("icloud", &worst_account_address(), 0)?;
            store.add_token(&TokenRow {
                id: TOKEN.to_string(),
                name: "\u{1F600}".repeat(64),
                hash: [7u8; 32],
                created_at: 0,
                role: TokenRole::Agent,
            })?;
            Ok(id)
        })
        .unwrap();
    (fixture, account.0)
}

/// The draft of `count` recipients of the longest address, read back as
/// `mail-draft-show` gives it to Loam's preview.
fn shown(fixture: &Fixture, account: i64, count: usize, subject: &str, body: &str) -> Value {
    let to: Vec<String> = (0..count).map(longest).collect();
    let made = fixture.agent(
        TOKEN,
        "mail-draft-create",
        json!({ "account": account, "to": to, "subject": subject, "body": body }),
    );
    assert_eq!(made["success"], true, "{made}");
    let draft = made["data"]["draft"].as_i64().unwrap();
    let shown = fixture.agent(TOKEN, "mail-draft-show", json!({ "draft": draft }));
    assert_eq!(shown["success"], true, "{shown}");
    assert_eq!(shown["data"]["recipients"], count, "{shown}");
    shown["data"].clone()
}

/// The largest integer canonical JSON writes (`Number.MAX_SAFE_INTEGER`):
/// the kernel and `afd::canonical_json` refuse any past it.
const MOST_INTEGER: i64 = (1 << 53) - 1;

/// `data` with every id and time at the most canonical JSON writes, and an answered
/// message (a reply's `answers` is longer than a new message's `null`): what no
/// fixture can reach, set on the engine's own output.
fn at_most(mut data: Value) -> Value {
    for key in [
        "draft",
        "revision",
        "account",
        "answers",
        "createdAt",
        "updatedAt",
    ] {
        assert!(data.get(key).is_some(), "{key}: {data}");
        data[key] = json!(MOST_INTEGER);
    }
    data
}

fn shell_shows(data: &Value) -> bool {
    values_in(data) <= SHELL_VALUES_MAX && bytes_of(data) <= SHELL_MAX_BYTES
}

#[test]
fn a_draft_is_forty_two_values_and_two_for_each_recipient() {
    let (fixture, account) = fixture();
    for count in [0, 1, 2, 40] {
        let data = shown(&fixture, account, count, "", "");
        assert_eq!(
            values_in(&data),
            HEAD_VALUES + RECIPIENT_VALUES * count,
            "{count}: {data}"
        );
    }
    assert_eq!(
        HEAD_VALUES + RECIPIENT_VALUES * MOST_CONFIRMED_RECIPIENTS,
        200
    );
    assert_eq!(
        HEAD_VALUES + RECIPIENT_VALUES * (MOST_CONFIRMED_RECIPIENTS + 1),
        202
    );
}

#[test]
fn seventy_nine_of_the_longest_recipients_fit_the_shell_and_eighty_do_not() {
    let (fixture, account) = fixture();
    let at_bound = shown(&fixture, account, MOST_CONFIRMED_RECIPIENTS, "", "");
    assert_eq!(values_in(&at_bound), 200);
    assert!(shell_shows(&at_bound), "{} bytes", bytes_of(&at_bound));

    let one_more = shown(&fixture, account, MOST_CONFIRMED_RECIPIENTS + 1, "", "");
    assert_eq!(values_in(&one_more), 202);
    assert!(!shell_shows(&one_more), "one more is past 200 values");

    // The engine itself takes up to 100, which Loam cannot show to confirm.
    let most = shown(&fixture, account, MOST_RECIPIENTS, "", "");
    assert_eq!(values_in(&most), 242);
    assert!(!shell_shows(&most));
}

#[test]
fn the_worst_draft_at_seventy_nine_recipients_measures_exactly_its_pinned_bytes() {
    let (fixture, account) = fixture();
    let data = shown(&fixture, account, MOST_CONFIRMED_RECIPIENTS, "", "");
    // Every recipient has the longest basis, and the from address and the
    // token's name are the engine's own, at their longest.
    let bases = data["recipientBasis"]["to"].as_array().unwrap();
    assert_eq!(bases.len(), MOST_CONFIRMED_RECIPIENTS);
    assert!(bases.iter().all(|basis| basis == "written-to"), "{data}");
    assert_eq!(data["from"], worst_account_address());
    assert_eq!(data["creator"]["name"], "\u{1F600}".repeat(64));
    assert_eq!(data["replyToDiffers"], false);
    let worst = at_most(data);
    assert_eq!(values_in(&worst), 200);
    let bytes = bytes_of(&worst);
    eprintln!(
        "worst at 79 recipients: {bytes} bytes; {} left for the subject and body",
        SHELL_MAX_BYTES.saturating_sub(bytes)
    );
    assert_eq!(bytes, WORST_HEAD_BYTES);
    assert_eq!(ROOM_AT_THE_BOUND, 41_989);
}

#[test]
fn a_body_of_letters_fills_the_room_left_at_seventy_nine_recipients_and_one_more_does_not() {
    let (fixture, account) = fixture();
    let fits = at_most(shown(
        &fixture,
        account,
        MOST_CONFIRMED_RECIPIENTS,
        "",
        &"x".repeat(ROOM_AT_THE_BOUND),
    ));
    assert_eq!(bytes_of(&fits), SHELL_MAX_BYTES);
    assert!(shell_shows(&fits));
    let over = at_most(shown(
        &fixture,
        account,
        MOST_CONFIRMED_RECIPIENTS,
        "",
        &"x".repeat(ROOM_AT_THE_BOUND + 1),
    ));
    assert!(!shell_shows(&over), "{}", bytes_of(&over));
}

#[test]
fn a_long_body_is_past_the_bytes_whatever_the_recipients() {
    let (fixture, account) = fixture();
    // With one recipient, a body of the most bytes the engine takes (48 KiB)
    // of plain letters fits; the same length of a character JSON writes in
    // two, with the longest subject of four-byte characters, is past 64 KiB
    // though far from 200 values, which the app measures too.
    let plain = shown(&fixture, account, 1, "", &"x".repeat(48 * 1024));
    assert!(shell_shows(&plain), "{}", bytes_of(&plain));
    let body = "\"".repeat(48 * 1024);
    let subject = "\u{1F600}".repeat(998);
    let data = shown(&fixture, account, 1, &subject, &body);
    assert_eq!(values_in(&data), 44);
    assert!(bytes_of(&data) > SHELL_MAX_BYTES, "{}", bytes_of(&data));
    assert!(!shell_shows(&data));
}
