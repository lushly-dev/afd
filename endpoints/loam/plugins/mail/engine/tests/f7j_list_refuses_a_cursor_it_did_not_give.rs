//! Step F7j (the app's amendment, E1): a cursor `mail-replyset-list` did not
//! give is `INVALID_INPUT`, as the engine's other lists refuse one.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::json;
use support::parts::{LIST, world, written};
use support::synced::Fixture;

#[test]
fn a_cursor_it_did_not_give_is_invalid_input() {
    let fixture = Fixture::new(world);
    for cursor in ["nope", "12", "a.b", ""] {
        let refused = fixture.person(LIST, json!({ "cursor": cursor }));
        assert_eq!(refused["success"], false, "{refused}");
        assert_eq!(refused["error"]["code"], "INVALID_INPUT", "{refused}");
        assert_eq!(
            refused["error"]["suggestion"], "Pass the `nextCursor` of the result before, or none.",
            "{refused}"
        );
    }
}

/// Review finding 9: a cursor that parses but that the list could never have
/// given, such as a negative id or a number written another way, is refused
/// as any other, never taken as a place to start from.
#[test]
fn a_cursor_that_parses_but_was_never_given_is_invalid_input() {
    let fixture = Fixture::new(world);
    for cursor in [
        "0.-1", "-1.1", "1.0", "01.1", "+1.1", "1.01", "1.+1", " 1.1",
    ] {
        let refused = fixture.person(LIST, json!({ "cursor": cursor }));
        assert_eq!(refused["success"], false, "{cursor}: {refused}");
        assert_eq!(
            refused["error"]["code"], "INVALID_INPUT",
            "{cursor}: {refused}"
        );
    }
}

/// Re-check finding 1: a cursor written as the list writes one but naming no
/// set (`1.1`) is taken as `mail-draft-list` takes one, as a place in the
/// list's order. The page is every set after that place, so no set after it
/// is skipped: `1.1` is before every set's making, so none follows it, and a
/// place after every set gives them all. It is not refused, as the drafts
/// list does not refuse one, and since a set can be removed with its account
/// between two pages, a cursor the list gave can come to name no set.
#[test]
fn a_cursor_naming_no_set_starts_at_its_place_as_the_drafts_list_does() {
    let fixture = Fixture::new(world);
    let older = written(&fixture, "");
    let newer = written(&fixture, "");
    let draft = fixture.person(
        "mail-draft-create",
        json!({ "to": ["someone@example.org"], "subject": "S", "body": "B" }),
    );
    assert_eq!(draft["success"], true, "{draft}");

    for (name, key) in [(LIST, "replysets"), ("mail-draft-list", "drafts")] {
        let before_all = fixture.person(name, json!({ "cursor": "1.1" }));
        assert_eq!(before_all["success"], true, "{name}: {before_all}");
        assert_eq!(before_all["data"][key], json!([]), "{name}: {before_all}");
        assert!(before_all["data"]["nextCursor"].is_null(), "{before_all}");
    }

    let ids = |page: &serde_json::Value| -> Vec<i64> {
        page["data"]["replysets"]
            .as_array()
            .unwrap()
            .iter()
            .map(|set| set["id"].as_i64().unwrap())
            .collect()
    };
    let after_all = fixture.person(LIST, json!({ "cursor": format!("{}.1", i64::MAX) }));
    assert_eq!(ids(&after_all), [newer.id, older.id], "{after_all}");
    // A place between the two sets gives the older alone.
    let shown = fixture.person("mail-replyset-show", json!({ "replyset": newer.id }));
    let made = shown["data"]["replyset"]["createdAt"].as_i64().unwrap();
    let between = fixture.person(LIST, json!({ "cursor": format!("{made}.{}", newer.id) }));
    assert_eq!(ids(&between), [older.id], "{between}");
}
