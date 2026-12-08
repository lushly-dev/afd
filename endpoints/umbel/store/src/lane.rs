//! The record lane's shared types (records host specification, sections 2, 6.5, 7, 8 and 11.1;
//! D159 to D165): a declared record kind, what a put extracts from a body, standing and its label,
//! and the queries and answers of finding and matching.
//!
//! The host, the SDK and every backend name these types. [`extract`], [`normalise`] and the
//! functions of [`score`] are pure, so every backend refuses alike and scores alike, as
//! [`check_record`](crate::check_record) does. Nothing here reads a store.

mod batch;
mod bindings;
mod extract;
mod normalise;
mod query;
mod reader;
pub mod score;

pub use reader::{derivation_refused, refuse_derivation};
use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::canonical::{ContentHash, canonical_json};
use crate::document::{DocId, Record, RecordMeta, Rev, check_identifier, is_slug};
use crate::embed::ModelId;
use crate::envelope::Assurance;
use crate::error::{Result, StoreError};
use crate::memory::MemoryFlag;

pub use batch::{DeclaredPutItem, refuses_one_put};
pub use bindings::{
    ResolvedStaleBindings, lookup_affirmed_wording, resolve_stale_bindings, text_only_extract,
};
pub use extract::{Extracted, extract};
pub use normalise::{match_digest, normalise};
pub use query::{Cursor, FindPlan, MatchPlan, MatchText, TextPlan};

/// The most record kinds one manifest declares.
pub const MAX_RECORD_KINDS: usize = 16;
/// The most text pointers a declaration names.
pub const MAX_TEXT_POINTERS: usize = 4;
/// The most key pointers a declaration names.
pub const MAX_KEY_POINTERS: usize = 16;
/// The longest pointer, in bytes.
pub const MAX_POINTER_BYTES: usize = 128;
/// The longest value at a text pointer, in bytes of UTF-8 (16 KiB).
pub const MAX_LANE_TEXT_BYTES: usize = 16 * 1024;
/// The most values at one key pointer.
pub const MAX_KEY_VALUES: usize = 64;
/// The longest value at a key pointer, in bytes.
pub const MAX_KEY_VALUE_BYTES: usize = 256;
/// The most unit numbers an evidence names.
pub const MAX_EVIDENCE_UNITS: usize = 256;
/// The most target records a declared put may inherit access from (D169, #3417).
pub const MAX_ACCESS_REFS: usize = 16;
/// The most records a find returns in one page.
pub const MAX_FIND_LIMIT: u32 = 200;
/// The longest text query of a find, in characters.
pub const MAX_FIND_QUERY_CHARS: usize = 1024;
/// The most key filters a find or a match holds.
pub const MAX_KEY_FILTERS: usize = 8;
/// The most texts one match takes.
pub const MAX_MATCH_TEXTS: usize = 64;
/// The most nearest records a text gets.
pub const MAX_MATCH_K: u32 = 20;
/// The most ids a match excludes.
pub const MAX_MATCH_EXCLUDE: usize = 64;
/// The most identical records a text gets.
pub const MAX_IDENTICAL: usize = 8;
/// The most postings the gather of one text reads (section 8.2, step 3).
pub const GATHER_POSTINGS: u64 = 20_000;
/// The most postings a kind may hold, over all its text fields, for a match or a ranked find to
/// read it: past this every match and every ranked find of the kind is refused, whoever calls
/// and whatever it asks (section 8.2, after step B4's reviews). It is compared with a count the
/// store keeps, never with a scan.
pub const MATCH_POSTINGS: u64 = 4_000_000;
/// How many candidates a text keeps for the second direction (section 8.2, step 5).
pub const MATCH_POOL: usize = 64;
/// The design bound of one kind in one space, in records.
pub const LANE_DESIGN_RECORDS: u64 = 100_000;
/// How many records one transaction of a rebuild writes (section 12.1, step 1.3).
pub const REINDEX_CHUNK: usize = 1_000;
/// The most terms one statement counts (section 8.2).
pub const STAT_TERMS: usize = 500;
/// The version of the identical digest's normalisation (section 8.1).
pub const NORMALISATION_VERSION: u32 = 1;

/// The bounds a backend's lane works under. [`LaneLimits::default`] is this specification's
/// constants, which every served store uses; the conformance suite lowers them for the cases that
/// must pass a bound with a handful of records (section 15.1, amended in step B2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaneLimits {
    /// [`GATHER_POSTINGS`].
    pub gather_postings: u64,
    /// [`MATCH_POSTINGS`].
    pub match_postings: u64,
    /// [`REINDEX_CHUNK`]; at least 1.
    pub reindex_chunk: usize,
}

impl Default for LaneLimits {
    fn default() -> Self {
        Self {
            gather_postings: GATHER_POSTINGS,
            match_postings: MATCH_POSTINGS,
            reindex_chunk: REINDEX_CHUNK,
        }
    }
}

/// The most member names a pointer holds.
const MAX_POINTER_MEMBERS: usize = 4;
/// The longest member name of a pointer, in bytes.
const MAX_POINTER_MEMBER_BYTES: usize = 64;

/// A path into a record's body: `/` followed by one to four member names joined by `/`, each
/// `^[A-Za-z_][A-Za-z0-9_]{0,63}$`, at most [`MAX_POINTER_BYTES`] bytes in all. It names object
/// members only, with no array index and no `~` escape: a subset of RFC 6901 that needs no
/// unescaping.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Pointer(String);

impl Pointer {
    /// Parse a pointer.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming the rule. The message never holds the text.
    pub fn parse(text: &str) -> Result<Self> {
        let valid = text.len() <= MAX_POINTER_BYTES
            && text.strip_prefix('/').is_some_and(|members| {
                members.split('/').count() <= MAX_POINTER_MEMBERS
                    && members.split('/').all(is_member)
            });
        if valid {
            Ok(Self(text.to_owned()))
        } else {
            Err(StoreError::invalid(format!(
                "a pointer is / followed by 1 to {MAX_POINTER_MEMBERS} member names joined by /, each matching ^[A-Za-z_][A-Za-z0-9_]{{0,63}}$, at most {MAX_POINTER_BYTES} bytes in all"
            )))
        }
    }

    /// The text form.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The value the pointer names in `body`, or `None` when a member on the way is absent or
    /// is not an object's.
    #[must_use]
    pub fn get<'a>(&self, body: &'a Value) -> Option<&'a Value> {
        self.0
            .split('/')
            .skip(1)
            .try_fold(body, |value, member| value.as_object()?.get(member))
    }
}

impl fmt::Display for Pointer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// `^[A-Za-z_][A-Za-z0-9_]{0,63}$`.
fn is_member(text: &str) -> bool {
    let mut chars = text.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && text.len() <= MAX_POINTER_MEMBER_BYTES
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// One declared record kind, `[[records]]` of a manifest (section 2, D159).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordDecl {
    /// The kind, `^[a-z][a-z0-9-]{0,62}$`.
    pub kind: String,
    /// Whether the kind's records are standing records (D157).
    pub standing: bool,
    /// The text pointers, whose strings are indexed by words; at most [`MAX_TEXT_POINTERS`].
    pub text: Vec<Pointer>,
    /// The key pointers, whose values are filtered on exactly; at most [`MAX_KEY_POINTERS`].
    pub keys: Vec<Pointer>,
    /// The match field, as an index into `text`.
    pub matched: Option<usize>,
}

impl RecordDecl {
    /// Section 2's rules for one declaration: the kind's shape, the counts, distinct pointers,
    /// no pointer both a text and a key, a standing kind's text, a match field among the text
    /// pointers, and something declared.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming the rule.
    pub fn check(&self) -> Result<()> {
        if !is_slug(&self.kind) {
            return Err(StoreError::invalid(
                "a declared record kind must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        if self.text.len() > MAX_TEXT_POINTERS {
            return Err(StoreError::invalid(format!(
                "a declared kind names at most {MAX_TEXT_POINTERS} text pointers"
            )));
        }
        if self.keys.len() > MAX_KEY_POINTERS {
            return Err(StoreError::invalid(format!(
                "a declared kind names at most {MAX_KEY_POINTERS} key pointers"
            )));
        }
        if let Some(twice) = repeated(&self.text) {
            return Err(StoreError::invalid(format!(
                "the text pointer {twice} is named twice"
            )));
        }
        if let Some(twice) = repeated(&self.keys) {
            return Err(StoreError::invalid(format!(
                "the key pointer {twice} is named twice"
            )));
        }
        if let Some(both) = self.keys.iter().find(|key| self.text.contains(key)) {
            return Err(StoreError::invalid(format!(
                "the pointer {both} is both a text pointer and a key pointer"
            )));
        }
        if self.standing && self.text.is_empty() {
            return Err(StoreError::invalid(
                "a standing kind needs at least one text pointer",
            ));
        }
        if self.matched.is_some_and(|index| index >= self.text.len()) {
            return Err(StoreError::invalid(
                "the match field must be one of the text pointers",
            ));
        }
        if self.text.is_empty() && self.keys.is_empty() {
            return Err(StoreError::invalid(
                "the declaration declares nothing: give text, keys or standing",
            ));
        }
        Ok(())
    }

    /// The match field's pointer, if the declaration names one.
    #[must_use]
    pub fn match_pointer(&self) -> Option<&Pointer> {
        self.matched.and_then(|index| self.text.get(index))
    }

    /// The declaration as JSON: `{ "keys", "kind", "match", "standing", "text" }`, pointers as
    /// strings in declaration order and `match` the match field's pointer or `null`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        fn pointers(list: &[Pointer]) -> Vec<&str> {
            list.iter().map(Pointer::as_str).collect()
        }
        json!({
            "keys": pointers(&self.keys),
            "kind": self.kind,
            "match": self.match_pointer().map(Pointer::as_str),
            "standing": self.standing,
            "text": pointers(&self.text),
        })
    }

    /// Read [`RecordDecl::to_json`]'s form back, as a store keeps it and an archive carries it,
    /// and check it ([`RecordDecl::check`]).
    ///
    /// # Errors
    /// [`StoreError::Invalid`] when a member is missing or of the wrong type, the match pointer
    /// is not among the text pointers, or the declaration breaks a rule of section 2.
    pub fn from_json(value: &Value) -> Result<Self> {
        fn pointers(value: &Value, member: &str) -> Result<Vec<Pointer>> {
            value
                .get(member)
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    StoreError::invalid(format!("a declaration's `{member}` must be an array"))
                })?
                .iter()
                .map(|item| {
                    item.as_str().map_or_else(
                        || {
                            Err(StoreError::invalid(format!(
                                "a declaration's `{member}` holds only pointers"
                            )))
                        },
                        Pointer::parse,
                    )
                })
                .collect()
        }
        let kind = value
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| StoreError::invalid("a declaration's `kind` must be a string"))?;
        let standing = value
            .get("standing")
            .and_then(Value::as_bool)
            .ok_or_else(|| StoreError::invalid("a declaration's `standing` must be a boolean"))?;
        let text = pointers(value, "text")?;
        let keys = pointers(value, "keys")?;
        let matched = match value.get("match") {
            None | Some(Value::Null) => None,
            Some(Value::String(pointer)) => {
                let pointer = Pointer::parse(pointer)?;
                Some(text.iter().position(|p| *p == pointer).ok_or_else(|| {
                    StoreError::invalid("a declaration's `match` must be one of its text pointers")
                })?)
            }
            Some(_) => {
                return Err(StoreError::invalid(
                    "a declaration's `match` must be a pointer or null",
                ));
            }
        };
        let decl = Self {
            kind: kind.to_owned(),
            standing,
            text,
            keys,
            matched,
        };
        decl.check()?;
        Ok(decl)
    }

    /// `sha256:` of the canonical JSON of [`RecordDecl::to_json`]: what a store keeps to tell a
    /// changed declaration.
    #[must_use]
    pub fn hash(&self) -> ContentHash {
        ContentHash::of(canonical_json(&self.to_json()).as_bytes())
    }
}

/// The first pointer of `list` that an earlier entry already names.
fn repeated(list: &[Pointer]) -> Option<&Pointer> {
    list.iter()
        .enumerate()
        .find(|(index, pointer)| list[..*index].contains(pointer))
        .map(|(_, pointer)| pointer)
}

/// What a standing record is read as (D157, D161). Computed at each read, never stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Standing {
    /// Neither affirmed nor attested.
    Unverified,
    /// The wording is whole units, word for word, of a document that is the person's own now.
    Attested,
    /// The space's person affirmed the wording.
    Affirmed,
}

impl Standing {
    /// The wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unverified => "unverified",
            Self::Attested => "attested",
            Self::Affirmed => "affirmed",
        }
    }
}

/// What a put may say about where a wording came from (D161).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evidence {
    /// The cited document.
    pub doc: DocId,
    /// The content the plugin compared with.
    pub doc_hash: ContentHash,
    /// The cited units: 1 to [`MAX_EVIDENCE_UNITS`], each at least 1, ascending, distinct.
    pub units: Vec<u32>,
    /// The plugin's rule and its version, `^[a-z][a-z0-9-]{0,62}/[0-9]{1,6}$`, such as
    /// `sentences/1`.
    pub rule: String,
    /// The speaker the plugin's check used: 1 to 128 characters, no control character.
    pub speaker: Option<String>,
    /// Whether the plugin found the wording to be exactly those units.
    pub verbatim: bool,
}

/// The longest speaker, in characters.
pub const MAX_SPEAKER_CHARS: usize = 128;

/// A speaker's shape (sections 3 and 11.1): 1 to 128 characters, no control character.
#[must_use]
pub fn is_speaker(text: &str) -> bool {
    (1..=MAX_SPEAKER_CHARS).contains(&text.chars().count()) && !text.chars().any(char::is_control)
}

impl Evidence {
    /// The evidence's shape (section 11.1), before anything is read: a document id, 1 to
    /// [`MAX_EVIDENCE_UNITS`] unit numbers of at least 1 in ascending order, a rule
    /// `<name>/<version>` and a speaker of 1 to 128 characters. Whether the document is stored
    /// with that content hash, and readable by the writer, is the store's check in the put's
    /// transaction.
    ///
    /// # Errors
    /// [`StoreError::EvidenceInvalid`], naming the rule and never a value.
    pub fn check(&self) -> Result<()> {
        let refuse = |rule: &str| Err(StoreError::EvidenceInvalid(rule.to_owned()));
        if crate::document::check_identifier("a document id", &self.doc).is_err() {
            return refuse(
                "doc must be a document id of 1 to 512 bytes without a control character",
            );
        }
        if self.units.is_empty() || self.units.len() > MAX_EVIDENCE_UNITS {
            return refuse("units must hold 1 to 256 unit numbers");
        }
        if self.units[0] == 0 || self.units.windows(2).any(|pair| pair[0] >= pair[1]) {
            return refuse("units must be at least 1, ascending and distinct");
        }
        let rule_ok = self.rule.split_once('/').is_some_and(|(name, version)| {
            is_slug(name)
                && (1..=6).contains(&version.len())
                && version.bytes().all(|byte| byte.is_ascii_digit())
        });
        if !rule_ok {
            return refuse("rule must be <name>/<version>, such as sentences/1");
        }
        if self
            .speaker
            .as_deref()
            .is_some_and(|text| !is_speaker(text))
        {
            return refuse("speaker must be 1 to 128 characters without a control character");
        }
        Ok(())
    }
}

/// A reference to another record in the same namespace and space from which a newly put declared
/// record inherits its access set (D169, #3417).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct RecordRef {
    /// The target record's kind.
    pub kind: String,
    /// The target record's id.
    pub id: String,
}

impl RecordRef {
    /// Build a record reference.
    #[must_use]
    pub fn new(kind: impl Into<String>, id: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            id: id.into(),
        }
    }

    /// Check the reference's shape without reading a store.
    ///
    /// # Errors
    /// [`StoreError::AccessTargetInvalid`] naming the rule, never a value.
    pub fn check(&self) -> Result<()> {
        if !is_slug(&self.kind) {
            return Err(StoreError::AccessTargetInvalid(
                "target kind must be a valid slug".to_owned(),
            ));
        }
        check_identifier("a record id", &self.id).map_err(|_| {
            StoreError::AccessTargetInvalid("target id is not a valid record id".to_owned())
        })?;
        Ok(())
    }
}

/// Check a list of access-inheritance targets' shape and bound without reading a store.
///
/// # Errors
/// [`StoreError::AccessTargetInvalid`] naming the rule, never a value.
pub fn check_access_refs(refs: &[RecordRef]) -> Result<()> {
    if refs.len() > MAX_ACCESS_REFS {
        return Err(StoreError::AccessTargetInvalid(format!(
            "at most {MAX_ACCESS_REFS} access targets may be named"
        )));
    }
    for target in refs {
        target.check()?;
    }
    Ok(())
}

/// What the host adds to a declared put. The default is none of it: no evidence, no flag, no
/// model, no quota and no access-inheritance targets.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LaneWrite {
    /// The record's evidence; `None` leaves the stored evidence.
    pub evidence: Option<Evidence>,
    /// The scan's findings on the text values.
    pub flags: Vec<MemoryFlag>,
    /// The space's loaded model, if any.
    pub model: Option<ModelId>,
    /// The writer's records quota (D212), which the host always passes; `None` checks no limit,
    /// for tools and tests. The record is charged to its envelope's `principal` either way.
    pub quota: Option<RecordQuota>,
    /// Records in the same namespace and space that a newly created record is about (D169,
    /// #3417). When non-empty, the store verifies every target exists and is readable by the
    /// writer inside the write transaction, and gives a new record the meet of their stored
    /// access sets (falling back to the writer's principal when empty or unreadable by the
    /// writer). An existing record keeps its stored access set unchanged.
    pub inherit_access_from: Vec<RecordRef>,
}

/// The records write quota of one principal in one declared kind (records host specification,
/// section 4.2, D212): workspace configuration version 8's `limits.kind_records` and
/// `limits.kind_postings`.
///
/// A record is **charged** to the `principal` of its stored envelope, the effective principal of
/// its latest put, with its postings: its rows of the lane's terms, the count the match bound
/// sums (section 8.2). A rewrite by another principal moves the whole charge to it. A record
/// whose envelope names no principal is charged to no one.
///
/// A put is refused, with [`StoreError::RecordQuotaExceeded`] and nothing written, when it
/// would leave its principal past a limit **and** would add to that principal's use of it. So a
/// put that keeps or shrinks what its principal holds is always admitted, even past a limit a
/// deployer lowered. A rebuild ([`crate::DocumentStore::reindex_records`]) is no principal's
/// write: it sets every charge from the record's envelope and its terms, and refuses nothing.
/// The check is made inside the put's own transaction, serialised against every other put by
/// the same principal to the same kind, so two puts at once never both pass on one reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecordQuota {
    /// The most records of the kind charged to one principal.
    pub records: u64,
    /// The most postings of the kind charged to one principal.
    pub postings: u64,
}

/// Which limit of a [`RecordQuota`] a put met.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RecordQuotaLimit {
    /// [`RecordQuota::records`].
    Records,
    /// [`RecordQuota::postings`].
    Postings,
}

impl RecordQuotaLimit {
    /// The configuration key's spelling, under `[limits]`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Records => "kind_records",
            Self::Postings => "kind_postings",
        }
    }
}

/// What one principal is charged in a kind, and what a put would make it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct QuotaUse {
    /// Records charged.
    pub records: u64,
    /// Postings charged.
    pub postings: u64,
}

impl RecordQuota {
    /// No limit at all: mode `none`'s quota for a key not set, and for tools.
    #[must_use]
    pub fn unlimited() -> Self {
        Self {
            records: u64::MAX,
            postings: u64::MAX,
        }
    }

    /// The limit a put that takes a principal from `before` to `after` meets, if any: one it
    /// leaves passed and adds to. Records are checked first.
    #[must_use]
    pub fn refuses(&self, before: QuotaUse, after: QuotaUse) -> Option<RecordQuotaLimit> {
        if after.records > self.records && after.records > before.records {
            return Some(RecordQuotaLimit::Records);
        }
        if after.postings > self.postings && after.postings > before.postings {
            return Some(RecordQuotaLimit::Postings);
        }
        None
    }
}

/// What a declared put answers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeclaredPut {
    /// The record as written.
    pub meta: RecordMeta,
    /// The match digest to embed for, when the record has no vector for the write's model.
    pub embed: Option<[u8; 32]>,
    /// The record's stored access set, sorted: the put's for a new record, the kept one for a
    /// record that exists. The host gives the writing call's event no wider readers (#3296).
    pub access: Vec<String>,
}

/// A collection configured as the person's own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnCollection {
    /// The collection id.
    pub id: String,
    /// Which part of each document is the person's, when the collection names one.
    pub speaker: Option<String>,
}

/// What the host derives from the configuration for one call. Only the host builds one: it is
/// how the deployer's configuration reaches a read, and nothing a call passes is in it but the
/// standings the call asked to be narrowed to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StandingView {
    /// The space's own collections.
    pub own: Vec<OwnCollection>,
    /// The space's collections a command can write files into.
    pub command_writable: Vec<String>,
    /// The principal strings the space's one person decides as: the configured person, and the
    /// principal it stands for. A decision affirms, and a mark counts, only when it was made by
    /// one of them, so a space whose person changes sets the former person's decisions aside.
    /// Empty when the space has no person: nothing reads affirmed and no mark counts.
    pub person: Vec<String>,
    /// The standings the call admits (section 6.6's `admitted`).
    pub admit: Vec<Standing>,
    /// The assurance levels an admitted affirmation may have been made at: the space's
    /// `verified_levels` for a call that asks for verified content only (the Ideas host-review
    /// specification, section 6.5), so a decision on the local page is left out unless the
    /// deployer lists `local`. Empty admits an affirmation at any level, as every other read
    /// does. A record affirmed at a level not listed is admitted at no standing: it is neither
    /// affirmed for the call nor read as attested or unverified in its place.
    pub levels: Vec<String>,
}

/// How a document is the person's own.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OwnBasis {
    /// Its collection is configured `own`.
    Collection,
    /// The person marked it.
    Marked,
}

impl OwnBasis {
    /// The wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Collection => "collection",
            Self::Marked => "marked",
        }
    }
}

/// The decision that affirms a record now, as its reader may see it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Affirmation {
    /// When, ISO 8601 UTC.
    pub at: String,
    /// The level the person was proven at: `terminal`, `verified` or `local`.
    pub level: String,
    /// Who decided and how they were proven; `None` for a reader who is neither the operator
    /// nor the space's person. A store answers it whole; the host withholds it.
    pub seen: Option<AffirmationSeen>,
}

/// What a label shows of a decision to the operator and to the space's person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AffirmationSeen {
    /// The person's effective principal.
    pub by: String,
    /// How the person was proven, whole: for a decision on the person page it names the
    /// identity namespace, the login's time and its `acr`.
    pub assurance: Assurance,
}

/// The source that attests a record, as its reader may see it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabelSource {
    /// How the cited document is the person's own; `collection` when both hold.
    pub basis: OwnBasis,
    /// The rest; `None` when the reader may not read the document.
    pub seen: Option<SourceSeen>,
}

/// What a label shows of a cited document its reader may read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceSeen {
    /// The cited document.
    pub doc: DocId,
    /// The cited content.
    pub content_hash: ContentHash,
    /// The speaker the plugin's check used.
    pub speaker: Option<String>,
    /// The cited units.
    pub units: Vec<u32>,
    /// The plugin's rule and its version.
    pub rule: String,
    /// When the host stored that content: the document version's envelope `observedAt`.
    pub stored_at: String,
    /// The document's own `generated.at`, when its frontmatter states one.
    pub generated_at: Option<String>,
}

/// The label the host computes for a standing record at each read (section 6.5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StandingLabel {
    /// The standing.
    pub standing: Standing,
    /// For an affirmed record, its decision.
    pub affirmed: Option<Affirmation>,
    /// The source, when the record is attested by one, affirmed or not.
    pub source: Option<LabelSource>,
}

impl StandingLabel {
    /// The label as section 6.5 writes it: `source` one flat object, with `null` for each member
    /// of a document the reader may not read.
    #[must_use]
    pub fn to_json(&self) -> Value {
        // A reader who is neither the operator nor the person sees when and at what level,
        // and nothing of who.
        let affirmed = self.affirmed.as_ref().map(|affirmed| {
            let seen = affirmed.seen.as_ref();
            json!({
                "by": seen.map(|seen| &seen.by),
                "at": affirmed.at,
                "assurance": match seen {
                    Some(seen) => json!(seen.assurance),
                    None => json!({ "level": affirmed.level }),
                },
            })
        });
        let source = self.source.as_ref().map(|source| {
            let seen = source.seen.as_ref();
            json!({
                "doc": seen.map(|seen| &seen.doc),
                "contentHash": seen.map(|seen| &seen.content_hash),
                "basis": source.basis.as_str(),
                "speaker": seen.and_then(|seen| seen.speaker.as_ref()),
                "units": seen.map(|seen| &seen.units),
                "rule": seen.map(|seen| &seen.rule),
                "storedAt": seen.map(|seen| &seen.stored_at),
                "generatedAt": seen.and_then(|seen| seen.generated_at.as_ref()),
            })
        });
        json!({
            "standing": self.standing,
            "affirmed": affirmed,
            "source": source,
        })
    }
}

/// A declared record as every lane service returns it.
#[derive(Debug, Clone, PartialEq)]
pub struct LaneRecord {
    /// The record.
    pub record: Record,
    /// When the record was first put: that put's envelope `observedAt`.
    pub created_at: String,
    /// The scan's findings on its text values.
    pub flags: Vec<MemoryFlag>,
    /// The label; `None` for a kind without standing.
    pub label: Option<StandingLabel>,
}

impl LaneRecord {
    /// The record's own members plus three under the host's prefix (section 6.5):
    /// `dev.umbel/createdAt`, `dev.umbel/flags` and `dev.umbel/standing`, which is `null` for a
    /// kind without standing.
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "ns": self.record.ns,
            "kind": self.record.kind,
            "id": self.record.id,
            "rev": self.record.rev,
            "contentHash": self.record.content_hash,
            "body": self.record.body,
            "envelope": self.record.envelope,
            "dev.umbel/createdAt": self.created_at,
            "dev.umbel/flags": flag_names(&self.flags),
            "dev.umbel/standing": self.label.as_ref().map(StandingLabel::to_json),
        })
    }
}

/// The wire spellings of scan findings.
fn flag_names(flags: &[MemoryFlag]) -> Vec<&'static str> {
    flags.iter().map(|flag| flag.as_str()).collect()
}

impl StandingView {
    /// Whether the view admits `standing`.
    #[must_use]
    pub fn admits(&self, standing: Standing) -> bool {
        self.admit.contains(&standing)
    }
}

/// One key filter: a record passes when one of its values at `key` is in `any`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyFilter {
    /// A key pointer of the declaration.
    pub key: Pointer,
    /// 1 to [`MAX_KEY_VALUES`] values.
    pub any: Vec<String>,
}

/// The order of a find's page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FindOrder {
    /// By id ascending, in the byte order of its UTF-8.
    Id,
    /// By first put, newest first, then id.
    Recent,
    /// By the words score of the text query; needs `text`.
    Rank,
}

impl FindOrder {
    /// The wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Id => "id",
            Self::Recent => "recent",
            Self::Rank => "rank",
        }
    }
}

/// A find's text query: plain text, no syntax.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextQuery {
    /// 1 to [`MAX_FIND_QUERY_CHARS`] characters.
    pub query: String,
    /// Text pointers of the declaration; empty means all of them.
    pub fields: Vec<Pointer>,
}

/// A find over one declared kind (section 7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordFind {
    /// A declared kind of the instance.
    pub kind: String,
    /// At most [`MAX_KEY_FILTERS`] filters; a record passes when it passes every one.
    pub keys: Vec<KeyFilter>,
    /// The standings asked for; empty asks for all the call admits.
    pub standings: Vec<Standing>,
    /// Whether the call asks for verified content only (section 6.6).
    pub verified_only: bool,
    /// The text query.
    pub text: Option<TextQuery>,
    /// The order; `rank` needs `text`.
    pub order: FindOrder,
    /// The `next` of the page before, for the same query.
    pub after: Option<String>,
    /// 1 to [`MAX_FIND_LIMIT`].
    pub limit: u32,
    /// Whether to count.
    pub total: bool,
}

/// One page of a find.
#[derive(Debug, Clone, PartialEq)]
pub struct FindPage {
    /// The records, in the query's order.
    pub items: Vec<LaneRecord>,
    /// The cursor of the next page, opaque to the caller.
    pub next: Option<String>,
    /// How many records pass, when asked.
    pub total: Option<u64>,
    /// The standings the host applied.
    pub admitted: Vec<Standing>,
    /// Under order `rank` only: some records that hold the query's rarest term were not ranked.
    pub cut: bool,
}

/// A match of up to [`MAX_MATCH_TEXTS`] texts against one declared kind (section 8).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordMatch {
    /// A declared kind with a match field.
    pub kind: String,
    /// 1 to [`MAX_MATCH_TEXTS`] texts, each 1 byte to [`MAX_LANE_TEXT_BYTES`].
    pub texts: Vec<String>,
    /// 1 to [`MAX_MATCH_K`]: the most nearest records a text gets.
    pub k: u32,
    /// Key filters, as a find's.
    pub keys: Vec<KeyFilter>,
    /// The standings asked for.
    pub standings: Vec<Standing>,
    /// Whether the call asks for verified content only.
    pub verified_only: bool,
    /// At most [`MAX_MATCH_EXCLUDE`] ids left out of both lists and out of the statistics.
    pub exclude: Vec<String>,
}

/// The incoming texts' unit vectors, one per text, which the host computed.
#[derive(Debug, Clone, PartialEq)]
pub struct MatchVectors {
    /// The model that made them.
    pub model: ModelId,
    /// `w` of the fused score: the space's `meaning.weight`.
    pub weight: f64,
    /// One vector of length 1 per text, in order.
    pub vectors: Vec<Vec<f32>>,
}

/// One record a match found.
#[derive(Debug, Clone, PartialEq)]
pub struct MatchHit {
    /// The record's id.
    pub id: String,
    /// Its revision.
    pub rev: Rev,
    /// The value of its match field.
    pub text: String,
    /// The scan's findings on its text values.
    pub flags: Vec<MemoryFlag>,
    /// Its label; `None` for a kind without standing.
    pub label: Option<StandingLabel>,
    /// The words score, at four places; `None` in `identical`.
    pub words: Option<f64>,
    /// The meaning score, at four places, when the lane served one.
    pub meaning: Option<f64>,
    /// The fused score, at four places; `None` in `identical`.
    pub fused: Option<f64>,
}

/// What one text matched.
#[derive(Debug, Clone, PartialEq)]
pub struct MatchResult {
    /// The records whose match field is identical, by id; at most [`MAX_IDENTICAL`].
    pub identical: Vec<MatchHit>,
    /// The nearest records, by `fused` descending, then id; at most `k`.
    pub nearest: Vec<MatchHit>,
    /// Some records that hold the text's rarest term were not candidates.
    pub cut: bool,
}

/// Whether a match's scores hold meaning.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MeaningState {
    /// Every hit was scored with this model's vectors.
    Served(ModelId),
    /// No model is configured, or its gate has not passed.
    Off,
    /// A record the reader may read has no vector for the model; scored by words alone.
    Incomplete,
    /// The incoming texts could not be embedded; scored by words alone.
    Failed,
}

/// A match's answer.
#[derive(Debug, Clone, PartialEq)]
pub struct MatchPage {
    /// One result per text, in order.
    pub results: Vec<MatchResult>,
    /// The standings the host applied.
    pub admitted: Vec<Standing>,
    /// Whether the scores hold meaning.
    pub meaning: MeaningState,
}

/// A person's decision on a standing record.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Decision {
    /// The wording is the person's.
    Affirm,
    /// Take an affirmation back.
    Withdraw,
}

impl Decision {
    /// The stored spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Affirm => "affirm",
            Self::Withdraw => "withdraw",
        }
    }
}

/// A decision as the host hands it to the store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordDecision {
    /// Affirm or withdraw.
    pub decision: Decision,
    /// The person's effective principal.
    pub by: String,
    /// When, ISO 8601 UTC.
    pub at: String,
    /// How the person was proven.
    pub assurance: Assurance,
    /// The call's trace id.
    pub trace_id: Option<String>,
}

impl RecordDecision {
    /// What every backend refuses of a decision before it reads anything: a principal, a time
    /// and one of the two assurances the person gate records.
    ///
    /// # Errors
    /// [`StoreError::Invalid`].
    pub fn check(&self) -> Result<()> {
        check_decider(&self.by, &self.at, &self.assurance)
    }
}

/// The envelope version whose assurances a decision or a mark may record: version 4's,
/// `terminal`, `verified` and `local` (the Ideas host-review specification, step H3), and
/// `declared` with its evidence (the auth profiles specification, 6.3). A decision is a row of
/// the record lane, never an envelope, so recording `local` or `declared` changes no envelope.
pub(crate) const DECISION_ASSURANCE_VERSION: u32 =
    crate::envelope::LOCAL_ASSURANCE_ENVELOPE_VERSION;

/// Who decided, when and how: the three members a decision and a mark share.
fn check_decider(by: &str, at: &str, assurance: &Assurance) -> Result<()> {
    if by.is_empty() || by.chars().any(char::is_control) {
        return Err(StoreError::invalid(
            "a decision names the person who made it",
        ));
    }
    if at.is_empty() || at.chars().any(char::is_control) {
        return Err(StoreError::invalid("a decision names when it was made"));
    }
    if !assurance.is_valid(DECISION_ASSURANCE_VERSION) {
        return Err(StoreError::invalid(
            "a decision's assurance must be the terminal's, the person page's (verified, or declared with its evidence), the local page's or the embedder's",
        ));
    }
    Ok(())
}

/// What a decision did (section 6.1): the record's label after it, and the revision it took.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decided {
    /// The record's label now, whatever a read would admit.
    pub label: StandingLabel,
    /// The revision the decision took; `None` when it wrote nothing: an affirmation of a record
    /// already affirmed, or a withdrawal from one that is not.
    pub rev: Option<Rev>,
    /// The record's stored access set, sorted, which the host gives the deciding call's event no
    /// wider readers than (#3296).
    pub access: Vec<String>,
}

/// What a mark did (section 6.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Marked {
    /// The revision the mark holds: the one this call took, or the stored one when the mark
    /// changed nothing.
    pub rev: Rev,
    /// Whether this call took that revision.
    pub wrote: bool,
}

/// A person's mark that a document is their own, as the host hands it to the store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnMark {
    /// The document.
    pub doc: DocId,
    /// The content the person was shown.
    pub doc_hash: ContentHash,
    /// Which part of the document is the person's, when they name one.
    pub speaker: Option<String>,
    /// The person's effective principal.
    pub by: String,
    /// When, ISO 8601 UTC.
    pub at: String,
    /// How the person was proven.
    pub assurance: Assurance,
    /// The call's trace id.
    pub trace_id: Option<String>,
}

impl OwnMark {
    /// What every backend refuses of a mark before it reads anything: a document id, a speaker
    /// of 1 to 128 characters, and who marked, when and how.
    ///
    /// # Errors
    /// [`StoreError::Invalid`].
    pub fn check(&self) -> Result<()> {
        crate::document::check_identifier("a document id", &self.doc)?;
        if self
            .speaker
            .as_deref()
            .is_some_and(|text| !is_speaker(text))
        {
            return Err(StoreError::invalid(
                "a mark's speaker must be 1 to 128 characters without a control character",
            ));
        }
        check_decider(&self.by, &self.at, &self.assurance)
    }
}

/// How a document is the person's own now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnInfo {
    /// By collection or by mark; `collection` when both hold.
    pub basis: OwnBasis,
    /// The speaker the collection or the mark names.
    pub speaker: Option<String>,
    /// The document's current content hash.
    pub content_hash: ContentHash,
    /// When the host stored that content.
    pub stored_at: String,
    /// The document's own `generated.at`, when it states one.
    pub generated_at: Option<String>,
}

/// Whether a kind's lane can be served.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LaneState {
    /// The lane is the declaration's.
    Ready,
    /// The lane must be rebuilt, or is being rebuilt.
    Stale,
}

/// What a store holds for one declared kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaneStatus {
    /// Ready or stale.
    pub state: LaneState,
    /// The stored declaration's canonical JSON, if any.
    pub stored: Option<String>,
    /// Records affirmed now.
    pub affirmed: u64,
    /// Evidence rows.
    pub evidence: u64,
    /// Records of the kind.
    pub records: u64,
    /// Of those, without a lane row.
    pub unindexed: u64,
    /// Records with a match value.
    pub with_match: u64,
    /// Postings held by the kind across all its text fields.
    pub postings: u64,
    /// The most records charged to any one principal in the kind (D212), naming none.
    pub most_records: u64,
    /// The most postings charged to any one principal in the kind (D212), naming none. Taken
    /// apart from `most_records`: the two may be two principals'.
    pub most_postings: u64,
    /// Vectors, by model id.
    pub vectors: BTreeMap<String, u64>,
}

/// What a rebuild of one kind's lane did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReindexReport {
    /// Records of the kind.
    pub records: u64,
    /// Of those, left without a lane row.
    pub unindexed: u64,
    /// Records whose wording was not the one their lane row held: each lost its affirmation,
    /// its evidence and its vectors, if it had any.
    pub wordings_changed: u64,
    /// The generation moved while the rebuild ran: the kind is still stale.
    pub superseded: bool,
    /// Vectors written.
    pub vectors_written: u64,
    /// Vectors of other models removed.
    pub vectors_removed: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envelope::Envelope;

    fn pointer(text: &str) -> Pointer {
        Pointer::parse(text).unwrap()
    }

    fn decl() -> RecordDecl {
        RecordDecl {
            kind: "note".to_owned(),
            standing: true,
            text: vec![pointer("/statement")],
            keys: vec![pointer("/bed"), pointer("/tags"), pointer("/source")],
            matched: Some(0),
        }
    }

    #[test]
    fn a_pointer_names_one_to_four_object_members() {
        for ok in ["/a", "/statement", "/_a/B_2", "/a/b/c/d"] {
            assert_eq!(pointer(ok).as_str(), ok);
        }
        let longest = format!("/{}", "a".repeat(64));
        assert!(Pointer::parse(&longest).is_ok());
        for bad in [
            "",
            "/",
            "a",
            "a/b",
            "/a/",
            "//a",
            "/a/b/c/d/e",
            "/0",
            "/a-b",
            "/a~1b",
            "/a b",
            "/é",
            "/a/0",
        ] {
            assert!(Pointer::parse(bad).is_err(), "{bad}");
        }
        assert!(Pointer::parse(&format!("/{}", "a".repeat(65))).is_err());
        // Two members of 64 bytes are 130 bytes with their slashes: past the whole's limit.
        let two = format!("/{0}/{0}", "a".repeat(64));
        assert!(Pointer::parse(&two).is_err());
    }

    #[test]
    fn a_pointer_reads_object_members_only() {
        let body = json!({ "a": { "b": "deep" }, "list": ["x"], "text": "top", "none": null });
        assert_eq!(pointer("/text").get(&body), Some(&json!("top")));
        assert_eq!(pointer("/a/b").get(&body), Some(&json!("deep")));
        assert_eq!(pointer("/none").get(&body), Some(&Value::Null));
        assert_eq!(pointer("/absent").get(&body), None);
        assert_eq!(pointer("/text/b").get(&body), None);
        assert_eq!(pointer("/list/b").get(&body), None);
        assert_eq!(pointer("/a").get(&json!("not an object")), None);
    }

    #[test]
    fn a_declaration_reads_back_from_its_json() {
        let decl = decl();
        let back = RecordDecl::from_json(&decl.to_json()).unwrap();
        assert_eq!(back, decl);
        assert_eq!(back.hash(), decl.hash());
        let mut no_match = decl.to_json();
        no_match["match"] = Value::Null;
        assert_eq!(RecordDecl::from_json(&no_match).unwrap().matched, None);
        let mut stray = decl.to_json();
        stray["match"] = json!("/bed");
        assert!(RecordDecl::from_json(&stray).is_err());
        let mut bad_kind = decl.to_json();
        bad_kind["kind"] = json!("Note");
        assert!(RecordDecl::from_json(&bad_kind).is_err());
        assert!(RecordDecl::from_json(&json!({ "kind": "note" })).is_err());
    }

    #[test]
    fn a_declaration_is_checked_by_section_2s_rules() {
        assert!(decl().check().is_ok());
        let keys_only = RecordDecl {
            standing: false,
            text: Vec::new(),
            matched: None,
            ..decl()
        };
        assert!(keys_only.check().is_ok());
        let refused = |edit: &dyn Fn(&mut RecordDecl), rule: &str| {
            let mut declared = decl();
            edit(&mut declared);
            match declared.check() {
                Err(StoreError::Invalid(why)) => assert!(why.contains(rule), "{why}"),
                other => panic!("{rule}: {other:?}"),
            }
        };
        refused(&|d| d.kind = "Note".to_owned(), "must match");
        refused(
            &|d| d.text = (0..5).map(|i| pointer(&format!("/t{i}"))).collect(),
            "at most 4 text pointers",
        );
        refused(
            &|d| d.keys = (0..17).map(|i| pointer(&format!("/k{i}"))).collect(),
            "at most 16 key pointers",
        );
        refused(&|d| d.text.push(pointer("/statement")), "named twice");
        refused(&|d| d.keys.push(pointer("/bed")), "named twice");
        refused(
            &|d| d.keys.push(pointer("/statement")),
            "both a text pointer and a key pointer",
        );
        refused(
            &|d| {
                d.text.clear();
                d.matched = None;
            },
            "a standing kind needs at least one text pointer",
        );
        refused(&|d| d.matched = Some(1), "one of the text pointers");
        refused(
            &|d| {
                d.standing = false;
                d.text.clear();
                d.keys.clear();
                d.matched = None;
            },
            "declares nothing",
        );
    }

    #[test]
    fn a_declarations_hash_is_of_its_canonical_json() {
        let declared = decl();
        assert_eq!(
            canonical_json(&declared.to_json()),
            r#"{"keys":["/bed","/tags","/source"],"kind":"note","match":"/statement","standing":true,"text":["/statement"]}"#
        );
        assert_eq!(
            declared.hash(),
            ContentHash::of(canonical_json(&declared.to_json()).as_bytes())
        );
        // Every member moves the hash: the order of pointers is part of a declaration.
        let mut reordered = decl();
        reordered.keys.swap(0, 1);
        assert_ne!(reordered.hash(), declared.hash());
        let mut unmatched = decl();
        unmatched.matched = None;
        assert_eq!(unmatched.to_json()["match"], Value::Null);
        assert_ne!(unmatched.hash(), declared.hash());
    }

    #[test]
    fn standing_is_spelled_in_lower_case() {
        for (standing, text) in [
            (Standing::Unverified, "unverified"),
            (Standing::Attested, "attested"),
            (Standing::Affirmed, "affirmed"),
        ] {
            assert_eq!(standing.as_str(), text);
            assert_eq!(serde_json::to_value(standing).unwrap(), json!(text));
            assert_eq!(
                serde_json::from_value::<Standing>(json!(text)).unwrap(),
                standing
            );
        }
        assert!(serde_json::from_value::<Standing>(json!("human")).is_err());
    }

    fn record() -> Record {
        let body = json!({ "statement": "Prune roses in late winter, before the buds swell.", "bed": "north" });
        Record {
            ns: "notes".to_owned(),
            kind: "note".to_owned(),
            id: "n-0007".to_owned(),
            rev: 41,
            content_hash: ContentHash::of(canonical_json(&body).as_bytes()),
            body,
            envelope: Envelope::from_value(json!({
                "version": 1, "origin": "user-stated", "space": "garden", "plugin": "notes",
                "agent": null, "principal": "human:local", "session": null, "traceId": "t",
                "observedAt": "2026-11-02T09:20:11.004Z", "validFrom": null, "validUntil": null,
                "confidence": null, "authority": null, "sources": null, "generated": null,
                "contentHash": null, "derivedFrom": null, "access": ["space"],
                "sensitivity": "internal"
            }))
            .unwrap(),
        }
    }

    #[test]
    fn a_lane_record_is_the_record_and_three_host_members() {
        let source = LabelSource {
            basis: OwnBasis::Collection,
            seen: Some(SourceSeen {
                doc: "journal/roses".to_owned(),
                content_hash: ContentHash::of(b"roses"),
                speaker: None,
                units: vec![4],
                rule: "sentences/1".to_owned(),
                stored_at: "2026-11-02T09:14:07.120Z".to_owned(),
                generated_at: None,
            }),
        };
        let lane = LaneRecord {
            record: record(),
            created_at: "2026-11-02T09:20:11.004Z".to_owned(),
            flags: vec![MemoryFlag::InstructionLike],
            label: Some(StandingLabel {
                standing: Standing::Attested,
                affirmed: None,
                source: Some(source),
            }),
        };
        let shown = lane.to_json();
        let own = serde_json::to_value(&lane.record).unwrap();
        for (member, value) in own.as_object().unwrap() {
            assert_eq!(&shown[member], value, "{member}");
        }
        assert_eq!(
            shown.as_object().unwrap().len(),
            own.as_object().unwrap().len() + 3
        );
        assert_eq!(shown["dev.umbel/createdAt"], "2026-11-02T09:20:11.004Z");
        assert_eq!(shown["dev.umbel/flags"], json!(["instruction-like"]));
        assert_eq!(
            shown["dev.umbel/standing"],
            json!({
                "standing": "attested",
                "affirmed": null,
                "source": {
                    "doc": "journal/roses",
                    "contentHash": ContentHash::of(b"roses"),
                    "basis": "collection",
                    "speaker": null,
                    "units": [4],
                    "rule": "sentences/1",
                    "storedAt": "2026-11-02T09:14:07.120Z",
                    "generatedAt": null,
                },
            })
        );
    }

    #[test]
    fn a_label_shows_only_the_basis_of_a_document_its_reader_may_not_read() {
        let label = StandingLabel {
            standing: Standing::Affirmed,
            affirmed: Some(Affirmation {
                at: "2026-11-03T08:00:00.000Z".to_owned(),
                level: "terminal".to_owned(),
                seen: Some(AffirmationSeen {
                    by: "human:local".to_owned(),
                    assurance: Assurance::terminal(),
                }),
            }),
            source: Some(LabelSource {
                basis: OwnBasis::Marked,
                seen: None,
            }),
        };
        assert_eq!(
            label.to_json(),
            json!({
                "standing": "affirmed",
                "affirmed": {
                    "by": "human:local",
                    "at": "2026-11-03T08:00:00.000Z",
                    "assurance": { "level": "terminal", "method": "cli-terminal" },
                },
                "source": {
                    "doc": null,
                    "contentHash": null,
                    "basis": "marked",
                    "speaker": null,
                    "units": null,
                    "rule": null,
                    "storedAt": null,
                    "generatedAt": null,
                },
            })
        );
        // A reader who is neither the operator nor the space's person sees when the record
        // was affirmed and at what level, and nothing of who: no principal, and for a decision
        // on the person page no namespace, login time or `acr`.
        let withheld = StandingLabel {
            standing: Standing::Affirmed,
            affirmed: Some(Affirmation {
                at: "2026-11-03T08:00:00.000Z".to_owned(),
                level: "verified".to_owned(),
                seen: None,
            }),
            source: None,
        };
        assert_eq!(
            withheld.to_json(),
            json!({
                "standing": "affirmed",
                "affirmed": {
                    "by": null,
                    "at": "2026-11-03T08:00:00.000Z",
                    "assurance": { "level": "verified" },
                },
                "source": null,
            })
        );
        // A kind without standing carries no label, and no flags is an empty list.
        let plain = LaneRecord {
            record: record(),
            created_at: "2026-11-02T09:20:11.004Z".to_owned(),
            flags: Vec::new(),
            label: None,
        };
        assert_eq!(plain.to_json()["dev.umbel/standing"], Value::Null);
        assert_eq!(plain.to_json()["dev.umbel/flags"], json!([]));
    }
}
