//! The provenance envelope, version 5 (`schemas/provenance-envelope.v5.json`; the phase 7
//! specification, section 1; D259): the one version every event carries. Versions 0 to 4
//! collapsed into it; `umbel workspace migrate` moves a journal line and an event line of any of
//! them to it.
//!
//! The command supplies `origin`, `session`, `validFrom`, `validUntil`, `confidence`, `sources`,
//! `generated`, `contentHash`, `derivedFrom`, `access`, `sensitivity`, `redactions` and
//! `constraints` in `result.metadata["dev.umbel/provenance"]`; the host fills the rest from the
//! journal entry: `space`, `plugin`, `agent`, `principal`, `traceId` and `observedAt`. A value
//! that is not of the documented shape reads as absent; the store writes refuse what the
//! envelope must hold (`STORE_PROVENANCE_REQUIRED`). `authority`, `confirmation` and `erasure`
//! are **host-owned**: a command supplies none of them, and they are read only from
//! [`AUTHORITY_KEY`], which the plugin gate sets from what the host itself did (the authority it
//! assigned to a memory write, the confirmation it performed), and the writing principal's chain
//! only from [`DELEGATION_KEY`].
//!
//! Version 5 reads every value an older version wrote as it was written (owner, 2026-12-09): the
//! migrator moves a version 1 line's open `authority` into [`AUTHORITY_KEY`], keeps a version 2
//! confirmation without an assurance, records a version 0 line's bare principal in
//! [`BARE_PRINCIPAL_KEY`], and writes the empty `access` of D233's version 3 plugin event that
//! had no writer, which no caller reads.

use afd::{Actor, ActorKind, JournalEntry};
use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Map, Value};

pub use crate::versions::PROVENANCE_VERSION;
use crate::workspace::{AccessToken, parse_principal};

/// The `result.metadata` key a command sets to supply provenance.
pub const PROVENANCE_KEY: &str = "dev.umbel/provenance";

/// The `result.metadata` key holding `{ authority, confirmation }` for an event of version 2, set
/// only by the plugin gate from what the host did; a plugin's own value is removed with every
/// other `dev.umbel/` key it may not set.
pub(crate) const AUTHORITY_KEY: &str = "dev.umbel/authority";
/// `result.metadata` key: the writing principal's `delegationChain` (phase 5 section 2.4), set
/// only by the host's event stamp from the principal it set, on a result the event log projects.
pub(crate) const DELEGATION_KEY: &str = "dev.umbel/delegation";
/// `result.metadata` key on a journal line `umbel workspace migrate` moved from event version 0
/// alone: the envelope's `principal` as version 0 read it, a person's bare id or `null` (owner,
/// 2026-12-09). Nothing else writes it: the plugin gate removes every `dev.umbel/` key a plugin
/// sets and the event stamp removes this one from every result.
pub(crate) const BARE_PRINCIPAL_KEY: &str = "dev.umbel/bare-principal";

/// The most `sources` or `derivedFrom` entries an envelope holds.
const MAX_LISTED: usize = 64;
/// The most `redactions` entries.
const MAX_REDACTIONS: usize = 32;
/// The most `constraints`.
const MAX_CONSTRAINTS: usize = 16;
/// The longest constraint, in characters.
const MAX_CONSTRAINT_CHARS: usize = 200;

/// The closed set of `authority` the host assigns (D71). A line migrated from event version 0 or
/// 1 may hold another, which reads as written.
pub const AUTHORITIES: &[&str] = &[
    "person",
    "agent",
    "tool",
    "transcript",
    "import",
    "document",
    "external",
];

/// The fields a command may supply in `dev.umbel/provenance`, each with its documented shape:
/// never `authority`, which is host-owned. The host fills every other field of the envelope
/// (`space`, `plugin`, `agent`, `principal`, `traceId`, `observedAt`) from the journal entry.
const SUPPLIED_FIELDS: &[(&str, FieldType)] = &[
    ("origin", FieldType::Text),
    ("session", FieldType::Text),
    ("validFrom", FieldType::Text),
    ("validUntil", FieldType::Text),
    ("confidence", FieldType::Number),
    ("sources", FieldType::Sources),
    ("generated", FieldType::Generated),
    ("contentHash", FieldType::Hash),
    ("derivedFrom", FieldType::DerivedFrom),
    ("access", FieldType::Access),
    ("sensitivity", FieldType::Sensitivity),
    ("redactions", FieldType::Redactions),
    ("constraints", FieldType::Constraints),
];

#[derive(Clone, Copy)]
enum FieldType {
    Text,
    Redactions,
    Constraints,
    Number,
    Sources,
    Generated,
    Hash,
    DerivedFrom,
    Access,
    Sensitivity,
}

impl FieldType {
    fn accepts(self, field: &Value) -> bool {
        match self {
            Self::Text => field.is_string(),
            Self::Redactions => field.as_array().is_some_and(|entries| {
                entries.len() <= MAX_REDACTIONS
                    && entries.iter().all(|entry| {
                        entry.as_object().is_some_and(|entry| {
                            entry.len() == 2
                                && entry
                                    .get("kind")
                                    .and_then(Value::as_str)
                                    .is_some_and(|kind| {
                                        !kind.is_empty() && !kind.chars().any(char::is_control)
                                    })
                                && entry
                                    .get("count")
                                    .and_then(Value::as_u64)
                                    .is_some_and(|count| count >= 1)
                        })
                    })
                    && entries
                        .windows(2)
                        .all(|pair| pair[0]["kind"].as_str() < pair[1]["kind"].as_str())
            }),
            Self::Constraints => field.as_array().is_some_and(|entries| {
                entries.len() <= MAX_CONSTRAINTS
                    && entries.iter().all(|entry| {
                        entry
                            .as_str()
                            .is_some_and(|text| text.chars().count() <= MAX_CONSTRAINT_CHARS)
                    })
            }),
            Self::Number => field.is_number(),
            Self::Sources => field.as_array().is_some_and(|entries| {
                entries.len() <= MAX_LISTED
                    && entries.iter().all(|entry| {
                        entry.as_object().is_some_and(|entry| {
                            entry
                                .get("resource")
                                .and_then(Value::as_str)
                                .is_some_and(|resource| !resource.is_empty())
                                && entry.iter().all(|(key, value)| {
                                    ["resource", "id", "title", "author", "last_modified"]
                                        .contains(&key.as_str())
                                        && value.is_string()
                                })
                        })
                    })
            }),
            Self::Generated => field.as_object().is_some_and(|generated| {
                generated.len() == 2
                    && generated
                        .get("by")
                        .and_then(Value::as_str)
                        .is_some_and(|by| !by.is_empty())
                    && generated
                        .get("at")
                        .and_then(Value::as_str)
                        .is_some_and(|at| chrono::DateTime::parse_from_rfc3339(at).is_ok())
            }),
            Self::Hash => field.as_str().is_some_and(is_content_hash),
            Self::DerivedFrom => field.as_array().is_some_and(|entries| {
                entries.len() <= MAX_LISTED
                    && entries.iter().all(|entry| {
                        entry.as_object().is_some_and(|entry| {
                            entry.len() == 3
                                && ["kind", "id"].iter().all(|key| {
                                    entry
                                        .get(*key)
                                        .and_then(Value::as_str)
                                        .is_some_and(|text| !text.is_empty())
                                })
                                && entry
                                    .get("contentHash")
                                    .and_then(Value::as_str)
                                    .is_some_and(is_content_hash)
                        })
                    })
            }),
            Self::Access => field.as_array().is_some_and(|tokens| {
                !tokens.is_empty()
                    && tokens.iter().all(|token| {
                        token
                            .as_str()
                            .is_some_and(|token| AccessToken::parse(token).is_ok())
                    })
            }),
            Self::Sensitivity => field
                .as_str()
                .is_some_and(|text| Sensitivity::parse(text).is_some()),
        }
    }
}

/// `sha256:` and 64 lowercase hex digits.
fn is_content_hash(text: &str) -> bool {
    text.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// How sensitive a record is.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sensitivity {
    /// Fit for anyone.
    Public,
    /// For the people who work here (the default).
    #[default]
    Internal,
    /// For a named few.
    Confidential,
    /// For the very few.
    Restricted,
}

impl Sensitivity {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        match text {
            "public" => Some(Self::Public),
            "internal" => Some(Self::Internal),
            "confidential" => Some(Self::Confidential),
            "restricted" => Some(Self::Restricted),
            _ => None,
        }
    }
}

/// The principal string of the person or process behind `actor` for access (phase 2
/// specification, section 6): `human:<onBehalfOf>` when it acts for someone, the actor itself
/// otherwise as `<kind>:<id>`. `None` for an actor with no id, a test actor, or an id that is not
/// a valid principal id.
pub fn effective_principal(actor: &Actor) -> Option<String> {
    let text = match (&actor.on_behalf_of, actor.kind) {
        (Some(person), _) if !person.is_empty() => format!("human:{person}"),
        (_, ActorKind::Human) => format!("human:{}", actor.id.as_deref()?),
        (_, ActorKind::Agent) => format!("agent:{}", actor.id.as_deref()?),
        (_, ActorKind::Service) => format!("service:{}", actor.id.as_deref()?),
        (_, ActorKind::Script) => format!("script:{}", actor.id.as_deref()?),
        (_, _) => return None,
    };
    parse_principal(&text).is_ok().then_some(text)
}

/// What a plugin supplied under [`PROVENANCE_KEY`], reduced to the fields a command may supply,
/// each of its documented type: everything else is removed, so a plugin, sandboxed or not,
/// cannot supply the host-filled fields. `None` when nothing is left, or the value is not an
/// object.
pub fn supplied_fields(value: &Value) -> Option<Value> {
    let map = value.as_object()?;
    let kept: Map<String, Value> = SUPPLIED_FIELDS
        .iter()
        .filter_map(|(name, kind)| {
            let field = map.get(*name)?;
            kind.accepts(field)
                .then(|| ((*name).to_owned(), field.clone()))
        })
        .collect();
    (!kept.is_empty()).then_some(Value::Object(kept))
}

/// Where a record came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Origin {
    /// The person said it.
    UserStated,
    /// An agent concluded it.
    AgentInferred,
    /// It came out of a document.
    DocumentDerived,
    /// The command gave none. Store writes, from phase 2, refuse this.
    Unspecified,
}

impl Origin {
    pub(crate) fn from_value(value: Option<&Value>) -> Self {
        match value.and_then(Value::as_str) {
            Some("user-stated") => Self::UserStated,
            Some("agent-inferred") => Self::AgentInferred,
            Some("document-derived") => Self::DocumentDerived,
            _ => Self::Unspecified,
        }
    }
}

/// The provenance envelope, version 5. Every field is present on the wire, absent ones `null`
/// (`delegationChain` `[]`); `erasure` is present only on a `memory-erase` event.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope {
    /// [`PROVENANCE_VERSION`]; any other version is refused when read.
    #[serde(deserialize_with = "umbel_store::current_version")]
    pub version: u32,
    /// Where the record came from.
    pub origin: Origin,
    /// The record's space.
    pub space: String,
    /// The plugin instance whose command produced the record; `null` for a host built-in.
    #[serde(default)]
    pub plugin: Option<String>,
    /// The actor when its kind is `agent`, `service` or `script`; otherwise `null`.
    pub agent: Option<Actor>,
    /// The call's effective principal string, such as `human:local`; on an event migrated from
    /// version 0, the person as version 0 read it, a bare id.
    pub principal: Option<String>,
    /// A harness session id when the command supplied one.
    pub session: Option<String>,
    /// The call's trace id.
    pub trace_id: Option<String>,
    /// The journal entry's timestamp.
    pub observed_at: String,
    /// ISO 8601, from the command.
    pub valid_from: Option<String>,
    /// ISO 8601, from the command.
    pub valid_until: Option<String>,
    /// 0 to 1: the command's value, else the result's `confidence`.
    pub confidence: Option<f64>,
    /// Host-owned: one of [`AUTHORITIES`], or on an event migrated from version 0 or 1 the open
    /// string its command supplied.
    pub authority: Option<String>,
    /// The OKF `sources` list as the command stated it.
    #[serde(default)]
    pub sources: Option<Vec<Value>>,
    /// OKF's `{ by, at }`.
    #[serde(default)]
    pub generated: Option<Value>,
    /// `sha256:<hex>` of the record's bytes.
    #[serde(default)]
    pub content_hash: Option<String>,
    /// The records this one was derived from.
    #[serde(default)]
    pub derived_from: Option<Vec<Value>>,
    /// The record's access set: `["space"]` when the command supplied none. Empty only on D233's
    /// version 3 plugin event that had no writer, which no caller reads.
    #[serde(default)]
    pub access: Vec<String>,
    /// How sensitive the record is.
    #[serde(default)]
    pub sensitivity: Option<Sensitivity>,
    /// What hygiene masked, `[{ kind, count }]` sorted by kind. Never the text.
    #[serde(default)]
    pub redactions: Option<Vec<Value>>,
    /// Limits the source stated on use.
    #[serde(default)]
    pub constraints: Option<Vec<String>>,
    /// `{ by, at, priorAuthority, assurance }`, filled only by the host, from a `memory-confirm`
    /// it performed; `null` everywhere else. One migrated from event version 2 has no
    /// `assurance`.
    #[serde(default)]
    pub confirmation: Option<Value>,
    /// The writing principal's chain, outermost first; empty without a token or assertion, and on
    /// an event migrated from before version 3, never `null`.
    #[serde(default)]
    pub delegation_chain: Option<Vec<crate::auth::ChainEntry>>,
    /// On the event of a `memory-erase` only (phase 5 section 8.4, step 10): the erased
    /// principal's notice, `{ erasers, count, request, plan }`, filled only by the host from the
    /// erase it performed. Absent (not `null`) everywhere else, so every other envelope keeps its
    /// shape.
    #[serde(default)]
    pub erasure: Option<Value>,
}

impl Serialize for Envelope {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(23 + usize::from(self.erasure.is_some())))?;
        map.serialize_entry("version", &self.version)?;
        map.serialize_entry("origin", &self.origin)?;
        map.serialize_entry("space", &self.space)?;
        map.serialize_entry("plugin", &self.plugin)?;
        map.serialize_entry("agent", &self.agent)?;
        map.serialize_entry("principal", &self.principal)?;
        map.serialize_entry("session", &self.session)?;
        map.serialize_entry("traceId", &self.trace_id)?;
        map.serialize_entry("observedAt", &self.observed_at)?;
        map.serialize_entry("validFrom", &self.valid_from)?;
        map.serialize_entry("validUntil", &self.valid_until)?;
        map.serialize_entry("confidence", &self.confidence)?;
        map.serialize_entry("authority", &self.authority)?;
        map.serialize_entry("sources", &self.sources)?;
        map.serialize_entry("generated", &self.generated)?;
        map.serialize_entry("contentHash", &self.content_hash)?;
        map.serialize_entry("derivedFrom", &self.derived_from)?;
        map.serialize_entry("access", &self.access)?;
        map.serialize_entry("sensitivity", &self.sensitivity)?;
        map.serialize_entry("redactions", &self.redactions)?;
        map.serialize_entry("constraints", &self.constraints)?;
        map.serialize_entry("confirmation", &self.confirmation)?;
        let none: Vec<crate::auth::ChainEntry> = Vec::new();
        map.serialize_entry(
            "delegationChain",
            self.delegation_chain.as_ref().unwrap_or(&none),
        )?;
        if let Some(erasure) = &self.erasure {
            map.serialize_entry("erasure", erasure)?;
        }
        map.end()
    }
}

impl Envelope {
    /// The envelope of the journal entry `entry`, a mutation in `space` stamped with event
    /// version 5.
    pub fn from_entry(entry: &JournalEntry, space: &str) -> Self {
        let metadata = entry.result.metadata.as_ref();
        // The gate has already reduced what a plugin supplied, but the journal is a file: read
        // each field through the same shape check again.
        let raw = metadata.and_then(|metadata| metadata.extra.get(PROVENANCE_KEY));
        let reduced = raw.and_then(supplied_fields);
        let supplied: Option<&Map<String, Value>> = reduced.as_ref().and_then(Value::as_object);
        let host_owned = metadata
            .and_then(|metadata| metadata.extra.get(AUTHORITY_KEY))
            .and_then(Value::as_object);
        let field = |name: &str| supplied.and_then(|map| map.get(name));
        let text = |name: &str| field(name).and_then(Value::as_str).map(str::to_owned);
        let instant = |name: &str| {
            text(name).filter(|value| chrono::DateTime::parse_from_rfc3339(value).is_ok())
        };
        let list = |name: &str| field(name).and_then(Value::as_array).cloned();
        let confidence = field("confidence")
            .and_then(Value::as_f64)
            .or(entry.result.confidence)
            .filter(|value| (0.0..=1.0).contains(value));
        let agent = entry.actor.as_ref().and_then(|actor| {
            matches!(
                actor.kind,
                ActorKind::Agent | ActorKind::Service | ActorKind::Script
            )
            .then(|| actor.clone())
        });
        // A line migrated from event version 0 keeps the principal version 0 read; every other
        // takes the effective principal of its actor.
        let principal = match metadata.and_then(|metadata| metadata.extra.get(BARE_PRINCIPAL_KEY)) {
            Some(bare) => bare.as_str().map(str::to_owned),
            None => entry.actor.as_ref().and_then(effective_principal),
        };
        // An access set is sorted and deduplicated. A command that supplied none (or an invalid
        // one) leaves the record readable by everyone who may read the space. An empty one,
        // which the gate never lets a command supply, is D233's version 3 plugin event with no
        // writer as the migrator moved it: no caller reads it.
        let explicitly_empty = raw
            .and_then(|raw| raw.get("access"))
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty);
        let mut access: Vec<String> = list("access")
            .into_iter()
            .flatten()
            .filter_map(|token| token.as_str().map(str::to_owned))
            .collect();
        access.sort();
        access.dedup();
        if access.is_empty() && !explicitly_empty {
            access.push("space".to_owned());
        }
        Self {
            version: PROVENANCE_VERSION,
            origin: Origin::from_value(field("origin")),
            space: space.to_owned(),
            plugin: plugin_id(entry),
            agent,
            principal,
            session: text("session"),
            trace_id: entry.trace_id.clone(),
            observed_at: entry.timestamp.clone(),
            valid_from: instant("validFrom"),
            valid_until: instant("validUntil"),
            confidence,
            authority: host_owned
                .and_then(|host| host.get("authority"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            sources: list("sources"),
            generated: field("generated").cloned(),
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
            confirmation: host_owned
                .and_then(|host| host.get("confirmation"))
                .filter(|value| is_confirmation(value))
                .cloned(),
            // The chain the host's event stamp recorded from the principal it set, read through
            // its shape again; an entry with none has an empty one.
            delegation_chain: Some(
                metadata
                    .and_then(|metadata| metadata.extra.get(DELEGATION_KEY))
                    .and_then(|chain| {
                        serde_json::from_value::<Vec<crate::auth::ChainEntry>>(chain.clone()).ok()
                    })
                    .filter(|chain| chain.len() <= crate::auth::MAX_DELEGATION_CHAIN)
                    .unwrap_or_default(),
            ),
            erasure: host_owned
                .and_then(|host| host.get("erasure"))
                .filter(|value| is_erasure(value))
                .cloned(),
        }
    }
}

/// `{ erasers, count, request, plan }` (phase 5 section 8.4): one or two principal strings, a
/// count of at least 1, a request id or `null`, and a plan.
pub(crate) fn is_erasure(value: &Value) -> bool {
    value.as_object().is_some_and(|map| {
        map.len() == 4
            && map
                .get("erasers")
                .and_then(Value::as_array)
                .is_some_and(|erasers| {
                    (1..=2).contains(&erasers.len())
                        && erasers.iter().all(|eraser| {
                            eraser
                                .as_str()
                                .is_some_and(|text| parse_principal(text).is_ok())
                        })
                })
            && map
                .get("count")
                .and_then(Value::as_u64)
                .is_some_and(|count| count >= 1)
            && map.get("request").is_some_and(|request| {
                request.is_null()
                    || request
                        .as_str()
                        .is_some_and(umbel_store::memory::is_erase_request_id)
            })
            && map
                .get("plan")
                .and_then(Value::as_str)
                .is_some_and(umbel_store::memory::is_erase_plan)
    })
}

/// `{ by, at, priorAuthority, assurance }`, each a string but the assurance, the prior authority
/// of the closed set, and the assurance one memory records: `terminal`, `verified`, `embedder`,
/// or `declared` with its evidence (D237), never `local` (H3). A `declared` one names its person
/// by a principal string and its instant as `provenance-envelope.v5.json`'s ISO-8601 pattern. A
/// confirmation without its `assurance` is one event version 2 wrote, read as written.
fn is_confirmation(value: &Value) -> bool {
    value.as_object().is_some_and(|map| {
        let assurance = map.get("assurance").map(|assurance| {
            serde_json::from_value::<umbel_store::Assurance>(assurance.clone()).ok()
        });
        let assured = match &assurance {
            None => true,
            Some(None) => false,
            Some(Some(assurance)) => {
                assurance.is_valid()
                    && assurance.level != "local"
                    && (assurance.level != "declared"
                        || (map
                            .get("by")
                            .and_then(Value::as_str)
                            .is_some_and(|by| parse_principal(by).is_ok())
                            && map
                                .get("at")
                                .and_then(Value::as_str)
                                .is_some_and(is_confirmation_instant)))
            }
        };
        map.len() == 3 + usize::from(assurance.is_some())
            && assured
            && map.get("by").is_some_and(Value::is_string)
            && map.get("at").is_some_and(Value::is_string)
            && map
                .get("priorAuthority")
                .and_then(Value::as_str)
                .is_some_and(|prior| AUTHORITIES.contains(&prior))
    })
}

/// Whether `text` matches `provenance-envelope.v5.json`'s ISO-8601 `confirmation.at` pattern for
/// a declared confirmation.
pub(crate) fn is_confirmation_instant(text: &str) -> bool {
    text.as_bytes().get(10) == Some(&b'T')
        && !text.ends_with('z')
        && chrono::DateTime::parse_from_rfc3339(text).is_ok()
}

/// The plugin instance the gate stamped on the entry's result.
pub(crate) fn plugin_id(entry: &JournalEntry) -> Option<String> {
    entry
        .result
        .metadata
        .as_ref()?
        .extra
        .get(crate::middleware::PLUGIN_KEY)?
        .get("id")?
        .as_str()
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_fields_a_command_may_supply_survive_with_their_types() {
        let supplied = json!({
            "origin": "user-stated",
            "confidence": 0.5,
            "session": 7,
            "space": "second",
            "agent": {"kind": "agent"},
            "principal": "root",
            "traceId": "forged",
            "observedAt": "2000-01-01T00:00:00Z",
            "extra": true,
        });
        assert_eq!(
            supplied_fields(&supplied),
            Some(json!({"origin": "user-stated", "confidence": 0.5}))
        );
        assert_eq!(supplied_fields(&json!({"space": "second"})), None);
        assert_eq!(supplied_fields(&json!("text")), None);
    }

    #[test]
    fn supplied_fields_survive_only_in_their_documented_shape() {
        let hash = format!("sha256:{}", "ab".repeat(32));
        let good = json!({
            "sources": [{"resource": "/a", "title": "A"}],
            "generated": {"by": "human:ada", "at": "2026-10-30T09:00:00+00:00"},
            "contentHash": hash,
            "derivedFrom": [{"kind": "proposal", "id": "p-1", "contentHash": hash}],
            "access": ["space", "group:platform", "principal:human:ada"],
            "sensitivity": "restricted",
        });
        assert_eq!(supplied_fields(&good), Some(good.clone()));
        let bad = json!({
            "sources": [{"title": "no resource"}],
            "generated": {"by": "human:ada", "at": "yesterday"},
            "contentHash": "sha256:00",
            "derivedFrom": [{"kind": "proposal", "id": "p-1"}],
            "access": [],
            "sensitivity": "secret",
        });
        assert_eq!(supplied_fields(&bad), None);
        for access in [
            json!(["everyone"]),
            json!(["group:Bad"]),
            json!("space"),
            json!([1]),
        ] {
            assert_eq!(supplied_fields(&json!({ "access": access })), None);
        }
        let too_many: Vec<Value> = (0..65)
            .map(|n| json!({"resource": format!("/{n}")}))
            .collect();
        assert_eq!(supplied_fields(&json!({ "sources": too_many })), None);
    }

    #[test]
    fn a_command_supplies_no_authority_but_redactions_and_constraints() {
        // Authority is host-owned: a supplied one is dropped.
        assert_eq!(supplied_fields(&json!({ "authority": "person" })), None);
        let good = json!({
            "redactions": [{"kind": "aws-key", "count": 1}, {"kind": "pem", "count": 2}],
            "constraints": ["staging only", ""],
        });
        assert_eq!(supplied_fields(&good), Some(good.clone()));
        let bad = json!({
            "authority": "root",
            "redactions": [{"kind": "pem", "count": 1}, {"kind": "aws-key", "count": 1}],
            "constraints": ["x".repeat(201)],
            "confirmation": {"by": "human:ada", "at": "2026-11-02T10:15:00Z", "priorAuthority": "agent"},
        });
        assert_eq!(supplied_fields(&bad), None);
        for redactions in [
            json!([{"kind": "pem", "count": 0}]),
            json!([{"kind": "pem"}]),
            json!([{"kind": "pem", "count": 1, "text": "secret"}]),
            json!([{"kind": "pem", "count": 1}, {"kind": "pem", "count": 1}]),
        ] {
            assert_eq!(supplied_fields(&json!({ "redactions": redactions })), None);
        }
        let too_many: Vec<Value> = (0..17).map(|n| json!(format!("c{n}"))).collect();
        assert_eq!(supplied_fields(&json!({ "constraints": too_many })), None);
    }

    #[test]
    fn the_effective_principal_is_the_person_behind_the_call_when_there_is_one() {
        let actor = |kind, id: Option<&str>, on_behalf_of: Option<&str>| Actor {
            kind,
            id: id.map(str::to_owned),
            label: None,
            on_behalf_of: on_behalf_of.map(str::to_owned),
        };
        let effective = |a: &Actor| effective_principal(a);
        assert_eq!(
            effective(&actor(ActorKind::Human, Some("local"), None)).as_deref(),
            Some("human:local")
        );
        assert_eq!(
            effective(&actor(ActorKind::Agent, Some("local"), Some("ada"))).as_deref(),
            Some("human:ada")
        );
        assert_eq!(
            effective(&actor(ActorKind::Agent, Some("loopback"), None)).as_deref(),
            Some("agent:loopback")
        );
        assert_eq!(
            effective(&actor(ActorKind::Service, Some("s"), None)).as_deref(),
            Some("service:s")
        );
        assert_eq!(
            effective(&actor(ActorKind::Script, Some("j"), None)).as_deref(),
            Some("script:j")
        );
        // An id may hold colons; no id, a test actor and a control character are none.
        assert_eq!(
            effective(&actor(ActorKind::Agent, Some("a:b"), None)).as_deref(),
            Some("agent:a:b")
        );
        assert_eq!(effective(&actor(ActorKind::Agent, None, None)), None);
        assert_eq!(effective(&actor(ActorKind::Test, Some("t"), None)), None);
        assert_eq!(
            effective(&actor(ActorKind::Human, Some("a\nb"), None)),
            None
        );
        assert_eq!(
            effective(&actor(ActorKind::Test, Some("t"), Some("ada"))).as_deref(),
            Some("human:ada")
        );
    }

    fn entry_with(provenance: Value, host: Option<Value>, extra: &[(&str, Value)]) -> JournalEntry {
        let mut result = afd::success(json!({}));
        let mut meta = afd::ResultMetadata::default();
        meta.extra.insert(PROVENANCE_KEY.to_owned(), provenance);
        if let Some(host) = host {
            meta.extra.insert(AUTHORITY_KEY.to_owned(), host);
        }
        for (key, value) in extra {
            meta.extra.insert((*key).to_owned(), value.clone());
        }
        result.metadata = Some(meta);
        JournalEntry {
            seq: 1,
            timestamp: "2026-12-03T08:00:00.000Z".to_owned(),
            trace_id: Some("tr-1".to_owned()),
            idempotency_key: None,
            command: "memory-confirm".to_owned(),
            input: json!({}),
            actor: Some(Actor::new(ActorKind::Human).with_id("work/ada")),
            context_digest: afd::JournalContextDigest {
                hash: "sha256:00".to_owned(),
                interface: None,
            },
            context: None,
            context_omitted: None,
            output_budget: None,
            result,
            duration_ms: 1.0,
            tape: None,
        }
    }

    #[test]
    fn every_well_formed_confirmation_is_kept_and_local_or_malformed_is_dropped() {
        let confirmed = |confirmation: Value, erasure: Option<Value>| {
            let mut authority = serde_json::Map::new();
            authority.insert("authority".to_owned(), json!("person"));
            authority.insert("confirmation".to_owned(), confirmation);
            if let Some(erasure) = erasure {
                authority.insert("erasure".to_owned(), erasure);
            }
            let provenance =
                json!({ "origin": "user-stated", "access": ["space"], "sensitivity": "internal" });
            Envelope::from_entry(
                &entry_with(provenance, Some(Value::Object(authority)), &[]),
                "main",
            )
        };
        let declared = json!({
            "by": "human:work/ada",
            "at": "2026-12-03T08:00:00.000Z",
            "priorAuthority": "agent",
            "assurance": {
                "level": "declared",
                "method": "person-page",
                "namespace": "work",
                "authTime": "2026-12-03T07:59:00.000Z",
                "acr": "c1",
                "evidence": {
                    "rule": "entra-passkey",
                    "acrClaim": "acrs",
                    "amr": ["fido", "mfa"]
                }
            }
        });
        // A declared confirmation with its evidence is kept (D237), in the one version.
        let env = confirmed(declared.clone(), None);
        assert_eq!(env.version, PROVENANCE_VERSION);
        assert_eq!(env.confirmation, Some(declared.clone()));
        // Declared without evidence is dropped.
        let mut bare = declared.clone();
        bare["assurance"]
            .as_object_mut()
            .unwrap()
            .remove("evidence");
        assert_eq!(confirmed(bare, None).confirmation, None);
        // Local is never carried in an event (H3).
        let local = json!({
            "by": "human:ada",
            "at": "2026-12-03T08:00:00.000Z",
            "priorAuthority": "agent",
            "assurance": { "level": "local", "method": "local-page" }
        });
        assert_eq!(confirmed(local, None).confirmation, None);
        // Verified is kept, and so is a confirmation written before assurance was recorded.
        let verified = json!({
            "by": "human:work/ada",
            "at": "2026-12-03T08:00:00.000Z",
            "priorAuthority": "agent",
            "assurance": {
                "level": "verified",
                "method": "person-page",
                "namespace": "work",
                "authTime": "2026-12-03T07:59:00.000Z",
                "acr": "phr"
            }
        });
        assert_eq!(
            confirmed(verified.clone(), None).confirmation,
            Some(verified)
        );
        let unassured = json!({
            "by": "human:ada",
            "at": "2026-11-02T10:15:00Z",
            "priorAuthority": "agent"
        });
        assert_eq!(
            confirmed(unassured.clone(), None).confirmation,
            Some(unassured)
        );
        // Declared with empty or invalid `by` or `at` is dropped.
        for (field, bad) in [
            ("by", ""),
            ("by", "not-a-principal"),
            ("at", ""),
            ("at", "yesterday"),
        ] {
            let mut malformed = declared.clone();
            malformed[field] = json!(bad);
            assert_eq!(
                confirmed(malformed, None).confirmation,
                None,
                "{field}={bad}"
            );
        }
        // An erasure notice is carried beside a confirmation: version 5 holds both.
        let erasure = json!({
            "erasers": ["human:work/ada"],
            "count": 1,
            "request": null,
            "plan": format!("sha256:{}", "a".repeat(64))
        });
        let with_erasure = confirmed(declared.clone(), Some(erasure.clone()));
        assert_eq!(with_erasure.confirmation, Some(declared));
        assert_eq!(with_erasure.erasure, Some(erasure));
    }

    #[test]
    fn a_migrated_line_keeps_its_bare_principal_open_authority_and_empty_access() {
        // What the migrator writes for a version 0 line: the bare principal version 0 read, under
        // the host-only key, and an open authority under the host-owned key.
        let entry = entry_with(
            json!({ "origin": "user-stated" }),
            Some(json!({ "authority": "handbook" })),
            &[(BARE_PRINCIPAL_KEY, json!("local"))],
        );
        let env = Envelope::from_entry(&entry, "main");
        assert_eq!(env.principal.as_deref(), Some("local"));
        assert_eq!(env.authority.as_deref(), Some("handbook"));
        assert_eq!(env.access, vec!["space".to_owned()]);
        // A version 0 line with no principal at all keeps none.
        let entry = entry_with(
            json!({ "origin": "user-stated" }),
            None,
            &[(BARE_PRINCIPAL_KEY, Value::Null)],
        );
        assert_eq!(Envelope::from_entry(&entry, "main").principal, None);
        // D233's version 3 plugin event with no writer: an explicitly empty access, read by no
        // caller; an absent access is the space's.
        let entry = entry_with(json!({ "origin": "user-stated", "access": [] }), None, &[]);
        assert!(Envelope::from_entry(&entry, "main").access.is_empty());
        let entry = entry_with(json!({ "origin": "user-stated" }), None, &[]);
        assert_eq!(
            Envelope::from_entry(&entry, "main").access,
            vec!["space".to_owned()]
        );
        // Every other line takes its actor's effective principal.
        assert_eq!(
            Envelope::from_entry(&entry, "main").principal.as_deref(),
            Some("human:work/ada")
        );
    }
}
