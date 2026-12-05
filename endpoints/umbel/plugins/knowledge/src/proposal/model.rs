//! The proposal record (phase 2 specification section 9.1, phase 4 section 2.1; D62, D92): a
//! decision trace kept as a record of kind `proposal` in the knowledge instance's namespace.
//!
//! New proposals are version 4 (`schemas/proposal.v4.json`, the auth profiles specification
//! section 12, #3953): version 3 with a decision over MCP that may record `declared`, a person on
//! the person page after a login a deployer's declared assurance rule proved, with its evidence.
//! Version 3 (`schemas/proposal.v3.json`, phase 5 sections 2.4 and 7.3) is version
//! 2 nesting envelope version 3, with `decision.channel` gaining `mcp-elicitation` (a person on the
//! person page, reached over MCP) and every person's decision carrying `decision.assurance`, how
//! that person was proven. Version 2 (`schemas/proposal.v2.json`) added `drafter`, `conflictSet`,
//! `withdrawal`, `redacted` and `decision.channel` and nests envelope version 2. A version 1 to 3
//! record is read and stays in its own version when it is decided, withdrawn or applied: it is
//! written back without the later versions' fields. A version 1 or 2 one is decided only at a
//! terminal or by a policy, since neither can record a decision made over MCP, and a version 3 one
//! never under a declared rule, since it cannot record `declared`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use umbel_store::{ContentHash, canonical_json};

/// The record kind.
pub(crate) const KIND: &str = "proposal";
/// The version a new proposal is written in.
pub(crate) const VERSION: u32 = 4;
/// The provenance envelope a new proposal nests, version 3 (phase 5 section 2.4), in proposal
/// version 3 and 4 alike: a proposal's envelope never carries a confirmation, so never the local
/// or declared assurance that envelope version 4 holds; its decision records `declared` instead.
pub(crate) const ENVELOPE_VERSION: u32 = 3;
/// The versions this plugin reads; each is written back in its own version.
pub(crate) const VERSIONS: [u32; 4] = [1, 2, 3, VERSION];
/// The top-level keys version 2 adds; a version 1 record never holds them.
const VERSION_2_KEYS: [&str; 4] = ["drafter", "conflictSet", "withdrawal", "redacted"];
/// `decision.channel` of a person's decision at a terminal.
pub(crate) const CHANNEL_TERMINAL: &str = "terminal";
/// `decision.channel` of an area's auto-approval rule (phase 4 section 8.3).
pub(crate) const CHANNEL_POLICY: &str = "policy";
/// `decision.channel` of a person's decision on the person page, reached over MCP through the
/// approval relay (version 3, phase 5 section 7.3).
pub(crate) const CHANNEL_MCP: &str = "mcp-elicitation";

/// Where a proposal is in its life.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum State {
    /// Waiting for an approver.
    Pending,
    /// Decided, not yet applied (an apply that stopped half way resumes from here).
    Approved,
    /// Applied to the knowledge base.
    Applied,
    /// Refused by an approver, with a reason.
    Rejected,
    /// Taken back by its proposer.
    Withdrawn,
}

impl State {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Applied => "applied",
            Self::Rejected => "rejected",
            Self::Withdrawn => "withdrawn",
        }
    }

    pub(crate) fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "pending" => Self::Pending,
            "approved" => Self::Approved,
            "applied" => Self::Applied,
            "rejected" => Self::Rejected,
            "withdrawn" => Self::Withdrawn,
            _ => return None,
        })
    }
}

/// What a proposal changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Op {
    Create,
    Update,
    Deprecate,
    Verify,
}

impl Op {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Update => "update",
            Self::Deprecate => "deprecate",
            Self::Verify => "verify",
        }
    }
}

/// The change itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Change {
    pub(crate) op: Op,
    pub(crate) doc: String,
    /// `null` only for a create.
    pub(crate) base_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) superseded_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) verification: Option<Verification>,
}

/// A verify proposal's attestation.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Verification {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) stale_after: Option<String>,
}

/// The policy that governed the decision.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Policy {
    pub(crate) area: String,
    pub(crate) version: String,
    pub(crate) rule: String,
}

/// AFD's actor as the record keeps it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActorRef {
    pub(crate) kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) on_behalf_of: Option<String>,
}

impl ActorRef {
    /// `<kind>:<id>`; an actor with no id is `<kind>:anonymous`.
    pub(crate) fn text(&self) -> String {
        format!(
            "{}:{}",
            self.kind,
            self.id.as_deref().unwrap_or("anonymous")
        )
    }
}

/// Who proposed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Proposer {
    pub(crate) actor: ActorRef,
    pub(crate) principal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) run: Option<String>,
}

/// The decision, once there is one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Decision {
    pub(crate) by: ActorRef,
    pub(crate) principal: String,
    pub(crate) at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
    pub(crate) trace_id: String,
    pub(crate) proposer_kind: String,
    /// Version 2: `terminal` or `policy`; version 3 adds `mcp-elicitation`. A version 1 decision
    /// has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) channel: Option<String>,
    /// Version 3: how the person who decided was proven, on every person's decision (`terminal`
    /// at the command line, `verified` on the person page); a policy's decision has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) assurance: Option<umbel_store::Assurance>,
    /// Version 3: who wrote `reason`, beside it: `person` at a terminal, `client` over MCP,
    /// where the asking client wrote it and the person saw it on the page and confirmed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) reason_source: Option<String>,
}

/// `decision.reasonSource` of a reason the person gave at a terminal.
pub(crate) const REASON_PERSON: &str = "person";
/// `decision.reasonSource` of a reason the asking client wrote, which the person saw on the page.
pub(crate) const REASON_CLIENT: &str = "client";

/// The curator instance a drafted proposal came from (version 2). `plugin`, `instance`,
/// `pipeline` and `run` are attested by the host; `mode`, `candidate` and `promoted_by` are
/// verified by this plugin against the memory store (phase 4 section 3.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Drafter {
    pub(crate) plugin: String,
    pub(crate) instance: String,
    pub(crate) pipeline: String,
    pub(crate) run: String,
    /// `scheduled` or `promoted`.
    pub(crate) mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) candidate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) promoted_by: Option<String>,
}

impl Drafter {
    /// Whether the draft widens its sources' readers (phase 4 section 5.1): only a promotion may.
    pub(crate) fn widens(&self) -> bool {
        self.mode == "promoted"
    }

    /// Whether `other` is the same drafter making the same claims, whatever the run: what an
    /// idempotent retry must repeat (a later run renders the same draft under its own run).
    pub(crate) fn same_draft(&self, other: &Self) -> bool {
        self.plugin == other.plugin
            && self.instance == other.instance
            && self.pipeline == other.pipeline
            && self.mode == other.mode
            && self.candidate == other.candidate
            && self.promoted_by == other.promoted_by
    }

    /// Whether this drafter is the attested step's: the same plugin and instance.
    pub(crate) fn is(&self, attestation: &umbel_sdk::PipelineAttestation) -> bool {
        self.plugin == attestation.plugin && self.instance == attestation.instance
    }
}

/// `mode` of a draft that widens nobody's readers.
pub(crate) const MODE_SCHEDULED: &str = "scheduled";

/// Who withdrew a proposal, why and when (version 2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Withdrawal {
    /// `drafter` or `proposer`.
    pub(crate) by: String,
    /// `source-erased`, `source-changed`, `superseded-alternative` or `retracted`.
    pub(crate) reason: String,
    pub(crate) at: String,
}

impl Withdrawal {
    /// A proposer taking their own proposal back: always `retracted` (phase 4 step 1, amendment 7).
    pub(crate) fn retracted(at: &str) -> Self {
        Self {
            by: "proposer".to_owned(),
            reason: "retracted".to_owned(),
            at: at.to_owned(),
        }
    }

    /// The attested drafter withdrawing one of its own proposals (phase 4 section 9.1).
    pub(crate) fn by_drafter(reason: &str, at: &str) -> Self {
        Self {
            by: "drafter".to_owned(),
            reason: reason.to_owned(),
            at: at.to_owned(),
        }
    }
}

/// A drafter's reasons for a withdrawal; `retracted` is a proposer's only (phase 4 section 2.1).
pub(crate) const DRAFTER_REASONS: [&str; 3] =
    ["source-erased", "source-changed", "superseded-alternative"];
/// The reason a redaction records, and the only withdrawal reason that redacts.
pub(crate) const SOURCE_ERASED: &str = "source-erased";

/// When a forgotten source's text was removed (version 2, phase 4 section 9.1): beside a
/// withdrawal, a rejection or an approval whose apply never landed, never on a pending or an
/// applied proposal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Redacted {
    pub(crate) at: String,
    /// `source-erased`.
    pub(crate) reason: String,
}

/// The proposal record.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Proposal {
    pub(crate) version: u32,
    pub(crate) id: String,
    pub(crate) idempotency_key: String,
    pub(crate) change_hash: String,
    pub(crate) space: String,
    pub(crate) area: String,
    pub(crate) state: State,
    pub(crate) change: Change,
    pub(crate) diff: String,
    pub(crate) rationale: String,
    pub(crate) evidence: Vec<Value>,
    pub(crate) provenance: Value,
    pub(crate) policy: Policy,
    pub(crate) exception: Option<String>,
    pub(crate) proposer: Proposer,
    pub(crate) confidence: Option<f64>,
    pub(crate) decision: Option<Decision>,
    pub(crate) result: Option<Value>,
    pub(crate) flags: Vec<String>,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
    /// Version 2: the drafting curator instance, or `None`.
    #[serde(default)]
    pub(crate) drafter: Option<Drafter>,
    /// Version 2: the conflict set a drafted alternative belongs to, or `None`.
    #[serde(default)]
    pub(crate) conflict_set: Option<String>,
    /// Version 2: set exactly when the state is `withdrawn`.
    #[serde(default)]
    pub(crate) withdrawal: Option<Withdrawal>,
    /// Version 2: set when a forgotten source's text was removed.
    #[serde(default)]
    pub(crate) redacted: Option<Redacted>,
}

impl Proposal {
    /// A proposal record of a version this plugin reads, or `None`.
    pub(crate) fn from_value(value: &Value) -> Option<Self> {
        let proposal: Self = serde_json::from_value(value.clone()).ok()?;
        VERSIONS.contains(&proposal.version).then_some(proposal)
    }

    /// The record body in the proposal's own version: version 2 and later hold its four keys,
    /// `null` when unset; version 1 holds none of them, and no `decision.channel`; only version 3
    /// and later hold `decision.assurance`.
    pub(crate) fn to_value(&self) -> Value {
        let mut value = serde_json::to_value(self).unwrap_or(Value::Null);
        if let Some(map) = value.as_object_mut() {
            if self.version < 2 {
                for key in VERSION_2_KEYS {
                    map.remove(key);
                }
            }
            if let Some(decision) = map.get_mut("decision").and_then(Value::as_object_mut) {
                if self.version < 2 {
                    decision.remove("channel");
                }
                if !self.is_v3() {
                    decision.remove("assurance");
                    decision.remove("reasonSource");
                }
            }
        }
        value
    }

    /// Whether the proposal is version 2 or later, so holds version 2's fields.
    pub(crate) fn is_v2(&self) -> bool {
        self.version >= 2
    }

    /// Whether the proposal is version 3 or later, so records how a person was proven and can
    /// record a decision made over MCP.
    pub(crate) fn is_v3(&self) -> bool {
        self.version >= 3
    }

    /// Whether the proposal is version 4 or later, so can record a decision under a declared
    /// assurance rule.
    pub(crate) fn holds_declared(&self) -> bool {
        self.version >= 4
    }

    /// The document's collection and the path inside it.
    pub(crate) fn split_doc(&self) -> Option<(&str, &str)> {
        self.change.doc.split_once('/')
    }

    /// Whether the proposal is still open: waiting for a decision, or approved with its apply
    /// not finished.
    pub(crate) fn is_open(&self) -> bool {
        matches!(self.state, State::Pending | State::Approved)
    }

    /// The memory record ids its evidence cites, erased entries included.
    pub(crate) fn memory_sources(&self) -> Vec<String> {
        memory_sources(&self.evidence)
    }
}

/// The memory record ids `evidence` cites: the `<mem id>` of each memory entry's
/// `<mem id>@<recordVersion>` reference.
pub(crate) fn memory_sources(evidence: &[Value]) -> Vec<String> {
    evidence
        .iter()
        .filter(|entry| entry.get("kind").and_then(Value::as_str) == Some("memory"))
        .filter_map(|entry| entry.get("ref").and_then(Value::as_str))
        .map(|reference| {
            reference
                .split_once('@')
                .map_or(reference, |(id, _)| id)
                .to_owned()
        })
        .collect()
}

/// The change hash of a redacted proposal: `sha256:` of the canonical JSON
/// `{ "redacted": "<proposal id>" }` (phase 4 section 9.1), the same for every redaction of it.
pub(crate) fn redacted_hash(id: &str) -> String {
    let mut whole = Map::new();
    whole.insert("redacted".to_owned(), Value::String(id.to_owned()));
    ContentHash::of(canonical_json(&Value::Object(whole)).as_bytes()).to_string()
}

/// `sha256:` of the canonical JSON of `change`, `rationale` and `evidence`: what an idempotent
/// retry must repeat exactly.
pub(crate) fn change_hash(change: &Change, rationale: &str, evidence: &[Value]) -> String {
    let mut whole = Map::new();
    whole.insert(
        "change".to_owned(),
        serde_json::to_value(change).unwrap_or(Value::Null),
    );
    whole.insert("rationale".to_owned(), Value::String(rationale.to_owned()));
    whole.insert("evidence".to_owned(), Value::Array(evidence.to_vec()));
    ContentHash::of(canonical_json(&Value::Object(whole)).as_bytes()).to_string()
}

/// `p-` and the first 20 hex digits of SHA-256 of `<space>\0<proposer actor string>\0<key>`:
/// [`umbel_okf::draft::proposal_id`], shared with the curator (phase 4 step 5).
pub(crate) fn proposal_id(space: &str, actor: &str, key: &str) -> String {
    umbel_okf::draft::proposal_id(space, actor, key)
}
