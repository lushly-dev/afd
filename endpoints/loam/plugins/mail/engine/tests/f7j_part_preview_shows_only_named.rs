//! Step F7j (the app's amendment, E2): `mail-replyset-part-preview` shows
//! the send of the replies it names alone, so a person confirming
//! it is shown every reply it sends and none it does not. Each reply sent
//! before is still named in `alreadySent`, each row names its reply by id,
//! and the preview stays within plugin 6's count, 11 + 12·u + s values.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::replysets::{HEAD_VALUES, PART_REPLY_VALUES, SHELL_PART_REPLIES, SHELL_VALUES_MAX};
use serde_json::{Value, json};
use support::parts::{PART_PREVIEW, TEXTS, approved, input, world, written};
use support::synced::Fixture;

/// JSON values counted as Loam's shell counts them, containers included.
fn values_in(value: &Value) -> usize {
    match value {
        Value::Array(items) => 1 + items.iter().map(values_in).sum::<usize>(),
        Value::Object(fields) => 1 + fields.values().map(values_in).sum::<usize>(),
        _ => 1,
    }
}

#[test]
fn the_preview_shows_only_the_named_replies() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let preview = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "revision": set.revision, "replies": [set.cy, set.bea] }),
    );
    assert_eq!(preview["success"], true, "{preview}");
    let shown = &preview["data"]["replyset"];
    let to: Vec<&str> = shown["replies"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["content"]["to"].as_str().unwrap())
        .collect();
    // In the set's order, whatever order they were named in, each by its id
    // (review finding 8), so the person sees which replies the send names.
    assert_eq!(to, ["bea@example.org", "cy@example.net"], "{preview}");
    let ids: Vec<i64> = shown["replies"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["reply"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, [set.bea, set.cy], "{preview}");
    assert_eq!(shown["content"]["alreadySent"], json!([]), "{preview}");
    let text = preview["data"].to_string();
    assert!(!text.contains("ada@example.com"), "{text}");
    assert!(!text.contains(TEXTS[0]), "{text}");
    assert!(text.contains(TEXTS[1]) && text.contains(TEXTS[2]), "{text}");
}

#[test]
fn a_part_preview_counts_its_replies_and_those_sent() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let one = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "replies": [set.ada] }),
    );
    assert_eq!(
        values_in(&one["data"]),
        HEAD_VALUES + PART_REPLY_VALUES,
        "{one}"
    );

    let sent = approved(&fixture, input(&set, set.revision, Some(&[set.ada])));
    assert_eq!(sent["success"], true, "{sent}");
    let next = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "replies": [set.cy] }),
    );
    assert_eq!(next["success"], true, "{next}");
    assert_eq!(
        next["data"]["replyset"]["content"]["alreadySent"],
        json!(["ada@example.com"]),
        "{next}"
    );
    // Bea's reply, unsent and not named, costs nothing.
    assert_eq!(
        values_in(&next["data"]),
        HEAD_VALUES + PART_REPLY_VALUES + 1,
        "{next}"
    );
}

#[test]
fn at_most_fifteen_named_replies_fit_loams_ceiling() {
    assert_eq!(PART_REPLY_VALUES, 12);
    assert_eq!(SHELL_PART_REPLIES, 15);
    // Loam's ceiling is 200 values: 15 named replies are 191, 16 are 203.
    assert_eq!(SHELL_VALUES_MAX, 200);
    assert_eq!(HEAD_VALUES + 15 * PART_REPLY_VALUES, 191);
    assert_eq!(HEAD_VALUES + 16 * PART_REPLY_VALUES, 203);
}

/// Re-check finding 1: a part preview too large for the caller's budget is
/// `PREVIEW_TOO_LARGE` with the list it read in `details.replies`, as the
/// caller gave it, so a terminal can tell a server that read `replies` from
/// one that ignored it.
#[test]
fn an_oversized_part_preview_echoes_the_list_it_read() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let context = afd::CommandContext::new()
        .with_interface(afd::CommandInterface::Cli)
        .with_actor(afd::ActorKind::Human)
        .with_output_budget_ask(16);
    let refused = fixture.execute(
        PART_PREVIEW,
        json!({ "replyset": set.id, "replies": [set.cy, set.ada] }),
        context,
    );
    assert_eq!(refused["error"]["code"], "PREVIEW_TOO_LARGE", "{refused}");
    assert_eq!(
        refused["error"]["details"]["replies"],
        json!([set.cy, set.ada]),
        "{refused}"
    );
}
