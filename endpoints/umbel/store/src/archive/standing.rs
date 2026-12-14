//! Archived record `standing` and document `own` mark validation, parsing and keep-or-stale
//! import planning, shared by both store backends (#4540, D245).
//!
//! Neither backend interprets raw archive JSON for `standing` or `own` on its own:
//! - [`ArchivedStanding::parse`] checks every member and parses it into typed fields before
//!   anything is written (two refusals, a missing `kindStale` and an affirmed decision's
//!   `wordingHash` that is not a content hash, come from `plan_import` after the record row is
//!   written, so they rely on each importer's single transaction);
//! - [`ArchivedStanding::plan_import`] runs the keep-or-stale decision (unindexed promotion,
//!   wording/match binding verification, fail-closed clearing of unproven evidence/vectors and
//!   affirmation, and stale extraction overrides);
//! - [`ArchivedKindDecls`] refuses conflicting declarations for one `(ns, kind)` across sibling
//!   records in one archive;
//! - [`ArchivedDecisionSeqs`] refuses repeated decision `seq` values across records in one
//!   archive (single-record repeats are already refused by [`ArchivedStanding::parse`]);
//! - [`ArchivedOwn::parse`] checks a document's `own` mark, requires its seven canonical members
//!   with no unknown fields, and parses every member cleanly.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::canonical::ContentHash;
use crate::document::Rev;
use crate::envelope::Assurance;
use crate::error::{Result, StoreError};
use crate::lane::bindings::resolve_bindings_from_parts;
use crate::lane::{Decision, Extracted, RecordDecl, ResolvedStaleBindings, extract};
use crate::memory::MemoryFlag;

use super::{archived_assurance, base64url_decode};

fn member<'a>(object: &'a Value, name: &str, owner: &str) -> Result<&'a Value> {
    object
        .get(name)
        .ok_or_else(|| StoreError::invalid(format!("{owner} has no `{name}`")))
}

fn member_str<'a>(object: &'a Value, name: &str, owner: &str) -> Result<&'a str> {
    member(object, name, owner)?
        .as_str()
        .ok_or_else(|| StoreError::invalid(format!("{owner} `{name}` is not a string")))
}

fn member_i64(object: &Value, name: &str, owner: &str) -> Result<i64> {
    member(object, name, owner)?
        .as_i64()
        .ok_or_else(|| StoreError::invalid(format!("{owner} `{name}` is not an integer")))
}

fn optional_string(object: &Value, name: &str, owner: &str) -> Result<Option<String>> {
    match object.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(StoreError::invalid(format!(
            "{owner} `{name}` must be a string or null"
        ))),
    }
}

fn required_nullable_string(object: &Value, name: &str, owner: &str) -> Result<Option<String>> {
    match member(object, name, owner)? {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text.clone())),
        _ => Err(StoreError::invalid(format!(
            "{owner} `{name}` must be a string or null"
        ))),
    }
}

fn parse_ascii_digits(s: &str) -> Option<i64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

fn days_from_civil(year: i64, month: i64, day: i64) -> Option<i64> {
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => return None,
    };
    if day > max_day {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

/// Parse an RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SS(.frac)?(Z|+HH:MM|-HH:MM)`) into Unix epoch
/// milliseconds (inverse of [`crate::memory::format_instant`]).
#[must_use]
pub fn parse_rfc3339_ms(text: &str) -> Option<i64> {
    if !text.is_ascii() {
        return None;
    }
    let bytes = text.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year = parse_ascii_digits(&text[0..4])?;
    let month = parse_ascii_digits(&text[5..7])?;
    let day = parse_ascii_digits(&text[8..10])?;
    let hour = parse_ascii_digits(&text[11..13])?;
    let minute = parse_ascii_digits(&text[14..16])?;
    let second = parse_ascii_digits(&text[17..19])?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }
    let mut rest = &text[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        let frac = &after_dot[..digits];
        let mut ms_str = String::with_capacity(3);
        for ch in frac.chars().take(3) {
            ms_str.push(ch);
        }
        while ms_str.len() < 3 {
            ms_str.push('0');
        }
        millis = parse_ascii_digits(&ms_str)?;
        rest = &after_dot[digits..];
    }
    let offset_ms: i64 = if rest == "Z" || rest == "z" {
        0
    } else if rest.len() == 6
        && (rest.starts_with('+') || rest.starts_with('-'))
        && rest.as_bytes()[3] == b':'
    {
        let sign: i64 = if rest.starts_with('+') { 1 } else { -1 };
        let oh = parse_ascii_digits(&rest[1..3])?;
        let om = parse_ascii_digits(&rest[4..6])?;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3600 + om * 60) * 1000
    } else {
        return None;
    };
    let days = days_from_civil(year, month, day)?;
    let secs = days
        .checked_mul(86_400)?
        .checked_add(hour * 3600 + minute * 60 + second)?;
    secs.checked_mul(1000)?
        .checked_add(millis)?
        .checked_sub(offset_ms)
}

fn check_rfc3339(text: &str, name: &str, owner: &str) -> Result<()> {
    if parse_rfc3339_ms(text).is_none() {
        return Err(StoreError::invalid(format!(
            "{owner} `{name}` is not an RFC 3339 timestamp: `{text}`"
        )));
    }
    Ok(())
}

fn optional_bool(object: &Value, name: &str, owner: &str) -> Result<bool> {
    match object.get(name) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) => Err(StoreError::invalid(format!(
            "{owner} `{name}` must be a boolean or null"
        ))),
    }
}

/// One validated decision from an archived `standing.decisions` array.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedDecision {
    /// Decision sequence number.
    pub seq: i64,
    /// Affirm or withdraw.
    pub decision: Decision,
    /// Wording hash recorded on the decision.
    pub wording_hash: String,
    /// The person's effective principal.
    pub by: String,
    /// When the decision was made, ISO 8601 UTC.
    pub at: String,
    /// Validated assurance recorded on the decision.
    pub assurance: Assurance,
    /// Optional call trace id.
    pub trace_id: Option<String>,
}

/// Validated evidence from an archived `standing.evidence` object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedEvidence {
    /// Cited document id.
    pub doc: String,
    /// Cited document content hash.
    pub doc_hash: String,
    /// Cited unit indices.
    pub units: Vec<u32>,
    /// Segmentation rule name.
    pub rule: String,
    /// Optional speaker name.
    pub speaker: Option<String>,
    /// Whether the record quotes the cited units verbatim.
    pub verbatim: bool,
}

/// One validated vector from an archived `standing.vectors` array.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedVector {
    /// Embedding model id.
    pub model: String,
    /// Decoded vector bytes.
    pub vector: Vec<u8>,
}

/// Validated `standing` object carried by an [`ArchiveItem::Record`](super::ArchiveItem::Record).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchivedStanding {
    /// Record kind declaration carried by the standing.
    pub decl: RecordDecl,
    /// `Some(bool)` when `kindStale` was present; `None` when omitted (legacy callers only —
    /// [`Self::plan_import`] requires `kindStale`).
    pub kind_stale: Option<bool>,
    /// Whether the record was archived without a `record_lane` row.
    pub unindexed: bool,
    /// Revision of the record's first put (`0` placeholder when unindexed).
    pub created_rev: Rev,
    /// Timestamp of the record's first put.
    pub created_at: String,
    /// Scan findings, sorted and deduplicated as both backends store them.
    pub flags: Vec<MemoryFlag>,
    /// Decision sequence affirming the lane row, if any.
    pub affirmed_seq: Option<i64>,
    /// Archived evidence row, if any.
    pub evidence: Option<ArchivedEvidence>,
    /// Archived vector rows.
    pub vectors: Vec<ArchivedVector>,
    /// Archived decision rows.
    pub decisions: Vec<ArchivedDecision>,
    /// Explicit `laneWordingHash`: `None` if absent, `Some(None)` if `null`, `Some(Some(h))` if set.
    pub lane_wording_hash: Option<Option<ContentHash>>,
    /// Explicit `laneMatchDigest`: `None` if absent, `Some(None)` if `null`, `Some(Some(d))` if set.
    pub lane_match_digest: Option<Option<[u8; 32]>>,
}

/// What an archive importer writes for a record's validated [`ArchivedStanding`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StandingImportPlan {
    /// The record was archived unindexed: restore `record_kinds` (promoting `stale` when the body
    /// now extracts cleanly) and `record_decisions`, with no `record_lane` row.
    Unindexed {
        /// Whether `record_kinds.stale` must be `true`.
        effective_stale: bool,
    },
    /// The record has a lane row: restore `record_kinds`, `record_lane` (using `extracted`),
    /// optionally `record_evidence` and `record_vectors`, and all `record_decisions`.
    Indexed(Box<IndexedStandingPlan>),
}

/// The keep-or-stale decision and derived extraction for an indexed [`ArchivedStanding`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexedStandingPlan {
    /// Whether `record_kinds.stale` must be `true`.
    pub effective_kind_stale: bool,
    /// `affirmed_seq` to store on `record_lane` (`None` when wording is unbound on a stale row).
    pub effective_affirmed_seq: Option<i64>,
    /// Whether to restore `record_evidence`.
    pub keep_evidence: bool,
    /// Whether to restore `record_vectors`.
    pub keep_vectors: bool,
    /// Extracted lane fields to write into `record_lane`, with stale wording/match overrides
    /// already applied when `effective_kind_stale` is true.
    pub extracted: Extracted,
}

fn empty_extracted() -> Extracted {
    Extracted {
        texts: [None, None, None, None],
        keys: Vec::new(),
        wording_hash: None,
        match_digest: None,
        terms: Vec::new(),
        lengths: [0; 4],
    }
}

impl ArchivedStanding {
    /// Validate and parse an archived `standing` JSON object for record kind `kind` before
    /// anything is written.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming the first violated rule.
    pub fn parse(kind: &str, standing: &Value) -> Result<Self> {
        let owner = "archived standing";
        if !standing.is_object() {
            return Err(StoreError::invalid(
                "archived standing must be a JSON object",
            ));
        }
        let decl = RecordDecl::from_json(member(standing, "decl", owner)?)?;
        if decl.kind != kind {
            return Err(StoreError::invalid(
                "archived standing declares another kind than its record's",
            ));
        }
        let raw_created_rev = member_i64(standing, "createdRev", owner)?;
        let created_rev = Rev::try_from(raw_created_rev)
            .map_err(|_| StoreError::invalid("archived standing `createdRev` is negative"))?;
        let created_at = member_str(standing, "createdAt", owner)?.to_owned();
        check_rfc3339(&created_at, "createdAt", owner)?;

        let kind_stale = match standing.get("kindStale") {
            None => None,
            Some(Value::Bool(flag)) => Some(*flag),
            Some(_) => {
                return Err(StoreError::invalid(
                    "archived standing `kindStale` must be a boolean",
                ));
            }
        };
        let unindexed = optional_bool(standing, "unindexed", owner)?;
        let affirmed_seq = match standing.get("affirmedSeq") {
            None | Some(Value::Null) => None,
            Some(value) => Some(value.as_i64().ok_or_else(|| {
                StoreError::invalid("archived standing `affirmedSeq` must be an integer or null")
            })?),
        };

        let flag_names: Vec<String> =
            serde_json::from_value(member(standing, "flags", owner)?.clone())
                .map_err(|e| StoreError::invalid(format!("archived standing `flags`: {e}")))?;
        let mut flags = Vec::with_capacity(flag_names.len());
        for name in &flag_names {
            let flag = MemoryFlag::parse(name).ok_or_else(|| {
                StoreError::invalid(format!(
                    "archived standing `flags`: a lane row holds the unknown finding `{name}`"
                ))
            })?;
            flags.push(flag);
        }
        // Both backends' writers store a lane row's findings sorted and once each, as every
        // exporter then writes them.
        flags.sort_by_key(|flag| flag.as_str());
        flags.dedup();

        let evidence = match standing.get("evidence") {
            None | Some(Value::Null) => None,
            Some(ev) => {
                if !ev.is_object() {
                    return Err(StoreError::invalid(
                        "archived standing `evidence` must be an object or null",
                    ));
                }
                let ev_owner = "archived evidence";
                let doc = member_str(ev, "doc", ev_owner)?.to_owned();
                let doc_hash = member_str(ev, "docHash", ev_owner)?.to_owned();
                let rule = member_str(ev, "rule", ev_owner)?.to_owned();
                let units: Vec<u32> = serde_json::from_value(
                    member(ev, "units", ev_owner)?.clone(),
                )
                .map_err(|e| StoreError::invalid(format!("archived evidence `units`: {e}")))?;
                let speaker = optional_string(ev, "speaker", ev_owner)?;
                let verbatim = optional_bool(ev, "verbatim", ev_owner)?;
                Some(ArchivedEvidence {
                    doc,
                    doc_hash,
                    units,
                    rule,
                    speaker,
                    verbatim,
                })
            }
        };

        let raw_vectors = member(standing, "vectors", owner)?
            .as_array()
            .ok_or_else(|| StoreError::invalid("archived standing `vectors` is not an array"))?;
        let raw_decisions = member(standing, "decisions", owner)?
            .as_array()
            .ok_or_else(|| StoreError::invalid("archived standing `decisions` is not an array"))?;

        let mut vectors = Vec::with_capacity(raw_vectors.len());
        let mut seen_models = HashSet::with_capacity(raw_vectors.len());
        for vector in raw_vectors {
            let vec_owner = "archived vector";
            let model = member_str(vector, "model", vec_owner)?.to_owned();
            if !seen_models.insert(model.clone()) {
                return Err(StoreError::invalid(format!(
                    "archived standing `vectors` repeats model `{model}`"
                )));
            }
            let bytes = base64url_decode(member_str(vector, "vector", vec_owner)?)?;
            if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
                return Err(StoreError::invalid(
                    "archived vector `vector` must be non-empty little-endian f32 bytes",
                ));
            }
            if i32::try_from(bytes.len() / 4).is_err() {
                return Err(StoreError::invalid(
                    "archived vector `vector` dimensions exceed i32",
                ));
            }
            vectors.push(ArchivedVector {
                model,
                vector: bytes,
            });
        }

        let mut decisions = Vec::with_capacity(raw_decisions.len());
        let mut seen_seqs = HashSet::with_capacity(raw_decisions.len());
        for decision in raw_decisions {
            let dec_owner = "archived decision";
            let seq = member_i64(decision, "seq", dec_owner)?;
            if seq < 0 {
                return Err(StoreError::invalid("archived decision `seq` is negative"));
            }
            if !seen_seqs.insert(seq) {
                return Err(StoreError::invalid(format!(
                    "archive repeats decision `seq` {seq}"
                )));
            }
            let choice = match member_str(decision, "decision", dec_owner)? {
                "affirm" => Decision::Affirm,
                "withdraw" => Decision::Withdraw,
                _ => {
                    return Err(StoreError::invalid(
                        "an archived decision is affirm or withdraw",
                    ));
                }
            };
            let wording_hash = member_str(decision, "wordingHash", dec_owner)?.to_owned();
            let by = member_str(decision, "by", dec_owner)?.to_owned();
            let at = member_str(decision, "at", dec_owner)?.to_owned();
            check_rfc3339(&at, "at", dec_owner)?;
            let assurance = archived_assurance(
                member(decision, "assurance", dec_owner)?,
                "archived decision `assurance`",
            )?;
            let trace_id = optional_string(decision, "traceId", dec_owner)?;
            decisions.push(ArchivedDecision {
                seq,
                decision: choice,
                wording_hash,
                by,
                at,
                assurance,
                trace_id,
            });
        }

        let lane_wording_hash = match standing.get("laneWordingHash") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(raw)) => {
                let hash = ContentHash::parse(raw).map_err(|e| {
                    StoreError::invalid(format!("archived standing `laneWordingHash`: {e}"))
                })?;
                Some(Some(hash))
            }
            Some(_) => {
                return Err(StoreError::invalid(
                    "archived standing `laneWordingHash` must be a string or null",
                ));
            }
        };

        let lane_match_digest = match standing.get("laneMatchDigest") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(raw)) => {
                let bytes = base64url_decode(raw)?;
                let digest: [u8; 32] = bytes.try_into().map_err(|_| {
                    StoreError::invalid(
                        "archived standing `laneMatchDigest` must decode to 32 bytes",
                    )
                })?;
                Some(Some(digest))
            }
            Some(_) => {
                return Err(StoreError::invalid(
                    "archived standing `laneMatchDigest` must be a string or null",
                ));
            }
        };

        Ok(Self {
            decl,
            kind_stale,
            unindexed,
            created_rev,
            created_at,
            flags,
            affirmed_seq,
            evidence,
            vectors,
            decisions,
            lane_wording_hash,
            lane_match_digest,
        })
    }

    /// Resolve wording and match bindings against `body` using the already-validated fields of
    /// this standing (same rule as [`crate::lane::resolve_stale_bindings`]).
    #[must_use]
    pub fn resolve_bindings(&self, body: &Value) -> ResolvedStaleBindings {
        let explicit_wording = self
            .lane_wording_hash
            .as_ref()
            .map(|opt| opt.as_ref().map(|h| h.as_str().to_owned()));
        let affirmed_wording = self.affirmed_seq.and_then(|target| {
            self.decisions
                .iter()
                .find(|d| d.seq == target)
                .map(|d| d.wording_hash.as_str())
        });
        resolve_bindings_from_parts(
            &self.decl,
            body,
            explicit_wording,
            self.lane_match_digest,
            affirmed_wording,
        )
    }

    /// Decide whether the record imports unindexed or indexed, whether its kind becomes stale,
    /// which dependents (`affirmedSeq`, `evidence`, `vectors`) survive, and what [`Extracted`]
    /// lane values to write.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if `kindStale` was omitted or if a stale wording binding taken
    /// from a decision's `wordingHash` is not a valid [`ContentHash`].
    pub fn plan_import(&self, body: &Value) -> Result<StandingImportPlan> {
        let kind_stale = self
            .kind_stale
            .ok_or_else(|| StoreError::invalid("archived standing has no `kindStale`"))?;

        if self.unindexed {
            // If an `unindexed: true` record's body now extracts cleanly (e.g. edited on legacy v1
            // without clearing `unindexed`), promote the kind to stale so `reindex_records` indexes
            // it rather than reporting `Ready` while omitting an indexable record.
            let effective_stale = kind_stale || extract(&self.decl, body).is_ok();
            return Ok(StandingImportPlan::Unindexed { effective_stale });
        }

        // Always establish wording/match bindings before retaining evidence, affirmations, vectors,
        // or scan flags (even when `kindStale: false`, so a direct restore of a legacy PostgreSQL
        // schema-v1 backup whose `put_record` edited a body—including making it unindexable or
        // adding scannable text—promotes the kind to stale and fails closed until `reindex_records`
        // runs).
        let resolved = self.resolve_bindings(body);
        let body_ex = extract(&self.decl, body).ok();
        let wording_verified = resolved.wording_bound
            && body_ex.as_ref().is_some_and(|ex| {
                resolved.wording_hash.as_deref() == ex.wording_hash.as_ref().map(|h| h.as_str())
            });
        let match_verified = resolved.match_bound
            && body_ex
                .as_ref()
                .is_some_and(|ex| resolved.match_digest == ex.match_digest);
        let effective_kind_stale = kind_stale || body_ex.is_none() || !wording_verified;

        if effective_kind_stale {
            let effective_affirmed_seq = if resolved.wording_bound {
                self.affirmed_seq
            } else {
                None
            };
            let mut extracted = body_ex.unwrap_or_else(empty_extracted);
            extracted.wording_hash = resolved
                .wording_hash
                .as_deref()
                .map(|raw| {
                    ContentHash::parse(raw).map_err(|e| {
                        StoreError::invalid(format!("archived standing `laneWordingHash`: {e}"))
                    })
                })
                .transpose()?;
            extracted.match_digest = resolved.match_digest;
            Ok(StandingImportPlan::Indexed(Box::new(IndexedStandingPlan {
                effective_kind_stale: true,
                effective_affirmed_seq,
                keep_evidence: resolved.wording_bound,
                keep_vectors: resolved.match_bound,
                extracted,
            })))
        } else {
            // `effective_kind_stale` is false, so `body_ex` is guaranteed `Some`.
            let extracted = body_ex.unwrap_or_else(empty_extracted);
            Ok(StandingImportPlan::Indexed(Box::new(IndexedStandingPlan {
                effective_kind_stale: false,
                effective_affirmed_seq: self.affirmed_seq,
                keep_evidence: true,
                keep_vectors: match_verified,
                extracted,
            })))
        }
    }
}

/// Checks that every record of one `(ns, kind)` in an archive carries the same [`RecordDecl`].
#[derive(Debug, Default)]
pub struct ArchivedKindDecls {
    seen: HashMap<(String, String), ContentHash>,
}

impl ArchivedKindDecls {
    /// Start with no kinds seen.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Record `decl` for `(ns, decl.kind)` and refuse if a different declaration was already seen
    /// for the same `(ns, kind)`.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] when a sibling record declared a different `decl` for `(ns, kind)`.
    pub fn note(&mut self, ns: &str, decl: &RecordDecl) -> Result<()> {
        let decl_hash = decl.hash();
        let key = (ns.to_owned(), decl.kind.clone());
        if let Some(prev) = self.seen.get(&key) {
            if *prev != decl_hash {
                return Err(StoreError::invalid(format!(
                    "archive contains conflicting declarations for record kind `{ns}/{}`",
                    decl.kind
                )));
            }
        } else {
            self.seen.insert(key, decl_hash);
        }
        Ok(())
    }
}

/// Checks that every archived decision across an archive carries a unique `seq`.
#[derive(Debug, Default)]
pub struct ArchivedDecisionSeqs {
    seen: HashSet<i64>,
}

impl ArchivedDecisionSeqs {
    /// Start with no decision sequence numbers seen.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Record every decision `seq` in `decisions` and refuse if any `seq` was already seen in
    /// this record or an earlier record of the archive.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] when a `seq` appears more than once in the archive.
    pub fn note(&mut self, decisions: &[ArchivedDecision]) -> Result<()> {
        for decision in decisions {
            if !self.seen.insert(decision.seq) {
                return Err(StoreError::invalid(format!(
                    "archive repeats decision `seq` {}",
                    decision.seq
                )));
            }
        }
        Ok(())
    }
}

/// The seven canonical members of an archived document `own` mark.
const OWN_MEMBERS: &[&str] = &[
    "docHash",
    "speaker",
    "rev",
    "by",
    "at",
    "assurance",
    "traceId",
];

/// Document `own` mark carried by an [`ArchiveItem::Document`](super::ArchiveItem::Document) and
/// stored by the PostgreSQL backend.
///
/// The derived [`Deserialize`] implementation matches stored row JSON (allowing absent `speaker`
/// or `traceId` on existing rows) and performs no archive validation; archive importers must
/// validate through [`Self::parse`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedOwn {
    /// Content hash the person marked.
    pub doc_hash: String,
    /// Optional speaker name.
    #[serde(default)]
    pub speaker: Option<String>,
    /// Revision that recorded the mark.
    pub rev: i64,
    /// The person's effective principal.
    pub by: String,
    /// When the mark was made, ISO 8601 UTC.
    pub at: String,
    /// Validated assurance recorded on the mark.
    pub assurance: Assurance,
    /// Optional call trace id.
    #[serde(default)]
    pub trace_id: Option<String>,
}

impl ArchivedOwn {
    /// Validate and parse an archived document `own` mark before anything is written.
    ///
    /// Every exporter writes all seven members (`docHash`, `speaker`, `rev`, `by`, `at`,
    /// `assurance`, `traceId`) with `null` for an absent `speaker` or `traceId`; omitting a
    /// member or adding an unknown one is refused so both backends re-export identically and a
    /// verified restore's digest holds on both for any canonical `assurance`.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming the first violated rule.
    pub fn parse(own: &Value) -> Result<Self> {
        let owner = "archived own";
        let Some(map) = own.as_object() else {
            return Err(StoreError::invalid("archived own must be a JSON object"));
        };
        for key in map.keys() {
            if !OWN_MEMBERS.contains(&key.as_str()) {
                return Err(StoreError::invalid(format!(
                    "archived own has unknown member `{key}`"
                )));
            }
        }
        let doc_hash = member_str(own, "docHash", owner)?.to_owned();
        let by = member_str(own, "by", owner)?.to_owned();
        let at = member_str(own, "at", owner)?.to_owned();
        check_rfc3339(&at, "at", owner)?;
        let rev = member_i64(own, "rev", owner)?;
        if rev < 0 {
            return Err(StoreError::invalid("archived own `rev` is negative"));
        }
        let assurance =
            archived_assurance(member(own, "assurance", owner)?, "archived own `assurance`")?;
        let speaker = required_nullable_string(own, "speaker", owner)?;
        let trace_id = required_nullable_string(own, "traceId", owner)?;
        Ok(Self {
            doc_hash,
            speaker,
            rev,
            by,
            at,
            assurance,
            trace_id,
        })
    }

    /// Serialise to the canonical seven-member archive JSON object.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] if serialisation fails.
    pub fn to_json(&self) -> Result<Value> {
        serde_json::to_value(self)
            .map_err(|e| StoreError::Corrupt(format!("archived own json: {e}")))
    }
}

/// Canonical archived `standing` JSON for an unindexed record of a declared kind.
/// `createdRev: 0` and `createdAt: "1970-01-01T00:00:00.000Z"` are constant placeholders ignored
/// by import (an unindexed record has no `record_lane` row).
#[must_use]
pub fn unindexed_standing_json(decl: &Value, stale: bool, decisions: Vec<Value>) -> Value {
    json!({
        "decl": decl,
        "kindStale": stale,
        "unindexed": true,
        "createdRev": 0,
        "createdAt": "1970-01-01T00:00:00.000Z",
        "flags": [],
        "affirmedSeq": Value::Null,
        "evidence": Value::Null,
        "vectors": [],
        "decisions": decisions,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{
        ArchivedDecisionSeqs, ArchivedKindDecls, ArchivedOwn, ArchivedStanding, StandingImportPlan,
        parse_rfc3339_ms, unindexed_standing_json,
    };
    use crate::archive::base64url_encode;
    use crate::envelope::{Assurance, Evidence};
    use crate::error::StoreError;
    use crate::lane::{Pointer, RecordDecl, extract};
    use crate::memory::MemoryFlag;

    fn declared(evidence: bool) -> Value {
        let assurance = Assurance::declared(
            "work",
            "2026-12-02T08:00:00Z",
            "c1",
            Evidence {
                rule: "entra-passkey".to_owned(),
                acr_claim: "acrs".to_owned(),
                amr: vec!["fido".to_owned()],
            },
        );
        let mut value = serde_json::to_value(assurance).unwrap();
        if !evidence {
            value.as_object_mut().unwrap().remove("evidence");
        }
        value
    }

    fn note_decl() -> RecordDecl {
        RecordDecl {
            kind: "note".to_owned(),
            standing: true,
            text: vec![Pointer::parse("/body").unwrap()],
            keys: Vec::new(),
            matched: Some(0),
        }
    }

    fn standing_json(assurance: Value) -> Value {
        let decl = note_decl();
        let body = json!({ "body": "hello world" });
        let ex = extract(&decl, &body).unwrap();
        let wh = ex.wording_hash.unwrap().as_str().to_owned();
        let md = base64url_encode(&ex.match_digest.unwrap());
        json!({
            "decl": decl.to_json(),
            "kindStale": false,
            "createdRev": 1,
            "createdAt": "2026-12-02T08:00:00Z",
            "flags": [],
            "affirmedSeq": 1,
            "evidence": {
                "doc": "notes/a",
                "docHash": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
                "units": [1, 2],
                "rule": "sentences/1",
                "speaker": "ada",
                "verbatim": true,
            },
            "vectors": [{
                "model": "embed-test@0123456789abcdef",
                "vector": base64url_encode(&[0, 0, 128, 63]),
            }],
            "decisions": [{
                "seq": 1,
                "decision": "affirm",
                "wordingHash": wh,
                "by": "ada",
                "at": "2026-12-02T08:00:00Z",
                "assurance": assurance,
                "traceId": "tr-1",
            }],
            "laneWordingHash": wh,
            "laneMatchDigest": md,
        })
    }

    fn own_json(assurance: Value) -> Value {
        json!({
            "docHash": "h",
            "speaker": null,
            "by": "ada",
            "at": "2026-12-02T08:00:00Z",
            "rev": 1,
            "assurance": assurance,
            "traceId": null,
        })
    }

    #[test]
    fn declared_assurance_without_evidence_is_refused_for_standing_and_own() {
        ArchivedStanding::parse("note", &standing_json(declared(true))).unwrap();
        ArchivedOwn::parse(&own_json(declared(true))).unwrap();

        let err = ArchivedStanding::parse("note", &standing_json(declared(false))).unwrap_err();
        assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
        assert!(
            err.to_string().contains("archived decision `assurance`"),
            "{err}"
        );

        let err = ArchivedOwn::parse(&own_json(declared(false))).unwrap_err();
        assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
        assert!(
            err.to_string().contains("archived own `assurance`"),
            "{err}"
        );
    }

    #[test]
    fn parse_normalizes_flags_and_refuses_unknown_flags_or_negative_numbers() {
        let mut st = standing_json(declared(true));
        st["flags"] = json!(["instruction-like", "hidden-text", "instruction-like"]);
        let parsed = ArchivedStanding::parse("note", &st).unwrap();
        assert_eq!(
            parsed.flags,
            vec![MemoryFlag::HiddenText, MemoryFlag::InstructionLike]
        );
        assert_eq!(parsed.decisions[0].decision, crate::lane::Decision::Affirm);

        let mut bad_flag = st.clone();
        bad_flag["flags"] = json!(["bogus"]);
        let err = ArchivedStanding::parse("note", &bad_flag).unwrap_err();
        assert!(
            err.to_string().contains("archived standing `flags`"),
            "{err}"
        );

        let mut neg_seq = st.clone();
        neg_seq["decisions"][0]["seq"] = json!(-1);
        let err = ArchivedStanding::parse("note", &neg_seq).unwrap_err();
        assert!(err.to_string().contains("`seq` is negative"), "{err}");

        let mut neg_unindexed = st;
        neg_unindexed["unindexed"] = json!(true);
        neg_unindexed["createdRev"] = json!(-1);
        let err = ArchivedStanding::parse("note", &neg_unindexed).unwrap_err();
        assert!(
            err.to_string()
                .contains("archived standing `createdRev` is negative"),
            "{err}"
        );
    }

    #[test]
    fn parse_refuses_wrong_types_on_optional_standing_and_own_fields() {
        for (field, bad) in [
            ("kindStale", json!("yes")),
            ("unindexed", json!(1)),
            ("affirmedSeq", json!("1")),
        ] {
            let mut st = standing_json(declared(true));
            st[field] = bad;
            let err = ArchivedStanding::parse("note", &st).unwrap_err();
            assert!(matches!(err, StoreError::Invalid(_)), "{field}: {err:?}");
        }

        for (field, bad) in [
            ("speaker", json!(123)),
            ("traceId", json!(true)),
            ("rev", json!(-1)),
        ] {
            let mut own = own_json(declared(true));
            own[field] = bad;
            let err = ArchivedOwn::parse(&own).unwrap_err();
            assert!(matches!(err, StoreError::Invalid(_)), "{field}: {err:?}");
        }
    }

    #[test]
    fn plan_import_covers_ready_stale_unbound_and_unindexed_branches() {
        let body = json!({ "body": "hello world" });
        let st = ArchivedStanding::parse("note", &standing_json(declared(true))).unwrap();
        let StandingImportPlan::Indexed(plan) = st.plan_import(&body).unwrap() else {
            panic!("expected indexed plan");
        };
        assert!(!plan.effective_kind_stale);
        assert_eq!(plan.effective_affirmed_seq, Some(1));
        assert!(plan.keep_evidence);
        assert!(plan.keep_vectors);

        // Missing bindings with no affirmation fails closed: promotes stale and drops dependents.
        let mut unbound = standing_json(declared(true));
        unbound.as_object_mut().unwrap().remove("laneWordingHash");
        unbound.as_object_mut().unwrap().remove("laneMatchDigest");
        unbound["affirmedSeq"] = Value::Null;
        let parsed = ArchivedStanding::parse("note", &unbound).unwrap();
        let StandingImportPlan::Indexed(plan) = parsed.plan_import(&body).unwrap() else {
            panic!("expected indexed plan");
        };
        assert!(plan.effective_kind_stale);
        assert_eq!(plan.effective_affirmed_seq, None);
        assert!(!plan.keep_evidence);
        assert!(!plan.keep_vectors);

        // Unindexed with non-extractable body stays Ready; extractable body promotes Stale.
        let unidx_val = unindexed_standing_json(&note_decl().to_json(), false, Vec::new());
        let unidx = ArchivedStanding::parse("note", &unidx_val).unwrap();
        assert_eq!(
            unidx.plan_import(&json!({ "body": 123 })).unwrap(),
            StandingImportPlan::Unindexed {
                effective_stale: false
            }
        );
        assert_eq!(
            unidx.plan_import(&body).unwrap(),
            StandingImportPlan::Unindexed {
                effective_stale: true
            }
        );

        // Missing `kindStale` is accepted by `parse` (for legacy callers) but refused by `plan_import`.
        let mut no_stale = standing_json(declared(true));
        no_stale.as_object_mut().unwrap().remove("kindStale");
        let parsed = ArchivedStanding::parse("note", &no_stale).unwrap();
        let err = parsed.plan_import(&body).unwrap_err();
        assert!(
            err.to_string()
                .contains("archived standing has no `kindStale`"),
            "{err}"
        );
    }

    #[test]
    fn kind_decls_refuses_conflicting_sibling_declarations() {
        let mut decls = ArchivedKindDecls::new();
        let d1 = note_decl();
        let mut d2 = note_decl();
        d2.standing = false;

        decls.note("notes", &d1).unwrap();
        decls.note("notes", &d1).unwrap();
        let err = decls.note("notes", &d2).unwrap_err();
        assert!(
            err.to_string()
                .contains("conflicting declarations for record kind `notes/note`"),
            "{err}"
        );
    }

    #[test]
    fn decision_seqs_refuses_cross_record_repeats_and_own_to_json_round_trips() {
        let st_ok = ArchivedStanding::parse("note", &standing_json(declared(true))).unwrap();
        let mut seqs = ArchivedDecisionSeqs::new();
        seqs.note(&st_ok.decisions).unwrap();
        let err = seqs.note(&st_ok.decisions).unwrap_err();
        assert!(
            matches!(err, StoreError::Invalid(_))
                && err.to_string().contains("archive repeats decision `seq` 1"),
            "{err:?}"
        );

        let canonical = own_json(declared(true));
        let parsed_own = ArchivedOwn::parse(&canonical).unwrap();
        assert_eq!(parsed_own.to_json().unwrap(), canonical);
    }

    #[test]
    fn rfc3339_roundtrip_matches_format_instant() {
        let ts = "2026-11-30T12:34:56.789Z";
        let ms = parse_rfc3339_ms(ts).expect("parse timestamp");
        assert_eq!(crate::memory::format_instant(ms), ts);
        assert_eq!(parse_rfc3339_ms("2026-11-30T14:34:56.789+02:00"), Some(ms));
        assert_eq!(parse_rfc3339_ms("2026-11-30T10:34:56.789-02:00"), Some(ms));
        assert!(parse_rfc3339_ms("2026-11-30T12:34:56Z").is_some());
        assert!(parse_rfc3339_ms("not-a-timestamp").is_none());
        // Signed fields inside date/time components must be rejected.
        assert!(parse_rfc3339_ms("2026-11-30T+1:00:00Z").is_none());
        assert!(parse_rfc3339_ms("2026-11-30T12:-1:00Z").is_none());
        // Non-ASCII UTF-8 strings must return None without panicking on byte slicing.
        assert!(parse_rfc3339_ms("2026-11-30T12:34:56éZ").is_none());
        assert!(parse_rfc3339_ms("2026-11-30T12:34:56🦀").is_none());
        assert!(parse_rfc3339_ms("éééééééééééééééééééé").is_none());
    }
}
