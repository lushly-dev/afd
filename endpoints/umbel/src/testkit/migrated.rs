//! What a migrated fixture's reads may differ in from the `reads.json` its old host wrote (the
//! phase 7 specification, section 1.4; the migrate fixtures' README, "Comparing after the
//! collapse"; #1931), so the host's `migrate_fixtures` and `umbel-first-party`'s `migrate_preview`
//! hold one rule: a collapsed shape's own version, at the paths below and only to its one
//! version, a field a newer version added, at its envelope or proposal, as the value the
//! collapse gives it, and a version 0 cursor the host handed out (`cursor`, `acknowledged`,
//! `head`), only to version 2's plain form with the same space and position. Everything else must
//! read exactly the same, extra keys included.

use serde_json::Value;

/// A shape's version key, by the end of its path (array indices written `#`), and the one version
/// it becomes.
const VERSIONS: &[(&str, u64)] = &[
    ("/events/#/version", 5),
    ("/events/#/provenance/version", 5),
    ("/proposals/#/body/version", 5),
    ("/proposals/#/body/provenance/version", 5),
    ("/memory/#/version", 3),
    ("/memory/#/provenance/version", 5),
    // A row's envelope version, as `knowledge-proposal-list`, `ideas-list` and the wording reads
    // report it.
    ("/proposals/#/envelopeVersion", 5),
    ("/ideas/#/envelopeVersion", 5),
    ("/wordings/#/envelopeVersion", 5),
];

/// What an envelope that lacked `key` reads as at version 5: the value the collapse gives it
/// (`umbel_store::collapse`), or `None` for a key no envelope version holds. Version 0 alone read a
/// missing `access` and `sensitivity` as the whole space's and `internal`.
fn envelope_default(key: &str, version_0: bool) -> Option<Value> {
    Some(match key {
        "version" => Value::from(5),
        "origin" => Value::from("unspecified"),
        "access" if version_0 => serde_json::json!(["space"]),
        "sensitivity" if version_0 => Value::from("internal"),
        "access" | "delegationChain" => Value::Array(Vec::new()),
        "space" | "plugin" | "agent" | "principal" | "session" | "traceId" | "observedAt"
        | "validFrom" | "validUntil" | "confidence" | "authority" | "sources" | "generated"
        | "contentHash" | "derivedFrom" | "sensitivity" | "redactions" | "constraints"
        | "confirmation" => Value::Null,
        _ => return None,
    })
}

/// The keys whose value is a cursor the host hands out: `event-list`'s `cursor`, `acknowledged`
/// and `head`, each event's `cursor`, and `space-list`'s `head`.
const CURSOR_KEYS: &[&str] = &["cursor", "acknowledged", "head"];

/// Whether `new` is the version 2 cursor the collapse gives the version 0 cursor `old`, at `at`.
fn moved_cursor(at: &str, old: &str, new: &str) -> bool {
    at.rsplit('/')
        .next()
        .is_some_and(|key| CURSOR_KEYS.contains(&key))
        && crate::events::Cursor::parse_retired(old).is_ok_and(|cursor| cursor.to_string() == new)
}

/// The keys proposal version 2 added, which a version 1 proposal gains as `null`.
const PROPOSAL_FIELDS: &[&str] = &["drafter", "conflictSet", "withdrawal", "redacted"];

/// Every way `migrated` differs from `held` but the ones the collapse makes by design, each as
/// `<path>: <what>`; empty when they read the same.
#[must_use]
pub fn differences(held: &Value, migrated: &Value) -> Vec<String> {
    let mut out = Vec::new();
    walk(held, migrated, "", &mut out);
    out
}

/// `path` with each array index written `#`.
fn shape_of(path: &str) -> String {
    path.split('/')
        .map(|segment| {
            if !segment.is_empty() && segment.bytes().all(|b| b.is_ascii_digit()) {
                "#"
            } else {
                segment
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Whether `key` may appear under `parent` (a shape path), as `value`, when `held` lacked it: only
/// as the value the collapse gives a field a newer version added.
fn may_gain(parent: &str, held: &serde_json::Map<String, Value>, key: &str, value: &Value) -> bool {
    if parent.ends_with("/provenance") {
        let version_0 = held.get("version").and_then(Value::as_u64) == Some(0);
        envelope_default(key, version_0).as_ref() == Some(value)
    } else {
        parent.ends_with("/proposals/#/body") && PROPOSAL_FIELDS.contains(&key) && value.is_null()
    }
}

fn walk(held: &Value, migrated: &Value, at: &str, out: &mut Vec<String>) {
    match (held, migrated) {
        (Value::Object(held), Value::Object(migrated)) => {
            for (key, value) in held {
                let at = format!("{at}/{key}");
                match migrated.get(key) {
                    None => out.push(format!("{at}: missing")),
                    Some(read) => walk(value, read, &at, out),
                }
            }
            let parent = shape_of(at);
            for key in migrated.keys().filter(|key| !held.contains_key(*key)) {
                if !may_gain(&parent, held, key, &migrated[key]) {
                    out.push(format!("{at}/{key}: added, as {}", migrated[key]));
                }
            }
        }
        (Value::Array(held), Value::Array(migrated)) if held.len() == migrated.len() => {
            for (index, (held, read)) in held.iter().zip(migrated).enumerate() {
                walk(held, read, &format!("{at}/{index}"), out);
            }
        }
        (held, migrated) if held == migrated => {}
        (Value::String(old), Value::String(new)) if moved_cursor(at, old, new) => {}
        (Value::Number(old), Value::Number(new))
            if {
                let shape = shape_of(at);
                VERSIONS.iter().any(|(path, to)| {
                    shape.ends_with(path)
                        && new.as_u64() == Some(*to)
                        && old.as_u64().is_some_and(|old| old < *to)
                })
            } => {}
        (held, migrated) => out.push(format!("{at}: {held} became {migrated}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_shapes_own_version_and_its_newer_fields_may_differ() {
        let held = json!({ "event-list": { "events": [
            { "version": 3, "provenance": { "version": 3 }, "record": { "version": 2 } }
        ] }, "policy": { "version": 1 } });
        let moved = json!({ "event-list": { "events": [
            { "version": 5, "provenance": { "version": 5, "delegationChain": [] }, "record": { "version": 2 } }
        ] }, "policy": { "version": 1 } });
        assert_eq!(differences(&held, &moved), Vec::<String>::new());
        // Another `version`, a version moved anywhere but to the one version, or an extra key.
        let mut wrong = moved.clone();
        wrong["event-list"]["events"][0]["record"]["version"] = json!(5);
        wrong["policy"]["version"] = json!(5);
        wrong["event-list"]["events"][0]["provenance"]["version"] = json!(6);
        wrong["event-list"]["events"][0]["extra"] = json!(true);
        assert_eq!(
            differences(&held, &wrong).len(),
            4,
            "{:?}",
            differences(&held, &wrong)
        );
        // A gained field at any value but the one the collapse gives it, at its version.
        let mut gained = moved.clone();
        gained["event-list"]["events"][0]["provenance"]["delegationChain"] = json!(["agent:x"]);
        gained["event-list"]["events"][0]["provenance"]["access"] = json!(["space"]);
        gained["event-list"]["events"][0]["provenance"]["confirmation"] = json!({ "by": "x" });
        assert_eq!(
            differences(&held, &gained).len(),
            3,
            "{:?}",
            differences(&held, &gained)
        );
        // A version 0 cursor becomes version 2's at the same position, at a cursor's key alone.
        let listed = json!({ "cursor": "v0:main:3", "head": "v0:main:9", "events": [{ "cursor": "v0:main:1" }], "id": "v0:main:1" });
        let moved_list = json!({ "cursor": "v2:main:3", "head": "v2:main:9", "events": [{ "cursor": "v2:main:1" }], "id": "v0:main:1" });
        assert_eq!(differences(&listed, &moved_list), Vec::<String>::new());
        let mut elsewhere = moved_list.clone();
        elsewhere["cursor"] = json!("v2:main:4");
        elsewhere["head"] = json!("v2:other:9");
        elsewhere["id"] = json!("v2:main:1");
        assert_eq!(differences(&listed, &elsewhere).len(), 3);
        let mut zero = held.clone();
        zero["event-list"]["events"][0]["provenance"]["version"] = json!(0);
        let mut space = moved.clone();
        space["event-list"]["events"][0]["provenance"]["access"] = json!(["space"]);
        space["event-list"]["events"][0]["provenance"]["sensitivity"] = json!("internal");
        assert_eq!(differences(&zero, &space), Vec::<String>::new());
    }
}
