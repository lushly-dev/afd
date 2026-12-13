//! What a journal line of event version 0 to 4 meant, as the umbel that last read it read it, and
//! the same line moved to event version 5.
//!
//! [`old_envelope`] is that umbel's reader (`Envelope::from_entry(entry, space, version)` before
//! the collapse), kept here alone. Its result is put in version 5's terms: a version 0 line, which
//! carried no access and no sensitivity and was read by every reader of its space, reads `["space"]`
//! and `internal`, the defaults that mean the same; its plugin is the one the gate stamped, which
//! version 0 left out. D233's version 3 plugin event whose access is exactly `["space"]` is its
//! writer's alone, `["principal:<principal>"]`, or no caller's (`[]`) without a principal: what the
//! old reader's projection gave it.
//!
//! [`migrate_line`] then rewrites the line's `dev.umbel/` envelope keys so version 5's reader reads
//! that envelope: `provenance` (the supplied fields, without the open `authority` version 0 and 1
//! took from it), `authority` (`authority`, `confirmation`, `erasure`), `delegation`, and for
//! version 0 alone `bare-principal`, the person as version 0 named them (owner, 2026-12-09), with
//! `event-version` 5. It refuses a line whose version 5 reading would differ.

use afd::{ActorKind, JournalEntry};
use serde_json::{Map, Value};

use crate::events::{CHANGES_KEY, Event};
use crate::middleware::EVENT_VERSION_KEY;
use crate::provenance::{
    AUTHORITIES, AUTHORITY_KEY, BARE_PRINCIPAL_KEY, DELEGATION_KEY, Envelope, Origin,
    PROVENANCE_KEY, Sensitivity, effective_principal, is_confirmation_instant, is_erasure,
    plugin_id, supplied_fields,
};
use crate::versions::EVENT_VERSION;
use crate::workspace::{SpaceId, parse_principal};

/// The first event version whose envelope has `redactions`, `constraints`, `confirmation` and a
/// host-owned `authority`.
const V2: u32 = 2;
/// The first with a `delegationChain` and an `erasure` notice.
const V3: u32 = 3;
/// The one D233 reads as its writer's alone, for a plugin's event of access `["space"]`.
const D233_VERSION: u32 = 3;
/// The first that carried a `declared` confirmation (D237).
const DECLARED: u32 = 4;

/// A confirmation as the old reader of `version` admitted it: `{ by, at, priorAuthority }` before
/// version 3, and with an `assurance` of `terminal`, `verified` or `embedder` from version 3.
fn old_confirmation(value: &Value, version: u32) -> bool {
    value.as_object().is_some_and(|map| {
        let assured = || {
            map.get("assurance")
                .and_then(|assurance| {
                    serde_json::from_value::<umbel_store::Assurance>(assurance.clone()).ok()
                })
                .is_some_and(|assurance| {
                    matches!(
                        assurance.level.as_str(),
                        "terminal" | "verified" | "embedder"
                    ) && assurance.is_valid()
                })
        };
        map.len() == if version >= V3 { 4 } else { 3 }
            && (version < V3 || assured())
            && map.get("by").is_some_and(Value::is_string)
            && map.get("at").is_some_and(Value::is_string)
            && map
                .get("priorAuthority")
                .and_then(Value::as_str)
                .is_some_and(|prior| AUTHORITIES.contains(&prior))
    })
}

/// A version 4 confirmation whose assurance is `declared` with valid evidence (D237).
fn old_declared(value: &Value) -> bool {
    value.as_object().is_some_and(|map| {
        map.len() == 4
            && map
                .get("assurance")
                .and_then(|assurance| {
                    serde_json::from_value::<umbel_store::Assurance>(assurance.clone()).ok()
                })
                .is_some_and(|assurance| assurance.level == "declared" && assurance.is_valid())
            && map
                .get("by")
                .and_then(Value::as_str)
                .is_some_and(|by| parse_principal(by).is_ok())
            && map
                .get("at")
                .and_then(Value::as_str)
                .is_some_and(is_confirmation_instant)
            && map
                .get("priorAuthority")
                .and_then(Value::as_str)
                .is_some_and(|prior| AUTHORITIES.contains(&prior))
    })
}

/// The fields of `dev.umbel/provenance` the old reader of `version` took, each of its type:
/// version 0 and 1 had no `redactions` or `constraints`; `authority` is returned apart, the open
/// text version 0 and 1 took from the command.
fn old_supplied(raw: Option<&Value>, version: u32) -> (Map<String, Value>, Option<String>) {
    let mut kept = raw
        .and_then(supplied_fields)
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    let authority = (version < V2)
        .then(|| {
            raw.and_then(|raw| raw.get("authority"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .flatten();
    if version < V2 {
        kept.remove("redactions");
        kept.remove("constraints");
    }
    if version == 0 {
        // Version 0 read none of these.
        for name in [
            "sources",
            "generated",
            "contentHash",
            "derivedFrom",
            "access",
            "sensitivity",
        ] {
            kept.remove(name);
        }
    }
    (kept, authority)
}

/// What a line of event version 0 to 4 holds, read as its own version read it.
pub(super) struct Retired {
    /// The envelope, in version 5's terms (see the module's description).
    pub(super) envelope: Envelope,
    /// The supplied fields the old reader took (without `authority`), access as version 5 reads it.
    supplied: Map<String, Value>,
    /// The person version 0 named: `Some` only for version 0.
    bare_principal: Option<Option<String>>,
}

/// D233's reading: a plugin's version 3 event of access exactly `["space"]` is its writer's alone.
pub(super) fn d233(
    version: u32,
    plugin: Option<&str>,
    access: &[String],
    principal: Option<&str>,
) -> Option<Vec<String>> {
    (version == D233_VERSION && plugin.is_some() && access == ["space"]).then(|| {
        principal
            .map(|principal| format!("principal:{principal}"))
            .into_iter()
            .collect()
    })
}

/// The envelope the umbel that last read `entry` (stamped `version`, 0 to 4) gave it in `space`,
/// in version 5's terms.
pub(super) fn old_envelope(entry: &JournalEntry, space: &str, version: u32) -> Retired {
    let metadata = entry.result.metadata.as_ref();
    let extra = |key: &str| metadata.and_then(|metadata| metadata.extra.get(key));
    let (mut supplied, open_authority) = old_supplied(extra(PROVENANCE_KEY), version);
    let read = supplied.clone();
    let host_owned = extra(AUTHORITY_KEY).and_then(Value::as_object);
    let field = |name: &str| read.get(name).cloned();
    let text = |name: &str| field(name).and_then(|v| v.as_str().map(str::to_owned));
    let instant =
        |name: &str| text(name).filter(|value| chrono::DateTime::parse_from_rfc3339(value).is_ok());
    let list = |name: &str| field(name).and_then(|v| v.as_array().cloned());
    let confidence = field("confidence")
        .and_then(|v| v.as_f64())
        .or(entry.result.confidence)
        .filter(|value| (0.0..=1.0).contains(value));
    let agent = entry.actor.as_ref().and_then(|actor| {
        matches!(
            actor.kind,
            ActorKind::Agent | ActorKind::Service | ActorKind::Script
        )
        .then(|| actor.clone())
    });
    let principal = entry.actor.as_ref().and_then(|actor| {
        if version >= 1 {
            effective_principal(actor)
        } else {
            actor.on_behalf_of.clone().or_else(|| {
                (actor.kind == ActorKind::Human)
                    .then(|| actor.id.clone())
                    .flatten()
            })
        }
    });
    let plugin = plugin_id(entry);
    let mut access: Vec<String> = list("access")
        .into_iter()
        .flatten()
        .filter_map(|token| token.as_str().map(str::to_owned))
        .collect();
    access.sort();
    access.dedup();
    if access.is_empty() {
        access.push("space".to_owned());
    }
    let access = d233(version, plugin.as_deref(), &access, principal.as_deref()).unwrap_or(access);
    // What version 5's reader must find under `provenance` to read that access: nothing for the
    // default, the list otherwise, and an explicit `[]` for no reader.
    if access == ["space"] {
        supplied.remove("access");
    } else {
        supplied.insert(
            "access".to_owned(),
            Value::Array(access.iter().cloned().map(Value::String).collect()),
        );
    }
    let mut confirmation = (version >= V2)
        .then(|| {
            host_owned
                .and_then(|host| host.get("confirmation"))
                .filter(|value| old_confirmation(value, version.min(V3)))
                .cloned()
        })
        .flatten();
    let erasure = (version >= V3)
        .then(|| host_owned.and_then(|host| host.get("erasure")))
        .flatten()
        .filter(|value| is_erasure(value))
        .cloned();
    if version >= DECLARED
        && confirmation.is_none()
        && erasure.is_none()
        && let Some(declared) = host_owned
            .and_then(|host| host.get("confirmation"))
            .filter(|value| old_declared(value))
    {
        confirmation = Some(declared.clone());
    }
    let envelope = Envelope {
        version: crate::versions::PROVENANCE_VERSION,
        origin: Origin::from_value(read.get("origin")),
        space: space.to_owned(),
        plugin,
        agent,
        principal: principal.clone(),
        session: text("session"),
        trace_id: entry.trace_id.clone(),
        observed_at: entry.timestamp.clone(),
        valid_from: instant("validFrom"),
        valid_until: instant("validUntil"),
        confidence,
        authority: if version >= V2 {
            host_owned
                .and_then(|host| host.get("authority"))
                .and_then(Value::as_str)
                .filter(|authority| AUTHORITIES.contains(authority))
                .map(str::to_owned)
        } else {
            open_authority
        },
        sources: list("sources"),
        generated: field("generated"),
        content_hash: text("contentHash"),
        derived_from: list("derivedFrom"),
        access,
        sensitivity: Some(
            text("sensitivity")
                .and_then(|text| Sensitivity::parse(&text))
                .unwrap_or_default(),
        ),
        redactions: list("redactions"),
        constraints: list("constraints").map(|entries| {
            entries
                .into_iter()
                .filter_map(|entry| entry.as_str().map(str::to_owned))
                .collect()
        }),
        confirmation,
        delegation_chain: Some(if version >= V3 {
            extra(DELEGATION_KEY)
                .and_then(|chain| {
                    serde_json::from_value::<Vec<crate::auth::ChainEntry>>(chain.clone()).ok()
                })
                .filter(|chain| chain.len() <= crate::auth::MAX_DELEGATION_CHAIN)
                .unwrap_or_default()
        } else {
            Vec::new()
        }),
        erasure,
    };
    Retired {
        envelope,
        supplied,
        bare_principal: (version == 0).then_some(principal),
    }
}

/// The event version `extra` was stamped with: 0 when unstamped.
pub(super) fn stamped(extra: Option<&Map<String, Value>>) -> Option<u64> {
    match extra.and_then(|extra| extra.get(EVENT_VERSION_KEY)) {
        None => Some(0),
        Some(version) => version.as_u64(),
    }
}

/// A journal line, as its own text and as the entry it holds.
pub(super) struct Line {
    pub(super) value: Value,
    pub(super) entry: JournalEntry,
}

/// Why a line cannot be moved.
pub(super) enum LineRefusal {
    /// A version this umbel does not know.
    Unknown(String),
    /// The line would not read the same.
    Unplaceable(String),
}

/// `line` (an entry that becomes an event of `space`) moved to event version 5, or `None` when it
/// is version 5 already.
pub(super) fn migrate_line(line: &Line, space: &SpaceId) -> Result<Option<Value>, LineRefusal> {
    let extra = line
        .value
        .pointer("/result/metadata")
        .and_then(Value::as_object);
    let version = match stamped(extra) {
        Some(version) if version == u64::from(EVENT_VERSION) => return Ok(None),
        Some(version) if version < u64::from(EVENT_VERSION) => {
            u32::try_from(version).unwrap_or(EVENT_VERSION)
        }
        Some(version) => {
            return Err(LineRefusal::Unknown(format!(
                "is event version {version}, newer than this umbel reads ({EVENT_VERSION})"
            )));
        }
        None => {
            return Err(LineRefusal::Unknown(
                "has an event version that is not a whole number".to_owned(),
            ));
        }
    };
    let old = old_envelope(&line.entry, space.as_str(), version);
    let mut value = line.value.clone();
    let Some(metadata) = value
        .pointer_mut("/result/metadata")
        .and_then(Value::as_object_mut)
    else {
        return Err(LineRefusal::Unplaceable(
            "becomes an event but holds no result metadata".to_owned(),
        ));
    };
    if old.supplied.is_empty() {
        metadata.remove(PROVENANCE_KEY);
    } else {
        metadata.insert(
            PROVENANCE_KEY.to_owned(),
            Value::Object(old.supplied.clone()),
        );
    }
    let mut host = Map::new();
    if let Some(authority) = &old.envelope.authority {
        host.insert("authority".to_owned(), Value::String(authority.clone()));
    }
    if let Some(confirmation) = &old.envelope.confirmation {
        host.insert("confirmation".to_owned(), confirmation.clone());
    }
    if let Some(erasure) = &old.envelope.erasure {
        host.insert("erasure".to_owned(), erasure.clone());
    }
    if host.is_empty() {
        metadata.remove(AUTHORITY_KEY);
    } else {
        metadata.insert(AUTHORITY_KEY.to_owned(), Value::Object(host));
    }
    match old.envelope.delegation_chain.as_deref() {
        Some(chain) if !chain.is_empty() => {
            let chain = serde_json::to_value(chain)
                .map_err(|error| LineRefusal::Unplaceable(error.to_string()))?;
            metadata.insert(DELEGATION_KEY.to_owned(), chain);
        }
        _ => {
            metadata.remove(DELEGATION_KEY);
        }
    }
    match &old.bare_principal {
        Some(principal) => {
            metadata.insert(
                BARE_PRINCIPAL_KEY.to_owned(),
                principal.clone().map_or(Value::Null, Value::String),
            );
        }
        None => {
            metadata.remove(BARE_PRINCIPAL_KEY);
        }
    }
    metadata.insert(EVENT_VERSION_KEY.to_owned(), Value::from(EVENT_VERSION));
    // Version 5's reader must read the moved line as the old one read the line: the same
    // envelope, compared here, and the same revisions, which the checks below hold to what
    // each version read.
    let moved: JournalEntry = serde_json::from_value(value.clone())
        .map_err(|error| LineRefusal::Unplaceable(format!("does not read back: {error}")))?;
    let event = Event::from_entry(&moved, space, 1)
        .map_err(|error| LineRefusal::Unplaceable(error.to_string()))?;
    if event.provenance != old.envelope {
        return Err(LineRefusal::Unplaceable(
            "would not read the same envelope at event version 5".to_owned(),
        ));
    }
    let old_changes = line
        .value
        .pointer(&format!(
            "/result/metadata/{}",
            CHANGES_KEY.replace('/', "~1")
        ))
        .cloned();
    // Version 0 read no revisions at all, so a version 0 line that holds them (none a host wrote)
    // would gain them at version 5.
    if version == 0 && old_changes.is_some() {
        return Err(LineRefusal::Unplaceable(
            "holds revisions, which its version did not read".to_owned(),
        ));
    }
    if version < V2
        && old_changes
            .as_ref()
            .is_some_and(|changes| changes.get("store").is_some())
    {
        return Err(LineRefusal::Unplaceable(
            "names a store in its revisions, which its version did not read".to_owned(),
        ));
    }
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(
        version: Option<u64>,
        provenance: Value,
        authority: Option<Value>,
        actor: Value,
    ) -> Line {
        let mut metadata = json!({
            "dev.umbel/mutation": true,
            "dev.umbel/space": "main",
            "dev.umbel/plugin": { "id": "ideas" },
            "dev.umbel/provenance": provenance,
        });
        if let Some(version) = version {
            metadata["dev.umbel/event-version"] = json!(version);
        }
        if let Some(authority) = authority {
            metadata["dev.umbel/authority"] = authority;
        }
        let value = json!({
            "seq": 7,
            "timestamp": "2026-12-01T00:00:00.000Z",
            "command": "ideas-capture",
            "input": {},
            "actor": actor,
            "contextDigest": { "hash": "sha256:0" },
            "result": { "success": true, "data": {}, "metadata": metadata },
            "durationMs": 1.0,
        });
        let entry = serde_json::from_value(value.clone()).expect("an entry");
        Line { value, entry }
    }

    fn space() -> SpaceId {
        SpaceId::parse("main").expect("a space")
    }

    #[test]
    fn a_version_0_line_keeps_its_bare_principal_and_open_authority() {
        let old = line(
            None,
            json!({ "authority": "handbook", "origin": "user-stated", "access": ["principal:human:x"] }),
            None,
            json!({ "kind": "human", "id": "ada" }),
        );
        let Ok(Some(moved)) = migrate_line(&old, &space()) else {
            panic!("a version 0 line moves");
        };
        let metadata = &moved["result"]["metadata"];
        assert_eq!(metadata["dev.umbel/event-version"], json!(5));
        assert_eq!(metadata["dev.umbel/bare-principal"], json!("ada"));
        assert_eq!(
            metadata["dev.umbel/authority"],
            json!({ "authority": "handbook" })
        );
        // Version 0 read no access: every reader of the space.
        assert_eq!(
            metadata["dev.umbel/provenance"],
            json!({ "origin": "user-stated" })
        );
        let entry: JournalEntry = serde_json::from_value(moved).expect("an entry");
        let event = Event::from_entry(&entry, &space(), 1).expect("reads at version 5");
        assert_eq!(event.provenance.principal.as_deref(), Some("ada"));
        assert_eq!(event.provenance.authority.as_deref(), Some("handbook"));
        assert_eq!(event.provenance.access, ["space"]);
    }

    #[test]
    fn a_version_0_line_holding_revisions_is_refused() {
        let mut old = line(
            None,
            json!({ "origin": "user-stated" }),
            None,
            json!({ "kind": "human", "id": "ada" }),
        );
        old.value["result"]["metadata"][CHANGES_KEY] = json!({ "fromRev": 1, "toRev": 2 });
        old.entry = serde_json::from_value(old.value.clone()).expect("an entry");
        assert!(matches!(
            migrate_line(&old, &space()),
            Err(LineRefusal::Unplaceable(what)) if what.contains("revisions")
        ));
    }

    #[test]
    fn a_version_3_plugin_event_open_to_the_space_becomes_its_writers_alone() {
        let old = line(
            Some(3),
            json!({ "origin": "user-stated" }),
            None,
            json!({ "kind": "human", "id": "ada" }),
        );
        let Ok(Some(moved)) = migrate_line(&old, &space()) else {
            panic!("a version 3 line moves");
        };
        assert_eq!(
            moved["result"]["metadata"]["dev.umbel/provenance"]["access"],
            json!(["principal:human:ada"])
        );
        let anonymous = line(Some(3), json!({}), None, json!({ "kind": "test" }));
        let Ok(Some(moved)) = migrate_line(&anonymous, &space()) else {
            panic!("a version 3 line moves");
        };
        let entry: JournalEntry = serde_json::from_value(moved).expect("an entry");
        let event = Event::from_entry(&entry, &space(), 1).expect("reads at version 5");
        assert!(event.provenance.access.is_empty(), "no caller reads it");
    }

    #[test]
    fn a_version_2_confirmation_with_an_assurance_it_did_not_read_is_dropped() {
        let confirmation = json!({
            "by": "human:ada", "at": "2026-12-01T00:00:00Z", "priorAuthority": "agent",
            "assurance": { "level": "terminal", "method": "cli-terminal" },
        });
        let old = line(
            Some(2),
            json!({}),
            Some(json!({ "authority": "person", "confirmation": confirmation })),
            json!({ "kind": "human", "id": "ada" }),
        );
        let Ok(Some(moved)) = migrate_line(&old, &space()) else {
            panic!("a version 2 line moves");
        };
        assert_eq!(
            moved["result"]["metadata"]["dev.umbel/authority"],
            json!({ "authority": "person" })
        );
    }

    #[test]
    fn a_current_line_is_left_and_a_newer_one_refused() {
        let current = line(
            Some(5),
            json!({}),
            None,
            json!({ "kind": "human", "id": "ada" }),
        );
        assert!(matches!(migrate_line(&current, &space()), Ok(None)));
        let newer = line(
            Some(6),
            json!({}),
            None,
            json!({ "kind": "human", "id": "ada" }),
        );
        assert!(matches!(
            migrate_line(&newer, &space()),
            Err(LineRefusal::Unknown(_))
        ));
    }
}
