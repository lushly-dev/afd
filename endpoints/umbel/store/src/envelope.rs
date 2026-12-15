//! The provenance envelope, version 5 (`schemas/provenance-envelope.v5.json`; the phase 7
//! specification, section 1; D259), as the store sees it: the one version this crate reads and
//! writes. Versions 1 to 4 (phase 2 section 2.1, phase 3 section 2.1, phase 5 section 2.4, the
//! Ideas host-review specification section 6.4) collapsed into it, and `umbel workspace migrate`
//! moves a stored row of any of them to it.
//!
//! Version 5 holds every field the older versions held (`redactions`, `constraints` and
//! `confirmation` from version 2, `delegationChain` from version 3, the `local` and `declared`
//! assurances from version 4), each present on the wire. It reads every value an older version
//! wrote as it was written (owner, 2026-12-09): an open `authority` (version 1), a
//! `confirmation` without an `assurance` (version 2). The stricter rules of the newest versions
//! apply to what is written from now on and are checked at write time ([`Envelope::check`]): a
//! closed `authority`, and a confirmation's valid `assurance`.
use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};

use crate::access::AccessSet;
use crate::error::{Result, StoreError};

/// The one envelope version this crate reads and writes, version 5 (D259): documents, records
/// and memory alike. Versions 1 to 4 are retired; `umbel workspace migrate` moves them.
pub const ENVELOPE_VERSION: u32 = 5;
/// The most `amr` methods [`Evidence`] records: the first sixteen of the ID token's.
pub const MAX_EVIDENCE_AMR: usize = 16;
/// The longest `amr` method [`Evidence`] records.
pub const MAX_EVIDENCE_AMR_CHARS: usize = 32;
/// The longest `delegationChain` (phase 5 section 2.1).
pub const MAX_DELEGATION_CHAIN: usize = 8;

/// Most `sources` and `derivedFrom` entries an envelope may list.
pub const MAX_ENVELOPE_LIST: usize = 64;
/// Most `redactions` entries a version 2 envelope may list.
pub const MAX_REDACTIONS: usize = 32;
/// Most `constraints` a version 2 envelope may list.
pub const MAX_CONSTRAINTS: usize = 16;
/// The longest constraint, in characters.
pub const MAX_CONSTRAINT_CHARS: usize = 200;

/// What the host can vouch for about a record's source (envelope version 2, D71). Version 1
/// left `authority` open, so [`Envelope::authority`] stays a string and this is its closed set.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Authority {
    /// A person at a terminal, or an embedder's person (phase 3 section 3.3). Not an
    /// attestation.
    Person,
    /// An agent.
    Agent,
    /// A tool or script acting for a person who was not asked.
    Tool,
    /// A captured transcript.
    Transcript,
    /// An import.
    Import,
    /// A document.
    Document,
    /// Something outside the deployment.
    External,
}

impl Authority {
    /// The authority's tier, lower first: `person`, `tool`, `agent`, `import`, `transcript` (the
    /// order phase 3 section 9.3 places memory in), then `document` and `external`, which a
    /// person never pushes. Recall breaks a tie of scores by it (phase 5 section 9.2).
    #[must_use]
    pub fn tier(self) -> u8 {
        match self {
            Self::Person => 0,
            Self::Tool => 1,
            Self::Agent => 2,
            Self::Import => 3,
            Self::Transcript => 4,
            Self::Document => 5,
            Self::External => 6,
        }
    }

    /// Every authority, in the order the specification lists them.
    pub const ALL: [Self; 7] = [
        Self::Person,
        Self::Agent,
        Self::Tool,
        Self::Transcript,
        Self::Import,
        Self::Document,
        Self::External,
    ];

    /// The wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Person => "person",
            Self::Agent => "agent",
            Self::Tool => "tool",
            Self::Transcript => "transcript",
            Self::Import => "import",
            Self::Document => "document",
            Self::External => "external",
        }
    }

    /// The authority spelled `text`, or `None`.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|a| a.as_str() == text)
    }
}

/// One `redactions` entry: what hygiene masked, by kind, and how often. Never the text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Redaction {
    /// The secret kind, such as `private-key`.
    pub kind: String,
    /// How many were masked; at least 1.
    pub count: u64,
}

/// `confirmation`: a person vouching for a memory (`memory-confirm`). Filled only by the host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Confirmation {
    /// The principal string of the person who confirmed.
    pub by: String,
    /// When, RFC 3339.
    pub at: String,
    /// The authority the record had before.
    pub prior_authority: Authority,
    /// How the person was proven (phase 5 sections 2.4 and 7.1). A confirmation written from now
    /// on carries one ([`Envelope::check`]); one written by envelope version 2, before assurance
    /// was recorded, has none and is read as written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assurance: Option<Assurance>,
}

/// How a declared assurance rule proved a person (the auth profiles specification, 6.3; D187):
/// the rule's name, the claim its class was read from, and the ID token's `amr`. Only a
/// `declared` assurance carries it: the standard rule's level, `verified`, names its rule, so a
/// login it proves records no evidence and its records stay byte-identical.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Evidence {
    /// The declared rule's name, `^[a-z][a-z0-9-]{0,31}$`, never `standard`.
    pub rule: String,
    /// `acr` or `acrs`.
    pub acr_claim: String,
    /// The ID token's `amr`: its first sixteen strings of 1 to 32 characters in `%x21-7E`, in
    /// token order; at least one.
    pub amr: Vec<String>,
}

impl Evidence {
    /// Whether each field is well formed. The rule is never `standard`, whose logins record no
    /// evidence (the strictest reading of 6.3, which lists `standard` among a rule's names).
    #[must_use]
    pub fn is_valid(&self) -> bool {
        let mut name = self.rule.bytes();
        let rule = self.rule.len() <= 32
            && name.next().is_some_and(|b| b.is_ascii_lowercase())
            && name.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && self.rule != "standard";
        let amr = (1..=MAX_EVIDENCE_AMR).contains(&self.amr.len())
            && self.amr.iter().all(|method| {
                (1..=MAX_EVIDENCE_AMR_CHARS).contains(&method.len())
                    && method.bytes().all(|b| b.is_ascii_graphic())
            });
        rule && matches!(self.acr_claim.as_str(), "acr" | "acrs") && amr
    }
}

/// How a person was proven for one decision (phase 5 sections 2.4 and 7.1, owner decision 6):
/// `terminal` (the CLI's check, `cli-terminal`) records its level and method alone; `verified`
/// (the person page, `person-page`) also the namespace, the login's `authTime` and its `acr`;
/// `embedder` (`library`, step 10) is the embedding application's own word for its person;
/// `local` (the local person page, `local-page`, the Ideas host-review
/// specification section 6.4) its level and method alone, and `declared` (the person page, a
/// login a deployer's declared rule proved; the auth profiles specification, 6.3) what
/// `verified` records and its [`Evidence`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Assurance {
    /// `terminal`, `verified`, `embedder`, `local` or `declared`.
    pub level: String,
    /// `cli-terminal`, `person-page`, `library` or `local-page`.
    pub method: String,
    /// The identity namespace, for `verified`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    /// The login's `auth_time`, ISO 8601 UTC, for `verified`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_time: Option<String>,
    /// The login's `acr`, for `verified` and `declared`; for `declared`, the matched value of
    /// the rule's claim.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acr: Option<String>,
    /// How a declared rule proved the person, for `declared` only (the auth profiles
    /// specification, 6.3). Absent reads as none; a member present must be an object, so an
    /// explicit `null` is refused, as the closed schema refuses it.
    #[serde(
        default,
        deserialize_with = "present_evidence",
        skip_serializing_if = "Option::is_none"
    )]
    pub evidence: Option<Evidence>,
}

/// `evidence` when the member is present: never `null`.
fn present_evidence<'de, D>(deserializer: D) -> Result<Option<Evidence>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Evidence::deserialize(deserializer).map(Some)
}

/// Whether `text` is an identity namespace, `^[a-z][a-z0-9-]{0,31}$`, as the version 4 schema's
/// `declaredAssurance` holds it.
fn is_namespace(text: &str) -> bool {
    let mut bytes = text.bytes();
    text.len() <= 32
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Whether `text` is an ISO 8601 UTC timestamp as the version 4 schema's `declaredAssurance`
/// holds `authTime`: `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$`.
fn is_utc_timestamp(text: &str) -> bool {
    let bytes = text.as_bytes();
    let shape = b"dddd-dd-ddTdd:dd:dd";
    if bytes.len() < shape.len() + 1 || bytes.last() != Some(&b'Z') {
        return false;
    }
    let head = bytes[..shape.len()]
        .iter()
        .zip(shape)
        .all(|(b, s)| match s {
            b'd' => b.is_ascii_digit(),
            _ => b == s,
        });
    let fraction = &bytes[shape.len()..bytes.len() - 1];
    head && match fraction.split_first() {
        None => true,
        Some((b'.', digits)) => !digits.is_empty() && digits.iter().all(u8::is_ascii_digit),
        Some(_) => false,
    }
}

impl Assurance {
    /// The CLI's terminal check.
    #[must_use]
    pub fn terminal() -> Self {
        Self {
            level: "terminal".to_owned(),
            method: "cli-terminal".to_owned(),
            namespace: None,
            auth_time: None,
            acr: None,
            evidence: None,
        }
    }

    /// An embedding application's person through the library (phase 5 step 10): its word, which
    /// Umbel did not check.
    #[must_use]
    pub fn embedder() -> Self {
        Self {
            level: "embedder".to_owned(),
            method: "library".to_owned(),
            namespace: None,
            auth_time: None,
            acr: None,
            evidence: None,
        }
    }

    /// A decision on the person page.
    #[must_use]
    pub fn verified(namespace: &str, auth_time: &str, acr: &str) -> Self {
        Self {
            level: "verified".to_owned(),
            method: "person-page".to_owned(),
            namespace: Some(namespace.to_owned()),
            auth_time: Some(auth_time.to_owned()),
            acr: Some(acr.to_owned()),
            evidence: None,
        }
    }

    /// A decision on the person page after a login a declared rule proved (the auth profiles
    /// specification, 6.3): what [`Assurance::verified`] records and how the rule proved it.
    #[must_use]
    pub fn declared(namespace: &str, auth_time: &str, acr: &str, evidence: Evidence) -> Self {
        Self {
            level: "declared".to_owned(),
            evidence: Some(evidence),
            ..Self::verified(namespace, auth_time, acr)
        }
    }

    /// This assurance with `evidence`; only a `declared` one is valid with it.
    #[must_use]
    pub fn with_evidence(self, evidence: Evidence) -> Self {
        Self {
            evidence: Some(evidence),
            ..self
        }
    }

    /// A decision on the local person page, served on a loopback address with no login (the
    /// Ideas host-review specification, section 6.4). It shows that something on the machine
    /// posted the page's form, not that a person clicked.
    #[must_use]
    pub fn local() -> Self {
        Self {
            level: "local".to_owned(),
            method: "local-page".to_owned(),
            namespace: None,
            auth_time: None,
            acr: None,
            evidence: None,
        }
    }

    /// Whether it is one of the five shapes (`terminal`, `verified`, `embedder`, `local` and
    /// `declared`), each field well formed. Only `declared` carries evidence, and it always does.
    /// Whether a holder records a given level (memory never records `local`) is the holder's rule.
    #[must_use]
    pub fn is_valid(&self) -> bool {
        let text = |value: &Option<String>| {
            value.as_deref().is_some_and(|text| {
                (1..=255).contains(&text.chars().count())
                    && !text.chars().any(|c| c.is_control() || c.is_whitespace())
            })
        };
        if self.level != "declared" && self.evidence.is_some() {
            return false;
        }
        match (self.level.as_str(), self.method.as_str()) {
            ("terminal", "cli-terminal") | ("embedder", "library") => {
                self.namespace.is_none() && self.auth_time.is_none() && self.acr.is_none()
            }
            ("verified", "person-page") => {
                text(&self.namespace) && text(&self.auth_time) && text(&self.acr)
            }
            ("local", "local-page") => {
                self.namespace.is_none() && self.auth_time.is_none() && self.acr.is_none()
            }
            ("declared", "person-page") => {
                self.namespace.as_deref().is_some_and(is_namespace)
                    && self.auth_time.as_deref().is_some_and(is_utc_timestamp)
                    && text(&self.acr)
                    && self.evidence.as_ref().is_some_and(Evidence::is_valid)
            }
            _ => false,
        }
    }
}

/// One entry of `delegationChain`: a client or an RFC 8693 actor, `agent` or
/// `service`, with its namespaced id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChainLink {
    /// `agent` or `service`.
    pub kind: String,
    /// `<namespace>/<mapped id>`.
    pub id: String,
}

/// How a record came to be.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Origin {
    /// A person said it.
    UserStated,
    /// An agent inferred it.
    AgentInferred,
    /// It was read out of a document.
    DocumentDerived,
    /// Nobody said. The store refuses it (principle 7).
    Unspecified,
}

/// How sensitive a record is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sensitivity {
    /// Anyone.
    Public,
    /// The default.
    Internal,
    /// Limited.
    Confidential,
    /// Tightly limited.
    Restricted,
}

impl Sensitivity {
    /// Every sensitivity level, in declaration order.
    pub const ALL: [Self; 4] = [
        Self::Public,
        Self::Internal,
        Self::Confidential,
        Self::Restricted,
    ];

    /// The wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Internal => "internal",
            Self::Confidential => "confidential",
            Self::Restricted => "restricted",
        }
    }

    /// The sensitivity spelled `text`, or `None`.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|s| s.as_str() == text)
    }
}

/// AFD's actor kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActorKind {
    /// A person.
    Human,
    /// A model-driven agent.
    Agent,
    /// A service.
    Service,
    /// A script.
    Script,
    /// A test.
    Test,
}

/// AFD's `Actor`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Actor {
    /// The kind.
    pub kind: ActorKind,
    /// The actor's id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// A display label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The person acted for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_behalf_of: Option<String>,
}

/// An OKF `{ by, at }` pair.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ByAt {
    /// The actor.
    pub by: String,
    /// An ISO 8601 datetime with a UTC offset.
    pub at: String,
}

/// One OKF `sources` entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    /// Where the claim came from.
    pub resource: String,
    /// An id in that resource.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// A title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// An author.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// When the resource last changed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_modified: Option<String>,
}

/// A record this one was derived from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DerivedFrom {
    /// The record's kind.
    pub kind: String,
    /// Its id.
    pub id: String,
    /// Its content hash, `sha256:<hex>`.
    pub content_hash: String,
}

/// The provenance envelope, version 5. The reserved field `tenant` is refused when parsing, and
/// so is any other version: a row of a retired one is moved by `umbel workspace migrate`. Every
/// field is written, absent ones as `null` (`delegationChain` as `[]`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Envelope {
    /// [`ENVELOPE_VERSION`], the only one this crate reads.
    #[serde(deserialize_with = "current_version")]
    pub version: u32,
    /// How the record came to be.
    pub origin: Origin,
    /// The space.
    pub space: String,
    /// The plugin instance whose command produced the record; `null` for host built-ins.
    pub plugin: Option<String>,
    /// The actor, when an agent, service or script.
    pub agent: Option<Actor>,
    /// The effective principal string, such as `human:local`.
    pub principal: Option<String>,
    /// The session.
    pub session: Option<String>,
    /// The call's trace id.
    pub trace_id: Option<String>,
    /// When the call observed it (the command context's clock).
    pub observed_at: String,
    /// Validity start.
    pub valid_from: Option<String>,
    /// Validity end.
    pub valid_until: Option<String>,
    /// 0 to 1.
    pub confidence: Option<f64>,
    /// One of [`Authority`] or `None` when written from now on ([`Envelope::check`]); a row
    /// migrated from envelope version 1 keeps the open string it held. Documents and records keep
    /// `None`, meaning not applicable; the memory store refuses `None` (phase 3 step 2).
    pub authority: Option<String>,
    /// The OKF sources.
    pub sources: Option<Vec<Source>>,
    /// OKF `generated`.
    pub generated: Option<ByAt>,
    /// `sha256:<hex>` of the record's bytes.
    pub content_hash: Option<String>,
    /// The records this was derived from.
    pub derived_from: Option<Vec<DerivedFrom>>,
    /// The access set; empty means missing, which the store refuses.
    #[serde(default)]
    pub access: Vec<String>,
    /// The sensitivity; `None` means missing, which the store refuses.
    #[serde(default)]
    pub sensitivity: Option<Sensitivity>,
    /// What hygiene masked, sorted by kind, at most [`MAX_REDACTIONS`].
    #[serde(default)]
    pub redactions: Option<Vec<Redaction>>,
    /// Limits the source stated on use, at most [`MAX_CONSTRAINTS`] of at most
    /// [`MAX_CONSTRAINT_CHARS`] characters.
    #[serde(default)]
    pub constraints: Option<Vec<String>>,
    /// Filled only by the host, for `memory-confirm`.
    #[serde(default)]
    pub confirmation: Option<Confirmation>,
    /// The writing principal's delegation chain, outermost first, at most
    /// [`MAX_DELEGATION_CHAIN`]; empty without a token or assertion, and for a row migrated from
    /// a version before 3, which recorded none. Filled only by the host; written as `[]` when
    /// `None`.
    #[serde(default)]
    pub delegation_chain: Option<Vec<ChainLink>>,
}

/// `version`, which must be [`ENVELOPE_VERSION`]: a retired version is refused naming the
/// migrator, a newer one naming the upgrade.
/// A serde `deserialize_with` for an envelope's `version`: [`ENVELOPE_VERSION`] alone. An older
/// version is refused naming `umbel workspace migrate`, a newer one naming an upgrade. The host's
/// own envelope type reads its version through this too.
///
/// # Errors
///
/// Any version but [`ENVELOPE_VERSION`].
pub fn current_version<'de, D>(deserializer: D) -> std::result::Result<u32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let version = u32::deserialize(deserializer)?;
    match version {
        ENVELOPE_VERSION => Ok(version),
        older if older < ENVELOPE_VERSION => Err(serde::de::Error::custom(format!(
            "envelope version {older} is retired; this umbel reads version {ENVELOPE_VERSION}. Run `umbel workspace migrate backup=<dir>`"
        ))),
        newer => Err(serde::de::Error::custom(format!(
            "envelope version {newer} is newer than this umbel reads ({ENVELOPE_VERSION}); upgrade umbel"
        ))),
    }
}

impl Serialize for Envelope {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(23))?;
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
        let none: Vec<ChainLink> = Vec::new();
        map.serialize_entry(
            "delegationChain",
            self.delegation_chain.as_ref().unwrap_or(&none),
        )?;
        map.end()
    }
}

impl Envelope {
    /// Parse an envelope from JSON, refusing unknown and reserved fields.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] with the parser's message.
    pub fn from_value(value: serde_json::Value) -> Result<Self> {
        serde_json::from_value(value)
            .map_err(|e| StoreError::invalid(format!("provenance envelope: {e}")))
    }

    /// The envelope's checks for a store write in `space` (section 2.1): version 5, an origin
    /// that is not `unspecified`, a non-empty valid access set and a sensitivity, a matching
    /// space, a principal string and list sizes within bounds, an `authority` of the closed set,
    /// well-formed `redactions` and `constraints`, a `delegationChain` of at most 8 well-formed
    /// links, and a `confirmation` with a valid `assurance`. These are the rules of what is written
    /// from now on; a row migrated from an older version is read as it was written and may break
    /// the last two. Returns the normalised access set.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming the first rule broken.
    pub fn check(&self, space: &str) -> Result<AccessSet> {
        self.check_as(space, false)
    }

    /// [`check`](Self::check) for a row carried from another store as it was written, by an
    /// archive restore or a space move: every rule but the closed `authority`, which a row
    /// migrated from version 0 or 1 holds as that version wrote it (phase 7 section 1; owner
    /// answer 1 on #1931: the stricter rules apply to what the host writes from now on).
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming the first rule broken.
    pub fn check_carried(&self, space: &str) -> Result<AccessSet> {
        self.check_as(space, true)
    }

    fn check_as(&self, space: &str, carried: bool) -> Result<AccessSet> {
        let refuse = |rule: &str| Err(StoreError::invalid(format!("provenance envelope: {rule}")));
        if self.version != ENVELOPE_VERSION {
            return refuse("version must be 5");
        }
        self.check_written_fields(carried)?;
        if self.origin == Origin::Unspecified {
            return refuse("origin must not be `unspecified`");
        }
        if self.space != space {
            return refuse("space must be the store's space");
        }
        if self.sensitivity.is_none() {
            return refuse("sensitivity is required");
        }
        if self.access.is_empty() {
            return refuse("access is required and never empty");
        }
        if self.observed_at.is_empty() {
            return refuse("observedAt is required");
        }
        if self.confidence.is_some_and(|c| !(0.0..=1.0).contains(&c)) {
            return refuse("confidence must be between 0 and 1");
        }
        if self
            .sources
            .as_ref()
            .is_some_and(|s| s.len() > MAX_ENVELOPE_LIST)
            || self
                .derived_from
                .as_ref()
                .is_some_and(|s| s.len() > MAX_ENVELOPE_LIST)
        {
            return refuse("sources and derivedFrom hold at most 64 entries");
        }
        if let Some(hash) = &self.content_hash {
            crate::canonical::ContentHash::parse(hash)?;
        }
        for entry in self.derived_from.iter().flatten() {
            crate::canonical::ContentHash::parse(&entry.content_hash)?;
        }
        if let Some(principal) = &self.principal {
            let (kind, id) = principal.split_once(':').unwrap_or(("", ""));
            let valid = matches!(kind, "human" | "agent" | "service" | "script")
                && (1..=128).contains(&id.chars().count())
                && !id.chars().any(char::is_control);
            if !valid {
                return refuse("principal must be <kind>:<id>");
            }
        }
        AccessSet::new(self.access.iter().cloned())
    }

    /// The rules of the fields versions 2 to 4 added or closed, as a write from now on must keep
    /// them: `authority` of the closed set (unless `carried`), `redactions` sorted and bounded, `constraints`
    /// bounded, a `delegationChain` of at most 8 `agent` or `service` links with namespaced ids,
    /// and a `confirmation` with `by`, `at` and a valid `assurance`.
    fn check_written_fields(&self, carried: bool) -> Result<()> {
        let refuse = |rule: &str| Err(StoreError::invalid(format!("provenance envelope: {rule}")));
        if !carried
            && self
                .authority
                .as_deref()
                .is_some_and(|text| Authority::parse(text).is_none())
        {
            return refuse(
                "authority must be person, agent, tool, transcript, import, document or external",
            );
        }
        if let Some(redactions) = &self.redactions {
            if redactions.len() > MAX_REDACTIONS {
                return refuse("redactions hold at most 32 entries");
            }
            if redactions
                .iter()
                .any(|r| r.kind.is_empty() || r.kind.chars().any(char::is_control) || r.count == 0)
            {
                return refuse("each redaction needs a kind and a count of at least 1");
            }
            if redactions
                .windows(2)
                .any(|pair| pair[0].kind >= pair[1].kind)
            {
                return refuse("redactions must be sorted by kind, each kind once");
            }
        }
        if let Some(constraints) = &self.constraints
            && (constraints.len() > MAX_CONSTRAINTS
                || constraints
                    .iter()
                    .any(|c| c.chars().count() > MAX_CONSTRAINT_CHARS))
        {
            return refuse("constraints hold at most 16 entries of at most 200 characters");
        }
        if let Some(chain) = &self.delegation_chain {
            if chain.len() > MAX_DELEGATION_CHAIN {
                return refuse("delegationChain holds at most 8 entries");
            }
            let well_formed = chain.iter().all(|link| {
                matches!(link.kind.as_str(), "agent" | "service")
                    && link
                        .id
                        .split_once('/')
                        .is_some_and(|(ns, id)| !ns.is_empty() && !id.is_empty())
                    && link.id.chars().count() <= 128
                    && !link.id.chars().any(char::is_control)
            });
            if !well_formed {
                return refuse(
                    "each delegationChain entry is an agent or a service with a namespaced id",
                );
            }
        }
        if let Some(confirmation) = &self.confirmation {
            if confirmation.by.is_empty() || confirmation.at.is_empty() {
                return refuse("confirmation needs by and at");
            }
            if !confirmation
                .assurance
                .as_ref()
                .is_some_and(Assurance::is_valid)
            {
                return refuse(
                    "a confirmation needs a valid assurance: terminal, verified, embedder, local or declared",
                );
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn envelope() -> Envelope {
        Envelope::from_value(json!({
            "version": 5, "origin": "document-derived", "space": "main", "plugin": null,
            "agent": null, "principal": "human:local", "session": null, "traceId": "t",
            "observedAt": "2026-11-02T10:15:00.000Z", "validFrom": null, "validUntil": null,
            "confidence": null, "authority": null, "sources": null, "generated": null,
            "contentHash": null, "derivedFrom": null, "access": ["space"], "sensitivity": "internal",
            "redactions": null, "constraints": null, "confirmation": null, "delegationChain": []
        }))
        .unwrap()
    }

    #[test]
    fn a_complete_envelope_passes() {
        assert_eq!(envelope().check("main").unwrap().tokens(), ["space"]);
    }

    #[test]
    fn a_carried_row_keeps_an_open_authority_a_write_may_not() {
        let mut open = envelope();
        open.authority = Some("handbook".to_owned());
        assert!(
            open.check("main").is_err(),
            "the host writes a closed authority"
        );
        assert_eq!(open.check_carried("main").unwrap().tokens(), ["space"]);
        // Every other rule still holds for a carried row.
        open.access.clear();
        assert!(open.check_carried("main").is_err());
    }

    #[test]
    fn the_store_refuses_what_section_2_1_names() {
        let mut e = envelope();
        e.origin = Origin::Unspecified;
        assert!(e.check("main").is_err());
        let mut e = envelope();
        e.access.clear();
        assert!(e.check("main").is_err());
        let mut e = envelope();
        e.sensitivity = None;
        assert!(e.check("main").is_err());
        assert!(envelope().check("other").is_err());
    }

    #[test]
    fn reserved_fields_do_not_parse() {
        let mut value = serde_json::to_value(envelope()).unwrap();
        value["tenant"] = json!("x");
        assert!(Envelope::from_value(value).is_err());
    }

    /// Only version 5 parses: a retired version names the migrator, a newer one the upgrade.
    #[test]
    fn only_version_5_parses() {
        for (version, says) in [
            (1, "umbel workspace migrate"),
            (4, "umbel workspace migrate"),
            (6, "upgrade umbel"),
        ] {
            let mut value = serde_json::to_value(envelope()).unwrap();
            value["version"] = json!(version);
            let error = Envelope::from_value(value).unwrap_err().to_string();
            assert!(error.contains(says), "{version}: {error}");
        }
        let mut e = envelope();
        e.version = 4;
        assert!(e.check("main").is_err());
    }

    fn confirmed(assurance: Option<Assurance>) -> Envelope {
        let mut e = with_fields();
        if let Some(confirmation) = e.confirmation.as_mut() {
            confirmation.assurance = assurance;
        }
        e
    }

    #[test]
    fn every_assurance_is_one_shape_and_a_write_needs_one() {
        let local = Assurance::local();
        assert_eq!(
            (local.level.as_str(), local.method.as_str()),
            ("local", "local-page")
        );
        assert!(local.is_valid());
        assert!(Assurance::terminal().is_valid() && Assurance::embedder().is_valid());
        assert!(Assurance::verified("corp", "2026-11-12T08:00:00.000Z", "uv").is_valid());
        // A local assurance with a login's fields is no shape at all.
        let mut padded = Assurance::local();
        padded.acr = Some("uv".to_owned());
        assert!(!padded.is_valid());

        // Each level is written in version 5, and read back the same.
        for assurance in [
            Assurance::terminal(),
            Assurance::local(),
            Assurance::declared("work", "2026-12-02T08:00:00.000Z", "c1", evidence()),
        ] {
            let e = confirmed(Some(assurance.clone()));
            assert!(e.check("main").is_ok(), "{assurance:?}");
            let written = serde_json::to_value(&e).unwrap();
            assert_eq!(written["version"], 5);
            assert_eq!(written["delegationChain"], json!([]));
            assert_eq!(Envelope::from_value(written).unwrap(), e);
        }
        // A confirmation written before assurance was recorded (envelope version 2) reads as
        // written; a write from now on needs one.
        let unassured = confirmed(None);
        let written = serde_json::to_value(&unassured).unwrap();
        assert!(written["confirmation"].get("assurance").is_none());
        assert_eq!(Envelope::from_value(written).unwrap(), unassured);
        assert!(unassured.check("main").is_err());
        assert!(confirmed(Some(padded)).check("main").is_err());
    }

    fn evidence() -> Evidence {
        Evidence {
            rule: "entra-passkey".to_owned(),
            acr_claim: "acrs".to_owned(),
            amr: vec!["fido".to_owned(), "mfa".to_owned()],
        }
    }

    #[test]
    fn a_declared_assurance_needs_its_evidence() {
        let declared = Assurance::declared("work", "2026-12-02T08:00:00.000Z", "c1", evidence());
        assert_eq!(
            (declared.level.as_str(), declared.method.as_str()),
            ("declared", "person-page")
        );
        assert!(declared.is_valid());
        // Its evidence is required, and well formed.
        let mut bare = declared.clone();
        bare.evidence = None;
        assert!(!bare.is_valid());
        for broken in [
            Evidence {
                rule: "standard".to_owned(),
                ..evidence()
            },
            Evidence {
                rule: "Entra".to_owned(),
                ..evidence()
            },
            Evidence {
                rule: String::new(),
                ..evidence()
            },
            Evidence {
                rule: "a".repeat(33),
                ..evidence()
            },
            Evidence {
                acr_claim: "amr".to_owned(),
                ..evidence()
            },
            Evidence {
                amr: Vec::new(),
                ..evidence()
            },
            Evidence {
                amr: vec!["x".to_owned(); 17],
                ..evidence()
            },
            Evidence {
                amr: vec!["a b".to_owned()],
                ..evidence()
            },
            Evidence {
                amr: vec!["x".repeat(33)],
                ..evidence()
            },
        ] {
            assert!(!broken.is_valid(), "{broken:?}");
            let with = declared.clone().with_evidence(broken);
            assert!(!with.is_valid());
        }
        for login in ["namespace", "auth_time", "acr"] {
            let mut missing = declared.clone();
            match login {
                "namespace" => missing.namespace = None,
                "auth_time" => missing.auth_time = None,
                _ => missing.acr = None,
            }
            assert!(!missing.is_valid(), "{login}");
        }
        // No other assurance carries evidence: a verified one never does.
        let verified = Assurance::verified("work", "2026-12-02T08:00:00.000Z", "phr");
        assert!(!verified.with_evidence(evidence()).is_valid());
        assert!(!Assurance::local().with_evidence(evidence()).is_valid());
        assert!(!Assurance::terminal().with_evidence(evidence()).is_valid());

        let written = serde_json::to_value(confirmed(Some(declared.clone()))).unwrap();
        assert_eq!(
            written["confirmation"]["assurance"],
            json!({
                "level": "declared",
                "method": "person-page",
                "namespace": "work",
                "authTime": "2026-12-02T08:00:00.000Z",
                "acr": "c1",
                "evidence": { "rule": "entra-passkey", "acrClaim": "acrs", "amr": ["fido", "mfa"] }
            })
        );
        // A verified assurance is written as before, with no evidence member.
        let verified = Assurance::verified("work", "2026-12-02T08:00:00.000Z", "phr");
        assert!(
            serde_json::to_value(&verified)
                .unwrap()
                .get("evidence")
                .is_none()
        );
    }

    #[test]
    fn a_declared_assurance_holds_the_schemas_namespace_and_auth_time() {
        let declared = |namespace: &str, auth_time: &str| {
            Assurance::declared(namespace, auth_time, "c1", evidence())
        };
        for auth_time in [
            "2026-12-02T08:00:00Z",
            "2026-12-02T08:00:00.000Z",
            "2026-12-02T08:00:00.123456Z",
        ] {
            assert!(declared("work", auth_time).is_valid(), "{auth_time}");
        }
        for (namespace, auth_time) in [
            ("Work", "2026-12-02T08:00:00.000Z"),
            ("work/x", "2026-12-02T08:00:00.000Z"),
            ("1work", "2026-12-02T08:00:00.000Z"),
            (&*"w".repeat(33), "2026-12-02T08:00:00.000Z"),
            ("work", "yesterday"),
            ("work", "2026-12-02T08:00:00.000+00:00"),
            ("work", "2026-12-02 08:00:00Z"),
            ("work", "2026-12-02T08:00:00.Z"),
            ("work", "2026-12-02T08:00Z"),
        ] {
            assert!(
                !declared(namespace, auth_time).is_valid(),
                "{namespace} {auth_time}"
            );
        }
        // The verified arm keeps its looser reading.
        assert!(Assurance::verified("Work", "yesterday", "phr").is_valid());
    }

    /// The record lane's `check_decider` (`lane.rs`) admits a decision with a declared assurance
    /// and refuses one without its evidence.
    #[test]
    fn a_decision_records_a_declared_assurance_only_with_its_evidence() {
        use crate::lane::{Decision, RecordDecision};
        let decision = |assurance: Assurance| RecordDecision {
            decision: Decision::Affirm,
            by: "human:ada".to_owned(),
            at: "2026-12-02T08:00:00.000Z".to_owned(),
            assurance,
            trace_id: None,
        };
        let declared = Assurance::declared("work", "2026-12-02T08:00:00.000Z", "c1", evidence());
        decision(declared.clone()).check().unwrap();
        let bare = Assurance {
            evidence: None,
            ..declared
        };
        assert!(decision(bare).check().is_err());
    }

    #[test]
    fn evidence_is_absent_or_an_object_never_null() {
        let assurance = |extra: serde_json::Value| {
            let mut value = json!({ "level": "verified", "method": "person-page", "namespace": "work", "authTime": "2026-12-02T08:00:00.000Z", "acr": "phr" });
            if let serde_json::Value::Object(map) = extra {
                value.as_object_mut().unwrap().extend(map);
            }
            serde_json::from_value::<Assurance>(value)
        };
        assert_eq!(assurance(json!({})).unwrap().evidence, None);
        assert!(assurance(json!({ "evidence": null })).is_err());
        let present = assurance(
            json!({ "evidence": { "rule": "entra-passkey", "acrClaim": "acrs", "amr": ["fido"] } }),
        )
        .unwrap();
        assert_eq!(present.evidence.unwrap().rule, "entra-passkey");
    }

    fn with_fields() -> Envelope {
        let mut value = serde_json::to_value(envelope()).unwrap();
        value["authority"] = json!("agent");
        value["redactions"] =
            json!([{ "kind": "aws-key", "count": 1 }, { "kind": "pem", "count": 2 }]);
        value["constraints"] = json!(["staging only"]);
        value["confirmation"] = json!({
            "by": "human:ada", "at": "2026-11-02T10:15:00.000Z", "priorAuthority": "agent",
            "assurance": { "level": "terminal", "method": "cli-terminal" }
        });
        Envelope::from_value(value).unwrap()
    }

    #[test]
    fn every_field_is_written_and_read_back() {
        let bare = serde_json::to_value(envelope()).unwrap();
        assert_eq!(bare.as_object().unwrap().len(), 23);
        assert_eq!(bare["redactions"], Value::Null);
        assert_eq!(bare["delegationChain"], json!([]));
        let mut none = envelope();
        none.delegation_chain = None;
        assert_eq!(serde_json::to_value(none).unwrap(), bare);
        let full = serde_json::to_value(with_fields()).unwrap();
        assert_eq!(full["constraints"], json!(["staging only"]));
        assert_eq!(full["confirmation"]["priorAuthority"], "agent");
        assert_eq!(Envelope::from_value(full).unwrap(), with_fields());
    }

    #[test]
    fn a_write_closes_authority_and_bounds_the_lists() {
        assert!(with_fields().check("main").is_ok());
        for authority in Authority::ALL {
            let mut e = with_fields();
            e.authority = Some(authority.as_str().to_owned());
            assert!(e.check("main").is_ok(), "{authority:?}");
        }
        let broken: [fn(&mut Envelope); 8] = [
            |e| e.authority = Some("robot".to_owned()),
            |e| {
                e.redactions = Some(vec![Redaction {
                    kind: "pem".into(),
                    count: 0,
                }])
            },
            |e| {
                e.redactions = Some(vec![
                    Redaction {
                        kind: "pem".into(),
                        count: 1,
                    },
                    Redaction {
                        kind: "aws-key".into(),
                        count: 1,
                    },
                ]);
            },
            |e| {
                e.redactions = Some(
                    (0..33)
                        .map(|n| Redaction {
                            kind: format!("k{n:02}"),
                            count: 1,
                        })
                        .collect(),
                );
            },
            |e| e.constraints = Some(vec!["x".repeat(201)]),
            |e| e.constraints = Some(vec!["x".to_owned(); 17]),
            |e| {
                e.delegation_chain = Some(vec![ChainLink {
                    kind: "human".into(),
                    id: "ns/x".into(),
                }])
            },
            |e| e.version = 3,
        ];
        for edit in broken {
            let mut e = with_fields();
            edit(&mut e);
            assert!(e.check("main").is_err(), "{e:?}");
        }
        // A row migrated from version 1 keeps its open authority: it reads as written, and a
        // write from now on may not carry it.
        let mut value = serde_json::to_value(envelope()).unwrap();
        value["authority"] = json!("handbook");
        let migrated = Envelope::from_value(value).unwrap();
        assert_eq!(migrated.authority.as_deref(), Some("handbook"));
        assert!(migrated.check("main").is_err());
    }
}
