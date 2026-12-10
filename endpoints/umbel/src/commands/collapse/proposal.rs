//! The knowledge plugin's proposal record (`schemas/proposal.v5.json`), versions 1 to 4 moved to
//! version 5 inside the store: the hook [`umbel_store_embedded::collapse::plan`] passes each
//! record body through.
//!
//! A proposal of version 1 lacked version 2's four keys, which version 5 holds as `null` when
//! unset; every version nested an envelope of version 1 to 4, which moves to version 5 as every
//! stored envelope does. A decision keeps what it held: one made before `channel`, `assurance` or
//! `reasonSource` existed reads without them. Nothing else changes.

use std::collections::BTreeSet;

use serde_json::Value;
use umbel_store::collapse::{Collapsed, Refusal, stored_envelope};

use crate::commands::proposal_kind::proposal_version;

/// The one version.
const VERSION: u64 = 5;
/// The keys version 2 added.
const VERSION_2_KEYS: [&str; 4] = ["drafter", "conflictSet", "withdrawal", "redacted"];
/// `body`, a record of `ns` and `kind`, as proposal version 5; `None` when it is not a knowledge
/// proposal (see [`proposal_version`]) or is version 5 already.
///
/// # Errors
/// [`Refusal::UnknownVersion`] for a proposal, or its envelope, of a version newer than this umbel
/// reads or of no version at all; [`Refusal::Unreadable`] for an envelope it cannot place.
pub(super) fn migrate(
    namespaces: &BTreeSet<String>,
    ns: &str,
    kind: &str,
    body: &Value,
) -> Result<Option<Value>, Refusal> {
    let Some(held) = proposal_version(namespaces, ns, kind, body) else {
        return Ok(None);
    };
    let Some(map) = body.as_object() else {
        return Ok(None);
    };
    let version = match held.and_then(Value::as_u64) {
        Some(VERSION) => return current_provenance(map).map(|()| None),
        Some(version @ 1..=4) => version,
        Some(version) if version > VERSION => {
            return Err(Refusal::UnknownVersion(format!(
                "is proposal version {version}, newer than this umbel reads ({VERSION})"
            )));
        }
        _ => {
            return Err(Refusal::UnknownVersion(
                "is a proposal of no version this umbel knows".to_owned(),
            ));
        }
    };
    let mut moved = map.clone();
    moved.insert("version".to_owned(), Value::from(VERSION));
    if version < 2 {
        for key in VERSION_2_KEYS {
            moved.entry(key).or_insert(Value::Null);
        }
    }
    let provenance = moved.get("provenance").cloned().unwrap_or(Value::Null);
    match stored_envelope(&provenance) {
        Ok(Collapsed::Current) => {}
        Ok(Collapsed::Migrated { envelope, .. }) => {
            moved.insert("provenance".to_owned(), envelope);
        }
        Err(Refusal::UnknownVersion(what)) => {
            return Err(Refusal::UnknownVersion(format!("its provenance {what}")));
        }
        Err(Refusal::Unreadable(what)) => {
            return Err(Refusal::Unreadable(format!("its provenance {what}")));
        }
    }
    Ok(Some(Value::Object(moved)))
}

/// A version 5 proposal's envelope must be version 5 too: a newer one is unknown, and an older one,
/// which no host writes in a version 5 proposal, cannot be placed.
fn current_provenance(map: &serde_json::Map<String, Value>) -> Result<(), Refusal> {
    let held = map
        .get("provenance")
        .and_then(|provenance| provenance.get("version"));
    let current = u64::from(umbel_store::ENVELOPE_VERSION);
    match held.and_then(Value::as_u64) {
        Some(version) if version == current => Ok(()),
        Some(version) if version < current => Err(Refusal::Unreadable(format!(
            "is proposal version {VERSION} with an envelope of version {version}"
        ))),
        _ => Err(Refusal::UnknownVersion(format!(
            "is proposal version {VERSION} with an envelope of version `{}`, not a version this umbel knows",
            held.unwrap_or(&Value::Null)
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn proposal(version: u64) -> Value {
        json!({
            "version": version,
            "id": "p-01",
            "idempotencyKey": "k",
            "changeHash": "sha256:0",
            "change": {},
            "proposer": {},
            "provenance": {
                "version": 1, "origin": "user-stated", "space": "main", "plugin": "knowledge",
                "agent": null, "principal": "human:ada", "session": null, "traceId": null,
                "observedAt": "2026-12-01T00:00:00Z", "validFrom": null, "validUntil": null,
                "confidence": null, "authority": null, "sources": null, "generated": null,
                "contentHash": null, "derivedFrom": null, "access": ["space"],
                "sensitivity": "internal",
            },
        })
    }

    fn knowledge() -> BTreeSet<String> {
        BTreeSet::from(["knowledge".to_owned()])
    }

    #[test]
    fn a_version_1_proposal_gains_version_2s_keys_and_envelope_5() {
        let Ok(Some(moved)) = migrate(&knowledge(), "knowledge", "proposal", &proposal(1)) else {
            panic!("version 1 moves");
        };
        assert_eq!(moved["version"], json!(5));
        for key in VERSION_2_KEYS {
            assert_eq!(moved[key], Value::Null, "{key}");
        }
        assert_eq!(moved["provenance"]["version"], json!(5));
        assert_eq!(moved["provenance"]["delegationChain"], json!([]));
    }

    #[test]
    fn another_kind_shape_or_plugin_is_left_and_a_newer_version_refused() {
        let ns = knowledge();
        assert!(matches!(
            migrate(&ns, "ideas", "idea", &proposal(1)),
            Ok(None)
        ));
        assert!(matches!(
            migrate(&ns, "knowledge", "proposal", &json!({ "version": 1 })),
            Ok(None)
        ));
        // Another plugin's `proposal` of the same shape is its own.
        assert!(matches!(
            migrate(&ns, "review", "proposal", &proposal(1)),
            Ok(None)
        ));
        assert!(matches!(
            migrate(&ns, "knowledge", "proposal", &proposal(6)),
            Err(Refusal::UnknownVersion(_))
        ));
    }

    #[test]
    fn a_current_proposal_with_a_newer_or_older_envelope_is_refused() {
        let ns = knowledge();
        let mut newer = proposal(5);
        newer["provenance"]["version"] = json!(6);
        assert!(matches!(
            migrate(&ns, "knowledge", "proposal", &newer),
            Err(Refusal::UnknownVersion(_))
        ));
        let older = proposal(5);
        assert!(matches!(
            migrate(&ns, "knowledge", "proposal", &older),
            Err(Refusal::Unreadable(_))
        ));
        let mut current = proposal(5);
        current["provenance"]["version"] = json!(5);
        assert!(matches!(
            migrate(&ns, "knowledge", "proposal", &current),
            Ok(None)
        ));
    }
}
