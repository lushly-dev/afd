//! The provenance envelope, versions 0, 1 and 2 (`schemas/provenance-envelope.v0.json`,
//! `schemas/provenance-envelope.v1.json`, `schemas/provenance-envelope.v2.json`).
//!
//! Every event carries one. The command supplies `origin`, `session`, `validFrom`, `validUntil`,
//! `confidence`, `authority` and, from version 1, `sources`, `generated`, `contentHash`,
//! `derivedFrom`, `access` and `sensitivity`, and from version 2 `redactions` and `constraints`,
//! in `result.metadata["dev.umbel/provenance"]`; the host fills the rest from the journal entry:
//! `space`, `plugin`, `agent`, `principal`, `traceId` and `observedAt`. A value that is not of
//! the documented shape reads as absent; the store writes of phase 2 refuse what the envelope
//! must hold (`STORE_PROVENANCE_REQUIRED`).
//!
//! Version 2 (phase 3 specification section 2.1, amendment 12 of step 4) makes `authority` and
//! `confirmation` **host-owned**: a command supplies neither, and an event of version 2 reads them
//! only from [`AUTHORITY_KEY`], which the plugin gate sets from what the host itself did (the
//! authority it assigned to a memory write, the confirmation it performed), else `null`. An entry
//! is read in the version it was journaled in, so a version 1 entry keeps its open `authority`.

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
/// `result.metadata` key: the writing principal's `delegationChain` (envelope version 3, phase 5
/// section 2.4), set only by the host's event stamp from the principal it set, on a result the
/// event log projects.
pub(crate) const DELEGATION_KEY: &str = "dev.umbel/delegation";

/// The most `sources` or `derivedFrom` entries an envelope holds.
const MAX_LISTED: usize = 64;
/// The most `redactions` entries (version 2).
const MAX_REDACTIONS: usize = 32;
/// The most `constraints` (version 2).
const MAX_CONSTRAINTS: usize = 16;
/// The longest constraint, in characters.
const MAX_CONSTRAINT_CHARS: usize = 200;

/// The closed set of `authority` in envelope version 2 (D71).
pub const AUTHORITIES: &[&str] = &[
    "person",
    "agent",
    "tool",
    "transcript",
    "import",
    "document",
    "external",
];

/// The fields a command may supply in `dev.umbel/provenance`, each with its documented shape. The
/// host fills every other field of the envelope (`space`, `plugin`, `agent`, `principal`,
/// `traceId`, `observedAt`) from the journal entry.
const SUPPLIED_FIELDS_V1: &[(&str, FieldType)] = &[
    ("origin", FieldType::Text),
    ("session", FieldType::Text),
    ("validFrom", FieldType::Text),
    ("validUntil", FieldType::Text),
    ("confidence", FieldType::Number),
    ("authority", FieldType::Text),
    ("sources", FieldType::Sources),
    ("generated", FieldType::Generated),
    ("contentHash", FieldType::Hash),
    ("derivedFrom", FieldType::DerivedFrom),
    ("access", FieldType::Access),
    ("sensitivity", FieldType::Sensitivity),
];

/// Version 2's: no `authority` (host-owned), and `redactions` and `constraints`.
const SUPPLIED_FIELDS_V2: &[(&str, FieldType)] = &[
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

/// How sensitive a record is (envelope version 1).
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
    fn parse(text: &str) -> Option<Self> {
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

/// What a plugin supplied under [`PROVENANCE_KEY`], reduced to the fields a command may supply in
/// the envelope version this host writes, each of its documented type: everything else is
/// removed, so a plugin, sandboxed or not, cannot supply the host-filled fields. `None` when
/// nothing is left, or the value is not an object.
pub fn supplied_fields(value: &Value) -> Option<Value> {
    supplied_fields_of(value, PROVENANCE_VERSION)
}

/// [`supplied_fields`] by the rules of envelope `version`: a journal entry is read in its own.
fn supplied_fields_of(value: &Value, version: u32) -> Option<Value> {
    let map = value.as_object()?;
    let fields = if version >= 2 {
        SUPPLIED_FIELDS_V2
    } else {
        SUPPLIED_FIELDS_V1
    };
    let kept: Map<String, Value> = fields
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
    fn from_value(value: Option<&Value>) -> Self {
        match value.and_then(Value::as_str) {
            Some("user-stated") => Self::UserStated,
            Some("agent-inferred") => Self::AgentInferred,
            Some("document-derived") => Self::DocumentDerived,
            _ => Self::Unspecified,
        }
    }
}

/// The provenance envelope, version 0 to 3. Every field of its version is present on the wire;
/// absent ones are `null`. Version 0 has no `plugin`, `sources`, `generated`, `contentHash`,
/// `derivedFrom`, `access` or `sensitivity`, versions 0 and 1 have no `redactions`,
/// `constraints` or `confirmation`, and versions 0 to 2 no `delegationChain` (phase 5 section
/// 2.4): those read as their empty values from an older line and are not written for one.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope {
    /// 0, 1 or [`PROVENANCE_VERSION`].
    pub version: u32,
    /// Where the record came from.
    pub origin: Origin,
    /// The record's space.
    pub space: String,
    /// Version 1: the plugin instance whose command produced the record; `null` for a host
    /// built-in.
    #[serde(default)]
    pub plugin: Option<String>,
    /// The actor when its kind is `agent`, `service` or `script`; otherwise `null`.
    pub agent: Option<Actor>,
    /// Version 1: the call's effective principal string, such as `human:local`. Version 0: the
    /// person, as a bare id.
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
    /// A string; version 2 closes the set to [`AUTHORITIES`].
    pub authority: Option<String>,
    /// Version 1: the OKF `sources` list as the command stated it.
    #[serde(default)]
    pub sources: Option<Vec<Value>>,
    /// Version 1: OKF's `{ by, at }`.
    #[serde(default)]
    pub generated: Option<Value>,
    /// Version 1: `sha256:<hex>` of the record's bytes.
    #[serde(default)]
    pub content_hash: Option<String>,
    /// Version 1: the records this one was derived from.
    #[serde(default)]
    pub derived_from: Option<Vec<Value>>,
    /// Version 1: the record's access set, never empty (empty in a version 0 envelope).
    #[serde(default)]
    pub access: Vec<String>,
    /// Version 1: how sensitive the record is.
    #[serde(default)]
    pub sensitivity: Option<Sensitivity>,
    /// Version 2: what hygiene masked, `[{ kind, count }]` sorted by kind. Never the text.
    #[serde(default)]
    pub redactions: Option<Vec<Value>>,
    /// Version 2: limits the source stated on use.
    #[serde(default)]
    pub constraints: Option<Vec<String>>,
    /// Version 2: `{ by, at, priorAuthority }`, filled only by the host, from a `memory-confirm`
    /// it performed; `null` everywhere else. Version 3 adds its `assurance`.
    #[serde(default)]
    pub confirmation: Option<Value>,
    /// Version 3: the writing principal's chain, outermost first; empty without a token or
    /// assertion, never `null`.
    #[serde(default)]
    pub delegation_chain: Option<Vec<crate::auth::ChainEntry>>,
    /// Version 3, on the event of a `memory-erase` only (phase 5 section 8.4, step 10): the
    /// erased principal's notice, `{ erasers, count, request, plan }`, filled only by the host
    /// from the erase it performed. Absent (not `null`) everywhere else, so every other envelope
    /// keeps its shape.
    #[serde(default)]
    pub erasure: Option<Value>,
}

impl Serialize for Envelope {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let v1 = self.version >= 1;
        let v2 = self.version >= 2;
        let v3 = self.version >= 3;
        let erasure = self.erasure.as_ref().filter(|_| v3);
        let mut map = serializer.serialize_map(Some(match (v1, v2) {
            (_, true) if v3 => 23 + usize::from(erasure.is_some()),
            (_, true) => 22,
            (true, false) => 19,
            _ => 12,
        }))?;
        map.serialize_entry("version", &self.version)?;
        map.serialize_entry("origin", &self.origin)?;
        map.serialize_entry("space", &self.space)?;
        if v1 {
            map.serialize_entry("plugin", &self.plugin)?;
        }
        map.serialize_entry("agent", &self.agent)?;
        map.serialize_entry("principal", &self.principal)?;
        map.serialize_entry("session", &self.session)?;
        map.serialize_entry("traceId", &self.trace_id)?;
        map.serialize_entry("observedAt", &self.observed_at)?;
        map.serialize_entry("validFrom", &self.valid_from)?;
        map.serialize_entry("validUntil", &self.valid_until)?;
        map.serialize_entry("confidence", &self.confidence)?;
        map.serialize_entry("authority", &self.authority)?;
        if v1 {
            map.serialize_entry("sources", &self.sources)?;
            map.serialize_entry("generated", &self.generated)?;
            map.serialize_entry("contentHash", &self.content_hash)?;
            map.serialize_entry("derivedFrom", &self.derived_from)?;
            map.serialize_entry("access", &self.access)?;
            map.serialize_entry("sensitivity", &self.sensitivity)?;
        }
        if v2 {
            map.serialize_entry("redactions", &self.redactions)?;
            map.serialize_entry("constraints", &self.constraints)?;
            map.serialize_entry("confirmation", &self.confirmation)?;
        }
        if v3 {
            let none: Vec<crate::auth::ChainEntry> = Vec::new();
            map.serialize_entry(
                "delegationChain",
                self.delegation_chain.as_ref().unwrap_or(&none),
            )?;
            if let Some(erasure) = erasure {
                map.serialize_entry("erasure", erasure)?;
            }
        }
        map.end()
    }
}

impl Envelope {
    /// The envelope of the journal entry `entry`, a mutation in `space`, in `version` (0 to 3, or
    /// 4 only for a `declared` memory confirmation under D237; a newer one is written as the
    /// newest this host knows).
    pub fn from_entry(entry: &JournalEntry, space: &str, version: u32) -> Self {
        let requested_version = version;
        let version = version.min(PROVENANCE_VERSION);
        let metadata = entry.result.metadata.as_ref();
        // The gate has already reduced what a plugin supplied, but the journal is a file: read
        // each field through the same shape check again.
        let reduced = metadata
            .and_then(|metadata| metadata.extra.get(PROVENANCE_KEY))
            .and_then(|value| supplied_fields_of(value, version));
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
        let v1 = version >= 1;
        let v2 = version >= 2;
        let (agent, principal) = match &entry.actor {
            Some(actor) => (
                matches!(
                    actor.kind,
                    ActorKind::Agent | ActorKind::Service | ActorKind::Script
                )
                .then(|| actor.clone()),
                if v1 {
                    effective_principal(actor)
                } else {
                    actor.on_behalf_of.clone().or_else(|| {
                        if actor.kind == ActorKind::Human {
                            actor.id.clone()
                        } else {
                            None
                        }
                    })
                },
            ),
            None => (None, None),
        };
        // An access set is sorted and deduplicated. A command that supplied none (or an invalid
        // one) leaves the record readable by everyone who may read the space.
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
        // D237: a `declared` memory confirmation is carried at envelope version 4 (valid only in
        // event version 4+, and never beside an `erasure` notice which v4 forbids), while every
        // other envelope stays at version 3 (`PROVENANCE_VERSION`) and `local` stays excluded.
        let mut envelope = Self {
            version,
            origin: Origin::from_value(field("origin")),
            space: space.to_owned(),
            plugin: v1.then(|| plugin_id(entry)).flatten(),
            agent,
            principal,
            session: text("session"),
            trace_id: entry.trace_id.clone(),
            observed_at: entry.timestamp.clone(),
            valid_from: instant("validFrom"),
            valid_until: instant("validUntil"),
            confidence,
            authority: if v2 {
                host_owned
                    .and_then(|host| host.get("authority"))
                    .and_then(Value::as_str)
                    .filter(|authority| AUTHORITIES.contains(authority))
                    .map(str::to_owned)
            } else {
                text("authority")
            },
            sources: if v1 { list("sources") } else { None },
            generated: if v1 {
                field("generated").cloned()
            } else {
                None
            },
            content_hash: if v1 { text("contentHash") } else { None },
            derived_from: if v1 { list("derivedFrom") } else { None },
            access: if v1 { access } else { Vec::new() },
            sensitivity: v1.then(|| {
                text("sensitivity")
                    .and_then(|text| Sensitivity::parse(&text))
                    .unwrap_or_default()
            }),
            redactions: if v2 { list("redactions") } else { None },
            constraints: if v2 {
                list("constraints").map(|entries| {
                    entries
                        .into_iter()
                        .filter_map(|entry| entry.as_str().map(str::to_owned))
                        .collect()
                })
            } else {
                None
            },
            confirmation: if v2 {
                host_owned
                    .and_then(|host| host.get("confirmation"))
                    .filter(|value| is_confirmation(value, version))
                    .cloned()
            } else {
                None
            },
            // The chain the host's event stamp recorded from the principal it set, read through
            // its shape again; an entry with none (journaled before version 3) has an empty one.
            delegation_chain: (version >= 3).then(|| {
                metadata
                    .and_then(|metadata| metadata.extra.get(DELEGATION_KEY))
                    .and_then(|chain| {
                        serde_json::from_value::<Vec<crate::auth::ChainEntry>>(chain.clone()).ok()
                    })
                    .filter(|chain| chain.len() <= crate::auth::MAX_DELEGATION_CHAIN)
                    .unwrap_or_default()
            }),
            erasure: (version >= 3)
                .then(|| host_owned.and_then(|host| host.get("erasure")))
                .flatten()
                .filter(|value| is_erasure(value))
                .cloned(),
        };
        if requested_version >= umbel_store::DECLARED_ASSURANCE_ENVELOPE_VERSION
            && envelope.confirmation.is_none()
            && envelope.erasure.is_none()
            && let Some(confirmation) = host_owned
                .and_then(|host| host.get("confirmation"))
                .filter(|value| is_declared_confirmation(value))
                .cloned()
        {
            envelope.version = umbel_store::DECLARED_ASSURANCE_ENVELOPE_VERSION;
            envelope.confirmation = Some(confirmation);
        }
        envelope
    }
}

/// `{ erasers, count, request, plan }` (phase 5 section 8.4): one or two principal strings, a
/// count of at least 1, a request id or `null`, and a plan.
fn is_erasure(value: &Value) -> bool {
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

/// `{ by, at, priorAuthority }`, each a string, the prior authority of the closed set; in
/// version 3 also a valid `assurance` (phase 5 sections 2.4 and 7.1). A `local` assurance is
/// never carried in an event (the memory store refuses it, H3); a `declared` confirmation is
/// admitted at envelope version 4 through [`is_declared_confirmation`] (D237).
fn is_confirmation(value: &Value, version: u32) -> bool {
    let assured = |map: &serde_json::Map<String, Value>| {
        map.get("assurance")
            .and_then(|assurance| {
                serde_json::from_value::<umbel_store::Assurance>(assurance.clone()).ok()
            })
            .is_some_and(|assurance| assurance.is_valid(version))
    };
    value.as_object().is_some_and(|map| {
        let fields = if version >= 3 { 4 } else { 3 };
        map.len() == fields
            && (version < 3 || assured(map))
            && map.get("by").is_some_and(Value::is_string)
            && map.get("at").is_some_and(Value::is_string)
            && map
                .get("priorAuthority")
                .and_then(Value::as_str)
                .is_some_and(|prior| AUTHORITIES.contains(&prior))
    })
}

/// Whether `text` matches `provenance-envelope.v4.json`'s ISO-8601 `confirmation.at` pattern.
fn is_confirmation_instant(text: &str) -> bool {
    text.as_bytes().get(10) == Some(&b'T')
        && !text.ends_with('z')
        && chrono::DateTime::parse_from_rfc3339(text).is_ok()
}

/// A version 4 confirmation whose assurance is `declared` with valid evidence (D237). Never
/// admits `local`.
fn is_declared_confirmation(value: &Value) -> bool {
    let assured = |map: &serde_json::Map<String, Value>| {
        map.get("assurance")
            .and_then(|assurance| {
                serde_json::from_value::<umbel_store::Assurance>(assurance.clone()).ok()
            })
            .is_some_and(|assurance| {
                assurance.level == "declared"
                    && assurance.is_valid(umbel_store::DECLARED_ASSURANCE_ENVELOPE_VERSION)
            })
    };
    value.as_object().is_some_and(|map| {
        map.len() == 4
            && assured(map)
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

/// The plugin instance the gate stamped on the entry's result.
fn plugin_id(entry: &JournalEntry) -> Option<String> {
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
    fn version_1_fields_survive_only_in_their_documented_shape() {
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
    fn version_2_takes_no_authority_and_admits_redactions_and_constraints() {
        // Authority is host-owned in version 2: a supplied one is dropped.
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
        // Read by version 1's rules, an open authority survives and the new fields do not.
        let v1 = supplied_fields_of(&json!({"authority": "anything", "constraints": []}), 1);
        assert_eq!(v1, Some(json!({"authority": "anything"})));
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

    #[test]
    fn a_declared_confirmation_is_kept_in_event_v4_at_envelope_v4_while_local_is_dropped() {
        let entry_with = |confirmation: Value, erasure: Option<Value>| {
            let mut authority = serde_json::Map::new();
            authority.insert("authority".to_owned(), json!("person"));
            authority.insert("confirmation".to_owned(), confirmation);
            if let Some(erasure) = erasure {
                authority.insert("erasure".to_owned(), erasure);
            }
            let mut result = afd::success(json!({}));
            let mut meta = afd::ResultMetadata::default();
            meta.extra.insert(
                PROVENANCE_KEY.to_owned(),
                json!({ "origin": "user-stated", "access": ["space"], "sensitivity": "internal" }),
            );
            meta.extra
                .insert(AUTHORITY_KEY.to_owned(), Value::Object(authority));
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
        // Event version 4 keeps a valid declared confirmation at envelope version 4 (D237).
        let env = Envelope::from_entry(&entry_with(declared.clone(), None), "main", 4);
        assert_eq!(env.version, 4);
        assert_eq!(env.confirmation, Some(declared.clone()));
        // Event version 3 stays at envelope version 3 and drops it.
        let v3 = Envelope::from_entry(&entry_with(declared.clone(), None), "main", 3);
        assert_eq!(v3.version, 3);
        assert_eq!(v3.confirmation, None);
        // Declared without evidence is dropped.
        let mut bare = declared.clone();
        bare["assurance"]
            .as_object_mut()
            .unwrap()
            .remove("evidence");
        let dropped_bare = Envelope::from_entry(&entry_with(bare, None), "main", 4);
        assert_eq!(dropped_bare.version, 3);
        assert_eq!(dropped_bare.confirmation, None);
        // Local is never carried in an event (H3).
        let local = json!({
            "by": "human:ada",
            "at": "2026-12-03T08:00:00.000Z",
            "priorAuthority": "agent",
            "assurance": { "level": "local", "method": "local-page" }
        });
        let dropped_local = Envelope::from_entry(&entry_with(local, None), "main", 4);
        assert_eq!(dropped_local.version, 3);
        assert_eq!(dropped_local.confirmation, None);
        // Verified stays at envelope version 3.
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
        let kept_verified = Envelope::from_entry(&entry_with(verified.clone(), None), "main", 4);
        assert_eq!(kept_verified.version, 3);
        assert_eq!(kept_verified.confirmation, Some(verified));
        // Declared with empty/invalid `by` or `at` is dropped rather than emitted as a
        // schema-invalid v4 event.
        for (field, bad) in [
            ("by", ""),
            ("by", "not-a-principal"),
            ("at", ""),
            ("at", "yesterday"),
        ] {
            let mut malformed = declared.clone();
            malformed[field] = json!(bad);
            let dropped = Envelope::from_entry(&entry_with(malformed, None), "main", 4);
            assert_eq!(dropped.version, 3, "{field}={bad}");
            assert_eq!(dropped.confirmation, None, "{field}={bad}");
        }
        // Declared beside an erasure notice is dropped so v4 never carries `erasure`.
        let erasure = json!({
            "erasers": ["human:work/ada"],
            "count": 1,
            "request": null,
            "plan": format!("sha256:{}", "a".repeat(64))
        });
        let with_erasure = Envelope::from_entry(&entry_with(declared, Some(erasure)), "main", 4);
        assert_eq!(with_erasure.version, 3);
        assert_eq!(with_erasure.confirmation, None);
    }
}
