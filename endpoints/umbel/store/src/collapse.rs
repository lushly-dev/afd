//! The collapse of a stored provenance envelope to version 5 (the phase 7 specification, section
//! 1; D259; [#1931](https://github.com/lushly-dev/afd/issues/1931)): what
//! `umbel workspace migrate` does to each envelope a store row holds (a record's, a document's, a memory
//! version's in clear), whatever the backend.
//!
//! Version 5 is the union of versions 0 to 4, so the collapse adds nothing and drops nothing: it
//! writes `version: 5` and every field an older version did not hold, at the value that version
//! read it as (`null`, `delegationChain` `[]`, and for version 0 alone `access` `["space"]` and
//! `sensitivity` `internal`). Every value written stays as it was, the open `authority` of
//! versions 0 and 1 and a version 2 confirmation without an assurance included. A field no
//! version held, or a version this crate does not know, is refused, and the row is left alone.

use serde_json::{Map, Value};

use crate::{ENVELOPE_VERSION, Envelope};

/// A field of envelope version 5 and the value an older version that did not hold it reads.
type Field = (&'static str, fn() -> Value);

/// The fields of envelope version 5, in the order they are written, each with the value a version
/// that did not hold it reads it as.
const FIELDS: &[Field] = &[
    ("version", || Value::from(ENVELOPE_VERSION)),
    ("origin", || Value::String("unspecified".to_owned())),
    ("space", || Value::Null),
    ("plugin", || Value::Null),
    ("agent", || Value::Null),
    ("principal", || Value::Null),
    ("session", || Value::Null),
    ("traceId", || Value::Null),
    ("observedAt", || Value::Null),
    ("validFrom", || Value::Null),
    ("validUntil", || Value::Null),
    ("confidence", || Value::Null),
    ("authority", || Value::Null),
    ("sources", || Value::Null),
    ("generated", || Value::Null),
    ("contentHash", || Value::Null),
    ("derivedFrom", || Value::Null),
    // Version 0 alone read a missing `access` and `sensitivity` as these (see [`version_0`]);
    // versions 1 to 4 read them as missing, which no reader grants.
    ("access", || Value::Array(Vec::new())),
    ("sensitivity", || Value::Null),
    ("redactions", || Value::Null),
    ("constraints", || Value::Null),
    ("confirmation", || Value::Null),
    ("delegationChain", || Value::Array(Vec::new())),
];

/// What version 0 read a missing field as, where that differs from [`FIELDS`]: `access`
/// `["space"]` and `sensitivity` `internal`.
fn version_0(name: &str) -> Option<Value> {
    match name {
        "access" => Some(Value::Array(vec![Value::String("space".to_owned())])),
        "sensitivity" => Some(Value::String("internal".to_owned())),
        _ => None,
    }
}

/// The outcome of [`stored_envelope`].
#[derive(Debug, Clone, PartialEq)]
pub enum Collapsed {
    /// Already version 5: nothing to write.
    Current,
    /// The version it was, and the version 5 envelope to write in its place.
    Migrated {
        /// The version the row held, 0 to 4.
        from: u32,
        /// The envelope as version 5.
        envelope: Value,
    },
}

/// Why a stored envelope cannot be collapsed: the row is left as it is and the migration refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// A version newer than 5, or one that is not a version at all.
    UnknownVersion(String),
    /// A field no version held, or a value version 5 cannot read.
    Unreadable(String),
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownVersion(what) | Self::Unreadable(what) => f.write_str(what),
        }
    }
}

/// `value`, a stored envelope of any version, as version 5 (see the module's description).
///
/// # Errors
///
/// [`Refusal::UnknownVersion`] for a version above 5 or a `version` that is not a whole number;
/// [`Refusal::Unreadable`] for a value that is not an object, a field no version held, or an
/// envelope version 5 does not read back exactly as written.
pub fn stored_envelope(value: &Value) -> Result<Collapsed, Refusal> {
    let map = value
        .as_object()
        .ok_or_else(|| Refusal::Unreadable("the envelope is not an object".to_owned()))?;
    let version = map
        .get("version")
        .and_then(Value::as_u64)
        .and_then(|version| u32::try_from(version).ok())
        .ok_or_else(|| {
            Refusal::UnknownVersion(format!(
                "the envelope's version is `{}`, not a version this umbel knows",
                map.get("version").unwrap_or(&Value::Null)
            ))
        })?;
    if version > ENVELOPE_VERSION {
        return Err(Refusal::UnknownVersion(format!(
            "envelope version {version} is newer than this umbel reads ({ENVELOPE_VERSION})"
        )));
    }
    if let Some(unknown) = map
        .keys()
        .find(|key| !FIELDS.iter().any(|(name, _)| name == key))
    {
        return Err(Refusal::Unreadable(format!(
            "envelope version {version} holds `{unknown}`, which no envelope version holds"
        )));
    }
    let mut out = Map::new();
    for (name, default) in FIELDS {
        let field = match map.get(*name) {
            Some(field) if *name != "version" => field.clone(),
            _ if version == 0 => version_0(name).unwrap_or_else(default),
            _ => default(),
        };
        out.insert((*name).to_owned(), field);
    }
    let envelope = Value::Object(out);
    // Version 5 must read it, and write back exactly what it read: nothing dropped or renamed.
    let read = Envelope::from_value(envelope.clone())
        .map_err(|error| Refusal::Unreadable(error.to_string()))?;
    let written = serde_json::to_value(&read)
        .map_err(|error| Refusal::Unreadable(format!("the envelope does not write: {error}")))?;
    if written != envelope {
        return Err(Refusal::Unreadable(format!(
            "envelope version {version} does not read the same as version {ENVELOPE_VERSION}"
        )));
    }
    if version == ENVELOPE_VERSION {
        return if &envelope == value {
            Ok(Collapsed::Current)
        } else {
            Err(Refusal::Unreadable(format!(
                "an envelope of version {ENVELOPE_VERSION} lacks a field version {ENVELOPE_VERSION} writes"
            )))
        };
    }
    Ok(Collapsed::Migrated {
        from: version,
        envelope,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn v1() -> Value {
        json!({
            "version": 1, "origin": "agent-inferred", "space": "main", "plugin": "knowledge",
            "agent": null, "principal": "human:ada", "session": null, "traceId": "t",
            "observedAt": "2026-11-02T10:15:00.000Z", "validFrom": null, "validUntil": null,
            "confidence": 0.7, "authority": "handbook", "sources": [{ "resource": "/a" }],
            "generated": null, "contentHash": null, "derivedFrom": null, "access": ["space"],
            "sensitivity": "internal"
        })
    }

    #[test]
    fn every_older_value_is_kept_and_every_newer_field_added_at_its_empty_value() {
        let Collapsed::Migrated { from, envelope } = stored_envelope(&v1()).unwrap() else {
            panic!("a version 1 envelope migrates");
        };
        assert_eq!(from, 1);
        assert_eq!(envelope["version"], 5);
        // The open authority of version 1 stays as written.
        assert_eq!(envelope["authority"], "handbook");
        assert_eq!(envelope["confidence"], 0.7);
        assert_eq!(envelope["redactions"], Value::Null);
        assert_eq!(envelope["confirmation"], Value::Null);
        assert_eq!(envelope["delegationChain"], json!([]));
        // A second pass finds it current.
        assert_eq!(stored_envelope(&envelope).unwrap(), Collapsed::Current);
    }

    #[test]
    fn a_missing_access_reads_as_space_at_version_0_alone() {
        let mut v0 = v1();
        v0["version"] = json!(0);
        v0["authority"] = json!("handbook");
        let mut v1 = v1();
        for envelope in [&mut v0, &mut v1] {
            let map = envelope.as_object_mut().unwrap();
            map.remove("access");
            map.remove("sensitivity");
        }
        let moved = |value: &Value| match stored_envelope(value).unwrap() {
            Collapsed::Migrated { envelope, .. } => envelope,
            Collapsed::Current => panic!("an older envelope migrates"),
        };
        let v0 = moved(&v0);
        assert_eq!(v0["access"], json!(["space"]));
        assert_eq!(v0["sensitivity"], "internal");
        // Versions 1 to 4 read a missing access as no reader, never as the whole space.
        let v1 = moved(&v1);
        assert_eq!(v1["access"], json!([]));
        assert_eq!(v1["sensitivity"], Value::Null);
    }

    #[test]
    fn a_version_2_confirmation_keeps_no_assurance() {
        let mut v2 = v1();
        v2["version"] = json!(2);
        v2["authority"] = json!("person");
        v2["redactions"] = Value::Null;
        v2["constraints"] = json!(["staging only"]);
        v2["confirmation"] = json!({ "by": "human:ada", "at": "2026-11-01T09:30:00.000Z", "priorAuthority": "agent" });
        let Collapsed::Migrated { envelope, .. } = stored_envelope(&v2).unwrap() else {
            panic!("a version 2 envelope migrates");
        };
        assert_eq!(envelope["confirmation"], v2["confirmation"]);
        assert_eq!(envelope["constraints"], json!(["staging only"]));
    }

    #[test]
    fn a_newer_or_unknown_version_or_field_is_refused() {
        for bad in [json!(6), json!("4"), json!(-1), Value::Null] {
            let mut envelope = v1();
            envelope["version"] = bad.clone();
            assert!(
                matches!(stored_envelope(&envelope), Err(Refusal::UnknownVersion(_))),
                "{bad}"
            );
        }
        let mut extra = v1();
        extra["tenant"] = json!("t");
        assert!(matches!(
            stored_envelope(&extra),
            Err(Refusal::Unreadable(_))
        ));
        assert!(matches!(
            stored_envelope(&json!("text")),
            Err(Refusal::Unreadable(_))
        ));
    }
}
